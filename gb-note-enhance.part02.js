// === 後方互換エイリアス（他モジュール・HTML からの呼び出しを壊さない） ===
function applyFileTheme(theme) { return applyFileStyle(theme); }
function applyFileThemeToPanel(theme, panelId) { return applyFileStyleToPanel(theme, panelId); }
function clearFileTheme() { return clearFileStyle(); }
function saveFileThemePreset(name, theme) { return saveFileStylePreset(name, theme); }
function _parseFileThemeFromFrontmatter(fmStr) { return _parseFileStyleFromFrontmatter(fmStr); }
function _getFileThemePresets() { return _getFileStylePresets(); }
function _getCurrentFileTheme() { return _getCurrentFileStyle(); }

function _saveFileTheme(theme) {
  const ctx = _getCurrentFileStyleContext();
  if (ctx === 'scriptnote') {
    const ed = _getScriptNoteEditorForFileStyle();
    if (!ed?.doc) return;
    if (!ed.doc.editor) ed.doc.editor = {};
    Object.keys(ed.doc.editor).forEach((key) => {
      if (_SCRIPTNOTE_REMOVED_FILE_STYLE_KEYS.includes(key) || _isScriptnoteFileStyleKey(key)) delete ed.doc.editor[key];
    });
    const next = _filterScriptnoteFileStyle(theme);
    Object.entries(_SCRIPTNOTE_FILE_STYLE_DEFAULTS).forEach(([key, value]) => {
      if (next[key] === undefined) ed.doc.editor[key] = value;
    });
    Object.entries(next).forEach(([key, value]) => {
      ed.doc.editor[key] = value;
    });
    if (typeof ed._render === 'function') ed._render();
    if (typeof ed._markDirty === 'function') ed._markDirty();
    _refreshCurrentFileStyleUi(ctx);
    return;
  }
  const view = state?.view || '';
  if (view === 'folder') {
    _saveFolderFileStyle(theme);
  } else if (view === 'page') {
    return _saveFileThemeToNoteFrontmatter(theme);
  } else if (view === 'board') {
    // キャンバスのフロントマター保存はbdSave()に委ねる（bd._fileStyleを設定）
    if (typeof bd !== 'undefined') {
      bd._fileStyle = (theme && Object.keys(theme).length > 0) ? theme : null;
      bd.dirty = true;
      if (typeof bdSave === 'function') bdSave();
    }
  } else if (_isDbFileStyleView(view)) {
    _saveFileThemeToDbFolderNote(theme);
  }
}

let _dbFolderNoteStyleSaveQueue = Promise.resolve();
const _dbFileStyleWrites = new Map();

function _dbFileStyleWriteKey(path) {
  return String(path || '').replace(/\\/g, '/').toLocaleLowerCase();
}

function _dbFileStyleHasUnsavedChanges(path = state?.currentDbPath) {
  const key = _dbFileStyleWriteKey(path);
  if (_dbFileStyleWriteKey(state?.currentDbPath) === key && state.dbMetadata?.__chipThemeMigrationPending) return true;
  const write = _dbFileStyleWrites.get(key);
  if (!write) return false;
  const current = _dbFileStyleWriteKey(state?.currentDbPath) === key && state.dbMetadata === write.metadata
    ? state.dbMetadata?.style || state.dbMetadata?.theme
    : (write.latestOptimistic ? write.latest : write.saved);
  return JSON.stringify(_cloneFileStyleObject(current)) !== JSON.stringify(write.saved);
}

function _syncDbMetadataFileStyle(theme, dbPath = state?.currentDbPath) {
  const normalize = value => String(value || '').replace(/\\/g, '/').toLocaleLowerCase();
  const path = normalize(dbPath);
  if (!path) return;
  const metadata = new Set();
  if (normalize(state?.currentDbPath) === path && state?.dbMetadata) metadata.add(state.dbMetadata);
  if (typeof _dbPaneContextsForPath === 'function') {
    _dbPaneContextsForPath(dbPath).forEach(ctx => {
      if (!ctx.destroyed && normalize(ctx.dbPath) === path && ctx.dbMetadata) metadata.add(ctx.dbMetadata);
    });
  }
  metadata.forEach(meta => {
    if (theme && Object.keys(theme).length > 0) meta.style = _cloneFileStyleObject(theme);
    else delete meta.style;
    delete meta.theme;
  });
  if (typeof _invalidateDbMetadataCache === 'function') _invalidateDbMetadataCache(dbPath);
}

const _noteFileStyleWrites = new WeakMap();
function _waitForNoteFileStyleWrites(pc) {
  return _noteFileStyleWrites.get(pc)?.queue || Promise.resolve();
}
function _noteFileStyleSaveOwnsMarkdown(pc, markdown) {
  const write = _noteFileStyleWrites.get(pc);
  return !!write?.pending && write.path === pc?.dataset?.path && write.latestMarkdown === markdown;
}

