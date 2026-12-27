/* シート pivot 同期・relation キャッシュ helper — gb-db-props.js から分離 */

const _relationCache = {};
const _relationMapPromises = {};
// 参照先シートが存在しない（/pivot が 404 相当）ことを記録する負のキャッシュ。
// パス → { missing:true, timestamp }。列見出しの「リンク切れ」警告アイコン判定に使う。
const _relationMissingCache = {};
// 表示用の「名前とIDだけ」の控え（パス → { idToName, nameToId, entities(値なし), namesOnly:true, timestamp }）。
// リレーションの表示に要るのは参照先の名前だけなので、参照先シートを丸ごと読まずに済ませる。
// 値を使う処理（連動の保存・絞り込み・ロールアップ）は、今までどおり _relationCache（全部の控え）だけを使う。
const _relationNameCache = {};
const _relationNameMapPromises = {};

function _dropRelationNameCache(relationDbPath) {
  const paths = relationDbPath ? [relationDbPath]
    : [...new Set([...Object.keys(_relationNameCache), ...Object.keys(_relationNameMapPromises)])];
  for (const path of paths) {
    delete _relationNameCache[path];
    delete _relationNameMapPromises[path];
  }
}

// 全部の控えが「捨てた」印（null）になっていたら、名前だけの控えも古いので捨てる。
// （参照先を変えた処理は _relationCache[path] = null で控えを捨てる。その印をここで受け取る。）
function _relationNameCacheEntry(relationDbPath) {
  if (!relationDbPath) return null;
  if (_relationCache[relationDbPath] === null) {
    _dropRelationNameCache(relationDbPath);
    delete _relationCache[relationDbPath];
  }
  return _relationNameCache[relationDbPath] || null;
}

function _relationMapIsFresh(entry) {
  if (!entry) return false;
  return typeof _dbCacheIsFresh === 'function' ? _dbCacheIsFresh(entry, 'relation') : (Date.now() - (entry.timestamp || 0)) < 30000;
}

// 参照先の名前を引くための対応表。全部の控えが新しければそれを、無ければ名前とIDだけを読む。
async function _getRelationNameMap(relationDbPath) {
  const now = Date.now();
  const names = _relationNameCacheEntry(relationDbPath);
  const full = _relationCache[relationDbPath];
  if (_relationMapIsFresh(full)) return full;
  if (_relationMapIsFresh(names)) return names;
  if (_isRelationTargetMissing(relationDbPath)) {
    return { idToName: {}, nameToId: {}, entities: {}, new_format: false, timestamp: now };
  }
  // 全部の読み込みが進行中なら、それを待つ（同じシートへ2本出さない）。
  if (_relationMapPromises[relationDbPath]) return _relationMapPromises[relationDbPath];
  if (_relationNameMapPromises[relationDbPath]) return _relationNameMapPromises[relationDbPath];
  const promise = (async () => {
    try {
      const data = await apiFetch('/pivot?path=' + encodeURIComponent(relationDbPath) + '&tree_only=true', {
        silentError: true,
        skipBrowseCache: true,
        headers: { 'X-Meldex-Relation-Probe': 'true' },
      });
      const unavailable = data && typeof data === 'object' ? data.relation_target_unavailable : '';
      if (unavailable) {
        _relationMissingCache[relationDbPath] = { missing: true, timestamp: now, forbidden: unavailable === 'forbidden' };
        return { idToName: {}, nameToId: {}, entities: {}, new_format: false, timestamp: now };
      }
      delete _relationMissingCache[relationDbPath];
      const entry = _buildRelationMapEntry(data);
      entry.namesOnly = true;
      // 読んでいる間に控えが捨てられていたら、古い内容を控えへ入れない。
      if (_relationNameMapPromises[relationDbPath] === promise) _relationNameCache[relationDbPath] = entry;
      return entry;
    } catch (e) {
      const message = String(e?.message || '');
      if (e && (e.status === 404 || /見つかりません|not found/i.test(message)
        || (e.status === 403 && /許可されていないパス/.test(message)))) {
        _relationMissingCache[relationDbPath] = { missing: true, timestamp: now, forbidden: e.status === 403 };
      }
      return { idToName: {}, nameToId: {}, entities: {}, new_format: false, timestamp: now };
    } finally {
      if (_relationNameMapPromises[relationDbPath] === promise) delete _relationNameMapPromises[relationDbPath];
    }
  })();
  _relationNameMapPromises[relationDbPath] = promise;
  return promise;
}

// 参照先へエントリを追加・変更したとき、名前解決とロールアップが同じ世代の
// データを参照するよう、関連キャッシュを一括で破棄する。
function _invalidateRelationTargetCaches(relationDbPath) {
  if (!relationDbPath) return;
  delete _relationCache[relationDbPath];
  delete _relationMapPromises[relationDbPath];
  _dropRelationNameCache(relationDbPath);
  delete _relationMissingCache[relationDbPath];
  if (typeof clearRollupCache === 'function') clearRollupCache(relationDbPath);
}

// 参照先シート自体が「存在しない」と新鮮に判明しているか（リンク切れ検出用）。
// 値の未解決（dangling）とは別で、参照先シートフォルダの欠落だけを表す。
function _isRelationTargetMissing(relationDbPath) {
  if (!relationDbPath) return false;
  const miss = _relationMissingCache[relationDbPath];
  if (!miss || !miss.missing) return false;
  // 許可された場所の外（存在しない別ドライブ等）は、保存先の設定を変えるか再読み込みするまで読めないので、
  // 時間がたっても確かめ直さない（取り消し・描き直しのたびに裏で読みに行かない）。
  if (miss.forbidden) return true;
  if (typeof _dbCacheIsFresh === 'function') return _dbCacheIsFresh(miss, 'relation');
  return (Date.now() - (miss.timestamp || 0)) < 30000;
}

