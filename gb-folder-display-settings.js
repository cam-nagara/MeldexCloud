/* フォルダパネルの表示形式・表示設定をフォルダごとに覚える（2026-11-22）。

   - 保存先はフォルダのアイコンと同じ「フォルダ自身のノートの設定欄」（folder_display）。
     本体は /api/folder-display、Cloud版は下の拡張が同じ形の要求を Dropbox 上のノートへ読み書きする。
   - 保存の無いフォルダは、この端末で最後に使っていた全体の値（旧 localStorage の
     folder-layout / folder-display-config / folder-thumbnail-size-px）を初期値として表示する。
     フォルダで変えた値はそのフォルダにだけ保存し、全体の値は書き換えない（自動リンクのファイルごと化と同じ）。
   - 閲覧専用・編集ロック中など保存できないフォルダでは、変えた値をこの画面を閉じるまでだけ使う。
   - フィルタ・検索の条件はフォルダごとにしない（従来どおり端末内の全体の値）。 */
(function (global) {
  'use strict';
  const LAYOUTS = ['grid', 'waterfall', 'hflow', 'vflow', 'list', 'list-small'];
  const BOOL_KEYS = ['showThumb', 'allowThumbResize', 'showName', 'showSize', 'showDate', 'showType', 'showDimensions', 'showRating', 'showTags'];
  const DISPLAY_KEYS = BOOL_KEYS.concat(['tagDisplayLimit']);
  const DISPLAY_DEFAULTS = { showThumb: true, allowThumbResize: true, showName: true, showDate: true, showType: true, showSize: false,
    showDimensions: false, showRating: false, showTags: false };
  const FIELD = 'folder_display';
  const cache = new Map();          // key -> { settings, etag, sessionOnly }
  const loading = new Map();        // key -> Promise
  let current = { path: '', key: '' };
  let saveTimer = 0;
  let saveChain = Promise.resolve();

  function scopeToken() {
    try { return global.MeldexFileIcons?.scope?.() || ''; } catch { return ''; }
  }
  function key(path) {
    return scopeToken() + '\n' + String(path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  function readJson(name, fallback) {
    try { const raw = localStorage.getItem(name); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
  }
  function clampPx(value) {
    const px = Math.round(Number(value));
    return Number.isFinite(px) ? Math.max(48, Math.min(1000, px)) : 120;
  }

  // 保存の無いフォルダの初期値（この端末で最後に使っていた全体の値）。読むだけで書き換えない。
  function globalDefaults() {
    let layout = 'waterfall';
    try { layout = localStorage.getItem('folder-layout') || 'waterfall'; } catch {}
    if (!LAYOUTS.includes(layout)) layout = 'waterfall';
    let px = NaN;
    try { px = parseInt(localStorage.getItem('folder-thumbnail-size-px') || '', 10); } catch {}
    if (!Number.isFinite(px)) {
      let zoom = NaN;
      try { zoom = parseFloat(localStorage.getItem('folder-zoom') || ''); } catch {}
      px = Number.isFinite(zoom) ? zoom * 120 : 120;
    }
    const stored = readJson('folder-display-config', {}) || {};
    const display = { ...DISPLAY_DEFAULTS };
    DISPLAY_KEYS.forEach(name => { if (Object.prototype.hasOwnProperty.call(stored, name)) display[name] = stored[name]; });
    return { layout, thumbnailPx: clampPx(px), display };
  }

  function sanitize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const result = {};
    if (LAYOUTS.includes(raw.layout)) result.layout = raw.layout;
    if (Number.isFinite(Number(raw.thumbnailPx)) && raw.thumbnailPx !== null && typeof raw.thumbnailPx !== 'boolean') {
      result.thumbnailPx = clampPx(raw.thumbnailPx);
    }
    if (raw.display && typeof raw.display === 'object') {
      const display = {};
      BOOL_KEYS.forEach(name => { if (typeof raw.display[name] === 'boolean') display[name] = raw.display[name]; });
      const limit = Number(raw.display.tagDisplayLimit);
      if (Number.isInteger(limit) && limit >= 1 && limit <= 999) display.tagDisplayLimit = limit;
      result.display = display;
    }
    return result;
  }

  function effective(path) {
    const base = globalDefaults();
    const saved = cache.get(key(path))?.settings || null;
    if (!saved) return base;
    return {
      layout: saved.layout || base.layout,
      thumbnailPx: saved.thumbnailPx || base.thumbnailPx,
      display: { ...base.display, ...(saved.display || {}) },
    };
  }

  function hasSaved(path) { return !!cache.get(key(path))?.settings; }

  async function load(path) {
    const id = key(path);
    if (!path) return null;
    if (cache.has(id)) return cache.get(id).settings;
    if (loading.has(id)) return loading.get(id);
    if (typeof apiFetch !== 'function') return null;
    const promise = apiFetch('/folder-display?path=' + encodeURIComponent(path), { silentError: true, foreground: true })
      .then(data => {
        if (!cache.has(id) || !cache.get(id).dirty) {
          cache.set(id, { settings: sanitize(data?.settings), etag: String(data?.etag || ''), sessionOnly: false });
        }
        return cache.get(id).settings;
      })
      .catch(() => {
        // 読めないフォルダ（閲覧不可・Cloud未接続等）は保存なしとして初期値で表示する。
        if (!cache.has(id)) cache.set(id, { settings: null, etag: '', sessionOnly: true });
        return null;
      })
      .finally(() => loading.delete(id));
    loading.set(id, promise);
    return promise;
  }

  // 現在のフォルダの値をフォルダパネルの状態へ反映する（描画はしない）。
  function applyToPanel(path) {
    const value = effective(path);
    try { if (typeof _folderLayout !== 'undefined') _folderLayout = value.layout; } catch {}
    try { if (typeof _folderZoom !== 'undefined') _folderZoom = value.thumbnailPx / 120; } catch {}
    // サブパネルなど独立した面をつないでいる間は、メインのフォルダパネルの表示形式の切替には触らない。
    let independent = false;
    try { independent = typeof _folderIsIndependentSurface === 'function' && _folderIsIndependentSurface(); } catch {}
    if (independent) return value;
    const select = document.getElementById('folder-layout-select');
    if (select) select.value = value.layout;
    global.syncFolderLayoutControl?.();
    global.MeldexCloudMobileExplorer?.syncLayoutFromFolder?.(value.layout);
    return value;
  }

  // フォルダを開く時に呼ぶ。保存済みの値を読み、読めた時点でまだそのフォルダなら状態へ反映する。
  async function activate(path, options = {}) {
    current = { path: path || '', key: key(path) };
    if (!path) return applyToPanel('');
    await load(path);
    if (typeof options.isCurrent === 'function' && !options.isCurrent()) return null;
    if (current.key !== key(path)) return null;
    return applyToPanel(path);
  }

  // 面（メイン／サブパネル）のつなぎ替えで、現在のフォルダだけを合わせる（読み込み・画面への反映はしない）。
  function bind(path) { current = { path: path || '', key: key(path) }; }

  function currentPath() { return current.path; }

  function displayConfig() { return effective(current.path).display; }

  function update(patch) {
    const path = current.path;
    if (!path) return false;
    const id = key(path);
    const next = effective(path);
    if (patch.layout && LAYOUTS.includes(patch.layout)) next.layout = patch.layout;
    if (patch.thumbnailPx !== undefined) next.thumbnailPx = clampPx(patch.thumbnailPx);
    if (patch.display) next.display = { ...next.display, ...sanitize({ display: patch.display }).display };
    const entry = cache.get(id) || { settings: null, etag: '', sessionOnly: false };
    entry.settings = sanitize(next);
    entry.dirty = true;
    entry.rev = (entry.rev || 0) + 1;
    cache.set(id, entry);
    scheduleSave(path, entry);
    return true;
  }

  // 保存する記録は変更した時点のものを持ち回る（起動直後は保存先の識別が変わることがあり、
  // 後で鍵を引き直すと別の記録を見て黙って保存しなかった）。
  let pendingSave = null;
  function scheduleSave(path, entry) {
    clearTimeout(saveTimer);
    if (pendingSave && pendingSave.entry !== entry) {
      const previous = pendingSave;
      saveChain = saveChain.then(() => save(previous.path, previous.entry)).catch(() => {});
    }
    pendingSave = { path, entry };
    saveTimer = setTimeout(() => { saveTimer = 0; flush(); }, 250);
  }

  function flush() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    const job = pendingSave;
    pendingSave = null;
    if (job) saveChain = saveChain.then(() => save(job.path, job.entry)).catch(() => {});
    return saveChain;
  }

  async function save(path, entry) {
    if (!entry || !entry.dirty || typeof apiFetch !== 'function') return;
    // 送った後に変わった値は、この保存の完了で「保存済み」にしない（続けて変えた設定が消えていた）。
    const sentRev = entry.rev || 0;
    const body = () => JSON.stringify({ path, settings: entry.settings, if_match_etag: entry.etag || '' });
    const put = () => apiFetch('/folder-display', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: body(), silentError: true });
    try {
      let result;
      try {
        result = await put();
      } catch (error) {
        if (error?.status !== 409 || error?.payload?.detail?.code === 'folder_display_unsupported') throw error;
        // 他の保存で版が進んでいた。表示の好みは最後の操作を優先し、最新の版で1回だけ保存し直す。
        const fresh = await apiFetch('/folder-display?path=' + encodeURIComponent(path), { silentError: true });
        entry.etag = String(fresh?.etag || '');
        result = await put();
      }
      const previous = entry.etag;
      entry.etag = String(result?.etag || '');
      if ((entry.rev || 0) === sentRev) entry.dirty = false;
      entry.sessionOnly = false;
      global.MeldexFileIcons?.adoptRevision?.(folderNotePath(path), previous, entry.etag);
    } catch (error) {
      if ((entry.rev || 0) === sentRev) entry.dirty = false;
      if (!entry.sessionOnly && typeof showStatus === 'function') {
        showStatus('このフォルダには表示設定を保存できません。画面を閉じるまでだけ使います: '
          + (error?.userMessage || error?.message || error), true);
      }
      entry.sessionOnly = true;
    }
  }

  function folderNotePath(path) {
    const normalized = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return normalized + '/_meldex_folder.json';
  }

  // 保存ファイルを開き直した等で、次に開いた時に読み直す。
  function forget(path) { if (path) cache.delete(key(path)); else cache.clear(); }

  global.MeldexFolderDisplaySettings = {
    DISPLAY_KEYS, LAYOUTS, activate, bind, load, update, flush, effective, hasSaved, displayConfig,
    currentPath, globalDefaults, forget, sanitize,
  };

  // ---- Cloud版（Dropbox）: /folder-display を同じ形で処理する ----
  const FOLDER_SETTINGS_FILE = '_meldex_folder.json';
  const SHEET_OR_CAL_FILES = ['_meldex_sheet.json', '_meldex_calendar.json', '_meldex_sheet.cloud.json', '_meldex_sheet.cloud.manifest.json'];
  function parseFolderJson(text) {
    const raw = String(text || '').replace(/^\uFEFF/, '').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('フォルダの設定欄を読み取れません');
    return parsed;
  }
  function readField(text) {
    const data = parseFolderJson(text);
    if (!Object.prototype.hasOwnProperty.call(data, FIELD)) return null;
    return sanitize(data[FIELD]);
  }
  function readMeta(text) {
    const data = parseFolderJson(text);
    return {
      type: String(data.type || ''),
      hasColumns: !!(data.property_types && typeof data.property_types === 'object'),
      hasRows: !!(data.rows && typeof data.rows === 'object'),
    };
  }
  function writeField(text, settings) {
    const data = parseFolderJson(text);
    const out = {
      fileType: 'meldex-folder',
      type: String(data.type || 'folder') || 'folder',
      schema_version: Number(data.schema_version || 1) || 1,
      ...data,
    };
    out.fileType = 'meldex-folder';
    if (!out.type) out.type = 'folder';
    if (!out.schema_version) out.schema_version = 1;
    out[FIELD] = settings;
    return JSON.stringify(out, null, 2) + '\n';
  }
  function isFolderNote(path) {
    const parts = String(path || '').replace(/\\/g, '/').split('/').filter(Boolean);
    return parts.length >= 1 && parts[parts.length - 1].toLowerCase() === FOLDER_SETTINGS_FILE;
  }
  function preserve(newText, oldText, path) {
    if (!isFolderNote(path) || !String(oldText || '').includes('"' + FIELD + '"')) return newText;
    let previous = null;
    try { previous = readField(oldText); } catch { return newText; }
    if (!previous) return newText;
    try {
      const incoming = parseFolderJson(newText);
      if (Object.prototype.hasOwnProperty.call(incoming, FIELD)) return newText;
      return writeField(newText, previous);
    } catch {
      return newText;
    }
  }
  global.MeldexFolderDisplaySettings.preserve = preserve;

  // ---- フォルダツリー・フォルダパネル共通の一覧の表示設定（2026-12-07 利用者要望） ----
  // 表示設定ポップアップ（ツリー／パネル）の「Dropboxの同期状態マーク」「隠しファイルを表示」。
  // 「サブフォルダの内容を表示」と同じく、この端末の全体の値（localStorage）で、フォルダごとにはしない。
  const SYNC_MARKS_KEY = 'gb:folder-dropbox-sync-marks';   // '0' で隠す。初期値は表示
  const HIDDEN_FILES_KEY = 'gb:folder-show-hidden-files';  // '1' で表示。初期値は隠す
  const SYNC_MARKS_HIDDEN_CLASS = 'gb-hide-dropbox-sync-marks';
  function syncMarksVisible() {
    try { return localStorage.getItem(SYNC_MARKS_KEY) !== '0'; } catch { return true; }
  }
  // 印の有無は文書全体の印（class）だけで切り替え、一覧を読み直さない。
  function applySyncMarksVisibility() {
    try { document.documentElement.classList.toggle(SYNC_MARKS_HIDDEN_CLASS, !syncMarksVisible()); } catch {}
  }
  function setSyncMarksVisible(visible) {
    try { localStorage.setItem(SYNC_MARKS_KEY, visible ? '1' : '0'); } catch {}
    applySyncMarksVisibility();
  }
  // 同期状態の印はデスクトップ版の Dropbox 同期フォルダだけに出る（Cloud版の一覧には無い）。
  function syncMarksAvailable() {
    return global.MeldexRuntimeAdapter?.isBrowserDataMode?.() !== true;
  }
  function hiddenFilesShown() {
    try { return localStorage.getItem(HIDDEN_FILES_KEY) === '1'; } catch { return false; }
  }
  function setHiddenFilesShown(shown) {
    try { localStorage.setItem(HIDDEN_FILES_KEY, shown ? '1' : '0'); } catch {}
  }
  // 隠し項目は、既存の一覧の判定と同じく名前が「.」「_」で始まるもの（「.」で始まるものは保護対象のため、
  // 表示をオンにしても一覧には出ない。実際に出るのは「_」で始まる管理用の項目）。
  function isHiddenPath(path) {
    const name = String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    return name.startsWith('.') || name.startsWith('_');
  }
  // フォルダツリー・フォルダパネルの一覧の要求（/browse・/browse-page）に付ける。オフの時は何も付けない（要求の形を変えない）。
  function browseParam() { return hiddenFilesShown() ? '&show_hidden=true' : ''; }
  applySyncMarksVisibility();
  global.MeldexFolderListingPrefs = {
    SYNC_MARKS_KEY, HIDDEN_FILES_KEY, SYNC_MARKS_HIDDEN_CLASS,
    syncMarksVisible, setSyncMarksVisible, syncMarksAvailable, applySyncMarksVisibility,
    hiddenFilesShown, setHiddenFilesShown, isHiddenPath, browseParam,
  };
  const UNSUPPORTED = new Set(['database', 'settings-db', 'calendar-db', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'chart', 'graph',
    'board', 'calendar', 'scenario', 'scriptnote', 'timer', 'form-app', 'map', 'chat']);
  const extensions = global.__MeldexPwaDataAccessExtensions;
  if (Array.isArray(extensions)) extensions.push(async ({ pathname, method, url, body }) => {
    const internals = global.__MeldexPwaDataAccessInternals;
    if (pathname !== '/folder-display' || !['GET', 'PUT'].includes(method)) return internals?.NOT_HANDLED;
    const provider = await internals._requirePwaProvider(method === 'PUT' ? 'readwrite' : 'read');
    const token = scopeToken();
    const requireScope = () => {
      if (global.MeldexFileIcons?.matchesScope && !global.MeldexFileIcons.matchesScope(token, provider)) {
        throw new Error('保存先が変わりました。フォルダを開き直してください');
      }
    };
    const path = internals._normalizeFolderPath(method === 'PUT' ? body?.path : url.searchParams.get('path'));
    if (!path) throw new Error('path は必須です');
    const entry = await internals._resolveEntryHandle(provider, path);
    if (!entry) throw new Error('フォルダが見つかりません');
    if (entry.kind !== 'directory') throw new Error('フォルダではありません');
    for (const marker of SHEET_OR_CAL_FILES) {
      if (await internals._resolveEntryHandle(provider, internals._joinPath(path, marker))) {
        if (method === 'GET') return { ok: true, path, settings: null, etag: '' };
        const error = new Error('このフォルダには表示設定を保存できません');
        error.status = 409;
        error.payload = { detail: { code: 'folder_display_unsupported' } };
        throw error;
      }
    }
    const note = internals._joinPath(path, FOLDER_SETTINGS_FILE);
    const noteExists = !!await internals._resolveEntryHandle(provider, note);
    requireScope();
    const loaded = noteExists ? await global.MeldexDataAccess.requestJson('/file?path=' + encodeURIComponent(note)) : { content: '', etag: '' };
    requireScope();
    if (method === 'GET') return { ok: true, path, settings: readField(loaded.content), etag: loaded.etag || '' };
    if (!Object.prototype.hasOwnProperty.call(body || {}, 'if_match_etag')) throw new Error('再読込してから変更してください');
    if ((body.if_match_etag || '') !== (loaded.etag || '')) {
      const error = new Error('他の編集が保存されています');
      error.status = 409;
      error.payload = { detail: { code: 'folder_display_conflict', etag: loaded.etag || '' } };
      throw error;
    }
    const meta = readMeta(loaded.content);
    if (UNSUPPORTED.has(meta.type) || meta.hasColumns || meta.hasRows) {
      const error = new Error('このフォルダには表示設定を保存できません');
      error.status = 409;
      error.payload = { detail: { code: 'folder_display_unsupported' } };
      throw error;
    }
    const settings = sanitize(body.settings) || {};
    const content = writeField(loaded.content, settings);
    const saved = await global.MeldexDataAccess.requestJson('/file?path=' + encodeURIComponent(note), {
      method: 'PUT',
      body: { content, if_match_etag: loaded.etag || '', create_only: !noteExists, _file_icon_write: true, _file_icon_scope: token },
    });
    return { ...saved, ok: true, settings };
  });
})(window);
