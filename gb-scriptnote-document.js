/* gb-scriptnote-document.js: シナリオ文書（schema_version: 4 専用）の正規化・直列化 */

const SCRIPTNOTE_DEFAULT_LAYOUT_MODE = 'manga';
const SCRIPTNOTE_SCHEMA_VERSION = 4;
const SCRIPTNOTE_DEFAULT_TYPE_BG = 'var(--bg3)';
const SCRIPTNOTE_COLUMN_LAYOUT_DEFAULTS = Object.freeze({ align: 'left', valign: 'top', overflow: 'wrap' });

function _scriptNotePlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function _scriptNoteRoleModel() {
  return typeof globalThis !== 'undefined' ? globalThis.GBScriptNoteRoleModel : null;
}

function _scriptNoteLayoutOrDefault(layout) {
  if (typeof _scriptNoteNormalizeLayout === 'function') return _scriptNoteNormalizeLayout(layout);
  return ['manga', 'drama', 'afureko', 'stage'].includes(layout) ? layout : SCRIPTNOTE_DEFAULT_LAYOUT_MODE;
}

function _scriptNoteNormalizeRows(rows, now) {
  // 行IDが重複したファイル（実データにある形）は、2件目以降へ別のIDを振る。同じIDの行が
  // 複数あると、編集・削除・移動が別の行へ当たる（1件目のIDと内容は保つ）
  const seenIds = new Set();
  const uniqueRowId = (id, index) => {
    let next = id || `sn-${now}-${index}`;
    if (seenIds.has(next)) {
      let n = index;
      while (seenIds.has(`${next}-d${n}`)) n += 1;
      next = `${next}-d${n}`;
    }
    seenIds.add(next);
    return next;
  };
  const normalized = Array.isArray(rows) ? rows.map((row, index) => {
    const item = _scriptNotePlainObject(row);
    const rawStyles = Array.isArray(item.textStyles) ? item.textStyles.filter(span => (
      span && typeof span === 'object'
      && Number.isInteger(span.start) && Number.isInteger(span.end)
      && span.start >= 0 && span.end > span.start
      && typeof span.style === 'string' && span.style.trim()
    )).map(span => ({ start: span.start, end: span.end, style: span.style.trim() })) : [];
    const out = {
      ...item,
      id: uniqueRowId(item.id, index),
      role: String(item.role || ''),
      ...(item.roleRef && typeof item.roleRef === 'object'
        ? { roleRef: { ...item.roleRef } }
        : (!item.role ? { roleRef: { kind: 'none', id: 'none' } } : {})),
      character: String(item.character || ''),
      characterRef: item.characterRef && typeof item.characterRef === 'object'
        ? { ...item.characterRef }
        : { kind: 'none', id: 'none' },
      type: String(item.type || item.role || ''),
      typeRef: item.typeRef && typeof item.typeRef === 'object'
        ? { ...item.typeRef }
        : (item.roleRef && typeof item.roleRef === 'object' ? { ...item.roleRef } : { kind: 'none', id: 'none' }),
      status: String(item.status || ''),
      text: String(item.text || ''),
      columns: _scriptNotePlainObject(item.columns),
    };
    if (rawStyles.length) out.textStyles = rawStyles;
    else delete out.textStyles;
    return out;
  }) : [];
  if (normalized.length) return normalized;
  return [{
    id: `sn-${now}-0`,
    role: '',
    roleRef: { kind: 'none', id: 'none' },
    character: '',
    characterRef: { kind: 'none', id: 'none' },
    type: '',
    typeRef: { kind: 'none', id: 'none' },
    status: '',
    text: '',
    columns: {},
  }];
}

function createScriptNoteDefaultType() {
  return {
    isTypeDefault: true,
    name: '',
    gutter2Style: { bgColor: SCRIPTNOTE_DEFAULT_TYPE_BG },
    roleStyle: { bgColor: SCRIPTNOTE_DEFAULT_TYPE_BG },
    textStyle: { bgColor: SCRIPTNOTE_DEFAULT_TYPE_BG },
  };
}

function createScriptNoteNoneType() {
  return {
    isRoleNone: true,
    name: '',
    gutterStyle: { bgColor: 'transparent' },
    gutter2Style: { bgColor: 'transparent' },
  };
}