function _buildRelationMapEntry(data) {
  const entities = data?.entities || {};
  const idToName = {};
  const nameToId = {};
  for (const name of Object.keys(entities)) {
    const id = entities[name]._id || name;
    idToName[id] = name;
    nameToId[name] = id;
  }
  return { idToName, nameToId, entities, new_format: !!data?.new_format, timestamp: Date.now() };
}

function _setRelationMapCache(relationDbPath, data) {
  if (!relationDbPath || !data) return null;
  // 開いた直後のシート自身は、呼び出し側が経路を付け終えた印（1回限り）を付けている。
  // 3万行で同じ全件の走査をもう一度しない。
  const stamped = data._dbPathsStampedFor === relationDbPath;
  if (stamped) delete data._dbPathsStampedFor;
  if (!stamped && typeof _stampPivotValueEntityPaths === 'function') _stampPivotValueEntityPaths(relationDbPath, data);
  const entry = _buildRelationMapEntry(data);
  _relationCache[relationDbPath] = entry;
  return entry;
}

function _getCachedRelationMap(relationDbPath) {
  const cached = relationDbPath ? _relationCache[relationDbPath] : null;
  return cached && cached.idToName && cached.nameToId ? cached : null;
}

async function _relationEntryFromCreate(relationDbPath, name, created) {
  const previous = _getCachedRelationMap(relationDbPath);
  _invalidateRelationTargetCaches(relationDbPath);
  const id = created?.entry_id;
  if (!id) {
    const map = await _getRelationMap(relationDbPath);
    return {name, id:map?.nameToId?.[name] || name};
  }
  name = created.name || String(created.path || '').replace(/\\/g,'/').split('/').pop().replace(/\.md$/i,'') || name;
  // The response already identifies the committed row. Resolve its label
  // locally instead of rereading the whole target sheet before saving a value.
  // Keep the map stale so rollups/defaults are fetched from the durable sheet.
  _relationCache[relationDbPath] = {
    idToName:{...previous?.idToName,[id]:name},
    nameToId:{...previous?.nameToId,[name]:id},
    entities:{...previous?.entities,[name]:{_id:id}},
    new_format:true, timestamp:0,
  };
  return created.properties && typeof created.properties === 'object'
    ? {name,id,properties:created.properties,path:created.path,
       ...(created.relation_metadata ? {dbMetadata:created.relation_metadata} : {})} : {name,id};
}

function _refreshRelationMapSoon(relationDbPath) {
  if (!relationDbPath || _relationMapPromises[relationDbPath]) return;
  setTimeout(() => {
    try { _getRelationMap(relationDbPath); } catch {}
  }, 0);
}

async function _getRelationMap(relationDbPath) {
  const now = Date.now();
  const cached = _relationCache[relationDbPath];
  if (typeof _dbCacheIsFresh === 'function') {
    if (_dbCacheIsFresh(cached, 'relation')) return cached;
  } else if (cached && now - cached.timestamp < 30000) {
    return cached;
  }
  // 参照先シート欠落が新鮮に判明している場合は再fetchせず空マップを返す（毎回の404再発を防ぐ）。
  if (_isRelationTargetMissing(relationDbPath)) {
    return { idToName: {}, nameToId: {}, entities: {}, new_format: false, timestamp: now };
  }
  if (_relationMapPromises[relationDbPath]) return _relationMapPromises[relationDbPath];
  _relationMapPromises[relationDbPath] = (async () => {
    try {
      // silentError: リンク切れ（参照先シート欠落）はベストエフォートで握り、
      // グローバルなエラートースト/赤ステータスを出さない。代わりに列見出しの
      // 警告アイコンで可視化する（本体シートの読み込みエラーは従来どおり表示される）。
      // 参照先が読めない時（許可された場所の外・見つからない）は、失敗の応答ではなく
      // relation_target_unavailable で返してもらう（コンソールの失敗・問題の自己記録を増やさない）。
      // 読み込みはロールアップと共有する（同じシートを丸ごと読む要求を1回にまとめる）。
      const data = typeof _loadRelationTargetPivot === 'function'
        ? await _loadRelationTargetPivot(relationDbPath)
        : await apiFetch('/pivot?path=' + encodeURIComponent(relationDbPath), {
          silentError: true,
          headers: { 'X-Meldex-Relation-Probe': 'true' },
        });
      const unavailable = data && typeof data === 'object' ? data.relation_target_unavailable : '';
      if (unavailable) {
        _relationMissingCache[relationDbPath] = { missing: true, timestamp: now, forbidden: unavailable === 'forbidden' };
        return { idToName: {}, nameToId: {}, entities: {}, new_format: false, timestamp: now };
      }
      delete _relationMissingCache[relationDbPath];
      // 共有の読み込みが、届いた内容をすでに控えへ入れている（同じ全件の走査を繰り返さない）。
      const primed = _relationCache[relationDbPath];
      if (primed && primed.entities === data?.entities) return primed;
      return _setRelationMapCache(relationDbPath, data) || _buildRelationMapEntry({});
    } catch (e) {
      // 参照先シート自体が存在しない（404相当）ときだけ欠落として記録する。
      // デスクトップ版は status=404、クラウド版は「シートが見つかりません」メッセージ。
      // 保存先の外（存在しない別ドライブ等）を指す参照は 403「許可されていないパス」になり、これも読めない参照先として記録する。
      // 500/ネットワーク等の一時エラーでは記録しない（誤検出を避け次回再試行させる）。
      const message = String(e?.message || '');
      if (e && (e.status === 404 || /見つかりません|not found/i.test(message)
        || (e.status === 403 && /許可されていないパス/.test(message)))) {
        _relationMissingCache[relationDbPath] = { missing: true, timestamp: now, forbidden: e.status === 403 };
      }
      return { idToName: {}, nameToId: {}, entities: {}, new_format: false, timestamp: now };
    } finally {
      delete _relationMapPromises[relationDbPath];
    }
  })();
  return _relationMapPromises[relationDbPath];
}

