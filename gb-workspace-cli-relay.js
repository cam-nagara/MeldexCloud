(function () {
  const internals = window.__MeldexPwaDataAccessInternals;
  const handlers = window.__MeldexPwaDataAccessExtensions;
  if (!internals || !Array.isArray(handlers)) return;

  const {
    NOT_HANDLED,
    _normalizeFolderPath,
    _joinPath,
    _requirePwaProvider,
    _directoryHandle,
    _listDirectoryEntries,
    _readJsonSafe,
    _validateItemName,
  } = internals;

  const CHAT_DIR = '_chat';
  const REQUEST_DIR = '_chat/workspace-cli/requests';
  const PRESENCE_DIR = '_chat/workspace-cli/presence';
  const SECURITY_DIR = '_chat/workspace-cli/security';
  const SAFE_RELAY_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
  const RELAY_KEY_ID = /^ed25519:[a-f0-9]{64}$/;
  const PROVIDER_LABELS = {
    codex: 'Codex CLI',
    claude_code: 'Claude Code',
    antigravity_cli: 'Antigravity CLI',
  };
  const ADMIN_ROLES = new Set(['owner', 'admin']);
  // Phase 2: サーバー側(meldex_workspace_cli_service.presence_is_online)と同じ稼働判定式。
  const PRESENCE_MIN_INTERVAL_SECONDS = 60;
  const PRESENCE_MAX_INTERVAL_SECONDS = 600;
  const PRESENCE_DEFAULT_INTERVAL_SECONDS = 120;
  const PRESENCE_STALE_GRACE_SECONDS = 60;

  function _jsonString(value) {
    return JSON.stringify(String(value == null ? '' : value));
  }

  function _currentUser(url, body) {
    const candidate = body?.from || url?.searchParams?.get('_user') || (typeof getUsername === 'function' ? getUsername() : '');
    return String(candidate || 'anonymous').trim() || 'anonymous';
  }

  function _isAdminRole(role) {
    return ADMIN_ROLES.has(String(role || '').trim().toLowerCase());
  }

  function _currentWorkspaceCliRole(sourceFolder) {
    try {
      if (typeof getMyRoleForPath === 'function') return String(getMyRoleForPath(sourceFolder || '') || '').trim().toLowerCase();
    } catch {}
    try {
      if (typeof _myTeamRole !== 'undefined') return String(_myTeamRole || '').trim().toLowerCase();
    } catch {}
    return '';
  }

  function _requestSourceFolder(url, body) {
    const raw = body?.source_folder || body?.sourceFolder || url?.searchParams?.get('source_folder') || '';
    const normalized = _normalizeFolderPath(raw);
    if (!normalized || normalized === '.') return '';
    if (normalized.split('/').filter(Boolean).some(part => part === '.' || part === '..')) throw new Error('source_folder が不正です');
    return normalized;
  }

  function _safeRoomSegment(value, fallback) {
    const raw = String(value || '').trim() || fallback || 'general';
    if (raw === '.' || raw === '..' || raw.startsWith('.')) throw new Error('不正なルームパスです');
    return _validateItemName(raw.replace(/[\\/:*?"<>|]/g, '_'), 'room name');
  }

  function _normalizeDmRoomName(name) {
    const parts = String(name || '').split('__').map(part => part.trim()).filter(Boolean).sort((a, b) => a.localeCompare(b, 'ja'));
    if (parts.length !== 2) throw new Error('DMルーム名が不正です');
    return parts.join('__');
  }

  function _normalizeRoomPath(value) {
    const raw = _normalizeFolderPath(value || '');
    const parts = raw.split('/').filter(Boolean);
    if (!parts.length) return 'general';
    if (parts.some(part => part === '.' || part === '..' || part.startsWith('.'))) {
      throw new Error('不正なルームパスです');
    }
    if (parts[0] === CHAT_DIR) parts.shift();
    if (!parts.length) return 'general';
    if (parts.length >= 2 && ['dm', 'group', 'file'].includes(parts[0])) {
      const prefix = parts[0];
      const safeParts = parts.slice(1).map(part => _safeRoomSegment(part, prefix));
      if (prefix === 'dm') return 'dm/' + _normalizeDmRoomName(safeParts.join('__'));
      if (prefix === 'group') return 'group/' + safeParts.join('__');
      return 'file/' + safeParts.join('/');
    }
    if (parts.length === 1 && ['llm', 'dm', 'group', 'file'].includes(parts[0])) throw new Error('予約済みのルーム名です');
    return _safeRoomSegment(parts.join('_'), 'general');
  }

  function _roomDir(roomPath, sourceFolder) {
    return _joinPath(sourceFolder, CHAT_DIR, _normalizeRoomPath(roomPath));
  }

  function _roomMembers(room) {
    return String(room || '').split('/').pop().split('__').map(part => part.trim()).filter(Boolean);
  }

  async function _groupMembers(provider, roomPath, sourceFolder) {
    const data = await _readJsonSafe(provider, _joinPath(_roomDir(roomPath, sourceFolder), '_members.json'), {});
    const members = Array.isArray(data?.members) ? data.members : [];
    return members.map(member => String(member || '').trim()).filter(Boolean);
  }

  async function _assertRoomAccess(provider, roomPath, user, sourceFolder) {
    const normalized = _normalizeRoomPath(roomPath);
    const parts = normalized.split('/').filter(Boolean);
    if (parts[0] === 'dm') {
      const members = _roomMembers(normalized);
      if (members.length !== 2 || !members.includes(user)) throw new Error('このDMにはアクセスできません');
    }
    if (parts[0] === 'group') {
      const members = await _groupMembers(provider, normalized, sourceFolder);
      if (!members.includes(user)) throw new Error('このグループにはアクセスできません');
    }
    return normalized;
  }

  function _messageMarkdown(roomPath, from, text, timestamp) {
    return JSON.stringify({
      fileType: 'meldex-chat',
      schema_version: 1,
      type: 'chat-message',
      from: String(from == null ? '' : from),
      timestamp: String(timestamp == null ? '' : timestamp),
      room: String(roomPath == null ? '' : roomPath),
      text: String(text || ''),
    }, null, 2) + '\n';
  }

  function _randomHex(size) {
    const bytes = new Uint8Array(size);
    if (window.crypto?.getRandomValues) window.crypto.getRandomValues(bytes);
    else bytes.forEach((_, index) => { bytes[index] = Math.floor(Math.random() * 256); });
    return Array.from(bytes).map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function _messageFileName(date) {
    const pad = value => String(value).padStart(2, '0');
    return date.getFullYear()
      + pad(date.getMonth() + 1)
      + pad(date.getDate())
      + '_'
      + pad(date.getHours())
      + pad(date.getMinutes())
      + pad(date.getSeconds())
      + '_' + _randomHex(4) + '.mel-chat';
  }

  function _requestId(date) {
    const pad = value => String(value).padStart(2, '0');
    return 'wcli_' + date.getUTCFullYear()
      + pad(date.getUTCMonth() + 1)
      + pad(date.getUTCDate())
      + pad(date.getUTCHours())
      + pad(date.getUTCMinutes())
      + pad(date.getUTCSeconds())
      + '_' + _randomHex(6);
  }

  function _canonicalSigningValue(value) {
    if (Array.isArray(value)) return value.map(_canonicalSigningValue);
    if (!value || typeof value !== 'object') return value;
    return Object.keys(value).sort().reduce((result, key) => {
      result[key] = _canonicalSigningValue(value[key]);
      return result;
    }, {});
  }

  function _base64Url(bytes) {
    let binary = '';
    new Uint8Array(bytes).forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function _base64UrlBytes(value) {
    const raw = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(raw + '='.repeat((4 - raw.length % 4) % 4));
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  }

  function _unsignedSigningPayload(payload) {
    const copy = { ...(payload || {}) };
    delete copy.signature;
    delete copy.signature_scheme;
    return copy;
  }

  async function _sha256KeyId(publicBytes) {
    const digest = await crypto.subtle.digest('SHA-256', publicBytes);
    return 'ed25519:' + Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function _generateSigningKey() {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
    const publicBytes = await crypto.subtle.exportKey('raw', pair.publicKey);
    return { privateKey: pair.privateKey, publicKey: pair.publicKey, public_key: _base64Url(publicBytes), key_id: await _sha256KeyId(publicBytes) };
  }

  async function _signV2Payload(payload, privateKey, expectedKeyId) {
    if (!payload || payload.type !== 'workspace-cli-request' || payload.version !== 2) {
      throw new Error('旧形式または不正なrequestは署名できません');
    }
    if (!privateKey || privateKey.type !== 'private' || privateKey.extractable) {
      throw new Error('端末ローカルの非export鍵が必要です');
    }
    const unsigned = { ..._unsignedSigningPayload(payload), key_id: String(expectedKeyId || '') };
    if (!/^ed25519:[a-f0-9]{64}$/.test(unsigned.key_id)) throw new Error('端末公開鍵IDが不正です');
    const bytes = new TextEncoder().encode(JSON.stringify(_canonicalSigningValue(unsigned)));
    const signature = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, bytes);
    return { ...unsigned, signature_scheme: 'ed25519-v1', signature: _base64Url(signature) };
  }

  async function _signEnrollmentPayload(payload, keyPair) {
    if (!payload || payload.type !== 'workspace-cli-enrollment-request' || payload.version !== 1) {
      throw new Error('端末登録申請の形式が不正です');
    }
    if (!keyPair?.privateKey || keyPair.privateKey.extractable || keyPair.key_id !== payload.key_id
      || keyPair.public_key !== payload.public_key) {
      throw new Error('端末登録申請と端末ローカル鍵が一致しません');
    }
    const unsigned = _unsignedSigningPayload(payload);
    const bytes = new TextEncoder().encode(JSON.stringify(_canonicalSigningValue(unsigned)));
    const signature = await crypto.subtle.sign({ name: 'Ed25519' }, keyPair.privateKey, bytes);
    return { ...unsigned, signature_scheme: 'ed25519-v1', signature: _base64Url(signature) };
  }

  async function _verifyOwnerPin(pin, expectedWorkspaceId, pinnedKeyId) {
    if (!pin || pin.type !== 'workspace-cli-owner-pin' || pin.version !== 1
      || pin.workspace_id !== expectedWorkspaceId || pin.signature_scheme !== 'ed25519-v1') return false;
    const publicBytes = _base64UrlBytes(pin.public_key);
    const keyId = await _sha256KeyId(publicBytes);
    if (keyId !== pin.key_id || (pinnedKeyId && keyId !== pinnedKeyId)) return false;
    const publicKey = await crypto.subtle.importKey('raw', publicBytes, { name: 'Ed25519' }, false, ['verify']);
    const bytes = new TextEncoder().encode(JSON.stringify(_canonicalSigningValue(_unsignedSigningPayload(pin))));
    return crypto.subtle.verify({ name: 'Ed25519' }, publicKey, _base64UrlBytes(pin.signature), bytes);
  }

  async function _verifySignedValue(value, publicKeyValue) {
    if (!value || value.signature_scheme !== 'ed25519-v1') return false;
    const publicKey = await crypto.subtle.importKey(
      'raw', _base64UrlBytes(publicKeyValue), { name: 'Ed25519' }, false, ['verify'],
    );
    const bytes = new TextEncoder().encode(JSON.stringify(_canonicalSigningValue(_unsignedSigningPayload(value))));
    return crypto.subtle.verify({ name: 'Ed25519' }, publicKey, _base64UrlBytes(value.signature), bytes);
  }

  async function _sha256Hex(value) {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function _validateSignedRequestV2(request, ledger, ownerPin, expectedWorkspaceId, pinnedOwnerKeyId) {
    if (!await _verifyOwnerPin(ownerPin, expectedWorkspaceId, pinnedOwnerKeyId)) throw new Error('所有者公開鍵pinが一致しません');
    if (!ledger || ledger.type !== 'workspace-cli-key-ledger' || ledger.version !== 1
      || ledger.workspace_id !== expectedWorkspaceId || ledger.owner_key_id !== ownerPin.key_id
      || !await _verifySignedValue(ledger, ownerPin.public_key)) throw new Error('所有者署名済み端末台帳が不正です');
    if (!request || request.type !== 'workspace-cli-request' || request.version !== 2
      || request.workspace_id !== expectedWorkspaceId || request.responder_policy_version !== 'answer-only-v2'
      || request.read_only !== true || String(request.source_folder || '') !== '') {
      throw new Error('旧形式・ローカルpath付き・answer-onlyでない依頼は利用できません');
    }
    if (['path', 'relative_path', 'attachment_path'].some(key => Object.prototype.hasOwnProperty.call(request, key))) {
      throw new Error('添付pathの直接指定は利用できません');
    }
    const entries = Array.isArray(ledger.keys) ? ledger.keys : [];
    const device = entries.find(item => item?.key_id === request.key_id && item?.kind === 'device' && !item?.revoked_at);
    if (!device || device.user_id !== request.user_id || device.device_id !== request.device_id
      || !await _verifySignedValue(request, device.public_key)) throw new Error('未登録・失効・改ざんされた端末依頼です');
    if (device.admin_cli_chat_allowed !== true) throw new Error('このユーザーには管理者PCのCLI返答が許可されていません');
    const node = entries.find(item => item?.kind === 'node' && item?.node_id === request.target_node_id && !item?.revoked_at);
    if (!node) throw new Error('未登録または失効済みの管理者PCです');
    const issued = Date.parse(request.issued_at || '');
    const expires = Date.parse(request.expires_at || '');
    const now = Date.now();
    if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued > now + 60000 || expires <= now
      || expires <= issued || expires - issued > 30 * 60 * 1000) throw new Error('依頼の時刻または期限が不正です');
    if (!request.text || await _sha256Hex(request.text) !== request.text_sha256) throw new Error('依頼本文が改ざんされています');
    if (!Array.isArray(request.attachments_manifest)
      || await _sha256Hex(new TextEncoder().encode(JSON.stringify(_canonicalSigningValue(request.attachments_manifest)))) !== request.attachments_manifest_sha256
      || request.attachments_manifest.some(item => !item || 'relative_path' in item || 'path' in item)) {
      throw new Error('添付manifestが改ざんされています');
    }
    if (!request.context_snapshot || request.context_snapshot.sha256 !== request.context_snapshot_sha256) {
      throw new Error('回答用文脈snapshotが不正です');
    }
    return true;
  }

  // Phase 4A protocol adapter only. UIや自動enrollmentはPhase 4Bまで追加しない。
  // privateKeyは非export CryptoKeyのまま端末ローカルで扱い、共有フォルダへは公開鍵だけを出す。
  window.__MeldexWorkspaceCliSigningProtocol = Object.freeze({
    canonicalize: value => JSON.stringify(_canonicalSigningValue(value)),
    generateSigningKey: _generateSigningKey,
    signEnrollmentRequest: _signEnrollmentPayload,
    signRequestV2: _signV2Payload,
    verifyOwnerPin: _verifyOwnerPin,
    validateSignedRequestV2: _validateSignedRequestV2,
  });

  async function _writeChatMessage(provider, sourceFolder, roomPath, from, text, now) {
    const roomDir = _roomDir(roomPath, sourceFolder);
    await _directoryHandle(provider, roomDir, true);
    const filePath = _joinPath(roomDir, _messageFileName(now));
    await provider.writeText(filePath, _messageMarkdown(roomPath, from, text, now.toISOString()));
  }

  function _presenceHeartbeatInterval(node) {
    const raw = Number(node?.heartbeat_interval_seconds);
    const interval = Number.isFinite(raw) ? raw : PRESENCE_DEFAULT_INTERVAL_SECONDS;
    return Math.max(PRESENCE_MIN_INTERVAL_SECONDS, Math.min(interval, PRESENCE_MAX_INTERVAL_SECONDS));
  }

  function _presenceIsOnline(node, nowMs) {
    const raw = String(node?.updated_at || '').trim();
    if (!raw) return false;
    const updatedMs = Date.parse(raw);
    if (Number.isNaN(updatedMs)) return false;
    const thresholdMs = (_presenceHeartbeatInterval(node) * 3 + PRESENCE_STALE_GRACE_SECONDS) * 1000;
    const ageMs = nowMs - updatedMs;
    if (ageMs < -PRESENCE_STALE_GRACE_SECONDS * 1000) return false;
    return ageMs <= thresholdMs;
  }

  // Phase 2: Cloud直結ではowner鍵pin/端末承認UIがまだ無いため、共有presenceを信用しない。
  // 署名らしいフィールドの存在確認だけでは偽装を防げないので、Phase 4の明示登録まで常に停止中を返す。
  async function _dropboxWorkspaceCliPresence(url) {
    return {
      online: false,
      node_name: '',
      updated_at: '',
      stale_after_seconds: PRESENCE_DEFAULT_INTERVAL_SECONDS * 3 + PRESENCE_STALE_GRACE_SECONDS,
      nodes: [],
      unavailable_reason: 'device-signing-not-enrolled',
    };
  }

  function _signedTimeCurrent(value, maxLifetime = Infinity) {
    const now = Date.now();
    const issued = Date.parse(value?.issued_at);
    const expires = Date.parse(value?.expires_at);
    return issued <= now + 60000 && expires > now && expires > issued && expires - issued <= maxLifetime;
  }

  async function _cloudRelayWorkspace(url, body, access) {
    const workspaceId = String(body?.workspace_id || url.searchParams.get('workspace_id') || '').trim();
    if (!SAFE_RELAY_ID.test(workspaceId)) throw new Error('ワークスペースを選択してください');
    const provider = await _requirePwaProvider(access);
    const sourceFolder = await internals._resolveCloudWorkspaceFolder(workspaceId);
    if (!sourceFolder || sourceFolder === '.') throw new Error('ワークスペースのDropboxフォルダが設定されていません');
    const source = _requestSourceFolder(null, { source_folder: sourceFolder });
    if (!source) throw new Error('ワークスペースのDropboxフォルダが設定されていません');
    const user = _currentUser(null, {});
    if (user === 'anonymous') throw new Error('ワークスペースにログインしてください');
    const meta = await _readJsonSafe(provider, _joinPath(source, '_Meldex_workspace.json'), null);
    const member = meta?.id === workspaceId && Array.isArray(meta.members)
      ? meta.members.find(item => String(item?.name || item?.user || '').trim() === user) : null;
    if (!member) throw new Error('ワークスペースのメンバーであることを確認できません');
    return { provider, source, workspaceId, user, allowed: member.adminCliChatAllowed === true && String(member.role || '').trim().toLowerCase() === 'owner' };
  }

  async function _readCloudOwnerPin(scope, keyId) {
    if (!RELAY_KEY_ID.test(keyId)) throw new Error('所有者から受け取った公開鍵IDを入力してください');
    const pin = await _readJsonSafe(scope.provider, _joinPath(scope.source, SECURITY_DIR, 'owner-pin.json'), null);
    if (!_signedTimeCurrent(pin) || !await _verifyOwnerPin(pin, scope.workspaceId, keyId)) {
      throw new Error('所有者公開鍵IDが一致しないか、期限切れです');
    }
    return pin;
  }

  async function _readCloudRelayLedger(scope, pin) {
    const ledger = await _readJsonSafe(scope.provider, _joinPath(scope.source, SECURITY_DIR, 'key-ledger.json'), null);
    if (ledger?.type !== 'workspace-cli-key-ledger' || ledger.version !== 1 || ledger.workspace_id !== scope.workspaceId
      || ledger.owner_key_id !== pin.key_id || !Array.isArray(ledger.keys) || !await _verifySignedValue(ledger, pin.public_key)) {
      throw new Error('所有者署名済み端末台帳を確認できません');
    }
    return ledger;
  }

  function _cloudRelayDevice(scope, ledger, deviceId, keyId) {
    return ledger.keys.find(item => item?.kind === 'device' && !item.revoked_at
      && item.admin_cli_chat_allowed === true && item.user_id === scope.user
      && item.device_id === deviceId && (!keyId || item.key_id === keyId));
  }

  async function _cloudRelayNode(scope, entry) {
    if (!entry || entry.kind !== 'node' || entry.revoked_at || !SAFE_RELAY_ID.test(entry.node_id || '')) return null;
    const node = await _readJsonSafe(scope.provider, _joinPath(scope.source, PRESENCE_DIR, entry.node_id + '.json'), null);
    if (node?.type !== 'workspace-cli-presence' || node.version !== 2 || node.workspace_id !== scope.workspaceId
      || node.node_id !== entry.node_id || node.key_id !== entry.key_id || !_signedTimeCurrent(node)
      || !await _verifySignedValue(node, entry.public_key)) return null;
    return { ...node, online: _presenceIsOnline(node, Date.now()), signature_verified: true };
  }

  async function _writeCloudRelayNew(scope, path, value) {
    if (typeof scope.provider.uploadBytesConditional !== 'function') throw new Error('依頼を安全に作成できるDropbox接続が必要です');
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    await scope.provider.uploadBytesConditional(_joinPath(scope.source, path), bytes, null, { deferParentCreation: true });
  }

  async function _readCloudRelayAttempt(scope, pin, ledger, id, attempt) {
    if (!SAFE_RELAY_ID.test(id || '') || !SAFE_RELAY_ID.test(attempt || '')) throw new Error('依頼IDが不正です');
    const attemptKey = await _sha256Hex(id + '\0' + attempt);
    const requestFile = _joinPath(scope.source, REQUEST_DIR, id + '--' + attemptKey.slice(0, 16) + '.json');
    const request = await _readJsonSafe(scope.provider, requestFile, null);
    const device = _cloudRelayDevice(scope, ledger, request?.device_id, request?.key_id);
    if (!device || !RELAY_KEY_ID.test(request?.key_id || '') || request.type !== 'workspace-cli-request' || request.version !== 2
      || request.workspace_id !== scope.workspaceId || request.user_id !== scope.user || request.id !== id
      || request.attempt_id !== attempt || !await _verifySignedValue(request, device.public_key)) {
      throw new Error('署名済み依頼を確認できません');
    }
    const room = await _assertRoomAccess(scope.provider, request.room, scope.user, scope.source);
    if (room !== request.room) throw new Error('依頼のルームを確認できません');
    const stateFile = _joinPath(scope.source, '_chat/workspace-cli/states', attemptKey + '.json');
    const state = await _readJsonSafe(scope.provider, stateFile, null);
    const model = { signature_verified: true, owner_key_id: pin.key_id };
    if (!state) {
      return { attemptKey, request, device, model: {
        ...model, status: _signedTimeCurrent(request) ? 'queued' : 'expired', updated_at: request.issued_at,
      } };
    }
    const node = ledger.keys.find(entry => entry?.kind === 'node' && !entry.revoked_at
      && entry.node_id === request.target_node_id && entry.key_id === state.key_id);
    if (!node || state.type !== 'workspace-cli-state' || state.version !== 1 || !_signedTimeCurrent(state)
      || state.workspace_id !== scope.workspaceId || state.request_id !== id || state.attempt_id !== attempt
      || state.request_nonce !== request.nonce || state.target_node_id !== node.node_id || state.node_id !== node.node_id
      || !await _verifySignedValue(state, node.public_key)) throw new Error('署名済み依頼状態を確認できません');
    if (state.state === 'done') {
      const resultFile = _joinPath(scope.source, '_chat/workspace-cli/results', attemptKey + '.json');
      const result = await _readJsonSafe(scope.provider, resultFile, null);
      if (result?.type !== 'workspace-cli-result' || result.version !== 2 || result.status !== 'done'
        || result.workspace_id !== scope.workspaceId || result.request_id !== id || result.attempt_id !== attempt
        || result.request_nonce !== request.nonce || result.request_from !== scope.user
        || result.node_id !== node.node_id || result.key_id !== node.key_id || !_signedTimeCurrent(result)
        || !state.lease_id || result.lease_id !== state.lease_id || result.fencing_token !== state.fencing_token
        || typeof result.display_markdown !== 'string' || await _sha256Hex(result.display_markdown) !== result.display_sha256
        || !await _verifySignedValue(result, node.public_key)) throw new Error('署名済み返答を確認できません');
    }
    const status = ['blocked_unsafe', 'blocked_quota'].includes(state.state) ? 'rejected' : state.state;
    return { attemptKey, request, device, model: { ...model, status, updated_at: state.issued_at, rejection_code: state.rejection_code } };
  }

  function _cloudRetryRequest(request, attemptKey, issued, expires, nonce) {
    return {
      ..._unsignedSigningPayload(request),
      attempt_id: 'retry-' + attemptKey.slice(0, 32), nonce, status: 'queued',
      requested_at: issued, issued_at: issued, created_at: issued, expires_at: expires,
    };
  }

  async function _cloudRelayControl(scope, pin, ledger, route, body) {
    const submitted = route === 'control-accept' ? body?.signed_control : body;
    const { attemptKey, request, device, model } = await _readCloudRelayAttempt(
      scope, pin, ledger, submitted?.request_id, submitted?.attempt_id,
    );
    if (device.device_id !== submitted.device_id) throw new Error('この依頼を送った端末の鍵が必要です');
    const cancel = submitted.action === 'cancel';
    const retry = submitted.action === 'retry';
    if ((cancel && !['queued', 'assigned', 'validating', 'running', 'posting'].includes(model.status))
      || (retry && !['failed', 'cancelled', 'expired', 'rejected'].includes(model.status))
      || (!cancel && !retry)) throw new Error('現在の依頼状態ではこの操作を行えません');
    if (route === 'control-prepare') {
      const now = new Date();
      const issued = now.toISOString();
      return { unsigned_control: {
        type: 'workspace-cli-control', version: 1, workspace_id: scope.workspaceId,
        request_id: request.id, attempt_id: request.attempt_id, request_nonce: request.nonce,
        user_id: scope.user, device_id: device.device_id, key_id: device.key_id,
        action: submitted.action, nonce: crypto.randomUUID(), issued_at: issued,
        expires_at: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
      }, unsigned_retry_request: retry ? _cloudRetryRequest(
        request, attemptKey, issued, new Date(now.getTime() + 30 * 60 * 1000).toISOString(), crypto.randomUUID(),
      ) : null };
    }
    if (submitted.type !== 'workspace-cli-control' || submitted.version !== 1 || submitted.workspace_id !== scope.workspaceId
      || submitted.user_id !== scope.user || submitted.key_id !== device.key_id || submitted.request_nonce !== request.nonce
      || !_signedTimeCurrent(submitted, 5 * 60 * 1000) || !await _verifySignedValue(submitted, device.public_key)) {
      throw new Error('署名済み依頼制御を確認できません');
    }
    if (cancel) {
      await _writeCloudRelayNew(scope, '_chat/workspace-cli/controls/' + attemptKey + '.json', submitted);
      return { ok: true, control_status: 'cancel_requested' };
    }
    const next = body.signed_retry_request;
    await _validateSignedRequestV2(next, ledger, pin, scope.workspaceId, pin.key_id);
    const expected = _cloudRetryRequest(request, attemptKey, next.issued_at, next.expires_at, next.nonce);
    const canonical = value => JSON.stringify(_canonicalSigningValue(value));
    if (canonical(expected) !== canonical(_unsignedSigningPayload(next))) throw new Error('再試行の依頼内容が元の依頼と一致しません');
    // 旧試行が終了済みなので、新試行の一意なファイルだけを条件付きで作成する。
    return _acceptCloudSignedRequest(scope, next);
  }

  async function _handleCloudRelayPhase4a({ method, body, url, pathname }) {
    const action = {
      'POST /workspace-cli/phase4a/owner-trust': 'trust',
      'GET /workspace-cli/phase4a/presence': 'presence',
      'POST /workspace-cli/phase4a/enrollments': 'enroll',
      'POST /workspace-cli/phase4a/request-v2/prepare': 'prepare',
      'POST /workspace-cli/phase4a/request-v2/accept': 'accept',
      'GET /workspace-cli/phase4a/request-state': 'state',
      'POST /workspace-cli/phase4a/control-v2/prepare': 'control-prepare',
      'POST /workspace-cli/phase4a/control-v2/accept': 'control-accept',
    }[method + ' ' + pathname];
    if (!action) throw new Error('この管理者PCのCLI操作はCloudで利用できません');
    const write = ['enroll', 'accept', 'control-accept'].includes(action);
    const scope = await _cloudRelayWorkspace(url, body?.signed_request || body?.signed_control || body, write ? 'readwrite' : 'read');
    if (!scope.allowed) {
      if (action === 'presence') return { request_allowed: false };
      throw new Error('このユーザーには管理者PCのCLI返答が許可されていません');
    }
    const trustKey = 'meldex-workspace-cli-owner-pin:' + scope.workspaceId;
    if (action === 'trust') {
      const pin = await _readCloudOwnerPin(scope, String(body?.owner_key_id || '').trim());
      localStorage.setItem(trustKey, pin.key_id);
      return { ok: true };
    }
    const trust = localStorage.getItem(trustKey);
    if (!trust && action === 'presence') return { request_allowed: true, owner_trust_required: true };
    let pin;
    try { pin = await _readCloudOwnerPin(scope, trust); }
    catch (error) {
      if (action === 'presence') return { request_allowed: true, owner_trust_required: true };
      throw error;
    }
    if (action === 'enroll') {
      if (body?.type !== 'workspace-cli-enrollment-request' || body.version !== 1 || body.kind !== 'device'
        || body.user_id !== scope.user || body.workspace_id !== scope.workspaceId || body.node_id !== ''
        || !SAFE_RELAY_ID.test(body.device_id || '') || !RELAY_KEY_ID.test(body.key_id || '')
        || !_signedTimeCurrent(body, 15 * 60 * 1000)
        || await _sha256KeyId(_base64UrlBytes(body.public_key)) !== body.key_id
        || !await _verifySignedValue(body, body.public_key)) throw new Error('端末登録申請の署名が不正です');
      const enrollmentId = await _sha256Hex(JSON.stringify(_canonicalSigningValue(body)));
      await _writeCloudRelayNew(scope, _joinPath(SECURITY_DIR, 'enrollments', enrollmentId + '.json'), body);
      return { ok: true, enrollment_id: enrollmentId, status: 'pending-owner-approval' };
    }
    const ledger = await _readCloudRelayLedger(scope, pin);
    if (action === 'presence') {
      const deviceId = url.searchParams.get('device_id');
      const keyId = url.searchParams.get('device_key_id');
      const nodes = [];
      for (const entry of ledger.keys) {
        const node = await _cloudRelayNode(scope, entry);
        if (node) nodes.push(node);
      }
      return {
        nodes, owner_key_id: pin.key_id, signature_verified: true, request_allowed: true,
        device_approved: Boolean(deviceId && keyId && _cloudRelayDevice(scope, ledger, deviceId, keyId)),
      };
    }
    if (action === 'accept') {
      const request = body?.signed_request;
      await _validateSignedRequestV2(request, ledger, pin, scope.workspaceId, pin.key_id);
      return _acceptCloudSignedRequest(scope, request);
    }
    if (action === 'state') {
      const { model } = await _readCloudRelayAttempt(scope, pin, ledger, url.searchParams.get('request_id'), url.searchParams.get('attempt_id'));
      return model;
    }
    if (action.startsWith('control-')) return _cloudRelayControl(scope, pin, ledger, action, body);
    if (!_cloudRelayDevice(scope, ledger, body?.device_id)) throw new Error('この端末は所有者に承認されていません');
    const target = ledger.keys.find(entry => entry?.kind === 'node' && entry.node_id === body?.target_node_id && !entry.revoked_at);
    const node = await _cloudRelayNode(scope, target);
    if (!node?.online || node.accepting !== true || node.capability_status !== 'ready' || node.provider_capability_status !== 'ready'
      || node.responder_policy_version !== 'answer-only-v2' || !Object.hasOwn(PROVIDER_LABELS, node.assistant_provider)) {
      throw new Error('管理者PCのCLIは現在依頼を受け付けていません');
    }
    const room = await _assertRoomAccess(scope.provider, body?.room, scope.user, scope.source);
    if (room !== body?.room) throw new Error('依頼のルームを確認できません');
    const text = String(body?.text || '').trim();
    if (!text || Array.from(text).length > 200000) throw new Error('依頼内容が空または長すぎます');
    const now = new Date();
    const issued = now.toISOString();
    const id = _requestId(now);
    const emptyContextSha = await _sha256Hex('');
    return { unsigned_request: {
      type: 'workspace-cli-request', version: 2, id, attempt_id: id + '-attempt-1', nonce: crypto.randomUUID(),
      status: 'queued', issued_at: issued, requested_at: issued, created_at: issued,
      expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
      workspace_id: scope.workspaceId, source_folder: '', room,
      user_id: scope.user, from: scope.user, device_id: body.device_id, target_node_id: node.node_id,
      provider: node.assistant_provider, provider_label: node.assistant_provider,
      responder_policy_version: 'answer-only-v2', read_only: true, requester_role: 'member',
      text, text_sha256: await _sha256Hex(text), attachments_manifest: [],
      attachments_manifest_sha256: await _sha256Hex('[]'),
      context_snapshot: { version: 1, room, sources: [], sha256: emptyContextSha }, context_snapshot_sha256: emptyContextSha,
    } };
  }

  async function _acceptCloudSignedRequest(scope, request) {
    if (scope.user !== request.user_id) throw new Error('ログイン利用者と署名端末の利用者が一致しません');
    const room = await _assertRoomAccess(scope.provider, request.room, scope.user, scope.source);
    if (room !== request.room) throw new Error('署名依頼のルームが一致しません');
    if (!SAFE_RELAY_ID.test(request.id || '') || !SAFE_RELAY_ID.test(request.attempt_id || '')) throw new Error('署名依頼のIDが不正です');
    const attemptKey = await _sha256Hex(request.id + '\0' + request.attempt_id);
    const requestPath = _joinPath(REQUEST_DIR, request.id + '--' + attemptKey.slice(0, 16) + '.json');
    await _writeCloudRelayNew(scope, requestPath, request);
    return { ok: true, request_id: request.id, attempt_id: request.attempt_id, status: 'queued', room };
  }

  handlers.push(async function _dropboxWorkspaceCliHandler({ method, body, url, pathname }) {
    if (!/^\/workspace-cli(\/|$)/.test(pathname)) return NOT_HANDLED;
    if (pathname.startsWith('/workspace-cli/phase4a/')) return _handleCloudRelayPhase4a({ method, body, url, pathname });
    if (pathname === '/workspace-cli/presence' && method === 'GET') {
      return _dropboxWorkspaceCliPresence(url);
    }
    if (pathname === '/workspace-cli/request' && method === 'POST') {
      throw new Error('旧外部中継入口は廃止されました。端末署名済みv2入口を使用してください');
    }
    if (pathname !== '/workspace-cli/request-v2/accept' || method !== 'POST') {
      throw new Error('クラウドモードでは管理者PCの中継設定は変更できません');
    }
    const request = body?.signed_request;
    if (!request) throw new Error('この端末は管理者AIへの依頼用にまだ登録されていません');
    const provider = await _requirePwaProvider('readwrite');
    const sourceFolder = _requestSourceFolder(url, request);
    const workspaceId = String(request.workspace_id || '').trim();
    if (!workspaceId) throw new Error('署名依頼のworkspace IDがありません');
    const pinPath = _joinPath(sourceFolder, '_chat/workspace-cli/security/owner-pin.json');
    const ledgerPath = _joinPath(sourceFolder, '_chat/workspace-cli/security/key-ledger.json');
    const ownerPin = await _readJsonSafe(provider, pinPath, null);
    const ledger = await _readJsonSafe(provider, ledgerPath, null);
    const workspaceMeta = await _readJsonSafe(provider, _joinPath(sourceFolder, '_Meldex_workspace.json'), null);
    const storageKey = 'meldex-workspace-cli-owner-pin:' + workspaceId;
    const pinnedOwnerKeyId = String(localStorage.getItem(storageKey) || '');
    if (!pinnedOwnerKeyId) throw new Error('このワークスペースの所有者公開鍵を確認していません');
    await _validateSignedRequestV2(request, ledger, ownerPin, workspaceId, pinnedOwnerKeyId);
    const user = _currentUser(null, {});
    if (user !== request.user_id) throw new Error('ログイン利用者と署名端末の利用者が一致しません');
    const member = Array.isArray(workspaceMeta?.members)
      ? workspaceMeta.members.find(item => item && String(item.name || item.user || '').trim() === user)
      : null;
    if (workspaceMeta?.id !== workspaceId || member?.adminCliChatAllowed !== true || String(member?.role || '').trim().toLowerCase() !== 'owner') {
      throw new Error('このユーザーには管理者PCのCLI返答が許可されていません');
    }
    return _acceptCloudSignedRequest({ provider, source: sourceFolder, user }, request);
  });
})();

(function () {
  function _htmlEsc(value) {
    return MeldexEscape.html(value);
  }

  function _icon(name, size) {
    return typeof lucide === 'function' ? lucide(name, size || 14) : '';
  }

  function _workspaceCliChatElement(event, id) {
    const actionTarget = event?.currentTarget instanceof Element
      ? event.currentTarget
      : (event?.target instanceof Element ? event.target.closest('[data-action]') : null);
    const chatRoot = actionTarget?.closest?.('[id="rp-chat"]');
    return chatRoot?.querySelector?.(`[id="${id}"]`) || document.getElementById(id);
  }

  function _button(event) {
    return _workspaceCliChatElement(event, 'team-workspace-cli-btn')
      || document.querySelector('[data-action="sendWorkspaceCliRelayRequestClick(event)"]');
  }

  function sendWorkspaceCliRelayRequestClick(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    // 古い取得済みHTMLが残っていても、署名付きの入口だけに接続する。
    return window.MeldexExternalResponderUi?.sendSignedRequest() ?? false;
  }

  function _workspaceRows(config) {
    const rows = Array.isArray(config?.workspaces) ? config.workspaces : [];
    if (!rows.length) return '<div class="gb-section-desc">登録済みワークスペースがありません。</div>';
    const enabledIds = Array.isArray(config?.enabled_workspace_ids) ? config.enabled_workspace_ids : [];
    const allEnabled = enabledIds.length === 0;
    return rows.map(item => {
      const checked = allEnabled || item.enabled ? 'checked' : '';
      return `<label class="gb-check" style="display:flex;margin-top:6px;min-width:0;">
        <input type="checkbox" data-workspace-cli-workspace="${_htmlEsc(item.id)}" ${checked}>
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${_htmlEsc(item.folder || '')}">${_htmlEsc(item.name || item.id)}</span>
      </label>`;
    }).join('');
  }

  const RELAY_PROVIDER_LABELS = { codex: 'Codex CLI', claude_code: 'Claude Code', antigravity_cli: 'Antigravity CLI' };

  function _relayProviderOptionsHtml(selected) {
    const current = String(selected || 'codex');
    return Object.entries(RELAY_PROVIDER_LABELS).map(([key, label]) => (
      `<option value="${_htmlEsc(key)}" ${key === current ? 'selected' : ''}>${_htmlEsc(label)}</option>`
    )).join('');
  }

  // Phase 6: 設定応答にはもともと稼働状態(status)が入っているが、これまで表示していなかった。
  function _formatRelayRuntimeStatusLine(status) {
    const running = !!status?.running;
    const lastScan = status?.last_scan_at ? _formatPresenceTime(status.last_scan_at) : '未実施';
    const processed = Number(status?.processed_count || 0);
    const lastError = String(status?.last_error || '').trim();
    const parts = [
      `現在: ${running ? '稼働中' : '停止中'}`,
      `最終確認 ${lastScan}`,
      `処理済み ${processed}件`,
    ];
    if (lastError) parts.push(`直近のエラー: ${lastError}`);
    return parts.join(' / ');
  }

  function _renderRelaySettings(container, config) {
    if (!container) return;
    container.innerHTML = `
      <div style="border-top:1px solid var(--border);margin-top:12px;padding-top:12px;">
        <div class="gb-section-desc" data-e2e-id="settings-workspace-cli-privacy-notice" style="display:flex;align-items:center;gap:4px;margin-bottom:8px;">
          <span>DMと非公開ルームは共有フォルダに保存されます</span>
          ${fieldHelp('Meldexの画面では当事者以外に表示されませんが、共有フォルダを直接開ける人は読めます。DMの内容は、管理者AIが答えるための材料として使われることがあります。')}
        </div>
        <div class="gb-check-help-row">
          <label class="gb-check">
            <input id="settings-workspace-cli-enabled" type="checkbox" ${config?.enabled ? 'checked' : ''}>
            <span>管理者本人の端末から、このPCのCLIへ依頼できるようにする</span>
          </label>
          ${fieldHelp('このPCの所有者を1人に特定でき、ワークスペースでも所有者として承認された本人の依頼だけを処理します。他のメンバーは各自のAPIキーまたはCLIを使ってください。')}
        </div>
        <div id="settings-workspace-cli-runtime-status" class="gb-section-desc" style="margin-top:6px;" data-e2e-id="settings-workspace-cli-runtime-status">${_htmlEsc(_formatRelayRuntimeStatusLine(config?.status))}</div>
        <div style="display:grid;grid-template-columns:minmax(120px,1fr) 90px;gap:8px;margin-top:8px;">
          <input id="settings-workspace-cli-node-name" class="gb-input" value="${_htmlEsc(config?.node_name || '')}" placeholder="このPCの表示名">
          <input id="settings-workspace-cli-poll-interval" class="gb-input" type="number" min="2" max="3600" value="${Number(config?.poll_interval_seconds || 5)}" title="確認間隔（秒）">
        </div>
        <div class="gb-check-help-row" style="margin-top:8px;">
          <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;flex:1;min-width:0;">
            <span>本人の依頼に使うCLI</span>
            <select id="settings-workspace-cli-provider" class="gb-select gb-select-medium" data-e2e-id="settings-workspace-cli-provider">${_relayProviderOptionsHtml(config?.provider)}</select>
          </label>
          ${fieldHelp('ほかのメンバーは利用できません。本人からの依頼も読み取り専用です。')}
        </div>
        <label class="gb-check" style="margin-top:8px;">
          <input id="settings-workspace-cli-all-workspaces" type="checkbox" ${(config?.enabled_workspace_ids || []).length ? '' : 'checked'}>
          <span>登録済みワークスペースすべてを対象にする</span>
        </label>
        <div id="settings-workspace-cli-workspaces" style="margin-top:4px;max-height:120px;overflow:auto;">${_workspaceRows(config)}</div>
        <div class="btn-row" style="justify-content:flex-start;gap:8px;margin-top:10px;flex-wrap:wrap;">
          <button type="button" class="gb-btn gb-btn-sm" id="settings-workspace-cli-refresh">${_icon('refreshCw',14)} 状態を更新</button>
          <button type="button" class="gb-btn gb-btn-sm" id="settings-workspace-cli-save">${_icon('save',14)} 中継設定を保存</button>
        </div>
        <div id="settings-workspace-cli-status" class="gb-section-desc" style="margin-top:6px;"></div>
      </div>
    `;
    container.querySelector('#settings-workspace-cli-refresh')?.addEventListener('click', () => renderWorkspaceCliRelaySettingsForSettings(container.closest('.modal-overlay') || document));
    container.querySelector('#settings-workspace-cli-save')?.addEventListener('click', () => saveWorkspaceCliRelaySettingsFromSettingsDialog(container.closest('.modal-overlay') || document));
    container.querySelector('#settings-workspace-cli-all-workspaces')?.addEventListener('change', (event) => {
      const disabled = !!event.target.checked;
      container.querySelectorAll('[data-workspace-cli-workspace]').forEach(cb => { cb.disabled = disabled; });
    });
    const allCb = container.querySelector('#settings-workspace-cli-all-workspaces');
    if (allCb?.checked) container.querySelectorAll('[data-workspace-cli-workspace]').forEach(cb => { cb.disabled = true; });
    if (typeof replaceIcons === 'function') replaceIcons(container);
  }

  async function renderWorkspaceCliRelaySettingsForSettings(root) {
    const scope = root?.querySelector ? root : document;
    const container = scope.querySelector('#settings-workspace-cli-relay-container') || document.getElementById('settings-workspace-cli-relay-container');
    if (!container) return;
    container.innerHTML = '<div class="gb-section-desc">中継設定を読み込み中...</div>';
    try {
      const config = await apiFetch('/workspace-cli/config', { silentError: true });
      _renderRelaySettings(container, config);
    } catch (e) {
      container.innerHTML = '<div class="gb-section-desc">中継設定はデスクトップ版の管理者PCで変更できます。</div>';
    }
  }

  async function saveWorkspaceCliRelaySettingsFromSettingsDialog(root, options = {}) {
    const scope = root?.querySelector ? root : document;
    const container = scope.querySelector('#settings-workspace-cli-relay-container') || document.getElementById('settings-workspace-cli-relay-container');
    if (!container || !container.querySelector('#settings-workspace-cli-enabled')) return true;
    const status = container.querySelector('#settings-workspace-cli-status');
    const allWorkspaces = container.querySelector('#settings-workspace-cli-all-workspaces')?.checked !== false;
    const enabledWorkspaceIds = allWorkspaces
      ? []
      : Array.from(container.querySelectorAll('[data-workspace-cli-workspace]'))
        .filter(cb => cb.checked)
        .map(cb => cb.dataset.workspaceCliWorkspace)
        .filter(Boolean);
    const body = {
      enabled: container.querySelector('#settings-workspace-cli-enabled')?.checked === true,
      node_name: container.querySelector('#settings-workspace-cli-node-name')?.value?.trim() || '',
      poll_interval_seconds: Number(container.querySelector('#settings-workspace-cli-poll-interval')?.value || 5) || 5,
      enabled_workspace_ids: enabledWorkspaceIds,
      provider: container.querySelector('#settings-workspace-cli-provider')?.value || 'codex',
    };
    try {
      if (status) {
        status.textContent = '保存中...';
        status.style.color = 'var(--fg2)';
      }
      await apiPut('/workspace-cli/config', body);
      if (status) {
        status.textContent = '保存しました。このPCが起動中の時に依頼を処理します。';
        status.style.color = 'var(--fg2)';
      }
      if (!options.skipReload) await renderWorkspaceCliRelaySettingsForSettings(container.closest('.modal-overlay') || document);
      if (!options.silent && typeof showStatus === 'function') showStatus('中継設定を保存しました');
      return true;
    } catch (e) {
      if (status) {
        status.textContent = '保存に失敗しました: ' + (e?.message || e);
        status.style.color = 'var(--red)';
      }
      if (!options.silent && typeof showStatus === 'function') showStatus('中継設定の保存に失敗しました', true);
      return false;
    }
  }

  // Phase 3: ワークスペースタブの依頼ボタン隣に「管理者AI 稼働中/停止中」を出す。
  const PRESENCE_POLL_INTERVAL_MS = 60000;
  const PRESENCE_FAILURE_THRESHOLD = 2;
  let _presencePollTimer = null;
  let _presencePollInFlight = false;
  let _presenceConsecutiveFailures = 0;
  let _presenceClickHooked = false;

  function _presenceBadgeEl() {
    return document.getElementById('team-workspace-cli-presence');
  }

  function _presenceChatVisible() {
    // rp-chatは複数DOMに存在し得る(ペイン/ドックポップアップ等)ため、実際に見えているものだけを対象にする。
    const nodes = [...document.querySelectorAll('[id="rp-chat"]')].filter(el => !el.closest('[data-gb-snapshot="true"]'));
    return nodes.some((el) => {
      if (el.hidden || el.style?.display === 'none' || el.closest('.gb-dock-collapsed')) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    });
  }

  function _presenceCurrentTarget() {
    try {
      const workspaceId = typeof _chatWorkspaceIdValue === 'function' ? _chatWorkspaceIdValue() : '';
      if (workspaceId) return { kind: 'workspace_id', value: workspaceId };
    } catch {}
    try {
      const sourceFolder = typeof _chatSourceFolderValue === 'function' ? _chatSourceFolderValue() : '';
      if (sourceFolder) return { kind: 'source_folder', value: sourceFolder };
    } catch {}
    return null;
  }

  function _presenceShouldPoll() {
    if (typeof _chatMode !== 'undefined' && _chatMode !== 'team') return false;
    if (!_presenceChatVisible()) return false;
    return !!_presenceCurrentTarget();
  }

  function _formatPresenceTime(isoString) {
    const raw = String(isoString || '').trim();
    if (!raw) return '不明';
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) return '不明';
    try {
      return new Date(ms).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '不明';
    }
  }

  // ============================================================
  // Phase E (2026-08-12 管理者AI使用量レポート計画): 何が記録されるかの開示。
  // 依頼のたびにルームへ同じ文言を投稿すると形骸化するため、ここでは
  // 「常時見える短い1文+ツールチップの詳細」を稼働バッジの隣に置き、
  // 初回だけ詳細を展開表示する(以後は短い1文+ツールチップに戻る)。
  // ============================================================
  const AI_USAGE_DISCLOSURE_SEEN_KEY = 'meldex-workspace-cli-ai-usage-disclosure-seen-v1';
  const AI_USAGE_DISCLOSURE_SHORT_TEXT = '管理者AIの利用は記録されます';
  const AI_USAGE_DISCLOSURE_DETAIL_TEXT = '依頼回数・使ったモデル・成否・所要時間が管理者に記録されます。依頼と返答の内容は、このルームの参加者が読めます。AIタブでのご自身のAI利用は記録されません。';

  function _disclosureSeenBefore() {
    try { return window.localStorage?.getItem(AI_USAGE_DISCLOSURE_SEEN_KEY) === '1'; } catch { return true; }
  }
  function _markDisclosureSeen() {
    try { window.localStorage?.setItem(AI_USAGE_DISCLOSURE_SEEN_KEY, '1'); } catch {}
  }

  function _disclosureLineEl() {
    return document.getElementById('team-workspace-cli-disclosure');
  }

  function _renderDisclosureLineContent(el) {
    if (!_disclosureSeenBefore()) {
      // 初回のみ: 詳細を展開して可視のまま表示する(ツールチップに隠さない)。
      el.style.cssText = 'align-items:center;gap:6px;font-size:11px;line-height:1.4;color:var(--fg2);'
        + 'white-space:normal;max-width:280px;padding:3px 6px;border:1px solid var(--border);border-radius:4px;background:var(--bg3);';
      el.innerHTML = `<span style="flex:1;min-width:0;">${_htmlEsc(AI_USAGE_DISCLOSURE_DETAIL_TEXT)}</span>`
        + `<button type="button" class="gb-btn gb-btn-sm" data-e2e-id="team-workspace-cli-disclosure-ack" style="flex-shrink:0;" aria-label="確認しました">${_icon('check', 12)}</button>`;
      el.querySelector('[data-e2e-id="team-workspace-cli-disclosure-ack"]')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        _markDisclosureSeen();
        _renderDisclosureLineContent(el);
      });
    } else {
      el.style.cssText = 'align-items:center;gap:4px;font-size:11px;color:var(--fg2);white-space:nowrap;';
      el.innerHTML = `<span>${_htmlEsc(AI_USAGE_DISCLOSURE_SHORT_TEXT)}</span>${typeof fieldHelp === 'function' ? fieldHelp(AI_USAGE_DISCLOSURE_DETAIL_TEXT) : ''}`;
    }
    if (typeof replaceIcons === 'function') replaceIcons(el);
  }

  function _ensureAiUsageDisclosureLine() {
    const existing = _disclosureLineEl();
    if (existing) return existing;
    const anchor = _presenceBadgeEl() || _button();
    if (!anchor?.parentNode) return null;
    const el = document.createElement('span');
    el.id = 'team-workspace-cli-disclosure';
    el.className = 'team-workspace-cli-disclosure';
    el.setAttribute('data-e2e-id', 'team-workspace-cli-disclosure');
    el.style.display = 'none';
    _renderDisclosureLineContent(el);
    anchor.insertAdjacentElement('afterend', el);
    return el;
  }

  function _updateAiUsageDisclosureVisibility(visible) {
    const el = _ensureAiUsageDisclosureLine();
    if (!el) return;
    el.style.display = visible ? 'inline-flex' : 'none';
  }

  // ============================================================
  // Phase C (2026-08-12 管理者AI使用量レポート計画): 自分の使用量だけを確認できる表示。
  // GET /api/workspace-cli/ai-usage/me は認証セッションのユーザーぶんしか返さない
  // (対象メンバーを指定するパラメータが無い)ため、ここでも他人の分は扱えない。
  // ============================================================
  let _myAiUsageSummary = null;
  let _aiUsagePopupEl = null;

  async function _fetchMyAiUsageSummary() {
    const target = _presenceCurrentTarget();
    if (!target) return null;
    const query = target.kind + '=' + encodeURIComponent(target.value);
    try {
      return await apiFetch('/workspace-cli/ai-usage/me?' + query, { silentError: true });
    } catch {
      return null;
    }
  }

  function _formatAiUsageTooltipLine(summary) {
    if (!summary) return '';
    const monthCount = Number(summary.month?.total_count || 0);
    return `今月のあなたの依頼 ${monthCount}件（クリックで内訳）`;
  }

  function _aiUsageModelRowsHtml(list) {
    const rows = Array.isArray(list) ? list : [];
    if (!rows.length) return '<div class="gb-section-desc">利用はありません</div>';
    return rows.map(item => `<div class="gb-section-desc">${_htmlEsc(item?.model || '不明')}: ${Number(item?.count || 0)}件</div>`).join('');
  }

  function _renderAiUsageBreakdownHtml(summary) {
    const today = summary?.today || { total_count: 0, failure_count: 0, by_model: [] };
    const month = summary?.month || { total_count: 0, failure_count: 0, by_model: [] };
    return `
      <div style="min-width:220px;max-width:280px;padding:10px;">
        <div style="font-weight:600;font-size:12px;margin-bottom:6px;">あなたの管理者AI利用状況</div>
        <div class="gb-section-desc">今日: ${Number(today.total_count || 0)}件${today.failure_count ? `（失敗 ${Number(today.failure_count)}件）` : ''}</div>
        <div class="gb-section-desc">今月: ${Number(month.total_count || 0)}件${month.failure_count ? `（失敗 ${Number(month.failure_count)}件）` : ''}</div>
        <div style="margin-top:6px;font-size:11px;color:var(--fg2);">モデル別（今月）</div>
        ${_aiUsageModelRowsHtml(month.by_model)}
        <div class="gb-section-desc" style="margin-top:8px;border-top:1px solid var(--border);padding-top:6px;">
          この内容は個人メッセージと同程度の扱いです。共有フォルダを直接開ける人には見える場合があります。
        </div>
      </div>
    `;
  }

  function _closeAiUsageBreakdownPopup() {
    if (_aiUsagePopupEl?.isConnected) _aiUsagePopupEl.remove();
    _aiUsagePopupEl = null;
  }

  async function _toggleAiUsageBreakdownPopup(anchorEl) {
    if (_aiUsagePopupEl?.isConnected) {
      _closeAiUsageBreakdownPopup();
      return;
    }
    const popup = document.createElement('div');
    popup.className = 'gb-context-menu team-workspace-cli-ai-usage-popup';
    popup.setAttribute('data-e2e-id', 'team-workspace-cli-ai-usage-popup');
    popup.style.cssText = 'position:fixed;z-index:10000;';
    popup.innerHTML = _renderAiUsageBreakdownHtml(_myAiUsageSummary);
    if (typeof window.attachMeldexDropdownCloseButton === 'function') {
      window.attachMeldexDropdownCloseButton(popup, { trigger: anchorEl, close: _closeAiUsageBreakdownPopup });
    }
    document.body.appendChild(popup);
    if (typeof positionPopup === 'function') positionPopup(popup, anchorEl.getBoundingClientRect(), { prefer: 'below' });
    _aiUsagePopupEl = popup;
    // 開いた瞬間はキャッシュ値で表示し、裏で最新値を取り直して古いまま放置しない。
    const fresh = await _fetchMyAiUsageSummary();
    if (fresh) {
      _myAiUsageSummary = fresh;
      if (_aiUsagePopupEl?.isConnected) {
        const closeRow = _aiUsagePopupEl.querySelector('.meldex-dropdown-close-row');
        _aiUsagePopupEl.innerHTML = _renderAiUsageBreakdownHtml(fresh);
        if (closeRow) _aiUsagePopupEl.appendChild(closeRow);
      }
    }
  }

  function _renderWorkspaceCliPresenceBadge(state) {
    const el = _presenceBadgeEl();
    if (!el) return;
    _updateAiUsageDisclosureVisibility(!!state);
    if (!state) {
      el.style.display = 'none';
      el.classList.remove('is-online', 'is-offline');
      el.removeAttribute('title');
      return;
    }
    el.style.display = 'inline-flex';
    el.setAttribute('aria-haspopup', 'dialog');
    el.setAttribute('role', 'button');
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
    const label = el.querySelector('.team-workspace-cli-presence-label');
    const usageLine = _formatAiUsageTooltipLine(_myAiUsageSummary);
    if (state.online) {
      el.classList.add('is-online');
      el.classList.remove('is-offline');
      if (label) label.textContent = '管理者AI 稼働中';
      const nodeName = state.node_name || '不明';
      el.title = `管理者PC（${nodeName}）が応答できます。最終確認 ${_formatPresenceTime(state.updated_at)}` + (usageLine ? `\n${usageLine}` : '');
      el.setAttribute('aria-label', '管理者AI 稼働中。' + el.title);
    } else {
      el.classList.add('is-offline');
      el.classList.remove('is-online');
      if (label) label.textContent = '管理者AI 停止中';
      el.title = '管理者PCのMeldexが起動していないか、管理者AIの受付がオフです' + (usageLine ? `\n${usageLine}` : '');
      el.setAttribute('aria-label', '管理者AI 停止中。' + el.title);
    }
  }

  async function _fetchWorkspaceCliPresenceSnapshot() {
    const target = _presenceCurrentTarget();
    if (!target) return null;
    const query = target.kind + '=' + encodeURIComponent(target.value);
    return apiFetch('/workspace-cli/presence?' + query, { silentError: true });
  }

  async function pollWorkspaceCliPresence() {
    if (!_presenceShouldPoll()) {
      if (_presencePollTimer) { clearInterval(_presencePollTimer); _presencePollTimer = null; }
      _presenceConsecutiveFailures = 0;
      _renderWorkspaceCliPresenceBadge(null);
      return;
    }
    if (!_presencePollTimer) _presencePollTimer = setInterval(pollWorkspaceCliPresence, PRESENCE_POLL_INTERVAL_MS);
    if (_presencePollInFlight) return;
    _presencePollInFlight = true;
    try {
      // Phase C: 自分の使用量サマリーも同じ間隔で取り直す(バッジのツールチップ表示用)。
      const [snapshot, usage] = await Promise.all([
        _fetchWorkspaceCliPresenceSnapshot(),
        _fetchMyAiUsageSummary(),
      ]);
      if (!_presenceShouldPoll()) return;
      if (usage) _myAiUsageSummary = usage;
      if (snapshot && typeof snapshot === 'object') {
        _presenceConsecutiveFailures = 0;
        _renderWorkspaceCliPresenceBadge(snapshot);
      } else {
        _presenceConsecutiveFailures += 1;
        // 取得失敗時は前回値を維持し、2回連続失敗で初めて「停止中」にする(一時的な通信エラーで点滅させない)。
        if (_presenceConsecutiveFailures >= PRESENCE_FAILURE_THRESHOLD) {
          _renderWorkspaceCliPresenceBadge({ online: false, node_name: '', updated_at: '' });
        }
      }
    } catch {
      _presenceConsecutiveFailures += 1;
      if (_presenceConsecutiveFailures >= PRESENCE_FAILURE_THRESHOLD) {
        _renderWorkspaceCliPresenceBadge({ online: false, node_name: '', updated_at: '' });
      }
    } finally {
      _presencePollInFlight = false;
    }
  }

  function _presenceMaybeTriggerSoon(target) {
    if (!target || typeof target.closest !== 'function') return;
    if (!target.closest('.chat-mode-tab, #rab-chat, .rp-tab[data-rp-tab="chat"]')) return;
    setTimeout(() => { pollWorkspaceCliPresence(); }, 80);
  }

  // Phase C: バッジをクリック/Enter/Spaceで自分の使用量内訳を開閉する。
  function _handleWorkspaceCliPresenceBadgeActivate(target) {
    const badge = target?.closest?.('#team-workspace-cli-presence');
    if (!badge || badge.style.display === 'none') return false;
    _toggleAiUsageBreakdownPopup(badge);
    return true;
  }

  function _initWorkspaceCliPresencePolling() {
    pollWorkspaceCliPresence();
    if (!_presenceClickHooked) {
      _presenceClickHooked = true;
      document.addEventListener('click', (ev) => {
        _presenceMaybeTriggerSoon(ev.target);
        _handleWorkspaceCliPresenceBadgeActivate(ev.target);
      }, true);
      document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        if (_handleWorkspaceCliPresenceBadgeActivate(ev.target)) ev.preventDefault();
      }, true);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _initWorkspaceCliPresencePolling, { once: true });
  } else {
    _initWorkspaceCliPresencePolling();
  }

  window.sendWorkspaceCliRelayRequestClick = sendWorkspaceCliRelayRequestClick;
  window.sendWorkspaceCliRelayRequest = sendWorkspaceCliRelayRequestClick;
  window.renderWorkspaceCliRelaySettingsForSettings = renderWorkspaceCliRelaySettingsForSettings;
  window.saveWorkspaceCliRelaySettingsFromSettingsDialog = saveWorkspaceCliRelaySettingsFromSettingsDialog;
  window.pollWorkspaceCliPresence = pollWorkspaceCliPresence;
  window.renderWorkspaceCliPresenceBadge = _renderWorkspaceCliPresenceBadge;
})();