async function _saveFileThemeToNoteFrontmatter(theme) {
  const pc = window.GBEditorHost?.element('page-content') || document.getElementById('page-content');
  if (!pc || !pc.dataset.path) return false;
  const statusFn = (msg) => { if (typeof showStatus === 'function') showStatus(msg, true); };
  if (pc.dataset.loadFailed === '1') {
    statusFn('ノートを読み込めていないため、書式を保存できません');
    return false;
  }
  if (pc.contentEditable === 'false') {
    statusFn('ロック中または読み取り専用のため、書式を変更できません');
    return false;
  }
  const path = pc.dataset.path;
  let fmStr = pc.dataset.frontmatter || '';
  // 書込時は必ず style: に統一し、旧 theme: ブロックは除去する（同ファイル内の重複防止）
  fmStr = fmStr.replace(/^theme:[ \t]*\n(?:[ \t]+--[^\n]+\n?)*/m, '');
  const styleYaml = _fileStyleToYaml(theme);
  if (styleYaml) {
    if (_fileStyleBlockRegex().test(fmStr)) {
      fmStr = fmStr.replace(_fileStyleBlockRegex(), styleYaml);
    } else if (fmStr.startsWith('---')) {
      fmStr = fmStr.replace(/\r?\n---\r?\n?$/, '\n' + styleYaml + '---\n');
    } else {
      fmStr = '---\n' + styleYaml + '---\n';
    }
  } else {
    fmStr = fmStr.replace(_fileStyleBlockRegex(), '');
    if (fmStr.replace(/---\r?\n\s*---\r?\n?/, '').trim() === '') fmStr = '';
  }
  pc.dataset.frontmatter = fmStr;
  pc.dispatchEvent(new Event('input'));
  const markdown = _noteMarkdownFromEditor(pc);
  const snapshot = _cloneFileStyleObject(theme);
  let write = _noteFileStyleWrites.get(pc);
  if (!write || write.path !== path) {
    write = { path, saved: _cloneFileStyleObject(_parseFileStyleFromFrontmatter(pc.dataset.lastSavedMd || '')), pending: 0 };
    _noteFileStyleWrites.set(pc, write);
  }
  write.pending += 1;
  write.latestMarkdown = markdown;
  // 保存要求はここで既存の文書キューへ渡す。後で古い本文を再送しない。
  const saving = typeof _runNoteAutoSave === 'function'
    ? _runNoteAutoSave(pc, path, { skipHistory: true }) : Promise.resolve({ outcome: 'saved' });
  const outcome = Promise.resolve(saving).then(value => ({ value }), error => ({ error }));
  const saveTask = async () => {
    const before = _cloneFileStyleObject(write.saved);
    const result = await outcome;
    if (result.error) throw result.error;
    if (!['saved', 'unchanged'].includes(result.value?.outcome)) return false;
    write.saved = _cloneFileStyleObject(snapshot);
    return { fileStyleBefore: before, fileStyleAfter: _cloneFileStyleObject(snapshot) };
  };
  // 履歴の確定だけを操作順に並べ、古い応答でも直前の操作を取り消せるようにする。
  write.queue = (write.queue || Promise.resolve()).catch(() => {}).then(saveTask);
  return write.queue.finally(() => {
    write.pending -= 1;
    if (!write.pending && _noteFileStyleWrites.get(pc) === write
      && JSON.stringify(_cloneFileStyleObject(_parseFileStyleFromFrontmatter(pc.dataset.frontmatter || ''))) === JSON.stringify(write.saved)) {
      _noteFileStyleWrites.delete(pc);
    }
  });
}

function _saveFileThemeToDbFolderNote(theme, options = {}) {
  const dbPath = state?.currentDbPath;
  if (!dbPath) return Promise.resolve();
  const themeSnapshot = _cloneFileStyleObject(theme);
  const key = _dbFileStyleWriteKey(dbPath);
  let write = _dbFileStyleWrites.get(key);
  if (!write || (!write.pending && write.metadata !== state.dbMetadata)) {
    write = { saved: _cloneFileStyleObject(state.dbMetadata?.style || state.dbMetadata?.theme),
      metadata: state.dbMetadata, generation: 0, pending: 0 };
    _dbFileStyleWrites.set(key, write);
  }
  const generation = ++write.generation;
  write.pending += 1;
  write.latest = themeSnapshot;
  write.latestOptimistic = !!options.optimistic;
  // 次の入力は保存応答を待たず、今入力した値を基にする。
  // 古い応答で新しい入力を巻き戻さず、保存失敗時も再試行できる値を保持する。
  if (options.optimistic) _syncDbMetadataFileStyle(themeSnapshot, dbPath);
  const saveTask = async () => {
    const before = _cloneFileStyleObject(write.saved);
    try {
      // テーマだけを原子的に更新し、並行する表示設定や本文の保存を保全する。
      await apiPut('/db-metadata?path=' + encodeURIComponent(dbPath), {
        style: Object.keys(themeSnapshot).length ? themeSnapshot : null,
        theme: null,
      });
      write.saved = _cloneFileStyleObject(themeSnapshot);
      if (themeSnapshot.__chipTypeMigration && write.metadata) delete write.metadata.__chipThemeMigrationPending;
      if (write.generation === generation) _syncDbMetadataFileStyle(themeSnapshot, dbPath);
      showStatus('シートのテーマを保存しました');
      return { fileStyleBefore: before, fileStyleAfter: _cloneFileStyleObject(themeSnapshot) };
    } catch (e) {
      if (options.rollbackOnFailure && write.generation === generation) _syncDbMetadataFileStyle(before, dbPath);
      showStatus(options.optimistic && !options.rollbackOnFailure
        ? 'テーマ保存に失敗しました。未保存の設定を保持しています。テーマの操作メニューから「保存」で再試行できます'
        : 'テーマ保存に失敗しました', true);
      throw e;
    } finally {
      write.pending -= 1;
      if (!write.pending && write.generation === generation && !_dbFileStyleHasUnsavedChanges(dbPath)) {
        _dbFileStyleWrites.delete(key);
      }
    }
  };
  _dbFolderNoteStyleSaveQueue = _dbFolderNoteStyleSaveQueue.catch(() => {}).then(saveTask);
  return _dbFolderNoteStyleSaveQueue;
}

// ============================================================
// 5. コピーボタン（コードブロック・コールアウト）
// ============================================================
function _noteEnhanceRenderIcon(name, size = 14, fallback = '') {
  return typeof lucide === 'function' ? lucide(name, size) : fallback;
}

function _noteEnhanceSetCopyButtonIcon(btn, name, label) {
  if (!btn) return;
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.innerHTML = _noteEnhanceRenderIcon(name, 14, label);
}

