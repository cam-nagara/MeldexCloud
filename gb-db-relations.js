/* 双方向リレーション同期 */

const _dbMetadataCache = {};

function _cloneJsonSafe(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

function _invalidateDbMetadataCache(dbPath) {
  if (!dbPath) return;
  delete _dbMetadataCache[dbPath];
}

async function _getDbMetadataCached(dbPath, force) {
  if (!dbPath) return { property_types: {} };
  const cached = _dbMetadataCache[dbPath];
  if (!force && cached) {
    const fresh = typeof _dbCacheIsFresh === 'function'
      ? _dbCacheIsFresh(cached, 'metadata')
      : Date.now() - (cached.timestamp || 0) < 30000;
    if (fresh) return _cloneJsonSafe(cached.data || cached);
  }
  let meta = { property_types: {} };
  try {
    meta = await apiFetch('/db-metadata?path=' + encodeURIComponent(dbPath), { cache: 'no-store', skipBrowseCache: true });
  } catch (err) {
    throw new Error('DBメタデータ取得に失敗しました: ' + dbPath);
  }
  if (!meta || typeof meta !== 'object') meta = { property_types: {} };
  if (!meta.property_types) meta.property_types = {};
  // M-026: 参照先シートの番号で今の場所が分かれば、手元の列設定（メモリ上）だけを今のパスへ直す（1回のまとめた照会）。
  // 双方向の対応列の照合が、移動で古くなった書かれたパスで誤って断らないようにする。
  if (typeof _dbPrimeRelationTargetIds === 'function') {
    try { await _dbPrimeRelationTargetIds(dbPath, meta.property_types); } catch { /* 書かれたパスで照合する */ }
  }
  _dbMetadataCache[dbPath] = typeof _dbCacheWrap === 'function'
    ? _dbCacheWrap(meta)
    : { data: _cloneJsonSafe(meta), timestamp: Date.now() };
  return _cloneJsonSafe(meta);
}

async function _saveDbPropertyTypesForPath(dbPath, propertyTypes) {
  if (!dbPath) return;
  const nextTypes = _cloneJsonSafe(propertyTypes || {});
  // M-026: 参照先シートの番号を補う（対応列の参照先＝このシートの番号も含む。分からなければ付けない）。
  if (typeof _dbFillRelationTargetIds === 'function') {
    try { await _dbFillRelationTargetIds(dbPath, nextTypes); } catch { /* 番号なしで保存する */ }
  }
  const ctx = typeof _dbFindPaneContextForPath === 'function'
    ? _dbFindPaneContextForPath(dbPath)
    : null;
  if (window.GbDbSchemaMutation) {
    await window.GbDbSchemaMutation.saveMetadata(
      dbPath,
      { property_types: nextTypes },
      ctx
    );
  } else {
    await apiPut('/db-metadata?path=' + encodeURIComponent(dbPath), {
      property_types: nextTypes,
    });
  }
  const cachedEntry = _dbMetadataCache[dbPath] || {};
  const cached = cachedEntry.data || cachedEntry;
  const nextCached = { ...cached, property_types: nextTypes };
  _dbMetadataCache[dbPath] = typeof _dbCacheWrap === 'function'
    ? _dbCacheWrap(nextCached)
    : { data: _cloneJsonSafe(nextCached), timestamp: Date.now() };
  const cfg = getDbViewConfig(dbPath);
  cfg.propertyTypes = nextTypes;
  saveDbViewConfig(dbPath, cfg, { skipBackend: true, skipHistory: true, ctx });
  const contexts = typeof _dbPaneContextsForPath === 'function'
    ? _dbPaneContextsForPath(dbPath)
    : [];
  contexts.forEach(paneCtx => {
    if (!paneCtx.dbMetadata) paneCtx.dbMetadata = {};
    paneCtx.dbMetadata.property_types = _cloneJsonSafe(nextTypes);
  });
  if (dbPath === state.currentDbPath && state.dbMetadata) {
    state.dbMetadata.property_types = _cloneJsonSafe(nextTypes);
  }
}

async function _setDbPropertyTypeForPath(dbPath, propName, typeConfig) {
  if (!dbPath || !propName) return;
  const meta = await _getDbMetadataCached(dbPath, true);
  const nextTypes = { ...(meta.property_types || {}) };
  nextTypes[propName] = _cloneJsonSafe(typeConfig);
  await _saveDbPropertyTypesForPath(dbPath, nextTypes);
}

function _getBidirectionalRelationConfig(sourceDbPath, propName, ptc) {
  if (!ptc || !ptc.bidirectional) return null;
  // M-026: 番号で今の場所が分かっていればそれを使う（移動後に書かれたパスが古くても対応列を探せる）。
  const byId = typeof _dbRelationTargetPathById === 'function' ? _dbRelationTargetPathById(ptc) : '';
  const remoteDbPath = (ptc.relationDb === '' ? sourceDbPath : (byId || ptc.relationDb)) || '';
  const remotePropName = (ptc.bidirectionalProp || propName || '').trim();
  if (!remoteDbPath || !remotePropName) return null;
  return { remoteDbPath, remotePropName };
}

function _sameBidirectionalConfig(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.remoteDbPath === b.remoteDbPath && a.remotePropName === b.remotePropName;
}

function _warnBidirectionalDisableSkipped(message) {
  const text = '双方向リレーション解除を一部スキップ: ' + message;
  if (typeof showStatus === 'function') showStatus(text, true);
  else console.warn(text);
}

async function _disableBidirectionalRelationConfig(sourceDbPath, propName, prevConfig, nextConfig) {
  const prev = _getBidirectionalRelationConfig(sourceDbPath, propName, prevConfig);
  const next = _getBidirectionalRelationConfig(sourceDbPath, propName, nextConfig);
  if (!prev || _sameBidirectionalConfig(prev, next)) return null;
  const meta = await _getDbMetadataCached(prev.remoteDbPath, true);
  const previousTypes = { ...(meta.property_types || {}) };
  const nextTypes = { ...previousTypes };
  const remoteCfg = nextTypes[prev.remotePropName];
  const expectedRelationDb = prev.remoteDbPath === sourceDbPath ? '' : sourceDbPath;
  if (!remoteCfg) {
    _warnBidirectionalDisableSkipped('参照先の列が見つかりません: ' + prev.remotePropName);
    return null;
  }
  if ((remoteCfg.bidirectionalProp || '') !== propName) {
    _warnBidirectionalDisableSkipped('参照先の列の対応元が一致しません: ' + prev.remotePropName);
    return null;
  }
  if ((remoteCfg.relationDb || '') !== expectedRelationDb) {
    _warnBidirectionalDisableSkipped('参照先の列の参照先シートが一致しません: ' + prev.remotePropName);
    return null;
  }
  const updated = { ...remoteCfg };
  delete updated.bidirectional;
  delete updated.bidirectionalProp;
  nextTypes[prev.remotePropName] = updated;
  await _saveDbPropertyTypesForPath(prev.remoteDbPath, nextTypes);
  return {
    undo: () => _saveDbPropertyTypesForPath(prev.remoteDbPath, previousTypes),
  };
}

async function _ensureBidirectionalRelationConfig(sourceDbPath, propName, config) {
  const resolved = _getBidirectionalRelationConfig(sourceDbPath, propName, {
    ...config,
    bidirectionalProp: (config.bidirectionalProp || propName || '').trim(),
  });
  if (!resolved) return { config, undo: null };
  if (resolved.remoteDbPath === sourceDbPath && resolved.remotePropName === propName) {
    throw new Error('同一シートで双方向リレーションを使う場合は、参照先側に別名の対応列を指定してください');
  }
  const meta = await _getDbMetadataCached(resolved.remoteDbPath, true);
  const previousTypes = { ...(meta.property_types || {}) };
  const nextTypes = { ...previousTypes };
  const existing = nextTypes[resolved.remotePropName];
  const expectedRelationDb = resolved.remoteDbPath === sourceDbPath ? '' : sourceDbPath;
  if (existing && existing.type && existing.type !== 'relation' && existing.type !== 'multi-relation') {
    throw new Error('参照先シート側の対応列がリレーション型ではありません: ' + resolved.remotePropName);
  }
  if (existing && existing.bidirectional && (existing.bidirectionalProp || '') !== propName) {
    throw new Error('参照先シート側の対応列が別の双方向リレーションに使われています: ' + resolved.remotePropName);
  }
  if (existing && (existing.relationDb || '') !== expectedRelationDb) {
    throw new Error('参照先シート側の対応列が別の参照先シートを向いています: ' + resolved.remotePropName);
  }
  const remoteConfig = {
    ...(existing || {}),
    type: existing?.type || 'multi-relation',
    relationDb: expectedRelationDb,
    bidirectional: true,
    bidirectionalProp: propName,
  };
  let undo = null;
  if (JSON.stringify(existing || {}) !== JSON.stringify(remoteConfig)) {
    nextTypes[resolved.remotePropName] = remoteConfig;
    await _saveDbPropertyTypesForPath(resolved.remoteDbPath, nextTypes);
    undo = () => _saveDbPropertyTypesForPath(resolved.remoteDbPath, previousTypes);
  }
  return {
    config: {
      ...config,
      bidirectional: true,
      bidirectionalProp: resolved.remotePropName,
    },
    undo,
  };
}

function _splitRelationIdsForSync(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

async function _getRelationEntityId(dbPath, entityPath) {
  if (!dbPath || !entityPath) return '';
  const ctx = typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null;
  const pivot = ctx?.pivotData || (typeof state !== 'undefined' && state.currentDbPath === dbPath ? state.pivotData : null);
  const entityName = typeof _dbPivotEntityNameForPath === 'function'
    ? _dbPivotEntityNameForPath(entityPath, pivot)
    : (entityPath.split('/').pop() || '').replace(/\.md$/, '');
  const liveId = pivot?.entities?.[entityName]?._id;
  if (liveId) return liveId;
  let map = await _getRelationMap(dbPath);
  const mapName = () => typeof _dbPivotEntityNameForPath === 'function'
    ? (_dbPivotEntityNameForPath(entityPath, map) || entityName) : entityName;
  if (!map.nameToId[mapName()] && map.new_format) {
    _invalidateRelationTargetCaches(dbPath);
    map = await _getRelationMap(dbPath);
  }
  return map.nameToId[mapName()] || entityName;
}

function _prepareBidirectionalRemoteState(sourceDbPath, propName, ptc, createdTargets) {
  const cfg = _getBidirectionalRelationConfig(sourceDbPath, propName, ptc);
  if (!cfg) return null;
  // Read independent target data together, while the source value is saved.
  // Handle rejection here even if source saving fails before consuming it.
  let mapPromise;
  let metadataPromise;
  if (createdTargets?.dbPath === cfg.remoteDbPath && createdTargets.entries?.length
      && createdTargets.entries.every(entry => entry?.id && entry.properties && entry.path)) {
    // Creation returns the committed defaults. Only these newly created
    // targets are needed; other selections still read a fresh full map.
    const map = {new_format:true,idToName:{},entities:{}};
    for (const entry of createdTargets.entries) {
      map.idToName[entry.id] = entry.name;
      const entity = {_id:entry.id};
      for (const [prop, values] of Object.entries(entry.properties)) {
        entity[prop] = (Array.isArray(values) ? values : []).map((candidate,index) => ({
          ...candidate, file:entry.path, entry_path:entry.path, property:prop, candidate_index:index,
        }));
      }
      map.entities[entry.name] = entity;
    }
    mapPromise = Promise.resolve(map);
    const latest = createdTargets.entries.at(-1).dbMetadata;
    if (latest?.property_types && createdTargets.entries.every(entry =>
        entry.dbMetadata && entry.dbMetadata.schema_revision === latest.schema_revision)) {
      metadataPromise = Promise.resolve(latest);
    }
  } else mapPromise = _getRelationMap(cfg.remoteDbPath);
  return Promise.all([mapPromise, metadataPromise || _getDbMetadataCached(cfg.remoteDbPath, true)])
    .then(([map, meta]) => ({map, meta}), error => ({error}));
}

async function _createBidirectionalRelationValue({sourceDbPath, entityPath, propName, ptc, value, status, preparedRemoteState}) {
  const sourceId = await _getRelationEntityId(sourceDbPath, entityPath);
  const sourceWrite = _apiPostValue(entityPath, propName, value, status, '');
  const remoteWrite = sourceId
    ? _applyBidirectionalRelationSync({sourceDbPath, entityPath, propName, ptc,
        oldValue:'', newValue:value, sourceEntryId:sourceId, preparedRemoteState})
    : sourceWrite.then(result => _applyBidirectionalRelationSync({sourceDbPath, entityPath, propName, ptc,
        oldValue:'', newValue:value, sourceEntryId:result?.entry_id, preparedRemoteState}));
  // Settle both writes before compensating: a late successful write must not
  // recreate a backlink after the other side has already been rolled back.
  const [source, remote] = await Promise.allSettled([sourceWrite, remoteWrite]);
  const result = source.status === 'fulfilled' ? source.value : null;
  const operation = remote.status === 'fulfilled' ? remote.value : null;
  const error = source.status === 'rejected' ? source.reason
    : remote.status === 'rejected' ? remote.reason
    : sourceId && result?.entry_id && result.entry_id !== sourceId
      ? new Error('保存中に参照元トピックのIDが変更されました') : null;
  if (!error) return {result, operation};
  if (operation?.undo) {
    try { await operation.undo(); } catch (rollbackError) {
      console.error('双方向リレーション追加失敗後の復旧に失敗:', rollbackError, error);
    }
  }
  if (result) {
    try {
      const file = result.path || result.file || '';
      if (result.candidate_index != null) {
        await _apiPutValue({file, entry_path:entityPath,
          property:result.property || propName, candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index:result.candidate_index}, {_delete:true});
      } else if (file) {
        await apiPost('/outliner/delete', {path:file});
      }
    } catch (rollbackError) {
      console.error('双方向リレーション追加失敗後の候補値復旧に失敗:', rollbackError, error);
    }
  }
  throw error;
}

// 相手のシートのトピックの保存先。シートが持つ保存先（_entry_path）を最優先にする。表示名からの組み立ては、
// 表示名とファイル名が違うシート（保存先がデータベースのシート等）で別の場所を指し、旧形式のフォルダ
// （シート/表示名/列_値.md）を作ってしまっていた（2026-11-21 実データ:「エルフ」「ランポ」のフォルダ）。
function _relationEntityPathFromMap(dbPath, entityName, map) {
  if (!dbPath || !entityName) return '';
  const stored = String(map?.entities?.[entityName]?._entry_path || '').trim();
  if (stored) return stored;
  return map?.new_format ? dbPath + '/' + entityName + '.md' : dbPath + '/' + entityName;
}

function _bidirectionalValueSnapshot(val) {
  if (!val) return { existed: false };
  return {
    existed: true,
    file: val.file || '',
    entry_path: val.entry_path || '',
    property: val.property || '',
    candidate_id: val?.candidate_id, entry_id: val?.entry_id, candidate_index: val.candidate_index,
    value: val.value || '',
    status: val.status || '採用',
    note: val.note || '',
    rich_html: val.rich_html || '',
  };
}

function _bidirectionalValueObjFromSnapshot(snapshot, propName, entityPath) {
  return {
    file: snapshot.file,
    entry_path: snapshot.entry_path || entityPath,
    property: snapshot.property || propName,
    candidate_id: snapshot?.candidate_id, entry_id: snapshot?.entry_id, candidate_index: snapshot.candidate_index,
    value: snapshot.value,
    status: snapshot.status,
    note: snapshot.note,
    rich_html: snapshot.rich_html,
  };
}

async function _restoreBidirectionalValueSnapshot(entityPath, propName, snapshot, changeKind, createdResult) {
  if (snapshot?.existed) {
    if (changeKind === 'deleted' || !snapshot.file) {
      await _apiPostValue(entityPath, propName, snapshot.value, snapshot.status || '採用', snapshot.note || '', snapshot.rich_html || '');
      return;
    }
    await _apiPutValue(_bidirectionalValueObjFromSnapshot(snapshot, propName, entityPath), {
      new_value: snapshot.value,
      new_status: snapshot.status || '採用',
      new_note: snapshot.note || '',
      new_rich_html: snapshot.rich_html || '',
    });
    return;
  }
  if (changeKind === 'created' && createdResult) {
    await _apiPutValue({
      file: createdResult.path || createdResult.file || entityPath,
      entry_path: entityPath,
      property: createdResult.property || propName,
      candidate_id: createdResult?.candidate_id, entry_id: createdResult?.entry_id, candidate_index: createdResult.candidate_index,
    }, { _delete: true });
  }
}

async function _syncBidirectionalRemoteValue(remoteDbPath, targetId, remotePropName, sourceId, adding, prepared) {
  const [map, meta] = prepared ? [prepared.map, prepared.meta]
    : await Promise.all([_getRelationMap(remoteDbPath), _getDbMetadataCached(remoteDbPath, true)]);
  const targetName = map.idToName[targetId] || (map.entities?.[targetId] ? targetId : '');
  const entData = map.entities?.[targetName];
  if (!targetName || !entData) {
    if (!adding) return null;
    throw new Error('参照先トピックが見つかりません: ' + targetId);
  }
  const remotePtc = meta.property_types?.[remotePropName] || {};
  const isSingle = remotePtc.type === 'relation';
  const targetPath = _relationEntityPathFromMap(remoteDbPath, targetName, map);
  const vals = entData[remotePropName] || [];
  const adoptedVals = vals.filter(v => {
    const status = v?.status || '採用';
    return status === '採用' || status === '掲載済み';
  });
  const currentVal = adoptedVals[0];
  const currentIds = _splitRelationIdsForSync(currentVal?.value || '');
  if (adding && isSingle) {
    const conflictingIds = currentIds.filter(id => id && id !== sourceId);
    if (conflictingIds.length) {
      throw new Error('参照先トピックは既に別のトピックに紐づいています: ' + targetName);
    }
  }
  let nextIds = currentIds.slice();
  if (adding) {
    if (isSingle) nextIds = [sourceId];
    else if (!nextIds.includes(sourceId)) nextIds.push(sourceId);
  } else {
    nextIds = nextIds.filter(id => id !== sourceId);
  }
  if (currentVal && nextIds.join(', ') === currentIds.join(', ')) {
    return null;
  }
  if (!currentVal && !adding) return null;
  const snapshot = _bidirectionalValueSnapshot(currentVal);
  let changeKind = 'none';
  let createdResult = null;
  if (currentVal) {
    const valObj = {
      ...currentVal,
      property: currentVal.property || remotePropName,
      entry_path: currentVal.entry_path || targetPath,
    };
    if (nextIds.length === 0) {
      changeKind = 'deleted';
      await _apiPutValue(valObj, { _delete: true });
    } else {
      changeKind = 'updated';
      await _apiPutValue(valObj, { new_value: nextIds.join(', ') });
    }
  } else if (adding) {
    changeKind = 'created';
    createdResult = await _apiPostValue(targetPath, remotePropName, sourceId, '採用', '');
  }
  if (typeof _invalidateRelationTargetCaches === 'function') {
    _invalidateRelationTargetCaches(remoteDbPath);
  } else {
    _relationCache[remoteDbPath] = null;
  }
  return {
    undo: () => _restoreBidirectionalValueSnapshot(targetPath, remotePropName, snapshot, changeKind, createdResult),
  };
}

async function _applyBidirectionalRelationSync({ sourceDbPath, entityPath, propName, ptc, oldValue, newValue, sourceEntryId, preparedRemoteState }) {
  const cfg = _getBidirectionalRelationConfig(sourceDbPath, propName, ptc);
  if (!cfg || oldValue === newValue) {
    return null;
  }
  const sourceId = sourceEntryId || await _getRelationEntityId(sourceDbPath, entityPath);
  if (!sourceId) {
    return null;
  }
  const oldIds = _splitRelationIdsForSync(oldValue);
  const newIds = _splitRelationIdsForSync(newValue);
  const removed = oldIds.filter(id => !newIds.includes(id));
  const added = newIds.filter(id => !oldIds.includes(id));
  const rollbackOps = [];
  try {
    const prepared = preparedRemoteState ? await preparedRemoteState : null;
    if (prepared?.error) throw prepared.error;
    for (const targetId of removed) {
      const op = await _syncBidirectionalRemoteValue(cfg.remoteDbPath, targetId, cfg.remotePropName, sourceId, false, prepared);
      if (op?.undo) rollbackOps.push(op.undo);
    }
    for (const targetId of added) {
      const op = await _syncBidirectionalRemoteValue(cfg.remoteDbPath, targetId, cfg.remotePropName, sourceId, true, prepared);
      if (op?.undo) rollbackOps.push(op.undo);
    }
  } catch (err) {
    for (let i = rollbackOps.length - 1; i >= 0; i -= 1) {
      try {
        await rollbackOps[i]();
      } catch (rollbackErr) {
        console.warn('[db-relations] rollback failed:', rollbackErr);
      }
    }
    throw err;
  }
  return {
    ...cfg,
    sourceId,
    undo: async () => {
      for (let i = rollbackOps.length - 1; i >= 0; i -= 1) {
        await rollbackOps[i]();
      }
    },
  };
}