function ensureScriptNoteNoneType(editor) {
  const target = _scriptNotePlainObject(editor);
  let current = _scriptNotePlainObject(target.noneType);
  if (current !== target.noneType) {
    current = createScriptNoteNoneType();
    target.noneType = current;
  }
  current.isRoleNone = true;
  current.name = '';
  ['gutterStyle', 'gutter2Style'].forEach((key) => {
    let style = _scriptNotePlainObject(current[key]);
    if (style !== current[key]) {
      style = {};
      current[key] = style;
    }
    if (!Object.prototype.hasOwnProperty.call(style, 'bgColor')) style.bgColor = 'transparent';
  });
  return current;
}

function ensureScriptNoteDefaultType(editor) {
  const target = _scriptNotePlainObject(editor);
  let current = _scriptNotePlainObject(target.defaultType);
  if (current !== target.defaultType) {
    current = createScriptNoteDefaultType();
    target.defaultType = current;
  }
  // 書式ポップアップはこのオブジェクトを参照したまま Undo スナップショットを
  // 作るため、正規化時に参照を差し替えず同じオブジェクトを更新する。
  current.isTypeDefault = true;
  current.name = '';
  let roleStyle = _scriptNotePlainObject(current.roleStyle);
  if (roleStyle !== current.roleStyle) {
    roleStyle = {};
    current.roleStyle = roleStyle;
  }
  let textStyle = _scriptNotePlainObject(current.textStyle);
  if (textStyle !== current.textStyle) {
    textStyle = {};
    current.textStyle = textStyle;
  }
  let gutter2Style = _scriptNotePlainObject(current.gutter2Style);
  if (gutter2Style !== current.gutter2Style) {
    gutter2Style = {};
    current.gutter2Style = gutter2Style;
  }
  if (!Object.prototype.hasOwnProperty.call(gutter2Style, 'bgColor')) gutter2Style.bgColor = SCRIPTNOTE_DEFAULT_TYPE_BG;
  if (!Object.prototype.hasOwnProperty.call(roleStyle, 'bgColor')) roleStyle.bgColor = SCRIPTNOTE_DEFAULT_TYPE_BG;
  if (!Object.prototype.hasOwnProperty.call(textStyle, 'bgColor')) textStyle.bgColor = SCRIPTNOTE_DEFAULT_TYPE_BG;
  return current;
}

function _scriptNoteStylesEqual(left, right) {
  const a = _scriptNotePlainObject(left);
  const b = _scriptNotePlainObject(right);
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  return keys.every(key => a[key] === b[key]);
}

// 配置・折り返しはセル／タイプではなく列だけが所有する。
// 未設定時も列メニューに表示する既定値と実描画を必ず一致させる。
function _scriptNoteColumnLayoutSettings(doc, columnId) {
  const editor = _scriptNotePlainObject(doc?.editor);
  const custom = (Array.isArray(editor.customColumns) ? editor.customColumns : [])
    .find(column => String(column?.id || '') === String(columnId || ''));
  const source = String(columnId || '').startsWith('_')
    ? _scriptNotePlainObject(_scriptNotePlainObject(editor.standardColumnSettings)[columnId])
    : _scriptNotePlainObject(custom);
  const align = ['left', 'center', 'right'].includes(source.align)
    ? source.align : SCRIPTNOTE_COLUMN_LAYOUT_DEFAULTS.align;
  const valign = ['top', 'middle', 'bottom'].includes(source.valign)
    ? source.valign : SCRIPTNOTE_COLUMN_LAYOUT_DEFAULTS.valign;
  const gutter = columnId === '_gutter' || columnId === '_gutter2';
  const overflow = gutter ? 'overflow' : (['wrap', 'overflow', 'clip'].includes(source.overflow)
    ? source.overflow : SCRIPTNOTE_COLUMN_LAYOUT_DEFAULTS.overflow);
  return { align, valign, overflow };
}

function _scriptNoteEnsureV4EditorDefaults(doc) {
  if (!doc || typeof doc !== 'object') return;
  const editor = _scriptNotePlainObject(doc.editor);
  ensureScriptNoteDefaultType(editor);
  ensureScriptNoteNoneType(editor);
  let columnStyles = _scriptNotePlainObject(editor.columnStyles);
  if (columnStyles !== editor.columnStyles) {
    columnStyles = {};
    editor.columnStyles = columnStyles;
  }
  let gutter2 = _scriptNotePlainObject(columnStyles._gutter2);
  if (gutter2 !== columnStyles._gutter2) {
    gutter2 = {};
    columnStyles._gutter2 = gutter2;
  }
  if (!Object.prototype.hasOwnProperty.call(gutter2, 'bgColor')) {
    gutter2.bgColor = SCRIPTNOTE_DEFAULT_TYPE_BG;
  }
  let standard = _scriptNotePlainObject(editor.standardColumnSettings);
  if (standard !== editor.standardColumnSettings) {
    standard = {};
    editor.standardColumnSettings = standard;
  }
  ['_gutter', '_gutter2'].forEach((columnId) => {
    let target = _scriptNotePlainObject(standard[columnId]);
    if (target !== standard[columnId]) {
      target = {};
      standard[columnId] = target;
    }
    target.overflow = 'overflow';
  });
  editor.gutterStyleScopeVersion = 2;
  editor.columnLayoutScopeVersion = 1;
  doc.editor = editor;
}

