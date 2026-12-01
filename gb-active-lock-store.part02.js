  /* gb-active-lock-store.part02.js: part01.js の続き。変更系リクエストのロック確認・ルート処理・移動時の付け替え・公開API。 */
  function _pathDir(path) {
    const text = _normalizeFolderPath(path || '');
    const index = text.lastIndexOf('/');
    return index > 0 ? text.slice(0, index) : '';
  }

  function _pathBase(path) {
    const text = _normalizeFolderPath(path || '');
    const index = text.lastIndexOf('/');
    return index >= 0 ? text.slice(index + 1) : text;
  }

  function _joinPath(parent, child) {
    return _normalizeFolderPath([parent, child].filter(Boolean).join('/'));
  }

  function _splitNameAndExtension(name) {
    const text = String(name || '');
    const index = text.lastIndexOf('.');
    if (index <= 0) return { stem: text, extension: '' };
    return { stem: text.slice(0, index), extension: text.slice(index) };
  }

  async function _entryKind(provider, path) {
    if (!path) return '';
    if (typeof provider?.statPath === 'function') return String((await provider.statPath(path))?.kind || '');
    if (typeof internals._resolveEntryHandle === 'function') {
      return String((await internals._resolveEntryHandle(provider, path))?.kind || '');
    }
    return '';
  }

  async function _moveTarget(provider, sourcePath, destFolder, isFile) {
    if (!sourcePath || !destFolder) return '';
    if (_pathDir(sourcePath) === destFolder) return sourcePath;
    const sourceName = _pathBase(sourcePath);
    const split = _splitNameAndExtension(sourceName);
    const baseName = isFile ? split.stem : sourceName;
    const extension = isFile ? split.extension : '';
    let candidate = _joinPath(destFolder, baseName + extension);
    if (!await _pathExists(provider, candidate)) return candidate;
    for (let index = 1; index < 10000; index += 1) {
      candidate = _joinPath(destFolder, `${baseName}_${String(index).padStart(4, '0')}${extension}`);
      if (!await _pathExists(provider, candidate)) return candidate;
    }
    return _joinPath(destFolder, `${baseName}_${Date.now()}${extension}`);
  }

  function _renameTarget(sourcePath, newName, isFile) {
    if (!sourcePath || !newName) return '';
    const extension = isFile ? _splitNameAndExtension(_pathBase(sourcePath)).extension : '';
    return _joinPath(_pathDir(sourcePath), String(newName).replace(/[\\/]/g, '').trim() + extension);
  }

  function _addCandidate(candidates, value, options = {}) {
    const path = _normalizeFolderPath(value || '');
    if (!path) return;
    candidates.push({
      path,
      includeDescendants: options.includeDescendants === true,
      purpose: String(options.purpose || ''),
    });
  }

  function _uniqueCandidates(candidates) {
    const byPath = new Map();
    for (const candidate of candidates || []) {
      const key = _normalize(candidate?.path || '');
      if (!key) continue;
      const previous = byPath.get(key);
      byPath.set(key, previous ? {
        ...previous,
        includeDescendants: previous.includeDescendants || candidate.includeDescendants,
      } : candidate);
    }
    return [...byPath.values()];
  }

  async function _candidatePaths({ pathname, url, body, provider }) {
    const candidates = [];
    const legacyIncludeDescendants = pathname.includes('folder') || pathname.includes('delete-batch');
    const query = (key, options = {}) => _addCandidate(candidates, url.searchParams.get(key), {
      includeDescendants: options.includeDescendants ?? legacyIncludeDescendants,
      purpose: options.purpose,
    });
    const payload = (key, options = {}) => _addCandidate(candidates, body?.[key], {
      includeDescendants: options.includeDescendants ?? legacyIncludeDescendants,
      purpose: options.purpose,
    });
    const both = (key, options) => { query(key, options); payload(key, options); };
    if (pathname === '/db-metadata' || pathname === '/db-property/rename') {
      // シート全体を変える保存は、ほかの人がロックしている行（トピック）とも食い違うので、中の行も含めて確かめる
      // （セルの入力は行だけをロックする。2026-11-25）。表示の設定だけの保存は行の中身を変えないので、シートだけ。
      const schema = pathname === '/db-property/rename'
        || Object.keys(body || {}).some(key => !['view_config', 'operation_id', 'expected_schema_revision', 'path', 'db_path'].includes(key));
      both('path', { includeDescendants: schema });
      payload('db_path', { includeDescendants: schema });
    } else if (pathname === '/file' || pathname === '/value' || pathname === '/replace') {
      both('path');
      payload('entry_path');
      payload('folder_path');
    } else if (pathname === '/upload-file') {
      both('path');
      payload('dir');
    } else if (pathname === '/outliner/add') {
      payload('parent');
    } else if (pathname === '/outliner/delete') {
      const sourcePath = _normalizeFolderPath(body?.path || '');
      _addCandidate(candidates, sourcePath, {
        includeDescendants: await _entryKind(provider, sourcePath) === 'directory',
        purpose: 'source',
      });
    } else if (pathname === '/outliner/delete-batch') {
      for (const item of Array.isArray(body?.items) ? body.items : []) {
        const sourcePath = _normalizeFolderPath(item?.path || '');
        _addCandidate(candidates, sourcePath, {
          includeDescendants: await _entryKind(provider, sourcePath) === 'directory',
          purpose: 'source',
        });
      }
    } else if (pathname === '/outliner/duplicate') {
      const srcPath = _normalizeFolderPath(body?.path || '');
      if (srcPath) _addCandidate(candidates, _pathDir(srcPath));
    } else if (pathname === '/outliner/save-as') {
      payload('path');
      payload('dest_folder');
    } else if (pathname === '/outliner/move') {
      const sourcePath = _normalizeFolderPath(body?.path || '');
      const destFolder = _normalizeFolderPath(body?.dest_folder || '');
      const sourceKind = await _entryKind(provider, sourcePath);
      _addCandidate(candidates, sourcePath, {
        includeDescendants: sourceKind === 'directory',
        purpose: 'source',
      });
      _addCandidate(candidates, await _moveTarget(provider, sourcePath, destFolder, sourceKind === 'file'), {
        includeDescendants: false,
        purpose: 'destination',
      });
    } else if (pathname === '/outliner/move-batch') {
      // まとめての移動も、1件の移動と同じく移動元と移動先を候補にする
      const destFolder = _normalizeFolderPath(body?.dest_folder || '');
      for (const item of Array.isArray(body?.items) ? body.items : []) {
        const sourcePath = _normalizeFolderPath(item?.path || '');
        if (!sourcePath) continue;
        const sourceKind = await _entryKind(provider, sourcePath);
        _addCandidate(candidates, sourcePath, { includeDescendants: sourceKind === 'directory', purpose: 'source' });
        _addCandidate(candidates, await _moveTarget(provider, sourcePath, destFolder, sourceKind === 'file'), {
          includeDescendants: false, purpose: 'destination',
        });
      }
    } else if (pathname === '/outliner/rename' || pathname === '/entity/rename') {
      const oldPath = _normalizeFolderPath(pathname === '/outliner/rename' ? body?.old_path : body?.path);
      const boardTitle = pathname === '/outliner/rename' && body?.type === 'board' ? window.GBPathUtils?.displayTitle : null;
      const newName = boardTitle ? boardTitle.storageName(body?.new_name) : String(body?.new_name || '').replace(/[\\/]/g, '').trim();
      const sourceKind = await _entryKind(provider, oldPath);
      const isFile = sourceKind === 'file' || (sourceKind !== 'directory' && !!_splitNameAndExtension(_pathBase(oldPath)).extension);
      _addCandidate(candidates, oldPath, {
        includeDescendants: sourceKind === 'directory',
        purpose: 'source',
      });
      const titleOnly = boardTitle ? body?.title_only === true : window.GBPathUtils?.isDisplayTitleRename?.(pathname, body);
      const destination = boardTitle && isFile
        ? _joinPath(_pathDir(oldPath), newName + internals._splitNameAndExt(_pathBase(oldPath)).ext)
        : _renameTarget(oldPath, newName, isFile);
      if (!titleOnly) _addCandidate(candidates, destination, {
        includeDescendants: false,
        purpose: 'destination',
      });
    } else if (pathname === '/entity/create') {
      payload('parent_path');
    } else if (pathname === '/entity/auto-name') {
      payload('db_path');
      payload('entry_path');
      payload('path');
    } else if (pathname === '/folder-links/add' || pathname === '/folder-links/remove') {
      payload('folder_path');
      payload('file_path');
    } else if (pathname === '/annotations' || pathname === '/annotations/restore' || pathname === '/annotations/orphan-by-target') {
      payload('target_path');
    } else if (pathname === '/import-csv' || pathname === '/import-xlsx') {
      payload('csv_path');
      payload('xlsx_path');
      payload('db_path');
    } else if (pathname === '/public-form/submit') {
      payload('db_path');
    } else if (pathname === '/production-management/entries') {
      payload('path');
    } else if (pathname.startsWith('/calendar-db/events') || pathname.startsWith('/calendar-db/sync') || pathname.startsWith('/calendar-db/ical') || pathname.startsWith('/calendar-db/caldav')) {
      both('db_path');
    } else if (pathname === '/version/restore' || pathname === '/version/restore-db' || pathname === '/version/restore-folder' || pathname === '/version/delete-folder' || pathname === '/version/delete-db') {
      payload('path');
    }
    return _uniqueCandidates(candidates);
  }

  async function guardMutationRequest({ method, body, url, pathname, headers }) {
    if (method === 'GET') return;
    if (method === 'POST' && READ_POST_ENDPOINTS.has(pathname)) return;
    if (pathname === '/active-lock' || pathname.startsWith('/active-lock/')) return;
    const provider = await internals._requirePwaProvider('readwrite');
    const candidates = await _candidatePaths({ pathname, url, body, provider });
    if (!candidates.length) return;
    if (['/value', '/production-management/entries'].includes(pathname)
        && candidates.some(candidate => /(^|\/)制作管理(?:\/|$)/.test(String(candidate.path || '').replace(/\\/g, '/')))) {
      await window.MeldexProductionManagement?.waitForCloudProductionIdle?.(provider);
    }
    const token = _token(body || {}, headers);
    const tokenHash = await _tokenHash(token);
    // One mutation evaluates all candidates against one fresh snapshot of each
    // management scope. Never retain it for another mutation or account.
    const stores = new Map();
    for (const candidate of candidates) {
      if (!candidate.path || _isSystemExcluded(candidate.path)) continue;
      const scope = await _scopeForPath(provider, candidate.path);
      const key = scope?.scopeKey || scope;
      if (!stores.has(key)) stores.set(key, await _readStore(provider, scope));
      const target = scope ? _canonicalForScope(scope, candidate.path) : _normalizeFolderPath(candidate.path);
      const entry = _findConflict(stores.get(key).entries, target, tokenHash, {
        includeDescendants: candidate.includeDescendants,
      }, scope);
      if (entry) throw _conflictError(_localizedEntry(entry, scope), candidate.path);
    }
  }

  handlers.push(async function _dropboxActiveLockHandler({ method, body, url, pathname, headers }) {
    if (pathname === '/active-lock' && method === 'GET') {
      const provider = await internals._requirePwaProvider('read');
      return list(provider);
    }
    if (pathname === '/active-lock/check' && method === 'GET') {
      const provider = await internals._requirePwaProvider('read');
      return check(provider, url.searchParams.get('path') || '', _headerValue(headers, HEADER), {
        includeDescendants: url.searchParams.get('include_descendants') === 'true',
      });
    }
    if (pathname === '/active-lock' && method === 'PUT') {
      const provider = await internals._requirePwaProvider('readwrite');
      await _waitForProductionLock(provider, [body?.path || '']);
      return acquire(provider, body || {}, headers);
    }
    if (pathname === '/active-lock/acquire-batch' && method === 'POST') {
      const provider = await internals._requirePwaProvider('readwrite');
      return acquireBatch(provider, body || {}, headers);
    }
    if (pathname === '/active-lock/heartbeat' && method === 'POST') {
      const provider = await internals._requirePwaProvider('readwrite');
      return heartbeat(provider, body || {}, headers);
    }
    if (pathname === '/active-lock/release-all' && method === 'POST') {
      const provider = await internals._requirePwaProvider('readwrite');
      return releaseAll(provider, _token(body || {}, headers), body?.holder_id || body?.holderId || '');
    }
    if (pathname === '/active-lock/release-batch' && method === 'POST') {
      const provider = await internals._requirePwaProvider('readwrite');
      return releaseBatch(provider, body || {}, headers);
    }
    if (pathname === '/active-lock' && method === 'DELETE') {
      const provider = await internals._requirePwaProvider('readwrite');
      return release(
        provider,
        url.searchParams.get('path') || body?.path || '',
        _token(body || {}, headers),
        url.searchParams.get('holder_id') || body?.holder_id || body?.holderId || '',
      );
    }
    await guardMutationRequest({ method, body, url, pathname, headers });
    return NOT_HANDLED;
  });

  window.__MeldexPwaPathMutationHooks = window.__MeldexPwaPathMutationHooks || [];
  window.__MeldexPwaPathMutationHooks.push(async event => {
    const provider = await internals._requirePwaProvider('readwrite').catch(() => null);
    if (!provider) return;
    const oldPath = _normalizeFolderPath(event?.oldPath || event?.path || '');
    const newPath = _normalizeFolderPath(event?.newPath || '');
    const isDelete = event?.action === 'delete';
    const isMove = event?.action === 'rename' || event?.action === 'move';
    if (!oldPath || (!isDelete && !isMove) || (isMove && !newPath)) return;
    let oldScope = null;
    let canonicalOld = '';
    try {
      oldScope = await _scopeForPath(provider, oldPath);
      canonicalOld = _canonicalForScope(oldScope, oldPath);
    } catch {
      return; // スコープを判定できない場合はロック台帳を書き換えない。
    }
    let newScope = null;
    let canonicalNew = '';
    if (isMove) {
      try {
        newScope = await _scopeForPath(provider, newPath);
        canonicalNew = _canonicalForScope(newScope, newPath);
      } catch {
        return;
      }
    }
    const base = canonicalOld.toLowerCase();
    const crossScope = !!newScope && newScope.scopeKey !== oldScope.scopeKey;
    const moveResult = await _mutateStore(provider, oldScope, entries => {
      const next = [];
      const moved = [];
      let changed = false;
      for (const row of entries) {
        const matchedForm = _entryCanonicalForms(row, oldScope).find((form) => {
          const cur = form.toLowerCase();
          return cur === base || (event?.isFolder && cur.startsWith(base + '/'));
        });
        if (!matchedForm) {
          next.push(row);
          continue;
        }
        changed = true;
        if (isDelete) continue;
        const nextPath = matchedForm.toLowerCase() === base
          ? canonicalNew
          : canonicalNew + matchedForm.slice(canonicalOld.length);
        const rewritten = {
          ...row,
          path: _normalizeFolderPath(nextPath),
          path_space: 'root',
          normalized_path: _normalize(nextPath),
        };
        if (crossScope) moved.push(rewritten);
        else next.push(rewritten);
      }
      return changed ? { entries: next, result: { ok: true, moved } } : false;
    }).catch(() => null);
    const moved = Array.isArray(moveResult?.moved) ? moveResult.moved : [];
    if (!moved.length || !newScope) return;
    // スコープをまたぐ移動: 移動先スコープのストアへ引き継ぐ(短期リースのため
    // 途中失敗してもハートビートの再取得で自己回復する)。
    await _mutateStore(provider, newScope, entries => {
      const movedKeys = new Set(moved.map(row => `${row.token_hash}:${row.normalized_path}`));
      const kept = entries.filter(row => !movedKeys.has(`${row.token_hash}:${row.normalized_path}`));
      return { entries: [...kept, ...moved], result: { ok: true } };
    }).catch(() => {});
  });

  window.MeldexActiveLockStore = {
    list,
    check,
    acquire,
    acquireBatch,
    heartbeat,
    release,
    releaseBatch,
    releaseAll,
    guardMutationRequest,
  };
})();