function _getRelationDisplayInfo(idOrName, relationDbPath) {
  if (!idOrName) return { label: '', resolved: true };
  // 全部の控えと、名前だけの控えの両方を見る（どちらかにあれば名前が分かる）。
  const names = _relationNameCacheEntry(relationDbPath);
  for (const cached of [_relationCache[relationDbPath], names]) {
    if (!cached) continue;
    if (Object.prototype.hasOwnProperty.call(cached.idToName, idOrName)) {
      return { label: cached.idToName[idOrName] || idOrName, resolved: true };
    }
    if (Object.prototype.hasOwnProperty.call(cached.nameToId, idOrName)) {
      return { label: idOrName, resolved: true };
    }
  }
  return { label: idOrName, resolved: false };
}

function _resolveRelationNameSync(idOrName, relationDbPath) {
  const info = _getRelationDisplayInfo(idOrName, relationDbPath);
  if (!info.resolved && relationDbPath) {
    try { _getRelationNameMap(relationDbPath); } catch {}
  }
  return info.label || idOrName;
}

async function _resolveRelationName(idOrName, relationDbPath) {
  if (!idOrName) return '';
  const map = await _getRelationNameMap(relationDbPath);
  return map.idToName[idOrName] || idOrName;
}

async function _preloadRelationMapsForDb(dbPath, pivotData, ctx) {
  if (!dbPath) return;
  // 大きなシートを開く処理は、このシート自身の関連マップを先に作り終えている（1回限りの印）。作り直さない。
  const primed = pivotData?._dbRelationMapPrimedFor === dbPath && !!_getCachedRelationMap(dbPath);
  if (pivotData?._dbRelationMapPrimedFor) delete pivotData._dbRelationMapPrimedFor;
  if (pivotData?.entities && !primed) _setRelationMapCache(dbPath, pivotData);
  const propTypes = getPropertyTypes(dbPath, ctx);
  // M-026: 参照先シートの番号（relationDbId）を先に引く（覚えていれば照会しない）。移動後も今の場所を先読みする。
  if (typeof _dbPrimeRelationTargetIds === 'function') {
    try { await _dbPrimeRelationTargetIds(dbPath, propTypes); } catch { /* パスで読む */ }
  }
  const targets = new Set();
  Object.values(propTypes || {}).forEach(ptc => {
    if (!ptc) return;
    if (ptc.type === 'relation' || ptc.type === 'multi-relation') {
      const relDb = typeof _dbResolveRelationDbPath === 'function'
        ? _dbResolveRelationDbPath(dbPath, ptc)
        : ((ptc.relationDb === '' ? dbPath : ptc.relationDb) || '');
      if (relDb && relDb !== dbPath) targets.add(relDb);
    } else if (ptc.type === 'multi-source-relation') {
      (ptc.sources || []).forEach(src => {
        if (src?.db) targets.add(src.db);
      });
    }
  });
  if (targets.size === 0) return;
  // 開いた時の先読みは、表示に要る「名前とIDだけ」にする（参照先シートを丸ごと読まない）。
  await Promise.all([...targets].map(async relDb => {
    try { await _getRelationNameMap(relDb); } catch {}
  }));
}

function _getPivotEntityName(entityPath, ctx) {
  if (typeof _dbPivotEntityNameForPath === 'function') return _dbPivotEntityNameForPath(entityPath, _dbPivotDataForContext(ctx));
  return (entityPath || '').split('/').pop().replace(/\.md$/, '');
}

function _dbPivotContextFromTarget(targetEl, options = {}) {
  if (options && options.ctx) return options.ctx;
  const dbPath = (options && options.dbPath)
    || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(options?.entityPath || '') : '')
    || (typeof state !== 'undefined' ? state.currentDbPath : '')
    || '';
  if (typeof _dbPaneContextFromEvent === 'function') {
    const ctx = _dbPaneContextFromEvent(targetEl, { dbPath });
    if (ctx) return ctx;
  }
  if (typeof _dbFindPaneContextForPath === 'function' && dbPath) {
    const ctx = _dbFindPaneContextForPath(dbPath);
    if (ctx) return ctx;
  }
  return (typeof _currentPaneState === 'function') ? _currentPaneState() : null;
}

function _dbPivotPathForContext(ctx, fallbackPath) {
  return (ctx && ctx.dbPath) || fallbackPath || (typeof state !== 'undefined' ? state.currentDbPath : '') || '';
}

function _dbPivotDataForContext(ctx) {
  return (ctx && ctx.pivotData) || (typeof state !== 'undefined' ? state.pivotData : null) || null;
}

function _dbScopeForPath(dbPath) {
  if (!dbPath) return '';
  if (typeof _dbViewConfigHistoryScope === 'function') return _dbViewConfigHistoryScope(dbPath);
  return 'db:' + String(dbPath).replace(/\\/g, '/');
}

function _getPivotEntityData(entityPath, ctx) {
  const entityName = _getPivotEntityName(entityPath, ctx);
  const data = _dbPivotDataForContext(ctx);
  return data?.entities?.[entityName] || null;
}