function createScriptNoteDoc(parsed = {}, options = {}) {
  const input = _scriptNotePlainObject(parsed);
  const roleModel = _scriptNoteRoleModel();
  const src = roleModel
    ? roleModel.normalizeDocument(input, options.roleModelOptions || {})
    : input;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const editor = { wrapMode: true, statusEnabled: false, ..._scriptNotePlainObject(src.editor) };
  ensureScriptNoteDefaultType(editor);
  ensureScriptNoteNoneType(editor);
  if (editor.baseTextLineHeight != null && editor.baseTextLineHeight !== '') {
    if (editor.baseTextLineHeightH == null || editor.baseTextLineHeightH === '') editor.baseTextLineHeightH = editor.baseTextLineHeight;
    if (editor.baseTextLineHeightV == null || editor.baseTextLineHeightV === '') editor.baseTextLineHeightV = editor.baseTextLineHeight;
  }
  if (editor.baseTextLetterSpacing != null && editor.baseTextLetterSpacing !== '') {
    if (editor.baseTextLetterSpacingH == null || editor.baseTextLetterSpacingH === '') editor.baseTextLetterSpacingH = editor.baseTextLetterSpacing;
    if (editor.baseTextLetterSpacingV == null || editor.baseTextLetterSpacingV === '') editor.baseTextLetterSpacingV = editor.baseTextLetterSpacing;
  }
  const doc = {
    ...src,
    fileType: src.fileType || (typeof SCRIPTNOTE_FILE_TYPE !== 'undefined' ? SCRIPTNOTE_FILE_TYPE : 'meldex-scriptnote'),
    schema_version: Math.max(
      SCRIPTNOTE_SCHEMA_VERSION,
      Number.isFinite(Number(src.schema_version)) ? Number(src.schema_version) : SCRIPTNOTE_SCHEMA_VERSION,
    ),
    version: src.version || (typeof SCRIPTNOTE_FILE_VERSION !== 'undefined' ? SCRIPTNOTE_FILE_VERSION : 1),
    title: String(src.title || ''),
    layoutMode: _scriptNoteLayoutOrDefault(src.layoutMode),
    ...(src.templateId ? { templateId: String(src.templateId) } : {}),
    ...(Number.isInteger(Number(src.templateVersion)) ? { templateVersion: Number(src.templateVersion) } : {}),
    ...(src.templatePurpose ? { templatePurpose: String(src.templatePurpose) } : {}),
    ...(Array.isArray(src.templateSourceRefs) ? { templateSourceRefs: src.templateSourceRefs.map(String) } : {}),
    ...(_scriptNotePlainObject(src.pageSettings).paper ? { pageSettings: JSON.parse(JSON.stringify(src.pageSettings)) } : {}),
    // wrapMode の既定値は true。ツールバー状態と保存形式を一致させる。
    editor,
    scenarioTypes: Array.isArray(src.scenarioTypes) ? src.scenarioTypes : [],
    characters: Array.isArray(src.characters) ? src.characters : [],
    characterDb: Array.isArray(src.characterDb) ? src.characterDb : [],
    notes: Array.isArray(src.notes) ? src.notes : [],
    rubyRules: Array.isArray(src.rubyRules) ? src.rubyRules : [],
    rows: _scriptNoteNormalizeRows(src.rows, now),
    source: _scriptNotePlainObject(src.source),
  };
  if (typeof MeldexRubyPresentation !== 'undefined') {
    MeldexRubyPresentation.ensureDocument(doc, { defaults: options.rubyPresentationDefaults });
  }
  _scriptNoteEnsureV4EditorDefaults(doc);
  if (roleModel) roleModel.ensureDocument(doc, options.roleModelOptions || {});
  return doc;
}

