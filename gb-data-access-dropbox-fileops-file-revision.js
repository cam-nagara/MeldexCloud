/* Dropbox Cloud file identity/revision helpers continuation (hoisted declarations used by the /file routes in part02). */
    function _preserveNoteTextFormat(text, original) {
      const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
      original = original.replace(/^\uFEFF/, '');
      text = String(text).replace(/^\uFEFF/, '');
      const endings = original.match(/\r\n|\r|\n/g) || [];
      if (!endings.length) return bom + text;
      const counts = new Map();
      for (const ending of endings) counts.set(ending, (counts.get(ending) || 0) + 1);
      const majority = [...counts].sort((a, b) => b[1] - a[1])[0][0];
      const normalized = text.replace(/\r\n?/g, '\n');
      if (counts.size === 1) return bom + normalized.replace(/\n/g, majority);
      const split = value => (value.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) || []).filter(Boolean)
        .map(line => { const end = /(?:\r\n|\r|\n)$/.exec(line)?.[0] || ''; return [line.slice(0, line.length - end.length), end]; });
      const old = split(original), next = split(normalized);
      const result = next.map(line => line[1] ? majority : '');
      const keep = (a, b) => { if (result[b]) result[b] = old[a][1] || majority; };
      // Match unchanged edges and unique lines (patience anchors). Repeated-line
      // gaps of equal size keep their positional endings; new lines use majority.
      // Uniform files, including large notes, take the linear fast path above.
      const segments = [[0, old.length, 0, next.length]];
      while (segments.length) {
        let [a, b, c, d] = segments.pop();
        while (a < b && c < d && old[a][0] === next[c][0]) keep(a++, c++);
        while (a < b && c < d && old[b-1][0] === next[d-1][0]) keep(--b, --d);
        if (a === b || c === d) continue;
        const indices = (rows, start, end) => {
          const map = new Map();
          for (let i = start; i < end; i++) map.set(rows[i][0], map.has(rows[i][0]) ? -1 : i);
          return map;
        };
        const left = indices(old, a, b), right = indices(next, c, d), pairs = [];
        for (const [line, i] of left) if (i >= 0 && right.get(line) >= 0) pairs.push([i, right.get(line)]);
        const tails = [], previous = [];
        for (let i = 0; i < pairs.length; i++) {
          let lo = 0, hi = tails.length;
          while (lo < hi) { const mid = (lo + hi) >>> 1; if (pairs[tails[mid]][1] < pairs[i][1]) lo = mid + 1; else hi = mid; }
          previous[i] = lo ? tails[lo-1] : -1; tails[lo] = i;
        }
        if (!tails.length) { if (b-a === d-c) for (let i = 0; i < b-a; i++) keep(a+i, c+i); continue; }
        const anchors = [];
        for (let i = tails[tails.length-1]; i >= 0; i = previous[i]) anchors.push(pairs[i]);
        for (const [i, j] of anchors.reverse()) { segments.push([a, i, c, j]); keep(i, j); a = i+1; c = j+1; }
        segments.push([a, b, c, d]);
      }
      return bom + next.map((line, i) => line[0] + result[i]).join('');
    }

    function _pwaFileTransport() {
      return window.MeldexRuntimeAdapter?.isBrowserMode?.() ? 'browser-local' : 'dropbox-rev';
    }

    async function _fileIdentityAndRevision(provider, filePath, entry, etag, writeMeta, fileContent) {
      let meta = writeMeta?.meta || writeMeta || null;
      if (!meta?.id && typeof provider?.getMetadata === 'function') {
        meta = await provider.getMetadata(filePath).catch(() => meta);
      }
      if (!meta?.id) {
        const stat = typeof provider?.statPath === 'function'
          ? await provider.statPath(filePath).catch(() => null)
          : null;
        meta = stat?.meta || meta;
      }
      const token = String(etag || '');
      const providerId = String(meta?.id || '');
      const identity = window.MeldexDocumentIdentity;
      let content = fileContent;
      if (content == null && identity?.formatForPath?.(filePath) && typeof provider?.readText === 'function') {
        content = await provider.readText(filePath).catch(() => '');
      }
      const identityContent = /\.md$/i.test(filePath) ? String(content || '').replace(/\r\n?/g, '\n') : content;
      const identityFormat = identity?.formatForPath?.(filePath, identityContent);
      const documentId = identityFormat
        ? String(identity?.readDocumentId?.(String(identityContent || ''), identityFormat) || '')
        : '';
      return {
        etag: token,
        transport_revision: { transport: _pwaFileTransport(), token },
        ...(documentId ? {
          document_id: documentId,
          document_key: `document:${documentId}`,
        } : {}),
        ...(providerId ? {
          provider_id: providerId,
          ...(!documentId ? { document_key: `dropbox-item:${providerId}` } : {}),
        } : {}),
      };
    }

    function _throwPreconditionRequired(filePath, currentEtag) {
      const error = new Error('既存ファイルを更新するには読込時のrevisionが必要です');
      error.status = 428;
      error.code = 'precondition_required';
      error.meldexCode = 'precondition_required';
      error.detail = {
        code: 'precondition_required',
        path: _normalizeFolderPath(filePath),
        current_etag: String(currentEtag || ''),
      };
      throw error;
    }

    function _dropboxTransportRevisionToken(bodyValue) {
      const expectedTransport = _pwaFileTransport();
      const revision = bodyValue?.transport_revision || bodyValue?.transportRevision || '';
      let transport = '';
      let token = '';
      if (revision && typeof revision === 'object') {
        transport = String(revision.transport || revision.kind || expectedTransport);
        token = String(revision.token || revision.revision || revision.etag || '').trim();
      } else {
        const raw = String(revision || '').trim();
        if (raw.startsWith('local-etag:')) transport = 'local-etag';
        else if (raw.startsWith('browser-local:')) {
          transport = 'browser-local';
          token = raw.slice('browser-local:'.length);
        }
        else if (raw.startsWith('dropbox-rev:')) {
          transport = 'dropbox-rev';
          token = raw.slice('dropbox-rev:'.length);
        } else {
          transport = expectedTransport;
          token = raw;
        }
      }
      if (transport && transport !== expectedTransport) {
        const error = new Error('異なる保存経路のrevisionは使用できません');
        error.status = 400; error.code = 'transport_mismatch'; error.meldexCode = 'transport_mismatch';
        error.detail = { code: 'transport_mismatch', expected_transport: expectedTransport, actual_transport: transport };
        throw error;
      }
      return token;
    }

    async function _readFileSnapshot(provider, filePath, entry, options) {
      try {
        if (typeof provider.readBytesSnapshot === 'function') {
          const snapshot = await provider.readBytesSnapshot(filePath, options);
          return { bytes: snapshot.bytes, etag: String(snapshot.revision || ''), providerId: snapshot.providerId };
        }
        if (typeof provider.readBytesFresh === 'function') {
          const snapshot = await provider.readBytesFresh(filePath);
          return { bytes: snapshot.bytes, etag: String(snapshot.revision || '') };
        }
        const before = await _fileEtag(provider, filePath, entry);
        const bytes = new TextEncoder().encode(await provider.readText(filePath));
        const after = await _fileEtag(provider, filePath, entry);
        if (!before || before !== after) _throwEtagConflict(filePath, before, after);
        return { bytes, etag: after };
      } catch (error) {
        // 古い一覧に項目が残っていても、実際の読み取りで無ければ同じ404契約へそろえる。
        if (error?.status === 404 || error?.code === 'path_not_found'
          || ((error?.status ?? error?.httpStatus) === 409
            && /^path\/not_found(?:\/|$)/i.test(String(error?.message || '')))) {
          throw Object.assign(new Error(`ファイルが見つかりません: ${filePath}`), {
            status: 404, httpStatus: 404, code: 'file_missing', meldexCode: 'file_missing', cause: error,
          });
        }
        throw error;
      }
    }

    function _savedNoteMetadata(filePath, content) {
      content = String(content || '').replace(/\r\n?/g, '\n');
      if (window.MeldexDocumentIdentity?.formatForPath?.(filePath, content) !== 'note') return {};
      return { saved_frontmatter: /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content)?.[0] || '' };
    }

    function _cloudFileRevMap(provider) {
      if (!provider || typeof provider !== 'object') return null;
      const rootMap = (globalThis.__MeldexCloudFileRevContentCache ||= new WeakMap());
      let map = rootMap.get(provider);
      if (!map) {
        map = new Map();
        rootMap.set(provider, map);
      }
      return map;
    }

    function _evictCloudFileRevContent(provider, filePath) {
      const map = _cloudFileRevMap(provider);
      if (!map) return;
      const prefix = `${filePath}\n`;
      for (const k of [...map.keys()]) {
        if (k.startsWith(prefix)) map.delete(k);
      }
    }

    // 保存前の「いまの中身」を版つきで覚えておき、次の保存で取り直さない。
    // 以前は2MBを超える文書を覚えなかったため、数万トピックのボードなど大きい文書は
    // 自動保存のたびに全体をダウンロードしてから全体をアップロードしていた。
    // 1件の上限を外し、合計の文字数で上限を掛ける（大きい文書は新しいものを優先して残す）。
    // （上限は関数の中に置く。この関数は宣言より前の行から呼ばれるため、外側の const は初期化前になる。）
    function _rememberCloudFileRevContent(provider, filePath, etagVal, rawTextVal) {
      const maxChars = 48 * 1024 * 1024, totalChars = 96 * 1024 * 1024;
      const map = _cloudFileRevMap(provider);
      if (!map || !etagVal || typeof rawTextVal !== 'string' || rawTextVal.length > maxChars) return;
      _evictCloudFileRevContent(provider, filePath);
      map.set(`${filePath}\n${etagVal}`, rawTextVal);
      let total = 0;
      for (const value of map.values()) total += value.length;
      while (map.size > 1 && (map.size > 256 || total > totalChars)) {
        const oldest = map.keys().next().value;
        total -= map.get(oldest).length;
        map.delete(oldest);
      }
    }

    async function _tryFastRevCloudFileSave({
      provider, filePath, rawInputContent, body, url, expectedEtag, createOnly, forceOverwrite, isNote, canonical,
    }) {
      if (!expectedEtag || createOnly || forceOverwrite) return null;
      const supportsFastRevSave = typeof provider?.getVaultPath === 'function'
        && typeof provider?.uploadBytesConditional === 'function'
        && !Object.prototype.hasOwnProperty.call(provider, 'uploadBytesConditional');
      if (!supportsFastRevSave) return null;
      const providerRevMap = _cloudFileRevMap(provider);
      const cachedBaseRaw = providerRevMap ? providerRevMap.get(`${filePath}\n${expectedEtag}`) : undefined;
      if (cachedBaseRaw === undefined && typeof body?.base_content !== 'string') return null;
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
      if (canonical(fastCandidate) === canonical(fastCurrent)) return null;
      const fastHistory = await _prepareCloudFileEdit(
        provider, filePath, fastCurrent, fastCandidate, _versionActor(url, body), expectedEtag, true,
      );
      _evictCloudFileRevContent(provider, filePath);
      let fastWriteMeta = null;
      try {
        fastWriteMeta = await provider.uploadBytesConditional(
          filePath, new TextEncoder().encode(fastCandidate), expectedEtag,
        );
      } catch (fastError) {
        const isConflictOrMissing = fastError?.status === 409 || fastError?.code === 'etag_conflict'
          || /conflict|not_found|path_lookup/i.test(fastError?.message || '');
        if (isConflictOrMissing) {
          await _abortCloudFileEdit(fastHistory);
          return null;
        }
        const uncertain = fastError?.isTimeout || fastError?.name === 'AbortError' || Number(fastError?.status) >= 500
          || (fastError?.name === 'TypeError' && /fetch|network|load/i.test(fastError.message || ''));
        if (!uncertain) await _abortCloudFileEdit(fastHistory);
        throw fastError;
      }
      const etag = await _fileEtag(provider, filePath, null, fastWriteMeta);
      _rememberCloudFileRevContent(provider, filePath, etag, fastCandidate);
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

    async function _readCloudFileMetaResponse(provider, targetPath) {
      const resolveAccess = rawObj => {
        const readOnly = Boolean(
          rawObj?.read_only
          || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(targetPath, provider))
        );
        const lockInfo = rawObj?.file_lock_info !== undefined
          ? rawObj.file_lock_info
          : (typeof window.getItemDropboxLockInfo === 'function' ? window.getItemDropboxLockInfo(targetPath, provider) : null);
        const dropboxLocked = Boolean(rawObj?.dropbox_locked || (lockInfo?.is_locked && lockInfo?.is_lockholder === false));
        const dropboxLockholder = String(rawObj?.dropbox_lockholder || lockInfo?.lockholder_name || '');
        return { readOnly, lockInfo, dropboxLocked, dropboxLockholder };
      };
      if (typeof provider.statPath === 'function') {
        const stat = await provider.statPath(targetPath);
        if (!stat) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
        const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(stat);
        const isDir = stat.kind === 'directory' || stat.kind === 'folder' || stat.isDir;
        return {
          created: stat.created || stat.modified || '',
          modified: stat.modified || '',
          ...(isDir ? {} : { size: Number(stat.size || 0) }),
          kind: isDir ? 'folder' : 'file',
          read_only: readOnly,
          file_lock_info: isDir ? (lockInfo ?? null) : (lockInfo || null),
          dropbox_locked: dropboxLocked,
          dropbox_lockholder: dropboxLockholder,
        };
      }
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
      const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(entry.handle);
      if (entry.kind === 'directory') {
        return {
          created: '', modified: '', kind: 'folder',
          read_only: readOnly, file_lock_info: lockInfo ?? null,
          dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
        };
      }
      const stats = entry.handle?.listedStats || await _fileStats(entry.handle);
      return {
        created: stats.modified, modified: stats.modified, size: stats.size, kind: 'file',
        read_only: readOnly, file_lock_info: lockInfo || null,
        dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
      };
    }
