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
    if (bytes) return { ...await _decodeIdentityCopyBody(options.documentPath || path, bytes), bytes };
    return { text: await provider.readText(path), bytes: null };
  }
  async function _decodeIdentityCopyBody(path, bytes) {
    const codec = window.MeldexDocumentPackage;
    if (codec?.formatForPath(path)) {
      const decoded = await codec.decode(path, bytes);
      return { text: decoded.content, attachments: decoded.attachments };
    }
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  }
  async function _encodeIdentityCopyBody(path, text, attachments) {
    const codec = window.MeldexDocumentPackage;
    if (codec?.formatForPath(path)) {
      if (!attachments) throw new Error('複製元の添付を確認できません');
      return codec.encode(path, text, attachments);
    }
    return new TextEncoder().encode(text);
  }
  function _isIdentityTextPath(path) {
    return !!window.MeldexDocumentPackage?.formatForPath(path)
      || /\.(?:md|mel-board|mel-scenario|mel-timer|mel-sheet|mel-form)$/i.test(String(path || ''));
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

  function _supportsDirectContentHashCopy(provider) {
    const Constructor = window.MeldexStorageAdapter?.DropboxStorageProvider;
    return typeof Constructor === 'function'
      && provider instanceof Constructor
      && !Object.prototype.hasOwnProperty.call(provider, 'uploadBytesConditional')
      && !Object.prototype.hasOwnProperty.call(provider, 'copyPath')
      && typeof window.MeldexDropboxContentHash === 'function';
  }

  // IDを先に生成し、providerのcreate-only CASで保存してreadbackする。
  async function _copyFileWithNewIdentityTransaction(provider, sourcePath, destPath, isFile, options = {}) {
    if (!isFile) return { handled: false };
    if (!_isIdentityTextPath(destPath)) return { handled: false };
    const docIdentity = window.MeldexDocumentIdentity;
    const directMode = _supportsDirectContentHashCopy(provider) && typeof provider.readBytesSnapshot === 'function';
    let source;
    if (directMode) {
      const formSnapshot = options.includeFormContent === true && /\.(?:mel-form|mfrm)$/i.test(sourcePath);
      const expected = formSnapshot && typeof provider.getMetadata === 'function'
        ? _providerObjectRevision(await provider.getMetadata(sourcePath))
        : null;
      const snapshot = await provider.readBytesSnapshot(sourcePath, {
        includeIdentity: true,
        skipMissingGuard: formSnapshot || options.skipMissingGuard === true,
      });
      if (expected?.id && expected?.rev
          && (snapshot.providerId !== expected.id || snapshot.revision !== expected.rev)) {
        throw Object.assign(new Error('複製元が更新されたため、再読込してから複製してください'), {
          status: 409, meldexCode: 'copy_source_changed',
        });
      }
      source = await _decodeIdentityCopyBody(sourcePath, snapshot.bytes);
    } else {
      source = await _readIdentityTextPreservingBytes(provider, sourcePath, {
        skipMissingGuard: options.includeFormContent === true && /\.(?:mel-form|mfrm)$/i.test(sourcePath),
        identitySnapshot: options.includeFormContent === true && /\.(?:mel-form|mfrm)$/i.test(sourcePath),
      });
    }
    const content = source.text;
    const fmt = docIdentity?.formatForPath?.(destPath, content);
    if (!fmt) return { handled: false };
    const result = docIdentity.regenerateDocumentId(content, fmt);
    if (!result?.changed || !result?.documentId) throw new Error('複製先のdocument_idを生成できません');
    if (typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('create-only保存を利用できないため複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_create_cas_unavailable';
      throw error;
    }
    const nextBytes = await _encodeIdentityCopyBody(destPath, result.text, source.attachments);
    if (directMode) {
      const expectedHash = await window.MeldexDropboxContentHash(nextBytes);
      let ownership = null;
      try {
        const written = await provider.uploadBytesConditional(destPath, nextBytes, null, { deferParentCreation: true });
        ownership = _providerObjectRevision(written);
        if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
        const actualHash = String(written?.content_hash || '').toLowerCase();
        if (actualHash && expectedHash && actualHash !== expectedHash) {
          throw new Error('複製先のcontent_hashが一致しません');
        }
        if (typeof options.persistPublishProof === 'function') {
          await options.persistPublishProof({
            provider_id: ownership.id,
            provider_rev: ownership.rev,
            manifest_digest: '',
            direct_publish: true,
          });
        }
        return {
          handled: true,
          ownership,
          publishedSnapshots: new Map([[destPath, { text: result.text, id: ownership.id, rev: ownership.rev }]]),
          ...(options.includeFormContent === true && fmt === 'form' && nextBytes.byteLength <= 2 * 1024 * 1024
            ? { form_content: { path: destPath, content: result.text, etag: ownership.rev } } : {}),
          rollback: () => _rollbackOwnedCloudCopy(provider, destPath, ownership),
        };
      } catch (err) {
        if (ownership?.id && ownership?.rev) {
          await _rollbackOwnedCloudCopy(provider, destPath, ownership);
        }
        throw err;
      }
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
        stagingPath, nextBytes, null,
      );
      const uploaded = _providerObjectRevision(written);
      const identityReadback = uploaded.id && uploaded.rev
        && typeof provider.readBytesIdentityFresh === 'function';
      ownership = identityReadback ? uploaded : await _providerObjectIdentity(provider, stagingPath, written);
      if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
      let readback, latest;
      if (identityReadback) {
        const snapshot = await provider.readBytesIdentityFresh(stagingPath);
        readback = (await _decodeIdentityCopyBody(destPath, snapshot.bytes)).text;
        latest = _providerObjectRevision(snapshot);
      } else {
        readback = (await _readIdentityTextPreservingBytes(provider, stagingPath, { documentPath: destPath })).text;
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
    }
  }

  async function _boundedCloudFolderManifest(provider, sourcePath, limit = 1000) {
    const rows = await _freshWalkEntries(provider, sourcePath, limit + 1);
    if (rows.length > limit) throw new Error('フォルダ複製の上限件数を超えています');
    return rows.map(row => ({
      path: row.path,
      kind: row.kind || row.handle?.kind || 'file',
      handle: row.handle || row,
      meta: row.meta || row.handle?.meta || null,
    }));
  }

  async function _copyCloudManifestFile(provider, row, sourceRoot, destRoot) {
    const relative = row.path.slice(sourceRoot.length).replace(/^\/+/, '');
    const destPath = _joinPath(destRoot, relative);
    let bytes;
    let expectedText = null;
    if (_isIdentityTextPath(destPath)) {
      const source = await _readIdentityTextPreservingBytes(provider, row.path);
      const sourceText = source.text;
      const fmt = window.MeldexDocumentIdentity?.formatForPath?.(destPath, sourceText);
      if (fmt) {
        const regenerated = window.MeldexDocumentIdentity.regenerateDocumentId(sourceText, fmt);
        if (!regenerated?.changed || !regenerated?.documentId) throw new Error('複製先のdocument_idを生成できません');
        expectedText = regenerated.text;
        bytes = await _encodeIdentityCopyBody(destPath, expectedText, source.attachments);
        if (bytes.byteLength > 8 * 1024 * 1024) throw new Error('identity対象textの複製上限を超えています');
      }
    }
    if (!bytes) {
      if (typeof provider?.copyPath !== 'function') throw new Error('binary streaming copyを利用できません');
      await provider.copyPath(row.path, destPath);
      const ownership = await _providerObjectIdentity(provider, destPath, null);
      if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
      return { path: destPath, ownership };
    }
    const written = await provider.uploadBytesConditional(destPath, bytes, null);
    const ownership = await _providerObjectIdentity(provider, destPath, written);
    if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
    if (expectedText != null
        && (await _readIdentityTextPreservingBytes(provider, destPath)).text !== expectedText) {
      await _rollbackOwnedCloudCopy(provider, destPath, ownership);
      throw new Error('複製先のidentity readbackが一致しません');
    }
    return { path: destPath, ownership };
  }

  async function _cloudFolderIdentityProof(provider, rootPath, prewalkedManifest = null, rootOwnershipHint = null) {
    const useFreshListedMeta = _supportsDirectContentHashCopy(provider);
    const root = (useFreshListedMeta && rootOwnershipHint?.id)
      ? rootOwnershipHint
      : await _providerObjectIdentity(provider, rootPath, null);
    if (!root.id) throw new Error('複製先folder IDを確認できません');
    const manifest = prewalkedManifest || await _boundedCloudFolderManifest(provider, rootPath);
    const rows = [{ path: '', kind: 'directory', id: root.id, rev: '' }];
    for (const row of manifest) {
      const listedIdentity = useFreshListedMeta && row.meta ? _providerObjectRevision(row.meta) : null;
      const identity = (listedIdentity?.id && (row.kind === 'directory' || listedIdentity.rev))
        ? listedIdentity
        : await _providerObjectIdentity(provider, row.path, row.handle);
      if (!identity.id || (row.kind !== 'directory' && !identity.rev)) {
        throw new Error('複製先folder manifest identityを確認できません');
      }
      rows.push({ path: row.path.slice(rootPath.length), kind: row.kind,
        id: identity.id, rev: row.kind === 'directory' ? '' : identity.rev });
    }
    return { provider_id: root.id, provider_rev: '',
      manifest_digest: await _cloudCopyDigest('', 'manifest', rows),
      manifest };
  }

  async function _rollbackOwnedCloudFolder(provider, files, directories) {
    const errors = [];
    for (const item of [...files].reverse()) {
      try { await _rollbackOwnedCloudCopy(provider, item.path, item.ownership); }
      catch (error) { errors.push(error); }
    }
    if (directories.some(item => !item.ownership?.rev)) {
      const root = directories[0];
      const orphanPayload = _cloudOrphanPayload(
        root.path, root.ownership, 'directory_revision_unavailable');
      if (errors.length) {
        errors[0].meldexOrphanStaging = orphanPayload;
        errors[0].meldexCode = errors[0].meldexCode || 'copy_staging_orphan_retained';
        throw errors[0];
      }
      const orphan = new Error('revision条件付きfolder削除を利用できないため孤立一時フォルダを保全しました');
      orphan.status = 503; orphan.meldexCode = 'copy_staging_orphan_retained';
      orphan.meldexOrphanStaging = orphanPayload;
      throw orphan;
    }
    for (const item of [...directories].reverse()) {
      try {
        const current = await _providerObjectIdentity(provider, item.path, null);
        const children = await _freshDirectEntries(provider, item.path);
        if (current.id !== item.ownership.id
            || (item.ownership.rev && current.rev !== item.ownership.rev) || children.length) {
          throw new Error('複製先フォルダが変更されたため自動補償を停止しました');
        }
        if (!item.ownership.rev || typeof provider.deletePathConditional !== 'function') {
          const orphan = new Error('revision条件付きfolder削除を利用できないため孤立一時フォルダを保全しました');
          orphan.status = 503; orphan.meldexCode = 'copy_staging_orphan_retained';
          orphan.meldexOrphanStaging = _cloudOrphanPayload(
            item.path, item.ownership, 'directory_revision_unavailable');
          throw orphan;
        }
        await provider.deletePathConditional(item.path, item.ownership.rev);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  }

  async function _copyFolderWithIdentityTransaction(provider, sourcePath, destPath, isDirectory, options = {}) {
    if (!isDirectory) return { handled: false };
    if (typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('create-only保存を利用できないためフォルダ複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_create_cas_unavailable';
      throw error;
    }
    const manifest = await _boundedCloudFolderManifest(provider, sourcePath);
    if (_supportsDirectContentHashCopy(provider) && typeof provider.readBytesSnapshot === 'function') {
      const hasIdentityText = manifest.some(row => row.kind !== 'directory' && _isIdentityTextPath(row.path));
      const publishedSnapshots = new Map();
      const publishedImageMeta = new Map();
      if (!hasIdentityText) {
        const copied = await provider.copyPath(sourcePath, destPath);
        const rootOwnership = _providerObjectRevision(copied?.metadata || null);
        if (!rootOwnership.id) throw new Error('複製先folder IDを確認できません');
        const finalProof = await _cloudFolderIdentityProof(provider, destPath, null, rootOwnership);
        const files = [];
        const directories = [{ path: destPath, ownership: rootOwnership }];
        for (const row of finalProof.manifest || []) {
          const idRev = _providerObjectRevision(row.meta || row.handle);
          if (row.kind === 'directory') {
            directories.push({ path: row.path, ownership: idRev });
          } else {
            files.push({ path: row.path, ownership: idRev });
            if (row.meta && /\.(?:apng|jpe?g|png|webp)$/i.test(row.path)) {
              publishedImageMeta.set(row.path, row.meta);
            }
          }
        }
        if (typeof options.persistPublishProof === 'function') {
          await options.persistPublishProof({
            provider_id: finalProof.provider_id,
            provider_rev: '',
            manifest_digest: finalProof.manifest_digest,
            direct_publish: true,
          });
        }
        return {
          handled: true,
          ownership: rootOwnership,
          manifest_digest: finalProof.manifest_digest,
          publishedSnapshots,
          publishedImageMeta,
          manifestEntries: finalProof.manifest,
          rollback: () => _rollbackOwnedCloudFolder(provider, files, directories),
        };
      }
      let files = [];
      let directories = [];
      try {
        if (await _freshPathExists(provider, destPath)) {
          throw new Error('複製先が既に存在します');
        }
        await _directoryHandle(provider, destPath, true);
        const cachedRoot = provider._metaCache instanceof Map ? provider._metaCache.get(_normalizeFolderPath(destPath)) : null;
        const rootOwnership = cachedRoot?.id ? _providerObjectRevision(cachedRoot) : await _providerObjectIdentity(provider, destPath, null);
        if (!rootOwnership.id) throw new Error('複製先folder IDを確認できません');
        directories.push({ path: destPath, ownership: rootOwnership });
        const dirRows = manifest.filter(row => row.kind === 'directory')
          .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
        for (const row of dirRows) {
          const relative = row.path.slice(sourcePath.length).replace(/^\/+/, '');
          const target = _joinPath(destPath, relative);
          await _directoryHandle(provider, target, true);
          const cachedDir = provider._metaCache instanceof Map ? provider._metaCache.get(_normalizeFolderPath(target)) : null;
          const dirOwnership = cachedDir?.id ? _providerObjectRevision(cachedDir) : await _providerObjectIdentity(provider, target, null);
          if (!dirOwnership.id) throw new Error('複製先folder IDを確認できません');
          directories.push({ path: target, ownership: dirOwnership });
        }
        const identityRows = [];
        const binaryRows = [];
        for (const row of manifest) {
          if (row.kind === 'directory') continue;
          const relative = row.path.slice(sourcePath.length).replace(/^\/+/, '');
          const target = _joinPath(destPath, relative);
          if (_isIdentityTextPath(target)) identityRows.push({ row, target });
          else binaryRows.push({ row, target });
        }
        let nextTextIdx = 0;
        const textWorker = async () => {
          while (nextTextIdx < identityRows.length) {
            const { row, target } = identityRows[nextTextIdx++];
            const snap = await provider.readBytesSnapshot(row.path, { includeIdentity: true, skipMissingGuard: true });
            const source = await _decodeIdentityCopyBody(row.path, snap.bytes);
            const sourceText = source.text;
            const fmt = window.MeldexDocumentIdentity?.formatForPath?.(target, sourceText);
            if (!fmt) {
              binaryRows.push({ row, target });
              continue;
            }
            const regenerated = window.MeldexDocumentIdentity.regenerateDocumentId(sourceText, fmt);
            if (!regenerated?.changed || !regenerated?.documentId) throw new Error('複製先のdocument_idを生成できません');
            const nextBytes = await _encodeIdentityCopyBody(target, regenerated.text, source.attachments);
            if (nextBytes.byteLength > 8 * 1024 * 1024) throw new Error('identity対象textの複製上限を超えています');
            const expectedHash = await window.MeldexDropboxContentHash(nextBytes);
            const written = await provider.uploadBytesConditional(target, nextBytes, null);
            const fileOwnership = _providerObjectRevision(written);
            if (!fileOwnership.id || !fileOwnership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
            if (written?.content_hash && String(written.content_hash).toLowerCase() !== expectedHash) {
              await _rollbackOwnedCloudCopy(provider, target, fileOwnership);
              throw new Error('複製先のcontent_hashが一致しません');
            }
            files.push({ path: target, ownership: fileOwnership });
            publishedSnapshots.set(target, { text: regenerated.text, id: fileOwnership.id, rev: fileOwnership.rev });
          }
        };
        await Promise.all(Array.from({ length: Math.min(6, identityRows.length) }, textWorker));
        if (binaryRows.length === 1) {
          const { row, target } = binaryRows[0];
          const copied = await provider.copyPath(row.path, target);
          const meta = copied?.metadata || null;
          const fileOwnership = meta ? _providerObjectRevision(meta) : await _providerObjectIdentity(provider, target, null);
          if (!fileOwnership.id || !fileOwnership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
          files.push({ path: target, ownership: fileOwnership });
          if (meta && /\.(?:apng|jpe?g|png|webp)$/i.test(target)) publishedImageMeta.set(target, meta);
        } else if (binaryRows.length >= 2 && typeof provider.copyPathsBatch === 'function') {
          const batchResults = await provider.copyPathsBatch(
            binaryRows.map(({ row, target }) => ({ from_path: row.path, to_path: target })),
            { autorename: false, createParent: false },
          );
          for (let idx = 0; idx < binaryRows.length; idx += 1) {
            const { target } = binaryRows[idx];
            const res = batchResults[idx];
            if (!res?.ok) throw res?.error || new Error(`バイナリ一括コピーに失敗しました: ${target}`);
            const fileOwnership = _providerObjectRevision(res.metadata);
            if (!fileOwnership.id || !fileOwnership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
            files.push({ path: target, ownership: fileOwnership });
            if (res.metadata && /\.(?:apng|jpe?g|png|webp)$/i.test(target)) {
              publishedImageMeta.set(target, res.metadata);
            }
          }
        }
        const finalProof = await _cloudFolderIdentityProof(provider, destPath, null, rootOwnership);
        if (typeof options.persistPublishProof === 'function') {
          await options.persistPublishProof({
            provider_id: finalProof.provider_id,
            provider_rev: '',
            manifest_digest: finalProof.manifest_digest,
            direct_publish: true,
          });
        }
        return {
          handled: true,
          ownership: rootOwnership,
          manifest_digest: finalProof.manifest_digest,
          publishedSnapshots,
          publishedImageMeta,
          manifestEntries: finalProof.manifest,
          rollback: () => _rollbackOwnedCloudFolder(provider, files, directories),
        };
      } catch (error) {
        try {
          await _rollbackOwnedCloudFolder(provider, files, directories);
        } catch (rollbackError) {
          if (rollbackError?.meldexOrphanStaging) {
            error.meldexOrphanStaging = rollbackError.meldexOrphanStaging;
            error.meldexCode = error.meldexCode || rollbackError.meldexCode;
          } else {
            throw rollbackError;
          }
        }
        throw error;
      }
    }
    const nonce = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const stagingPath = _joinPath(_dirname(destPath), `.${_basename(destPath)}.meldex-copy-${nonce}.tmp`);
    let files = [];
    let directories = [];
    let published = false;
    try {
      if (await _freshPathExists(provider, stagingPath) || await _freshPathExists(provider, destPath)) {
        throw new Error('複製先または一時保存先が既に存在します');
      }
      await _directoryHandle(provider, stagingPath, true);
      const rootOwnership = await _providerObjectIdentity(provider, stagingPath, null);
      if (!rootOwnership.id) throw new Error('複製先folder IDを確認できません');
      directories.push({ path: stagingPath, ownership: rootOwnership });
      for (const row of manifest) {
        const relative = row.path.slice(sourcePath.length).replace(/^\/+/, '');
        const target = _joinPath(stagingPath, relative);
        if (row.kind === 'directory') {
          await _directoryHandle(provider, target, true);
          const ownership = await _providerObjectIdentity(provider, target, null);
          if (!ownership.id) throw new Error('複製先folder IDを確認できません');
          directories.push({ path: target, ownership });
        } else {
          files.push(await _copyCloudManifestFile(provider, row, sourcePath, stagingPath));
        }
      }
      const stagingProof = await _cloudFolderIdentityProof(provider, stagingPath);
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({ provider_id: stagingProof.provider_id,
          provider_rev: stagingProof.provider_rev, manifest_digest: stagingProof.manifest_digest,
          staging_path: stagingPath });
      }
      if (typeof provider?.movePathNoReplace !== 'function') throw new Error('atomic no-replace folder publishを利用できません');
      if (await _freshPathExists(provider, destPath)) throw new Error('複製先が同時に作成されました');
      await provider.movePathNoReplace(stagingPath, destPath);
      published = true;
      const rebind = async item => {
        const path = destPath + item.path.slice(stagingPath.length);
        const current = await _providerObjectIdentity(provider, path, null);
        const isFile = Boolean(item.ownership.rev);
        if (current.id !== item.ownership.id || (isFile && current.rev !== item.ownership.rev)) {
          throw new Error('atomic publish後のprovider ID/revisionが一致しません');
        }
        return { path, ownership: current };
      };
      files = await Promise.all(files.map(rebind));
      directories = await Promise.all(directories.map(rebind));
      const finalProof = await _cloudFolderIdentityProof(provider, destPath);
      if (finalProof.provider_id !== stagingProof.provider_id
          || finalProof.manifest_digest !== stagingProof.manifest_digest) {
        throw new Error('atomic publish後のfolder manifestが一致しません');
      }
      return {
        handled: true, ownership: directories[0]?.ownership || null,
        manifest_digest: finalProof.manifest_digest,
        rollback: () => _rollbackOwnedCloudFolder(provider, files, directories),
      };
    } catch (error) {
      if (published) {
        files = files.map(item => ({ ...item, path: destPath + item.path.slice(stagingPath.length) }));
        directories = directories.map(item => ({ ...item, path: destPath + item.path.slice(stagingPath.length) }));
      }
      try {
        await _rollbackOwnedCloudFolder(provider, files, directories);
      } catch (rollbackError) {
        if (rollbackError?.meldexOrphanStaging) {
          error.meldexOrphanStaging = rollbackError.meldexOrphanStaging;
          error.meldexCode = error.meldexCode || rollbackError.meldexCode;
        } else {
          throw rollbackError;
        }
      }
      throw error;
    }
  }

  async function _copyPathWithIdentityTransaction(provider, sourcePath, destPath, kind, options = {}) {
    if (kind === 'directory') {
      return _copyFolderWithIdentityTransaction(provider, sourcePath, destPath, true, options);
    }
    const identityCopy = await _copyFileWithNewIdentityTransaction(
      provider, sourcePath, destPath, true, options,
    );
    if (identityCopy.handled) return identityCopy;
    if (_supportsDirectContentHashCopy(provider)) {
      const copied = await provider.copyPath(sourcePath, destPath);
      const meta = copied?.metadata || null;
      const ownership = meta ? _providerObjectRevision(meta) : await _providerObjectIdentity(provider, destPath, null);
      if (!ownership.id || !ownership.rev) throw new Error('binary copyのprovider ID/revisionを確認できません');
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({
          provider_id: ownership.id,
          provider_rev: ownership.rev,
          manifest_digest: '',
          direct_publish: true,
        });
      }
      return {
        handled: true,
        ownership,
        publishedImageMeta: meta ? new Map([[destPath, meta]]) : null,
        rollback: () => _rollbackOwnedCloudCopy(provider, destPath, ownership),
      };
    }
    if (typeof provider?.copyPath !== 'function' || typeof provider?.movePathNoReplace !== 'function') {
      throw new Error('atomic binary copyを利用できません');
    }
    const nonce = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const stagingPath = _joinPath(_dirname(destPath), `.${_basename(destPath)}.meldex-copy-${nonce}.tmp`);
    await provider.copyPath(sourcePath, stagingPath);
    const ownership = await _providerObjectIdentity(provider, stagingPath, null);
    if (!ownership.id || !ownership.rev) throw new Error('binary copyのprovider ID/revisionを確認できません');
    try {
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({ provider_id: ownership.id,
          provider_rev: ownership.rev, manifest_digest: '', staging_path: stagingPath });
      }
      await provider.movePathNoReplace(stagingPath, destPath);
      const published = await _providerObjectIdentity(provider, destPath, null);
      if (published.id !== ownership.id || published.rev !== ownership.rev) {
        throw new Error('binary copyのatomic publish結果が一致しません');
      }
      return { handled: true, ownership: published,
        rollback: () => _rollbackOwnedCloudCopy(provider, destPath, published) };
    } catch (error) {
      await _rollbackOwnedCloudCopy(provider, stagingPath, ownership);
      throw error;
    }
  }
/* gb-data-access-dropbox-fileops-conflict-backups.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される
 * 継続ファイル。IIFEはここでは開かない・閉じない。詳細は core.js 冒頭コメント参照)。
 *
 * 固有形式付随物廃止・管理データ一元化計画 Phase 0 監査ノート§5「切り出し範囲の
 * 決定」の②競合バックアップクラスタ(Dropbox自身の競合コピーの検出・
 * バックアップ)。
 *
 * 競合バックアップはファイル／フォルダ内容を管理レコードへ埋め込み、
 * `SystemStorageKind.CONFLICT_BACKUPS` へ保存する。ユーザーの保存場所に
 * `_meldex/conflict-backups` を新規作成・更新しない。
 */

function _isDropboxConflictName(name) {
  const normalized = String(name || '').toLowerCase();
  return /\([^)]*\bconflicted\s+copy\b[^)]*\)(?:\.[^.]*)?$/i.test(normalized)
    || /\([^)]*競合[^)]*コピー[^)]*\)(?:\.[^.]*)?$/.test(normalized);
}

