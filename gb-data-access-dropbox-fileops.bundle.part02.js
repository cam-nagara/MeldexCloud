      _rememberPendingMove(record.operation_id, scope || record.scope_id, intent);
    }
  }

  // The move route records a physically committed move whose related
  // updates continue after the response (in this tab or the worker).
  function _notePendingMove(operationId, scope, intent) {
    _rememberPendingMove(String(operationId || ''), scope, intent);
  }

  function _normalizeMovePath(path) { return String(path || '').replace(/^\/+|\/+$/g, ''); }

  // Previous locations of the file `providerId` (now at `path`) whose
  // path-bound records may not be relocated yet: its own pending moves, and
  // pending moves of a folder containing it.
  async function _pendingDeferredMovePaths(provider, providerId, path = '') {
    const current = _normalizeMovePath(path);
    const rows = [..._pendingDeferredMoves.values()].filter(row => (!row.isFolder && row.providerId === String(providerId || ''))
      || (row.isFolder && current && [row.source, row.destination].some(base => current.startsWith(base + '/'))));
    if (!rows.length) return [];
    const scope = await _cloudJournalScope(provider, _CLOUD_MOVE_OPERATION);
    const paths = [];
    for (const row of rows.filter(entry => entry.scope === scope)) {
      if (!row.isFolder) { paths.push(row.source, row.destination); continue; }
      for (const [from, to] of [[row.source, row.destination], [row.destination, row.source]]) {
        if (current.startsWith(from + '/')) paths.push(to + current.slice(from.length));
      }
    }
    return [...new Set(paths)];
  }

  // Folder moves whose compatibility alias is not published yet, as alias
  // rows bound to the storage boundary recorded before the physical move.
  function _pendingFolderAliasRows() {
    return [..._pendingDeferredMoves.values()].filter(row => row.isFolder && row.boundary).map(row => ({
      old_path: row.source, new_path: row.destination, provider_id: row.providerId,
      boundary: row.boundary, is_folder: true, pending: true,
    }));
  }

  function _cloudCopyJournalDocumentId(operation) {
    if (operation === _CLOUD_MOVE_OPERATION) return _cloudMoveJournalDocumentId;
    return operation === 'created-cloud-image-identity' ? _cloudImageJournalDocumentId : undefined;
  }

  function _cloudMoveJournalKind() {
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.BATCH_FILE_OPERATIONS;
    if (!kind) throw new Error('Cloud移動の保存種別を利用できません');
    return kind;
  }

  function _cloudJournalScope(provider, operation) {
    return operation === _CLOUD_MOVE_OPERATION
      ? _managementScopeIdentity(provider, _cloudMoveJournalKind())
      : _folderLinksManagementScope(provider);
  }

  function _normalizeCloudJournalOperations(raw, operation) {
    return _normalizeOutlinerOperations(raw, operation === _CLOUD_MOVE_OPERATION);
  }

  async function _readCloudCopyJournal(provider, operation, writeSession = null) {
    if (operation === _CLOUD_MOVE_OPERATION) {
      const { payload } = await _readManagementPayload(provider, _cloudMoveJournalKind(), _cloudMoveJournalDocumentId, writeSession || {});
      return { outliner_operations: _normalizeCloudJournalOperations(payload?.outliner_operations, operation) };
    }
    return _folderLinksStateForProvider(provider, _cloudCopyJournalDocumentId(operation), writeSession);
  }

  async function _updateCloudCopyJournal(provider, operation, updater, writeSession = null, expectedScope = null) {
    if (operation === _CLOUD_MOVE_OPERATION) {
      // Batch callers resolve the management boundary once before hashing all
      // entries. Reuse that snapshot here, but keep the CAS callback check
      // below: an account/workspace switch during hashing must still abort.
      const scope = expectedScope || await _cloudJournalScope(provider, operation);
      return _writeManagementPayload(provider, _cloudMoveJournalKind(), _cloudMoveJournalDocumentId, async current => {
        if (scope !== await _cloudJournalScope(provider, operation)) throw new Error('Cloud移動の保存先が変わりました');
        const state = { outliner_operations: _normalizeCloudJournalOperations(current?.outliner_operations, operation) };
        const records = _normalizeCloudJournalOperations(updater(state).outliner_operations, operation);
        if (records.some(record => record.scope_id !== scope)) throw new Error('Cloud移動の記録が管理範囲と一致しません');
        return { version: 1, outliner_operations: records };
      }, 5, writeSession || {});
    }
    if (!writeSession) return _updateFolderLinksStateForProvider(provider, updater, _cloudCopyJournalDocumentId(operation));
    // Only live copies of the same provider/scope/document share this session.
    // Collect updates that are already waiting when the fresh base arrives;
    // each member completes only after the combined CAS has been acknowledged.
    const queue = writeSession.journalUpdates || (writeSession.journalUpdates = []);
    const pending = new Promise((resolve, reject) => queue.push({ updater, resolve, reject }));
    if (!writeSession.journalDraining) {
      writeSession.journalDraining = true;
      void Promise.resolve().then(async () => {
        try {
          while (queue.length) {
            let batch = null;
            const errors = new Map();
            try {
              const saved = await _updateFolderLinksStateForProvider(provider, state => {
                batch ||= queue.splice(0);
                errors.clear();
                let next = state, accepted = 0;
                for (const item of batch) {
                  try { next = item.updater(structuredClone(next)); accepted++; }
                  catch (error) { errors.set(item, error); }
                }
                if (!accepted) throw new Error('複製履歴の更新を適用できません');
                return next;
              }, _cloudCopyJournalDocumentId(operation), writeSession);
              for (const item of batch) {
                if (errors.has(item)) item.reject(errors.get(item));
                else item.resolve(saved);
              }
            } catch (error) {
              // A failure before the updater ran (for example an account
              // switch) still rejects the requests waiting for this write.
              batch ||= queue.splice(0);
              for (const item of batch) item.reject(errors.get(item) || error);
            }
          }
        } finally { writeSession.journalDraining = false; }
      });
    }
    return pending;
  }

  function _canonicalCloudCopyValue(value) {
    if (Array.isArray(value)) return value.map(_canonicalCloudCopyValue);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, _canonicalCloudCopyValue(value[key])]));
  }

  async function _cloudCopyDigest(scope, operation, payload) {
    const encoded = new TextEncoder().encode(JSON.stringify(_canonicalCloudCopyValue({ scope, operation, payload })));
    const bytes = await crypto.subtle.digest('SHA-256', encoded);
    return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
  }

  async function _cloudCopyIdentity(provider, operationId, operation, payload) {
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    return _cloudCopyIdentityForScope(operationId, operation, payload, scope,
      _cloudCopyFlights.get(`${scope}\u0000${operationId}`)?.writeSession || null);
  }

  async function _cloudCopyIdentityForScope(operationId, operation, payload, scope, writeSession = null) {
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const key = `${scope}\u0000${operationId}`;
    const session = writeSession || _cloudCopyFlights.get(key)?.writeSession || null;
    return { scope, fingerprint: await _cloudCopyDigest(scope, operation, payload), key, writeSession: session };
  }

  function _assertCloudCopyRecord(record, operationId, operation, identity) {
    if (!record) return;
    if (record.operation_id !== operationId || record.operation !== operation
        || record.scope_id !== identity.scope || record.fingerprint !== identity.fingerprint) {
      const error = new Error('同じ operation_id を異なるCloudファイル操作へ再利用できません');
      error.status = 409; error.meldexCode = 'operation_id_conflict';
      throw error;
    }
  }

  function _pruneCloudCopyOperations(operations) {
    const terminal = operations.filter(record => record.state === 'completed' || record.state === 'failed');
    const keep = new Set(terminal.slice(-_CLOUD_COPY_COMPLETED_LIMIT));
    return operations.filter(record => (record.state !== 'completed' && record.state !== 'failed')
      || keep.has(record));
  }

  async function _withCloudCopyFlight(provider, operationId, operation, payload, task) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    const previous = _cloudCopyFlights.get(identity.key);
    if (previous) {
      if (previous.fingerprint !== identity.fingerprint) {
        const error = new Error('同じ operation_id を異なるCloudファイル操作へ再利用できません');
        error.status = 409; error.meldexCode = 'operation_id_conflict';
        throw error;
      }
      return previous.promise;
    }
    const journalDocument = _cloudCopyJournalDocumentId(operation) || '';
    const peer = [..._cloudCopyFlights.values()].find(flight => flight.provider === provider
      && flight.scope === identity.scope && flight.journalDocument === journalDocument);
    const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
    const browserStorage = BrowserStorageProvider && provider instanceof BrowserStorageProvider;
    const writeSession = browserStorage ? null : (peer?.writeSession || {});
    identity.writeSession = writeSession;
    const promise = Promise.resolve().then(() => task(identity));
    const record = { fingerprint: identity.fingerprint, promise, writeSession, provider, scope: identity.scope, journalDocument };
    _cloudCopyFlights.set(identity.key, record);
    try { return await promise; }
    finally { if (_cloudCopyFlights.get(identity.key) === record) _cloudCopyFlights.delete(identity.key); }
  }

  async function _loadCloudCopyOperation(provider, operationId, operation, payload, identity = null) {
    const resolved = identity || await _cloudCopyIdentity(provider, operationId, operation, payload);
    const state = await _readCloudCopyJournal(provider, operation, resolved.writeSession);
    const record = _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .find(row => row.operation_id === operationId) || null;
    _assertCloudCopyRecord(record, operationId, operation, resolved);
    return record;
  }

  async function _findCloudCopyOperation(provider, operationId, operation) {
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    const record = _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .find(row => row.operation_id === operationId && row.operation === operation && row.scope_id === scope);
    return record ? structuredClone(record) : null;
  }

  async function _findCloudMoveAliasIntents(provider, sourcePath, aliasScope) {
    const operation = _CLOUD_MOVE_OPERATION;
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloud移動の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    if (scope !== await _cloudJournalScope(provider, operation)) {
      throw new Error('旧パスの照合中にCloud移動の保存先が変わりました');
    }
    return state.outliner_operations
      .filter(row => row.scope_id === scope && row.intent.source === sourcePath
        && row.intent.kind === 'file' && row.intent.alias_scope === aliasScope)
      .map(row => ({ destination: row.intent.destination, providerId: row.intent.provider_id,
        completed: row.state === 'completed' || row.intent.reference_rewrite_pending === true }));
  }

  async function _listPreparedCloudCopyOperations(provider, operation, limit = 50, afterOperationId) {
    const bounded = Math.max(1, Math.min(50, Number(limit) || 50));
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    const prepared = _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .filter(record => (record.state === 'prepared' || record.state === 'awaiting_proof')
        && (!operation || record.operation === operation)
        && record.scope_id === scope);
    const page = typeof afterOperationId === 'string'
      ? prepared.filter(row => row.operation_id > afterOperationId).sort((a, b) => a.operation_id.localeCompare(b.operation_id))
      : prepared;
    const selected = page.slice(0, bounded).map(record => structuredClone(record));
    _notePendingDeferredMoves(selected, scope);
    return selected;
  }

  async function _listCloudMoveReferenceBatch(provider, batchId) {
    if (!/^[a-f0-9]{32}$/.test(String(batchId || ''))) throw new Error('一括参照更新のIDが不正です');
    const operation = _CLOUD_MOVE_OPERATION;
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloud移動の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    if (scope !== await _cloudJournalScope(provider, operation)) throw new Error('Cloudの保存先が変わりました');
    const rows = _normalizeCloudJournalOperations(state.outliner_operations, operation).filter(record =>
      record.operation === operation && record.scope_id === scope && record.state === 'prepared'
      && record.intent?.reference_rewrite_pending === true && record.intent.reference_batch_id === batchId);
    if (rows.length > 100) throw new Error('一括参照更新の記録件数が不正です');
    return rows.map(record => structuredClone(record));
  }

  async function _listCompletedCloudCopyOperations(provider, operation, limit = 512) {
    const bounded = Math.max(1, Math.min(_CLOUD_COPY_COMPLETED_LIMIT, Number(limit) || 512));
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    return _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .filter(record => record.state === 'completed'
        && (!operation || record.operation === operation)
        && record.scope_id === scope)
      .slice(-bounded)
      .map(record => structuredClone(record));
  }

  async function _listCloudCopyOperationsSnapshot(provider, operation, limit = 512, writeSession = null) {
    const bounded = Math.max(1, Math.min(_CLOUD_COPY_COMPLETED_LIMIT, Number(limit) || 512));
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation, writeSession);
    const rows = _normalizeCloudJournalOperations(state.outliner_operations, operation).filter(row =>
      (!operation || row.operation === operation) && row.scope_id === scope);
    return {
      prepared: rows.filter(row => row.state === 'prepared' || row.state === 'awaiting_proof').slice(0, bounded).map(row => structuredClone(row)),
      completed: rows.filter(row => row.state === 'completed').slice(-bounded).map(row => structuredClone(row)),
    };
  }

  // writeSession: a caller-owned CAS session reused by the following
  // updateIntent of the same operation (one conditional write, no re-read).
  async function _prepareCloudCopyOperation(provider, operationId, operation, payload, intent, identity = null, writeSession = null) {
    const resolved = identity || await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = null;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const previous = operations.find(row => row.operation_id === operationId) || null;
      _assertCloudCopyRecord(previous, operationId, operation, resolved);
      selected = previous || {
        operation_id: operationId, operation, fingerprint: resolved.fingerprint,
        scope_id: resolved.scope,
        state: intent?.operation_state === 'awaiting_proof' ? 'awaiting_proof' : 'prepared',
        intent: structuredClone(intent),
        saved_at: new Date().toISOString(),
      };
      return { ...state, outliner_operations: previous ? operations
        : _pruneCloudCopyOperations([...operations, selected]) };
    }, resolved.writeSession || writeSession);
    return selected;
  }

  async function _updateCloudCopyIntent(provider, operationId, operation, payload, intent, writeSession = null) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous || (previous.state !== 'prepared' && previous.state !== 'awaiting_proof')) {
        throw new Error('再開可能なCloudファイル操作履歴がありません');
      }
      const nextState = intent?.operation_state === 'proof_ready' ? 'prepared' : previous.state;
      operations[index] = {
        ...previous, state: nextState, intent: structuredClone(intent), saved_at: new Date().toISOString(),
      };
      return { ...state, outliner_operations: operations };
    }, identity.writeSession || writeSession);
    _notePendingDeferredMoves([{ operation_id: operationId, operation, state: 'prepared', intent }], identity.scope);
  }

  async function _updateCloudCopyIntentsBatch(provider, operation, entries) {
    if (!Array.isArray(entries) || !entries.length) throw new Error('Cloud batch intent is required');
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const seen = new Set();
    const resolvedEntries = [];
    for (const entry of entries) {
      const operationId = String(entry?.operationId || '');
      if (!operationId || seen.has(operationId)) {
        const error = new Error('Cloud batch intent operation_id is duplicated or missing');
        error.status = 409; error.meldexCode = 'journal_operation_id_duplicate';
        throw error;
      }
      seen.add(operationId);
      const resolved = await _cloudCopyIdentityForScope(operationId, operation, entry.payload, scope);
      resolvedEntries.push({ operationId, payload: entry.payload, intent: entry.intent, resolved });
    }
    const scopes = new Set(resolvedEntries.map(entry => entry.resolved.scope));
    if (scopes.size !== 1) {
      const error = new Error('Cloud batch journal mixes management scopes');
      error.status = 409; error.meldexCode = 'journal_scope_mixed';
      throw error;
    }
    const selected = new Map();
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const next = [...operations];
      for (const entry of resolvedEntries) {
        const index = next.findIndex(row => row.operation_id === entry.operationId);
        const previous = index < 0 ? null : next[index];
        _assertCloudCopyRecord(previous, entry.operationId, operation, entry.resolved);
        if (!previous || (previous.state !== 'prepared' && previous.state !== 'awaiting_proof')) {
          const error = new Error(previous?.state === 'completed'
            ? '完了済みのCloudファイル操作履歴は更新できません'
            : '再開可能なCloudファイル操作履歴がありません');
          error.status = 409; error.meldexCode = previous?.state === 'completed'
            ? 'journal_operation_completed' : 'journal_operation_not_prepared';
          throw error;
        }
        const updated = {
          ...previous,
          intent: structuredClone(entry.intent),
          saved_at: new Date().toISOString(),
        };
        next[index] = updated;
        selected.set(entry.operationId, structuredClone(updated));
      }
      return { ...state, outliner_operations: next };
    }, resolvedEntries[0].resolved.writeSession, scope);
    return [...selected.values()];
  }

  async function _failCloudCopyOperation(provider, operationId, operation, payload, reason) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous) throw new Error('再開可能なCloudファイル操作履歴がありません');
      if (previous.state === 'completed') return state;
      operations[index] = {
        ...previous, state: 'failed', failure_reason: String(reason || 'publish-failed'),
        saved_at: new Date().toISOString(),
      };
      return { ...state, outliner_operations: _pruneCloudCopyOperations(operations) };
    });
  }

  async function _rearmCloudCopyOperation(provider, operationId, operation, payload, publisherToken) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = null;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous) throw new Error('再開対象のCloudファイル操作履歴がありません');
      if (previous.state !== 'failed') {
        selected = previous;
        return state;
      }
      const intent = { ...previous.intent };
      delete intent.provider_id;
      delete intent.provider_rev;
      delete intent.sha256;
      delete intent.aftercare_in_progress;
      delete intent.aftercare_effects;
      intent.operation_state = 'awaiting_proof';
      intent.publisher_token = String(publisherToken || '');
      intent.claim_boundary = '';
      intent.aftercare_completed = [];
      selected = {
        ...previous, state: 'awaiting_proof', intent,
        failure_reason: '', saved_at: new Date().toISOString(),
      };
      operations[index] = selected;
      return { ...state, outliner_operations: operations };
    });
    return selected;
  }

  async function _completeCloudCopyOperation(provider, operationId, operation, payload, result) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = result;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous) throw new Error('prepared Cloudファイル操作履歴がありません');
      if (previous.state === 'completed') selected = previous.result;
      else {
        if (result?.ok !== true || result.operation_id !== operationId) throw new Error('Cloudファイル操作結果が不正です');
        operations[index] = { ...previous, state: 'completed', result: structuredClone(result),
          saved_at: new Date().toISOString() };
      }
      return { ...state, outliner_operations: _pruneCloudCopyOperations(operations) };
    }, identity.writeSession);
    _pendingDeferredMoves.delete(operationId);
    return selected;
  }

  // Batch callers prepare and complete many independent operations under one
  // management-document CAS. Each item still keeps its own fingerprint and
  // operation ID, so replay/Undo semantics remain per-item.
  async function _prepareCloudCopyOperationsBatch(provider, operation, entries, writeSession = null) {
    const prepared = new Map();
    const completed = new Map();
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const resolvedEntries = [];
    for (const entry of entries || []) {
      const operationId = String(entry?.operationId || '');
      if (!operationId) throw new Error('Cloud batch operation_id is required');
      const resolved = await _cloudCopyIdentityForScope(operationId, operation, entry.payload, scope);
      resolvedEntries.push({ ...entry, operationId, resolved });
    }
    const scopes = new Set(resolvedEntries.map(entry => entry.resolved.scope));
    if (scopes.size > 1) {
      const error = new Error('Cloud batch journal mixes management scopes');
      error.status = 409; error.meldexCode = 'journal_scope_mixed';
      throw error;
    }
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const next = [...operations];
      for (const entry of resolvedEntries) {
        const previous = next.find(row => row.operation_id === entry.operationId) || null;
        _assertCloudCopyRecord(previous, entry.operationId, operation, entry.resolved);
        if (previous) {
          if (previous.state === 'completed') completed.set(entry.operationId, structuredClone(previous.result));
          else prepared.set(entry.operationId, structuredClone(previous));
          continue;
        }
        const selected = {
          operation_id: entry.operationId, operation, fingerprint: entry.resolved.fingerprint,
          scope_id: entry.resolved.scope, state: entry.intent?.operation_state === 'awaiting_proof' ? 'awaiting_proof' : 'prepared',
          intent: structuredClone(entry.intent), saved_at: new Date().toISOString(),
        };
        next.push(selected);
        prepared.set(entry.operationId, structuredClone(selected));
      }
      return { ...state, outliner_operations: _pruneCloudCopyOperations(next) };
    }, writeSession, scope);
    return { prepared, completed };
  }

  async function _completeCloudCopyOperationsBatch(provider, operation, entries) {
    const selected = new Map();
    if (!entries?.length) return selected;
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const resolvedEntries = [];
    for (const entry of entries || []) {
      const operationId = String(entry?.operationId || '');
      const resolved = await _cloudCopyIdentityForScope(operationId, operation, entry.payload, scope);
      resolvedEntries.push({ ...entry, operationId, resolved });
    }
    const scopes = new Set(resolvedEntries.map(entry => entry.resolved.scope));
    if (scopes.size > 1) {
      const error = new Error('Cloud batch journal mixes management scopes');
      error.status = 409; error.meldexCode = 'journal_scope_mixed';
      throw error;
    }
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      for (const entry of resolvedEntries) {
        const index = operations.findIndex(row => row.operation_id === entry.operationId);
        const previous = index < 0 ? null : operations[index];
        _assertCloudCopyRecord(previous, entry.operationId, operation, entry.resolved);
        if (!previous) throw new Error('prepared Cloud batch operation history is missing');
        if (previous.state === 'completed') selected.set(entry.operationId, structuredClone(previous.result));
        else {
          if (entry.result?.ok !== true || entry.result.operation_id !== entry.operationId) throw new Error('Cloud batch result is invalid');
          const result = structuredClone(entry.result);
          operations[index] = { ...previous, state: 'completed', result, saved_at: new Date().toISOString() };
          selected.set(entry.operationId, result);
        }
      }
      return { ...state, outliner_operations: _pruneCloudCopyOperations(operations) };
    }, null, scope);
    for (const entry of resolvedEntries) _pendingDeferredMoves.delete(entry.operationId);
    return selected;
  }

  async function _runCloudCopyAftercare(provider, operationId, operation, payload, record, steps, checkpoint = null) {
    let intent = structuredClone(record.intent || {});
    const completed = new Set(Array.isArray(intent.aftercare_completed) ? intent.aftercare_completed : []);
    // 呼出元が対象形式から副作用なしと証明できる手順は、最初の保存へ完了をまとめる。
    for (const step of steps) {
      if (step.noop !== true) continue;
      completed.add(step.name);
      if (intent.aftercare_in_progress?.name === step.name) delete intent.aftercare_in_progress;
    }
    intent.aftercare_required = steps.map(step => step.name);
    intent.aftercare_completed = [...completed];
    // 最初の手順の開始と同時に必要な手順一覧を確定する。効果の実行前の保存は保つ。
    if (steps.every(step => completed.has(step.name))) {
      await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
    }
    for (const [stepIndex, step] of steps.entries()) {
      if (completed.has(step.name)) continue;
      const inProgress = intent.aftercare_in_progress || null;
      if (inProgress && inProgress.name !== step.name) throw new Error('Cloud aftercareの実行中stepが一致しません');
      let current = null;
      if (checkpoint) {
        current = await checkpoint();
        const expected = intent.aftercare_manifest_digest || intent.manifest_digest;
        if (expected && current.manifest_digest !== expected && !inProgress) {
          throw Object.assign(new Error('Cloud folderがaftercare前に変更されています'), { status: 409 });
        }
      }
      const effect = intent.aftercare_effects?.[step.name] || null;
      if (inProgress) {
        const before = String(inProgress.before_manifest_digest || '');
        const currentDigest = String(current?.manifest_digest || '');
        if (effect && currentDigest === String(effect.after_manifest_digest || '')) {
          completed.add(step.name);
          intent.aftercare_completed = [...completed];
          if (checkpoint) intent.aftercare_manifest_digest = currentDigest;
          delete intent.aftercare_in_progress;
          await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
          continue;
        }
        if (checkpoint && currentDigest !== before) {
          throw Object.assign(new Error('実行中Cloud aftercareの前後manifestを証明できません'), { status: 409 });
        }
      }
      if (!inProgress) {
        intent.aftercare_in_progress = { name: step.name,
          before_manifest_digest: String(current?.manifest_digest || '') };
        await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
      }
      await step.run();
      const after = checkpoint ? await checkpoint() : null;
      intent.aftercare_effects = { ...(intent.aftercare_effects || {}),
        [step.name]: {
          before_manifest_digest: String(intent.aftercare_in_progress?.before_manifest_digest || ''),
          after_manifest_digest: String(after?.manifest_digest || ''),
        } };
      completed.add(step.name);
      intent.aftercare_completed = [...completed];
      if (checkpoint) intent.aftercare_manifest_digest = after.manifest_digest;
      const next = steps.slice(stepIndex + 1).find(candidate => !completed.has(candidate.name));
      if (next) intent.aftercare_in_progress = { name: next.name,
        before_manifest_digest: String(after?.manifest_digest || '') };
      else delete intent.aftercare_in_progress;
      await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
    }
    return { ...record, intent };
  }

  // Move transport retry state is intentionally separate from the durable copy journal.
  // It only reuses an operation when the caller supplied a provider identity and the
  // current authenticated storage boundary can be proven again.
  const _moveTransportPending = new Map();
  const _MOVE_TRANSPORT_TTL_MS = 10 * 60 * 1000;
  const _moveTransportNow = () => Date.now();
  const _moveTransportId = () => {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID().replace(/-/g, '').toLowerCase();
    return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.replace(/[^a-f0-9]/gi, '').toLowerCase().padEnd(32, '0').slice(0, 32);
  };
  const _moveTransportIdentity = value => /^id:.+$/i.test(String(value || ''));
  async function _moveTransportSnapshot() {
    const auth = window.MeldexDropboxAuth;
    const provider = window.MeldexStorageAdapter?.getProvider?.() || window.MeldexDropboxProvider;
    if (!auth?.getSession || !provider?._dropboxLocation) return null;
    const session = await Promise.resolve().then(() => auth.getSession()).catch(() => null);
    if (!session) return null;
    const describe = await Promise.resolve().then(() => provider.describe?.()).catch(() => null);
    const vaultPath = await Promise.resolve(auth.getVaultPath?.() ?? provider.getVaultPath?.()).catch(() => null);
    const rootInfo = session.root_info || session.rootInfo || session.account?.root_info || session.account?.rootInfo || null;
    const accountId = String(session.accountId || session.account?.account_id || session.account_id || '');
    const namespaceKind = String(auth.getVaultNamespaceKind?.() || 'home');
    const namespaceId = namespaceKind === 'team_root'
      ? String(rootInfo?.root_namespace_id || rootInfo?.rootNamespaceId || '')
      : String(rootInfo?.home_namespace_id || rootInfo?.homeNamespaceId || rootInfo?.root_namespace_id || rootInfo?.rootNamespaceId || '');
    const rootLocation = await Promise.resolve().then(() => provider._dropboxLocation('')).catch(() => null);
    const resolvedKind = String(rootLocation?.namespaceKind || namespaceKind);
    const boundary = String(describe?.boundary || describe?.namespace_kind || describe?.namespaceKind || resolvedKind);
    if (!accountId || !namespaceId || !boundary || !String(vaultPath || '') || resolvedKind !== namespaceKind) return null;
    return { accountId, namespace: `${namespaceKind}:${namespaceId}`, namespaceKind, boundary, vaultPath: String(vaultPath), provider };
  }
  function _moveTransportContext(snapshot, body, item = null) {
    const value = item ? { ...(body || {}), ...item } : (body || {});
    const expected = value.expected_provider_id;
    if (!snapshot || !_moveTransportIdentity(expected)) return null;
    const source = String(value.path || value.source || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const destination = String(value.dest_folder ?? value.destination_folder ?? value.destination ?? '')
      .replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!source) return null;
    let sourceLocation, destinationLocation;
    try {
      sourceLocation = snapshot.provider._dropboxLocation(source);
      const leaf = source.replace(/\/+$/, '').split('/').pop() || '';
      destinationLocation = snapshot.provider._dropboxLocation([destination, leaf].filter(Boolean).join('/'));
    } catch (_) { return null; }
    if (!sourceLocation || !destinationLocation) return null;
    const sourceNamespace = String(sourceLocation.namespaceKind || '');
    const destinationNamespace = String(destinationLocation.namespaceKind || '');
    if (sourceNamespace !== snapshot.namespaceKind || destinationNamespace !== snapshot.namespaceKind) return null;
    return { accountId: snapshot.accountId, namespace: snapshot.namespace, boundary: snapshot.boundary,
      vaultPath: snapshot.vaultPath, source: sourceLocation.path || source, destination: destinationLocation.path || destination,
      expectedProviderId: String(expected) };
  }
  function _moveTransportPrepare(endpoint, body, context, batchIndex = null, batchSize = null) {
    if (body?.operation_id) return { body, key: null, operationId: String(body.operation_id) };
    if (!context) {
      return { body: { ...(body || {}), operation_id: _moveTransportId() }, key: null, operationId: null };
    }
    const key = JSON.stringify({ endpoint, accountId: context.accountId, namespace: context.namespace,
      boundary: context.boundary, vaultPath: context.vaultPath, source: context.source, destination: context.destination,
      expectedProviderId: context.expectedProviderId, batchIndex, batchSize, body: _canonicalCloudCopyValue(body) });
    const current = _moveTransportPending.get(key);
    const now = _moveTransportNow();
    const operationId = current && current.expiresAt > now ? current.operationId : _moveTransportId();
    _moveTransportPending.set(key, { operationId, expiresAt: now + _MOVE_TRANSPORT_TTL_MS });
    while (_moveTransportPending.size > 256) _moveTransportPending.delete(_moveTransportPending.keys().next().value);
    return { body: { ...body, operation_id: operationId }, key, operationId };
  }
  function _moveTransportFinish(entry) {
    if (!entry?.key) return;
    const current = _moveTransportPending.get(entry.key);
    if (current?.operationId === entry.operationId) _moveTransportPending.delete(entry.key);
  }
  function _moveTransportDefinitiveStatus(status) {
    const code = Number(status);
    return Number.isFinite(code) && code >= 400 && code < 500 && ![408, 429, 499].includes(code);
  }
  function _moveTransportFinishResponse(data, entries, isBatch = false) {
    if (!Array.isArray(entries)) return;
    if (!isBatch) { if (data?.ok === true) entries.forEach(_moveTransportFinish); return; }
    const results = Array.isArray(data?.results) ? data.results : [];
    entries.forEach(entry => {
      const result = results[entry.index];
      if (result?.ok === true || _moveTransportDefinitiveStatus(result?.status)) _moveTransportFinish(entry);
    });
  }
  const _moveTransportClear = () => _moveTransportPending.clear();
  for (const name of ['meldex:dropbox-auth-session-changed', 'meldex:workspaces-changed',
    'meldex:batch-paths-renamed', 'meldex:file-path-renamed', 'meldex:mode-changed']) {
    window.addEventListener?.(name, _moveTransportClear);
  }
  window.MeldexCloudMoveOperationRequests = Object.freeze({
    snapshot: _moveTransportSnapshot,
    context: _moveTransportContext,
    prepare: _moveTransportPrepare,
    finish: _moveTransportFinish,
    finishResponse: _moveTransportFinishResponse,
    definitiveStatus: _moveTransportDefinitiveStatus,
    clear: _moveTransportClear,
  });

  window.MeldexCloudCopyOperationJournal = Object.freeze({
    withFlight: _withCloudCopyFlight,
    scope: _cloudJournalScope,
    load: _loadCloudCopyOperation,
    find: _findCloudCopyOperation,
    findMoveAliasIntents: _findCloudMoveAliasIntents,
    listPrepared: _listPreparedCloudCopyOperations,
    listMoveReferenceBatch: _listCloudMoveReferenceBatch,
    listCompleted: _listCompletedCloudCopyOperations,
    snapshot: _listCloudCopyOperationsSnapshot,
    prepare: _prepareCloudCopyOperation,
    updateIntent: _updateCloudCopyIntent,
    pendingDeferredMovePaths: _pendingDeferredMovePaths,
    pendingFolderAliasRows: _pendingFolderAliasRows,
    notePendingMove: _notePendingMove,
    // Read the move journal into a caller-owned CAS session while other
    // pre-move checks run; the following prepare writes without a re-read.
    prefetch: (provider, operation, writeSession) => _readCloudCopyJournal(provider, operation, writeSession),
    updateIntentsBatch: _updateCloudCopyIntentsBatch,
    complete: _completeCloudCopyOperation,
    prepareBatch: _prepareCloudCopyOperationsBatch,
    completeBatch: _completeCloudCopyOperationsBatch,
    fail: _failCloudCopyOperation,
    rearm: _rearmCloudCopyOperation,
    runAftercare: _runCloudCopyAftercare,
  });