function _upsertLocalPivotValue(entityPath, propName, val, newValue, extra, ctx) {
  if (val) val.value = newValue;
  const entData = _getPivotEntityData(entityPath, ctx);
  if (!entData) return val || null;
  if (!Array.isArray(entData[propName])) entData[propName] = [];
  const values = entData[propName];
  let target = values.find(v => v === val);
  if (!target && val) {
    target = values.find(v => val.candidate_id ? v.candidate_id === val.candidate_id : v.file === val.file && v.property === val.property
      && (val.candidate_index == null || v.candidate_index === val.candidate_index));
  }
  if (!target && val && !val.candidate_id && values.length === 1) target = values[0];
  if (!target && newValue) {
    target = {
      property: propName,
      value: newValue,
      status: val?.status || extra?.status || '採用',
      note: val?.note || extra?.note || '',
    };
    values.push(target);
  }
  if (!target) return val || null;
  target.value = newValue;
  if (extra && extra.file !== undefined) target.file = extra.file;
  if (extra && extra.property !== undefined) target.property = extra.property;
  else if (target.property == null) target.property = propName;
  if (extra && extra.candidate_index !== undefined) target.candidate_index = extra.candidate_index;
  if (extra?.candidate_id) target.candidate_id = extra.candidate_id;
  if (extra?.entry_id || entData._id) target.entry_id = extra?.entry_id || entData._id;
  if (extra && extra.status !== undefined) target.status = extra.status;
  else if (target.status == null) target.status = val?.status || '採用';
  if (extra && extra.note !== undefined) target.note = extra.note;
  else if (target.note == null) target.note = val?.note || '';
  return target;
}

function _getPivotRowCellByProp(targetEl, propName) {
  const td = targetEl?.closest?.('td') || (targetEl?.matches?.('td') ? targetEl : null);
  const tr = td?.closest?.('tr');
  const table = tr?.closest?.('table');
  if (!td || !tr || !table) return null;
  const headers = [...table.querySelectorAll('thead th[data-prop]')];
  const idx = headers.findIndex(th => th.dataset.prop === propName);
  return idx >= 0 ? tr.children[idx + 1] || null : null;
}

function _getCascadeDependents(sourcePropName, dbPath, ctx) {
  if (!dbPath || !sourcePropName) return [];
  const pts = getPropertyTypes(dbPath, ctx) || {};
  return Object.entries(pts)
    .filter(([propName, cfg]) => propName !== sourcePropName
      && (cfg?.type === 'relation' || cfg?.type === 'multi-relation')
      && cfg.cascadeFrom === sourcePropName)
    .map(([propName, cfg]) => ({ propName, ptc: cfg }));
}

function _dbValueToString(value) {
  return value == null ? '' : String(value);
}

function _splitDbMultiValue(value) {
  return _dbValueToString(value).split(',').map(s => s.trim()).filter(Boolean);
}

function _snapshotPivotValues(values) {
  return (values || []).map((v, index) => ({
    index,
    value: _dbValueToString(v?.value),
    status: v?.status || '採用',
    note: v?.note || '',
    file: v?.file || '',
    property: v?.property || '',
    candidate_id: v?.candidate_id, entry_id: v?.entry_id, candidate_index: v?.candidate_index,
  }));
}
function _sortCascadeDeleteValues(values) {
  return [...(values || [])].sort((a, b) => {
    const ai = Number.isInteger(a?.candidate_index) ? a.candidate_index : -1;
    const bi = Number.isInteger(b?.candidate_index) ? b.candidate_index : -1;
    if (ai !== bi) return bi - ai;
    return 0;
  });
}
async function _deleteCascadeValue(valObj) {
  if (valObj) return _apiPutValue(valObj, { _delete: true });
  throw new Error('削除対象の参照情報がありません');
}
async function _rollbackCascadeValues(entityPath, propName, deletedValues) {
  const rollbackErrors = [];
  const restoreTargets = [...(deletedValues || [])].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
  for (const value of restoreTargets) {
    try {
      await _apiPostValue(entityPath, propName, _dbValueToString(value?.value), value?.status || '採用', value?.note || '');
    } catch (err) {
      rollbackErrors.push(err?.message || String(err));
    }
  }
  return rollbackErrors;
}
async function _deleteCascadeValuesOrRollback(entityPath, propName, currentVals, snapshot) {
  const deletedValues = [];
  const snapshotByVal = new Map(currentVals.map((value, index) => [value, snapshot[index]]));
  for (const depVal of _sortCascadeDeleteValues(currentVals)) {
    try {
      await _deleteCascadeValue(depVal);
      deletedValues.push(snapshotByVal.get(depVal));
    } catch (err) {
      const rollbackErrors = await _rollbackCascadeValues(entityPath, propName, deletedValues);
      const reason = err?.message || String(err);
      if (rollbackErrors.length) {
        throw new Error(propName + ' の cascade 値削除に失敗し、巻き戻しも失敗しました: ' + reason + ' / ' + rollbackErrors.join(' / '));
      }
      throw new Error(propName + ' の cascade 値削除に失敗しました: ' + reason);
    }
  }
}