function _initCopyButton() {
  document.addEventListener('mouseover', (e) => {
    const codeBlock = e.target.closest('#page-content pre, #entity-freetext pre');
    const callout = e.target.closest('#page-content .callout-block, #entity-freetext .callout-block');
    const target = codeBlock || callout;
    if (!target) return;
    if (target.querySelector('.copy-btn')) return;

    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.type = 'button';
    btn.dataset.e2eId = codeBlock ? 'note-copy-button-code' : 'note-copy-button-callout';
    btn.contentEditable = 'false';
    _noteEnhanceSetCopyButtonIcon(btn, 'copy', 'コピー');
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      const text = codeBlock
        ? (codeBlock.querySelector('code')?.textContent || codeBlock.textContent)
        : (callout.querySelector('.callout-body')?.textContent || callout.textContent);
      try {
        await navigator.clipboard.writeText(text);
        _noteEnhanceSetCopyButtonIcon(btn, 'check', 'コピーしました');
        setTimeout(() => { _noteEnhanceSetCopyButtonIcon(btn, 'copy', 'コピー'); }, 1500);
      } catch {
        _noteEnhanceSetCopyButtonIcon(btn, 'copy', 'コピー');
        showStatus('コピーできませんでした。もう一度お試しください。', true);
      }
    });

    target.style.position = 'relative';
    target.appendChild(btn);
  });

  document.addEventListener('mouseout', (e) => {
    const target = e.target.closest('pre, .callout-block');
    if (!target) return;
    const related = e.relatedTarget;
    if (target.contains(related)) return;
    const btn = target.querySelector('.copy-btn');
    if (btn) btn.remove();
  });
}
_initCopyButton();

// タッチ対応: touchstart でもコピーボタン表示
document.addEventListener('touchstart', (e) => {
  const target = e.target.closest('#page-content pre, #entity-freetext pre, #page-content .callout-block, #entity-freetext .callout-block');
  if (!target || target.querySelector('.copy-btn')) return;
  // 既存のmouseoverと同じボタン生成ロジックをトリガー
  target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
}, { passive: true });

// ============================================================
// 1b. ファイルスタイル適用ヘルパー（分割サイズ調整のため後続チャンクに配置）
// ============================================================
const _FILE_STYLE_APPLIED_DATASET_KEY = 'fileStyleAppliedVars';

function _fileStyleOsAccentKey() {
  return typeof _FILE_STYLE_USE_OS_ACCENT_KEY !== 'undefined' ? _FILE_STYLE_USE_OS_ACCENT_KEY : '__useOsAccentColor';
}

function _fileStyleUsesOsAccent(style) {
  const value = style?.[_fileStyleOsAccentKey()];
  return value === true || value === 1 || value === '1' || value === 'true';
}

function _fileStyleLocalCustomThemeId() {
  return typeof _FILE_STYLE_LOCAL_CUSTOM_THEME_ID !== 'undefined'
    ? _FILE_STYLE_LOCAL_CUSTOM_THEME_ID
    : '__fileCustomTheme';
}

function _fileStyleIsLocalCustomTheme(style) {
  const themeId = style?.[_FILE_STYLE_THEME_ID_KEY] || style?.themeId || '';
  return String(themeId || '') === _fileStyleLocalCustomThemeId();
}

let _fileStyleOsAccentRefreshPromise = null;
function _ensureFileStyleOsAccentColor() {
  if (_fileStyleOsAccentRefreshPromise || typeof MeldexThemeManager === 'undefined'
    || MeldexThemeManager.getOsAccentColor?.() || typeof MeldexThemeManager.refreshOsAccentColor !== 'function') return;
  // 共通テーマのOS色がOFFでも、ファイル側のONは再起動後に取得する。
  // 1画面で繰り返し適用されても、取得要求は1回にまとめる。
  _fileStyleOsAccentRefreshPromise = Promise.resolve().then(() => MeldexThemeManager.refreshOsAccentColor())
    .catch(() => null).then(() => {
      let ctx = typeof _getCurrentFileStyleContext === 'function' ? _getCurrentFileStyleContext() : null;
      if (!ctx && window.isCalendarStyleContextActive?.()) ctx = 'calendar';
      if (!ctx || typeof _fsGetStyleForContext !== 'function' || !_fileStyleUsesOsAccent(_fsGetStyleForContext(ctx))) return;
      // 応答中に対象が変わっていても、現在開いているファイルだけを読み直す。
      if (typeof _fsApplyCurrentStyleRuntime === 'function') _fsApplyCurrentStyleRuntime(ctx);
      if (typeof _fsRefreshThemePanels === 'function') _fsRefreshThemePanels(ctx);
    });
}

function _applyFileStyleOsAccentVars(vars) {
  if (typeof MeldexThemeManager === 'undefined') return;
  _ensureFileStyleOsAccentColor();
  const accent = typeof MeldexThemeManager.getOsAccentColor === 'function' ? MeldexThemeManager.getOsAccentColor() : '';
  const text = typeof MeldexThemeManager.getOsAccentTextColor === 'function' ? MeldexThemeManager.getOsAccentTextColor() : '';
  vars['--theme-os-accent'] = accent || 'AccentColor';
  vars['--theme-os-accent-text'] = text || 'AccentColorText';
  const accentCss = 'var(--theme-os-accent, AccentColor)';
  const textCss = 'var(--theme-os-accent-text, AccentColorText)';
  (MeldexThemeManager.THEME_OS_ACCENT_STYLE_KEYS || []).forEach(key => { vars[key] = accentCss; });
  (MeldexThemeManager.THEME_OS_ACCENT_TEXT_STYLE_KEYS || []).forEach(key => { vars[key] = textCss; });
}

