(function () {
  'use strict';

  const SIGNATURE_DIR = '_meldex/integrity';
  const AUDIT_LOG_PATH = '_meldex/audit-log.json';
  const MAX_AUDIT_ROWS = 500;
  const AUDIT_LOG_DOCUMENT_ID = 'knowledge-audit-log';
  const RECORD_SIGNATURE_PREFIX = 'record-signature';
  const MISSING_OWNER_KEY_RETRY_MS = 10 * 60 * 1000;
  const _missingOwnerKeyUntil = new Map();

  function _internals() {
    return window.__MeldexPwaDataAccessInternals || {};
  }

  function _normalizeScope(scope) {
    return String(scope || '').trim().replace(/[^a-z0-9_.-]+/gi, '_') || 'default';
  }

  // options.managementAdapter: 署名の保存先アダプターを明示指定する(省略時は
  // 接続中ルートの管理領域)。編集ロックのように管理データ本体が対象文書パスで
  // 個人/共有スコープへ振り分けられる場合、署名も同じスコープの管理領域に
  // 置かないと、別スコープの署名で上書き・誤検証されてしまうために使う。
  async function _managementRecord(provider, documentId, options = {}) {
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.AUDIT_INTEGRITY;
    if (!provider || !kind) {
      throw new Error('監査・整合性データの管理領域が未初期化です');
    }
    let adapter = options.managementAdapter || null;
    if (!adapter) {
      const resolver = window.MeldexDropboxManagementRootResolver;
      if (!resolver?.resolveTypedAdapterForProvider) {
        throw new Error('監査・整合性データの管理領域が未初期化です');
      }
      adapter = await resolver.resolveTypedAdapterForProvider(provider, kind);
    }
    const expectedAccountId = String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
    const loadOptions = options.queueControl
      ? { expectedAccountId: expectedAccountId || undefined, fresh: true, queueControl: options.queueControl }
      : expectedAccountId ? { expectedAccountId } : undefined;
    const record = await adapter.load(kind, documentId, loadOptions);
    return { adapter, kind, record, found: !!record, expectedAccountId };
  }

  async function _saveManagementRecord(provider, documentId, payload, options = {}, initial = null) {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = attempt === 0 && initial ? initial : await _managementRecord(provider, documentId, options);
      const accountOpts = current.expectedAccountId
        ? { expectedAccountId: current.expectedAccountId, reuseLoadedBaseWithExpectedAccount: true }
        : {};
      try {
        return await current.adapter.save(current.kind, documentId, payload(current.record?.payload || null), {
          expectedRevision: current.record?.revision ?? null,
          ...(current.found ? { baseRecord: current.record } : { baseRecordMissing: true }),
          ...accountOpts,
        });
      } catch (error) {
        lastError = error;
        if (error?.name !== 'SystemStorageConflictError' && error?.code !== 'system_storage_conflict') throw error;
      }
    }
    throw lastError;
  }

  function _stable(value) {
    if (value == null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(_stable);
    const out = {};
    Object.keys(value).sort().forEach(key => {
      if (key === 'hmac' || key === 'signed_at' || key === 'signature') return;
      out[key] = _stable(value[key]);
    });
    return out;
  }

  function stableStringify(value) {
    return JSON.stringify(_stable(value));
  }

  function _recordSignatureDocumentId(scope, editDocumentId) {
    return `${RECORD_SIGNATURE_PREFIX}-${_normalizeScope(scope)}-${_normalizeScope(editDocumentId)}`;
  }

  function _recordSigningPayload(scope, record) {
    return {
      signature_schema_version: 1,
      scope: _normalizeScope(scope),
      edit_document_id: String(record?.documentId || ''),
      payload_revision: String(record?.revision || ''),
      payload: record?.payload || {},
    };
  }

  function _bytesToHex(bytes) {
    return Array.from(bytes || []).map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function _auditId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'audit-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function _auditKey(row) {
    return String(row?.audit_id || [row?.type || '', row?.at || '', row?.user || '', JSON.stringify(_stable(row || {}))].join('\n'));
  }

  function _mergeAuditRows() {
    const merged = new Map();
    Array.from(arguments).forEach(rows => {
      (Array.isArray(rows) ? rows : []).forEach(row => {
        if (!row || typeof row !== 'object') return;
        merged.set(_auditKey(row), row);
      });
    });
    return [...merged.values()]
      .sort((a, b) => String(a?.at || '').localeCompare(String(b?.at || '')) || _auditKey(a).localeCompare(_auditKey(b)))
      .slice(-MAX_AUDIT_ROWS);
  }

  async function hmac(payload, options = {}) {
    const key = await window.MeldexOwnerKeyStore?.importHmacKey?.(options);
    if (!key) return '';
    const data = new TextEncoder().encode(stableStringify(payload));
    const sig = await crypto.subtle.sign('HMAC', key, data);
    return _bytesToHex(new Uint8Array(sig));
  }

  async function readSignature(provider, scope, options = {}) {
    if (!provider) return null;
    const documentId = `knowledge-signature-${_normalizeScope(scope)}`;
    let managed = null;
    try {
      managed = await _managementRecord(provider, documentId, options);
    } catch {
      // 管理領域を解決・読取できない場合でも署名読取自体は失敗させない。
      // M-038段階2により旧 _meldex/integrity/* へのフォールバック読取通信は行わず、
      // 「署名なし」として検証側が安全側(書込ブロック)に判定する。
      managed = null;
    }
    return managed?.record?.payload || null;
  }

  async function sign(provider, scope, payload, meta = {}) {
    const { _joinPath } = _internals();
    if (!provider || typeof provider.writeJson !== 'function') return { ok: false, skipped: true };
    const digest = await hmac(payload, { create: true });
    const entry = {
      scope: _normalizeScope(scope),
      hmac: digest,
      signed_at: new Date().toISOString(),
      signer: meta.signer || '',
      version: 1,
    };
    await _saveManagementRecord(provider, `knowledge-signature-${entry.scope}`, () => entry, {
      managementAdapter: meta.managementAdapter || null,
    });
    return { ok: true, ...entry };
  }

  async function verify(provider, scope, payload, options = {}) {
    const signature = await readSignature(provider, scope, options);
    const key = options.rawKey || await window.MeldexOwnerKeyStore?.getRawKey?.({ create: false });
    if (!signature?.hmac) {
      return { ok: false, missing: true, missing_key: !key, reason: 'signature-missing', signature };
    }
    if (!key) {
      return { ok: false, missing_key: true, reason: 'owner-key-missing', signature };
    }
    const digest = await hmac(payload, { create: false, rawKey: key });
    return { ok: digest === signature.hmac, expected: signature.hmac, actual: digest, signature };
  }

  async function verifyStrict(provider, scope, payload, options = {}) {
    const result = await verify(provider, scope, payload, options);
    if (result?.ok === true && result.skipped) return { ...result, ok: false, strict: true };
    return result;
  }

  async function readRecordSignature(provider, scope, editDocumentId, options = {}) {
    const documentId = _recordSignatureDocumentId(scope, editDocumentId);
    try {
      const managed = await _managementRecord(provider, documentId, options);
      return managed.record?.payload || null;
    } catch {
      return null;
    }
  }

  async function markRecordPending(provider, scope, record, meta = {}) {
    if (!record?.documentId) return { ok: false, skipped: true };
    const documentId = _recordSignatureDocumentId(scope, record.documentId);
    const entry = {
      signature_schema_version: 1,
      scope: _normalizeScope(scope),
      edit_document_id: String(record.documentId),
      payload_revision: String(record.revision || ''),
      state: 'pending-owner-signature',
      requested_at: new Date().toISOString(),
      requested_by: String(meta.requestedBy || ''),
    };
    await _saveManagementRecord(provider, documentId, () => entry, {
      managementAdapter: meta.managementAdapter || null,
    });
    return { ok: true, ...entry };
  }

  async function _recoverLegacyRecordKey(provider, scope, record, signature, options = {}, existing = null) {
    const store = window.MeldexOwnerKeyStore;
    if (!store?.recoverLegacyKey) return '';
    const matches = async (raw, row, signed) => {
      if (!signed?.hmac || !row?.documentId
          || signed.scope !== _normalizeScope(scope)
          || signed.edit_document_id !== row.documentId
          || signed.payload_revision !== String(row.revision || '')) return false;
      return await hmac(_recordSigningPayload(scope, row), { create: false, rawKey: raw }) === signed.hmac;
    };
    return store.recoverLegacyKey({ verify: async raw => {
      if (signature?.hmac) return matches(raw, record, signature);
      if (!Array.isArray(existing)) return false;
      const adapter = options.managementAdapter;
      const kind = window.MeldexSystemStorage?.SystemStorageKind?.VERSIONS;
      if (!adapter?.load || !kind) return false;
      let verified = 0;
      for (const entry of existing) {
        const signed = entry?.payload;
        if (!signed?.hmac || signed.scope !== _normalizeScope(scope) || !signed.edit_document_id) continue;
        const row = await adapter.load(kind, signed.edit_document_id);
        // An obsolete signature cannot prove ownership of the current record.
        if (!row || signed.payload_revision !== String(row.revision || '')) continue;
        if (!await matches(raw, row, signed)) return false;
        verified += 1;
      }
      return verified > 0;
    } });
  }

  async function signRecord(provider, scope, record, meta = {}) {
    if (!record?.documentId) return { ok: false, skipped: true };
    const target = _recordSigningPayload(scope, record);
    const signatureId = _recordSignatureDocumentId(scope, record.documentId);
    const storageOptions = { managementAdapter: meta.managementAdapter || null };
    let managed = null;
    let rawKey = meta.rawKey || await window.MeldexOwnerKeyStore?.getRawKey?.({ create: false });
    const scopeKey = `${_normalizeScope(scope)}:${meta.managementAdapter?._managementRoot || ''}`;
    if (!rawKey && meta.createKey !== false) {
      // 鍵の無い端末で、保存のたびに全署名を読み直さない。鍵を復旧すれば上で見つかり、ここへ来ない。
      if ((_missingOwnerKeyUntil.get(scopeKey) || 0) > Date.now()) {
        return { ok: false, missing_key: true, reason: 'owner-key-recovery-required' };
      }
      managed = await _managementRecord(provider, signatureId, storageOptions);
      const existing = typeof managed.adapter?.listDocuments === 'function'
        ? await managed.adapter.listDocuments(managed.kind, { prepareWrite: true, expectedAccountId: managed.expectedAccountId })
        : null;
      // 既存署名がある状態で鍵だけ失われた場合、新しい鍵を黙って作ると過去の
      // 正常レコードまで改変扱いになるため、初回署名時だけ生成する。
      // 署名できなくても保存は済んでいて、記録は「管理者署名待ち」として鍵のある端末が後で署名する。
      // 保存の裏側の処理なので、操作中の画面へ復旧のダイアログを出さない（復旧は設定と編集履歴から開ける）。
      if (!Array.isArray(existing) || existing.some(row => !!row?.payload?.hmac)) {
        rawKey = await _recoverLegacyRecordKey(provider, scope, record, null,
          { ...meta, managementAdapter: managed.adapter }, existing);
        if (!rawKey) {
          _missingOwnerKeyUntil.set(scopeKey, Date.now() + MISSING_OWNER_KEY_RETRY_MS);
          return { ok: false, missing_key: true, reason: 'owner-key-recovery-required' };
        }
      } else {
        rawKey = await window.MeldexOwnerKeyStore?.getRawKey?.({ create: true });
      }
    }
    const digest = await hmac(target, { create: false, rawKey });
    if (!digest) return { ok: false, missing_key: true, reason: 'owner-key-missing' };
    const entry = {
      ...target,
      payload: undefined,
      hmac: digest,
      state: 'signed',
      signed_at: new Date().toISOString(),
      signer: String(meta.signer || ''),
    };
    delete entry.payload;
    await _saveManagementRecord(provider, signatureId, () => entry, storageOptions, managed);
    return { ok: true, ...entry };
  }

  async function verifyRecord(provider, scope, record, options = {}) {
    if (!record?.documentId) return { ok: false, reason: 'record-missing' };
    if (Number(record?.payload?.integrity_schema_version || 0) < 1) {
      return { ok: false, status: 'legacy-unsigned', reason: 'legacy-unsigned' };
    }
    const signature = await readRecordSignature(provider, scope, record.documentId, options);
    if (!signature?.hmac) {
      return {
        ok: false,
        status: 'pending-owner-signature',
        reason: signature?.state === 'pending-owner-signature' ? 'pending-owner-signature' : 'signature-missing',
        signature,
      };
    }
    let key = options.rawKey || await window.MeldexOwnerKeyStore?.getRawKey?.({ create: false });
    if (!key && !options.rawKey) key = await _recoverLegacyRecordKey(provider, scope, record, signature, options);
    if (!key) {
      return { ok: false, status: 'owner-key-missing', missing_key: true, reason: 'owner-key-missing', signature };
    }
    const actual = await hmac(_recordSigningPayload(scope, record), { create: false, rawKey: key });
    const ok = actual === signature.hmac
      && String(signature.payload_revision || '') === String(record.revision || '')
      && String(signature.edit_document_id || '') === String(record.documentId || '');
    return {
      ok,
      status: ok ? 'verified' : 'tampered',
      reason: ok ? '' : 'signature-mismatch',
      expected: signature.hmac,
      actual,
      signature,
    };
  }

  async function recordAudit(provider, type, entry = {}) {
    if (!provider || typeof provider.writeJson !== 'function') return { ok: false };
    const managed = await _managementRecord(provider, AUDIT_LOG_DOCUMENT_ID);
    const beforeRows = Array.isArray(managed.record?.payload?.rows)
      ? managed.record.payload.rows
      : [];
    const auditEntry = {
      audit_id: _auditId(),
      type: String(type || 'event'),
      at: new Date().toISOString(),
      user: typeof getUsername === 'function' ? getUsername() : '',
      ...entry,
    };
    let nextRows = [];
    await _saveManagementRecord(provider, AUDIT_LOG_DOCUMENT_ID, current => {
      const latestRows = Array.isArray(current?.rows) ? current.rows : beforeRows;
      nextRows = _mergeAuditRows(beforeRows, latestRows, [auditEntry]);
      return { version: 1, rows: nextRows, updatedAt: new Date().toISOString() };
    });
    await sign(provider, 'audit_log', nextRows, { signer: auditEntry.user }).catch(() => null);
    return { ok: true, count: nextRows.length };
  }

  async function readAudit(provider, type = '') {
    const managed = await _managementRecord(provider, AUDIT_LOG_DOCUMENT_ID);
    const rows = Array.isArray(managed.record?.payload?.rows)
      ? managed.record.payload.rows
      : [];
    const list = Array.isArray(rows) ? rows : [];
    if (list.length) {
      const verification = await verify(provider, 'audit_log', list);
      if (verification?.ok === false) throw new Error('監査ログの署名検証に失敗しました');
    }
    const wanted = String(type || '').trim();
    return wanted ? list.filter(row => row?.type === wanted) : list;
  }

  window.MeldexKnowledgeSignature = {
    stableStringify,
    hmac,
    sign,
    verify,
    verifyStrict,
    readSignature,
    readRecordSignature,
    markRecordPending,
    signRecord,
    verifyRecord,
    recordAudit,
    readAudit,
  };
})();
