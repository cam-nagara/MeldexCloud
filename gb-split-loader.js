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
    'meldex-core.js': { file: 'meldex-core.bundle.js', hash: '1626844c81e8', parts: { 'meldex-core.bundle.part01.js': '8be53b9bbccb', 'meldex-core.bundle.part02.js': 'ffa2b365b923', 'meldex-core.bundle.part03.js': 'b3885fe14bdb', 'meldex-core.bundle.part04.js': '9a6f571d96f3', 'meldex-core.bundle.part05.js': '78f5771c4ca6', 'meldex-core.bundle.part06.js': '43639f649e1f' } },
    'gb-app.js': { file: 'gb-app.bundle.js', hash: 'fd99ef77aab2', parts: { 'gb-app.bundle.part01.js': '142d54d14fb0', 'gb-app.bundle.part02.js': '8184e9a40749', 'gb-app.bundle.part03.js': '8cf005a1b5a1', 'gb-app.bundle.part04.js': 'c5afd680de88', 'gb-app.bundle.part05.js': 'c58466d9226e', 'gb-app.bundle.part06.js': 'd5fab3c09350', 'gb-app.bundle.part07.js': '5204ff6c2c7f', 'gb-app.bundle.part08.js': 'dcc768354229' } },
    'gb-theme-manager.js': { file: 'gb-theme-manager.bundle.js', hash: 'b2e630b96847', parts: { 'gb-theme-manager.bundle.part01.js': '7035c2a02c41', 'gb-theme-manager.bundle.part02.js': '3357f0e96dcc', 'gb-theme-manager.bundle.part03.js': '3f074afe6e2e', 'gb-theme-manager.bundle.part04.js': '7532c7da3e40' } },
    'gb-outliner.js': { file: 'gb-outliner.bundle.js', hash: '084705d74388', parts: { 'gb-outliner.bundle.part01.js': '57f180c97444', 'gb-outliner.bundle.part02.js': '6a071839e7d2', 'gb-outliner.bundle.part03.js': 'efbebb2b34e2', 'gb-outliner.bundle.part04.js': '3004a0522c1f', 'gb-outliner.bundle.part05.js': 'ac5ad87e0953', 'gb-outliner.bundle.part06.js': '891692d376b7', 'gb-outliner.bundle.part07.js': '375629fdfbc6', 'gb-outliner.bundle.part08.js': 'ecc514763257', 'gb-outliner.bundle.part09.js': '5fde8df1d7f7', 'gb-outliner.bundle.part10.js': '651ecaf3247f' } },
    'gb-data-access-dropbox-fileops.js': { file: 'gb-data-access-dropbox-fileops.bundle.js', hash: 'e2f3c4e543f6', parts: { 'gb-data-access-dropbox-fileops.bundle.part01.js': 'c34e1189c7d6', 'gb-data-access-dropbox-fileops.bundle.part02.js': '5d1f8b835f36', 'gb-data-access-dropbox-fileops.bundle.part03.js': '840d509eca63', 'gb-data-access-dropbox-fileops.bundle.part04.js': 'e5448bfd12a5', 'gb-data-access-dropbox-fileops.bundle.part05.js': '1b69c8ee0d5a', 'gb-data-access-dropbox-fileops.bundle.part06.js': '92fa484a08f8', 'gb-data-access-dropbox-fileops.bundle.part07.js': '0e336ac22a4b', 'gb-data-access-dropbox-fileops.bundle.part08.js': 'e0d70c6e4ca0', 'gb-data-access-dropbox-fileops.bundle.part09.js': '6b7550f9baf3', 'gb-data-access-dropbox-fileops.bundle.part10.js': 'd58c948e8932', 'gb-data-access-dropbox-fileops.bundle.part11.js': '8f7c7f681dc1', 'gb-data-access-dropbox-fileops.bundle.part12.js': '7b4c8c30f28b', 'gb-data-access-dropbox-fileops.bundle.part13.js': 'edcb501d9729' } },
    'gb-cloud-mobile-editbar.js': { file: 'gb-cloud-mobile-editbar.bundle.js', hash: 'cdc9482f47ea', parts: { 'gb-cloud-mobile-editbar.bundle.part01.js': '72fccde3f468', 'gb-cloud-mobile-editbar.bundle.part02.js': 'a3df6054dfba', 'gb-cloud-mobile-editbar.bundle.part03.js': 'cc936b3e154c' } },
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
