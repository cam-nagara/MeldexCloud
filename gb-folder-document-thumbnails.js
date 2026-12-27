/* Read-only previews for Meldex documents in the folder panel. */
(function () {
  'use strict';

  const types = new Set(['page', 'entity', 'database', 'pivot', 'board', 'calendar',
    'scriptnote', 'scenario', 'form-app', 'map', 'chat', 'timer', 'csv']);
  const maxBytes = 8 * 1024 * 1024;
  let queue;
  // 見本の取得結果を覚えておく。移動・貼り付けのたびにパネルを描き直しても、変わっていないカードを
  // Dropboxから取り直さない（以前は描き直すたびに全カードの見本を読み直し、移動を続けるほど通信が
  // 積み上がっていた: 2026-12-05 利用者の報告）。書き込み・移動・外部変更の通知で該当カードだけ捨てる。
  const sourceCache = new Map();
  const sourceInflight = new Map();
  const CACHE_LIMIT = 400;
  const CACHE_MAX_CHARS = 256 * 1024;
  // 版の手掛かり（更新日時・大きさ）が無いもの（シートのフォルダ等）は、外部の変更に備えて一定時間で取り直す。
  const UNVERSIONED_TTL_MS = 10 * 60 * 1000;
  const THUMB_DB_NAME = 'meldex-doc-thumb-cache-v1';
  const THUMB_STORE_NAME = 'thumbs';
  const THUMB_IDB_LIMIT = 2000;
  let thumbDbPromise = null;

  function openThumbDb() {
    if (!globalThis.indexedDB) return Promise.resolve(null);
    if (thumbDbPromise) return thumbDbPromise;
    const pending = new Promise(resolve => {
      try {
        const req = globalThis.indexedDB.open(THUMB_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(THUMB_STORE_NAME)) {
            const store = db.createObjectStore(THUMB_STORE_NAME, { keyPath: 'key' });
            store.createIndex('touched', 'touched', { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          const reset = () => { if (thumbDbPromise === pending) thumbDbPromise = null; };
          db.onversionchange = () => { reset(); try { db.close(); } catch {} };
          db.onclose = reset;
          resolve(db);
        };
        req.onerror = () => { if (thumbDbPromise === pending) thumbDbPromise = null; resolve(null); };
      } catch {
        resolve(null);
      }
    });
    thumbDbPromise = pending;
    return pending;
  }

  async function readThumbIdb(persistentKey) {
    if (!persistentKey || !globalThis.indexedDB) return null;
    const db = await openThumbDb();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(THUMB_STORE_NAME, 'readonly');
        const req = tx.objectStore(THUMB_STORE_NAME).get(persistentKey);
        req.onsuccess = () => resolve(req.result?.source || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function writeThumbIdb(persistentKey, source) {
    if (!persistentKey || !source || !globalThis.indexedDB) return;
    const raw = typeof source?.content === 'string' ? source.content : '';
    if (raw.length > CACHE_MAX_CHARS) return;
    const db = await openThumbDb();
    if (!db) return;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(THUMB_STORE_NAME, 'readwrite');
        const store = tx.objectStore(THUMB_STORE_NAME);
        store.put({ key: persistentKey, source, touched: Date.now() });
        const countReq = store.count();
        countReq.onsuccess = () => {
          let excess = countReq.result - THUMB_IDB_LIMIT;
          if (excess <= 0) return;
          const cursorReq = store.index('touched').openKeyCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor || excess <= 0) return;
            store.delete(cursor.primaryKey);
            excess -= 1;
            cursor.continue();
          };
        };
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error);
      });
    } catch {}
  }

  async function removeThumbs(keys) {
    if (!keys.size || !globalThis.indexedDB) return;
    const db = await openThumbDb();
    if (!db) return;
    try {
      const store = db.transaction(THUMB_STORE_NAME, 'readwrite').objectStore(THUMB_STORE_NAME);
      for (const key of keys) store.delete(key);
    } catch { /* 永続キャッシュを使えない場合もメモリ側は破棄する。 */ }
  }

  async function clearThumbIdb() {
    if (!globalThis.indexedDB) return;
    const db = await openThumbDb();
    if (!db) return;
    try {
      await new Promise(resolve => {
        const tx = db.transaction(THUMB_STORE_NAME, 'readwrite');
        tx.objectStore(THUMB_STORE_NAME).clear();
        tx.oncomplete = tx.onabort = tx.onerror = () => resolve();
      });
    } catch {}
  }

  function documentType(item) {
    if (/\.(?:mel-timer|timer\.json)$/i.test(item?.path || '')) return 'timer';
    return item?.type;
  }

  function supports(item) {
    return types.has(documentType(item)) && !!item.path && !item.archive_path && !item.external_reference
      && item.dropbox_sync_status !== 'online';
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // 見本に生の内部記法（埋め込み画像のURL、<!-- meldex-... --> の注記、[!noto:...] のアイコン指定等）を出さない。
  function plainText(value) {
    return String(value)
      .replace(/<!--\s*meldex-llm-context:start[\s\S]*?(?:meldex-llm-context:end\s*-->|$)/gi, ' ')
      .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
      .replace(/!\[\[[^\]]*\]\]/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2')
      .replace(/\[\[([^\]]*)\]\]/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[![^\]]*\][+-]?/g, ' ')
      .replace(/\[(?:img|image|video|file)\]\s*\S*/gi, ' ')
      .replace(/https?:\/\/\S+|\/api\/\S+/g, ' ')
      .replace(/<\/?[a-z][^>]*>/gi, ' ');
  }

  function excerpt(value) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return plainText(value).trim().replace(/\s+/g, ' ').slice(0, 100);
    }
    if (Array.isArray(value)) return value.slice(0, 4).map(excerpt).filter(Boolean).join('、');
    if (value && typeof value === 'object' && 'value' in value) return excerpt(value.value);
    return '';
  }

  function entries(value) {
    return Array.isArray(value) ? value : Object.values(value || {});
  }

  function bodyLines(raw) {
    const body = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').slice(0, 12000);
    // 複数行にわたる注記（AIへの文脈など）は行に分ける前に除く。
    return body.replace(/<!--[\s\S]*?(?:-->|$)/g, '\n').split(/\r?\n/).map(line => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/, ''))
      .map(excerpt).filter(Boolean).slice(0, 6);
  }

  function jsonDocument(raw) {
    raw = raw.trimStart();
    if (!raw.startsWith('{')) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  function tableRows(doc) {
    const rows = entries(doc.rows || doc.entities || doc.records);
    const columns = Array.isArray(doc.columns) ? doc.columns.map(column =>
      typeof column === 'string' ? [column, column] :
        [column.id || column.name || column.key, column.label || column.name || column.id])
      : Object.keys(doc.property_types || {}).map(key => [key, key]);
    if (columns.length) return [columns.map(([, label]) => label), ...rows.slice(0, 5).map(row => {
      const values = row?.properties || row?.values || row?.cells || row;
      return columns.map(([key], index) => Array.isArray(values) ? values[index] : values?.[key]);
    })];
    return rows.slice(0, 6).map(row => Array.isArray(row) ? row :
      [row?.title || row?.name || row?.label, ...Object.values(row?.properties || row?.values || {})]);
  }

  function appendTable(host, rows) {
    const table = element('table', 'fv-document-table');
    rows.slice(0, 6).forEach(row => {
      const tr = table.insertRow();
      row.slice(0, 3).forEach(value => { tr.insertCell().textContent = excerpt(value); });
    });
    if (table.rows.length) host.append(table);
  }

  function appendLines(host, lines, className) {
    lines.slice(0, 6).forEach(line => {
      const text = excerpt(line);
      if (text) host.append(element('div', className, text));
    });
  }

  function boardLines(raw, doc) {
    const nodes = doc ? entries(doc.nodes) : (typeof bdParseMd === 'function' ? bdParseMd(raw).nodes : []);
    const lines = nodes.slice(0, 6).map(node => node.title || node.label || node.text || node.content || node.body).filter(Boolean);
    return lines.length ? lines : bodyLines(raw);
  }

  function appendMap(host, doc) {
    const features = entries(doc.features).slice(0, 40);
    const paths = features.map(feature => {
      const source = feature.points || feature.geometry?.coordinates || [feature.point || feature.position];
      const points = (Array.isArray(source?.[0]?.[0]) ? source[0] : source).slice(0, 160)
        .filter(point => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]));
      return { points, closed: /polygon|area|region/i.test(feature.kind || feature.type || feature.geometry?.type || '') };
    }).filter(path => path.points.length);
    if (!paths.length) {
      appendLines(host, features.map(feature => feature.name || feature.label), 'fv-document-line');
      return;
    }
    const points = paths.flatMap(path => path.points);
    const xs = points.map(point => point[0]), ys = points.map(point => point[1]);
    const minX = Math.min(...xs), minY = Math.min(...ys);
    const spanX = Math.max(Math.max(...xs) - minX, 1), spanY = Math.max(Math.max(...ys) - minY, 1);
    const scale = Math.min(194 / spanX, 118 / spanY);
    const canvas = element('canvas', 'fv-document-map');
    canvas.width = 220;
    canvas.height = 144;
    const ctx = canvas.getContext('2d');
    const world = doc.coordinate_system === 'world';
    for (const path of paths) {
      ctx.beginPath();
      path.points.forEach(([x, y], index) => {
        const px = 110 + (x - minX - spanX / 2) * scale;
        const py = 72 + (y - minY - spanY / 2) * scale * (world ? -1 : 1);
        if (path.points.length === 1) ctx.arc(px, py, 4, 0, Math.PI * 2);
        else if (index === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      if (path.closed) ctx.closePath();
      ctx.fillStyle = path.points.length === 1 ? '#a64c30' : '#a7c6a5';
      ctx.strokeStyle = '#466b63';
      ctx.lineWidth = 2;
      if (path.closed || path.points.length === 1) ctx.fill();
      ctx.stroke();
    }
    host.append(canvas);
  }

  function fill(host, item, raw, source, doc) {
    switch (documentType(item)) {
      case 'database':
      case 'pivot':
        appendTable(host, source?.items ? [['トピック'], ...source.items.map(row => [row.name])] : tableRows(doc || source || {}));
        break;
      case 'csv':
        if (typeof parseCsv === 'function') appendTable(host, parseCsv(raw.slice(0, 24000)));
        break;
      case 'map':
        if (doc) appendMap(host, doc);
        break;
      case 'board':
        appendLines(host, boardLines(raw, doc), 'fv-document-board-card');
        break;
      case 'calendar':
        appendLines(host, entries(source?.events || doc?.events || source).slice(0, 6).map(event =>
          [excerpt(event.start_date || event.date || event.start).slice(0, 10), event.title || event.name || event.summary]
            .map(excerpt).filter(Boolean).join('  ')), 'fv-document-event');
        break;
      case 'form-app':
        appendLines(host, entries(doc?.fields || doc?.questions || doc?.form?.fields || doc?.layout?.cells).slice(0, 6)
          .map(field => typeof field === 'string' ? field : field.label || field.title || field.name || field.question || field.prop), 'fv-document-field');
        break;
      case 'scriptnote':
      case 'scenario':
        appendLines(host, doc ? entries(doc.rows || doc.scenes).slice(0, 6).map(row =>
          [row.character || row.speaker || row.role, row.text || row.content || row.title]
            .map(excerpt).filter(Boolean).join('  ')) : bodyLines(raw), 'fv-document-script-line');
        break;
      case 'chat':
        appendLines(host, doc ? entries(doc.messages).slice(-6).map(message => message.text || message.content)
          : bodyLines(raw), 'fv-document-message');
        break;
      case 'timer':
        appendLines(host, entries(doc?.timers || doc?.presets || [doc]).filter(Boolean).slice(0, 6)
          .map(timer => [timer.title || timer.name, timer.timer?.totalSeconds != null
            ? timer.timer.totalSeconds + ' 秒' : timer.durationSec || timer.duration || timer.seconds]
            .map(excerpt).filter(Boolean).join('  ')), 'fv-document-event');
        break;
      default:
        appendLines(host, bodyLines(raw), 'fv-document-line');
    }
  }

  function applyDocumentStyle(host, item, doc, source, raw) {
    const type = documentType(item);
    const panels = {
      page: ['page-content', '--page-text-bg', '--page-text-fg'],
      entity: ['page-content', '--page-text-bg', '--page-text-fg'],
      board: ['bd-canvas', '--bd-bg', '--bd-node-fg'],
      database: ['db-view-container', '--db-row-bg', '--db-row-fg'],
      pivot: ['db-view-container', '--db-row-bg', '--db-row-fg'],
      scriptnote: ['scriptnote', '--sn2-page-bg', '--sn2-page-fg'],
      scenario: ['scriptnote', '--sn2-page-bg', '--sn2-page-fg'],
      calendar: ['calendar', '--cal-bg', '--cal-fg'],
    };
    const style = doc?.style || source?.style || doc?.theme || source?.theme
      || (typeof _parseFileStyleFromFrontmatter === 'function' && _parseFileStyleFromFrontmatter(source.frontmatter || raw));
    if (!style || typeof style !== 'object' || typeof _expandFileStyleVars !== 'function') return;
    const [panel, bg, fg] = panels[type] || [type, '--content-bg', '--fg'];
    const vars = _expandFileStyleVars(style, panel);
    const background = style[bg] || vars[bg] || vars['--content-bg'] || vars['--bg'];
    const foreground = style[fg] || vars[fg] || vars['--fg'];
    if (!background && !foreground) return;
    for (const [key, value] of Object.entries(vars)) host.style.setProperty(key, value);
    if (background) host.style.setProperty('--fv-document-bg', background);
    if (foreground) host.style.setProperty('--fv-document-fg', foreground);
    host.style.setProperty('--fv-document-card-bg', vars['--bg2'] || 'color-mix(in srgb, var(--fv-document-bg, #f7f6f0) 88%, currentColor)');
    host.style.setProperty('--fv-document-border', vars['--border'] || 'currentColor');
    host.style.setProperty('--fv-document-accent', vars['--accent'] || 'currentColor');
  }

  async function read(item) {
    const path = encodeURIComponent(item.path);
    const opts = { silentError: true, background: true };
    if (item.type === 'calendar' && !/\.json$/i.test(item.path)) {
      return apiFetch('/calendar-db/events?path=' + path, opts);
    }
    if (['database', 'pivot'].includes(item.type) && !/\.mel-sheet$/i.test(item.path)) {
      const isCloud = window.MeldexRuntimeAdapter?.isDropboxMode?.() === true;
      const [rows, metadata] = await Promise.all([
        isCloud ? null : apiFetch('/browse-page?path=' + path + '&limit=5&at=0', opts).catch(() => null),
        apiFetch('/db-metadata?path=' + path, opts).catch(() => null),
      ]);
      return rows || metadata ? { ...rows, ...metadata } : null;
    }
    if (['database', 'pivot'].includes(item.type) && /\.mel-sheet$/i.test(item.path)
        && !window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) {
      const metadata = await apiFetch('/db-metadata?path=' + path + '&thumbnail=true', opts);
      if (!metadata?.legacySheetJson || Number(item.size) > maxBytes) return metadata;
      // 旧JSONだけを通常のファイル読取経路で開く。変換済みシートは読み取り専用のまま。
      return apiFetch('/file?path=' + path, opts);
    }
    const excerptQuery = ['page', 'entity', 'chat'].includes(item.type) ? '&preview_chars=12000' : '';
    if (!excerptQuery && Number(item.size) > maxBytes) return null;
    return apiFetch('/file?path=' + path + excerptQuery, opts);
  }

  function pathKey(value) {
    return String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
  }

  // 保存先の相対パスと絶対パスが混ざるため、片方がもう片方の末尾に当たる時も同じ場所とみなす。
  function samePath(a, b) {
    return a === b || (!!a && !!b && (a.endsWith('/' + b) || b.endsWith('/' + a)));
  }

  function insidePath(child, parent) {
    if (!child || !parent || child === parent) return false;
    if (child.startsWith(parent + '/') || child.includes('/' + parent + '/')) return true;
    // 中身が相対パス・入れ物が絶対パスの組み合わせ
    for (let index = child.indexOf('/'); index > 0; index = child.indexOf('/', index + 1)) {
      if (parent.endsWith('/' + child.slice(0, index))) return true;
    }
    return false;
  }

  function directParent(path) {
    return path && path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  }

  function isFolderBackedItem(type, path) {
    if (type === 'calendar' && !/\.json$/i.test(path)) return true;
    if ((type === 'database' || type === 'pivot') && !/\.mel-sheet$/i.test(path)) return true;
    return false;
  }

  function cacheKey(item) {
    const revToken = String(item?.revision || item?.rev || item?.etag || '');
    const hasModSize = item?.modified != null && item?.modified !== '' && item?.size != null && item?.size !== '';
    const versioned = !!revToken || hasModSize;
    const providerId = String(item?.provider_id || item?.providerId || '');
    const type = documentType(item);
    const pKey = pathKey(item?.path);
    const key = JSON.stringify([pKey, type, providerId,
      revToken, hasModSize ? String(item.modified) : '', hasModSize ? String(item.size) : '']);
    // 以前、旧JSONにも変換済み用の空の見本を保存していた。シートだけキーを更新する。
    const sheet = (type === 'database' || type === 'pivot') && /\.mel-sheet$/i.test(pKey);
    const persistentKey = versioned ? JSON.stringify([
      sheet ? type + ':sheet-v2' : type,
      providerId || pKey,
      revToken || `${item.modified}|${item.size}`,
    ]) : '';
    return { key, versioned, persistentKey };
  }

  function cachedSource(item) {
    const { key, versioned, persistentKey } = cacheKey(item);
    const hit = sourceCache.get(key);
    if (!hit) return { key, versioned, persistentKey, hit: null };
    if (!versioned && Date.now() - hit.at > UNVERSIONED_TTL_MS) {
      sourceCache.delete(key);
      return { key, versioned, persistentKey, hit: null };
    }
    return { key, versioned, persistentKey, hit };
  }

  function compactSourceForCache(item, source) {
    if (!source) return null;
    const raw = typeof source?.content === 'string' ? source.content : '';
    if (raw.length <= CACHE_MAX_CHARS) return source;
    const type = typeof item === 'object' ? documentType(item) : '';
    const doc = jsonDocument(raw);
    if (type === 'map' && doc) {
      const features = entries(doc.features).slice(0, 40).map(feature => {
        const coords = feature.points || feature.geometry?.coordinates || [feature.point || feature.position];
        const points = (Array.isArray(coords?.[0]?.[0]) ? coords[0] : coords || []).slice(0, 160)
          .filter(point => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]));
        return {
          name: feature.name || feature.label || '',
          kind: feature.kind || feature.type || feature.geometry?.type || '',
          points,
        };
      });
      const compactContent = JSON.stringify({
        coordinate_system: doc.coordinate_system,
        style: doc.style,
        theme: doc.theme,
        features,
      });
      if (compactContent.length <= CACHE_MAX_CHARS) return { ...source, content: compactContent };
    }
    if (type === 'board') {
      const compactContent = JSON.stringify({
        style: doc?.style,
        theme: doc?.theme,
        nodes: boardLines(raw, doc).map(title => ({ title })),
      });
      if (compactContent.length <= CACHE_MAX_CHARS) return { ...source, content: compactContent };
    }
    return { ...source, content: raw.slice(0, CACHE_MAX_CHARS) };
  }

  function remember(key, item, source, persistentKey) {
    const cacheable = compactSourceForCache(item, source);
    const raw = typeof cacheable?.content === 'string' ? cacheable.content : '';
    if (!cacheable || raw.length > CACHE_MAX_CHARS) return null;
    const pKey = pathKey(item?.path ?? item);
    const type = typeof item === 'object' ? documentType(item) : '';
    sourceCache.delete(key);
    sourceCache.set(key, {
      path: pKey, persistentKey,
      folderBacked: isFolderBackedItem(type, item?.path || pKey),
      source: cacheable,
      at: Date.now(),
    });
    while (sourceCache.size > CACHE_LIMIT) sourceCache.delete(sourceCache.keys().next().value);
    return cacheable;
  }

  let clearGeneration = 0;
  let invalidationSeq = 0;
  const invalidationLog = [];

  function entryMatchesInvalidation(entryPath, folderBacked, changedPaths, renamedPaths) {
    for (const p of changedPaths) {
      if (samePath(entryPath, p)) return true;
      if (folderBacked && samePath(entryPath, directParent(p))) return true;
    }
    for (const r of renamedPaths) {
      if (samePath(entryPath, r) || insidePath(entryPath, r)) return true;
    }
    return false;
  }

  // 書き込み・移動・外部変更のあった場所に関係するカードの見本だけを捨てる。
  // 親フォルダ名で同フォルダ内の無関係なカード（ボード・マップ等）を巻き添え消去しない。
  function invalidate(paths, renamed) {
    const changed = (Array.isArray(paths) ? paths : [paths]).map(pathKey).filter(Boolean);
    const renamedList = (Array.isArray(renamed) ? renamed : [])
      .flatMap(pair => typeof pair === 'string' ? [pair] : [pair?.from, pair?.to])
      .map(pathKey)
      .filter(Boolean);
    if (!changed.length && !renamedList.length) return;
    invalidationSeq += 1;
    invalidationLog.push({ seq: invalidationSeq, changed, renamedList });
    if (invalidationLog.length > 256) invalidationLog.splice(0, invalidationLog.length - 256);
    // 書き込み直後は一覧がまだ旧版のキーを持つ。読込中の旧版にも相乗りさせない。
    const obsolete = new Set();
    for (const cache of [sourceCache, sourceInflight]) {
      for (const [key, entry] of cache) {
        if (!entryMatchesInvalidation(entry.path, entry.folderBacked, changed, renamedList)) continue;
        cache.delete(key);
        if (entry.persistentKey) obsolete.add(entry.persistentKey);
      }
    }
    void removeThumbs(obsolete);
  }

  function clear() {
    clearGeneration += 1;
    invalidationLog.length = 0;
    sourceCache.clear();
    sourceInflight.clear();
    void clearThumbIdb();
  }

  function wasInvalidatedSince(item, startClearGen, startSeq) {
    if (startClearGen !== clearGeneration) return true;
    if (startSeq === invalidationSeq) return false;
    const pKey = pathKey(item?.path);
    const folderBacked = isFolderBackedItem(documentType(item), item?.path || '');
    for (let idx = invalidationLog.length - 1; idx >= 0; idx -= 1) {
      const record = invalidationLog[idx];
      if (record.seq <= startSeq) break;
      if (entryMatchesInvalidation(pKey, folderBacked, record.changed, record.renamedList)) return true;
    }
    return false;
  }

  async function readCached(item, current) {
    const { key, persistentKey, hit } = cachedSource(item);
    if (hit) return hit.source;
    const existing = sourceInflight.get(key);
    if (existing) {
      const shared = await existing.pending;
      // レイアウト変更で先着カードが外れた場合、表示中のカードで取得を引き継ぐ。
      if (shared === undefined && current()) return readCached(item, current);
      return shared;
    }
    const startClearGen = clearGeneration;
    const startSeq = invalidationSeq;
    const pending = (async () => {
      if (persistentKey) {
        const persisted = await readThumbIdb(persistentKey);
        if (persisted && !wasInvalidatedSince(item, startClearGen, startSeq)) {
          remember(key, item, persisted, persistentKey);
          return persisted;
        }
      }
      if (typeof _outlinerAwaitPendingRenameForTarget === 'function'
          && typeof _outlinerPendingRenames !== 'undefined' && _outlinerPendingRenames.size) {
        try { await _outlinerAwaitPendingRenameForTarget(item.path); } catch { /* 元の名前に復帰 */ }
      }
      if (wasInvalidatedSince(item, startClearGen, startSeq)) return null;
      if (!current()) return undefined;
      const source = await read(item);
      // 取得中に同じファイル（または親フォルダ改名）への変更があった時だけ結果を捨てる。
      if (wasInvalidatedSince(item, startClearGen, startSeq)) return null;
      if (source) {
        const cached = remember(key, item, source, persistentKey);
        if (persistentKey && cached) void writeThumbIdb(persistentKey, cached);
      }
      return source;
    })().finally(() => { if (sourceInflight.get(key)?.pending === pending) sourceInflight.delete(key); });
    sourceInflight.set(key, { pending, persistentKey, path: pathKey(item.path),
      folderBacked: isFolderBackedItem(documentType(item), item.path) });
    return pending;
  }

  function invalidateAndBump(paths, renamed) {
    invalidate(paths, renamed);
    // 実際の見た目の縮小画像も同じ知らせで捨てる・付け替える（描き直しより先に）
    try { window.MeldexDocumentSnapshots?.invalidate?.(paths, renamed); } catch {}
  }

  function badgeFor(thumb, item) {
    if (thumb.querySelector(':scope > .fv-document-format')) return;
    const badge = element('span', 'fv-document-format');
    badge.setAttribute('aria-hidden', 'true');
    const type = documentType(item);
    const fallback = lucide(type === 'timer' ? 'timer' : _outlinerIconName(type, item.path, false), 16);
    badge.innerHTML = type === 'form-app' ? window.MeldexFileIcons?.render?.(item, 16, fallback) || fallback : fallback;
    thumb.append(badge);
  }

  // 実際に開いた時の見た目の縮小画像（MeldexDocumentSnapshots が撮ったもの）を見本の代わりに出す。
  function drawShot(thumb, item, icon, shot) {
    if (!shot?.url || !thumb.isConnected) return;
    const current = thumb.querySelector(':scope > .fv-document-shot-frame > img');
    if (current?.getAttribute('src') === shot.url) return;
    thumb.querySelectorAll(':scope > .fv-document-preview').forEach(node => node.remove());
    const frame = element('div', 'fv-document-preview fv-document-shot-frame');
    frame.setAttribute('aria-hidden', 'true');
    const img = element('img', 'fv-document-shot');
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    img.src = shot.url;
    frame.append(img);
    thumb.prepend(frame);
    badgeFor(thumb, item);
    icon.hidden = true;
  }

  function request(thumb, item, icon) {
    // 新規作成やF2の編集中は確定後の名前を使う。入力待ちで読込キューを塞がない。
    const edit = thumb.closest?.('.fv-item')?.querySelector('input[type="text"]');
    if (edit) {
      edit.addEventListener('blur', async () => {
        if (typeof _outlinerAwaitPendingRenameForTarget === 'function') {
          try { await _outlinerAwaitPendingRenameForTarget(item.path); } catch { /* 失敗時は元の名前に戻る */ }
        }
        if (thumb.isConnected) request(thumb, item, icon);
      }, { once: true });
      return;
    }
    queue ||= window.GBOutlinerThumbnails?.createRequestQueue?.(4);
    const shots = window.MeldexDocumentSnapshots;
    if (shots) {
      shots.watch?.(item.path, thumb, shot => drawShot(thumb, item, icon, shot));
      const shot = shots.peek?.(item);
      if (shot) {
        try { drawShot(thumb, item, icon, shot); } catch {}
        return;
      }
    }
    const draw = source => {
      if (!source || !thumb.isConnected) return;
      if (thumb.querySelector(':scope > .fv-document-shot-frame')) return;
      const raw = typeof source.content === 'string' ? source.content : '';
      if (raw.length > maxBytes) return;
      const preview = element('div', 'fv-document-preview');
      preview.setAttribute('aria-hidden', 'true');
      const doc = jsonDocument(raw);
      applyDocumentStyle(preview, item, doc, source, raw);
      fill(preview, item, raw, source, doc);
      const name = element('strong', 'fv-document-title', excerpt(item.name));
      preview.prepend(name);
      thumb.prepend(preview);
      badgeFor(thumb, item);
      icon.hidden = true;
      // 開いたことのないノートは、見えている間に本文から画面外で組んだ縮小画像へ差し替える。
      shots?.requestOffscreen?.(item, source, thumb);
    };
    // 覚えている見本は、順番待ちも通信もせずにその場で描く（描き直しでカードがちらつかない）。
    const { hit } = cachedSource(item);
    if (hit) {
      try { draw(hit.source); } catch {}
      if (shots?.lookup) void shots.lookup(item).then(shot => drawShot(thumb, item, icon, shot)).catch(() => {});
      return;
    }
    const requestedPath = item.path;
    const current = () => thumb.isConnected && item.path === requestedPath
      && !thumb.closest?.('.fv-item')?.querySelector('input[type="text"]');
    const load = async () => {
      if (!thumb.isConnected) return;
      const shot = shots?.lookup ? await shots.lookup(item).catch(() => null) : null;
      if (!current()) {
        if (thumb.isConnected) request(thumb, item, icon);
        return;
      }
      if (shot) { drawShot(thumb, item, icon, shot); return; }
      const source = await readCached(item, current);
      if (current()) draw(source);
      else if (thumb.isConnected) request(thumb, item, icon);
    };
    const pending = queue ? queue.request(thumb, load) : load();
    pending.catch(() => {}); // A missing or unreadable document keeps its regular icon.
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('meldex:paths-written', event => {
      const detail = event?.detail || {};
      invalidateAndBump(Array.isArray(detail.paths) ? detail.paths : [], detail.renamed);
    });
    window.addEventListener('meldex:dropbox-auth-session-changed', event => {
      if (event?.detail?.connected === false) clear();
    });
  }

  window.MeldexFolderDocumentThumbnails = {
    supports, request, invalidate: invalidateAndBump,
    clear,
    _cacheSize: () => sourceCache.size,
    _plainText: value => excerpt(value),
    _bodyLines: raw => bodyLines(raw),
  };
})();
