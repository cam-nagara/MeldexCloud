(function () {
  const DB_NAME = 'meldex-dropbox-auth';
  const STORE_NAME = 'session';
  const SESSION_KEY = 'oauth-session';
  const PENDING_KEY = 'meldex-dropbox-pkce-pending';
  const APP_MODE_KEY = 'meldex-dropbox-app-mode';
  const CUSTOM_APP_KEY = 'meldex-dropbox-custom-app-key';
  const VAULT_PATH_KEY = 'meldex-dropbox-vault-path';
  const VAULT_NAMESPACE_KEY = 'meldex-dropbox-vault-namespace';
  const SETTINGS_PATH_KEY = 'meldex-dropbox-settings-path';
  const REDIRECT_OVERRIDE_KEY = 'meldex-dropbox-redirect-override';
  const DEFAULT_VAULT_PATH = '/MeldexVault';
  const DEFAULT_SETTINGS_PATH = '/MeldexSettings';
  const DEFAULT_APP_KEY = window.MeldexCloudConfig?.dropbox?.developerAppKey || '';
  const DEFAULT_SCOPES = Object.freeze(window.MeldexCloudConfig?.dropbox?.scopes || []);
  const TOKEN_ENDPOINT = 'https://api.dropbox.com/oauth2/token';
  const AUTH_ENDPOINT = 'https://www.dropbox.com/oauth2/authorize';
  const EARLY_REFRESH_MS = 120 * 1000;
  const PENDING_MAX_AGE_MS = 30 * 60 * 1000;
  const DROPBOX_API_MAX_RETRIES = 3;
  const DROPBOX_WRITE_LOCK_MAX_RETRIES = 5;
  const DROPBOX_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
  const AUTH_CHANNEL_NAME = 'meldex-dropbox-auth-session-v1';
  let _memoryPending = null;
  let _authChannel = null;
  let _accountRootInfo = null;
  const _readFolderCache = new Map();
  const READ_FOLDER_CACHE_MAX_ENTRIES = 2048;
  const READ_FOLDER_PRESENT_STALE_MS = 10 * 60 * 1000;
  function _touchReadFolderCache(key, entry) {
    _readFolderCache.delete(key);
    _readFolderCache.set(key, entry);
    return entry;
  }
  const _readFolderPending = new Map();
  let _readFolderGeneration = 0;
  let _rateLimitUntil = 0;
  let _apiSessionGeneration = 0;
  let _brokerSettingsApplying = false;
  let _brokerSettingsAccount = '';
  let _homeHandoffSettingsPromise = null;
  const _sessionRefreshes = new Map();
  // Leave capacity for sheet reads and writes while thumbnails are loading.
  const _apiQueue = [];
  let _apiActive = 0;
  let _mediaActive = 0;
  function _isMediaRead(route, path) {
    return route === 'files/get_thumbnail_v2'
      || /^(files\/download|files\/get_metadata)$/.test(route)
      && /\.(png|jpe?g|gif|webp|svg|bmp|avif|pdf|mp[34]|webm|mov|ogg|wav)$/i.test(String(path || ''));
  }
  // M-028: 待ち列の優先度。小さいほど先に送る。表示中の画像・動画 > 表示範囲のサムネイル > 先読み > 裏の処理。
  // 指定のない要求は従来どおり THUMBNAIL と同じ順位で、その中では画像以外（管理用ファイル・シート）を先にする。
  const API_PRIORITY = Object.freeze({ SAVE: -1, VISIBLE: 0, THUMBNAIL: 1, PREFETCH: 2, BACKGROUND: 3 });
  // 表示中の要求だけは、他の要求が枠を埋めていても1本ぶん追加の枠で送る（大きいダウンロードに塞がれない）。
  const API_SLOTS = 4;
  const API_MEDIA_SLOTS = 2;
  // Explicit saves can check the destination and recoverable write state together.
  const API_SAVE_SLOTS = 2;
  const LARGE_DOWNLOAD_BYTES = 8 * 1024 * 1024;
  let _apiSeq = 0;
  function _queuePriority(item) {
    const value = Number(item.control?.priority ?? item.priority);
    return Number.isFinite(value) ? value : API_PRIORITY.THUMBNAIL;
  }
  function _queueBefore(left, right) {
    const lp = _queuePriority(left), rp = _queuePriority(right);
    if (lp !== rp) return lp < rp;
    if (left.media !== right.media) {
      if (_mediaActive === 0) return left.seq < right.seq;
      return !left.media;
    }
    return left.seq < right.seq;
  }
  function _drainApiQueue() {
    for (;;) {
      // 画面を移って不要になった先読み・裏の要求は、送る前に待ち列から外す。
      for (let index = _apiQueue.length - 1; index >= 0; index -= 1) {
        const queued = _apiQueue[index];
        if (!queued.control?.cancelled?.()) continue;
        _apiQueue.splice(index, 1);
        queued.reject(new DOMException('Dropboxの要求を取り消しました', 'AbortError'));
      }
      let best = null;
      for (const item of _apiQueue) {
        const priority = _queuePriority(item);
        const urgent = priority <= API_PRIORITY.VISIBLE;
        const saveSlots = priority === API_PRIORITY.SAVE ? API_SAVE_SLOTS : 0;
        if (_apiActive >= API_SLOTS + (urgent ? 1 : 0) + saveSlots) continue;
        if (item.media && _mediaActive >= API_MEDIA_SLOTS + (urgent ? 1 : 0)) continue;
        if (!best || _queueBefore(item, best)) best = item;
      }
      if (!best) break;
      const item = best;
      _apiQueue.splice(_apiQueue.indexOf(item), 1);
      _apiActive += 1;
      if (item.media) _mediaActive += 1;
      let released = false;
      // 大きい本文は、ヘッダーが届いた時点で枠を返す（本文の受信中に他の要求を止めない）。
      const release = () => {
        if (released) return;
        released = true;
        _apiActive -= 1;
        if (item.media) _mediaActive -= 1;
        _drainApiQueue();
      };
      Promise.resolve().then(() => item.run(release)).then(item.resolve, item.reject).finally(release);
    }
  }
  function _queueApi(run, media, control) {
    return new Promise((resolve, reject) => {
      if (control?.cancelled?.()) {
        reject(new DOMException('Dropboxの要求を取り消しました', 'AbortError'));
        return;
      }
      _apiQueue.push({ run, media, resolve, reject, control: control || null, seq: ++_apiSeq });
      _drainApiQueue();
    });
  }
  // 待ち列の制御: priority（API_PRIORITY）と、送る前の取り消し判定（signal または cancelled）。
  // 実行中の要求は取り消さない（結果は記憶・端末保存で再利用される）。
  function _queueControl(options) {
    if (options?.queueControl) return options.queueControl;
    const priority = Number(options?.priority);
    const signal = options?.signal;
    if (!Number.isFinite(priority) && !signal) return null;
    return {
      priority: Number.isFinite(priority) ? priority : API_PRIORITY.THUMBNAIL,
      cancelled: () => !!signal?.aborted,
    };
  }
  // 待っている要求の順位を上げる（先読み中の画像を開いた時など）。
  function promoteQueued(control, priority) {
    if (!control) return;
    const value = Number(priority);
    if (Number.isFinite(value) && value < _queuePriority({ control })) control.priority = value;
    _drainApiQueue();
  }


  function _isManagementSystemDropboxPath(lowerPath) {
    if (/(?:^|\/)(?:meldexsettings|meldexshare)\/system\/v1\//.test(lowerPath)) return true;
    try {
      const settingsRoot = String(getSettingsPath() || '').replace(/\/+$/, '').toLowerCase();
      if (settingsRoot && lowerPath.startsWith(settingsRoot + '/system/v1/')) return true;
    } catch (_) {}
    return false;
  }

  function _invalidateReadFolders(paths, options) {
    const changed = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    if (!changed.length || changed.some(path => typeof path !== 'string' || !path.startsWith('/'))) {
      _readFolderGeneration += 1;
      _readFolderCache.clear();
      _readFolderPending.clear();
      return;
    }
    const namespace = _normalizeNamespaceKind(options?.namespaceKind);
    const locations = changed.map(path => {
      const value = path.replace(/\/+$/, '').toLowerCase();
      return {
        value,
        parent: value.slice(0, value.lastIndexOf('/')),
        managementOnlyParent: _isManagementSystemDropboxPath(value),
      };
    });
    // Keep unrelated listings during background management/index writes. Drop
    // pending entries too so an older response cannot reinsert stale evidence.
    for (const key of new Set([..._readFolderCache.keys(), ..._readFolderPending.keys()])) {
      const [, kind, , folder] = JSON.parse(key);
      if (kind !== namespace) continue;
      const cached = _readFolderCache.get(key);
      if (locations.some(({ value, parent, managementOnlyParent }) => {
        if (managementOnlyParent) return folder === parent;
        if (folder === parent || folder === value || folder.startsWith(value + '/')) return true;
        // Dropbox can create missing parents along with a nested upload. Keep
        // positive ancestor evidence, but discard a previously absent child.
        const prefix = folder + '/';
        return value.startsWith(prefix)
          && (!cached || !cached.entries.has(value.slice(prefix.length).split('/')[0]));
      })) {
        _readFolderCache.delete(key);
        _readFolderPending.delete(key);
      }
    }
  }

  function _dispatchSessionChanged(detail) {
    _apiSessionGeneration += 1;
    _accountRootInfo = null;
    _invalidateReadFolders();
    _rateLimitUntil = 0;
    try {
      window.dispatchEvent(new CustomEvent('meldex:dropbox-auth-session-changed', {
        detail: { ...(detail || {}) },
      }));
    } catch {}
  }

  function _notifySessionChanged(session, connected) {
    const detail = {
      connected: !!connected,
      accountId: String(session?.accountId || ''),
      savedAt: String(session?.savedAt || ''),
      remote: false,
    };
    _dispatchSessionChanged(detail);
    try {
      _authChannel?.postMessage?.({
        connected: detail.connected,
        accountId: detail.accountId,
        savedAt: detail.savedAt,
      });
    } catch {}
  }

  function _initializeAuthChannel() {
    if (typeof window.BroadcastChannel !== 'function' || typeof window.addEventListener !== 'function') return;
    try {
      _authChannel = new window.BroadcastChannel(AUTH_CHANNEL_NAME);
      _authChannel.addEventListener('message', (event) => {
        const data = event?.data;
        if (!data || typeof data !== 'object') return;
        _dispatchSessionChanged({
          connected: !!data.connected,
          accountId: String(data.accountId || ''),
          savedAt: String(data.savedAt || ''),
          remote: true,
        });
      });
    } catch {
      _authChannel = null;
    }
  }

  let _dbPromise = null;
  function _openDb(isolated = false) {
    if (!isolated && _dbPromise) return _dbPromise;
    const pending = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      req.onsuccess = () => {
        const db = req.result;
        const invalidate = () => { if (_dbPromise === pending) _dbPromise = null; };
        db.onversionchange = () => { invalidate(); db.close(); };
        db.onclose = invalidate;
        resolve(db);
      };
      req.onerror = () => reject(req.error || new Error('Dropbox 認証DBを開けません'));
    });
    if (!isolated) _dbPromise = pending;
    void pending.catch(() => { if (_dbPromise === pending) _dbPromise = null; });
    return pending;
  }

  async function _idbGet(key) {
    const db = await _openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('Dropbox 認証DB読み込み失敗'));
    });
  }

  async function _idbPut(key, value) {
    const db = await _openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(value, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Dropbox 認証DB保存失敗'));
    });
  }

  async function _idbDelete(key) {
    const db = await _openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Dropbox 認証DB削除失敗'));
    });
  }

  function _normalizeVaultPath(path) {
    const normalized = String(path || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    if (!normalized) return '';
    const withLeadingSlash = normalized.startsWith('/') ? normalized : ('/' + normalized);
    return withLeadingSlash === '/' ? '/' : withLeadingSlash.replace(/\/+$/, '');
  }

  function _readStorage(key, fallbackValue) {
    try {
      const value = localStorage.getItem(key);
      return value == null ? fallbackValue : value;
    } catch {
      return fallbackValue;
    }
  }

  function _writeStorage(key, value) {
    if (value == null || value === '') {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, String(value));
    }
    if (!_brokerSettingsApplying && [APP_MODE_KEY, CUSTOM_APP_KEY, VAULT_PATH_KEY,
      VAULT_NAMESPACE_KEY, SETTINGS_PATH_KEY].includes(key)) {
      _sessionBroker()?.queueSettings?.(_brokerSettings());
    }
  }

  function _sessionBroker() {
    const broker = window.MeldexDropboxSessionBroker;
    return broker?.isEnabled?.() ? broker : null;
  }
  function hasConnection(session) {
    return !!session?.refreshToken || (session?.authTransport === 'broker' && session?.connected === true);
  }
  function _brokerSettings() {
    return { vaultPath: getVaultPath(), settingsPath: getSettingsPath(),
      vaultNamespace: getVaultNamespaceKind(), appMode: getAppMode(), customAppKey: getCustomAppKey() };
  }
  function _applyBrokerSettings(session) {
    if (session?.authTransport !== 'broker' || _brokerSettingsAccount === session.accountId) return;
    const settings = session.settings || {};
    _brokerSettingsApplying = true;
    try {
      setAppMode(settings.appMode);
      setCustomAppKey(settings.customAppKey);
      setVaultPath(settings.vaultPath);
      setVaultNamespaceKind(settings.vaultNamespace);
      setSettingsPath(settings.settingsPath);
      if (window.MeldexDropboxSessionBroker?.kind?.() !== 'bridge') window.MeldexRuntimeAdapter?.setMode?.('dropbox');
      _brokerSettingsAccount = session.accountId;
    } finally { _brokerSettingsApplying = false; }
  }

  function _accountIdFromAccount(account) {
    return String(account?.account_id || account?.accountId || '').trim();
  }

  function getAppMode() {
    const mode = _readStorage(APP_MODE_KEY, 'developer');
    return mode === 'custom' ? 'custom' : 'developer';
  }

  function setAppMode(mode) {
    _writeStorage(APP_MODE_KEY, mode === 'custom' ? 'custom' : 'developer');
  }

  function getCustomAppKey() {
    return _readStorage(CUSTOM_APP_KEY, '').trim();
  }

  function setCustomAppKey(value) {
    _writeStorage(CUSTOM_APP_KEY, String(value || '').trim());
  }

  function getVaultPath() {
    return _normalizeVaultPath(_readStorage(VAULT_PATH_KEY, DEFAULT_VAULT_PATH)) || DEFAULT_VAULT_PATH;
  }

  function setVaultPath(path) {
    _writeStorage(VAULT_PATH_KEY, _normalizeVaultPath(path) || DEFAULT_VAULT_PATH);
  }

  function getVaultNamespaceKind() {
    return _readStorage(VAULT_NAMESPACE_KEY, 'home') === 'team_root' ? 'team_root' : 'home';
  }

  function setVaultNamespaceKind(value) {
    _writeStorage(VAULT_NAMESPACE_KEY, value === 'team_root' ? 'team_root' : 'home');
  }

  function getSettingsPath() {
    return _normalizeVaultPath(_readStorage(SETTINGS_PATH_KEY, DEFAULT_SETTINGS_PATH)) || DEFAULT_SETTINGS_PATH;
  }

  function setSettingsPath(path) {
    _writeStorage(SETTINGS_PATH_KEY, _normalizeVaultPath(path) || DEFAULT_SETTINGS_PATH);
  }

  function _normalizeRedirectUri(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
      return _stripOauthQuery(new URL(raw, window.location.href).toString());
    } catch {
      return '';
    }
  }

  function _redirectUriCandidates() {
    const config = window.MeldexCloudRuntimeConfig || {};
    return [
      window.location.href,
      config.cloudPublicUrl,
      config.cloudBackupUrl,
    ].map(_normalizeRedirectUri).filter(Boolean);
  }

  function _isLocalRedirectUri(uri) {
    try {
      const url = new URL(uri);
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'http:') return false;
      if (host !== 'localhost' && host !== '127.0.0.1') return false;
      return url.port === '8080' || url.port === '8001';
    } catch {
      return false;
    }
  }

  function _redirectUriAllowed(value) {
    const normalized = _normalizeRedirectUri(value);
    if (!normalized) return false;
    if (_isLocalRedirectUri(normalized)) return true;
    return _redirectUriCandidates().includes(normalized);
  }

  function getRedirectOverride() {
    const stored = _readStorage(REDIRECT_OVERRIDE_KEY, '').trim();
    if (!stored) return '';
    const normalized = _normalizeRedirectUri(stored);
    if (normalized && _redirectUriAllowed(normalized)) return normalized;
    try {
      _writeStorage(REDIRECT_OVERRIDE_KEY, '');
    } catch {}
    return '';
  }

  function setRedirectOverride(value) {
    const raw = String(value || '').trim();
    if (!raw) {
      _writeStorage(REDIRECT_OVERRIDE_KEY, '');
      return;
    }
    const normalized = _normalizeRedirectUri(raw);
    if (!normalized || !_redirectUriAllowed(normalized)) {
      throw new Error('redirect URI 上書きは、現在のCloud URL、予備URL、または許可されたlocalhost URLだけを指定できます');
    }
    _writeStorage(REDIRECT_OVERRIDE_KEY, normalized);
  }

  function getDefaultAppKey() {
    return DEFAULT_APP_KEY;
  }

  function getAppKey() {
    return getAppMode() === 'custom' ? getCustomAppKey() : getDefaultAppKey();
  }

  function getScopes() {
    return [...DEFAULT_SCOPES];
  }

  function hasConfiguredAppKey() {
    return !!getAppKey();
  }

  function _stripOauthQuery(urlText) {
    const url = new URL(urlText, window.location.href);
    [
      'code',
      'state',
      'error',
      'error_description',
      'uid',
      'token_type',
      'access_token',
      'scope',
    ].forEach((key) => url.searchParams.delete(key));
    url.hash = '';
    return url.toString();
  }

  function buildRedirectUri() {
    const override = getAppMode() === 'custom' ? getRedirectOverride() : '';
    if (override) return override;
    return _stripOauthQuery(window.location.href);
  }

  function _webCrypto() {
    return globalThis.crypto || globalThis.msCrypto || null;
  }

  function _base64UrlBytes(bytes) {
    let raw = '';
    bytes.forEach((value) => { raw += String.fromCharCode(value); });
    return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function _randomToken(byteLength) {
    const bytes = new Uint8Array(byteLength || 32);
    const cryptoApi = _webCrypto();
    if (typeof cryptoApi?.getRandomValues === 'function') {
      cryptoApi.getRandomValues(bytes);
    } else {
      let seed = Date.now() ^ Math.floor(Math.random() * 0xffffffff);
      for (let index = 0; index < bytes.length; index += 1) {
        seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + index) >>> 0;
        bytes[index] = (seed ^ Math.floor(Math.random() * 256)) & 0xff;
      }
    }
    return _base64UrlBytes(bytes);
  }

  function _utf8Bytes(text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(text || ''));
    const encoded = unescape(encodeURIComponent(String(text || '')));
    const bytes = new Uint8Array(encoded.length);
    for (let index = 0; index < encoded.length; index += 1) bytes[index] = encoded.charCodeAt(index) & 0xff;
    return bytes;
  }

  function _rightRotate(value, bits) {
    return (value >>> bits) | (value << (32 - bits));
  }

  function _sha256BytesFallback(bytes) {
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6);
    const data = new Uint8Array(paddedLength);
    data.set(bytes);
    data[bytes.length] = 0x80;
    const bitLength = bytes.length * 8;
    const high = Math.floor(bitLength / 0x100000000);
    const low = bitLength >>> 0;
    data[paddedLength - 8] = (high >>> 24) & 0xff;
    data[paddedLength - 7] = (high >>> 16) & 0xff;
    data[paddedLength - 6] = (high >>> 8) & 0xff;
    data[paddedLength - 5] = high & 0xff;
    data[paddedLength - 4] = (low >>> 24) & 0xff;
    data[paddedLength - 3] = (low >>> 16) & 0xff;
    data[paddedLength - 2] = (low >>> 8) & 0xff;
    data[paddedLength - 1] = low & 0xff;

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let chunk = 0; chunk < data.length; chunk += 64) {
      for (let index = 0; index < 16; index += 1) {
        const offset = chunk + index * 4;
        w[index] = ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
      }
      for (let index = 16; index < 64; index += 1) {
        const s0 = (_rightRotate(w[index - 15], 7) ^ _rightRotate(w[index - 15], 18) ^ (w[index - 15] >>> 3)) >>> 0;
        const s1 = (_rightRotate(w[index - 2], 17) ^ _rightRotate(w[index - 2], 19) ^ (w[index - 2] >>> 10)) >>> 0;
        w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0;
      }
      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;
      for (let index = 0; index < 64; index += 1) {
        const s1 = (_rightRotate(e, 6) ^ _rightRotate(e, 11) ^ _rightRotate(e, 25)) >>> 0;
        const ch = ((e & f) ^ ((~e) & g)) >>> 0;
        const temp1 = (h + s1 + ch + K[index] + w[index]) >>> 0;
        const s0 = (_rightRotate(a, 2) ^ _rightRotate(a, 13) ^ _rightRotate(a, 22)) >>> 0;
        const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        const temp2 = (s0 + maj) >>> 0;
        h = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
      h5 = (h5 + f) >>> 0;
      h6 = (h6 + g) >>> 0;
      h7 = (h7 + h) >>> 0;
    }

    const out = new Uint8Array(32);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach((word, index) => {
      const offset = index * 4;
      out[offset] = (word >>> 24) & 0xff;
      out[offset + 1] = (word >>> 16) & 0xff;
      out[offset + 2] = (word >>> 8) & 0xff;
      out[offset + 3] = word & 0xff;
    });
    return out;
  }

  async function _sha256Base64Url(text) {
    const data = _utf8Bytes(text);
    const subtle = _webCrypto()?.subtle || _webCrypto()?.webkitSubtle || null;
    if (typeof subtle?.digest === 'function') {
      try {
        return _base64UrlBytes(new Uint8Array(await subtle.digest('SHA-256', data)));
      } catch {}
    }
    return _base64UrlBytes(_sha256BytesFallback(data));
  }

  function _readPendingFrom(storage) {
    try {
      if (!storage) return null;
      const raw = storage.getItem(PENDING_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const createdAt = Date.parse(parsed?.createdAt || '');
      if (createdAt && Date.now() - createdAt > PENDING_MAX_AGE_MS) {
        storage.removeItem(PENDING_KEY);
        if (_memoryPending?.createdAt === parsed?.createdAt) _memoryPending = null;
        return null;
      }
      return parsed || null;
    } catch {
      return null;
    }
  }

  function _savePending(value) {
    _memoryPending = value || null;
    const serialized = JSON.stringify(value);
    try {
      sessionStorage.setItem(PENDING_KEY, serialized);
    } catch {}
    try {
      localStorage.setItem(PENDING_KEY, serialized);
    } catch {}
  }

  function _readPendingFromMemory() {
    const createdAt = Date.parse(_memoryPending?.createdAt || '');
    if (createdAt && Date.now() - createdAt > PENDING_MAX_AGE_MS) {
      _memoryPending = null;
      return null;
    }
    return _memoryPending || null;
  }

  function _loadPending() {
    return _readPendingFromMemory() || _readPendingFrom(sessionStorage) || _readPendingFrom(localStorage);
  }

  function clearPending() {
    _memoryPending = null;
    try {
      sessionStorage.removeItem(PENDING_KEY);
    } catch {}
    try {
      localStorage.removeItem(PENDING_KEY);
    } catch {}
  }

  function getPendingAuth() {
    const pending = _loadPending();
    if (!pending) return null;
    return {
      manual: !!pending.manual,
      createdAt: pending.createdAt || '',
      redirectUri: pending.redirectUri || '',
      appKey: pending.appKey || '',
    };
  }

  async function _tokenRequest(params) {
    const body = new URLSearchParams();
    Object.entries(params || {}).forEach(([key, value]) => {
      if (value != null && value !== '') body.set(key, String(value));
    });
    const response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      // Release the shared refresh promise when Safari leaves a request open.
      // A manual retry must issue a new refresh, rather than await it forever.
      signal: AbortSignal.timeout(12000),
    }).catch(error => {
      if (error?.name === 'TimeoutError') throw new Error('Dropboxの接続更新に時間がかかっています。今すぐ再送してください');
      throw error;
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    if (!response.ok) {
      const detail = payload?.error_description || payload?.error || response.statusText || ('HTTP ' + response.status);
      throw new Error(detail);
    }
    return payload || {};
  }

  async function _persistSession(payload, meta) {
    const now = Date.now();
    const current = (await _idbGet(SESSION_KEY)) || {};
    const nextAccountId = String(payload.account_id || current.accountId || '').trim();
    const currentAccountId = _accountIdFromAccount(current.account);
    const canKeepAccount = !payload.account_id || !currentAccountId || currentAccountId === nextAccountId;
    const next = {
      accessToken: payload.access_token || current.accessToken || '',
      refreshToken: payload.refresh_token || current.refreshToken || '',
      tokenType: payload.token_type || current.tokenType || 'bearer',
      scope: payload.scope || current.scope || '',
      accountId: nextAccountId,
      expiresAt: payload.expires_in ? (now + (Number(payload.expires_in) * 1000)) : current.expiresAt || 0,
      appKey: meta?.appKey || current.appKey || getAppKey(),
      redirectUri: meta?.redirectUri != null ? meta.redirectUri : (current.redirectUri || ''),
      account: canKeepAccount ? (current.account || null) : null,
      savedAt: new Date(now).toISOString(),
    };
    if (meta?.expectedSession) {
      await _updateHomeHandoffSession(latest => {
        const expected = meta.expectedSession;
        if (!latest || latest.refreshToken !== expected.refreshToken || latest.savedAt !== expected.savedAt
          || String(latest.accountId || latest.account?.account_id || '') !== expected.accountId) {
          throw _homeHandoffProblem('session_changed');
        }
        return next;
      });
    } else {
      await _idbPut(SESSION_KEY, next);
    }
    if (payload.refresh_token) {
      _sessionBroker()?.resetAfterAuthorization?.(nextAccountId);
      _brokerSettingsAccount = '';
    }
    _notifySessionChanged(next, true);
    return next;
  }

  function _homeHandoffProblem(code) {
    return Object.assign(new Error(code), { code });
  }

  function _validateHomeSettings(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['vaultPath', 'settingsPath', 'vaultNamespace', 'appMode', 'customAppKey'].includes(key))
      || !['home', 'team_root'].includes(value.vaultNamespace) || !['developer', 'custom'].includes(value.appMode)
      || typeof value.customAppKey !== 'string' || value.customAppKey.length > 128 || /[\x00-\x1f]/.test(value.customAppKey)
      || ['vaultPath', 'settingsPath'].some(key => typeof value[key] !== 'string' || !value[key].startsWith('/')
        || value[key].length > 512 || value[key].includes('\\') || value[key].split('/').includes('..')
        || /[\x00-\x1f]/.test(value[key]))) throw _homeHandoffProblem('handoff_settings_invalid');
    return { vaultPath: value.vaultPath, settingsPath: value.settingsPath, vaultNamespace: value.vaultNamespace,
      appMode: value.appMode, customAppKey: value.customAppKey };
  }

  async function _updateHomeHandoffSession(change) {
    const db = await _openDb(true);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite'), store = tx.objectStore(STORE_NAME);
        let next, failure;
        const read = store.get(SESSION_KEY);
        read.onsuccess = () => {
          try { next = change(read.result || null); store.put(next, SESSION_KEY); }
          catch (error) {
            failure = typeof error?.code === 'string' ? error : _homeHandoffProblem('handoff_storage_failed');
            tx.abort();
          }
        };
        tx.oncomplete = () => resolve(next);
        tx.onabort = tx.onerror = () => reject(failure || _homeHandoffProblem('handoff_storage_failed'));
      });
    } finally { db.close(); }
  }

  async function _completeHomeHandoffSettings(current) {
    if (!current?.homeHandoffPending) return current;
    if (!_homeHandoffSettingsPromise) {
      _homeHandoffSettingsPromise = (async () => {
        const pending = current.homeHandoffPending;
        const settings = _validateHomeSettings(pending.settings);
        _brokerSettingsApplying = true;
        try {
          setAppMode(settings.appMode);
          setCustomAppKey(settings.customAppKey);
          setVaultPath(settings.vaultPath);
          setVaultNamespaceKind(settings.vaultNamespace);
          setSettingsPath(settings.settingsPath);
          window.MeldexRuntimeAdapter?.setMode?.('dropbox');
        } catch { throw _homeHandoffProblem('handoff_settings_failed'); }
        finally { _brokerSettingsApplying = false; }
        return _updateHomeHandoffSession(latest => {
          if (!latest || latest.homeHandoffPending?.id !== pending.id || latest.accountId !== current.accountId) {
            throw _homeHandoffProblem('session_changed');
          }
          const next = { ...latest };
          delete next.homeHandoffPending;
          return next;
        });
      })().finally(() => { _homeHandoffSettingsPromise = null; });
    }
    return _homeHandoffSettingsPromise;
  }

  async function acceptHomeHandoff(payload) {
    const settings = _validateHomeSettings(payload?.settings);
    if (payload?.version !== 1 || typeof payload.id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(payload.id)
      || ['refreshToken', 'appKey', 'accountId'].some(key => typeof payload[key] !== 'string' || !payload[key]
        || payload[key].length > ({ refreshToken: 4096, appKey: 128, accountId: 256 })[key]
        || /[\x00-\x1f]/.test(payload[key]))) throw _homeHandoffProblem('handoff_session_invalid');
    const next = await _updateHomeHandoffSession(current => {
      const existingAccount = String(current?.accountId || current?.account?.account_id || '');
      if (hasConnection(current) && existingAccount !== payload.accountId) throw _homeHandoffProblem('account_change_rejected');
      if (hasConnection(current)) return current;
      return { refreshToken: payload.refreshToken, appKey: payload.appKey, accountId: payload.accountId,
        accessToken: '', expiresAt: 0, tokenType: 'bearer', savedAt: new Date().toISOString(),
        homeHandoffImported: true, homeHandoffPending: { id: payload.id, settings } };
    });
    // If localStorage fails, the atomic IDB record retains the settings for retry.
    const completed = await _completeHomeHandoffSettings(next);
    _notifySessionChanged(completed, true);
    return completed;
  }

  async function getSession() {
    const current = await _completeHomeHandoffSettings(await _idbGet(SESSION_KEY));
    const broker = _sessionBroker();
    if (!broker) return current;
    const local = current ? { ...current, appKey: current.appKey || getAppKey() } : null;
    const restored = await broker.restore(local, _brokerSettings());
    _applyBrokerSettings(restored);
    return restored;
  }

  async function clearSession() {
    _accountRootInfo = null;
    const current = await getSession().catch(() => null);
    await _sessionBroker()?.logout?.(current?.accountId || current?.account?.account_id);
    await _idbDelete(SESSION_KEY);
    _brokerSettingsAccount = '';
    _notifySessionChanged(current, false);
  }

  async function exchangeCode(code, pending) {
    const safePending = pending || _loadPending();
    if (!safePending?.appKey || !safePending?.codeVerifier) {
      throw new Error('Dropbox接続の手続きが見つかりません。もう一度Dropboxに接続してください。');
    }
    const payload = await _tokenRequest({
      code: String(code || '').trim(),
      grant_type: 'authorization_code',
      client_id: safePending.appKey,
      code_verifier: safePending.codeVerifier,
      redirect_uri: safePending.redirectUri || '',
    });
    const session = await _persistSession(payload, {
      appKey: safePending.appKey,
      redirectUri: safePending.redirectUri || '',
    });
    clearPending();
    return session;
  }

  async function refreshSession(forceAppKey) {
    const session = await getSession();
    if (session?.authTransport === 'broker') return _sessionBroker().validSession(true);
    if (!session?.refreshToken) throw new Error('Dropbox接続情報が見つかりません。もう一度Dropboxに接続してください。');
    const appKey = forceAppKey || session.appKey || getAppKey();
    if (!appKey) throw new Error('Dropbox App key が設定されていません');
    const key = JSON.stringify([session.accountId || session.account?.account_id || '', session.refreshToken, session.savedAt, appKey]);
    if (!_sessionRefreshes.has(key)) {
      const operation = _refreshDirectSession(session, appKey).finally(() => { _sessionRefreshes.delete(key); });
      _sessionRefreshes.set(key, operation);
    }
    return _sessionRefreshes.get(key);
  }

  async function _refreshDirectSession(session, appKey) {
    const payload = await _tokenRequest({
      refresh_token: session.refreshToken,
      grant_type: 'refresh_token',
      client_id: appKey,
    });
    const expectedAccount = String(session.accountId || session.account?.account_id || '');
    if (expectedAccount && payload.account_id && payload.account_id !== expectedAccount) {
      throw _homeHandoffProblem('account_change_rejected');
    }
    return _persistSession(payload, {
      appKey,
      redirectUri: session.redirectUri || '',
      expectedSession: { accountId: expectedAccount, refreshToken: session.refreshToken, savedAt: session.savedAt },
    });
  }

  function _normalizeNamespaceKind(value) {
    return value === 'team_root' ? 'team_root' : 'home';
  }

  function resolveFileLocation(path, namespaceKind) {
    const location = { path, namespaceKind: _normalizeNamespaceKind(namespaceKind) };
    const info = _accountRootInfo;
    const home = String(info?.home_path || '').replace(/\/+$/, '');
    // In the distinct-user-root model the desktop member folder is a mount
    // prefix, not a directory under the API root. Use the account's explicit
    // home mapping; never guess a prefix from a name or probe another folder.
    if (location.namespaceKind !== 'team_root' || info?.['.tag'] !== 'user'
      || !home || home === '/' || !info.root_namespace_id || !info.home_namespace_id
      || info.root_namespace_id === info.home_namespace_id) return location;
    const text = String(path || '');
    if (text.toLowerCase() !== home.toLowerCase() && !text.toLowerCase().startsWith(home.toLowerCase() + '/')) return location;
    return { path: text.slice(home.length) || '/', namespaceKind: 'home' };
  }

  // resolveFileLocation の答えを左右するアカウント情報。覚えた場所を使い回す側が、変わったことを知るために使う。
  function fileLocationScope() {
    const info = _accountRootInfo;
    return JSON.stringify([info?.['.tag'], info?.home_path, info?.root_namespace_id, info?.home_namespace_id]);
  }

  function _pathRootHeaderFromAccount(account, namespaceKind) {
    if (_normalizeNamespaceKind(namespaceKind) !== 'team_root') return '';
    const rootInfo = account?.root_info || null;
    const rootNamespaceId = rootInfo?.root_namespace_id || '';
    // Dropbox also returns tag=user for accounts with distinct root/home
    // namespaces. An explicit root request must use its namespace ID in both
    // models, rather than silently falling back to the member home.
    if (!rootNamespaceId) return '';
    return JSON.stringify({ '.tag': 'root', root: rootNamespaceId });
  }

  async function getNamespaceContext(refresh) {
    const account = await getCurrentAccount(!!refresh);
    const rootInfo = account?.root_info || null;
    const isTeam = rootInfo?.['.tag'] === 'team'
      || (!!rootInfo?.root_namespace_id && !!rootInfo?.home_namespace_id
        && rootInfo.root_namespace_id !== rootInfo.home_namespace_id);
    return {
      accountId: String(account?.account_id || ''),
      isTeam,
      homeNamespaceId: String(rootInfo?.home_namespace_id || ''),
      rootNamespaceId: String(rootInfo?.root_namespace_id || ''),
    };
  }

  async function getPathRootHeader(namespaceKind) {
    const account = await getCurrentAccount(false);
    return _pathRootHeaderFromAccount(account, namespaceKind);
  }

  async function getValidSession() {
    let session = await getSession();
    if (session?.authTransport === 'broker') return _sessionBroker().validSession(false);
    if (session?.homeHandoffImported && !session.accessToken && session.refreshToken) return refreshSession();
    if (!session?.accessToken) return null;
    const expiresAt = Number(session.expiresAt || 0);
    if (!expiresAt || (expiresAt - Date.now()) > EARLY_REFRESH_MS) return session;
    session = await refreshSession(session.appKey);
    return session;
  }

  function _accessTokenForSession(session, expectedAccountId) {
    if (expectedAccountId && String(session?.accountId || session?.account?.account_id || '') !== expectedAccountId) {
      throw Object.assign(new Error('Dropboxアカウントが変わりました。読み直してください'), { status: 409 });
    }
    return session?.accessToken || '';
  }

  async function getValidAccessToken(expectedAccountId) {
    return _accessTokenForSession(await getValidSession(), expectedAccountId);
  }

  async function beginAuth(options) {
    const settings = options || {};
    const appKey = getAppKey();
    if (!appKey) throw new Error('Dropbox App key が設定されていません');
    const codeVerifier = _randomToken(48);
    const state = _randomToken(24);
    const redirectUri = settings.manual ? '' : buildRedirectUri();
    const pending = {
      appKey,
      codeVerifier,
      state,
      redirectUri,
      manual: !!settings.manual,
      createdAt: new Date().toISOString(),
    };
    _savePending(pending);
    const challenge = await _sha256Base64Url(codeVerifier);
    const params = new URLSearchParams({
      client_id: appKey,
      response_type: 'code',
      token_access_type: 'offline',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: getScopes().join(' '),
    });
    if (redirectUri) params.set('redirect_uri', redirectUri);
    if (settings.forceReapprove) params.set('force_reapprove', 'true');
    if (settings.forceReauthentication) params.set('force_reauthentication', 'true');
    return {
      authorizationUrl: AUTH_ENDPOINT + '?' + params.toString(),
      pending,
    };
  }

  async function exchangeManualCode(code) {
    return exchangeCode(code, _loadPending());
  }

  async function handleRedirectCallback() {
    const url = new URL(window.location.href);
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!error && !code) return { handled: false };
    const cleanUrl = _stripOauthQuery(window.location.href);
    history.replaceState(null, '', cleanUrl);
    if (error) {
      clearPending();
      const description = url.searchParams.get('error_description') || error;
      return { handled: true, ok: false, error: description };
    }
    const pending = _loadPending();
    if (!pending || pending.state !== state) {
      clearPending();
      return { handled: true, ok: false, error: 'Dropboxの接続確認に失敗しました。もう一度接続してください。' };
    }
    try {
      await exchangeCode(code, pending);
      return { handled: true, ok: true };
    } catch (err) {
      return { handled: true, ok: false, error: err?.message || String(err) };
    }
  }

  async function _readDropboxError(response) {
    const apiError = response?.headers?.get?.('dropbox-api-error') || '';
    let text = typeof response?._cachedDropboxErrorText === 'string' ? response._cachedDropboxErrorText : '';
    if (!text) {
      try {
        text = await response.text();
      } catch {}
    }
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {}
    }
    return payload?.error_summary
      || payload?.error?.error_summary
      || payload?.error_description
      || payload?.error
      || apiError
      || text
      || response.statusText
      || ('HTTP ' + response.status);
  }

  function _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function _retryAfterMs(response, attempt) {
    const retryAfter = Number(response?.headers?.get?.('retry-after') || 0);
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
    return Math.min(500 * (2 ** attempt), 4000);
  }

  // 1回の通信の待ち時間の上限。応答が返らない通信が同時に送れる枠を占め続け、後の取り込み・移動が
  // すべて止まっていた（2026-12-03 利用者の報告: 何分待っても1件も終わらず、何も表示されない）。
  // 超えたら通信の失敗としてやり直す（やり直しの回数は従来どおり）。
  const DROPBOX_RPC_TIMEOUT_MS = 45000;
  const DROPBOX_CONTENT_TIMEOUT_MS = 60000;
  function _bodyBytes(body) {
    if (!body) return 0;
    if (typeof body === 'string') return body.length;
    return Number(body.byteLength ?? body.size ?? 0) || 0;
  }
  function _withDeadline(init, ms, label) {
    if (typeof AbortController !== 'function' || typeof setTimeout !== 'function') return { init: init || {}, clear() {} };
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(Object.assign(new Error(`${label || 'Dropbox'} の応答が${Math.round(ms / 1000)}秒ありません`), { name: 'DropboxTimeoutError' }));
    }, ms);
    const signals = [controller.signal, init?.signal].filter(Boolean);
    const signal = signals.length > 1 && typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : controller.signal;
    return { init: { ...(init || {}), signal }, clear: () => clearTimeout(timer) };
  }

  async function _fetchDropboxWithRetry(label, fetcher, media, control) {
    const generation = _apiSessionGeneration;
    return _queueApi(release => _fetchDropboxAttempts(label, async () => {
      if (generation !== _apiSessionGeneration) throw new DOMException('Dropboxの接続先が変更されました', 'AbortError');
      const response = await fetcher(release);
      if (generation !== _apiSessionGeneration) throw new DOMException('Dropboxの接続先が変更されました', 'AbortError');
      return response;
    }), !!media, control);
  }

  // 待たされた・やり直した通信を、取り込み中なら調査用の記録と処理パネルへ知らせる
  // （Dropboxが「待て」と返すと全部の通信が止まるのに、画面に何も出なかった。2026-12-03）。
  function _noteDropboxWait(label, status, waitMs, detail) {
    try { window.MeldexIntakeTrace?.noteWait?.(String(label || ''), status, Math.max(0, Number(waitMs) || 0), detail || ''); } catch (_) {}
  }

  function _writeLockRetryDelayMs(response, attempt) {
    const retryAfter = Number(response?.headers?.get?.('retry-after') || 0);
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
    return Math.min(350 * (2 ** attempt), 3500) + Math.floor(Math.random() * 250);
  }

  async function _isRetryableWriteLockResponse(response) {
    if (!response || response.status !== 409) return false;
    const headerErr = response.headers?.get?.('dropbox-api-error') || '';
    if (/too_many_write_operations|too_many_requests/i.test(headerErr)) return true;
    let text = '';
    try {
      if (typeof response.clone === 'function') {
        text = await response.clone().text();
      } else if (typeof response.text === 'function') {
        text = await response.text();
        try { response._cachedDropboxErrorText = text; } catch {}
      }
    } catch {}
    return /too_many_write_operations|too_many_requests/i.test(String(text || ''));
  }

  // 保存（書き込み）の通信がやり直しに入ったら、処理パネルへ「保存中」を出す。1回目で通る通常の保存では何も出さず、
  // 通信も増やさない。やり直しが終われば、通っても通らなくても消す（失敗の理由は各画面がステータス欄へ出す）。
  // 同時にやり直している保存は1行にまとめ、ほかの処理がすでに処理パネルへ進捗を出している間は足さない（二重表示にしない）。
  const DROPBOX_WRITE_ROUTE_RE = /^files\/(?:upload|delete|move|copy|create_folder|restore)/;
  let _retryingSaves = 0;
  let _retryingSaveFailed = false;
  let _retryingSaveHandle = null;
  let _retryingSaveUnsubscribe = null;
  let _retryingSaveShowing = false;
  // やり直し中の保存がある間、処理パネルに処理中の行が1つは見えているようにする。ほかの処理がすでに進捗を
  // 持っていればその行をすぐ見せるだけで行は足さず、その処理が先に終わったら「保存中」の行を出す。
  function _retryingSaveShow() {
    const progress = window.MeldexOperationProgress;
    if (!_retryingSaves || _retryingSaveHandle || _retryingSaveShowing || !progress) return;
    _retryingSaveShowing = true;
    try { _retryingSaveShowNow(progress); } finally { _retryingSaveShowing = false; }
  }
  function _retryingSaveShowNow(progress) {
    let others = [];
    try { others = progress.list({ includeHidden: true }).filter(operation => !progress.isTerminalStatus(operation.status)); } catch (_) {}
    if (others.length) {
      others.forEach(operation => { try { if (!operation.visible) progress.get(operation.id)?.showNow?.(); } catch (_) {} });
      return;
    }
    try {
      _retryingSaveHandle = progress.begin({ kind: 'cloud-save', label: '保存中',
        message: '通信をやり直しています', background: true, showImmediately: true });
    } catch (_) { _retryingSaveHandle = null; }
  }
  function _retryingSaveBegin(label) {
    if (!DROPBOX_WRITE_ROUTE_RE.test(String(label || ''))) return false;
    const progress = typeof window !== 'undefined' ? window.MeldexOperationProgress : null;
    if (!progress || typeof progress.begin !== 'function') return false;
    _retryingSaves += 1;
    if (!_retryingSaveUnsubscribe && typeof progress.subscribe === 'function') {
      let ready = false;
      _retryingSaveUnsubscribe = progress.subscribe(() => { if (ready) _retryingSaveShow(); });
      ready = true;
    }
    _retryingSaveShow();
    return true;
  }
  function _retryingSaveEnd(succeeded) {
    _retryingSaves = Math.max(0, _retryingSaves - 1);
    if (!succeeded) _retryingSaveFailed = true;
    if (_retryingSaves) return;
    if (_retryingSaveUnsubscribe) { const stop = _retryingSaveUnsubscribe; _retryingSaveUnsubscribe = null; try { stop(); } catch (_) {} }
    const handle = _retryingSaveHandle;
    _retryingSaveHandle = null;
    _retryingSaveFailed = false;
    if (!handle) return;
    try {
      // 失敗の理由は各画面がステータス欄へ出す。処理パネルには失敗の行を残さない
      // （電話幅では残った行がボード名などを隠し、次の操作を妨げていた）。
      handle.dispose();
    } catch (_) {}
  }

  async function _fetchDropboxAttempts(label, fetcher) {
    let retryingSave = false;
    const noteRetry = () => { if (!retryingSave) retryingSave = _retryingSaveBegin(label); };
    try {
      const response = await _fetchDropboxAttemptsNow(label, fetcher, noteRetry);
      if (retryingSave) _retryingSaveEnd(!!response.ok);
      return response;
    } catch (error) {
      // 利用者の取り消し・接続先の変更による中止は失敗として出さない。
      if (retryingSave) _retryingSaveEnd(error?.name === 'AbortError');
      throw error;
    }
  }

  async function _fetchDropboxAttemptsNow(label, fetcher, noteRetry) {
    let lastError = null;
    for (let attempt = 0; attempt <= DROPBOX_WRITE_LOCK_MAX_RETRIES; attempt += 1) {
      try {
        if (_rateLimitUntil > Date.now()) _noteDropboxWait(label, 429, _rateLimitUntil - Date.now());
        while (_rateLimitUntil > Date.now()) await _sleep(Math.min(_rateLimitUntil - Date.now(), 60000));
        const response = await fetcher();
        if (response.status === 429) _rateLimitUntil = Math.max(_rateLimitUntil, Date.now() + _retryAfterMs(response, attempt));
        if (!response.ok && DROPBOX_RETRY_STATUSES.has(response.status) && attempt < DROPBOX_API_MAX_RETRIES) {
          const waitMs = _retryAfterMs(response, attempt);
          _noteDropboxWait(label, response.status, waitMs);
          noteRetry();
          await _sleep(waitMs);
          continue;
        }
        if (!response.ok && attempt < DROPBOX_WRITE_LOCK_MAX_RETRIES && await _isRetryableWriteLockResponse(response)) {
          const waitMs = _writeLockRetryDelayMs(response, attempt);
          _noteDropboxWait(label, 409, waitMs, 'too_many_write_operations');
          noteRetry();
          await _sleep(waitMs);
          continue;
        }
        return response;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        lastError = err;
        _noteDropboxWait(label, err?.name === 'DropboxTimeoutError' ? 'timeout' : 'network', 0, err?.message);
        if (attempt >= DROPBOX_API_MAX_RETRIES) break;
        noteRetry();
        await _sleep(Math.min(500 * (2 ** attempt), 4000));
      }
    }
    throw new Error(`${label || 'Dropbox API'} の呼び出しに失敗しました: ${lastError?.message || String(lastError)}`);
  }

  async function _fileApiHeaders(route, baseHeaders, options, session) {
    const headers = { ...(baseHeaders || {}) };
    if (/^files\//.test(String(route || ''))) {
      // Token and namespace belong to one fresh request snapshot. A later
      // request (including a 401 retry) reads the current session again.
      if (session?.account) _accountRootInfo = session.account.root_info || null;
      const pathRoot = session?.account ? _pathRootHeaderFromAccount(session.account, options?.namespaceKind)
        : await getPathRootHeader(options?.namespaceKind);
      if (pathRoot) headers['Dropbox-API-Path-Root'] = pathRoot;
    }
    return headers;
  }

  function _jsonHeaderValue(value) {
    return JSON.stringify(value || {}).replace(/[^\x20-\x7e]/g, (char) => {
      return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0');
    });
  }

  const _responseAccountIds = new WeakMap();
  function _rememberResponseAccount(response, session) {
    _responseAccountIds.set(response, String(session?.accountId || session?.account?.account_id || ''));
    return response;
  }
  function getResponseAccountId(response) { return _responseAccountIds.get(response) || ''; }

  async function _refreshAfterUnauthorized() {
    const session = await getSession();
    if (!hasConnection(session)) return false;
    try {
      await refreshSession(session.appKey);
      return true;
    } catch {
      return false;
    }
  }

  // Optional sidecars and management records are often absent. Check their
  // parent listing instead of using a failing download/get_metadata as an
  // existence probe. Share listings across adapters and concurrent callers.
  async function _readFolderKey(path, options) {
    const namespaceKind = _normalizeNamespaceKind(options?.namespaceKind);
    const account = await getCurrentAccount(false);
    const namespaceId = account?.root_info?.[namespaceKind === 'team_root' ? 'root_namespace_id' : 'home_namespace_id'] || '';
    return JSON.stringify([account?.account_id || '', namespaceKind, namespaceId, path.toLowerCase()]);
  }

  async function _readFolderEntries(path, options) {
    const namespaceKind = _normalizeNamespaceKind(options?.namespaceKind);
    const key = await _readFolderKey(path, options);
    const cached = _readFolderCache.get(key);
    if (!options?.freshMissingCheck && cached?.until > Date.now()) return _touchReadFolderCache(key, cached).entries;
    const pendingKey = options?.directFolderRead ? JSON.stringify([...JSON.parse(key), 'direct']) : key;
    const pending = _readFolderPending.get(pendingKey);
    if (pending) return pending;
    const generation = _readFolderGeneration;
    const promise = (async () => {
      // A fresh existence check needs the current immediate parent listing.
      // Recursively forcing fresh checks of every ancestor turns each history,
      // signature and lease read into a chain back to the account root. It also
      // prevents a remotely created parent from overriding cached absence.
      if (path && !options?.directFolderRead && !options?.freshMissingCheck
          && await _isMissingReadPath(path, options)) return new Map();
      let payload;
      try {
        payload = await apiRpc('files/list_folder', { path, recursive: false, include_deleted: false, limit: 2000 }, { namespaceKind });
      } catch (error) {
        // Only an actual missing parent proves absence. Permission, transport
        // and authentication failures must still reach the save caller.
        if ((options?.directFolderRead || options?.freshMissingCheck) && error?.httpStatus === 409
            && /^path\/not_found(?:\/|$)/i.test(String(error?.message || ''))) return new Map();
        throw error;
      }
      const entries = new Map();
      for (;;) {
        for (const entry of payload.entries || []) {
          if (entry['.tag'] !== 'deleted') entries.set(String(entry.name || '').toLowerCase(), entry);
        }
        if (!payload.has_more) break;
        if (!payload.cursor) throw new Error('Dropboxのフォルダ一覧に継続カーソルがありません');
        payload = await apiRpc('files/list_folder/continue', { cursor: payload.cursor }, { namespaceKind });
      }
      if (generation === _readFolderGeneration && _readFolderPending.get(pendingKey) === promise && entries.size <= 4096) {
        _readFolderCache.delete(key);
        while (_readFolderCache.size >= READ_FOLDER_CACHE_MAX_ENTRIES) {
          _readFolderCache.delete(_readFolderCache.keys().next().value);
        }
        _readFolderCache.set(key, { entries, until: Date.now() + 30000, at: Date.now() });
      }
      return entries;
    })();
    _readFolderPending.set(pendingKey, promise);
    try { return await promise; }
    finally { if (_readFolderPending.get(pendingKey) === promise) _readFolderPending.delete(pendingKey); }
  }

  async function _isMissingReadPath(path, options) {
    // ID and namespace-relative paths cannot be checked through a parent.
    if (typeof path !== 'string' || !path.startsWith('/') || path === '/') return false;
    const normalized = path.replace(/\/+$/, '');
    const split = normalized.lastIndexOf('/');
    const parent = normalized.slice(0, split);
    const name = normalized.slice(split + 1).toLowerCase();
    if (!options?.freshMissingCheck) {
      // 「ある」と分かっている項目は、一覧の有効期限（30秒）が切れた後もしばらく存在すると
      // みなす。30秒以上あけて操作するたびに、管理用フォルダの親をルートまで順に一覧し直す
      // 通信（最大5回）が走っていた。実際には消されていた場合も、続く本来の通信が
      // 「見つからない」を返すので結果は変わらない。「無い」という記憶は従来どおり30秒で捨てる。
      const parentKey = await _readFolderKey(parent, options);
      const cached = _readFolderCache.get(parentKey);
      if (cached && Date.now() - cached.at < READ_FOLDER_PRESENT_STALE_MS && cached.entries.has(name)) {
        _touchReadFolderCache(parentKey, cached);
        return false;
      }
    }
    const entries = await _readFolderEntries(parent, options);
    return !entries.has(name);
  }

  async function seedReadFolderEntries(path, rawEntries, options) {
    if (typeof path !== 'string' || !Array.isArray(rawEntries)) return false;
    let resolvedPath = path;
    let namespaceKind = _normalizeNamespaceKind(options?.namespaceKind);
    try {
      const resolved = resolveFileLocation(path, namespaceKind);
      if (resolved && typeof resolved.path === 'string') {
        resolvedPath = resolved.path;
        namespaceKind = _normalizeNamespaceKind(resolved.namespaceKind);
      }
    } catch {}
    const normalized = resolvedPath === '/' ? '' : resolvedPath.replace(/\/+$/, '');
    if (rawEntries.length > 4096) return false;
    const generation = _readFolderGeneration;
    const key = await _readFolderKey(normalized, { namespaceKind });
    if (generation !== _readFolderGeneration) return false;
    const entries = new Map();
    for (const entry of rawEntries) {
      if (entry && entry['.tag'] !== 'deleted' && entry.name) {
        entries.set(String(entry.name).toLowerCase(), entry);
      }
    }
    _readFolderCache.delete(key);
    while (_readFolderCache.size >= READ_FOLDER_CACHE_MAX_ENTRIES) {
      _readFolderCache.delete(_readFolderCache.keys().next().value);
    }
    _readFolderCache.set(key, { entries, until: Date.now() + 30000, at: Date.now() });
    return true;
  }

  // 一覧を取り直したが控えへ入れられなかった時（取得中に別の書き込みが重なった時）に、そのフォルダの
  // 古い控えだけを捨てる。捨てないと、取り直した一覧で画面に出た項目を、古い控えが30秒間「無い」と答える。
  // 新しい内容を入れ直さないのは、重なった書き込みの結果が取り直した一覧に入っていない場合があるため。
  async function forgetReadFolderEntries(path, options) {
    if (typeof path !== 'string') return;
    let resolvedPath = path;
    let namespaceKind = _normalizeNamespaceKind(options?.namespaceKind);
    try {
      const resolved = resolveFileLocation(path, namespaceKind);
      if (resolved && typeof resolved.path === 'string') {
        resolvedPath = resolved.path;
        namespaceKind = _normalizeNamespaceKind(resolved.namespaceKind);
      }
    } catch {}
    const key = await _readFolderKey(resolvedPath === '/' ? '' : resolvedPath.replace(/\/+$/, ''), { namespaceKind });
    _readFolderCache.delete(key);
    _readFolderPending.delete(key);
  }

  async function _guardMissingRead(path, options) {
    if (options?.checkMissing && await _isMissingReadPath(path, options)) {
      throw Object.assign(new Error('path/not_found/'), { status: 409, code: 'path_not_found' });
    }
  }

  // 一覧の続き（list_folder/continue）は場所を持たないので、応答の続き番号からどのフォルダの続きかを覚えておき、
  // 取り込み中なら調査用の記録へ「どのフォルダを何ページ読んだか」を渡す（2026-12-03: 1回の取り込みで
  // 続き読みが106回あり、どのフォルダかが分からなかった）。続き番号そのものは記録しない。
  const _listingCursorFolders = new Map();
  function _noteFolderListing(route, body, payload) {
    if (route !== 'files/list_folder' && route !== 'files/list_folder/continue') return;
    try {
      const folder = route === 'files/list_folder'
        ? { path: String(body?.path || '/') || '/', recursive: body?.recursive === true }
        : (_listingCursorFolders.get(String(body?.cursor || '')) || { path: '（場所の分からない続き）', recursive: false });
      if (payload?.cursor) {
        _listingCursorFolders.set(String(payload.cursor), folder);
        while (_listingCursorFolders.size > 300) _listingCursorFolders.delete(_listingCursorFolders.keys().next().value);
      }
      window.MeldexIntakeTrace?.noteListing?.(folder.path, folder.recursive, Array.isArray(payload?.entries) ? payload.entries.length : 0);
    } catch (_) {}
  }

  async function apiRpc(route, body, options) {
    if (_isCoalesceableDropboxRead(route, options)) {
      const initialSession = await getValidSession();
      const coalesceKey = _dropboxReadCoalesceKey(route, body, options, initialSession);
      if (coalesceKey) {
        const existing = _inflightDropboxReadRpcs.get(coalesceKey);
        if (existing) {
          const shared = await existing;
          return _cloneDropboxRpcPayload(shared);
        }
        const promise = _apiRpcUncoalesced(route, body, options, initialSession).finally(() => {
          if (_inflightDropboxReadRpcs.get(coalesceKey) === promise) {
            _inflightDropboxReadRpcs.delete(coalesceKey);
          }
        });
        _inflightDropboxReadRpcs.set(coalesceKey, promise);
        const result = await promise;
        return _cloneDropboxRpcPayload(result);
      }
      return _apiRpcUncoalesced(route, body, options, initialSession);
    }
    if (typeof route === 'string' && route.startsWith('files/') && route !== 'files/list_folder/continue') {
      _inflightDropboxReadRpcs.clear();
    }
    return _apiRpcUncoalesced(route, body, options, undefined);
  }

  const _inflightDropboxReadRpcs = new Map();

  function _isCoalesceableDropboxRead(route, options) {
    if (route !== 'files/get_metadata' && route !== 'files/list_folder') return false;
    return !(options?.bypassReadCoalesce === true || options?.signal);
  }

  function _cloneDropboxRpcPayload(payload) {
    if (payload == null || typeof payload !== 'object') return payload;
    try {
      return typeof structuredClone === 'function' ? structuredClone(payload) : JSON.parse(JSON.stringify(payload));
    } catch {
      return payload;
    }
  }

  function _dropboxReadCoalesceKey(route, body, options, session) {
    if (!_isCoalesceableDropboxRead(route, options)) return '';
    try {
      const accountId = String(session?.accountId || session?.account?.account_id || options?.expectedAccountId || '');
      const rootNs = String(options?.rootNamespaceId || session?.account?.root_info?.root_namespace_id || '');
      return [
        route,
        accountId,
        String(options?.namespaceKind || 'home'),
        rootNs,
        String(options?.sharedLinkUrl || ''),
        JSON.stringify(body ?? null),
      ].join('\n');
    } catch {
      return '';
    }
  }

  async function _apiRpcUncoalesced(route, body, options, prefetchedSession) {
    // 取り込み・移動の調査用の記録に、どの処理がどの場所へ通信したかを残す（記録中だけ）
    window.MeldexIntakeTrace?.noteRequest?.(route, body?.path || body?.from_path || '');
    if (route === 'files/get_metadata' || route === 'files/list_folder') await _guardMissingRead(body?.path, options);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = (attempt === 0 && prefetchedSession !== undefined)
        ? prefetchedSession
        : await getValidSession();
      const token = _accessTokenForSession(session, options?.expectedAccountId);
      if (!token) throw new Error('Dropboxへもう一度接続してください');
      const response = await _fetchDropboxWithRetry(route, async () => {
        const deadline = _withDeadline({
          method: 'POST',
          headers: await _fileApiHeaders(route, {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
          }, options, session),
          body: body == null ? 'null' : JSON.stringify(body),
        }, DROPBOX_RPC_TIMEOUT_MS, route);
        try {
          const result = await fetch('https://api.dropboxapi.com/2/' + String(route || '').replace(/^\/+/, ''), deadline.init);
          // 本文も期限内に受け取る（受け取りの途中で止まった時も枠を返す）
          if ([101, 204, 205, 304].includes(result.status) || typeof result.arrayBuffer !== 'function') return result;
          return new Response(await result.arrayBuffer(), { status: result.status, statusText: result.statusText, headers: result.headers });
        } finally {
          deadline.clear();
        }
      }, _isMediaRead(route, body?.path), typeof _queueControl === 'function' ? _queueControl(options) : undefined);
      if (response.ok) {
        if (/^files\/(?:create_folder|delete|move|copy|restore|lock_file_batch|unlock_file_batch)/.test(route)
            && !/\/check(?:_v\d+)?$/.test(route)) {
          const batchPaths = Array.isArray(body?.entries)
            ? body.entries.flatMap(entry => [entry?.path, entry?.from_path, entry?.to_path])
            : [];
          const invalidated = [body?.path, body?.from_path, body?.to_path, ...batchPaths].filter(Boolean);
          if (invalidated.length) _invalidateReadFolders(invalidated, options);
        }
        let payload = null;
        try {
          payload = await response.json();
        } catch {}
        _noteFolderListing(route, body, payload);
        return payload;
      }
      if (response.status === 401 && attempt === 0 && await _refreshAfterUnauthorized()) {
        continue;
      }
      const detail = await _readDropboxError(response);
      if (response.status === 401 && !_sessionBroker()?.isManaged?.(_sessionBroker()?.session?.())) await clearSession();
      if (response.status === 409 && /^path\/not_found(?:\/|$)/i.test(String(detail))) _invalidateReadFolders(body?.path, options);
      // 取り込み中なら、断られた通信の行き先を調査用の記録へ残す（中身・鍵は渡さない）
      try { window.MeldexIntakeTrace?.noteFailure?.(route, String(body?.path || body?.commit?.path || ''), response.status, detail); } catch (_) {}
      throw Object.assign(new Error(String(detail)), {
        httpStatus: response.status, dropboxRoute: route,
        dropboxPath: String(body?.path || ''), namespaceKind: options?.namespaceKind || 'home',
      });
    }
    throw new Error('Dropboxへもう一度接続してください');
  }

  async function waitForFilesChange(cursor, signal) {
    // Dropbox's notify host accepts the authorized list cursor without OAuth
    // headers. The subsequent list_folder/continue still requires a session.
    const response = await fetch('https://notify.dropboxapi.com/2/files/list_folder/longpoll', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cursor, timeout: 30 }),
      signal,
    });
    if (response.ok) return response.json();
    const detail = await _readDropboxError(response);
    throw Object.assign(new Error(String(detail)), {
      httpStatus: response.status,
      retryAfterSeconds: Number(response.headers.get('Retry-After')) || 0,
    });
  }

  // 画像の縮小表示をまとめて取る（1回で最大25件）。1枚ごとに「親フォルダの一覧・ファイルの確認・縮小表示」の
  // 3回の通信を、同時2本までで順に送っていたため、数千件のシートでは画面の分が出るまで数十秒〜数分かかっていた
  // （2026-11-26 利用者報告）。本文・応答ともJSON（縮小表示はbase64）。画像の読み込みと同じ枠（同時2本）で送る。
  async function apiThumbnailBatch(entries, options) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = await getValidSession();
      const token = _accessTokenForSession(session);
      if (!token) throw new Error('Dropboxへもう一度接続してください');
      const response = await _fetchDropboxWithRetry('files/get_thumbnail_batch', async () => fetch('https://content.dropboxapi.com/2/files/get_thumbnail_batch', {
        method: 'POST',
        headers: await _fileApiHeaders('files/get_thumbnail_batch', {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        }, options, session),
        body: JSON.stringify({ entries: entries || [] }),
      }), true, _queueControl(options));
      if (response.ok) {
        let payload = null;
        try { payload = await response.json(); } catch {}
        return Array.isArray(payload?.entries) ? payload.entries : [];
      }
      if (response.status === 401 && attempt === 0 && await _refreshAfterUnauthorized()) continue;
      const detail = await _readDropboxError(response);
      if (response.status === 401 && !_sessionBroker()?.isManaged?.(_sessionBroker()?.session?.())) await clearSession();
      throw Object.assign(new Error(String(detail)), {
        httpStatus: response.status, dropboxRoute: 'files/get_thumbnail_batch', namespaceKind: options?.namespaceKind || 'home',
      });
    }
    throw new Error('Dropboxへもう一度接続してください');
  }

  async function apiContent(route, arg, init, options) {
    window.MeldexIntakeTrace?.noteRequest?.(route, arg?.path || '');
    if (route === 'files/download') await _guardMissingRead(arg?.path, options);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = await getValidSession();
      const token = _accessTokenForSession(session, options?.expectedAccountId);
      if (!token) throw new Error('Dropboxへもう一度接続してください');
      const requestInit = init ? { ...init } : {};
      requestInit.method = requestInit.method || 'POST';
      requestInit.headers = await _fileApiHeaders(route, {
        Authorization: 'Bearer ' + token,
        'Dropbox-API-Arg': _jsonHeaderValue(arg || {}),
        ...(requestInit.headers || {}),
      }, options, session);
      const response = await _fetchDropboxWithRetry(route, async release => {
        // 送る量に応じて上限を延ばす（最低でも毎秒64KB進めば打ち切らない）
        const deadline = _withDeadline(requestInit,
          DROPBOX_CONTENT_TIMEOUT_MS + Math.ceil(_bodyBytes(requestInit.body) / 64), route);
        try {
        const result = await fetch('https://content.dropboxapi.com/2/' + String(route || '').replace(/^\/+/, ''), deadline.init);
        // M-028: 大きい本文（動画・大きい画像）は、ヘッダーが届いたら枠を返し、本文は枠の外で受け取る。
        // 以前は30MBの動画1本が本文を受け取り終えるまで画像の枠の半分を占め、サムネイルや表示中の画像が後ろに並んだ。
        if (result.ok && route === 'files/download' && typeof release === 'function') {
          let size = 0;
          try { size = Number(JSON.parse(result.headers.get('dropbox-api-result') || '{}')?.size) || 0; } catch (_) {}
          if (size >= LARGE_DOWNLOAD_BYTES) {
            release();
            return result;
          }
        }
        // Keep the slot until the download body finishes, not just its headers.
        if (result.ok && (route === 'files/download' || route === 'files/get_thumbnail_v2')) {
          // A Response backed by a Blob asks WebKit to read an internal blob
          // URL again. Keep the already downloaded bytes directly, including
          // binary thumbnails, without that second access-control boundary.
          return new Response(await result.arrayBuffer(), { status: result.status, statusText: result.statusText, headers: result.headers });
        }
        if (result.ok && route === 'files/download_zip') {
          // Bound a racing folder expansion, and hold the shared queue slot for
          // the complete body. Never retain a ZIP beyond this read-only snapshot.
          const reader = result.body.getReader();
          const chunks = []; let size = 0;
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) break;
              size += next.value.length;
              if (size > 12 * 1024 * 1024) {
                await reader.cancel();
                throw new Error('シート一括読込のサイズ上限を超えました');
              }
              chunks.push(next.value);
            }
          } finally { reader.releaseLock(); }
          return new Response(new Blob(chunks), { status: result.status, statusText: result.statusText, headers: result.headers });
        }
        return result;
        } finally {
          deadline.clear();
        }
      }, _isMediaRead(route, arg?.path), _queueControl(options));
      if (response.ok) {
        if (/^files\/(?:upload$|upload_session\/finish$)/.test(route)) _invalidateReadFolders(arg?.path || arg?.commit?.path, options);
        return _rememberResponseAccount(response, session);
      }
      if (response.status === 401 && attempt === 0 && await _refreshAfterUnauthorized()) {
        continue;
      }
      const detail = await _readDropboxError(response);
      if (response.status === 401 && !_sessionBroker()?.isManaged?.(_sessionBroker()?.session?.())) await clearSession();
      if (response.status === 409 && /^path\/not_found(?:\/|$)/i.test(String(detail))) _invalidateReadFolders(arg?.path, options);
      // 取り込み中なら、断られた通信の行き先を調査用の記録へ残す（中身・鍵は渡さない）
      try { window.MeldexIntakeTrace?.noteFailure?.(route, String(arg?.path || arg?.commit?.path || ''), response.status, detail); } catch (_) {}
      throw Object.assign(new Error(String(detail)), {
        httpStatus: response.status, dropboxRoute: route,
        dropboxPath: String(arg?.path || ''), namespaceKind: options?.namespaceKind || 'home',
      });
    }
    throw new Error('Dropboxへもう一度接続してください');
  }

  // M-028: 同じオリジンの中継（sw.js）が、範囲指定（Range）を付けて files/download を読むための要求の中身。
  // 一時リンク（get_temporary_link）は公開されるリンクで、仕様上ブラウザでの直接表示に使うべきでないため使わない。
  // 接続の鍵は同じオリジンの中継にだけ渡し、URLには入れない。401の後は refresh を付けて呼ばれ、鍵を取り直す。
  async function contentDownloadRequest(arg, options) {
    if (options?.refresh) {
      const current = await getSession();
      if (hasConnection(current)) await refreshSession(current.appKey);
    }
    const session = await getValidSession();
    const token = _accessTokenForSession(session, options?.expectedAccountId);
    if (!token) throw new Error('Dropboxへもう一度接続してください');
    const headers = await _fileApiHeaders('files/download', {
      Authorization: 'Bearer ' + token,
      'Dropbox-API-Arg': _jsonHeaderValue(arg || {}),
    }, options, session);
    return { url: 'https://content.dropboxapi.com/2/files/download', headers };
  }

  async function getCurrentAccount(refresh) {
    const session = await getSession();
    if (!refresh && session?.account) {
      _accountRootInfo = session.account.root_info || null;
      return session.account;
    }
    const account = await apiRpc('users/get_current_account', null);
    const expectedAccount = String(session?.accountId || session?.account?.account_id || '');
    const accountId = _accountIdFromAccount(account);
    const retainCurrent = latest => {
      const latestAccount = String(latest?.accountId || latest?.account?.account_id || '');
      if (!hasConnection(latest) || !accountId || (expectedAccount && expectedAccount !== accountId)
        || (latestAccount && latestAccount !== accountId)
        || (session?.authTransport === 'broker' ? latest.authTransport !== 'broker'
          : !session?.refreshToken || latest.refreshToken !== session.refreshToken)) {
        throw _homeHandoffProblem('session_changed');
      }
      return { ...latest, account };
    };
    if (session?.authTransport === 'broker') {
      retainCurrent(await getSession());
      _sessionBroker().setAccount(account);
    } else {
      await _updateHomeHandoffSession(retainCurrent);
    }
    _accountRootInfo = account.root_info || null;
    return account;
  }

  async function getSpaceUsage() {
    return apiRpc('users/get_space_usage', null);
  }

  window.MeldexDropboxAuth = {
    getDefaultAppKey,
    getAppKey,
    getAppMode,
    setAppMode,
    getCustomAppKey,
    setCustomAppKey,
    hasConfiguredAppKey,
    getVaultPath,
    setVaultPath,
    getVaultNamespaceKind,
    setVaultNamespaceKind,
    getSettingsPath,
    setSettingsPath,
    getRedirectOverride,
    setRedirectOverride,
    isRedirectUriAllowed: _redirectUriAllowed,
    getScopes,
    buildRedirectUri,
    beginAuth,
    exchangeManualCode,
    exchangeCode,
    handleRedirectCallback,
    getSession,
    acceptHomeHandoff,
    hasConnection,
    getValidSession,
    getValidAccessToken,
    contentDownloadRequest,
    getResponseAccountId,
    clearSession,
    clearPending,
    getPendingAuth,
    refreshSession,
    getNamespaceContext,
    getPathRootHeader,
    resolveFileLocation,
    fileLocationScope,
    apiRpc,
    waitForFilesChange,
    apiContent,
    apiThumbnailBatch,
    API_PRIORITY,
    promoteQueued,
    // 調査用: いま送っている要求と待っている要求の数（処理が進まない時に、通信の順番待ちかを見分ける）
    queueStats: () => ({ active: _apiActive, queued: _apiQueue.length }),
    readFolderEntries: _readFolderEntries,
    seedReadFolderEntries,
    forgetReadFolderEntries,
    isMissingReadPath: _isMissingReadPath,
    getCurrentAccount,
    getSpaceUsage,
  };
  _initializeAuthChannel();
})();
