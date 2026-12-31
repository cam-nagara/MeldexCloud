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
  function applyIncomingBMangaScenario(doc, payload, paint = false) {
    if (!doc || typeof doc !== 'object') throw new Error('反映先のシナリオが開かれていません');
    if (!payload || payload.contract !== 'bmanga-meldex-scenario' || payload.version !== 1 || !Array.isArray(payload.pages)) {
      throw new Error('B-MANGAからの送信データ形式が正しくありません');
    }

    if (paint && payload.selection) {
      const selected = new Set(payload.selection);
      const original = doc.rows;
      doc.rows = original.filter(row => selected.has(String(row.id)));
      const result = applyIncomingBMangaScenario(doc, {...payload,selection:null}, true);
      const changed = doc.rows;
      for (const row of changed) if (row.paintEmptyPage) row.meldPaint = payload.emptyTarget;
      let index = 0, remaining = selected.size;
      doc.rows = original.flatMap(row => {
        if (!selected.has(String(row.id))) return [row];
        if (!--remaining) return changed.slice(index);
        return index < changed.length ? [changed[index++]] : [];
      });
      if (new Set(doc.rows.map(r => String(r.id))).size !== doc.rows.length) throw new Error('行IDの重複を検出しました');
      return result;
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
        if (!roleName && existingRow && !paint) {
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
        if (paint && payload.sync?.cast && inRow.character_id !== undefined) {
          const cast = paintCast(doc, inRow);
          const model = globalThis.GBScriptNoteRoleModel;
          model.assignRowCharacter(doc, mergedRow, cast.character_id ? {kind:'character',id:cast.character_id} : null);
          model.assignRowType(doc, mergedRow, cast.dialogue_type_id ? {kind:'type',id:cast.dialogue_type_id} : null);
        } else if (paint && (payload.sync?.castCatalogRevision || payload.sync?.castCatalog)) {
          // 一覧だけを共有する相手や旧版に切り替わっても、話者名からIDを作らない。
          // 既存行の参照は保持し、新規行の話者名は meldPaint.speaker_name にだけ残す。
          if (!existingRow) {
            const model = globalThis.GBScriptNoteRoleModel;
            model.assignRowCharacter(doc, mergedRow, null);
            model.assignRowType(doc, mergedRow, null);
          }
        } else {
          _applyRowRoleFields(doc, mergedRow, roleName, incomingSummary ? 'summary' : 'dialogue', existingRow);
        }
        if (paint && inRow.meldPaint) mergedRow.meldPaint = inRow.meldPaint;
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
    if (paint && (payload.sync || payload.paintFile)) {
      for (const row of nextRows) {
        if (!row.meldPaint && !row.role && !row.character && !row.text && !rowById.has(row.id))
          row.paintEmptyPage = true;
      }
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

  function applyIncomingToActiveEditor(payload, paint = false) {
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
    const merged = applyIncomingBMangaScenario(workingDoc, payload, paint);
    if (globalThis.GBScriptNoteRoleModel?.prepareForSave && Array.isArray(workingDoc.scenarioTypes)) {
      globalThis.GBScriptNoteRoleModel.prepareForSave(workingDoc);
    }
    if (typeof editor._pushUndo === 'function') editor._pushUndo(paint ? 'Meld Paintからの反映' : 'B-MANGAからの受信');
    editor.doc.rows = workingDoc.rows;
    if (paint && payload.paintFile?.pages.some(p => p.fixed)) editor.doc.source = {...editor.doc.source, meldPaintFile:payload.paintFile};
    if (paint && payload.sync) editor.doc.source = {...editor.doc.source, meldPaintSync:payload.sync};
    if (Array.isArray(workingDoc.scenarioTypes)) editor.doc.scenarioTypes = workingDoc.scenarioTypes;
    if (Array.isArray(workingDoc.characters)) editor.doc.characters = workingDoc.characters;
    editor._cellEditMode = false;
    editor._clearActiveCell?.();
    editor._render?.();
    editor._markDirty?.({ skipUndo: true });
    const documentId = _documentId(editor);
    const totalRows = payload.pages.reduce((sum, p) => sum + (Array.isArray(p?.rows) ? p.rows.length : 0), 0);
    showStatus?.(`${paint ? 'Meld Paint' : 'B-MANGA'}から${payload.pages.length}ページ（本文${totalRows}件）を受信して反映しました（Ctrl+Zで元に戻せます）`);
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

  // Meld Paint には保存先パスを渡さず、作品とシナリオをワークスペース内で識別する。
  async function _paintBinding(editor) {
    const id = _documentId(editor);
    if (!id) throw new Error('先にシナリオを保存してください');
    const ws = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    const root = ws.workspaceId || ws.id || ws.vaultNamespace || ws.path
      || (typeof state !== 'undefined' && state?.vaultPath) || id.replace(/[^/\\]*$/, '');
    const digest = async text => {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
    };
    const workspace_id = String(ws.workspaceId || ws.id || window.MeldPaintExchange?.scope?.() || await digest(String(root || 'standalone')));
    const sourceDocumentId = await digest(id.replace(/\\/g, '/'));
    const work_id = String(editor.doc?.source?.meldPaintSync?.work_id || editor.doc?.source?.meldPaintFile?.work_id || editor.doc?.source?.work_id || editor.doc?.work_id || sourceDocumentId);
    return { workspace_id, work_id, sourceDocumentId };
  }

  // 手動 JSON は旧 v2 の欄だけを使う。連携フォルダーでは行と一覧を別々に照合する。
  const castKeys = ['character_id','character_name','dialogue_type_id','dialogue_type_name'];
  function paintCast(doc, line, fallback, base = [], currentCatalog = false) {
    const out = {};
    for (const [prefix, list] of [['character', doc.characters], ['dialogue_type', doc.scenarioTypes]]) {
      const idKey = prefix + '_id', nameKey = prefix + '_name';
      const source = idKey in line || nameKey in line ? line : fallback;
      // Only an omitted pair on a new line is unset. Validate supplied values as-is.
      const id = source === undefined ? '' : source[idKey];
      const name = source === undefined ? '' : source[nameKey];
      const field = '行「' + (line.line_uid ?? line.rowId) + '」の' + (prefix === 'character' ? 'キャラ' : 'タイプ');
      if (typeof id !== 'string' || typeof name !== 'string' || !!id !== !!name)
        throw new Error(field + 'はIDと名前を組にしてください');
      const matches = id && list.filter(item => item.id === id);
      const index = 5 + castKeys.indexOf(idKey);
      // 旧一覧との照合は改名を送るときだけ。新版を取得済みの相手から旧名が来たら拒否する。
      const unchanged = (!currentCatalog || source !== line) && base[index] === id && base[index + 1] === name;
      if (id && (matches.length !== 1 || (!unchanged && matches[0].name !== name)
          || matches[0].isBreak || matches[0].isSummary || ['break','summary'].includes(matches[0].kind)))
        throw new Error(field + 'のID・名前を解決できません。原稿は変更しません');
      out[idKey] = id;
      out[nameKey] = name;
    }
    return out;
  }

  function buildPaintScenario(doc, binding, cast = false, keepSpeaker = false) {
    const { workspace_id, work_id, sourceDocumentId } = binding;
    if (!workspace_id || !work_id || !sourceDocumentId) throw new Error('連携する作品を確認できません');
    const payload = buildPayload(doc, sourceDocumentId, { contractVersion: VERSION_V2 });
    const byId = new Map(doc.rows.map(r => [String(r.id), r]));
    if (byId.size !== doc.rows.length) throw new Error('シナリオの行IDが重複しています');
    const pageIds = new Set();
    for (const [i, page] of payload.pages.entries()) {
      page.rows = page.rows.filter(r => !byId.get(r.rowId)?.paintEmptyPage || r.body || r.type);
      const links = page.rows.map(r => byId.get(r.rowId)?.meldPaint);
      const previous = links.find(link => link?.page_uid && !pageIds.has(link.page_uid));
      page.page_uid = String(previous?.page_uid || 'page_' + (i + 1));
      while (pageIds.has(page.page_uid)) page.page_uid += '_new';
      pageIds.add(page.page_uid);
      if (previous?.page_id) page.page_id = previous.page_id;
      for (const row of page.rows) {
        const orig = byId.get(row.rowId);
        if (!orig) throw new Error('シナリオの行IDを確認できません');
        if (keepSpeaker && typeof orig.meldPaint?.speaker_name === 'string') row.type = orig.meldPaint.speaker_name;
        if (cast) {
          // The legacy speaker is independent of the dialogue type, including on replay.
          row.type = orig.meldPaint?.speaker_name ?? orig.character;
          const id = ref => ref?.kind === 'none' ? '' : ref?.id;
          Object.assign(row, paintCast(doc, {
            rowId:row.rowId,
            character_id:id(orig.characterRef), character_name:orig.character,
            dialogue_type_id:id(orig.typeRef), dialogue_type_name:orig.type
          }));
        }
        row.panel_uid = String(orig.meldPaint?.panel_uid ?? orig.panel_uid ?? '');
        row.file_layer_id = String(orig.meldPaint?.file_layer_id ?? orig.file_layer_id ?? '');
        if (typeof orig.meldPaint?.body_utf8 === 'string' && typeof orig.meldPaint?.speaker_name === 'string') {
          row.base_body_utf8 = orig.meldPaint.body_utf8;
          row.base_speaker_name = orig.meldPaint.speaker_name;
        }
      }
    }
    return { ...payload, protocol_version: 2, workspace_id, work_id, sourceDocumentId };
  }

  // 受信は既存のロール・ルビ・Undoの経路に渡す。別作品への誤反映と同じ行の同時編集は
  // 原稿を変更する前に止め、送信後に追加した行や未送信のプロットを残す。
  function paintFileRow(row) {
    return [row.body,row.type,row.rubies.map(r => [r.start,r.length,r.rubyText]),
      row.meldPaint?.panel_uid ?? row.panel_uid, row.meldPaint?.file_layer_id ?? row.file_layer_id];
  }

  function paintReply(doc, binding, source) {
    if (!source || source.protocol_version !== 2 || !Array.isArray(source.pages) || !source.pages.length
        || ['workspace_id', 'work_id', 'sourceDocumentId'].some(k => !binding[k] || source[k] !== binding[k])) {
      throw new Error('開いている作品とシナリオに対応するMeld Paintのファイルを選んでください');
    }
    const current = buildPaintScenario(doc, binding);
    const currentRows = new Map(current.pages.flatMap(page => page.rows.map(r => [r.rowId, r])));
    const currentPages = new Map(current.pages.map((p, i) => [p.page_uid, i]));
    const seen = new Set(), pageIds = new Set();
    const paintFile = JSON.parse(JSON.stringify(doc.source?.meldPaintFile || {...binding, pages:[], deleted:[]}));
    if (Object.keys(binding).some(k => paintFile[k] !== binding[k])) throw new Error('シナリオの連携先が変わりました');
    const deleted = source.deleted_line_uids ?? [];
    if (!Array.isArray(deleted) || deleted.length !== new Set(deleted).size) throw new Error('削除対象を確認してください');
    for (const id of deleted) {
      const prior = paintFile.pages.find(p => p.ids.includes(id));
      if (!prior && paintFile.deleted.includes(id) && !currentRows.has(id)) continue;
      if (!prior || !source.pages.some(p => p?.page_uid === prior.uid && (!prior.fixed || p.page_id === prior.fixed)))
        throw new Error('削除するセリフの送り元が異なります');
      const row = currentRows.get(id);
      if (row && JSON.stringify(paintFileRow(row)) !== JSON.stringify(prior.base[id]))
        throw new Error('削除されたセリフがMeldexで変更されています');
      prior.ids = prior.ids.filter(value => value !== id);
      delete prior.base[id];
      paintFile.deleted.push(id);
    }
    const pages = source.pages.map(page => {
      const uid = page?.page_uid;
      if (typeof uid !== 'string' || !uid || pageIds.has(uid) || !Array.isArray(page.lines))
        throw new Error('ページの識別情報が正しくありません');
      pageIds.add(uid);
      let prior = paintFile.pages.find(p => p.uid === uid || (p.fixed && p.fixed === page.page_id));
      if (prior?.fixed && prior.fixed !== page.page_id) throw new Error('固定ページIDが一致しません');
      const index = currentPages.get(prior?.uid || uid) ??
        (prior?.fixed && current.pages.length === 1 && paintFile.pages.length === 1 ? 0 : undefined);
      if (page.page_id && (!/^[\w-]{1,128}$/.test(page.page_id) || index == null))
        throw new Error('最初にPaintのページとシナリオを紐付けてください');
      if (!prior) {
        prior = {uid, fixed:page.page_id || '', ids:[], base:{}};
        paintFile.pages.push(prior);
      }
      prior.uid = uid;
      const rows = page.lines.map(line => {
        const rowId = line?.line_uid;
        if (typeof rowId !== 'string' || !rowId.trim() || rowId !== rowId.trim() || seen.has(rowId)
            || typeof line.body_utf8 !== 'string' || typeof line.speaker_name !== 'string'
            || typeof (line.file_layer_id ?? '') !== 'string' || typeof (line.panel_uid ?? '') !== 'string'
            || !Array.isArray(line.rubies)) throw new Error('セリフの識別情報または本文が正しくありません');
        if (deleted.includes(rowId) || paintFile.deleted.includes(rowId) || ['__proto__','constructor','prototype'].includes(rowId))
          throw new Error('削除対象と更新対象が重複しています');
        seen.add(rowId);
        const old = currentRows.get(rowId);
        if (prior.fixed && old && !current.pages[index]?.rows.some(r => r.rowId === rowId))
          throw new Error('別ページのセリフが含まれています');
        if (!prior.ids.includes(rowId)) prior.ids.push(rowId);
        const meldPaint = { page_uid: uid, page_id:page.page_id || '', panel_uid: line.panel_uid || '', file_layer_id: line.file_layer_id || '',
          body_utf8: line.body_utf8, speaker_name: line.speaker_name };
        if (old && (old.body !== line.body_utf8 || old.type !== line.speaker_name)
            && (old.body !== line.base_body_utf8 || old.type !== line.base_speaker_name)
            && (old.body !== old.base_body_utf8 || old.type !== old.base_speaker_name)) {
          if ((line.body_utf8 === line.base_body_utf8 && line.speaker_name === line.base_speaker_name)
              || (line.body_utf8 === old.base_body_utf8 && line.speaker_name === old.base_speaker_name)) return { ...old, meldPaint };
          throw new Error('同じセリフが両方で編集されています。内容を確認してください');
        }
        if (!old && line.base_body_utf8 != null) throw new Error('送信後に削除したセリフが含まれています');
        const length = _visibleLength(line.body_utf8);
        const rubies = line.rubies.map(r => {
          if (!Number.isInteger(r.offset) || !Number.isInteger(r.length) || r.offset < 0 || r.length < 1 ||
              r.offset + r.length > length || typeof r.reading !== 'string' || !r.reading) throw new Error('ルビの位置が正しくありません');
          return { start: r.offset, length: r.length, rubyText: r.reading, style: r.kind, origin: r.origin || (r.manual === false ? 'local-auto-dictionary' : 'manual') };
        });
        const received = { rowId, type: line.speaker_name, body: line.body_utf8, rubies, meldPaint };
        if (old && prior.fixed && prior.base[rowId]) {
          const base = JSON.stringify(prior.base[rowId]), local = JSON.stringify(paintFileRow(old));
          const remote = JSON.stringify(paintFileRow(received));
          if (local !== base && remote !== local) {
            if (remote !== base) throw new Error('セリフ、ルビまたは担当原稿が両方で変更されています');
            return {...old, meldPaint:{...meldPaint, panel_uid:old.panel_uid, file_layer_id:old.file_layer_id}, localOnly:true};
          }
        }
        return received;
      });
      for (const row of rows) {
        const incoming = row.meldPaint;
        if (!row.localOnly && row.body === incoming.body_utf8 && row.type === incoming.speaker_name)
          prior.base[row.rowId] = paintFileRow(row);
      }
      return { sourcePageIndex: index, rows };
    });
    const targets = new Map(pages.map(p => [p.sourcePageIndex, p]));
    for (const [index, page] of current.pages.entries()) {
      let target = targets.get(index);
      if (!target) {
        target = { sourcePageIndex: index, rows: [] };
        pages.push(target);
      }
      for (const row of page.rows) if (!seen.has(row.rowId) && !deleted.includes(row.rowId)) target.rows.push(row);
    }
    pages.sort((a,b) => (a.sourcePageIndex ?? Infinity) - (b.sourcePageIndex ?? Infinity));
    return { contract: 'bmanga-meldex-scenario', version: 1, pages, paintFile };
  }

  // 同期はPaintの全件スナップショット限定。旧JSONは部分出力なので欠落を削除と解釈しない。
  // 実原稿は固定IDごとに基準を保持する。未選択の行は再変換しない。
  // 一覧は作品の同期版やページ別の行履歴とは独立した、シナリオ文書のマスター。
  // ID順で比べ、並べ替えや表示色の変更だけでは版を進めない。
  function paintCastCatalog(doc, previous) {
    const fail = () => { throw new Error('シナリオのキャラ・タイプ一覧と初期タイプを確認してください'); };
    const encoder = new TextEncoder();
    const valid = value => typeof value === 'string' && value.trim() && !value.includes('\0')
      && !/[\uD800-\uDFFF]/u.test(value) && encoder.encode(value).length <= 4096;
    const retired = new Set(doc.retiredRoleIds || []);
    const collect = (list, types) => {
      if (!Array.isArray(list)) fail();
      const found = new Map(), ids = new Set();
      for (const item of list) {
        if (!item || !valid(item.id) || !valid(item.name) || retired.has(item.id) || ids.has(item.id)) fail();
        ids.add(item.id);
        if (item.isBreak || item.isSummary || ['break','summary'].includes(item.kind)) continue;
        const entry = {id:item.id,name:item.name};
        if (types && item.typeId != null && item.typeId !== '') {
          if (!types.has(item.typeId)) fail();
          entry.typeId = item.typeId;
        }
        found.set(item.id, entry);
      }
      return found;
    };
    const types = collect(doc.scenarioTypes);
    const people = collect(doc.characters, types);
    const sorted = list => [...list.keys()].sort().map(id => list.get(id));
    const next = {revision:previous?.revision ?? 1, characters:sorted(people), dialogue_types:sorted(types)};
    if (previous) {
      if (!Number.isSafeInteger(previous.revision) || previous.revision < 1 ||
          !Array.isArray(previous.characters) || !Array.isArray(previous.dialogue_types)) fail();
      if (JSON.stringify(previous.characters) !== JSON.stringify(next.characters) ||
          JSON.stringify(previous.dialogue_types) !== JSON.stringify(next.dialogue_types)) next.revision++;
    }
    if (!Number.isSafeInteger(next.revision)) fail();
    return next;
  }

  function mergePaintSnapshot(doc, binding, remote) {
    const current = doc.source?.meldPaintSync;
    const local = window.MeldPaintExchange?.capabilities, peer = remote.capabilities;
    const supports = name => {
      if (![local,peer].every(list => Array.isArray(list) && list.includes(name))) return false;
      if (![local,peer].every(list => list.every(c => typeof c === 'string' && c) && new Set(list).size === list.length))
        throw new Error('キャラ・タイプの連携機能の宣言が不正です');
      return true;
    };
    const cast = supports('scenario-cast-v1');
    const catalog = supports('scenario-cast-catalog-v1');
    const previous = current?.castCatalog;
    if ((cast || catalog) && (remote.writable !== true || remote.dirty !== false || 'cast_catalog' in remote ||
        (!cast && 'base_cast_catalog_revision' in remote)))
      throw new Error('Paintの編集権限と保存状態、候補一覧の送り元を確認してください');
    const next = catalog ? paintCastCatalog(doc,previous) : previous;
    const plan = mergePaintPages(doc,binding,remote,{cast,catalog,previous,next});
    // 親原稿・子原稿・別ページに一覧の複製を保存しない。旧相手への省略も全削除ではない。
    if (next) plan.payload.sync.castCatalog = next;
    if (catalog) plan.outgoing.cast_catalog = next;
    // 別ページの最終同期版を、このページの変更とはみなさない。
    if (next && !plan.payload.sync.scopes) plan.receive = JSON.stringify(current) !== JSON.stringify(plan.payload.sync);
    return plan;
  }

  function mergePaintPages(doc, binding, remote, exchange) {
    const target = remote.scenario_scope;
    const page = remote.pages?.[0];
    const current = doc.source?.meldPaintSync;
    const fail = message => { throw new Error(message); };
    if (target && (!Array.isArray(remote.capabilities) || !remote.capabilities.includes('scenario-scope-v1')
        || target.sourceDocumentId !== binding.sourceDocumentId || target.page_id !== page?.page_id
        || !page?.page_id || typeof target.file_layer_id !== 'string'
        || !/^(?:[1-9]\d{0,9}|part-[\w-]{1,123})?$/.test(target.file_layer_id)))
      fail('同期範囲を両アプリで確認してください');
    if (!page?.page_id && !current?.scopes) return mergePaintRows(doc,binding,remote,exchange);
    if (!page?.page_id || remote.pages.length !== 1 || !Array.isArray(page.lines)
        || (current && Object.keys(binding).some(k => current[k] !== binding[k])))
      fail('固定ページIDを持つ原稿を1件ずつ選択してください');
    const layer = target?.file_layer_id || '';
    if (target && page.lines.some(r => r?.file_layer_id !== layer)) fail('同期範囲外の原稿が含まれています');
    const key = JSON.stringify([page.page_id,layer]);
    const scopes = new Map(current?.scopes || []);
    const prior = scopes.get(key) || (!layer && !current?.scopes && current?.pages?.length === 1
      && current.fixedIds?.some(pair => pair[1] === page.page_id) ? current : null);
    if (prior && remote.revision < prior.revision) fail('古い原稿です');
    const groups = [[]];
    for (const [i,row] of doc.rows.entries()) {
      const role = _getEffectiveRoleType(doc,row);
      if (row.role && (role?.isBreak || role?.kind === 'break')) {
        if (i) groups.push([]);
      } else groups.at(-1).push(row);
    }
    const known = new Set(prior?.pages[0].ids || []);
    const sent = new Set(page.lines.map(r => r.line_uid));
    const deleted = remote.deleted_line_uids ?? [];
    if (!Array.isArray(deleted) || new Set(deleted).size !== deleted.length
        || deleted.some(id => typeof id !== 'string' || !id || sent.has(id)))
      fail('更新と削除の指定が矛盾しています');
    if (target && deleted.some(id => !known.has(id) && !prior?.deleted?.includes(id)))
      fail('この原稿で確認していない削除IDです');
    for (const id of known) if (!sent.has(id) && !deleted.includes(id))
      fail('前回のセリフが削除指定なしで欠落しています。原稿を再取得してください');
    const candidates = groups.filter(group => group.some(row => row.meldPaint?.page_id === page.page_id
      || known.has(String(row.id)) || sent.has(String(row.id))));
    if (candidates.length !== 1) fail('実原稿と対応するシナリオのページを確認してください');
    const group = candidates[0];
    if (group.some(row => row.meldPaint?.page_id && row.meldPaint.page_id !== page.page_id))
      fail('別ページの行を上書きできません');
    // 明示された空文字は親原稿だけ。scope が無い旧v2のみページ全体を扱う。
    const rows = group.filter(r => !target || (r.meldPaint?.file_layer_id ?? r.file_layer_id ?? '') === layer);
    const selected = new Set(rows.map(r => String(r.id)));
    if (!rows.length || doc.rows.some(r => !selected.has(String(r.id)) && (sent.has(String(r.id)) || deleted.includes(String(r.id)))))
      fail('対象外のセリフまたは空の子原稿です');
    const copy = JSON.parse(JSON.stringify({...doc,rows,source:{...doc.source,meldPaintSync:prior}}));
    if (prior) {
      const state = copy.source.meldPaintSync;
      state.pages[0].uid = page.page_uid;
      state.fixedIds = [[page.page_uid,page.page_id]];
      state.anchors = [['first', page.page_uid]];
      for (const r of copy.rows) if (r.meldPaint) r.meldPaint.page_uid = page.page_uid;
    }
    const plan = mergePaintRows(copy,binding,remote,exchange);
    const state = plan.payload.sync;
    scopes.set(key,state);
    plan.payload.sync = {...binding,revision:remote.revision,scopes:[...scopes], ...(state.cast ? {cast:true} : {})};
    plan.payload.selection = [...selected];
    plan.payload.emptyTarget = {page_id:page.page_id,page_uid:page.page_uid,file_layer_id:layer,panel_uid:''};
    if (target) {
      if (plan.outgoing.pages.some(p => p.rows.some(r => r.file_layer_id !== layer)))
        fail('送信対象に範囲外の原稿が含まれています');
      plan.outgoing.scenario_scope = target;
    }
    return plan;
  }

  function mergePaintRows(doc, binding, remote, exchange) {
    const fail = message => { throw new Error(message || '両方で変更があります。同期を中止しました'); };
    const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
    const previous = doc.source?.meldPaintSync;
    if (remote.protocol_version !== 2 || remote.complete !== true || !remote.pages?.length
        || !Number.isSafeInteger(remote.revision) || remote.revision < 1
        || ['workspace_id','work_id','sourceDocumentId'].some(k => !binding[k] || remote[k] !== binding[k]
            || (previous && previous[k] !== binding[k])) || previous?.revision > remote.revision)
      fail('作品、シナリオまたは同期版が一致しません');
    const {cast,catalog,previous:priorList,next:nextList} = exchange;
    const base = remote.base_cast_catalog_revision;
    const stale = () => fail('キャラ・タイプの候補一覧の版が異なります。最新の原稿を再取得してください');
    if (cast && ('base_cast_catalog_revision' in remote) &&
        (!Number.isSafeInteger(base) || base < 1 || base !== priorList?.revision)) stale();
    const bootstrap = cast && (catalog || priorList) && base === undefined;
    const updating = catalog && nextList.revision !== priorList?.revision;
    const local = buildPaintScenario(doc, binding, cast, !!nextList);
    const localById = new Map(local.pages.flatMap(p => p.rows.map(r => [r.rowId,r])));
    const reserved = new Set(doc.rows.map(r => String(r.id)).filter(id => !localById.has(id)));
    const priorCast = cast ? new Map(previous?.rows || []) : null;
    const pageFor = new Map(), incoming = new Map(), pageIds = new Set();
    const fixedIds = new Map(previous?.fixedIds || []);
    const remotePages = remote.pages.map(p => {
      if (fixedIds.has(p?.page_uid) && fixedIds.get(p.page_uid) !== p.page_id) fail('固定ページIDが変わりました');
      if (p?.page_id) {
        if (typeof p.page_id !== 'string' || !/^[\w-]{1,128}$/.test(p.page_id)) fail('固定ページIDを確認してください');
        fixedIds.set(p.page_uid,p.page_id);
      }
      if (!p || typeof p.page_uid !== 'string' || !p.page_uid || pageIds.has(p.page_uid)
          || !Array.isArray(p.lines)) fail('ページIDを確認してください');
      pageIds.add(p.page_uid);
      const ids = p.lines.map(line => {
        const id = line?.line_uid;
        if (typeof id !== 'string' || !id.trim() || id !== id.trim() || reserved.has(id) || incoming.has(id)
            || typeof line.body_utf8 !== 'string' || typeof line.speaker_name !== 'string'
            || typeof line.panel_uid !== 'string' || typeof line.file_layer_id !== 'string'
            || (line.page_uid != null && line.page_uid !== p.page_uid) || !Array.isArray(line.rubies))
          fail('セリフと担当原稿の対応を確認してください');
        let end = 0;
        const length = _visibleLength(line.body_utf8);
        const rubies = line.rubies.map(r => {
          if (!Number.isInteger(r.offset) || !Number.isInteger(r.length) || r.offset < end || r.length < 1
              || r.offset + r.length > length || typeof r.reading !== 'string' || !r.reading) fail('ルビの位置が不正です');
          end = r.offset + r.length;
          return {start:r.offset, length:r.length, rubyText:r.reading, style:r.kind,
            origin:r.origin || (r.manual === false ? 'local-auto-dictionary' : 'manual')};
        });
        const meldPaint = {page_uid:p.page_uid, page_id:p.page_id || '', panel_uid:line.panel_uid, file_layer_id:line.file_layer_id,
          body_utf8:line.body_utf8, speaker_name:line.speaker_name};
        pageFor.set(id,p.page_uid);
        if (catalog && !cast && castKeys.some(k => k in line)) fail('行のキャラ・タイプの受け渡しに対応していません');
        if (bootstrap && castKeys.some(k => k in line)) stale();
        const was = priorCast?.get(id);
        const fallback = was?.length === 9 ? Object.fromEntries(castKeys.map((k,i) => [k,was[5+i]])) : localById.get(id);
        const attributes = cast ? paintCast(doc,line,fallback,was,!!priorList && !updating) : {};
        incoming.set(id,{rowId:id, body:line.body_utf8, type:line.speaker_name, rubies, meldPaint, ...attributes});
        return id;
      });
      return {uid:p.page_uid, ids};
    });
    const shape = row => row && [row.body,row.type,row.rubies.map(r => [r.start,r.length,r.rubyText]),
      row.meldPaint?.panel_uid ?? row.panel_uid, row.meldPaint?.file_layer_id ?? row.file_layer_id,
      ...(cast ? castKeys.map(k => row[k]) : [])];
    const baseline = new Map((previous?.rows || []).map(([id, value]) => [id, cast
      ? (value.length === 5 && localById.has(id) ? [...value,...castKeys.map(k => localById.get(id)[k])] : value)
      : value.slice(0,5)]));
    const next = Array.from(incoming, ([id,row]) => [id,shape(row)]);
    // 初回は属性を持たない旧行との対応を先に確認する。未取得や更新前の一覧で
    // Paintからの編集を受け入れず、一覧だけを更新する場合は既知の行を再利用する。
    const refresh = bootstrap || (cast && updating);
    if (previous && (refresh || previous.revision === remote.revision) &&
        (!same([...baseline],next) || !same(previous.pages,remotePages))) {
      if (refresh) stale();
      fail();
    }
    if (bootstrap && previous?.castCatalogRevision &&
        (previous.revision !== remote.revision || previous.castCatalogConfirmed)) stale();
    const anchors = new Map(doc.rows.map(r => [String(r.id),r.meldPaint?.page_uid]));
    const used = new Set();
    // 空になったページも改ページ行のIDで追う。表示順だけでは割り当てない。
    const pageKeys = data => ['first', ...data.rows.flatMap((r,i) => {
      const role = _getEffectiveRoleType(data,r);
      return i && r.role && (role?.isBreak || role?.kind === 'break') ? ['break:' + r.id] : [];
    })];
    const keys = pageKeys(doc);
    const bound = new Map(previous?.anchors || []);
    const localPages = local.pages.map((p,i) => {
      const ids = p.rows.map(r => r.rowId);
      const candidates = new Set(ids.map(id => anchors.get(id) || (!previous && pageFor.get(id))).filter(Boolean));
      const uid = candidates.size === 1 ? [...candidates][0] : !candidates.size && bound.get(keys[i]);
      if (!uid || used.has(uid) || !pageIds.has(uid) || candidates.size > 1)
        fail('ページの対応が不明です。PaintでページとセリフIDを紐付けてください');
      used.add(uid);
      return {uid,ids};
    });
    if (!previous && (!same(localPages,remotePages) || next.some(([id,value]) => {
      const row = localById.get(id);
      return !row || !same(shape(row).slice(0,3),value.slice(0,3))
        || (cast && !same(shape(row).slice(5), value.slice(5)))
        || (row.panel_uid && row.panel_uid !== value[3]) || (row.file_layer_id && row.file_layer_id !== value[4]);
    }))) fail('初回は同じセリフID、本文、話者、ルビを持つ作品を指定してください');
    const choose = (base, left, right, rowId) => {
      if (same(left,right) || same(left,base)) return right;
      if (same(right,base)) return left;
      if (cast && rowId && left && right) {
        const fields = [];
        if (!same(left.slice(5,7),right.slice(5,7))) fields.push('キャラ');
        if (!same(left.slice(7,9),right.slice(7,9))) fields.push('タイプ');
        if (fields.length) fail('行「' + rowId + '」の' + fields.join('・') + 'に差があり、両方で変更があります。同期を中止しました');
      }
      fail();
    };
    const order = previous ? choose(previous.pages,localPages,remotePages) : remotePages;
    const merged = new Map();
    for (const id of new Set([...baseline.keys(),...localById.keys(),...incoming.keys()])) {
      const left = localById.get(id), right = incoming.get(id);
      const value = previous ? choose(baseline.get(id),shape(left),shape(right),id) : shape(right);
      if (value) merged.set(id, same(value,shape(right)) ? right : {...left, meldPaint:{
        ...right?.meldPaint, panel_uid:left.panel_uid, file_layer_id:left.file_layer_id}});
    }
    const indices = new Map(localPages.map((page,index) => [page.uid,index]));
    const pages = order.map(({uid,ids}) => {
      const sourcePageIndex = indices.get(uid);
      return {sourcePageIndex, rows:ids.map(id => {
        const row = merged.get(id);
        if (!row) fail();
        merged.delete(id);
        return {...row, meldPaint:{...row.meldPaint, page_uid:uid,
          panel_uid:row.meldPaint?.panel_uid ?? row.panel_uid, file_layer_id:row.meldPaint?.file_layer_id ?? row.file_layer_id}};
      })};
    });
    if (merged.size) fail();
    if (new Set(fixedIds.values()).size !== fixedIds.size) fail('固定ページIDが重複しています');
    const sync = {...binding, revision:remote.revision, pages:remotePages, rows:next, fixedIds:[...fixedIds]};
    if (cast) sync.cast = true;
    if (catalog || previous?.castCatalogRevision) {
      sync.castCatalogRevision = catalog ? nextList.revision : previous.castCatalogRevision;
      const confirmed = cast && base !== undefined
        ? base === sync.castCatalogRevision : previous?.castCatalogConfirmed && !updating;
      if (confirmed) sync.castCatalogConfirmed = true;
    }
    if (remote.scenario_scope && remote.deleted_line_uids?.length) sync.deleted = [...remote.deleted_line_uids];
    const payload = {contract:'bmanga-meldex-scenario',version:1,pages,sync};
    const copy = JSON.parse(JSON.stringify(doc));
    applyIncomingBMangaScenario(copy,payload,true);
    sync.anchors = pageKeys(copy).map((key,i) => [key, order[i]?.uid]);
    const outgoing = buildPaintScenario(copy,binding,cast,!!nextList);
    if (outgoing.pages.length !== order.length) fail('改ページを確認してください');
    outgoing.pages.forEach((p,i) => {
      p.page_uid = order[i].uid;
      const fixed = remote.pages.find(other => other.page_uid === p.page_uid)?.page_id;
      if (fixed) p.page_id = fixed;
    });
    const retained = new Set(order.flatMap(p => p.ids));
    outgoing.deleted_line_uids = [...incoming.keys()].filter(id => !retained.has(id));
    outgoing.complete = true;
    outgoing.base_revision = remote.revision;
    const publishList = catalog && previous?.castCatalogRevision !== nextList.revision;
    const changed = publishList || !same(order,remotePages) || pages.some(p => p.rows.some(r => !same(shape(r),shape(incoming.get(r.rowId)))));
    return {payload, outgoing, changed, receive:!same(previous,sync)};
  }

  async function syncPaintScenario() {
    try {
      const editor = _activeEditor(), doc = editor?.doc;
      editor?._syncAllFromDom?.();
      const before = JSON.stringify(doc);
      const id = _documentId(editor);
      const workspace = window.MeldPaintExchange?.scope();
      const valid = () => workspace === window.MeldPaintExchange?.scope() && editor === _activeEditor() && editor.doc === doc && _documentId(editor) === id
        && !editor._readOnly && !editor._dirty && !editor._imeComposing && JSON.stringify(doc) === before;
      if (!doc || !valid()) throw new Error('編集できるシナリオを保存してから同期してください');
      const binding = await _paintBinding(editor);
      const channel = await window.MeldPaintExchange.connect('scenario:' + binding.sourceDocumentId,
        binding.workspace_id, doc.source?.meldPaintSync?.work_id || doc.source?.meldPaintFile?.work_id || doc.source?.work_id || doc.work_id);
      const {snapshot} = channel;
      binding.work_id = snapshot.work_id;
      await channel.review?.();
      let plan;
      try {
        if (!snapshot.pages?.[0]?.page_id && doc.source?.meldPaintSync?.rows) {
          const ids = new Set(snapshot.pages?.flatMap(p => p.lines.map(r => r.line_uid)));
          for (const [id] of doc.source.meldPaintSync.rows)
            if (!ids.has(id) && !snapshot.deleted_line_uids?.includes(id))
              throw new Error('削除指定がないためセリフを保持しました。Paintで対象を確認してください');
        }
        plan = mergePaintSnapshot(JSON.parse(before),binding,snapshot);
      } catch (error) {
        if (!window.MeldPaintExchange.comparison || !snapshot.pages || snapshot.sourceDocumentId !== binding.sourceDocumentId) throw error;
        const current = buildPaintScenario(JSON.parse(before),binding);
        const compare = window.MeldPaintExchange.comparison('scenario',current,snapshot);
        if (await cfConfirm(error.message + '\n' + compare + '\n最新の原稿を再取得して差を確認しますか？')) {
          const fresh = await window.MeldPaintExchange.connect('scenario:' + binding.sourceDocumentId,binding.workspace_id,binding.work_id);
          if (valid() && fresh.snapshot.sourceDocumentId === binding.sourceDocumentId) {
            // 新版の一覧版・ID・競合も照合する。問題が解消しても再取得だけで反映はしない。
            let conflict = '';
            try { mergePaintSnapshot(JSON.parse(before),binding,fresh.snapshot); }
            catch (e) { conflict = e.message + '\n'; }
            await cfConfirm('再取得した版 ' + fresh.snapshot.revision + '\n' + conflict +
              window.MeldPaintExchange.comparison('scenario',current,fresh.snapshot)
              + '\n自動反映は中止しました。双方の内容を確認して保存後に再同期してください。');
          }
        }
        return;
      }
      if (!doc.source?.meldPaintSync || plan.changed || plan.receive) {
        const target = snapshot.pages[0].page_id || snapshot.pages[0].page_uid;
        const layer = snapshot.scenario_scope?.file_layer_id;
        if (!await cfConfirm('対象ページ「' + target + '」' + (layer ? '、子原稿「' + layer + '」' : '') +
          '。作品ID「' + binding.work_id + '」とシナリオ「' + doc.title
          + '」のセリフを同期しますか？ 追加・削除と並び順も反映します。', {okLabel:'同期する'})) return;
      }
      // 送信後の保存検査で失敗しないよう、文書側の制約も送信前に確認する。
      if (plan.changed && plan.receive && plan.outgoing.cast_catalog)
        globalThis.GBScriptNoteRoleModel?.prepareForSave?.(JSON.parse(before));
      await channel.remember();
      await channel.check();
      if (!valid()) throw new Error('シナリオが変更されました。再度同期してください');
      if (plan.changed) await channel.send('scenario',plan.outgoing,valid);
      if (!valid()) throw new Error('編集内容を保護しました。保存後に同期結果を確認してください');
      if (plan.receive) {
        const applied = applyIncomingToActiveEditor(plan.payload,true);
        if (!applied.ok) throw new Error(applied.message);
      }
      showStatus(plan.changed ? 'Paintに反映を依頼しました。Paintの保存後に再度同期して確認してください。'
        : plan.receive ? 'Paintの変更を反映しました。シナリオを保存してください。' : '変更はありません');
    } catch (error) { if (error.name !== 'AbortError') showStatus(error.message,true); }
  }

  // 未連携のPaint原稿はworkspaceと文書をまだ持たない。ID以外は取り込まず利用者が選んだページにだけ対応付ける。
  function bindPaintPage(doc, binding, source, index) {
    const target = source.pages?.filter(p => p.page_id);
    const remote = target?.[0];
    const file = JSON.parse(JSON.stringify(doc.source?.meldPaintFile || {...binding,work_id:source.work_id,pages:[],deleted:[]}));
    if (source.protocol_version !== 2 || source.workspace_id != null || source.sourceDocumentId != null
        || target?.length !== 1 || ![source.work_id,remote.page_uid,remote.page_id].every(id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id))
        || (doc.source?.meldPaintSync && doc.source.meldPaintSync.work_id !== source.work_id)
        || file.work_id !== source.work_id || file.workspace_id !== binding.workspace_id
        || file.sourceDocumentId !== binding.sourceDocumentId || (doc.source?.work_id || doc.work_id || source.work_id) !== source.work_id
        || file.pages.some(p => p.uid === remote.page_uid || p.fixed === remote.page_id))
      throw new Error('作品IDと固定ページIDを確認してください');
    const page = buildPaintScenario(doc,binding).pages[index];
    if (!page?.rows.length || file.pages.some(p => p.uid === page.page_uid)) throw new Error('未連携のセリフがあるページを選んでください');
    const ids = new Set(page.rows.map(row => row.rowId));
    file.pages.push({uid:remote.page_uid,fixed:remote.page_id,ids:[],base:{}});
    for (const row of doc.rows) if (ids.has(String(row.id))) {
      row.meldPaint = {page_uid:remote.page_uid,page_id:remote.page_id,
        panel_uid:row.panel_uid || '',file_layer_id:row.file_layer_id || ''};
    }
    doc.source = {...doc.source,meldPaintFile:file};
  }

  function paintPageExport(doc, binding, fixed) {
    const payload = buildPaintScenario(doc,binding);
    const file = doc.source?.meldPaintFile;
    const target = file.pages.find(p => p.fixed === fixed);
    const page = payload.pages.find(p => p.page_id === fixed);
    if (!target || Object.keys(binding).some(k => binding[k] !== file[k]) ||
        (!page && payload.pages.length !== 1) || (page && page.page_uid !== target.uid))
      throw new Error('送り先の原稿を確認してください');
    const ids = new Set(payload.pages.flatMap(p => p.rows.map(r => r.rowId)));
    payload.pages = [page || {page_id:fixed,page_uid:target.uid,rows:[]}];
    payload.deleted_line_uids = target.ids.filter(id => !ids.has(id));
    if (!payload.pages[0].rows.length && !payload.deleted_line_uids.length) throw new Error('反映対象がありません');
    return payload;
  }

  async function exportPaintScenario() {
    try {
      const editor = _activeEditor(), doc = editor?.doc;
      if (!doc) throw new Error('シナリオを開いてください');
      const binding = await _paintBinding(editor);
      if (editor !== _activeEditor() || editor.doc !== doc) throw new Error('シナリオが切り替わりました');
      editor._syncAllFromDom?.();
      const targets = doc.source?.meldPaintFile?.pages.filter(p => p.fixed) || [];
      const fixed = targets.length > 1 ? await cfPrompt('送り先の固定ページIDを選んでください（' + targets.map(p => p.fixed).join('、') + '）',targets[0].fixed) : targets[0]?.fixed;
      if (targets.length && !fixed) return;
      if (editor !== _activeEditor() || editor.doc !== doc) throw new Error('シナリオが切り替わりました');
      const payload = fixed ? paintPageExport(doc,binding,fixed) : buildPaintScenario(doc, binding);
      if (payload.deleted_line_uids?.length && !await cfConfirm('Paintでセリフを' + payload.deleted_line_uids.length + '件削除する指定を含めますか？')) return;
      const data = JSON.stringify(payload, null, 2);
      if (new Blob([data]).size > 16 * 1024 * 1024) throw new Error('シナリオが16MBを超えています');
      await MeldexExportSave.saveText(data, { title: editor.doc.title || 'シナリオ', extension: '.json', dialogTitle: 'Meld Paint用に書き出す' });
    } catch (e) { showStatus?.(e.message, true); }
  }

  function importPaintScenario() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.mel-scenario,.json,application/json';
    const editor = _activeEditor(), doc = editor?.doc;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        if (!doc || editor._readOnly) throw new Error('編集できるシナリオを開いてください');
        if (file.size > 16 * 1024 * 1024) throw new Error('シナリオが16MBを超えています');
        const source = JSON.parse(await file.text());
        const binding = await _paintBinding(editor);
        if (editor !== _activeEditor() || editor.doc !== doc || editor._readOnly) throw new Error('シナリオが切り替わりました');
        editor._syncAllFromDom?.();
        if (source.workspace_id == null && source.pages?.some(p => p.page_id)) {
          const before = JSON.stringify(doc);
          const page = source.pages.find(p => p.page_id);
          const number = await cfPrompt('Paint作品「' + source.work_id + '」の固定ページ「' + page.page_id + '」と結ぶシナリオのページ番号を入力してください。本文は取り込みません。','1');
          if (!number) return;
          const copy = JSON.parse(before);
          bindPaintPage(copy,binding,source,Number(number)-1);
          if (editor !== _activeEditor() || editor.doc !== doc || editor._readOnly || JSON.stringify(doc) !== before)
            throw new Error('シナリオが変更されました');
          editor._pushUndo?.('Meld Paint原稿との紐付け');
          doc.rows = copy.rows;
          doc.source = copy.source;
          editor._markDirty?.({skipUndo:true});
          showStatus('原稿と紐付けました。保存後にPaint用に書き出してください');
          return;
        }
        const result = applyIncomingToActiveEditor(paintReply(doc, binding, source), true);
        if (!result.ok) throw new Error(result.message);
      } catch (e) { showStatus?.(e.message, true); }
    };
    input.click();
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
    buildPaintScenario:(doc,binding) => buildPaintScenario(doc,binding), bindPaintPage, paintPageExport, paintReply, exportPaintScenario, importPaintScenario, mergePaintSnapshot, syncPaintScenario,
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