/* Stable identity copy transaction helpers. This continuation file is loaded
 * inside the gb-data-access-dropbox-fileops IIFE after the operation journal. */
  async function _freshProviderStat(provider, path, options = {}) {
    if (typeof provider?.refreshMetadata === 'function') {
      return options.skipMissingGuard ? provider.refreshMetadata(path, options) : provider.refreshMetadata(path);
    } else if (typeof provider?.statPathFresh === 'function') {
      return provider.statPathFresh(path);
    }
    const error = new Error('fresh provider identityを取得できないため安全に停止しました');
    error.status = 503; error.meldexCode = 'fresh_provider_identity_unavailable';
    throw error;
  }
  async function _providerObjectIdentity(provider, path, fallback, options) {
    const value = await _freshProviderStat(provider, path, options);
    return _providerObjectRevision(value);
  }
  async function _freshPathExists(provider, path) {
    return Boolean(await _freshProviderStat(provider, path, { skipMissingGuard: true }));
  }
  async function _freshWalkEntries(provider, path, limit = 1000) {
    if (typeof provider?.walkEntriesFresh !== 'function') {
      const error = new Error('fresh provider listingを取得できないため安全に停止しました');
      error.status = 503; error.meldexCode = 'fresh_provider_listing_unavailable';
      throw error;
    }
    return provider.walkEntriesFresh(path, { maxEntries: limit, maxPathBytes: 4 * 1024 * 1024 });
  }
  async function _freshDirectEntries(provider, path, limit = 1000) {
    const normalized = _normalizeFolderPath(path);
    return (await _freshWalkEntries(provider, normalized, limit))
      .filter(row => _dirname(row.path) === normalized)
      .map(row => ({ ...row, name: row.name || _basename(row.path), handle: row.handle || row }));
  }
  async function _readIdentityTextPreservingBytes(provider, path, options = {}) {
    let bytes = null;
    if (options.identitySnapshot && typeof provider?.getMetadata === 'function' && typeof provider?.readBytesIdentityFresh === 'function') {
      const expected = _providerObjectRevision(await provider.getMetadata(path));
      if (expected.id && expected.rev) {
        const snapshot = await provider.readBytesIdentityFresh(path), actual = _providerObjectRevision(snapshot);
        if (actual.id !== expected.id || actual.rev !== expected.rev) {
          throw Object.assign(new Error('複製元が更新されたため、再読込してから複製してください'), { status: 409, meldexCode: 'copy_source_changed' });
        }
        bytes = snapshot.bytes;
        if (!bytes) throw new Error('複製元の本文を確認できません');
      }
    }
    if (!bytes && typeof provider?.readBytesIdentityFresh === 'function') {
      const snapshot = await provider.readBytesIdentityFresh(path);
      const identity = _providerObjectRevision(snapshot);
      if (!snapshot?.bytes || !identity.id || !identity.rev) {
        throw Object.assign(new Error('本文とprovider identityの確認済み読込を利用できません'), {
          status: 503, meldexCode: 'strict_identity_readback_unavailable',
        });
      }
      bytes = snapshot.bytes;
    } else if (!bytes && typeof provider?.readBytesFresh === 'function') {
      bytes = (await provider.readBytesFresh(path, options))?.bytes || null;
    } else if (!bytes && typeof provider?.downloadAsFile === 'function') {
      bytes = new Uint8Array(await (await provider.downloadAsFile(path)).arrayBuffer());
    }
    if (bytes) return {
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), bytes,
    };
    return { text: await provider.readText(path), bytes: null };
  }
  function _isIdentityTextPath(path) {
    return /\.(?:md|mel-board|mel-scenario|mel-timer|mel-sheet|mel-form)$/i.test(String(path || ''));
  }
  function _cloudOrphanPayload(path, ownership, reason) {
    const providerId = ownership?.id || '';
    const providerRev = ownership?.rev || '';
    return {
      path, provider_id: providerId, provider_rev: providerRev,
      manifest_digest: '', proof: { provider_id: providerId, provider_rev: providerRev },
      reason,
    };
  }
  function _attachCloudOrphan(error, path, ownership, reason) {
    error.meldexOrphanStaging = _cloudOrphanPayload(path, ownership, reason);
    error.meldexCode = error.meldexCode || 'copy_staging_orphan_retained';
    return error;
  }
  async function _rollbackOwnedCloudCopy(provider, destPath, ownership) {
    const current = await _providerObjectIdentity(provider, destPath, null);
    if (!ownership?.id || !ownership?.rev || current.id !== ownership.id || current.rev !== ownership.rev) {
      const error = new Error('複製先が作成後に変更されたため自動補償を停止しました');
      error.status = 409; error.meldexCode = 'copy_rollback_ownership_conflict';
      throw error;
    }
    if (typeof provider.deletePathConditional !== 'function') {
      const error = new Error('revision条件付き削除を利用できないため自動補償を停止しました');
      error.status = 503; error.meldexCode = 'copy_rollback_strict_cas_unavailable';
      throw _attachCloudOrphan(error, destPath, ownership, 'strict_conditional_delete_unavailable');
    }
    try {
      await provider.deletePathConditional(destPath, ownership.rev);
    } catch (error) {
      if (Number(error?.status || 0) === 503) {
        throw _attachCloudOrphan(error, destPath, ownership, 'strict_conditional_delete_failed');
      }
      throw error;
    }
  }

  // IDを先に生成し、providerのcreate-only CASで保存してreadbackする。
  async function _copyFileWithNewIdentityTransaction(provider, sourcePath, destPath, isFile, options = {}) {
    if (!isFile) return { handled: false };
    if (!_isIdentityTextPath(destPath)) return { handled: false };
    const docIdentity = window.MeldexDocumentIdentity;
    const content = (await _readIdentityTextPreservingBytes(provider, sourcePath, {
      skipMissingGuard: options.includeFormContent === true && /\.mel-form$/i.test(sourcePath),
      identitySnapshot: options.includeFormContent === true && /\.mel-form$/i.test(sourcePath),
    })).text;
    const fmt = docIdentity?.formatForPath?.(destPath, content);
    if (!fmt) return { handled: false };
    const result = docIdentity.regenerateDocumentId(content, fmt);
    if (!result?.changed || !result?.documentId) throw new Error('複製先のdocument_idを生成できません');
    if (typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('create-only保存を利用できないため複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_create_cas_unavailable';
      throw error;
    }
    if (typeof provider?.movePathNoReplace !== 'function') {
      const error = new Error('atomic no-replace publishを利用できないため複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_move_cas_unavailable';
      throw error;
    }
    const nonce = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const stagingPath = _joinPath(_dirname(destPath), `.${_basename(destPath)}.meldex-copy-${nonce}.tmp`);
    let ownership = null;
    let published = false;
    try {
      const written = await provider.uploadBytesConditional(
        stagingPath, new TextEncoder().encode(result.text), null,
      );
      const uploaded = _providerObjectRevision(written);
      const identityReadback = uploaded.id && uploaded.rev
        && typeof provider.readBytesIdentityFresh === 'function';
      ownership = identityReadback ? uploaded : await _providerObjectIdentity(provider, stagingPath, written);
      if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
      let readback, latest;
      if (identityReadback) {
        const snapshot = await provider.readBytesIdentityFresh(stagingPath);
        readback = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes);
        latest = _providerObjectRevision(snapshot);
      } else {
        readback = (await _readIdentityTextPreservingBytes(provider, stagingPath)).text;
        latest = await _providerObjectIdentity(provider, stagingPath, null);
      }
      const readbackId = docIdentity.readDocumentId(readback, fmt);
      if (readback !== result.text || readbackId !== result.documentId
        || latest.id !== ownership.id || latest.rev !== ownership.rev) {
        throw new Error('複製先のidentity/revision readbackが一致しません');
      }
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({ provider_id: ownership.id,
          provider_rev: ownership.rev, manifest_digest: '', staging_path: stagingPath });
      }
      await provider.movePathNoReplace(stagingPath, destPath);
      published = true;
      const finalOwnership = await _providerObjectIdentity(provider, destPath, null, { skipMissingGuard: !!identityReadback });
      if (finalOwnership.id !== ownership.id || finalOwnership.rev !== ownership.rev) {
        throw new Error('atomic publish後のprovider ID/revisionが一致しません');
      }
      return {
        handled: true, ownership: finalOwnership,
        ...(options.includeFormContent === true && fmt === 'form'
          && new TextEncoder().encode(readback).byteLength <= 2 * 1024 * 1024
          ? { form_content: { path: destPath, content: readback, etag: finalOwnership.rev } } : {}),
        rollback: () => _rollbackOwnedCloudCopy(provider, destPath, ownership),
      };
    } catch (err) {
      if (ownership?.id && ownership?.rev) {
        await _rollbackOwnedCloudCopy(provider, published ? destPath : stagingPath, ownership);
      }
      throw err;