function _fileStyleThemeVars(style) {
  const themeId = style?.[_FILE_STYLE_THEME_ID_KEY] || style?.themeId || '';
  const useOsAccent = _fileStyleUsesOsAccent(style);
  if (_fileStyleIsLocalCustomTheme(style)) {
    const vars = {};
    if (useOsAccent) {
      _applyFileStyleOsAccentVars(vars);
      const colors = typeof MeldexThemeManager !== 'undefined' && typeof MeldexThemeManager.getOsAccentThemeColorSet === 'function'
        ? MeldexThemeManager.getOsAccentThemeColorSet()
        : [];
      if (Array.isArray(colors) && colors.length) {
        for (let i = 0; i < 10; i += 1) vars[`--theme-palette-${i}`] = colors[i % colors.length];
      } else {
        for (let i = 0; i < 10; i += 1) vars[`--theme-palette-${i}`] = 'var(--theme-os-accent, AccentColor)';
      }
    }
    return vars;
  }
  if (typeof MeldexThemeManager === 'undefined') return {};
  const themeDef = themeId && typeof MeldexThemeManager.getThemeById === 'function' ? MeldexThemeManager.getThemeById(themeId) : null;
  const vars = typeof MeldexThemeManager.getThemeStyleVars === 'function' && themeDef
    ? MeldexThemeManager.getThemeStyleVars(themeDef) : { ...(themeDef?.ui?.cssVars || {}) };
  if (useOsAccent) {
    _applyFileStyleOsAccentVars(vars);
  }
  if (typeof MeldexThemeManager.getThemeColorSet === 'function') {
    const colors = useOsAccent
      ? (typeof MeldexThemeManager.getOsAccentThemeColorSet === 'function' ? MeldexThemeManager.getOsAccentThemeColorSet() : [])
      : (themeDef ? MeldexThemeManager.getThemeColorSet(themeDef, { ignoreOsAccent: true }) : []);
    if (Array.isArray(colors) && colors.length) {
      for (let i = 0; i < 10; i += 1) vars[`--theme-palette-${i}`] = colors[i % colors.length];
    }
    if (useOsAccent && (!Array.isArray(colors) || !colors.length)) {
      for (let i = 0; i < 10; i += 1) vars[`--theme-palette-${i}`] = 'var(--theme-os-accent, AccentColor)';
    }
  }
  return vars;
}

function _fileStyleCssVars(style) {
  const vars = {};
  if (!style || typeof style !== 'object') return vars;
  Object.entries(style).forEach(([key, value]) => {
    if (!key.startsWith('--') || value === undefined || value === null || value === '') return;
    if (_fileStyleUsesOsAccent(style) && key.startsWith('--theme-palette-')) return;
    if (_fileStyleIsCommonIntegratedKey(key)) return;
    vars[key] = typeof normalizeStyleSettingValue === 'function' ? normalizeStyleSettingValue(key, value) : value;
  });
  return vars;
}

function _fileStyleIsCommonIntegratedKey(key) {
  if (typeof COMMON_THEME_SURFACE_STYLE_KEYS !== 'undefined' && COMMON_THEME_SURFACE_STYLE_KEYS.has(key)) return true;
  if (typeof COMMON_THEME_SCROLLBAR_STYLE_KEYS !== 'undefined' && COMMON_THEME_SCROLLBAR_STYLE_KEYS.has(key)) return true;
  return false;
}

function _expandFileStyleVars(style, panelId) {
  const themeVars = _fileStyleCssVars(_fileStyleThemeVars(style));
  const styleVars = _fileStyleCssVars(style);
  const vars = { ...themeVars, ...styleVars };
  const bodyKey = { 'page-content': '--page-text-bg', 'folder-view': '--fv-panel-bg', 'db-view-container': '--db-row-bg', scriptnote: '--sn2-page-bg' }[panelId];
  if (bodyKey && vars['--content-bg']) vars[bodyKey] = 'var(--content-bg)';
  if (_fileStyleUsesOsAccent(style) && typeof _applyFileStyleOsAccentVars === 'function') {
    _applyFileStyleOsAccentVars(vars);
  }
  const hasStyle = (key) => Object.prototype.hasOwnProperty.call(styleVars, key);
  const hasTheme = (key) => Object.prototype.hasOwnProperty.call(themeVars, key);
  const alias = (sourceKey, targetKeys) => {
    if (hasStyle(sourceKey)) {
      targetKeys.forEach((targetKey) => {
        if (_fileStyleIsCommonIntegratedKey(targetKey)) return;
        if (!hasStyle(targetKey)) vars[targetKey] = styleVars[sourceKey];
      });
    } else if (hasTheme(sourceKey)) {
      targetKeys.forEach((targetKey) => {
        if (_fileStyleIsCommonIntegratedKey(targetKey)) return;
        if (!hasStyle(targetKey) && !hasTheme(targetKey)) vars[targetKey] = themeVars[sourceKey];
      });
    }
  };
  const isPage = panelId === 'page-content' || Object.keys(vars).some(key => key.startsWith('--page-'));
  if (isPage) {
    alias('--page-bg', ['--page-text-bg']);
    alias('--page-fg', ['--page-text-fg']);
    alias('--page-heading-color', [
      '--page-h1-fg', '--page-h2-fg', '--page-h3-fg',
      '--page-h4-fg', '--page-h5-fg', '--page-h6-fg',
    ]);
  }
  const isDb = panelId === 'db-view-container' || Object.keys(vars).some(key => key.startsWith('--db-'));
  if (isDb) {
    alias('--db-header-bg', ['--db-th-bg']);
    alias('--db-row-bg', ['--db-cell-bg', '--db-entity-bg']);
    alias('--db-border-color', ['--db-grid-border']);
  }
  return vars;
}

