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

  function excerpt(value) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return String(value).trim().replace(/\s+/g, ' ').slice(0, 100);
    }
    if (Array.isArray(value)) return value.slice(0, 4).map(excerpt).filter(Boolean).join('、');
    if (value && typeof value === 'object' && 'value' in value) return excerpt(value.value);
    return '';
  }

  function entries(value) {
    return Array.isArray(value) ? value : Object.values(value || {});
  }

  function bodyLines(raw) {
    return raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
      .slice(0, 12000).split(/\r?\n/).map(line => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/, ''))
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
    const opts = { silentError: true };
    if (item.type === 'calendar' && !/\.json$/i.test(item.path)) {
      return apiFetch('/calendar-db/events?path=' + path, opts);
    }
    if (['database', 'pivot'].includes(item.type) && !/\.mel-sheet$/i.test(item.path)) {
      const [rows, metadata] = await Promise.all([
        apiFetch('/browse-page?path=' + path + '&limit=5&at=0', opts).catch(() => null),
        apiFetch('/db-metadata?path=' + path, opts).catch(() => null),
      ]);
      return rows || metadata ? { ...rows, ...metadata } : null;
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

  function cacheKey(item) {
    const versioned = item.modified != null && item.modified !== '' && item.size != null && item.size !== '';
    const key = JSON.stringify([pathKey(item.path), documentType(item), item.provider_id || '',
      versioned ? String(item.modified) : '', versioned ? String(item.size) : '']);
    return { key, versioned };
  }

  function cachedSource(item) {
    const { key, versioned } = cacheKey(item);
    const hit = sourceCache.get(key);
    if (!hit) return { key, versioned, hit: null };
    if (!versioned && Date.now() - hit.at > UNVERSIONED_TTL_MS) {
      sourceCache.delete(key);
      return { key, versioned, hit: null };
    }
    return { key, versioned, hit };
  }

  function remember(key, path, source) {
    const raw = typeof source?.content === 'string' ? source.content : '';
    if (!source || raw.length > CACHE_MAX_CHARS) return;
    sourceCache.delete(key);
    sourceCache.set(key, { path: pathKey(path), source, at: Date.now() });
    while (sourceCache.size > CACHE_LIMIT) sourceCache.delete(sourceCache.keys().next().value);
  }

  // 書き込み・移動・外部変更のあった場所に関係するカードの見本を捨てる。
  // 対象のファイルそのもの、その中（シートの行など）、それを含むフォルダの移動・改名が当たる。
  function invalidate(paths) {
    const changed = (Array.isArray(paths) ? paths : [paths]).map(pathKey).filter(Boolean);
    if (!changed.length || !sourceCache.size) return;
    for (const [key, entry] of [...sourceCache]) {
      if (changed.some(path => samePath(entry.path, path) || insidePath(path, entry.path) || insidePath(entry.path, path))) {
        sourceCache.delete(key);
      }
    }
  }

  function clear() {
    sourceCache.clear();
  }

  let invalidateGeneration = 0;
  async function readCached(item) {
    const { key, hit } = cachedSource(item);
    if (hit) return hit.source;
    if (sourceInflight.has(key)) return sourceInflight.get(key);
    const generation = invalidateGeneration;
    const pending = read(item).then(source => {
      // 取得中に同じ場所への書き込みが知らされた時は、古いかもしれない結果を覚えない。
      if (generation === invalidateGeneration) remember(key, item.path, source);
      return source;
    }).finally(() => { if (sourceInflight.get(key) === pending) sourceInflight.delete(key); });
    sourceInflight.set(key, pending);
    return pending;
  }

  function invalidateAndBump(paths) {
    invalidateGeneration += 1;
    invalidate(paths);
  }

  function request(thumb, item, icon) {
    queue ||= window.GBOutlinerThumbnails?.createRequestQueue?.(4);
    const draw = source => {
      if (!source || !thumb.isConnected) return;
      const raw = typeof source.content === 'string' ? source.content : '';
      if (raw.length > maxBytes) return;
      const preview = element('div', 'fv-document-preview');
      preview.setAttribute('aria-hidden', 'true');
      const doc = jsonDocument(raw);
      applyDocumentStyle(preview, item, doc, source, raw);
      fill(preview, item, raw, source, doc);
      const name = element('strong', 'fv-document-title', excerpt(item.name));
      preview.prepend(name);
      const badge = element('span', 'fv-document-format');
      badge.setAttribute('aria-hidden', 'true');
      const type = documentType(item);
      badge.innerHTML = lucide(type === 'timer' ? 'timer' : _outlinerIconName(type, item.path, false), 16);
      thumb.prepend(preview);
      thumb.append(badge);
      icon.hidden = true;
    };
    // 覚えている見本は、順番待ちも通信もせずにその場で描く（描き直しでカードがちらつかない）。
    const { hit } = cachedSource(item);
    if (hit) {
      try { draw(hit.source); } catch {}
      return;
    }
    const load = async () => {
      if (!thumb.isConnected) return;
      draw(await readCached(item));
    };
    const pending = queue ? queue.request(thumb, load) : load();
    pending.catch(() => {}); // A missing or unreadable document keeps its regular icon.
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('meldex:paths-written', event => {
      const detail = event?.detail || {};
      const renamed = Array.isArray(detail.renamed) ? detail.renamed.flatMap(pair => [pair?.from, pair?.to]) : [];
      invalidateAndBump([...(Array.isArray(detail.paths) ? detail.paths : []), ...renamed]);
    });
  }

  window.MeldexFolderDocumentThumbnails = {
    supports, request, invalidate: invalidateAndBump,
    clear() { invalidateGeneration += 1; clear(); },
    _cacheSize: () => sourceCache.size,
  };
})();