function _scriptNoteSerializedCharacters(doc) {
  const characters = Array.isArray(doc?.characters) ? doc.characters : [];
  return characters.map(chara => {
    const item = { ..._scriptNotePlainObject(chara) };
    if (item.gutterStyle) item.gutterStyle = { ..._scriptNotePlainObject(item.gutterStyle) };
    if (item.gutter2Style) item.gutter2Style = { ..._scriptNotePlainObject(item.gutter2Style) };
    return item;
  });
}

function _scriptNoteSerializedTypes(doc) {
  const types = Array.isArray(doc?.scenarioTypes) ? doc.scenarioTypes : [];
  return types.map(item => {
    const type = { ..._scriptNotePlainObject(item) };
    for (const key of ['gutterStyle', 'gutter2Style', 'roleStyle', 'textStyle', 'customStyles']) {
      if (type[key]) type[key] = { ..._scriptNotePlainObject(type[key]) };
    }
    return type;
  });
}

// 計測用の回数。入力1回ごとの全文変換・全行走査が増えていないかを回帰テストが検査する。
const _scriptNotePerfStats = (typeof globalThis !== 'undefined')
  ? (globalThis.__sn2PerfStats || (globalThis.__sn2PerfStats = {}))
  : {};
function _scriptNotePerfCount(name, by = 1) {
  _scriptNotePerfStats[name] = (_scriptNotePerfStats[name] || 0) + by;
}

// rows だけを差し替えて直列化する。行以外（タイプ・キャラ・表示設定など）の結果は rows に依存しない。
function _scriptNoteSerializeWithRows(doc, rows) {
  if (typeof MeldexRubyPresentation !== 'undefined') MeldexRubyPresentation.ensureDocument(doc);
  if (!doc.editor || typeof doc.editor !== 'object' || Array.isArray(doc.editor)) doc.editor = {};
  _scriptNoteEnsureV4EditorDefaults(doc);
  const serialized = {
    ...doc,
    fileType: doc.fileType || (typeof SCRIPTNOTE_FILE_TYPE !== 'undefined' ? SCRIPTNOTE_FILE_TYPE : 'meldex-scriptnote'),
    schema_version: Math.max(
      SCRIPTNOTE_SCHEMA_VERSION,
      Number.isFinite(Number(doc.schema_version)) ? Number(doc.schema_version) : SCRIPTNOTE_SCHEMA_VERSION,
    ),
    version: doc.version || (typeof SCRIPTNOTE_FILE_VERSION !== 'undefined' ? SCRIPTNOTE_FILE_VERSION : 1),
    title: String(doc.title || ''),
    layoutMode: _scriptNoteLayoutOrDefault(doc.layoutMode),
    ...(doc.templateId ? { templateId: String(doc.templateId) } : {}),
    ...(Number.isInteger(Number(doc.templateVersion)) ? { templateVersion: Number(doc.templateVersion) } : {}),
    ...(doc.templatePurpose ? { templatePurpose: String(doc.templatePurpose) } : {}),
    ...(Array.isArray(doc.templateSourceRefs) ? { templateSourceRefs: doc.templateSourceRefs.map(String) } : {}),
    ...(_scriptNotePlainObject(doc.pageSettings).paper ? { pageSettings: JSON.parse(JSON.stringify(doc.pageSettings)) } : {}),
    editor: { ..._scriptNotePlainObject(doc.editor) },
    // 全体既定は editor.columnStyles、タイプ別上書きは各タイプのスタイルへ分離して保存する。
    scenarioTypes: _scriptNoteSerializedTypes(doc),
    characters: _scriptNoteSerializedCharacters(doc),
    characterDb: Array.isArray(doc.characterDb) ? doc.characterDb : [],
    notes: Array.isArray(doc.notes) ? doc.notes : [],
    rubyRules: Array.isArray(doc.rubyRules) ? doc.rubyRules : [],
    ...(doc.rubyPresentation && typeof doc.rubyPresentation === 'object'
      ? { rubyPresentation: { ...doc.rubyPresentation } }
      : {}),
    rows: _scriptNoteNormalizeRows(rows, Date.now()),
    source: _scriptNotePlainObject(doc.source),
  };
  const roleModel = _scriptNoteRoleModel();
  return roleModel ? roleModel.prepareForSave(serialized) : serialized;
}

function serializeScriptNoteDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  _scriptNotePerfCount('fullSerialize');
  return _scriptNoteSerializeWithRows(doc, doc.rows);
}