// ============================================================
// 6. テーブル操作（セル編集・行列追加・右クリック削除）
// ============================================================
function _ensureTableRowDragHandle() {
  let handle = document.getElementById('table-row-drag-handle');
  if (handle) return handle;
  handle = document.createElement('div');
  handle.id = 'table-row-drag-handle';
  // 縦書きではグリップだけを回せるよう内側の span へ入れる。
  handle.innerHTML = '<span class="block-drag-handle-glyph">⠿</span>';
  handle.draggable = true;
  handle.setAttribute('contenteditable', 'false');
  handle.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;cursor:grab;opacity:0;transition:opacity 0.15s;color:var(--page-table-control-fg,var(--fg2));font-size:15px;display:flex;align-items:center;justify-content:center;z-index:10000;user-select:none;pointer-events:none;background:var(--page-table-control-bg,var(--bg2));border:var(--page-table-control-border-width,1px) solid var(--page-table-control-border,var(--border));border-radius:4px;';
  document.body.appendChild(handle);
  // 見えていない間はクリックを受け取らない（2026-12-03）。以前は透明のまま左上（0,0）や最後の行の横に残って
  // クリックを受け取り、単独のノートではツールバーのメインメニューボタンの左上が押せなかった。
  const setHandleShown = (shown) => {
    handle.style.opacity = shown ? '1' : '0';
    handle.style.pointerEvents = shown ? 'auto' : 'none';
  };

  const axisOf = (el) => {
    const wm = window.MeldexNoteWritingMode;
    const host = el && el.closest ? el.closest('[contenteditable]') : null;
    return (wm && typeof wm.axis === 'function') ? wm.axis(host) : null;
  };
  const isVertical = (el) => !!axisOf(el)?.vertical;

  const rowSelector = '#page-content table tr, #entity-freetext table tr';
  let dropRow = null;
  let dropBefore = false;
  const clearDropMarker = () => {
    if (dropRow) dropRow.style.boxShadow = '';
    dropRow = null;
  };
  const positionHandle = (row) => {
    const rect = row.getBoundingClientRect();
    const z = (typeof _getZoom === 'function' ? _getZoom() : 1) || 1;
    const vertical = isVertical(row);
    handle.classList.toggle('is-note-vertical', vertical);
    if (vertical) {
      handle.style.left = ((rect.left + Math.max(0, (rect.width - 18) / 2)) / z) + 'px';
      handle.style.top = ((rect.top - 22) / z) + 'px';
      return;
    }
    handle.style.top = ((rect.top + Math.max(0, (rect.height - 18) / 2)) / z) + 'px';
    handle.style.left = ((rect.left - 22) / z) + 'px';
  };
  const cleanupDrag = () => {
    document.removeEventListener('dragover', onTableRowOver, true);
    clearDropMarker();
    if (handle._dragRow) {
      handle._dragRow.style.opacity = '';
      handle._dragRow = null;
    }
    dropBefore = false;
    if (!handle.matches(':hover')) setHandleShown(false);
  };
  const rowAtPoint = (point, table) => {
    if (!table) return null;
    const ax = axisOf(table);
    const vertical = !!ax?.vertical;
    const coord = vertical ? point.x : point.y;
    const lo = (r) => vertical ? r.left : r.top;
    const hi = (r) => vertical ? r.right : r.bottom;
    let nearest = null;
    let nearestDistance = Infinity;
    for (const row of Array.from(table.querySelectorAll('tr'))) {
      const rect = row.getBoundingClientRect();
      if (coord >= lo(rect) && coord <= hi(rect)) return row;
      const distance = Math.min(Math.abs(coord - lo(rect)), Math.abs(coord - hi(rect)));
      if (distance < nearestDistance) {
        nearest = row;
        nearestDistance = distance;
      }
    }
    const rect = table.getBoundingClientRect();
    return coord >= lo(rect) && coord <= hi(rect) ? nearest : null;
  };
  const isDropBefore = (target, e) => {
    const rect = target.getBoundingClientRect(); // vertical-rl は右側が文書順の先頭。
    return isVertical(target) ? e.clientX > rect.left + rect.width / 2 : e.clientY < rect.top + rect.height / 2;
  };
  const dropMarkerShadow = (target, before) => {
    const w = 'var(--page-drag-guide-width, 2px)';
    const c = 'var(--page-drag-guide-color, var(--accent))';
    if (isVertical(target)) return before ? `inset calc(-1 * ${w}) 0 0 ${c}` : `inset ${w} 0 0 ${c}`;
    return before ? `inset 0 ${w} 0 ${c}` : `inset 0 calc(-1 * ${w}) 0 ${c}`;
  };
  const rowFromDragEvent = (e, dragRow) => {
    let target = e.target?.closest?.(rowSelector) || null;
    if (!target && typeof document.elementFromPoint === 'function') {
      const prevPointerEvents = handle.style.pointerEvents;
      handle.style.pointerEvents = 'none';
      try {
        target = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(rowSelector) || null;
      } finally {
        handle.style.pointerEvents = prevPointerEvents;
      }
    }
    return target || rowAtPoint({ x: e.clientX, y: e.clientY }, dragRow?.closest?.('table'));
  };

  document.addEventListener('mousemove', (e) => {
    if (handle._dragRow) return;
    if (e.target === handle || handle.contains(e.target)) return;
    const row = e.target.closest(rowSelector);
    if (!row) {
      setHandleShown(false);
      handle._targetRow = null;
      return;
    }
    handle._targetRow = row;
    positionHandle(row);
    setHandleShown(true);
  });

  handle.addEventListener('dragstart', (e) => {
    const row = handle._targetRow;
    if (!row) {
      e.preventDefault();
      return;
    }
    handle._dragRow = row;
    document.addEventListener('dragover', onTableRowOver, true);
    row.style.opacity = '0.35';
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'table-row');
  });

  function onTableRowOver(e) {
    const dragRow = handle._dragRow;
    if (!dragRow) return;
    e.preventDefault();
    e.stopPropagation();
    const target = rowFromDragEvent(e, dragRow);
    if (!target || target === dragRow || target.closest('table') !== dragRow.closest('table')) {
      clearDropMarker();
      return;
    }
    dropBefore = isDropBefore(target, e);
    if (dropRow && dropRow !== target) dropRow.style.boxShadow = '';
    dropRow = target;
    dropRow.style.boxShadow = dropMarkerShadow(target, dropBefore);
  }

  document.addEventListener('drop', (e) => {
    const dragRow = handle._dragRow;
    if (!dragRow) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const target = rowFromDragEvent(e, dragRow);
    if (!target || target === dragRow || target.closest('table') !== dragRow.closest('table')) {
      cleanupDrag();
      return;
    }
    const pc = dragRow.closest('#page-content, #entity-freetext');
    const beforeHtml = pc ? pc.innerHTML : '';
    _noteTablePushCustomUndo(pc);
    const shouldDropBefore = isDropBefore(target, e);
    if (shouldDropBefore) target.before(dragRow);
    else target.after(dragRow);
    _noteTableDispatchInput(pc, beforeHtml);
    cleanupDrag();
  }, true);

  handle.addEventListener('dragend', cleanupDrag);
  handle.addEventListener('mouseleave', (e) => {
    if (handle._dragRow) return;
    if (e.relatedTarget && (e.relatedTarget.closest?.('#page-content table, #entity-freetext table') || e.relatedTarget === handle)) return;
    setHandleShown(false);
  });
  return handle;
}

