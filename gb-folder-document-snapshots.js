/* Screenshot thumbnails for Meldex documents in the folder panel.
 *
 * いつ撮る: ボード・ノート・シナリオ・シート・マップ・フォームをパネルで開いて表示が落ち着いた時
 *   （操作・スクロールが2.5秒止まり、ウィンドウが表示中で、ブラウザの手すき時間に、同時1件）。
 *   保存などの書き込みの知らせが来たら、そのファイルを表示中なら撮り直す。
 *   開いたことのないノートは、フォルダパネルのカードが見えている時だけ、読み込み済みの本文を
 *   画面外で組んで撮る（同じ条件・同時1件）。
 * どう撮る: 表示中の本文要素を複製し、画面の CSS とともに SVG foreignObject に入れてブラウザ自身の
 *   描画で縮小画像にする（外部ライブラリなし。描画は画面と同じエンジン）。
 * どこに保存: ブラウザ内（デスクトップ版は WebView2 のアプリデータ、Cloud 版はブラウザ）の IndexedDB。
 *   利用者のフォルダには何も書かない。
 * いつ作り直す: ファイルの更新日時が撮影時刻より新しい、または一度確認した版（rev・更新日時・大きさ）と
 *   違う時は使わずに、通常の見本へ戻す。書き込みの知らせで捨て、名前変更・移動では付け替える。
 */
