          global.dispatchEvent(new CustomEvent('meldex-theme-color-set-change', { detail: { colorSet: [_osAccentRuntimeColor] } }));
        }
        return color;
      })
      .catch(() => {
        _osAccentRuntimeAvailable = false;
        _osAccentRuntimeColor = '';
        document.documentElement.style.setProperty('--theme-native-os-accent', 'AccentColor');
        if (getUseOsAccentColor()) applyOsAccentColorSetting(true, { skipNativeRefresh: true });
        return null;
      });
  }

  function getOsAccentColor() {
    return hasOsAccentRuntimeColor() ? _osAccentRuntimeColor : '';
  }

  function getOsAccentTextColor() {
    const color = getOsAccentColor();
    if (!color) return '#ffffff';
    return getAccentTextColor(color);
  }

  function getOsAccentThemeColorSet() {
    return [hasOsAccentRuntimeColor() ? getOsAccentColor() : THEME_OS_ACCENT_CSS];
  }

  function getThemeAccentPolicy(themeOrId) {
    const rawId = typeof themeOrId === 'string'
      ? themeOrId
      : (themeOrId?.id || getDefaultThemeId());
    const resolvedId = resolveThemeId(rawId);
    const preset = BUILTIN_ACCENT_POLICIES[resolvedId];
    return preset ? { ...preset } : { kind: 'theme-palette', defaultColor: '' };
  }

  function getEffectiveThemeAccent(themeOrId, options = {}) {
    const policy = getThemeAccentPolicy(themeOrId);
    if (policy.kind !== 'system-or-default') return '';
    if (options.ignoreOsAccent !== true && getUseOsAccentColor()) {
      if (_osAccentRuntimeAvailable === false && !supportsNativeOsAccentColor()) return policy.defaultColor;
      return hasOsAccentRuntimeColor() ? getOsAccentColor() : THEME_OS_ACCENT_CSS;
    }
    return policy.defaultColor;
  }

  function _effectiveThemeColorSet(colors, fallback, themeDef) {
    // OS／既定アクセントはボタンや選択線などのアクセント対象だけへ適用する。
    // パレット全体を1色へ畳むと、見出し・階層・系列色まで同じアクセント色になる。
    return normalizeThemeColorSet(colors, fallback || RAINBOW_PALETTE);
  }

  function _isOsAccentStyleValue(value) {
    const v = String(value || '').replace(/\s+/g, '').toLowerCase();
    return v === 'accentcolor'
      || v === 'accentcolortext'
      || v === THEME_OS_ACCENT_CSS.replace(/\s+/g, '').toLowerCase()
      || v === THEME_OS_ACCENT_TEXT_CSS.replace(/\s+/g, '').toLowerCase();
  }

  function _rememberBeforeOsAccent(root, key) {
    const current = root.style.getPropertyValue(key).trim();
    if (!_osAccentPreviousStyleValues.has(key) || !_isOsAccentStyleValue(current)) {
      _osAccentPreviousStyleValues.set(key, current || null);
    }
  }

  function _restoreBeforeOsAccent(root, key) {
    if (!_osAccentPreviousStyleValues.has(key)) {
      if (_isOsAccentStyleValue(root.style.getPropertyValue(key))) root.style.removeProperty(key);
      return;
    }
    const previous = _osAccentPreviousStyleValues.get(key);
    if (previous) root.style.setProperty(key, previous);
    else root.style.removeProperty(key);
  }

  function _clearOsAccentStyleValue(root, key) {
    if (_isOsAccentStyleValue(root.style.getPropertyValue(key))) root.style.removeProperty(key);
  }

  function applyOsAccentColorSetting(enabled = getUseOsAccentColor(), options = {}) {
    const root = document.documentElement;
    root.style.setProperty('--theme-native-os-accent', getOsAccentColor() || 'AccentColor');
    const themeDef = options.themeDef || getThemeById(getDefaultThemeId());
    const policy = getThemeAccentPolicy(themeDef);
    const useAvailableOsAccent = policy.kind === 'system-or-default'
      && enabled
      && (_osAccentRuntimeAvailable !== false || supportsNativeOsAccentColor());
    const effectiveAccent = policy.kind === 'system-or-default'
      ? getEffectiveThemeAccent(themeDef, { ignoreOsAccent: !enabled })
      : '';
    if (enabled && options.skipNativeRefresh !== true) refreshOsAccentColor();
    const shouldApplyAccent = useAvailableOsAccent || !!effectiveAccent;
    const appliedAccent = useAvailableOsAccent
      ? (hasOsAccentRuntimeColor() ? getOsAccentColor() : THEME_OS_ACCENT_CSS)
      : effectiveAccent;
    root.style.setProperty('--theme-os-accent', useAvailableOsAccent
      ? (hasOsAccentRuntimeColor() ? getOsAccentColor() : 'AccentColor')
      : (effectiveAccent || policy.defaultColor || 'AccentColor'));
    root.style.setProperty('--theme-os-accent-text', useAvailableOsAccent
      ? getOsAccentTextColor()
      : getAccentTextColor(effectiveAccent));
    const explicitKeys = typeof global.settingsThemeExplicitColorKeys === 'function'
      ? global.settingsThemeExplicitColorKeys() : new Set();
    THEME_OS_ACCENT_STYLE_KEYS.forEach(key => {
      if (explicitKeys.has(key)) return;
      if (shouldApplyAccent) {
        _rememberBeforeOsAccent(root, key);
        root.style.setProperty(key, appliedAccent);
      } else if (options.restorePrevious === false) {
        _clearOsAccentStyleValue(root, key);
      } else {
        _restoreBeforeOsAccent(root, key);
      }
    });
    THEME_OS_ACCENT_TEXT_STYLE_KEYS.forEach(key => {
      if (explicitKeys.has(key)) return;
      if (shouldApplyAccent) {
        _rememberBeforeOsAccent(root, key);
        root.style.setProperty(key, getAccentTextColor(effectiveAccent));
      } else if (options.restorePrevious === false) {
        _clearOsAccentStyleValue(root, key);
      } else {
        _restoreBeforeOsAccent(root, key);
      }
    });
    if (!shouldApplyAccent) _osAccentPreviousStyleValues.clear();
    // Accent controls and automatic series colors are independent contracts.
    _activeThemeColorSet = paintThemeColorSet(readStoredThemeColorSet() || resolveThemeColorSet(themeDef), { themeDef });
    applyThemeUiApplications(getThemeUiApplications(), { forceTargets: true });
  }

  function getAccentTextColor(_color) {
    // Foregrounds are user-controlled; never infer black/white from the background.
    return '#ffffff';
  }

  function setUseOsAccentColor(enabled) {
    const options = arguments[1] || {};
    const next = !!enabled;
    const before = _captureThemeSettingsStorage([THEME_OS_ACCENT_KEY]);
    try {
      localStorage.setItem(THEME_OS_ACCENT_KEY, next ? '1' : '0');
    } catch {}
    _pushThemeSettingsHistory('設定: OSアクセントカラー変更', before, [THEME_OS_ACCENT_KEY], next ? '有効' : '無効', options);
    applyOsAccentColorSetting(next);
    global.dispatchEvent(new CustomEvent('meldex-theme-os-accent-change', { detail: { enabled: next } }));
    return next;
  }

  function _builtinAccentThemeUiApplications(id, applications) {
    const cfg = normalizeThemeUiApplications(applications);
    // Selection uses the same accent for tree files and folders. Normal
    // sequential decoration, headings and section bars retain eight colors.
    const commonTargets = THEME_UI_TARGETS.filter(target => id === 'builtin-dark' || id === 'builtin-light'
      || (target.group === 'ui' && (target.vars || target.id === 'left-chrome' || target.id === 'folder')));
    for (const target of commonTargets) {
      for (const props of Object.values(cfg[target.id] || {})) {
        for (const [prop, value] of Object.entries(props)) {
          if (THEME_UI_AUTO_VALUES.has(value)) props[prop] = 'var:--ui-accent';
        }
      }
    }
    cfg['folder-tree-folder'].selected.bg = cfg.folder.selected.bg;
    cfg['folder-panel-folder'].selected.bg = cfg.folder.selected.bg;
    return cfg;
  }

  function theme(id, name, vars, board, palette, options = {}) {
    const colorSet = normalizeThemeColorSet(palette, RAINBOW_PALETTE);
    const standardPaletteAdjust = themeStandardPaletteAdjustFromTheme({ ui: { standardPaletteAdjust: options.standardPaletteAdjust } }, null);
    const coloringRule = board.coloringRule
      ? { ...board.coloringRule, palette: colorSet, colorPalette: normalizeThemeColorSet(board.coloringRule.colorPalette || colorSet, colorSet) }
      : { enabled: true, startDepth: 0, siblingShift: true, depthShift: 'paletteLoop', applyTo: 'background', palette: colorSet, colorPalette: colorSet };
    const ui = {
      cssVars: vars,
      themeColorSet: colorSet,
      colorSet,
      palette: colorSet,
      themeUiApplications: _builtinAccentThemeUiApplications(id, _defaultThemeUiApplications()),
      themeUiAutoTone: normalizeThemeUiAutoTone(null),
    };
    if (standardPaletteAdjust) {
      ui.standardPaletteAdjust = standardPaletteAdjust;
      ui[STANDARD_PALETTE_THEME_KEY] = standardPaletteAdjust;
    }
    return {
      id,
      name,
      builtIn: true,
      themeColorSet: colorSet,
      ui,
      board: {
        backgroundColor: board.bg,
        nodeBgColor: board.node,
        nodeTextColor: board.fg,
        nodeBorderColor: board.border || board.accent,
        nodeBorderWidth: board.borderWidth ?? 0,
        lineColor: board.accent,
        globalFilter: board.filter || '',
        coloringRule,
      },
    };
  }

  const BUILT_IN_THEMES = [
    theme('builtin-dark', 'ダーク', DARK_VARS, { bg: '#0b0d10', node: '#242a32', fg: '#d4d4d4', accent: '#569cd6', border: '#3a424d' }, DARK_THEME_COLOR_SET),
    theme('builtin-light', 'ライト', LIGHT_VARS, { bg: '#ffffff', node: '#f0f0f0', fg: '#333333', accent: '#2563eb', border: '#c0c0c0' }, LIGHT_THEME_COLOR_SET, { standardPaletteAdjust: LIGHT_STANDARD_PALETTE_ADJUST }),
    theme('builtin-pastel', 'パステル', PASTEL_VARS, { bg: '#ffffff', node: '#f6f7f9', fg: '#2f3440', accent: '#9b59b6', border: '#d8dee8' }, PASTEL_THEME_COLOR_SET, { standardPaletteAdjust: PASTEL_STANDARD_PALETTE_ADJUST }),
    theme('builtin-earth', 'アースカラー', EARTH_VARS, { bg: '#0f1110', node: '#242824', fg: '#d9ddd8', accent: '#6fa85a', border: '#343a35' }, EARTH_THEME_COLOR_SET, { standardPaletteAdjust: EARTH_STANDARD_PALETTE_ADJUST }),
  ];

  function _promotedInitialThemeIdFromName(name) {
    const label = _themeNameKey(name);
    return INITIAL_BUILTIN_THEME_NAME_MAP[label] || '';
  }

  // 2026-08-12: 「バランス黒」パレット計画（2026-08-09/08-10, DARK_VARS/board更新）より前の
  // builtin-dark 既定値。既存プロファイルの「初回カスタムテーマ整理」機構が、旧デフォルトの
  // まるごとスナップショットを「ユーザーが編集した値」と区別できずに永続昇格させてしまい、
  // 新パレットが常に隠される不具合（app/docs 参照）を修正するためだけに使う参照値。
  // ここに載っている値と完全一致するキーだけを「未編集（当時のデフォルトそのまま）」とみなして
  // 昇格対象から除外する。1色でもこの値と異なれば、必ずユーザー編集として残す
  // （normalizeThemeColor で正規化した後の小文字6桁hexで比較するため、大文字/短縮表記の
  // 保存値も正しく判定できる）。
  const STALE_BUILTIN_PALETTE_CSS_VARS = Object.freeze({
    'builtin-dark': Object.freeze({
      '--bg': '#1e1e1e', '--bg2': '#252525', '--bg3': '#2d2d2d', '--bg4': '#3e3e3e',
      '--border': '#333333',
      '--content-bg': '#252525',
      '--ui-tooltip-bg': '#2d2d2d', '--ui-tooltip-border': '#555555',
      '--ui-scrollbar-track-bg': '#252525', '--ui-scrollbar-thumb-bg': '#3e3e3e',
      '--ui-pane-tabbar-bg': '#252525', '--ui-pane-tab-active-bg': '#1e1e1e',
      '--ui-panelset-tabbar-bg': '#252525', '--ui-collapsed-tabbar-bg': '#252525', '--ui-dockbar-bg': '#252525',
      '--ui-header-bg': '#2d2d2d',
      '--ui-toolbar-bg': '#252525',
      '--ui-hover-bg': '#3e3e3e',
      '--ui-accent': '#2563eb',
      '--db-th-bg': '#2d2d2d', '--db-entity-bg': '#1e1e1e',
      '--page-text-bg': '#252525',
    }),
  });
  const STALE_BUILTIN_PALETTE_BOARD_VARS = Object.freeze({
    'builtin-dark': Object.freeze({
      backgroundColor: '#1e1e1e', nodeBgColor: '#3e3e3e', nodeBorderColor: '#555555',
    }),
  });

  function _stripStaleBuiltinPaletteValues(theme, targetId) {
    if (!theme || !targetId) return theme;
    const staleCssVars = STALE_BUILTIN_PALETTE_CSS_VARS[targetId];
    if (staleCssVars && theme.ui && theme.ui.cssVars) {
      Object.keys(staleCssVars).forEach(key => {
        if (normalizeThemeColor(theme.ui.cssVars[key]) === staleCssVars[key]) delete theme.ui.cssVars[key];
      });
    }
    const staleBoard = STALE_BUILTIN_PALETTE_BOARD_VARS[targetId];
    if (staleBoard && theme.board) {
      Object.keys(staleBoard).forEach(key => {
        if (normalizeThemeColor(theme.board[key]) === staleBoard[key]) delete theme.board[key];
      });
    }
    return theme;
  }

  function _readRawCustomThemes() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CUSTOM_THEMES_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter(t => t && t.id && t.name) : [];
    } catch {
      return [];
    }
  }

  function _readPromotedInitialThemeSources() {
    try {
      const parsed = JSON.parse(localStorage.getItem(PROMOTED_INITIAL_THEMES_KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed.map(entry => {
        const theme = entry?.theme && entry.theme.id && entry.theme.name ? entry.theme : entry;
        const targetId = entry?.targetId || _promotedInitialThemeIdFromName(theme?.name);
        return targetId && theme?.id && theme?.name ? { targetId, theme } : null;
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  function _writePromotedInitialThemeSources(entries) {
    const byTarget = new Map();
    (entries || []).forEach(entry => {
      if (!entry?.targetId || !entry?.theme?.id || !entry?.theme?.name || byTarget.has(entry.targetId)) return;
      byTarget.set(entry.targetId, { targetId: entry.targetId, theme: entry.theme });
    });
    const next = INITIAL_BUILTIN_THEME_TARGETS.map(target => byTarget.get(target.id)).filter(Boolean);
    if (next.length) {
      localStorage.setItem(PROMOTED_INITIAL_THEMES_KEY, JSON.stringify(next));
    }
  }

  function _promotedInitialThemeSourcesByTarget(rawThemes = _readRawCustomThemes()) {
    const byTarget = new Map();
    _readPromotedInitialThemeSources().forEach(entry => {
      if (entry.targetId && entry.theme) byTarget.set(entry.targetId, entry.theme);
    });
    if (!_initialCustomThemeCleanupVersionApplied()) {
      (rawThemes || []).forEach(theme => {
        const targetId = _promotedInitialThemeIdFromName(theme?.name);
        if (targetId && !byTarget.has(targetId)) byTarget.set(targetId, theme);
      });
    }
    return byTarget;
  }

  function _initialCustomThemeCleanupVersionApplied() {
    try {
      return localStorage.getItem(THEME_CUSTOM_CLEANUP_VERSION_KEY) === THEME_CUSTOM_CLEANUP_VERSION;
    } catch {
      return false;
    }
  }

  function _promotedInitialThemeIdFromCustomId(id) {
    const rawId = String(id || '');
    if (!rawId) return '';
    if (_readRawCustomThemes().some(theme => String(theme.id) === rawId)) return '';
    const promotedSource = _readPromotedInitialThemeSources().find(entry => String(entry.theme?.id || '') === rawId);
    if (promotedSource) return promotedSource.targetId;
    if (_initialCustomThemeCleanupVersionApplied()) return '';
    const item = _readRawCustomThemes().find(t => String(t.id || '') === rawId);
    return item ? _promotedInitialThemeIdFromName(item.name) : '';
  }

  function _isKnownDefaultThemeId(id) {
    const rawId = String(id || '');
    if (!rawId || rawId === 'OSに合わせる') return true;
    if (BUILT_IN_THEMES.some(t => t.id === rawId)) return true;
    return _readRawCustomThemes().some(t => String(t.id || '') === rawId);
  }

  function _normalizeDefaultThemeId(id) {
    const next = _normalizeThemeIdWithPromotedCustom(id) || 'builtin-dark';
    return _isKnownDefaultThemeId(next) ? next : 'builtin-dark';
  }

  function _normalizeThemeIdWithPromotedCustom(id) {
    if (_readRawCustomThemes().some(theme => String(theme.id) === String(id))) return String(id);
    return _promotedInitialThemeIdFromCustomId(id) || normalizeThemeId(id) || '';
  }

  function _initialBuiltinTargetFromId(id) {
    const rawId = String(id || '');
    return INITIAL_BUILTIN_THEME_TARGETS.find(target => target.id === rawId) || null;
  }

  function _fallbackPromotedInitialThemeSource(targetId) {
    const target = _initialBuiltinTargetFromId(targetId);
    if (!target) return null;
    const base = BUILT_IN_THEMES.find(themeDef => themeDef.id === target.id) || {};
    const next = clone(base);
    next.id = `promoted-source-${target.id}`;
    next.name = target.customName || target.name;
    next.builtIn = false;
    next.ui = { ...(base.ui || {}) };
    next.board = { ...(base.board || {}) };
    return next;
  }

  function _updatePromotedInitialThemeSource(targetId, updater) {
    const target = _initialBuiltinTargetFromId(targetId);
    if (!target) return null;
    const sourceByTarget = _promotedInitialThemeSourcesByTarget();
    const current = sourceByTarget.get(target.id) || _fallbackPromotedInitialThemeSource(target.id);
    if (!current) return null;
    const next = clone(current);
    next.id = next.id || `promoted-source-${target.id}`;
    next.name = next.name || target.customName || target.name;
    next.ui = { ...(next.ui || {}) };
    if (typeof updater === 'function') updater(next);
    sourceByTarget.set(target.id, next);
    _writePromotedInitialThemeSources(Array.from(sourceByTarget, ([storedTargetId, theme]) => ({ targetId: storedTargetId, theme })));
    return next;
  }

  function _mergeActiveThemeSettingsIntoInitialSource(sourceByTarget, targetId) {
    const target = _initialBuiltinTargetFromId(targetId);
    if (!target) return;
    const current = clone(sourceByTarget.get(target.id) || _fallbackPromotedInitialThemeSource(target.id));
    if (!current) return;
    current.ui = { ...(current.ui || {}) };

    const storedPalette = readStoredThemeColorSet();
    if (storedPalette) {
      current.themeColorSet = storedPalette;
      current[THEME_COLOR_SET_THEME_KEY] = storedPalette;
      current.ui.themeColorSet = storedPalette;
      current.ui[THEME_COLOR_SET_THEME_KEY] = storedPalette;
      current.ui.colorSet = storedPalette;
      current.ui.palette = storedPalette;
    }

    const slotSettings = compactThemeColorSlotSettings(readStoredThemeColorSlotSettings());
    if (slotSettings) {
      current.ui.themeColorSlotSettings = slotSettings;
      current.ui[THEME_COLOR_SLOT_SETTINGS_THEME_KEY] = slotSettings;
    }
    const extraSlotSettings = compactThemeColorExtraSlotSettings(readStoredThemeColorExtraSlotSettings());
    if (extraSlotSettings) {
      current.ui.themeColorExtraSlotSettings = extraSlotSettings;
      current.ui[THEME_COLOR_EXTRA_SLOT_SETTINGS_THEME_KEY] = extraSlotSettings;
    }
    try {
      const rawAdjust = localStorage.getItem(STANDARD_PALETTE_ADJUST_STORAGE_KEY);
      if (rawAdjust != null) current.ui.standardPaletteAdjust = normalizeThemeStandardPaletteAdjust(JSON.parse(rawAdjust));
    } catch {}
    try {
      const rawOsAccent = localStorage.getItem(THEME_OS_ACCENT_KEY);
      if (rawOsAccent != null) current.ui.useOsAccentColor = normalizeThemeOsAccentSetting(rawOsAccent);
    } catch {}

    sourceByTarget.set(target.id, current);
  }

  function _promotedInitialThemeTargetForStoredId(id, sourceByTarget) {
    const promoted = _promotedInitialThemeIdFromCustomId(id)
      || _promotedInitialThemeIdFromName(id);
    if (promoted) return promoted;
    const target = _initialBuiltinTargetFromId(id);
    return target && sourceByTarget.has(target.id) ? target.id : '';
  }

  function _ensureInitialCustomThemeCleanup() {
    if (_initialThemeCleanupDone || _initialThemeCleanupRunning || typeof localStorage === 'undefined') return;
    _initialThemeCleanupRunning = true;
    try {
      const rawThemes = _readRawCustomThemes();
      const sourceByTarget = _promotedInitialThemeSourcesByTarget(rawThemes);

      const storedDefault = localStorage.getItem(DEFAULT_THEME_KEY) || '';
      const storedEditorTheme = localStorage.getItem('editor-theme-name') || '';
      const promotedDefault = _promotedInitialThemeTargetForStoredId(storedDefault, sourceByTarget)
        || _promotedInitialThemeTargetForStoredId(storedEditorTheme, sourceByTarget);

      if (promotedDefault) _mergeActiveThemeSettingsIntoInitialSource(sourceByTarget, promotedDefault);
      sourceByTarget.forEach((theme, targetId) => _stripStaleBuiltinPaletteValues(theme, targetId));
      if (sourceByTarget.size) {
        _writePromotedInitialThemeSources(Array.from(sourceByTarget, ([targetId, theme]) => ({ targetId, theme })));
      }

      // 利用者のカスタムテーマは読み込みでは決して削除しない（以前は表示名の一致だけで
      // 毎回削除しており、旧テーマカラーの移行結果まで次の読み込みで消えていた）。
      const nextThemes = rawThemes.slice();
      // Older releases moved named custom presets into this archive. Restore
      // their original identity without replacing any currently saved preset.
      sourceByTarget.forEach(theme => {
        if (!String(theme.id).startsWith('promoted-source-') && !nextThemes.some(item => item.id === theme.id)) {
          nextThemes.push({ ...clone(theme), builtIn: false });
        }
      });
      const hasCleanupVersion = localStorage.getItem(THEME_CUSTOM_CLEANUP_VERSION_KEY) === THEME_CUSTOM_CLEANUP_VERSION;
      if (!hasCleanupVersion || nextThemes.length !== rawThemes.length) {
        localStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(nextThemes));
        localStorage.setItem(THEME_CUSTOM_CLEANUP_VERSION_KEY, THEME_CUSTOM_CLEANUP_VERSION);
      }
      if (promotedDefault && !nextThemes.some(theme => theme.id === storedDefault)) {
        localStorage.setItem(DEFAULT_THEME_KEY, promotedDefault);
        localStorage.setItem('editor-theme-name', promotedDefault);
      }
    } catch {
      // Cleanup is best-effort; theme accessors still fall back to baked-in defaults.
    } finally {
      _initialThemeCleanupRunning = false;
      _initialThemeCleanupDone = true;
    }
  }

  function _promoteCustomInitialTheme(src, target, base) {
    // src はここでしか消費されない使い捨てのパース結果（呼び出し元を参照）なので、
    // 破壊的に古いデフォルト値だけを除去してから合成してよい。これにより、
    // 書き戻し（_ensureInitialCustomThemeCleanup）を経由しない読み出し経路でも
    // 新しいデフォルトが必ず反映される。
    _stripStaleBuiltinPaletteValues(src, target && target.id);
    const next = {
      ...clone(base),
      ...clone(src),
      id: target.id,
      name: target.name,
      builtIn: true,
      ui: {
        ...(base.ui || {}),
        ...(src.ui || {}),
        cssVars: { ...(base.ui?.cssVars || {}), ...(src.ui?.cssVars || {}) },
        themeUiApplications: _builtinAccentThemeUiApplications(target.id, src.ui?.themeUiApplications || src.themeUiApplications || base.ui?.themeUiApplications),
        themeUiAutoTone: normalizeThemeUiAutoTone(src.ui?.themeUiAutoTone || src.themeUiAutoTone || base.ui?.themeUiAutoTone),
      },
      board: { ...(base.board || {}), ...(src.board || {}) },
    };
    const colorSet = normalizeThemeColorSet(rawThemeColorSetFromTheme(src) || base.ui?.colorSet, base.ui?.colorSet || RAINBOW_PALETTE);
    next.themeColorSet = colorSet;
    next[THEME_COLOR_SET_THEME_KEY] = colorSet;
    next.ui.themeColorSet = colorSet;
    next.ui[THEME_COLOR_SET_THEME_KEY] = colorSet;
    next.ui.colorSet = colorSet;
    next.ui.palette = colorSet;
    return next;
  }

  function _promotedInitialBuiltInThemes() {
    _ensureInitialCustomThemeCleanup();
    const sourceByTarget = _promotedInitialThemeSourcesByTarget();
    if (!sourceByTarget.size) return BUILT_IN_THEMES;
    return BUILT_IN_THEMES.map(base => {
      const target = INITIAL_BUILTIN_THEME_TARGETS.find(item => item.id === base.id);
      if (!target) return base;
      const src = sourceByTarget.get(target.id);
      return src ? _promoteCustomInitialTheme(src, target, base) : base;
    });
  }

  function normalizeThemeId(id) {
    return id || '';
  }

  function resolveThemeId(id) {
    const normalized = _normalizeThemeIdWithPromotedCustom(id || getDefaultThemeId());
    if (normalized === 'OSに合わせる') {
      return global.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'builtin-dark' : 'builtin-light';
    }
    return normalized || 'builtin-dark';
  }

  // 組み込みテーマは定数なので、整えた結果を1回だけ作り、呼ばれるたびに複製して返す。
  // ボードはトピックの色を決めるたびにテーマを探し、そのたびに全テーマを複製・整形していた
  // （2026-11-25 応答時間検査: ボードの長い処理の約4分の1）。
  let _builtInThemeJsonCache = null;
  // 組み込みテーマごとの「選択中のタブを塗っていた頃」の形（保存値の合わせ直し専用）。
  const _filledTabsBuiltInSelected = new Map();
  // v0.7.899〜v0.7.926 の標準（下線が自動＝タブごとに順番の色）の形（同じく合わせ直し専用）。
  const _sequentialTabsBuiltInSelected = new Map();
  function _filledTabsSelectedForBuiltIn(themeId) {
    _builtInThemeJsonList();
    return _filledTabsBuiltInSelected.get(String(themeId || '')) || null;
  }
  function _sequentialTabsSelectedForBuiltIn(themeId) {
    _builtInThemeJsonList();
    return _sequentialTabsBuiltInSelected.get(String(themeId || '')) || null;
  }
  function _builtInThemeJsonList() {
    if (!_builtInThemeJsonCache) {
      _builtInThemeJsonCache = _buildBuiltInThemes().map(theme => [theme.id, JSON.stringify(theme)]);
    }
    return _builtInThemeJsonCache;
  }

  function getBuiltInThemes() {
    return _builtInThemeJsonList().map(([, json]) => JSON.parse(json));
  }

  function _buildBuiltInThemes() {
    // All four starter themes use the current shipped defaults.
    return clone(BUILT_IN_THEMES).map(theme => {
      Object.assign(theme.ui.cssVars, {
        '--ui-dock-button-bg': 'transparent', '--outliner-item-bg': 'transparent',
        '--ui-dock-button-border-width': '0px', '--ui-dock-button-hover-border-width': '0px',
        '--ui-dock-button-active-border-width': '0px',
        '--cal-event-fg': 'var(--cal-event-auto-fg, var(--ui-accent-fg))',
        '--cal-accent-fg': 'var(--ui-accent-fg)', '--cal-mini-selected-fg': 'var(--ui-accent-fg)',
        '--chat-active-fg': 'var(--ui-accent-fg)', '--version-active-fg': 'var(--ui-accent-fg)',
      });
      // Builtins always start with current defaults, not archived custom CSS.
      for (const [key] of Object.entries(theme.ui.cssVars)) {
        if (/-(?:selected|selection|active)-fg$/.test(key)) theme.ui.cssVars[key] = '#ffffff';
      }
      theme.ui.cssVars['--ui-accent-fg'] = '#ffffff';
      if (isThemeLight(theme)) theme.ui.cssVars['--ui-fg-strong'] = theme.ui.cssVars['--fg'];
      for (const states of Object.values(theme.ui.themeUiApplications || {})) {
        if (states.selected && 'fg' in states.selected) states.selected.fg = 'color:#ffffff';
      }
      // 白い選択文字は不透明なアクセント背景と組にする。
      // 保存済みの個別テーマには適用しない。
      if (isThemeLight(theme)) {
        for (const id of ['panel-tab', 'inner-tab', 'style-detail']) {
          if (theme.ui.themeUiApplications[id]?.selected) theme.ui.themeUiApplications[id].selected.bg = 'color:' + theme.ui.cssVars['--accent'];
        }
        if (theme.ui.themeUiApplications['style-calendar']?.selected) theme.ui.themeUiApplications['style-calendar'].selected.fg = 'color:' + theme.ui.cssVars['--accent'];
      }
      // 選択中のタブ: v0.7.621〜v0.7.895 はアクセント色で塗っていた。利用者の判断（2026-11-27）で塗らない形へ戻す。
      // 下線はアクセント色一色（2026-11-28）。v0.7.899〜v0.7.926 は下線を「自動」にしていたが、
      // 自動はタブごとに順番の色になり、初期搭載のダークの見た目ではなかった。
      // 明るいテーマは白文字と組の塗りを従来どおり保つ。
      // 過去の標準の形は、保存値の合わせ直し（その形と完全に一致する時だけ）に使うため控える。
      const filledTabs = {};
      const sequentialTabs = {};
      for (const id of ['panel-tab', 'inner-tab']) {
        const selected = theme.ui.themeUiApplications[id]?.selected;
        if (!selected) continue;
        filledTabs[id] = { ...selected, bg: 'var:--ui-accent' };
        sequentialTabs[id] = { ...selected, fg: THEME_UI_VALUE_NONE, bg: THEME_UI_VALUE_NONE, underline: THEME_UI_VALUE_AUTO };
        if (!isThemeLight(theme)) Object.assign(selected, { bg: THEME_UI_VALUE_NONE, underline: 'var:--ui-accent' });
      }
      _filledTabsBuiltInSelected.set(theme.id, filledTabs);
      _sequentialTabsBuiltInSelected.set(theme.id, isThemeLight(theme) ? {} : sequentialTabs);
      // The starter rail uses white icons. Shade only its shipped background;
      // saved custom themes keep their explicit foreground and background.
      const railAccent = normalizeThemeColor(theme.ui.cssVars['--accent'])
        || normalizeThemeColor(theme.board?.accent) || '#569cd6';
      const railBackground = '#' + railAccent.slice(1).match(/../g)
        .map(channel => Math.round(parseInt(channel, 16) * 0.9).toString(16).padStart(2, '0')).join('');
      theme.ui.themeUiApplications['collapse-button'].selected.bg = 'color:' + railBackground;
      for (const id of ['left-chrome', 'collapse-button', 'folder', 'folder-tree-folder']) {
        if (theme.ui.themeUiApplications?.[id]?.normal) theme.ui.themeUiApplications[id].normal.bg = THEME_UI_VALUE_NONE;
      }
      return theme;
    });
  }

  function getCustomThemes() {
    _ensureInitialCustomThemeCleanup();
    return _readRawCustomThemes().filter(t => t && t.id && t.name);
  }

  function saveCustomThemes(themes, options = {}) {
    const keys = [CUSTOM_THEMES_KEY, PROMOTED_INITIAL_THEMES_KEY];
    const before = _captureThemeSettingsStorage(keys);
    _ensureInitialCustomThemeCleanup();
    const nextThemes = (themes || []).filter(t => t && t.id && t.name);
    const removedIds = new Set(_readRawCustomThemes()
      .filter(theme => !nextThemes.some(item => item.id === theme.id)).map(theme => theme.id));
    // An explicit deletion must not be undone by archive recovery on reopening.
    // Keep the builtin's palette source, but remove its former custom identity.
    const sources = _readPromotedInitialThemeSources();
    if (sources.some(entry => removedIds.has(entry.theme.id))) {
      _writePromotedInitialThemeSources(sources.map(entry => removedIds.has(entry.theme.id)
        ? { ...entry, theme: { ...entry.theme, id: `promoted-source-${entry.targetId}` } }
        : entry));
    }
    localStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(nextThemes));
    _pushThemeSettingsHistory('設定: カスタムテーマ変更', before, keys, options.detail || '', options);
  }

  function getAllThemes() {
    // Retired starter copies stay in storage for existing file references and recovery.
    return [...getBuiltInThemes(), ...getCustomThemes().filter(theme => !/^custom-simple-(dark|light|pastel|earth)$/.test(theme.id) && !_readPromotedInitialThemeSources().some(entry => entry.theme.id === theme.id))];
  }

  function getThemeById(id) {
    _ensureInitialCustomThemeCleanup();
    const resolved = resolveThemeId(id);
    const legacy = getCustomThemes().find(theme => theme.id === resolved);
    if (legacy) return clone(legacy);
    // 組み込みなら該当する1つだけを複製する（全テーマの複製はしない）
    const builtIn = _builtInThemeJsonList().find(([themeId]) => themeId === resolved);
    if (builtIn) return JSON.parse(builtIn[1]);
    const themes = getAllThemes();
    return clone(themes.find(t => t.id === resolved) || themes[0] || BUILT_IN_THEMES[0]);
  }

  function getDefaultThemeId() {
    _ensureInitialCustomThemeCleanup();
    const stored = localStorage.getItem(DEFAULT_THEME_KEY) || 'builtin-dark';
    // 復元済みのカスタムIDは有効な保存先。移行アーカイブを理由に組込みへ
    // 戻すと、配色移行が非表示のアーカイブだけを更新して元の配色を失う。
    const archivedTarget = !_readRawCustomThemes().some(theme => theme.id === stored)
      && _readPromotedInitialThemeSources().find(entry => entry.theme.id === stored)?.targetId;
    const next = _normalizeDefaultThemeId(archivedTarget || stored.replace(/^custom-simple-(dark|light|pastel|earth)$/, 'builtin-$1'));
    if (stored && next !== stored) {
      try { localStorage.setItem(DEFAULT_THEME_KEY, next); } catch {}
    }
    return next;
  }

  function setDefaultThemeId(id, options = {}) {
    const next = _normalizeDefaultThemeId(id);
    const before = _captureThemeSettingsStorage([DEFAULT_THEME_KEY, 'editor-theme-name']);
    localStorage.setItem(DEFAULT_THEME_KEY, next);
    localStorage.setItem('editor-theme-name', next);
    _pushThemeSettingsHistory('設定: テーマ切替', before, [DEFAULT_THEME_KEY, 'editor-theme-name'], next, options);
    return next;
  }

  function collectKnownThemeVarKeys() {
    const keys = new Set(Object.keys(DARK_VARS).concat(
      Object.keys(LIGHT_VARS),
      Object.keys(PASTEL_VARS),
      Object.keys(EARTH_VARS),
      Object.keys(GIRLY_VARS)
    ));
    COMMON_INTEGRATED_APP_STYLE_KEYS.forEach(k => keys.add(k));
    if (typeof global.getAllStyleKeys === 'function') global.getAllStyleKeys().forEach(k => keys.add(k));
    return keys;
  }

  function trackExistingThemeVars(root) {
    // Include edits made since the last application, regardless of which editor made them.
    collectKnownThemeVarKeys().forEach(key => {
      if (root.style.getPropertyValue(key)) _appliedThemeVarKeys.add(key);
    });
  }

  function clearKnownThemeVars() {
    const root = document.documentElement;
    collectKnownThemeVarKeys().forEach(k => root.style.removeProperty(k));
    _appliedThemeVarKeys.clear();
  }

  function invalidatePaletteTargetCache(targets = null) {
    _paletteTargetCache = targets;
    if (!_activeThemeColorSet) return;
    if (_paletteBindRaf) return;
    const requestFrame = global.requestAnimationFrame || (fn => setTimeout(fn, 16));
    _paletteBindRaf = requestFrame(() => {
      _paletteBindRaf = 0;
      if (_activeThemeColorSet) bindPaletteTargets(_activeThemeColorSet);
    });
  }

  const PALETTE_DETAIL_PANELS = '#detail-tab-board-card, #detail-tab-board-line';
  let _paletteFullRescanQueued = false;

  function ensurePaletteObserver() {
    if (_paletteObserver || typeof MutationObserver === 'undefined') return;
    if (!document.body) {
      if (!_paletteObserverWaiting && typeof global.addEventListener === 'function') {
        _paletteObserverWaiting = true;
        global.addEventListener('DOMContentLoaded', () => {
          _paletteObserverWaiting = false;
          ensurePaletteObserver();
          invalidatePaletteTargetCache();
        }, { once: true });
      }
      return;
    }
    if (global.GBMutationBus) {
      _paletteObserver = global.GBMutationBus.subscribe('theme-palette-targets', {
        // 対象一覧を捨てた後で、作り直し待ちの間は調べても結果は変わらない。画面の作り直しで
        // 大量の要素が追加された時に、要素ごとの検索を省く。
        // 詳細欄（トピック・線）の外で対象が1件でも変われば文書全体を取り直すと決まるので、以後の変化は
        // 調べない（最初の一致で探索を止めるのと同じ負荷）。詳細欄の中だけの変化は全件を受け取り、
        // 文書全体を探し直さずに差分で直す。
        filter: (mutation) => {
          if (_paletteFullRescanQueued || paletteInvalidationPending()) return false;
          if (!paletteMutationTouchesTargets([mutation])) return false;
          if (!mutation.target?.closest?.(PALETTE_DETAIL_PANELS)) _paletteFullRescanQueued = true;
          return true;
        },
        callback: (mutations) => {
          if (_paletteFullRescanQueued) {
            _paletteFullRescanQueued = false;
            invalidatePaletteTargetCache();
            return;
          }
          handlePaletteDomMutations(mutations);
        },
        throttle: 50,
      });
    } else {
      _paletteObserver = new MutationObserver(handlePaletteDomMutations);
      _paletteObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  function paletteMutationTouchesTargets(mutations) {
    for (const mutation of mutations || []) {
      const nodes = [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])];
      if (nodes.some(paletteNodeTouchesTarget)) return true;
    }
    return false;
  }

  function paletteInvalidationPending() {
    return !_paletteTargetCache && (!!_paletteBindRaf || !_activeThemeColorSet);
  }

  // 対象の選択子を1つにまとめ、要素1つあたりの検索を1回にする（選択子ごとに
  // 部分木を検索すると、大きな画面の作り直しで数十回の全体検索になる）。
  const PALETTE_TARGET_SELECTOR = PALETTE_TARGET_SPECS.map(([selector]) => selector).join(', ');

  // 段組みの組み直しでは、同じ行が1回の通知の中で外す・付けるを繰り返す。行内の検索結果は
  // 同じ通知の処理中（同期で続く間）は変わらないので、その間だけ使い回す。
  let _paletteRowCheckMemo = null;

  function paletteNodeTouchesTarget(node) {
    if (!node || node.nodeType !== 1) return false;
    // 段組みで移る行の外枠は配色対象ではない。行内に追加されたボタン等は
    // 従来どおり調べ、配色対象の追加・削除・順序変更を取りこぼさない。
    if (node.localName === 'div' && node.className === 'sn2-row' && !node.id) {
      if (!_paletteRowCheckMemo) {
        _paletteRowCheckMemo = new Map();
        queueMicrotask(() => { _paletteRowCheckMemo = null; });
      }
      let touches = _paletteRowCheckMemo.get(node);
      if (touches === undefined) {
        touches = !!node.querySelector(PALETTE_TARGET_SELECTOR);
        _paletteRowCheckMemo.set(node, touches);
      }
      return touches;
    }
    if (paletteNodeIsBoardRenderMutation(node)) return false;
    try {
      return !!(node.matches?.(PALETTE_TARGET_SELECTOR) || node.querySelector?.(PALETTE_TARGET_SELECTOR));
    } catch {
      return PALETTE_TARGET_SPECS.some(([selector]) => {
        try {
          return node.matches?.(selector) || !!node.querySelector?.(selector);
        } catch {
          return true;
        }
      });
    }
  }

  function paletteNodeIsBoardRenderMutation(node) {
    const role = node.getAttribute?.('data-bd-role') || '';
    if (role === 'nodes' || role === 'svg' || role === 'resize-layer') return true;
    if (node.classList?.contains('bd-node') || node.classList?.contains('bd-conn-label')) return true;
    if (node.dataset?.connId || node.dataset?.bdNodeId) return true;
    if (node.closest?.('[data-bd-role="nodes"], [data-bd-role="svg"], [data-bd-role="resize-layer"]')) return true;
    if (node.ownerSVGElement?.getAttribute?.('data-bd-role') === 'svg') return true;
    return false;
  }

  function handlePaletteDomMutations(mutations) {
    // トピックと線の詳細だけが入れ替わった時は、ボードの全カード・全線を
    // 検索し直さない。混在した変更と強制更新は従来どおり文書全体を調べる。
    if (_paletteTargetCache && mutations?.length) {
      const panels = new Set(mutations.map(m => m.target?.closest?.(PALETTE_DETAIL_PANELS)));
      if ([...panels].every(panel => panel?.isConnected && panel.ownerDocument === document)) {
        const elements = new Set();
        for (const { el } of _paletteTargetCache) {
          if (el.isConnected && el.ownerDocument === document) elements.add(el);
        }
        for (const panel of panels) {
          panel.querySelectorAll(PALETTE_TARGET_SELECTOR).forEach(el => elements.add(el));
        }
        const ordered = [...elements].sort((a, b) => {
          if (a === b) return 0;
          return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
        });
        invalidatePaletteTargetCache(groupPaletteTargets(ordered));
        return;
      }
    }
    if (paletteMutationTouchesTargets(mutations)) invalidatePaletteTargetCache();
  }

  function collectPaletteTargets(options = {}) {
    if (!options.force && _paletteTargetCache) return _paletteTargetCache;
    ensurePaletteObserver();
    // 全画面の走査は一度にし、従来の選択子ごとの順序・番号・重複を保つ。
    _paletteTargetCache = groupPaletteTargets(document.querySelectorAll(PALETTE_TARGET_SELECTOR));
    return _paletteTargetCache;
  }

  function groupPaletteTargets(elements) {
    const groups = PALETTE_TARGET_SPECS.map(() => []);
    elements.forEach(el => {
      PALETTE_TARGET_SPECS.forEach(([selector, target], groupIndex) => {
        if (!el.matches(selector)) return;
        const group = groups[groupIndex];
        group.push({ el, index: group.length, target });
      });
    });
    return groups.flat();
  }

  function bindPaletteTargets(palette, options = {}) {
    const colorSet = _effectiveThemeColorSet(palette, RAINBOW_PALETTE);
    collectPaletteTargets({ force: options.force === true }).forEach(({ el, index, target }) => {
      const normalizedTarget = target === 'pane-tab' || target === 'panelset-tab'
        ? 'panel-tab'
        : (target === 'detail-tab' ? 'inner-tab' : target);
      // 同じ値の書き直しでも「属性が変わった」という通知が全対象へ飛ぶ（ノートの見出しなら、保存のたびに
      // 全見出しの保存用の変換をやり直させる）ので、値が違う時だけ書く。
      const paletteIndex = String(index % colorSet.length);
      if (el.dataset.themePaletteTarget !== normalizedTarget) el.dataset.themePaletteTarget = normalizedTarget;
      if (el.dataset.themePaletteIndex !== paletteIndex) el.dataset.themePaletteIndex = paletteIndex;
    });
    if (options.apply === false) return;
    applyThemeUiApplications(null, { bindTargets: false });
  }

  function ensureThemeUiPaletteTargets(options = {}) {
    if (options.bindTargets === false) return;
    const palette = _activeThemeColorSet
      || readStoredThemeColorSet()
      || resolveThemeColorSet(getThemeById(getDefaultThemeId()));
    if (!palette) return;
    _activeThemeColorSet = _effectiveThemeColorSet(palette, RAINBOW_PALETTE);
    bindPaletteTargets(_activeThemeColorSet, { apply: false, force: options.forceTargets === true });
  }

  function paintThemeColorSet(colors, options = {}) {
    ensurePaletteRuntimeStyle();
    const palette = _effectiveThemeColorSet(colors, RAINBOW_PALETTE, options.themeDef);
    const root = document.documentElement;
    for (let i = 0; i < 10; i += 1) {
      const key = `--theme-palette-${i}`;
      const value = palette[i % palette.length];
      if (root.style.getPropertyValue(key).trim() !== value) root.style.setProperty(key, value);
      root.style.setProperty(`--theme-palette-text-${i}`, getAccentTextColor(value));
    }
    if (options.bindTargets !== false) bindPaletteTargets(palette);
    else applyThemeUiApplications(null, { bindTargets: false });
    return palette;
  }

  function applyPaletteTargets(themeDef) {
    cancelThemeColorSetCommit();
    const themePalette = resolveThemeColorSet(themeDef);
    const storedPalette = readStoredThemeColorSet();
    const palette = paintThemeColorSet(storedPalette || themePalette, { themeDef });
    _activeThemeColorSet = palette;
    if (storedPalette && themeColorSetsEqual(storedPalette, themePalette)) {
      try { localStorage.removeItem(THEME_COLOR_SET_KEY); } catch {}
    }
  }

  function getThemeColorSet(themeDef, options = {}) {
    const activePalette = _activeThemeColorSet;
    const palette = themeDef
      ? resolveThemeColorSet(themeDef)
      : (readStoredThemeColorSet() || activePalette || resolveThemeColorSet(getThemeById(getDefaultThemeId())));
    return palette.slice();
  }

  function setThemeColorSet(colors, options = {}) {
    const next = normalizeThemeColorSet(colors, getThemeColorSet());
    const commitOptions = {
      ...options,
      skipHistory: options.skipHistory === true || _themeSettingsHistorySuppressed(options),
    };
    if (options.save !== false) {
      scheduleThemeColorSetCommit(next, commitOptions);
    }
    const applied = options.apply !== false ? paintThemeColorSet(next, { bindTargets: options.bindTargets !== false && options.immediateTargets === true }) : next;
    _activeThemeColorSet = applied.slice();
    if (options.save === false) {
      if (options.bindTargets !== false) bindPaletteTargets(next);
      if (options.renderBoard !== false) scheduleBoardRender();
      global.dispatchEvent(new CustomEvent('meldex-theme-color-set-change', { detail: { colorSet: next } }));
    }
    return next;
  }

  function flushThemeColorSetStorage() {
    const pending = _pendingThemeColorSetStorage;
    _pendingThemeColorSetStorage = null;
    pending?.();
  }

  function scheduleThemeColorSetCommit(colors, options = {}) {
    cancelThemeColorSetCommit();
    const token = ++_themeColorSetCommitToken;
    const scheduledThemeId = getDefaultThemeId();
    _pendingThemeColorSetStorage = () => {
      if (getDefaultThemeId() !== scheduledThemeId) return;
      const before = _captureThemeSettingsStorage([THEME_COLOR_SET_KEY]);
      try { localStorage.setItem(THEME_COLOR_SET_KEY, JSON.stringify(colors)); } catch {}
      _pushThemeSettingsHistory('設定: テーマカラーセット変更', before, [THEME_COLOR_SET_KEY], '', options);
    };
    _themeColorSetCommitTimer = setTimeout(() => {
      if (token !== _themeColorSetCommitToken) return;
      _themeColorSetCommitTimer = 0;
      flushThemeColorSetStorage();
      if (getDefaultThemeId() !== scheduledThemeId) return;
      if (options.bindTargets !== false) bindPaletteTargets(colors);
      if (options.renderBoard !== false) scheduleBoardRender();
      global.dispatchEvent(new CustomEvent('meldex-theme-color-set-change', { detail: { colorSet: colors } }));
    }, options.delay == null ? 120 : Math.max(0, options.delay));
  }

  function cancelThemeColorSetCommit() {
    clearTimeout(_themeColorSetCommitTimer);
    _themeColorSetCommitTimer = 0;
    _pendingThemeColorSetStorage = null;
    _themeColorSetCommitToken += 1;
  }

  function resetThemeColorSet(options = {}) {
    return setThemeColorSet(resolveThemeColorSet(getThemeById(getDefaultThemeId())), options);
  }