function _noteTableInsertRowNear(cell, where, editable = _noteTableEditable(cell?.closest?.('table'))) {
  const row = cell?.parentElement;
  if (!row) return null;
  if (!_noteTableCanEdit(editable)) return null;
  const colIdx = Math.max(0, _noteTableColumnIndex(cell));
  const beforeHtml = editable ? editable.innerHTML : '';
  const colCount = Math.max(row.children.length, 1);
  const newRow = document.createElement('tr');
  _noteTablePushCustomUndo(editable);
  for (let i = 0; i < colCount; i += 1) {
    const tag = row.children[i]?.tagName?.toLowerCase() === 'th' ? 'th' : 'td';
    newRow.appendChild(document.createElement(tag));
  }
  if (where === 'before') row.before(newRow);
  else row.after(newRow);
  _noteTableDispatchInput(editable, beforeHtml);
  return newRow.children[Math.min(colIdx, newRow.children.length - 1)] || newRow.firstElementChild;
}

function _noteTableInsertColumnNear(cell, where, editable = _noteTableEditable(cell?.closest?.('table'))) {
  const table = cell?.closest?.('table');
  const row = cell?.parentElement;
  if (!table || !row) return null;
  if (!_noteTableCanEdit(editable)) return null;
  const colIdx = Math.max(0, _noteTableColumnIndex(cell));
  const targetColIdx = where === 'before' ? colIdx : colIdx + 1;
  const beforeHtml = editable ? editable.innerHTML : '';
  let selected = null;
  _noteTablePushCustomUndo(editable);
  _noteTableInsertColgroupColumn(table, targetColIdx);
  table.querySelectorAll('tr').forEach((tr, rowIndex) => {
    const newCell = _noteTableNewCellForRow(tr, rowIndex);
    const ref = tr.children[colIdx];
    if (where === 'before') {
      if (ref) ref.before(newCell);
      else tr.appendChild(newCell);
    } else if (ref?.nextElementSibling) {
      ref.nextElementSibling.before(newCell);
    } else {
      tr.appendChild(newCell);
    }
    if (tr === row) selected = newCell;
  });
  _noteTableSyncCellWidthsFromColgroup(table);
  _noteTableDispatchInput(editable, beforeHtml);
  return selected;
}

// 確認ダイアログの間に編集ロック・読み取り専用化や再描画が起きた場合は、
// 削除を中止して理由を表示する（確認前の判定だけを信じて消さない）。
function _noteTableStillEditableAfterConfirm(table, editable) {
  if (!_noteTableCanEdit(editable)) return false;
  if (!table?.isConnected || (editable && !editable.contains(table))) {
    if (typeof showStatus === 'function') showStatus('表が表示されなくなったため、削除を中止しました', true);
    return false;
  }
  return true;
}

async function _noteTableDeleteRow(cell, editable = _noteTableEditable(cell?.closest?.('table'))) {
  const table = cell?.closest?.('table');
  const row = cell?.parentElement;
  if (!table || !row) return false;
  if (!_noteTableCanEdit(editable)) return false;
  const removesTable = table.querySelectorAll('tr').length <= 1;
  const ok = await _noteTableConfirm(removesTable ? '最後の行です。表全体を削除しますか？' : 'この行を削除しますか？', editable);
  if (!ok) return false;
  if (!_noteTableStillEditableAfterConfirm(table, editable)) return false;
  const colIdx = Math.max(0, _noteTableColumnIndex(cell));
  const beforeHtml = editable ? editable.innerHTML : '';
  _noteTablePushCustomUndo(editable);
  if (removesTable) {
    table.remove();
    _closeNoteTableCellControls();
  } else {
    const nextRow = row.nextElementSibling || row.previousElementSibling;
    const nextCell = nextRow?.children?.[Math.min(colIdx, Math.max(0, nextRow.children.length - 1))] || null;
    row.remove();
    if (nextCell) _showNoteTableCellControls(nextCell);
  }
  _noteTableDispatchInput(editable, beforeHtml);
  return true;
}

