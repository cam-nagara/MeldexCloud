(function () {
  const NOT_HANDLED = Symbol('NOT_HANDLED');
  const TEAM_CACHE_KEY = 'meldex-cloud-team-avatar-cache';
  const PWA_ROOTS_KEY = 'meldex-cloud-outliner-roots';
  const PWA_HOME_KEY = 'meldex-cloud-home-folder';
  const PWA_UI_CONFIG_KEY = 'meldex-cloud-ui-config';
  const PWA_UI_CONFIG_HISTORY_KEY = 'meldex-cloud-ui-config-history-v1';
  const PWA_FOLDER_LINKS_KEY = 'meldex-cloud-folder-links';

  function _pwaStableJson(value) {
    if (Array.isArray(value)) return '[' + value.map(_pwaStableJson).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + _pwaStableJson(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
  }

  async function _pwaUiConfigRevision(value) {
    const bytes = new TextEncoder().encode(_pwaStableJson(value && typeof value === 'object' ? value : {}));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function _pwaUiConfigVersionId() {
    if (typeof crypto?.randomUUID === 'function') {
      return 'uicv_' + crypto.randomUUID().replace(/-/g, '');
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return 'uicv_' + [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function _pwaCaptureUiConfigVersion(snapshot, label) {
    const value = snapshot && typeof snapshot === 'object'
      ? JSON.parse(JSON.stringify(snapshot))
      : {};
    const sourceRevision = await _pwaUiConfigRevision(value);
    const history = _requiredReadJson(PWA_UI_CONFIG_HISTORY_KEY, []);
    const rows = Array.isArray(history) ? history : [];
    if (rows[0]?.sourceRevision === sourceRevision) {
      return { versionId: rows[0].versionId, previousRows: rows, changed: false };
    }
    const versionId = _pwaUiConfigVersionId();
    rows.unshift({ versionId, sourceRevision, label: label || '設定変更前', actor: 'Cloud', createdAt: new Date().toISOString(), snapshot: value });
    const nextRows = rows.slice(0, 30);
    _requiredWriteJson(PWA_UI_CONFIG_HISTORY_KEY, nextRows);
    return { versionId, previousRows: rows.slice(1), changed: true };
  }
  const PWA_FOLDER_LINKS_FILE = '_meldex/folder-links.json';
  const FOLDER_LINKS_DOCUMENT_ID = 'cloud-folder-links';
  const PWA_TRASH_DIR = '_trash';
  const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg', '.ico', '.avif']);
  const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.avi', '.mkv', '.ogv']);
  const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac']);
  const TEXT_EXTS = new Set(['.md', '.json', '.txt', '.csv', '.html', '.htm', '.js', '.css']);
  const ALL_FILE_EXT_TYPES = {
    '.psd': 'psd', '.psb': 'psd', '.ai': 'psd',
    '.clip': 'clip', '.lip': 'clip', '.csp': 'clip',
    '.xcf': 'image',
    '.blend': '3d', '.obj': '3d', '.fbx': '3d', '.gltf': '3d', '.glb': '3d', '.stl': '3d',
    '.3ds': '3d', '.dae': '3d', '.ply': '3d',
    '.pdf': 'document', '.docx': 'document', '.doc': 'document',
    '.xlsx': 'document', '.xls': 'document', '.pptx': 'document', '.ppt': 'document',
    '.txt': 'document', '.rtf': 'document',
    '.zip': 'archive', '.rar': 'archive', '.7z': 'archive', '.tar': 'archive', '.gz': 'archive',
    '.exe': 'app', '.msi': 'app', '.bat': 'app', '.sh': 'app', '.py': 'app',
  };
  const WORKSPACE_SCAN_EXCLUDE_PREFIXES = ['.', '_chat/', '_backup/', '_trash/', '_versions/', '_meldex/', '_meldex_pwa/', 'node_modules/'];
  const WORKSPACE_SCAN_EXCLUDE_DIRS = new Set([
    '_chat', '_backup', '_trash', '_versions', '_meldex', '_meldex_pwa',
    'node_modules', '__pycache__', 'venv', '.venv', 'dist', 'build', 'manual-versions',
  ]);

  function _runtime() {
    return window.MeldexRuntimeAdapter;
  }

  function _resource() {
    return window.MeldexResourceUrl;
  }

  function _storage() {
    return window.MeldexStorageAdapter;
  }

  function _safeReadJson(key, fallbackValue) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallbackValue;
      return JSON.parse(raw);
    } catch {
      return fallbackValue;
    }
  }

  function _safeWriteJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }

  function _requiredReadJson(key, fallbackValue) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallbackValue;
      return JSON.parse(raw);
    } catch {
      throw _httpError(409, '保存されている設定履歴の整合性を確認できません');
    }
  }

  function _requiredWriteJson(key, value) {
    const serialized = JSON.stringify(value);
    try {
      localStorage.setItem(key, serialized);
      if (localStorage.getItem(key) !== serialized) throw new Error('write verification failed');
    } catch {
      throw _httpError(507, '設定を端末へ保存できません。空き容量とブラウザの保存許可を確認してください');
    }
  }

  function _normalizePath(path) {
    let value = String(path || '');
    // デスクトップ版が書いたドライブ付きのパス（ボードのリンク・ノートのリンク・リレーション等）は
    // そのままではDropbox上に無いため、保存先フォルダ内のパスへ置き換えてから扱う。
    if (/^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/])/.test(value) && window.MeldexRuntimeAdapter?.isDropboxMode?.()) {
      value = window.MeldexSourceFolderRegistry?.virtualPathFromDesktopPath?.(value) || value;
    }
    return value.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/');
  }

  function _normalizeFolderPath(path) {
    const normalized = _normalizePath(path);
    return normalized === '.' ? '' : normalized;
  }

  function _joinPath() {
    return Array.from(arguments)
      .map((part) => _normalizeFolderPath(part))
      .filter(Boolean)
      .join('/');
  }

  function _dirname(path) {
    const normalized = _normalizeFolderPath(path);
    if (!normalized.includes('/')) return '';
    return normalized.slice(0, normalized.lastIndexOf('/'));
  }

  function _basename(path) {
    const normalized = _normalizeFolderPath(path);
    if (!normalized) return '';
    const index = normalized.lastIndexOf('/');
    return index >= 0 ? normalized.slice(index + 1) : normalized;
  }

  function _splitNameAndExt(name, renameType) {
    const safeName = String(name || '');
    // 明示的なボード改名時だけ旧複合拡張子を維持する。一覧の種別判定は変更しない。
    if (renameType === 'board') {
      const ext = safeName.match(/\.(?:board\.(?:md|json)|canvas\.json)$/i)?.[0];
      if (ext) return { stem: safeName.slice(0, -ext.length), ext };
    }
    const lower = safeName.toLowerCase();
    if (lower.endsWith('.mel-form')) return { stem: safeName.slice(0, -9), ext: '.mel-form' };
    if (lower.endsWith('.mel-chat')) return { stem: safeName.slice(0, -9), ext: '.mel-chat' };
    if (lower.endsWith('.mel-map')) return { stem: safeName.slice(0, -8), ext: '.mel-map' };
    if (lower.endsWith('.mel-board')) return { stem: safeName.slice(0, -10), ext: '.mel-board' };
    if (lower.endsWith('.mel-sheet')) return { stem: safeName.slice(0, -10), ext: '.mel-sheet' };
    if (lower.endsWith('.mel-scenario')) return { stem: safeName.slice(0, -13), ext: '.mel-scenario' };
    const index = safeName.lastIndexOf('.');
    if (index <= 0) return { stem: safeName, ext: '' };
    return { stem: safeName.slice(0, index), ext: safeName.slice(index) };
  }

  function _pathMatches(path, targetPath, isFolder) {
    const normalizedPath = _normalizeFolderPath(path);
    const normalizedTarget = _normalizeFolderPath(targetPath);
    if (!normalizedTarget) return false;
    if (normalizedPath === normalizedTarget) return true;
    return !!isFolder && normalizedPath.startsWith(normalizedTarget + '/');
  }

  function _rewritePath(path, oldPath, newPath, isFolder) {
    const normalized = _normalizeFolderPath(path);
    const normalizedOld = _normalizeFolderPath(oldPath);
    const normalizedNew = _normalizeFolderPath(newPath);
    if (!normalized || !normalizedOld) return normalized;
    if (normalized === normalizedOld) return normalizedNew;
    if (isFolder && normalized.startsWith(normalizedOld + '/')) return normalizedNew + normalized.slice(normalizedOld.length);
    return normalized;
  }

  function _boolParam(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'yes';
  }

  function _displayLabelForPath(path, type) {
    const name = _basename(path);
    if (!name) return '';
    const split = _splitNameAndExt(name);
    if (type === 'image' || type === 'video' || type === 'audio' || type === 'html' || type === 'unknown' || type === 'document' || type === 'archive' || type === 'app' || type === 'psd' || type === 'clip' || type === '3d') return name;
    if (type === 'csv') return split.stem || name;
    return split.stem || name;
  }

  function _fallbackOsTypeLabel(name, type, isDirectory) {
    if (isDirectory) return 'フォルダ';
    const ext = _splitNameAndExt(name).ext.toLowerCase();
    const labels = {
      '.ps1': 'Windows PowerShell スクリプト',
      '.py': 'Python ソース ファイル',
      '.json': 'JSON ソース ファイル',
      '.js': 'JavaScript ファイル',
      '.css': 'CSS ファイル',
      '.html': 'HTML ドキュメント',
      '.htm': 'HTML ドキュメント',
      '.md': 'Markdown ファイル',
      '.txt': 'テキスト ドキュメント',
      '.csv': 'CSV ファイル',
      '.xlsx': 'Microsoft Excel ワークシート',
      '.xls': 'Microsoft Excel ワークシート',
      '.zip': '圧縮フォルダー',
      '.png': 'PNG ファイル',
      '.jpg': 'JPG ファイル',
      '.jpeg': 'JPEG ファイル',
      '.gif': 'GIF ファイル',
      '.webp': 'WEBP ファイル',
      '.svg': 'SVG ファイル',
      '.blend': 'BLEND ファイル',
    };
    const appLabel = typeof FILE_TYPE_LABELS !== 'undefined' ? FILE_TYPE_LABELS?.[type] : '';
    return labels[ext] || (ext ? ext.slice(1).toUpperCase() + ' ファイル' : (appLabel || 'ファイル'));
  }

  function _phase1SurfaceType(type, kind) {
    const normalized = String(type || '').trim();
    return normalized;
  }

  function _extractFrontmatter(text) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text || ''));
    return match ? match[1] : '';
  }

  function _extractFrontmatterType(text) {
    const block = _extractFrontmatter(text);
    if (!block) return '';
    const match = /^\s*type\s*:\s*([^\r\n#]+)/m.exec(block);
    return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : '';
  }

  function _isTextLikePath(path) {
    const ext = _splitNameAndExt(_basename(path)).ext.toLowerCase();
    return !!window.MeldexDocumentPackage?.formatForPath(path) || TEXT_EXTS.has(ext) || ['.mel-board', '.mel-sheet', '.mel-scenario', '.mel-form', '.mel-map', '.mel-chat'].includes(ext);
  }

  function _isExcludedWorkspacePath(path) {
    const normalized = _normalizeFolderPath(path);
    if (!normalized) return false;
    const parsedSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(normalized);
    const stripped = parsedSource?.relativePath != null
      ? parsedSource.relativePath
      : normalized.replace(/^__dropbox_root__\/[^/]+(?:\/|$)/, '');
    const relative = _normalizeFolderPath(stripped);
    if (!relative) return false;
    if (WORKSPACE_SCAN_EXCLUDE_PREFIXES.some((prefix) => relative === prefix.replace(/\/$/, '') || relative.startsWith(prefix))) {
      return true;
    }
    const parts = relative.split('/');
    if (parts.some(part => !part || part.startsWith('.'))) return true;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const dir = parts[index].toLowerCase();
      if (dir.startsWith('_') || WORKSPACE_SCAN_EXCLUDE_DIRS.has(dir)) return true;
    }
    return WORKSPACE_SCAN_EXCLUDE_DIRS.has(parts[parts.length - 1].toLowerCase());
  }

  function _jsonHeaders(headers) {
    const result = new Headers(headers || undefined);
    if (!result.has('Content-Type')) result.set('Content-Type', 'application/json');
    return result;
  }

  function _requestMethod(opts) {
    return String(opts?.method || 'GET').toUpperCase();
  }

  function _summarizePayload(body) {
    if (body == null || body === '') return '';
    if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body);
        return Array.isArray(parsed) ? `array(${parsed.length})` : Object.keys(parsed || {}).sort().join(',');
      } catch {
        return String(body).slice(0, 120);
      }
    }
    if (Array.isArray(body)) return `array(${body.length})`;
    if (typeof body === 'object') return Object.keys(body).sort().join(',');
    return String(body).slice(0, 120);
  }

  function _logCompare(entry) {
    _runtime()?.recordCompareLog?.(entry);
  }

  function _appendUserToUrl(url) {
    try {
      const user = typeof getUsername === 'function' ? getUsername() : '';
      if (user && user !== 'anonymous') url.searchParams.set('_user', user);
    } catch {}
    return url;
  }

  async function _legacyJsonRequest(path, opts) {
    const requestOpts = { ...(opts || {}) };
    const url = new URL(_resource().apiUrl(path), document.baseURI || window.location.href);
    _appendUserToUrl(url);
    if (requestOpts.body && typeof requestOpts.body !== 'string') {
      requestOpts.headers = _jsonHeaders(requestOpts.headers);
      requestOpts.body = JSON.stringify(requestOpts.body);
    }
    const response = await fetch(url.toString(), requestOpts);
    if (!response.ok) {
      // サーバーが返した理由（detail / error / message）を利用者に見せる。以前は「HTTP 500: Internal Server Error」だけで、
      // 原因が分からなかった（M-014 スケジュール網羅: 自動割り当ての案の作成・名前の変更の失敗）。
      let detail = '';
      try {
        const data = await response.clone().json();
        const raw = data?.detail ?? data?.error ?? data?.message ?? '';
        detail = typeof raw === 'string' ? raw : (raw?.message || raw?.msg || '');
      } catch {}
      const reading = String(requestOpts.method || 'GET').toUpperCase() === 'GET';
      const head = reading ? '読み込めませんでした' : '保存できませんでした';
      const err = new Error(detail ? `${head}: ${detail}` : `${head}（HTTP ${response.status}）`);
      err.status = response.status;
      err.userMessage = err.message;
      throw err;
    }
    return response.json();
  }

  function _teamCache() {
    return _safeReadJson(TEAM_CACHE_KEY, {});
  }

  function _cacheTeamAvatar(name, avatar, folder) {
    if (!name) return;
    const cache = _teamCache();
    const folderKey = folder ? folder + '::' + name : '';
    if (!avatar) {
      if (folderKey) delete cache[folderKey];
      else delete cache[name];
      _safeWriteJson(TEAM_CACHE_KEY, cache);
      return;
    }
    if (folderKey) cache[folderKey] = avatar;
    else cache[name] = avatar;
    _safeWriteJson(TEAM_CACHE_KEY, cache);
  }

  function _cachedTeamAvatar(name, folder) {
    const cache = _teamCache();
    if (folder) return cache[folder + '::' + name] || '';
    if (cache[name]) return cache[name];
    if (name && typeof getUsername === 'function' && getUsername() === name) return localStorage.getItem('meldex-avatar') || '';
    return '';
  }

  function _avatarFallbackUrl(name) {
    const rawName = String(name || '').trim() || 'anonymous';
    let hash = 0;
    for (let index = 0; index < rawName.length; index += 1) {
      hash = ((hash << 5) - hash + rawName.charCodeAt(index)) | 0;
    }
    const hue = Math.abs(hash) % 360;
    const label = MeldexEscape.html(rawName.charAt(0).toUpperCase() || '?');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="hsl(${hue},38%,36%)"/><text x="32" y="40" text-anchor="middle" font-family="system-ui,Arial,sans-serif" font-size="28" font-weight="700" fill="#f4f4f5">${label}</text></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  async function _pwaProvider() {
    const storage = _storage();
    if (!storage || typeof storage.getProvider !== 'function') return null;
    const provider = storage.getProvider();
    await provider.restoreWorkspace();
    return provider;
  }

  async function _managementAdapter(provider, kind) {
    if (typeof provider?.getSystemStorageAdapter === 'function') {
      return provider.getSystemStorageAdapter();
    }
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!provider || !resolver?.resolveTypedAdapterForProvider) {
      throw new Error('管理データの保存先を安全に判定できません');
    }
    return resolver.resolveTypedAdapterForProvider(provider, kind);
  }

  async function _managementScopeIdentity(provider, kind) {
    const adapter = await _managementAdapter(provider, kind);
    const description = await adapter?.describe?.();
    const boundary = String(description?.boundary || '').trim();
    const managementRoot = String(description?.management_root || '').trim();
    const namespaceKind = String(description?.namespace_kind || '').trim();
    if (!boundary || !managementRoot || !namespaceKind) {
      throw new Error('管理データの保存先を一意に識別できません');
    }
    return JSON.stringify({
      boundary,
      management_root: managementRoot,
      namespace_kind: namespaceKind,
    });
  }

  async function _readManagementPayload(provider, kind, documentId, writeSession = null) {
    while (writeSession?._pendingWrite) await writeSession._pendingWrite;
    if (writeSession?._initialRead) return writeSession._initialRead;
    const reading = (async () => {
      const adapter = await _managementAdapter(provider, kind);
      let session = null;
      const description = writeSession && await adapter.describe?.();
      const account = description && !window.MeldexRuntimeAdapter?.isBrowserMode?.()
        && await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
      if (description && account?.account_id) {
        const scope = JSON.stringify([account.account_id, description.boundary, description.management_root, description.namespace_kind, kind, documentId]);
        if (writeSession.scope && (writeSession.scope !== scope || writeSession.provider !== provider)) {
          throw new Error('複製中に保存先またはアカウントが変わったため停止しました');
        }
        if (!writeSession.scope) Object.assign(writeSession, { scope, provider, adapter, expectedAccountId: account.account_id });
        session = writeSession;
      } else if (writeSession?.scope) throw new Error('複製中の保存先またはアカウントを確認できません');
      const record = session && Object.prototype.hasOwnProperty.call(session, 'record') ? session.record
        : await adapter.load(kind, documentId, session ? {
          expectedAccountId: session.expectedAccountId, prepareMoveJournal: session.prepareMoveJournal,
          priority: session.priority,
        } : undefined);
      if (session) {
        const current = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
        if (current?.account_id !== session.expectedAccountId) throw new Error('複製中にアカウントが変わったため停止しました');
        session.record = record;
      }
      return { adapter, record, payload: record?.payload || null };
    })();
    if (writeSession) writeSession._initialRead = reading;
    try { return await reading; }
    finally { if (writeSession?._initialRead === reading) delete writeSession._initialRead; }
  }

  const _managementPayloadWriteLocks = new Map();

  async function _writeManagementPayload(provider, kind, documentId, updater, retries = 5, writeSession = null) {
    // 同じ画面の並行更新・連続移動は同じ保存記録を順番に更新する。保存拒否でも次の更新を止めない。
    const lockKey = !writeSession ? `${kind}:${documentId}` : '';
    const previousDocWrite = lockKey ? _managementPayloadWriteLocks.get(lockKey) : null;
    let releaseDocWrite, pendingDocWrite;
    if (lockKey) {
      pendingDocWrite = new Promise(resolve => { releaseDocWrite = resolve; });
      _managementPayloadWriteLocks.set(lockKey, pendingDocWrite);
    }
    const previousWrite = writeSession?._pendingWrite;
    let releaseWrite, pendingWrite;
    if (writeSession) {
      pendingWrite = new Promise(resolve => { releaseWrite = resolve; });
      writeSession._pendingWrite = pendingWrite;
    }
    try {
      if (previousDocWrite) await previousDocWrite;
      if (previousWrite) await previousWrite;
      if (writeSession?._initialRead) await writeSession._initialRead;
      let adapter = await _managementAdapter(provider, kind);
      let session = null;
      if (writeSession) {
        const description = await adapter.describe?.();
        const account = !window.MeldexRuntimeAdapter?.isBrowserMode?.()
          && await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
        if (description && account?.account_id) {
          const scope = JSON.stringify([account.account_id, description.boundary, description.management_root, description.namespace_kind, kind, documentId]);
          if (writeSession.scope && (writeSession.scope !== scope || writeSession.provider !== provider)) {
            throw new Error('複製中に保存先またはアカウントが変わったため停止しました');
          }
          if (!writeSession.scope) Object.assign(writeSession, { scope, provider, adapter, expectedAccountId: account.account_id });
          adapter = writeSession.adapter;
          session = writeSession;
        } else if (writeSession.scope) throw new Error('複製中の保存先またはアカウントを確認できません');
      }
      let lastError = null;
      for (let attempt = 0; attempt < retries; attempt += 1) {
        const current = session && Object.prototype.hasOwnProperty.call(session, 'record') ? session.record
          : await adapter.load(kind, documentId, session ? { expectedAccountId: session.expectedAccountId, priority: session.priority } : undefined);
        const payload = current?.payload || null;
        const next = await updater(payload);
        if (next === payload) return current;
        try {
          const saved = await adapter.save(kind, documentId, next, {
            expectedRevision: current?.revision ?? null,
            baseRecord: current,
            priority: session?.priority,
            ...(session ? { expectedAccountId: session.expectedAccountId, reuseLoadedBaseWithExpectedAccount: true } : {}),
            // この保存の流れで「まだ無い」と確かめた記録は、保存直前に読み直さない（新規作成の競合は保存が検出する）
            ...(session && current == null && Object.prototype.hasOwnProperty.call(session, 'record') ? { baseRecordMissing: true } : {}),
          });
          if (session) session.record = saved;
          return saved;
        } catch (error) {
          if (session) delete session.record;
          lastError = error;
          if (error?.name !== 'SystemStorageConflictError' && error?.code !== 'system_storage_conflict') throw error;
        }
      }
      throw lastError;
    } finally {
      releaseWrite?.();
      if (writeSession && writeSession._pendingWrite === pendingWrite) delete writeSession._pendingWrite;
      releaseDocWrite?.();
      if (lockKey && _managementPayloadWriteLocks.get(lockKey) === pendingDocWrite) _managementPayloadWriteLocks.delete(lockKey);
    }
  }

  async function _pwaWorkspaceDescriptor() {
    const provider = await _pwaProvider();
    const info = provider ? await provider.getWorkspaceInfo() : { connected: false, name: '', path: '' };
    if (!info.connected) return { path: '', name: '' };
    const current = _runtime()?.getWorkspaceState?.() || {};
    const descriptor = {
      kind: _runtime()?.isBrowserMode?.() ? 'browser' : 'dropbox',
      name: info.name || current.name || '',
      path: info.path || current.path || '',
      access: current.access || (info.permission === 'readonly' ? 'viewer' : 'editor'),
    };
    // /vault とルート一覧が同じ保存先を返すたびに変更通知でロックの先読みを破棄しない。
    if (Object.keys(descriptor).some(key => descriptor[key] !== current[key])) {
      _runtime()?.setWorkspaceState?.({ ...current, ...descriptor });
    }
    return { path: info.path || '', name: info.name || '' };
  }

  async function _pwaRoots() {
    const workspace = await _pwaWorkspaceDescriptor();
    if (!workspace.name && !workspace.path) return [];
    const registry = window.MeldexSourceFolderRegistry;
    if (registry?.loadOutlinerRoots) {
      try {
        const roots = await registry.loadOutlinerRoots();
        if (Array.isArray(roots) && roots.length > 0) return roots;
      } catch {}
    }
    const stored = _safeReadJson(PWA_ROOTS_KEY, null);
    if (Array.isArray(stored) && stored.length > 0) return stored;
    return [{ path: '.', name: workspace.name || 'vault', visible: true }];
  }

  async function _setPwaRoots(roots) {
    // ワークスペース由来（origin: 'ws:...'）のエントリは、個人のアカウント台帳
    // （source-folders.v1.json）へ絶対に書き込んではならない。ここが全ての
    // PUT /outliner-roots 呼び出しの合流点なので、clean マッピングへ渡す前に除外する。
    const accountRoots = (Array.isArray(roots) ? roots : []).filter(
      (root) => !(typeof root?.origin === 'string' && root.origin.startsWith('ws:'))
    );
    const clean = accountRoots.map((root) => ({
      path: String(root?.path || '.'),
      id: root?.id || root?.sourceId || undefined,
      sourceId: root?.sourceId || root?.id || undefined,
      provider: root?.provider || undefined,
      dropboxPath: root?.dropboxPath || undefined,
      // namespaceKind省略時の巻き戻り防止（meldex_path_scope_fullwidth_plan_2026-07-31.md
      // 第2層タスク1対応）: ここは PUT /outliner-roots 呼び出しの合流点であり、
      // このフィールドを落とすと team_root で正しく登録済みのフォルダも、設定
      // ダイアログでの無関係な保存操作（改名・表示切替等）のたびに台帳へ
      // namespaceKind無し（=home扱い）で書き戻され続けてしまう。
      namespaceKind: root?.namespaceKind || undefined,
      name: String(root?.name || root?.path || '.'),
      visible: root?.visible !== false,
    }));
    const registry = window.MeldexSourceFolderRegistry;
    if (registry?.saveOutlinerRoots && (clean.length === 0 || clean.some((root) => root.provider === 'dropbox' || root.dropboxPath))) {
      await registry.saveOutlinerRoots(clean);
    }
    _safeWriteJson(PWA_ROOTS_KEY, clean);
    return { ok: true };
  }

  // デスクトップ版（配布物）と同じ「はじめから入っているフォルダ」の閲覧専用扱い。
  // Meldex.part01.part01.py の BUILTIN_LOCKED_HOME_FOLDERS と同じ内容を保つこと。
  // クラウド版はここが空のままだったため、マニュアルが編集可能な状態になり、
  // 起動直後に自動で開くクイックスタートが無編集のまま保存を試みて失敗し、
  // 未保存ドラフトと競合エラーが毎回出ていた。
  const BUILTIN_LOCKED_HOME_FOLDER_NAMES = ['マニュアル', 'サンプル'];

  function _builtinHomeLocks(homePath) {
    const base = _normalizeFolderPath(homePath);
    if (!base) return { locked_folders: [], locked_paths: [] };
    const folders = BUILTIN_LOCKED_HOME_FOLDER_NAMES.map(name => ({ name, path: _joinPath(base, name) }));
    return { locked_folders: folders, locked_paths: folders.map(item => item.path) };
  }

  async function _pwaHomeFolder() {
    const provider = await _pwaProvider();
    const stored = _safeReadJson(PWA_HOME_KEY, null);
    if (stored?.path) {
      // 保存済みの値には古い（空の）ロック一覧が残っていることがあるため、
      // ロックは常にその場で組み立て直す。
      const locks = _builtinHomeLocks(stored.path);
      try {
        if (provider) await provider.getDirectoryHandle(stored.path, false);
        return { ...stored, ...locks, exists: true };
      } catch {
        return { ...stored, ...locks, exists: false };
      }
    }
    try {
      if (provider) {
        await provider.getDirectoryHandle('MeldexHome', false);
        return { path: 'MeldexHome', name: 'MeldexHome', exists: true, ..._builtinHomeLocks('MeldexHome') };
      }
    } catch {}
    return { path: '', name: '', exists: false, locked_folders: [], locked_paths: [] };
  }

  async function _readTeamFile(folderPath) {
    const provider = await _pwaProvider();
    if (!provider || !await provider.ensureWorkspacePermission('read')) return { members: {} };
    const relativeFolder = _normalizeFolderPath(folderPath);
    const relativeFile = relativeFolder ? (relativeFolder + '/_Meldex_team.json') : '_Meldex_team.json';
    const entry = await _resolveEntryHandle(provider, relativeFile);
    if (!entry) return { members: {} };
    if (entry.kind !== 'file') throw new Error('_Meldex_team.json がファイルではありません');
    const team = await provider.readJson(relativeFile);
    if (!team || typeof team !== 'object' || Array.isArray(team)) throw new Error('_Meldex_team.json を読み込めません');
    if (!team.members || typeof team.members !== 'object' || Array.isArray(team.members)) throw new Error('_Meldex_team.json の members が不正です');
    return team;
  }

  function _toTeamPayload(team) {
    return Object.entries(team?.members || {}).map(([name, info]) => ({
      name,
      accountId: info?.accountId || '',
      has_avatar: !!info?.avatar,
      last_seen: info?.last_seen || '',
      role: info?.role || 'editor',
    }));
  }

  function _fnvFileId(path) {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(String(path || ''));
    let hash = 0xcbf29ce484222325n;
    for (const byte of bytes) {
      hash ^= BigInt(byte);
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return hash.toString(16).padStart(16, '0');
  }

  function _normalizeFolderLinks(raw) {
    return Array.isArray(raw) ? raw.map((link) => ({
      file_id: String(link?.file_id || ''),
      path: _normalizeFolderPath(link?.path || ''),
      name: String(link?.name || ''),
      folder_path: _normalizeFolderPath(link?.folder_path || ''),
      folder_id: String(link?.folder_id || ''),
      added_at: String(link?.added_at || ''),
    })).filter((link) => link.path && link.folder_path) : [];
  }

  function _validateManagedFolderLinks(raw) {
    if (!Array.isArray(raw)) throw new Error('フォルダリンク管理データの links が破損しています');
    const identities = new Set();
    return raw.map((link) => {
      if (!link || typeof link !== 'object' || Array.isArray(link)) {
        throw new Error('フォルダリンク管理データのリンク項目が破損しています');
      }
      for (const field of ['file_id', 'path', 'name', 'folder_path', 'folder_id', 'added_at']) {
        if (typeof link[field] !== 'string') throw new Error(`フォルダリンク管理データの ${field} が不正です`);
      }
      for (const field of ['provider_file_id', 'provider_folder_id']) {
        if (field in link && !/^id:[A-Za-z0-9_-]+$/.test(String(link[field] || ''))) {
          throw new Error(`フォルダリンク管理データの ${field} が不正です`);
        }
      }
      const fileId = link.file_id.trim();
      const path = _normalizeFolderPath(link.path);
      const folderPath = _normalizeFolderPath(link.folder_path);
      const folderId = link.folder_id.trim();
      if (!fileId || !path || !folderPath || path !== link.path || folderPath !== link.folder_path) {
        throw new Error('フォルダリンク管理データの必須識別情報が不正です');
      }
      const identity = `${fileId}\u0000${folderId || folderPath}`;
      if (identities.has(identity)) throw new Error('フォルダリンク管理データに重複したリンクがあります');
      identities.add(identity);
      return { ...link, file_id: fileId, folder_id: folderId };
    });
  }

  function _folderLinksStore() {
    return _normalizeFolderLinks(_safeReadJson(PWA_FOLDER_LINKS_KEY, []));
  }

  function _writeFolderLinksStore(links) {
    _safeWriteJson(PWA_FOLDER_LINKS_KEY, _normalizeFolderLinks(links));
  }

  function _normalizeFolderLinkRequests(raw) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new Error('フォルダリンクの再試行履歴が破損しています');
    const requestIds = new Set();
    return raw.map((record) => {
      const requestId = String(record?.request_id || '').trim();
      const operation = String(record?.operation || '').trim();
      const fingerprint = String(record?.fingerprint || '');
      const scopeId = String(record?.scope_id || '');
      const result = record?.result;
      if (!requestId || !['add', 'remove'].includes(operation) || !fingerprint || !scopeId
          || typeof record?.saved_at !== 'string' || requestIds.has(requestId)) {
        throw new Error('フォルダリンクの再試行履歴が破損しています');
      }
      requestIds.add(requestId);
      if (!result || typeof result !== 'object' || Array.isArray(result)
          || typeof result.ok !== 'boolean' || result.operation !== operation || result.request_id !== requestId
          || !Array.isArray(result.results)) throw new Error('フォルダリンクの保存結果が破損しています');
      const counts = { created: 0, removed: 0, unchanged: 0, failed: 0 };
      result.results.forEach((row) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)
            || typeof row.file_path !== 'string' || typeof row.file_id !== 'string'
            || typeof row.folder_path !== 'string' || typeof row.folder_id !== 'string'
            || !Object.hasOwn(counts, row.status)
            || (row.status === 'failed' && typeof row.error !== 'string')) {
          throw new Error('フォルダリンクの保存結果が破損しています');
        }
        counts[row.status] += 1;
      });
      for (const status of Object.keys(counts)) {
        if (result[`${status}_count`] !== counts[status]) throw new Error('フォルダリンクの保存結果件数が不正です');
      }
      if (result.ok !== (counts.failed === 0)) throw new Error('フォルダリンクの保存結果状態が不正です');
      return { request_id: requestId, operation, fingerprint, scope_id: scopeId, result, saved_at: record.saved_at };
    });
  }

  function _normalizeOutlinerOperations(raw, moveJournal = false) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new Error('ファイル操作の再試行履歴が破損しています');
    const ids = new Set();
    return raw.map(record => {
      const id = String(record?.operation_id || '').trim();
      const operation = String(record?.operation || '');
      const state = String(record?.state || '');
      const image = operation === 'created-cloud-image-identity';
      const states = image ? ['awaiting_proof', 'prepared', 'completed', 'failed'] : ['prepared', 'completed'];
      const validOperation = moveJournal ? operation === 'cloud-file-move'
        : ['duplicate', 'save-as', 'copy-batch', 'created-cloud-image-identity'].includes(operation);
      if (!id || ids.has(id) || !validOperation
          || !states.includes(state)
          || !/^[a-f0-9]{64}$/.test(String(record?.fingerprint || ''))
          || typeof record?.scope_id !== 'string' || !record.scope_id
          || !record?.intent || typeof record.intent !== 'object' || Array.isArray(record.intent)
          || typeof record.saved_at !== 'string') {
        throw new Error('ファイル操作の再試行履歴が破損しています');
      }
      if (image) {
        const intent = record.intent;
        const proof = state === 'prepared' || state === 'completed';
        if (intent.identity_kind !== 'asset'
            || typeof intent.source_locator !== 'string' || !intent.source_locator
            || !/^[a-f0-9]{32}$/.test(String(intent.portable_uid || ''))
            || !/^[a-f0-9]{64}$/.test(String(intent.expected_sha256 || ''))
            || !['awaiting_proof', 'proof_ready'].includes(intent.operation_state)
            || (proof && (intent.operation_state !== 'proof_ready'
              || typeof intent.provider_id !== 'string' || !intent.provider_id
              || typeof intent.provider_rev !== 'string' || !intent.provider_rev
              || intent.sha256 !== intent.expected_sha256))
            || (state === 'awaiting_proof' && intent.operation_state !== 'awaiting_proof')
            || (state === 'failed' && (typeof record.failure_reason !== 'string' || !record.failure_reason))) {
          throw new Error('Cloud画像の再試行履歴が破損しています');
        }
      }
      if (moveJournal) {
        const { source, destination, kind, provider_id: providerId, provider_rev: providerRev } = record.intent;
        if (!/^[a-f0-9]{32}$/.test(id) || typeof source !== 'string' || !source
            || typeof destination !== 'string' || !destination || destination === source
            || !['file', 'directory'].includes(kind) || !/^id:[A-Za-z0-9_-]+$/.test(String(providerId || ''))
            || typeof providerRev !== 'string' || (kind === 'file' && !providerRev)
            || (state === 'completed' && (record.result?.new_path !== destination || record.result?.provider_id !== providerId))) {
          throw new Error('Cloud移動の再試行履歴が破損しています');
        }
      }
      if (state === 'completed' && (!record.result || record.result.ok !== true
          || record.result.operation_id !== id
          || (image ? (record.result.path !== record.intent.source_locator
            || record.result.portable_uid !== record.intent.portable_uid
            || record.result.provider_id !== record.intent.provider_id
            || record.result.provider_rev !== record.intent.provider_rev)
            : typeof record.result.new_path !== 'string'))) {
        throw new Error('ファイル操作の保存結果が破損しています');
      }
      ids.add(id);
      return JSON.parse(JSON.stringify(record));
    });
  }

  async function _readFolderLinks(provider, { legacyOnly = false, remember = !legacyOnly } = {}) {
    const cloneLinks = list => list.map(link => (link && typeof link === 'object' ? { ...link } : link));
    const cache = _readFolderLinks._cache || (_readFolderLinks._cache = new WeakMap());
    const scopeKey = provider && typeof provider === 'object'
      ? `${provider._folderSnapshotGeneration ?? ''}\0${typeof provider.getVaultPath === 'function' ? (provider.getVaultPath() || '') : ''}`
      : '';
    const returned = bucket => {
      if (remember && bucket.persisted) _writeFolderLinksStore(bucket.links);
      return cloneLinks(bucket.links);
    };
    const key = legacyOnly ? 'legacy' : 'managed';
    if (provider && typeof provider === 'object') {
      const slot = cache.get(provider);
      if (slot && slot.scopeKey !== undefined && slot.scopeKey !== scopeKey) {
        cache.delete(provider);
      } else {
        const bucket = slot?.[key];
        if (bucket?.promise) {
          const ready = await bucket.promise;
          return cache.get(provider) === slot ? returned(ready) : cloneLinks(ready.links);
        }
        if (bucket && Date.now() - bucket.at < 300000) return returned(bucket);
      }
    }
    const load = (async () => {
      let persisted = null;
      let fromManagedStorage = false;
      if (provider) {
        if (!legacyOnly) {
          const kind = window.MeldexSystemStorage?.SystemStorageKind?.FOLDER_ASSOCIATIONS;
          if (!kind) throw new Error('フォルダ関連付けの管理データ契約が未初期化です');
          const managed = await _readManagementPayload(provider, kind, FOLDER_LINKS_DOCUMENT_ID);
          persisted = managed.payload;
          fromManagedStorage = persisted != null;
        }
        // 旧 _meldex/folder-links.json フォールバック通信は撤去（M-037/M-038段階2）。
        if (legacyOnly) persisted = [];
      }
      const raw = Array.isArray(persisted) ? persisted : persisted?.links;
      const hasPersisted = !legacyOnly && (fromManagedStorage || Array.isArray(raw));
      const links = hasPersisted
        ? (fromManagedStorage ? _validateManagedFolderLinks(raw) : _normalizeFolderLinks(raw))
        : _folderLinksStore();
      return { links, persisted: hasPersisted };
    })();
    if (provider && typeof provider === 'object') {
      const existingSlot = cache.get(provider);
      const slot = existingSlot && (existingSlot.scopeKey === undefined || existingSlot.scopeKey === scopeKey)
        ? existingSlot
        : { scopeKey };
      slot.scopeKey = scopeKey;
      const pendingEntry = { promise: load };
      slot[key] = pendingEntry;
      cache.set(provider, slot);
      try {
        const res = await load;
        if (cache.get(provider) === slot && slot[key] === pendingEntry) {
          slot[key] = { at: Date.now(), links: res.links, persisted: res.persisted };
          return returned(res);
        }
        return cloneLinks(res.links);
      } catch (err) {
        if (slot[key] === pendingEntry) delete slot[key];
        throw err;
      }
    }
    return returned(await load);
  }

  async function _readFolderLinksManaged(provider, documentId = FOLDER_LINKS_DOCUMENT_ID, writeSession = null) {
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.FOLDER_ASSOCIATIONS;
    if (!provider || !kind) throw new Error('フォルダ関連付けの管理データ契約が未初期化です');
    const managed = await _readManagementPayload(provider, kind, documentId, writeSession);
    const current = managed.payload;
    if (!current) return { links: [], requests: [], outliner_operations: [] };
    const currentRaw = Array.isArray(current) ? current : current?.links;
    return {
      links: _validateManagedFolderLinks(currentRaw),
      requests: _normalizeFolderLinkRequests(Array.isArray(current) ? null : current?.requests),
      outliner_operations: _normalizeOutlinerOperations(Array.isArray(current) ? null : current?.outliner_operations),
    };
  }

  async function _updateFolderLinksManaged(provider, updater, documentId = FOLDER_LINKS_DOCUMENT_ID, writeSession = null) {
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.FOLDER_ASSOCIATIONS;
    if (!kind) throw new Error('フォルダ関連付けの管理データ契約が未初期化です');
    const readCache = _readFolderLinks._cache || (_readFolderLinks._cache = new WeakMap());
    const scopeKey = provider && typeof provider === 'object'
      ? `${provider._folderSnapshotGeneration ?? ''}\0${typeof provider.getVaultPath === 'function' ? (provider.getVaultPath() || '') : ''}`
      : '';
    const prevSlot = readCache && provider && typeof provider === 'object' ? readCache.get(provider) : null;
    const preservedLegacyMissing = Boolean(prevSlot?.legacyMissing === true && prevSlot.scopeKey === scopeKey);
    if (readCache && provider && typeof provider === 'object') {
      if (preservedLegacyMissing) readCache.set(provider, { scopeKey, legacyMissing: true });
      else readCache.delete(provider);
    }
    let committed = null;
    let changed = false;
    await _writeManagementPayload(provider, kind, documentId, async (current) => {
      // 管理文書が未作成の時は空配列を起点にする（旧 _meldex/folder-links.json 読取フォールバック通信は行わない）。
      const currentRaw = current == null ? []
        : (Array.isArray(current) ? current : current?.links);
      const state = {
        links: _validateManagedFolderLinks(currentRaw),
        requests: _normalizeFolderLinkRequests(Array.isArray(current) ? null : current?.requests),
        outliner_operations: _normalizeOutlinerOperations(Array.isArray(current) ? null : current?.outliner_operations),
      };
      const updated = updater(state);
      changed = updated !== state;
      if (!changed) {
        committed = state;
        return current;
      }
      committed = {
        links: _validateManagedFolderLinks(updated?.links),
        requests: _normalizeFolderLinkRequests(updated?.requests),
        outliner_operations: _normalizeOutlinerOperations(updated?.outliner_operations),
        result: updated?.result,
      };
      return {
        ...(current && !Array.isArray(current) ? current : {}),
        version: 1,
        updated_at: new Date().toISOString(),
        links: committed.links,
        requests: committed.requests,
        outliner_operations: committed.outliner_operations,
      };
    }, 5, writeSession);
    const latestSlot = readCache && provider && typeof provider === 'object' ? readCache.get(provider) : null;
    const keepLegacyMissing = preservedLegacyMissing || Boolean(latestSlot?.legacyMissing === true && latestSlot.scopeKey === scopeKey);
    if (readCache && provider && typeof provider === 'object') readCache.delete(provider);
    if (documentId === FOLDER_LINKS_DOCUMENT_ID && committed) {
      if (changed) _writeFolderLinksStore(committed.links);
      if (readCache && provider && typeof provider === 'object') {
        readCache.set(provider, {
          scopeKey,
          ...(keepLegacyMissing ? { legacyMissing: true } : {}),
          managed: {
            at: Date.now(),
            links: committed.links.map(link => (link && typeof link === 'object' ? { ...link } : link)),
            persisted: true,
          },
        });
      }
    } else if (keepLegacyMissing && readCache && provider && typeof provider === 'object') {
      readCache.set(provider, { scopeKey, legacyMissing: true });
    }
    return committed;
  }

  async function _writeFolderLinks(provider, linksOrUpdater) {
    const applyLocalUpdate = (currentLinks) => _normalizeFolderLinks(
      typeof linksOrUpdater === 'function' ? linksOrUpdater(_normalizeFolderLinks(currentLinks)) : linksOrUpdater
    );
    if (!provider) {
      const normalized = applyLocalUpdate(_folderLinksStore());
      _writeFolderLinksStore(normalized);
      return normalized;
    }
    const committed = await _updateFolderLinksManaged(provider, (state) => ({
      ...state,
      links: typeof linksOrUpdater === 'function' ? linksOrUpdater(state.links.map(link => ({ ...link }))) : linksOrUpdater,
    }));
    return committed.links;
  }

  function assertCloudWriteAllowed(mode) {
    if ((mode || 'read') !== 'readwrite') return;
    const state = _runtime()?.getWorkspaceState?.() || {};
    const access = String(state.access || state.role || '').toLowerCase();
    if (access === 'viewer' || document.body?.dataset?.cloudReadonly === '1') {
      throw new Error('閲覧専用モードのため書き込めません');
    }
  }

  async function _requirePwaProvider(mode) {
    const provider = await _pwaProvider();
    if (!provider) throw new Error('保存先を利用できません');
    assertCloudWriteAllowed(mode || 'read');
    const granted = await provider.ensureWorkspacePermission(mode || 'read');
    if (!granted && (mode || 'read') === 'readwrite' && document.body?.dataset?.cloudQuotaBlocked === '1') {
      throw new Error('Dropbox 容量が95%を超えているため書き込みを停止しています。空き容量を確保してから再開してください');
    }
    if (!granted) throw new Error((mode || 'read') === 'readwrite' ? '閲覧専用モードのため書き込めません' : '保存先の読み取り権限がありません');
    return provider;
  }

  async function _workspaceHandle(provider) {
    const handle = provider ? await provider.restoreWorkspace() : null;
    if (!handle) throw new Error('保存先を利用できません');
    return handle;
  }

  async function _directoryHandle(provider, relativePath, create) {
    const normalized = _normalizeFolderPath(relativePath);
    if (!normalized) return _workspaceHandle(provider);
    return provider.getDirectoryHandle(normalized, { create: !!create });
  }

  async function _fileHandle(provider, relativePath, create) {
    const normalized = _normalizeFolderPath(relativePath);
    if (!normalized) throw new Error('ファイルパスが不正です');
    return provider.getFileHandle(normalized, { create: !!create });
  }

  async function _resolveEntryHandle(provider, relativePath, options) {
    const normalized = _normalizeFolderPath(relativePath);
    if (!normalized) return { kind: 'directory', handle: await _workspaceHandle(provider), path: '' };
    if (options?.preferFile) {
      if (typeof provider?.statPath === 'function') {
        const stat = await provider.statPath(normalized);
        if (!stat) return null;
        if (stat.kind === 'file') {
          return { kind: 'file', handle: await provider.getFileHandle(normalized, { create: false }), path: normalized };
        }
        return { kind: 'directory', handle: await provider.getDirectoryHandle(normalized, { create: false }), path: normalized };
      }
      try {
        return { kind: 'file', handle: await provider.getFileHandle(normalized, { create: false }), path: normalized };
      } catch {}
      try {
        return { kind: 'directory', handle: await provider.getDirectoryHandle(normalized, { create: false }), path: normalized };
      } catch {}
      return null;
    }
    try {
      return { kind: 'directory', handle: await provider.getDirectoryHandle(normalized, { create: false }), path: normalized };
    } catch {}
    try {
      return { kind: 'file', handle: await provider.getFileHandle(normalized, { create: false }), path: normalized };
    } catch {}
    return null;
  }

  function _resolveFileEntryHandle(provider, relativePath) {
    return _resolveEntryHandle(provider, relativePath, { preferFile: true });
  }

  async function _listDirectoryEntries(provider, relativePath, onFirstPage, listedHandle) {
    const dirHandle = listedHandle || await _directoryHandle(provider, relativePath, false);
    const toEntry = ([name, handle]) => ({ name, handle, path: handle?.path || '' });
    const entries = [];
    const options = {
      ...(listedHandle ? { skipMissingGuard: true } : {}),
      ...(typeof onFirstPage === 'function' ? {
        onFirstPage: (rows, isCurrent) => onFirstPage(rows.map(toEntry), isCurrent),
      } : {}),
    };
    for await (const row of dirHandle.entries(options)) {
      entries.push(toEntry(row));
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' }));
  }

  async function _readTextSafe(provider, relativePath, fallbackValue) {
    try {
      return await provider.readText(_normalizeFolderPath(relativePath));
    } catch {
      return fallbackValue == null ? '' : fallbackValue;
    }
  }

  async function _readJsonSafe(provider, relativePath, fallbackValue) {
    try {
      return await provider.readJson(_normalizeFolderPath(relativePath), fallbackValue);
    } catch {
      return fallbackValue;
    }
  }

  async function _fileStats(fileHandle) {
    const file = await fileHandle.getFile();
    return {
      size: Number(file.size || 0),
      created: file.lastModified ? new Date(file.lastModified).toISOString() : '',
      modified: file.lastModified ? new Date(file.lastModified).toISOString() : '',
      modifiedMs: Number(file.lastModified || 0),
      file,
    };
  }

  function _validateItemName(name, field) {
    const value = String(name || '').trim();
    if (!value) throw new Error(`${field || 'name'} は必須です`);
    if (value === '.' || value === '..' || value.includes('..') || value.includes('/') || value.includes('\\')) throw new Error(`不正な${field || 'name'}です`);
    if (/[<>:"|?*\x00-\x1f]/.test(value)) throw new Error(`不正な${field || 'name'}です`);
    return value;
  }

  async function _pathExists(provider, relativePath) {
    return !!(await _resolveEntryHandle(provider, relativePath));
  }

  // 取り込み（/upload-file）で、同名があれば「名前_1」「名前_2」…の空いている名前を返す。
  // フォルダの一覧（1回）から手元で名前を決め、決めた1つだけを確かめる。以前は元の名前の確認・
  // フォルダの確認・一覧・候補の確認と通信が5回続き、取り込みのたびに1〜2秒待たされていた（2026-12-03）。
  // ロックの確認と保存の両方が同じ名前を求めるので共通にする。
  async function _uploadDirNames(provider, targetDir, options) {
    const normalized = _normalizeFolderPath(targetDir);
    // 一覧だけで足りる保存先では、フォルダの有無の確認（通信1回）を挟まず直接一覧する
    const rows = normalized && typeof provider?.listEntries === 'function'
      ? await provider.listEntries(normalized, options)
      : await _listDirectoryEntries(provider, targetDir);
    return (Array.isArray(rows) ? rows : []).map(entry => String(entry?.name || '').toLowerCase());
  }

  async function _uniqueUploadName(provider, targetDir, fileName, reserved = null, options = null) {
    const split = _splitNameAndExt(fileName);
    const taken = new Set();
    let listed = false;
    try {
      const listingOptions = options?.createOnly && options.priority != null
        ? { skipMissingGuard: true, priority: options.priority } : undefined;
      for (const name of await _uploadDirNames(provider, targetDir, listingOptions)) taken.add(name);
      listed = true;
    } catch (error) {
      // フォルダがまだ無ければ、どの名前も空いている（確認は下の1回で行う）
      if (!/not_found|見つかりません|NotFound/i.test(String(error?.name || '') + String(error?.message || ''))) {
        console.warn('[upload-file] 同名確認の一覧を読めませんでした:', error);
      }
    }
    let candidate = fileName;
    let counter = 1;
    const DropboxProvider = _storage()?.DropboxStorageProvider;
    // Dropbox metadata answers for either kind of entry. The directory/file
    // handle lookup can re-list the parent to confirm each absent name.
    const exists = DropboxProvider && provider instanceof DropboxProvider
      ? async path => Boolean(await provider.getMetadata(path, { skipMissingGuard: true, priority: options?.priority }))
      : path => _pathExists(provider, path);
    for (let attempt = 0; attempt <= 12; attempt += 1) {
      const path = _joinPath(targetDir, candidate);
      const reservation = path.toLowerCase();
      if (!taken.has(candidate.toLowerCase()) && !reserved?.has(reservation)
          && ((options?.createOnly && listed) || !await exists(path)) && !reserved?.has(reservation)) {
        reserved?.add(reservation);
        return candidate;
      }
      taken.add(candidate.toLowerCase());
      // 一覧が古い・読めなかった時も問い合わせを数回で打ち切り、重ならない番号へ飛ばす。
      if (attempt === 4) counter = Date.now();
      while (taken.has(`${split.stem}_${counter}${split.ext}`.toLowerCase())) counter += 1;
      candidate = `${split.stem}_${counter}${split.ext}`;
    }
    throw new Error('同じ名前のファイルが多く、保存する名前を決められませんでした');
  }

  async function _uniqueName(provider, baseDirPath, name, ext) {
    const baseDir = _normalizeFolderPath(baseDirPath);
    const safeName = String(name || '');
    const suffix = String(ext || '');
    const firstPath = _joinPath(baseDir, safeName + suffix);
    if (!await _pathExists(provider, firstPath)) return safeName;
    for (let index = 2; index < 10000; index += 1) {
      const candidate = `${safeName} ${index}`;
      if (!await _pathExists(provider, _joinPath(baseDir, candidate + suffix))) return candidate;
    }
    return `${safeName}_${Date.now()}`;
  }

  async function _moveConflictName(provider, destFolder, entryName, isFile) {
    const split = _splitNameAndExt(entryName);
    const baseName = isFile ? split.stem : entryName;
    const ext = isFile ? split.ext : '';
    let candidate = _joinPath(destFolder, isFile ? (baseName + ext) : baseName);
    if (!await _pathExists(provider, candidate)) return { path: candidate, name: isFile ? baseName : baseName };
    for (let index = 1; index < 10000; index += 1) {
      const nextBase = `${baseName}_${String(index).padStart(4, '0')}`;
      candidate = _joinPath(destFolder, nextBase + ext);
      if (!await _pathExists(provider, candidate)) return { path: candidate, name: nextBase };
    }
    const fallback = `${baseName}_${Date.now()}`;
    return { path: _joinPath(destFolder, fallback + ext), name: fallback };
  }

  async function _writeBytes(provider, relativePath, bytes) {
    const fileHandle = await _fileHandle(provider, relativePath, true);
    const writable = await fileHandle.createWritable();
    await writable.write(bytes);
    return writable.close();
  }

  function _base64ToBytes(base64Text) {
    const decoded = atob(base64Text);
    return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
  }

  function _decodeUploadData(dataValue) {
    const raw = String(dataValue || '');
    const match = /^data:[^;]+;base64,([\s\S]+)$/i.exec(raw);
    if (match) return _base64ToBytes(match[1]);
    return new TextEncoder().encode(raw);
  }

  async function _copyEntryHandle(sourceHandle, targetDirHandle, targetName) {
    if (sourceHandle.kind === 'file') {
      const sourceFile = await sourceHandle.getFile();
      const targetFile = await targetDirHandle.getFileHandle(targetName, { create: true });
      const writable = await targetFile.createWritable();
      await writable.write(await sourceFile.arrayBuffer());
      await writable.close();
      return;
    }
    const childDir = await targetDirHandle.getDirectoryHandle(targetName, { create: true });
    for await (const [childName, childHandle] of sourceHandle.entries()) {
      await _copyEntryHandle(childHandle, childDir, childName);
    }
  }

  async function _removeEntry(provider, relativePath) {
    const normalized = _normalizeFolderPath(relativePath);
    if (!normalized) throw new Error('Dropbox 共有フォルダルートは削除できません');
    const parentPath = _dirname(normalized);
    const entryName = _basename(normalized);
    const parentHandle = await _directoryHandle(provider, parentPath, false);
    await parentHandle.removeEntry(entryName, { recursive: true });
  }

  async function _moveEntry(provider, oldPath, newPath, { returnReceipt = false, createParent = true, preparedSource = null } = {}) {
    const receipt = await provider.movePath(oldPath, newPath, { createParent, preparedSource });
    if (returnReceipt) return receipt;
    if (receipt?.metadata?.['.tag'] === 'folder') return 'directory';
    if (receipt?.metadata?.['.tag'] === 'file') return 'file';
    const moved = await _resolveEntryHandle(provider, newPath);
    return moved?.kind || 'file';
  }

  const FOLDER_METADATA_FILES = ['_meldex_sheet.json', '_meldex_calendar.json', '_meldex_folder.json'];

  function _findFolderMetadataEntry(fileEntries) {
    if (!Array.isArray(fileEntries)) return null;
    for (const target of FOLDER_METADATA_FILES) {
      const found = fileEntries.find(entry => String(entry?.name || '').toLowerCase() === target);
      if (found) return found;
    }
    return null;
  }

  async function _classifyDirectoryType(provider, relativePath, options) {
    options?.signal?.throwIfAborted();
    const normalized = _normalizeFolderPath(relativePath);
    const entries = options?.entries || await _listDirectoryEntries(provider, normalized);
    options?.signal?.throwIfAborted();
    const fileEntries = entries.filter(entry => entry.handle?.kind === 'file');
    const calendarSchema = fileEntries.find(entry => String(entry.name || '').toLowerCase() === '_meldex_calendar.json');
    const sheetSchema = fileEntries.find(entry => String(entry.name || '').toLowerCase() === '_meldex_sheet.json');
    const folderSettings = fileEntries.find(entry => String(entry.name || '').toLowerCase() === '_meldex_folder.json');
    const store = fileEntries.find(entry => entry.name === '_meldex_sheet.cloud.json' || entry.name === '_meldex_sheet.cloud.manifest.json');
    const schemaEntry = sheetSchema || calendarSchema || folderSettings || null;
    if (calendarSchema) {
      const cached = typeof _peekDocBrowseMetaForEntry === 'function' ? _peekDocBrowseMetaForEntry(calendarSchema.handle, calendarSchema.name) : null;
      const result = _phase1SurfaceType('calendar', 'directory');
      if (typeof _rememberFolderBrowseMetaFromClassification === 'function') {
        _rememberFolderBrowseMetaFromClassification(provider, normalized, result, calendarSchema, cached);
      }
      return result;
    }
    if (sheetSchema || store) {
      const cached = sheetSchema && typeof _peekDocBrowseMetaForEntry === 'function' ? _peekDocBrowseMetaForEntry(sheetSchema.handle, sheetSchema.name) : null;
      const result = _phase1SurfaceType('database', 'directory');
      if (typeof _rememberFolderBrowseMetaFromClassification === 'function') {
        _rememberFolderBrowseMetaFromClassification(provider, normalized, result, sheetSchema || null, cached);
      }
      return result;
    }
    if (folderSettings) {
      const cached = typeof _peekDocBrowseMetaForEntry === 'function' ? _peekDocBrowseMetaForEntry(folderSettings.handle, folderSettings.name) : null;
      if (typeof _rememberFolderBrowseMetaFromClassification === 'function') {
        _rememberFolderBrowseMetaFromClassification(provider, normalized, 'folder', folderSettings, cached);
      }
      return 'folder';
    }
    const markdown = fileEntries.filter(entry => entry.name.endsWith('.md')
      && !entry.name.startsWith('.') && !entry.name.startsWith('_'));
    if (!markdown.length) {
      if (typeof _rememberFolderBrowseMetaFromClassification === 'function') {
        _rememberFolderBrowseMetaFromClassification(provider, normalized, 'folder', null, null);
      }
      return 'folder';
    }
    const relevant = [schemaEntry, store, ...markdown].filter(Boolean);
    const canCache = Boolean(provider && (provider._dropboxLocation || provider.kind)
      && relevant.length <= 256 && relevant.every(entry => entry.handle?.revision));
    let cacheKey = '';
    let signature = '';
    const cache = _classifyDirectoryType._cache || (_classifyDirectoryType._cache = new Map());
    if (canCache) {
      let loc = normalized;
      try { loc = JSON.stringify(provider._dropboxLocation ? provider._dropboxLocation(normalized) : [provider.kind, normalized]); } catch {}
      cacheKey = `${provider._mediaScope || provider.getVaultPath?.() || ''}\0${loc}`;
      signature = relevant.map(entry => `${entry.name}\0${entry.handle.revision}\0${entry.handle.providerId || ''}`).join('\n');
      const remembered = cache.get(cacheKey);
      if (remembered && remembered.signature === signature) return remembered.result;
    }
    let readFailed = false;
    const missing = Symbol('classification-read-failed');
    const readEntryText = options?.readEntryText || ((entry, fallback) =>
      typeof _readBrowseText === 'function'
        ? _readBrowseText(provider, _joinPath(normalized, entry.name), entry.handle, fallback)
        : _readTextSafe(provider, _joinPath(normalized, entry.name), fallback));
    const readType = async entry => {
      if (!options?.readEntryText && typeof _peekDocBrowseMetaForEntry === 'function') {
        const cachedDoc = _peekDocBrowseMetaForEntry(entry.handle, entry.name);
        if (cachedDoc) return cachedDoc.frontmatterType || '';
      }
      const content = await readEntryText(entry, missing);
      if (content !== missing) {
        if (typeof _rememberDocBrowseMetaFromText === 'function' && entry.handle?.providerId && entry.handle?.revision) {
          _rememberDocBrowseMetaFromText(_joinPath(normalized, entry.name), entry.handle, content);
        }
        return _extractFrontmatterType(content) || '';
      }
      readFailed = true;
      return '';
    };
    const remember = result => {
      if (canCache && cacheKey && !readFailed) {
        cache.delete(cacheKey);
        cache.set(cacheKey, { signature, result });
        if (cache.size > 4096) cache.delete(cache.keys().next().value);
      }
      if (!readFailed && typeof _rememberFolderBrowseMetaFromClassification === 'function') {
        _rememberFolderBrowseMetaFromClassification(provider, normalized, result, null, null);
      }
      return result;
    };
    for (let offset = 0; offset < markdown.length; offset += 6) {
      options?.signal?.throwIfAborted();
      const types = await Promise.all(markdown.slice(offset, offset + 6).map(readType));
      options?.signal?.throwIfAborted();
      if (types.includes('settings-entry')) return remember(_phase1SurfaceType('database', 'directory'));
      if (types.includes('calendar-event')) return remember(_phase1SurfaceType('calendar', 'directory'));
    }
    return remember('folder');
  }

  async function _classifyFileType(provider, relativePath, options) {
    const safeOptions = options || {};
    const name = _basename(relativePath);
    const ext = _splitNameAndExt(name).ext.toLowerCase();
    const packageType = window.MeldexDocumentPackage?.browseTypeForPath(relativePath);
    if (packageType) return packageType;
    if (ext === '.mel-form') return 'form-app';
    // Same as Desktop (meldex_api_file_content): a map file is a map, not an unknown file.
    if (ext === '.mel-map') return 'map';
    if (ext === '.mel-board') return _phase1SurfaceType('board', 'file');
    if (ext === '.mel-sheet') return _phase1SurfaceType('database', 'file');
    if (ext === '.mel-scenario') return 'scriptnote';
    if (ext === '.mel-chat') return _phase1SurfaceType('chat', 'file');
    if (ext === '.md') return 'page';
    if (IMAGE_EXTS.has(ext)) return 'image';
    if (VIDEO_EXTS.has(ext)) return 'video';
    if (AUDIO_EXTS.has(ext)) return 'audio';
    if (ext === '.html' || ext === '.htm') return 'html';
    if (ext === '.csv') return 'csv';
    if (safeOptions.allFiles) return ALL_FILE_EXT_TYPES[ext] || 'unknown';
    return '';
  }

  function _applyDropboxBrowseAccessMeta(targetItem, provider, relativePath, handle) {
    if (!targetItem) return targetItem;
    const normalized = _normalizeFolderPath(relativePath);
    const cachedMeta = provider?._metaCache instanceof Map ? provider._metaCache.get(normalized) : null;
    const hasDropboxContext = Boolean(
      (handle && ('read_only' in handle || 'file_lock_info' in handle))
      || cachedMeta
      || _runtime()?.isDropboxMode?.()
    );
    if (!hasDropboxContext) return targetItem;
    const lockFromGlobal = typeof window.getItemDropboxLockInfo === 'function'
      ? window.getItemDropboxLockInfo(normalized, provider)
      : null;
    const rawLock = handle?.file_lock_info !== undefined
      ? handle.file_lock_info
      : (cachedMeta?.file_lock_info || lockFromGlobal || null);
    let lockInfo = null;
    if (rawLock && typeof rawLock === 'object') {
      lockInfo = { ...rawLock };
      if (rawLock === lockFromGlobal) {
        delete lockInfo.dropbox_locked;
        delete lockInfo.dropbox_lockholder;
      }
    }
    targetItem.read_only = Boolean(
      handle?.read_only
      || cachedMeta?.sharing_info?.read_only
      || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(normalized, provider))
    );
    targetItem.file_lock_info = lockInfo;
    targetItem.dropbox_locked = Boolean(
      handle?.dropbox_locked
      || (lockInfo?.is_locked && lockInfo?.is_lockholder === false)
    );
    targetItem.dropbox_lockholder = String(
      handle?.dropbox_lockholder
      || lockInfo?.lockholder_name
      || ''
    );
    return targetItem;
  }

  // M-036: Dropbox の表示用タイトル・個別アイコン・ファイル/フォルダ種別の永続キャッシュ（メモリ + IndexedDB）。
  // ファイルは providerId + revision をキーとするため、rev が同じ間はページ再読込後も通信0回で復元できる。
  // フォルダはそれ自身を開いた時やシート走査・保存操作で判明した種別・タイトル・アイコンを記憶し、
  // 親フォルダ /browse 時の子フォルダ覗き見（list_folder / <folder>.md ダウンロード）を0回にする。
  const BROWSE_META_DB_NAME = 'meldex-cloud-browse-meta-v1';
  const BROWSE_DOC_STORE = 'doc_meta';
  const BROWSE_FOLDER_STORE = 'folder_meta';
  const BROWSE_DOC_META_LIMIT = 16384;
  const BROWSE_FOLDER_META_LIMIT = 4096;
  const BROWSE_READ_FAILED = Symbol('browse-read-failed');
  const _docBrowseMetaMem = new Map();
  const _folderBrowseMetaByPath = new Map();
  const _folderBrowseMetaById = new Map();
  const _pendingDocMetaWrites = new Map();
  const _pendingFolderMetaWrites = new Map();
  const _pendingFolderMetaDeletes = new Set();
  let _browseMetaDbPromise = null;
  let _browseMetaFlushScheduled = false;
  let _browseMetaLastAccountId = '';

  function _openBrowseMetaDb() {
    if (!globalThis.indexedDB) return Promise.resolve(null);
    if (!_browseMetaDbPromise) {
      _browseMetaDbPromise = new Promise(resolve => {
        try {
          const request = indexedDB.open(BROWSE_META_DB_NAME, 1);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(BROWSE_DOC_STORE)) {
              db.createObjectStore(BROWSE_DOC_STORE, { keyPath: 'key' }).createIndex('touched', 'touched');
            }
            if (!db.objectStoreNames.contains(BROWSE_FOLDER_STORE)) {
              db.createObjectStore(BROWSE_FOLDER_STORE, { keyPath: 'key' }).createIndex('touched', 'touched');
            }
          };
          request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { db.close(); _browseMetaDbPromise = null; };
            resolve(db);
          };
          request.onerror = request.onblocked = () => resolve(null);
        } catch {
          resolve(null);
        }
      }).catch(() => null);
    }
    return _browseMetaDbPromise;
  }

  function _clearAllBrowseMetaCaches(clearPersistent = false) {
    _docBrowseMetaMem.clear();
    _folderBrowseMetaByPath.clear();
    _folderBrowseMetaById.clear();
    _pendingDocMetaWrites.clear();
    _pendingFolderMetaWrites.clear();
    _pendingFolderMetaDeletes.clear();
    if (!clearPersistent || !globalThis.indexedDB) return;
    void _openBrowseMetaDb().then(db => {
      if (!db) return;
      try {
        const tx = db.transaction([BROWSE_DOC_STORE, BROWSE_FOLDER_STORE], 'readwrite');
        tx.objectStore(BROWSE_DOC_STORE).clear();
        tx.objectStore(BROWSE_FOLDER_STORE).clear();
      } catch {}
    });
  }

  window.addEventListener?.('meldex:dropbox-auth-session-changed', event => {
    const nextAccount = String(event?.detail?.accountId || '');
    if (event?.detail?.connected && _browseMetaLastAccountId && nextAccount === _browseMetaLastAccountId) return;
    const accountChanged = !event?.detail?.connected || (!!_browseMetaLastAccountId && nextAccount !== _browseMetaLastAccountId);
    _browseMetaLastAccountId = event?.detail?.connected ? nextAccount : '';
    _clearAllBrowseMetaCaches(accountChanged);
  });

  function _browseDocExtKey(name) {
    const lower = String(name || '').toLowerCase();
    if (FOLDER_METADATA_FILES.includes(lower)) return lower;
    return _splitNameAndExt(name).ext.toLowerCase();
  }

  function _browseDocNeedsContentRead(name) {
    const ext = _browseDocExtKey(name);
    return ext === '.md'
      || ext === '.mel-board' || ext === '.mel-sheet' || ext === '.mel-scenario'
      || ext === '.mel-form' || ext === '.mel-map' || ext === '.mel-chat'
      || FOLDER_METADATA_FILES.includes(ext);
  }

  function _optimisticBrowseDocType(name, allFiles) {
    const packageType = window.MeldexDocumentPackage?.browseTypeForPath(name);
    if (packageType) return packageType;
    const ext = _browseDocExtKey(name);
    if (ext === '.mel-form') return 'form-app';
    if (ext === '.mel-map') return 'map';
    if (ext === '.mel-board') return _phase1SurfaceType('board', 'file');
    if (ext === '.mel-sheet') return _phase1SurfaceType('database', 'file');
    if (ext === '.mel-scenario') return 'scriptnote';
    if (ext === '.mel-chat') return _phase1SurfaceType('chat', 'file');
    if (ext === '.md') return 'page';
    if (allFiles && ext) return ALL_FILE_EXT_TYPES[ext] || 'unknown';
    return '';
  }

  function _docBrowseMetaKey(providerId, revision) {
    const id = String(providerId || '').trim();
    const rev = String(revision || '').trim();
    return id && rev ? `${id}\0${rev}` : '';
  }

  function _currentBrowseMetaReadersMask() {
    const hasTitle = Boolean(window.GBPathUtils?.displayTitle?.read);
    const hasIcon = hasTitle && Boolean(window.MeldexFileIcons?.readFields);
    return (hasTitle ? 1 : 0) | (hasIcon ? 2 : 0);
  }

  function _docBrowseMetaUsable(record, extKey) {
    if (!record || typeof record !== 'object' || record.extKey !== extKey) return false;
    const needed = _currentBrowseMetaReadersMask();
    return (Number(record.readers || 0) & needed) === needed;
  }

  function _putDocBrowseMetaMem(key, record) {
    if (!key || !record) return;
    _docBrowseMetaMem.delete(key);
    _docBrowseMetaMem.set(key, record);
    while (_docBrowseMetaMem.size > BROWSE_DOC_META_LIMIT) {
      _docBrowseMetaMem.delete(_docBrowseMetaMem.keys().next().value);
    }
  }

  function _extractDocBrowseMetaFromText(relativePath, text) {
    const name = _basename(relativePath);
    const extKey = _browseDocExtKey(name);
    const raw = String(text ?? '');
    if (FOLDER_METADATA_FILES.includes(extKey)) {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      const folderSchemaType = extKey === '_meldex_calendar.json'
        ? 'calendar-db'
        : extKey === '_meldex_sheet.json'
          ? 'settings-db'
          : 'folder';
      const fileType = folderSchemaType === 'calendar-db'
        ? _phase1SurfaceType('calendar', 'directory')
        : folderSchemaType === 'settings-db'
          ? _phase1SurfaceType('database', 'directory')
          : 'folder';
      const title = typeof parsed?.display_title === 'string' ? parsed.display_title : '';
      const displayIcon = folderSchemaType === 'folder'
        ? ''
        : (typeof parsed?.display_icon === 'string' ? parsed.display_icon : '');
      return {
        extKey,
        fileType,
        frontmatterType: String(parsed?.type || folderSchemaType),
        hasPropertyTypes: Boolean(parsed && typeof parsed === 'object' && parsed.property_types),
        title,
        displayIcon,
        metadataOnly: false,
        readers: _currentBrowseMetaReadersMask(),
        touched: Date.now(),
      };
    }
    const fmBlock = (extKey === '.md' || extKey === '.mel-board') ? _extractFrontmatter(raw) : '';
    const frontmatterType = fmBlock ? _extractFrontmatterType(raw) : '';
    const hasPropertyTypes = extKey === '.md' && !!fmBlock && /^\s*property_types\s*:/m.test(fmBlock);
    let fileType = '';
    if (extKey === '.mel-form') fileType = 'form-app';
    else if (extKey === '.mel-map') fileType = 'map';
    else if (extKey === '.mel-board') fileType = _phase1SurfaceType('board', 'file');
    else if (extKey === '.mel-sheet') fileType = _phase1SurfaceType('database', 'file');
    else if (extKey === '.mel-scenario') fileType = 'scriptnote';
    else if (extKey === '.mel-chat') fileType = _phase1SurfaceType('chat', 'file');
    else if (extKey === '.md') fileType = 'page';
    const readers = _currentBrowseMetaReadersMask();
    let title = '';
    let displayIcon = '';
    let metadataOnly = false;
    if (['page', 'board', 'database', 'scenario', 'scriptnote', 'calendar', 'form-app', 'map', 'chat'].includes(fileType)
        && (readers & 1)) {
      try {
        title = window.GBPathUtils.displayTitle.read(raw, relativePath) || '';
        if (readers & 2) {
          const fields = window.MeldexFileIcons.readFields(raw, relativePath);
          metadataOnly = fields?.file_icon_metadata_only === true;
          displayIcon = fields?.display_icon || '';
        }
      } catch {}
    }
    return {
      extKey,
      fileType,
      frontmatterType,
      hasPropertyTypes,
      title,
      displayIcon,
      metadataOnly,
      readers,
      touched: Date.now(),
    };
  }

  function _scheduleBrowseMetaFlush() {
    if (_browseMetaFlushScheduled || !globalThis.indexedDB) return;
    if (!_pendingDocMetaWrites.size && !_pendingFolderMetaWrites.size && !_pendingFolderMetaDeletes.size) return;
    _browseMetaFlushScheduled = true;
    queueMicrotask(() => {
      _browseMetaFlushScheduled = false;
      void _flushBrowseMetaWrites();
    });
  }

  async function _flushBrowseMetaWrites() {
    if (!_pendingDocMetaWrites.size && !_pendingFolderMetaWrites.size && !_pendingFolderMetaDeletes.size) return;
    const docWrites = [..._pendingDocMetaWrites.values()];
    const folderWrites = [..._pendingFolderMetaWrites.values()];
    const folderDeletes = [..._pendingFolderMetaDeletes.values()];
    _pendingDocMetaWrites.clear();
    _pendingFolderMetaWrites.clear();
    _pendingFolderMetaDeletes.clear();
    if (!globalThis.indexedDB) return;
    const db = await _openBrowseMetaDb();
    if (!db) return;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction([BROWSE_DOC_STORE, BROWSE_FOLDER_STORE], 'readwrite');
        const docStore = tx.objectStore(BROWSE_DOC_STORE);
        const folderStore = tx.objectStore(BROWSE_FOLDER_STORE);
        for (const row of docWrites) docStore.put(row);
        for (const key of folderDeletes) folderStore.delete(key);
        for (const row of folderWrites) folderStore.put(row);
        if (docWrites.length) {
          const countReq = docStore.count();
          countReq.onsuccess = () => {
            let excess = countReq.result - BROWSE_DOC_META_LIMIT;
            if (excess <= 0) return;
            const cur = docStore.index('touched').openKeyCursor();
            cur.onsuccess = () => {
              const row = cur.result;
              if (!row || excess <= 0) return;
              docStore.delete(row.primaryKey);
              excess -= 1;
              row.continue();
            };
          };
        }
        if (folderWrites.length) {
          const countReq = folderStore.count();
          countReq.onsuccess = () => {
            let excess = countReq.result - BROWSE_FOLDER_META_LIMIT * 2;
            if (excess <= 0) return;
            const cur = folderStore.index('touched').openKeyCursor();
            cur.onsuccess = () => {
              const row = cur.result;
              if (!row || excess <= 0) return;
              folderStore.delete(row.primaryKey);
              excess -= 1;
              row.continue();
            };
          };
        }
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error);
      });
    } catch {}
  }

  function _rememberDocBrowseMeta(providerId, revision, extracted) {
    const key = _docBrowseMetaKey(providerId, revision);
    if (!key || !extracted) return null;
    const record = { ...extracted, key, touched: Date.now() };
    _putDocBrowseMetaMem(key, record);
    if (globalThis.indexedDB) {
      _pendingDocMetaWrites.set(key, record);
      _scheduleBrowseMetaFlush();
    }
    return record;
  }

  function _rememberDocBrowseMetaFromText(relativePath, handleOrMeta, text) {
    const providerId = handleOrMeta?.providerId || handleOrMeta?.id || '';
    const revision = handleOrMeta?.revision || handleOrMeta?.rev || '';
    if (!providerId || !revision || !_browseDocNeedsContentRead(_basename(relativePath))) return null;
    return _rememberDocBrowseMeta(providerId, revision, _extractDocBrowseMetaFromText(relativePath, text));
  }

  function _peekDocBrowseMetaForEntry(handleOrMeta, fileName) {
    const providerId = handleOrMeta?.providerId || handleOrMeta?.id || '';
    const revision = handleOrMeta?.revision || handleOrMeta?.rev || '';
    const key = _docBrowseMetaKey(providerId, revision);
    if (!key) return null;
    const extKey = _browseDocExtKey(fileName);
    const mem = _docBrowseMetaMem.get(key);
    return _docBrowseMetaUsable(mem, extKey) ? mem : null;
  }

  async function _getDocBrowseMeta(providerId, revision, extKey, { memoryOnly = false } = {}) {
    const key = _docBrowseMetaKey(providerId, revision);
    if (!key) return null;
    const mem = _docBrowseMetaMem.get(key);
    if (_docBrowseMetaUsable(mem, extKey)) {
      _putDocBrowseMetaMem(key, mem);
      return mem;
    }
    if (memoryOnly || !globalThis.indexedDB) return null;
    const db = await _openBrowseMetaDb();
    if (!db) return null;
    try {
      const loaded = await new Promise(resolve => {
        const tx = db.transaction(BROWSE_DOC_STORE, 'readonly');
        const req = tx.objectStore(BROWSE_DOC_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
      if (_docBrowseMetaUsable(loaded, extKey)) {
        _putDocBrowseMetaMem(key, loaded);
        return loaded;
      }
    } catch {}
    return null;
  }

  function _folderBrowseMetaPathKey(provider, relativePath) {
    const normalized = _normalizeFolderPath(relativePath);
    if (!normalized) return '';
    if (typeof provider?._dropboxLocation === 'function') {
      try {
        const loc = provider._dropboxLocation(normalized);
        if (loc?.path) {
          return `p:${loc.namespaceKind || 'home'}:${String(loc.path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}`;
        }
      } catch {}
    }
    return '';
  }

  function _folderBrowseMetaIdKey(providerId) {
    const id = String(providerId || '').trim();
    return /^id:[A-Za-z0-9_-]+$/.test(id) ? `i:${id}` : '';
  }

  function _putFolderBrowseMetaMem(map, key, record) {
    if (!key || !record) return;
    map.delete(key);
    map.set(key, record);
    while (map.size > BROWSE_FOLDER_META_LIMIT) {
      map.delete(map.keys().next().value);
    }
  }

  function _lookupCachedFolderBrowseMeta(provider, relativePath, handle) {
    const normalized = _normalizeFolderPath(relativePath);
    if (!normalized) return null;
    const folderName = _basename(normalized);
    const handleId = String(handle?.providerId || provider?.knownIdForPath?.(normalized) || provider?._metaCache?.get?.(normalized)?.id || '');
    const pathKey = _folderBrowseMetaPathKey(provider, normalized);
    if (pathKey) {
      const byPath = _folderBrowseMetaByPath.get(pathKey);
      if (byPath) {
        if (byPath.providerId && handleId && byPath.providerId !== handleId) {
          _folderBrowseMetaByPath.delete(pathKey);
          _pendingFolderMetaDeletes.add(pathKey);
        } else {
          _putFolderBrowseMetaMem(_folderBrowseMetaByPath, pathKey, byPath);
          return byPath;
        }
      }
    }
    const idKey = _folderBrowseMetaIdKey(handleId);
    if (idKey) {
      const byId = _folderBrowseMetaById.get(idKey);
      if (byId) {
        _putFolderBrowseMetaMem(_folderBrowseMetaById, idKey, byId);
        return byId.folderName === folderName
          ? byId
          : { ...byId, folderName, title: byId.title || '' };
      }
    }
    return null;
  }

  async function _getFolderBrowseMeta(provider, relativePath, handle, { memoryOnly = false } = {}) {
    const mem = _lookupCachedFolderBrowseMeta(provider, relativePath, handle);
    if (mem || memoryOnly || !globalThis.indexedDB) return mem;
    const normalized = _normalizeFolderPath(relativePath);
    const handleId = String(handle?.providerId || provider?.knownIdForPath?.(normalized) || provider?._metaCache?.get?.(normalized)?.id || '');
    const pathKey = _folderBrowseMetaPathKey(provider, normalized);
    const idKey = _folderBrowseMetaIdKey(handleId);
    if (!pathKey && !idKey) return null;
    const db = await _openBrowseMetaDb();
    if (!db) return null;
    try {
      await new Promise(resolve => {
        const tx = db.transaction(BROWSE_FOLDER_STORE, 'readonly');
        const store = tx.objectStore(BROWSE_FOLDER_STORE);
        if (pathKey) {
          const req = store.get(pathKey);
          req.onsuccess = () => { if (req.result) _putFolderBrowseMetaMem(_folderBrowseMetaByPath, pathKey, req.result); };
        }
        if (idKey) {
          const req = store.get(idKey);
          req.onsuccess = () => { if (req.result) _putFolderBrowseMetaMem(_folderBrowseMetaById, idKey, req.result); };
        }
        tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      });
    } catch {}
    return _lookupCachedFolderBrowseMeta(provider, relativePath, handle);
  }

  function _rememberFolderBrowseMeta(provider, relativePath, providerId, info) {
    const normalized = _normalizeFolderPath(relativePath);
    if (!normalized || !info || typeof provider?._dropboxLocation !== 'function') return null;
    const folderName = _basename(normalized);
    const resolvedId = String(providerId || provider?.knownIdForPath?.(normalized) || provider?._metaCache?.get?.(normalized)?.id || '');
    const pathKey = _folderBrowseMetaPathKey(provider, normalized);
    const idKey = _folderBrowseMetaIdKey(resolvedId);
    if (!pathKey && !idKey) return null;
    const existing = _lookupCachedFolderBrowseMeta(provider, normalized, resolvedId ? { providerId: resolvedId } : null);
    const folderType = String(info.folderType || existing?.folderType || 'folder');
    const title = info.partialTypeOnly ? String(existing?.title || '') : String(info.title || '');
    const rawIcon = info.partialTypeOnly ? String(existing?.displayIcon || '') : String(info.displayIcon || '');
    const displayIcon = folderType === 'folder' ? '' : rawIcon;
    const base = {
      folderName,
      providerId: resolvedId || existing?.providerId || '',
      folderType,
      title,
      displayIcon,
      touched: Date.now(),
    };
    if (pathKey) {
      const row = { ...base, key: pathKey };
      _putFolderBrowseMetaMem(_folderBrowseMetaByPath, pathKey, row);
      if (globalThis.indexedDB) {
        _pendingFolderMetaDeletes.delete(pathKey);
        _pendingFolderMetaWrites.set(pathKey, row);
      }
    }
    if (idKey) {
      const row = { ...base, key: idKey };
      _putFolderBrowseMetaMem(_folderBrowseMetaById, idKey, row);
      if (globalThis.indexedDB) {
        _pendingFolderMetaDeletes.delete(idKey);
        _pendingFolderMetaWrites.set(idKey, row);
      }
    }
    _scheduleBrowseMetaFlush();
    return base;
  }

  function _rememberFolderBrowseMetaFromClassification(provider, normalizedPath, folderType, noteEntry, noteSource) {
    if (!normalizedPath || typeof provider?._dropboxLocation !== 'function') return;
    if (!noteEntry) {
      _rememberFolderBrowseMeta(provider, normalizedPath, '', {
        folderType: folderType || 'folder',
        title: '',
        displayIcon: '',
      });
      return;
    }
    if (noteSource && typeof noteSource === 'object') {
      _rememberFolderBrowseMeta(provider, normalizedPath, '', {
        folderType: folderType || 'folder',
        title: noteSource.title || '',
        displayIcon: folderType === 'folder' ? '' : (noteSource.displayIcon || ''),
      });
      return;
    }
    if (typeof noteSource === 'string') {
      const notePath = _joinPath(normalizedPath, noteEntry.name);
      const title = window.GBPathUtils?.displayTitle?.read?.(noteSource, notePath) || '';
      let displayIcon = '';
      if (folderType !== 'folder' && window.MeldexFileIcons?.readFields) {
        try { displayIcon = window.MeldexFileIcons.readFields(noteSource, notePath)?.display_icon || ''; } catch {}
      }
      _rememberFolderBrowseMeta(provider, normalizedPath, '', {
        folderType: folderType || 'folder',
        title,
        displayIcon,
      });
      return;
    }
    _rememberFolderBrowseMeta(provider, normalizedPath, '', {
      folderType: folderType || 'folder',
      partialTypeOnly: true,
    });
  }

  async function _warmBrowseMetaCache(provider, browsePath, entries) {
    if (!globalThis.indexedDB || !Array.isArray(entries) || !entries.length) return;
    const docKeys = [];
    const folderKeys = [];
    for (const entry of entries) {
      const handle = entry?.handle;
      if (!handle) continue;
      if (handle.kind === 'directory') {
        const rel = entry.path || _joinPath(browsePath, entry.name);
        const pathKey = _folderBrowseMetaPathKey(provider, rel);
        const idKey = _folderBrowseMetaIdKey(handle.providerId || provider?.knownIdForPath?.(rel) || '');
        if (pathKey && !_folderBrowseMetaByPath.has(pathKey)) folderKeys.push([pathKey, 'path']);
        if (idKey && !_folderBrowseMetaById.has(idKey)) folderKeys.push([idKey, 'id']);
      } else if (handle.providerId && handle.revision && _browseDocNeedsContentRead(entry.name)) {
        const key = _docBrowseMetaKey(handle.providerId, handle.revision);
        if (key && !_docBrowseMetaUsable(_docBrowseMetaMem.get(key), _browseDocExtKey(entry.name))) {
          docKeys.push(key);
        }
      }
    }
    if (!docKeys.length && !folderKeys.length) return;
    const db = await _openBrowseMetaDb();
    if (!db) return;
    try {
      const storeNames = [];
      if (docKeys.length) storeNames.push(BROWSE_DOC_STORE);
      if (folderKeys.length) storeNames.push(BROWSE_FOLDER_STORE);
      await new Promise(resolve => {
        const tx = db.transaction(storeNames, 'readonly');
        if (docKeys.length) {
          const docStore = tx.objectStore(BROWSE_DOC_STORE);
          for (const key of docKeys) {
            const req = docStore.get(key);
            req.onsuccess = () => { if (req.result) _putDocBrowseMetaMem(key, req.result); };
          }
        }
        if (folderKeys.length) {
          const folderStore = tx.objectStore(BROWSE_FOLDER_STORE);
          for (const [key, kind] of folderKeys) {
            const req = folderStore.get(key);
            req.onsuccess = () => {
              if (!req.result) return;
              if (kind === 'path') _putFolderBrowseMetaMem(_folderBrowseMetaByPath, key, req.result);
              else _putFolderBrowseMetaMem(_folderBrowseMetaById, key, req.result);
            };
          }
        }
        tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      });
    } catch {}
  }

  function _hasUncachedBrowseDocs(entries, foldersOnly = false) {
    if (foldersOnly || !Array.isArray(entries)) return false;
    for (const entry of entries) {
      const handle = entry?.handle;
      if (!handle || handle.kind === 'directory') continue;
      const name = entry.name || '';
      if (!name || name.startsWith('.') || name.startsWith('_')) continue;
      if (!_browseDocNeedsContentRead(name)) continue;
      if (!_peekDocBrowseMetaForEntry(handle, name)) return true;
    }
    return false;
  }

  async function _learnFolderBrowseMetaFromEntries(provider, browsePath, entries) {
    const normalized = _normalizeFolderPath(browsePath);
    if (!normalized || !Array.isArray(entries) || typeof provider?._dropboxLocation !== 'function') return;
    if (_isExcludedWorkspacePath(normalized)) return;
    const folderName = _basename(normalized);
    if (!folderName) return;
    const fileEntries = entries.filter(entry => entry?.handle?.kind === 'file');
    const calendarSchema = fileEntries.find(entry => String(entry.name || '').toLowerCase() === '_meldex_calendar.json');
    const sheetSchema = fileEntries.find(entry => String(entry.name || '').toLowerCase() === '_meldex_sheet.json');
    const folderSettings = fileEntries.find(entry => String(entry.name || '').toLowerCase() === '_meldex_folder.json');
    const storeEntry = fileEntries.find(entry => entry.name === '_meldex_sheet.cloud.json' || entry.name === '_meldex_sheet.cloud.manifest.json');
    const schemaEntry = sheetSchema || calendarSchema || folderSettings || null;
    let schemaMeta = schemaEntry ? _peekDocBrowseMetaForEntry(schemaEntry.handle, schemaEntry.name) : null;
    if (schemaEntry && !schemaMeta && schemaEntry.handle?.providerId && schemaEntry.handle?.revision) {
      schemaMeta = await _getDocBrowseMeta(
        schemaEntry.handle.providerId,
        schemaEntry.handle.revision,
        _browseDocExtKey(schemaEntry.name),
      );
    }
    if (schemaEntry && !schemaMeta) {
      const schemaPath = _joinPath(normalized, schemaEntry.name);
      const raw = await _readBrowseText(provider, schemaPath, schemaEntry.handle, BROWSE_READ_FAILED);
      if (raw !== BROWSE_READ_FAILED) {
        schemaMeta = _rememberDocBrowseMetaFromText(schemaPath, schemaEntry.handle, raw)
          || _extractDocBrowseMetaFromText(schemaPath, raw);
      }
    }
    let folderType = '';
    if (calendarSchema) folderType = _phase1SurfaceType('calendar', 'directory');
    else if (sheetSchema || storeEntry) folderType = _phase1SurfaceType('database', 'directory');
    else if (folderSettings) folderType = 'folder';
    if (!folderType) {
      const markdown = fileEntries.filter(entry => entry.name.endsWith('.md')
        && !entry.name.startsWith('.') && !entry.name.startsWith('_'));
      for (const md of markdown) {
        const mdMeta = _peekDocBrowseMetaForEntry(md.handle, md.name);
        if (!mdMeta) return;
        if (mdMeta.frontmatterType === 'settings-entry') {
          folderType = _phase1SurfaceType('database', 'directory');
          break;
        }
        if (mdMeta.frontmatterType === 'calendar-event') {
          folderType = _phase1SurfaceType('calendar', 'directory');
          break;
        }
      }
      if (!folderType) folderType = 'folder';
    }
    if (schemaEntry && !schemaMeta) {
      _rememberFolderBrowseMeta(provider, normalized, '', { folderType, partialTypeOnly: true });
      return;
    }
    const title = schemaMeta?.title || '';
    const displayIcon = folderType === 'folder' ? '' : (schemaMeta?.displayIcon || '');
    _rememberFolderBrowseMeta(provider, normalized, '', { folderType, title, displayIcon });
  }

  function _recordSavedFileBrowseMeta(provider, filePath, content, writeMeta, etagOverride = '') {
    const normalized = _normalizeFolderPath(filePath);
    if (!normalized || typeof content !== 'string') return;
    const providerId = String(writeMeta?.id || provider?.knownIdForPath?.(normalized) || provider?._metaCache?.get?.(normalized)?.id || '');
    const revision = String(etagOverride || writeMeta?.rev || writeMeta?.revision || provider?._metaCache?.get?.(normalized)?.rev || '');
    let extracted = null;
    const baseName = _basename(normalized);
    if (_browseDocNeedsContentRead(baseName)) {
      extracted = _extractDocBrowseMetaFromText(normalized, content);
      if (providerId && revision) _rememberDocBrowseMeta(providerId, revision, extracted);
    }
    const parentFolder = _dirname(normalized);
    const lowerBase = baseName.toLowerCase();
    if (parentFolder && FOLDER_METADATA_FILES.includes(lowerBase) && typeof provider?._dropboxLocation === 'function') {
      const meta = extracted || _extractDocBrowseMetaFromText(normalized, content);
      let folderType = 'folder';
      if (lowerBase === '_meldex_calendar.json' || meta.frontmatterType === 'calendar-db') {
        folderType = _phase1SurfaceType('calendar', 'directory');
      } else if (lowerBase === '_meldex_sheet.json' || meta.frontmatterType === 'settings-db' || meta.hasPropertyTypes) {
        folderType = _phase1SurfaceType('database', 'directory');
      }
      _rememberFolderBrowseMeta(provider, parentFolder, '', {
        folderType,
        title: meta.title || '',
        displayIcon: folderType === 'folder' ? '' : (meta.displayIcon || ''),
      });
    }
  }

  function _relocateFolderBrowseMetaPaths(provider, mappings) {
    if (!provider || typeof provider._dropboxLocation !== 'function' || !Array.isArray(mappings)) return;
    for (const row of mappings) {
      if (!row?.isFolder || !row.oldPath || !row.newPath || row.oldPath === row.newPath) continue;
      const oldKey = _folderBrowseMetaPathKey(provider, row.oldPath);
      const newKey = _folderBrowseMetaPathKey(provider, row.newPath);
      const oldPrefix = oldKey ? oldKey + '/' : '';
      for (const [key, value] of [..._folderBrowseMetaByPath.entries()]) {
        if (key !== oldKey && (!oldPrefix || !key.startsWith(oldPrefix))) continue;
        _folderBrowseMetaByPath.delete(key);
        _pendingFolderMetaDeletes.add(key);
        _pendingFolderMetaWrites.delete(key);
        if (newKey) {
          const mappedKey = key === oldKey ? newKey : (newKey + key.slice(oldKey.length));
          const updated = {
            ...value,
            key: mappedKey,
            folderName: key === oldKey ? _basename(row.newPath) : value.folderName,
            touched: Date.now(),
          };
          _putFolderBrowseMetaMem(_folderBrowseMetaByPath, mappedKey, updated);
          if (globalThis.indexedDB) {
            _pendingFolderMetaDeletes.delete(mappedKey);
            _pendingFolderMetaWrites.set(mappedKey, updated);
          }
        }
      }
    }
    _scheduleBrowseMetaFlush();
  }

  function _removeFolderBrowseMetaPaths(provider, targetPath, isFolder) {
    if (!provider || typeof provider._dropboxLocation !== 'function' || !isFolder || !targetPath) return;
    const targetKey = _folderBrowseMetaPathKey(provider, targetPath);
    if (!targetKey) return;
    const prefix = targetKey + '/';
    for (const key of [..._folderBrowseMetaByPath.keys()]) {
      if (key === targetKey || key.startsWith(prefix)) {
        _folderBrowseMetaByPath.delete(key);
        _pendingFolderMetaDeletes.add(key);
        _pendingFolderMetaWrites.delete(key);
      }
    }
    _scheduleBrowseMetaFlush();
  }

  async function _readBrowseText(provider, path, handle, fallback) {
    try {
      const row = provider.listedBrowseFile?.(path, handle);
      if (!row) return await provider.readText(path);
      const read = await _readListedBytes(provider, row);
      if (!row.isCurrent() || read.providerId !== row.providerId || read.revision !== row.revision) return fallback;
      return new TextDecoder('utf-8').decode(read.bytes).replace(/^\uFEFF/, '');
    } catch {
      return fallback;
    }
  }

  async function _buildBrowseItem(provider, relativePath, handle, options) {
    const safeOptions = options || {};
    safeOptions.signal?.throwIfAborted();
    const name = _basename(relativePath);
    if (!name) return null;
    // 「.」「_」で始まる名前は隠し項目。「_」で始まるものは、フォルダツリー・フォルダパネルの「隠しファイルを表示」の
    // 時だけ返す（2026-12-07）。「.」で始まるものは本体と同じく保護対象として常に返さない（開く・移動の経路も拒否する）。
    if (name.startsWith('.') || (!safeOptions.showHidden && name.startsWith('_'))) return null;
    const sourceId = window.MeldexSourceFolderRegistry?.parseSourcePath?.(relativePath)?.sourceId || '';
    if (handle.kind === 'directory') {
      if (safeOptions.basicOnly) return null;
      if (safeOptions.shallowDirectory) {
        const cachedFolder = await _getFolderBrowseMeta(provider, relativePath, handle, {
          memoryOnly: !!safeOptions.optimisticPreview,
        });
        const type = cachedFolder?.folderType || 'folder';
        const folderItem = {
          name: (window.GBPathUtils?.displayTitle && cachedFolder?.title) ? cachedFolder.title : name,
          type,
          path: _normalizeFolderPath(relativePath),
          sourceId: sourceId || undefined,
          file_id: _fnvFileId(_normalizeFolderPath(relativePath)),
        };
        if (handle.providerId) folderItem.provider_id = handle.providerId;
        _applyDropboxBrowseAccessMeta(folderItem, provider, relativePath, handle);
        if (window.GBPathUtils?.displayTitle) {
          folderItem.display_icon = type === 'folder' ? '' : (cachedFolder?.displayIcon || '');
        }
        if (safeOptions.detail) folderItem.os_type = _fallbackOsTypeLabel(name, type, true);
        return folderItem;
      }
      let entries;
      const texts = new Map();
      const readEntryText = (entry, fallback) => {
        if (!texts.has(entry.name)) texts.set(entry.name,
          _readBrowseText(provider, _joinPath(relativePath, entry.name), entry.handle, fallback));
        return texts.get(entry.name);
      };
      let type = 'folder';
      let classifyFailed = false;
      if (safeOptions.classifyDirectories) {
        try {
          entries = await _listDirectoryEntries(provider, relativePath, undefined, provider.listedBrowseFile ? handle : undefined);
          type = await _classifyDirectoryType(provider, relativePath, { ...safeOptions, entries, readEntryText });
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          classifyFailed = true;
        }
      }
      const folderItem = { name, type, path: _normalizeFolderPath(relativePath), sourceId: sourceId || undefined, file_id: _fnvFileId(_normalizeFolderPath(relativePath)) };
      if (handle.providerId) folderItem.provider_id = handle.providerId;
      _applyDropboxBrowseAccessMeta(folderItem, provider, relativePath, handle);
      let learnedTitle = '';
      let learnedIcon = '';
      let noteReadFailed = false;
      if (window.GBPathUtils?.displayTitle) {
        try {
          const schemaEntry = entries ? _findFolderMetadataEntry(entries.filter(entry => entry.handle?.kind === 'file')) : null;
          if (schemaEntry) {
            const schemaPath = _joinPath(relativePath, schemaEntry.name);
            const cachedSchema = schemaEntry.handle?.providerId && schemaEntry.handle?.revision
              ? await _getDocBrowseMeta(schemaEntry.handle.providerId, schemaEntry.handle.revision, _browseDocExtKey(schemaEntry.name))
              : null;
            if (cachedSchema) {
              if (cachedSchema.title) {
                folderItem.name = cachedSchema.title;
                learnedTitle = cachedSchema.title;
              }
              learnedIcon = type === 'folder' ? '' : (cachedSchema.displayIcon || '');
              folderItem.display_icon = learnedIcon;
            } else {
              const raw = await readEntryText(schemaEntry, BROWSE_READ_FAILED);
              if (raw === BROWSE_READ_FAILED) noteReadFailed = true;
              else {
                const extracted = _rememberDocBrowseMetaFromText(schemaPath, schemaEntry.handle, raw)
                  || _extractDocBrowseMetaFromText(schemaPath, raw);
                if (extracted?.title) {
                  folderItem.name = extracted.title;
                  learnedTitle = extracted.title;
                }
                learnedIcon = type === 'folder' ? '' : (extracted?.displayIcon || '');
                folderItem.display_icon = learnedIcon;
              }
            }
          } else if (!entries) {
            const cachedFolder = await _getFolderBrowseMeta(provider, relativePath, handle);
            if (cachedFolder) {
              if (cachedFolder.title) {
                folderItem.name = cachedFolder.title;
                learnedTitle = cachedFolder.title;
              }
              learnedIcon = type === 'folder' ? '' : (cachedFolder.displayIcon || '');
              folderItem.display_icon = learnedIcon;
            } else {
              const candidateName = type === 'calendar'
                ? '_meldex_calendar.json'
                : type === 'database'
                  ? '_meldex_sheet.json'
                  : '_meldex_folder.json';
              const schemaPath = _joinPath(relativePath, candidateName);
              const text = provider.listedBrowseFile
                ? new TextDecoder('utf-8').decode((await provider.readBytesSnapshot(schemaPath, { skipMissingGuard: true })).bytes)
                : await provider.readText(schemaPath);
              const title = window.GBPathUtils.displayTitle.read(text, schemaPath);
              if (title) {
                folderItem.name = title;
                learnedTitle = title;
              }
              learnedIcon = type === 'folder' ? '' : (window.MeldexFileIcons?.readFields(text, schemaPath)?.display_icon || '');
              folderItem.display_icon = learnedIcon;
            }
          } else {
            folderItem.display_icon = '';
          }
        } catch {}
      }
      if (entries && !classifyFailed && !noteReadFailed) {
        _rememberFolderBrowseMeta(provider, relativePath, handle.providerId || '', {
          folderType: type,
          title: learnedTitle,
          displayIcon: learnedIcon,
        });
      }
      if (safeOptions.detail) folderItem.os_type = _fallbackOsTypeLabel(name, type, true);
      return folderItem;
    }

    const canUseDocMetaCache = Boolean(handle?.providerId && handle?.revision && _browseDocNeedsContentRead(name));
    if (canUseDocMetaCache) {
      const extKey = _browseDocExtKey(name);
      const cachedDoc = await _getDocBrowseMeta(handle.providerId, handle.revision, extKey, {
        memoryOnly: !!(safeOptions.basicOnly || safeOptions.optimisticPreview),
      });
      if (cachedDoc) {
        if (!cachedDoc.fileType) return null;
        if (cachedDoc.metadataOnly && window.GBPathUtils?.displayTitle && window.MeldexFileIcons?.readFields) return null;
        const item = {
          name: _displayLabelForPath(relativePath, cachedDoc.fileType),
          type: cachedDoc.fileType,
          path: _normalizeFolderPath(relativePath),
          sourceId: sourceId || undefined,
          file_id: _fnvFileId(_normalizeFolderPath(relativePath)),
        };
        if (handle.providerId) item.provider_id = handle.providerId;
        _applyDropboxBrowseAccessMeta(item, provider, relativePath, handle);
        if (['page', 'board', 'database', 'scenario', 'scriptnote', 'timer', 'calendar', 'form-app', 'map', 'chat'].includes(cachedDoc.fileType)
            && window.GBPathUtils?.displayTitle) {
          if (cachedDoc.title) item.name = cachedDoc.title;
          item.display_icon = cachedDoc.displayIcon || '';
        }
        if (safeOptions.allFiles && cachedDoc.fileType === 'unknown') {
          item.ext = _splitNameAndExt(name).ext.toLowerCase();
          item.name = name;
        }
        if (safeOptions.detail) {
          const stats = handle.listedStats || (safeOptions.basicOnly || safeOptions.optimisticPreview ? null
            : typeof provider.statPath === 'function' ? await provider.statPath(relativePath) : await _fileStats(handle));
          if (stats) {
            item.size = stats.size;
            item.created = stats.created || stats.modified;
            item.modified = stats.modified;
            item._modifiedMs = stats.modifiedMs;
          }
          item.os_type = _fallbackOsTypeLabel(name, cachedDoc.fileType, false);
        }
        return item;
      }
      if (safeOptions.optimisticPreview) {
        const optimisticType = _optimisticBrowseDocType(name, !!safeOptions.allFiles);
        if (!optimisticType) return null;
        const item = {
          name: _displayLabelForPath(relativePath, optimisticType),
          type: optimisticType,
          path: _normalizeFolderPath(relativePath),
          sourceId: sourceId || undefined,
          file_id: _fnvFileId(_normalizeFolderPath(relativePath)),
        };
        if (handle.providerId) item.provider_id = handle.providerId;
        _applyDropboxBrowseAccessMeta(item, provider, relativePath, handle);
        if (safeOptions.allFiles && optimisticType === 'unknown') {
          item.ext = _splitNameAndExt(name).ext.toLowerCase();
          item.name = name;
        }
        if (safeOptions.detail) {
          if (handle.listedStats) {
            item.size = handle.listedStats.size;
            item.created = handle.listedStats.created || handle.listedStats.modified;
            item.modified = handle.listedStats.modified;
            item._modifiedMs = handle.listedStats.modifiedMs;
          }
          item.os_type = _fallbackOsTypeLabel(name, optimisticType, false);
        }
        return item;
      }
    } else if (safeOptions.optimisticPreview && _browseDocNeedsContentRead(name)) {
      const optimisticType = _optimisticBrowseDocType(name, !!safeOptions.allFiles);
      if (!optimisticType) return null;
      const item = {
        name: _displayLabelForPath(relativePath, optimisticType),
        type: optimisticType,
        path: _normalizeFolderPath(relativePath),
        sourceId: sourceId || undefined,
        file_id: _fnvFileId(_normalizeFolderPath(relativePath)),
      };
      if (handle.providerId) item.provider_id = handle.providerId;
      _applyDropboxBrowseAccessMeta(item, provider, relativePath, handle);
      if (safeOptions.detail) item.os_type = _fallbackOsTypeLabel(name, optimisticType, false);
      return item;
    }

    let rawTextPromise;
    const readRaw = () => rawTextPromise ||= _readBrowseText(provider, relativePath, handle, BROWSE_READ_FAILED);
    const readText = async () => {
      const raw = await readRaw();
      return raw === BROWSE_READ_FAILED ? '' : raw;
    };
    const fileType = await _classifyFileType(provider, relativePath, {
      forBrowse: true, allFiles: !!safeOptions.allFiles, basicOnly: !!(safeOptions.basicOnly || safeOptions.optimisticPreview), readText,
    });
    if (!fileType) return null;
    const item = {
      name: _displayLabelForPath(relativePath, fileType),
      type: fileType,
      path: _normalizeFolderPath(relativePath),
      sourceId: sourceId || undefined,
      file_id: _fnvFileId(_normalizeFolderPath(relativePath)),
    };
    if (handle.providerId) item.provider_id = handle.providerId;
    _applyDropboxBrowseAccessMeta(item, provider, relativePath, handle);
    if (['page','board','database','scenario','scriptnote','timer','calendar','form-app','map','chat'].includes(fileType) && window.GBPathUtils?.displayTitle) {
      if (safeOptions.basicOnly) return null;
      try { const text = await readText();
        const title=window.GBPathUtils.displayTitle.read(text,relativePath);
        if (title) item.name=title;
        const fields = window.MeldexFileIcons?.readFields(text,relativePath);
        if (fields?.file_icon_metadata_only === true) {
          if (canUseDocMetaCache && rawTextPromise) {
            const raw = await rawTextPromise;
            if (raw !== BROWSE_READ_FAILED) _rememberDocBrowseMeta(handle.providerId, handle.revision, _extractDocBrowseMetaFromText(relativePath, raw));
          }
          return null;
        }
        item.display_icon = fields?.display_icon || '';
      } catch {}
    }
    if (canUseDocMetaCache && !safeOptions.basicOnly && !safeOptions.optimisticPreview) {
      const raw = await readRaw();
      if (raw !== BROWSE_READ_FAILED) {
        _rememberDocBrowseMeta(handle.providerId, handle.revision, _extractDocBrowseMetaFromText(relativePath, raw));
      }
    }
    if (safeOptions.allFiles && fileType === 'unknown') {
      item.ext = _splitNameAndExt(name).ext.toLowerCase();
      item.name = name;
    }
    if (safeOptions.detail) {
      // Dropbox list_folder already supplied size and timestamps. Do not
      // download an entire image, spreadsheet or archive just to show them.
      const stats = handle.listedStats || (safeOptions.basicOnly ? null
        : typeof provider.statPath === 'function' ? await provider.statPath(relativePath) : await _fileStats(handle));
      if (stats) {
        item.size = stats.size;
        item.created = stats.created || stats.modified;
        item.modified = stats.modified;
        item._modifiedMs = stats.modifiedMs;
      }
      item.os_type = _fallbackOsTypeLabel(name, fileType, false);
    }
    return item;
  }

  function _sortBrowseItems(items, sort, order) {
    const reverse = String(order || 'asc').toLowerCase() === 'desc';
    const sortKey = String(sort || 'name').toLowerCase();
    const rows = [...items];
    rows.sort((a, b) => {
      if (sortKey === 'modified' || sortKey === 'created') {
        const timeDiff = Number(a._modifiedMs || 0) - Number(b._modifiedMs || 0);
        if (timeDiff !== 0) return reverse ? -timeDiff : timeDiff;
      }
      const nameDiff = String(a.name || '').localeCompare(String(b.name || ''), 'ja', { sensitivity: 'base' });
      return reverse ? -nameDiff : nameDiff;
    });
    return rows;
  }

  function _folderLinkPathKey(provider, path) {
    if (!provider?._dropboxLocation) return _normalizeFolderPath(path);
    try {
      const location = provider._dropboxLocation(path);
      if (!location?.path) return '';
      return `${location.namespaceKind || 'home'}:${_normalizeFolderPath(location.path).toLowerCase()}`;
    } catch (_) { return ''; }
  }

  function _linkedItemsForFolder(folderPath, links, pathKey = _normalizeFolderPath) {
    const normalizedFolder = pathKey(folderPath);
    return _normalizeFolderLinks(links || _folderLinksStore()).filter((link) => normalizedFolder && pathKey(link.folder_path) === normalizedFolder).map((link) => ({
      file_id: link.file_id || _fnvFileId(link.path),
      path: link.path,
      name: _displayLabelForPath(link.path, ''),
      linked: true,
    }));
  }

  function _rewriteStoredPaths(oldPath, newPath, isFolder) {
    _rewriteLocalPaths(path => _rewritePath(path, oldPath, newPath, isFolder));
  }

  function _rewriteLocalPaths(rewritePath) {
    const roots = _safeReadJson(PWA_ROOTS_KEY, []);
    if (Array.isArray(roots)) {
      const nextRoots = roots.map(root => {
        const path = rewritePath(root?.path || '.') || '.';
        return path === root?.path ? root : { ...root, path };
      });
      if (nextRoots.some((root, index) => root !== roots[index])) _safeWriteJson(PWA_ROOTS_KEY, nextRoots);
    }
    const homeFolder = _safeReadJson(PWA_HOME_KEY, null);
    if (homeFolder?.path) {
      const rewritten = rewritePath(homeFolder.path);
      if (rewritten !== _normalizeFolderPath(homeFolder.path)) _safeWriteJson(PWA_HOME_KEY, { ...homeFolder, path: rewritten, name: _basename(rewritten) || homeFolder.name || '' });
    }
    const links = _folderLinksStore();
    const nextLinks = _rewriteFolderLinkPaths(links, rewritePath);
    if (nextLinks !== links) _writeFolderLinksStore(nextLinks);
  }

  function _rewriteFolderLinkPaths(links, rewritePath) {
    let changed = false;
    const nextLinks = links.map((link) => {
      const nextPath = rewritePath(link.path);
      const nextFolderPath = rewritePath(link.folder_path);
      const fileMoved = nextPath !== link.path;
      const folderMoved = nextFolderPath !== link.folder_path;
      if (!fileMoved && !folderMoved) return link;
      changed = true;
      return {
        ...link,
        path: nextPath,
        folder_path: nextFolderPath,
        file_id: fileMoved ? _fnvFileId(nextPath) : link.file_id,
        folder_id: folderMoved ? _fnvFileId(nextFolderPath) : link.folder_id,
        name: fileMoved ? _displayLabelForPath(nextPath, '') : link.name,
      };
    });
    return changed ? nextLinks.filter(link => link.path && link.folder_path) : links;
  }

  async function _rewriteStoredPathsForProvider(provider, oldPath, newPath, isFolder) {
    return _rewriteStoredPathsBatchForProvider(provider, [{ oldPath, newPath, isFolder }]);
  }

  function _rewriteByPathMap(value, mappings, onRewrite) {
    let next = _normalizeFolderPath(value);
    for (const mapping of mappings) {
      const remapped = _rewritePath(next, mapping.oldPath, mapping.newPath, !!mapping.isFolder);
      if (remapped !== next) onRewrite?.(mapping.proofPath);
      next = remapped;
    }
    return next;
  }

  async function _rewriteStoredPathsBatchForProvider(provider, mappings) {
    const normalized = (mappings || []).map(row => ({ oldPath: _normalizeFolderPath(row.oldPath), newPath: _normalizeFolderPath(row.newPath), isFolder: !!row.isFolder }));
    if (!normalized.length) return;
    const rewritePath = path => _rewriteByPathMap(path, normalized);
    _rewriteLocalPaths(rewritePath);
    if (provider) {
      _relocateFolderBrowseMetaPaths(provider, normalized);
      const readCache = _readFolderLinks._cache;
      const slot = readCache && typeof provider === 'object' ? readCache.get(provider) : null;
      const scopeKey = typeof provider === 'object'
        ? `${provider._folderSnapshotGeneration ?? ''}\0${typeof provider.getVaultPath === 'function' ? (provider.getVaultPath() || '') : ''}`
        : '';
      const knownEmptyManaged = Boolean(
        slot?.managed
        && (slot.scopeKey === undefined || slot.scopeKey === scopeKey)
        && Date.now() - Number(slot.managed.at || 0) < 300000
        && Array.isArray(slot.managed.links)
        && slot.managed.links.length === 0
      );
      if (!knownEmptyManaged || _folderLinksStore().length > 0) {
        await _updateFolderLinksManaged(provider, state => {
          const links = _rewriteFolderLinkPaths(state.links, rewritePath);
          return links === state.links ? state : { ...state, links };
        });
      }
    }
  }

  function _removeStoredPathEntries(targetPath, isFolder) {
    const normalizedTarget = _normalizeFolderPath(targetPath);
    const roots = _safeReadJson(PWA_ROOTS_KEY, []);
    if (Array.isArray(roots) && roots.length > 0) _safeWriteJson(PWA_ROOTS_KEY, roots.filter((root) => !_pathMatches(root?.path || '', normalizedTarget, isFolder)));
    const homeFolder = _safeReadJson(PWA_HOME_KEY, null);
    if (homeFolder?.path && _pathMatches(homeFolder.path, normalizedTarget, isFolder)) localStorage.removeItem(PWA_HOME_KEY);
    const links = _folderLinksStore().filter((link) => !_pathMatches(link.path, normalizedTarget, isFolder) && !_pathMatches(link.folder_path, normalizedTarget, isFolder));
    _writeFolderLinksStore(links);
  }

  async function _removeStoredPathEntriesForProvider(provider, targetPath, isFolder) {
    _removeStoredPathEntries(targetPath, isFolder);
    if (!provider) return;
    const normalizedTarget = _normalizeFolderPath(targetPath);
    _removeFolderBrowseMetaPaths(provider, normalizedTarget, isFolder);
    const readCache = _readFolderLinks._cache;
    const slot = readCache && typeof provider === 'object' ? readCache.get(provider) : null;
    const scopeKey = typeof provider === 'object'
      ? `${provider._folderSnapshotGeneration ?? ''}\0${typeof provider.getVaultPath === 'function' ? (provider.getVaultPath() || '') : ''}`
      : '';
    const knownEmptyManaged = Boolean(
      slot?.managed
      && (slot.scopeKey === undefined || slot.scopeKey === scopeKey)
      && Date.now() - Number(slot.managed.at || 0) < 300000
      && Array.isArray(slot.managed.links)
      && slot.managed.links.length === 0
    );
    if (knownEmptyManaged && _folderLinksStore().length === 0) return;
    await _updateFolderLinksManaged(provider, state => {
      // A recorded Dropbox object may have moved before its old name was
      // reused. Keep its association until the link itself is removed.
      const links = state.links.filter(link => (link.provider_file_id || !_pathMatches(link.path, normalizedTarget, isFolder))
        && (link.provider_folder_id || !_pathMatches(link.folder_path, normalizedTarget, isFolder)));
      return links.length === state.links.length ? state : { ...state, links };
    });
  }

  async function _iterateWorkspaceFiles(provider, callback, relativePath) {
    const basePath = _normalizeFolderPath(relativePath);
    const entries = await _listDirectoryEntries(provider, basePath);
    for (const entry of entries) {
      const nextPath = _joinPath(basePath, entry.name);
      if (!entry.name || entry.name.startsWith('.')) continue;
      if (_isExcludedWorkspacePath(nextPath)) continue;
      if (entry.handle.kind === 'directory') {
        await _iterateWorkspaceFiles(provider, callback, nextPath);
        continue;
      }
      await callback(nextPath, entry.handle);
    }
  }

  async function _workspaceScanRoots(provider, onIncomplete) {
    const roots = [''];
    // The browser provider already walks its entire device-local workspace.
    // Dropbox roots cached before a mode switch do not belong to that workspace.
    const BrowserProvider = _storage()?.BrowserStorageProvider;
    if (BrowserProvider && provider instanceof BrowserProvider) return roots;
    const registry = window.MeldexSourceFolderRegistry;
    try {
      const outlinerRoots = await registry?.loadOutlinerRoots?.({ readOnly: true });
      (Array.isArray(outlinerRoots) ? outlinerRoots : []).forEach((root) => {
        const rootPath = _normalizeFolderPath(root?.path || '');
        if (rootPath && root?.visible !== false && root?.deleted !== true) roots.push(rootPath);
      });
    } catch { onIncomplete?.(); }
    const cached = registry?.CACHE_KEY ? _safeReadJson(registry.CACHE_KEY, {}) : {};
    (Array.isArray(cached?.roots) ? cached.roots : []).forEach((root) => {
      const rootPath = _normalizeFolderPath(root?.path || '');
      if (rootPath && root?.visible !== false && root?.deleted !== true) roots.push(rootPath);
    });
    return [...new Set(roots)];
  }

  // Every file under the given roots, for whole-vault features (the global
  // index, search, backlinks, knowledge usage). Dropbox answers with one
  // recursive listing per root (2,000 entries a page, continued from the
  // saved cursor) instead of one request per folder (M-031). The callback
  // receives the listed size, modified time, and revision, so no per-file
  // metadata request is needed. A local folder opened in the browser is
  // listed on the device as before. Paths come in the same order as the
  // folder-by-folder walk (by name within each folder).
  // The bytes of a listed file are kept per file ID and revision: the same
  // revision always has the same contents, so the next search or backlink
  // query downloads only the files that changed (M-031). Memory only, bounded.
  const LISTED_BYTES_CACHE_LIMIT = 32 * 1024 * 1024;
  const LISTED_BYTES_FILE_LIMIT = 1024 * 1024;
  const _listedBytesCache = new Map();
  let _listedBytesCacheSize = 0;
  const _listedBytesInFlight = new Map();

  async function _readListedBytes(provider, row, priority) {
    const key = !row.restricted && !row.downloadBlocked && row.providerId && row.revision
      ? JSON.stringify([row.cacheScope || provider._mediaScope || '', row.path, row.providerId, row.revision]) : '';
    const cached = key ? _listedBytesCache.get(key) : null;
    if (cached) {
      _listedBytesCache.delete(key);
      _listedBytesCache.set(key, cached);
      return { bytes: cached, revision: row.revision, providerId: row.providerId };
    }
    const pending = key && _listedBytesInFlight.get(key);
    if (pending) return pending;
    const load = (async () => {
      const read = priority == null
        ? await provider.readBytesSnapshot(row.path, { skipMissingGuard: true, includeIdentity: true })
        : await provider.readBytesSnapshot(row.path, { skipMissingGuard: true, includeIdentity: true, listedRow: row, priority });
      const bytes = read?.bytes instanceof Uint8Array ? read.bytes : new Uint8Array(read?.bytes || []);
      // 被リンクの全件解析（優先度つきの読み取り）は各ファイルを1回しか読まず、結果は端末の索引に残す。
      // ここで本文まで控えると、2万件の解析で数十MBが常駐し、整理のたびに画面が100ms以上止まる。
      if (key && priority == null && read?.revision === row.revision && (!read.providerId || read.providerId === row.providerId)
          && row.isCurrent?.() !== false && bytes.byteLength <= LISTED_BYTES_FILE_LIMIT) {
        _listedBytesCache.set(key, bytes);
        _listedBytesCacheSize += bytes.byteLength;
        while (_listedBytesCacheSize > LISTED_BYTES_CACHE_LIMIT && _listedBytesCache.size) {
          const [oldest, value] = _listedBytesCache.entries().next().value;
          _listedBytesCache.delete(oldest);
          _listedBytesCacheSize -= value.byteLength;
        }
      }
      return { ...read, bytes };
    })();
    if (!key) return load;
    _listedBytesInFlight.set(key, load);
    try { return await load; }
    finally { if (_listedBytesInFlight.get(key) === load) _listedBytesInFlight.delete(key); }
  }

  // 数万行の一覧を1回の連続処理で照合すると、その間は入力も描画も止まる
  // （2026-12-22 実測: 2万件で1フレーム 339〜549ms）。約12msごとに画面へ譲る。
  // タイマーではなくメッセージで戻る（裏のタブでも間引かれず、4msの下限も無い）。
  const WORK_SLICE_MS = 12;
  let _workSliceStart = 0;
  const _workSliceSpent = () => performance.now() - _workSliceStart > WORK_SLICE_MS;
  function _yieldWorkSlice() {
    return new Promise(resolve => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        _workSliceStart = performance.now();
        resolve();
      };
      channel.port2.postMessage(0);
    });
  }

  async function _forEachWorkspaceFile(provider, callback, roots, priority, ordered = true, onListing = null) {
    const rootList = (roots ?? await _workspaceScanRoots(provider)).map(root => _normalizeFolderPath(root));
    if (typeof provider?.listReferenceFiles !== 'function') {
      return _iterateAllWorkspaceFiles(provider, (path, handle) => callback(path, { handle }), rootList);
    }
    const seen = new Set();
    const collator = new Intl.Collator('ja', { sensitivity: 'base' });
    const compare = (a, b) => {
      const left = a.path.split('/'), right = b.path.split('/');
      for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
        const order = collator.compare(left[i], right[i]);
        if (order) return order;
      }
      return left.length - right.length;
    };
    for (const root of rootList) {
      const rows = [];
      // onListing には、この一覧の続き（変更分だけ）を次回に確かめるための位置を渡す。
      const listing = await provider.listReferenceFiles(root, onListing ? { priority, fromCursor: '' } : { priority });
      // 位置を返さない保存先（配列だけを返す）では控えを作らず、毎回全件を照合する。
      if (onListing && !Array.isArray(listing)) onListing(root, listing);
      for (const row of Array.isArray(listing) ? listing : listing?.rows || []) {
        if (_workSliceSpent()) await _yieldWorkSlice();
        const path = _referenceSourcePath(root, row.path);
        if (!path || seen.has(path)) continue;
        seen.add(path);
        rows.push({ ...row, path });
      }
      // 被リンク欄は一致した参照元だけを最後に並べる。全候補の階層順ソートは不要。
      if (ordered) rows.sort(compare);
      for (const row of rows) {
        if (_workSliceSpent()) await _yieldWorkSlice();
        await callback(row.path, _listedFileMeta(provider, row, priority));
      }
    }
  }

  // The listing just proved the file exists. Reading it must not list
  // its parent folder again to check for a missing path (one extra
  // request per file).
  function _listedFileMeta(provider, row, priority) {
    const readBytes = typeof provider.readBytesSnapshot === 'function'
      ? () => priority == null ? _readListedBytes(provider, row) : _readListedBytes(provider, row, priority)
      : null;
    const readText = readBytes
      ? async () => new TextDecoder('utf-8').decode((await readBytes()).bytes).replace(/^﻿/, '')
      : null;
    return {
      size: row.size, modified: row.modified || '', providerId: row.providerId, revision: row.revision,
      cacheScope: row.cacheScope, isCurrent: row.isCurrent, contentHash: row.contentHash, readBytes, readText,
      downloadBlocked: row.downloadBlocked, restricted: row.restricted,
    };
  }

  async function _iterateAllWorkspaceFiles(provider, callback, roots) {
    const seen = new Set();
    for (const rootPath of roots ?? await _workspaceScanRoots(provider)) {
      await _iterateWorkspaceFiles(provider, async (filePath, handle) => {
        const normalized = _normalizeFolderPath(filePath);
        if (seen.has(normalized)) return;
        seen.add(normalized);
        await callback(normalized, handle);
      }, rootPath);
    }
  }

  async function _requireUnlockedPath(provider, path, options) {
    const checker = window.MeldexFileLockStore?.requireUnlocked;
    if (typeof checker === 'function') await checker(provider, path, options || {});
  }

  function _moveReferenceMappings(provider, normalizedOld, normalizedNew, isFolder, roots) {
    const mappings = [{ oldPath: normalizedOld, newPath: normalizedNew, isFolder }];
    // A folder move may use registered-root paths while stored references use
    // the workspace alias. Map both ends through the same verified root.
    if (roots.length && typeof provider?._dropboxLocation === 'function') {
      const before = provider._dropboxLocation(normalizedOld), after = provider._dropboxLocation(normalizedNew);
      const physical = value => String(value?.path || '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
      if (before?.namespaceKind && before.namespaceKind === after?.namespaceKind) {
        const from = physical(before), to = physical(after);
        for (const root of roots) {
          const base = provider._dropboxLocation(root), prefix = physical(base);
          if (base?.namespaceKind !== before.namespaceKind) continue;
          const within = path => path.toLowerCase() === prefix.toLowerCase() || path.toLowerCase().startsWith(prefix === '/' ? '/' : prefix.toLowerCase() + '/');
          if (!within(from) || !within(to)) continue;
          const alias = path => _normalizeFolderPath([root, path.slice(prefix === '/' ? 1 : prefix.length).replace(/^\/+/, '')].filter(Boolean).join('/'));
          const oldAlias = alias(from), newAlias = alias(to);
          if (oldAlias && newAlias && !mappings.some(row => row.oldPath === oldAlias)) {
            mappings.push({ oldPath: oldAlias, newPath: newAlias, isFolder });
          }
        }
      }
    }
    return mappings;
  }

  async function _relocateReferences(provider, oldPath, newPath, isFolder, options) {
    const normalizedOld = _normalizeFolderPath(oldPath);
    const normalizedNew = _normalizeFolderPath(newPath);
    const roots = await _workspaceScanRoots(provider);
    const mappings = _moveReferenceMappings(provider, normalizedOld, normalizedNew, isFolder,
      options?.pathAliases ? roots : []);
    // Same-parent renames may arrive through a registered Dropbox root while
    // a form or sheet stores the workspace-relative alias of the same location.
    if (options?.sameParentAliases && typeof provider?._dropboxLocation === 'function') {
      const before = provider._dropboxLocation(normalizedOld), after = provider._dropboxLocation(normalizedNew);
      const physicalParent = value => String(value?.path || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').slice(0, -1).join('/').toLowerCase();
      if (before?.namespaceKind && before.namespaceKind === after?.namespaceKind && physicalParent(before) === physicalParent(after)) {
        const aliases = _deleteImpactItemAliases(provider, [{ kind: isFolder ? 'folder' : 'file', path: normalizedOld }], roots);
        const base = normalizedNew.split('/').pop();
        for (const alias of aliases) {
          if (alias.path === normalizedOld) continue;
          const cut = alias.path.lastIndexOf('/');
          mappings.push({ oldPath: alias.path, newPath: (cut >= 0 ? alias.path.slice(0, cut + 1) : '') + base, isFolder });
        }
      }
    }
    const rewritePathValue = value => {
      const base = _normalizeFolderPath(value);
      for (const mapping of mappings) {
        const rewritten = _rewritePath(base, mapping.oldPath, mapping.newPath, isFolder);
        if (rewritten !== base) return rewritten;
      }
      return value;
    };
    return _relocateReferenceSources(provider, roots, mappings, rewritePathValue);
  }

  async function _relocateReferencesBatch(provider, mappings, options = {}) {
    const roots = mappings?.length ? await _workspaceScanRoots(provider) : [];
    const normalized = (mappings || []).flatMap(row => _moveReferenceMappings(
      provider, _normalizeFolderPath(row.oldPath), _normalizeFolderPath(row.newPath), !!row.isFolder, options.pathAliases ? roots : [],
    ).map(mapping => ({ ...mapping, proofPath: row.oldPath })));
    return _relocateReferenceSources(provider, roots, normalized, (value, onRewrite) => {
      const rewritten = _rewriteByPathMap(value, normalized, onRewrite);
      return rewritten === _normalizeFolderPath(value) ? value : rewritten;
    }, options);
  }

  function _visitMapPackageReferences(content, visit) {
    const doc = JSON.parse(content.replace(/^\uFEFF/, ''));
    if (doc?.fileType !== 'meldex-map' || ![1, 2].includes(doc.schema_version)
      || !Array.isArray(doc.features) || (doc.sheet_sources != null && !Array.isArray(doc.sheet_sources))) {
      throw new Error('未対応のマップ形式です');
    }
    for (const feature of doc.features) {
      if (!Array.isArray(feature?.links)) throw new Error('マップのリンクの定義が不正です');
      for (const link of feature.links) visit(link);
    }
    for (const source of doc.sheet_sources || []) visit(source);
    return doc;
  }

  function _rewriteReferenceBody(filePath, content, rewritePath, options) {
    if (/\.mmap$/i.test(filePath)) {
      let changed = false;
      const doc = _visitMapPackageReferences(content, reference => {
        if (typeof reference?.path !== 'string') throw new Error('マップの参照先が不正です');
        const next = rewritePath(reference.path);
        if (next === reference.path) return;
        reference.path = next;
        changed = true;
      });
      return changed ? JSON.stringify(doc) : content;
    }
    const codecs = window.MeldexReferenceCodecs;
    const isReferenceKey = key => !!(codecs?.isJsonReferencePathKey?.(key) || codecs?.isSheetRelationTargetKey?.(key));
    const quotedKey = /((["'])([A-Za-z_][A-Za-z0-9_]*)\2\s*:\s*)(["'])([^"'\r\n]*)\4/g;
    const looseKey = /(\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*)(["']?)([^"'\n\r,}\]]+)\3/g;
    // M-026 段階5: 番号付きの参照は、番号が書き換え後の場所を今まさに指す時だけ書き換えない。
    const keepById = typeof options?.keepById === 'function' ? options.keepById : null;
    const json = !!keepById && /^﻿?\s*[{\[]/.test(content) && (() => {
      try { JSON.parse(content.replace(/^﻿/, '')); return true; } catch { return false; }
    })();
    const keptById = (whole, offset, key, rewritten) => !!keepById && !!codecs?.referenceSiblingId
      && keepById(codecs.referenceSiblingId(whole, offset, key, json), rewritten) === true;
    // ボードの番号の記録（linkIds: / imageIds:）の path は汎用の書き換えでは触らない（リンクを書き換えた
    // 記録だけを rewriteDocumentReferences が新しいパスへ揃える）。
    let recordRanges = null, recordRangesOf = null;
    const insideBoardIdRecord = (whole, offset) => {
      if (recordRangesOf !== whole) {
        recordRangesOf = whole;
        recordRanges = whole.includes('Ids:') && codecs?.boardIdRecordRanges ? codecs.boardIdRecordRanges(whole) : [];
      }
      return recordRanges.some(([start, end]) => offset >= start && offset < end);
    };
    let next = _rewriteScenarioManualReferences(filePath, content, rewritePath);
    if (typeof codecs?.rewriteDocumentReferences === 'function') {
      next = codecs.rewriteDocumentReferences(next, {
        rewritePath,
        sourcePath: filePath,
        sourceOldPath: options?.sourceOldPath || '',
        onRelative: options?.onRelative,
        exists: options?.exists,
        keepById: keepById || undefined,
      });
    } else next = next.replace(/(!?\[[^\]\n]*\]\()([^)\n]+)(\))/g, (match, prefix, target, suffix) => {
      const rewritten = rewritePath(target);
      return rewritten === target ? match : prefix + rewritten + suffix;
    });
    next = next.replace(quotedKey, (match, prefix, _quote, key, valueQuote, target, offset, whole) => {
      if (!isReferenceKey(key) || insideBoardIdRecord(whole, offset)) return match;
      const trimmed = String(target).trim(), rewritten = rewritePath(trimmed);
      if (rewritten === trimmed || keptById(whole, offset, key, rewritten)) return match;
      return `${prefix}${valueQuote}${rewritten}${valueQuote}`;
    });
    return next.replace(looseKey, (match, prefix, key, quote, target, offset, whole) => {
      if (!isReferenceKey(key) || insideBoardIdRecord(whole, offset)) return match;
      const trimmed = String(target).trim(), rewritten = rewritePath(trimmed);
      if (rewritten === trimmed || keptById(whole, offset, key, rewritten)) return match;
      return `${prefix}${quote}${rewritten}${quote}`;
    });
  }

  // M-026 段階5: 番号が今まさに nextPath を指すと、通信せずに確かめられる時だけ true。
  function _referenceIdKeeper(provider) {
    const ids = window.MeldexReferenceIds;
    if (typeof provider?.knownPathForId !== 'function' || typeof ids?.knownPathForId !== 'function') return null;
    return (id, nextPath) => {
      const known = ids.knownPathForId(provider, id);
      if (known == null || !nextPath) return false;
      return _normalizeFolderPath(known).toLowerCase() === _normalizeFolderPath(nextPath).toLowerCase();
    };
  }

  // 参照元の索引に保存する「参照先の一覧」の作り方の版。抽出できる形式を増やしたら上げる。
  // 版の違う索引は、その参照元が移動先を参照していないとは判断できないため使わない。
  const REFERENCE_PATHS_EXTRACTOR = 3;
  // 相対リンクを持つ参照元の印。参照元自身が移動した時に相対リンクを付け直す対象を選ぶ。
  const RELATIVE_REFERENCE_MARK = './';

  const _referencePathsByRevision = new Map();
  let _referencePathCacheChars = 0;
  const _referenceCatalogDatabases = new Map();
  const _moveReferenceCatalogs = new WeakMap();

  async function _referenceCatalogTransaction(mode, operation, collection) {
    if (!globalThis.indexedDB) return null;
    try {
      const name = collection === 'sources' ? 'meldex-cloud-reference-paths-v1'
        : collection === 'backlinkSources' ? 'meldex-cloud-backlink-sources-v1'
        : collection === 'backlinkMoves' ? 'meldex-cloud-backlink-moves-v1' : 'meldex-cloud-delete-impact-v1';
      if (!_referenceCatalogDatabases.has(name)) {
        const opening = new Promise(resolve => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(collection, { keyPath: ['scope', 'path'] });
            store.createIndex('scope', 'scope');
            store.createIndex('observedAt', 'observedAt');
          };
          request.onsuccess = () => {
            const database = request.result;
            database.onversionchange = () => { database.close(); _referenceCatalogDatabases.delete(name); };
            resolve(database);
          };
          request.onerror = request.onblocked = () => resolve(null);
        });
        _referenceCatalogDatabases.set(name, opening);
      }
      const database = await _referenceCatalogDatabases.get(name);
      if (!database) return null;
      return await new Promise((resolve, reject) => {
        const transaction = database.transaction(collection, mode);
        const getResult = operation(transaction.objectStore(collection));
        transaction.onabort = () => reject(transaction.error);
        transaction.oncomplete = () => resolve(getResult?.() ?? null);
      });
    } catch {
      return null;
    }
  }

  function _readReferenceCatalog(scope, collection = 'sources') {
    return _referenceCatalogTransaction('readonly', store => {
      const request = store.index('scope').getAll(scope);
      return () => new Map(request.result.map(record => [record.path, record]));
    }, collection);
  }

  function _saveReferenceCatalog(catalogWrites, collection = 'sources') {
    return _referenceCatalogTransaction('readwrite', store => {
      for (const record of catalogWrites) store.put(record);
      const count = store.count();
      count.onsuccess = () => {
        let excess = count.result - (collection === 'backlinkSources' ? 32768 : 8192);
        if (excess <= 0) return;
        const oldest = store.index('observedAt').openKeyCursor();
        oldest.onsuccess = () => {
          const row = oldest.result;
          if (!row || excess <= 0) return;
          store.delete(row.primaryKey);
          excess -= 1;
          row.continue();
        };
      };
    }, collection);
  }

  function _rememberReferencePaths(key, path, content) {
    if (!key || !window.MeldexReferenceCodecs) return;
    const targets = new Set();
    let length = 0;
    const collect = target => {
      if (!targets.has(target)) length += target.length;
      if (length <= 16384) targets.add(target);
      return target;
    };
    _rewriteReferenceBody(path, content, collect, { onRelative: () => collect(RELATIVE_REFERENCE_MARK) });
    if (length > 16384) return;
    _referencePathCacheChars -= _referencePathsByRevision.get(key)?.length || 0;
    const paths = [...targets];
    _referencePathsByRevision.set(key, { paths, length });
    _referencePathCacheChars += length;
    while (_referencePathsByRevision.size > 8192 || _referencePathCacheChars > 2_000_000) {
      const oldest = _referencePathsByRevision.keys().next().value;
      _referencePathCacheChars -= _referencePathsByRevision.get(oldest).length;
      _referencePathsByRevision.delete(oldest);
    }
    return paths;
  }

  // An authorized, revision-bound read already has the bytes the relocation
  // index needs. Save its paths without reopening the document for indexing.
  function _recordReferenceRead(provider, filePath, snapshot) {
    if (!snapshot?.providerId || !snapshot.etag || typeof snapshot.bytes?.byteLength !== 'number'
        || snapshot.bytes.byteLength > 2 * 1024 * 1024
        || typeof provider.referenceCatalogKey !== 'function' || !_isTextLikePath(filePath)
        || /\.(?:mmap|mnot|mscn)$/i.test(filePath) || _isExcludedWorkspacePath(filePath)) return;
    const registry = window.MeldexSourceFolderRegistry;
    const path = _normalizeFolderPath(filePath);
    const parsed = registry?.parseSourcePath?.(path);
    const source = parsed ? registry.sourcePath?.(parsed.sourceId, '') : '';
    if (parsed && !source) return;
    const generation = provider._folderSnapshotGeneration;
    const scopePromise = provider.referenceCatalogKey(source).catch(() => '');
    const run = async () => {
      const scope = await scopePromise;
      if (!scope || generation !== provider._folderSnapshotGeneration) return;
      const { providerId, etag: revision, bytes } = snapshot;
      const key = JSON.stringify([scope, path, providerId, revision]);
      if (_referencePathsByRevision.has(key)) return;
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (content.startsWith('SQLite format 3\u0000')) return;
      const paths = _rememberReferencePaths(key, path, content);
      if (paths) await _saveReferenceCatalog([{ scope, path, paths, providerId, revision, extractor: REFERENCE_PATHS_EXTRACTOR, observedAt: Date.now() }]);
    };
    const start = () => { void run().catch(() => {}); };
    if (typeof globalThis.requestIdleCallback === 'function') globalThis.requestIdleCallback(start);
    else setTimeout(start, 0);
  }

  function _referenceSourcePath(root, value) {
    const path = _normalizeFolderPath(value);
    const relative = root ? path.slice(root.length + 1) : path;
    if (!path || (root && !path.toLowerCase().startsWith(root.toLowerCase() + '/'))
        || relative.split('/').some(part => !part || part.startsWith('.')) || _isExcludedWorkspacePath(path)) return '';
    return path;
  }

  function _referencePathsForListedRevision(row, previous) {
    return row.providerId && row.revision && previous && previous.providerId === row.providerId && previous.revision === row.revision
      && previous.extractor === REFERENCE_PATHS_EXTRACTOR && Array.isArray(previous.paths) && previous.paths.every(value => typeof value === 'string') ? previous.paths : null;
  }

  function _isReferenceRewriteSourcePath(path) {
    const lower = String(path || '').toLowerCase();
    return /\.(?:md|markdown|mnot|mscn|mel-board|mel-sheet|mel-scenario|mel-form|mel-map|mmap|mel-timer)$/.test(lower)
      || /\.(?:scriptnote|smart|timer)\.json$/.test(lower);
  }

  async function _listReferenceSources(provider, visit, roots) {
    if (typeof provider.listReferenceFiles !== 'function') {
      return _iterateAllWorkspaceFiles(provider, path => visit({ path }), roots);
    }
    const seen = new Set();
    for (const root of roots) {
      const rows = await provider.listReferenceFiles(root, { priority: 3 });
      const scope = rows[0]?.cacheScope;
      const listedFiles = new Set();
      for (const row of rows) {
        const listed = _referenceSourcePath(root, row.path);
        if (listed) listedFiles.add(_normalizeFolderPath(listed).toLowerCase());
      }
      const fileExists = target => listedFiles.has(_normalizeFolderPath(target).toLowerCase());
      const stored = scope ? await _readReferenceCatalog(scope) : null;
      const catalogWrites = [];
      const invalidated = [];
      const observedAt = Date.now();
      const tasks = [];
      for (const row of rows) {
        const path = _referenceSourcePath(root, row.path);
        if (!path || seen.has(path) || !_isReferenceRewriteSourcePath(path)) continue;
        seen.add(path);
        const previous = stored?.get(path);
        const storedPaths = _referencePathsForListedRevision(row, previous);
        tasks.push({
          ...row,
          path,
          storedPaths,
          fileExists,
          savePaths: scope ? paths => {
            catalogWrites.push({ scope, path, paths, providerId: row.providerId, revision: row.revision, extractor: REFERENCE_PATHS_EXTRACTOR, observedAt });
          } : undefined,
          invalidatePaths: scope ? () => {
            invalidated.push({ scope, path, paths: null, observedAt: Date.now() });
          } : undefined,
        });
      }
      let nextIdx = 0;
      const worker = async () => {
        while (nextIdx < tasks.length) {
          const task = tasks[nextIdx++];
          await visit(task);
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, tasks.length) }, worker));
      if (rows[0]?.isCurrent?.() !== false) {
        if (invalidated.length) await _saveReferenceCatalog(invalidated);
        if (catalogWrites.length) void _saveReferenceCatalog(catalogWrites);
      }
    }
  }

  function _removeMoveReferenceSource(catalog, key) {
    const previous = catalog.sources.get(key);
    if (!previous) return;
    for (const target of previous.targets) {
      const sources = catalog.targets.get(target);
      sources.delete(key);
      if (!sources.size) catalog.targets.delete(target);
      catalog.characters -= target.length;
    }
    catalog.sources.delete(key);
    catalog.unknown.delete(key);
  }

  // 移動の照合で一覧に出た全部のファイル（文書以外も）。移動したノートの相対リンクが
  // 今の場所で実在するかを、追加の通信なしで確かめる（参照更新のやり直しで二重に付け直さない）。
  function _rememberMoveReferenceFile(catalog, path) {
    if (!catalog.files) return;
    const key = _normalizeFolderPath(path).toLowerCase();
    if (!key || catalog.files.has(key)) return;
    catalog.files.add(key);
    catalog.characters += key.length;
  }

  function _forgetMoveReferenceFile(catalog, path) {
    if (!catalog.files) return;
    const key = _normalizeFolderPath(path).toLowerCase();
    if (catalog.files.delete(key)) catalog.characters -= key.length;
  }

  function _indexMoveReferenceSource(catalog, key, row, paths) {
    _removeMoveReferenceSource(catalog, key);
    const targets = [...new Set((paths || []).map(_normalizeFolderPath).filter(Boolean))];
    catalog.sources.set(key, { row, paths, targets });
    if (paths === null) catalog.unknown.add(key);
    for (const target of targets) {
      if (!catalog.targets.has(target)) catalog.targets.set(target, new Set());
      catalog.targets.get(target).add(key);
      catalog.characters += target.length;
    }
  }

  async function _visitMoveReferenceSources(provider, roots, mappings, visit) {
    if (typeof provider.referenceFileChanges !== 'function') return _listReferenceSources(provider, visit, roots);
    let current = _moveReferenceCatalogs.get(provider);
    if (!current) {
      current = { roots: new Map(), busy: false };
      _moveReferenceCatalogs.set(provider, current);
    }
    if (current.busy) return _listReferenceSources(provider, visit, roots);
    current.busy = true;
    const seen = new Set();
    try {
      for (const root of roots) {
        const previous = current.roots.get(root);
        current.roots.delete(root);
        let update = await provider.referenceFileChanges(root, previous?.cursor || '', { priority: 3 });
        if (update.continued && (!previous || update.scope !== previous.scope)) {
          update = await provider.referenceFileChanges(root, '', { priority: 3 });
        }
        if (update.continued && (!previous || update.scope !== previous.scope)) throw new Error('参照索引の範囲を照合できません');
        if (!update.isCurrent()) throw new Error('参照の照合中にDropboxの保存先が変更されました');
        const catalog = update.continued ? previous : {
          scope: update.scope, sources: new Map(), targets: new Map(), unknown: new Set(), characters: 0, files: new Set(),
        };
        const stored = !update.continued && update.scope ? await _readReferenceCatalog(update.scope) : null;
        for (const path of update.deletedPaths) {
          _removeMoveReferenceSource(catalog, _normalizeFolderPath(path).toLowerCase());
          _forgetMoveReferenceFile(catalog, _referenceSourcePath(root, path) || path);
        }
        for (const entry of update.rows) {
          const path = _referenceSourcePath(root, entry.path);
          if (path) _rememberMoveReferenceFile(catalog, path);
          if (!path || !_isReferenceRewriteSourcePath(path) || !_isTextLikePath(path)) continue;
          const paths = _referencePathsForListedRevision(entry, stored?.get(path));
          _indexMoveReferenceSource(catalog, path.toLowerCase(), { ...entry, path }, paths);
        }
        const candidates = new Set(catalog.unknown);
        for (const { oldPath, isFolder } of mappings) {
          for (const key of catalog.targets.get(oldPath) || []) candidates.add(key);
          if (isFolder) {
            for (const [target, keys] of catalog.targets) {
              if (target.startsWith(oldPath + '/')) for (const key of keys) candidates.add(key);
            }
          }
        }
        // 移動した文書自身の相対リンクは、元の場所から解いて付け直す。印の付いた参照元だけを読む。
        for (const { newPath, isFolder } of mappings) {
          const moved = _normalizeFolderPath(newPath).toLowerCase();
          if (!moved) continue;
          const consider = (key, source) => {
            if (source?.targets?.includes(RELATIVE_REFERENCE_MARK)) candidates.add(key);
          };
          consider(moved, catalog.sources.get(moved));
          if (isFolder) {
            for (const [key, source] of catalog.sources) if (key.startsWith(moved + '/')) consider(key, source);
          }
        }
        const writes = [], invalidated = [];
        const tasks = [];
        for (const key of candidates) {
          const source = catalog.sources.get(key);
          if (!source) continue;
          const { row, paths } = source;
          if (seen.has(row.path)) continue;
          seen.add(row.path);
          tasks.push({ key, row, paths });
        }
        let nextIdx = 0;
        const worker = async () => {
          while (nextIdx < tasks.length) {
            const { key, row, paths } = tasks[nextIdx++];
            await visit({
              ...row,
              storedPaths: paths,
              fileExists: catalog.files ? target => catalog.files.has(_normalizeFolderPath(target).toLowerCase()) : undefined,
              isCurrent: update.isCurrent,
              savePaths: next => {
                _indexMoveReferenceSource(catalog, key, row, next);
                if (update.scope) {
                  writes.push({
                    scope: update.scope,
                    path: row.path,
                    paths: next,
                    providerId: row.providerId,
                    revision: row.revision,
                    extractor: REFERENCE_PATHS_EXTRACTOR,
                    observedAt: Date.now(),
                  });
                }
              },
              invalidatePaths: () => {
                // Dropbox's recursive cursor may not show our just-committed write
                // yet. An immediate Undo must check this source against its bytes.
                _indexMoveReferenceSource(catalog, key, { ...row, requireReferenceRead: true }, null);
                if (update.scope) invalidated.push({ scope: update.scope, path: row.path, paths: null, observedAt: Date.now() });
              },
            });
          }
        };
        await Promise.all(Array.from({ length: Math.min(6, tasks.length) }, worker));
        if (!update.isCurrent()) throw new Error('参照の照合中にDropboxの保存先が変更されました');
        if (update.scope && update.cursor) {
          if (invalidated.length) await _saveReferenceCatalog(invalidated);
          if (writes.length) void _saveReferenceCatalog(writes);
          if (catalog.sources.size <= 32768 && catalog.characters <= 8_000_000) {
            catalog.cursor = update.cursor;
            current.roots.set(root, catalog);
            if (current.roots.size > 8) current.roots.delete(current.roots.keys().next().value);
          }
        }
      }
    } finally {
      current.busy = false;
    }
  }

  // 参照元自身が今回の移動で動いた場合の元の場所（相対リンクの起点）。動いていなければ空。
  function _movedSourceOldPath(mappings, path) {
    const current = _normalizeFolderPath(path);
    for (const { oldPath, newPath, isFolder } of mappings) {
      const from = _normalizeFolderPath(oldPath), to = _normalizeFolderPath(newPath);
      if (!from || !to || from === to) continue;
      if (current === to) return from;
      if (isFolder && current.startsWith(to + '/')) return from + current.slice(to.length);
    }
    return '';
  }

  async function _relocateReferenceSources(provider, roots, mappings, rewritePath, { verifyMoveLocation } = {}) {
    const rewrittenPaths = [];
    let failedCount = 0;
    const seenLocations = new Set();
    const scanRoots = roots.filter(root => {
      if (typeof provider._dropboxLocation !== 'function') return true;
      const { path, namespaceKind } = provider._dropboxLocation(root) || {};
      if (typeof path !== 'string' || !namespaceKind) return true;
      const key = JSON.stringify([namespaceKind, path.replace(/\/+$/, '').toLowerCase()]);
      if (seenLocations.has(key)) return false;
      seenLocations.add(key);
      return true;
    });
    if (mappings.length) await _visitMoveReferenceSources(provider, scanRoots, mappings, async row => {
      if (!_isReferenceRewriteSourcePath(row.path) || !_isTextLikePath(row.path)) return;
      try {
        if (row.isCurrent?.() === false) throw new Error('参照の照合中にDropboxの保存先が変更されました');
        const key = row.cacheScope && row.providerId && row.revision
          && JSON.stringify([row.cacheScope, row.path, row.providerId, row.revision]);
        const recorded = !row.requireReferenceRead && key && _referencePathsByRevision.get(key);
        const confirmedPaths = recorded?.paths || row.storedPaths;
        const sourceOldPath = _movedSourceOldPath(mappings, row.path);
        const rebaseRelative = !!sourceOldPath && !!confirmedPaths?.includes(RELATIVE_REFERENCE_MARK);
        if (confirmedPaths && !rebaseRelative && confirmedPaths.every(target => rewritePath(target) === target)) {
          if (recorded && !row.storedPaths) row.savePaths?.(confirmedPaths);
          return;
        }
        // A separate folder view may omit a file supplied by the recursive catalog.
        const snapshotOptions = { includeIdentity: !!row.providerId, skipMissingGuard: true, priority: 3 };
        const isPackage = /\.(?:mmap|mnot|mscn)$/i.test(row.path);
        const packageCodec = window.MeldexDocumentPackage;
        const readOriginal = async snapshot => {
          if (isPackage) {
            if (!snapshot?.revision || !packageCodec) throw new Error('参照元文書の版を照合できません');
            if (row.providerId && snapshot.providerId !== row.providerId) throw new Error('参照元ファイルの実体が変わりました');
            const { content } = await packageCodec.decode(row.path, snapshot.bytes, { includeAttachments: false, hydrateImages: false });
            return content;
          }
          if (snapshot && row.providerId && snapshot.providerId !== row.providerId) throw new Error('参照元ファイルの実体が変わりました');
          if (snapshot) {
            const ascii = new TextDecoder('ascii');
            if (snapshot.bytes.length >= 15 && ascii.decode(snapshot.bytes.subarray(0, 15)) === 'SQLite format 3') return null;
            try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes); }
            catch { return null; }
          }
          const text = await _readTextSafe(provider, row.path, '');
          if (text.startsWith('SQLite format 3\u0000')) return null;
          return text;
        };
        let snapshot = typeof provider.readBytesSnapshot === 'function'
          ? await provider.readBytesSnapshot(row.path, {
            ...snapshotOptions, ...(row.requireReferenceRead ? {} : { listedRow: row }),
          }) : isPackage && typeof provider.readBytesFresh === 'function' ? await provider.readBytesFresh(row.path) : null;
        let original = await readOriginal(snapshot);
        if (original === null) {
          if (snapshot?.revision === row.revision) row.savePaths?.([]);
          return;
        }
        const proofPaths = verifyMoveLocation ? new Set() : null;
        const rewrite = proofPaths ? path => rewritePath(path, target => proofPaths.add(target)) : rewritePath;
        const keepById = _referenceIdKeeper(provider);
        let next = _rewriteReferenceBody(row.path, original, rewrite, { sourceOldPath, exists: row.fileExists, keepById });
        if (snapshot?.reusedListedRevision && next !== original) {
          // A cached revision can rule out an edit. Recheck the live object before writing.
          proofPaths?.clear();
          snapshot = await provider.readBytesSnapshot(row.path, snapshotOptions);
          original = await readOriginal(snapshot);
          if (original === null) return;
          next = _rewriteReferenceBody(row.path, original, rewrite, { sourceOldPath, exists: row.fileExists, keepById });
        }
        if (next === original) {
          if (snapshot?.revision === row.revision) {
            const paths = _rememberReferencePaths(key, row.path, original);
            if (paths) row.savePaths?.(paths);
          }
          return;
        }
        await _requireUnlockedPath(provider, row.path, { action: 'reference-relocate' });
        if (row.isCurrent?.() === false) throw new Error('参照の保存中にDropboxの保存先が変更されました');
        try {
          if (verifyMoveLocation) await verifyMoveLocation([...proofPaths]);
          if (snapshot && typeof provider.uploadBytesConditional === 'function') {
            let bytes;
            if (isPackage) {
              if (/\.mmap$/i.test(row.path)) window.MeldexMapDocument?.parse(next);
              const { attachments } = await packageCodec.decode(row.path, snapshot.bytes, { hydrateImages: false });
              bytes = await packageCodec.encode(row.path, next, attachments);
            } else bytes = new TextEncoder().encode(next);
            await provider.uploadBytesConditional(row.path, bytes, snapshot.revision);
          } else {
            if (verifyMoveLocation || isPackage) throw new Error('条件付きの参照保存を利用できません');
            await provider.writeText(row.path, next);
          }
          if (verifyMoveLocation) await verifyMoveLocation([...proofPaths]);
        } finally {
          // A lost response can follow a committed write. The old projection
          // cannot establish what a retry or immediate Undo should see.
          if (key) {
            _referencePathCacheChars -= _referencePathsByRevision.get(key)?.length || 0;
            _referencePathsByRevision.delete(key);
          }
          row.invalidatePaths?.();
        }
        rewrittenPaths.push(row.path);
      } catch {
        failedCount += 1;
      }
    });
    return { rewritten_count: rewrittenPaths.length, failed_count: failedCount,
      rewritten_paths: rewrittenPaths.slice(0, 50), truncated: rewrittenPaths.length > 50 };
  }

  // 読み取り専用。本文のパスや番号の例示は参照ではない。番号は対応する設定項目でだけ使う。
  function _collectBacklinkReferences(filePath, content, visit) {
    const codecs = window.MeldexReferenceCodecs;
    const collect = path => { visit(path); return path; };
    const walk = (value, key, parent) => {
      if (typeof value === 'string') {
        if (key === 'text' && /\.(mscn|mel-scenario|scriptnote\.json)$/i.test(filePath)) {
          codecs.scenarioManualLinkTargets(value).forEach(collect);
        } else if (codecs.isJsonReferencePathKey(key) || codecs.isSheetRelationTargetKey(key)) {
          const id = key === 'path' ? parent.dropbox_id || parent.cloud_id
            : key === 'default_form_path' ? parent.default_form_id
            : key === 'relationDb' || key === 'relation_db' ? parent.relationDbId || parent.relation_db_id : '';
          visit(value, id);
        }
      } else if (Array.isArray(value)) {
        value.forEach(item => walk(item, key, parent));
      } else if (value && typeof value === 'object') {
        for (const [name, field] of Object.entries(value)) walk(field, name, value);
      }
    };
    if (/\.mmap$/i.test(filePath)) {
      _visitMapPackageReferences(content, ref => visit(ref.path));
      return;
    }
    if (/\.(mscn|mel-scenario|scriptnote\.json|mel-form)$/i.test(filePath)
        || (!/\.(md|markdown|mnot|mel-board)$/i.test(filePath) && /^\s*[{[]/.test(content))) {
      walk(JSON.parse(content), '', {});
      return;
    }
    const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    let body = content;
    if (header) {
      body = content.slice(header[0].length);
      let fields = header[1];
      if (/\.mel-board$/i.test(filePath)) {
        codecs.visitBoardReferences(fields, body, visit);
        fields = fields.replace(/^(?:links|linkIds|imageIds):[ \t]*\r?$(?:\n[ \t]+[^\n]*)*/gm, '');
        body = body.replace(/^#[ \t]+\[img\].*$/gm, '');
      }
      if (fields.trim()) {
        const {value, lossy} = window.MeldexCloudFrontmatterLite.parseYamlDocument(fields);
        if (lossy) throw new Error('参照元の設定を解析できません');
        walk(value, '', {});
      }
    }
    codecs.rewriteDocumentReferences(body, { sourcePath: filePath, rewritePath: collect, json: false });
  }

  // 本文と独立した解析結果だけを保持する。対象の実在・移動先の解決は
  // 毎回今回の一覧で行う。失敗や版の不明な行を「参照なし」として記憶しない。
  const backlinkSources = new WeakMap();
  function backlinkCache(provider) {
    const generation = provider._folderSnapshotGeneration;
    let cache = backlinkSources.get(provider);
    if (!cache || cache.generation !== generation) {
      cache = { generation, rows: new Map(), size: 0 };
      backlinkSources.set(provider, cache);
    }
    return cache;
  }

  function rememberBacklinkSource(cache, filePath, meta, references) {
    if (!meta.cacheScope || !meta.providerId || !meta.revision || meta.isCurrent?.() === false) return;
    const size = references.reduce((sum, [path, id]) => sum + path.length + (id?.length || 0) + 32,
      filePath.length + meta.cacheScope.length + 96);
    if (!Number.isFinite(size) || size > 65536) return;
    const previous = cache.rows.get(filePath);
    if (previous) {
      cache.size -= previous.size;
      cache.rows.delete(filePath);
    }
    cache.rows.set(filePath, { scope: meta.cacheScope, id: meta.providerId, revision: meta.revision, references, size });
    cache.size += size;
    while (cache.rows.size > 32768 || cache.size > 12000000) {
      const path = cache.rows.keys().next().value;
      cache.size -= cache.rows.get(path).size;
      cache.rows.delete(path);
    }
  }

  // 全件走査1回分の控え。本文は持たず、解析済みの参照と照合用の表だけを保持する。
  // 控えを作る走査では、その時の対象自身も参照元として読む（別の対象を選んだ時に使う）。
  // 保存先の世代・走査範囲・各ルートの一覧のどれかが前回と違えば使わない。
  // 対象を選び直すたびに全ファイルをなめ直さないためのもの（2026-12-22 実測: 2万件・解析済みでも
  // 1回 560〜860ms、1フレーム 365〜800ms 停止していた）。
  const backlinkScans = new WeakMap();
  function newBacklinkScan(generation, roots) {
    return { generation, rootsKey: JSON.stringify(roots), cursors: new Map(), guards: [],
      occupied: null, identities: null, ambiguous: new Set(), keyIds: new Map(), paths: new Map(), listed: new Map(),
      sources: new Map(), byHint: new Map(), byRefId: new Map(), dangling: new Set(),
      volatile: new Map(), blocked: [] };
  }

  // 照会は、前回の全件走査の控えがあればそれで照合し（reuse）、無ければ全件を走査して控え（scan）を作る。
  // 各ルートへ「前回の位置からの変更分」を1回ずつ尋ね（通信回数は全件走査の時と同じ）、少数の変更は
  // 控えへ反映して使い続ける。1件変わるたびに控えを捨てると、そのつど一覧の取り直しと全件の照合になる
  // （2026-12-22 実測: 2万件で外部の1件追加後の照会が 1.1〜1.3秒・一覧の通信13〜14回）。
  // 他の処理が一覧を進めていて差分を確かめられない時、変更が多い時、同じ実体が複数の場所に見えていた時は
  // 控えを捨てて全件を走査し直す。
  const BACKLINK_SCAN_PATCH_LIMIT = 256;
  // 一覧の1行が前回と同じか（実体・版・読み取りの可否）を見分ける印。
  const listedRowMark = row => `${row.providerId}:${row.revision}:${row.restricted ? 1 : 0}${row.downloadBlocked ? 1 : 0}`;
  function listedRowMarks(rows) {
    const marks = new Map();
    for (const row of rows) marks.set(row.path, listedRowMark(row));
    return marks;
  }
  // 保存先が変更分ではなく一覧の全体を返した時（一覧の取り直し、他の処理が位置を進めていた時）は、
  // 控えた一覧と突き合わせて変わった行だけを取り出す。通信もファイルの読み直しも増えない。
  async function listedRowChanges(before, rows) {
    const marks = new Map(), changed = [];
    for (const row of rows) {
      if (_workSliceSpent()) await _yieldWorkSlice();
      const mark = listedRowMark(row);
      marks.set(row.path, mark);
      if (before.get(row.path) !== mark) changed.push(row);
    }
    const deletedPaths = [];
    if (marks.size - changed.length < before.size) {
      for (const path of before.keys()) if (!marks.has(path)) deletedPaths.push(path);
    }
    return { rows: changed, deletedPaths, marks };
  }
  // 開いたパネルの照会はバックグラウンドの一覧を待たせない（優先度1）。次回に変更分を確かめる位置と行の印を控える。
  function noteBacklinkListing(scan, root, listing) {
    if (!listing?.cursor || !listing.scope) return;
    scan.cursors.set(root, [listing.cursor, listing.scope]);
    scan.listed.set(root, listedRowMarks(listing.rows));
  }
  async function currentBacklinkScan(provider, roots, generation) {
    const scan = backlinkScans.get(provider);
    if (!scan) return null;
    const drop = () => { if (backlinkScans.get(provider) === scan) backlinkScans.delete(provider); return null; };
    if (typeof provider.referenceFileChanges !== 'function') return null;
    if (scan.generation !== generation || scan.rootsKey !== JSON.stringify(roots)) return drop();
    const changes = [], cursors = [];
    let changed = 0;
    for (const root of roots) {
      const [cursor, scope] = scan.cursors.get(root) || [];
      let change;
      try { change = cursor && await provider.referenceFileChanges(root, cursor, { priority: 1 }); }
      catch { return drop(); }
      if (!change || change.scope !== scope || !change.cursor || !scan.listed.has(root)) return drop();
      if (change.continued !== true) {
        if (change.missing || change.isCurrent?.() === false) return drop();
        change = { ...change, ...await listedRowChanges(scan.listed.get(root), change.rows), exact: true };
      }
      if (change.rows.length || change.deletedPaths.length) {
        changed += change.rows.length + change.deletedPaths.length;
        if (changed > BACKLINK_SCAN_PATCH_LIMIT || scan.ambiguous.size) return drop();
        changes.push([root, change]);
      }
      cursors.push([root, [change.cursor, scope]]);
    }
    if (generation !== provider._folderSnapshotGeneration || scan.guards.some(isCurrent => !isCurrent())
        || backlinkScans.get(provider) !== scan) return drop();
    for (const [root, cursor] of cursors) scan.cursors.set(root, cursor);
    // 反映の途中で失敗した控えは使わない。反映し終えた照会が最後に控え直す。
    if (changes.length) backlinkScans.delete(provider);
    scan.changes = changes;
    return scan;
  }

  // 複数選択でも列挙・本文の取得は1回。選択された別のファイルからの参照も含める。
  function _backlinkGroups(provider, request, moves, deleted) {
    const byPath = new Map(), byId = new Map();
    let occupied = new Set();
    const listedTargets = new Map();
    let identities = new Map();
    const ambiguous = new Set();
    let listingIncomplete = false;
    const targets = [];
    // 同じパスの照合キーは1回の照会で何度も要る（一覧・参照元・控え）。保存先の対応が
    // 変われば照会ごと 409 でやり直すので、照会の間は使い回してよい。
    const pathKeys = new Map();
    const keyFor = path => {
      let key = pathKeys.get(path);
      if (key === undefined) pathKeys.set(path, key = _folderLinkPathKey(provider, path) || _normalizeFolderPath(path));
      return key;
    };
    // ツリーはDropboxルート付き、文書は保存先相対。名前空間を含む一覧と
    // 同じキーで照合し、同じ旧名に異なる実体の記録が残る場合は追跡しない。
    // 削除済みの行は照合専用。現在の一覧に同じIDがあればそちらを優先する。
    const removed = new Map();
    for (const [path, id] of deleted) {
      const key = _folderLinkPathKey(provider, path);
      if (key) removed.set(id, removed.has(id) && removed.get(id) !== key ? '' : key);
    }
    const movedFiles = new Map();
    for (const [oldPath, id] of moves || []) {
      const key = keyFor(oldPath);
      movedFiles.set(key, movedFiles.has(key) && movedFiles.get(key) !== id ? '' : id);
    }
    let partial = false;
    const scope = provider._folderSnapshotGeneration;
    for (const raw of request.targets) {
      if (raw?.kind === 'folder') continue;
      if (!raw || typeof raw.path !== 'string') { partial = true; continue; }
      const path = _normalizeFolderPath(raw.path || '');
      const group = { target: { path: raw.path || '', kind: raw.kind || 'file',
        scopeId: raw.scopeId || '', assetId: raw.assetId || '' }, items: [] };
      targets.push(group);
      if (!path) { partial = true; continue; }
      const key = keyFor(path);
      if (!byPath.has(key)) byPath.set(key, []);
      byPath.get(key).push(group);
      const id = window.MeldexReferenceIds?.knownIdForPath?.(provider, path);
      if (id) {
        if (byId.has(id) && byId.get(id) !== path) {
          ambiguous.add(id);
          partial = true;
        }
        byId.set(id, path);
      }
    }
    function addSource(filePath, references) {
      const counts = new Map();
      const source = keyFor(filePath);
      references.forEach(([value, id]) => {
        // 移動前のパスが別のファイルに再利用されても、同じ欄に記録された番号を優先する。
        const hint = _normalizeFolderPath(value);
        if (id && ambiguous.has(id)) return;
        const resolved = byId.get(id) || window.MeldexReferenceIds?.knownPathForId?.(provider, id);
        if (window.MeldexReferenceIds?.isDropboxId?.(id) && !resolved && byPath.has(keyFor(hint))) {
          const actual = window.MeldexReferenceIds?.knownIdForPath?.(provider, hint);
          if (actual && actual !== id) return;
        }
        // Cloudの改名では本文に旧パスが残る。同じ一覧で旧名が空き、対象の実体も
        // 確認できた場合だけ追跡する。照会中に別の読込や対応表の更新は行わない。
        let path = keyFor(resolved || hint);
        if (!id && !listingIncomplete && !occupied.has(path) && !byPath.has(path)) {
          const movedId = moves ? movedFiles.get(path) : window.MeldexCloudPathAlias?.knownMovedFileId?.(provider, hint);
          if (movedId && ambiguous.has(movedId)) return;
          if (movedId && listedTargets.has(movedId)) path = listedTargets.get(movedId);
          else if (movedId && removed.has(movedId)) {
            const missing = removed.get(movedId);
            if (missing && !occupied.has(missing) && byPath.has(missing)
                && path.split(':', 1)[0] === missing.split(':', 1)[0]) path = missing;
          }
        }
        if (path !== source && byPath.has(path)) counts.set(path, (counts.get(path) || 0) + 1);
      });
      for (const [path, count] of counts) {
        const item = { source_path: filePath, display_name: _displayLabelForPath(filePath, ''),
          exists: true, entry_type: '', occurrence_count: count, link_type: 'body',
          locations: count <= 2 ? Array.from({ length: count }, () => ({ link_type: 'body', location: '' })) : [] };
        for (const group of byPath.get(path)) group.items.push(item);
      }
    }
    return {
      hasTargets: byPath.size > 0,
      observeFile(filePath, providerId, scan) {
        const key = keyFor(filePath);
        occupied.add(key);
        if (providerId) {
          removed.delete(providerId);
          if (identities.has(providerId) && identities.get(providerId) !== key) {
            ambiguous.add(providerId);
            scan?.ambiguous.add(providerId);
            partial = true;
          }
          identities.set(providerId, key);
          if (scan) {
            if (!scan.keyIds.has(key)) scan.keyIds.set(key, new Set());
            scan.keyIds.get(key).add(providerId);
          }
        }
        scan?.paths.set(key, filePath);
        if (providerId && byPath.has(key)) listedTargets.set(providerId, key);
      },
      // 一覧の全行を見終えた後に呼ぶ。対象に依存しない照合用の表を控えへ渡す。
      listed(scan) {
        scan.occupied = occupied;
        scan.identities = identities;
      },
      // 控えの表をこの照会の照合に使う。以後の observeFile・record は控えを直接更新する。
      attach(scan) {
        occupied = scan.occupied;
        identities = scan.identities;
      },
      // 変更・削除された場所の記録を控えから外す。tree はフォルダごと消えた場合（配下も外す）。
      forget(scan, path, tree) {
        const base = keyFor(path);
        const keys = [base];
        if (tree) for (const key of scan.occupied) if (key.startsWith(base + '/')) keys.push(key);
        for (const key of keys) {
          if (!scan.occupied.delete(key)) continue;
          for (const id of scan.keyIds.get(key) || []) if (scan.identities.get(id) === key) scan.identities.delete(id);
          scan.keyIds.delete(key);
          // この場所を指していた参照は行き先を失う。移動の追跡で拾えるよう候補へ戻す。
          scan.byHint.get(key)?.forEach(source => scan.dangling.add(source));
          const source = scan.paths.get(key);
          scan.paths.delete(key);
          for (const [value, id] of scan.sources.get(source) || []) {
            scan.byHint.get(keyFor(_normalizeFolderPath(value)))?.delete(source);
            if (id) scan.byRefId.get(id)?.delete(source);
          }
          scan.sources.delete(source);
          scan.dangling.delete(source);
          scan.volatile.delete(source);
          if (scan.blocked.includes(source)) scan.blocked = scan.blocked.filter(blocked => blocked !== source);
        }
      },
      // 解析できた参照元を、参照先の候補ごとに引けるよう控える。照合は毎回 addSource が行う。
      record(scan, filePath, references) {
        scan.sources.set(filePath, references);
        const put = (map, key) => {
          if (!map.has(key)) map.set(key, new Set());
          map.get(key).add(filePath);
        };
        for (const [value, id] of references) {
          const key = keyFor(_normalizeFolderPath(value));
          put(scan.byHint, key);
          if (id) put(scan.byRefId, id);
          else if (!occupied.has(key)) scan.dangling.add(filePath);
        }
      },
      // 控えが今の一覧と合っている時（変更分の反映後を含む）に使う。今回の対象を指し得る参照元だけを返す。
      // 候補は広めに取り、採否は addSource が全件走査の時と同じ条件で決める。
      adopt(scan) {
        this.attach(scan);
        for (const id of scan.ambiguous) ambiguous.add(id);
        if (scan.ambiguous.size) partial = true;
        for (const id of [...removed.keys()]) if (scan.identities.has(id)) removed.delete(id);
        const found = new Set();
        const take = sources => sources?.forEach(path => found.add(path));
        for (const key of byPath.keys()) {
          for (const id of scan.keyIds.get(key) || []) listedTargets.set(id, key);
          take(scan.byHint.get(key));
        }
        for (const [id, sources] of scan.byRefId) {
          if (ambiguous.has(id)) continue;
          const resolved = byId.get(id) || window.MeldexReferenceIds?.knownPathForId?.(provider, id);
          if (resolved && byPath.has(keyFor(resolved))) take(sources);
        }
        if (!moves) take(scan.dangling);
        else for (const [oldKey, movedId] of movedFiles) {
          if (movedId && (listedTargets.has(movedId) || removed.has(movedId))) take(scan.byHint.get(oldKey));
        }
        return found;
      },
      needsSource: path => byPath.size > 1 || (byPath.size === 1 && !byPath.has(keyFor(path))),
      missingRoot: () => { listingIncomplete = partial = true; },
      incomplete: () => { partial = true; },
      addSource,
      finish(roots) {
        if (scope !== provider._folderSnapshotGeneration) {
          throw Object.assign(new Error('参照の照合中にDropboxの保存先が変更されました'), { status: 409 });
        }
        for (const group of targets) {
          const path = group.target.path;
          // 参照元の exists はそのまま。今回列挙した範囲のパスだけを照合する。
          if (!partial && group.items.length && !group.target.assetId && !occupied.has(keyFor(path))
              && roots?.some(root => _referenceSourcePath(root, path))) group.target_missing = true;
          group.items.sort((a, b) => a.source_path.localeCompare(b.source_path, 'ja'));
        }
        return { ok: true, selectionRevision: request.selectionRevision, targets,
          coverage: { status: partial ? 'partial' : 'complete', mode: 'live-scan' } };
      },
    };
  }

  // 端末上の解析結果は、現在アクセスできる一覧の同じID・版・パスに限って読む。
  // 古い索引だけでファイルの存在や欠落は判定しない。本文・添付は永続化しない。
  function currentBacklinkSource(row, meta) {
    return row && row.scope === meta.cacheScope && row.id === meta.providerId
      && row.revision === meta.revision && meta.isCurrent?.() !== false;
  }

  async function readBacklinkBatch(batch, cache) {
    const missing = batch.filter(([path, meta]) => !meta.restricted && meta.cacheScope && meta.providerId && meta.revision
      && meta.isCurrent && !currentBacklinkSource(cache.rows.get(path), meta));
    if (!missing.length) return;
    const rows = await _referenceCatalogTransaction('readonly', store => {
      const reads = missing.map(([path, meta]) => store.get([meta.cacheScope, path]));
      return () => reads.map(read => read.result);
    }, 'backlinkSources');
    rows?.forEach((row, index) => {
      const [path, meta] = missing[index];
      if (row?.path !== path || !currentBacklinkSource(row, meta) || !Array.isArray(row.references)
          || !row.references.every(pair => Array.isArray(pair) && pair.length === 2
            && typeof pair[0] === 'string' && (pair[1] == null || typeof pair[1] === 'string'))) return;
      rememberBacklinkSource(cache, path, meta, row.references);
      const saved = cache.rows.get(path);
      if (saved?.references === row.references) saved.contentHash = row.contentHash;
    });
  }

  // 同じ保存場所を指す走査ルートは1つにまとめる。
  async function _backlinkScanRoots(provider, onIncomplete) {
    const physical = new Map();
    for (const root of await _workspaceScanRoots(provider, onIncomplete)) {
      const key = _folderLinkPathKey(provider, root) || root;
      if (!physical.has(key)) physical.set(key, root);
    }
    return [...physical.values()];
  }

  // 同じフォルダ・同じ内容のMarkdownは1件だけ読み、残りは同じ解析結果を使う。
  // 代表（本文を読む1件。端末の索引に残るのもこの1件）は一覧の並び順に依らず同じファイルにする。
  // 並び順で代表が変わると、再起動のたびに索引に無い別のファイルを読み直していた
  // （2026-12-22 実測: 同一内容100種・2万件で再起動後に83件を再ダウンロード）。
  function joinIdenticalSource(listed, identical, filePath, meta) {
    const key = JSON.stringify([meta.cacheScope, _dirname(filePath), meta.size, meta.contentHash]);
    const slot = identical.get(key);
    if (slot === undefined) {
      identical.set(key, listed.length);
      return false;
    }
    const [first, firstMeta] = listed[slot];
    if (filePath < first) {
      meta.peers = firstMeta.peers || [];
      delete firstMeta.peers;
      meta.peers.push([first, firstMeta]);
      listed[slot] = [filePath, meta];
    } else (firstMeta.peers ||= []).push([filePath, meta]);
    return true;
  }

  async function _queryBacklinks(provider, targetPath, request, onProgress) {
    const generation = provider._folderSnapshotGeneration;
    const deleted = new Map();
    const moves = request && await window.MeldexCloudPathAlias?.backlinkMoves?.(provider, deleted);
    if (generation !== provider._folderSnapshotGeneration) {
      throw Object.assign(new Error('参照の照合中にDropboxの保存先が変更されました'), { status: 409 });
    }
    const groups = request ? _backlinkGroups(provider, request, moves, deleted) : null;
    if (groups && !groups.hasTargets) return groups.finish();
    const normalizedTarget = _normalizeFolderPath(targetPath);
    const items = [];
    // One recursive Dropbox listing per root, not one request per folder (M-031).
    const listed = [];
    // 同じ Dropbox ファイルが保管庫と登録ルートの両方に現れても、一度しか読まない。
    const seen = groups && new Set();
    // 同じ一覧・フォルダで内容の一致が確認できたMarkdownだけ解析を共有する。
    // 相対参照の起点、名前空間、取得権限の異なる行はまとめない。
    const identical = new Map();
    const listingGuards = new Set();
    let scan = null, reuse = null;
    let roots;
    if (groups) {
      roots = await _backlinkScanRoots(provider, groups.missingRoot);
      reuse = await currentBacklinkScan(provider, roots, generation);
      if (!reuse && typeof provider.referenceFileChanges === 'function') scan = newBacklinkScan(generation, roots);
    }
    if (!reuse) await _forEachWorkspaceFile(provider, async (filePath, meta) => {
      if (groups && meta?.isCurrent) listingGuards.add(meta.isCurrent);
      groups?.observeFile(filePath, meta?.providerId, scan);
      if (_isReferenceRewriteSourcePath(filePath) && _isTextLikePath(filePath)
          && (groups ? scan || groups.needsSource(filePath) : filePath !== normalizedTarget)) {
        if (seen) {
          const key = meta?.providerId || _folderLinkPathKey(provider, filePath) || filePath;
          if (seen.has(key)) return;
          seen.add(key);
        }
        // ダウンロード不可に変わった行は同じ版でも端末の索引から復元しない。
        if (groups && meta?.downloadBlocked) {
          if (groups.needsSource(filePath)) groups.incomplete();
          scan?.blocked.push(filePath);
          return;
        }
        if (groups && !meta?.restricted && meta?.cacheScope && meta.providerId && meta.revision && meta.readBytes
            && meta.isCurrent?.() && /\.md$/i.test(filePath) && /^[0-9a-f]{64}$/.test(meta.contentHash)) {
          if (joinIdenticalSource(listed, identical, filePath, meta)) return;
        }
        listed.push([filePath, meta || {}]);
      }
    }, roots, groups ? 1 : undefined, !groups, scan && noteBacklinkListing.bind(null, scan));
    if (scan) groups.listed(scan);
    const cache = groups && backlinkCache(provider);
    const writes = [];
    const visit = async (filePath, meta) => {
      if (groups && meta.isCurrent?.() === false)
        throw Object.assign(new Error('参照の照合中にDropboxの保存先が変更されました'), { status: 409 });
      const cached = cache && cache.rows.get(filePath);
      if (!meta.restricted && currentBacklinkSource(cached, meta)) {
        settle(filePath, meta, cached.references);
        return cached.contentHash && cached.contentHash === meta.contentHash ? cached.references : null;
      }
      // A file just seen in the recursive listing is read without listing its folder again.
      const isMapPackage = /\.mmap$/i.test(filePath);
      const isPackage = isMapPackage || /\.(?:mnot|mscn)$/i.test(filePath);
      let content, confirmedHash = '';
      if (groups && meta.readBytes) {
        try {
          const read = await meta.readBytes();
          if ((read.providerId && meta.providerId && read.providerId !== meta.providerId)
              || (meta.revision && read.revision !== meta.revision)) {
            unsettled(filePath, meta);
            return;
          }
          if (meta.contentHash && read.contentHash === meta.contentHash && read.providerId === meta.providerId
              && read.bytes.byteLength === meta.size && meta.isCurrent?.()) confirmedHash = meta.contentHash;
          content = isPackage
            ? (await window.MeldexDocumentPackage.decode(filePath, read.bytes, { includeAttachments: false, hydrateImages: false })).content
            : new TextDecoder().decode(read.bytes);
        } catch { unsettled(filePath, meta); return; }
      } else if (isPackage) {
        const codec = window.MeldexDocumentPackage;
        try {
          content = meta.readBytes
            ? (await codec.decode(filePath, (await meta.readBytes()).bytes, { includeAttachments: false, hydrateImages: false })).content
            : await codec.readText(provider, filePath);
        } catch { if (groups) unsettled(filePath, meta); return; }
      } else if (groups) {
        try { content = await provider.readText(filePath); }
        catch { unsettled(filePath, meta); return; }
      } else content = meta.readText ? await meta.readText().catch(() => '') : await _readTextSafe(provider, filePath, '');
      if (!content) {
        // 空の本文に参照は無い。次回も同じ版なら読み直さない。
        if (scan && !meta.restricted) groups.record(scan, filePath, []);
        return;
      }
      if (groups) {
        try {
          const references = [];
          _collectBacklinkReferences(filePath, content, (path, id) => references.push([path, id]));
          settle(filePath, meta, references);
          if (!meta.restricted) rememberBacklinkSource(cache, filePath, meta, references);
          const row = cache.rows.get(filePath);
          if (confirmedHash && row?.references === references) row.contentHash = confirmedHash;
          if (!meta.restricted && meta.isCurrent && meta.readBytes && row?.references === references && row.size <= 4096) {
            writes.push({ ...row, path: filePath, observedAt: Date.now() });
          }
          if (confirmedHash) return references;
        } catch { unsettled(filePath, meta); }
        return;
      }
      if (isMapPackage) {
        let matches = false;
        try {
          _visitMapPackageReferences(content, reference => {
            if (_normalizeFolderPath(reference?.path || '') === normalizedTarget) matches = true;
          });
        } catch { return; }
        if (!matches) return;
      } else if (/\.(?:mscn|mel-scenario|scriptnote\.json)$/i.test(filePath)) {
        // シナリオの説明文や台詞に書いた裸のパスを参照と取り違えない。
        let doc;
        try { doc = JSON.parse(content); } catch { return; }
        const codecs = window.MeldexReferenceCodecs;
        const references = [];
        const walk = (value, key = '') => {
          if (typeof value === 'string') {
            if (key === 'text') references.push(...(codecs?.scenarioManualLinkTargets?.(value) || []));
            if (codecs?.isJsonReferencePathKey?.(key)) references.push(value);
          } else if (Array.isArray(value)) value.forEach(item => walk(item, key));
          else if (value && typeof value === 'object') Object.entries(value).forEach(([name, item]) => walk(item, name));
        };
        walk(doc);
        if (!references.some(path => _normalizeFolderPath(path) === normalizedTarget) && !mentionsTargetId(content)) return;
      } else if (!content.includes(normalizedTarget) && !mentionsTargetId(content)) return;
      items.push({
        source_path: filePath,
        display_name: _displayLabelForPath(filePath, ''),
        exists: true,
        entry_type: '',
        link_type: 'body',
        link_location: '',
      });
    };
    // 読めなかった行と共有・ロック中の行は控えに入れず、照会のたびに読み直す。
    // 対象自身を控えのためだけに読んだ時の失敗は、今回の照会の不完全には数えない。
    const unsettled = (filePath, meta) => {
      if (!scan || groups.needsSource(filePath)) groups?.incomplete();
      scan?.volatile.set(filePath, meta);
    };
    const settle = (filePath, meta, references) => {
      groups.addSource(filePath, references);
      if (!scan) return;
      if (meta.restricted) scan.volatile.set(filePath, meta);
      else groups.record(scan, filePath, references);
    };
    // M-026 段階5: 移動で書き換えを省いた参照は古いパスのまま、番号で今の場所を指す。
    const targetId = !groups && window.MeldexReferenceIds?.knownIdForPath?.(provider, normalizedTarget) || '';
    const mentionsTargetId = content => {
      if (!targetId) return false;
      for (let offset = 0; (offset = content.indexOf(targetId, offset)) >= 0; offset += targetId.length) {
        if (!/[A-Za-z0-9_-]/.test(content.charAt(offset + targetId.length))) return true;
      }
      return false;
    };
    let next = 0;
    const checkScope = () => {
      if (generation !== provider._folderSnapshotGeneration)
        throw Object.assign(new Error('参照の照合中にDropboxの保存先が変更されました'), { status: 409 });
    };
    if (reuse) {
      for (const isCurrent of reuse.guards) listingGuards.add(isCurrent);
      // 前回から変わった分だけを控えへ反映する（消えた場所を外し、増えた・変わったファイルだけ読む）。
      const fresh = [];
      if (reuse.changes.length) {
        scan = reuse;
        groups.attach(scan);
        for (const [root, change] of scan.changes) {
          const marks = scan.listed.get(root);
          for (const removed of change.deletedPaths) {
            // 変更分で届く削除はフォルダのこともある（配下は届かない）。突き合わせで得た削除はファイル単位。
            if (!change.exact) for (const known of marks.keys()) if (known.startsWith(removed + '/')) marks.delete(known);
            marks.delete(removed);
            const path = _referenceSourcePath(root, removed);
            if (path) groups.forget(scan, path, !change.exact);
          }
          for (const row of change.rows) marks.set(row.path, listedRowMark(row));
        }
        for (const [root, change] of scan.changes) {
          for (const row of change.rows) {
            const path = _referenceSourcePath(root, row.path);
            if (!path) continue;
            groups.forget(scan, path, false);
            const meta = _listedFileMeta(provider, { ...row, path }, 1);
            if (meta.isCurrent) listingGuards.add(meta.isCurrent);
            groups.observeFile(path, meta.providerId, scan);
            if (!_isReferenceRewriteSourcePath(path) || !_isTextLikePath(path)) continue;
            if (meta.downloadBlocked) scan.blocked.push(path);
            else fresh.push([path, meta]);
          }
        }
      }
      if (reuse.blocked.some(path => groups.needsSource(path))) groups.incomplete();
      for (const path of groups.adopt(reuse)) {
        if (groups.needsSource(path)) groups.addSource(path, reuse.sources.get(path));
      }
      if (fresh.length && cache && globalThis.indexedDB) await readBacklinkBatch(fresh, cache);
      let turn = 0;
      await Promise.all(Array.from({ length: Math.min(6, fresh.length) }, async () => {
        while (turn < fresh.length) {
          checkScope();
          await visit(...fresh[turn++]);
        }
      }));
      for (const [path, meta] of reuse.volatile) {
        checkScope();
        if (groups.needsSource(path) && !fresh.some(([changed]) => changed === path)) await visit(path, meta);
      }
      if (writes.length) await _saveReferenceCatalog(writes.splice(0), 'backlinkSources');
    }
    const worker = async end => {
      while (next < end) {
        if (groups) checkScope();
        const [filePath, meta] = listed[next++];
        const references = await visit(filePath, meta);
        if (meta.peers) {
          for (const [path, peer] of meta.peers) {
            if (_workSliceSpent()) await _yieldWorkSlice();
            checkScope();
            if (!peer.isCurrent()) throw Object.assign(new Error('参照の照合中にDropboxの保存先が変更されました'), { status: 409 });
            if (references) settle(path, peer, references);
            else await visit(path, peer);
          }
        }
      }
    };
    // 途中で閉じた場合も確定した版だけ次の照会で使えるようにする。
    while (next < listed.length) {
      const end = groups ? Math.min(next + 256, listed.length) : listed.length;
      if (groups && listed.length > 256 && onProgress?.(next, listed.length) === false)
        throw new DOMException('被リンクの対象が変更されました', 'AbortError');
      if (cache && globalThis.indexedDB) await readBacklinkBatch(listed.slice(next, end), cache);
      await Promise.all(Array.from({ length: Math.min(6, end - next) }, () => worker(end)));
      if (groups) checkScope();
      if (writes.length) await _saveReferenceCatalog(writes.splice(0), 'backlinkSources');
    }
    if (groups) {
      // 読み取りや端末索引の確定を待つ間に接続先が変わった場合も旧一覧を返さない。
      if ([...listingGuards].some(isCurrent => !isCurrent()))
        throw Object.assign(new Error('参照の照合中にDropboxの保存先が変更されました'), { status: 409 });
      const result = groups.finish(roots);
      // 走査が最後まで終わり、全ルートの一覧の位置が取れた時だけ控える。
      if (scan && scan.cursors.size === roots.length && scan.sources.size <= 200000) {
        scan.guards = [...listingGuards];
        backlinkScans.set(provider, scan);
      }
      return result;
    }
    items.sort((a, b) => String(a.display_name || '').localeCompare(String(b.display_name || ''), 'ja', { sensitivity: 'base' }));
    return { ok: true, target: normalizedTarget, items };
  }

  function _rewriteScenarioManualReferences(filePath, content, rewritePath) {
    const rewrite = window.MeldexReferenceCodecs?.rewriteScenarioManualLinks;
    if (!rewrite || !/\.(?:mscn|mel-scenario|scriptnote\.json)$/i.test(filePath)) return content;
    const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
    let doc;
    try { doc = JSON.parse(content.slice(bom.length)); } catch { return content; }
    let changed = false;
    for (const row of Array.isArray(doc?.rows) ? doc.rows : []) {
      if (typeof row?.text !== 'string') continue;
      const next = rewrite(row.text, rewritePath);
      if (next !== row.text) { row.text = next; changed = true; }
    }
    return changed ? bom + JSON.stringify(doc, null, 2) + (content.endsWith('\n') ? '\n' : '') : content;
  }

  // ファイル参照整合性・削除警告・全ファイルバックリンク実装計画 Phase 4:
  // 削除影響照会（POST /references/delete-impact、gb-delete-impact-warning.js の
  // 呼び出し先）。Desktop側 meldex_api_reference_delete_impact.py の永続索引版と
  // 意味は同じだが、Cloud（Dropbox直結）にはbacklinksの永続索引が無いため、
  // _queryBacklinks / _relocateReferences と同じ「毎回workspace全体をライブ走査
  // する」設計に合わせる（第二の索引エンジンを作らない。Phase0監査notes.md §5
  // 「重複実装リスク」を踏襲）。ライブ全件走査のため coverage は常に complete
  // として返す（Desktopのような部分索引・陳腐化の概念がCloud側には無い）。
  function _deleteImpactItemAliases(provider, items, roots) {
    if (typeof provider?._dropboxLocation !== 'function') return items;
    const location = path => {
      const value = provider._dropboxLocation(path);
      if (!value || typeof value.path !== 'string' || !value.namespaceKind) {
        throw Object.assign(new Error('参照対象の保存先を確認できません'), { status: 503 });
      }
      return { path: value.path.replace(/\\/g, '/').replace(/\/+$/, '') || '/', namespace: String(value.namespaceKind) };
    };
    const bases = roots.map(path => ({ path, location: location(path) }));
    const aliases = new Map();
    for (const item of items) {
      aliases.set(item.kind + ':' + item.path, item);
      const target = location(item.path), key = target.path.toLowerCase();
      for (const base of bases) {
        if (base.location.namespace !== target.namespace) continue;
        const prefix = base.location.path === '/' ? '/' : base.location.path.toLowerCase() + '/';
        const same = key === base.location.path.toLowerCase();
        if (!same && !key.startsWith(prefix)) continue;
        const relative = same ? '' : target.path.slice(base.location.path === '/' ? 1 : base.location.path.length + 1);
        const path = _normalizeFolderPath([base.path, relative].filter(Boolean).join('/'));
        if (path) aliases.set(item.kind + ':' + path, { ...item, path });
      }
    }
    return [...aliases.values()];
  }

  async function _queryDeleteImpact(provider, items) {
    const scanner = window.MeldexReferenceImpactLiveScan;
    if (!scanner?.query) throw Object.assign(new Error('参照影響の走査機能を利用できません'), { status: 503 });
    if (typeof provider?.readTextBounded !== 'function' || typeof provider?.statPathFresh !== 'function'
        || typeof provider?.walkEntriesFresh !== 'function') {
      throw Object.assign(new Error('bounded参照走査に対応していない保存先です'), { status: 503 });
    }
    const files = []; const seen = new Set(); const freshSizes = new Map();
    const versions = new Map();
    const generation = provider._folderSnapshotGeneration;
    const scope = await provider._folderSnapshotScope?.();
    const roots = await _workspaceScanRoots(provider);
    const impactItems = _deleteImpactItemAliases(provider, items, roots);
    // Confirmation receipts and version history are not live references.
    // In device mode those records sit under the same physical workspace root.
    const excludePath = path => _isExcludedWorkspacePath(path) || !!provider.isSystemStoragePath?.(path);
    for (const rootPath of roots) {
      const remaining = scanner.MAX_FILES - files.length;
      if (remaining <= 0) throw Object.assign(new Error('参照影響の走査件数上限を超えました'), { status: 503 });
      const bounds = { maxEntries: remaining, maxPathBytes: 4 * 1024 * 1024, priority: 0 };
      const rows = scope && typeof provider.listReferenceFiles === 'function'
        ? (await provider.listReferenceFiles(rootPath, bounds)).map(row => ({
          path: row.path, kind: 'file', size: row.size, meta: { id: row.providerId, rev: row.revision },
        }))
        : await provider.walkEntriesFresh(rootPath, { ...bounds, excludePath });
      for (const entry of rows) {
        if (entry.kind !== 'file') continue;
        const path = _normalizeFolderPath(entry.path);
        if (excludePath(path)) continue;
        if (typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0) freshSizes.set(path, entry.size);
        if (scope && entry.meta?.id && entry.meta.rev) {
          const { id, rev } = entry.meta;
          const version = versions.get(path);
          if (version && (version.id !== id || version.rev !== rev)) {
            throw Object.assign(new Error('参照確認中に対象の版が変わりました'), { status: 409 });
          }
          versions.set(path, { id, rev });
        }
        if (!seen.has(path)) { seen.add(path); files.push(path); }
      }
    }
    const result = await scanner.query({
      items: impactItems, listFiles: async () => files,
      dropboxIdFor: path => versions.get(path)?.id || window.MeldexReferenceIds?.knownIdForPath?.(provider, path) || '',
      readTextBounded: (path, remaining) => provider.readTextBounded(path, remaining, versions.get(path)),
      revisionCache: scope ? {
        owner: provider,
        scope: JSON.stringify([scope, generation, roots]),
        getRevision: path => {
          const version = versions.get(path);
          return version && JSON.stringify([version.id, version.rev, freshSizes.get(path)]);
        },
        isCurrent: async () => generation === provider._folderSnapshotGeneration
          && scope === await provider._folderSnapshotScope?.(),
        loadSummaries: async () => {
          const result = new Map();
          const catalog = typeof _readReferenceCatalog === 'function'
            ? await _readReferenceCatalog(scope, 'deleteSummaries') : null;
          for (const [path, row] of catalog || []) {
            if (!versions.has(path)) continue;
            if (row?.summary && typeof row.summary === 'object') result.set(path, row.summary);
          }
          return result;
        },
        saveSummaries: async summaries => {
          if (!summaries?.size || !scope || typeof _saveReferenceCatalog !== 'function'
              || generation !== provider._folderSnapshotGeneration
              || scope !== await provider._folderSnapshotScope?.()) return;
          const observedAt = Date.now();
          const writes = [];
          for (const [path, summary] of summaries) {
            const version = versions.get(path);
            if (!version || !summary || typeof summary !== 'object') continue;
            writes.push({
              scope, path, providerId: version.id, revision: version.rev,
              summary, observedAt,
            });
          }
          if (writes.length) await _saveReferenceCatalog(writes, 'deleteSummaries');
        },
      } : undefined,
      // fresh走査で受け取った大きさを再利用する。本文は毎回上限つきで読み、実際の総バイト数も走査側で検査する。
      statSize: async path => freshSizes.has(path) ? freshSizes.get(path) : Number((await provider.statPathFresh(path))?.size),
      isTextLike: scanner.isTextLikePath,
      displayName: path => _displayLabelForPath(path, ''),
    });
    if (scope && (generation !== provider._folderSnapshotGeneration || scope !== await provider._folderSnapshotScope())) {
      throw Object.assign(new Error('参照の照合中にDropboxの保存先が変更されました'), { status: 409 });
    }
    return result;
  }

  window.__MeldexPwaDataAccessInternals = {
    NOT_HANDLED,
    PWA_HOME_KEY,
    PWA_TRASH_DIR,
    IMAGE_EXTS,
    _safeReadJson,
    _safeWriteJson,
    _normalizeFolderPath,
    _joinPath,
    _dirname,
    _basename,
    _splitNameAndExt,
    _boolParam,
    _displayLabelForPath,
    _phase1SurfaceType,
    _extractFrontmatterType,
    _isTextLikePath,
    _folderLinksStore,
    _writeFolderLinksStore,
    _readFolderLinks,
    _readFolderLinksManaged,
    _writeFolderLinks,
    _updateFolderLinksManaged,
    _normalizeOutlinerOperations,
    _managementScopeIdentity,
    _readManagementPayload,
    _writeManagementPayload,
    _recordReferenceRead,
    _saveBacklinkMoves: rows => _saveReferenceCatalog(rows, 'backlinkMoves'),
    _readBacklinkMoves: scope => _readReferenceCatalog(scope, 'backlinkMoves'),
    assertCloudWriteAllowed,
    _requirePwaProvider,
    _directoryHandle,
    _resolveEntryHandle,
    _resolveFileEntryHandle,
    _listDirectoryEntries,
    _readJsonSafe,
    _fileStats,
    _validateItemName,
    _pathExists,
    _uniqueUploadName,
    _warmBrowseMetaCache,
    _flushBrowseMetaWrites,
    _hasUncachedBrowseDocs,
    _learnFolderBrowseMetaFromEntries,
    _recordSavedFileBrowseMeta,
    _rememberFolderBrowseMeta,
    _lookupCachedFolderBrowseMeta,
    _peekDocBrowseMetaForEntry,
    _rememberDocBrowseMetaFromText,
    _uniqueName,
    _moveConflictName,
    _writeBytes,
    _decodeUploadData,
    _copyEntryHandle,
    _removeEntry,
    _moveEntry,
    _classifyDirectoryType,
    _classifyFileType,
    _buildBrowseItem,
    _sortBrowseItems,
    _linkedItemsForFolder,
    _folderLinkPathKey,
    _rewriteStoredPaths,
    _rewriteStoredPathsForProvider,
    _rewriteStoredPathsBatchForProvider,
    _removeStoredPathEntries,
    _removeStoredPathEntriesForProvider,
    _iterateWorkspaceFiles,
    _forEachWorkspaceFile,
    _isExcludedWorkspacePath,
    _requireUnlockedPath,
    _relocateReferences,
    _relocateReferencesBatch,
    _queryBacklinks,
    _queryDeleteImpact,
    _fnvFileId,
  };
  window.__MeldexPwaDataAccessExtensions = window.__MeldexPwaDataAccessExtensions || [];

  const PWA_WORKSPACES_FILE = '_meldex/workspaces.v1.json';
  const PWA_WORKSPACES_DOCUMENT_ID = 'cloud-workspaces';
  const TEAM_MANAGEMENT_DOCUMENT_PREFIX = 'team-members-v1-';

  function _nowIso() {
    return new Date().toISOString();
  }

  function _httpError(status, message) {
    const err = new Error(message || `HTTP ${status}`);
    err.status = status;
    err.httpStatus = status;
    return err;
  }

  function _teamManagementDocumentId(folderPath) {
    // Dropboxのパス比較は大文字小文字を区別しないため、表記差で別レコードを
    // 作らないよう管理IDだけを小文字へ正規化する。
    const relativeFolder = (_normalizeFolderPath(folderPath) || '.').toLowerCase();
    return TEAM_MANAGEMENT_DOCUMENT_PREFIX + _fnvFileId(relativeFolder);
  }

  function _normalizeTeamFile(team) {
    const base = team && typeof team === 'object' && !Array.isArray(team) ? { ...team } : {};
    if (!base.members || typeof base.members !== 'object' || Array.isArray(base.members)) base.members = {};
    return base;
  }

  function _teamStorageKind() {
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.PROFILES_WORKSPACE;
    if (!kind) throw new Error('チームプロフィール管理データ契約が未初期化です');
    return kind;
  }

  async function _readManagedTeamFile(folderPath) {
    const provider = await _requirePwaProvider('read');
    const kind = _teamStorageKind();
    const managed = await _readManagementPayload(
      provider,
      kind,
      _teamManagementDocumentId(folderPath),
    );
    if (managed.payload) return _normalizeTeamFile(managed.payload);
    // 旧ファイルは既存利用者のメンバー情報を失わないために限って併読する。
    // 保存は必ず型付き管理領域へ行い、source folder側は変更しない。
    return _normalizeTeamFile(
      await _readTeamFile(folderPath).catch(() => ({ members: {} })),
    );
  }

  function _isSystemStorageConflict(error) {
    return error?.name === 'SystemStorageConflictError'
      || error?.code === 'system_storage_conflict';
  }

  async function _writeTeamFileMerged(folderPath, updater) {
    const provider = await _requirePwaProvider('readwrite');
    const kind = _teamStorageKind();
    const documentId = _teamManagementDocumentId(folderPath);
    const adapter = await _managementAdapter(provider, kind);
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await adapter.load(kind, documentId);
      const team = current?.payload
        ? _normalizeTeamFile(current.payload)
        : _normalizeTeamFile(await _readTeamFile(folderPath).catch(() => ({ members: {} })));
      const next = updater(team);
      if (next === false) return { ok: true, skipped: true };
      try {
        const saved = await adapter.save(
          kind,
          documentId,
          _normalizeTeamFile(next || team),
          { expectedRevision: current?.revision ?? null },
        );
        return { ok: true, record: saved };
      } catch (error) {
        lastError = error;
        if (!_isSystemStorageConflict(error)) throw error;
      }
    }
    throw lastError;
  }

  async function _syncTeamMember(folder, body) {
    const name = String(body?.name || '').trim();
    if (!name) throw new Error('name は必須です');
    const accountId = String(body?.accountId || body?.account_id || '').trim();
    const hasAvatarField = Object.prototype.hasOwnProperty.call(body || {}, 'avatar');
    let avatarForCache = '';
    let wrote = false;
    const result = await _writeTeamFileMerged(folder, team => {
      const members = team.members || {};
      const existing = members[name] && typeof members[name] === 'object' ? { ...members[name] } : {};
      const next = { ...existing };
      let changed = false;
      if (hasAvatarField) {
        const avatar = body?.avatar || '';
        if ((next.avatar || '') !== avatar) {
          next.avatar = avatar;
          changed = true;
        }
      } else if (!Object.prototype.hasOwnProperty.call(next, 'avatar')) {
        next.avatar = '';
      }
      if (accountId) {
        Object.entries(members).forEach(([memberName, info]) => {
          if (memberName !== name && info?.accountId === accountId) {
            delete members[memberName];
            changed = true;
          }
        });
        if (next.accountId !== accountId) {
          next.accountId = accountId;
          changed = true;
        }
      }
      if (!next.role) {
        next.role = 'editor';
        changed = true;
      }
      // last_seen は書き込みが発生する時（＝プロフィールに実変更がある時）だけ
      // 付随して更新する。無変更の起動・閲覧だけで共有Dropboxの管理ファイルを
      // 書き換えないようにするため、経過時間だけを理由にした強制書き込み判定は
      // 廃止した（last_seen の読み手は一覧整形のみで、UI表示には使われていない
      // ため、更新頻度が下がっても実害はない）。
      avatarForCache = next.avatar || '';
      if (!changed) return false;
      next.last_seen = _nowIso();
      members[name] = next;
      team.members = members;
      wrote = true;
      return team;
    });
    _cacheTeamAvatar(name, avatarForCache, folder);
    return { ok: true, skipped: result?.skipped === true || !wrote };
  }

  // 統合したプロフィールの旧名の行を、新しい名前の行へ移してから消す
  // (デスクトップ版 /api/team/merge と同じ契約)。
  //
  // 安全側の契約:
  //   - 権限は残る側の行の値をそのまま維持し、旧行が owner/admin でも継承しない。
  //   - 旧行が自分以外の accountId を持つ場合は他人の行なので触らない。
  //   - 「新しい行を書いてから旧行を消す」の順で2回書き込む。途中で失敗しても
  //     行が消えたままになることはない。
  async function _mergeTeamMember(folder, body) {
    const name = String(body?.name || '').trim();
    const previousName = String(body?.previousName || body?.previous_name || '').trim();
    if (!name) throw new Error('name は必須です');
    if (!previousName || previousName === name) return { ok: true, skipped: true };
    const accountId = String(body?.accountId || body?.account_id || '').trim();

    let moved = false;
    let blocked = false;
    await _writeTeamFileMerged(folder, team => {
      const members = team.members || {};
      const old = members[previousName];
      if (!old || typeof old !== 'object') return false;
      const oldAccountId = String(old.accountId || '').trim();
      // 旧行が別のDropboxアカウントに紐づいているなら他人の行なので触らない。
      // 自分のaccountIdを名乗れない状態でも、accountId付きの行は消さない。
      if (oldAccountId && oldAccountId !== accountId) {
        blocked = true;
        return false;
      }
      const existing = members[name] && typeof members[name] === 'object' ? { ...members[name] } : {};
      const next = { ...existing };
      // role は残る側の値を維持する。旧行からの owner/admin 継承は行わない。
      if (!next.role) next.role = 'editor';
      if (!next.avatar) next.avatar = old.avatar || '';
      if (accountId) next.accountId = accountId;
      else if (!next.accountId && oldAccountId) next.accountId = oldAccountId;
      const lastSeen = [String(next.last_seen || ''), String(old.last_seen || ''), _nowIso()]
        .reduce((a, b) => (a > b ? a : b), '');
      next.last_seen = lastSeen;
      members[name] = next;
      team.members = members;
      moved = true;
      return team;
    });
    if (blocked) throw new Error('他のメンバーの行は移動できません');
    if (!moved) return { ok: true, skipped: true };

    // 新しい行の書き込みが成功してから、旧行を別の書き込みで消す。
    await _writeTeamFileMerged(folder, team => {
      const members = team.members || {};
      if (!members[previousName]) return false;
      delete members[previousName];
      team.members = members;
      return team;
    });
    return { ok: true, merged: true, from: previousName, to: name };
  }

  function _workspaceRole(role, fallback) {
    const value = String(role || '').trim().toLowerCase();
    return ['owner', 'admin', 'schedule_manager', 'member', 'viewer'].includes(value) ? value : (fallback || 'member');
  }

  function _workspaceMember(member, fallbackName) {
    const userType = String(member?.userType || member?.user_type || 'account').trim();
    if (userType === 'virtual') return null;
    const name = String(member?.name || fallbackName || '').trim();
    if (!name) return null;
    const accountId = String(member?.accountId || member?.account_id || '').trim();
    const row = {
      name,
      userType: 'account',
      role: _workspaceRole(member?.role, 'member'),
      avatar: String(member?.avatar || ''),
      updatedAt: String(member?.updatedAt || member?.updated_at || _nowIso()),
    };
    const userId = String(member?.userId || member?.user_id || member?.id || member?.member_id || accountId || '').trim();
    if (userId) row.userId = userId;
    if (accountId) row.accountId = accountId;
    return row;
  }

  function _localAvatar() {
    try {
      return String(localStorage.getItem('meldex-avatar') || '');
    } catch {
      return '';
    }
  }

  function _workspaceId() {
    return 'ws-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function _workspaceFolderPath(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const registry = window.MeldexSourceFolderRegistry;
    if (raw.startsWith('/') && registry?.virtualPathFromDropboxPath) {
      return _normalizeFolderPath(registry.virtualPathFromDropboxPath(raw));
    }
    return _normalizeFolderPath(raw);
  }

  function _normalizeCloudWorkspace(raw) {
    const dropboxPath = String(raw?.dropboxPath || raw?.dropbox_path || '').trim();
    const registry = window.MeldexSourceFolderRegistry;
    let folder = _workspaceFolderPath(raw?.folder || raw?.path || '');
    if (!folder && dropboxPath && registry?.virtualPathFromDropboxPath) {
      folder = _workspaceFolderPath(registry.virtualPathFromDropboxPath(dropboxPath));
    }
    const id = String(raw?.workspaceId || raw?.workspace_id || raw?.id || '').trim()
      || (dropboxPath ? _fnvFileId(dropboxPath).slice(0, 18) : (folder ? _fnvFileId(folder).slice(0, 18) : ''));
    if (!id) return null;
    if (dropboxPath && registry?.sourcePath) {
      folder = registry.sourcePath(`ws:${id}:wsrc:root`, '');
    }
    const members = (Array.isArray(raw?.members) ? raw.members : [])
      .map(member => _workspaceMember(member))
      .filter(Boolean);
    return {
      id,
      workspaceId: id,
      name: String(raw?.name || _basename(folder) || 'ワークスペース'),
      folder,
      dropboxPath,
      namespaceKind: raw?.namespaceKind === 'team_root' || raw?.namespace_kind === 'team_root' ? 'team_root' : 'home',
      visible: raw?.visible !== false,
      deleted: raw?.deleted === true,
      createdAt: String(raw?.createdAt || raw?.created_at || _nowIso()),
      updatedAt: String(raw?.updatedAt || raw?.updated_at || _nowIso()),
      deletedAt: raw?.deletedAt || raw?.deleted_at || '',
      sourceFolderIds: Array.isArray(raw?.sourceFolderIds) ? raw.sourceFolderIds.map(String) : [],
      members,
      _sharedRevision: String(raw?._sharedRevision || raw?.revision || ''),
    };
  }

  function _normalizeWorkspaceStore(raw) {
    const rows = Array.isArray(raw?.workspaces) ? raw.workspaces : (Array.isArray(raw) ? raw : []);
    return {
      kind: 'meldex-cloud-workspaces',
      version: 1,
      updatedAt: String(raw?.updatedAt || raw?.updated_at || ''),
      workspaces: rows.map(_normalizeCloudWorkspace).filter(Boolean),
    };
  }

  function _cloudWorkspacePathKey(path) {
    // 参加記録の書き込み側（gb-workspace-ledger-io.js の normalizeDropboxPath）と同じ形にそろえて比べる
    const raw = String(path || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    if (!raw) return '';
    const normalized = raw === '/' ? '/' : raw.replace(/\/$/, '');
    return (normalized.startsWith('/') ? normalized : '/' + normalized).toLowerCase();
  }

  // 同じワークスペースが2行になるのを防ぐ（2026-12-03 Cloud版で「二軒茶屋」が2つ出て片方は開けなかった）。
  // 1) 同じID 2) 同じ置き場（名前空間＋パス）は1行にする。3) この端末の参加記録だけから来て共有情報を
  // 読めなかった行は、名前空間が違っても同じパスの行が他にあれば落とす（古い参加記録の名前空間の誤りで、
  // チームのフォルダを個人の領域で探して開けない行になっていた）。同じIDでは共有情報を読めた行を優先する。
  function _dedupeCloudWorkspaces(rows, { fromJoined = new Set(), metadataRead = new Set() } = {}) {
    const items = (Array.isArray(rows) ? rows : []).filter(Boolean);
    const rank = item => (metadataRead.has(item) ? 2 : 0) + (fromJoined.has(item) ? 0 : 1);
    const byId = new Map();
    items.forEach(item => {
      const current = byId.get(item.id);
      if (!current || rank(item) > rank(current)) byId.set(item.id, item);
    });
    const kept = [];
    const seen = new Set();
    items.forEach(item => {
      if (byId.get(item.id) !== item) return;
      const path = _cloudWorkspacePathKey(item.dropboxPath);
      const key = path ? `${item.namespaceKind}:${path}` : `id:${item.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      kept.push(item);
    });
    const trustedPaths = new Set(kept
      .filter(item => metadataRead.has(item) || !fromJoined.has(item))
      .map(item => _cloudWorkspacePathKey(item.dropboxPath))
      .filter(Boolean));
    return kept.filter(item => {
      if (!fromJoined.has(item) || metadataRead.has(item)) return true;
      const path = _cloudWorkspacePathKey(item.dropboxPath);
      if (!path) return true;
      if (!trustedPaths.has(path)) return true;
      // 同じパスでも別の保存先（個人とチーム）に別のワークスペースがあり得る。古い形式のIDか、
      // 名前まで同じ行だけを「確かめられなかった写し」として外す。
      const legacyId = String(item.id || '').startsWith('ws:');
      const name = String(item.name || '').normalize('NFC').trim();
      return !kept.some(other => other !== item
        && _cloudWorkspacePathKey(other.dropboxPath) === path
        && (metadataRead.has(other) || !fromJoined.has(other))
        && (legacyId || String(other.name || '').normalize('NFC').trim() === name));
    });
  }

  const CLOUD_WORKSPACE_CACHE_TTL_MS = 60 * 1000;
  let _cloudWorkspaceStoreCache = null;
  let _cloudWorkspaceStoreInFlight = null;
  const _workspaceMetadataCache = new Map();
  const _workspaceMetadataInFlight = new Map();

  function _invalidateCloudWorkspaceCaches(dropboxPath, namespaceKind) {
    _cloudWorkspaceStoreCache = null;
    _cloudWorkspaceStoreInFlight = null;
    if (dropboxPath) {
      const key = `${namespaceKind === 'team_root' ? 'team_root' : 'home'}:${_cloudWorkspacePathKey(dropboxPath)}`;
      _workspaceMetadataCache.delete(key);
      _workspaceMetadataInFlight.delete(key);
    } else {
      _workspaceMetadataCache.clear();
      _workspaceMetadataInFlight.clear();
    }
  }

  try {
    window.addEventListener?.('meldex:dropbox-auth-session-changed', () => _invalidateCloudWorkspaceCaches());
  } catch {}

  async function _readWorkspaceMetadataCached(dropboxPath, namespaceKind) {
    const ledgerIo = window.MeldexWorkspaceLedgerIO;
    if (!dropboxPath || !ledgerIo?.readWorkspaceMetadata) return null;
    const ns = namespaceKind === 'team_root' ? 'team_root' : 'home';
    const key = `${ns}:${_cloudWorkspacePathKey(dropboxPath)}`;
    const now = Date.now();
    const cached = _workspaceMetadataCache.get(key);
    if (cached && now - cached.at <= CLOUD_WORKSPACE_CACHE_TTL_MS) {
      return cached.value ? JSON.parse(JSON.stringify(cached.value)) : null;
    }
    let pending = _workspaceMetadataInFlight.get(key);
    if (!pending) {
      pending = Promise.resolve().then(() => ledgerIo.readWorkspaceMetadata(dropboxPath, ns))
        .then(result => {
          _workspaceMetadataCache.set(key, {
            at: Date.now(),
            value: result ? JSON.parse(JSON.stringify(result)) : null,
          });
          return result;
        })
        .finally(() => {
          if (_workspaceMetadataInFlight.get(key) === pending) _workspaceMetadataInFlight.delete(key);
        });
      _workspaceMetadataInFlight.set(key, pending);
    }
    const resolved = await pending;
    return resolved ? JSON.parse(JSON.stringify(resolved)) : null;
  }

  function _cloneCloudWorkspaceStoreResult(store) {
    if (!store) return store;
    return JSON.parse(JSON.stringify(store));
  }

  async function _readCloudWorkspaceStoreUncached() {
    const provider = await _requirePwaProvider('read');
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.PROFILES_WORKSPACE;
    if (!kind) throw new Error('ワークスペース管理データ契約が未初期化です');
    const managed = await _readManagementPayload(provider, kind, PWA_WORKSPACES_DOCUMENT_ID);
    const data = managed.payload || { workspaces: [] };
    const base = _normalizeWorkspaceStore(data);
    const joined = window.MeldexWorkspaceLedgerIO?.listJoinedWorkspaces?.() || [];
    const candidates = base.workspaces.slice();
    // 個人の索引から来た行と、この端末の参加記録だけから来た行を区別する（重複の判定で索引の行を優先する）
    const fromJoined = new Set();
    joined.forEach(entry => {
      const path = _cloudWorkspacePathKey(entry?.dropboxPath);
      const namespaceKind = entry?.namespaceKind === 'team_root' ? 'team_root' : 'home';
      if (!path) return;
      const entryId = String(entry?.workspaceId || entry?.id || '').trim();
      const exists = candidates.some(item => (
        (entryId && item.id === entryId)
        || (item.namespaceKind === namespaceKind && _cloudWorkspacePathKey(item.dropboxPath) === path)
      ));
      if (exists) return;
      const normalized = _normalizeCloudWorkspace(entry);
      if (!normalized) return;
      fromJoined.add(normalized);
      candidates.push(normalized);
    });

    const metadataRead = new Set();
    const resolved = await Promise.all(candidates.map(async cached => {
      const location = _cloudWorkspaceDropboxLocation(cached);
      if (!location.dropboxPath || !window.MeldexWorkspaceLedgerIO?.readWorkspaceMetadata) return cached;
      try {
        const shared = await _readWorkspaceMetadataCached(
          location.dropboxPath,
          location.namespaceKind,
        );
        if (!shared?.payload) {
          if (!fromJoined.has(cached) && cached.id && cached.deleted !== true) {
            try {
              window.MeldexWorkspaceLedgerIO?.addJoinedWorkspace?.({
                id: cached.id,
                name: cached.name,
                dropboxPath: location.dropboxPath,
                namespaceKind: location.namespaceKind,
              });
            } catch {}
          }
          return cached;
        }
        window.MeldexWorkspaceLedgerIO?.addJoinedWorkspace?.({
          id: shared.payload.workspaceId || shared.payload.id || cached.id,
          name: shared.payload.name || cached.name,
          dropboxPath: location.dropboxPath,
          namespaceKind: location.namespaceKind,
        });
        const item = _normalizeCloudWorkspace({
          ...cached,
          ...shared.payload,
          id: shared.payload.workspaceId || shared.payload.id || cached.id,
          folder: location.folder || cached.folder,
          dropboxPath: location.dropboxPath,
          namespaceKind: location.namespaceKind,
          _sharedRevision: shared.revision || '',
        });
        if (item) metadataRead.add(item);
        if (item && fromJoined.has(cached)) fromJoined.add(item);
        return item;
      } catch (error) {
        console.warn('[MeldexWorkspaces] 共有ワークスペース情報を読み取れませんでした', error);
        return cached;
      }
    }));
    const unique = _dedupeCloudWorkspaces(resolved, { fromJoined, metadataRead });
    const personalIndexKeys = base.workspaces.map(item => item.dropboxPath
      ? `${item.namespaceKind}:${String(item.dropboxPath).toLowerCase()}`
      : `id:${item.id}`);
    return { ...base, workspaces: unique, personalIndexKeys };
  }

  async function _readCloudWorkspaceStore(options) {
    const provider = await _requirePwaProvider('read');
    const joinedSig = JSON.stringify((window.MeldexWorkspaceLedgerIO?.listJoinedWorkspaces?.() || []).map(e => `${e?.namespaceKind || 'home'}:${_cloudWorkspacePathKey(e?.dropboxPath)}`));
    const cacheKey = `${provider?.id || ''}|${joinedSig}`;
    if (!options?.fresh && _cloudWorkspaceStoreCache
        && _cloudWorkspaceStoreCache.key === cacheKey
        && Date.now() - _cloudWorkspaceStoreCache.at <= CLOUD_WORKSPACE_CACHE_TTL_MS) {
      return _cloneCloudWorkspaceStoreResult(_cloudWorkspaceStoreCache.value);
    }
    if (!options?.fresh && _cloudWorkspaceStoreInFlight && _cloudWorkspaceStoreInFlight.key === cacheKey) {
      return _cloneCloudWorkspaceStoreResult(await _cloudWorkspaceStoreInFlight.promise);
    }
    const promise = _readCloudWorkspaceStoreUncached().then(value => {
      _cloudWorkspaceStoreCache = { key: cacheKey, at: Date.now(), value: _cloneCloudWorkspaceStoreResult(value) };
      return value;
    }).finally(() => {
      if (_cloudWorkspaceStoreInFlight?.promise === promise) _cloudWorkspaceStoreInFlight = null;
    });
    _cloudWorkspaceStoreInFlight = { key: cacheKey, promise };
    return _cloneCloudWorkspaceStoreResult(await promise);
  }

  function _cloudWorkspaceDropboxLocation(workspace) {
    const registry = window.MeldexSourceFolderRegistry;
    let dropboxPath = String(workspace?.dropboxPath || workspace?.dropbox_path || '').trim();
    if (!dropboxPath && registry?.resolveDropboxPath) {
      try { dropboxPath = String(registry.resolveDropboxPath(workspace?.folder || '') || '').trim(); } catch {}
    }
    let folder = _workspaceFolderPath(workspace?.folder || '');
    if (!folder && dropboxPath && registry?.virtualPathFromDropboxPath) {
      try { folder = _workspaceFolderPath(registry.virtualPathFromDropboxPath(dropboxPath)); } catch {}
    }
    return {
      dropboxPath,
      folder,
      namespaceKind: workspace?.namespaceKind === 'team_root' ? 'team_root' : 'home',
    };
  }

  function _sharedWorkspacePayload(workspace) {
    const normalized = _normalizeCloudWorkspace(workspace);
    const location = _cloudWorkspaceDropboxLocation(normalized);
    return {
      kind: 'meldex-shared-workspace',
      schemaVersion: 1,
      workspaceId: normalized.id,
      name: normalized.name,
      namespaceKind: location.namespaceKind,
      dropboxPath: location.dropboxPath,
      visible: normalized.visible !== false,
      deleted: normalized.deleted === true,
      createdAt: normalized.createdAt,
      updatedAt: normalized.updatedAt,
      deletedAt: normalized.deletedAt || '',
      sourceFolderIds: normalized.sourceFolderIds || [],
      members: normalized.members || [],
    };
  }

  async function _saveSharedCloudWorkspace(workspace, options) {
    const location = _cloudWorkspaceDropboxLocation(workspace);
    if (!location.dropboxPath || location.dropboxPath === '/') {
      throw _httpError(409, 'ワークスペースのDropboxフォルダを確認できません');
    }
    const payload = _sharedWorkspacePayload({ ...workspace, ...location });
    const saved = await window.MeldexWorkspaceLedgerIO?.writeWorkspaceMetadata?.(
      location.dropboxPath,
      payload,
      location.namespaceKind,
      {
        workspaceId: payload.workspaceId,
        allowUnjoined: options?.allowUnjoined === true,
        expectedRevision: Object.prototype.hasOwnProperty.call(options || {}, 'expectedRevision')
          ? options.expectedRevision
          : null,
      },
    );
    if (!saved) throw _httpError(503, '共有ワークスペース情報を保存できません');
    _invalidateCloudWorkspaceCaches(location.dropboxPath, location.namespaceKind);
    return _normalizeCloudWorkspace({
      ...workspace,
      ...payload,
      id: payload.workspaceId,
      folder: location.folder || workspace.folder,
      _sharedRevision: saved.revision || '',
    });
  }

  async function _cacheCloudWorkspace(workspace) {
    await _updateCloudWorkspaceStore(store => {
      const pathKey = `${workspace.namespaceKind}:${String(workspace.dropboxPath || '').toLowerCase()}`;
      const index = store.workspaces.findIndex(item => (
        item.id === workspace.id
        || `${item.namespaceKind}:${String(item.dropboxPath || '').toLowerCase()}` === pathKey
      ));
      if (index >= 0) store.workspaces[index] = workspace;
      else store.workspaces.push(workspace);
      return store;
    });
  }

  async function _currentCloudWorkspaceIdentity() {
    let accountId = '';
    try {
      const account = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
      accountId = String(account?.account_id || account?.accountId || '').trim();
    } catch {}
    const username = String(typeof getUsername === 'function' ? getUsername() : '').trim().toLowerCase();
    return { accountId, username };
  }

  async function _currentCloudWorkspaceAccess(workspace, identity) {
    const current = identity || await _currentCloudWorkspaceIdentity();
    const { accountId, username } = current;
    const members = Array.isArray(workspace?.members) ? workspace.members : [];
    const member = (accountId && members.find(row => String(row?.accountId || '').trim() === accountId))
      || members.find(row => (
        username
        && !String(row?.accountId || '').trim()
        && String(row?.name || '').trim().toLowerCase() === username
      ))
      || null;
    return { accountId, username, member, role: member ? _workspaceRole(member.role, 'member') : '' };
  }

  async function _mutateSharedCloudWorkspace(id, mutate, options) {
    const store = await _readCloudWorkspaceStore();
    const current = store.workspaces.find(item => item.id === id && item.deleted !== true);
    if (!current) throw _httpError(404, 'ワークスペースが見つかりません');
    const access = await _currentCloudWorkspaceAccess(current);
    const required = options?.requiredRole || 'admin';
    if (required === 'admin' && !['owner', 'admin'].includes(access.role)) {
      throw _httpError(403, 'この操作を行えるのはワークスペースの所有者または管理者だけです');
    }
    if (required === 'member' && !access.member) {
      throw _httpError(403, 'このワークスペースのメンバーではありません');
    }
    const next = _normalizeCloudWorkspace({ ...current, members: (current.members || []).map(item => ({ ...item })) });
    mutate(next, access);
    // mutate 実装が日時更新を忘れても、共有CASの更新は必ず新しい版になる。
    next.updatedAt = _nowIso();
    const saved = await _saveSharedCloudWorkspace(next, {
      expectedRevision: current._sharedRevision || null,
      allowUnjoined: false,
    });
    await _cacheCloudWorkspace(saved);
    return saved;
  }

  async function _resolveCloudWorkspaceFolder(workspaceId) {
    const id = String(workspaceId || '').trim();
    if (!id) return '';
    const store = await _readCloudWorkspaceStore();
    const workspace = store.workspaces.find(item => item?.id === id && item.deleted !== true);
    if (!workspace) throw _httpError(404, 'ワークスペースが見つかりません');
    if ((workspace.members || []).length && !(await _currentCloudWorkspaceAccess(workspace)).member) {
      throw _httpError(403, 'このワークスペースへアクセスする権限がありません');
    }
    const folder = _workspaceFolderPath(workspace.folder || '');
    if (!folder) throw _httpError(409, 'ワークスペースのDropboxフォルダが設定されていません');
    const registry = window.MeldexSourceFolderRegistry;
    if (registry?.resolveDropboxPath && registry?.loadOutlinerRoots) {
      try {
        registry.resolveDropboxPath(folder);
      } catch {
        await registry.loadOutlinerRoots();
      }
    }
    return folder;
  }

  window.__MeldexPwaDataAccessInternals._resolveCloudWorkspaceFolder = _resolveCloudWorkspaceFolder;

  async function _updateCloudWorkspaceStore(updater) {
    const provider = await _requirePwaProvider('readwrite');
    let latest = null;
    const apply = current => {
      const store = _normalizeWorkspaceStore(current);
      const next = updater(store);
      if (next === false) return false;
      latest = _normalizeWorkspaceStore(next || store);
      latest.updatedAt = _nowIso();
      return latest;
    };
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.PROFILES_WORKSPACE;
    if (!kind) throw new Error('ワークスペース管理データ契約が未初期化です');
    const result = await _writeManagementPayload(
      provider,
      kind,
      PWA_WORKSPACES_DOCUMENT_ID,
      current => {
        const next = apply(current || { kind: 'meldex-cloud-workspaces', version: 1, workspaces: [] });
        return next === false ? _normalizeWorkspaceStore(current || {}) : next;
      },
    );
    _invalidateCloudWorkspaceCaches();
    return result ? latest : null;
  }

  function _currentWorkspaceMember(body, role) {
    // body.name はワークスペースの表示名なので、作成者の名前として使わない。
    const name = String(
      body?.user || body?.memberName || body?.member_name
      || (typeof getUsername === 'function' ? getUsername() : '') || 'anonymous'
    ).trim() || 'anonymous';
    return _workspaceMember({
      name,
      role: role || 'owner',
      avatar: body?.avatar || _localAvatar(),
      accountId: body?.accountId || body?.account_id || '',
      updatedAt: _nowIso(),
    });
  }

  async function _cloudWorkspaceList() {
    const store = await _readCloudWorkspaceStore();
    const workspaces = [];
    let identity = null;
    for (const item of store.workspaces) {
      if (!item || item.deleted === true) continue;
      // メンバー情報のない旧レコードは移行のため表示する。共有正本にメンバーが
      // ある新形式は、現在のDropboxアカウント／旧形式のユーザー名で参加を確認する。
      if ((item.members || []).length) {
        // Dropboxの現在アカウント確認はネットワーク境界になり得る。必要な時だけ、
        // 一覧1回につき1回取得して全ワークスペースで再利用する。
        identity ||= await _currentCloudWorkspaceIdentity();
        if (!(await _currentCloudWorkspaceAccess(item, identity)).member) continue;
      }
      workspaces.push(item);
    }
    return { workspaces };
  }

  async function _cloudCreateWorkspace(body) {
    const folder = _workspaceFolderPath(body?.folder || body?.path || '');
    if (!folder) throw _httpError(400, 'ワークスペースにするフォルダを指定してください');
    const store = await _readCloudWorkspaceStore();
    const location = _cloudWorkspaceDropboxLocation({ folder, namespaceKind: body?.namespaceKind });
    if (!location.dropboxPath) throw _httpError(409, '選択したフォルダのDropbox上の場所を確認できません');
    const existingWorkspace = store.workspaces.find(item => item.deleted !== true && (
      _normalizeFolderPath(item.folder) === folder
      || (item.namespaceKind === location.namespaceKind
        && String(item.dropboxPath || '').toLowerCase() === location.dropboxPath.toLowerCase())
    ));
    if (existingWorkspace) {
      // 共有正本の作成後に個人発見インデックスだけが失敗した場合、同じ操作の再試行を
      // 「重複」として永久に拒否しない。現在のDropboxアカウントが既存メンバーなら、
      // 正本を書き直さず派生インデックスと参加記録だけを修復する。
      const existingKey = existingWorkspace.dropboxPath
        ? `${existingWorkspace.namespaceKind}:${String(existingWorkspace.dropboxPath).toLowerCase()}`
        : `id:${existingWorkspace.id}`;
      const missingFromPersonalIndex = !store.personalIndexKeys?.includes(existingKey);
      const access = await _currentCloudWorkspaceAccess(existingWorkspace);
      if (missingFromPersonalIndex && access.member) {
        window.MeldexWorkspaceLedgerIO?.addJoinedWorkspace?.({
          id: existingWorkspace.id,
          name: existingWorkspace.name,
          dropboxPath: existingWorkspace.dropboxPath,
          namespaceKind: existingWorkspace.namespaceKind,
        });
        await _cacheCloudWorkspace(existingWorkspace);
        return { ok: true, workspace: existingWorkspace, repaired: true };
      }
      throw _httpError(409, 'このフォルダは既にワークスペースに登録されています');
    }
    const now = _nowIso();
    let currentAccountId = String(body?.accountId || body?.account_id || '').trim();
    if (!currentAccountId) {
      try {
        const account = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
        currentAccountId = String(account?.account_id || account?.accountId || '').trim();
      } catch {}
    }
    let created = _normalizeCloudWorkspace({
      id: _workspaceId(),
      name: String(body?.name || _basename(folder) || 'ワークスペース').trim(),
      folder,
      ...location,
      visible: true,
      createdAt: now,
      updatedAt: now,
      members: [_currentWorkspaceMember({ ...body, accountId: currentAccountId }, 'owner')].filter(Boolean),
    });
    const ledgerStatus = await window.MeldexWorkspaceLedgerIO?.readWorkspaceLedgerStatus?.(
      location.dropboxPath,
      location.namespaceKind,
    );
    if (ledgerStatus && !ledgerStatus.exists) {
      await window.MeldexWorkspaceLedgerIO.writeWorkspaceLedger(
        location.dropboxPath,
        [{ provider: 'dropbox', relPath: '', name: created.name }],
        location.namespaceKind,
        { allowUnjoined: true },
      );
    }
    created = await _saveSharedCloudWorkspace(created, { allowUnjoined: true, expectedRevision: null });
    window.MeldexWorkspaceLedgerIO?.addJoinedWorkspace?.({
      id: created.id,
      name: created.name,
      dropboxPath: created.dropboxPath,
      namespaceKind: created.namespaceKind,
    });
    await _cacheCloudWorkspace(created);
    return { ok: true, workspace: created };
  }

  async function _cloudUpdateWorkspace(id, body) {
    const updated = await _mutateSharedCloudWorkspace(id, target => {
      if (Object.prototype.hasOwnProperty.call(body || {}, 'name')) target.name = String(body.name || target.name || 'ワークスペース').trim();
      // 共有境界そのものの移動は、別フォルダへのコピー／移行を伴うためここでは
      // 名前変更と同じ更新として扱わない。
      if (Object.prototype.hasOwnProperty.call(body || {}, 'folder')
          && _workspaceFolderPath(body.folder || '') !== _workspaceFolderPath(target.folder || '')) {
        throw _httpError(409, '共有ワークスペースのフォルダ変更は、離脱後に新しいフォルダへ参加してください');
      }
      target.updatedAt = _nowIso();
    });
    return { ok: true, workspace: updated };
  }

  async function _cloudDeleteWorkspace(id) {
    await _mutateSharedCloudWorkspace(id, target => {
      target.deleted = true;
      target.deletedAt = _nowIso();
      target.updatedAt = target.deletedAt;
    });
    return { ok: true };
  }

  async function _cloudUpsertWorkspaceMember(id, name, body) {
    if (String(body?.user_type || body?.userType || 'account').trim() === 'virtual') {
      throw _httpError(400, '仮ユーザーはログイン権限を持たないため、ワークスペースのアクセスユーザーには追加できません');
    }
    const identities = new Set([
      String(name || '').trim(),
      String(body?.user_id || body?.userId || '').trim(),
    ].filter(Boolean));
    const listRegistryUsers = globalThis.MeldexUserRegistry?.listStaff;
    if (typeof listRegistryUsers === 'function') {
      let registryUsers;
      try {
        registryUsers = await listRegistryUsers.call(globalThis.MeldexUserRegistry, { force: true });
      } catch {
        throw _httpError(503, 'ユーザー管理シートを確認できないため、アクセスユーザーを追加できません');
      }
      const matchedVirtualUser = (Array.isArray(registryUsers) ? registryUsers : []).some(user => {
        if (user?.user_type !== 'virtual') return false;
        return [user.user_id, user.user, user.display].some(value => identities.has(String(value || '').trim()));
      });
      if (matchedVirtualUser) {
        throw _httpError(400, '仮ユーザーはログイン権限を持たないため、ワークスペースのアクセスユーザーには追加できません');
      }
    }
    const workspace = await _mutateSharedCloudWorkspace(id, target => {
      const targetName = String(name || '').trim();
      const existingIndex = target.members.findIndex(item => item.name === targetName);
      const existing = existingIndex >= 0 ? target.members[existingIndex] : {};
      const accountId = String(body?.accountId || body?.account_id || existing?.accountId || '').trim();
      const member = _workspaceMember({
        ...existing,
        name: targetName,
        role: body?.role || existing?.role || 'member',
        avatar: Object.prototype.hasOwnProperty.call(body || {}, 'avatar') ? body.avatar : (existing?.avatar || ''),
        accountId,
        userId: body?.user_id || body?.userId || existing?.userId || '',
        updatedAt: _nowIso(),
      }, targetName);
      if (!member) throw _httpError(400, 'メンバー名を指定してください');
      if (existing?.role === 'owner' && member.role !== 'owner'
          && target.members.filter(item => item?.role === 'owner').length <= 1) {
        throw _httpError(409, '最後の所有者を別の役割へ変更できません');
      }
      if (accountId) {
        target.members = target.members.filter((item, index) => index === existingIndex || item?.accountId !== accountId);
      }
      const index = target.members.findIndex(item => item.name === member.name);
      if (index >= 0) target.members[index] = { ...target.members[index], ...member };
      else target.members.push(member);
      target.updatedAt = _nowIso();
    });
    return { ok: true, workspace };
  }

  async function _cloudRemoveWorkspaceMember(id, name) {
    await _mutateSharedCloudWorkspace(id, target => {
      const removing = target.members.find(member => member.name === name);
      if (removing?.role === 'owner'
          && target.members.filter(member => member?.role === 'owner').length <= 1) {
        throw _httpError(409, '最後の所有者をワークスペースから削除できません');
      }
      target.members = target.members.filter(member => member.name !== name);
      target.updatedAt = _nowIso();
    });
    return { ok: true };
  }

  async function _cloudSyncWorkspaceProfile(id, body) {
    const requestedName = String(body?.name || body?.user || (typeof getUsername === 'function' ? getUsername() : '')).trim();
    if (!requestedName) throw _httpError(400, 'ユーザー名は必須です');
    const workspace = await _mutateSharedCloudWorkspace(id, (target, access) => {
      const existing = access.member;
      const member = _workspaceMember({
        ...existing,
        name: requestedName,
        role: existing.role,
        avatar: Object.prototype.hasOwnProperty.call(body || {}, 'avatar') ? body.avatar : (existing.avatar || _localAvatar()),
        accountId: access.accountId || existing.accountId || '',
        userId: existing.userId || '',
        updatedAt: _nowIso(),
      }, requestedName);
      const previousName = String(existing.name || '').trim().toLowerCase();
      target.members = target.members.filter(row => {
        if (member.accountId && String(row?.accountId || '').trim() === member.accountId) return false;
        return !previousName || String(row?.name || '').trim().toLowerCase() !== previousName;
      });
      target.members.push(member);
      target.updatedAt = _nowIso();
    }, { requiredRole: 'member' });
    return { ok: true, workspace };
  }

  async function _cloudPickWorkspaceFolder() {
    const picker = window.MeldexDropboxFolderPicker?.pickFolder || window.GBFolderPicker?.pickFolder;
    if (typeof picker === 'function') {
      const picked = await picker({ title: 'ワークスペースにするフォルダを選択' });
      const path = _workspaceFolderPath(window.GBFolderPicker?.toSourceRelativePath?.(picked) || picked?.path || picked?.relativePath || '');
      if (path) return { ok: true, path, name: _basename(path) || path };
    }
    return { ok: false, path: '', manual: true };
  }

  // --- 個人設定（テーマなどの見た目）の保存先 ---------------------------------
  // デスクトップ版と同じ「その人自身のDropbox個人管理領域」を読み書きする。
  // どちらの環境から開いても同じ実体を見るため、片方で整えた見た目がもう片方にも届く。
  const PERSONAL_PREFERENCE_DOCUMENTS = new Set(['icon-packs', 'theme-settings', 'shortcut-settings', 'topic-layout-templates', 'note-templates', 'board-templates', 'restore-point-policy', 'x-bookmarks-settings', 'quick-memo-tags', 'folder-navigation', 'reference-move-policy']);
  const SCOPED_PERSONAL_PREFERENCES = new Set(['quick-memo-tags', 'folder-navigation']);
  const WORKSPACE_PREFERENCE_DOCUMENTS = new Set(['restore-point-policy']);

  function _personalPreferenceKind() {
    const contract = window.MeldexSystemStorage;
    if (!contract) throw new Error('gb-system-storage.js が読み込まれていません');
    return contract.SystemStorageKind.USER_PREFERENCES;
  }

  async function _personalPreferenceAdapter() {
    const provider = await _requirePwaProvider('read');
    if (_runtime()?.isBrowserMode?.()) {
      return provider?.getSystemStorageAdapter?.() || null;
    }
    const factory = window.MeldexSystemStorageDropbox;
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!factory || !resolver?.resolveAdapterForProvider) return null;
    return resolver.resolveAdapterForProvider(provider, { personalOnly: true });
  }

  function _assertPersonalPreferenceName(name) {
    const doc = String(name || '').trim();
    // アイコン素材集は素材集ごとに1文書（icon-pack-<12桁の16進>）。
    if (!PERSONAL_PREFERENCE_DOCUMENTS.has(doc) && !/^icon-pack-[0-9a-f]{12}$/.test(doc)) throw _httpError(404, `未知の個人設定です: ${name}`);
    return doc;
  }

  async function _personalPreferenceScope(doc) {
    if (!SCOPED_PERSONAL_PREFERENCES.has(doc)) return {};
    if (doc === 'folder-navigation' && !_runtime()?.isDropboxMode?.()) return null;
    const session = await window.MeldexDropboxAuth?.getSession?.();
    const accountId = String(session?.accountId || session?.account?.account_id || '').trim();
    return accountId ? { scopeId: `dropbox-account:${accountId}` } : null;
  }

  async function _checkPersonalPreferenceScope(doc, scope) {
    if (!SCOPED_PERSONAL_PREFERENCES.has(doc)) return;
    if ((await _personalPreferenceScope(doc))?.scopeId !== scope?.scopeId) {
      throw _httpError(409, 'Dropboxアカウントが変わりました。読み直してください');
    }
  }

  async function _readPersonalPreference(name) {
    const doc = _assertPersonalPreferenceName(name);
    const scope = await _personalPreferenceScope(doc);
    if (!scope) return { available: false, exists: false, payload: null, revision: null };
    let adapter = null;
    try {
      adapter = await _personalPreferenceAdapter();
    } catch {
      adapter = null;
    }
    if (!adapter) return { available: false, exists: false, payload: null, revision: null };
    const readOptions = SCOPED_PERSONAL_PREFERENCES.has(doc)
      ? { expectedAccountId: scope.scopeId.slice('dropbox-account:'.length), fresh: true } : undefined;
    const record = await adapter.load(_personalPreferenceKind(), doc, readOptions);
    await _checkPersonalPreferenceScope(doc, scope);
    if (!record) return { available: true, exists: false, payload: null, revision: null, ...scope };
    return { available: true, exists: true, payload: record.payload, revision: record.revision, ...scope };
  }

  async function _writePersonalPreference(name, body) {
    const doc = _assertPersonalPreferenceName(name);
    const payload = body?.payload;
    if (!payload || typeof payload !== 'object') throw _httpError(400, 'payload はオブジェクトである必要があります');
    if (doc === 'folder-navigation' && (payload.version !== 1 || !Array.isArray(payload.favorites) || !Array.isArray(payload.recent))) {
      throw _httpError(400, 'お気に入り・最近使ったファイルの保存形式が不正です');
    }
    const scope = await _personalPreferenceScope(doc);
    if (!scope) return { available: false, ok: false, revision: null };
    let adapter = null;
    try {
      adapter = await _personalPreferenceAdapter();
    } catch {
      adapter = null;
    }
    if (!adapter) return { available: false, ok: false, revision: null };
    if (SCOPED_PERSONAL_PREFERENCES.has(doc) && body?.expectedScopeId !== scope.scopeId) {
      throw _httpError(409, 'Dropboxアカウントが変わりました。読み直してください');
    }
    if (SCOPED_PERSONAL_PREFERENCES.has(doc) && !Object.prototype.hasOwnProperty.call(body || {}, 'expectedRevision')) {
      throw _httpError(400, 'expectedRevision が必要です');
    }
    const options = {};
    if (SCOPED_PERSONAL_PREFERENCES.has(doc)) options.expectedAccountId = scope.scopeId.slice('dropbox-account:'.length);
    if (body?.initialSnapshot === true) {
      if (body.expectedRevision !== null || !['theme-settings', 'restore-point-policy'].includes(doc)
          || payload.updatedAt !== '1970-01-01T00:00:00.000Z') {
        throw _httpError(400, '初期設定の作成条件が不正です');
      }
      options.initialSnapshot = true;
    }
    if (Object.prototype.hasOwnProperty.call(body || {}, 'expectedRevision')) {
      options.expectedRevision = body.expectedRevision || null;
    }
    await _checkPersonalPreferenceScope(doc, scope);
    const record = await adapter.save(_personalPreferenceKind(), doc, payload, options);
    await _checkPersonalPreferenceScope(doc, scope);
    return { available: true, ok: true, revision: record?.revision || null, ...scope };
  }

  // M-026: 移動しても参照のパスを書き換えない設定（既定は無効）。個人設定 reference-move-policy を
  // 両版が同じ実体として読む（デスクトップ版は meldex_reference_move_policy.py）。画面側は移動の判断の
  // たびに通信しないよう値を覚え、古くなったら裏で読み直す。読めるまで・読めない時は無効
  // （今までどおり書き換える）。設定画面で保存した時は set() で即座に反映する。
  if (!window.MeldexReferenceIdPolicy) {
    const POLICY_DOCUMENT = 'reference-move-policy';
    const POLICY_MAX_AGE_MS = 60 * 1000;
    let policyEnabled = false;
    let policyLoadedAt = 0;
    let policyLoading = null;
    const policyFromPayload = payload => !!payload && typeof payload === 'object'
      && payload.version === 1 && payload.keepByIdOnMove === true;
    const policy = {
      get enabled() {
        if (Date.now() - policyLoadedAt > POLICY_MAX_AGE_MS) policy.refresh().catch(() => {});
        return policyEnabled;
      },
      set(value) {
        policyEnabled = value === true;
        policyLoadedAt = Date.now();
      },
      fromPayload: policyFromPayload,
      refresh() {
        if (policyLoading) return policyLoading;
        const fetcher = typeof window.apiFetch === 'function' ? window.apiFetch
          : (typeof apiFetch === 'function' ? apiFetch : null); // eslint-disable-line no-undef
        if (!fetcher) return Promise.resolve(policyEnabled);
        // 読み直しに失敗しても、次の判断のたびに通信を繰り返さないよう時刻を進める。
        policyLoadedAt = Date.now();
        policyLoading = Promise.resolve()
          .then(() => fetcher(`/personal-preferences/${POLICY_DOCUMENT}`, { silentError: true }))
          .then(res => {
            policyEnabled = !!(res && res.available && policyFromPayload(res.payload));
            policyLoadedAt = Date.now();
            return policyEnabled;
          })
          .catch(() => policyEnabled)
          .finally(() => { policyLoading = null; });
        return policyLoading;
      },
    };
    window.MeldexReferenceIdPolicy = policy;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && Date.now() - policyLoadedAt > POLICY_MAX_AGE_MS) {
          policy.refresh().catch(() => {});
        }
      });
    }
  }

  function _assertWorkspacePreferenceName(name) {
    const doc = String(name || '').trim();
    if (!WORKSPACE_PREFERENCE_DOCUMENTS.has(doc)) throw _httpError(404, `未知のワークスペース設定です: ${name}`);
    return doc;
  }

  function _workspacePreferenceRole(workspace) {
    const user = String(typeof getUsername === 'function' ? getUsername() : '').trim().toLowerCase();
    const member = (Array.isArray(workspace?.members) ? workspace.members : []).find(row =>
      user && String(row?.name || '').trim().toLowerCase() === user);
    return String(member?.role || '').trim().toLowerCase();
  }

  async function _workspacePreferenceContext(workspaceId, mode) {
    const store = await _readCloudWorkspaceStore();
    const workspace = store.workspaces.find(item => item?.id === String(workspaceId || '') && item.deleted !== true);
    if (!workspace) throw _httpError(404, 'ワークスペースが見つかりません');
    const role = _workspacePreferenceRole(workspace);
    if (!role) throw _httpError(403, 'このワークスペース設定を表示できません');
    if (mode === 'write' && !['owner', 'admin'].includes(role)) {
      throw _httpError(403, '復元ポイント方針を変更できるのは所有者または管理者だけです');
    }
    const provider = await _requirePwaProvider(mode === 'write' ? 'readwrite' : 'read');
    const resolver = window.MeldexDropboxManagementRootResolver;
    const registry = window.MeldexSourceFolderRegistry;
    if (!resolver?.resolveSharedWorkspaceTypedAdapter || !registry?.resolveDropboxPath) {
      return { available: false, workspace, role, adapter: null };
    }
    let dropboxPath = '';
    try { dropboxPath = registry.resolveDropboxPath(workspace.folder || ''); } catch {}
    if (!dropboxPath) return { available: false, workspace, role, adapter: null };
    try {
      const adapter = await resolver.resolveSharedWorkspaceTypedAdapter(
        provider, _personalPreferenceKind(), {
          workspaceDropboxPath: dropboxPath,
          workspaceId: workspace.id,
        },
      );
      return { available: true, workspace, role, adapter };
    } catch {
      return { available: false, workspace, role, adapter: null };
    }
  }

  async function _readWorkspacePreference(workspaceId, name) {
    const doc = _assertWorkspacePreferenceName(name);
    const context = await _workspacePreferenceContext(workspaceId, 'read');
    const base = { available: context.available, scope: 'workspace', workspaceId,
      role: context.role, readOnly: !['owner', 'admin'].includes(context.role) };
    if (!context.adapter) return { ...base, exists: false, payload: null, revision: null };
    const record = await context.adapter.load(_personalPreferenceKind(), doc);
    if (!record) return { ...base, exists: false, payload: null, revision: null };
    return { ...base, exists: true, payload: record.payload, revision: record.revision };
  }

  async function _writeWorkspacePreference(workspaceId, name, body) {
    const doc = _assertWorkspacePreferenceName(name);
    const payload = body?.payload;
    if (!payload || typeof payload !== 'object') throw _httpError(400, 'payload はオブジェクトである必要があります');
    const context = await _workspacePreferenceContext(workspaceId, 'write');
    if (!context.adapter) return { available: false, ok: false, revision: null,
      scope: 'workspace', workspaceId, role: context.role, readOnly: true };
    const options = {};
    if (body?.initialSnapshot === true) {
      if (body.expectedRevision !== null || payload.updatedAt !== '1970-01-01T00:00:00.000Z') {
        throw _httpError(400, '初期設定の作成条件が不正です');
      }
      options.initialSnapshot = true;
    }
    if (Object.prototype.hasOwnProperty.call(body || {}, 'expectedRevision')) {
      options.expectedRevision = body.expectedRevision || null;
    }
    const record = await context.adapter.save(_personalPreferenceKind(), doc, payload, options);
    return { available: true, ok: true, revision: record?.revision || null,
      scope: 'workspace', workspaceId, role: context.role, readOnly: false };
  }

  // ---- クラウド直結（端末内保存／Dropboxの両バックエンド）の圧縮・解凍・ZIP閲覧 ----
  // デスクトップ版 app/meldex_archive_service.py と同じ安全上限・巻き戻し方針を
  // gb-archive-zip-engine.js（自己完結ZIPエンジン）+ 既存のfileops抽象で実現する。

  async function _collectFolderFilesForZip(provider, folderPath, arcPrefix, entries) {
    const dirEntries = await _listDirectoryEntries(provider, folderPath);
    for (const entry of dirEntries) {
      const childPath = _joinPath(folderPath, entry.name);
      const childArcName = arcPrefix ? `${arcPrefix}/${entry.name}` : entry.name;
      if (entry.handle.kind === 'directory') {
        await _collectFolderFilesForZip(provider, childPath, childArcName, entries);
      } else {
        const file = await entry.handle.getFile();
        entries.push({ name: childArcName, data: new Uint8Array(await file.arrayBuffer()) });
      }
    }
  }

  function _requireArchiveEngine() {
    const engine = window.MeldexArchiveZipEngine;
    if (!engine) throw _httpError(500, '圧縮・解凍機能を読み込めませんでした。ページを再読み込みしてください');
    return engine;
  }

  async function _archiveCompress(provider, body) {
    const engine = _requireArchiveEngine();
    const rawPaths = Array.isArray(body?.paths) ? body.paths : [body?.path];
    const sourcePaths = rawPaths.map((value) => _normalizeFolderPath(String(value || ''))).filter(Boolean);
    if (!sourcePaths.length) throw _httpError(400, '圧縮対象を指定してください');

    const entries = [];
    for (const sourcePath of sourcePaths) {
      const resolved = await _resolveEntryHandle(provider, sourcePath);
      if (!resolved) throw _httpError(404, '圧縮対象が見つかりません');
      const baseName = _basename(sourcePath);
      if (resolved.kind === 'file') {
        const file = await resolved.handle.getFile();
        entries.push({ name: baseName, data: new Uint8Array(await file.arrayBuffer()) });
      } else {
        await _collectFolderFilesForZip(provider, sourcePath, baseName, entries);
      }
    }

    // 完成したZIPだけを最終名で置く。生成途中のZIPが保存先に残ることはない。
    const zipBytes = await engine.buildZip(entries);

    const rawOutput = String(body?.output_path || body?.outputPath || '').trim();
    let outputDir;
    let outputStem;
    if (rawOutput) {
      const normalizedOutput = _normalizeFolderPath(rawOutput);
      outputDir = _dirname(normalizedOutput);
      outputStem = _splitNameAndExt(_basename(normalizedOutput)).stem || _basename(normalizedOutput);
    } else {
      const first = sourcePaths[0];
      outputDir = _dirname(first);
      const firstStem = _splitNameAndExt(_basename(first)).stem || _basename(first);
      outputStem = firstStem + (sourcePaths.length > 1 ? '_他' : '');
    }
    const finalStem = await _uniqueName(provider, outputDir, outputStem, '.zip');
    const finalName = `${finalStem}.zip`;
    const outputPath = _joinPath(outputDir, finalName);
    await _writeBytes(provider, outputPath, zipBytes);
    const created = new Date().toISOString();
    return { ok: true, path: outputPath, name: finalName, count: sourcePaths.length,
      entry: { path: outputPath, name: finalName, type: 'archive', ext: '.zip', size: zipBytes.length, created, modified: created } };
  }

  async function _archiveReadArchiveBytes(provider, rawArchivePath) {
    const normalizedArchivePath = _normalizeFolderPath(rawArchivePath);
    if (_splitNameAndExt(_basename(normalizedArchivePath)).ext.toLowerCase() !== '.zip'
        && !window.MeldexDocumentPackage?.formatForPath(normalizedArchivePath)) {
      throw _httpError(404, 'ZIPファイルが見つかりません');
    }
    const resolved = await _resolveEntryHandle(provider, normalizedArchivePath);
    if (!resolved || resolved.kind !== 'file') throw _httpError(404, 'ZIPファイルが見つかりません');
    const file = await resolved.handle.getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { normalizedArchivePath, bytes };
  }

  async function _archiveBrowse(provider, url) {
    const engine = _requireArchiveEngine();
    const { normalizedArchivePath, bytes } = await _archiveReadArchiveBytes(provider, url.searchParams.get('path') || '');
    let parsed;
    try {
      parsed = await engine.parseZip(bytes);
    } catch (error) {
      throw _httpError(error?.status || 400, error?.message || 'ZIPを読み込めませんでした');
    }
    let member;
    try {
      member = engine.normalizeMemberPath(url.searchParams.get('member') || '', { allowRoot: true });
    } catch (error) {
      throw _httpError(error?.status || 400, error?.message || '安全でないZIP内パスです');
    }
    const prefix = member ? `${member}/` : '';
    const childrenByKey = new Map();
    for (const info of parsed.members.values()) {
      if (prefix && !info.name.startsWith(prefix)) continue;
      const remainder = info.name.slice(prefix.length);
      if (!remainder) continue;
      const slashIndex = remainder.indexOf('/');
      const leaf = slashIndex >= 0 ? remainder.slice(0, slashIndex) : remainder;
      const isDir = slashIndex >= 0 || info.isDir;
      const childMember = prefix + leaf;
      const key = leaf.toLowerCase();
      const existing = childrenByKey.get(key);
      if (existing && existing.is_dir !== isDir) {
        throw _httpError(400, `ファイルとフォルダが衝突しています: ${leaf}`);
      }
      if (existing) continue;
      childrenByKey.set(key, {
        name: leaf,
        path: `zip:${normalizedArchivePath}!/${childMember}`,
        type: engine.entryType(leaf, isDir),
        is_dir: isDir,
        size: isDir ? null : info.size,
        modified: info.modifiedIso,
        ext: isDir ? '' : _splitNameAndExt(leaf).ext.toLowerCase(),
        archive_path: normalizedArchivePath,
        archive_member: childMember,
        read_only: true,
      });
    }
    const items = Array.from(childrenByKey.values()).sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' });
    });
    return {
      ok: true,
      archive_path: normalizedArchivePath,
      member,
      name: member ? (member.split('/').pop() || member) : _basename(normalizedArchivePath),
      read_only: true,
      message: 'ZIP内は読み取り専用です',
      items,
    };
  }

  function _archiveBytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  }

  async function _archiveFile(provider, url) {
    const engine = _requireArchiveEngine();
    try {
      const result = await engine.readArchiveMemberViaProvider(
        provider,
        url.searchParams.get('path') || '',
        url.searchParams.get('member') || '',
      );
      return {
        ok: true,
        name: result.name,
        mime: result.mime,
        size: result.bytes.length,
        data: `data:${result.mime};base64,${_archiveBytesToBase64(result.bytes)}`,
      };
    } catch (error) {
      throw _httpError(error?.status || 400, error?.message || 'ZIP内のファイルを読み込めませんでした');
    }
  }

  function _archiveExtractDirName(archivePath) {
    const base = _basename(archivePath);
    if (base.toLowerCase().endsWith('.zip')) return base.slice(0, -4);
    return _splitNameAndExt(base).stem || base;
  }

  // 圧縮ファイルからの制作管理シート定義の上書き保護（Cloud版）。
  //
  // デスクトップ版 meldex_api_shell._check_managed_sheet は
  // meldex_production_management_support.production_sheet_folder_note_name を
  // archive_service.extract_zip_archive の target_check に渡し、ZIP内の各メンバーの
  // 「解凍先での最終パス」が「…/制作管理/シート/<シート名>/<シート名>.md」に一致したら
  // 実際の書き込み（一時展開すら）を始める前に 409 で拒否する。ここではその判定規則を
  // JSへ移植し、_archiveExtract でも書き込み開始前（decode/write より前）に同じ判定を行う。
  //
  // 正規化はデスクトップ版 normalized_path_segments / path_segments_match と揃える:
  // 区切り記号の統一（\ → /）、先頭・途中の "."、末尾スラッシュ、".." の字句解決、
  // Unicode NFC正規化、英字の大文字小文字を無視した比較。判定はパスの「末尾4要素」
  // （制作管理/シート/<name>/<name>.md）で行い、vaultのどの階層に制作管理があっても
  // 検出できるようにする（デスクトップ版と同じ仕様）。
  //
  // 既存の gb-data-access-dropbox-fileops-core.js の _isProductionFolderNotePath と
  // gb-data-access-dropbox-expanded.part01.js の _isProductionProtectedStructurePath は
  // どちらも「先頭からの4要素・単純な===比較」で判定しており、(1) 別ファイルのIIFE内に
  // ローカル定義されているためここから参照できない、(2) NFC正規化・大文字小文字無視を
  // 行っていない、という理由でここでは再利用せず、デスクトップ版と厳密に揃えた実装を
  // 別名で用意する（二重実装ではあるが、既存2箇所も既に同種の理由でそれぞれ独立している）。
  const _PM_ROOT_NAME = '制作管理';
  const _PM_SHEETS_DIR = 'シート';

  function _pmNormalizedPathSegments(path) {
    const text = String(path || '').replace(/\\/g, '/');
    const segments = [];
    for (const raw of text.split('/')) {
      const part = raw.trim().normalize('NFC');
      if (!part || part === '.') continue;
      if (part === '..') { segments.pop(); continue; }
      segments.push(part);
    }
    return segments;
  }

  function _pmSegmentsMatch(actual, expected) {
    // Python版の str.casefold() 相当が無いため toLowerCase() で代用する。
    // 比較対象は日本語のフォルダ名（大文字小文字の概念が無い）と ".md" 拡張子のみのため、
    // casefold と toLowerCase の差（一部の特殊文字での展開規則差）は実用上影響しない。
    return String(actual || '').normalize('NFC').toLowerCase()
      === String(expected || '').normalize('NFC').toLowerCase();
  }

  function _pmManagedSheetFolderNoteName(path) {
    const segments = _pmNormalizedPathSegments(path);
    if (segments.length < 4) return '';
    const note = segments[segments.length - 1];
    const sheet = segments[segments.length - 2];
    const sheetsDir = segments[segments.length - 3];
    const root = segments[segments.length - 4];
    if (!sheet) return '';
    if (!_pmSegmentsMatch(root, _PM_ROOT_NAME)) return '';
    if (!_pmSegmentsMatch(sheetsDir, _PM_SHEETS_DIR)) return '';
    // 列定義の実体は現行の定義ファイル（_meldex_sheet.json）。旧形式の同名ノート（<シート名>.md）も守る
    // （デスクトップ版 production_sheet_folder_note_name と同じ2つ）。
    return (_pmSegmentsMatch(note, '_meldex_sheet.json') || _pmSegmentsMatch(note, `${sheet}.md`)) ? sheet : '';
  }

  function _pmIsManagedSheetFolderNotePath(path) {
    return !!_pmManagedSheetFolderNoteName(path);
  }
  // 制作管理シートの列定義ファイルかどうかの判定はここ1か所だけに置く。汎用の保存・版の復元・フォルダの版の復元・
  // 取り込み・競合の解決（gb-data-access-dropbox-fileops-*）、構造の変更（gb-data-access-dropbox-expanded）、
  // 解凍（この下）が同じ関数を使う。
  window.__MeldexPwaDataAccessInternals._isProductionSheetSchemaFilePath = _pmIsManagedSheetFolderNotePath;

  async function _archiveExtract(provider, body) {
    const engine = _requireArchiveEngine();
    const rawPath = String(body?.path || '').trim();
    if (!rawPath) throw _httpError(400, '解凍対象を指定してください');
    const normalizedArchivePath = _normalizeFolderPath(rawPath);
    const archiveExt = _splitNameAndExt(_basename(normalizedArchivePath)).ext.toLowerCase();
    if (archiveExt !== '.zip') {
      throw _httpError(400, 'クラウド版ではZIP形式以外の圧縮ファイルは解凍できません。デスクトップ版をご利用ください');
    }
    const archiveHandle = await _resolveEntryHandle(provider, normalizedArchivePath);
    if (!archiveHandle || archiveHandle.kind !== 'file') throw _httpError(404, '圧縮ファイルが見つかりません');
    const archiveFile = await archiveHandle.handle.getFile();
    const archiveBytes = new Uint8Array(await archiveFile.arrayBuffer());

    let parsed;
    try {
      parsed = await engine.parseZip(archiveBytes);
    } catch (error) {
      throw _httpError(error?.status || 400, error?.message || 'ZIPを読み込めませんでした');
    }

    const rawOutputDir = String(body?.output_dir || body?.outputDir || '').trim();
    const outputDir = rawOutputDir
      ? _normalizeFolderPath(rawOutputDir)
      : _joinPath(_dirname(normalizedArchivePath), _archiveExtractDirName(normalizedArchivePath));
    if (!outputDir) throw _httpError(400, '解凍先を決められませんでした');

    const existingOutput = await _resolveEntryHandle(provider, outputDir);
    if (existingOutput) {
      if (existingOutput.kind !== 'directory') throw _httpError(409, `解凍先が既に存在します: ${_basename(outputDir)}`);
      const existingChildren = await _listDirectoryEntries(provider, outputDir);
      if (existingChildren.length) throw _httpError(409, `解凍先が既に存在します: ${_basename(outputDir)}`);
    }
    const outputPreexisted = !!existingOutput;

    // デスクトップ版と同じ保護: 解凍先での最終パスが制作管理シートのフォルダノート
    // （…/制作管理/シート/<シート名>/<シート名>.md）に一致するメンバーが1件でもあれば、
    // 一時展開・書き込みを一切始める前に拒否する。
    for (const info of parsed.members.values()) {
      const finalPath = _joinPath(outputDir, info.name);
      if (_pmIsManagedSheetFolderNotePath(finalPath)) {
        throw _httpError(409, '圧縮ファイルから制作管理のシート定義は上書きできません');
      }
    }

    // 全メンバーを先に検証・復元してから書き込みを始める
    // （壊れたZIP・上限超過なら書き込みを一切始めない）。
    const members = Array.from(parsed.members.values());
    const decodedFiles = [];
    for (const info of members) {
      if (info.isDir) continue;
      let data;
      try {
        data = await engine.extractMember(archiveBytes, info);
      } catch (error) {
        throw _httpError(error?.status || 400, error?.message || 'ZIPの展開に失敗しました');
      }
      decodedFiles.push({ name: info.name, data });
    }

    async function rollback() {
      try {
        if (outputPreexisted) {
          const leftovers = await _listDirectoryEntries(provider, outputDir);
          for (const leftover of leftovers) {
            await _removeEntry(provider, _joinPath(outputDir, leftover.name));
          }
        } else {
          await _removeEntry(provider, outputDir);
        }
      } catch (_) {
        // 巻き戻し自体の失敗は、呼び出し元へ伝える元のエラーを優先する
      }
    }

    try {
      for (const info of members) {
        if (!info.isDir) continue;
        await _directoryHandle(provider, _joinPath(outputDir, info.name), true);
      }
      if (!members.length) await _directoryHandle(provider, outputDir, true);
      for (const file of decodedFiles) {
        await _writeBytes(provider, _joinPath(outputDir, file.name), file.data);
      }
    } catch (error) {
      await rollback();
      throw _httpError(500, `解凍中にエラーが発生しました: ${error?.message || error}`);
    }

    return { ok: true, path: outputDir, name: _basename(outputDir), count: decodedFiles.length };
  }

  async function _handleArchiveRoute(pathname, method, body, url) {
    const provider = await _requirePwaProvider(method === 'GET' ? 'read' : 'readwrite');
    if (pathname === '/archive/compress' && method === 'POST') return _archiveCompress(provider, body);
    if (pathname === '/archive/extract' && method === 'POST') return _archiveExtract(provider, body);
    if (pathname === '/archive/browse' && method === 'GET') return _archiveBrowse(provider, url);
    if (pathname === '/archive/file' && method === 'GET') return _archiveFile(provider, url);
    throw _httpError(404, '未対応のアーカイブ操作です');
  }

  async function _pwaJsonRequest(path, opts) {
    const method = String(opts?.method || 'GET').toUpperCase();
    const body = opts?.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : (opts?.body || {});
    const url = new URL('http://local' + String(path || ''));
    const pathname = url.pathname;

    if (pathname === '/vault' && method === 'GET') return _pwaWorkspaceDescriptor();
    if (pathname === '/vaults' && method === 'GET') {
      const workspace = await _pwaWorkspaceDescriptor();
      return { vaults: workspace.name ? [workspace] : [], current: workspace.path || '' };
    }
    if (pathname === '/outliner-roots' && method === 'GET') return _pwaRoots();
    if (pathname === '/outliner-roots' && method === 'PUT') return _setPwaRoots(body?.roots || []);
    if (pathname === '/home-folder' && method === 'GET') return _pwaHomeFolder();
    if (pathname === '/ui-config' && method === 'GET') return _safeReadJson(PWA_UI_CONFIG_KEY, {});
    if (pathname === '/ui-config' && method === 'PUT') {
      const current = _safeReadJson(PWA_UI_CONFIG_KEY, {});
      const desired = body && typeof body === 'object' ? body : {};
      const currentRevision = await _pwaUiConfigRevision(current);
      const desiredRevision = await _pwaUiConfigRevision(desired);
      if (currentRevision === desiredRevision) return { ok: true, unchanged: true, revision: currentRevision };
      const captured = await _pwaCaptureUiConfigVersion(current, '設定変更前');
      try {
        _requiredWriteJson(PWA_UI_CONFIG_KEY, desired);
      } catch (error) {
        if (captured.changed) _requiredWriteJson(PWA_UI_CONFIG_HISTORY_KEY, captured.previousRows);
        throw error;
      }
      return { ok: true, revision: desiredRevision };
    }
    if (pathname === '/ui-config/history' && method === 'GET') {
      const current = _safeReadJson(PWA_UI_CONFIG_KEY, {});
      const history = _requiredReadJson(PWA_UI_CONFIG_HISTORY_KEY, []);
      return {
        currentRevision: await _pwaUiConfigRevision(current),
        versions: (Array.isArray(history) ? history : []).map(({ snapshot, ...version }) => version),
      };
    }
    const uiConfigHistoryMatch = pathname.match(/^\/ui-config\/history\/([^/]+)(\/restore)?$/);
    if (uiConfigHistoryMatch && method === (uiConfigHistoryMatch[2] ? 'POST' : 'GET')) {
      const versionId = decodeURIComponent(uiConfigHistoryMatch[1]);
      const history = _requiredReadJson(PWA_UI_CONFIG_HISTORY_KEY, []);
      const saved = (Array.isArray(history) ? history : []).find(row => row?.versionId === versionId);
      if (!saved || !saved.snapshot || typeof saved.snapshot !== 'object') throw _httpError(404, '指定した設定の版がありません');
      if (await _pwaUiConfigRevision(saved.snapshot) !== saved.sourceRevision) throw _httpError(409, '保存版の設定の整合性を確認できません');
      const current = _safeReadJson(PWA_UI_CONFIG_KEY, {});
      const currentRevision = await _pwaUiConfigRevision(current);
      if (!uiConfigHistoryMatch[2]) {
        const keys = [...new Set([...Object.keys(saved.snapshot), ...Object.keys(current)])].sort();
        return {
          versionId, currentRevision, version: saved.snapshot, current,
          changes: keys.filter(key => _pwaStableJson(saved.snapshot[key]) !== _pwaStableJson(current[key])).map(key => ({
            key, versionValue: saved.snapshot[key], currentValue: current[key],
          })),
        };
      }
      if (String(body?.expectedRevision || '') !== currentRevision) throw _httpError(409, '表示後に設定が変更されたため復元を中止しました');
      const captured = await _pwaCaptureUiConfigVersion(current, '設定復元前');
      try {
        _requiredWriteJson(PWA_UI_CONFIG_KEY, saved.snapshot);
      } catch (error) {
        if (captured.changed) _requiredWriteJson(PWA_UI_CONFIG_HISTORY_KEY, captured.previousRows);
        throw error;
      }
      return {
        ok: true, config: saved.snapshot, revision: saved.sourceRevision,
        reload: { scope: 'ui-config' },
      };
    }
    if (pathname === '/beta/consent') {
      const consentKey = 'meldex-beta-consent-v1';
      if (method === 'GET') return { consent: _safeReadJson(consentKey, null) };
      if (method === 'PUT') {
        _safeWriteJson(consentKey, body?.consent || null);
        return { ok: true, consent: body?.consent || null };
      }
      if (method === 'DELETE') {
        try { localStorage.removeItem(consentKey); } catch {}
        return { ok: true };
      }
    }
    if (pathname === '/system-fonts' && method === 'GET') return { families: [] };
    if (pathname === '/jobs' && method === 'GET') return { jobs: [] };
    if (pathname === '/startup-ready' && method === 'POST') return { ok: true };
    if (pathname === '/cli-chat/config' && method === 'GET') {
      return { enabled: false, providers: {}, available: false };
    }
    if (pathname === '/settings-db/debug-report/exists' && method === 'GET') return { exists: false };
    if (pathname === '/dropbox-link/status' && method === 'GET') {
      return {
        available: false,
        detected: false,
        activeSyncRoot: '',
        roots: [],
        unsharedLocalFolders: [],
      };
    }
    if (pathname === '/settings-transfer/status' && method === 'GET') {
      return {
        user_data_dir: 'このブラウザの端末内ストレージ',
        items: { config_file: { exists: false }, db_path: { exists: false } },
      };
    }
    if (pathname === '/file-associations/status' && method === 'GET') {
      return { ok: true, supported: false, apps: {} };
    }
    if (pathname === '/team' && method === 'GET') {
      const folder = url.searchParams.get('folder') || '';
      const team = await _readManagedTeamFile(folder);
      Object.entries(team.members || {}).forEach(([name, info]) => _cacheTeamAvatar(name, info?.avatar || '', folder));
      return _toTeamPayload(team);
    }
    if (pathname === '/team/sync' && method === 'POST') {
      const folder = body?.folder || '';
      return _syncTeamMember(folder, body);
    }
    if (pathname === '/team/merge' && method === 'POST') {
      const folder = body?.folder || '';
      return _mergeTeamMember(folder, body);
    }
    if (pathname === '/team/remove' && method === 'POST') {
      const folder = body?.folder || '';
      const name = String(body?.name || '').trim();
      await _writeTeamFileMerged(folder, team => {
        delete team.members[name];
        return team;
      });
      return { ok: true };
    }
    if (pathname === '/workspaces' && method === 'GET') return _cloudWorkspaceList();
    if (pathname === '/workspaces/pick-folder' && method === 'POST') return _cloudPickWorkspaceFolder();
    if (pathname === '/workspaces' && method === 'POST') return _cloudCreateWorkspace(body);
    {
      const syncMatch = pathname.match(/^\/workspaces\/([^/]+)\/sync-profile$/);
      if (syncMatch && method === 'POST') return _cloudSyncWorkspaceProfile(decodeURIComponent(syncMatch[1]), body);
      const memberMatch = pathname.match(/^\/workspaces\/([^/]+)\/members\/([^/]+)$/);
      if (memberMatch && method === 'PUT') return _cloudUpsertWorkspaceMember(decodeURIComponent(memberMatch[1]), decodeURIComponent(memberMatch[2]), body);
      if (memberMatch && method === 'DELETE') return _cloudRemoveWorkspaceMember(decodeURIComponent(memberMatch[1]), decodeURIComponent(memberMatch[2]));
      const itemMatch = pathname.match(/^\/workspaces\/([^/]+)$/);
      if (itemMatch && method === 'PUT') return _cloudUpdateWorkspace(decodeURIComponent(itemMatch[1]), body);
      if (itemMatch && method === 'DELETE') return _cloudDeleteWorkspace(decodeURIComponent(itemMatch[1]));
    }
    if (pathname === '/file-ids' && method === 'POST') {
      const result = {};
      (Array.isArray(body?.paths) ? body.paths : []).forEach((pathValue) => {
        const key = String(pathValue || '');
        result[key] = key ? _fnvFileId(_normalizePath(key)) : null;
      });
      return result;
    }
    // M-026: 参照の番号。デスクトップ版の /api/reference-ids/* と同じ形で答える。
    // lookup は一覧・照会で覚えた番号だけを返す（fetch: true のときだけ、知らないパスを1件1回照会する）。
    // resolve は 覚えた番号 → 番号で1回照会 → 書かれたパス の順。書かれたパスの実在はここでは確かめない
    // （無いときの旧パス互換台帳・リンク切れ表示は、各経路の既存の開き方に任せる）。
    if (pathname === '/reference-ids/lookup' && method === 'POST') {
      const provider = await _requirePwaProvider('read');
      const ids = {};
      const paths = (Array.isArray(body?.paths) ? body.paths : []).slice(0, 5000).map((value) => String(value || ''));
      const unknown = [];
      paths.forEach((key) => {
        const id = key ? window.MeldexReferenceIds?.knownIdForPath?.(provider, _normalizePath(key)) || '' : '';
        ids[key] = id;
        if (key && !id) unknown.push(key);
      });
      if (body?.fetch === true && typeof provider.getMetadata === 'function') {
        for (let offset = 0; offset < unknown.length; offset += 6) {
          await Promise.all(unknown.slice(offset, offset + 6).map(async (key) => {
            try {
              const meta = await provider.getMetadata(_normalizePath(key));
              if (meta && window.MeldexReferenceIds?.isDropboxId?.(meta.id)) ids[key] = meta.id;
            } catch (_) { /* 番号なしで作る（後で補う） */ }
          }));
        }
      }
      return { ids };
    }
    if (pathname === '/reference-ids/resolve' && method === 'POST') {
      const provider = await _requirePwaProvider('read');
      const refs = (Array.isArray(body?.refs) ? body.refs : []).slice(0, 5000);
      const results = [];
      for (let offset = 0; offset < refs.length; offset += 6) {
        results.push(...await Promise.all(refs.slice(offset, offset + 6).map((ref) => {
          const path = ref && ref.path ? _normalizePath(String(ref.path)) : '';
          return window.MeldexReferenceIds.resolveReferencePath(provider, { id: ref?.id, path }, { kind: ref?.kind || '' });
        })));
      }
      return { results };
    }
    if (pathname === '/version' && method === 'GET') {
      const semver = String(window.MeldexCloudRuntimeConfig?.version?.semver || window.MeldexReleaseConfig?.fallbackSemver || '0.5.x').replace(/^v/i, '').split(/\s+/)[0] || '0.5.x';
      const betaLabel = String(window.MeldexReleaseConfig?.betaLabel || 'BETA');
      const variant = _runtime()?.isBrowserMode?.() ? 'browser-local' : 'dropbox';
      return { version: `v${semver} ${betaLabel}`, semver, variant, build: '', commit: '' };
    }
    // ブラウザからはOSのアクセントカラーを読めない。以前は固定の青を返していたが、
    // それは「OSの設定を反映した色」ではないため、デスクトップ版と見た目がずれる原因になる。
    // 取得できないことを正直に返し、テーマ側はブラウザ標準のアクセント色へ委ねる。
    if (pathname === '/os-accent-color' && method === 'GET') return { color: '', available: false };
    if (pathname.startsWith('/personal-preferences/')) {
      const name = pathname.slice('/personal-preferences/'.length);
      if (method === 'GET') return _readPersonalPreference(name);
      if (method === 'PUT') return _writePersonalPreference(name, body);
    }
    {
      const workspacePreferenceMatch = pathname.match(/^\/workspace-preferences\/([^/]+)\/([^/]+)$/);
      if (workspacePreferenceMatch) {
        const workspaceId = decodeURIComponent(workspacePreferenceMatch[1]);
        const name = decodeURIComponent(workspacePreferenceMatch[2]);
        if (method === 'GET') return _readWorkspacePreference(workspaceId, name);
        if (method === 'PUT') return _writeWorkspacePreference(workspaceId, name, body);
      }
    }
    if (pathname.startsWith('/archive/')) {
      return _handleArchiveRoute(pathname, method, body, url);
    }

    for (const handler of window.__MeldexPwaDataAccessExtensions || []) {
      const result = await handler({
        method, body, url, pathname, headers: opts?.headers, signal: opts?.signal,
        onBacklinkProgress: pathname === '/backlinks/query' ? opts?.onBacklinkProgress : undefined,
        onBrowsePreview: pathname === '/browse' && method === 'GET' ? opts?.onBrowsePreview : undefined,
      });
      if (result !== NOT_HANDLED) {
        if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) _notifyRequestCompleted({ pathname, method, url, body, result });
        return result;
      }
    }
    return NOT_HANDLED;
  }

  // Observers of a completed Cloud write (M-030: the sheet-to-form catalog
  // drops what a form write or move changed). An observer only reads the
  // request and its result; its failure never fails the write.
  const _requestCompletedHooks = window.__MeldexPwaRequestCompletedHooks = window.__MeldexPwaRequestCompletedHooks || [];
  function _notifyRequestCompleted(event) {
    for (const hook of _requestCompletedHooks) {
      try { hook(event); } catch (error) { console.warn('[Meldex] 書き込み後の通知に失敗しました', error); }
    }
  }

  let _pwaUiConfigWriteTail = Promise.resolve();
  async function requestJson(path, opts) {
    const started = performance.now();
    const requestOpts = opts || {};
    const mode = _runtime()?.getMode?.() || 'legacy';
    const logBase = {
      action: String(path || ''),
      method: _requestMethod(requestOpts),
      payload: _summarizePayload(requestOpts.body),
    };
    if (_runtime()?.isBrowserDataMode?.()) {
      const endpoint = String(path || '').split('?')[0].replace(/^\/api/, '');
      // 背景同期の結果を待つ検索・チャット等を、この待機へ巻き込まない。
      const quickRead = endpoint === '/browse' && typeof requestOpts.onBrowsePreview === 'function'
        || endpoint === '/file' && new URLSearchParams(String(path || '').split('?')[1]).get('note_revisit') === '1';
      const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(_requestMethod(requestOpts))
        && ['/outliner/duplicate', '/outliner/save-as', '/outliner/move', '/outliner/move-batch',
          '/active-lock', '/active-lock/acquire-batch'].includes(endpoint);
      const finishForeground = (quickRead || mutation) && requestOpts.background !== true
        ? window.MeldexPortableKnowledge?.beginForegroundWork?.() : null;
      try {
        const changesUiConfig = _requestMethod(requestOpts) !== 'GET'
          && (endpoint === '/ui-config' || /^\/ui-config\/history\/[^/]+\/restore$/.test(endpoint));
        const send = () => _pwaJsonRequest(path, requestOpts);
        let localResult;
        if (changesUiConfig) {
          // The browser implementation awaits hashing/history before publishing.
          // Serialize both ordinary saves and restores, including other tabs.
          const run = () => globalThis.navigator?.locks?.request
            ? navigator.locks.request(PWA_UI_CONFIG_KEY, send) : send();
          const pending = _pwaUiConfigWriteTail.catch(() => {}).then(run);
          _pwaUiConfigWriteTail = pending;
          localResult = await pending;
        } else localResult = await send();
        if (localResult === NOT_HANDLED) {
          _logCompare({ ...logBase, adapter: `${mode}-unhandled`, durationMs: Math.round(performance.now() - started) });
          const err = new Error('この操作を完了できませんでした。画面を更新してもう一度試してください。');
          err.status = 500;
          err.code = 'cloud_route_unwired';
          err.route = String(path || '');
          throw err;
        }
        _logCompare({ ...logBase, adapter: mode, durationMs: Math.round(performance.now() - started) });
        return localResult;
      } finally { finishForeground?.(); }
    }
    const result = await _legacyJsonRequest(path, requestOpts);
    _logCompare({ ...logBase, adapter: 'legacy', durationMs: Math.round(performance.now() - started), mode });
    return result;
  }

  function _teamAvatarUrl(name, query) {
    if (!_runtime()?.isBrowserDataMode?.()) return _resource().teamAvatar(name, query);
    const folder = query?.folder ? _normalizeFolderPath(query.folder) : '';
    return _cachedTeamAvatar(name, folder) || _avatarFallbackUrl(name);
  }

  function _authAvatarUrl(name, query) {
    if (!_runtime()?.isBrowserDataMode?.()) return _resource().authAvatar(name, query);
    if (typeof getUsername === 'function' && getUsername() === name) return localStorage.getItem('meldex-avatar') || _avatarFallbackUrl(name);
    return _avatarFallbackUrl(name);
  }

  window.MeldexDataAccess = {
    requestJson,
    putJson(path, body) {
      return requestJson(path, { method: 'PUT', body });
    },
    postJson(path, body) {
      return requestJson(path, { method: 'POST', body });
    },
    deleteJson(path) {
      return requestJson(path, { method: 'DELETE' });
    },
    bootstrap: {
      getWorkspace() {
        return requestJson('/vault');
      },
      getVault() {
        return requestJson('/vault');
      },
      getRoots() {
        return requestJson('/outliner-roots');
      },
      setRoots(roots) {
        return requestJson('/outliner-roots', { method: 'PUT', body: { roots } });
      },
      getHomeFolder() {
        return requestJson('/home-folder');
      },
      getUiConfig() {
        return requestJson('/ui-config');
      },
      setUiConfig(config) {
        return requestJson('/ui-config', { method: 'PUT', body: config });
      },
    },
    team: {
      syncProfile(payload) {
        return requestJson('/team/sync', { method: 'POST', body: payload });
      },
      listMembers(folder) {
        const query = folder ? ('?folder=' + encodeURIComponent(folder)) : '';
        return requestJson('/team' + query);
      },
      avatarUrl(name, query) {
        return _teamAvatarUrl(name, query);
      },
      authAvatarUrl(name, query) {
        return _authAvatarUrl(name, query);
      },
    },
    fileId: {
      resolvePaths(paths) {
        return requestJson('/file-ids', { method: 'POST', body: { paths } });
      },
      stableIdForPath(path) {
        return path ? _fnvFileId(_normalizePath(path)) : '';
      },
    },
    meta: {
      getVersion() {
        return requestJson('/version');
      },
      getOsAccentColor() {
        return requestJson('/os-accent-color');
      },
    },
  };
})();
