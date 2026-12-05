/* Provider-neutral bounded live scan used by Cloud and File System Access. */
(function () {
  'use strict';
  const MAX_FILES = 20000;
  const MAX_BYTES = 256 * 1024 * 1024;
  const lastRevisionScan = new WeakMap();

  function isTextLikePath(path) {
    const lower = String(path || '').toLowerCase();
    return /\.(?:md|json|txt|csv|html?|js|css|mel-board|mel-sheet|mel-scenario|mel-timer|mel-form)$/.test(lower)
      || /\.(?:scriptnote|timer)\.json$/.test(lower);
  }

  function _normalize(items) {
    const normalized = (Array.isArray(items) ? items : []).map(item => ({
      path: String(item?.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
      kind: item?.kind === 'folder' ? 'folder' : 'file',
      assetId: String(item?.assetId || item?.asset_id || ''),
    })).filter(item => item.path);
    if (normalized.some(item => item.path.split('/').some(part => part === '.' || part === '..'))) {
      throw Object.assign(new Error('参照影響の対象pathが不正です'), { status: 503 });
    }
    return normalized;
  }

  async function _sha256(value) {
    if (!globalThis.crypto?.subtle) throw Object.assign(new Error('参照graphを安全に識別できません'), { status: 503 });
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function _canonicalQueryEncoding(value) {
    return String(value || '').replace(/\+/g, '%20')
      .replace(/%[0-9a-f]{2}/gi, token => token.toUpperCase());
  }

  const DROPBOX_ID_RE = /^id:[A-Za-z0-9_-]+$/;

  // 番号は前方一致で別の番号に重ならないよう、直後が番号の文字でない所だけ数える。
  function _countIdOffsets(content, id) {
    let count = 0;
    for (let offset = 0; (offset = content.indexOf(id, offset)) >= 0; offset += id.length) {
      if (!/[A-Za-z0-9_-]/.test(content.charAt(offset + id.length))) count += 1;
    }
    return count;
  }

  function _countOffsets(content, variants) {
    const offsets = new Set();
    for (const variant of variants) {
      if (!variant) continue;
      for (let offset = 0; (offset = content.indexOf(variant, offset)) >= 0; offset += variant.length) {
        offsets.add(`${offset}:${variant.length}`);
      }
    }
    return offsets.size;
  }

  function gramHash(text, offset) {
    let hash = 0x811c9dc5;
    for (let index = offset; index < offset + 4; index++) {
      hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
    }
    return (hash ^ hash >>> 16) >>> 0;
  }

  function referenceFilter(body, encodedBody) {
    if (body.length > 128 * 1024) return null;
    const size = Math.min(8192, Math.max(32, 2 ** Math.ceil(Math.log2(body.length || 1))));
    const bytes = new Uint8Array(size);
    const mask = size * 8 - 1;
    for (const text of (body === encodedBody ? [body] : [body, encodedBody])) {
      for (let offset = 0; offset + 4 <= text.length; offset++) {
        const bit = gramHash(text, offset) & mask;
        bytes[bit >>> 3] |= 1 << (bit & 7);
      }
    }
    return bytes;
  }

  // The filter can prove absence. Presence always goes through the original
  // exact matcher, including encoded paths and conservative plain-text hits.
  function mayContainReference(bytes, terms) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 32 || bytes.length > 8192
        || (bytes.length & (bytes.length - 1))) return true;
    const mask = bytes.length * 8 - 1;
    return terms.some(term => {
      for (let offset = 0; offset + 4 <= term.length; offset++) {
        const bit = gramHash(term, offset) & mask;
        if (!(bytes[bit >>> 3] & (1 << (bit & 7)))) return false;
      }
      return true;
    });
  }

  async function query(options) {
    if (typeof options?.listFiles !== 'function' || typeof options?.readTextBounded !== 'function'
        || typeof options?.statSize !== 'function' || typeof options?.isTextLike !== 'function') {
      throw Object.assign(new Error('参照影響を走査できません'), { status: 503 });
    }
    const requested = _normalize(options.items);
    if (!requested.length) {
      return { ok: true, complete: true, sourceFileCount: 0, occurrenceCount: 0,
        sources: [], truncatedSources: false, unchecked: [],
        coverage: { status: 'complete', mode: 'live-scan' } };
    }
    const listed = await options.listFiles();
    if (!Array.isArray(listed)) throw Object.assign(new Error('参照影響の一覧を取得できません'), { status: 503 });
    const files = [...new Set(listed.map(path => String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')))]
      .filter(Boolean).sort();
    if (files.some(path => path.split('/').some(part => part === '.' || part === '..'))
        || files.length > Number(options.maxFiles || MAX_FILES)) {
      throw Object.assign(new Error('参照影響の走査上限を超えました'), { status: 503 });
    }
    const folderPrefixes = requested.filter(row => row.kind === 'folder').map(row => row.path + '/');
    const targets = new Set(requested.filter(row => row.kind === 'file').map(row => row.path));
    requested.filter(row => row.kind === 'folder').forEach(row => targets.add(row.path));
    for (const path of files) {
      if (folderPrefixes.some(prefix => path.startsWith(prefix))) targets.add(path);
    }
    const sources = [];
    let bytes = 0, reusedFiles = 0;
    const maxBytes = Number(options.maxBytes || MAX_BYTES);
    const candidates = [];
    let declaredBytes = 0;
    for (const rawPath of files) {
      const path = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!path || targets.has(path) || !options.isTextLike(path)) continue;
      const size = Number(await options.statSize(path));
      if (!Number.isFinite(size) || size < 0 || size > maxBytes - declaredBytes) {
        throw Object.assign(new Error('参照影響の読取上限を超えました'), { status: 503 });
      }
      declaredBytes += size;
      candidates.push({ path, size });
    }
    // 読取上限を各ファイルへ配分してから最大4件を並行する。合計のメモリ上限を4倍にしない。
    const slack = candidates.length ? Math.floor((maxBytes - declaredBytes) / candidates.length) : 0;
    const assetIds = new Map();
    for (const row of requested) if (!assetIds.has(row.path)) assetIds.set(row.path, row.assetId);
    // M-026 段階5: 移動で書き換えを省いた参照は古いパスのまま Dropbox の番号で今の場所を指す。番号も数える。
    const dropboxIdFor = target => {
      try {
        const id = typeof options.dropboxIdFor === 'function' ? String(options.dropboxIdFor(target) || '') : '';
        return DROPBOX_ID_RE.test(id) ? id : '';
      } catch (_) { return ''; }
    };
    const targetRecords = [...targets].sort().map(target => ({
      target, assetId: assetIds.get(target) || '', dropboxId: dropboxIdFor(target),
      encoded: [...new Set([encodeURIComponent(target), encodeURI(target)]
        .map(_canonicalQueryEncoding).filter(value => value && value !== target))],
    }));
    // Retain only the last query's occurrence counts. A fresh enumeration of
    // Dropbox versions is still required on each confirmation.
    const scope = options.revisionCache?.scope;
    const owner = scope && options.revisionCache?.owner;
    const cached = owner && lastRevisionScan.get(owner);
    const queryHash = owner && targetRecords.length <= 500
      ? await _sha256(JSON.stringify([scope, targetRecords.map(({ target, assetId, dropboxId }) => (
        dropboxId ? [target, assetId, dropboxId] : [target, assetId]))]))
      : '';
    const persistent = queryHash && cached?.scope !== scope && options.revisionCache?.loadSummaries
      ? await options.revisionCache.loadSummaries() : null;
    const previous = queryHash && cached?.scope === scope
      ? cached.records : (persistent instanceof Map ? persistent : null);
    const terms = [...new Set(targetRecords.flatMap(({ target, assetId, dropboxId, encoded }) =>
      [target, assetId, dropboxId, ...encoded]).filter(Boolean))];
    const nextRecords = new Map();
    const newSummaries = new Map();
    let retainedCounts = 0;
    let retainedFilterBytes = 0;
    const encoder = new TextEncoder();

    const scanFile = async ({ path, size }) => {
      const budget = size + slack;
      const revision = queryHash && options.revisionCache.getRevision(path);
      let summary = revision && previous?.get(path);
      let retained = summary;
      const verified = summary?.format === 1 && summary.scope === scope && summary.revision === revision
        && Number.isSafeInteger(summary.bytes) && summary.bytes >= 0
        && Number.isSafeInteger(summary.count) && summary.count >= 0 && Array.isArray(summary.targetCounts);
      if (verified && summary.queryHash === queryHash) {
        reusedFiles += 1;
      } else if (verified && !mayContainReference(summary.filter, terms)) {
        summary = { ...summary, queryHash, count: 0, targetCounts: [] };
        reusedFiles += 1;
      } else {
        const content = String(await options.readTextBounded(path, budget) || '');
        const canonicalQueryContent = _canonicalQueryEncoding(content);
        const targetCounts = [];
        let count = 0;
        for (const { target, assetId, dropboxId, encoded } of targetRecords) {
          const pathCount = _countOffsets(content, [target, assetId]) + _countOffsets(canonicalQueryContent, encoded);
          // パスと番号を並べて書く参照は1件と数える（番号だけが残る参照も拾う）。
          const targetCount = dropboxId ? Math.max(pathCount, _countIdOffsets(content, dropboxId)) : pathCount;
          if (targetCount) targetCounts.push([target, targetCount]);
          count += targetCount;
        }
        summary = { format: 1, scope, queryHash, revision, bytes: encoder.encode(content).byteLength,
          count, targetCounts, filter: revision ? referenceFilter(content, canonicalQueryContent) : null };
        retained = summary;
        if (revision) newSummaries.set(path, summary);
      }
      bytes += summary.bytes;
      if (summary.bytes > budget || bytes > maxBytes) {
        throw Object.assign(new Error('参照影響の読取上限を超えました'), { status: 503 });
      }
      const footprint = retained?.filter?.byteLength || 0;
      if (revision && retainedCounts + retained.targetCounts.length <= 30000
          && retainedFilterBytes + footprint <= 16 * 1024 * 1024) {
        nextRecords.set(path, retained);
        retainedCounts += retained.targetCounts.length;
        retainedFilterBytes += footprint;
      } else {
        newSummaries.delete(path);
      }
      if (summary.count) sources.push({
        source_path: path, source_asset_id: '',
        display_name: options.displayName ? options.displayName(path) : path.split('/').pop(),
        exists: true, entry_type: '', occurrence_count: summary.count, target_counts: summary.targetCounts,
      });
    };
    let cursor = 0, failure = null;
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (!failure && cursor < candidates.length) {
        const candidate = candidates[cursor++];
        try { await scanFile(candidate); } catch (error) { failure ||= error; }
      }
    }));
    if (failure) throw failure;
    if (queryHash) {
      if (await options.revisionCache.isCurrent?.() === false) {
        throw Object.assign(new Error('参照影響の確認中に接続先が変わりました'), { status: 409 });
      }
      lastRevisionScan.set(owner, { scope, records: nextRecords });
      if (newSummaries.size && options.revisionCache?.saveSummaries) {
        await options.revisionCache.saveSummaries(newSummaries);
      }
    }
    sources.sort((a, b) => a.source_path.localeCompare(b.source_path, 'ja', { sensitivity: 'base' }));
    const graphRevision = await _sha256(JSON.stringify({
      targets: [...targets].sort(),
      sources: sources.map(row => [row.source_path, row.target_counts]),
    }));
    return {
      ok: true, complete: true, sourceFileCount: sources.length,
      occurrenceCount: sources.reduce((sum, row) => sum + row.occurrence_count, 0),
      sources: sources.slice(0, 50), truncatedSources: sources.length > 50, unchecked: [],
      graphRevision,
      coverage: { status: 'complete', mode: 'live-scan', scannedFiles: files.length, scannedBytes: bytes, reusedFiles },
    };
  }
  window.MeldexReferenceImpactLiveScan = Object.freeze({ query, isTextLikePath, MAX_FILES, MAX_BYTES });
})();