async function _noteTableDeleteColumn(cell, editable = _noteTableEditable(cell?.closest?.('table'))) {
  const table = cell?.closest?.('table');
  const row = cell?.parentElement;
  if (!table || !row) return false;
  if (!_noteTableCanEdit(editable)) return false;
  const rows = [...table.rows];
  if (!rows.length) return false;
  const colIdx = Math.max(0, _noteTableColumnIndex(cell));
  const colCount = Math.max(...rows.map(tr => tr.cells.length));
  const ok = await _noteTableConfirm(colCount <= 1 ? '最後の列です。表全体を削除しますか？' : 'この列を削除しますか？', editable);
  if (!ok) return false;
  if (!_noteTableStillEditableAfterConfirm(table, editable)) return false;
  const beforeHtml = editable ? editable.innerHTML : '';
  const nextCell = row.cells[colIdx + 1] || row.cells[colIdx - 1] || null;
  _noteTablePushCustomUndo(editable);
  if (colCount <= 1) {
    table.remove();
    _closeNoteTableCellControls();
  } else {
    _noteTableDeleteColgroupColumn(table, colIdx);
    rows.forEach((tr) => {
      if (colIdx < tr.cells.length) tr.deleteCell(colIdx);
    });
    _noteTableSyncCellWidthsFromColgroup(table);
    if (nextCell?.isConnected) _showNoteTableCellControls(nextCell);
  }
  _noteTableDispatchInput(editable, beforeHtml);
  return true;
}

async function _noteTableDeleteTable(table, editable = _noteTableEditable(table)) {
  if (!table) return false;
  if (!_noteTableCanEdit(editable)) return false;
  const ok = await _noteTableConfirm('表を削除しますか？', editable);
  if (!ok) return false;
  if (!_noteTableStillEditableAfterConfirm(table, editable)) return false;
  const beforeHtml = editable ? editable.innerHTML : '';
  _noteTablePushCustomUndo(editable);
  table.remove();
  _noteTableDispatchInput(editable, beforeHtml);
  _closeNoteTableCellControls();
  return true;
}

function _noteTableSetButtonPosition(btn, left, top) {
  if (!btn) return;
  btn.style.left = left + 'px';
  btn.style.top = top + 'px';
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(btn);
}

function _positionNoteTableCellControls(cell = _noteTableActiveCell, controls = _noteTableControls) {
  if (!cell?.isConnected || !controls?.isConnected) {
    _closeNoteTableCellControls();
    return;
  }
  const rect = cell.getBoundingClientRect();
  const z = _noteTableUiZoom();
  const frame = controls.querySelector('.note-table-cell-frame');
  if (frame) {
    frame.style.left = (rect.left / z) + 'px';
    frame.style.top = (rect.top / z) + 'px';
    frame.style.width = Math.max(0, rect.width / z) + 'px';
    frame.style.height = Math.max(0, rect.height / z) + 'px';
  }
  const top = controls.querySelector('[data-note-table-action="insert-row-before"]');
  const bottom = controls.querySelector('[data-note-table-action="insert-row-after"]');
  const left = controls.querySelector('[data-note-table-action="insert-column-before"]');
  const right = controls.querySelector('[data-note-table-action="insert-column-after"]');
  const menu = controls.querySelector('[data-note-table-action="menu"]');
  const plusW = top?.offsetWidth || 22;
  const plusH = top?.offsetHeight || 22;
  const menuW = menu?.offsetWidth || 24;
  _noteTableSetButtonPosition(top, (rect.left + rect.width / 2 - plusW / 2) / z, (rect.top - plusH - 4) / z);
  _noteTableSetButtonPosition(bottom, (rect.left + rect.width / 2 - plusW / 2) / z, (rect.bottom + 4) / z);
  _noteTableSetButtonPosition(left, (rect.left - plusW - 4) / z, (rect.top + rect.height / 2 - plusH / 2) / z);
  _noteTableSetButtonPosition(right, (rect.right + 4) / z, (rect.top + rect.height / 2 - plusH / 2) / z);
  _noteTableSetButtonPosition(menu, (rect.right - menuW - 3) / z, (rect.top + 3) / z);
}

function _closeNoteTableCellControls() {
  if (_noteTableControls) {
    if (typeof _noteTableControls._cleanup === 'function') _noteTableControls._cleanup();
    _noteTableControls.remove();
  }
  _noteTableControls = null;
  _noteTableActiveCell = null;
}

function _noteTableControlButton(action, label, title) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = action === 'menu' ? 'note-table-cell-menu-btn' : 'note-table-cell-plus';
  btn.dataset.noteTableAction = action;
  btn.dataset.e2eId = 'note-table-cell-' + action;
  if (action === 'menu') btn.dataset.e2eId = 'note-table-cell-menu-trigger';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.innerHTML = _noteEnhanceRenderIcon(action === 'menu' ? 'table' : 'plus', 14, label);
  btn.contentEditable = 'false';
  btn.addEventListener('mousedown', (ev) => ev.preventDefault());
  return btn;
}

function _ensureNoteTableCellControls() {
  if (_noteTableControls?.isConnected) return _noteTableControls;
  const controls = document.createElement('div');
  controls.className = 'note-table-cell-controls';
  controls.contentEditable = 'false';
  controls.appendChild(Object.assign(document.createElement('div'), { className: 'note-table-cell-frame' }));
  controls.appendChild(_noteTableControlButton('insert-row-before', '+', '行を上に追加'));
  controls.appendChild(_noteTableControlButton('insert-row-after', '+', '行を下に追加'));
  controls.appendChild(_noteTableControlButton('insert-column-before', '+', '列を左に追加'));
  controls.appendChild(_noteTableControlButton('insert-column-after', '+', '列を右に追加'));
  controls.appendChild(_noteTableControlButton('menu', '操作', '表の操作'));
  controls.addEventListener('click', async (ev) => {
    const action = ev.target?.dataset?.noteTableAction || '';
    if (!action) return;
    ev.preventDefault();
    ev.stopPropagation();
    const cell = controls._cell;
    if (!cell?.isConnected) {
      _closeNoteTableCellControls();
      return;
    }
    const editable = _noteTableEditable(cell.closest?.('table'));
    if (!_noteTableCanEdit(editable)) return;
    let nextCell = null;
    if (action === 'insert-row-before') nextCell = _noteTableInsertRowNear(cell, 'before');
    else if (action === 'insert-row-after') nextCell = _noteTableInsertRowNear(cell, 'after');
    else if (action === 'insert-column-before') nextCell = _noteTableInsertColumnNear(cell, 'before');
    else if (action === 'insert-column-after') nextCell = _noteTableInsertColumnNear(cell, 'after');
    else if (action === 'menu') {
      const rect = ev.target.getBoundingClientRect();
      _showNoteTableCellMenu(cell, rect.left, rect.bottom);
      return;
    }
    if (nextCell?.isConnected) _showNoteTableCellControls(nextCell);
    else _positionNoteTableCellControls(cell, controls);
  });
  document.body.appendChild(controls);
  _noteTableControls = controls;
  return controls;
}

