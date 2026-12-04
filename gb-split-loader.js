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
    'meldex-core.js': { file: 'meldex-core.bundle.js', hash: '30bc325f6d0a', parts: { 'meldex-core.bundle.part01.js': '8be53b9bbccb', 'meldex-core.bundle.part02.js': 'c62cd95bd500', 'meldex-core.bundle.part03.js': '9213a1553dc4', 'meldex-core.bundle.part04.js': '74f9cc03f716', 'meldex-core.bundle.part05.js': '837911e37781', 'meldex-core.bundle.part06.js': '2614741248b0' } },
    'gb-app.js': { file: 'gb-app.bundle.js', hash: '87b7d7238e46', parts: { 'gb-app.bundle.part01.js': '142d54d14fb0', 'gb-app.bundle.part02.js': '8184e9a40749', 'gb-app.bundle.part03.js': '8cf005a1b5a1', 'gb-app.bundle.part04.js': '4a39cc580fd4', 'gb-app.bundle.part05.js': 'eb4559aae66d', 'gb-app.bundle.part06.js': 'b33959650e29', 'gb-app.bundle.part07.js': '99bda0f123da', 'gb-app.bundle.part08.js': '61043c81f0bb' } },
    'gb-theme-manager.js': { file: 'gb-theme-manager.bundle.js', hash: 'f4198275db7b', parts: { 'gb-theme-manager.bundle.part01.js': '7035c2a02c41', 'gb-theme-manager.bundle.part02.js': 'd149cbe8b78d', 'gb-theme-manager.bundle.part03.js': '26694ab11826', 'gb-theme-manager.bundle.part04.js': '7c4746716d40' } },
    'gb-outliner.js': { file: 'gb-outliner.bundle.js', hash: 'f2cd6b578f2b', parts: { 'gb-outliner.bundle.part01.js': '9f0d84688e03', 'gb-outliner.bundle.part02.js': '5d2712f419d3', 'gb-outliner.bundle.part03.js': '0a3ffd0fc1b2', 'gb-outliner.bundle.part04.js': 'a672312748f5', 'gb-outliner.bundle.part05.js': '67cddd4bb349', 'gb-outliner.bundle.part06.js': '75e6aeabe9a6', 'gb-outliner.bundle.part07.js': '06f8701bdb70', 'gb-outliner.bundle.part08.js': 'cde0875362bd', 'gb-outliner.bundle.part09.js': '537ea912a9a4', 'gb-outliner.bundle.part10.js': '9e14d8d4e712' } },
    'gb-data-access-dropbox-fileops.js': { file: 'gb-data-access-dropbox-fileops.bundle.js', hash: 'af31190c35cf', parts: { 'gb-data-access-dropbox-fileops.bundle.part01.js': '9ded0d99aac4', 'gb-data-access-dropbox-fileops.bundle.part02.js': '4b879074c9e2', 'gb-data-access-dropbox-fileops.bundle.part03.js': '6df7af6a339e', 'gb-data-access-dropbox-fileops.bundle.part04.js': 'a0cdab1ff7cb', 'gb-data-access-dropbox-fileops.bundle.part05.js': '5f6614307b60', 'gb-data-access-dropbox-fileops.bundle.part06.js': 'd95e51d05402', 'gb-data-access-dropbox-fileops.bundle.part07.js': '9d2028e18e38', 'gb-data-access-dropbox-fileops.bundle.part08.js': '7fad5ee8d3a6', 'gb-data-access-dropbox-fileops.bundle.part09.js': '814b04fb9fc9', 'gb-data-access-dropbox-fileops.bundle.part10.js': '603f11ef523a', 'gb-data-access-dropbox-fileops.bundle.part11.js': '3ac9ab4753db', 'gb-data-access-dropbox-fileops.bundle.part12.js': '0b875b577130' } },
    'gb-cloud-mobile-editbar.js': { file: 'gb-cloud-mobile-editbar.bundle.js', hash: 'be99d2cdc826', parts: { 'gb-cloud-mobile-editbar.bundle.part01.js': '0af62d961074', 'gb-cloud-mobile-editbar.bundle.part02.js': 'bec6da5cb2ef', 'gb-cloud-mobile-editbar.bundle.part03.js': '3ec4cebd20a2' } },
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