async function _clearCascadeDependentValues(entityPath, sourcePropName, oldValue, newValue, options = {}) {
  const dbPath = _dbPivotPathForContext(options.ctx, options.dbPath || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : ''));
  if (!dbPath || oldValue === newValue) return [];
  const entData = _getPivotEntityData(entityPath, options.ctx);
  if (!entData) return [];
  const nextSourceValues = _splitDbMultiValue(newValue);
  const clears = [];
  try {
    const deps = _getCascadeDependents(sourcePropName, dbPath, options.ctx);
    for (const dep of deps) {
      const currentVals = [...(entData[dep.propName] || [])];
      if (currentVals.length === 0) continue;
      const deleteTargets = [];
      const updateTargets = [];
      for (const depVal of currentVals) {
        const ids = _splitDbMultiValue(depVal?.value);
        if (!ids.length) continue;
        const validIds = [];
        for (const id of ids) {
          const isValid = await _validateCascadeValue(id, entityPath, dep.ptc, nextSourceValues, { dbPath, ctx: options.ctx });
          if (isValid) validIds.push(id);
        }
        if (validIds.length === ids.length) continue;
        if (validIds.length === 0) deleteTargets.push(depVal);
        else updateTargets.push({ value: depVal, oldValue: _dbValueToString(depVal?.value), newValue: validIds.join(', ') });
      }
      if (deleteTargets.length === 0 && updateTargets.length === 0) continue;
      const snapshot = _snapshotPivotValues(deleteTargets);
      const updates = [];
      let deleteSucceeded = false;
      const appliedUpdates = [];
      try {
        if (deleteTargets.length) {
          await _deleteCascadeValuesOrRollback(entityPath, dep.propName, deleteTargets, snapshot);
          deleteSucceeded = true;
        }
        for (const target of updateTargets) {
          await _apiPutValue(target.value, { new_value: target.newValue });
          appliedUpdates.push(target);
          target.value.value = target.newValue;
          updates.push({
            ref: target.value,
            oldValue: target.oldValue,
            newValue: target.newValue,
          });
        }
      } catch (err) {
        for (const target of appliedUpdates.reverse()) {
          try {
            await _apiPutValue(target.value, { new_value: target.oldValue });
            target.value.value = target.oldValue;
          } catch (rollbackError) {
            console.error('カスケード値移行の復旧に失敗:', rollbackError, err);
          }
        }
        if (deleteSucceeded) await _rollbackCascadeValues(entityPath, dep.propName, snapshot);
        throw err;
      }
      if (deleteTargets.length) {
        const removed = new Set(deleteTargets);
        entData[dep.propName] = currentVals.filter(value => !removed.has(value));
      }
      clears.push({ propName: dep.propName, values: snapshot, updates });
    }
  } catch (err) {
    if (clears.length) {
      try {
        await _restoreCascadeDependentValues(entityPath, clears, options);
      } catch (rollbackErr) {
        throw new Error('cascade 値更新に失敗し、巻き戻しも失敗しました: '
          + (err?.message || String(err)) + ' / ' + (rollbackErr?.message || String(rollbackErr)));
      }
    }
    throw err;
  }
  return clears;
}

async function _restoreCascadeDependentValues(entityPath, clears, options = {}) {
  if (!entityPath || !Array.isArray(clears) || clears.length === 0) return;
  const errors = [];
  const entData = _getPivotEntityData(entityPath, options.ctx);
  for (const clear of clears) {
    for (const update of (clear.updates || [])) {
      try {
        await _apiPutValue(update.ref, { new_value: _dbValueToString(update.oldValue) });
        if (update.ref) update.ref.value = _dbValueToString(update.oldValue);
      } catch (err) {
        errors.push(clear.propName + ': ' + (err?.message || String(err)));
      }
    }
    for (const value of (clear.values || [])) {
      try {
        const result = await _apiPostValue(entityPath, clear.propName, _dbValueToString(value.value), value.status || '採用', value.note || '');
        if (entData) {
          if (!Array.isArray(entData[clear.propName])) entData[clear.propName] = [];
          const restored = {
            ...value,
            file: result?.path || result?.file || value.file || '',
            entry_path: entityPath,
            property: result?.property || clear.propName,
            candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result?.candidate_index,
          };
          const duplicate = entData[clear.propName].some(current =>
            _dbValueToString(current?.value) === _dbValueToString(restored.value)
            && (restored.candidate_index == null || current?.candidate_index === restored.candidate_index));
          if (!duplicate) entData[clear.propName].push(restored);
        }
      } catch (err) {
        errors.push(clear.propName + ': ' + (err?.message || String(err)));
      }
    }
  }
  if (errors.length) throw new Error('cascade 値の復元に失敗しました: ' + errors.join(' / '));
}

async function _redoCascadeDependentValues(entityPath, clears, options = {}) {
  if (!entityPath || !Array.isArray(clears) || clears.length === 0) return;
  const entData = _getPivotEntityData(entityPath, options.ctx);
  if (!entData) return;
  for (const clear of clears) {
    for (const update of (clear.updates || [])) {
      await _apiPutValue(update.ref, { new_value: _dbValueToString(update.newValue) });
      if (update.ref) update.ref.value = _dbValueToString(update.newValue);
    }
    const currentVals = [...(entData[clear.propName] || [])];
    const deleteValues = (clear.values || []);
    if (!deleteValues.length) continue;
    const deleteTargets = currentVals.filter(v => deleteValues.some(s => _dbValueToString(s.value) === _dbValueToString(v?.value)));
    if (!deleteTargets.length) continue;
    await _deleteCascadeValuesOrRollback(entityPath, clear.propName, deleteTargets, _snapshotPivotValues(deleteTargets));
    const removed = new Set(deleteTargets);
    entData[clear.propName] = currentVals.filter(value => !removed.has(value));
  }
}

function _refreshPivotRelationCell(targetEl, entityPath, propName, ptc, options = {}) {
  const ctx = _dbPivotContextFromTarget(targetEl, { ...options, entityPath });
  const dbPath = _dbPivotPathForContext(ctx, options.dbPath || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : ''));
  const td = targetEl?.closest?.('td') || (targetEl?.matches?.('td') ? targetEl : null);
  const container = td?.querySelector('.cell-values');
  if (!td || !container || !dbPath) return false;
  const entityName = _getPivotEntityName(entityPath, ctx);
  const entityData = _getPivotEntityData(entityPath, ctx) || {};
  const thumbSize = getThumbnailSize(dbPath, { ctx });
  const rawValues = Array.isArray(entityData[propName]) ? entityData[propName] : [];
  let values = filterValues(rawValues, undefined, ctx?.filter, dbPath);
  const advFilters = getAdvancedFilters(dbPath, { ctx });
  if (advFilters.length > 0) values = applyAdvancedFilters(values, propName, advFilters);
  container.innerHTML = '';
  values.forEach(cellVal => {
    container.appendChild(createTypedValueElement(cellVal, entityPath, propName, thumbSize, ptc, { dbPath, ctx, filter: ctx?.filter }));
  });
  // セルの「＋」は置かない（2026-11-19。候補値の追加はクリック・Enter・Alt+Enter・値の「…」メニュー）。
  const cellValues = values.map(v => v.value).join(', ');
  const cc = getCellColor(cellValues, propName, dbPath, ctx);
  if (cc) {
    td.style.background = cc.bg;
    td.style.color = cc.fg;
  } else {
    td.style.background = '';
    td.style.color = '';
  }
  return true;
}