function _showNoteTableCellControls(cell) {
  if (!cell?.isConnected || !cell.closest?.(_NOTE_TABLE_SELECTOR)) {
    _closeNoteTableCellControls();
    return null;
  }
  document.querySelectorAll('.table-mini-toolbar').forEach(existing => {
    if (typeof existing._cleanup === 'function') existing._cleanup();
    existing.remove();
  });
  const controls = _ensureNoteTableCellControls();
  _noteTableActiveCell = cell;
  controls._cell = cell;
  // 画面端のセルでは、枠や追加ボタンを画面内へ押し戻すと互いに重なる。
  // CSSのscroll-marginを含めて選択セルを見える位置へ寄せる（本文の配置は変えない）。
  cell.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  _positionNoteTableCellControls(cell, controls);

  const reposition = () => _positionNoteTableCellControls(controls._cell, controls);
  const closeOutside = (ev) => {
    const target = ev.target;
    if (target?.closest?.('.note-table-cell-controls, .table-cell-menu')) return;
    if (_noteTableCellFromTarget(target)) return;
    _closeNoteTableCellControls();
  };
  const closeOnEscape = (ev) => {
    if (ev.key === 'Escape') _closeNoteTableCellControls();
  };
  if (typeof controls._cleanup === 'function') controls._cleanup();
  controls._cleanup = () => {
    window.removeEventListener('scroll', reposition, true);
    window.removeEventListener('resize', reposition);
    document.removeEventListener('mousedown', closeOutside, true);
    document.removeEventListener('keydown', closeOnEscape, true);
  };
  window.addEventListener('scroll', reposition, true);
  window.addEventListener('resize', reposition);
  document.addEventListener('mousedown', closeOutside, true);
  document.addEventListener('keydown', closeOnEscape, true);
  return controls;
}

function _noteTableMenuSeparator() {
  const sep = document.createElement('div');
  sep.className = 'gb-context-menu-sep';
  return sep;
}

function _showNoteTableCellMenu(cell, x, y, options = {}) {
  const table = cell?.closest?.('table');
  const editable = options.editable || _noteTableEditable(table);
  if (!table) return null;
  if (!_noteTableCanEdit(editable)) return null;
  document.querySelectorAll('.table-cell-menu, .gb-context-menu').forEach(m => m.remove());
  const menu = document.createElement('div');
  menu.className = 'table-cell-menu gb-context-menu';
  menu._noteTableEditable = editable;
  menu.dataset.e2eId = 'note-table-cell-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '表の操作メニュー');

  const mkItem = (id, label, handler, danger = false) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'gb-context-menu-item' + (danger ? ' danger' : '');
    item.dataset.e2eId = 'note-table-cell-menu-' + id;
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-label', label);
    const labelEl = document.createElement('span');
    labelEl.className = 'gb-context-menu-item-label';
    labelEl.textContent = label;
    item.appendChild(labelEl);
    item.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      menu.remove();
      let result;
      try {
        result = await handler();
      } catch (error) {
        console.warn('[note] 表の操作に失敗しました', label, error);
        const reason = typeof _noteUserFacingReason === 'function'
          ? _noteUserFacingReason(error, '原因を確認できませんでした') : '原因を確認できませんでした';
        if (typeof showStatus === 'function') showStatus(`「${label}」を実行できませんでした: ${reason}`, true);
        return;
      }
      if (result?.isConnected) _showNoteTableCellControls(result);
      else if (cell?.isConnected) _positionNoteTableCellControls(cell);
    });
    return item;
  };

  menu.appendChild(mkItem('insert-row-before', '行を上に追加', () => _noteTableInsertRowNear(cell, 'before', editable)));
  menu.appendChild(mkItem('insert-row-after', '行を下に追加', () => _noteTableInsertRowNear(cell, 'after', editable)));
  menu.appendChild(mkItem('insert-column-before', '列を左に追加', () => _noteTableInsertColumnNear(cell, 'before', editable)));
  menu.appendChild(mkItem('insert-column-after', '列を右に追加', () => _noteTableInsertColumnNear(cell, 'after', editable)));
  menu.appendChild(_noteTableMenuSeparator());
  menu.appendChild(mkItem('delete-row', 'この行を削除', () => _noteTableDeleteRow(cell, editable), true));
  menu.appendChild(mkItem('delete-column', 'この列を削除', () => _noteTableDeleteColumn(cell, editable), true));
  menu.appendChild(_noteTableMenuSeparator());
  menu.appendChild(mkItem('delete-table', '表を削除', () => _noteTableDeleteTable(table, editable), true));

  document.body.appendChild(menu);
  if (typeof positionPopup === 'function') {
    const prefer = window.MeldexNoteWritingMode ? window.MeldexNoteWritingMode.popupPrefer(editable) : 'below';
    positionPopup(menu, { left: x, right: x, top: y, bottom: y }, { prefer });
  } else {
    const z = _noteTableUiZoom();
    menu.style.left = (x / z) + 'px';
    menu.style.top = (y / z) + 'px';
  }
  const closeMenu = (ev) => {
    if (!menu.contains(ev.target) && !ev.target?.closest?.('.note-table-cell-controls')) {
      menu.remove();
      document.removeEventListener('mousedown', closeMenu, true);
    }
  };
  setTimeout(() => document.addEventListener('mousedown', closeMenu, true), 0);
  return menu;
}