function _originalPathForConflict(conflictPath) {
  const normalized = _normalizeFolderPath(conflictPath);
  const name = _basename(normalized);
  const match = /^(.*)\s+\((?:[^)]*conflicted\s+copy[^)]*|[^)]*競合[^)]*コピー[^)]*)\)(\.[^.]*)?$/i.exec(name);
  if (!match) return '';
  const originalName = `${match[1]}${match[2] || ''}`.trim();
  if (!originalName) return '';
  return _joinPath(_dirname(normalized), originalName);
}

function _conflictBackupStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function _bytesToManagedBase64(bytes) {
  let binary = '';
  const data = new Uint8Array(bytes || []);
  for (let offset = 0; offset < data.length; offset += 0x8000) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function _conflictObject(provider, sourcePath, snapshot = null) {
  const normalized = _normalizeFolderPath(sourcePath);
  if (snapshot && _normalizeFolderPath(snapshot.path) === normalized) {
    return {
      type: 'file',
      name: _basename(normalized),
      bytes_base64: _bytesToManagedBase64(snapshot.bytes),
    };
  }
  const entry = await _resolveEntryHandle(provider, normalized);
  if (!entry) return null;
  if (entry.kind === 'file') {
    const file = await entry.handle.getFile();
    return {
      type: 'file',
      name: _basename(normalized),
      bytes_base64: _bytesToManagedBase64(await file.arrayBuffer()),
    };
  }
  const children = [];
  for (const child of await _listDirectoryEntries(provider, normalized)) {
    children.push(await _conflictObject(provider, child.path || _joinPath(normalized, child.name)));
  }
  return { type: 'folder', name: _basename(normalized), children: children.filter(Boolean) };
}

async function _backupConflictSide(provider, kind, sourcePath, stamp, snapshot = null) {
  const normalized = _normalizeFolderPath(sourcePath);
  if (!normalized || !await _pathExists(provider, normalized)) return '';
  const adapter = await _managementAdapterForProvider(
    provider,
    window.MeldexSystemStorage.SystemStorageKind.CONFLICT_BACKUPS,
    normalized,
  );
  const documentId = `${_fnvFileId(normalized)}-${_randomId('c').replace(/[^a-z0-9]/gi, '').slice(-12)}`;
  await adapter.save(window.MeldexSystemStorage.SystemStorageKind.CONFLICT_BACKUPS, documentId, {
    kind,
    original_relative_path: normalized,
    created_at: stamp || _conflictBackupStamp(),
    object: await _conflictObject(provider, normalized, snapshot),
  });
  return `${window.MeldexSystemStorage.SystemStorageKind.CONFLICT_BACKUPS}/${documentId}`;
}

async function _conflictSnapshotSha256(bytes) {
  if (!globalThis.crypto?.subtle?.digest) {
    const error = new Error('競合世代の安全なhash確認に対応していません');
    error.status = 503;
    error.code = 'strict_cas_unavailable';
    throw error;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', view));
  return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
}

async function _readConflictSnapshot(provider, path) {
  if (typeof provider?.readBytesFresh !== 'function' || typeof provider?.uploadBytesConditional !== 'function') {
    const error = new Error('競合世代を固定する条件付き保存に対応していません');
    error.status = 503;
    error.code = 'strict_cas_unavailable';
    throw error;
  }
  const read = await provider.readBytesFresh(path);
  const bytes = read?.bytes instanceof Uint8Array ? read.bytes.slice() : new Uint8Array(read?.bytes || []);
  const revision = String(read?.revision || read?.rev || '').trim();
  if (!revision) {
    const error = new Error('競合ファイルの現在世代を確認できません');
    error.status = 503;
    error.code = 'strict_cas_unavailable';
    throw error;
  }
  return { path, bytes, revision, sha256: await _conflictSnapshotSha256(bytes),
    ...(read?.metadata?.id ? { providerId: read.metadata.id } : {}) };
}

function _resolvedConflictTombstone(bytes) {
  try {
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return payload?.meldex_resolved_conflict === 1 ? payload : null;
  } catch {
    return null;
  }
}

function _conflictSnapshotPreview(snapshot, maxChars) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(snapshot?.bytes || new Uint8Array()); }
  catch { return { content: '', truncated: false, length: 0 }; }
  const limit = Number(maxChars || 200000);
  return {
    content: text.length <= limit ? text : text.slice(0, limit),
    truncated: text.length > limit,
    length: text.length,
  };