function _shouldReloadPivotAfterRelationChange(propName, ptc, affectedProps, options = {}) {
  const dbPath = _dbPivotPathForContext(options.ctx, options.dbPath);
  if (!dbPath) return true;
  const affected = new Set([propName, ...(affectedProps || [])]);
  const groupBy = getGroupBy(dbPath, options.ctx || null);
  if (groupBy && affected.has(groupBy)) return true;
  if (ptc && ptc.pairWith && ptc.relationDb === '') return true;
  const sortCfg = typeof getDbSortConfig === 'function'
    ? getDbSortConfig(dbPath, { ctx: options.ctx || null })
    : (typeof getDbViewConfig === 'function' && getDbViewConfig(dbPath))?.sortConfig;
  if (sortCfg && affected.has(sortCfg.key)) return true;
  const advFilters = getAdvancedFilters(dbPath, { ctx: options.ctx || null }) || [];
  return advFilters.some(f => f?.property === '*' || affected.has(f?.property));
}

async function _finalizeRelationCellUpdate(targetEl, entityPath, propName, ptc, affectedProps, options = {}) {
  const ctx = _dbPivotContextFromTarget(targetEl, { ...options, entityPath });
  const dbPath = _dbPivotPathForContext(ctx, options.dbPath || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : ''));
  if (!_shouldReloadPivotAfterRelationChange(propName, ptc, affectedProps, { dbPath, ctx })
      && _refreshPivotRelationCell(targetEl, entityPath, propName, ptc, { dbPath, ctx })) {
    const extraProps = affectedProps || [];
    const propTypes = getPropertyTypes(dbPath, ctx) || {};
    extraProps.forEach(depProp => {
      const depPtc = propTypes[depProp];
      const depTd = _getPivotRowCellByProp(targetEl, depProp);
      if (depTd && depPtc) _refreshPivotRelationCell(depTd, entityPath, depProp, depPtc, { dbPath, ctx });
    });
    const td = targetEl?.closest?.('td') || (targetEl?.matches?.('td') ? targetEl : null);
    if (td) _refreshDerivedCellsInRow(td, entityPath, { dbPath, ctx });
    const focused = document.activeElement;
    if (td && typeof setActiveCell === 'function' && (!focused || focused === document.body || td.contains(focused))) setActiveCell(td);
    return;
  }
  if (typeof _dbEntityCreateIsEditing === 'function' && _dbEntityCreateIsEditing(ctx)) {
    if (typeof _dbReloadAfterEntityCreate === 'function') void _dbReloadAfterEntityCreate(ctx, dbPath);
    return;
  }
  if (dbPath) await selectDatabase(dbPath, ctx);
}

function _tryRefreshPivotCellLocal(td, entityPath, propName, options = {}) {
  const ctx = _dbPivotContextFromTarget(td, { ...options, entityPath });
  const dbPath = _dbPivotPathForContext(ctx, options.dbPath || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : ''));
  if (!td || !dbPath) return false;
  const ptc = getPropertyTypes(dbPath, ctx)?.[propName];
  if (_shouldReloadPivotAfterRelationChange(propName, ptc, [], { dbPath, ctx })) return false;
  if (ptc && ['formula', 'rollup', 'chat', 'multi-source-relation', 'button'].includes(ptc.type)) return false;
  const sortCfg = typeof getDbSortConfig === 'function'
    ? getDbSortConfig(dbPath, { ctx })
    : (typeof getDbViewConfig === 'function' && getDbViewConfig(dbPath))?.sortConfig;
  if (sortCfg && sortCfg.key === propName) return false;
  if (!_refreshPivotRelationCell(td, entityPath, propName, ptc, { dbPath, ctx })) return false;
  _refreshDerivedCellsInRow(td, entityPath, { dbPath, ctx });
  return true;
}

function _refreshDerivedCellsInRow(editedTd, entityPath, options = {}) {
  const ctx = _dbPivotContextFromTarget(editedTd, { ...options, entityPath });
  const dbPath = _dbPivotPathForContext(ctx, options.dbPath || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : ''));
  const pivotData = _dbPivotDataForContext(ctx);
  if (!editedTd || !dbPath || !pivotData?.entities) return;
  const tr = editedTd.closest('tr');
  if (!tr) return;
  const propTypes = getPropertyTypes(dbPath, ctx) || {};
  const entityName = _getPivotEntityName(entityPath, ctx);
  const entityData = pivotData.entities[entityName];
  if (!entityData) return;

  entityData._modified = new Date().toISOString();
  if (typeof getUsername === 'function') {
    try { entityData._modified_by = getUsername() || entityData._modified_by || ''; } catch {}
  }

  const clearedRollupTargets = new Set();
  for (const [propName, ptc] of Object.entries(propTypes)) {
    if (!ptc) continue;
    const isSource = typeof _dbPropertyMetadataSource === 'function'
      ? !!_dbPropertyMetadataSource(ptc)
      : ['created', 'modified', 'modified_by'].includes(ptc?.source);
    const isFormula = ptc.type === 'formula' && ptc.formula;
    const isRollup = ptc.type === 'rollup' && ptc.relationProp;
    if (!isSource && !isFormula && !isRollup) continue;
    const td = tr.querySelector('td[data-prop-name="' + _cssEscapeAttr(propName) + '"]');
    if (!td || td === editedTd) continue;
    const container = td.querySelector('.cell-values');
    if (!container) continue;
    if (isRollup && typeof clearRollupCache === 'function') {
      const relationConfig = propTypes[ptc.relationProp];
      const rollupTarget = typeof _dbResolveRelationDbPath === 'function'
        ? _dbResolveRelationDbPath(dbPath, relationConfig)
        : ((relationConfig?.relationDb === '' ? dbPath : relationConfig?.relationDb) || '');
      if (rollupTarget && !clearedRollupTargets.has(rollupTarget)) {
        clearRollupCache(rollupTarget);
        clearedRollupTargets.add(rollupTarget);
      }
    }
    _renderDerivedCellContent(container, ptc, entityName, propName, entityData, { dbPath, ctx, propTypes, pivotData });
  }
}

