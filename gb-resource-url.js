(function () {
  function _runtime() {
    return window.MeldexRuntimeAdapter;
  }

  function _appendQuery(url, query) {
    if (!query || typeof query !== 'object') return url;
    Object.entries(query).forEach(([key, value]) => {
      if (value == null || value === '') return;
      url.searchParams.set(key, String(value));
    });
    return url;
  }

  function _apiUrl(path, query) {
    const runtime = _runtime();
    const base = runtime?.getApiBaseUrl?.() || '/api';
    const suffix = String(path || '').replace(/^\/+/, '');
    const baseText = String(base || '/api').replace(/\/+$/, '') + '/';
    const url = new URL(suffix, baseText.startsWith('http') ? baseText : window.location.origin + baseText);
    return _appendQuery(url, query).toString();
  }

  function _apiPath(path, query) {
    const url = new URL(_apiUrl(path, query));
    if (url.origin !== window.location.origin) return url.toString();
    return url.pathname + url.search + url.hash;
  }

  function _pagePath(fileName, query) {
    const runtime = _runtime();
    if (runtime) return runtime.resolveAppPath(fileName, query);
    const url = new URL(String(fileName || '').replace(/^\/+/, ''), window.location.origin + '/');
    return _appendQuery(url, query).pathname + url.search + url.hash;
  }

  function _rewritePath(fileName, parsed) {
    const next = new URL(_pagePath(fileName), window.location.origin);
    next.search = parsed.search;
    next.hash = parsed.hash;
    return next.pathname + next.search + next.hash;
  }

  function _appEntryPath(query) {
    return _pagePath('Meldex.html', query);
  }

  function _viewerPath(query) {
    return _pagePath('viewer.html', query);
  }

  function _pdfViewerPath(query) {
    return _pagePath('pdf-viewer.html', query);
  }

  function _slideshowPath(query) {
    return _pagePath('slideshow.html', query);
  }

  function _fileRawPath(path, query) {
    return _apiPath('/file-raw', { ...query, path });
  }

  function _fileUrlPath(path, query) {
    return _apiPath('/file', { ...query, path });
  }

  function _thumbnailPath(path, query) {
    return _apiPath('/thumbnail', { ...query, path });
  }

  function _teamAvatarPath(name, query) {
    return _apiPath('/team/avatar/' + encodeURIComponent(name || ''), query);
  }

  function _authAvatarPath(name, query) {
    return _apiPath('/auth/avatar/' + encodeURIComponent(name || ''), query);
  }

  function _fileRawPattern() {
    return new URL(_apiUrl('/file-raw'));
  }

  const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;

  function isFileRawUrl(url) {
    if (!url) return false;
    try {
      const parsed = new URL(String(url), document.baseURI || window.location.href);
      const expected = _fileRawPattern();
      // デスクトップ版は画像の指定を「http://localhost:8001/api/file-raw?...」の形で保存することがある。
      // この端末自身を指す宛先（localhost 等）は、ポートが違っても、Cloud版でもアプリ内のファイル指定として扱う。
      return (parsed.origin === expected.origin || LOOPBACK_HOST_RE.test(parsed.hostname))
        && /\/(?:api\/)?file-raw$/.test(parsed.pathname)
        && parsed.searchParams.has('path');
    } catch {
      return /\/(?:api\/)?file-raw\?/.test(String(url));
    }
  }

  function rewriteInternalUrl(url) {
    if (!url) return url;
    try {
      const parsed = new URL(String(url), document.baseURI || window.location.href);
      if (parsed.origin !== window.location.origin) return String(url);
      const pathname = String(parsed.pathname || '').toLowerCase();
      if (/\/viewer(?:\.html)?$/.test(pathname)) return _rewritePath('viewer.html', parsed);
      if (/\/pdf-viewer(?:\.html)?$/.test(pathname)) return _rewritePath('pdf-viewer.html', parsed);
      if (/\/slideshow(?:\.html)?$/.test(pathname)) return _rewritePath('slideshow.html', parsed);
      if (pathname === '/' || /\/(?:index|meldex)\.html$/.test(pathname)) return _rewritePath('Meldex.html', parsed);
      return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return String(url);
    }
  }

  // 「Googleで画像検索」へ渡してよい画像の場所だけを返す（ビューワー・ノート・フォルダパネル共通）。
  // 端末内の画像、このアプリ自身のURL、家庭内・社内ネットワークの場所は外へ渡さない。
  // 外（画像検索）へ場所を渡してよい画像か。端末内・アプリ内・社内網・Dropboxの一時リンク・認証つきURLは渡さない。
  function publicImageUrl(raw) {
    try {
      const url = new URL(String(raw || ''), location.href), host = url.hostname.toLowerCase().replace(/\.+$/, '');
      if (!['http:', 'https:'].includes(url.protocol) || url.origin === location.origin || url.username || url.password) return '';
      if (!host.includes('.') || /\.(?:localhost|local|lan|home|internal|localdomain)$/.test(host)
        || host.includes(':') || /^(?:0|10|127)\./.test(host) || /^169\.254\./.test(host)
        || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
        || /^192\.168\./.test(host) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
        || /^198\.(?:18|19)\./.test(host) || /^(?:22[4-9]|2[3-5]\d)\./.test(host)) return '';
      // 利用者本人のファイルへの一時的な直リンク（Dropbox）と、認証情報を含むURLは公開された画像ではない。
      if (/(?:^|\.)(?:dropbox\.com|dropboxusercontent\.com|dropboxapi\.com|db\.tt)$/.test(host)) return '';
      for (const name of url.searchParams.keys()) {
        if (/^(?:access[_-]?token|id[_-]?token|token|auth|authorization|sig|signature|key|api[_-]?key|rlkey|policy|key-pair-id|expires|se|sp|sv|sr|st|x-(?:amz|goog)-.+)$/i.test(name)) return '';
      }
      return url.href;
    } catch { return ''; }
  }

  // 公開された画像はその画像で検索し、それ以外は場所を渡さずに画像検索のページだけを開く。
  function imageSearchUrl(raw) {
    const url = publicImageUrl(raw);
    return url ? 'https://www.google.com/searchbyimage?image_url=' + encodeURIComponent(url) : 'https://images.google.com/';
  }

  window.MeldexResourceUrl = {
    api: _apiPath,
    apiUrl: _apiUrl,
    appEntry: _appEntryPath,
    viewer: _viewerPath,
    pdfViewer: _pdfViewerPath,
    slideshow: _slideshowPath,
    file: _fileUrlPath,
    fileRaw: _fileRawPath,
    fileDownload(path, query) {
      return _fileUrlPath(path, { ...query, download: 1 });
    },
    thumbnail: _thumbnailPath,
    teamAvatar: _teamAvatarPath,
    authAvatar: _authAvatarPath,
    isFileRawUrl,
    rewriteInternalUrl,
    publicImageUrl,
    imageSearchUrl,
  };
})();
