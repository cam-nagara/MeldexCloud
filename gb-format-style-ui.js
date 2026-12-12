/* gb-format-style-ui.js: preview-first format controls for theme/style tabs */
(function () {
  'use strict';

  const PAGE_BG = 'var(--page-bg, var(--bg))';
  const LINE_RE = /border|grid|hr|active|spread|drop|group|anchor|枠線|罫線|区切り|引用線|グループ|アンカー|線|太さ/i;
  const CARET_RE = /caret|cursor|カーソル/i;
  const BG_RE = /bg|background|背景|selection|選択/i;
  const TEXT_RE = /fg|textColor|baseTextColor|文字|本文|リンク|タイトル|見出し|セル|ヘッダー|エントリ|メタ|アイコン/i;
  const STYLE_LEFT_ACCENT_WIDTH = '6px';
  const STYLE_UNDERLINE_WIDTH = '2px';
  // 箇条書き・番号付きリストの階層も見出しと同じ書式（サイズ・フチ・アクセント等）を持つ。
  const SETTINGS_GENERATED_STYLE_BASE_RE = /^--(?:page-(?:title|text|h[1-6]|quote|quote-cite|link|(?:ul|ol)-[1-6])|db-(?:th|entity|cell))$/;
  let _settingsStyleRowSeq = 0;
  const _settingsStyleDefs = new Map();

  function _e(value) {
    return MeldexEscape.html(value);
  }

  function _e2eId(...parts) {
    return parts
      .map(part => String(part == null ? '' : part).trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, ''))
      .filter(Boolean)
      .join('-');
  }

  function _e2eFallbackText(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return '';
    const ascii = text.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (ascii) return ascii;
    return Array.from(text).map(ch => ch.charCodeAt(0).toString(16)).join('-');
  }

  function _cssVar(key) {
    if (!key) return '';
    const read = name => (typeof getCssVar === 'function'
      ? getCssVar(name)
      : getComputedStyle(document.documentElement).getPropertyValue(name).trim());
    const value = read(key);
    if (value) return value;
    const inherited = _inheritedStyleKey(key);
    return inherited ? read(inherited) : value;
  }

  // 未設定の時に引き継ぐ項目。シートの候補値（列タイプごと）は、v0.7.515 の「候補値」共通の設定を初期値にする。
  function _inheritedStyleKey(key) {
    const match = String(key || '').match(/^--db-option-(?:select|multi|relation|rollup|tag|multi-relation|multi-source-relation|user|multi-user|status)-(fg|bg|bold|italic|strike|font-size|radius|padding-x|border-color|border-width)$/);
    return match ? `--db-option-chip-${match[1]}` : '';
  }

  // 見本の CSS で使う変数参照（引き継ぎ元があれば代替値に入れる）。
  function _varRef(key, fallback) {
    const inherited = _inheritedStyleKey(key);
    const tail = inherited ? `var(${inherited}${fallback ? `, ${fallback}` : ''})` : (fallback || '');
    return tail ? `var(${key}, ${tail})` : `var(${key})`;
  }

  function _isTransparent(value) {
    const v = String(value || '').replace(/\s+/g, '').toLowerCase();
    return !v || v === 'transparent' || v === 'rgba(0,0,0,0)' || v === 'rgba(0,0,0,0.0)';
  }

  function _pxNumber(value, fallback) {
    const m = String(value == null ? '' : value).match(/-?\d+(\.\d+)?/);
    return m ? parseFloat(m[0]) : (fallback == null ? '' : fallback);
  }

  function _previewFontSize(label) {
    if (typeof STYLE_PREVIEW_FONT_SIZES === 'undefined') return null;
    const key = String(label || '');
    return STYLE_PREVIEW_FONT_SIZES[key] || STYLE_PREVIEW_FONT_SIZES[`見出し ${key}`] || null;
  }

  function _setRootStyle(key, value) {
    if (!key) return;
    const v = value == null ? '' : String(value);
    if (v) document.documentElement.style.setProperty(key, v);
    else document.documentElement.style.removeProperty(key);
    if (typeof _settingsThemeMarkDirty === 'function') _settingsThemeMarkDirty();
  }

  function _setThemeStyle(key, value) {
    if (!key) return;
    if (value == null || value === '') {
      _setRootStyle(key, '');
      if (typeof updateCsSwatch === 'function') updateCsSwatch(key, '');
      return;
    }
    if (key === '--ui-accent' && /^#[0-9a-f]{6}$/i.test(String(value))
      && typeof _settingsThemeApplyAccentColor === 'function') {
      if (typeof MeldexThemeManager !== 'undefined' && MeldexThemeManager.getUseOsAccentColor?.()) {
        MeldexThemeManager.setUseOsAccentColor(false);
      }
      if (_settingsThemeApplyAccentColor(value)) {
        const mode = document.getElementById('settings-theme-accent-mode');
        if (mode) mode.value = 'custom';
        if (typeof _settingsThemeSyncAccentSwatch === 'function') _settingsThemeSyncAccentSwatch();
        return;
      }
    }
    if (key.includes('font') && typeof setThemeFontSetting === 'function') {
      setThemeFontSetting(key, value || '');
    } else if (typeof setColorSetting === 'function') {
      setColorSetting(key, value || '');
    } else {
      _setRootStyle(key, value);
    }
    if (typeof updateCsSwatch === 'function') updateCsSwatch(key, value || '');
  }

  function _styleBaseKey(key) {
    const raw = String(key || '').trim();
    if (!raw.startsWith('--')) return '';
    const stripped = raw
      .replace(/-(?:fg|color|bg|font|bold|italic|font-size|stroke-color|stroke-width|left-accent|underline|accent-color)$/i, '');
    // '--fg' → '--' のように意味のあるベース名が抽出できなかった場合は空扱い
    // （仮想キー `---bg` 等を作って共通変数 `--bg` と衝突させないため）
    if (stripped === '--' || !/^--[a-z0-9]/i.test(stripped)) return '';
    return stripped;
  }

  function _settingsBase(def) {
    if (!def || def.line || CARET_RE.test(def.label || '') || /選択|背景|ボーダー|枠線|罫線|区切り|引用線/.test(def.label || '')) return '';
    return _styleBaseKey(def.base || def.fg || def.font || def.bold || def.italic || def.bg || '');
  }

  function _settingsKey(def, prop, suffix) {
    if (def?.[prop]) return def[prop];
    const base = _settingsBase(def);
    return base && SETTINGS_GENERATED_STYLE_BASE_RE.test(base) ? `${base}${suffix}` : '';
  }

  function _activeFlag(value) {
    const v = String(value == null ? '' : value).trim().toLowerCase();
    if (/^0(?:\.0+)?(?:px|em|rem|%)?$/.test(v)) return false;
    return !!v && v !== '0' && v !== 'none' && v !== 'normal' && v !== 'false';
  }

  function _defByLabel(label) {
    for (const list of Object.values(UI_STYLE_SECTIONS || {})) {
      const found = list.find(item => item.label === label);
      if (found) return found;
    }
    return null;
  }

  function _registerSettingsDef(def) {
    const id = `settings-style-${++_settingsStyleRowSeq}`;
    _settingsStyleDefs.set(id, def);
    return id;
  }

  function _themeUiPopupStateId(previewEl, target) {
    const requested = previewEl?.dataset?.themeUiEditStateId
      || previewEl?.dataset?.themeUiStateId
      || 'normal';
    const states = Array.isArray(target?.states) ? target.states : [];
    return states.includes(requested) ? requested : (states[0] || 'normal');
  }

  function _themeUiStateLabel(target, stateId) {
    return target?.stateLabels?.[stateId]
      || ({ normal: 'オフ／通常', hover: 'カーソルオーバー', selected: 'オン／選択' })[stateId]
      || stateId;
  }

  function _themeUiRowFormatDef(targetId, stateId) {
    if (!targetId || typeof _settingsThemePreviewAutoTargetForRow !== 'function') return null;
    const rowTargetId = targetId === 'folder-tree-folder' ? 'folder' : targetId;
    const sections = typeof UI_STYLE_SECTIONS !== 'undefined' ? Object.values(UI_STYLE_SECTIONS) : [];
    for (const defs of sections) {
      for (const candidate of defs || []) {
        const resolved = _settingsThemePreviewAutoTargetForRow(candidate);
        if (resolved?.targetId === rowTargetId && resolved?.stateId === stateId) return candidate;
      }
    }
    return null;
  }

  function _themeUiFormatDef(previewEl, fallbackDef) {
    const targetId = previewEl?.dataset?.themeUiTargetId || fallbackDef?.__themeUiTargetId || '';
    if (!targetId || typeof MeldexThemeManager === 'undefined') return fallbackDef;
    const target = (MeldexThemeManager.THEME_UI_TARGETS || []).find(item => item.id === targetId);
    const stateId = _themeUiPopupStateId(previewEl, target);
    const vars = target?.formatVars?.[stateId];
    const rowDef = vars ? null : _themeUiRowFormatDef(targetId, stateId);
    if (!vars && !rowDef) return { ...(fallbackDef || {}), __themeUiTargetId: targetId, __themeUiStateId: stateId };
    return {
      ...(fallbackDef || {}),
      ...(rowDef || {}),
      label: `${target.label}（${_themeUiStateLabel(target, stateId)}）`,
      text: target.label,
      ...(vars ? {
        fg: vars.fg,
        bg: vars.bg,
        line: vars.border,
        width: vars.borderWidth,
        lineStyle: vars.borderStyle,
        leftAccent: vars.leftAccent,
        underline: vars.underline,
        accent: vars.accent,
        bold: vars.bold,
        italic: vars.italic,
        font: vars.font,
        fontSize: vars.fontSize,
        lineHeight: vars.lineHeight,
      } : {}),
      __themeUiTargetId: target.id,
      __themeUiStateId: stateId,
    };
  }

  function _defByPreview(previewEl) {
    const directBgKey = previewEl?.dataset?.styleBgKey || '';
    if (directBgKey) {
      return {
        label: previewEl?.dataset?.styleLabel || 'パネルの背景',
        bg: directBgKey,
        bgType: previewEl?.dataset?.styleBgType || '',
        __backgroundOnly: true,
      };
    }
    const stateId = previewEl?.dataset?.themeStateId || '';
    if (stateId && typeof window.settingsThemeStateCoverageManifest === 'function') {
      const entry = window.settingsThemeStateCoverageManifest().find(item => item.id === stateId);
      if (entry) {
        return {
          label: entry.sectionLabel,
          ...(entry.property === 'backgroundColor' ? { bg: entry.key }
            : entry.property === 'color' ? { fg: entry.key }
              : { line: entry.key }),
          __themeStateEntry: entry,
        };
      }
    }
    const id = previewEl?.dataset?.styleId || '';
    const registered = id && _settingsStyleDefs.get(id);
    if (registered) return _themeUiFormatDef(previewEl, registered);
    const section = previewEl?.dataset?.styleSection || '';
    const label = previewEl?.dataset?.styleLabel || '';
    if (section && label) {
      const exact = (UI_STYLE_SECTIONS?.[section] || []).find(item => item.label === label);
      if (exact) return _themeUiFormatDef(previewEl, {
        ...exact,
        __themeUiTargetId: previewEl?.dataset?.themeUiTargetId || '',
        __themeUiStateId: previewEl?.dataset?.themeUiStateId || '',
      });
    }
    return _themeUiFormatDef(previewEl, _defByLabel(label));
  }

  function _isBgOnlySettingsDef(def) {
    return !!(def && def.bg && !def.fg && !def.bold && !def.italic && !def.font && !def.fontSize && !def.line && !def.width);
  }

  function _swatchBackgroundValue(key) {
    const value = _cssVar(key);
    return _isTransparent(value) ? 'transparent' : value;
  }

  // 透過値を示すためのチェッカー柄（背景色 bg-only スウォッチで使用）。
  // 2レイヤーのチェッカーは position/size を個別プロパティで指定する方が確実。
  const _CHECKER_BG_IMAGE =
    'linear-gradient(45deg,#666 25%,transparent 25%,transparent 75%,#666 75%),' +
    'linear-gradient(45deg,#666 25%,transparent 25%,transparent 75%,#666 75%)';
  const _CHECKER_BG_SIZE = '6px 6px';
  const _CHECKER_BG_POSITION = '0 0,3px 3px';
  const _CHECKER_BG_INLINE_STYLE = `background-image:${_CHECKER_BG_IMAGE};background-size:${_CHECKER_BG_SIZE};background-position:${_CHECKER_BG_POSITION}`;

  function _applyBgOnlySwatchBackground(swatchEl, key) {
    const value = _cssVar(key);
    if (_isTransparent(value)) {
      swatchEl.style.background = '';
      swatchEl.style.backgroundImage = _CHECKER_BG_IMAGE;
      swatchEl.style.backgroundSize = _CHECKER_BG_SIZE;
      swatchEl.style.backgroundPosition = _CHECKER_BG_POSITION;
    } else {
      swatchEl.style.backgroundImage = '';
      swatchEl.style.backgroundSize = '';
      swatchEl.style.backgroundPosition = '';
      swatchEl.style.background = value;
    }
  }

  function _styleBgColorWithPreservedAlpha(def, currentValue, color) {
    return color || '';
  }

  function _mapSettingsDef(def) {
    const map = {};
    const fields = [];
    const isCaret = !def.__themeUiTargetId && CARET_RE.test(def.label || '');
    const isLine = !!def.line && !def.fg && !def.bg;
    const add = (prop, key, fieldName) => {
      if (!key || map[prop]) return;
      map[prop] = key;
      fields.push(fieldName || prop);
    };
    if (def.fg) {
      const prop = isCaret ? 'caretColor' : 'textColor';
      add(prop, def.fg);
    }
    if (def.bg) add('bgColor', def.bg);
    if (def.__backgroundOnly) return { map, fields: [...new Set(fields)] };
    if (!isCaret && !isLine) {
      // 明示的に定義されたフィールドを優先追加。
      // ベースキーが抽出できない行（--fg のように共通変数のみの行）では
      // _settingsKey が '' を返すため、仮想フィールドは add() で自動スキップされる。
      add('fontSize', _settingsKey(def, 'fontSize', '-font-size'));
      if (def.lineHeight) map.lineHeight = def.lineHeight;
      add('fontFamily', _settingsKey(def, 'font', '-font'));
      add('fontWeight', _settingsKey(def, 'bold', '-bold'), 'bold');
      add('fontStyle', _settingsKey(def, 'italic', '-italic'), 'italic');
      if (def.strike) add('strike', def.strike);
      add('textStrokeColor', _settingsKey(def, 'stroke', '-stroke-color'));
      add('textStrokeWidth', _settingsKey(def, 'strokeWidth', '-stroke-width'));
      add('leftAccent', _settingsKey(def, 'leftAccent', '-left-accent'));
      add('underline', _settingsKey(def, 'underline', '-underline'));
      // 見出し等は要素固有のアクセント、ボタン等はテーマ共通アクセントを編集する。
      // 詳細設定にある色・文字・装飾の契約をプレビュー側でも欠落させない。
      add('accentColor', _settingsKey(def, 'accent', '-accent-color') || '--ui-accent');
      // 背景色仮想フィールドは def に bg プロパティが明示されていないときだけ生成する
      // （bg: null は「背景色コントロールを出さない」という明示的指定）
      if (!map.bgColor && !Object.prototype.hasOwnProperty.call(def || {}, 'bg')) {
        add('bgColor', _settingsKey(def, 'bg', '-bg'));
      }
    }
    if (def.line) add('borderColor', def.line);
    if (def.width) {
      const prop = isCaret ? 'caretWidth' : 'borderWidth';
      add(prop, def.width);
    }
    if (def.lineStyle) add('borderStyle', def.lineStyle);
    return { map, fields: [...new Set(fields)] };
  }

  function _makeThemeUiApplicationPopupEditor(def, previewEl) {
    if (!def
      || typeof _settingsThemePreviewAutoTargetForRow !== 'function'
      || typeof renderThemeUiApplicationEditor !== 'function'
      || typeof renderThemeUiAutoToneControls !== 'function'
      || typeof MeldexThemeManager === 'undefined') return null;
    const explicitTargetId = def.__themeUiTargetId || previewEl?.dataset?.themeUiTargetId || '';
    const resolved = explicitTargetId
      ? { targetId: explicitTargetId, stateId: def.__themeUiStateId || previewEl?.dataset?.themeUiEditStateId || previewEl?.dataset?.themeUiStateId || 'normal' }
      : _settingsThemePreviewAutoTargetForRow(def);
    const target = resolved && (MeldexThemeManager.THEME_UI_TARGETS || [])
      .find(item => item.id === resolved.targetId);
    if (!target) return null;

    const host = document.createElement('section');
    host.className = 'gb-fmt-theme-ui-editor';
    host.dataset.themeUiPopupTarget = target.id;
    host.dataset.themeUiPopupState = resolved.stateId || 'normal';
    host.dataset.e2eId = _e2eId('settings-theme-preview-auto', target.id);
    const stateId = resolved.stateId || 'normal';
    host.innerHTML = `<div class="gb-fmt-theme-ui-editor-title"><span>${_e(target.label)}</span></div>
      <div class="gb-tabbar" role="tablist" aria-label="編集する状態">${target.states.map(id =>
        `<button type="button" class="gb-inner-tab${id === stateId ? ' gb-inner-tab-active' : ''}" role="tab" aria-selected="${id === stateId}" tabindex="${id === stateId ? 0 : -1}" data-theme-ui-popup-state="${_e(id)}">${_e(_themeUiStateLabel(target, id))}</button>`).join('')}</div>`;
    host.querySelectorAll('[data-theme-ui-popup-state]').forEach(button => button.addEventListener('click', () => {
      previewEl.dataset.themeUiEditStateId = button.dataset.themeUiPopupState;
      window.openStylePreviewPopup?.(previewEl);
    }));
    host.querySelector('[role="tablist"]').addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const current = target.states.indexOf(stateId);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? target.states.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + target.states.length) % target.states.length;
      host.querySelector(`[data-theme-ui-popup-state="${target.states[next]}"]`).click();
      document.querySelector('.gb-fmt-popup [role="tab"][aria-selected="true"]')?.focus();
    });
    const formatMap = _mapSettingsDef(def).map;
    const colors = document.createElement('div');
    colors.className = 'gb-fmt-popup-row gb-fmt-theme-ui-colors';
    const config = MeldexThemeManager.getThemeUiApplications();
    for (const prop of MeldexThemeManager.THEME_UI_PROPS) {
      if (prop.id === 'fg' && !formatMap.textColor || prop.id === 'bg' && !formatMap.bgColor || prop.id === 'underline' && !formatMap.accentColor && !formatMap.borderColor) continue;
      if (!target.props.includes(prop.id) || (target.vars && !target.vars[stateId]?.[prop.id])) continue;
      const group = document.createElement('span');
      group.className = 'gb-fmt-popup-group cs-theme-ui-picker-wrap';
      group.innerHTML = `<span class="gb-fmt-popup-label">${_e(target.propLabels?.[prop.id] || prop.label)}</span>
        <select class="cs-theme-ui-native" tabindex="-1" data-theme-ui-setting="${_e(target.id)}|${_e(stateId)}|${prop.id}">${_themeUiSelectOptions(config[target.id][stateId][prop.id])}</select>
        <button type="button" class="gb-fmt-swatch" data-theme-ui-color-swatch aria-label="${_e(target.label)} ${_e(_themeUiStateLabel(target, stateId))} ${_e(prop.label)}の色を設定"></button>`;
      colors.appendChild(group);
    }
    host.appendChild(colors);
    return host;
  }

  function _clearThemeUiColorOverride(def, previewEl, map, prop) {
    const key = map[prop];
    if (!key || typeof MeldexThemeManager === 'undefined') return;
    const colorProp = prop === 'textColor' ? 'fg' : prop === 'bgColor' ? 'bg'
      : prop === 'accentColor' || prop === 'borderColor' ? 'underline' : '';
    if (!colorProp) return;
    const config = MeldexThemeManager.getThemeUiApplications();
    const resolved = def.__themeUiTargetId
      ? { targetId: def.__themeUiTargetId, stateId: def.__themeUiStateId }
      : typeof _settingsThemePreviewAutoTargetForRow === 'function' ? _settingsThemePreviewAutoTargetForRow(def) : null;
    let changed = false;
    for (const target of MeldexThemeManager.THEME_UI_TARGETS) {
      for (const state of target.states) {
        const raw = target.vars?.[state]?.[colorProp];
        const keys = Array.isArray(raw) ? raw : raw ? [raw] : [];
        const direct = !target.vars && target.id === resolved?.targetId && state === resolved?.stateId;
        if (!(keys.includes(key) || direct) || !target.props.includes(colorProp)) continue;
        if (config[target.id][state][colorProp] === 'none') continue;
        config[target.id][state][colorProp] = 'none';
        changed = true;
      }
    }
    if (changed) {
      MeldexThemeManager.saveThemeUiApplications(config, { skipHistory: true });
      if (typeof syncThemeUiApplicationSelectors === 'function') syncThemeUiApplicationSelectors(document.querySelector('.gb-fmt-popup') || previewEl);
    }
  }

  function _settingsValues(def, map) {
    return {
      textColor: map.textColor ? _cssVar(map.textColor) : '',
      bgColor: map.bgColor ? _cssVar(map.bgColor) : '',
      fontWeight: map.fontWeight && _cssVar(map.fontWeight) === 'bold' ? 'bold' : '',
      fontStyle: map.fontStyle && _cssVar(map.fontStyle) === 'italic' ? 'italic' : '',
      strike: map.strike && _cssVar(map.strike) === 'line-through',
      fontSize: map.fontSize ? _pxNumber(_cssVar(map.fontSize), _previewFontSize(def.label) || '') : '',
      fontFamily: map.fontFamily ? _cssVar(map.fontFamily) : '',
      textStrokeColor: map.textStrokeColor ? _cssVar(map.textStrokeColor) : '',
      textStrokeWidth: map.textStrokeWidth ? _pxNumber(_cssVar(map.textStrokeWidth), 0) : '',
      leftAccent: map.leftAccent ? _activeFlag(_cssVar(map.leftAccent)) : false,
      underline: map.underline ? _activeFlag(_cssVar(map.underline)) : false,
      accentColor: map.accentColor ? _cssVar(map.accentColor) : '',
      borderColor: map.borderColor ? _cssVar(map.borderColor) : '',
      borderWidth: map.borderWidth ? _pxNumber(_cssVar(map.borderWidth), 1) : '',
      borderStyle: map.borderStyle ? (_cssVar(map.borderStyle) || 'none') : '',
      caretColor: map.caretColor ? _cssVar(map.caretColor) : '',
      caretWidth: map.caretWidth ? _pxNumber(_cssVar(map.caretWidth), 2) : '',
    };
  }

  function _settingsPreviewStyle(def) {
    const { map } = _mapSettingsDef(def);
    const values = _settingsValues(def, map);
    const isCaret = CARET_RE.test(def.label || '');
    const previewSize = _previewFontSize(def.label);
    const bg = map.bgColor && !_isTransparent(values.bgColor) ? _varRef(map.bgColor) : PAGE_BG;
    const fg = map.textColor ? _varRef(map.textColor) : def.line ? _varRef(def.line) : 'var(--fg)';
    const lineWidth = map.borderWidth ? _varRef(map.borderWidth) : '3px';
    const lineStyle = map.borderStyle ? `var(${map.borderStyle}, none)` : 'solid';
    const fallbackAccent = map.borderColor ? `var(${map.borderColor})` : fg;
    const accent = map.accentColor ? `var(${map.accentColor}, ${fallbackAccent})` : fallbackAccent;
    const parts = [
      `background:${bg}`,
      `color:${fg}`,
    ];
    if (map.fontWeight) parts.push(`font-weight:${_varRef(map.fontWeight)}`);
    if (map.fontStyle) parts.push(`font-style:var(${map.fontStyle})`);
    if (map.strike) parts.push(`text-decoration:var(${map.strike})`);
    if (map.fontSize) {
      const fallback = previewSize ? `, ${previewSize}px` : '';
      if (_inheritedStyleKey(map.fontSize)) parts.push(`font-size:${_varRef(map.fontSize, previewSize ? `${previewSize}px` : '')}`);
      else parts.push(`font-size:var(${map.fontSize}${fallback})`);
    }
    if (map.lineHeight) parts.push(`line-height:var(${map.lineHeight}, ${_lineHeightFallback(def)}%)`);
    if (map.fontFamily) parts.push(`font-family:var(${map.fontFamily}, inherit)`);
    if (map.textStrokeColor) parts.push(`-webkit-text-stroke-color:var(${map.textStrokeColor})`, `-webkit-text-stroke-width:var(${map.textStrokeWidth || '--_zero'}, 0px)`, 'paint-order:stroke fill');
    if (values.leftAccent) parts.push(`box-shadow:-${STYLE_LEFT_ACCENT_WIDTH} 0 0 0 ${accent}`, `padding-left:${STYLE_LEFT_ACCENT_WIDTH}`);
    if (values.underline) parts.push(`border-bottom:${STYLE_UNDERLINE_WIDTH} solid ${accent}`);
    if (def.line) parts.push(`border-bottom:${lineWidth} ${lineStyle} ${_varRef(def.line)}`);
    if (isCaret) {
      const caretColor = `var(${map.caretColor || '--editor-caret-color'})`;
      const caretWidth = `var(${map.caretWidth || '--editor-caret-width'}, 2px)`;
      parts.push(
        'color:transparent',
        'font-size:0',
        'min-height:26px',
        `background-image:linear-gradient(${caretColor}, ${caretColor})`,
        'background-repeat:no-repeat',
        'background-position:center',
        `background-size:${caretWidth} calc(100% - 10px)`
      );
    }
    if (previewSize && !map.fontSize && !isCaret) parts.push(`font-size:${previewSize}px`);
    return parts.join(';');
  }

  function _settingsPreviewStyleForRender(def) {
    if (typeof window._settingsThemePreviewStyle === 'function') {
      return window._settingsThemePreviewStyle(def);
    }
    return _settingsPreviewStyle(def);
  }

  function _refreshSettingsPreviewElement(previewEl, def) {
    if (!previewEl?.setAttribute || !def) return;
    if (previewEl.dataset?.stylePreviewNative === '1') return;
    previewEl.setAttribute('style', _settingsPreviewStyleForRender(def));
  }

  function _settingsPreviewE2eId(def, styleId = '') {
    const numberKeys = [
      ...(Array.isArray(def?.numbers) ? def.numbers : []),
      ...(Array.isArray(def?.popupNumbers) ? def.popupNumbers : []),
    ].map(item => item?.key || '').filter(Boolean).join('_');
    return _e2eId(
      'settings-theme-style-preview',
      def?.fg,
      def?.bg,
      def?.line,
      def?.font,
      def?.bold,
      def?.italic,
      def?.fontSize,
      def?.width,
      numberKeys,
      styleId || _e2eFallbackText(def?.label || def?.text)
    );
  }

  function _numberSpecValue(spec) {
    const fallback = spec?.fallback ?? spec?.value ?? spec?.min ?? 0;
    return _pxNumber(_cssVar(spec?.key), fallback);
  }

  function _lineHeightFallback(def) {
    const key = String(def?.lineHeight || '');
    if (key === '--page-text-line-height') return 160;
    if (/^--page-h[1-6]-line-height$/.test(key)) return 130;
    if (/^--outliner-/.test(key)) return 115;
    return 100;
  }

  function _popupNumberSpecs(def, map) {
    const specs = [
      ...(Array.isArray(def?.numbers) ? def.numbers : []),
      ...(Array.isArray(def?.popupNumbers) ? def.popupNumbers : []),
    ];
    if (map?.lineHeight && !specs.some(spec => spec?.key === map.lineHeight)) {
      specs.push({
        label: '行間',
        key: map.lineHeight,
        units: ['px', '%'],
        defaultUnit: '%',
        fallback: _lineHeightFallback(def),
        unitLimits: {
          px: { min: 8, max: 200, step: 1 },
          '%': { min: 50, max: 400, step: 1 },
        },
      });
    }
    return specs;
  }

  function _popupNumberState(spec, previewEl) {
    const units = Array.isArray(spec?.units) && spec.units.length
      ? spec.units.map(unit => String(unit))
      : [String(spec?.unit || '')];
    const raw = _cssVar(spec?.key);
    const numeric = _pxNumber(raw, null);
    let unit = units.includes('%') && /%\s*$/.test(raw) ? '%'
      : units.includes('px') && /px\s*$/i.test(raw) ? 'px'
        : (spec?.defaultUnit || units[0] || '');
    let value = numeric;
    if (value == null || !Number.isFinite(value)) {
      const useComputedLineHeight = Array.isArray(spec?.units) && spec.units.length > 1;
      const computedLineHeight = useComputedLineHeight && previewEl ? _pxNumber(getComputedStyle(previewEl).lineHeight, null) : null;
      const computedFontSize = useComputedLineHeight && previewEl ? _pxNumber(getComputedStyle(previewEl).fontSize, null) : null;
      if (useComputedLineHeight && Number.isFinite(computedLineHeight) && Number.isFinite(computedFontSize) && computedFontSize > 0 && unit === '%') {
        value = computedLineHeight / computedFontSize * 100;
      } else if (useComputedLineHeight && Number.isFinite(computedLineHeight) && unit === 'px') {
        value = computedLineHeight;
      } else {
        value = Number(spec?.fallback ?? spec?.value ?? spec?.min ?? 0);
      }
    } else if (units.includes('%') && !/[a-z%]\s*$/i.test(raw)) value *= 100;
    if (!units.includes(unit)) unit = units[0] || '';
    if (Number.isFinite(value)) value = Math.round(value * 100) / 100;
    return { value, unit, units };
  }

  function _numberAttr(name, value) {
    return value == null ? '' : ` ${name}="${_e(value)}"`;
  }

  function _renderNumberSpec(spec) {
    const key = spec?.key || '';
    if (!key) return '';
    const value = _numberSpecValue(spec);
    const unit = spec.unit || '';
    const controlId = _e2eId('settings-theme-number', key);
    const label = spec.label || key || '数値';
    const labelAttrs = `aria-label="${_e(label)}" title="${_e(label)}"`;
    const common = [
      `data-number-key="${_e(key)}"`,
      `data-unit="${_e(unit)}"`,
      _numberAttr('min', spec.min).trim(),
      _numberAttr('max', spec.max).trim(),
      _numberAttr('step', spec.step ?? 1).trim(),
    ].filter(Boolean).join(' ');
    const range = spec.slider ? `<input type="range" class="cs-alpha cs-number-range" value="${_e(value)}" ${common} ${labelAttrs} data-e2e-id="${_e(controlId + '-range')}" data-oninput="setNumericStyleSetting(this)">` : '';
    return `<div class="cs-row-group cs-row-group--number">
      <span class="cs-row-group-label">${_e(spec.label || '')}</span>
      ${range}
      <input type="number" class="cs-width-input cs-number-input" value="${_e(value)}" ${common} ${labelAttrs} data-e2e-id="${_e(controlId + '-input')}" data-oninput="setNumericStyleSetting(this)" data-onchange="setNumericStyleSetting(this)">
      <span class="cs-number-unit">${_e(unit)}</span>
    </div>`;
  }

  function _makePopupNumberRows(def, previewEl, specs = []) {
    if (!Array.isArray(specs) || !specs.length) return [];
    return specs.map(spec => {
      const key = spec?.key || '';
      if (!key) return null;
      const numberState = _popupNumberState(spec, previewEl);
      const value = numberState.value;
      let selectedUnit = numberState.unit;
      const controlId = _e2eId('settings-theme-number', key);
      const label = spec.label || key || '数値';
      const row = document.createElement('div');
      row.className = 'gb-fmt-popup-row gb-fmt-popup-row--number';
      row.style.display = 'flex';
      row.style.alignItems = 'center';
      row.style.gap = '6px';
      row.style.padding = '3px 0';

      const labelSpan = document.createElement('span');
      labelSpan.className = 'gb-fmt-popup-label';
      labelSpan.textContent = label;
      labelSpan.style.minWidth = '54px';
      labelSpan.style.fontSize = '11px';
      labelSpan.style.color = 'var(--fg2)';
      row.appendChild(labelSpan);

      const updateValue = (val) => {
        const strVal = String(val == null ? '' : val).trim();
        const finalVal = strVal ? strVal + selectedUnit : '';
        if (typeof applySettingsThemeStyleSetting === 'function') {
          applySettingsThemeStyleSetting(key, finalVal);
        } else {
          _setThemeStyle(key, finalVal);
        }
        _refreshSettingsPreviewElement(previewEl, def);
      };

      if (spec.slider) {
        const range = document.createElement('input');
        range.type = 'range';
        range.className = 'cs-alpha cs-number-range';
        range.value = String(value);
        if (spec.min != null) range.min = String(spec.min);
        if (spec.max != null) range.max = String(spec.max);
        range.step = String(spec.step ?? 1);
        range.setAttribute('data-e2e-id', controlId + '-range');
        range.setAttribute('aria-label', label);
        range.title = label;
        range.style.flex = '1';
        range.style.minWidth = '60px';
        range.addEventListener('input', () => {
          numInput.value = range.value;
          updateValue(range.value);
        });
        row.appendChild(range);
      }

      const numInput = document.createElement('input');
      numInput.type = 'number';
      numInput.className = 'gb-fmt-text cs-number-input';
      numInput.value = String(value);
      const applyBounds = () => {
        const limits = spec.unitLimits?.[selectedUnit] || spec;
        if (limits.min != null) numInput.min = String(limits.min); else numInput.removeAttribute('min');
        if (limits.max != null) numInput.max = String(limits.max); else numInput.removeAttribute('max');
        numInput.step = String(limits.step ?? 1);
        const rangeEl = row.querySelector('input[type="range"]');
        if (rangeEl) {
          if (limits.min != null) rangeEl.min = String(limits.min); else rangeEl.removeAttribute('min');
          if (limits.max != null) rangeEl.max = String(limits.max); else rangeEl.removeAttribute('max');
          rangeEl.step = String(limits.step ?? 1);
        }
      };
      applyBounds();
      numInput.setAttribute('data-e2e-id', controlId + '-input');
      numInput.setAttribute('aria-label', label);
      numInput.title = label;
      numInput.style.width = '48px';
      numInput.style.textAlign = 'right';
      numInput.addEventListener('input', () => {
        const rangeEl = row.querySelector('input[type="range"]');
        if (rangeEl) rangeEl.value = numInput.value;
        updateValue(numInput.value);
      });
      numInput.addEventListener('change', () => {
        const rangeEl = row.querySelector('input[type="range"]');
        if (rangeEl) rangeEl.value = numInput.value;
        updateValue(numInput.value);
      });
      row.appendChild(numInput);

      if (numberState.units.length > 1) {
        const unitSelect = document.createElement('select');
        unitSelect.className = 'gb-select gb-fmt-sel';
        unitSelect.setAttribute('aria-label', `${label}の単位`);
        unitSelect.title = `${label}の単位`;
        unitSelect.style.width = '52px';
        numberState.units.forEach(unit => {
          const option = document.createElement('option');
          option.value = unit;
          option.textContent = unit;
          option.selected = unit === selectedUnit;
          unitSelect.appendChild(option);
        });
        unitSelect.addEventListener('change', () => {
          const previousUnit = selectedUnit;
          const nextUnit = unitSelect.value;
          const current = Number(numInput.value);
          const fontSize = Math.max(1, _pxNumber(getComputedStyle(previewEl).fontSize, 13));
          if (Number.isFinite(current) && previousUnit !== nextUnit) {
            const converted = previousUnit === '%' && nextUnit === 'px'
              ? current * fontSize / 100
              : previousUnit === 'px' && nextUnit === '%'
                ? current / fontSize * 100
                : current;
            numInput.value = String(Math.round(converted * 100) / 100);
          }
          selectedUnit = nextUnit;
          applyBounds();
          updateValue(numInput.value);
        });
        row.appendChild(unitSelect);
      } else if (selectedUnit) {
        const unitSpan = document.createElement('span');
        unitSpan.className = 'cs-number-unit';
        unitSpan.textContent = selectedUnit;
        unitSpan.style.fontSize = '11px';
        unitSpan.style.color = 'var(--fg2)';
        unitSpan.style.marginLeft = '2px';
        row.appendChild(unitSpan);
      }

      return row;
    }).filter(Boolean);
  }

  function renderStyleRowUnified(def) {
    // 「ルビ表示」の既定値の行は専用の部品で描く。共通の行描画（renderStyleRow）をこの関数で
    // 置き換えた時にこの分岐が抜け、設定画面に行が出なくなっていた（M-014 S27）。
    if (def?.type === 'rubyPresentationDefaults') {
      return typeof MeldexRubySettingsUI !== 'undefined' && typeof MeldexRubySettingsUI.globalSettingsHtml === 'function'
        ? MeldexRubySettingsUI.globalSettingsHtml({ scope: def.scope })
        : '';
    }
    if (Array.isArray(def.numbers) && def.numbers.length) {
      const styleId = _registerSettingsDef(def);
      const previewText = def.text || def.label || '数値';
      const previewStyle = _settingsPreviewStyleForRender(def) || (/選択背景/.test(def.label || '')
        ? 'background:var(--ui-inner-tab-active-bg);color:var(--ui-inner-tab-active-fg);'
        : 'background:var(--ui-inner-tab-bg);color:var(--ui-inner-tab-fg);');
      const controls = def.numbers.map((n) => {
        const raw = _cssVar(n.key);
        const m = String(raw || '').match(/-?\d+(?:\.\d+)?/);
        const value = m ? parseFloat(m[0]) : (n.fallback ?? n.value ?? n.min ?? 0);
        const unit = n.unit || '';
        const attrs = `data-number-key="${_e(n.key)}" data-unit="${_e(unit)}" min="${_e(n.min ?? '')}" max="${_e(n.max ?? '')}" step="${_e(n.step ?? 1)}"`;
        const controlId = _e2eId('settings-theme-number', n.key);
        const controlLabel = n.label || def.label || n.key || '数値';
        const labelAttrs = `aria-label="${_e(controlLabel)}" title="${_e(controlLabel)}"`;
        const range = n.slider ? `<input type="range" class="cs-alpha cs-number-range" value="${_e(value)}" ${attrs} ${labelAttrs} data-e2e-id="${_e(controlId + '-range')}" data-oninput="setNumericStyleSetting(this)">` : '';
        return `<div class="cs-row-group cs-row-group--number">
        <span class="cs-row-group-label">${_e(n.label || '')}</span>
        ${range}
        <input type="number" class="cs-width-input cs-number-input" value="${_e(value)}" ${attrs} ${labelAttrs} data-e2e-id="${_e(controlId + '-input')}" data-oninput="setNumericStyleSetting(this)" data-onchange="setNumericStyleSetting(this)">
        <span class="cs-number-unit">${_e(unit)}</span>
      </div>`;
      }).join('');
      return `<div class="cs-row">
      <span class="cs-row-label">${_e(def.label)}</span>
      <span class="cs-row-preview" data-e2e-id="${_e(_settingsPreviewE2eId(def, styleId))}" data-style-preview-label="${_e(def.label || '')}" style="${_e(previewStyle)}">${_e(previewText)}</span>
      ${controls}
    </div>`;
    }
    if (_isBgOnlySettingsDef(def)) {
      const styleId = _registerSettingsDef(def);
      const raw = _cssVar(def.bg);
      const bgStyle = _isTransparent(raw) ? _CHECKER_BG_INLINE_STYLE : `background:${raw}`;
      const label = def.label || '背景色';
      return `<div class="cs-row">
      <span class="cs-row-label">${_e(def.label)}</span>
      <button type="button" class="gb-fmt-swatch-bg cs-row-bg-swatch" data-e2e-id="${_e(_e2eId('settings-theme-bg-swatch', def.bg || styleId))}" data-style-id="${_e(styleId)}" data-style-label="${_e(def.label)}" data-style-bg-key="${_e(def.bg)}" data-style-bg-type="${_e(def.bgType || '')}" data-action="openStyleBgOnlyPalette(this)" aria-label="${_e(label)}の色を変更" title="クリックで色を変更" style="${_e(bgStyle)}"></button>
    </div>`;
    }
    if (def.previewType === 'slider') {
      const styleId = _registerSettingsDef(def);
      const label = def.label || 'スライダー';
      // プレビュー専用なのでスライダー本体はドラッグ不可にし、ラッパーで書式ポップアップを開く。
      // --gb-range-fill-pct を 50% に固定してプレビュー中央に fill / track 両色が見えるようにする
      return `<div class="cs-row">
      <span class="cs-row-label">${_e(def.label)}</span>
      <span class="cs-row-preview cs-row-preview--slider cs-row-preview--clickable" data-e2e-id="${_e(_settingsPreviewE2eId(def, styleId))}" data-style-preview-label="${_e(def.label || '')}" data-style-id="${_e(styleId)}" data-style-label="${_e(def.label)}" data-action="openStylePreviewPopup(this)" tabindex="0" role="button" aria-label="${_e(label)}の書式設定" title="クリックで書式設定" style="display:inline-flex;align-items:center;padding:4px 8px;min-width:120px;">
        <input type="range" min="0" max="100" value="50" data-e2e-id="${_e(_e2eId('settings-theme-preview-range', styleId))}" tabindex="-1" aria-hidden="true" style="--gb-range-fill-pct:50%;width:100%;pointer-events:none;" />
      </span>
    </div>`;
    }
    const mapping = _mapSettingsDef(def);
    const clickable = mapping.fields.length > 0 || (Array.isArray(def.numbers) && def.numbers.length > 0);
    const styleId = clickable ? _registerSettingsDef(def) : '';
    const attrs = clickable
      ? ` data-e2e-id="${_e(_settingsPreviewE2eId(def, styleId))}" data-style-preview-label="${_e(def.label || '')}" data-style-id="${_e(styleId)}" data-style-label="${_e(def.label)}" data-action="openStylePreviewPopup(this)" tabindex="0" role="button" aria-label="${_e(def.label || 'スタイル')}の書式設定" title="クリックで書式設定"`
      : ` data-e2e-id="${_e(_settingsPreviewE2eId(def, styleId))}" data-style-preview-label="${_e(def.label || '')}"`;
    const isCaret = CARET_RE.test(def.label || '');
    const cls = 'cs-row-preview' + (clickable ? ' cs-row-preview--clickable' : '') + (def.line ? ' cs-row-preview--line' : '') + (isCaret ? ' cs-row-preview--caret' : '');
    const previewText = isCaret ? '\u00a0' : (def.text || def.label || 'Aa1');
    return `<div class="cs-row">
      <span class="cs-row-label">${_e(def.label)}</span>
      <span class="${cls}"${attrs} style="${_e(_settingsPreviewStyleForRender(def))}">${_e(previewText)}</span>
    </div>`;
  }

  function openStylePreviewPopupUnified(previewEl) {
    const popupOpen = window.openFormatPopup
      || (typeof openFormatPopup === 'function' ? openFormatPopup : null);
    if (!previewEl || typeof popupOpen !== 'function') return;
    if (typeof _settingsThemeIsReadonlyElement === 'function' && _settingsThemeIsReadonlyElement(previewEl)) {
      if (typeof _settingsThemePromptDuplicateForEdit === 'function') _settingsThemePromptDuplicateForEdit();
      return;
    }
    const def = _defByPreview(previewEl);
    if (!def) return;
    const { map, fields } = _mapSettingsDef(def);
    const popupNumberSpecs = _popupNumberSpecs(def, map);
    const hasNumbers = popupNumberSpecs.length > 0;
    // State samples edit their own CSS key and retain the direct edit/cancel contract.
    const themeUiEditor = def.__themeStateEntry ? null : _makeThemeUiApplicationPopupEditor(def, previewEl);
    const extraNumberRows = _makePopupNumberRows(def, previewEl, popupNumberSpecs);
    const extraControls = typeof window.settingsThemePreviewExtraControls === 'function'
      ? window.settingsThemePreviewExtraControls(def,previewEl) : null;
    if (!fields.length && !hasNumbers && !themeUiEditor && !extraControls?.childElementCount) return;
    const stateEntry = def.__themeStateEntry || null;
    const stateTargetKeys = stateEntry && typeof settingsThemeStyleSettingTargetKeys === 'function'
      ? settingsThemeStyleSettingTargetKeys(stateEntry.key)
      : (stateEntry ? [stateEntry.key] : []);
    const stateStylesBefore = stateTargetKeys.map(key => ({
      key,
      value: document.documentElement.style.getPropertyValue(key),
      priority: document.documentElement.style.getPropertyPriority(key),
    }));
    const statePreviewStylesBefore = stateEntry ? ['--theme-state-source', '--theme-state-focus', '--a11y-focus-ring'].map(key => ({
      key,
      value: previewEl.style.getPropertyValue(key),
      priority: previewEl.style.getPropertyPriority(key),
    })) : [];
    const stateInlineBefore = stateEntry ? document.documentElement.style.getPropertyValue(stateEntry.key) : '';
    const stateDirtyBefore = stateEntry && typeof _settingsThemeIsDirty === 'function' ? _settingsThemeIsDirty() : null;
    const syncStateAccentSwatches = (color = '') => {
      if (!stateTargetKeys.includes('--ui-accent')) return;
      const accent = color || getComputedStyle(document.documentElement).getPropertyValue('--ui-accent').trim();
      document.querySelectorAll('[data-settings-theme-accent-swatch]').forEach(swatch => {
        swatch.style.background = accent;
      });
    };
    let stateEditCancelled = false;
    const cancelStateEdit = () => {
      if (!stateEntry || stateEditCancelled) return;
      stateEditCancelled = true;
      try {
        stateStylesBefore.forEach(({ key, value, priority }) => {
          if (value) document.documentElement.style.setProperty(key, value, priority);
          else document.documentElement.style.removeProperty(key);
          if (typeof updateCsSwatch === 'function') updateCsSwatch(key, value);
        });
        statePreviewStylesBefore.forEach(({ key, value, priority }) => {
          if (value) previewEl.style.setProperty(key, value, priority);
          else previewEl.style.removeProperty(key);
        });
        syncStateAccentSwatches();
        if (typeof _settingsThemeSetDirty === 'function') _settingsThemeSetDirty(stateDirtyBefore);
      } finally {
        previewEl.classList.remove('is-selected');
        previewEl.setAttribute('aria-pressed', 'false');
        openedPopup?._gbFmtCleanup?.();
        openedPopup?.remove();
        previewEl.focus({ preventScroll: true });
      }
    };
    if (stateEntry?.state === 'selected') {
      const selected = !previewEl.classList.contains('is-selected');
      previewEl.classList.toggle('is-selected', selected);
      previewEl.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }
    let openedPopup = null;
    openedPopup = popupOpen(previewEl, {
      fields: themeUiEditor ? fields.filter(field => {
        const prop = { textColor: 'fg', bgColor: 'bg', accentColor: 'underline' }[field];
        return !prop || !themeUiEditor.querySelector(`[data-theme-ui-setting$="|${prop}"]`);
      }) : fields,
      ...(themeUiEditor ? { compactStyleRow: true } : {}),
      values: _settingsValues(def, map),
      bgColorType: def.bgType || '',
      ...(themeUiEditor ? {
        className: 'gb-fmt-popup--theme-preview-auto',
        extraRowTop: [themeUiEditor],
      } : {}),
      extraRow2: [...extraNumberRows, extraControls].filter(Boolean),
      onChange(prop, value) {
        const stateKey = stateEntry && ({
          textColor: map.textColor,
          bgColor: map.bgColor,
          borderColor: map.borderColor,
        })[prop];
        if (stateKey) {
          if (typeof applySettingsThemeStyleSetting === 'function') {
            applySettingsThemeStyleSetting(stateKey, value || '');
          } else {
            _setRootStyle(stateKey, value || '');
          }
          if (typeof updateCsSwatch === 'function') updateCsSwatch(stateKey, value || '');
          syncStateAccentSwatches(value || '');
          const resolvedStateValue = value || _cssVar(stateKey) || '';
          previewEl.style.setProperty('--theme-state-source', resolvedStateValue);
          if (stateEntry.state === 'focus') {
            previewEl.style.setProperty('--theme-state-focus', resolvedStateValue);
            previewEl.style.setProperty('--a11y-focus-ring', resolvedStateValue);
          }
          return;
        }
        // 指定色の操作を、自動配色の!importantルールで隠さない。
        _clearThemeUiColorOverride(def, previewEl, map, prop);
        if (prop === 'textColor' && map.textColor) _setThemeStyle(map.textColor, value || '');
        else if (prop === 'bgColor' && map.bgColor) _setThemeStyle(map.bgColor, _styleBgColorWithPreservedAlpha(def, _cssVar(map.bgColor), value));
        else if (prop === 'fontWeight' && map.fontWeight) _setThemeStyle(map.fontWeight, value === 'bold' ? 'bold' : 'normal');
        else if (prop === 'strike' && map.strike) _setThemeStyle(map.strike, value ? 'line-through' : 'none');
        else if (prop === 'fontStyle' && map.fontStyle) _setThemeStyle(map.fontStyle, value === 'italic' ? 'italic' : 'normal');
        else if (prop === 'fontSize' && map.fontSize) _setThemeStyle(map.fontSize, value == null ? '' : value + 'px');
        else if (prop === 'fontFamily' && map.fontFamily) _setThemeStyle(map.fontFamily, value || '');
        else if (prop === 'textStrokeColor' && map.textStrokeColor) _setThemeStyle(map.textStrokeColor, value || '');
        else if (prop === 'textStrokeWidth' && map.textStrokeWidth) _setThemeStyle(map.textStrokeWidth, value == null ? '' : value + 'px');
        else if (prop === 'leftAccent' && map.leftAccent) _setThemeStyle(map.leftAccent, value ? STYLE_LEFT_ACCENT_WIDTH : '0px');
        else if (prop === 'underline' && map.underline) _setThemeStyle(map.underline, value ? STYLE_UNDERLINE_WIDTH : '0px');
        else if (prop === 'accentColor' && map.accentColor) _setThemeStyle(map.accentColor, value || '');
        else if (prop === 'borderColor' && map.borderColor) _setThemeStyle(map.borderColor, value || '');
        else if (prop === 'borderWidth' && map.borderWidth) _setThemeStyle(map.borderWidth, value == null ? '' : value + 'px');
        else if (prop === 'borderStyle' && map.borderStyle) _setThemeStyle(map.borderStyle, value || 'none');
        else if (prop === 'caretColor' && map.caretColor) _setThemeStyle(map.caretColor, value || '');
        else if (prop === 'caretWidth' && map.caretWidth) _setThemeStyle(map.caretWidth, value == null ? '' : value + 'px');
        if (stateEntry && typeof refreshSettingsThemePreview === 'function') refreshSettingsThemePreview();
        else _refreshSettingsPreviewElement(previewEl, def);
      },
      ...(stateEntry ? {
        closeOnEscape: false,
        closeOnOutside: false,
        footerActions: {
          commands: [],
          closeLabel: '取消',
          onClose: cancelStateEdit,
        },
      } : {}),
    });
    if (themeUiEditor && typeof bindThemeUiApplicationEditor === 'function') {
      bindThemeUiApplicationEditor(themeUiEditor);
      if (typeof syncThemeUiApplicationSelectors === 'function') syncThemeUiApplicationSelectors(themeUiEditor);
    }
    if (stateEntry && openedPopup) {
      const escapeCancelHandler = (event) => {
        const openPalette = [...document.querySelectorAll('.gb-palette-popup')].some((palette) => {
          if (palette.hidden || !palette.isConnected) return false;
          const style = getComputedStyle(palette);
          return style.display !== 'none' && style.visibility !== 'hidden';
        });
        if (event.key !== 'Escape' || openPalette) return;
        event.preventDefault();
        event.stopPropagation();
        cancelStateEdit();
      };
      const previousCleanup = openedPopup._gbFmtCleanup;
      openedPopup._gbFmtCleanup = () => {
        document.removeEventListener('keydown', escapeCancelHandler, true);
        previousCleanup?.();
      };
      document.addEventListener('keydown', escapeCancelHandler, true);
    }
  }

  function openStyleBgOnlyPaletteUnified(swatchEl) {
    if (!swatchEl || typeof openColorPalette !== 'function') return;
    if (typeof _settingsThemeIsReadonlyElement === 'function' && _settingsThemeIsReadonlyElement(swatchEl)) {
      if (typeof _settingsThemePromptDuplicateForEdit === 'function') _settingsThemePromptDuplicateForEdit();
      return;
    }
    const key = swatchEl.dataset.styleBgKey || '';
    if (!key) return;
    const def = _defByPreview(swatchEl) || { bgType: swatchEl.dataset.styleBgType || '' };
    const currentValue = _cssVar(key);
    openColorPalette(swatchEl, currentValue, (color) => {
      _setThemeStyle(key, _styleBgColorWithPreservedAlpha(def, currentValue, color));
      _applyBgOnlySwatchBackground(swatchEl, key);
    });
  }

  function _fieldText(field) {
    return `${field?.key || ''} ${field?.cssVar || ''} ${field?.label || ''}`;
  }

  function _fieldKeyText(field) {
    return `${field?.key || ''} ${field?.cssVar || ''}`;
  }

  function _isExplicitFgField(field) {
    return /(^|[-_])fg(?=$|[-_\s])|text-fg|textColor|baseTextColor/i.test(_fieldKeyText(field));
  }

  function _findField(fields, test) {
    return fields.find(field => field && test(field));
  }

  function _isTextColorField(field) {
    const t = _fieldText(field);
    return field.type === 'color' && !LINE_RE.test(t) && !CARET_RE.test(t)
      && (_isExplicitFgField(field) || (TEXT_RE.test(t) && !BG_RE.test(t)));
  }

  function _isBgField(field) {
    const t = _fieldText(field);
    return field.type === 'color' && BG_RE.test(t) && !_isExplicitFgField(field) && !LINE_RE.test(t) && !CARET_RE.test(t);
  }

  function _isLineField(field) {
    return field.type === 'color' && LINE_RE.test(_fieldText(field)) && !CARET_RE.test(_fieldText(field));
  }

  function _isCaretField(field) {
    return field.type === 'color' && CARET_RE.test(_fieldText(field));
  }

  function _isWidthField(field) {
    const t = _fieldText(field);
    return (field.type === 'pxtext' || field.type === 'number' || field.type === 'toggle')
      && field.on !== 'line-through'
      && LINE_RE.test(t) && !CARET_RE.test(t) && !/lineHeight|行間|letter|字間|ruby|ルビ|wrap|折り返し/i.test(t);
  }

  function _isFontSizeField(field) {
    const t = _fieldText(field);
    return field.type === 'number' && /fontSize|フォントサイズ|サイズ/i.test(t) && !/ruby|ルビ|offset|オフセット/i.test(t);
  }

  function _fileFieldCssKey(field) {
    const key = String(field?.cssVar || field?.key || '').trim();
    return key.startsWith('--') ? key : '';
  }

  function _fileFieldIdentity(field) {
    return field?.key || field?.cssVar || field?.label || field?.type || '';
  }

  function _filePreviewE2eId(rowData) {
    const fieldIds = (rowData?.fields || []).map(_fileFieldIdentity).filter(Boolean).join('-');
    return _e2eId('file-style-preview', rowData?.label || '', fieldIds || 'row');
  }

  function _fileRowBase(fields) {
    const source = fields.map(_fileFieldCssKey).find(key => /-(?:fg|color|font|bold|italic|bg)$/i.test(key))
      || fields.map(_fileFieldCssKey).find(Boolean);
    return _styleBaseKey(source);
  }

  function _virtualFileField(base, suffix, label, type, extra) {
    if (!base) return null;
    return Object.assign({ key: `${base}${suffix}`, label, type, virtual: true }, extra || {});
  }

  function _supportsGeneratedFileStyleBase(base) {
    return SETTINGS_GENERATED_STYLE_BASE_RE.test(String(base || ''));
  }

  function _isStrokeColorField(field) {
    return field.type === 'color' && /stroke|フチ|縁/i.test(_fieldText(field)) && !/width|幅/i.test(_fieldText(field));
  }

  function _isStrokeWidthField(field) {
    return (field.type === 'pxtext' || field.type === 'number') && /stroke|フチ|縁/i.test(_fieldText(field));
  }

  function _isLeftAccentField(field) {
    return (field.type === 'toggle' || field.type === 'checkbox') && /leftAccent|left-accent|左アクセント/i.test(_fieldText(field));
  }

  function _isUnderlineField(field) {
    return (field.type === 'toggle' || field.type === 'checkbox') && /underline|下線/i.test(_fieldText(field));
  }

  function _isAccentColorField(field) {
    const text = _fieldText(field);
    return field.type === 'color' && /accent|アクセント/i.test(text) && !/left|左/i.test(text);
  }

  function _mapFileRow(rowData) {
    const fields = rowData?.fields || [];
    const map = {};
    const popupFields = [];
    const add = (prop, field) => {
      if (field && !map[prop]) {
        map[prop] = field;
        popupFields.push(prop);
      }
    };
    add('textColor', _findField(fields, _isTextColorField));
    add('bgColor', _findField(fields, _isBgField));
    add('fontWeight', _findField(fields, f => f.type === 'toggle' && f.on === 'bold'));
    add('fontStyle', _findField(fields, f => f.type === 'toggle' && f.on === 'italic'));
    add('strike', _findField(fields, f => f.type === 'toggle' && f.on === 'line-through'));
    add('fontSize', _findField(fields, _isFontSizeField));
    add('fontFamily', _findField(fields, f => f.type === 'select' && (f.preview === 'fontSample' || /font|フォント/i.test(_fieldText(f)))));
    add('borderColor', _findField(fields, _isLineField));
    add('borderWidth', _findField(fields, _isWidthField));
    add('caretColor', _findField(fields, _isCaretField));
    add('caretWidth', _findField(fields, f => (f.type === 'pxtext' || f.type === 'number') && CARET_RE.test(_fieldText(f))));
    if (map.borderColor && !map.borderWidth) add('borderWidth', _findField(fields, f => f.type === 'toggle' && f.on && f.off !== undefined));
    if (!popupFields.length && fields.length === 1 && fields[0]?.type === 'color') add('textColor', fields[0]);
    const base = _fileRowBase(fields);
    const hasTextStyle = base && !map.caretColor && !((map.borderColor || map.borderWidth) && !map.textColor && !map.bgColor && !map.fontFamily)
      && (map.textColor || map.bgColor || map.fontWeight || map.fontStyle || map.fontSize || map.fontFamily);
    const supportsGeneratedTextStyle = hasTextStyle && _supportsGeneratedFileStyleBase(base);
    if (hasTextStyle) {
      add('fontSize', _findField(fields, _isFontSizeField) || (supportsGeneratedTextStyle ? _virtualFileField(base, '-font-size', 'フォントサイズ', 'pxtext') : null));
      add('fontFamily', map.fontFamily || (supportsGeneratedTextStyle ? _virtualFileField(base, '-font', 'フォント', 'select', {
        options: typeof getFontFamilyOptions === 'function' ? getFontFamilyOptions : undefined,
        normalize: typeof normalizeFontFamilyValue === 'function' ? normalizeFontFamilyValue : undefined,
        preview: 'fontSample',
      }) : null));
      add('fontWeight', map.fontWeight || (supportsGeneratedTextStyle ? _virtualFileField(base, '-bold', '太字', 'toggle', { on: 'bold', off: 'normal' }) : null), 'bold');
      add('fontStyle', map.fontStyle || (supportsGeneratedTextStyle ? _virtualFileField(base, '-italic', '斜体', 'toggle', { on: 'italic', off: 'normal' }) : null), 'italic');
      // 本文全体の面は共通テーマに従う。ファイルの書式は段落の背景を編集する。
      const backgroundField = base === '--page-text'
        ? { key: '--page-paragraph-bg', label: '背景色', type: 'color', virtual: true }
        : (supportsGeneratedTextStyle ? _virtualFileField(base, '-bg', '背景色', 'color') : null);
      add('bgColor', map.bgColor || backgroundField);
      add('textStrokeColor', _findField(fields, _isStrokeColorField) || (supportsGeneratedTextStyle ? _virtualFileField(base, '-stroke-color', '文字フチ色', 'color') : null));
      add('textStrokeWidth', _findField(fields, _isStrokeWidthField) || (supportsGeneratedTextStyle ? _virtualFileField(base, '-stroke-width', '文字フチ幅', 'pxtext') : null));
      add('leftAccent', _findField(fields, _isLeftAccentField) || (supportsGeneratedTextStyle ? _virtualFileField(base, '-left-accent', '左アクセントバー', 'toggle', { on: STYLE_LEFT_ACCENT_WIDTH, off: '0px' }) : null));
      add('underline', _findField(fields, _isUnderlineField) || (supportsGeneratedTextStyle ? _virtualFileField(base, '-underline', '行の下線', 'toggle', { on: STYLE_UNDERLINE_WIDTH, off: '' }) : null));
      add('accentColor', _findField(fields, _isAccentColorField) || (supportsGeneratedTextStyle ? _virtualFileField(base, '-accent-color', 'アクセントカラー', 'color') : null));
    }
    return { map, fields: [...new Set(popupFields.map(prop => prop === 'fontWeight' ? 'bold' : prop === 'fontStyle' ? 'italic' : prop))] };
  }

  function getFileThemePreviewMappedFields(rowData) {
    const seen = new Set();
    return Object.values(_mapFileRow(rowData).map)
      .filter(Boolean)
      .filter(field => {
        const id = field.key || field.cssVar || field.label || '';
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
  }

  function _fileRowPopupable(rowData) {
    const fields = rowData?.fields || [];
    if (!fields.length) return false;
    if (fields.some(f => f.type === 'boardBgImage' || f.type === 'boardBgFit' || f.type === 'checkbox' || f.type === 'themeId')) return false;
    return _mapFileRow(rowData).fields.length > 0;
  }

  function _expandFileRow(rowData) {
    const fields = rowData?.fields || [];
    if (fields.length <= 1) return [rowData];
    // 見本1つにまとめる行（シートの候補値など）。共通の書式設定ポップアップに無い項目は、
    // ポップアップ内の数値欄に出す（行を項目ごとに分けない）。
    if (rowData.keepTogether) return [rowData];
    const mapped = new Set(Object.values(_mapFileRow(rowData).map).filter(Boolean));
    const unsupported = fields.filter(field => !mapped.has(field));
    if (unsupported.length && fields.every(field => /^--page-(ul|ol)-[1-6]-/.test(field.key || ''))) return [rowData];
    return unsupported.length ? fields.map(field => ({ label: field.label, fields: [field], preview: rowData.preview })) : [rowData];
  }

  function _readFile(field, adapter) {
    const reader = typeof window._fsReadFieldValue === 'function' ? window._fsReadFieldValue : (typeof _fsReadFieldValue === 'function' ? _fsReadFieldValue : null);
    return field && adapter && typeof reader === 'function' ? reader(field, adapter) : '';
  }

  function _fileValues(rowData, adapter, map) {
    return {
      textColor: _readFileWithInheritance(map.textColor, adapter),
      bgColor: _readFileWithInheritance(map.bgColor, adapter),
      fontWeight: _readFileWithInheritance(map.fontWeight, adapter) === 'bold' ? 'bold' : '',
      fontStyle: _readFileWithInheritance(map.fontStyle, adapter) === 'italic' ? 'italic' : '',
      strike: _readFileWithInheritance(map.strike, adapter) === 'line-through',
      fontSize: _pxNumber(_readFileWithInheritance(map.fontSize, adapter), _previewFontSize(rowData.label) || ''),
      fontFamily: _readFileWithInheritance(map.fontFamily, adapter),
      textStrokeColor: _readFileWithInheritance(map.textStrokeColor, adapter),
      textStrokeWidth: _pxNumber(_readFileWithInheritance(map.textStrokeWidth, adapter), 0),
      leftAccent: _activeFlag(_readFileWithInheritance(map.leftAccent, adapter)),
      underline: _activeFlag(_readFileWithInheritance(map.underline, adapter)),
      accentColor: _readFileWithInheritance(map.accentColor, adapter),
      borderColor: _readFileWithInheritance(map.borderColor, adapter),
      borderWidth: _pxNumber(_readFileWithInheritance(map.borderWidth, adapter), ''),
      caretColor: _readFileWithInheritance(map.caretColor, adapter),
      caretWidth: _pxNumber(_readFileWithInheritance(map.caretWidth, adapter), ''),
    };
  }

  function _filePreview(rowData, adapter) {
    const { map } = _mapFileRow(rowData);
    const values = _fileValues(rowData, adapter, map);
    const el = document.createElement('span');
    const isCaret = !!map.caretColor;
    const lineOnly = !isCaret && (map.borderColor || map.caretColor) && !map.textColor && !map.bgColor && !map.fontFamily;
    const label = _rowLabel(rowData) || rowData.label || '書式';
    el.className = 'cs-row-preview cs-row-preview--clickable' + (lineOnly ? ' cs-row-preview--line' : '') + (isCaret ? ' cs-row-preview--caret' : '');
    el.tabIndex = 0;
    el.role = 'button';
    el.title = 'クリックで書式設定';
    el.setAttribute('aria-label', `${label}の書式設定`);
    el.dataset.e2eId = _filePreviewE2eId(rowData);
    el.dataset.stylePreviewLabel = _rowLabel(rowData) || rowData.label || '';
    el.textContent = isCaret ? '\u00a0' : (lineOnly ? '━━' : (rowData.label || 'Aa1'));
    const fileStyle = typeof _fsGetStyleForContext === 'function' ? _fsGetStyleForContext(adapter.ctx || adapter.kind) : {};
    const previewVars = typeof _expandFileStyleVars === 'function' ? _expandFileStyleVars(fileStyle, adapter.ctx || adapter.kind) : {};
    const referenced = new Set();
    const bindReferences = value => {
      for (const match of String(value || '').matchAll(/var\(\s*(--[\w-]+)/g)) {
        const key = match[1];
        if (referenced.has(key) || !Object.prototype.hasOwnProperty.call(previewVars, key)) continue;
        referenced.add(key);
        bindReferences(previewVars[key]);
        el.style.setProperty(key, previewVars[key]);
      }
    };
    Object.values(values).forEach(bindReferences);
    const calendarPreview = (adapter.ctx || adapter.kind) === 'calendar';
    const previewBg = fileStyle?.['--content-bg'] || (calendarPreview && fileStyle?.['--cal-bg']) || PAGE_BG;
    const previewFg = values.textColor || (lineOnly ? values.borderColor : '') || (calendarPreview ? 'var(--cal-fg)' : 'var(--fg)');
    bindReferences(previewBg);
    bindReferences(previewFg);
    el.style.background = _isTransparent(values.bgColor) ? previewBg : values.bgColor;
    if (values.bgColor && /^(rgba|hsla)\(/i.test(values.bgColor)) {
      el.style.background = `linear-gradient(${values.bgColor}, ${values.bgColor}), ${previewBg}`;
    }
    el.style.color = previewFg;
    if (values.fontWeight === 'bold') el.style.fontWeight = 'bold';
    if (values.fontStyle === 'italic') el.style.fontStyle = 'italic';
    if (values.strike) el.style.textDecoration = 'line-through';
    const previewSize = values.fontSize || _previewFontSize(rowData.label);
    if (previewSize) el.style.fontSize = previewSize + 'px';
    if (values.fontFamily) el.style.fontFamily = values.fontFamily;
    if (values.textStrokeColor) {
      el.style.webkitTextStrokeColor = values.textStrokeColor;
      el.style.webkitTextStrokeWidth = (values.textStrokeWidth || 0) + 'px';
      el.style.paintOrder = 'stroke fill';
    }
    const accent = values.accentColor || values.borderColor || values.textColor || 'var(--accent)';
    if (values.leftAccent) {
      el.style.boxShadow = `-${STYLE_LEFT_ACCENT_WIDTH} 0 0 0 ${accent}`;
      el.style.paddingLeft = STYLE_LEFT_ACCENT_WIDTH;
    }
    if (values.underline) {
      el.style.borderBottom = `${STYLE_UNDERLINE_WIDTH} solid ${accent}`;
    }
    if (values.borderColor) el.style.borderBottom = `${values.borderWidth || 3}px solid ${values.borderColor}`;
    if (isCaret) {
      const caretColor = values.caretColor || 'var(--editor-caret-color)';
      const caretWidth = values.caretWidth || 2;
      el.style.color = 'transparent';
      el.style.fontSize = '0';
      el.style.minHeight = '26px';
      el.style.backgroundImage = `linear-gradient(${caretColor}, ${caretColor})`;
      el.style.backgroundRepeat = 'no-repeat';
      el.style.backgroundPosition = 'center';
      el.style.backgroundSize = `${caretWidth}px calc(100% - 10px)`;
    }
    el.addEventListener('click', () => _openFileStylePopup(el, rowData, adapter));
    el.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        _openFileStylePopup(el, rowData, adapter);
      }
    });
    return el;
  }

  // トグルをオフにした値。空にすると親テーマ（アプリ設定やプリセット）の太字・斜体などへ
  // 戻ってしまい「オフにできない」ため、オフは明示値として保存する。
  function _toggleOffValue(field, prop) {
    if (field?.off !== undefined && field.off !== null && field.off !== '') return field.off;
    if (prop === 'fontWeight' || prop === 'fontStyle') return 'normal';
    if (prop === 'leftAccent' || prop === 'underline') return '0px';
    return '';
  }

  function _rawForField(field, prop, value, options = {}) {
    if (field?.type === 'toggle' && !options.clear && (value == null || value === '' || value === false)) {
      return _toggleOffValue(field, prop);
    }
    if (value == null || value === '') return '';
    // 表示切替（例: シートの罫線 1px/0px）を線の太さ欄で編集する場合は、入力した太さをそのまま保存する。
    if (field.type === 'toggle' && prop === 'borderWidth' && Number.isFinite(Number(value))) {
      return `${Math.max(0, Number(value))}px`;
    }
    if (field.type === 'toggle') {
      if (prop === 'fontWeight') return value === 'bold' ? field.on : field.off;
      if (prop === 'fontStyle') return value === 'italic' ? field.on : field.off;
      return value ? field.on : field.off;
    }
    if (field.type === 'pxtext') return String(value).match(/px|em|rem|%$/) ? String(value) : value + 'px';
    // CSS の値として単位付きで保存する数値（シートの候補値の文字サイズなど）。
    if (field.cssUnit && Number.isFinite(Number(value))) return `${Number(value)}${field.cssUnit}`;
    return value;
  }

  function _setFileField(field, prop, value, adapter, options = {}) {
    if (!field || !adapter) return;
    const raw = _rawForField(field, prop, value, options);
    const normalized = typeof _fsNormalizeFieldValue === 'function' ? _fsNormalizeFieldValue(field, raw) : raw;
    const result = adapter.set(field, normalized || '');
    // ボードとシートは未保存の入力を保持する。通信完了まで見た目を待たせず、
    // 遅い応答で別のファイルへ再適用しない。
    const appliedImmediately = ['board', 'db'].includes(adapter.ctx) && adapter.isCurrent?.() !== false;
    if (appliedImmediately) adapter.applyCss(field, normalized || '');
    const apply = saved => {
      if (saved === false || adapter.isCurrent?.() === false) return false;
      if (!appliedImmediately) adapter.applyCss(field, normalized || '');
      return true;
    };
    return result?.then ? result.then(apply) : apply(result);
  }

  // 書式を変えるとファイル内カスタムテーマが自動作成されるため、テーマ選択欄も追従させる。
  function _syncFileThemeSelect(adapter) {
    const ctx = adapter?.ctx || adapter?.kind || '';
    if (ctx && typeof window._fsSyncThemeSelect === 'function') window._fsSyncThemeSelect(ctx);
  }

  // 箇条書き・番号付きリストは未設定の項目が本文の書式を継承する（CSSと同じ順序）。
  function _inheritedFileFieldValue(field, adapter) {
    const key = String(field?.key || '');
    const inherited = _inheritedStyleKey(key);
    if (inherited) return _readFile({ key: inherited, type: field.type }, adapter);
    const match = key.match(/^--page-(?:ul|ol)-[1-6](-(?:fg|font-size|font|bold|italic|line-height))$/);
    if (!match) return '';
    return _readFile({ key: `--page-text${match[1]}`, type: field.type }, adapter);
  }

  function _readFileWithInheritance(field, adapter) {
    const value = _readFile(field, adapter);
    if (value !== undefined && value !== null && value !== '') return value;
    return field ? _inheritedFileFieldValue(field, adapter) : '';
  }

  function _replaceFilePreview(anchorEl, rowData, adapter) {
    const next = _filePreview(rowData, adapter);
    if (anchorEl?.isConnected) anchorEl.replaceWith(next);
    return next;
  }

  function _openFileStylePopup(anchorEl, rowData, adapter) {
    if (!anchorEl || !adapter || typeof openFormatPopup !== 'function') return;
    const { map, fields } = _mapFileRow(rowData);
    if (!fields.length) return;
    const mapped = new Set(Object.values(map));
    const extraFields = (rowData.fields || []).filter(field => !mapped.has(field));
    const popup = openFormatPopup(anchorEl, {
      title: `${_rowLabel(rowData)}の書式設定`,
      fields,
      values: _fileValues(rowData, adapter, map),
      onChange(prop, value) {
        const key = prop === 'bold' ? 'fontWeight'
          : prop === 'italic' ? 'fontStyle'
          : prop;
        const result = _setFileField(map[key], key, value, adapter);
        const refresh = saved => {
          if (saved !== false && adapter.isCurrent?.() !== false) {
            anchorEl = _replaceFilePreview(anchorEl, rowData, adapter);
            _syncFileThemeSelect(adapter);
          }
        };
        if (result?.then) result.then(refresh).catch(error => {
          console.warn('テーマ書式の保存に失敗:', error);
          if (typeof showStatus === 'function') showStatus('テーマ書式を保存できませんでした', true);
        });
        else refresh(result);
      },
      onReset: async () => {
        try {
          const ctx = adapter.ctx || adapter.kind;
          const next = _fsStyleSnapshot(_fsGetStyleForContext(ctx));
          for (const field of [...Object.values(map), ...extraFields]) {
            const key = _fsStyleStorageKeyForField(ctx, field);
            if (key) delete next[key];
          }
          // リセットは1操作。色・フォント等を個別に保存すると、1回のUndoで一部しか戻らない。
          const saved = await _fsRunThemeAction(ctx, () =>
            _fsApplyStyleWithHistory(ctx, adapter, next, '書式を初期状態に戻す', _rowLabel(rowData)));
          if (saved === false) return;
          if (adapter.isCurrent?.() !== false) {
            anchorEl = _replaceFilePreview(anchorEl, rowData, adapter);
            _syncFileThemeSelect(adapter);
          }
        } catch (error) {
          console.warn('テーマ書式のリセットに失敗:', error);
          if (typeof showStatus === 'function') showStatus('テーマ書式をリセットできませんでした', true);
        }
      },
    });
    // 開いた直後にプレビューの「クリックで書式設定」ツールチップがポップアップ見出しへ重ならないようにする。
    if (popup) window.GBTooltip?.hide?.({ suppressUntilLeave: true });
    // 元の保存・履歴ハンドラーを使い、行間や余白も同じ書式編集へ集約する。
    // 数値は見出しのフォントサイズと同じ「数値入力＋単位」で表示し、スライダーは出さない。
    if (popup && extraFields.length) {
      const row = document.createElement('div');
      row.className = 'gb-fmt-popup-row gb-fmt-popup-row--wrap gb-fmt-popup-row--file-extra';
      extraFields.forEach(field => {
        const control = _isFileNumberField(field)
          ? _makeFileNumberGroup(field, adapter, rowData, () => {
            if (adapter.isCurrent?.() === false) return;
            anchorEl = _replaceFilePreview(anchorEl, rowData, adapter);
            _syncFileThemeSelect(adapter);
          })
          : _fsBuildFieldInline(field, adapter, rowData.label);
        row.appendChild(control);
      });
      row.querySelectorAll('input').forEach(input => {
        input._gbFmtCommittedValue = input.value;
        input.addEventListener('change', () => { input._gbFmtCommittedValue = input.value; }, true);
        input._gbFmtCommit = () => {
          if (input.value === input._gbFmtCommittedValue) return;
          input._gbFmtCommittedValue = input.value;
          input.dispatchEvent(new Event('change', { bubbles:true }));
        };
      });
      const before = popup.querySelector(':scope > .gb-fmt-popup-row--specific, :scope > .gb-fmt-footer-actions-row, :scope > .gb-fmt-footer');
      if (extraFields.every(_isFileNumberField)) {
        const sectionTitle = document.createElement('div');
        sectionTitle.className = 'gb-fmt-section-title';
        sectionTitle.textContent = extraFields.find(field => field.popupSection)?.popupSection
          || (extraFields.some(field => /line-height|space-|行間|余白/i.test(`${field.key || ''} ${field.label || ''}`)) ? '行間・余白' : '数値');
        popup.insertBefore(sectionTitle, before);
      }
      popup.insertBefore(row, before);
      if (typeof positionPopup === 'function') positionPopup(popup, anchorEl.getBoundingClientRect());
    }
  }

  function _isFileNumberField(field) {
    return field?.type === 'rangeNumber' || field?.type === 'number';
  }

  function _makeFileNumberGroup(field, adapter, rowData, onCommitted) {
    const parse = raw => parseFloat(String(raw ?? '').replace(/[a-z%]+$/i, '').trim());
    const clamp = n => {
      let value = n;
      if (field.min !== undefined) value = Math.max(field.min, value);
      if (field.max !== undefined) value = Math.min(field.max, value);
      return value;
    };
    const unitText = field.unit || '';
    const current = parse(_readFileWithInheritance({ ...field, fallback: undefined }, adapter));
    const fallback = parse(field.fallback);
    const group = document.createElement('span');
    group.className = 'gb-fmt-popup-group gb-fmt-popup-group--number';
    const label = document.createElement('span');
    label.className = 'gb-fmt-label';
    label.textContent = _fsShortLabel(field, rowData?.label || '');
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'gb-fmt-num gb-fmt-num--w54';
    if (field.min !== undefined) input.min = String(field.min);
    if (field.max !== undefined) input.max = String(field.max);
    input.step = String(field.step ?? 1);
    // 未設定は空欄にして既定値を薄く示す（入力欄の初期値を保存値と誤認させない）。
    input.value = Number.isFinite(current) ? String(current) : '';
    input.placeholder = Number.isFinite(fallback) ? String(fallback) : '—';
    input.title = field.label || '';
    input.setAttribute('aria-label', `${rowData?.label || ''} ${label.textContent || field.label || ''}`.trim());
    input.dataset.e2eId = _e2eId('file-style-field', rowData?.label || '', field.key || '', 'number');
    input.addEventListener('change', () => {
      const s = input.value.trim();
      const n = parse(s);
      let raw = '';
      if (s && Number.isFinite(n)) {
        const value = clamp(n);
        input.value = String(value);
        raw = String(value) + (field.type === 'rangeNumber' ? unitText : '');
      }
      const result = adapter.set(field, raw);
      const done = saved => {
        if (saved === false || adapter.isCurrent?.() === false) return;
        adapter.applyCss(field, raw);
        onCommitted?.();
      };
      if (result?.then) result.then(done).catch(error => {
        console.warn('テーマ書式の保存に失敗:', error);
        if (typeof showStatus === 'function') showStatus('テーマ書式を保存できませんでした', true);
      });
      else done(result);
    });
    group.append(label, input);
    if (unitText) {
      const unit = document.createElement('span');
      unit.className = 'gb-fmt-label';
      unit.textContent = unitText;
      group.appendChild(unit);
    }
    return group;
  }

  function _rowLabel(rowData) {
    if (rowData.label) return rowData.label;
    const labels = (rowData.fields || []).map(f => f?.label).filter(Boolean);
    return labels.length ? labels.join(' / ') : '';
  }

  function renderFileStyleTabUnified(ctx, hostEl) {
    let el = hostEl || document.getElementById('detail-tab-file-style');
    if (!el) {
      const rpDetail = document.getElementById('rp-detail');
      if (rpDetail) _ensureDetailTabShell(rpDetail);
      el = document.getElementById('detail-tab-file-style');
    }
    if (!el) return;
    el.dataset.fileStyleContext = ctx || '';
    if (ctx !== 'calendar') el.removeAttribute('data-calendar-style');
    const ctxLabel = { folder: 'フォルダ', page: 'ノート', db: 'シート', scriptnote: 'シナリオ', board: 'ボード', calendar: 'カレンダー' }[ctx] || '';
    const spec = _FS_FIELDS[ctx] || { display: [], editOps: [] };
    const getAdapter = typeof window._fsGetAdapter === 'function' ? window._fsGetAdapter : (typeof _fsGetAdapter === 'function' ? _fsGetAdapter : null);
    const adapter = getAdapter ? getAdapter(ctx) : null;
    el.innerHTML = '';

    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:var(--ui-space-4);display:flex;flex-direction:column;gap:var(--ui-space-4);';
    const hdr = document.createElement('div');
    hdr.className = 'gb-section-desc';
    hdr.textContent = '対象: ' + (ctxLabel || '-');
    wrap.appendChild(hdr);

    if (!adapter) {
      const empty = document.createElement('div');
      empty.className = 'gb-section-desc';
      empty.textContent = '対象エディタがアクティブではありません';
      wrap.appendChild(empty);
    } else {
      wrap.insertAdjacentHTML('beforeend', _fsRenderThemeControlSection(ctx, adapter));
      _fsResolveSections(ctx, spec).forEach(section => {
        const sec = document.createElement('section');
        sec.className = 'gb-section gb-section--detail';
        const title = document.createElement('h4');
        title.className = 'gb-section-title';
        title.textContent = section.title;
        sec.appendChild(title);
        section.rows
          .filter(row => row && Array.isArray(row.fields) && row.fields.length)
          .flatMap(rowData => _expandFileRow(rowData))
          .forEach(rowData => {
          const row = document.createElement('div');
          row.className = 'gb-fmt-popup-row gb-fmt-popup-row--wrap';
          row._fsRowData = rowData;
          row._fsAdapter = adapter;
          const labelText = _rowLabel(rowData);
          if (labelText) {
            const groupLabel = document.createElement('span');
            groupLabel.className = 'gb-fmt-label gb-fmt-label--group';
            groupLabel.textContent = labelText;
            row.appendChild(groupLabel);
          }
          if (rowData.preview !== false && _fileRowPopupable(rowData)) {
            row.appendChild(_filePreview(rowData, adapter));
          } else {
            rowData.fields.forEach(field => row.appendChild(_fsBuildFieldInline(field, adapter, rowData.label)));
          }
          sec.appendChild(row);
        });
        wrap.appendChild(sec);
      });
    }

    el.appendChild(wrap);
    _fsBindThemePanel(el, ctx);
    // 描いた範囲だけアイコンを描く（ページ全体を描き直すと、押しているボタンのクリックが消える）。
    if (typeof replaceIcons === 'function') replaceIcons(el);
  }

  window.renderStyleRow = renderStyleRowUnified;
  // File style previews resolve CSS values when rendered; refresh them when the
  // application theme changes so an already open panel shows the current theme.
  const refreshFilePreviews = () => {
    document.querySelectorAll('.gb-fmt-popup-row--wrap').forEach(row => {
      const preview = row.querySelector('.cs-row-preview--clickable');
      if (preview && row._fsRowData && row._fsAdapter) {
        _replaceFilePreview(preview, row._fsRowData, row._fsAdapter);
      }
    });
  };
  ['meldex-theme-change', 'meldex-theme-color-set-change', 'meldex-theme-ui-applications-change', 'meldex-theme-ui-auto-tone-change']
    .forEach(event => window.addEventListener(event, refreshFilePreviews));
  window.openStylePreviewPopup = openStylePreviewPopupUnified;
  window.getSettingsThemePreviewPropertyMap = def => ({ ..._mapSettingsDef(def).map });
  window.getSettingsThemePreviewMappedFields = def => _mapSettingsDef(def).fields;
  window.openStyleBgOnlyPalette = openStyleBgOnlyPaletteUnified;
  window.renderFileStyleTab = renderFileStyleTabUnified;
  window.getFileThemePreviewMappedFields = getFileThemePreviewMappedFields;
})();
