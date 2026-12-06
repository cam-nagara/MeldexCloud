      const allFiles = _boolParam(url.searchParams.get('all_files'));
      const detail = _boolParam(url.searchParams.get('detail'));
      const foldersOnly = _boolParam(url.searchParams.get('folders_only'));
      const formHierarchy = _boolParam(url.searchParams.get('form_hierarchy'));
      const treePreview = _boolParam(url.searchParams.get('tree_preview'));
      const isDropbox = typeof provider?._dropboxLocation === 'function';
      const folders = [];
      const files = [];
      let preview = typeof onBrowsePreview === 'function' ? onBrowsePreview : null;
      const buildItem = (entry, basicOnly = false, optimisticPreview = false) => _buildBrowseItem(
        provider,
        entry.path || _joinPath(browsePath, entry.name),
        entry.handle,
        {
          allFiles,
          detail,
          signal,
          classifyDirectories: allFiles || detail,
          shallowDirectory: isDropbox,
          basicOnly,
          optimisticPreview,
        },
      );
      const publishPreview = items => {
        if (!preview || signal?.aborted) return;
        const ready = items.filter(item => item && (!foldersOnly || _isBrowseContainerItem(item))
          && (!formHierarchy || !['form-app', 'database'].includes(item.type)));
        if (!ready.length) return;
        const publish = preview;
        preview = null;
        try { publish(ready.map(item => ({ ...item }))); }
        catch (error) { console.warn('フォルダの先行表示に失敗しました', error); }
      };
      const publishTreePreview = rows => publishPreview(rows.filter(({ name }) => name && !/^[._]/.test(name))
        .slice(0, 8).map(row => ({ name: row.name, path: row.path || _joinPath(browsePath, row.name),
          type: row.handle.kind === 'directory' ? 'folder' : 'file' })));
      let entries;
      try {
        entries = await _listDirectoryEntries(provider, browsePath, preview ? (page, isCurrent) => {
          if (treePreview) {
            if (isCurrent()) publishTreePreview(page);
            return;
          }
          void (async () => {
            const basic = [];
            for (const entry of page.slice(0, 24)) {
              const item = await buildItem(entry, true);
              if (item) basic.push(item);
              if (basic.length >= 6) break;
            }
            if (isCurrent()) publishPreview(basic);
            if (!preview || !isCurrent()) return;
            const verified = await Promise.all(page.slice(0, 6).map(entry => buildItem(entry)));
            if (isCurrent()) publishPreview(verified);
          })().catch(() => { /* The complete listing can still succeed. */ });
        } : undefined);
      } catch (error) {
        preview = null;
        throw error;
      }
      if (isDropbox && entries.length) {
        await internals._warmBrowseMetaCache?.(provider, browsePath, entries);
      }
      if (treePreview) {
        publishTreePreview(entries);
      } else if (isDropbox && preview && internals._hasUncachedBrowseDocs?.(entries, foldersOnly)) {
        const previewFolders = [];
        const previewFiles = [];
        for (const entry of entries) {
          if (foldersOnly && entry.handle?.kind !== 'directory') continue;
          const item = await buildItem(entry, false, true);
          if (!item) continue;
          if (_isBrowseContainerItem(item)) previewFolders.push(item);
          else if (!foldersOnly) previewFiles.push(item);
        }
        publishPreview(_sortBrowseItems(previewFolders, sort, order).concat(_sortBrowseItems(previewFiles, sort, order)));
      }
      // Keep six reads available, even when one item needs a slow child listing.
      // The finishing order never changes the sorted result.
      const built = new Array(entries.length);
      let next = 0;
      let ready = 0;
      const enrich = async () => {
        while (next < entries.length) {
          signal?.throwIfAborted();
          const index = next++;
          const targetEntry = entries[index];
          if (isDropbox && foldersOnly && targetEntry?.handle?.kind !== 'directory') {
            built[index] = null;
            continue;
          }
          const item = await buildItem(targetEntry);
          signal?.throwIfAborted();
          built[index] = item;
          if (++ready === 6 && ready < entries.length) publishPreview(built.filter(Boolean));
        }
      };
      const [, links] = await Promise.all([
        Promise.all(Array.from({ length: Math.min(entries.length, 6) }, enrich)),
        _cloudFolderLinksInFolder(provider, browsePath),
      ]);
      preview = null;
      if (isDropbox) {
        if (!foldersOnly) internals._learnFolderBrowseMetaFromEntries?.(provider, browsePath, entries);
        await internals._flushBrowseMetaWrites?.();
      }
      for (const item of built) {
        if (!item) continue;
        if (_isBrowseContainerItem(item)) folders.push(item);
        else if (!foldersOnly) files.push(item);
      }
      const items = _sortBrowseItems(folders, sort, order).concat(_sortBrowseItems(files, sort, order));
      const existing = new Set(items.map((item) => item.path));
      for (const linked of links) {
        signal?.throwIfAborted();
        if (!linked.resolved || existing.has(linked.path)) continue;
        const entry = await _resolveEntryHandle(provider, linked.path);
        if (!entry) continue;
        const item = await _buildBrowseItem(provider, linked.path, entry.handle, {
          allFiles,
          detail,
          signal,
          classifyDirectories: allFiles || detail,
          shallowDirectory: isDropbox,
        });
        if (!item) continue;
        if (_isBrowseContainerItem(item)) {
          items.push({ ...item, linked: true, exists: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
          continue;
        }
        if (foldersOnly) continue;
        if (item) items.push({ ...item, linked: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
      }
      if (formHierarchy) {
        const nested = new Set();
        for (const item of items) {
          if (item.type !== 'form-app') continue;
          try {
            const doc = JSON.parse(await provider.readText(item.path));
            if (doc.meldex?.topic_attachment === true) continue;
            if (doc.fileType !== 'meldex-form' || doc.schema_version !== 1 || !doc.sheet?.path) continue;
            // M-026: シートの番号（sheet.cloud_id）を先に引く（覚えた番号だけ・通信0回）。無ければ sheet.path
            const sheetPath = _normalizeFolderPath(window.MeldexReferenceIds?.knownPathForId?.(provider, doc.sheet.cloud_id) || doc.sheet.path);
            const handle = await _resolveEntryHandle(provider, sheetPath);
            if (!handle) continue;
            const child = await _buildBrowseItem(provider, sheetPath, handle, { allFiles, detail, signal, classifyDirectories: true });
            if (child?.type !== 'database') continue;
            item.children = [{ ...child, _form_parent_path: item.path }]; nested.add(sheetPath);
          } catch (_) { /* A broken form reference never hides its sheet. */ }
        }
        return items.filter(item => item.type !== 'database' || !nested.has(_normalizeFolderPath(item.path)));
      }
      return items;
    }
    if (pathname === '/check-type' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      const entry = await _resolveEntryHandle(provider, targetPath);
      if (!entry) return { type: 'unknown', exists: false };
      if (entry.kind === 'directory') {
        return { type: await _classifyDirectoryType(provider, targetPath, { signal }), exists: true };
      }
      return { type: (await _classifyFileType(provider, targetPath, {})) || 'unknown', exists: true };
    }
    if (pathname === '/images-in-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      // include_videos=1 はビューワーのフォルダ内前後移動用（サーバー版 /api/images-in-folder と同じ拡張子集合）
      const includeVideos = url.searchParams.get('include_videos') === '1';
      const videoExts = new Set(['.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v', '.ogv']);
      const includeAudio = url.searchParams.get('include_audio') === '1';
      const audioExts = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac']);
      const entries = await _listDirectoryEntries(provider, targetPath);
      const items = [];
      for (const entry of entries) {
        if (entry.handle.kind !== 'file') continue;
        const ext = _splitNameAndExt(entry.name).ext.toLowerCase();
        if (!IMAGE_EXTS.has(ext) && !(includeVideos && videoExts.has(ext)) && !(includeAudio && audioExts.has(ext))) continue;
        const itemPath = entry.path || _joinPath(targetPath, entry.name);
        // M-028: Dropboxでは一覧で分かった大きさ・更新日時を使う。以前は寸法も要らないのに
        // フォルダ内の全画像・動画の原寸を順にダウンロードしていた（ビューワーを開くたび）。
        const stats = entry.handle.listedStats || await _fileStats(entry.handle);
        items.push({ name: entry.name, path: itemPath, size: stats.size, modified: stats.modified });
      }
      return items;
    }

    if (pathname === '/file' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!filePath) throw new Error('path は必須です');
      if (!_isTextLikePath(filePath)) throw new Error('Binary file cannot be read as text');
      const metadataOnly = _boolParam(url.searchParams.get('metadata_only'));
      const expectedProviderId = String(url.searchParams.get('expected_provider_id') || '');
      const identityRead = !!expectedProviderId && !metadataOnly && typeof provider.readBytesSnapshot === 'function';
      const resolveFile = typeof _resolveFileEntryHandle === 'function' ? _resolveFileEntryHandle : _resolveEntryHandle;
      // A fresh identity-bound download is authoritative even when the prior
      // contents of its parent directory still show this path as missing.
      const entry = identityRead ? null : await resolveFile(provider, filePath);
      if (!identityRead && (!entry || entry.kind !== 'file')) {
        throw Object.assign(new Error(`ファイルが見つかりません: ${filePath}`), {
          status: 404, code: 'file_missing', meldexCode: 'file_missing',
        });
      }
      if (metadataOnly) {
        const etag = await _fileEtag(provider, filePath, entry);
        const stats = await _fileStats(entry.handle).catch(() => ({ size: 0 }));
        return {
          path: filePath,
          ...await _fileIdentityAndRevision(provider, filePath, entry, etag),
          size: Number(stats.size || 0),
        };
      }
      const snapshot = await _readFileSnapshot(provider, filePath, entry, {
        revisit: _boolParam(url.searchParams.get('note_revisit')),
        includeIdentity: true,
        skipMissingGuard: identityRead,
      });
      if (expectedProviderId && snapshot.providerId !== expectedProviderId) {
        throw Object.assign(new Error('読み込んだファイルの実体が変わりました'), {
          status: 409, code: 'cloud_file_identity_mismatch',
        });
      }
      const identityMeta = snapshot.providerId ? { id: snapshot.providerId } : null;
      _recordReferenceRead?.(provider, filePath, snapshot);
      const rememberRevContent = (etagVal, rawTextVal) => {
        if (!etagVal || typeof rawTextVal !== 'string' || rawTextVal.length > 2 * 1024 * 1024 || !provider || typeof provider !== 'object') return;
        const rootMap = (globalThis.__MeldexCloudFileRevContentCache ||= new WeakMap());
        let providerMap = rootMap.get(provider);
        if (!providerMap) { providerMap = new Map(); rootMap.set(provider, providerMap); }
        const cacheKey = `${filePath}\n${etagVal}`;
        providerMap.delete(cacheKey);
        providerMap.set(cacheKey, rawTextVal);
        while (providerMap.size > 256) providerMap.delete(providerMap.keys().next().value);
      };
      if (_boolParam(url.searchParams.get('raw_text'))) {
        const content = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(snapshot.bytes);
        rememberRevContent(snapshot.etag, new TextDecoder('utf-8', { ignoreBOM: /\.md$/i.test(filePath) }).decode(snapshot.bytes));
        return {path:filePath,content,...await _fileIdentityAndRevision(provider,filePath,entry,snapshot.etag,identityMeta,content)};
      }
      if (/\.csv$/i.test(filePath)) {
        const bytes = snapshot.bytes;
        const view = new Uint8Array(bytes);
        const bom = view.length >= 3 && view[0] === 0xEF && view[1] === 0xBB && view[2] === 0xBF;
        let content;
        let encoding = bom ? 'utf-8-bom' : 'utf-8';
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          content = new TextDecoder('shift_jis', { fatal: true }).decode(bytes);
          encoding = 'cp932';
        }
        const dialect = window.MeldexCsv?.detectDialect?.(content, { encoding, bom }) || {};
        const etag = snapshot.etag;
        if (encoding !== 'cp932') rememberRevContent(etag, new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes));
        return {
          path: filePath,
          content,
          ...await _fileIdentityAndRevision(provider, filePath, entry, etag, identityMeta, content),
          encoding,
          bom,
          delimiter: dialect.delimiter || ',',
          newline: dialect.newline || '\n',
        };
      }
      const etag = snapshot.etag;
      const isNote = /\.md$/i.test(filePath);
      const raw = new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes);
      rememberRevContent(etag, raw);
      const content = isNote ? raw.replace(/\r\n?/g, '\n') : raw;
      return {
        path: filePath,
        content,
        display_title: window.GBPathUtils?.displayTitle?.read(content, filePath) || "",
        ...await _fileIdentityAndRevision(provider, filePath, entry, etag, identityMeta, content),
      };
    }

    if (pathname === '/file' && (method === 'PUT' || method === 'POST')) {
      const provider = await _requirePwaProvider('readwrite');
      if (body?._file_icon_write && !window.MeldexFileIcons?.matchesScope(body._file_icon_scope,provider)) {
        throw new Error('保存先が変わりました。アイコンを開き直してください');
      }
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!filePath) throw new Error('path は必須です');
      if (_isProductionFolderNotePath(filePath)) {
        throw new Error('制作管理の列定義ファイルは汎用ファイル保存から変更できません');
      }
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(filePath, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため変更できません: ${filePath}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const knownDropboxLock = typeof window.getItemDropboxLockInfo === 'function'
        ? window.getItemDropboxLockInfo(filePath, provider) : null;
      if (knownDropboxLock?.dropbox_locked) {
        const holder = knownDropboxLock.dropbox_lockholder ? `（ロック中: ${knownDropboxLock.dropbox_lockholder}）` : '';
        throw Object.assign(new Error(`Dropbox上で他のユーザーがファイルをロックしているため変更できません${holder}: ${filePath}`), {
          status: 423, httpStatus: 423, code: 'dropbox_file_locked', meldexCode: 'dropbox_file_locked',
          lockholder: knownDropboxLock.dropbox_lockholder,
        });
      }
      const rawInputContent = String(body?.content ?? '');
      let content = rawInputContent;
      _rejectProductionLegacyEntryContent(filePath, content);
      const skipIfMissing = !!(body?.skip_if_missing || body?.skipIfMissing);
      const forceOverwrite = !!(body?.force_overwrite || body?.forceOverwrite);
      const createOnly = !!(body?.create_only || body?.createOnly);
      const explicitEtag = String(body?.if_match_etag || body?.ifMatchEtag || '').trim();
      const transportEtag = _dropboxTransportRevisionToken(body);
      if (explicitEtag && transportEtag && explicitEtag !== transportEtag) {
        const error = new Error('if_match_etagとtransport_revisionが一致しません');
        error.status = 400; error.code = 'revision_field_mismatch'; error.meldexCode = 'revision_field_mismatch';
        throw error;
      }
      const expectedEtag = explicitEtag || transportEtag;
      const isNote = /\.md$/i.test(filePath);
      const canonical = value => isNote ? String(value).replace(/\r\n?/g, '\n') : String(value).replace(/\r\n/g, '\n');
      const revRootMap = (globalThis.__MeldexCloudFileRevContentCache ||= new WeakMap());
      const getProviderRevMap = () => {
        if (!provider || typeof provider !== 'object') return null;
        let map = revRootMap.get(provider);
        if (!map) { map = new Map(); revRootMap.set(provider, map); }
        return map;
      };
      const evictFileRevContent = () => {
        const map = getProviderRevMap();
        if (!map) return;
        const prefix = `${filePath}\n`;
        for (const k of [...map.keys()]) {
          if (k.startsWith(prefix)) map.delete(k);
        }
      };
      const rememberSavedRevContent = (etagVal, savedText) => {
        const map = getProviderRevMap();
        if (!map || !etagVal || typeof savedText !== 'string' || savedText.length > 2 * 1024 * 1024) return;
        evictFileRevContent();
        const key = `${filePath}\n${etagVal}`;
        map.set(key, savedText);
        while (map.size > 256) map.delete(map.keys().next().value);
      };
      const supportsFastRevSave = typeof provider?.getVaultPath === 'function'
        && typeof provider?.uploadBytesConditional === 'function'
        && !Object.prototype.hasOwnProperty.call(provider, 'uploadBytesConditional');
      const providerRevMap = supportsFastRevSave ? getProviderRevMap() : null;
      const cachedBaseRaw = expectedEtag && providerRevMap ? providerRevMap.get(`${filePath}\n${expectedEtag}`) : undefined;
      const hasFastBase = supportsFastRevSave && (cachedBaseRaw !== undefined || typeof body?.base_content === 'string');
      // M-034: expectedEtag と基準本文(revキャッシュまたは base_content)が揃っている場合は、
      // 事前の getDirectoryHandle / get_metadata / files/download を一切発行せず直接条件付き保存する。
      if (expectedEtag && !createOnly && !forceOverwrite && hasFastBase) {
        const fastCurrent = cachedBaseRaw !== undefined ? cachedBaseRaw : body.base_content;
        const fastView = isNote ? fastCurrent.replace(/\r\n?/g, '\n') : fastCurrent;
        let fastCandidate = rawInputContent;
        if (/\.mel-map$/i.test(filePath)) {
          const map = window.MeldexMapDocument;
          if (!map?.parse) throw new Error('マップの保存検査を読み込めませんでした');
          try {
            map.parse(fastCandidate);
            if (fastCurrent) map.parse(fastCurrent);
          } catch (error) {
            error.status = 422; error.code = 'invalid_map_document'; error.meldexCode = 'invalid_map_document';
            throw error;
          }
        }
        if (!body?._file_icon_write && window.MeldexFileIcons) {
          fastCandidate = window.MeldexFileIcons.preserve(fastCandidate, fastView, filePath);
        }
        const titleHelper = window.GBPathUtils?.displayTitle;
        const storedTitle = titleHelper?.read(fastView, filePath);
        if (titleHelper && (body?.display_title || storedTitle)) {
          fastCandidate = titleHelper.write(fastCandidate, body?.display_title || storedTitle, filePath);
        }
        await _assertNoBoardTypeDowngrade(provider, filePath, fastCandidate, fastView);
        const fastIncomingFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, fastCandidate);
        if (fastIncomingFmt) {
          const existingFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, fastView);
          const fmt = existingFmt === fastIncomingFmt ? fastIncomingFmt : null;
          if (fmt) {
            const existingDocId = String(window.MeldexDocumentIdentity?.readDocumentId?.(fastView, fmt) || '');
            fastCandidate = window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(fastCandidate, fmt, existingDocId).text;
          }
        }
        if (isNote) fastCandidate = _preserveNoteTextFormat(fastCandidate, fastCurrent);
        if (canonical(fastCandidate) !== canonical(fastCurrent)) {
          const fastHistory = await _prepareCloudFileEdit(
            provider, filePath, fastCurrent, fastCandidate, _versionActor(url, body), expectedEtag, true,
          );
          evictFileRevContent();
          let fastWriteMeta = null;
          let fallbackToSnapshot = false;
          try {
            fastWriteMeta = await provider.uploadBytesConditional(
              filePath, new TextEncoder().encode(fastCandidate), expectedEtag,
            );
          } catch (fastError) {
            const isConflictOrMissing = fastError?.status === 409 || fastError?.code === 'etag_conflict'
              || /conflict|not_found|path_lookup/i.test(fastError?.message || '');
            if (isConflictOrMissing) {
              await _abortCloudFileEdit(fastHistory);
              fallbackToSnapshot = true;
            } else {
              const uncertain = fastError?.isTimeout || fastError?.name === 'AbortError' || Number(fastError?.status) >= 500
                || (fastError?.name === 'TypeError' && /fetch|network|load/i.test(fastError.message || ''));
              if (!uncertain) await _abortCloudFileEdit(fastHistory);
              throw fastError;
            }
          }
          if (!fallbackToSnapshot) {
            const etag = await _fileEtag(provider, filePath, null, fastWriteMeta);
            rememberSavedRevContent(etag, fastCandidate);
            internals._recordSavedFileBrowseMeta?.(provider, filePath, fastCandidate, fastWriteMeta, etag);
            await internals._flushBrowseMetaWrites?.();
            const historySyncPending = await _commitCloudFileEdit(fastHistory, etag);
            return {
              ok: true,
              ...await _fileIdentityAndRevision(provider, filePath, null, etag, fastWriteMeta, fastCandidate),
              ..._savedNoteMetadata(filePath, fastCandidate),
              ...(body?.include_saved_content ? { saved_content: fastCandidate } : {}),
              history_recorded: !historySyncPending,
              history_sync_pending: historySyncPending,
            };
          }
        }
      }
      const resolveFile = typeof _resolveFileEntryHandle === 'function' ? _resolveFileEntryHandle : _resolveEntryHandle;
      const entry = await resolveFile(provider, filePath);
      if (!entry && skipIfMissing) return { ok: true, skipped: true, missing: true, etag: '' };
      if (entry?.kind === 'directory') throw new Error(`フォルダはファイルとして保存できません: ${filePath}`);
      if ((createOnly && entry) || (expectedEtag && !entry)) {
        _throwEtagConflict(filePath, expectedEtag, entry ? await _fileEtag(provider, filePath, entry) : '');
      }
      if (entry && !expectedEtag && !forceOverwrite && !createOnly) {
        _throwPreconditionRequired(filePath, await _fileEtag(provider, filePath, entry));
      }
      const snapshot = entry ? await _readFileSnapshot(provider, filePath, entry) : null;
      let commitEtag = expectedEtag;
      if (forceOverwrite && entry && !commitEtag) {
        if (typeof provider.refreshMetadata !== 'function') {
          const error = new Error('厳密な競合検出に必要な最新revisionを取得できません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
        const freshMeta = await provider.refreshMetadata(filePath);
        commitEtag = await _fileEtag(provider, filePath, entry, freshMeta);
        if (!commitEtag) {
          const error = new Error('厳密な競合検出に必要な最新revisionを確認できません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
      }
      const currentContent = snapshot ? new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes) : '';
      if (snapshot?.etag) rememberSavedRevContent(snapshot.etag, currentContent);
      const currentViewContent = isNote ? currentContent.replace(/\r\n?/g, '\n') : currentContent;
      if (/\.mel-map$/i.test(filePath)) {
        // Validate both sides before preparing history or uploading. Unknown future
        // formats must never be silently overwritten by an older Cloud client.
        const map = window.MeldexMapDocument;
        if (!map?.parse) throw new Error('マップの保存検査を読み込めませんでした');
        try {
          map.parse(content);
          if (currentContent) map.parse(currentContent);
        } catch (error) {
          error.status = 422; error.code = 'invalid_map_document'; error.meldexCode = 'invalid_map_document';
          throw error;
        }
      }
      if (!body?._file_icon_write && window.MeldexFileIcons) {
        content = window.MeldexFileIcons.preserve(content, currentViewContent, filePath);
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const storedTitle = titleHelper?.read(currentViewContent, filePath);
      if (titleHelper && (body?.display_title || storedTitle)) {
        content = titleHelper.write(content, body?.display_title || storedTitle, filePath);
      }
      await _assertNoBoardTypeDowngrade(provider, filePath, content, entry ? currentViewContent : '');
      const incomingIdentityFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, content);
      let docIdentityFmt = incomingIdentityFmt;
      if (incomingIdentityFmt) {
        let existingDocumentId = '';
        if (entry) {
          const existingIdentityFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, currentViewContent);
          docIdentityFmt = existingIdentityFmt === incomingIdentityFmt ? incomingIdentityFmt : null;
          existingDocumentId = String(
            docIdentityFmt && window.MeldexDocumentIdentity?.readDocumentId?.(currentViewContent, docIdentityFmt)
            || '',
          );
        }
        if (docIdentityFmt) {
          content = window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(
            content,
            docIdentityFmt,
            existingDocumentId,
          ).text;
        }
      }
      if (entry && isNote) content = _preserveNoteTextFormat(content, currentContent);
      if (entry && canonical(content) === canonical(currentContent)) {
        // A committed write may have lost its response. Acknowledge the exact
        // current snapshot without another upload or another history version.
        await _prepareCloudFileEdit(provider, filePath, currentContent, currentContent, _versionActor(url, body), snapshot.etag, true);
        return {
          ok: true, unchanged: true,
          ...await _fileIdentityAndRevision(provider, filePath, entry, snapshot.etag, null, currentContent),
          ..._savedNoteMetadata(filePath, currentContent),
          ...(body?.include_saved_content?{saved_content:currentContent}:{}),
        };
      }
      if (entry && expectedEtag && expectedEtag !== snapshot.etag) {
        let baselineMatches = false;
        if (docIdentityFmt === 'note' && typeof body?.base_content === 'string') {
          const id = window.MeldexDocumentIdentity.readDocumentId(currentContent, 'note');
          const baseline = id ? window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(body.base_content, 'note', id).text : body.base_content;
          baselineMatches = canonical(baseline) === canonical(currentContent);
        }
        if (!baselineMatches) _throwEtagConflict(filePath, expectedEtag, snapshot.etag);
        commitEtag = snapshot.etag;
      }
      const history = await _prepareCloudFileEdit(
        provider, filePath, currentContent, content, _versionActor(url, body), commitEtag, !!entry,
      );
      let writeMeta;
      try {
        if (typeof provider.uploadBytesConditional !== 'function') {
          const error = new Error('この保存先は厳密なrevision条件付き保存に対応していません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
        writeMeta = await provider.uploadBytesConditional(
          filePath,
          new TextEncoder().encode(content),
          entry ? commitEtag : null,
        );
      } catch (error) {
        const uncertain = error?.isTimeout || error?.name === 'AbortError' || Number(error?.status) >= 500
          || (error?.name === 'TypeError' && /fetch|network|load/i.test(error.message || ''));
        // A lost upload ACK is not proof of an aborted write. Keep its durable
        // intent so the next identical-content confirmation can reconcile it.
        if (!uncertain) await _abortCloudFileEdit(history);
        throw error;
      }
      const etag = await _fileEtag(provider, filePath, null, writeMeta);
      rememberSavedRevContent(etag, content);
      internals._recordSavedFileBrowseMeta?.(provider, filePath, content, writeMeta, etag);
      await internals._flushBrowseMetaWrites?.();
      const historySyncPending = await _commitCloudFileEdit(history, etag);
      return {
        ok: true,
        ...await _fileIdentityAndRevision(provider, filePath, null, etag, writeMeta, content),
        ..._savedNoteMetadata(filePath, content),
        ...(body?.include_saved_content?{saved_content:content}:{}),
        history_recorded: !historySyncPending,
        history_sync_pending: historySyncPending,
      };
    }

    if (pathname === '/upload-file' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!imageAftercare?.prepare || !imageAftercare?.record
          || !imageAftercare?.cancel || !imageAftercare?.drainPrepared) {
        throw new Error('Cloud画像identity aftercareが読み込まれていません');
      }
      // 調査用の記録（取り込み中だけ）。段階ごとの時間を処理パネルの詳しい結果へ載せる。
      const stages = window.MeldexIntakeTrace?.fileStages?.(String(body?.filename || body?.name || 'ファイル').split(/[\\/]/).pop());
      stages?.mark('受け付けと保存前の確認');
      const binaryUpload = typeof Blob !== 'undefined' && body?.binary instanceof Blob;
      const uploadBytes = binaryUpload
        ? new Uint8Array(await body.binary.arrayBuffer()) : _decodeUploadData(body?.data || '');
      const embeddedSources = new Set([
        'note-drop', 'note-paste', 'note-standalone-drop',
        'board-drop', 'board-background', 'board-image-link', 'callout-icon',
      ]);
      const requestedDir = _normalizeFolderPath(url.searchParams.get('path') || body?.dir || '');
      const targetDir = embeddedSources.has(String(body?.source || '')) ? 'Meldexファイル' : requestedDir;
      const rawName = String(body?.filename || body?.name || 'file').split(/[\\/]/).pop();
      const fileName = _validateItemName(rawName || 'file', 'filename');
      const isImage = /\.(?:apng|jpe?g|png|webp)$/i.test(fileName);
      const reservations = uploadNameReservations.get(provider) || new Set();
      uploadNameReservations.set(provider, reservations);
      const createOnlyUpload = binaryUpload && typeof provider.uploadBytesConditional === 'function';
      const DropboxProvider = window.MeldexStorageAdapter?.DropboxStorageProvider;
      const strictDropboxCreate = createOnlyUpload && DropboxProvider && provider instanceof DropboxProvider;
      const nameCollision = error => strictDropboxCreate && error?.code === 'etag_conflict'
        && error?.cause?.httpStatus === 409 && error.cause.dropboxRoute === 'files/upload'
        && /^path\/conflict(?:\/|$)/i.test(String(error.cause.message || ''));
      let resumeUnrelated;
      const foregroundImage = Boolean(strictDropboxCreate && isImage);
      const priority = foregroundImage ? window.MeldexDropboxAuth?.API_PRIORITY?.SAVE : undefined;
      const finishUpload = foregroundImage ? imageAftercare.beginUpload?.(provider) : null;
      const reservedPaths = [];
      try {
        const lockScope = window.MeldexFileLockStore?.verifyUploadLockScope?.(provider, targetDir, priority);
        // Prepare the shared image folder alongside the lock check. Only the
        // metadata read may run early if the folder does not exist.
        let destinationReady = lockScope;
        if (targetDir === 'Meldexファイル') {
          const directory = foregroundImage
            ? provider.ensureDirectory(targetDir, { beforeCreate: lockScope, priority })
            : Promise.resolve(lockScope).then(() => _directoryHandle(provider, targetDir, true));
          destinationReady = Promise.all([lockScope, directory]);
        }
        // Wait for the name reservation even on preflight error so finally can release it.
        const [nameResult, pendingResult, destinationResult] = await Promise.allSettled([
          _uniqueUploadName(provider, targetDir, fileName, reservations, { createOnly: strictDropboxCreate, priority }),
          isImage ? imageAftercare.drainPrepared(provider, null, '', {
            waitMs: binaryUpload ? 0 : 3000, bytes: uploadBytes, priority,
            scheduleUnrelated: createOnlyUpload ? resume => { resumeUnrelated = resume; } : null,
          }) : {},
          destinationReady,
        ]);
        if (nameResult.status === 'rejected') throw nameResult.reason;
        let targetName = nameResult.value;
        reservedPaths.push(_joinPath(targetDir, targetName).toLowerCase());
        if (pendingResult.status === 'rejected') throw pendingResult.reason;
        if (destinationResult.status === 'rejected') throw destinationResult.reason;
        const drainedIdentity = pendingResult.value;
        stages?.mark('前の取り込みの後片付けと同名確認（並行）',
          `保留 ${drainedIdentity.scanned || 0}件・完了 ${drainedIdentity.completed || 0}件・失敗 ${drainedIdentity.blocked || 0}件`
          + (drainedIdentity.deferred ? '・残りは裏で続行' : ''));
        for (let attempt = 0; ; attempt += 1) {
          const targetPath = _joinPath(targetDir, targetName);
          try {
            await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'upload' });
            const write = () => {
              if (!createOnlyUpload) return _writeBytes(provider, targetPath, uploadBytes);
              if (!foregroundImage) return provider.uploadBytesConditional(targetPath, uploadBytes, null);
              return provider.uploadBytesConditional(targetPath, uploadBytes, null, { priority });
            };
            stages?.mark('保存先と名前の確認', targetName !== fileName ? `同名があるため ${targetName}` : '');
            if (_isProductionFolderNotePath(targetPath)) {
              throw new Error('制作管理の列定義ファイルは汎用アップロードから変更できません');
            }
            if (_productionReservedEntryProperties(targetPath).length && /\.md$/i.test(targetPath)) {
              _rejectProductionLegacyEntryContent(targetPath, new TextDecoder().decode(uploadBytes));
            }
            let identity = null;
            if (isImage) {
              const prepared = await imageAftercare.prepare(provider, targetPath, uploadBytes, {
                source: 'upload-file', filename: targetName, foreground: foregroundImage, priority,
              });
              stages?.mark('画像の記録の準備');
              let uploadMeta = null;
              if (prepared.publish_required) {
                try {
                  uploadMeta = await write();
                } catch (error) {
                  stages?.mark('ファイルの書き込み', `失敗: ${error?.status || ''} ${error?.message || error}`.trim());
                  const cancellation = imageAftercare.cancel(provider, prepared, error?.message);
                  if (nameCollision(error)) await cancellation;
                  else await cancellation.catch(console.warn);
                  throw error;
                }
              }
              stages?.mark('ファイルの書き込み', `${Math.round(uploadBytes.length / 1024)}KB`);
              identity = await imageAftercare.record(
                provider, targetPath, uploadBytes, {
                  source: 'upload-file', prepared, uploadMeta, createOnlyUpload, backgroundAfterMs: createOnlyUpload ? 0 : 300,
                },
              );
              stages?.mark('画像の記録', identity?.aftercare_pending ? `後片付けを保留: ${identity.pending_reason || ''}` : '');
            } else {
              await write();
              stages?.mark('ファイルの書き込み', `${Math.round(uploadBytes.length / 1024)}KB`);
            }
            stages?.done?.();
            return {
              ok: true, path: targetPath, name: targetName,
              aftercare_pending: !!identity?.aftercare_pending || drainedIdentity.blocked > 0 || !!drainedIdentity.deferred,
            };
          } catch (error) {
            if (attempt || !nameCollision(error)) throw error;
            // Keep the collided name reserved until the retry selects a different path.
            targetName = await _uniqueUploadName(provider, targetDir, fileName, reservations, { priority });
            reservedPaths.push(_joinPath(targetDir, targetName).toLowerCase());
          }
        }
      } finally {
        for (const path of reservedPaths) reservations.delete(path);
        finishUpload?.();
        resumeUnrelated?.();
      }
    }

    if (pathname === '/file-meta' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (typeof provider.statPath === 'function') {
        const stat = await provider.statPath(targetPath);
        if (!stat) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
        const readOnly = Boolean(
          stat.read_only
          || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(targetPath, provider))
        );
        const lockInfo = stat.file_lock_info !== undefined
          ? stat.file_lock_info
          : (typeof window.getItemDropboxLockInfo === 'function' ? window.getItemDropboxLockInfo(targetPath, provider) : null);
        const dropboxLocked = Boolean(stat.dropbox_locked || (lockInfo?.is_locked && lockInfo?.is_lockholder === false));
        const dropboxLockholder = String(stat.dropbox_lockholder || lockInfo?.lockholder_name || '');
        if (stat.kind === 'directory' || stat.kind === 'folder' || stat.isDir) {
          return {
            created: stat.created || stat.modified || '',
            modified: stat.modified || '',
            kind: 'folder',
            read_only: readOnly,
            file_lock_info: lockInfo ?? null,
            dropbox_locked: dropboxLocked,
            dropbox_lockholder: dropboxLockholder,
          };
        }
        return {
          created: stat.created || stat.modified || '',
          modified: stat.modified || '',
          size: Number(stat.size || 0),
          kind: 'file',
          read_only: readOnly,
          file_lock_info: lockInfo || null,
          dropbox_locked: dropboxLocked,
          dropbox_lockholder: dropboxLockholder,
        };
      }
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
      const readOnly = Boolean(
        entry.handle?.read_only
        || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(targetPath, provider))
      );
      const lockInfo = entry.handle?.file_lock_info !== undefined
        ? entry.handle.file_lock_info
        : (typeof window.getItemDropboxLockInfo === 'function' ? window.getItemDropboxLockInfo(targetPath, provider) : null);
      const dropboxLocked = Boolean(entry.handle?.dropbox_locked || (lockInfo?.is_locked && lockInfo?.is_lockholder === false));
      const dropboxLockholder = String(entry.handle?.dropbox_lockholder || lockInfo?.lockholder_name || '');
      if (entry.kind === 'directory') {
        return {
          created: '',
          modified: '',
          kind: 'folder',
          read_only: readOnly,
          file_lock_info: lockInfo ?? null,
          dropbox_locked: dropboxLocked,
          dropbox_lockholder: dropboxLockholder,
        };
      }
      const stats = entry.handle?.listedStats || await _fileStats(entry.handle);
      return {
        created: stats.modified,
        modified: stats.modified,
        size: stats.size,
        kind: 'file',
        read_only: readOnly,
        file_lock_info: lockInfo || null,
        dropbox_locked: dropboxLocked,
        dropbox_lockholder: dropboxLockholder,
      };
    }

    if (pathname === '/folder-links' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const folderPath = _normalizeFolderPath(url.searchParams.get('folder') || '');
      const folderId = String(url.searchParams.get('folder_id') || '').trim();
      const result = [];
      for (const link of await _cloudFolderLinksInFolder(provider, folderPath, folderId)) {
        result.push({
          file_id: link.file_id,
          path: link.path,
          name: _displayLabelForPath(link.path, ''),
          exists: link.resolved && !!(await _resolveEntryHandle(provider, link.path)),
          linked: true,
          link_folder_path: link.folder_path || folderPath,
        });
      }
      return result;
    }

    const folderLinkRoute = internals._handleFolderLinkBatchRoute;
    const folderLinkBatchResult = typeof folderLinkRoute === 'function'
      ? await folderLinkRoute(pathname, method, body) : undefined;
    if (folderLinkBatchResult !== undefined) return folderLinkBatchResult;

    if (pathname === '/folder-links/add' && method === 'POST') {
      const filePath = _normalizeFolderPath(body?.file_path || '');
      if (typeof folderLinkRoute !== 'function') throw new Error('フォルダリンク一括処理を利用できません');
      const batch = await folderLinkRoute('/folder-links/batch/add', 'POST', {
        ...body,
        items: [{ file_path: filePath }],
        request_id: String(body?.request_id || `single-add-${Date.now()}-${Math.random()}`),
      });
      const row = batch.results[0];
      if (row?.status === 'failed') throw new Error(row.error || 'リンク登録に失敗しました');
      return { ok: true, file_id: row.file_id, folder_path: row.folder_path, folder_id: row.folder_id, created: row.status === 'created' };
    }

    if (pathname === '/folder-links/remove' && method === 'POST') {
      const fileId = String(body?.file_id || '').trim();
      if (typeof folderLinkRoute !== 'function') throw new Error('フォルダリンク一括処理を利用できません');
      const batch = await folderLinkRoute('/folder-links/batch/remove', 'POST', {
        ...body,
        items: [{ file_id: fileId, file_path: _normalizeFolderPath(body?.file_path || '') }],
        request_id: String(body?.request_id || `single-remove-${Date.now()}-${Math.random()}`),
      });
      const row = batch.results[0];
      if (row?.status === 'failed') throw new Error(row.error || 'リンク解除に失敗しました');
      return { ok: true, removed: row.status === 'removed' };
    }

    if (pathname === '/file-folders' && method === 'GET') {
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      const result = [];
      const physical = _dirname(filePath);
      if (physical) result.push({ folder: physical, type: 'physical' });
      const fileId = filePath ? _fnvFileId(filePath) : '';
      const provider = await _requirePwaProvider('read');
      const links = await _folderLinksForProvider(provider);
      const providerFileId = filePath && links.some(link => link.provider_file_id)
        ? await _dropboxFolderLinkId(provider, filePath).catch(() => '') : '';
      for (const link of links) {
        if (link.provider_file_id ? link.provider_file_id !== providerFileId : link.file_id !== fileId) continue;
        const folder = await _cloudFolderLinkLocation(provider, link.folder_path, link.provider_folder_id);
        if (folder !== null) result.push({ folder, type: 'link', file_id: link.file_id, added_at: link.added_at || '' });
      }
      return result;
    }

    if (pathname === '/backlinks' && method === 'GET' && url.searchParams.get('target')) {
      const provider = await _requirePwaProvider('read');
      return _queryBacklinks(provider, url.searchParams.get('target') || '');
    }

    if (pathname === '/backlinks/rebuild' && method === 'POST') return { ok: true, mode: 'live-scan' };
    if (pathname === '/backlinks/update' && method === 'POST') {
      const normalizedPath = _normalizeFolderPath(body?.path || '');
      if (!normalizedPath) return { ok: false, error: 'path required' };
      return { ok: true, path: normalizedPath };
    }

    if (pathname === '/references/delete-impact' && method === 'POST') {
      // ファイル参照整合性・削除警告・全ファイルバックリンク実装計画 Phase 4:
      // 削除確認ダイアログの被参照警告(gb-delete-impact-warning.js)向け。
      // Desktop側 /api/references/delete-impact の Cloud（Dropbox直結）等価。
      const provider = await _requirePwaProvider('read');
      const items = Array.isArray(body?.items) ? body.items : [];
      const gate = window.MeldexCloudDeleteConfirmation;
      if (!gate?.prepareProviderDelete) {
        const error = new Error('削除確認の永続ストレージを利用できません');
        error.status = 503;
        throw error;
      }
      return gate.prepareProviderDelete({
        provider, items, operation: body?.operation,
        queryImpact: (currentProvider, currentItems) => _queryDeleteImpact(currentProvider, currentItems),
      });
    }

    if (pathname === '/annotations' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('target') || '');
      const targetId = String(url.searchParams.get('target_id') || '').trim();
      const providerId = String(url.searchParams.get('provider_id') || url.searchParams.get('target_provider_id') || '').trim();
      const annId = String(url.searchParams.get('ann_id') || '').trim();
      const user = String(url.searchParams.get('user') || '').trim();
      const annType = String(url.searchParams.get('ann_type') || '').trim();
      const limitValue = Number(url.searchParams.get('limit') || 200);
      const limit = Number.isFinite(limitValue) ? Math.floor(limitValue) : 200;
      if (providerId && (!targetPath || targetId || annId)) {
        const error = new Error('provider_id検索には対象パスだけを指定してください');
        error.status = 400; error.code = 'annotation_provider_query_requires_target_path'; throw error;
      }
      if (providerId) {
        const verified = await _annotationTargetResolver().freshProviderIdentity(provider, targetPath);
        if (verified.id !== providerId) {
          const error = new Error('アノテート対象のprovider identityが現在のファイルと一致しません');
          error.status = 409; error.code = 'annotation_target_provider_mismatch'; throw error;
        }
      }
      let scopeDescriptor = null;
      if (providerId) {
        const targetScope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, targetPath);
        scopeDescriptor = await targetScope?.adapter?.describe?.();
        if (!scopeDescriptor?.boundary) {
          const error = new Error('アノテート対象の管理スコープを確認できません');
          error.status = 409; error.code = 'annotation_scope_unverified'; throw error;
        }
      }
      let rows = (await _listAnnotationRecords(provider, {
        annId, targetId, targetPath, providerId,
        includeLegacyPath: url.searchParams.get('include_legacy_path') === '1', scopeDescriptor,
        user, annType, limit, bulk: true,
      })).map(_annotationRow);
      if (annId) rows = rows.filter(row => String(row.id || '') === annId);
      else if (providerId) rows = rows.filter(row => {
        const stableMatch = String(row.target_provider_id || row.target_canonical?.provider_id || '') === providerId;
        const legacyMatch = url.searchParams.get('include_legacy_path') === '1'
          && !row.target_provider_id && !row.target_canonical?.provider_id
          && _normalizeFolderPath(row.target_path || '') === targetPath;
        if (!stableMatch && !legacyMatch) return false;
        const page = targetPath.match(/#page=([1-9]\d*)$/i);
        return !page || new RegExp(`#page=${page[1]}$`, 'i').test(_normalizeFolderPath(row.target_path || ''));
      });
      else if (targetId) rows = rows.filter(row => String(row.target_id || '') === targetId);
      else if (targetPath) rows = rows.filter(row => _normalizeFolderPath(row.target_path || '') === targetPath);
      if (user) rows = rows.filter(row => String(row.user || '') === user);
      if (annType) rows = rows.filter(row => String(row.type || '') === annType);
      rows.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
      return limit > 0 ? rows.slice(0, limit) : rows;
    }
    if (pathname === '/annotations' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const now = _nowIso();
      const record = _mergeAnnotationRecord(null, body || {}, { id: _randomId('ann'), now });
      const saved = await _writeAnnotationRecord(provider, record, {
        verifyProviderIdentity: Object.prototype.hasOwnProperty.call(body || {}, 'provider_id')
          || Object.prototype.hasOwnProperty.call(body || {}, 'target_provider_id'),
      });
      return { ok: true, id: record.id, created: record.created, modified: record.modified,
        ...(body?.return_saved_row === true ? { saved_annotation: _annotationRow(saved) } : {}) };
    }
    if (pathname === '/annotations/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const id = body?.id ? _safeId(body.id, 'annotation id') : _randomId('ann');
      return _restoreAnnotationRecord(provider, { ...(body || {}), id });
    }
    if (pathname === '/annotations/orphan-by-target' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const now = _nowIso();
      const targetFileName = _basename(body?.target_file || '');
      const cascade = !!body?.cascade_container;
      let directCount = 0;
      let cascadeCount = 0;
      const records = await _listAnnotationRecords(provider);
      for (const record of records) {
        const matchedWithoutCascade = _annotationMatchesOrphan(record, body || {}, false);
        const matchedWithCascade = !matchedWithoutCascade && _annotationMatchesOrphan(record, body || {}, cascade);
        if (!matchedWithoutCascade && !matchedWithCascade) continue;
        record.orphan = 1;
        record.orphaned_at = now;
        record.target_file_name = targetFileName;
        if (body?.target_snapshot && !record.target_snapshot) record.target_snapshot = body.target_snapshot;
        record.modified = now;
        record.modified_at = now;
        if (matchedWithoutCascade) directCount += 1;
        else cascadeCount += 1;
        await _writeAnnotationRecord(provider, record);
      }
      return { ok: true, orphaned: directCount, cascade_orphaned: cascadeCount };
    }
    if (pathname === '/annotation/screenshot-source' && method === 'GET') {
      const provider=await _requirePwaProvider('read');
      const path=url.searchParams.get('path')||'';
      if(!/\.png$/i.test(path))return {source_link:null};
      const file=await provider.downloadAsFile(path);
      return {source_link:window.GBScreenshotPng.read(new Uint8Array(await file.arrayBuffer()))};
    }
    if (pathname === '/annotation/screenshot' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!imageAftercare?.prepare || !imageAftercare?.record
          || !imageAftercare?.cancel || !imageAftercare?.drainPrepared) {
        throw new Error('Cloud画像identity aftercareが読み込まれていません');
      }
      const drainedIdentity = await imageAftercare.drainPrepared(provider, null, '', { waitMs: 3000 });
      const dataUrl = String(body?.data || '');
      if (!dataUrl) throw new Error('data は必須です');
      const ts = _versionTimestamp();
      const configuredFolder = String(body?.target_path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const targetPath = _joinPath(configuredFolder || 'スクリーンショット', `screenshot_${ts}.png`);
      let screenshotBytes = _decodeUploadData(dataUrl);
      const sourceTarget = String(body?.source_target || body?.sourceTarget || '').trim();
      const sourceLink=window.GBScreenshotPng.validate(body?.source_link,sourceTarget);
      if(sourceLink)screenshotBytes=window.GBScreenshotPng.embed(screenshotBytes,sourceLink);
      const annotationTarget = sourceTarget || targetPath;
      // アノテートrecordはbytes publish前に確定させ、identity claimと同じ
      // prepare済みintentへ連動書込みとして持たせる(固有形式付随物廃止・
      // 管理データ一元化計画 §10.1)。これによりアノテート書込みの失敗も
      // aftercare_pending化され、identity claimと同じdrain/復帰対象になる。
      const annRecord = _mergeAnnotationRecord(null, {
        type: 'screenshot',
        target_path: annotationTarget,
        user: _currentUserName(body),
        data: {
          path: targetPath,
          mode: String(body?.mode || ''),
          width: body?.width || null,
          height: body?.height || null,
          source_file: sourceTarget ? _basename(sourceTarget) : null,
          ...(sourceLink?{source_link:sourceLink}:{}),
        },
      }, { id: _randomId('ann'), now: _nowIso() });
      const prepared = await imageAftercare.prepare(provider, targetPath, screenshotBytes, {
        source: 'annotation-screenshot', filename: _basename(targetPath),
        linkedWrite: { kind: 'annotation-record', payload: annRecord },
      });
      let uploadMeta = null;
      if (prepared.publish_required) {
        try {
          uploadMeta = await _writeBytes(provider, targetPath, screenshotBytes);
        } catch (error) {
          await imageAftercare.cancel(provider, prepared, error?.message).catch(console.warn);
          throw error;
        }
      }
      const identity = await imageAftercare.record(
        provider, targetPath, screenshotBytes, { source: 'annotation-screenshot', prepared, uploadMeta, backgroundAfterMs: 1500 },
      );
      return {
        ok: true, path: targetPath,
        id: annRecord.id, annotation_id: annRecord.id,
        aftercare_pending: !!identity.aftercare_pending || drainedIdentity.blocked > 0 || !!drainedIdentity.deferred,
      };
    }
    if (/^\/annotations\/[^/]+$/.test(pathname) && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      const id = _safeId(pathname.split('/').pop(), 'annotation id');
      const existing = await _readAnnotationRecord(provider, id);
      if (!existing) throw new Error('アノテートが見つかりません');
      const modified = existing.modified || existing.modified_at || existing.created || existing.created_at || '';
      if (body?.expected_modified && modified !== body.expected_modified) {
        const error = new Error('他の画面で更新されたためアノテートを変更できません');
        error.status = 409; throw error;
      }
      const updateBody = {};
      ANNOTATION_UPDATE_KEYS.forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(body || {}, key)) updateBody[key] = body[key];
      });
      const record = _mergeAnnotationRecord(existing, updateBody, { id, now: _nowIso() });
      await _writeAnnotationRecord(provider, record, {
        expectedModified: modified,
        verifyProviderIdentity: Object.prototype.hasOwnProperty.call(updateBody, 'provider_id')
          || Object.prototype.hasOwnProperty.call(updateBody, 'target_provider_id'),
      });
      return { ok: true, modified: record.modified };
    }
    if (/^\/annotations\/[^/]+$/.test(pathname) && method === 'DELETE') {
      const provider = await _requirePwaProvider('readwrite');
      const id = _safeId(pathname.split('/').pop(), 'annotation id');
      await _deleteAnnotationRecordFully(provider, id, { expectedModified: url.searchParams.get('expected_modified') || '' });
      return { ok: true };
    }

    if (pathname === '/view-lock' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const viewKey = String(url.searchParams.get('view_key') || '').trim();
      if (!viewKey) throw new Error('view_key required');
      return _readViewLockRecord(provider, viewKey);
    }
    if (pathname === '/view-lock' && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      const viewKey = String(body?.view_key || '').trim();
      if (!viewKey) throw new Error('view_key required');
      const locked = _annotationFlag(body?.locked);
      const entry = {
        view_key: viewKey,
        target_path: _normalizeFolderPath(body?.target_path || ''),
        pane_id: String(body?.pane_id || ''),
        target_kind: String(body?.target_kind || ''),
        locked,
        state: body?.state && typeof body.state === 'object' ? body.state : {},
        locked_at: locked ? _nowIso() : '',
        locked_by: String(body?.locked_by || ''),
      };
      await _writeViewLockRecord(provider, viewKey, entry);
      return { ok: true, view_key: viewKey, locked };
    }

    if (/^\/version\/(list-db|read-db|save-db|restore-db)/.test(pathname)) return _phaseUnsupported('シート履歴', 'Phase 4');
    if (pathname === '/version/list-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _listFolderVersions(provider, url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFolderVersion(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '', true);
    }
    if (pathname === '/version/read-folder-file' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFolderVersionFile(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '', url.searchParams.get('file') || '');
    }
    if (pathname === '/version/save-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const actor = _versionActor(url, body);
      return _saveFolderVersion(provider, body?.path || '', {
        label: body?.label || '', auto: !!body?.auto,
        include_annotations: !!body?.include_annotations,
        metadata: _snapshotActorMetadata(actor, actor, body?.auto ? 'periodic_auto' : 'manual', '', null, ''),
      });
    }
    if (pathname === '/version/restore-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _restoreFolderVersion(provider, body?.path || '', body?.version || '', body || {});
    }
    if (pathname === '/version/delete-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _deleteFolderVersion(provider, body?.path || '', body?.version || '');
    }
    if (pathname === '/version/undelete-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _undeleteFolderVersion(provider, body?.path || '', body?.token || '');
    }
    if (pathname === '/version/list' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _listFileVersions(provider, url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFileVersion(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '');
    }
    if (pathname === '/version/save' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const actor = _versionActor(url, body);
      return _saveFileVersion(provider, body?.path || '', {
        label: body?.label || '', auto: !!body?.auto, max_auto: body?.max_auto,
        metadata: _snapshotActorMetadata(actor, actor, body?.auto ? 'periodic_auto' : 'manual', '', null, ''),
      });
    }
    if (pathname === '/version-panel/timeline' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _buildCloudVersionTimeline(provider, url);
    }
    if (pathname === '/version/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _restoreFileVersion(provider, body?.path || '', body?.version || '', body || {});
    }
    if (pathname === '/version/delete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _deleteFileVersion(provider, body?.path || '', body?.version || '');
    }
    if (pathname === '/version/undelete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _undeleteFileVersion(provider, body?.path || '', body?.token || '');
    }
    if (/^\/cal(\/|$)/.test(pathname)) {
      if (method === 'GET') {
        if (pathname === '/cal/sync/status') return { enabled: false, configured: false, unsupported: true };
        return [];
      }
      return _phaseUnsupported('カレンダー', 'Phase 3');
    }
    if (/^\/calendar-db(\/|$)/.test(pathname)) {
      if (method === 'GET') return [];
      return _phaseUnsupported('カレンダー', 'Phase 3');
    }
    if (/^\/chat\/(list|search)/.test(pathname) && method === 'GET') return [];
    if (pathname === '/chat/load' && method === 'GET') return { messages: [], title: '', unsupported: true };
    if (pathname === '/chat/save' && method === 'POST') return _phaseUnsupported('チャット', 'Phase 3');
    if (pathname === '/chat/stream' && method === 'POST') return _phaseUnsupported('チャット', 'Phase 3');
    if (/^\/collab\/(rooms|messages)/.test(pathname) && method === 'GET') return [];
    if (/^\/collab\//.test(pathname)) return _phaseUnsupported('チャット', 'Phase 3');
