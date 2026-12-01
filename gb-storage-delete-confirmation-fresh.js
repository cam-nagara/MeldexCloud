/* Fresh, bounded Dropbox reads used only by destructive-operation confirmation. */
(function () {
  'use strict';

  function _normalize(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  }

  function _basename(path) { return _normalize(path).split('/').pop() || ''; }

  function _modifiedMs(value) {
    const parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  async function statDropbox(provider, relativePath, { skipMissingGuard = false } = {}) {
    const normalized = _normalize(relativePath);
    const location = provider._dropboxLocation(normalized);
    let meta;
    try {
      meta = await provider._rpc('files/get_metadata', {
        path: location.path, include_deleted: false,
        include_has_explicit_shared_members: false,
      }, skipMissingGuard ? { ...location, skipMissingGuard: true } : location);
    } catch (error) {
      if (/not_found/i.test(error?.message || '')) return null;
      throw error;
    }
    const modified = meta.server_modified || meta.client_modified || '';
    return { kind: meta['.tag'] === 'folder' ? 'directory' : 'file',
      name: meta.name || _basename(normalized), path: normalized,
      size: Number(meta.size || 0), modified, modifiedMs: _modifiedMs(modified), meta };
  }

  async function walkDropbox(provider, relativePath, limits = {}) {
    const normalized = _normalize(relativePath);
    const maxEntries = Number(limits.maxEntries || 20000);
    const maxPathBytes = Number(limits.maxPathBytes || 4 * 1024 * 1024);
    const sourceId = window.MeldexSourceFolderRegistry?.parseSourcePath?.(normalized)?.sourceId || '';
    const location = provider._dropboxLocation(normalized);
    const generation = provider._folderSnapshotGeneration;
    const locationKey = JSON.stringify(location);
    const rootPrefix = location.path.replace(/\/$/, '').toLowerCase() + '/';
    const assertCurrent = () => {
      if (generation !== provider._folderSnapshotGeneration || locationKey !== JSON.stringify(provider._dropboxLocation(normalized))) {
        throw Object.assign(new Error('一覧の取得中にDropboxの保存先が変更されました'), { status: 409 });
      }
    };
    const rows = [];
    const cursors = new Set();
    const encoder = new TextEncoder();
    let pathBytes = 0;
    let payload = await provider._rpc('files/list_folder', {
      path: location.path, recursive: true, include_deleted: false,
      include_has_explicit_shared_members: false, include_mounted_folders: true,
    }, { ...location, skipMissingGuard: true });
    while (true) {
      assertCurrent();
      if (!Array.isArray(payload?.entries)) {
        throw Object.assign(new Error('Dropboxの参照確認の一覧が不完全です'), { status: 503 });
      }
      for (const entry of payload.entries) {
        if (entry['.tag'] !== 'file' && entry['.tag'] !== 'folder') continue;
        const remotePath = entry.path_display || entry.path_lower || '';
        if (!remotePath.toLowerCase().startsWith(rootPrefix)) {
          throw Object.assign(new Error('Dropboxの一覧が確認対象の範囲を超えています'), { status: 503 });
        }
        const path = provider._relativeFromDropboxPath(remotePath, sourceId);
        pathBytes += encoder.encode(path).byteLength;
        if (rows.length >= maxEntries || pathBytes > maxPathBytes) {
          throw Object.assign(new Error('フォルダの確認上限を超えました'), {
            status: 503, code: 'dropbox_walk_budget_exceeded',
          });
        }
        const modified = entry.server_modified || entry.client_modified || '';
        rows.push({ path, kind: entry['.tag'] === 'folder' ? 'directory' : 'file',
          size: Number(entry.size || 0), modified, modifiedMs: _modifiedMs(modified), meta: entry });
      }
      if (!payload.has_more) break;
      if (!payload.cursor || cursors.has(payload.cursor)) {
        throw Object.assign(new Error('Dropboxの参照確認のカーソルが進みません'), { status: 503 });
      }
      cursors.add(payload.cursor);
      payload = await provider._rpc('files/list_folder/continue', { cursor: payload.cursor }, location);
    }
    return rows;
  }

  function _parseJson(value) {
    try { return JSON.parse(String(value || '')); } catch (_) { return {}; }
  }

  async function readDropboxTextBounded(provider, relativePath, maxBytes, listedVersion) {
    const normalized = _normalize(relativePath);
    const location = provider._dropboxLocation(normalized);
    const metadata = () => provider._rpc('files/get_metadata', {
      path: location.path, include_deleted: false, include_has_explicit_shared_members: false,
    }, location);
    const before = await metadata();
    const changed = () => Object.assign(new Error('Dropboxファイルの読込中に内容が変わりました'), {
      status: 409, meldexCode: 'etag_conflict',
    });
    if (listedVersion && (before?.id !== listedVersion.id || before?.rev !== listedVersion.rev)) throw changed();
    if (!Number.isFinite(maxBytes) || maxBytes < 0 || Number(before?.size || 0) > maxBytes) {
      throw Object.assign(new Error('参照影響の読取上限を超えました'), { status: 503 });
    }
    const response = await provider._content('files/download', { path: location.path }, undefined, location);
    const downloaded = _parseJson(response.headers.get('dropbox-api-result'));
    const reader = response.body?.getReader?.();
    if (!reader) throw Object.assign(new Error('Dropboxのbounded読込を利用できません'), { status: 503 });
    const decoder = new TextDecoder();
    let total = 0, text = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw Object.assign(new Error('参照影響の読取上限を超えました'), { status: 503 });
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    const after = await metadata();
    if (!before?.rev || before.rev !== downloaded.rev || before.rev !== after?.rev
        || (listedVersion && (downloaded.id !== listedVersion.id || after?.id !== listedVersion.id))) {
      throw changed();
    }
    provider._rememberMeta(normalized, after);
    return text;
  }

  const contract = window.MeldexStorageDeleteConfirmationFresh = Object.freeze({
    statDropbox, walkDropbox, readDropboxTextBounded,
  });
  const prototype = window.MeldexStorageAdapter?.DropboxStorageProvider?.prototype;
  if (!prototype) throw new Error('DropboxStorageProvider is not loaded');
  prototype.statPathFresh = function (path, options) { return contract.statDropbox(this, path, options); };
  prototype.walkEntriesFresh = function (path, limits) { return contract.walkDropbox(this, path, limits); };
  prototype.readTextBounded = function (path, maxBytes, listedVersion) {
    return contract.readDropboxTextBounded(this, path, maxBytes, listedVersion);
  };
})();