// ---- 行ごとの直列化結果の再利用 ----
// 保存・下書き・取り消しの記録は、同じ内容の文書を何度も文字列へ変換していた。
// 行の変換結果は「その行の内容」と「タイプ・キャラの一覧」だけで決まるので、どちらも
// 変わっていない行は前回の文字列をそのまま使う。再利用の可否は毎回その場の内容と比べて
// 決める（変更の通知漏れに頼らない）ため、結果は serializeScriptNoteDoc と必ず一致する。
const SCRIPTNOTE_ROWS_SENTINEL = '__meldex_scriptnote_rows_7f3a91c2__';
const _scriptNoteRowJsonCache = new WeakMap();
const _scriptNoteTablesTokenByDoc = new WeakMap();
const _scriptNoteLastJsonByDoc = new WeakMap();
const _SCRIPTNOTE_STUB_ROW = Object.freeze({
  id: '__meldex_scriptnote_stub_row__', role: '', roleRef: { kind: 'none', id: 'none' },
  character: '', characterRef: { kind: 'none', id: 'none' }, type: '', typeRef: { kind: 'none', id: 'none' },
  status: '', text: '', columns: {},
});

function _scriptNoteCacheClone(value) {
  if (Array.isArray(value)) return value.map(_scriptNoteCacheClone);
  if (value && typeof value === 'object') {
    const copy = {};
    for (const key of Object.keys(value)) copy[key] = _scriptNoteCacheClone(value[key]);
    return copy;
  }
  return value;
}

// キーの並びも含めて同じかを調べる（並びが変わると直列化結果の並びも変わるため）。
function _scriptNoteCacheEquals(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftArray = Array.isArray(left);
  if (leftArray !== Array.isArray(right)) return false;
  if (leftArray) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index] && !_scriptNoteCacheEquals(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index];
    if (key !== rightKeys[index]) return false;
    const a = left[key];
    const b = right[key];
    if (a !== b && !_scriptNoteCacheEquals(a, b)) return false;
  }
  return true;
}

// 行の内容の控え。行は「文字列の項目＋小さな入れ子（typeRef 等）」なので、入れ子1段までを
// 平らな配列で持ち、照合を1行あたり十数回の比較で済ませる（1万行で約2ms）。
function _scriptNoteRowFingerprint(row) {
  const keys = [];
  const values = [];
  for (const key in row) {
    keys.push(key);
    const value = row[key];
    if (value && typeof value === 'object') {
      const flat = !Array.isArray(value) && Object.values(value).every(item => item === null || typeof item !== 'object');
      values.push(flat
        ? { flatKeys: Object.keys(value), flatValues: Object.values(value), deep: null }
        : { flatKeys: null, flatValues: null, deep: _scriptNoteCacheClone(value) });
    } else {
      values.push(value);
    }
  }
  return { keys, values };
}

function _scriptNoteRowMatchesFingerprint(fingerprint, row) {
  const keys = fingerprint.keys;
  const values = fingerprint.values;
  let index = 0;
  for (const key in row) {
    if (keys[index] !== key) return false;
    const value = row[key];
    const kept = values[index];
    if (value !== kept) {
      if (!value || typeof value !== 'object' || !kept || typeof kept !== 'object') return false;
      const flatKeys = kept.flatKeys;
      if (!flatKeys) {
        if (!_scriptNoteCacheEquals(kept.deep, value)) return false;
      } else {
        if (Array.isArray(value)) return false;
        const flatValues = kept.flatValues;
        let inner = 0;
        for (const innerKey in value) {
          if (flatKeys[inner] !== innerKey || flatValues[inner] !== value[innerKey]) return false;
          inner += 1;
        }
        if (inner !== flatKeys.length) return false;
      }
    }
    index += 1;
  }
  return index === keys.length;
}

function _scriptNoteCacheableValue(value, depth = 0) {
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return true;
  if (type === 'number') return Number.isFinite(value);
  if (type !== 'object' || depth > 6) return false;
  if (Array.isArray(value)) return value.every(item => _scriptNoteCacheableValue(item, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value)) {
    if (!_scriptNoteCacheableValue(value[key], depth + 1)) return false;
  }
  return true;
}

function _scriptNotePrettyRow(compactSource) {
  return JSON.stringify(compactSource, null, 2).replace(/^/gm, '    ');
}

