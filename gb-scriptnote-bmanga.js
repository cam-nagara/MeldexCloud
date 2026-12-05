/* B-MANGA scenario export: contract building, confirmation dialog, local relay. */
(function () {
  'use strict';

  const CONTRACT = 'meldex-bmanga-scenario';
  const VERSION = 1;
  const VERSION_V2 = 2;
  // 送信先ごとの既定ポートと、受信を始める手順の案内。ローカル中継のエラー案内と同じ文言にする。
  const TARGETS = Object.freeze({
    desktop: Object.freeze({
      id: 'desktop',
      label: 'デスクトップ版（既定ポート: 49210）',
      shortLabel: 'B-MANGA デスクトップ版',
      port: 49210,
      guidance: 'B-MANGA デスクトップ版で作品を開き、本文ツールのメニュー『Meldexからの直接受信を開始…』（または『設定』→『環境設定…』内の『Meldex 連携』）で受信を開始し、ポート番号（既定 49210）と接続トークンを一致させてください',
    }),
    blender: Object.freeze({
      id: 'blender',
      label: 'Blenderアドオン版（既定ポート: 47817）',
      shortLabel: 'B-MANGA Blenderアドオン版',
      port: 47817,
      guidance: 'Blender の『プリファレンス』→『アドオン』→ B-MANGA で Meldex からの受信を有効にし、ポート番号（既定 47817）と接続トークンを一致させてください',
    }),
  });
  const DEFAULT_TARGET = 'desktop';
  const DEFAULT_PORT = TARGETS[DEFAULT_TARGET].port;
  const RUBY_FONT_PRESETS = Object.freeze(['inherit', 'sans-jp', 'serif-jp', 'gothic-jp']);
  const TEXT_PRESENTATION_KEYS = Object.freeze([
    'writingMode', 'fontSizePx', 'lineHeight', 'letterSpacingEm', 'bold', 'italic',
    'color', 'fontFamily', 'strokeWidthPx', 'strokeColor',
  ]);
  const TEXT_LIMITS = Object.freeze({
    fontSizePx: [1, 512],
    lineHeight: [0.5, 5],
    letterSpacingEm: [-1, 3],
    strokeWidthPx: [0, 64],
  });
  let _bmangaSendPending = false;
  const RUBY_PRIORITY = Object.freeze({
    manual: 400,
    'shared-link-dictionary': 300,
    'document-rule': 200,
    'local-auto-dictionary': 100,
  });
  const DEFAULT_RUBY_PRESENTATION = Object.freeze({
    writingMode: 'horizontal',
    sizePercent: 50,
    gapEm: 0,
    letterSpacingEm: 0,
    lineHeight: 1.8,
    align: 'center',
    smallKana: 'keep',
    fontPreset: 'inherit',
    defaultStyle: 'group',
  });

  function isAvailable() {
    const host = String(location.hostname || '').toLowerCase();
    const localHost = host === '127.0.0.1' || host === 'localhost';
    return localHost && document.body?.dataset?.cloudMode !== 'dropbox';
  }

  function _visibleLength(value) { return Array.from(String(value || '')).length; }

  function _segments(raw) {
    if (typeof _sn2CollectVisibleSegments === 'function') return _sn2CollectVisibleSegments(String(raw || ''));
    return [{ type: 'plain', raw: String(raw || '') }];
  }

  function _plain(raw) {
    if (typeof _sn2UnescapeScriptNotePlainText === 'function') return _sn2UnescapeScriptNotePlainText(raw);
    return String(raw || '').replace(/\\([\\{|}\[\]])/g, '$1');
  }

  function _manualLinkLabelRaw(raw) {
    const match = String(raw || '').match(/^\[((?:\\.|[^\]])+)\]\(ml:/);
    return match ? match[1] : '';
  }

  function _rubyStyle(value, fallback = 'group') {
    const safeFallback = ['group', 'mono', 'jukugo'].includes(fallback) ? fallback : 'group';
    return ['group', 'mono', 'jukugo'].includes(value) ? value : safeFallback;
  }

  // B-MANGA側が受け付けるルビ用フォントは論理名4種だけ。OSのフォントパスや未知の名前は「親文字と同じ」にする。
  function _logicalFontPreset(value) {
    const preset = String(value || '').trim();
    return RUBY_FONT_PRESETS.includes(preset) ? preset : 'inherit';
  }

  function _finiteNumber(value, fallback, minimum = null) {
    const number = Number(value);
    if (!Number.isFinite(number) || (minimum != null && number < minimum)) return fallback;
    return number;
  }

  function _clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
  }

  // --- 本文の表示設定（presentation.text） ---
  // B-MANGA がシナリオファイル（.mel-scenario / .scriptnote.json）を読む時と同じ規則で作る。
  // 送信とファイル読み込みで同じ見た目になるよう、値の取り出し方・既定値・範囲をそろえる。
  function _stringValue(value) {
    if (typeof value === 'boolean') return value ? 'True' : 'False';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    return typeof value === 'string' ? value : '';
  }

  function _defined(value) {
    return value !== undefined && value !== null && !(typeof value === 'string' && value === '');
  }

  function _firstDefined(object, keys) {
    for (const key of keys) {
      if (_defined(object?.[key])) return object[key];
    }
    return undefined;
  }

  function _plainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  function _numberIn(value, fallback, minimum, maximum) {
    let number = fallback;
    if (typeof value === 'number') number = value;
    else if (typeof value === 'boolean') number = value ? 1 : 0;
    else if (typeof value === 'string') number = value.trim() === '' ? Number.NaN : Number(value);
    return _clamp(Number.isFinite(number) ? number : fallback, minimum, maximum);
  }

  function _cssToggle(value, enabled) {
    if (typeof value === 'boolean') return value;
    const text = _stringValue(value).trim().toLowerCase();
    return text === enabled || ['true', '1', 'yes', 'on'].includes(text);
  }

  function _cssColor(value) {
    const text = _stringValue(value).trim();
    return /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(text) ? text.toUpperCase() : '';
  }

  // fontFamily は論理フォント名だけ。CSS変数（var(...)）やパス区切りを含む値は送らない。
  function _logicalFontFamily(value) {
    const text = _stringValue(value).trim();
    if (!text || Array.from(text).length > 256 || text.toLowerCase().startsWith('var(')
      || text.includes('\u0000') || text.includes('/') || text.includes('\\')) return '';
    return text;
  }

  function _copyOptionalTextStyle(target, source) {
    const src = _plainObject(source);
    const mapping = [
      ['fontSize', 'fontSizePx'],
      ['textColor', 'color'],
      ['fontFamily', 'fontFamily'],
      ['textStrokeColor', 'strokeColor'],
      ['textStrokeWidth', 'strokeWidthPx'],
    ];
    mapping.forEach(([from, to]) => {
      const value = src[from];
      if (!_defined(value)) return;
      // 背景色つきの役は文字色を背景との組で決めているため、文字色だけを持ち出さない。
      if (from === 'textColor' && _defined(src.bgColor)) return;
      if (to === 'color' || to === 'strokeColor') {
        const color = _cssColor(value);
        if (color) target[to] = color;
      } else if (to === 'fontFamily') {
        const family = _logicalFontFamily(value);
        if (family) target[to] = family;
      } else if (to === 'fontSizePx') {
        target[to] = _numberIn(value, 13, 1, 512);
      } else {
        target[to] = _numberIn(value, 0, 0, 64);
      }
    });
    if (_defined(src.fontWeight)) target.bold = _cssToggle(src.fontWeight, 'bold');
    if (_defined(src.fontStyle)) target.italic = _cssToggle(src.fontStyle, 'italic');
  }

  // 明示の presentation.text は値を検査して、範囲外は範囲内へ収め、不正な値は送らない。
  function _copyContractTextStyle(target, source) {
    const src = _plainObject(source);
    TEXT_PRESENTATION_KEYS.forEach(key => {
      if (!Object.prototype.hasOwnProperty.call(src, key)) return;
      const value = src[key];
      if (key === 'writingMode') {
        if (value === 'horizontal' || value === 'vertical') target[key] = value;
      } else if (TEXT_LIMITS[key]) {
        const number = typeof value === 'number' ? value : Number.NaN;
        if (Number.isFinite(number)) target[key] = _clamp(number, TEXT_LIMITS[key][0], TEXT_LIMITS[key][1]);
      } else if (key === 'bold' || key === 'italic') {
        if (typeof value === 'boolean') target[key] = value;
      } else if (key === 'color' || key === 'strokeColor') {
        const color = _cssColor(value);
        if (color) target[key] = color;
      } else if (key === 'fontFamily') {
        const family = _logicalFontFamily(value);
        if (family) target[key] = family;
      }
    });
  }

  function documentTextPresentation(doc) {
    const editor = _plainObject(doc?.editor);
    const mode = editor.viewMode === 'vertical' ? 'vertical' : 'horizontal';
    const suffix = mode === 'vertical' ? 'V' : 'H';
    const other = mode === 'vertical' ? 'H' : 'V';
    const result = {
      writingMode: mode,
      fontSizePx: _numberIn(editor.baseTextFontSize, 13, 1, 512),
      lineHeight: _numberIn(_firstDefined(editor, [
        `baseTextLineHeight${suffix}`, `baseTextLineHeight${other}`, 'baseTextLineHeight', 'lineHeight',
      ]), 1.5, 0.5, 5),
      letterSpacingEm: _numberIn(_firstDefined(editor, [
        `baseTextLetterSpacing${suffix}`, `baseTextLetterSpacing${other}`, 'baseTextLetterSpacing', 'letterSpacing',
      ]), 0.02, -1, 3),
      bold: _cssToggle(editor.baseTextBold, 'bold'),
      italic: _cssToggle(editor.baseTextItalic, 'italic'),
    };
    _copyOptionalTextStyle(result, {
      textColor: editor.baseTextColor,
      fontFamily: _firstDefined(editor, ['baseTextFontFamily', mode === 'vertical' ? 'fontV' : 'fontH']),
    });
    _copyOptionalTextStyle(result, _plainObject(_plainObject(editor.columnStyles)._text));
    _copyContractTextStyle(result, _plainObject(_plainObject(doc?.presentation).text));
    return result;
  }

  function rowTextPresentation(doc, row) {
    const text = {};
    const role = _stringValue(row?.role);
    const character = (Array.isArray(doc?.characters) ? doc.characters : [])
      .find(item => item && typeof item === 'object' && _stringValue(item.name) === role);
    if (character) {
      const legacy = {};
      ['fontSize', 'fontWeight', 'fontStyle', 'textColor', 'bgColor', 'fontFamily', 'textStrokeColor', 'textStrokeWidth']
        .forEach(key => { if (Object.prototype.hasOwnProperty.call(character, key)) legacy[key] = character[key]; });
      _copyOptionalTextStyle(text, legacy);
      _copyOptionalTextStyle(text, _plainObject(character.textStyle));
    }
    _copyContractTextStyle(text, _plainObject(_plainObject(row?.presentation).text));
    return Object.keys(text).length ? text : null;
  }

  // 熟語ルビの区切り（segments）は親文字の中のUnicodeコードポイント位置。範囲外や不正な値が
  // 1つでもあれば区切り全体を送らず、B-MANGA側の契約検証で送信ごと拒否されないようにする。
  function _sanitizeSegments(segments, parentLength) {
    if (!Array.isArray(segments)) return null;
    const result = [];
    for (const item of segments) {
      const start = item?.start;
      const length = item?.length;
      const rubyText = item?.rubyText ?? item?.text;
      if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 1
        || start + length > parentLength || typeof rubyText !== 'string' || !rubyText) return null;
      result.push({ start, length, rubyText });
    }
    return result.length ? result : null;
  }

  function _legacyTransferGapEm(stored, fallbackWritingMode = 'horizontal') {
    const compatibility = (stored?.compatibility && typeof stored.compatibility === 'object')
      ? stored.compatibility : {};
    if (compatibility.useLegacyGap !== true) {
      return _finiteNumber(stored?.gapEm, DEFAULT_RUBY_PRESENTATION.gapEm);
    }
    const explicit = Number(compatibility.legacyGapEm);
    if (compatibility.legacyGapEm !== undefined && compatibility.legacyGapEm !== null
      && String(compatibility.legacyGapEm).trim() !== '' && Number.isFinite(explicit)) {
      return Math.max(-2, Math.min(4, explicit));
    }
    const baseEm = _finiteNumber(compatibility.legacyBaseEmPx, 14, 0.001);
    const writingMode = ['horizontal', 'vertical'].includes(stored?.writingMode)
      ? stored.writingMode : fallbackWritingMode;
    const defaultCrossSize = writingMode === 'vertical' ? 18 : 14;
    const crossSize = _finiteNumber(compatibility.legacyCrossSizePx, defaultCrossSize, 0.001);
    const offset = _finiteNumber(compatibility.legacyOffsetPx, 3.5);
    return Math.max(-2, Math.min(4, ((crossSize - baseEm) * 0.5 - offset) / baseEm));
  }

  function normalizeRubyPresentation(doc) {
    const stored = (doc?.rubyPresentation && typeof doc.rubyPresentation === 'object')
      ? doc.rubyPresentation
      : ((doc?.editor?.rubyPresentation && typeof doc.editor.rubyPresentation === 'object')
        ? doc.editor.rubyPresentation
        : {});
    const viewMode = doc?.editor?.viewMode === 'vertical' ? 'vertical' : 'horizontal';
    const sharedModel = window.MeldexRubyPresentation;
    if (typeof sharedModel?.normalize === 'function') {
      const fallback = { ...sharedModel.DEFAULTS, writingMode: viewMode };
      const normalized = typeof sharedModel.toTransferPresentation === 'function'
        ? sharedModel.toTransferPresentation(stored, fallback)
        : sharedModel.normalize(stored, fallback);
      return {
        writingMode: normalized.writingMode,
        sizePercent: normalized.sizePercent,
        gapEm: normalized.gapEm,
        letterSpacingEm: normalized.letterSpacingEm,
        lineHeight: normalized.lineHeight,
        align: normalized.align,
        smallKana: normalized.smallKana,
        fontPreset: _logicalFontPreset(normalized.fontPreset),
        defaultStyle: _rubyStyle(normalized.defaultStyle),
      };
    }
    return {
      writingMode: ['horizontal', 'vertical'].includes(stored.writingMode) ? stored.writingMode : viewMode,
      sizePercent: _clamp(stored?.compatibility?.useLegacySize === true
        ? _clamp(_finiteNumber(stored.compatibility.legacySizeEm, 0.55, 0.05), 0.05, 2) * 100
        : _finiteNumber(stored.sizePercent, DEFAULT_RUBY_PRESENTATION.sizePercent, 5), 5, 200),
      gapEm: _clamp(_legacyTransferGapEm(stored, viewMode), -2, 4),
      letterSpacingEm: _clamp(_finiteNumber(stored.letterSpacingEm, DEFAULT_RUBY_PRESENTATION.letterSpacingEm), -2, 3),
      lineHeight: _clamp(_finiteNumber(stored.lineHeight, DEFAULT_RUBY_PRESENTATION.lineHeight, 0.1), 0.5, 5),
      align: ['center', 'start'].includes(stored.align) ? stored.align : DEFAULT_RUBY_PRESENTATION.align,
      smallKana: ['keep', 'fullsize'].includes(stored.smallKana) ? stored.smallKana : DEFAULT_RUBY_PRESENTATION.smallKana,
      fontPreset: _logicalFontPreset(stored.fontPreset),
      defaultStyle: _rubyStyle(stored.defaultStyle, DEFAULT_RUBY_PRESENTATION.defaultStyle),
    };
  }

  function _normalizedRubyRule(rule, index, origin, defaultStyle = 'group') {
    const text = String(rule?.text || '');
    const rubyText = String(rule?.rubyText ?? rule?.ruby ?? '');
    if (!text || !rubyText) return null;
    const normalized = {
      text,
      chars: Array.from(text),
      rubyText,
      style: _rubyStyle(rule?.style, defaultStyle),
      origin,
      priority: RUBY_PRIORITY[origin],
      index,
    };
    if (Array.isArray(rule?.segments)) normalized.segments = rule.segments.map(item => ({ ...item }));
    return normalized;
  }

  function _applyRubyRuleSource(body, rules, used, found, origin, defaultStyle = 'group') {
    const chars = Array.from(body);
    const normalized = (Array.isArray(rules) ? rules : [])
      .map((rule, index) => _normalizedRubyRule(rule, index, origin, defaultStyle))
      .filter(Boolean);
    for (let pos = 0; pos < chars.length; pos++) {
      const candidates = normalized
        .filter(rule => rule.chars.every((ch, offset) => chars[pos + offset] === ch))
        .sort((a, b) => b.chars.length - a.chars.length || a.index - b.index);
      const match = candidates.find(rule => rule.chars.every((_ch, offset) => !used[pos + offset]));
      if (!match) continue;
      match.chars.forEach((_ch, offset) => { used[pos + offset] = true; });
      const span = {
        start: pos,
        length: match.chars.length,
        rubyText: match.rubyText,
        style: match.style,
        origin: match.origin,
        priority: match.priority,
      };
      if (match.segments) span.segments = match.segments;
      found.push(span);
      pos += match.chars.length - 1;
    }
  }

  function resolveRubySpans(raw, sources = {}) {
    let body = '';
    const rubies = [];
    const protectedRanges = [];
    const defaultStyle = _rubyStyle(sources.defaultStyle);
    _segments(raw).forEach(segment => {
      const start = _visibleLength(body);
      if (segment.type === 'ruby') {
        const base = String(segment.plain || '');
        const rubyText = String(segment.ruby || '');
        body += base;
        const span = {
          start,
          length: _visibleLength(base),
          rubyText,
          style: _rubyStyle(segment.style, defaultStyle),
          origin: 'manual',
          priority: RUBY_PRIORITY.manual,
        };
        if (Array.isArray(segment.segments)) span.segments = segment.segments.map(item => ({ ...item }));
        if (span.length && rubyText) rubies.push(span);
      } else if (segment.type === 'manual-link') {
        const labelRaw = _manualLinkLabelRaw(segment.raw);
        const nested = labelRaw
          ? resolveRubySpans(labelRaw, { defaultStyle })
          : { body: String(segment.plain || ''), rubies: [] };
        body += nested.body;
        nested.rubies.forEach(item => rubies.push({ ...item, start: start + item.start }));
        protectedRanges.push({ start, length: _visibleLength(nested.body) });
      } else {
        body += _plain(segment.raw);
      }
    });
    const used = new Array(_visibleLength(body)).fill(false);
    rubies.concat(protectedRanges).forEach(item => {
      for (let i = item.start; i < item.start + item.length; i++) used[i] = true;
    });
    _applyRubyRuleSource(body, sources.sharedLinkEntries, used, rubies, 'shared-link-dictionary', defaultStyle);
    _applyRubyRuleSource(body, sources.documentRules, used, rubies, 'document-rule', defaultStyle);
    _applyRubyRuleSource(body, sources.localDictionary, used, rubies, 'local-auto-dictionary', defaultStyle);
    rubies.sort((a, b) => a.start - b.start || b.priority - a.priority || b.length - a.length);
    return { body, rubies };
  }

  function resolveVisibleBody(raw, rubyRules) {
    let body = '';
    const rubies = [];
    const protectedRanges = [];
    _segments(raw).forEach(segment => {
      const start = _visibleLength(body);
      if (segment.type === 'ruby') {
        const base = String(segment.plain || '');
        body += base;
        rubies.push({ start, length: _visibleLength(base), rubyText: String(segment.ruby || ''), style: 'group' });
      } else if (segment.type === 'manual-link') {
        const labelRaw = _manualLinkLabelRaw(segment.raw);
        const nested = labelRaw ? resolveVisibleBody(labelRaw, []) : { body: String(segment.plain || ''), rubies: [] };
        const label = nested.body;
        body += label;
        nested.rubies.forEach(item => rubies.push({ ...item, start: start + item.start }));
        protectedRanges.push({ start, length: _visibleLength(label) });
      } else {
        body += _plain(segment.raw);
      }
    });
    _automaticRubies(body, rubyRules, rubies.concat(protectedRanges)).forEach(item => rubies.push(item));
    rubies.sort((a, b) => a.start - b.start || b.length - a.length || a.style.localeCompare(b.style));
    return { body, rubies };
  }

  function _automaticRubies(body, rubyRules, occupied) {
    const chars = Array.from(body);
    const used = new Array(chars.length).fill(false);
    occupied.forEach(item => {
      for (let i = item.start; i < item.start + item.length; i++) used[i] = true;
    });
    const rules = (Array.isArray(rubyRules) ? rubyRules : [])
      .filter(rule => rule && String(rule.text || '') && String(rule.ruby || ''))
      .map((rule, index) => ({ text: String(rule.text), ruby: String(rule.ruby), index, chars: Array.from(String(rule.text)) }));
    const found = [];
    for (let pos = 0; pos < chars.length; pos++) {
      const candidates = rules.filter(rule => rule.chars.every((ch, offset) => chars[pos + offset] === ch));
      candidates.sort((a, b) => b.chars.length - a.chars.length || a.index - b.index);
      const match = candidates.find(rule => rule.chars.every((_ch, offset) => !used[pos + offset]));
      if (!match) continue;
      match.chars.forEach((_ch, offset) => { used[pos + offset] = true; });
      found.push({ start: pos, length: match.chars.length, rubyText: match.ruby, style: 'group' });
      pos += match.chars.length - 1;
    }
    return found;
  }

  // クリスタ送信（gb-scriptnote-clipstudio.js の _sn2GetTextAffix）と同じ解決規則。
  // editor ではなく doc のみから引けるようにした純粋関数版。
  function _getTextAffix(doc, roleOrRow) {
    const role = typeof roleOrRow === 'object' ? String(roleOrRow?.role || '') : String(roleOrRow || '');
    const chara = globalThis.GBScriptNoteRoleModel?.getEffectiveStyle?.(doc, roleOrRow)
      || (role
        ? (doc?.characters || []).find(c => c && !c.isDefault && c.name === role)
        : (doc?.characters || []).find(c => c && c.isDefault));
    const ts = chara?.textStyle || {};
    const before = ts.textBefore ?? chara?.textBefore ?? '';
    const after = ts.textAfter ?? chara?.textAfter ?? '';
    return { before: String(before || ''), after: String(after || '') };
  }

  function _getEffectiveRoleType(doc, row) {
    const effective = globalThis.GBScriptNoteRoleModel?.getEffectiveRole?.(doc, row);
    if (effective) return effective.type || effective.style || null;
    const role = String(row?.role || '');
    return role
      ? (doc?.characters || []).find(item => item && !item.isDefault && item.name === role) || null
      : (doc?.characters || []).find(item => item && item.isDefault) || null;
  }

  function _sharedLinkEntries() {
    const entries = window.MeldexAutoLink?.getDict?.();
    return (Array.isArray(entries) ? entries : []).filter(item => item && String(item.ruby || ''));
  }

  function _supportsV2(capabilities) {
    return capabilities?.contract === CONTRACT
      && Array.isArray(capabilities?.versions)
      && capabilities.versions.includes(VERSION_V2)
      && capabilities?.features?.presentationRuby === true
      && capabilities?.features?.rubySpanOrigins === true
      && capabilities?.features?.rubySegments === true;
  }

  function _rowPresentation(row, doc) {
    const override = (row?.rubyPresentation && typeof row.rubyPresentation === 'object')
      ? row.rubyPresentation
      : ((row?.presentation?.ruby && typeof row.presentation.ruby === 'object') ? row.presentation.ruby : null);
    if (!override) return null;
    return normalizeRubyPresentation({
      rubyPresentation: { ...normalizeRubyPresentation(doc), ...override },
      editor: doc?.editor,
    });
  }

  // doc/documentId のみに依存する純粋関数。Node からの直接evalテストのため editor に依存しない。
  function buildPayload(doc, documentId, options) {
    const opts = Object.assign({
      selectedRowIds: null,
      includeAffix: false,
      includeSummary: false,
      includeBreakText: false,
      skipBlank: false,
      contractVersion: VERSION,
      sharedLinkEntries: null,
      localDictionary: null,
      // v2 で本文の表示設定（presentation.text）も送るか。受信側の能力確認で presentationText が無い時だけ外す。
      includeTextPresentation: true,
    }, options || {});
    const contractVersion = Number(opts.contractVersion) === VERSION_V2 ? VERSION_V2 : VERSION;
    const id = String(documentId || doc?.source?.documentId || '').trim();
    if (!id) throw new Error('先にシナリオを保存してください');
    const allRows = Array.isArray(doc?.rows) ? doc.rows : [];
    let sourceRows = allRows;
    if (Array.isArray(opts.selectedRowIds)) {
      const idSet = new Set(opts.selectedRowIds);
      sourceRows = allRows.filter(row => idSet.has(row?.id));
    }
    const pages = [{ pageIndex: 0, rows: [] }];
    const isV2 = contractVersion === VERSION_V2;
    const includeText = isV2 && opts.includeTextPresentation !== false;
    // rowId は全ページで一意にする（B-MANGAは重複を契約違反として送信ごと拒否する）。
    // 元の行IDから決まる値なので、同じシナリオを再送しても同じ rowId になる。
    const usedRowIds = new Set();
    const uniqueRowId = (base) => {
      let candidate = base;
      for (let suffix = 2; usedRowIds.has(candidate); suffix++) candidate = `${base}#${suffix}`;
      usedRowIds.add(candidate);
      return candidate;
    };
    sourceRows.forEach((row, index) => {
      const role = String(row?.role || '');
      const displayRole = String(row?.character || role);
      const roleType = _getEffectiveRoleType(doc, row);
      const isBreak = !!role && !!(roleType?.isBreak || roleType?.kind === 'break');
      const isSummary = !!role && !!(roleType?.isSummary || roleType?.kind === 'summary');
      if (isSummary && !opts.includeSummary) return;
      if (isBreak && index > 0) pages.push({ pageIndex: pages.length, rows: [] });
      const resolved = contractVersion === VERSION_V2
        ? resolveRubySpans(String(row?.text || ''), {
          sharedLinkEntries: Array.isArray(opts.sharedLinkEntries) ? opts.sharedLinkEntries : _sharedLinkEntries(),
          documentRules: doc?.rubyRules,
          localDictionary: opts.localDictionary,
          defaultStyle: window.MeldexRubyPresentation?.ensureDocument?.(doc)?.defaultStyle
            || doc?.rubyPresentation?.defaultStyle,
        })
        : resolveVisibleBody(String(row?.text || ''), doc?.rubyRules);
      let body = resolved.body;
      let rubies = resolved.rubies;
      if (opts.includeAffix && body) {
        const affix = _getTextAffix(doc, row);
        const shift = _visibleLength(affix.before);
        if (shift) rubies = rubies.map(item => ({ ...item, start: item.start + shift }));
        body = affix.before + body + affix.after;
      }
      if (isV2) {
        rubies = rubies.map(item => {
          if (!('segments' in item)) return item;
          const { segments, ...rest } = item;
          const safe = _sanitizeSegments(segments, item.length);
          return safe ? { ...rest, segments: safe } : rest;
        });
      }
      const rawId = row?.id;
      const baseRowId = (typeof rawId === 'string' || typeof rawId === 'number') && String(rawId) !== ''
        ? String(rawId) : `row-${index}`;
      const makeRow = () => {
        const rowPayload = { rowId: uniqueRowId(baseRowId), type: isBreak ? '' : displayRole, body, rubies };
        if (isV2 && isSummary) rowPayload.isSummary = true;
        if (isV2) {
          const presentation = {};
          const rowText = includeText ? rowTextPresentation(doc, row) : null;
          if (rowText) presentation.text = rowText;
          const rowRuby = _rowPresentation(row, doc);
          if (rowRuby) presentation.ruby = rowRuby;
          // 空の presentation: {} は送らない（受信側の契約で拒否される）。
          if (Object.keys(presentation).length) rowPayload.presentation = presentation;
        }
        return rowPayload;
      };
      if (isBreak) {
        // 区切り行は「区切り行のテキストも出力する」ONかつ本文ありのときだけ、新しいページの先頭に type:'' で出力する。
        if (opts.includeBreakText && body) {
          pages[pages.length - 1].rows.push(makeRow());
        }
        return;
      }
      // 「空白行を出力しない」: 区切り/プロットではなく、役名も本文も空の行だけを除外する。
      if (opts.skipBlank && !isSummary && !displayRole && !body) return;
      pages[pages.length - 1].rows.push(makeRow());
    });
    const payload = {
      contract: CONTRACT,
      version: contractVersion,
      source: { documentId: id, title: String(doc?.title || '') },
      pages,
    };
    if (isV2) {
      payload.indexUnit = 'unicode-code-point';
      payload.normalization = 'none';
      // 保存前のシナリオでも B-MANGA の「本文・ルビの表示設定を適用」が効くよう、文書全体の設定を直接含める。
      payload.presentation = includeText
        ? { text: documentTextPresentation(doc), ruby: normalizeRubyPresentation(doc) }
        : { ruby: normalizeRubyPresentation(doc) };
    }
    return payload;
  }

  function _escapePlainText(value) {
    if (typeof _sn2EscapeScriptNotePlainText === 'function') {
      return _sn2EscapeScriptNotePlainText(String(value || ''));
    }
    return String(value || '').replace(/([\\{|}])/g, '\\$1');
  }

  function _escapeRubyPart(value) {
    if (typeof _sn2EscapeRubyText === 'function') {
      return _sn2EscapeRubyText(String(value || ''));
    }
    return String(value || '').replace(/([\\{|}])/g, '\\$1');
  }

  function encodeBodyAndManualRubies(body, rubies) {
    const chars = Array.from(String(body || ''));
    const manual = (Array.isArray(rubies) ? rubies : [])
      .filter(item => item
        && Number.isInteger(item.start)
        && Number.isInteger(item.length)
        && item.start >= 0
        && item.length >= 1
        && item.start + item.length <= chars.length
        && String(item.rubyText || '')
        && (!item.origin || item.origin === 'manual'))
      .sort((a, b) => a.start - b.start || b.length - a.length);
    let out = '';
    let cursor = 0;
    manual.forEach(span => {
      if (span.start < cursor) return;
      if (span.start > cursor) {
        out += _escapePlainText(chars.slice(cursor, span.start).join(''));
      }
      const base = chars.slice(span.start, span.start + span.length).join('');
      out += `{${_escapeRubyPart(base)}|${_escapeRubyPart(span.rubyText)}}`;
      cursor = span.start + span.length;
    });
    if (cursor < chars.length) {
      out += _escapePlainText(chars.slice(cursor).join(''));
    }
    return out;
  }

  function _sameManualRubies(leftRubies, rightRubies) {
    const norm = list => (Array.isArray(list) ? list : [])
      .filter(item => item && (!item.origin || item.origin === 'manual') && String(item.rubyText || ''))
      .map(item => `${item.start}:${item.length}:${item.rubyText}`)
      .sort()
      .join('|');
    return norm(leftRubies) === norm(rightRubies);
  }

  function _ensureRoleRegistered(doc, roleName, kind) {
    const name = String(roleName || '').trim();
    if (!name || !doc) return name;
    const roleModel = globalThis.GBScriptNoteRoleModel;
    const isV4 = !!(roleModel && Array.isArray(doc.scenarioTypes));
    const hasInTypes = Array.isArray(doc.scenarioTypes)
      && doc.scenarioTypes.some(t => t && !t.isDefault && !t.isRoleNone && String(t.name || '').trim() === name);
    const hasInChars = Array.isArray(doc.characters)
      && doc.characters.some(c => c && !c.isDefault && String(c.name || '').trim() === name);
    if (hasInTypes || hasInChars) return name;

    const usedIds = new Set(
      [...(doc.scenarioTypes || []), ...(doc.characters || [])]
        .map(item => String(item?.id || '').trim())
        .filter(Boolean),
    );
    const allocRoleId = (prefix) => {
      let idx = 1;
      let candidate = `${prefix}-${Date.now().toString(36)}-${idx}`;
      while (usedIds.has(candidate)) {
        idx += 1;
        candidate = `${prefix}-${Date.now().toString(36)}-${idx}`;
      }
      usedIds.add(candidate);
      return candidate;
    };

    if (isV4 && (kind === 'break' || kind === 'summary')) {
      const typeEntry = { id: allocRoleId('type-bmanga'), name };
      if (kind === 'break') {
        typeEntry.kind = 'break';
        typeEntry.isBreak = true;
      } else {
        typeEntry.kind = 'summary';
        typeEntry.isSummary = true;
      }
      doc.scenarioTypes.push(typeEntry);
      return name;
    }

    if (isV4 && typeof roleModel.ensureCharacterForName === 'function') {
      roleModel.ensureCharacterForName(doc, name);
      return name;
    }

    if (!Array.isArray(doc.characters)) doc.characters = [];
    const entry = {
      id: allocRoleId('char-bmanga'),
      name,
    };
    if (kind === 'break') {
      entry.kind = 'break';
      entry.isBreak = true;
    } else if (kind === 'summary') {
      entry.kind = 'summary';
      entry.isSummary = true;
    }
    doc.characters.push(entry);
    return name;
  }

  function _applyRowRoleFields(doc, row, roleName, kind, existingRow) {
    const name = String(roleName || '').trim();
    if (name) {
      _ensureRoleRegistered(doc, name, kind);
    }
    const roleModel = globalThis.GBScriptNoteRoleModel;
    if (roleModel && Array.isArray(doc?.scenarioTypes)) {
      if (!name) {
        roleModel.assignRowCharacter(doc, row, roleModel.NONE_REF);
        roleModel.assignRowType(doc, row, roleModel.NONE_REF);
        return row;
      }
      const targetType = roleModel.findTypeByName(doc, name);
      if (targetType) {
        roleModel.assignRowCharacter(doc, row, roleModel.NONE_REF);
        roleModel.assignRowType(doc, row, { kind: 'type', id: targetType.id });
        return row;
      }
      const targetChar = roleModel.findCharacterByName(doc, name);
      if (targetChar) {
        const prevType = existingRow ? roleModel.resolveRowType(doc, existingRow) : null;
        if (prevType?.kind === 'type') {
          roleModel.assignRowType(doc, row, prevType.ref);
        } else if (targetChar.typeId && roleModel.findTypeById(doc, targetChar.typeId)) {
          roleModel.assignRowType(doc, row, { kind: 'type', id: targetChar.typeId });
        } else {
          roleModel.assignRowType(doc, row, roleModel.NONE_REF);
        }
        roleModel.assignRowCharacter(doc, row, { kind: 'character', id: targetChar.id });
        return row;
      }
    }
    row.role = name;
    if (existingRow?.character && existingRow.character !== name) {
      delete row.character;
    }
    return row;
  }

  function _resolveBreakRoleName(doc, existingRows) {
    for (const row of existingRows) {
      const role = String(row?.type || row?.role || '');
      const rt = _getEffectiveRoleType(doc, row);
      if (role && (rt?.isBreak || rt?.kind === 'break')) return role;
    }
    for (const t of (Array.isArray(doc?.scenarioTypes) ? doc.scenarioTypes : [])) {
      if (!t || t.isDefault || t.isRoleNone) continue;
      if (t.name && (t.isBreak || t.kind === 'break')) return String(t.name);
    }
    for (const c of (Array.isArray(doc?.characters) ? doc.characters : [])) {
      if (!c || c.isDefault) continue;
      const rt = _getEffectiveRoleType(doc, { role: c.name });
      if (c.name && (c.isBreak || c.kind === 'break' || rt?.isBreak || rt?.kind === 'break')) {
        return String(c.name);
      }
    }
    return _ensureRoleRegistered(doc, '改ページ', 'break');
  }

  // C++版 B-MANGA からの受信ペイロード（bmanga-meldex-scenario v1）を doc へマージする純粋関数。
  // * 未送信のプロット行（isSummary）を保持し、ページ移動時は移動先ページへ一緒に追従させる。
  // * 新規テキスト行に行IDを採番し、nodeUid -> rowId と pageBindings を返す。
  function applyIncomingBMangaScenario(doc, payload) {
    if (!doc || typeof doc !== 'object') throw new Error('反映先のシナリオが開かれていません');
    if (!payload || payload.contract !== 'bmanga-meldex-scenario' || payload.version !== 1 || !Array.isArray(payload.pages)) {
      throw new Error('B-MANGAからの送信データ形式が正しくありません');
    }

    const existingRows = Array.isArray(doc.rows) ? doc.rows : [];
    const isBreakRow = (row) => {
      const role = String(row?.type || row?.role || '');
      const rt = _getEffectiveRoleType(doc, row);
      return !!role && !!(rt?.isBreak || rt?.kind === 'break');
    };
    const isSummaryRow = (row) => {
      const role = String(row?.type || row?.role || '');
      const rt = _getEffectiveRoleType(doc, row);
      return !!role && !!(rt?.isSummary || rt?.kind === 'summary');
    };

    const existingPages = [{ breakRow: null, rows: [] }];
    const rowById = new Map();
    const usedIds = new Set();
    existingRows.forEach((row, index) => {
      if (!row || typeof row !== 'object') return;
      const rid = String(row.id || '');
      if (rid) usedIds.add(rid);
      if (isBreakRow(row)) {
        if (index === 0 && existingPages[0].rows.length === 0 && !existingPages[0].breakRow) {
          existingPages[0].breakRow = row;
        } else {
          existingPages.push({ breakRow: row, rows: [] });
        }
        return;
      }
      if (rid && !rowById.has(rid)) rowById.set(rid, row);
      existingPages[existingPages.length - 1].rows.push(row);
    });

    let seq = 1;
    const allocRowId = (prefix = 'bmanga-row') => {
      let candidate = `${prefix}-${seq++}`;
      while (usedIds.has(candidate)) candidate = `${prefix}-${seq++}`;
      usedIds.add(candidate);
      return candidate;
    };

    const presentIncomingIds = new Set();
    payload.pages.forEach(p => {
      (Array.isArray(p?.rows) ? p.rows : []).forEach(r => {
        const rid = String(r?.rowId || '').trim();
        if (rid) presentIncomingIds.add(rid);
      });
    });

    const hasAnyBoundPage = payload.pages.some(p => Number.isInteger(p?.sourcePageIndex) && p.sourcePageIndex >= 0);
    const claimedSourcePages = new Set();
    const breakPool = existingPages.slice(1).map(p => p.breakRow).filter(Boolean);
    let breakPoolCursor = 0;
    const breakRoleName = _resolveBreakRoleName(doc, existingRows);

    const assignedRowIds = {};
    const pageBindings = [];
    const nextRows = [];

    payload.pages.forEach((incomingPage, outPageIdx) => {
      if (outPageIdx > 0) {
        const reusedBreak = breakPoolCursor < breakPool.length ? breakPool[breakPoolCursor++] : null;
        if (reusedBreak) {
          nextRows.push({ ...reusedBreak });
        } else {
          nextRows.push(_applyRowRoleFields(doc, { id: allocRowId('bmanga-break'), text: '' }, breakRoleName, 'break', null));
        }
      } else if (existingPages[0]?.breakRow) {
        nextRows.push({ ...existingPages[0].breakRow });
      }

      let srcPage = null;
      const rawSrcIdx = incomingPage?.sourcePageIndex;
      if (Number.isInteger(rawSrcIdx) && rawSrcIdx >= 0 && rawSrcIdx < existingPages.length && !claimedSourcePages.has(rawSrcIdx)) {
        claimedSourcePages.add(rawSrcIdx);
        srcPage = existingPages[rawSrcIdx];
      } else if (!hasAnyBoundPage && outPageIdx < existingPages.length && !claimedSourcePages.has(outPageIdx)) {
        claimedSourcePages.add(outPageIdx);
        srcPage = existingPages[outPageIdx];
      }

      const sentSet = new Set(Array.isArray(incomingPage?.sentRowIds) ? incomingPage.sentRowIds.map(String) : []);
      // 未送信のプロット行を元のページ内の前後関係（先頭プロット vs 特定台詞の直後／末尾プロット）ごと抽出する。
      const leadingUnsentSummaries = [];
      const summariesAfterAnchor = new Map();
      const trailingUnsentSummaries = [];
      if (srcPage) {
        let lastNonUnsentId = null;
        srcPage.rows.forEach(origRow => {
          const origId = String(origRow?.id || '');
          const isUnsentSummary = isSummaryRow(origRow) && !sentSet.has(origId) && !presentIncomingIds.has(origId);
          if (isUnsentSummary) {
            if (!lastNonUnsentId) {
              leadingUnsentSummaries.push({ ...origRow });
            } else {
              if (!summariesAfterAnchor.has(lastNonUnsentId)) summariesAfterAnchor.set(lastNonUnsentId, []);
              summariesAfterAnchor.get(lastNonUnsentId).push({ ...origRow });
            }
          } else if (origId) {
            lastNonUnsentId = origId;
          }
        });
      }

      const pageOutRows = [];
      const pageSentRowIds = [];
      leadingUnsentSummaries.forEach(r => pageOutRows.push(r));

      const placedAnchors = new Set();
      (Array.isArray(incomingPage?.rows) ? incomingPage.rows : []).forEach(inRow => {
        const requestedId = String(inRow?.rowId || '').trim();
        const existingRow = requestedId ? rowById.get(requestedId) : null;
        let finalId = requestedId;
        if (!finalId) {
          finalId = allocRowId('bmanga-row');
        } else {
          usedIds.add(finalId);
        }
        if (inRow?.nodeUid) assignedRowIds[String(inRow.nodeUid)] = finalId;
        pageSentRowIds.push(finalId);

        const incomingSummary = inRow?.isSummary === true;
        let roleName = String(inRow?.type ?? '').trim();
        if (!roleName && existingRow) {
          roleName = String(existingRow.character || existingRow.type || existingRow.role || '').trim();
        }

        let nextText = encodeBodyAndManualRubies(inRow?.body || '', inRow?.rubies || []);
        if (existingRow) {
          const prevResolved = resolveRubySpans(String(existingRow.text || ''), {});
          if (prevResolved.body === String(inRow?.body || '') && _sameManualRubies(prevResolved.rubies, inRow?.rubies || [])) {
            nextText = String(existingRow.text || '');
          }
        }

        const mergedRow = existingRow
          ? { ...existingRow, id: finalId, text: nextText }
          : { id: finalId, text: nextText };
        _applyRowRoleFields(doc, mergedRow, roleName, incomingSummary ? 'summary' : 'dialogue', existingRow);
        pageOutRows.push(mergedRow);

        if (summariesAfterAnchor.has(finalId)) {
          placedAnchors.add(finalId);
          summariesAfterAnchor.get(finalId).forEach(sRow => pageOutRows.push(sRow));
        }
      });

      // アンカーにしていた台詞行がB-MANGA側で削除・別ページ移動されていた場合も、未送信プロット行はこのページ末尾へ保持する。
      summariesAfterAnchor.forEach((list, anchorId) => {
        if (!placedAnchors.has(anchorId)) {
          list.forEach(sRow => trailingUnsentSummaries.push(sRow));
        }
      });
      trailingUnsentSummaries.forEach(r => pageOutRows.push(r));

      // 先頭ページが空で2ページ以上ある場合、直後の改ページ行が index===0 になってページ数が減るのを防ぐため空行を1件置く。
      if (outPageIdx === 0 && pageOutRows.length === 0 && payload.pages.length > 1) {
        pageOutRows.push(_applyRowRoleFields(doc, { id: allocRowId('bmanga-blank'), text: '' }, '', 'dialogue', null));
      }

      pageOutRows.forEach(r => nextRows.push(r));
      pageBindings.push({ pageIndex: outPageIdx, sentRowIds: pageSentRowIds });
    });

    if (nextRows.length === 0) {
      nextRows.push(_applyRowRoleFields(doc, { id: allocRowId('bmanga-blank'), text: '' }, '', 'dialogue', null));
    }
    doc.rows = nextRows;
    if (globalThis.GBScriptNoteRoleModel?.syncRoleNames && Array.isArray(doc.scenarioTypes)) {
      globalThis.GBScriptNoteRoleModel.syncRoleNames(doc);
    }
    return { assignedRowIds, pageBindings };
  }

  const _cachedSettings = {
    loaded: false,
    target: DEFAULT_TARGET,
    port: DEFAULT_PORT,
    token: '',
    receiveEnabled: false,
    receivePort: 49211,
  };
  let _receiverPollTimer = null;
  let _receiverPollingInFlight = false;

  function _applyLoadedSettings(data) {
    if (!data || typeof data !== 'object') return;
    if (data.target === 'desktop' || data.target === 'blender') _cachedSettings.target = data.target;
    const p = Number(data.port);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) _cachedSettings.port = p;
    if (typeof data.token === 'string') _cachedSettings.token = data.token;
    if (typeof data.receiveEnabled === 'boolean') _cachedSettings.receiveEnabled = data.receiveEnabled;
    const rp = Number(data.receivePort);
    if (Number.isInteger(rp) && rp >= 1024 && rp <= 65535) _cachedSettings.receivePort = rp;
    _cachedSettings.loaded = true;
    _syncReceiverPollLoop();
  }

  function applyIncomingToActiveEditor(payload) {
    const editor = _activeEditor();
    if (!editor?.doc) {
      return { ok: false, statusCode: 409, status: 'no-active-scenario', message: 'Meldex側でシナリオが開かれていません。' };
    }
    if (editor._readOnly) {
      return { ok: false, statusCode: 409, status: 'read-only', message: 'Meldex側のシナリオが読み取り専用（ロック中）のため更新できません。' };
    }
    editor._syncAllFromDom?.();
    editor._endTextInputUndo?.();
    const workingDoc = JSON.parse(JSON.stringify(editor.doc));
    const merged = applyIncomingBMangaScenario(workingDoc, payload);
    if (globalThis.GBScriptNoteRoleModel?.prepareForSave && Array.isArray(workingDoc.scenarioTypes)) {
      globalThis.GBScriptNoteRoleModel.prepareForSave(workingDoc);
    }
    if (typeof editor._pushUndo === 'function') editor._pushUndo('B-MANGAからの受信');
    editor.doc.rows = workingDoc.rows;
    if (Array.isArray(workingDoc.scenarioTypes)) editor.doc.scenarioTypes = workingDoc.scenarioTypes;
    if (Array.isArray(workingDoc.characters)) editor.doc.characters = workingDoc.characters;
    editor._cellEditMode = false;
    editor._clearActiveCell?.();
    editor._render?.();
    editor._markDirty?.({ skipUndo: true });
    const documentId = _documentId(editor);
    const totalRows = payload.pages.reduce((sum, p) => sum + (Array.isArray(p?.rows) ? p.rows.length : 0), 0);
    showStatus?.(`B-MANGAから${payload.pages.length}ページ（本文${totalRows}件）を受信して反映しました（Ctrl+Zで元に戻せます）`);
    return {
      ok: true,
      documentId,
      assignedRowIds: merged.assignedRowIds,
      pageBindings: merged.pageBindings,
    };
  }

  async function _pollReceiverOnce() {
    if (_receiverPollingInFlight || !isAvailable() || !_cachedSettings.receiveEnabled) return;
    _receiverPollingInFlight = true;
    try {
      const resp = await fetch('/api/bmanga/receiver/pending');
      if (!resp?.ok) return;
      const data = await resp.json().catch(() => null);
      const delivery = data?.delivery;
      if (!delivery?.deliveryId || !delivery?.payload) return;
      let ackBody;
      try {
        const applied = applyIncomingToActiveEditor(delivery.payload);
        ackBody = { deliveryId: delivery.deliveryId, ...applied };
      } catch (err) {
        ackBody = {
          deliveryId: delivery.deliveryId,
          ok: false,
          statusCode: 400,
          status: 'apply-failed',
          message: err?.message || String(err),
        };
      }
      await fetch('/api/bmanga/receiver/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ackBody),
      }).catch(() => {});
    } catch {
      // 停止中や一時通信エラーは無視する。
    } finally {
      _receiverPollingInFlight = false;
    }
  }

  function _syncReceiverPollLoop() {
    if (_receiverPollTimer) {
      clearTimeout(_receiverPollTimer);
      _receiverPollTimer = null;
    }
    if (!isAvailable() || !_cachedSettings.receiveEnabled) return;
    const tick = async () => {
      _receiverPollTimer = null;
      await _pollReceiverOnce();
      if (isAvailable() && _cachedSettings.receiveEnabled) {
        _receiverPollTimer = setTimeout(tick, 700);
      }
    };
    _receiverPollTimer = setTimeout(tick, 700);
  }

  if (typeof window !== 'undefined' && isAvailable() && typeof fetch === 'function') {
    let initialSettingsRequested = false;
    const loadInitialSettings = () => {
      if (initialSettingsRequested || !isAvailable()) return;
      initialSettingsRequested = true;
      fetch('/api/bmanga/settings')
        .then(r => (r && r.ok ? r.json() : null))
        .then(data => { if (data) _applyLoadedSettings(data); })
        .catch(() => {});
    };
    if (document.documentElement?.dataset?.standaloneNative === '1') {
      // デスクトップの軽量外殻は、開いただけでは裏方の処理を起こさない。
      // B-MANGA連携の設定（受信の待ち受けを含む）は最初の操作で読む。
      ['pointerdown', 'keydown'].forEach(type => document.addEventListener(type, loadInitialSettings,
        { capture: true, once: true }));
    } else {
      setTimeout(loadInitialSettings, 50);
    }
  }

  function _activeEditor() {
    if (typeof _sn2GetActiveEditor === 'function') return _sn2GetActiveEditor();
    return window.getActiveScriptNoteComponent?.()?._editor || null;
  }

  function _documentId(editor) {
    return String(editor?._path || editor?.doc?.source?.documentId || window.state?.currentPagePath || '');
  }

  // クリスタ送信（_sn2RowsForClipStudio）と同じ方法で選択行を取得し、id配列を返す。
  // 「選択範囲」に意味のある部分選択（1行以上、全行未満）がなければ null を返す。
  function _selectedRowIds(editor) {
    const rows = Array.isArray(editor?.doc?.rows) ? editor.doc.rows : [];
    let selectedIds = null;
    if (typeof editor?._getVisibleSelectedIds === 'function') {
      selectedIds = editor._getVisibleSelectedIds();
    } else if (editor?._rowSelection instanceof Set) {
      selectedIds = editor._rowSelection;
    }
    if (!selectedIds?.size) return null;
    const ids = rows.filter(row => selectedIds.has(row.id)).map(row => row.id);
    if (!ids.length || ids.length >= rows.length) return null;
    return ids;
  }

  function _field(label, input) {
    const wrap = document.createElement('label');
    wrap.className = 'field gb-field sn2-bmanga-field';
    const text = document.createElement('span');
    text.className = 'gb-label';
    text.textContent = label;
    if (input.tagName === 'SELECT' || input.tagName === 'INPUT') {
      input.classList.add(input.tagName === 'SELECT' ? 'gb-select' : 'gb-input');
    }
    wrap.append(text, input);
    return wrap;
  }

  function _checkboxField(e2eId, text) {
    const field = document.createElement('div');
    field.className = 'field';
    const label = document.createElement('label');
    label.className = 'sn2-sep-choice';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.e2eId = e2eId;
    const span = document.createElement('span');
    span.textContent = text;
    label.append(input, span);
    field.appendChild(label);
    return { field, input };
  }

  // submit(request) は送信を行い、成功時の結果を返す。失敗した時はダイアログを閉じずに、
  // 原因と受信の始め方をダイアログ内に表示して、トークンやポートを直してそのまま再送できるようにする。
  function _openDialog(doc, documentId, selectedRowIds, submit) {
    return new Promise(resolve => {
      const owner = document.activeElement;
      const body = document.createElement('div');
      body.className = 'sn2-bmanga-send-body';

      const totalCount = Array.isArray(doc?.rows) ? doc.rows.length : 0;
      const hasSelection = Array.isArray(selectedRowIds) && selectedRowIds.length > 0;
      const selectedCount = hasSelection ? selectedRowIds.length : 0;

      const rangeField = document.createElement('div');
      rangeField.className = 'field';
      const rangeLabel = document.createElement('label');
      rangeLabel.textContent = '送信範囲';
      const rangeRow = document.createElement('div');
      rangeRow.className = 'sn2-sep-range-row';

      const allChoice = document.createElement('label');
      allChoice.className = 'sn2-sep-choice';
      const allRadio = document.createElement('input');
      allRadio.type = 'radio'; allRadio.name = 'bmanga-send-range'; allRadio.value = 'all';
      allRadio.dataset.e2eId = 'bmanga-send-range-all';
      allRadio.checked = !hasSelection;
      const allLabelText = document.createElement('span');
      allLabelText.textContent = `全行（${totalCount}行）`;
      allChoice.append(allRadio, allLabelText);
      rangeRow.appendChild(allChoice);

      let selectedRadio = null;
      if (hasSelection) {
        const selectedChoice = document.createElement('label');
        selectedChoice.className = 'sn2-sep-choice';
        selectedRadio = document.createElement('input');
        selectedRadio.type = 'radio'; selectedRadio.name = 'bmanga-send-range'; selectedRadio.value = 'selected';
        selectedRadio.dataset.e2eId = 'bmanga-send-range-selected';
        selectedRadio.checked = true;
        const selectedLabelText = document.createElement('span');
        selectedLabelText.textContent = `選択範囲（${selectedCount}行）`;
        selectedChoice.append(selectedRadio, selectedLabelText);
        rangeRow.appendChild(selectedChoice);
      }
      rangeField.append(rangeLabel, rangeRow);

      const affix = _checkboxField('bmanga-send-include-affix', 'テキストの前後設定（「」（）等）を含める');
      const summaryField = _checkboxField('bmanga-send-include-summary', 'プロット行も出力する');
      const breakTextField = _checkboxField('bmanga-send-include-break-text', '区切り行のテキストも出力する');
      const skipBlankField = _checkboxField('bmanga-send-skip-blank', '空白行を出力しない');

      const countSummary = document.createElement('p');

      const currentOptions = () => ({
        selectedRowIds: (selectedRadio?.checked) ? selectedRowIds : null,
        includeAffix: affix.input.checked,
        includeSummary: summaryField.input.checked,
        includeBreakText: breakTextField.input.checked,
        skipBlank: skipBlankField.input.checked,
      });
      const refreshSummary = () => {
        let payload;
        try { payload = buildPayload(doc, documentId, currentOptions()); }
        catch { countSummary.textContent = ''; return; }
        const rowCount = payload.pages.reduce((total, page) => total + page.rows.length, 0);
        countSummary.textContent = `${payload.pages.length}ページ、本文${rowCount}件を送信します。`;
      };
      [allRadio, selectedRadio, affix.input, summaryField.input, breakTextField.input, skipBlankField.input]
        .filter(Boolean)
        .forEach(input => input.addEventListener('change', refreshSummary));
      refreshSummary();

      const initialTargetId = TARGETS[_cachedSettings.target] ? _cachedSettings.target : DEFAULT_TARGET;
      const targetSelect = document.createElement('select');
      targetSelect.dataset.e2eId = 'bmanga-send-target';
      Object.values(TARGETS).forEach(item => {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = item.label;
        targetSelect.appendChild(option);
      });
      targetSelect.value = initialTargetId;
      const targetField = _field('送信先', targetSelect);
      // 受信の始め方は送信先ごとに違う。長い案内は基本UIに載せず、ラベル横のヘルプへ集約する。
      const targetLabel = targetField.querySelector('.gb-label');
      if (typeof fieldHelp === 'function') {
        targetLabel.insertAdjacentHTML('beforeend', ' ' + fieldHelp(TARGETS[initialTargetId].guidance, { e2eId: 'bmanga-send-target-help' }));
      }
      const port = document.createElement('input');
      port.type = 'number'; port.min = '1024'; port.max = '65535';
      port.value = String(_cachedSettings.port || TARGETS[initialTargetId].port);
      port.dataset.e2eId = 'bmanga-send-port';
      const selectedTarget = () => TARGETS[targetSelect.value] || TARGETS[DEFAULT_TARGET];
      targetSelect.addEventListener('change', () => {
        const target = selectedTarget();
        port.value = String(target.port);
        const help = targetLabel.querySelector('[data-e2e-id="bmanga-send-target-help"]');
        if (help) {
          help.dataset.gbTooltip = target.guidance;
          help.setAttribute('aria-label', target.guidance);
        }
      });
      const token = document.createElement('input');
      token.type = 'password'; token.autocomplete = 'off'; token.spellcheck = false;
      token.className = 'gb-input';
      token.placeholder = 'B-MANGAに表示された接続トークン'; token.dataset.e2eId = 'bmanga-send-token';
      if (_cachedSettings.token) token.value = _cachedSettings.token;

      const tokenFieldWrap = document.createElement('div');
      tokenFieldWrap.className = 'field gb-field sn2-bmanga-field';
      const tokenTitle = document.createElement('label');
      tokenTitle.className = 'gb-label';
      tokenTitle.textContent = '接続トークン（一度設定すると次回以降も保持されます）';
      const tokenRow = document.createElement('div');
      tokenRow.className = 'sn2-bmanga-token-row';
      const showTokenBtn = document.createElement('button');
      showTokenBtn.type = 'button';
      showTokenBtn.className = 'gb-btn gb-btn-sm';
      showTokenBtn.textContent = '表示';
      showTokenBtn.dataset.e2eId = 'bmanga-send-token-show';
      showTokenBtn.addEventListener('click', () => {
        const nextVisible = token.type === 'password';
        token.type = nextVisible ? 'text' : 'password';
        showTokenBtn.textContent = nextVisible ? '隠す' : '表示';
      });
      const copyTokenBtn = document.createElement('button');
      copyTokenBtn.type = 'button';
      copyTokenBtn.className = 'gb-btn gb-btn-sm';
      copyTokenBtn.textContent = 'コピー';
      copyTokenBtn.dataset.e2eId = 'bmanga-send-token-copy';
      copyTokenBtn.addEventListener('click', () => {
        if (token.value) navigator.clipboard?.writeText?.(token.value).catch(() => {});
      });
      tokenRow.append(token, showTokenBtn, copyTokenBtn);
      tokenFieldWrap.append(tokenTitle, tokenRow);

      const receiveField = _checkboxField('bmanga-receive-enabled', `B-MANGAからの送信も受け取る（受信ポート: ${_cachedSettings.receivePort || 49211}）`);
      receiveField.input.dataset.e2eId = 'bmanga-receive-enabled';
      receiveField.input.checked = !!_cachedSettings.receiveEnabled;
      receiveField.input.addEventListener('change', async () => {
        try {
          const resp = await fetch('/api/bmanga/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              receiveEnabled: receiveField.input.checked,
              receivePort: _cachedSettings.receivePort || 49211,
              token: token.value || _cachedSettings.token || '',
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) throw new Error(data.detail || data.error || 'B-MANGA受信設定を更新できませんでした');
          _applyLoadedSettings(data);
          if (data.token && !token.value) token.value = data.token;
        } catch (err) {
          receiveField.input.checked = !receiveField.input.checked;
          errorBox.setMessage(err?.message || String(err));
          errorBox.scrollIntoView?.({ block: 'nearest' });
        }
      });

      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'キャンセル';
      cancel.className = 'gb-btn gb-btn-sm cancel-btn';
      const send = document.createElement('button'); send.type = 'button'; send.textContent = '送信';
      send.className = 'gb-btn gb-btn-sm gb-btn-primary primary ok-btn';
      send.dataset.e2eId = 'bmanga-send-confirm';
      const errorBox = window.GBUI.createInlineError({ message: '' });
      errorBox.dataset.e2eId = 'bmanga-send-error';
      body.append(
        rangeField,
        affix.field,
        summaryField.field,
        breakTextField.field,
        skipBlankField.field,
        countSummary,
        targetField,
        _field('ポート番号', port),
        tokenFieldWrap,
        receiveField.field,
        errorBox,
      );
      let pendingResult = null;
      let settled = false;
      let submitting = false;
      const modalApi = window.GBUI.createModal({
        id: 'scriptnote-bmanga-send', title: 'B-MANGAへ送信', body, footer: [cancel, send],
        variant: 'standard', geometryKey: 'scriptnote-bmanga-send', minWidth: '0',
        initialFocus: _cachedSettings.token ? '[data-e2e-id="bmanga-send-confirm"]' : '[data-e2e-id="bmanga-send-token"]',
        returnFocus: owner,
        closeLabel: 'B-MANGAへ送信を閉じる', closeOnEsc: true, closeOnOverlay: true,
        onClose: () => {
          token.value = '';
          if (settled) return;
          settled = true;
          resolve(pendingResult);
        },
      });
      modalApi.overlay.dataset.sn2Dialog = 'bmanga-send';
      modalApi.overlay.dataset.e2eId = 'scriptnote-bmanga-send-overlay';
      modalApi.modal.dataset.e2eId = 'scriptnote-bmanga-send-dialog';
      modalApi.modal.classList.add('sn2-bmanga-send-modal');
      globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(modalApi.modal);
      cancel.addEventListener('click', () => modalApi.close('cancel'));
      const fail = (message, focusTarget) => {
        errorBox.setMessage(message);
        showStatus?.(message, true);
        if (focusTarget) {
          try { focusTarget.focus({ preventScroll: true }); } catch { focusTarget.focus(); }
        }
        errorBox.scrollIntoView?.({ block: 'nearest' });
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => errorBox.scrollIntoView?.({ block: 'nearest' }));
        }
      };
      send.addEventListener('click', async () => {
        if (submitting) return;
        submitting = true;
        errorBox.setMessage('');
        let payload;
        const options = currentOptions();
        try { payload = buildPayload(doc, documentId, options); }
        catch (error) {
          submitting = false;
          fail(error.message || String(error));
          return;
        }
        const portNumber = Number(port.value);
        if (!Number.isInteger(portNumber) || portNumber < 1024 || portNumber > 65535) {
          submitting = false;
          fail('ポート番号は1024～65535で指定してください', port);
          return;
        }
        if (!token.value) {
          submitting = false;
          fail(`接続トークンを入力してください。${selectedTarget().guidance}`, token);
          return;
        }
        const request = { target: selectedTarget().id, port: portNumber, token: token.value, payload, options };
        if (typeof submit !== 'function') {
          pendingResult = request;
          modalApi.close('submit');
          return;
        }
        send.disabled = true;
        send.textContent = '送信中...';
        try {
          pendingResult = await submit(request);
          _cachedSettings.target = request.target;
          _cachedSettings.port = request.port;
          _cachedSettings.token = request.token;
          if (!settled) modalApi.close('submit');
        } catch (error) {
          if (!settled) fail(error?.message || `${selectedTarget().shortLabel}への送信に失敗しました`);
        } finally {
          submitting = false;
          send.disabled = false;
          send.textContent = '送信';
        }
      });
      modalApi.open();
    });
  }

  async function sendActiveScenario() {
    if (!isAvailable() || _bmangaSendPending) return;
    _bmangaSendPending = true;
    const editor = _activeEditor();
    try {
      if (!editor?.doc) {
        showStatus?.('シナリオが開かれていません', true);
        return;
      }
      editor._syncAllFromDom?.();
      const documentId = _documentId(editor);
      try { buildPayload(editor.doc, documentId, {}); }
      catch (error) {
        showStatus?.(error.message || String(error), true);
        return;
      }
      const selectedRowIds = _selectedRowIds(editor);
      const submit = async (request) => {
        const target = TARGETS[request.target] || TARGETS[DEFAULT_TARGET];
        // ブラウザから直接は送らず、Meldexのローカル中継（127.0.0.1 宛てだけに送る）を通す。
        // 中継が先に GET /api/capabilities で v1 / v2 の対応を確かめる。接続・認証に失敗したら送信しない。
        const relayBody = { target: target.id, port: request.port, token: request.token };
        const capabilityResponse = await fetch('/api/bmanga/scenario/capabilities', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(relayBody),
        });
        const capabilities = await capabilityResponse.json().catch(() => ({}));
        if (!capabilityResponse.ok) {
          throw new Error(capabilities.detail || capabilities.error || `${target.shortLabel}の連携機能を確認できませんでした。${target.guidance}`);
        }
        const sendVersion = _supportsV2(capabilities) ? VERSION_V2 : VERSION;
        const payload = buildPayload(editor.doc, documentId, {
          ...(request.options || {}),
          contractVersion: sendVersion,
          sharedLinkEntries: _sharedLinkEntries(),
          includeTextPresentation: capabilities?.features?.presentationText === true,
        });
        const response = await fetch('/api/bmanga/scenario/send', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...relayBody, payload }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.detail || data.error || `${target.shortLabel}への送信に失敗しました`);
        return { target, sendVersion, payload, data };
      };
      const result = await _openDialog(editor.doc, documentId, selectedRowIds, submit);
      if (!result) return;
      const compatibilityNotice = result.sendVersion === VERSION
        ? '。受信側が旧形式のため、本文・ルビの表示設定は送信されません'
        : '';
      showStatus?.(`${result.target.shortLabel}へ${result.payload.pages.length}ページを送信しました${compatibilityNotice}`);
      return result.data;
    } catch (error) {
      showStatus?.(error.message || 'B-MANGAへの送信に失敗しました', true);
    } finally {
      _bmangaSendPending = false;
    }
  }

  window.MeldexBManga = {
    isAvailable,
    resolveVisibleBody,
    resolveRubySpans,
    normalizeRubyPresentation,
    documentTextPresentation,
    rowTextPresentation,
    encodeBodyAndManualRubies,
    applyIncomingBMangaScenario,
    applyIncomingToActiveEditor,
    targets: TARGETS,
    defaultTarget: DEFAULT_TARGET,
    supportsV2: _supportsV2,
    buildPayload,
    sendActiveScenario,
  };

  // 単独アプリの起動層はこの部品を後から読む。読み込み前に描いたツールバーには
  // 送信ボタンが無いので、本体と同じ位置（列の追加ボタンの後ろ）へ足す。
  function _addLateToolbarButton() {
    if (!isAvailable()) return;
    document.querySelectorAll('#se-toolbar').forEach((toolbar) => {
      if (toolbar.querySelector('[data-sn-action="sendBmanga"]')) return;
      const anchor = toolbar.querySelector('[data-sn-action="addColumn"]');
      if (!anchor) return;
      anchor.insertAdjacentHTML('afterend', '<div class="sep"></div><button type="button" class="tb-text-btn" data-sn-action="sendBmanga" data-e2e-id="scriptnote-toolbar-bmanga-send" title="B-MANGAへ送信..." aria-label="B-MANGAへ送信..."><span class="ico ico-upload"></span>B-MANGAへ送信</button>');
      if (typeof replaceIcons === 'function') replaceIcons(toolbar);
    });
  }
  if (document.documentElement?.dataset?.standaloneNative === '1' && document.readyState !== 'loading') {
    _addLateToolbarButton();
  }
})();