function _cssEscapeAttr(s) {
  return MeldexEscape.cssIdent(s);
}

function _renderDerivedCellContent(container, ptc, entityName, propName, entityData, options = {}) {
  const dbPath = options.dbPath || _dbPivotPathForContext(options.ctx, '');
  const propTypes = options.propTypes || (dbPath ? getPropertyTypes(dbPath, options.ctx) : {}) || {};
  const pivotData = options.pivotData || _dbPivotDataForContext(options.ctx);
  const renderRevision = Number(container._derivedRenderRevision || 0) + 1;
  container._derivedRenderRevision = renderRevision;
  container.innerHTML = '';
  const metadataSource = typeof _dbPropertyMetadataSource === 'function'
    ? _dbPropertyMetadataSource(ptc)
    : (['created', 'modified', 'modified_by'].includes(ptc?.source) ? ptc.source : '');
  if (metadataSource) {
    const metaKey = '_' + metadataSource;
    const metaVal = entityData[metaKey] || '';
    const span = document.createElement('span');
    span.style.cssText = 'font-size:13px;color:var(--fg2);';
    if ((metadataSource === 'created' || metadataSource === 'modified') && metaVal) {
      span.textContent = typeof _formatDateDisplay === 'function'
        ? _formatDateDisplay(metaVal, ptc)
        : metaVal.replace('T', ' ').substring(0, 16);
    } else if (metadataSource === 'modified_by' && metaVal) {
      span.innerHTML = (typeof _userAvatarSmall === 'function' ? _userAvatarSmall(metaVal) + ' ' : '') + esc(metaVal);
    } else {
      span.textContent = '—';
    }
    container.appendChild(span);
    return;
  }
  if (ptc.type === 'formula' && ptc.formula) {
    const result = typeof formulaEvalForEntity === 'function'
      ? formulaEvalForEntity(ptc.formula, entityData, { propTypes, dbPath })
      : { value: '', error: 'formula engine unavailable' };
    const span = document.createElement('span');
    span.style.cssText = 'font-size:13px;color:var(--fg);';
    if (result.error) {
      span.style.color = 'var(--red)';
      span.textContent = '#ERROR';
      span.title = result.error;
      // 計算に使うロールアップの参照先を読み込み中だった時は、読めたら1回だけ計算し直す。
      if (result.pending && !options.rollupRetried) {
        span.style.color = 'var(--fg2)';
        span.textContent = '...';
        result.pending.then(() => {
          if (container._derivedRenderRevision !== renderRevision || !container.isConnected) return;
          _renderDerivedCellContent(container, ptc, entityName, propName, entityData, { ...options, rollupRetried: true });
        });
      }
    } else {
      const formulaValue = result.value === '' ? '' : String(result.value);
      span.textContent = formulaValue;
      if (typeof _cellUiApplyAutoLinks === 'function'
          && _cellUiApplyAutoLinks(span, formulaValue, typeof _entityPath === 'function' && dbPath ? _entityPath(dbPath, entityName) : '')) {
        span.addEventListener('click', (e) => { if (typeof _cellUiHandleAutoLinkClick === 'function') _cellUiHandleAutoLinkClick(e); });
      }
    }
    container.appendChild(span);
    return;
  }
  if (ptc.type === 'rollup' && ptc.relationProp && typeof calcRollupValue === 'function') {
    const span = document.createElement('span');
    span.style.cssText = 'font-size:13px;color:var(--fg2);';
    span.textContent = '...';
    container.appendChild(span);
    const entitiesMap = pivotData?.entities || {};
    calcRollupValue(entityName, entitiesMap, ptc, propTypes, dbPath, options.ctx?.filter).then(val => {
      if (container._derivedRenderRevision !== renderRevision || !container.isConnected) return;
      if (val?.kind === 'rollup-values') {
        span.style.color = 'var(--fg)';
        const td = container.closest('td[data-prop-name]');
        if (options.ctx && td && typeof _dbRegisterRollupAlignment === 'function') {
          _dbRegisterRollupAlignment(options.ctx, entityName, propName, td, span, val, true);
        } else if (typeof _dbRenderAlignedRollupCell === 'function') {
          const slotCounts = val.groups.map(group => Math.max(1, group?.values?.length || 0));
          _dbRenderAlignedRollupCell({ host: span, result: val, visible: true }, slotCounts);
        } else {
          span.textContent = val.groups.flatMap(group => group?.values || []).join('\n') || '—';
          span.style.whiteSpace = 'pre-line';
        }
        return;
      }
      const displayValue = val === '-' ? '-' : String(val);
      span.textContent = displayValue;
      span.style.color = 'var(--fg)';
      if (typeof _cellUiApplyAutoLinks === 'function'
          && _cellUiApplyAutoLinks(span, displayValue, typeof _entityPath === 'function' && dbPath ? _entityPath(dbPath, entityName) : '')) {
        span.addEventListener('click', (e) => { if (typeof _cellUiHandleAutoLinkClick === 'function') _cellUiHandleAutoLinkClick(e); });
      }
    }).catch(() => {
      if (container._derivedRenderRevision !== renderRevision || !container.isConnected) return;
      span.textContent = '#ERR';
      span.style.color = 'var(--red)';
    });
  }
}

