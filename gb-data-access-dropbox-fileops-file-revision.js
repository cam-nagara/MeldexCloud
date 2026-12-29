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

    var _FM_IMAGE_SUFFIXES, _FM_EDITABLE_XMP_SUFFIXES, _FM_MAX_BYTES, _FM_MAX_XMP_BYTES;
    var _FM_MELDEX_NS, _FM_XMP_META_NS, _FM_RDF_NS, _FM_DC_NS, _FM_XMP_NS, _FM_XML_NS;
    var _FM_JPEG_HEADER, _FM_PNG_KEY, _FM_GIF_PREFIX, _FM_UTF8_DEC, _FM_UTF8_ENC, _FM_CRC_TABLE;
    function _fmInit() {
      if (_FM_IMAGE_SUFFIXES) return;
      _FM_IMAGE_SUFFIXES = new Set([
        '.apng', '.avif', '.bmp', '.gif', '.heic', '.heif', '.ico', '.jfif',
        '.jpe', '.jpeg', '.jpg', '.png', '.psb', '.psd', '.svg', '.tif', '.tiff', '.webp', '.xcf',
      ]);
      _FM_EDITABLE_XMP_SUFFIXES = new Set(['.apng', '.gif', '.jpeg', '.jpg', '.png', '.svg', '.webp']);
      _FM_MAX_BYTES = 27 * 1024 * 1024;
      _FM_MAX_XMP_BYTES = 512 * 1024;
      _FM_MELDEX_NS = 'https://meldex.app/ns/webclip/1.0/';
      _FM_XMP_META_NS = 'adobe:ns:meta/';
      _FM_RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
      _FM_DC_NS = 'http://purl.org/dc/elements/1.1/';
      _FM_XMP_NS = 'http://ns.adobe.com/xap/1.0/';
      _FM_XML_NS = 'http://www.w3.org/XML/1998/namespace';
      _FM_JPEG_HEADER = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
      _FM_PNG_KEY = new TextEncoder().encode('XML:com.adobe.xmp');
      _FM_GIF_PREFIX = new TextEncoder().encode('Meldex Web Clipper XMP\n');
      _FM_UTF8_DEC = new TextDecoder('utf-8', { fatal: false });
      _FM_UTF8_ENC = new TextEncoder();
      const table = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
      }
      _FM_CRC_TABLE = table;
    }

    function _fmHttpError(status, message, code = '') {
      return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
    }
    function _fmSuffix(path) {
      const m = /\.[^./\\]+$/.exec(String(path || '').trim());
      return m ? m[0].toLowerCase() : '';
    }
    function _fmBytesEq(a, b, offset = 0) {
      if (offset + b.length > a.length) return false;
      for (let i = 0; i < b.length; i++) if (a[offset + i] !== b[i]) return false;
      return true;
    }
    function _fmConcat(parts) {
      let total = 0;
      for (const p of parts) total += p.length;
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) { out.set(p, pos); pos += p.length; }
      return out;
    }
    function _fmU32BE(b, i) { return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0; }
    function _fmU32LE(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
    function _fmU16BE(b, i) { return (b[i] << 8) | b[i + 1]; }
    function _fmU16LE(b, i) { return b[i] | (b[i + 1] << 8); }
    function _fmPackU32BE(n) { return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }
    function _fmPackU32LE(n) { return new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]); }
    function _fmCrc32(typeBytes, payload) {
      let c = 0xffffffff;
      for (let i = 0; i < typeBytes.length; i++) c = _FM_CRC_TABLE[(c ^ typeBytes[i]) & 255] ^ (c >>> 8);
      for (let i = 0; i < payload.length; i++) c = _FM_CRC_TABLE[(c ^ payload[i]) & 255] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    }
    function _fmPngChunk(typeStr, payload) {
      const type = _FM_UTF8_ENC.encode(typeStr);
      return _fmConcat([_fmPackU32BE(payload.length), type, payload, _fmPackU32BE(_fmCrc32(type, payload))]);
    }
    function _fmPngChunks(data) {
      const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (!_fmBytesEq(data, sig)) throw _fmHttpError(400, 'PNGデータが不正です');
      const chunks = [];
      let off = 8;
      while (off + 12 <= data.length) {
        const len = _fmU32BE(data, off);
        const type = String.fromCharCode(data[off + 4], data[off + 5], data[off + 6], data[off + 7]);
        const end = off + 12 + len;
        if (end > data.length) throw _fmHttpError(400, 'PNGチャンクが途中で切れています');
        chunks.push([type, data.subarray(off + 8, off + 8 + len)]);
        off = end;
        if (type === 'IEND') {
          if (off !== data.length) throw _fmHttpError(400, 'PNGの終端後に不正なデータがあります');
          return chunks;
        }
      }
      throw _fmHttpError(400, 'PNGの終端が見つかりません');
    }
    function _fmPngItxt(payload) {
      const kwEnd = payload.indexOf(0);
      if (kwEnd < 0 || kwEnd + 3 > payload.length) return null;
      const key = payload.subarray(0, kwEnd);
      const compFlag = payload[kwEnd + 1];
      const compMethod = payload[kwEnd + 2];
      const langEnd = payload.indexOf(0, kwEnd + 3);
      if (langEnd < 0) return null;
      const transEnd = payload.indexOf(0, langEnd + 1);
      if (transEnd < 0) return null;
      return { key, compFlag, compMethod, text: payload.subarray(transEnd + 1) };
    }
    async function _fmPngXmp(data) {
      for (const [type, payload] of _fmPngChunks(data)) {
        if (type !== 'iTXt') continue;
        const parsed = _fmPngItxt(payload);
        if (!parsed || !_fmBytesEq(parsed.key, _FM_PNG_KEY) || parsed.key.length !== _FM_PNG_KEY.length) continue;
        if (parsed.compFlag === 1) {
          if (parsed.compMethod !== 0 || typeof DecompressionStream !== 'function') return null;
          const ds = new DecompressionStream('deflate');
          const out = new Uint8Array(await new Response(new Blob([parsed.text]).stream().pipeThrough(ds)).arrayBuffer());
          return out.length <= _FM_MAX_XMP_BYTES ? out : null;
        }
        return parsed.text.length <= _FM_MAX_XMP_BYTES ? parsed.text : null;
      }
      return null;
    }
    function _fmEmbedPng(data, xmp) {
      const out = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
      let inserted = false;
      for (const [type, payload] of _fmPngChunks(data)) {
        if (type === 'iTXt') {
          const parsed = _fmPngItxt(payload);
          if (parsed && parsed.key.length === _FM_PNG_KEY.length && _fmBytesEq(parsed.key, _FM_PNG_KEY)) continue;
        }
        if (type === 'IEND' && !inserted) {
          out.push(_fmPngChunk('iTXt', _fmConcat([_FM_PNG_KEY, new Uint8Array([0, 0, 0, 0, 0]), xmp])));
          inserted = true;
        }
        out.push(_fmPngChunk(type, payload));
      }
      if (!inserted) throw _fmHttpError(400, 'PNGへ情報を埋め込めませんでした');
      return _fmConcat(out);
    }
    function _fmJpegXmp(data) {
      if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
      let off = 2;
      while (off < data.length) {
        if (data[off] !== 0xff) return null;
        while (off < data.length && data[off] === 0xff) off++;
        if (off >= data.length) break;
        const marker = data[off++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (off + 2 > data.length) return null;
        const len = _fmU16BE(data, off);
        const end = off + len;
        if (len < 2 || end > data.length) return null;
        const payload = data.subarray(off + 2, end);
        if (marker === 0xe1 && _fmBytesEq(payload, _FM_JPEG_HEADER)) return payload.subarray(_FM_JPEG_HEADER.length);
        off = end;
      }
      return null;
    }
    function _fmEmbedJpeg(data, xmp) {
      if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw _fmHttpError(400, 'JPEGデータが不正です');
      const payload = _fmConcat([_FM_JPEG_HEADER, xmp]);
      if (payload.length + 2 > 0xffff) throw _fmHttpError(400, 'JPEGへ埋め込む情報が大きすぎます');
      const seg = _fmConcat([new Uint8Array([0xff, 0xe1, ((payload.length + 2) >>> 8) & 255, (payload.length + 2) & 255]), payload]);
      const out = [data.subarray(0, 2)];
      let inserted = false, off = 2;
      while (off < data.length) {
        const start = off;
        if (data[off] !== 0xff) throw _fmHttpError(400, 'JPEGのマーカーを読み取れません');
        while (off < data.length && data[off] === 0xff) off++;
        if (off >= data.length) break;
        const marker = data[off++];
        if (marker === 0xd9 || marker === 0xda) {
          if (!inserted) out.push(seg);
          out.push(data.subarray(start));
          return _fmConcat(out);
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          if (!inserted) { out.push(seg); inserted = true; }
          out.push(data.subarray(start, off));
          continue;
        }
        if (off + 2 > data.length) throw _fmHttpError(400, 'JPEGのセグメントが途中で切れています');
        const len = _fmU16BE(data, off);
        const end = off + len;
        if (len < 2 || end > data.length) throw _fmHttpError(400, 'JPEGのセグメント長が不正です');
        const isXmp = marker === 0xe1 && _fmBytesEq(data.subarray(off + 2, end), _FM_JPEG_HEADER);
        if (!inserted && marker !== 0xe0) { out.push(seg); inserted = true; }
        if (!isXmp) out.push(data.subarray(start, end));
        off = end;
      }
      throw _fmHttpError(400, 'JPEGの画像データが見つかりません');
    }
    function _fmRiffChunks(data) {
      if (data.length < 12 || _FM_UTF8_DEC.decode(data.subarray(0, 4)) !== 'RIFF' || _FM_UTF8_DEC.decode(data.subarray(8, 12)) !== 'WEBP') {
        throw _fmHttpError(400, 'WebPデータが不正です');
      }
      const declaredEnd = _fmU32LE(data, 4) + 8;
      if (declaredEnd !== data.length) throw _fmHttpError(400, 'WebPのファイルサイズが不正です');
      const chunks = [];
      let off = 12;
      while (off + 8 <= declaredEnd) {
        const type = String.fromCharCode(data[off], data[off + 1], data[off + 2], data[off + 3]);
        const len = _fmU32LE(data, off + 4);
        const payloadEnd = off + 8 + len;
        const paddedEnd = payloadEnd + (len & 1);
        if (paddedEnd > declaredEnd) throw _fmHttpError(400, 'WebPチャンクが途中で切れています');
        chunks.push([type, data.subarray(off + 8, payloadEnd)]);
        off = paddedEnd;
      }
      if (off !== declaredEnd) throw _fmHttpError(400, 'WebPチャンクの配置が不正です');
      return chunks;
    }
    function _fmWebpDims(chunks) {
      for (const [type, p] of chunks) {
        if (type === 'VP8X' && p.length >= 10) {
          return [(p[4] | (p[5] << 8) | (p[6] << 16)) + 1, (p[7] | (p[8] << 8) | (p[9] << 16)) + 1];
        }
        if (type === 'VP8 ' && p.length >= 10 && p[3] === 0x9d && p[4] === 0x01 && p[5] === 0x2a) {
          return [_fmU16LE(p, 6) & 0x3fff, _fmU16LE(p, 8) & 0x3fff];
        }
        if (type === 'VP8L' && p.length >= 5 && p[0] === 0x2f) {
          const b0 = p[1], b1 = p[2], b2 = p[3], b3 = p[4];
          return [(1 + (((b1 & 0x3f) << 8) | b0)), (1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)))];
        }
      }
      return [0, 0];
    }
    function _fmEmbedWebp(data, xmp) {
      const chunks = _fmRiffChunks(data);
      const updated = [];
      let hasVp8x = false;
      for (const [type, payload] of chunks) {
        if (type === 'XMP ') continue;
        if (type === 'VP8X') {
          if (payload.length < 10) throw _fmHttpError(400, 'WebPの拡張ヘッダーが不正です');
          const mutable = new Uint8Array(payload);
          mutable[0] |= 0x04;
          updated.push([type, mutable]);
          hasVp8x = true;
        } else updated.push([type, payload]);
      }
      if (!hasVp8x) {
        const [width, height] = _fmWebpDims(chunks);
        if (!width || !height) throw _fmHttpError(400, 'WebPの画像情報を読み取れません');
        let flags = 0x04;
        if (chunks.some(([t]) => t === 'ALPH')) flags |= 0x10;
        if (chunks.some(([t]) => t === 'ANIM')) flags |= 0x02;
        if (chunks.some(([t]) => t === 'ICCP')) flags |= 0x20;
        if (chunks.some(([t]) => t === 'EXIF')) flags |= 0x08;
        const w = width - 1, h = height - 1;
        updated.unshift(['VP8X', new Uint8Array([flags, 0, 0, 0, w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255])]);
      }
      updated.push(['XMP ', xmp]);
      const parts = updated.map(([type, payload]) => {
        const pad = (payload.length & 1) ? new Uint8Array([0]) : new Uint8Array(0);
        return _fmConcat([_FM_UTF8_ENC.encode(type), _fmPackU32LE(payload.length), payload, pad]);
      });
      const body = _fmConcat(parts);
      return _fmConcat([_FM_UTF8_ENC.encode('RIFF'), _fmPackU32LE(body.length + 4), _FM_UTF8_ENC.encode('WEBP'), body]);
    }
    function _fmGifMeldexComment(data) {
      let marker = -1;
      for (let i = data.length - 2; i >= 0; i--) {
        if (data[i] === 0x21 && data[i + 1] === 0xfe) { marker = i; break; }
      }
      if (marker < 0) return null;
      let off = marker + 2;
      const parts = [];
      while (off < data.length) {
        const size = data[off++];
        if (size === 0) break;
        if (off + size > data.length) return null;
        parts.push(data.subarray(off, off + size));
        off += size;
      }
      const comment = _fmConcat(parts);
      if (!_fmBytesEq(comment, _FM_GIF_PREFIX)) return null;
      return { xmp: comment.subarray(_FM_GIF_PREFIX.length), start: marker, end: off };
    }
    function _fmEmbedGif(data, xmp) {
      const head = _FM_UTF8_DEC.decode(data.subarray(0, 6));
      if ((head !== 'GIF87a' && head !== 'GIF89a') || data[data.length - 1] !== 0x3b) throw _fmHttpError(400, 'GIFデータが不正です');
      const existing = _fmGifMeldexComment(data);
      const base = existing ? _fmConcat([data.subarray(0, existing.start), data.subarray(existing.end)]) : data;
      const payload = _fmConcat([_FM_GIF_PREFIX, xmp]);
      const blocks = [new Uint8Array([0x21, 0xfe])];
      for (let i = 0; i < payload.length; i += 255) {
        const part = payload.subarray(i, Math.min(i + 255, payload.length));
        blocks.push(new Uint8Array([part.length]), part);
      }
      blocks.push(new Uint8Array([0]));
      return _fmConcat([base.subarray(0, base.length - 1), ...blocks, new Uint8Array([0x3b])]);
    }
    function _fmSvgXmp(data) {
      const text = _FM_UTF8_DEC.decode(data).replace(/^\uFEFF/, '');
      const m = /<metadata\b[^>]*\bid\s*=\s*(['"])meldex-webclip-metadata\1[^>]*>([\s\S]*?)<\/metadata>/i.exec(text);
      return m ? _FM_UTF8_ENC.encode(m[2].trim()) : null;
    }
    function _fmEmbedSvg(data, xmp) {
      let text = _FM_UTF8_DEC.decode(data);
      const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
      if (bom) text = text.slice(1);
      text = text.replace(/\s*<metadata\b(?=[^>]*\bid\s*=\s*(['"])meldex-webclip-metadata\1)[^>]*>[\s\S]*?<\/metadata>\s*/gi, '');
      const open = /<(?:[A-Za-z_][\w.-]*:)?svg\b/i.exec(text);
      if (!open) throw _fmHttpError(400, 'SVGのルート要素が見つかりません');
      let quote = '', insertAt = -1;
      for (let i = open.index + open[0].length; i < text.length; i++) {
        const ch = text[i];
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') { insertAt = i + 1; break; }
      }
      if (insertAt < 0) throw _fmHttpError(400, 'SVGの開始タグが閉じられていません');
      const xmpText = _FM_UTF8_DEC.decode(xmp);
      const s = xmpText.indexOf('<x:xmpmeta'), e = xmpText.lastIndexOf('</x:xmpmeta>');
      if (s < 0 || e < 0) throw _fmHttpError(400, 'XMP情報をSVGへ変換できません');
      const meta = '\n<metadata id="meldex-webclip-metadata">' + xmpText.slice(s, e + 12) + '</metadata>\n';
      return _FM_UTF8_ENC.encode(bom + text.slice(0, insertAt) + meta + text.slice(insertAt));
    }
    function _fmImageDims(data, suffix) {
      try {
        if ((suffix === '.png' || suffix === '.apng') && data.length >= 24) return [_fmU32BE(data, 16), _fmU32BE(data, 20)];
        if ((suffix === '.gif') && data.length >= 10) return [_fmU16LE(data, 6), _fmU16LE(data, 8)];
        if (suffix === '.webp') return _fmWebpDims(_fmRiffChunks(data));
        if (suffix === '.jpg' || suffix === '.jpeg' || suffix === '.jpe' || suffix === '.jfif') {
          let off = 2;
          while (off < data.length && data[off] === 0xff) {
            while (off < data.length && data[off] === 0xff) off++;
            const m = data[off++];
            if (m === 0xd9 || m === 0xda) break;
            if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
            const len = _fmU16BE(data, off);
            if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
              if (off + 7 <= data.length) return [_fmU16BE(data, off + 5), _fmU16BE(data, off + 3)];
            }
            off += len;
          }
        }
        if (suffix === '.svg') {
          const text = _FM_UTF8_DEC.decode(data);
          const vb = /viewBox\s*=\s*['"][^'"]*?[\d.]+\s+[\d.]+\s+([\d.]+)\s+([\d.]+)/i.exec(text);
          const w = /\bwidth\s*=\s*['"]([\d.]+)/i.exec(text);
          const h = /\bheight\s*=\s*['"]([\d.]+)/i.exec(text);
          return [Math.round(Number(w?.[1] || vb?.[1] || 0)), Math.round(Number(h?.[1] || vb?.[2] || 0))];
        }
      } catch { /* fall through */ }
      return [0, 0];
    }
    function _fmB64UrlEncode(bytes) {
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_');
    }
    function _fmB64UrlDecode(str) {
      const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function _fmXmlEsc(s) {
      return String(s || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function _fmCleanMeta(raw) {
      const src = raw && typeof raw === 'object' ? raw : {};
      const clean = (v, lim) => String(v || '').trim().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').slice(0, lim);
      const tags = [], seen = new Set();
      for (const rawTag of Array.isArray(src.tags) ? src.tags : []) {
        const tag = clean(rawTag, 60).replace(/^#+|#+$/g, '');
        const k = tag.toLowerCase();
        if (tag && !seen.has(k)) { seen.add(k); tags.push(tag); }
        if (tags.length >= 30) break;
      }
      const posInt = v => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 && n <= 100000 ? n : 0; };
      const r = Math.trunc(Number(src.rating));
      return {
        title: clean(src.title, 500),
        page_title: clean(src.page_title, 500),
        page_url: clean(src.page_url, 4000),
        image_url: clean(src.image_url, 4000),
        tags,
        note: clean(src.note, 5000),
        width: posInt(src.width),
        height: posInt(src.height),
        rating: Number.isFinite(r) ? Math.max(0, Math.min(5, r)) : 0,
        clipped_at: clean(src.clipped_at, 80),
        creator_tool: clean(src.creator_tool, 120) || 'Meldex Web Clipper',
      };
    }
    function _fmBuildXmp(metadata, existingBytes) {
      const norm = _fmCleanMeta(metadata);
      let existingInner = '';
      if (existingBytes && existingBytes.length && existingBytes.length <= _FM_MAX_XMP_BYTES && typeof DOMParser === 'function') {
        const raw = _FM_UTF8_DEC.decode(existingBytes).replace(/^\uFEFF/, '');
        if (!/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(raw)) {
          const doc = new DOMParser().parseFromString(raw, 'application/xml');
          if (!doc.querySelector('parsererror')) {
            const rdf = doc.getElementsByTagNameNS(_FM_RDF_NS, 'RDF')[0];
            if (rdf) {
              for (const child of Array.from(rdf.children)) {
                if (child.namespaceURI === _FM_RDF_NS && child.localName === 'Description'
                    && child.getAttributeNS(_FM_MELDEX_NS, 'Managed') === 'true') continue;
                existingInner += new XMLSerializer().serializeToString(child);
              }
            }
          }
        }
      }
      const altText = (tag, v) => v ? `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${_fmXmlEsc(v)}</rdf:li></rdf:Alt></${tag}>` : '';
      const bagText = (tag, arr) => arr.length ? `<${tag}><rdf:Bag>${arr.map(t => `<rdf:li>${_fmXmlEsc(t)}</rdf:li>`).join('')}</rdf:Bag></${tag}>` : '';
      const source = norm.page_url || norm.image_url;
      const fields = [['page_title', 'PageTitle'], ['page_url', 'PageURL'], ['image_url', 'ImageURL'], ['width', 'ImageWidth'], ['height', 'ImageHeight']];
      const encodedPayload = _fmB64UrlEncode(_FM_UTF8_ENC.encode(JSON.stringify(norm)));
      const desc = `<rdf:Description rdf:about="" meldex:Managed="true">`
        + altText('dc:title', norm.title)
        + altText('dc:description', norm.note)
        + (source ? `<dc:source>${_fmXmlEsc(source)}</dc:source>` : '')
        + bagText('dc:subject', norm.tags)
        + `<xmp:CreatorTool>${_fmXmlEsc(norm.creator_tool)}</xmp:CreatorTool>`
        + (norm.clipped_at ? `<xmp:MetadataDate>${_fmXmlEsc(norm.clipped_at)}</xmp:MetadataDate>` : '')
        + `<xmp:Rating>${norm.rating}</xmp:Rating>`
        + fields.map(([k, x]) => norm[k] ? `<meldex:${x}>${_fmXmlEsc(norm[k])}</meldex:${x}>` : '').join('')
        + `<meldex:Payload>${encodedPayload}</meldex:Payload>`
        + `</rdf:Description>`;
      const xml = `<x:xmpmeta xmlns:x="${_FM_XMP_META_NS}"><rdf:RDF xmlns:rdf="${_FM_RDF_NS}" xmlns:dc="${_FM_DC_NS}" xmlns:xmp="${_FM_XMP_NS}" xmlns:meldex="${_FM_MELDEX_NS}">${existingInner}${desc}</rdf:RDF></x:xmpmeta>`;
      const packet = _FM_UTF8_ENC.encode(`<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n${xml}\n<?xpacket end="w"?>`);
      if (packet.length > _FM_MAX_XMP_BYTES) throw _fmHttpError(400, '画像へ埋め込む情報が大きすぎます');
      return packet;
    }
    function _fmParseXmpPacket(packet) {
      if (!packet || !packet.length || packet.length > _FM_MAX_XMP_BYTES) return { rating: 0, note: '', items: [], webclip: {} };
      const raw = _FM_UTF8_DEC.decode(packet).replace(/^\uFEFF/, '');
      if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(raw)) return { rating: 0, note: '', items: [], webclip: {} };
      let rating = 0, note = '', webclip = {};
      const items = [];
      const payloadMatch = /<(?:\w+:)?Payload[^>]*>([^<]+)<\/(?:\w+:)?Payload>/i.exec(raw);
      if (payloadMatch) {
        try {
          const decoded = JSON.parse(_FM_UTF8_DEC.decode(_fmB64UrlDecode(payloadMatch[1].trim())));
          if (decoded && typeof decoded === 'object') webclip = decoded;
        } catch { /* ignore malformed payload */ }
      }
      if (typeof DOMParser === 'function') {
        const doc = new DOMParser().parseFromString(raw, 'application/xml');
        if (!doc.querySelector('parsererror')) {
          for (const el of doc.getElementsByTagName('*')) {
            const ns = el.namespaceURI, local = el.localName;
            if (ns === _FM_RDF_NS && local === 'Description') {
              for (const attr of Array.from(el.attributes)) {
                if ((attr.namespaceURI === _FM_RDF_NS && attr.localName === 'about')
                    || (attr.namespaceURI === _FM_MELDEX_NS && attr.localName === 'Managed')
                    || attr.name.startsWith('xmlns')) continue;
                items.push({ key: attr.name, label: attr.name, value: attr.value });
                if (attr.namespaceURI === _FM_XMP_NS && attr.localName === 'Rating') {
                  const n = Math.trunc(Number(attr.value));
                  if (Number.isFinite(n)) rating = Math.max(0, Math.min(5, n));
                }
                if (attr.namespaceURI === _FM_DC_NS && attr.localName === 'description' && !note) note = attr.value.trim();
              }
              continue;
            }
            if (ns === _FM_XMP_META_NS || ns === _FM_RDF_NS || (ns === _FM_MELDEX_NS && (local === 'Managed' || local === 'Payload'))) continue;
            const listItems = Array.from(el.getElementsByTagNameNS(_FM_RDF_NS, 'li')).map(li => li.textContent?.trim()).filter(Boolean);
            const value = listItems.length ? listItems.join(', ') : (el.children.length ? '' : String(el.textContent || '').trim());
            if (value) {
              items.push({ key: el.tagName, label: el.tagName, value });
              if (ns === _FM_XMP_NS && local === 'Rating') {
                const n = Math.trunc(Number(value));
                if (Number.isFinite(n)) rating = Math.max(0, Math.min(5, n));
              }
              if (ns === _FM_DC_NS && local === 'description' && !note) note = value;
            }
          }
        }
      }
      if ('rating' in webclip) rating = Math.max(0, Math.min(5, Math.trunc(Number(webclip.rating) || 0)));
      if ('note' in webclip) note = String(webclip.note || '');
      return { rating, note, items: items.slice(0, 400), webclip };
    }
    async function _fmExtractXmp(data, suffix) {
      try {
        if (suffix === '.png' || suffix === '.apng') return await _fmPngXmp(data);
        if (suffix === '.jpg' || suffix === '.jpeg' || suffix === '.jpe' || suffix === '.jfif') return _fmJpegXmp(data);
        if (suffix === '.webp') return _fmRiffChunks(data).find(([t]) => t === 'XMP ')?.[1] || null;
        if (suffix === '.gif') return _fmGifMeldexComment(data)?.xmp || null;
        if (suffix === '.svg') return _fmSvgXmp(data);
      } catch { /* unreadable container */ }
      return null;
    }
    function _fmEmbedXmp(data, suffix, xmp) {
      if (suffix === '.png' || suffix === '.apng') return _fmEmbedPng(data, xmp);
      if (suffix === '.jpg' || suffix === '.jpeg' || suffix === '.jpe' || suffix === '.jfif') return _fmEmbedJpeg(data, xmp);
      if (suffix === '.webp') return _fmEmbedWebp(data, xmp);
      if (suffix === '.gif') return _fmEmbedGif(data, xmp);
      if (suffix === '.svg') return _fmEmbedSvg(data, xmp);
      throw _fmHttpError(400, 'この画像形式は画質を保ったまま情報を編集できません');
    }
    async function _fmReadImageBytesAndRev(provider, targetPath) {
      if (typeof provider.readBytesSnapshot === 'function') {
        const snap = await provider.readBytesSnapshot(targetPath);
        if (!snap?.bytes) throw _fmHttpError(404, `ファイルが見つかりません: ${targetPath}`);
        return { bytes: snap.bytes instanceof Uint8Array ? snap.bytes : new Uint8Array(snap.bytes), revision: snap.revision ?? null, meta: snap.meta || null };
      }
      if (typeof provider.downloadAsFile === 'function') {
        const file = await provider.downloadAsFile(targetPath);
        const stat = typeof provider.statPath === 'function' ? await provider.statPath(targetPath).catch(() => null) : null;
        return { bytes: new Uint8Array(await file.arrayBuffer()), revision: stat?.rev || stat?.revision || stat?.etag || null, meta: stat };
      }
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry || entry.kind === 'directory') throw _fmHttpError(404, `ファイルが見つかりません: ${targetPath}`);
      const file = await entry.handle.getFile();
      return { bytes: new Uint8Array(await file.arrayBuffer()), revision: null, handle: entry.handle, meta: null };
    }
    async function _fmBuildEmbedded(bytes, suffix, size) {
      _fmInit();
      if (!_FM_IMAGE_SUFFIXES.has(suffix) || size > _FM_MAX_BYTES) return null;
      const [width, height] = _fmImageDims(bytes, suffix);
      const packet = await _fmExtractXmp(bytes, suffix);
      const { rating, note, items, webclip } = _fmParseXmpPacket(packet);
      const format = suffix.slice(1).toUpperCase();
      const basic = [{ key: 'format', label: '形式', value: format }];
      if (width > 0 && height > 0) basic.push({ key: 'dimensions', label: '画像サイズ', value: `${width} × ${height} px` });
      const groups = [{ name: '画像', items: basic }];
      if (items.length) groups.push({ name: 'XMP / IPTC', items });
      const isWebclip = Boolean(webclip.page_url || webclip.image_url || webclip.page_title || webclip.creator_tool === 'Meldex Web Clipper');
      return {
        embedded: {
          kind: 'image', format, width, height, rating, note,
          editable: _FM_EDITABLE_XMP_SUFFIXES.has(suffix) && size <= _FM_MAX_BYTES,
          groups, webclip: isWebclip ? webclip : {},
        },
        ...(isWebclip ? {
          webclip: {
            page_url: String(webclip.page_url || ''),
            image_url: String(webclip.image_url || ''),
            note: String(webclip.note || ''),
            tags: Array.isArray(webclip.tags) ? webclip.tags : [],
            clipped_at: String(webclip.clipped_at || ''),
          },
        } : {}),
        _packet: packet,
      };
    }

    async function _readCloudFileMetaResponse(provider, targetPath) {
      _fmInit();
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
      const suffix = _fmSuffix(targetPath);
      const canReadBytes = _FM_IMAGE_SUFFIXES.has(suffix) && (
        typeof provider.readBytesSnapshot === 'function'
        || typeof provider.downloadAsFile === 'function'
        || typeof provider.getFileHandle === 'function'
      );
      if (typeof provider.statPath === 'function') {
        const stat = await provider.statPath(targetPath);
        if (!stat) throw _fmHttpError(404, `ファイルまたはフォルダが見つかりません: ${targetPath}`);
        const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(stat);
        const isDir = stat.kind === 'directory' || stat.kind === 'folder' || stat.isDir;
        const size = Number(stat.size || 0);
        const base = {
          created: stat.created || stat.modified || '',
          modified: stat.modified || '',
          ...(isDir ? {} : { size }),
          kind: isDir ? 'folder' : 'file',
          read_only: readOnly,
          file_lock_info: isDir ? (lockInfo ?? null) : (lockInfo || null),
          dropbox_locked: dropboxLocked,
          dropbox_lockholder: dropboxLockholder,
        };
        if (!isDir && canReadBytes && size <= _FM_MAX_BYTES) {
          try {
            const loaded = await _fmReadImageBytesAndRev(provider, targetPath);
            const info = await _fmBuildEmbedded(loaded.bytes, suffix, loaded.bytes.length);
            if (info) {
              const { _packet, ...pub } = info;
              return { ...base, ...pub };
            }
          } catch { /* return stat-only metadata if image fetch fails */ }
        }
        return base;
      }
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry) throw _fmHttpError(404, `ファイルまたはフォルダが見つかりません: ${targetPath}`);
      const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(entry.handle);
      if (entry.kind === 'directory') {
        return {
          created: '', modified: '', kind: 'folder',
          read_only: readOnly, file_lock_info: lockInfo ?? null,
          dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
        };
      }
      const stats = entry.handle?.listedStats || await _fileStats(entry.handle);
      const base = {
        created: stats.modified, modified: stats.modified, size: stats.size, kind: 'file',
        read_only: readOnly, file_lock_info: lockInfo || null,
        dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
      };
      if (canReadBytes && stats.size <= _FM_MAX_BYTES) {
        try {
          const file = await entry.handle.getFile();
          const bytes = new Uint8Array(await file.arrayBuffer());
          const info = await _fmBuildEmbedded(bytes, suffix, bytes.length);
          if (info) {
            const { _packet, ...pub } = info;
            return { ...base, ...pub };
          }
        } catch { /* return stat-only fallback */ }
      }
      return base;
    }

    async function _updateCloudFileMetaResponse(provider, body) {
      _fmInit();
      const targetPath = _normalizeFolderPath(body?.path || '');
      if (!targetPath) throw _fmHttpError(400, 'path は必須です');
      const suffix = _fmSuffix(targetPath);
      if (!_FM_IMAGE_SUFFIXES.has(suffix)) throw _fmHttpError(400, 'このファイルには編集可能な画像情報がありません');
      if (!_FM_EDITABLE_XMP_SUFFIXES.has(suffix)) throw _fmHttpError(400, 'この画像形式は画質を保ったまま情報を編集できません');
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(body || {}, 'note')) patch.note = String(body.note ?? '');
      if (Object.prototype.hasOwnProperty.call(body || {}, 'rating')) {
        const rawRating = body.rating;
        if (rawRating !== '' && rawRating !== null && rawRating !== undefined && !/^-?\d+$/.test(String(rawRating).trim())) {
          throw _fmHttpError(400, '評価は0から5で指定してください');
        }
        const n = rawRating === '' || rawRating == null ? 0 : Number(rawRating);
        if (!Number.isInteger(n) || n < 0 || n > 5) throw _fmHttpError(400, '評価は0から5で指定してください');
        patch.rating = n;
      }
      if (!Object.keys(patch).length) throw _fmHttpError(400, '変更する情報が指定されていません');
      const stat = typeof provider.statPath === 'function' ? await provider.statPath(targetPath).catch(() => null) : null;
      const readOnly = Boolean(
        stat?.read_only
        || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(targetPath, provider))
      );
      if (readOnly) throw _fmHttpError(403, '読み取り専用のファイルは編集できません', 'dropbox_read_only');
      const lockInfo = stat?.file_lock_info !== undefined
        ? stat.file_lock_info
        : (typeof window.getItemDropboxLockInfo === 'function' ? window.getItemDropboxLockInfo(targetPath, provider) : null);
      if (stat?.dropbox_locked || (lockInfo?.is_locked && lockInfo?.is_lockholder === false)) {
        throw _fmHttpError(423, 'Dropboxでロックされているファイルは編集できません', 'dropbox_locked');
      }
      const loaded = await _fmReadImageBytesAndRev(provider, targetPath);
      if (loaded.bytes.length > _FM_MAX_BYTES) throw _fmHttpError(400, '画像サイズが大きすぎるため編集できません');
      const current = await _fmBuildEmbedded(loaded.bytes, suffix, loaded.bytes.length);
      if (!current?.embedded?.editable) throw _fmHttpError(400, 'この画像形式は画質を保ったまま情報を編集できません');
      const merged = {
        ...(current.embedded.webclip || {}),
        width: current.embedded.width || 0,
        height: current.embedded.height || 0,
        note: 'note' in patch ? patch.note : (current.embedded.note || ''),
        rating: 'rating' in patch ? patch.rating : (current.embedded.rating || 0),
        creator_tool: 'Meldex',
      };
      const xmp = _fmBuildXmp(merged, current._packet);
      const nextBytes = _fmEmbedXmp(loaded.bytes, suffix, xmp);
      let writeMeta = null;
      if (typeof provider.uploadBytesConditional === 'function') {
        try {
          writeMeta = await provider.uploadBytesConditional(targetPath, nextBytes, loaded.revision);
        } catch (err) {
          if (err?.status === 409 || err?.code === 'etag_conflict' || /conflict/i.test(err?.message || '')) {
            throw _fmHttpError(409, 'ファイルが他の操作で更新されました。再読み込みしてから再試行してください', 'etag_conflict');
          }
          throw err;
        }
      } else if (loaded.handle?.createWritable) {
        const writable = await loaded.handle.createWritable();
        await writable.write(nextBytes);
        await writable.close();
      } else {
        throw _fmHttpError(500, 'この保存先では画像プロパティを書き込めません');
      }
      const updated = await _fmBuildEmbedded(nextBytes, suffix, nextBytes.length);
      const { _packet, ...pub } = updated;
      return {
        created: writeMeta?.created || stat?.created || stat?.modified || _nowIso(),
        modified: writeMeta?.modified || _nowIso(),
        size: nextBytes.length,
        kind: 'file',
        read_only: false,
        file_lock_info: lockInfo || null,
        dropbox_locked: false,
        dropbox_lockholder: '',
        ...pub,
      };
    }
