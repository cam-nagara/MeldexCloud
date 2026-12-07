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
    'gb-app.js': { file: 'gb-app.bundle.js', hash: '17d78c2d661b', parts: { 'gb-app.bundle.part01.js': '142d54d14fb0', 'gb-app.bundle.part02.js': '8184e9a40749', 'gb-app.bundle.part03.js': '8cf005a1b5a1', 'gb-app.bundle.part04.js': 'c5afd680de88', 'gb-app.bundle.part05.js': 'bc0f7dff6646', 'gb-app.bundle.part06.js': 'dfe91436f95a', 'gb-app.bundle.part07.js': '43833a5a3566', 'gb-app.bundle.part08.js': '0f5ad3cffe08' } },
    'gb-theme-manager.js': { file: 'gb-theme-manager.bundle.js', hash: 'a0a8fb275a88', parts: { 'gb-theme-manager.bundle.part01.js': '7035c2a02c41', 'gb-theme-manager.bundle.part02.js': '3357f0e96dcc', 'gb-theme-manager.bundle.part03.js': '3f074afe6e2e', 'gb-theme-manager.bundle.part04.js': 'd874dce9e080' } },
    'gb-outliner.js': { file: 'gb-outliner.bundle.js', hash: '01f8acbc0102', parts: { 'gb-outliner.bundle.part01.js': '7b79a780e2e3', 'gb-outliner.bundle.part02.js': '6a071839e7d2', 'gb-outliner.bundle.part03.js': 'efbebb2b34e2', 'gb-outliner.bundle.part04.js': '3004a0522c1f', 'gb-outliner.bundle.part05.js': 'ac5ad87e0953', 'gb-outliner.bundle.part06.js': '891692d376b7', 'gb-outliner.bundle.part07.js': 'f7c9a5b77c1a', 'gb-outliner.bundle.part08.js': 'eb04329dd164', 'gb-outliner.bundle.part09.js': '84724d4413d1', 'gb-outliner.bundle.part10.js': '11902007e001' } },
    'gb-data-access-dropbox-fileops.js': { file: 'gb-data-access-dropbox-fileops.bundle.js', hash: '00db2c41fcff', parts: { 'gb-data-access-dropbox-fileops.bundle.part01.js': '3793c7590d99', 'gb-data-access-dropbox-fileops.bundle.part02.js': 'f035ec4b875c', 'gb-data-access-dropbox-fileops.bundle.part03.js': '381e31964ba6', 'gb-data-access-dropbox-fileops.bundle.part04.js': 'd6ac846ce4fa', 'gb-data-access-dropbox-fileops.bundle.part05.js': '2734f978b53c', 'gb-data-access-dropbox-fileops.bundle.part06.js': '1ea5401ea615', 'gb-data-access-dropbox-fileops.bundle.part07.js': '4abdc303673a', 'gb-data-access-dropbox-fileops.bundle.part08.js': 'aecb7ec19537', 'gb-data-access-dropbox-fileops.bundle.part09.js': 'ffc89ee8498b', 'gb-data-access-dropbox-fileops.bundle.part10.js': '66c37d0fae37', 'gb-data-access-dropbox-fileops.bundle.part11.js': '3842a48b6fc2', 'gb-data-access-dropbox-fileops.bundle.part12.js': '51dcd61f1253', 'gb-data-access-dropbox-fileops.bundle.part13.js': '7b439df6f1b5' } },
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
