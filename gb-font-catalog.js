/* gb-font-catalog.js: Meldex 全体で共有する OS フォント一覧 */
(function (global) {
  'use strict';

  const PRESET_FONTS = Object.freeze([
    { name: 'Noto Sans JP（デフォルト・同梱）', family: '' },
    { name: 'Segoe UI', family: "'Segoe UI', sans-serif" },
    { name: 'Yu Gothic UI', family: "'Yu Gothic UI', sans-serif" },
    { name: 'Meiryo', family: "'Meiryo', sans-serif" },
    { name: 'Noto Sans JP', family: "'Noto Sans JP', sans-serif" },
  ]);
  const FALLBACK_CANDIDATES = Object.freeze([
    'Hiragino Kaku Gothic ProN', 'Hiragino Kaku Gothic Pro', 'Hiragino Sans',
    'Hiragino Maru Gothic ProN', 'Hiragino Mincho ProN', 'Helvetica Neue', 'Helvetica',
    'Avenir Next', 'Avenir', 'Optima', 'Palatino', 'Menlo', 'Monaco', 'Meiryo UI',
    'MS PGothic', 'MS Gothic', 'MS PMincho', 'MS Mincho', 'Yu Mincho', 'BIZ UDGothic',
    'BIZ UDPGothic', 'BIZ UDMincho', 'BIZ UDPMincho', 'UD デジタル 教科書体 N-R',
    'Consolas', 'Calibri', 'Cambria', 'Roboto', 'Noto Sans CJK JP', 'Noto Serif CJK JP',
    'Noto Serif JP', 'Droid Sans', 'Droid Serif', 'Arial', 'Arial Black', 'Verdana',
    'Tahoma', 'Trebuchet MS', 'Times New Roman', 'Times', 'Georgia', 'Garamond',
    'Courier New', 'Courier', 'Impact',
  ]);
  const _families = new Map();
  // 名前は記号・装飾フォントでも読めるよう、プレビューとは別の書体で表示する。
  const OPTION_STYLE = 'font-family:"Noto Sans JP",sans-serif;font-size:13px;font-weight:normal;font-style:normal;';
  let _fontDetectionCtx = null;
  let _localFetch = null;
  let _localLoaded = false;
  let _localFontAccessStarted = false;

  function normalizeFontFamilyValue(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    const lower = raw.toLowerCase();
    if (['inherit', 'initial', 'unset', 'revert', 'revert-layer'].includes(lower)) return '';
    if (/[<>{};\\]/.test(raw)) return '';
    return raw;
  }

  function _escapeHtml(value) {
    return global.MeldexEscape.html(value);
  }

  function _cssFamily(name) {
    const safe = String(name || '').trim();
    return safe ? `${JSON.stringify(safe)}, sans-serif` : '';
  }

  function _familyKey(value) {
    return (String(value).match(/"[^"]*"|'[^']*'|[^,]+/g) || [])
      .map(part => part.trim().replace(/^(["'])(.*)\1$/, '$2').toLowerCase()).join(',');
  }

  function _currentLabel(value) {
    const first = (String(value).match(/^\s*(?:"([^"]*)"|'([^']*)'|([^,]+))/) || []);
    const name = first[1] || first[2] || first[3] || 'フォント';
    return `${name.trim().slice(0, 48)}${name.trim().length > 48 ? '…' : ''}（現在の設定）`;
  }

  let _notificationPending = false;
  function _notifyCatalogUpdate() {
    if (_notificationPending) return;
    // 選択中のネイティブメニューの option を再構築しない。確定・取消・要素の
    // 取り外し後に最新の選択値で1回更新する。待機はメニューが開いている間のみ。
    const select = document.activeElement;
    if (global.CSS?.supports?.('selector(select:open)') &&
        select?.matches?.('select:open:is(.cs-font-select,.bd-font-family-select,.gb-fmt-sel--font,#modal-font-family)')) {
      _notificationPending = true;
      setTimeout(() => { _notificationPending = false; _notifyCatalogUpdate(); }, 100);
      return;
    }
    global.dispatchEvent?.(new CustomEvent('meldex:font-catalog-updated'));
  }

  function _addFamilies(values) {
    let changed = false;
    (Array.isArray(values) ? values : []).forEach(value => {
      const name = String(value || '').trim();
      if (!name || name.startsWith('@') || name.length > 200) return;
      const key = name.toLocaleLowerCase();
      if (_families.has(key)) return;
      _families.set(key, name);
      changed = true;
    });
    if (changed) _notifyCatalogUpdate();
    return changed;
  }

  function _isFontInstalled(name) {
    if (!_fontDetectionCtx) {
      try { _fontDetectionCtx = document.createElement('canvas').getContext('2d'); } catch { return false; }
    }
    if (!_fontDetectionCtx) return false;
    const text = 'mmmmmmmmmmlli1I0Oあいうえお日本語サンプル';
    for (const base of ['monospace', 'sans-serif', 'serif']) {
      _fontDetectionCtx.font = `72px ${base}`;
      const baseWidth = _fontDetectionCtx.measureText(text).width;
      _fontDetectionCtx.font = `72px ${JSON.stringify(name)}, ${base}`;
      if (Math.abs(_fontDetectionCtx.measureText(text).width - baseWidth) > 0.01) return true;
    }
    return false;
  }

  function _loadDetectedFallbacks() {
    _addFamilies(FALLBACK_CANDIDATES.filter(name => {
      try { return _isFontInstalled(name); } catch { return false; }
    }));
  }

  function _loadLocalApiFonts(force = false) {
    const host = String(global.location?.hostname || '').toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return;
    // 候補の同期描画は待たせない。同時に開く書式欄と更新イベントでも要求は1本。
    if (_localFetch || (_localLoaded && !force)) return _localFetch;
    _localFetch = Promise.resolve().then(async () => {
      try {
        const response = await fetch('/api/system-fonts', { cache: 'no-store' });
        const payload = response.ok ? await response.json() : null;
        if (Array.isArray(payload?.families) && payload.families.some(name => typeof name === 'string' && name.trim())) {
          _localLoaded = true;
          _addFamilies(payload.families);
        }
      } catch {
        // 起動直後の一時的な失敗では検出済みの候補を保ち、次に一覧を開く時に再試行。
      } finally {
        _localFetch = null;
      }
    });
    return _localFetch;
  }

  async function requestLocalFontAccess() {
    if (_localFontAccessStarted || typeof global.queryLocalFonts !== 'function') return;
    _localFontAccessStarted = true;
    try {
      const fonts = await global.queryLocalFonts();
      _addFamilies(fonts.map(font => font?.family));
    } catch {
      // 権限拒否は正常な選択肢。次のユーザー操作で再試行できる状態へ戻す。
      _localFontAccessStarted = false;
    }
  }

  function _ensureCatalogRefresh() {
    void _loadLocalApiFonts();
    if (global.navigator?.userActivation?.isActive) void requestLocalFontAccess();
  }

  function getDetectedSystemFonts() {
    _ensureCatalogRefresh();
    return _detectedFontItems();
  }

  function _detectedFontItems() {
    return [..._families.values()]
      .sort((a, b) => a.localeCompare(b, 'ja'))
      .map(name => ({ name, family: _cssFamily(name) }));
  }

  function getFontFamilyOptionItems(currentValue) {
    _ensureCatalogRefresh();
    return getCachedFontFamilyOptionItems(currentValue);
  }

  function getCachedFontFamilyOptionItems(currentValue) {
    const seen = new Set();
    const items = [{ v: '', l: '共通フォント', style: OPTION_STYLE }];
    PRESET_FONTS.filter(item => item.family).forEach(item => {
      if (seen.has(_familyKey(item.family))) return;
      seen.add(_familyKey(item.family));
      items.push({ v: item.family, l: item.name, style: OPTION_STYLE });
    });
    _detectedFontItems().forEach(item => {
      if (seen.has(_familyKey(item.family))) return;
      seen.add(_familyKey(item.family));
      items.push({ v: item.family, l: item.name, style: OPTION_STYLE, group: 'システムフォント' });
    });
    const current = normalizeFontFamilyValue(currentValue);
    if (current) {
      const matching = items.find(item => _familyKey(item.v) === _familyKey(current));
      if (matching) matching.v = current;
      else items.push({ v: current, l: _currentLabel(current), style: OPTION_STYLE, title: current });
    }
    return items;
  }

  function _renderOptions(items, currentValue) {
    const current = normalizeFontFamilyValue(currentValue);
    let output = '';
    let group = null;
    // 引用符だけが異なる既存値も保持し、呼出元の select.value 復元を壊さない。
    const matching = items.find(item => _familyKey(item.v) === _familyKey(current));
    if (matching) matching.v = current;
    items.forEach(item => {
      const nextGroup = item.group || null;
      if (nextGroup !== group) {
        if (group) output += '</optgroup>';
        if (nextGroup) output += `<optgroup label="${_escapeHtml(nextGroup)}">`;
        group = nextGroup;
      }
      output += `<option value="${_escapeHtml(item.v)}" style="${_escapeHtml(item.style)}"${item.v === current ? ' selected' : ''}>${_escapeHtml(item.l)}</option>`;
    });
    if (group) output += '</optgroup>';
    if (current && !items.some(item => item.v === current)) {
      output += `<option value="${_escapeHtml(current)}" style="${_escapeHtml(OPTION_STYLE)}" selected>${_escapeHtml(_currentLabel(current))}</option>`;
    }
    return output;
  }

  function getFontFamilyOptions(currentValue) {
    return _renderOptions(getFontFamilyOptionItems(currentValue), currentValue);
  }

  function getUIFontOptions() {
    const current = document.documentElement.style.getPropertyValue('--ui-font') || '';
    const items = getFontFamilyOptionItems();
    items[0].l = PRESET_FONTS[0].name;
    return _renderOptions(items, current);
  }

  _loadDetectedFallbacks();
  if (document.documentElement?.dataset?.standaloneNative === '1') {
    // デスクトップの単独アプリ（軽量外殻）は、開いただけでは裏方の処理を起こさない。
    // PCのフォント一覧は最初の操作（押す・打つ）で読む。
    ['pointerdown', 'keydown'].forEach(type => document.addEventListener(type, () => { void _loadLocalApiFonts(); },
      { capture: true, once: true }));
  }

  global.MeldexFontCatalog = Object.freeze({
    // 選べるフォントの既定一覧はここが正本。同じ内容を他所へ書き写さないこと
    // （写しが増えると環境ごとに選択肢がずれる）。
    PRESET_FONTS,
    getDetectedSystemFonts,
    getFontFamilyOptionItems,
    getCachedFontFamilyOptionItems,
    ensureLoaded: _ensureCatalogRefresh,
    getFontFamilyOptions,
    getUIFontOptions,
    normalizeFontFamilyValue,
    getFamilies: () => [..._families.values()],
    refresh: async () => { await Promise.all([_loadLocalApiFonts(true), requestLocalFontAccess()]); },
  });
  global.getDetectedSystemFonts = getDetectedSystemFonts;
  global.getFontFamilyOptionItems = getFontFamilyOptionItems;
  global.getFontFamilyOptions = getFontFamilyOptions;
  global.getUIFontOptions = getUIFontOptions;
  global.normalizeFontFamilyValue = normalizeFontFamilyValue;
  global.loadGoogleFontForUI = function () {};
})(window);