function _removeLocalPivotValue(val, entityPath, propName, options = {}) {
  if (!val) return;
  const dbPath = options.dbPath || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : '');
  const ctx = options.ctx || (dbPath && typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null);
  const targets = [];
  if (ctx?.pivotData?.entities) targets.push(ctx.pivotData);
  if (dbPath && typeof _dbPaneContextsForPath === 'function') {
    _dbPaneContextsForPath(dbPath).forEach(pane => {
      if (pane?.pivotData?.entities) targets.push(pane.pivotData);
    });
  }
  if (state.pivotData?.entities && (!dbPath || state.currentDbPath === dbPath)) targets.push(state.pivotData);
  const removedIndex = val.candidate_index;
  const visitedValues = new Set();
  const removals = [];
  targets.forEach(pivotData => {
    const entName = typeof _dbPivotEntityNameForPath === 'function'
      ? _dbPivotEntityNameForPath(entityPath, pivotData) : entityPath.replace(/\.md$/, '').split('/').pop();
    const entData = pivotData.entities?.[entName];
    const values = entData?.[propName];
    if (!Array.isArray(values) || visitedValues.has(values)) return;
    visitedValues.add(values);
    let idx = values.indexOf(val);
    if (idx < 0) idx = values.findIndex(candidate => {
      if (val.candidate_id) return candidate.candidate_id === val.candidate_id;
      if (Number.isInteger(removedIndex)) return candidate.candidate_index === removedIndex;
      if (val._pendingCreate) return candidate._pendingCreate === val._pendingCreate;
      return !!val.file && candidate.file === val.file && candidate.candidate_index == null;
    });
    if (idx < 0) return;
    removals.push({ values, idx });
  });
  // 配列だけを複製したペインもあるため、番号を変える前に全削除対象を確定する。
  removals.forEach(({ values, idx }) => values.splice(idx, 1));
  const adjustedCandidates = new Set();
  removals.forEach(({ values }) => {
    // SQLiteの候補配列は削除で詰められる。表示順とは独立して保存先番号を追従する。
    if (Number.isInteger(removedIndex)) values.forEach(candidate => {
      if (adjustedCandidates.has(candidate)) return;
      adjustedCandidates.add(candidate);
      if (Number.isInteger(candidate.candidate_index) && candidate.candidate_index > removedIndex) {
        candidate.candidate_index--;
      }
    });
  });
}

function _refreshAfterCellEdit(anchorEl, entityPath, propName) {
  const ctx = _dbPivotContextFromTarget(anchorEl, { entityPath });
  const dbPath = _dbPivotPathForContext(ctx, typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : '');
  if (!dbPath && state.view === 'entity' && state.currentEntityPath) {
    if (typeof selectEntity === 'function') selectEntity(state.currentEntityPath);
    return;
  }
  const currentMode = dbPath && typeof getCurrentViewMode === 'function'
    ? (ctx?.viewMode || getCurrentViewMode(dbPath, { ctx }))
    : state.view;
  if ((currentMode === 'timeline' || currentMode === 'calendar' || currentMode === 'tasks' || currentMode === 'shifts') && dbPath) {
    if (typeof renderTimeline === 'function') renderTimeline(ctx);
    else selectDatabase(dbPath, ctx, { silent: true });
    return;
  }
  if (currentMode !== 'pivot' || !dbPath) return;
  let td = anchorEl?.closest?.('td');
  if (td?.isConnected === false && typeof _currentPivotTable === 'function') {
    const name = _getPivotEntityName(entityPath, ctx);
    td = _currentPivotTable(ctx)?.querySelector?.(`tr[data-entity-name="${_cssEscapeAttr(name)}"] td[data-prop-name="${_cssEscapeAttr(propName)}"]`) || td;
  }
  if (td?.querySelector?.('.value-input,.cell-inline-input,.cell-inline-select,.cell-date-editor,[contenteditable="true"]')) return;
  if (td && entityPath && _tryRefreshPivotCellLocal(td, entityPath, propName, { dbPath, ctx })) return;
  if (typeof _dbEntityCreateIsEditing === 'function' && _dbEntityCreateIsEditing(ctx)) {
    if (typeof _dbReloadAfterEntityCreate === 'function') void _dbReloadAfterEntityCreate(ctx, dbPath);
    return;
  }
  selectDatabase(dbPath, ctx, { silent: true });
}

async function _validateCascadeValue(currentId, entityPath, ptc, parentValuesOverride, options = {}) {
  const dbPath = _dbPivotPathForContext(options.ctx, options.dbPath || (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : ''));
  const relDb = typeof _dbResolveRelationDbPath === 'function'
    ? _dbResolveRelationDbPath(dbPath, ptc)
    : ((ptc.relationDb === '' ? dbPath : ptc.relationDb) || '');
  if (!currentId || !ptc.cascadeFrom || !relDb) return true;
  const parentValues = Array.isArray(parentValuesOverride)
    ? parentValuesOverride
    : _getCurrentEntityValues(entityPath, ptc.cascadeFrom, options.ctx);
  if (!parentValues.length) return !Array.isArray(parentValuesOverride);
  const map = await _getRelationMap(relDb);
  const entName = map.idToName[currentId] || currentId;
  const entData = map.entities?.[entName];
  if (!entData) return false;
  const cascadeVals = entData[ptc.cascadeKey] || [];
  return cascadeVals.some(v => {
    const vals = _splitDbMultiValue(v.value);
    return parentValues.some(parentValue => vals.includes(parentValue));
  });
}

function _getCurrentEntityValues(entityPath, propName, ctx) {
  const pivotData = _dbPivotDataForContext(ctx);
  if (!pivotData?.entities) return [];
  const entData = _getPivotEntityData(entityPath, ctx);
  if (!entData || !entData[propName]) return [];
  const vals = entData[propName];
  const adopted = vals.filter(v => v.status === '採用' || v.status === '掲載済み');
  const sourceVals = adopted.length ? adopted : vals;
  return [...new Set(sourceVals.flatMap(v => _splitDbMultiValue(v?.value)))];
}

function _getCurrentEntityValue(entityPath, propName) {
  return _getCurrentEntityValues(entityPath, propName)[0] || '';
}
