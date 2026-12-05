/* Cloud image identity aftercare. Cloud binary objects are read-only here. */
(function () {
  'use strict';
  if (window.MeldexCreatedImageIdentityAftercare) return;

  const IMAGE_SUFFIXES = new Set(['.apng', '.jpeg', '.jpg', '.png', '.webp']);
  const OPERATION = 'created-cloud-image-identity';
  const DRAIN_LIMIT = 50;
  const drainFlights = new WeakMap();
  const foregroundUploads = new WeakMap();

  function beginUpload(provider) {
    let active = foregroundUploads.get(provider);
    if (!active) {
      active = { count: 0 };
      active.done = new Promise(resolve => { active.finish = resolve; });
      foregroundUploads.set(provider, active);
    }
    active.count++;
    return () => {
      if (--active.count) return;
      foregroundUploads.delete(provider);
      active.finish();
    };
  }

  function imagePath(path) {
    const match = String(path || '').toLowerCase().match(/\.[^.\/]+$/);
    return Boolean(match && IMAGE_SUFFIXES.has(match[0]));
  }

  function bytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw new TypeError('Cloud画像bytesが不正です');
  }

  function sameBytes(left, right) {
    if (left.byteLength !== right.byteLength) return false;
    for (let index = 0; index < left.byteLength; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }

  const HASH_BLOCK_BYTES = 4 * 1024 * 1024;

  async function rawSha256(value) {
    const result = await crypto.subtle.digest('SHA-256', value);
    return Array.from(new Uint8Array(result), item => item.toString(16).padStart(2, '0')).join('');
  }

  async function dropboxContentHash(value) {
    const raw = bytes(value);
    const blockCount = Math.ceil(raw.byteLength / HASH_BLOCK_BYTES);
    const concat = new Uint8Array(blockCount * 32);
    for (let index = 0; index < blockCount; index += 1) {
      const start = index * HASH_BLOCK_BYTES;
      const slice = raw.subarray(start, Math.min(start + HASH_BLOCK_BYTES, raw.byteLength));
      const blockDigest = await crypto.subtle.digest('SHA-256', slice);
      concat.set(new Uint8Array(blockDigest), index * 32);
    }
    const overall = await crypto.subtle.digest('SHA-256', concat);
    return Array.from(new Uint8Array(overall), item => item.toString(16).padStart(2, '0')).join('');
  }

  async function digest(value) {
    return rawSha256(value);
  }

  function normalizeRelativeLookupPath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
  }

  function providerRevision(value) {
    const meta = value?.meta || value || {};
    return {
      id: String(meta.id || meta.provider_id || ''),
      rev: String(meta.rev || meta.revision || meta.etag || meta.content_hash || ''),
      contentHash: String(meta.content_hash || '').toLowerCase(),
    };
  }

  function extractContentHashProof(metaValue, expectedContentHash = '', resolvedSha256 = '') {
    const identity = providerRevision(metaValue);
    if (!identity.id || !identity.rev || !/^[a-f0-9]{64}$/.test(identity.contentHash)) return null;
    if (expectedContentHash && identity.contentHash !== expectedContentHash) {
      throw Object.assign(
        new Error('Dropbox画像content_hashがprepared intentと一致しません'),
        { status: 409, meldexCode: 'created_image_pending_blocked' },
      );
    }
    return {
      id: identity.id,
      rev: identity.rev,
      sha256: resolvedSha256 || identity.contentHash,
      contentHash: identity.contentHash,
      fromContentHash: true,
    };
  }

  function typedProvider(provider) {
    const Constructor = window.MeldexStorageAdapter?.DropboxStorageProvider;
    if (typeof Constructor !== 'function' || !(provider instanceof Constructor)) {
      throw new Error('DropboxStorageProvider以外ではCloud画像identityを記録できません');
    }
    return provider;
  }

  async function freshObject(provider, path, expectedBytes = null, expectedSha256 = '', { forceDownload = false, expectedContentHash = '' } = {}) {
    const rawMeta = typeof provider.refreshMetadata === 'function'
      ? await provider.refreshMetadata(path)
      : (typeof provider.statPathFresh === 'function' ? await provider.statPathFresh(path) : null);
    if (!forceDownload && !expectedBytes && (!expectedSha256 || expectedContentHash)) {
      const hashProof = extractContentHashProof(rawMeta, expectedContentHash, expectedSha256);
      if (hashProof) return hashProof;
    }
    if (typeof provider.readBytesFresh !== 'function') {
      throw new Error('Dropbox bytes fresh read契約を利用できません');
    }
    const read = await provider.readBytesFresh(path);
    const actualBytes = bytes(read?.bytes);
    const afterMeta = rawMeta || (typeof provider.statPathFresh === 'function' ? await provider.statPathFresh(path) : null);
    const identity = providerRevision(afterMeta);
    if (!identity.id || !identity.rev || String(read?.revision || '') !== identity.rev) {
      throw Object.assign(new Error('Dropbox画像のprovider identityが安定していません'), { status: 409 });
    }
    if (expectedBytes && !sameBytes(actualBytes, expectedBytes)) {
      throw Object.assign(new Error('Dropbox画像bytesがpublish後に変更されています'), { status: 409 });
    }
    const sha256 = await digest(actualBytes);
    if (expectedSha256 && sha256 !== expectedSha256) {
      throw Object.assign(
        new Error('Dropbox画像bytesがprepared intentと一致しません'),
        { status: 409, meldexCode: 'created_image_pending_blocked' },
      );
    }
    return { id: identity.id, rev: identity.rev, sha256, contentHash: identity.contentHash, rawBytes: actualBytes };
  }

  async function freshPreparedObject(provider, intent, verifiedUploadProof = null) {
    if (verifiedUploadProof
        && verifiedUploadProof.id === intent.provider_id
        && verifiedUploadProof.rev === intent.provider_rev
        && verifiedUploadProof.sha256 === intent.sha256) {
      return verifiedUploadProof;
    }
    const rawMeta = typeof provider.refreshMetadata === 'function'
      ? await provider.refreshMetadata(intent.source_locator)
      : (typeof provider.statPathFresh === 'function'
        ? await provider.statPathFresh(intent.source_locator) : null);
    const metaIdentity = providerRevision(rawMeta);
    const wantedContentHash = String(intent.content_hash || intent.expected_content_hash || '').toLowerCase();
    if (/^[a-f0-9]{64}$/.test(metaIdentity.contentHash) && /^[a-f0-9]{64}$/.test(wantedContentHash)) {
      if (!metaIdentity.id || !metaIdentity.rev
          || metaIdentity.id !== intent.provider_id
          || metaIdentity.rev !== intent.provider_rev
          || metaIdentity.contentHash !== wantedContentHash) {
        throw Object.assign(
          new Error('pending Cloud画像のprovider ID/rev/content_hashが一致しません'),
          { status: 409, meldexCode: 'created_image_pending_blocked' },
        );
      }
      return { id: metaIdentity.id, rev: metaIdentity.rev, sha256: intent.sha256, contentHash: metaIdentity.contentHash };
    }
    if (typeof provider.readBytesFresh !== 'function') {
      throw new Error('Dropbox bytes fresh read契約を利用できません');
    }
    const read = await provider.readBytesFresh(intent.source_locator);
    const actualBytes = bytes(read?.bytes);
    const afterMeta = rawMeta || (typeof provider.statPathFresh === 'function'
      ? await provider.statPathFresh(intent.source_locator) : null);
    const identity = providerRevision(afterMeta);
    const sha256 = await digest(actualBytes);
    if (!identity.id || !identity.rev || String(read?.revision || '') !== identity.rev
        || identity.id !== intent.provider_id || identity.rev !== intent.provider_rev
        || sha256 !== intent.sha256) {
      throw Object.assign(
        new Error('pending Cloud画像のprovider ID/rev/bytesが一致しません'),
        { status: 409, meldexCode: 'created_image_pending_blocked' },
      );
    }
    return { id: identity.id, rev: identity.rev, sha256 };
  }

  function assertTypedClaimAdapter(adapter, expectedBoundary = '') {
    const Constructor = window.MeldexSystemStorageDropbox?.DropboxSystemStorageAdapter;
    if (typeof Constructor !== 'function' || !(adapter instanceof Constructor)) {
      throw new Error('Dropbox型SystemStorage adapter以外にはclaimを書き込めません');
    }
    const boundary = String(adapter.describe()?.boundary || '');
    if (!boundary || (expectedBoundary && boundary !== expectedBoundary)) {
      throw Object.assign(new Error('pending claimのDropbox保存境界が一致しません'), { status: 409 });
    }
    return { adapter, boundary };
  }

  async function typedClaimAdapter(provider, path, expectedBoundary = '') {
    const resolver = window.MeldexDropboxManagementRootResolver;
    const contract = window.MeldexSystemStorage;
    if (!resolver?.resolveTypedAdapterForProvider || !contract?.SystemStorageKind?.IDENTITY_CLAIMS) {
      throw new Error('Dropbox identity claim保存境界を解決できません');
    }
    const adapter = await resolver.resolveTypedAdapterForProvider(
      provider, contract.SystemStorageKind.IDENTITY_CLAIMS, { targetPath: path },
    );
    return assertTypedClaimAdapter(adapter, expectedBoundary).adapter;
  }

  function newPortableUid() {
    const value = String(crypto.randomUUID()).replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(value)) throw new Error('portable UID生成に失敗しました');
    return value;
  }

  // 呼び出し元(アノテートスクリーンショット等)がidentity claimと同じ保留/復帰の対象へ
  // 連動書込みを含めるためのレジストリ。load順に依存しないよう、window上の
  // 素のオブジェクトへの代入のみで登録できる形にする(このファイルより後に
  // 登録側スクリプトが読み込まれても、実際に参照するのはaftercare実行時なので
  // 問題ない)。
  function pendingWriteHandler(kind) {
    const registry = window.MeldexCreatedImageIdentityAftercarePendingWriters;
    const handler = registry ? registry[kind] : null;
    if (typeof handler !== 'function') {
      throw new Error(`Cloud画像aftercareの連動書込み種別 "${kind}" が未登録です`);
    }
    return handler;
  }

  function operationPayload(intent) {
    return {
      path: String(intent.idempotency_path || idempotencyPath(intent.source_locator)),
      route_operation_id: String(intent.route_operation_id || ''),
      expected_sha256: String(intent.expected_sha256 || ''),
      identity_kind: String(intent.identity_kind || 'asset'),
      stable_intent: String(intent.stable_intent || 'created-image'),
    };
  }

  function idempotencyPath(path) {
    return String(path || '').normalize('NFC').replace(/\\/g, '/').replace(/\/{2,}/g, '/')
      .replace(/^\/+|\/+$/g, '').toLocaleLowerCase('en-US');
  }

  function completedResult(operationId, intent) {
    return {
      ok: true,
      operation_id: operationId,
      mode: 'ledger-only',
      reason: 'cloud-binary-invariant',
      aftercare_pending: false,
      portable_uid: intent.portable_uid,
      provider_id: intent.provider_id,
      provider_rev: intent.provider_rev,
      path: intent.source_locator,
    };
  }

  async function verifyCompletedCanonical(provider, operation) {
    if (operation?.state !== 'completed') return operation;
    const claims = window.MeldexIdentityClaims;
    if (!claims?.resolveIdentity) throw new Error('Cloud画像identity claim解決契約を利用できません');
    const adapter = await typedClaimAdapter(
      provider, operation.intent.source_locator, operation.intent.claim_boundary,
    );
    const boundary = String(adapter.describe().boundary || '');
    const resolved = await claims.resolveIdentity(
      adapter, boundary, 'asset', operation.intent.portable_uid,
    );
    if (resolved.status !== 'active'
        || resolved.canonical?.provider !== 'dropbox'
        || resolved.canonical?.provider_id !== operation.intent.provider_id
        || resolved.canonical?.source_locator !== operation.intent.source_locator) {
      throw Object.assign(
        new Error('completed Cloud画像のactive canonical claimが一致しません'),
        { status: 409, meldexCode: 'created_image_completed_claim_mismatch' },
      );
    }
    if (!claims.resolveProviderLocator) {
      throw new Error('Cloud画像provider locator契約を利用できません');
    }
    const reverse = await claims.resolveProviderLocator(
      adapter, boundary, 'asset', {
        provider: 'dropbox', provider_id: operation.intent.provider_id,
        source_locator: operation.intent.source_locator,
      }, { provider_rev: operation.intent.provider_rev, sha256: operation.intent.sha256 },
    );
    if (reverse.status !== 'active' || reverse.uid !== operation.intent.portable_uid) {
      throw Object.assign(
        new Error('completed Cloud画像のprovider locatorが一致しません'),
        { status: 409, meldexCode: 'created_image_completed_locator_mismatch' },
      );
    }
    return operation;
  }

  async function lookupCompleted(providerValue, pathValue, sourceLocatorHint = '') {
    const provider = typedProvider(providerValue);
    const path = String(pathValue || '').trim().replace(/\\/g, '/');
    if (!imagePath(path)) return null;
    const journal = window.MeldexCloudCopyOperationJournal;
    if (!journal?.listCompleted) throw new Error('Cloud画像completed journalを参照できません');
    let fresh = await freshObject(provider, path);
    const locator = idempotencyPath(sourceLocatorHint);
    const claims = window.MeldexIdentityClaims;
    if (!claims?.resolveProviderLocator || !claims?.resolveIdentity) {
      throw new Error('Cloud画像provider locatorを参照できません');
    }
    const adapter = await typedClaimAdapter(provider, path);
    const boundary = String(adapter.describe()?.boundary || '');
    const wantedCanonical = {
      provider: 'dropbox', provider_id: fresh.id, source_locator: sourceLocatorHint || path,
    };
    let effectiveSha = fresh.sha256;
    if (fresh.fromContentHash && fresh.contentHash) {
      const completedEntries = await journal.listCompleted(provider, OPERATION, DRAIN_LIMIT).catch(() => []);
      const matchedCompleted = Array.isArray(completedEntries)
        ? completedEntries.find(row => row?.intent?.provider_id === fresh.id
            && String(row?.intent?.content_hash || row?.intent?.expected_content_hash || '').toLowerCase() === fresh.contentHash
            && row?.intent?.sha256)
        : null;
      if (matchedCompleted?.intent?.sha256) effectiveSha = matchedCompleted.intent.sha256;
    }
    let legacyRawSha = '';
    const ensureLegacySha = async () => {
      if (legacyRawSha) return legacyRawSha;
      let rawBytes = fresh.rawBytes;
      if (!rawBytes && typeof provider.readBytesFresh === 'function') {
        const downloaded = await provider.readBytesFresh(path);
        if (String(downloaded?.revision || '') === fresh.rev) rawBytes = bytes(downloaded.bytes);
      }
      if (rawBytes) legacyRawSha = await rawSha256(rawBytes);
      return legacyRawSha;
    };
    let freshProof = { provider_rev: fresh.rev, sha256: effectiveSha };
    let reverse = await claims.resolveProviderLocator(
      adapter, boundary, 'asset', wantedCanonical, freshProof,
    );
    if (reverse.status !== 'active') {
      const legacy = await ensureLegacySha();
      if (legacy && legacy !== effectiveSha) {
        const legacyProof = { provider_rev: fresh.rev, sha256: legacy };
        const legacyReverse = await claims.resolveProviderLocator(
          adapter, boundary, 'asset', wantedCanonical, legacyProof,
        );
        if (legacyReverse.status === 'active') {
          reverse = legacyReverse;
          effectiveSha = legacy;
          freshProof = legacyProof;
        }
      }
    }
    if (reverse.status === 'ambiguous' && claims.refreshProviderLocatorProof) {
      try {
        reverse = await claims.refreshProviderLocatorProof(
          adapter, boundary, 'asset', wantedCanonical, freshProof,
        );
      } catch (error) {
        if (!error.status) error.status = 409;
        throw error;
      }
    }
    if (reverse.status === 'active') {
      const resolved = await claims.resolveIdentity(adapter, boundary, 'asset', reverse.uid);
      if (resolved.status !== 'active'
          || resolved.canonical?.provider !== reverse.canonical.provider
          || resolved.canonical?.provider_id !== reverse.canonical.provider_id
          || resolved.canonical?.source_locator !== reverse.canonical.source_locator) {
        throw Object.assign(new Error('削除対象Cloud画像のreverse claimが一致しません'), { status: 409 });
      }
      return Object.freeze({
        kind: 'asset', uid: reverse.uid, boundary, provider_revision: fresh.rev,
        canonical: reverse.canonical,
        provider_locator: { provider_rev: fresh.rev, sha256: effectiveSha },
      });
    }
    if (reverse.status === 'ambiguous') {
      throw Object.assign(
        new Error('削除対象Cloud画像のprovider locatorを一意に証明できません'),
        { status: 409, meldexCode: 'created_image_delete_identity_ambiguous' },
      );
    }
    const records = await journal.listCompleted(provider, OPERATION, 512);
    const candidates = records.filter((record) => {
      const intent = record?.intent || {};
      return String(intent.provider_id || '') === fresh.id
        || (locator && idempotencyPath(intent.source_locator) === locator);
    });
    if (!candidates.length) return null;
    let matches = candidates.filter((record) => {
      const intent = record.intent || {};
      return String(intent.provider_id || '') === fresh.id
        && String(intent.provider_rev || '') === fresh.rev
        && String(intent.sha256 || '') === fresh.sha256;
    });
    if (!matches.length) {
      const legacy = await ensureLegacySha();
      if (legacy) {
        matches = candidates.filter((record) => {
          const intent = record.intent || {};
          return String(intent.provider_id || '') === fresh.id
            && String(intent.provider_rev || '') === fresh.rev
            && String(intent.sha256 || '') === legacy;
        });
      }
    }
    if (matches.length !== 1) {
      throw Object.assign(
        new Error('削除対象Cloud画像のcompleted identityを一意に証明できません'),
        { status: 409, meldexCode: 'created_image_delete_identity_ambiguous' },
      );
    }
    const operation = matches[0];
    const intent = operation.intent || {};
    assertTypedClaimAdapter(adapter, intent.claim_boundary);
    if (!claims?.resolveIdentity || !intent.portable_uid || !boundary) {
      throw new Error('completed Cloud画像claimを参照できません');
    }
    const resolved = await claims.resolveIdentity(adapter, boundary, 'asset', intent.portable_uid);
    const canonical = {
      provider: 'dropbox', provider_id: intent.provider_id,
      source_locator: intent.source_locator,
    };
    if (resolved.status !== 'active'
        || resolved.canonical?.provider !== canonical.provider
        || resolved.canonical?.provider_id !== canonical.provider_id
        || resolved.canonical?.source_locator !== canonical.source_locator) {
      throw Object.assign(
        new Error('削除対象Cloud画像のactive claimが一意に一致しません'),
        { status: 409, meldexCode: 'created_image_delete_claim_mismatch' },
      );
    }
    return Object.freeze({
      kind: 'asset', uid: intent.portable_uid, boundary,
      provider_revision: intent.provider_rev, canonical,
    });
  }

  async function claimPrepared(provider, intent, adapter, suppliedScope = '', verifiedUploadProof = null) {
    const claims = window.MeldexIdentityClaims;
    if (!claims?.claimIdentity || !claims?.claimProviderLocator) {
      throw new Error('Cloud画像identity claim契約を利用できません');
    }
    const before = await freshPreparedObject(provider, intent, verifiedUploadProof);
    assertTypedClaimAdapter(adapter, intent.claim_boundary);
    const boundary = String(adapter.describe().boundary || '');
    if (suppliedScope && suppliedScope !== boundary) {
      throw Object.assign(new Error('drain対象scopeがpending claim境界と一致しません'), { status: 409 });
    }
    await claims.claimIdentity(adapter, boundary, 'asset', intent.portable_uid, {
      provider: 'dropbox',
      provider_id: intent.provider_id,
      source_locator: intent.source_locator,
    });
    await claims.claimProviderLocator(adapter, boundary, 'asset', intent.portable_uid, {
      provider: 'dropbox', provider_id: intent.provider_id,
      source_locator: intent.source_locator,
    }, { provider_rev: intent.provider_rev, sha256: intent.sha256 });
    if (!verifiedUploadProof) {
      const after = await freshPreparedObject(provider, intent);
      if (after.id !== before.id || after.rev !== before.rev || after.sha256 !== before.sha256) {
        throw Object.assign(new Error('Cloud画像がclaim中に変更されています'), { status: 409 });
      }
    }
  }

  async function captureProof(provider, operation, verifiedProof) {
    if (operation.state !== 'awaiting_proof'
        && operation.intent?.operation_state !== 'awaiting_proof') return { operation, verifiedProof: null };
    const expectedContentHash = String(operation.intent?.expected_content_hash || '').toLowerCase();
    const proof = verifiedProof || await freshObject(
      provider, operation.intent.source_locator, null, operation.intent.expected_sha256,
      { expectedContentHash },
    );
    const intent = {
      ...operation.intent,
      operation_state: 'proof_ready',
      provider_id: proof.id,
      provider_rev: proof.rev,
      sha256: proof.sha256,
      ...(proof.contentHash || expectedContentHash ? { content_hash: proof.contentHash || expectedContentHash } : {}),
    };
    return { operation: { ...operation, state: 'prepared', intent }, verifiedProof };
  }

  async function bindClaimBoundary(provider, operation, suppliedAdapter, suppliedScope) {
    const expected = String(operation.intent.claim_boundary || operation.intent.expected_boundary_hint || '');
    const adapter = suppliedAdapter
      ? assertTypedClaimAdapter(suppliedAdapter, expected).adapter
      : await typedClaimAdapter(provider, operation.intent.source_locator, expected);
    const boundary = String(adapter.describe().boundary || '');
    if (suppliedScope && suppliedScope !== boundary) {
      throw Object.assign(new Error('drain対象scopeがpending claim境界と一致しません'), { status: 409 });
    }
    if (operation.intent.claim_boundary === boundary) return { operation, adapter };
    const intent = { ...operation.intent, claim_boundary: boundary };
    return { operation: { ...operation, intent }, adapter };
  }

  async function resumePrepared(provider, operation, suppliedAdapter = null, suppliedScope = '', uploadEvidence = null) {
    const journal = window.MeldexCloudCopyOperationJournal;
    const payload = operationPayload(operation.intent || {});
    return journal.withFlight(
      provider, operation.operation_id, OPERATION, payload, async identity => {
        let current = await journal.load(
          provider, operation.operation_id, OPERATION, payload, identity,
        );
        if (!current || current.state === 'completed') return current?.result || null;
        if (current.state === 'failed') {
          throw Object.assign(
            new Error('Cloud画像のbinary publishが完了していません'),
            { status: 503, meldexCode: 'created_image_publish_failed' },
          );
        }
        const expectedContentHash = String(current.intent?.expected_content_hash || '').toLowerCase();
        const expectedSha256 = current.intent?.expected_sha256;
        const hashProof = uploadEvidence?.meta && expectedContentHash
          ? extractContentHashProof(uploadEvidence.meta, expectedContentHash, expectedSha256) : null;
        const receiptProof = uploadEvidence?.receipt && uploadEvidence.receipt.sha256 === expectedSha256
          && current.intent?.publisher_token === operation.intent?.publisher_token
          ? uploadEvidence.receipt : null;
        const uploadProof = hashProof || receiptProof;
        const canCoalesce = !!uploadProof;
        const savedIntent = current.intent;
        const captured = await captureProof(provider, current, uploadProof);
        current = captured.operation;
        const verifiedProof = captured.verifiedProof;
        if (current.intent.aftercare_in_progress) {
          const intent = { ...current.intent };
          delete intent.aftercare_in_progress;
          current = { ...current, intent };
        }
        let bound;
        try {
          bound = await bindClaimBoundary(provider, current, suppliedAdapter, suppliedScope);
        } catch (bindError) {
          if (current.intent !== savedIntent) {
            try {
              await journal.updateIntent(provider, operation.operation_id, OPERATION, payload, current.intent);
            } catch (checkpointError) { console.warn('[created-image-identity] proof checkpoint failed', checkpointError); }
          }
          throw bindError;
        }
        current = bound.operation;
        // For recovered uploads, checkpoint the proof and its boundary in one CAS
        // before either claim can be written. Keep the before/after file checks.
        if (!canCoalesce && current.intent !== savedIntent) {
          await journal.updateIntent(provider, operation.operation_id, OPERATION, payload, current.intent);
        }
        const steps = [{
          name: 'claim-created-image',
          run: () => claimPrepared(provider, current.intent, bound.adapter, suppliedScope, verifiedProof),
        }];
        const linkedWrite = current.intent.linked_write;
        if (linkedWrite?.kind) {
          steps.push({
            name: `linked-write:${linkedWrite.kind}`,
            run: () => pendingWriteHandler(linkedWrite.kind)(provider, linkedWrite.payload, current.intent),
          });
        }
        current = await journal.runAftercare(
          provider, operation.operation_id, OPERATION, payload, current, steps, null,
          canCoalesce ? { coalesceCompletion: true } : null,
        );
        return journal.complete(
          provider, operation.operation_id, OPERATION, payload,
          completedResult(operation.operation_id, current.intent),
          ...(canCoalesce ? [current.intent] : []),
        );
      },
    );
  }

  async function prepare(providerValue, pathValue, encodedBytes, options) {
    const provider = typedProvider(providerValue);
    const path = String(pathValue || '').trim().replace(/\\/g, '/');
    if (!imagePath(path)) return { ok: true, mode: 'not-image', path };
    const suppliedHash = String(options?.contentHash || '').trim().toLowerCase();
    const rawSlice = encodedBytes == null ? null : bytes(encodedBytes).slice();
    const expectedSha256 = rawSlice == null && /^[a-f0-9]{64}$/.test(suppliedHash)
      ? suppliedHash
      : await digest(rawSlice);
    const expectedContentHash = rawSlice == null && /^[a-f0-9]{64}$/.test(suppliedHash)
      ? suppliedHash
      : await dropboxContentHash(rawSlice);
    const identityKind = 'asset';
    const stableIntent = String(options?.stableIntent || 'created-image').normalize('NFC').trim()
      || 'created-image';
    const idempotencyValue = JSON.stringify({
      path: idempotencyPath(path), expected_sha256: expectedSha256,
      identity_kind: identityKind, stable_intent: stableIntent,
    });
    const routeOperationId = await rawSha256(new TextEncoder().encode(idempotencyValue));
    const operationId = `created-image-${routeOperationId}`;
    const normalizedPath = idempotencyPath(path);
    const payload = {
      path: normalizedPath, route_operation_id: routeOperationId, expected_sha256: expectedSha256,
      identity_kind: identityKind, stable_intent: stableIntent,
    };
    const journal = window.MeldexCloudCopyOperationJournal;
    if (!journal?.withFlight || !journal?.prepare || !journal?.fail || !journal?.rearm) {
      throw new Error('Cloud画像identity journal契約を利用できません');
    }
    // 裏で続く保留分の処理が同じ画像を進めている間は、終わるのを待ってから準備する
    // （同じ処理の結果を取り違えないため）。
    const resuming = resumingOperations.get(operationId);
    if (resuming) await resuming.catch(() => {});
    const publisherToken = String(crypto.randomUUID()).toLowerCase();
    const operation = await journal.withFlight(provider, operationId, OPERATION, payload, async identity => {
      const selected = await journal.prepare(provider, operationId, OPERATION, payload, {
        operation_state: 'awaiting_proof',
        route_operation_id: routeOperationId,
        identity_kind: identityKind,
        stable_intent: stableIntent,
        idempotency_path: normalizedPath,
        publisher_token: publisherToken,
        portable_uid: newPortableUid(),
        expected_sha256: expectedSha256,
        expected_content_hash: expectedContentHash,
        expected_boundary_hint: String(options?.expectedBoundaryHint || ''),
        source_locator: path,
        filename: String(options?.filename || path.split('/').pop() || ''),
        claim_boundary: '',
        source: String(options?.source || 'cloud-upload'),
        aftercare_completed: [],
        linked_write: (options?.linkedWrite && options.linkedWrite.kind)
          ? { kind: String(options.linkedWrite.kind), payload: options.linkedWrite.payload }
          : null,
      }, identity);
      if (selected.state === 'failed') {
        return journal.rearm(provider, operationId, OPERATION, payload, publisherToken);
      }
      return verifyCompletedCanonical(provider, selected);
    }, { foreground: options?.foreground === true, priority: options?.priority });
    const publishRequired = operation.state === 'awaiting_proof'
      && operation.intent?.publisher_token === publisherToken;
    return Object.freeze({
      operation_id: operationId, payload, path, intent: operation.intent,
      publish_required: publishRequired,
    });
  }

  async function cancel(providerValue, prepared, reason = 'publish-failed') {
    const provider = typedProvider(providerValue);
    const journal = window.MeldexCloudCopyOperationJournal;
    if (!prepared?.operation_id || !prepared?.payload || !journal?.fail) {
      throw new Error('Cloud画像prepared intentが不正です');
    }
    await journal.fail(provider, prepared.operation_id, OPERATION, prepared.payload, reason);
    return { ok: true, state: 'failed', operation_id: prepared.operation_id };
  }

  const RECORD_DEADLINE_MS = 30000;
  const DEADLINE_PENDING = Symbol('created-image-record-deadline');

  async function record(providerValue, pathValue, encodedBytes, options) {
    const provider = typedProvider(providerValue);
    const path = String(pathValue || '').trim().replace(/\\/g, '/');
    if (!imagePath(path)) return { ok: true, mode: 'not-image', path };
    const prepared = options?.prepared;
    if (!prepared?.operation_id || prepared.path !== path) {
      throw new Error('Cloud画像はbinary publish前にprepareする必要があります');
    }
    const suppliedHash = String(options?.contentHash || '').trim().toLowerCase();
    const uploadedBytes = encodedBytes == null ? null : bytes(encodedBytes);
    const actualSha256 = uploadedBytes == null && /^[a-f0-9]{64}$/.test(suppliedHash)
      ? suppliedHash
      : await digest(uploadedBytes || bytes(encodedBytes));
    if (actualSha256 !== prepared.payload.expected_sha256) {
      throw new Error('publish bytesがprepared intentと一致しません');
    }
    const normalizedRelPath = normalizeRelativeLookupPath(path);
    const candidateUploadMeta = options?.uploadMeta
      || (provider?._metaCache instanceof Map ? provider._metaCache.get(normalizedRelPath) : null);
    const directMeta = options?.uploadMeta?.meta || options?.uploadMeta;
    // The create-only upload receipt binds the sent bytes to this ID and revision.
    // Only actual upload responses qualify when Dropbox omits content_hash.
    const receipt = options?.createOnlyUpload && prepared.publish_required && uploadedBytes && directMeta?.id && directMeta?.rev
        && (!directMeta.content_hash || /^[a-f0-9]{64}$/i.test(String(directMeta.content_hash)))
        && Number.isSafeInteger(directMeta.size) && directMeta.size === uploadedBytes.byteLength
      ? { id: String(directMeta.id), rev: String(directMeta.rev), sha256: actualSha256, contentHash: '' }
      : null;
    const journal = window.MeldexCloudCopyOperationJournal;
    const operation = receipt
      ? { operation_id: prepared.operation_id, state: 'awaiting_proof', intent: prepared.intent }
      : await journal.load(provider, prepared.operation_id, OPERATION, prepared.payload);
    try {
      // 画像の記録は保存の完了に必須ではない（画像自体は書き込み済み）。30秒で終わらない時は保留として
      // 取り込みを終え、記録は裏で続ける（後でも保留分として再開される）。以前は上限がなく、Dropboxが
      // 応答しない・待たされる間、取り込みが何分も「画像の記録」のまま終わらなかった（2026-12-03）。
      const running = resumePrepared(provider, operation, null, '', { meta: candidateUploadMeta, receipt });
      // 裏で続く間に、次の取り込みの後片付けが同じ記録をもう一度進めないようにする
      const runningKey = String(prepared.operation_id || '');
      if (runningKey) {
        resumingOperations.set(runningKey, running);
        running.catch(() => {}).finally(() => {
          if (resumingOperations.get(runningKey) === running) resumingOperations.delete(runningKey);
        });
      }
      // 取り込み（ボード・ノート・フォルダへの貼り付け）は、画像の書き込みが済めば完了にする。記録は
      // 完了を待たずに裏で続ける（記録を待つと1枚に十数秒かかっていた、2026-12-03 利用者の指摘）。
      const requestedWait = Number(options?.backgroundAfterMs);
      const deadlineMs = Number.isFinite(requestedWait) && requestedWait >= 0 ? requestedWait : RECORD_DEADLINE_MS;
      let timer = null;
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => resolve(DEADLINE_PENDING), deadlineMs);
      });
      let outcome;
      try {
        outcome = await Promise.race([running, deadline]);
      } finally {
        clearTimeout(timer);
      }
      if (outcome === DEADLINE_PENDING) {
        running.catch(error => console.warn('[created-image-identity] background record failed', error));
        return {
          ...completedResult(prepared.operation_id, operation.intent),
          aftercare_pending: true,
          pending_reason: deadlineMs < RECORD_DEADLINE_MS ? `画像の記録は${(deadlineMs / 1000).toFixed(1)}秒を過ぎたため裏で続行`
            : `画像の記録が${Math.round(deadlineMs / 1000)}秒で終わらないため裏で続行`,
        };
      }
      return outcome;
    } catch (error) {
      if (error?.meldexCode === 'created_image_publish_failed'
          || (!prepared.publish_required && operation.state === 'awaiting_proof')) {
        throw Object.assign(
          new Error('Cloud画像publisherの完了を確認できません'),
          { status: 503, meldexCode: 'created_image_publisher_incomplete' },
        );
      }
      console.warn('[created-image-identity] claim pending', error);
      return {
        ...completedResult(prepared.operation_id, operation.intent),
        aftercare_pending: true,
        pending_reason: String(error?.meldexCode || error?.message || 'claim-failed'),
      };
    }
  }

  // 進められなかった保留分は、しばらく再試行しない（毎回の保存の前に同じ失敗を繰り返し、
  // 保留分が溜まると保存が5分の時間切れで必ず失敗していた: 2026-12-03 利用者の報告）。
  const BLOCKED_RETRY_MS = 10 * 60 * 1000;
  const blockedAt = new Map();
  const resumingOperations = new Map();
  let latestDrainResult = null;

  // options.waitMs: 画面の保存はこの時間だけ保留分の処理を待ち、残りは裏で続ける（結果は deferred: true）。
  async function drainPrepared(providerValue, adapter = null, scope = '', options = {}) {
    const waitMs = Number(options?.waitMs);
    if (Number.isFinite(waitMs) && waitMs >= 0 && options?.bytes) {
      // 取り込みが待つのは、同じ画像の送り直し（同じ中身）の後片付けだけ。同じ名前で保存し直すために
      // 結果を確かめる必要がある。別の画像の後片付けは裏で続け、取り込みは待たせない（以前は前の取り込みの
      // 記録が終わるまで最大3秒待っていた。2026-12-03 M-033）。
      const sha256 = await digest(bytes(options.bytes));
      const journal = window.MeldexCloudCopyOperationJournal;
      const pending = journal?.listPrepared
        ? await journal.listPrepared(typedProvider(providerValue), OPERATION, DRAIN_LIMIT, undefined, options.priority) : null;
      if (Array.isArray(pending) && !pending.some(row => row?.intent?.expected_sha256 === sha256)) {
        const resume = () => {
          drainPrepared(providerValue, adapter, scope)
            .catch(error => console.warn('[created-image-identity] pending drain failed', error));
        };
        if (pending.length) {
          if (options.scheduleUnrelated) options.scheduleUnrelated(resume);
          else resume();
        }
        return { scanned: pending.length, completed: 0, blocked: 0, limit: DRAIN_LIMIT, deferred: pending.length > 0 };
      }
      const { bytes: _omitted, ...rest } = options;
      return drainPrepared(providerValue, adapter, scope, rest);
    }
    if (Number.isFinite(waitMs) && waitMs >= 0) {
      // 打ち切った時も、そこまでに分かった件数を返す（取り込みの調査用の記録に載せる）
      const progress = { scanned: 0, completed: 0, blocked: 0 };
      const running = drainPrepared(providerValue, adapter, scope, { progress });
      running.catch(error => console.warn('[created-image-identity] pending drain failed', error));
      let timer = null;
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve({ ...(latestDrainResult || progress), limit: DRAIN_LIMIT, deferred: true }), waitMs);
      });
      try {
        return await Promise.race([running, timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    const provider = typedProvider(providerValue);
    const journal = window.MeldexCloudCopyOperationJournal;
    if (!journal?.listPrepared) throw new Error('Cloud画像pending journalを列挙できません');
    if (adapter) assertTypedClaimAdapter(adapter, scope);
    let providerFlights = drainFlights.get(provider);
    if (!providerFlights) {
      providerFlights = new Map();
      drainFlights.set(provider, providerFlights);
    }
    const flightKey = String(scope || adapter?.describe?.().boundary || 'auto');
    if (providerFlights.has(flightKey)) return providerFlights.get(flightKey);
    latestDrainResult = null;
    const flight = (async () => {
      const pending = await journal.listPrepared(provider, OPERATION, DRAIN_LIMIT);
      // 先に走っている同じ処理へ相乗りした呼び出しも、同じ件数を見られるよう progress を共有する
      const result = options?.progress || {};
      Object.assign(result, { scanned: pending.length, completed: 0, blocked: 0, limit: DRAIN_LIMIT });
      latestDrainResult = result;
      for (const operation of pending) {
        // Finish any recovery already started, then give active imports the
        // request slots before starting another image's recovery.
        while (foregroundUploads.has(provider)) await foregroundUploads.get(provider).done;
        const key = String(operation?.operation_id || '');
        const lastBlocked = Number(blockedAt.get(key) || 0);
        if (key && lastBlocked && Date.now() - lastBlocked < BLOCKED_RETRY_MS) {
          result.blocked += 1;
          continue;
        }
        // 直前の取り込みが裏で進めている記録は、二重に進めず、その終わりを待つ
        // （同じ画像の再送が新しい名前で保存されないよう、後片付けの結果は従来どおり待って確かめる）
        if (key && resumingOperations.has(key)) {
          try {
            await resumingOperations.get(key);
            result.completed += 1;
            blockedAt.delete(key);
          } catch (error) {
            result.blocked += 1;
            blockedAt.set(key, Date.now());
          }
          continue;
        }
        const resuming = resumePrepared(provider, operation, adapter, scope);
        if (key) resumingOperations.set(key, resuming);
        try {
          await resuming;
          result.completed += 1;
          blockedAt.delete(key);
        } catch (error) {
          result.blocked += 1;
          if (key) blockedAt.set(key, Date.now());
          console.warn('[created-image-identity] pending claim blocked', error);
        } finally {
          if (key && resumingOperations.get(key) === resuming) resumingOperations.delete(key);
        }
      }
      return result;
    })();
    providerFlights.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      if (providerFlights.get(flightKey) === flight) providerFlights.delete(flightKey);
    }
  }

  async function drainConnected() {
    if (!window.MeldexRuntimeAdapter?.isDropboxMode?.()) {
      return { scanned: 0, completed: 0, blocked: 0, limit: DRAIN_LIMIT };
    }
    const provider = window.MeldexStorageAdapter?.getProvider?.();
    if (!provider) return { scanned: 0, completed: 0, blocked: 0, limit: DRAIN_LIMIT };
    await provider.restoreWorkspace?.();
    // 接続の回復・ログインやワークスペースの切替では、しばらく見送っていた保留分もすぐ試し直す。
    blockedAt.clear();
    return drainPrepared(provider);
  }

  window.addEventListener?.('online', () => { void drainConnected().catch(console.warn); });
  window.addEventListener?.(
    'meldex:dropbox-auth-session-changed',
    () => { void drainConnected().catch(console.warn); },
  );
  window.addEventListener?.(
    'meldex:workspaces-changed',
    () => { void drainConnected().catch(console.warn); },
  );

  window.MeldexCreatedImageIdentityAftercare = Object.freeze({
    imagePath, beginUpload, prepare, record, cancel, lookupCompleted, drainPrepared, drainConnected,
  });
}());