(function () {
  'use strict';

  const DB_NAME = 'meldex-doc-snapshot-v1';
  const STORE = 'shots';
  const IDB_LIMIT = 600;
  const MEM_LIMIT = 240;
  // 更新日時（保存先の時計）と撮影時刻（この端末の時計）のずれの許容。
  const SKEW_MS = 10000;
  const QUIET_MS = 2500;
  const STABLE_MS = 1500;
  const SCAN_INTERVAL_MS = 4000;
  // 1回の撮影がこれより長くかかったファイルは、このセッションでは撮り直さない。
  const HEAVY_MS = 2500;
  const MAX_NODES = 12000;
  const MAX_INLINE_IMAGES = 30;
  const OUT_MAX = 480;
  const OFFSCREEN_SIZE = 760;

  const TARGETS = {
    board: ['[data-bd-role="canvas"]', '#bd-canvas'],
    page: ['[data-editor-local-id="page-content"]', '#page-content'],
    entity: ['[data-editor-local-id="page-content"]', '#page-content'],
    scriptnote: ['.sn2-main', '#scenario-note-surface', '.sn2-scroll'],
    scenario: ['.sn2-main', '#scenario-note-surface', '.sn2-scroll'],
    pivot: ['[data-editor-local-id="db-view-container"]', '#db-view-container'],
    database: ['[data-editor-local-id="db-view-container"]', '#db-view-container'],
    map: ['.gb-map-viewport'],
    'form-app': ['.gb-form-app-surface', '.gb-form-app .form-view'],
    csv: ['#csv-table-container'],
  };
  // 撮影に写さない編集用の部品（選択枠・つまみ・ツールバー・アノテートの層など）。
  const STRIP = [
    'script', 'noscript', 'template', 'link', 'style:not([data-snapshot-keep])',
    '.ann-note-layer', '[data-annotation-surface]', '[data-bd-role="resize-layer"]', '.bd-empty-guide',
    '.bd-edge-sensor', '.gb-toolbar', '[role="toolbar"]', '.sn2-row-bulk-bar', '.sn2-handle-zone',
    '.sn2-handle', '.sn2-add-row', '.sn2-add-col-btn', '.sn2-row-check', '.col-resize-handle',
    '.gb-tooltip', '.gb-context-menu', '[data-snapshot-exclude]',
  ].join(',');
  // 読み込み中・読み込み失敗の表示は撮らない（失敗の画面が見本として残らないように）。
  const NOT_READY = '[role="alert"], [aria-busy="true"], .db-load-error, .gb-loading, .is-loading, .bd-loading';
  const BLANK_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

  const memory = new Map(); // pathKey -> { url, capturedAt, token, width, height }
  const watchers = new Map(); // pathKey -> Set<{ el, apply }>
  const generations = new Map(); // pathKey -> number（書き込みの知らせで進む）
  const captured = new Set(); // 撮影済みの表示（パネル・タブ・パス・世代）
  const firstSeen = new Map();
  const heavy = new Set();
  const offscreenQueue = [];
  const offscreenQueued = new Set();
  let busy = false;
  let lastInputAt = 0;
  let scanTimer = 0;
  let dbPromise = null;
  let cssCache = { sig: '', rules: [] };
  const stats = { captures: 0, offscreen: 0, skippedBusy: 0, skippedInput: 0, lastMs: 0, failures: 0 };

  function pathKey(value) {
    return String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
  }

  function versionToken(item) {
    const rev = String(item?.revision || item?.rev || item?.etag || '');
    if (rev) return 'rev:' + rev;
    const hasModSize = item?.modified != null && item?.modified !== '' && item?.size != null && item?.size !== '';
    return hasModSize ? `mod:${item.modified}|${item.size}` : '';
  }

  function modifiedMs(item) {
    const value = item?.modified ?? item?.mtime ?? item?.server_modified;
    if (value == null || value === '') return NaN;
    if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
    if (/^\d+(?:\.\d+)?$/.test(String(value))) {
      const num = Number(value);
      return num < 1e12 ? num * 1000 : num;
    }
    return Date.parse(String(value));
  }

  // 撮影画像がこの版のファイルを写しているか。
  //  - 一度確認した版（rev・更新日時・大きさ）と同じなら使う。
  //  - 違う・未確認なら、ファイルの更新日時が撮影時刻より新しくない時だけ使い、その版を記録する
  //    （一覧が保存前の古い版を返していた時も、保存後の版で確認し直せる）。
  //  - 更新日時が分からず版だけが違う時は使わない。版の手掛かりが無い（シートのフォルダ等）ものは、
  //    書き込みの知らせで捨てるまで使う。
  function judge(entry, item) {
    if (!entry) return { valid: false };
    const token = versionToken(item);
    if (entry.token && token && entry.token === token) return { valid: true };
    const mod = modifiedMs(item);
    if (Number.isFinite(mod)) {
      const valid = entry.capturedAt + SKEW_MS >= mod;
      return { valid, pin: valid && token ? token : '' };
    }
    if (entry.token && token) return { valid: false };
    return { valid: true, pin: token || '' };
  }

  // ---- IndexedDB -------------------------------------------------------------------------
  function openDb() {
    if (!globalThis.indexedDB) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    const pending = new Promise(resolve => {
      try {
        const req = globalThis.indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            const store = db.createObjectStore(STORE, { keyPath: 'key' });
            store.createIndex('touched', 'touched', { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          const reset = () => { if (dbPromise === pending) dbPromise = null; };
          db.onversionchange = () => { reset(); try { db.close(); } catch {} };
          db.onclose = reset;
          resolve(db);
        };
        req.onerror = () => { if (dbPromise === pending) dbPromise = null; resolve(null); };
      } catch {
        resolve(null);
      }
    });
    dbPromise = pending;
    return pending;
  }

  async function idb(mode, work) {
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(STORE, mode);
        const store = tx.objectStore(STORE);
        let result = null;
        work(store, value => { result = value; });
        tx.oncomplete = () => resolve(result);
        tx.onabort = tx.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  const idbGet = key => idb('readonly', (store, done) => {
    const req = store.get(key);
    req.onsuccess = () => done(req.result || null);
  });

  const idbDelete = key => idb('readwrite', store => { store.delete(key); });

  function idbPut(row) {
    return idb('readwrite', store => {
      store.put(row);
      const countReq = store.count();
      countReq.onsuccess = () => {
        let excess = countReq.result - IDB_LIMIT;
        if (excess <= 0) return;
        const cursorReq = store.index('touched').openKeyCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || excess <= 0) return;
          if (cursor.primaryKey !== row.key) { store.delete(cursor.primaryKey); excess -= 1; }
          cursor.continue();
        };
      };
    });
  }

  const idbPin = (key, token) => idb('readwrite', store => {
    const req = store.get(key);
    req.onsuccess = () => {
      if (!req.result || req.result.token === token) return;
      store.put({ ...req.result, token, touched: Date.now() });
    };
  });

  // ---- メモリ上の画像 ---------------------------------------------------------------------
  function rememberMemory(key, row) {
    const old = memory.get(key);
    if (old?.url && old.blob !== row.blob) { try { URL.revokeObjectURL(old.url); } catch {} }
    const url = old?.blob === row.blob ? old.url : URL.createObjectURL(row.blob);
    const entry = { url, blob: row.blob, capturedAt: row.capturedAt, token: row.token || '', width: row.width, height: row.height };
    memory.delete(key);
    memory.set(key, entry);
    while (memory.size > MEM_LIMIT) {
      const [oldestKey, oldest] = memory.entries().next().value;
      memory.delete(oldestKey);
      try { URL.revokeObjectURL(oldest.url); } catch {}
    }
    return entry;
  }

  function forget(key) {
    const old = memory.get(key);
    memory.delete(key);
    if (old?.url) { try { URL.revokeObjectURL(old.url); } catch {} }
    void idbDelete(key);
  }

  // 同期判定: 覚えている画像があり、この版で使える時だけ返す（順番待ちせずに描くため）。
  function peek(item) {
    const key = pathKey(item?.path);
    const entry = key && memory.get(key);
    if (!entry) return null;
    const verdict = judge(entry, item);
    if (!verdict.valid) return null;
    if (verdict.pin) { entry.token = verdict.pin; void idbPin(key, verdict.pin); }
    return entry;
  }

  async function lookup(item) {
    const hit = peek(item);
    if (hit) return hit;
    const key = pathKey(item?.path);
    if (!key) return null;
    const gen = generations.get(key) || 0;
    const row = await idbGet(key);
    if (!row?.blob || (generations.get(key) || 0) !== gen) return null;
    const verdict = judge(row, item);
    if (!verdict.valid) {
      // 古い画像は残さない（同じパスに新しい版が出来ている）。
      void idbDelete(key);
      return null;
    }
    if (verdict.pin) { row.token = verdict.pin; void idbPin(key, verdict.pin); }
    return rememberMemory(key, row);
  }

  async function store(path, blob, info) {
    const key = pathKey(path);
    if (!key || !blob) return null;
    const row = { key, blob, capturedAt: info.capturedAt, token: info.token || '', width: info.width,
      height: info.height, kind: info.kind || '', touched: Date.now() };
    await idbPut(row);
    const entry = rememberMemory(key, row);
    notify(key, entry);
    return entry;
  }

  function watch(path, el, apply) {
    const key = pathKey(path);
    if (!key || !el || typeof apply !== 'function') return;
    let set = watchers.get(key);
    if (!set) { set = new Set(); watchers.set(key, set); }
    for (const w of set) if (!w.el.isConnected || w.el === el) set.delete(w);
    set.add({ el, apply });
    if (watchers.size > 600) {
      for (const [k, s] of watchers) {
        for (const w of s) if (!w.el.isConnected) s.delete(w);
        if (!s.size) watchers.delete(k);
      }
    }
  }

  function notify(key, entry) {
    const set = watchers.get(key);
    if (!set) return;
    for (const w of [...set]) {
      if (!w.el.isConnected) { set.delete(w); continue; }
      try { w.apply(entry); } catch {}
    }
    if (!set.size) watchers.delete(key);
  }

  // ---- 書き込み・名前変更の知らせ -----------------------------------------------------------
  function bump(key) {
    generations.set(key, (generations.get(key) || 0) + 1);
  }

  async function move(fromKey, toKey) {
    if (!fromKey || !toKey || fromKey === toKey) return;
    const moved = [];
    for (const [key, entry] of [...memory]) {
      if (key === fromKey || key.startsWith(fromKey + '/')) {
        memory.delete(key);
        moved.push([key, toKey + key.slice(fromKey.length), entry]);
      }
    }
    for (const [, target, entry] of moved) memory.set(target, entry);
    await idb('readwrite', store => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const row = cursor.value;
        if (row.key === fromKey || row.key.startsWith(fromKey + '/')) {
          store.put({ ...row, key: toKey + row.key.slice(fromKey.length) });
          cursor.delete();
        }
        cursor.continue();
      };
    });
  }

  function onPathsWritten(detail) {
    const renamed = Array.isArray(detail?.renamed) ? detail.renamed : [];
    const renamedKeys = new Set();
    for (const pair of renamed) {
      const from = pathKey(pair?.from), to = pathKey(pair?.to);
      if (!from || !to) continue;
      renamedKeys.add(from); renamedKeys.add(to);
      void move(from, to);
    }
    for (const path of Array.isArray(detail?.paths) ? detail.paths : []) {
      const key = pathKey(path);
      if (!key || renamedKeys.has(key)) continue;
      bump(key);
      if (memory.has(key)) forget(key); else void idbDelete(key);
    }
    scheduleScan(STABLE_MS);
  }

  // ---- 撮影 --------------------------------------------------------------------------------
  function xmlEscape(text) {
    // 文字の置き換え表は共通の MeldexEscape.xml を使う（独自の表を持たない: test_meldex_escape_contract）
    return MeldexEscape.xml(String(text || ''))
      // XML で使えない制御文字を落とす
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  }

  // 画面の CSS 全文（約160万文字）を画像へ入れると、画像の読込と描画だけで100msを超える。
  // 規則の一覧だけを控え（文字列化しない）、撮る文書に当たる規則だけを小分けに選んで入れる。
  function sheetRules(sheet, depth, out) {
    let rules;
    try { rules = sheet.cssRules; } catch { return; }
    if (!rules) return;
    for (const rule of rules) {
      if (rule.type === 3 /* IMPORT */) {
        if (rule.styleSheet && depth < 8) sheetRules(rule.styleSheet, depth + 1, out);
        continue;
      }
      if (rule.type === 5 /* FONT_FACE */) continue; // 画像の中では外部フォントを読めない
      out.push(rule);
    }
  }

  function collectRules() {
    const sheets = [...document.styleSheets];
    let sig = String(sheets.length);
    for (const sheet of sheets) {
      let count = -1;
      try { count = sheet.cssRules?.length ?? -1; } catch {}
      sig += '|' + (sheet.href || '') + ':' + count + ':' + (sheet.ownerNode?.textContent?.length || 0) + ':' + (sheet.disabled ? 0 : 1);
    }
    if (cssCache.sig === sig) return cssCache.rules;
    const rules = [];
    for (const sheet of sheets) if (!sheet.disabled) sheetRules(sheet, 0, rules);
    cssCache = { sig, rules };
    return rules;
  }

  const PSEUDO_ELEMENT = /::?(?:before|after|first-line|first-letter|placeholder|marker|selection|backdrop|file-selector-button|-webkit-[\w-]+|-moz-[\w-]+)(?:\([^)]*\))?/gi;
  // 撮る文書のどの要素にも当たらない規則は見た目に影響しない。判定できない書き方は残す。
  function ruleApplies(scope, selector) {
    try { return !!scope.querySelector(String(selector).replace(PSEUDO_ELEMENT, '')); } catch { return true; }
  }

  function groupPrelude(rule) {
    const name = rule.constructor?.name;
    if (name === 'CSSMediaRule') return '@media ' + rule.media.mediaText;
    if (name === 'CSSSupportsRule') return '@supports ' + rule.conditionText;
    if (name === 'CSSLayerBlockRule') return '@layer ' + (rule.name || '');
    return '';
  }

  // scope: 撮る文書（html・body の属性と入れ物を写したもの）。手を止めない長さで区切って進める。
  async function collectCss(scope) {
    let deadline = performance.now() + 6;
    const pause = async () => {
      if (performance.now() < deadline) return;
      await new Promise(resolve => setTimeout(resolve, 0));
      deadline = performance.now() + 6;
    };
    const walk = async rules => {
      let out = '';
      for (const rule of rules) {
        await pause();
        if (rule.type === 1 /* STYLE */) {
          if (ruleApplies(scope, rule.selectorText)) out += rule.cssText + '\n';
          continue;
        }
        if (rule.type === 7 /* KEYFRAMES */) continue; // 画像の中ではアニメーションを止める
        const prelude = rule.cssRules ? groupPrelude(rule) : '';
        if (!prelude) { out += rule.cssText + '\n'; continue; }
        const inner = await walk(rule.cssRules);
        if (inner) out += prelude + '{' + inner + '}\n';
      }
      return out;
    };
    return walk(collectRules());
  }

  function attrString(el, skipStyle) {
    let out = '';
    for (const attr of el?.attributes || []) {
      if (attr.name === 'xmlns' || (skipStyle && attr.name === 'style') || /^on/i.test(attr.name)) continue;
      if (!/^[a-zA-Z_:][-a-zA-Z0-9_:.]*$/.test(attr.name)) continue;
      out += ` ${attr.name}="${xmlEscape(attr.value)}"`;
    }
    return out;
  }

  const FRAME_STYLE = 'display:block!important;position:relative!important;inset:auto!important;'
    + 'min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;'
    + 'margin:0!important;padding:0!important;border:0!important;overflow:hidden!important;'
    + 'transform:none!important;flex:none!important;';

  function frameStyle(el, width, height, keepBox) {
    const base = keepBox
      ? 'position:relative!important;inset:auto!important;margin:0!important;transform:none!important;'
        + 'flex:none!important;overflow:hidden!important;min-width:0!important;min-height:0!important;'
        + 'max-width:none!important;max-height:none!important;'
      : FRAME_STYLE;
    el.setAttribute('style', (el.getAttribute('style') || '') + ';' + base
      + `width:${width}px!important;height:${height}px!important;box-sizing:border-box!important;`);
  }

  function drawToDataUrl(source, width, height) {
    const w = Math.max(1, Math.min(320, Math.round(width)));
    const h = Math.max(1, Math.round(height * (w / Math.max(1, width))));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(source, 0, 0, w, h);
    return canvas.toDataURL('image/png');
  }

  // 複製に、外から読めない画像・キャンバス・入力値を写し込む（通信はしない。読み込み済みの画素だけ）。
  function inlineLiveState(original, clone) {
    const selector = 'img,canvas,input,textarea,select,video,iframe,object,embed';
    const from = original.querySelectorAll(selector);
    const to = clone.querySelectorAll(selector);
    let images = 0;
    for (let i = 0; i < from.length && i < to.length; i++) {
      const src = from[i], dst = to[i];
      const tag = src.tagName;
      if (tag === 'IMG') {
        let data = BLANK_PIXEL;
        if (src.complete && src.naturalWidth > 0 && images < MAX_INLINE_IMAGES && !String(src.currentSrc || src.src).startsWith('data:')) {
          const r = src.getBoundingClientRect();
          try { data = drawToDataUrl(src, r.width || src.naturalWidth, r.height || src.naturalHeight); images += 1; } catch {}
        } else if (String(src.currentSrc || src.src).startsWith('data:')) {
          data = src.currentSrc || src.src;
        }
        dst.setAttribute('src', data);
        dst.removeAttribute('srcset');
        dst.removeAttribute('loading');
      } else if (tag === 'CANVAS' || tag === 'VIDEO') {
        const r = src.getBoundingClientRect();
        const img = clone.ownerDocument.createElement('img');
        for (const attr of dst.attributes) if (attr.name !== 'src') img.setAttribute(attr.name, attr.value);
        let data = BLANK_PIXEL;
        if (r.width > 0 && r.height > 0 && images < MAX_INLINE_IMAGES) {
          try { data = drawToDataUrl(src, r.width, r.height); images += 1; } catch {}
        }
        img.setAttribute('src', data);
        img.style.width = r.width + 'px';
        img.style.height = r.height + 'px';
        dst.replaceWith(img);
      } else if (tag === 'IFRAME' || tag === 'OBJECT' || tag === 'EMBED') {
        const r = src.getBoundingClientRect();
        const box = clone.ownerDocument.createElement('div');
        if (dst.getAttribute('class')) box.setAttribute('class', dst.getAttribute('class'));
        box.setAttribute('style', `width:${r.width}px;height:${r.height}px;`);
        dst.replaceWith(box);
      } else if (tag === 'TEXTAREA') {
        dst.textContent = src.value;
      } else if (tag === 'SELECT') {
        [...dst.options].forEach((option, index) => {
          if (index === src.selectedIndex) option.setAttribute('selected', ''); else option.removeAttribute('selected');
        });
      } else if (tag === 'INPUT') {
        if (src.type === 'checkbox' || src.type === 'radio') {
          if (src.checked) dst.setAttribute('checked', ''); else dst.removeAttribute('checked');
        } else if (src.type !== 'password' && src.type !== 'file') {
          dst.setAttribute('value', src.value);
        }
      }
    }
  }

  function backgroundOf(el) {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (color && color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)') return color;
    }
    return '';
  }

  // 次の描画まで譲る（裏のタブでは描画が来ないので、短い待ちで先へ進む）。
  function nextFrame() {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, 60);
      if (typeof requestAnimationFrame !== 'function') return;
      requestAnimationFrame(() => { clearTimeout(timer); setTimeout(resolve, 0); });
    });
  }

  // chain: 外側から内側への入れ物（属性だけ写した複製）、target: 撮る本文の複製。
  async function renderFrame({ chain, target, width, height, background }) {
    const scale = Math.min(OUT_MAX / width, OUT_MAX / height, 1);
    const outW = Math.max(1, Math.round(width * scale));
    const outH = Math.max(1, Math.round(height * scale));
    let inner = target;
    for (let i = chain.length - 1; i >= 0; i--) {
      chain[i].append(inner);
      inner = chain[i];
    }
    const body = (target.ownerDocument || document).createElement('body');
    for (const attr of document.body.attributes) {
      if (attr.name === 'style' || /^on/i.test(attr.name)) continue;
      try { body.setAttribute(attr.name, attr.value); } catch {}
    }
    // 画面幅で切り替わる表示（media query）が実際の画面と同じになるよう、文書の表示領域は
    // ウィンドウの大きさにし、左上の本文の範囲だけを切り出す。
    const viewW = Math.max(width, Math.round(window.innerWidth || width));
    const viewH = Math.max(height, Math.round(window.innerHeight || height));
    body.setAttribute('style', (document.body.getAttribute('style') || '') + ';' + FRAME_STYLE
      + `width:${viewW}px!important;height:${viewH}px!important;`);
    body.append(inner);
    // 規則が当たるかどうかは、html・body の属性を写した別の文書の中で確かめる（画面には触れない）。
    const scope = document.implementation.createHTMLDocument('');
    for (const attr of document.documentElement.attributes) {
      if (/^on/i.test(attr.name)) continue;
      try { scope.documentElement.setAttribute(attr.name, attr.value); } catch {}
    }
    scope.documentElement.replaceChild(scope.adoptNode(body), scope.body);
    const css = await collectCss(scope) + '\n*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important}'
      + '*{caret-color:transparent!important;animation:none!important;transition:none!important}';
    const htmlStyle = (document.documentElement.getAttribute('style') || '') + ';' + FRAME_STYLE
      + `width:${viewW}px!important;height:${viewH}px!important;zoom:1!important;`;
    const bodyXml = new XMLSerializer().serializeToString(body);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${width} ${height}">`
      + `<foreignObject x="0" y="0" width="${viewW}" height="${viewH}">`
      + `<html xmlns="http://www.w3.org/1999/xhtml"${attrString(document.documentElement, true)} style="${xmlEscape(htmlStyle)}">`
      + `<head><style>${xmlEscape(css)}</style></head>${bodyXml}</html></foreignObject></svg>`;
    // 直列化と画像化を1つの長い処理に積まない。
    await new Promise(resolve => setTimeout(resolve, 0));
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('snapshot svg'));
      reader.readAsDataURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    });
    const image = new Image();
    image.decoding = 'async';
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('snapshot image'));
      image.src = url;
    });
    // 画像の読込（配置）と、続く描画を同じフレームに積まない。
    await nextFrame();
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const g = canvas.getContext('2d');
    if (background) { g.fillStyle = background; g.fillRect(0, 0, outW, outH); }
    g.drawImage(image, 0, 0, outW, outH);
    const blob = await new Promise(resolve => {
      try { canvas.toBlob(resolve, 'image/webp', 0.82); } catch { resolve(null); }
    }) || await new Promise(resolve => {
      try { canvas.toBlob(resolve, 'image/jpeg', 0.85); } catch { resolve(null); }
    });
    return blob ? { blob, width: outW, height: outH } : null;
  }

  // ノート本文（上から下へ流れる文章）の、見本の枠に入る上端の段落だけを複製する。枠より下の段落は
  // 写らないので複製しない。文書の先頭からの並びは保つ（複製後に元の要素と順番で対応させるため）。
  // 縦書きや、ノート本文以外（位置を指定して置く要素がある面）は対象外で、従来どおり全体を複製する。
  function cloneVisibleTop(target, rect, height) {
    if (typeof target.matches !== 'function' || !target.matches('#page-content, [data-editor-local-id="page-content"]')) return null;
    if (typeof getComputedStyle !== 'function' || getComputedStyle(target).writingMode !== 'horizontal-tb') return null;
    const scale = (rect.height / Math.max(1, target.offsetHeight)) || 1;
    const limit = height + 80;
    let cut = false;
    const copy = source => {
      const shell = source.cloneNode(false);
      for (let node = source.firstChild; node && !cut; node = node.nextSibling) {
        if (node.nodeType === 1) {
          const top = (node.getBoundingClientRect().top - rect.top) / scale + target.scrollTop;
          if (top > limit) { cut = true; break; }
          if (node.tagName === 'SECTION' && node.classList.contains('heading-section')) { shell.appendChild(copy(node)); continue; }
        }
        shell.appendChild(node.cloneNode(true));
      }
      return shell;
    };
    return copy(target);
  }

  // 縦書きの折り返しは段が上から下に並ぶ。見本の下端より先の段まで
  // SVG化すると、シートとの同時復元直後に文書全体をもう一度配置してしまう。
  function cloneVerticalTiers(target, rect, height) {
    const scroll = target.matches('.sn2-scroll') ? target : target.querySelector('.sn2-scroll');
    const editor = scroll?.querySelector(':scope > .sn2-editor');
    if (!scroll?.matches('.sn2-vertical.sn2-wrap') || !editor?.firstElementChild) return null;
    const scale = rect.height / target.offsetHeight;
    if (!(scale > 0)) return null;
    const copy = editor.cloneNode(false);
    for (const tier of editor.children) {
      if (!tier.classList.contains('sn2-column-group')) return null;
      if (copy.firstChild && (tier.getBoundingClientRect().top - rect.top) / scale + scroll.scrollTop > height + 80) break;
      copy.append(tier.cloneNode(true));
    }
    // 入力値・画像の対応を保つため、複製は先頭から連続する部分だけにする。
    let node = editor, child = copy;
    while (node !== target) {
      if (node.previousElementSibling || !node.parentElement) return null;
      node = node.parentElement;
      const shell = node.cloneNode(false);
      shell.append(child);
      child = shell;
    }
    return child;
  }

  // 複製のうち画像に写らない部分を集める: 表示されていない部品（display:none）と、縦に送る一覧の中で
  // 見本の枠より下に並ぶ項目。要素そのものは残して中身だけを省くので、並び順で決まる見た目は変わらない。
  // （3万行シートの表は1行に約170要素あり、その4割が隠れたメニュー用の部品。画像の読込は要素数に比例する。）
  function collectUnseen(target, clone, rect, height) {
    const scale = (rect.height / Math.max(1, target.offsetHeight)) || 1;
    const limit = height + 80;
    const unseen = [];
    const walk = (live, copy) => {
      let scrollTop = null;
      if (live.childElementCount > 8 && live.scrollHeight > live.clientHeight + 200
        && /auto|scroll/.test(getComputedStyle(live).overflowY)) scrollTop = live.scrollTop;
      for (let a = live.firstElementChild, b = copy.firstElementChild; a && b; a = a.nextElementSibling, b = b.nextElementSibling) {
        if (a.tagName !== b.tagName) return;
        if (!a.firstChild || a.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
        if (a.getClientRects().length === 0 && getComputedStyle(a).display === 'none') {
          unseen.push([b, true]);
        } else if (scrollTop !== null && (a.getBoundingClientRect().top - rect.top) / scale + scrollTop > limit) {
          unseen.push([b, false]);
        } else if (a.firstElementChild) {
          walk(a, b);
        }
      }
    };
    try { walk(target, clone); } catch { return []; }
    return unseen;
  }

  // options.whole: 中身を省かずに全体を写す（省いた画像と見た目が同じことを確かめる比較用）。
  async function rasterizeLive(target, options) {
    // 画面の倍率（html の zoom）に左右されない配置上の寸法で組む。
    const rect = target.getBoundingClientRect();
    const width = Math.round(target.offsetWidth || rect.width), height = Math.round(target.offsetHeight || rect.height);
    if (width < 40 || height < 40) return null;
    if (target.matches(NOT_READY) || target.querySelector(NOT_READY)) return null;
    // 長いノートは、見本に写る上端の範囲だけを複製する（全体を複製すると、1,000段落で約0.4秒画面が止まる）。
    // 撮る・撮らないの基準（要素数の上限）は変えない。
    if (target.getElementsByTagName('*').length > MAX_NODES) return null;
    let clone = cloneVisibleTop(target, rect, height)
      || (target.matches('.sn2-main, #scenario-note-surface, .sn2-scroll') && cloneVerticalTiers(target, rect, height));
    let unseen = [];
    if (!clone) {
      clone = target.cloneNode(true);
      unseen = collectUnseen(target, clone, rect, height);
    }
    inlineLiveState(target, clone);
    for (const [node, hidden] of unseen) {
      if (!options?.whole) node.textContent = '';
      // 画面で隠れている部品は、画像の中でも必ず隠す（画像の中では隠す規則が効かない部品がある）。
      if (hidden) node.style.setProperty('display', 'none', 'important');
    }
    clone.querySelectorAll(STRIP).forEach(node => node.remove());
    frameStyle(clone, width, height, true);
    const chain = [];
    for (let node = target.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const shell = node.cloneNode(false);
      shell.removeAttribute('hidden');
      frameStyle(shell, width, height, false);
      chain.unshift(shell);
    }
    return renderFrame({ chain, target: clone, width, height, background: backgroundOf(target) });
  }

  // 開いたことのないノートを、読み込み済みの本文から画面外で組む（スクリプト・画像の読み込みが起きない
  // 不活性な文書で組み、SVG画像の中でだけ描く）。
  async function rasterizeNote(item, raw, frontmatter) {
    if (typeof mdToHtml !== 'function' || typeof DOMParser !== 'function') return null;
    const body = String(raw || '').replace(/^﻿?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').slice(0, 12000);
    let html = '';
    try { html = mdToHtml(body, { basePath: item.path }); } catch { return null; }
    const doc = new DOMParser().parseFromString('<!DOCTYPE html><html><body></body></html>', 'text/html');
    const parsed = new DOMParser().parseFromString('<!DOCTYPE html><html><body>' + html + '</body></html>', 'text/html');
    const shell = (id, tag, cls) => {
      const live = document.getElementById(id);
      const el = live ? doc.importNode(live.cloneNode(false), false) : doc.createElement(tag);
      if (!live) { if (id) el.id = id; if (cls) el.className = cls; }
      el.removeAttribute('hidden');
      return el;
    };
    const view = shell('page-view', 'div');
    const liveBody = document.querySelector('#page-view .note-editor-body');
    const editorBody = liveBody ? doc.importNode(liveBody.cloneNode(false), false) : doc.createElement('div');
    if (!liveBody) editorBody.className = 'note-editor-body';
    const content = shell('page-content', 'div');
    content.removeAttribute('contenteditable');
    while (parsed.body.firstChild) content.append(doc.adoptNode(parsed.body.firstChild));
    content.querySelectorAll(STRIP).forEach(node => node.remove());
    content.querySelectorAll('img').forEach(img => {
      img.setAttribute('src', BLANK_PIXEL);
      img.removeAttribute('srcset');
      img.setAttribute('style', (img.getAttribute('style') || '') + ';background:color-mix(in srgb, currentColor 12%, transparent);min-height:4em;');
    });
    content.querySelectorAll('iframe,video,audio,object,embed').forEach(node => node.remove());
    const size = OFFSCREEN_SIZE;
    frameStyle(view, size, size, false);
    frameStyle(editorBody, size, size, false);
    frameStyle(content, size, size, true);
    const style = typeof _parseFileStyleFromFrontmatter === 'function' ? (() => {
      try { return _parseFileStyleFromFrontmatter(frontmatter || raw); } catch { return null; }
    })() : null;
    let background = '';
    if (style && typeof style === 'object' && typeof _expandFileStyleVars === 'function') {
      try {
        const vars = _expandFileStyleVars(style, 'page-content');
        for (const [key, value] of Object.entries(vars || {})) view.style.setProperty(key, value);
        background = style['--page-text-bg'] || vars?.['--page-text-bg'] || vars?.['--content-bg'] || '';
        const foreground = style['--page-text-fg'] || vars?.['--page-text-fg'] || '';
        // ファイル別の背景色・文字色は、本文の入れ物にも直接当てる（アプリ全体の配色より優先）
        if (background) [view, editorBody, content].forEach(el => el.style.setProperty('background', background, 'important'));
        if (foreground) content.style.setProperty('color', foreground, 'important');
      } catch {}
    }
    if (!background) {
      const live = document.getElementById('page-content');
      background = (live && backgroundOf(live)) || backgroundOf(document.body) || '#ffffff';
    }
    return renderFrame({ chain: [view, editorBody], target: content, width: size, height: size, background });
  }

  // ---- いつ撮るか --------------------------------------------------------------------------
  let paused = false; // 試験で通常の見本を確かめる間だけ止める
  function quiet() {
    if (paused || document.visibilityState === 'hidden') return false;
    if (globalThis._folderBrowseIncomplete || document.querySelector?.('#folder-grid[aria-busy="true"]')) {
      lastInputAt = Date.now();
      return false;
    }
    return Date.now() - lastInputAt >= QUIET_MS;
  }

  function idle(fn) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 2000 });
    else setTimeout(fn, 50);
  }

  function visible(el) {
    if (!el?.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 40 && r.height >= 40 && getComputedStyle(el).visibility !== 'hidden';
  }

  function tabPath(tab) {
    const s = tab?.state || {};
    return tab?.path || s.pagePath || s.boardPath || s.scenarioPath || s.dbPath || s.mapPath || s.formPath || s.entityPath || '';
  }

  // skip(view, key) が真の表示は寸法を読まない（撮影済みの表示では定期確認が配置の確定を起こさない）。
  function candidates(skip) {
    const out = [];
    const layout = typeof GBLayout !== 'undefined' ? GBLayout : null;
    for (const [id, info] of Object.entries(layout?.paneMap || {})) {
      const node = info.node || layout.findNode?.(layout.root, id)?.node;
      const tab = node?.tabs?.[node.activeTabIndex];
      const selectors = tab && TARGETS[tab.type];
      const path = selectors && tabPath(tab);
      if (!path || !info.contentEl) continue;
      const key = pathKey(path);
      const view = [id, tab.id || '', key, generations.get(key) || 0].join('|');
      if (skip?.(view, key)) continue;
      let target = null;
      for (const selector of selectors) {
        target = [...info.contentEl.querySelectorAll(selector)].find(visible) || null;
        if (target) break;
      }
      if (target) out.push({ id, tab, path, key, target, view });
    }
    return out;
  }

  function scheduleScan(delay) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => idle(scan), Math.max(0, delay ?? SCAN_INTERVAL_MS));
  }

  async function captureCandidate(candidate) {
    busy = true;
    const started = performance.now();
    const gen = generations.get(candidate.key) || 0;
    try {
      const shot = await rasterizeLive(candidate.target);
      const ms = performance.now() - started;
      stats.lastMs = Math.round(ms);
      if (ms > HEAVY_MS) heavy.add(candidate.key);
      if (!shot || (generations.get(candidate.key) || 0) !== gen) return null;
      stats.captures += 1;
      return await store(candidate.path, shot.blob, { capturedAt: Date.now(), width: shot.width, height: shot.height, kind: candidate.tab.type });
    } catch {
      stats.failures += 1;
      heavy.add(candidate.key);
      return null;
    } finally {
      busy = false;
    }
  }

  async function scan() {
    try {
      if (busy) { stats.skippedBusy += 1; return; }
      if (!quiet()) { stats.skippedInput += 1; return; }
      const now = Date.now();
      const live = candidates((view, key) => captured.has(view) || heavy.has(key));
      const liveViews = new Set(live.map(c => c.view));
      for (const view of [...firstSeen.keys()]) if (!liveViews.has(view)) firstSeen.delete(view);
      for (const candidate of live) {
        if (!firstSeen.has(candidate.view)) { firstSeen.set(candidate.view, now); continue; }
        if (now - firstSeen.get(candidate.view) < STABLE_MS) continue;
        // 読み込み中・失敗の表示は撮らずに、表示が整ってから撮る（撮影済みにしない）。
        if (candidate.target.matches(NOT_READY) || candidate.target.querySelector(NOT_READY)) continue;
        captured.add(candidate.view);
        await captureCandidate(candidate);
        return; // 1回に1件
      }
      await runOffscreen();
    } finally {
      scheduleScan();
    }
  }

  function requestOffscreen(item, source, el) {
    if (item?.type !== 'page' || !source || typeof source.content !== 'string' || typeof mdToHtml !== 'function') return;
    const key = pathKey(item.path);
    if (!key || heavy.has(key)) return;
    if (offscreenQueued.has(key)) {
      // 描き直しで新しくなったカードへ付け替える
      const job = offscreenQueue.find(entry => entry.key === key);
      if (job) { job.el = el; job.item = item; job.raw = source.content; job.frontmatter = source.frontmatter || ''; }
      return;
    }
    offscreenQueued.add(key);
    offscreenQueue.push({ item, raw: source.content, frontmatter: typeof source.frontmatter === 'string' ? source.frontmatter : '', el, key, gen: generations.get(key) || 0 });
    if (offscreenQueue.length > 200) offscreenQueued.delete(offscreenQueue.shift().key);
    scheduleScan(QUIET_MS);
  }

  function onScreen(el) {
    if (!el?.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  async function runOffscreen() {
    while (offscreenQueue.length) {
      const index = offscreenQueue.findIndex(job => onScreen(job.el));
      if (index < 0) {
        // 画面から外れたカードは見えるまで待たせ、描き直しで外されたカードの要求だけ捨てる。
        for (let i = offscreenQueue.length - 1; i >= 0; i--) {
          if (offscreenQueue[i].el?.isConnected) continue;
          offscreenQueued.delete(offscreenQueue[i].key);
          offscreenQueue.splice(i, 1);
        }
        return;
      }
      const [job] = offscreenQueue.splice(index, 1);
      offscreenQueued.delete(job.key);
      if ((generations.get(job.key) || 0) !== job.gen) continue;
      const known = memory.get(job.key);
      if (known && judge(known, job.item).valid) continue;
      busy = true;
      const started = performance.now();
      try {
        const shot = await rasterizeNote(job.item, job.raw, job.frontmatter);
        const ms = performance.now() - started;
        stats.lastMs = Math.round(ms);
        if (ms > HEAVY_MS) heavy.add(job.key);
        if (shot && (generations.get(job.key) || 0) === job.gen) {
          stats.offscreen += 1;
          await store(job.item.path, shot.blob, { capturedAt: Date.now(), token: versionToken(job.item),
            width: shot.width, height: shot.height, kind: 'page-offscreen' });
        }
      } catch {
        stats.failures += 1;
        heavy.add(job.key);
      } finally {
        busy = false;
      }
      return; // 1回に1件
    }
  }

  async function clear() {
    for (const [, entry] of memory) { try { URL.revokeObjectURL(entry.url); } catch {} }
    memory.clear();
    captured.clear();
    await idb('readwrite', store => { store.clear(); });
  }

  if (typeof window.addEventListener === 'function') {
    const markInput = () => { lastInputAt = Date.now(); };
    // 支援技術からの確定や長押し後のクリックでも、確定した時点から撮影を控える。
    for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'click']) {
      window.addEventListener(type, markInput, { capture: true, passive: true });
    }
    document.addEventListener('scroll', markInput, { capture: true, passive: true });
    // 書き込み・名前変更の知らせは、フォルダパネルが描き直す前に見本の側（MeldexFolderDocumentThumbnails.invalidate）
    // から受け取る（後から登録した受け手では、描き直しが古い画像を先に使ってしまう）。
    window.addEventListener('meldex:dropbox-auth-session-changed', event => {
      if (event?.detail?.connected === false) void clear();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleScan(QUIET_MS); });
    scheduleScan(SCAN_INTERVAL_MS);
  }

  window.MeldexDocumentSnapshots = {
    peek, lookup, watch, requestOffscreen, clear,
    invalidate: (paths, renamed) => onPathsWritten({ paths: Array.isArray(paths) ? paths : [paths], renamed }),
    _judge: judge, _versionToken: versionToken, _pathKey: pathKey, _onPathsWritten: onPathsWritten,
    _scanNow: () => scan(), _stats: () => ({ ...stats, memory: memory.size, busy, queued: offscreenQueue.length }),
    _setLastInputAt: value => { lastInputAt = value; },
    _setPaused: value => { paused = !!value; },
    _rasterizeLive: rasterizeLive,
    _storeForTest: (path, blob, capturedAt) => store(path, blob, { capturedAt, width: 1, height: 1, kind: 'test' }),
  };
})();
