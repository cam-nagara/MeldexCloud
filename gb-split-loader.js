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
    'meldex-core.js': { file: 'meldex-core.bundle.js', hash: 'cd7fcd558fab', parts: { 'meldex-core.bundle.part01.js': 'b5e9308e8ef0', 'meldex-core.bundle.part02.js': '540d0c692f69', 'meldex-core.bundle.part03.js': '12fb4a0b8b7a', 'meldex-core.bundle.part04.js': '6fc2270ae277', 'meldex-core.bundle.part05.js': '5496e4591447', 'meldex-core.bundle.part06.js': 'c15c816348d2' } },
    'gb-app.js': { file: 'gb-app.bundle.js', hash: '454fd5a2b75d', parts: { 'gb-app.bundle.part01.js': 'f90ee6084ae3', 'gb-app.bundle.part02.js': '17d0b70d8e3f', 'gb-app.bundle.part03.js': '8e7b18cb075d', 'gb-app.bundle.part04.js': 'd73956cb49a9', 'gb-app.bundle.part05.js': 'ccc578ecc8bb', 'gb-app.bundle.part06.js': 'a159e38804f0', 'gb-app.bundle.part07.js': '878fa7b0b22d', 'gb-app.bundle.part08.js': 'c754c71c3eb6' } },
    'gb-theme-manager.js': { file: 'gb-theme-manager.bundle.js', hash: 'f4198275db7b', parts: { 'gb-theme-manager.bundle.part01.js': '7035c2a02c41', 'gb-theme-manager.bundle.part02.js': 'd149cbe8b78d', 'gb-theme-manager.bundle.part03.js': '26694ab11826', 'gb-theme-manager.bundle.part04.js': '7c4746716d40' } },
    'gb-outliner.js': { file: 'gb-outliner.bundle.js', hash: '5bafe837d3ee', parts: { 'gb-outliner.bundle.part01.js': '18fd5c1e9d54', 'gb-outliner.bundle.part02.js': 'c79410b1e436', 'gb-outliner.bundle.part03.js': 'd08eba80812a', 'gb-outliner.bundle.part04.js': '481ca2870d83', 'gb-outliner.bundle.part05.js': '6fe8436aeb45', 'gb-outliner.bundle.part06.js': '55844a995ac1', 'gb-outliner.bundle.part07.js': 'b6adcac94b39', 'gb-outliner.bundle.part08.js': '55ad5cef88d0', 'gb-outliner.bundle.part09.js': '1b9c225d8a1b' } },
    'gb-data-access-dropbox-fileops.js': { file: 'gb-data-access-dropbox-fileops.bundle.js', hash: 'f50a3c0015ce', parts: { 'gb-data-access-dropbox-fileops.bundle.part01.js': 'da568a657592', 'gb-data-access-dropbox-fileops.bundle.part02.js': 'ae8d1a879144', 'gb-data-access-dropbox-fileops.bundle.part03.js': '590c85fc0d8d', 'gb-data-access-dropbox-fileops.bundle.part04.js': 'b5ab165b3b59', 'gb-data-access-dropbox-fileops.bundle.part05.js': '6378d922e9b2', 'gb-data-access-dropbox-fileops.bundle.part06.js': '7af553cce13e', 'gb-data-access-dropbox-fileops.bundle.part07.js': '788b93f5b620' } },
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