// 戻り値: { head: 行以外を直列化したオブジェクト（rows は目印の文字列）, rows: [{ compact, pretty() }] }
// 再利用できない形（行IDの重複・欠落、旧形式、特殊な値）は null を返し、呼出し側が全体変換へ戻る。
function scriptNoteSerializedParts(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const rows = doc.rows;
  if (!Array.isArray(rows) || !rows.length) return null;
  if (!_scriptNoteRoleModel()) return null;
  if (!(Number(doc.schema_version) >= 3)) return null;
  // タイプ・キャラの一覧が前回と同じ内容なら同じ印を使い、行ごとの比較を参照の比較だけで済ませる。
  let tablesKey;
  try { tablesKey = JSON.stringify([doc.scenarioTypes, doc.characters]); } catch (_) { return null; }
  let tables = _scriptNoteTablesTokenByDoc.get(doc);
  if (!tables || tables.key !== tablesKey) {
    tables = { key: tablesKey };
    _scriptNoteTablesTokenByDoc.set(doc, tables);
  }
  const seen = new Set();
  const entries = new Array(rows.length);
  const missed = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const id = row.id;
    if (typeof id !== 'string' || !id || seen.has(id)) return null;
    seen.add(id);
    const cached = _scriptNoteRowJsonCache.get(row);
    if (cached && cached.tables === tables && _scriptNoteRowMatchesFingerprint(cached.copy, row)) {
      entries[index] = cached;
    } else {
      if (!_scriptNoteCacheableValue(row)) return null;
      missed.push(index);
    }
  }
  const output = _scriptNoteSerializeWithRows(doc, missed.length ? missed.map(index => rows[index]) : [_SCRIPTNOTE_STUB_ROW]);
  _scriptNotePerfCount('partsSerialize');
  _scriptNotePerfCount('rowSerialize', missed.length);
  if (missed.length) {
    if (!Array.isArray(output.rows) || output.rows.length !== missed.length) return null;
    for (let position = 0; position < missed.length; position += 1) {
      const row = rows[missed[position]];
      const serialized = output.rows[position];
      if (!serialized || serialized.id !== row.id) return null;
      const entry = {
        tables,
        copy: _scriptNoteRowFingerprint(row),
        compact: JSON.stringify(serialized),
        prettyText: null,
        source: serialized,
        pretty() {
          if (this.prettyText === null) { this.prettyText = _scriptNotePrettyRow(this.source); this.source = null; }
          return this.prettyText;
        },
      };
      _scriptNoteRowJsonCache.set(row, entry);
      entries[missed[position]] = entry;
    }
  }
  output.rows = SCRIPTNOTE_ROWS_SENTINEL;
  return { head: output, rows: entries };
}

function _scriptNoteSpliceRows(headJson, marker, rowsJson) {
  const at = headJson.indexOf(marker);
  if (at < 0 || headJson.indexOf(marker, at + marker.length) >= 0) return null;
  return [headJson.slice(0, at), headJson.slice(at + marker.length)];
}

// JSON.stringify(serializeScriptNoteDoc(doc), null, 2) と同じ文字列を返す（保存・下書き用）。
// 内容が前回と同じなら、前回と同じ文字列をそのまま返す。
function scriptNoteSerializedJson(doc) {
  let parts = null;
  try { parts = scriptNoteSerializedParts(doc); } catch (error) { parts = null; if (!doc || typeof doc !== 'object') throw error; }
  if (parts) {
    const headJson = JSON.stringify(parts.head, null, 2);
    const previous = _scriptNoteLastJsonByDoc.get(doc);
    if (previous && previous.headJson === headJson && previous.rows.length === parts.rows.length) {
      let same = true;
      for (let index = 0; index < parts.rows.length; index += 1) {
        if (previous.rows[index] !== parts.rows[index]) { same = false; break; }
      }
      if (same) { _scriptNotePerfCount('jsonReused'); return previous.json; }
    }
    const pieces = _scriptNoteSpliceRows(headJson, '\n  "rows": ' + JSON.stringify(SCRIPTNOTE_ROWS_SENTINEL));
    if (pieces) {
      const body = new Array(parts.rows.length);
      for (let index = 0; index < parts.rows.length; index += 1) body[index] = parts.rows[index].pretty();
      const json = pieces[0] + '\n  "rows": [\n' + body.join(',\n') + '\n  ]' + pieces[1];
      _scriptNoteLastJsonByDoc.set(doc, { headJson, rows: parts.rows, json });
      _scriptNotePerfCount('jsonBuilt');
      return json;
    }
  }
  return JSON.stringify(serializeScriptNoteDoc(doc), null, 2);
}

function createScriptNoteRowIdSet(doc) {
  return new Set((Array.isArray(doc?.rows) ? doc.rows : [])
    .map((row) => row?.id)
    .filter(Boolean));
}
