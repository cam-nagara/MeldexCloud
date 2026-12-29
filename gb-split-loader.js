/* gb-split-loader.js: split script loader */
(function (global) {
  const pendingStableCopies = new Map();
  function canonicalStableCopy(value) {
    if (Array.isArray(value)) return value.map(canonicalStableCopy);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).filter(key => key !== 'operation_id').sort()
      .map(key => [key, canonicalStableCopy(value[key])]));
  }
  global.MeldexStableCopyOperationIds = Object.freeze({
    prepare(path, body) {
      const payload = body && typeof body === 'object' ? body : {};
      if (payload.operation_id) return { body: payload, key: '' };
      const key = `${String(path || '')}\u0000${JSON.stringify(canonicalStableCopy(payload))}`;
      const operationId = pendingStableCopies.get(key) || crypto.randomUUID();
      pendingStableCopies.set(key, operationId);
      while (pendingStableCopies.size > 256) pendingStableCopies.delete(pendingStableCopies.keys().next().value);
      return { body: { ...payload, operation_id: operationId }, key };
    },
    complete(key) { if (key) pendingStableCopies.delete(key); },
  });
  const PREBUILT_SPLIT_BUNDLES = {
    'meldex-core.js': { file: 'meldex-core.bundle.js', hash: '51930228ed9c', parts: { 'meldex-core.bundle.part01.js': '0e6568642e57', 'meldex-core.bundle.part02.js': 'f1c82cfe2bd9', 'meldex-core.bundle.part03.js': 'aa2991a5fec5', 'meldex-core.bundle.part04.js': '3804c2e12e46', 'meldex-core.bundle.part05.js': '0e2872aef121', 'meldex-core.bundle.part06.js': '8cf35cae5688' } },
    'gb-app.js': { file: 'gb-app.bundle.js', hash: 'c388f85c6c3d', parts: { 'gb-app.bundle.part01.js': 'b96a3a4fdd8d', 'gb-app.bundle.part02.js': '3268f9746292', 'gb-app.bundle.part03.js': 'f87915569fa7', 'gb-app.bundle.part04.js': 'e29008252b09', 'gb-app.bundle.part05.js': '62eb5ced5d40', 'gb-app.bundle.part06.js': 'e17744b63846', 'gb-app.bundle.part07.js': 'a0252cb0d89b', 'gb-app.bundle.part08.js': '0bac57dd7041' } },
    'gb-theme-manager.js': { file: 'gb-theme-manager.bundle.js', hash: 'c155d919ffa5', parts: { 'gb-theme-manager.bundle.part01.js': '9c027d3aed81', 'gb-theme-manager.bundle.part02.js': '61d54831e439', 'gb-theme-manager.bundle.part03.js': '6179dc2d75d8', 'gb-theme-manager.bundle.part04.js': 'b3dc0388db97' } },
    'gb-outliner.js': { file: 'gb-outliner.bundle.js', hash: 'd857b904e0ed', parts: { 'gb-outliner.bundle.part01.js': 'd5a1b800ae6f', 'gb-outliner.bundle.part02.js': '43fc117388b2', 'gb-outliner.bundle.part03.js': 'c16b22a48a9e', 'gb-outliner.bundle.part04.js': 'ef58e2dff7a4', 'gb-outliner.bundle.part05.js': '415e4e12c664', 'gb-outliner.bundle.part06.js': 'f4bbf150b4e0', 'gb-outliner.bundle.part07.js': '54ab3449b662', 'gb-outliner.bundle.part08.js': 'f6b841c7b80d', 'gb-outliner.bundle.part09.js': 'adfcdb798d38', 'gb-outliner.bundle.part10.js': '65784d3402b0' } },
    'gb-data-access-dropbox-fileops.js': { file: 'gb-data-access-dropbox-fileops.bundle.js', hash: 'c682eaf18e99', parts: { 'gb-data-access-dropbox-fileops.bundle.part01.js': 'b9b094d362e9', 'gb-data-access-dropbox-fileops.bundle.part02.js': '61223d451c30', 'gb-data-access-dropbox-fileops.bundle.part03.js': '09d37c010e35', 'gb-data-access-dropbox-fileops.bundle.part04.js': '7ad9be8b3bf6', 'gb-data-access-dropbox-fileops.bundle.part05.js': '784dc4043463', 'gb-data-access-dropbox-fileops.bundle.part06.js': '1f6aa0e50ce3', 'gb-data-access-dropbox-fileops.bundle.part07.js': '912a738bb8fe', 'gb-data-access-dropbox-fileops.bundle.part08.js': 'afa13f341be7', 'gb-data-access-dropbox-fileops.bundle.part09.js': '9e738ebff1d3', 'gb-data-access-dropbox-fileops.bundle.part10.js': 'd23072820cc0', 'gb-data-access-dropbox-fileops.bundle.part11.js': '0a9d63dd801f', 'gb-data-access-dropbox-fileops.bundle.part12.js': 'ba8f5c932acb', 'gb-data-access-dropbox-fileops.bundle.part13.js': 'e565b8471751', 'gb-data-access-dropbox-fileops.bundle.part14.js': '9010dfbdfb8b', 'gb-data-access-dropbox-fileops.bundle.part15.js': '6cc2d3dfb8e5' } },
    'gb-cloud-mobile-editbar.js': { file: 'gb-cloud-mobile-editbar.bundle.js', hash: '915ba8e0bba9', parts: { 'gb-cloud-mobile-editbar.bundle.part01.js': 'c3f38eb9d1b5', 'gb-cloud-mobile-editbar.bundle.part02.js': '980b062b37e9', 'gb-cloud-mobile-editbar.bundle.part03.js': 'c05469084491' } },
  };

  function _resolveChunkUrl(currentScript, chunkName) {
    const base = currentScript?.src || document.baseURI || window.location.href;
    return new URL(chunkName, base).toString();
  }

  function _withFingerprint(url, hash) {
    const devBust = _currentDevBust();
    if (!hash && !devBust) return url;
    const next = new URL(url, window.location.href);
    if (next.protocol === 'file:') return next.toString();
    if (hash) next.searchParams.set('v', hash);
    if (devBust) next.searchParams.set('devBust', devBust);
    return next.toString();
  }

  function _currentDevBust() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      return params.get('devBust') || '';
    } catch (_) {
      return '';
    }
  }

  function _sendChunkRequest(url) {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, false);
    try {
      xhr.send(null);
    } catch (e) {
      throw new Error(`split chunk load failed: ${url} (${e?.message || e})`);
    }
    return xhr;
  }

  function _loadChunkText(url) {
    let xhr = _sendChunkRequest(url);
    if (xhr.status === 304) {
      const cacheBust = (url.includes('?') ? '&' : '?') + '_meldex_split_bust=' + Date.now();
      xhr = _sendChunkRequest(url + cacheBust);
    }
    const fileProtocol = (() => {
      try { return new URL(url, window.location.href).protocol === 'file:'; }
      catch { return window.location.protocol === 'file:'; }
    })();
    if (xhr.status >= 200 && xhr.status < 300) return xhr.responseText || '';
    if (xhr.status === 0 && fileProtocol && xhr.responseText) return xhr.responseText;
    throw new Error(`split chunk load failed: ${url} (${xhr.status})`);
  }

  function _executeClassicScript(entryName, source) {
    const script = document.createElement('script');
    script.text = `${source}\n//# sourceURL=${entryName}`;
    const parent = document.head || document.documentElement || document.body;
    if (!parent) throw new Error(`split chunk exec failed: ${entryName} (no script parent)`);
    parent.appendChild(script);
    parent.removeChild(script);
  }

  function _loadPrebuiltBundle(entryName, currentScript) {
    const bundle = PREBUILT_SPLIT_BUNDLES[entryName];
    if (!bundle?.file) return '';
    // Source-level E2E can explicitly bypass generated bundles so changes can be
    // verified before the separately-authorized production build is performed.
    try {
      const params = new URLSearchParams(window.location.search || '');
      if (params.get('splitSource') === '1' || params.get('devBust') === 'split-source') return '';
    } catch (_) {}
    try {
      const url = _withFingerprint(_resolveChunkUrl(currentScript, bundle.file), bundle.hash);
      return _loadChunkText(url);
    } catch (error) {
      try { console.warn('[gb-split-loader] bundle fallback:', entryName, error); } catch {}
      return '';
    }
  }

  function _prebuiltChunkHash(chunkName) {
    for (const bundle of Object.values(PREBUILT_SPLIT_BUNDLES)) {
      if (bundle?.parts && Object.prototype.hasOwnProperty.call(bundle.parts, chunkName)) {
        return bundle.parts[chunkName] || '';
      }
    }
    return '';
  }

  function _extractNestedSplitChunks(entryName, source) {
    if (!source || !source.includes('__loadSplitScript')) return [];
    const escaped = entryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp("__loadSplitScript\\(\\s*['\"]" + escaped + "['\"]\\s*,\\s*\\[([\\s\\S]*?)\\]\\s*\\)");
    const match = source.match(pattern);
    if (!match) return [];
    const chunks = [];
    const chunkPattern = /['"]([^'"]+\.js)['"]/g;
    let chunkMatch;
    while ((chunkMatch = chunkPattern.exec(match[1]))) chunks.push(chunkMatch[1]);
    return chunks;
  }

  function _splitInlinePrefix(source) {
    const match = source.match(/__loadSplitScript\s*\(\s*['"][^'"]+\.js['"]\s*,\s*\[/);
    if (!match) return '';
    const lines = source.slice(0, match.index).split(/\r?\n/).filter(line => {
      const stripped = line.trim();
      if (!stripped) return false;
      if (stripped.includes('split loader stub')) return false;
      if (stripped.startsWith('if (typeof __loadSplitScript')) return false;
      return true;
    });
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  function _loadChunkSource(currentScript, chunkName, seen) {
    const key = chunkName;
    if (seen.has(key)) throw new Error(`split chunk cycle detected: ${chunkName}`);
    seen.add(key);
    const url = _withFingerprint(_resolveChunkUrl(currentScript, chunkName), _prebuiltChunkHash(chunkName));
    const source = _loadChunkText(url);
    const nested = _extractNestedSplitChunks(chunkName, source);
    if (!nested.length) return source;
    let expanded = _splitInlinePrefix(source);
    for (const nestedChunk of nested) {
      expanded += _loadChunkSource(currentScript, nestedChunk, seen);
      if (!expanded.endsWith('\n')) expanded += '\n';
    }
    return expanded;
  }

  global.__loadSplitScript = function __loadSplitScript(entryName, chunkNames) {
    if (!Array.isArray(chunkNames) || chunkNames.length === 0) return;
    const currentScript = document.currentScript;
    const bundleSource = _loadPrebuiltBundle(entryName, currentScript);
    if (bundleSource) {
      _executeClassicScript(entryName, bundleSource);
      return;
    }
    let source = '';
    for (const chunkName of chunkNames) {
      source += _loadChunkSource(currentScript, chunkName, new Set([entryName]));
      if (!source.endsWith('\n')) source += '\n';
    }
    _executeClassicScript(entryName, source);
  };
})(window);
