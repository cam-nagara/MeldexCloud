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
    return {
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

function serializeScriptNoteDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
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
    rows: _scriptNoteNormalizeRows(doc.rows, Date.now()),
    source: _scriptNotePlainObject(doc.source),
  };
  const roleModel = _scriptNoteRoleModel();
  return roleModel ? roleModel.prepareForSave(serialized) : serialized;
}

function createScriptNoteRowIdSet(doc) {
  return new Set((Array.isArray(doc?.rows) ? doc.rows : [])
    .map((row) => row?.id)
    .filter(Boolean));
}
