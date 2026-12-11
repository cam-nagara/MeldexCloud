/* gb-board-presets.js: Board presets, toolbar markup, style previews */

const BD_STYLE_PRESET_VERSION = 11;
const BD_PRESET_THEME_COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899'];

function _bdPresetClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function _bdPresetThemeColor(index) {
  const palette = BD_PRESET_THEME_COLORS;
  return palette[Math.abs(index | 0) % palette.length] || '#3b82f6';
}

function _bdPresetReadableTextColor(bgColor) {
  const hex = typeof bgColor === 'string' && bgColor.match(/^#([0-9a-f]{6})$/i) ? bgColor : '';
  if (!hex) return '';
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (r * 0.299 + g * 0.587 + b * 0.114) > 150 ? '#1e1e1e' : '#ffffff';
}

function _bdPresetSafeCssColor(value, fallback = '') {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return fallback;
  if (raw.length > 120 || /[<>{};\\]/.test(raw) || /url\s*\(|expression\s*\(|@/i.test(raw)) return fallback;
  if (/^#[0-9a-f]{3,8}$/i.test(raw)) return raw;
  if (/^(?:rgba?|hsla?)\([0-9a-z\s.,%/+:-]+\)$/i.test(raw)) return raw;
  if (/^var\(--[A-Za-z0-9_-]+(?:\s*,\s*(?:#[0-9a-f]{3,8}|[A-Za-z]+|(?:rgba?|hsla?)\([0-9a-z\s.,%/+:-]+\)))?\)$/i.test(raw)) return raw;
  if (/^(?:transparent|currentColor|Canvas|CanvasText|AccentColor|AccentColorText)$/i.test(raw)) return raw;
  return /^[A-Za-z]+$/.test(raw) ? raw : fallback;
}

function _bdPresetSafeFontFamily(value) {
  const normalized = typeof normalizeFontFamilyValue === 'function'
    ? normalizeFontFamilyValue(value)
    : String(value == null ? '' : value).trim();
  if (!normalized || normalized.length > 160) return '';
  if (/[<>{};\\]/.test(normalized) || /url\s*\(|expression\s*\(|@/i.test(normalized)) return '';
  return normalized;
}

function _bdPresetClampedNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function _bdPresetBoardThemeColors(board) {
  const palette = typeof bdGetThemeColorSet === 'function' ? bdGetThemeColorSet(board) : null;
  return Array.isArray(palette) && palette.length ? palette : BD_PRESET_THEME_COLORS.slice();
}

function _bdPresetThemeIndex(style, fallbackIndex) {
  const rawValue = style && style._themeColorIndex;
  const raw = Number.isFinite(+rawValue) ? +rawValue : fallbackIndex;
  return Math.max(0, Math.floor(raw));
}

function _bdPresetThemeColorForStyle(style, fallbackIndex, palette) {
  const colors = Array.isArray(palette) && palette.length ? palette : BD_PRESET_THEME_COLORS;
  // 役割（_themeTone）付きの初期搭載スタイルは、並び順ではなく色相でテーマ色を選ぶ。
  if (style && style._themeTone && typeof bdThemeRoleColor === 'function') return bdThemeRoleColor(_bdPresetThemeIndex(style, fallbackIndex), colors);
  return colors[_bdPresetThemeIndex(style, fallbackIndex) % colors.length] || style?.bgColor || style?.color || '';
}

function _bdApplyThemeColorToCardStyle(style, color) {
  if (!style || !color) return style;
  style.bgColor = color;
  style.borderColor = color;
  const textColor = typeof bdReadableTextColor === 'function'
    ? bdReadableTextColor(color)
    : _bdPresetReadableTextColor(color);
  if (textColor) style.textColor = textColor;
  return style;
}

function _bdPresetTone(color, tone, background) {
  if (typeof bdThemeTone === 'function') return bdThemeTone(color, tone || 'solid', background ? { background } : {});
  const text = _bdPresetReadableTextColor(color);
  return { bgColor: color, borderColor: color, textColor: text, lineColor: color };
}

// 初期搭載スタイルは「役割」で色を選ぶ。_themeColorIndex はテーマ色セットの位置
// （0赤 1橙 2黄 3緑 4水 5青 6紫 7桃）、_themeTone は塗り方
// （solid=塗りつぶし / tint=淡い色 / outline=枠だけ / plain=枠なし / muted=控えめ）。
function _bdPresetBoardBackground() {
  try {
    return typeof bdBoardBackgroundColor === 'function' ? (bdBoardBackgroundColor() || '') : '';
  } catch (_) {
    return '';
  }
}

function bdDefaultCardStylesForBoard(board) {
  const palette = _bdPresetBoardThemeColors(board);
  // 背景色は1回の処理の中で変わらない。スタイルごとにCSSから読み直すと、画面の書き換え直後には
  // そのたびに見た目の再計算が走っていた（2026-11-25 応答時間検査: ボードの長い処理の約2割）。
  const background = _bdPresetBoardBackground();
  return (BD_DEFAULT_CARD_STYLES || []).map((source, index) => {
    const style = _bdPresetClone(source);
    const color = _bdPresetThemeColorForStyle(style, index, palette);
    const toned = _bdPresetTone(color, style._themeTone, background);
    delete style._themeColorIndex;
    delete style._themeTone;
    style.bgColor = toned.bgColor;
    style.borderColor = toned.borderColor;
    style.textColor = toned.textColor || '';
    return style;
  });
}

function bdDefaultLineStylesForBoard(board) {
  const palette = _bdPresetBoardThemeColors(board);
  const background = _bdPresetBoardBackground();
  return (BD_DEFAULT_LINE_STYLES || []).map((source, index) => {
    const style = _bdPresetClone(source);
    const color = _bdPresetThemeColorForStyle(style, index, palette);
    const toned = _bdPresetTone(color, style._themeTone, background);
    delete style._themeColorIndex;
    delete style._themeTone;
    if (toned.lineColor) style.color = toned.lineColor;
    return style;
  });
}

function _bdPresetCard(id, name, themeIndex, tone, fields) {
  const toned = _bdPresetTone(_bdPresetThemeColor(themeIndex), tone);
  return {
    id, name, _themeColorIndex: themeIndex, _themeTone: tone,
    bgColor: toned.bgColor, textColor: toned.textColor || '', borderColor: toned.borderColor,
    borderWidth: 1, borderRadius: 8, fontSize: 14, fontBold: false, fontItalic: false,
    shape: 'rect', width: 180, textStrokeColor: '', textStrokeWidth: 0,
    ...fields,
  };
}

function _bdPresetLine(id, name, themeIndex, tone, fields) {
  return {
    id, name, _themeColorIndex: themeIndex, _themeTone: tone,
    color: _bdPresetTone(_bdPresetThemeColor(themeIndex), tone).lineColor,
    width: 2, style: '', arrow: 'end', pathType: 'curve',
    labelBorderWidth: 0, textShadowWidth: 0, textShadowColor: '',
    ...fields,
  };
}

// トピックスタイル: 先頭が新しいトピックの既定。用途ごとに1つずつ。
const BD_DEFAULT_CARD_STYLES = [
  _bdPresetCard('card-std-topic', 'トピック', 5, 'tint', {}),
  _bdPresetCard('card-std-central', '中心テーマ', 5, 'solid', { borderWidth: 2, borderRadius: 12, fontSize: 20, fontBold: true, width: 240 }),
  _bdPresetCard('card-std-main', 'メイントピック', 5, 'tint', { borderWidth: 2, borderRadius: 10, fontSize: 16, fontBold: true, width: 200 }),
  _bdPresetCard('card-std-sub', 'サブトピック', 5, 'outline', { borderRadius: 6, fontSize: 13, width: 170 }),
  _bdPresetCard('card-std-label', '見出し（枠なし）', 5, 'plain', { borderWidth: 0, borderRadius: 0, fontSize: 16, fontBold: true, width: 200 }),
  _bdPresetCard('card-std-note', '付箋', 2, 'tint', { borderWidth: 0, borderRadius: 2, fontSize: 13, width: 160 }),
  _bdPresetCard('card-std-highlight', '強調', 1, 'solid', { borderWidth: 2, borderRadius: 8, fontBold: true }),
  _bdPresetCard('card-std-issue', '課題・注意', 0, 'tint', { borderWidth: 2, borderRadius: 6 }),
  _bdPresetCard('card-std-done', '完了・良い点', 3, 'tint', { borderWidth: 2, borderRadius: 6 }),
  _bdPresetCard('card-std-milestone', '開始・終了／節目', 4, 'solid', { borderWidth: 2, borderRadius: 999, fontBold: true, shape: 'pill', width: 170 }),
  _bdPresetCard('card-std-idea', 'アイデア（雲）', 6, 'tint', {
    borderWidth: 2, borderRadius: 0, shape: 'cloud', width: 190,
    cloudBumpWidth: 40, cloudBumpHeight: 14, cloudSideWidth: 12, cloudOffset: 0.45, cloudSubWidthRatio: 50, cloudSubHeightRatio: 45,
  }),
  // 図解カード: 落ち着いた面に役割色の細い枠・左帯・見出し。資料やレポートの図向け。
  _bdPresetCard('card-diagram-main', '図解カード（紫）', 6, 'card', { borderWidth: 1.5, borderRadius: 8, fontSize: 14, shape: 'accent-card', width: 460 }),
  _bdPresetCard('card-diagram-blue', '図解カード（青）', 5, 'card', { borderWidth: 1.5, borderRadius: 8, fontSize: 14, shape: 'accent-card', width: 300 }),
  _bdPresetCard('card-diagram-teal', '図解カード（水）', 4, 'card', { borderWidth: 1.5, borderRadius: 8, fontSize: 13, shape: 'accent-card', width: 460 }),
  _bdPresetCard('card-diagram-yellow', '図解カード（黄）', 2, 'card', { borderWidth: 1.5, borderRadius: 8, fontSize: 13, shape: 'accent-card', width: 320 }),
  _bdPresetCard('card-diagram-frame', '図解の区切り枠', 5, 'neutral', { borderWidth: 1, borderRadius: 10, fontSize: 13, width: 480 }),
];

// ラインスタイル: 先頭が手で引くラインの既定。
const BD_DEFAULT_LINE_STYLES = [
  _bdPresetLine('line-std-arrow', '矢印', 5, 'solid', {}),
  _bdPresetLine('line-std-branch', '枝線（矢印なし）', 5, 'solid', { arrow: '' }),
  _bdPresetLine('line-std-flow', '流れ（直角）', 5, 'solid', { pathType: 'orthogonal', branchRatio: 0.5, cornerRadius: 6 }),
  _bdPresetLine('line-std-relation', '関連（破線）', 6, 'solid', { style: 'dashed', width: 1.5 }),
  _bdPresetLine('line-std-mutual', '双方向', 4, 'solid', { arrow: 'both' }),
  _bdPresetLine('line-std-emphasis', '強調', 1, 'solid', { width: 4 }),
  _bdPresetLine('line-std-conflict', '対立・問題', 0, 'solid', { width: 2.5 }),
  _bdPresetLine('line-std-time', '時系列', 5, 'solid', { pathType: 'straight', width: 3 }),
  _bdPresetLine('line-std-guide', '補助線', 5, 'muted', { arrow: '', pathType: 'straight', width: 1 }),
  _bdPresetLine('line-diagram-flow', '図解（直角・細い矢印）', 5, 'neutral', { pathType: 'orthogonal', width: 1.5, branchRatio: 0.5, cornerRadius: 0 }),
];

const BD_DEFAULT_DISPLAY_FILTERS = {
  showConnections: true,
  showConnLabels: true,
  showStatus: true,
  showProgress: true,
  showMarkers: true,
  showNotes: true,
  showLinkBadges: true,
  showMenuButtons: true,
  showImageNames: true,
  highlightParentChildGroups: false,
};

function _bdNormalizeIconName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const aliases = {
    'mouse-pointer': 'mousePointer',
    'credit-card': 'creditCard',
  };
  return aliases[raw] || raw.replace(/-([a-z])/g, (_, chr) => chr.toUpperCase());
}

function _bdIcon(name, size) {
  const iconName = _bdNormalizeIconName(name);
  const nextSize = size || 14;
  if (typeof LUCIDE !== 'undefined' && LUCIDE[iconName] && typeof lucide === 'function') {
    return lucide(iconName, nextSize);
  }
  return '';
}

function bdBuildBoardShellMarkup(idSuffix = '') {
  const idFor = (base) => idSuffix ? `${base}-${idSuffix}` : base;
  return `
    <div class="gb-toolbar gb-toolbar-main gb-toolbar-board" data-bd-role="toolbar-top">
      ${typeof toolbarAppIconHtml === 'function' ? toolbarAppIconHtml('board') : ''}
      ${window.MeldexFileIcons?.toolbarIconHtml?.('board') ?? ''}
      <span id="${idFor('bd-title')}" class="tb-title tb-file-title bd-toolbar-title" data-bd-control="title"></span>
      <div class="sep"></div>
      <button type="button" data-bd-action="undo" data-gb-tooltip-key="history.undo" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" title="元に戻す (Ctrl+Z)" aria-label="元に戻す" data-undo-button>${_bdIcon('undo2', 16)}</button>
      <button type="button" data-bd-action="redo" data-gb-tooltip-key="history.redo" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" title="やり直し (Ctrl+Y)" aria-label="やり直し" data-redo-button>${_bdIcon('redo2', 16)}</button>
      <div class="sep"></div>
      <button type="button" data-bd-tool="select" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn bd-tool-btn" title="選択ツール" aria-label="選択ツール">${_bdIcon('mouse-pointer', 16)}</button>
      <div class="sep"></div>
      <button type="button" data-bd-tool="add-card" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn bd-tool-btn" title="トピック追加" aria-label="トピック追加">${_bdIcon('credit-card', 16)}</button>
      <button type="button" id="${idFor('bd-card-style-select')}" class="bd-toolbar-btn bd-style-picker-trigger" data-bd-control="card-style-select" data-bd-action="pick-card-style" title="トピックスタイル" aria-label="トピックスタイル" aria-haspopup="menu" aria-expanded="false">
        <span id="${idFor('bd-card-style-preview')}" class="bd-style-preview" data-bd-control="card-style-preview"></span>
        <span class="bd-style-picker-caret">${lucide('chevronDown', 10)}</span>
      </button>
      <div class="sep"></div>
      <button type="button" data-bd-tool="add-line" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn bd-tool-btn" title="ライン追加" aria-label="ライン追加">${_bdIcon('spline', 16)}</button>
      <button type="button" id="${idFor('bd-line-style-select')}" class="bd-toolbar-btn bd-style-picker-trigger" data-bd-control="line-style-select" data-bd-action="pick-line-style" title="ラインスタイル" aria-label="ラインスタイル" aria-haspopup="menu" aria-expanded="false">
        <span id="${idFor('bd-line-style-preview')}" class="bd-style-preview bd-style-preview-line" data-bd-control="line-style-preview"></span>
        <span class="bd-style-picker-caret">${lucide('chevronDown', 10)}</span>
      </button>
      <div class="sep"></div>
      <button type="button" data-bd-tool="erase" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn bd-tool-btn" title="消しゴム" aria-label="消しゴム">${_bdIcon('eraser', 16)}</button>
      <div class="tb-spacer"></div>
      ${typeof globalThis.MeldexDisplayLayers?.registerApp === 'function' ? MeldexDisplayLayers.toolbarButtonsHtml('board') : ''}
      <button type="button" data-bd-action="filters" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" title="フィルタ" aria-label="フィルタ" aria-haspopup="menu" aria-expanded="false" style="position:relative;">${_bdIcon('funnel', 16)}<span id="${idFor('bd-filter-badge')}" class="bd-filter-badge tb-badge" data-bd-control="filter-badge" style="display:none;position:absolute;top:-4px;right:-4px;"></span></button>
      <button type="button" data-bd-action="templates" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" title="テンプレート" aria-label="テンプレート">${_bdIcon('layoutTemplate', 16)}</button>
      <button type="button" data-bd-action="reload" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" title="再読み込み" aria-label="再読み込み">${_bdIcon('refreshCw', 16)}</button>
      <button type="button" data-bd-action="find-replace" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" title="検索と置換" aria-label="検索と置換">${_bdIcon('search', 16)}</button>
      <button type="button" data-bd-action="detail" data-gb-tooltip-key="panel.right.toggle" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn gb-toolbar-option-panel-btn" title="オプションを開く" aria-label="オプションを開く" aria-pressed="false">${_bdIcon('panelRight', 16)}</button>
    </div>
    <div id="${idFor('bd-canvas')}" data-bd-role="canvas" data-gb-tooltip-disabled="true" tabindex="0" aria-label="ボードキャンバス" title="ボードキャンバス" style="position:relative;flex:1;overflow:hidden;outline:none;background:var(--bd-bg,var(--content-bg,var(--bg)));" oncontextmenu="return false;">
      <div id="${idFor('bd-world')}" data-bd-role="world" style="position:absolute;transform-origin:0 0;">
        <svg id="${idFor('bd-svg')}" data-bd-role="svg"></svg>
        <div id="${idFor('bd-nodes')}" data-bd-role="nodes"></div>
        <div id="${idFor('bd-resize-layer')}" data-bd-role="resize-layer"></div>
      </div>
    </div>
    <div class="gb-toolbar gb-toolbar-board bd-toolbar-bottom" data-bd-role="toolbar-bottom">
      <div class="bd-toolbar-group">
        <input id="${idFor('bd-zoom-slider')}" class="tb-range bd-toolbar-range" data-bd-control="zoom-slider" type="range" min="10" max="500" value="100" title="ズーム" aria-label="ズーム">
        <button type="button" id="${idFor('bd-zoom-label')}" class="tb-range-label bd-toolbar-meta bd-toolbar-meta-btn" data-bd-control="zoom-label" data-bd-action="zoom-select" title="表示倍率を選択" aria-label="表示倍率を選択" aria-haspopup="menu" aria-expanded="false">100%</button>
        <button type="button" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" data-bd-action="zoom-out" title="縮小" aria-label="縮小">${_bdIcon('zoomOut', 16)}</button>
        <button type="button" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" data-bd-action="zoom-in" title="拡大" aria-label="拡大">${_bdIcon('zoomIn', 16)}</button>
        <button type="button" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" data-bd-action="zoom-100" title="100%" aria-label="100%">${_bdIcon('square', 16)}</button>
        <button type="button" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" data-bd-action="fit" title="全体表示" aria-label="全体表示">${_bdIcon('maximize', 16)}</button>
      </div>
      <button type="button" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" data-bd-action="minimap" title="ナビゲーター" aria-label="ナビゲーター" aria-pressed="false">${_bdIcon('layoutDashboard', 16)}</button>
      <div class="sep"></div>
      <div class="bd-toolbar-group">
        <input id="${idFor('bd-rot-slider')}" class="tb-range bd-toolbar-range bd-toolbar-range-rot" data-bd-control="rot-slider" type="range" min="-180" max="180" value="0" title="回転" aria-label="回転">
        <span id="${idFor('bd-rot-label')}" class="tb-range-label bd-toolbar-meta" data-bd-control="rot-label" aria-label="現在の回転">0°</span>
        <button type="button" class="tb-icon-btn bd-toolbar-btn bd-toolbar-icon-btn" data-bd-action="reset-rotation" title="回転をリセット" aria-label="回転をリセット">${_bdIcon('disc', 16)}</button>
      </div>
    </div>`;
}

function bdGetActiveBoardRoot() {
  // Embedded boards can own the legacy runtime inside an entity pane. The
  // canonical canvas follows that owner even while another pane stays active.
  const runtimeRoot = document.getElementById?.('bd-canvas')?.closest?.('.gb-canvas-root');
  if (runtimeRoot) return runtimeRoot;
  if (typeof GBLayout !== 'undefined' && typeof GBTabs !== 'undefined' && typeof getComponentInstance === 'function') {
    const tab = GBTabs.getActiveTab?.(GBLayout.activePane);
    const comp = tab ? getComponentInstance(tab.id) : null;
    if (comp?.el?.querySelector?.('[data-bd-role="canvas"]')) return comp.el;
  }
  const activePane = (typeof GBLayout !== 'undefined' && GBLayout.activePane)
    ? document.querySelector(`.gb-pane[data-pane-id="${GBLayout.activePane}"] .gb-pane-content`)
    : null;
  const paneRoot = activePane?.querySelector?.('.gb-canvas-root');
  if (paneRoot) return paneRoot;
  return document.querySelector('.gb-canvas-root') || document;
}

function bdGetBoardElement(role, root) {
  const idMap = {
    canvas: 'bd-canvas',
    world: 'bd-world',
    svg: 'bd-svg',
    nodes: 'bd-nodes',
    'resize-layer': 'bd-resize-layer',
  };
  const scope = root || bdGetActiveBoardRoot();
  return scope?.querySelector?.(`[data-bd-role="${role}"]`)
    || document.querySelector(`[data-bd-role="${role}"]`)
    || document.getElementById(idMap[role] || role);
}

function _bdCardPreviewShapeStyle(shape, radius) {
  const nextRadius = Math.max(0, +radius || 0);
  if (shape === 'ellipse') return `border-radius:999px / 70%;`;
  // 雲型プレビュー: 実カードは Catmull-Rom 曲線で描く滑らかな雲型。
  // 小サイズのプレビューでは山を 4 つに集約し、角を丸く見せるため peak/valley
  // を control point 的な位置に置く。底面は緩いカーブで膨らませる。
  if (shape === 'cloud') return 'border-radius:0;clip-path:polygon(0% 55%, 8% 30%, 20% 40%, 30% 15%, 45% 30%, 55% 10%, 70% 30%, 80% 15%, 92% 35%, 100% 55%, 92% 78%, 78% 90%, 60% 80%, 45% 95%, 28% 85%, 12% 92%, 3% 75%);';
  // もやもやプレビュー: 実カードはごく緩やかな波状で楕円に近い。border-radius で
  // ベース形状を楕円に寄せ、clip-path で軽い波打ちを表現する。山の数は 6 程度。
  if (shape === 'fluffy') return 'border-radius:999px / 60%;clip-path:polygon(50% 3%, 70% 8%, 88% 16%, 96% 30%, 92% 50%, 96% 70%, 88% 84%, 70% 92%, 50% 97%, 30% 92%, 12% 84%, 4% 70%, 8% 50%, 4% 30%, 12% 16%, 30% 8%);';
  // トゲ型 (直線) プレビュー: 4 方向スパイク + 中間に浅い谷を配置して 8 点で表現。
  // 実カードと同じ基本形だが、プレビュー縦横比に合わせて peak を中心寄りに調整。
  if (shape === 'thorn') return 'border-radius:0;clip-path:polygon(50% 0%, 62% 32%, 100% 50%, 62% 68%, 50% 100%, 38% 68%, 0% 50%, 38% 32%);';
  // トゲ型 (曲線) プレビュー: 実カードは各 peak-valley 間に内側へへこむ中間点を
  // 挟むため、プレビューも 12 点でくぼみを 1 点ずつ付加して爆発型を近似する。
  if (shape === 'thorn-curve') return 'border-radius:0;clip-path:polygon(50% 4%, 60% 26%, 78% 22%, 96% 50%, 78% 78%, 60% 74%, 50% 96%, 40% 74%, 22% 78%, 4% 50%, 22% 22%, 40% 26%);';
  if (shape === 'octagon') return 'border-radius:0;clip-path:polygon(12% 0%, 88% 0%, 100% 12%, 100% 88%, 88% 100%, 12% 100%, 0% 88%, 0% 12%);';
  if (shape === 'accent-card') return `border-radius:${Math.min(nextRadius, 8)}px;border-left-width:5px;border-left-style:solid;`;
  if (shape === 'pill') return 'border-radius:999px;';
  return `border-radius:${nextRadius}px;`;
}

function _bdIsPathPreviewShape(shape) {
  return shape === 'cloud' || shape === 'thorn' || shape === 'thorn-curve' || shape === 'fluffy';
}

function _bdPreviewPathData(pathStr) {
  return String(pathStr || '').replace(/^path\(['"]?/, '').replace(/['"]?\)$/, '');
}

function _bdCardPreviewPathData(shape, style) {
  const w = 120;
  const h = 64;
  const opts = {
    bumpW: Number.isFinite(+style.cloudBumpWidth) ? +style.cloudBumpWidth : 40,
    bumpH: Number.isFinite(+style.cloudBumpHeight) ? +style.cloudBumpHeight : 16,
    sideW: Number.isFinite(+style.cloudSideWidth) ? +style.cloudSideWidth : 12,
    offset: Number.isFinite(+style.cloudOffset) ? +style.cloudOffset : 0.5,
    radius: Number.isFinite(+style.borderRadius) ? +style.borderRadius : 6,
    subWidth: Number.isFinite(+style.cloudSubWidthRatio) ? +style.cloudSubWidthRatio : 0,
    subHeight: Number.isFinite(+style.cloudSubHeightRatio) ? +style.cloudSubHeightRatio : 0,
  };
  const fn = shape === 'thorn-curve' ? (typeof _bdThornCurveClipPath === 'function' ? _bdThornCurveClipPath : null)
           : shape === 'thorn' ? (typeof _bdThornClipPath === 'function' ? _bdThornClipPath : null)
           : shape === 'fluffy' ? (typeof _bdFluffyClipPath === 'function' ? _bdFluffyClipPath : null)
           : (typeof _bdCloudClipPath === 'function' ? _bdCloudClipPath : null);
  const generated = fn ? fn(w, h, opts) : '';
  return { d: _bdPreviewPathData(generated), w, h };
}

function _bdCardPathShapePreviewHtml(style, common) {
  const shape = style.shape || 'cloud';
  const path = _bdCardPreviewPathData(shape, style);
  if (!path.d) return '';
  const fill = _bdPresetSafeCssColor(style.bgColor, 'var(--bg4)');
  const borderColor = _bdPresetSafeCssColor(style.borderColor, 'rgba(148,163,184,0.55)');
  const textColor = _bdPresetSafeCssColor(style.textColor, 'var(--fg)');
  const borderWidth = _bdPresetClampedNumber(style.borderWidth, 0, 0, 24);
  const strokeAttrs = borderWidth > 0
    ? `stroke="${_bdEscAttr(borderColor)}" stroke-opacity="${_bdNormalizeStyleOpacity(style.borderOpacity, 1)}" stroke-width="${borderWidth * 2}"`
    : 'stroke="none"';
  const joinAttrs = shape === 'thorn' || shape === 'thorn-curve'
    ? 'stroke-linejoin="miter" stroke-miterlimit="40"'
    : 'stroke-linejoin="round"';
  return `<span class="bd-style-card-preview bd-style-card-preview--path-shape" style="background:transparent;color:${_bdEscAttr(textColor)};border:0;border-radius:0;overflow:visible;position:relative;font-weight:${style.fontBold ? '700' : '500'};font-style:${style.fontItalic ? 'italic' : 'normal'};${common.fontCss}${common.shadowCss}"><svg class="bd-style-card-preview-shape" viewBox="0 0 ${path.w} ${path.h}" preserveAspectRatio="none" overflow="visible" aria-hidden="true" focusable="false"><path d="${_bdEscAttr(path.d)}" fill="${_bdEscAttr(fill)}" fill-opacity="${_bdNormalizeStyleOpacity(style.bgOpacity, 1)}" ${strokeAttrs} ${joinAttrs} paint-order="stroke fill"/></svg><span class="bd-style-card-preview-text">Aa</span></span>`;
}

// テキストフチを text-shadow の多方向重ねで擬似描画する。
// - 外周 60 方向 (半径 w): 滑らかな円形フチの輪郭を作る
// - 中周 24 方向 (半径 w × 0.66): 太いフチの内側を埋める (w ≥ 2 のとき)
// - 内周 12 方向 (半径 w × 0.33): さらに中心寄りを埋めて中抜けを防ぐ (w ≥ 3 のとき)
// - 各影に 0.15px の極小 blur: ピクセル境界の離散感だけ吸収し、視覚的ボケは感じない
function _bdTextOutlineShadow(width, color) {
  const w = Math.max(0, +width || 0);
  if (w <= 0 || !color) return '';
  const shadows = [];
  const blur = '0.15px';
  const rings = [
    { steps: 60, radius: w, offset: 0 },
  ];
  if (w >= 2) rings.push({ steps: 24, radius: w * 0.66, offset: Math.PI / 24 });
  if (w >= 3) rings.push({ steps: 12, radius: w * 0.33, offset: 0 });
  for (const r of rings) {
    for (let i = 0; i < r.steps; i++) {
      const rad = (i * 2 * Math.PI) / r.steps + r.offset;
      const dx = (Math.cos(rad) * r.radius).toFixed(2);
      const dy = (Math.sin(rad) * r.radius).toFixed(2);
      shadows.push(`${dx}px ${dy}px ${blur} ${color}`);
    }
  }
  return shadows.join(', ');
}

function _bdCardStylePreviewHtml(style) {
  if (!style) return '<span class="bd-style-card-preview"></span>';
  const bgColor = _bdPresetSafeCssColor(style.bgColor, 'var(--bg4)');
  const textColor = _bdPresetSafeCssColor(style.textColor, 'var(--fg)');
  const borderColor = _bdPresetSafeCssColor(style.borderColor, 'rgba(148,163,184,0.55)');
  const borderWidth = _bdPresetClampedNumber(style.borderWidth, 0, 0, 24);
  // 文字フチはスタイルの textStrokeWidth をそのまま使う (実カードと同じ比率感)。
  // フォントサイズは CSS 側 (`.bd-style-card-preview` / `-large` / `-list-preview` /
  // `.bd-style-editor-preview`) で箇所ごとに制御する。インラインで font-size を入れると
  // CSS を上書きしてスタイル管理ダイアログ等の大型プレビューが小さくなる副作用が出る。
  const strokeWidth = _bdPresetClampedNumber(style.textStrokeWidth, 0, 0, 12);
  const strokeColor = _bdPresetSafeCssColor(style.textStrokeColor, 'transparent');
  const shapeStyle = _bdCardPreviewShapeStyle(style.shape || 'rect', style.borderRadius);
  const textShadow = strokeWidth > 0 ? _bdTextOutlineShadow(strokeWidth, strokeColor) : '';
  const shadowCss = textShadow ? `text-shadow:${_bdEscAttr(textShadow)};` : '';
  const safeFontFamily = _bdPresetSafeFontFamily(style.fontFamily);
  const fontCss = safeFontFamily ? `font-family:${_bdEscAttr(safeFontFamily)};` : '';
  if (_bdIsPathPreviewShape(style.shape || '')) {
    const pathHtml = _bdCardPathShapePreviewHtml(style, { fontCss, shadowCss });
    if (pathHtml) return pathHtml;
  }
  return `<span class="bd-style-card-preview" style="background:${_bdEscAttr(_bdColorWithOpacity(bgColor, style.bgOpacity))};color:${_bdEscAttr(textColor)};border:${borderWidth}px solid ${_bdEscAttr(_bdColorWithOpacity(borderColor, style.borderOpacity))};${shapeStyle}font-weight:${style.fontBold ? '700' : '500'};font-style:${style.fontItalic ? 'italic' : 'normal'};${fontCss}${shadowCss}">Aa</span>`;
}

function _bdLineStylePreviewHtml(style) {
  if (!style) return '<span class="bd-style-line-preview-empty"></span>';
  const color = _bdPresetSafeCssColor(style.color, 'var(--accent)');
  const sourceStrokeWidth = typeof _bdNormalizeLineWidth === 'function'
    ? _bdNormalizeLineWidth(style.width, 2)
    : _bdPresetClampedNumber(style.width, 2, 0, 200);
  // 200pxまでの保存値を保持したまま、20px高のプレビューへ同率縮小する。
  const geometry = typeof _bdArrowMarkerGeometry === 'function'
    ? _bdArrowMarkerGeometry(sourceStrokeWidth)
    : { axisLength: 14, crossSpan: Math.max(8, sourceStrokeWidth + 8), refX: 3, refY: Math.max(8, sourceStrokeWidth + 8) / 2 };
  const previewScale = Math.min(1, 12 / Math.max(12, geometry.crossSpan));
  const strokeWidth = sourceStrokeWidth * previewScale;
  const dash = style.style === 'dashed' ? 'stroke-dasharray="6 3"' : '';
  // v0.5.320: 旧 free-bezier → curve、orthogonal-curve → orthogonal に統合。
  // 直角線のコーナー半径 >0 ならプレビューでも角丸表示。
  const rawPath = style.pathType;
  const pathType = (rawPath === 'straight' || style.straight) ? 'straight'
    : (rawPath === 'orthogonal' || rawPath === 'orthogonal-curve') ? 'orthogonal'
    : 'curve';
  const corner = Number.isFinite(+style.cornerRadius) ? +style.cornerRadius : (rawPath === 'orthogonal-curve' ? 12 : 0);
  const d = pathType === 'orthogonal'
    ? (corner > 0 ? 'M6,14 L24,14 Q28,14 28,10 Q28,6 32,6 L50,6' : 'M6,14 L28,14 L28,6 L50,6')
    : pathType === 'straight'
      ? 'M6,10 L50,10'
      : 'M6,14 C18,4 38,4 50,14';
  const markerAxisLength = geometry.axisLength * previewScale;
  const markerCrossSpan = geometry.crossSpan * previewScale;
  const refX = geometry.refX * previewScale;
  const refY = geometry.refY * previewScale;
  const markerId = `bd-preview-arrow-${Math.random().toString(36).slice(2, 8)}`;
  const pathId = `bd-preview-path-${Math.random().toString(36).slice(2, 8)}`;
  const colorOpacity = _bdNormalizeStyleOpacity(style.colorOpacity, 1);
  const marker = `<marker id="${markerId}" markerWidth="${markerAxisLength}" markerHeight="${markerCrossSpan}" refX="${refX}" refY="${refY}" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0,0 L${Math.max(0, markerAxisLength - previewScale)},${refY} L0,${markerCrossSpan} Z" fill="${_bdEscAttr(color)}" fill-opacity="${colorOpacity}"/></marker>`;
  const markerAttrs = strokeWidth > 0 ? [
    (style.arrow === 'start' || style.arrow === 'both') ? `marker-start="url(#${markerId})"` : '',
    (style.arrow === 'end' || style.arrow === 'both') ? `marker-end="url(#${markerId})"` : '',
  ].filter(Boolean).join(' ') : '';
  // Phase 6: textVisible=true なら「Aa」サンプル文字を表示
  const textVisible = style.textVisible !== undefined ? !!style.textVisible : true;
  const textAlongPath = !!style.textAlongPath;
  const textShadowWidth = _bdPresetClampedNumber(style.textShadowWidth, 0, 0, 12);
  const textShadowColor = _bdPresetSafeCssColor(style.textShadowColor, '');
  const labelTextColor = _bdPresetSafeCssColor(style.labelTextColor, 'var(--fg2)');
  const labelBgColor = _bdPresetSafeCssColor(style.labelBgColor, '');
  const labelBorderColor = _bdPresetSafeCssColor(style.labelBorderColor, '');
  const labelBorderWidth = _bdPresetClampedNumber(style.labelBorderWidth, 0, 0, 12);
  let labelSvg = '';
  if (textVisible) {
    const strokeAttr = textShadowWidth > 0
      ? `paint-order="stroke" stroke="${_bdEscAttr(textShadowColor)}" stroke-width="${textShadowWidth * 2}" stroke-linejoin="round"`
      : '';
    const safeFontFamily = _bdPresetSafeFontFamily(style.fontFamily);
    const fontAttr = safeFontFamily ? `style="font-family:${_bdEscAttr(safeFontFamily)};"` : '';
    if (textAlongPath) {
      labelSvg = `<text text-anchor="middle" dominant-baseline="middle" fill="${_bdEscAttr(labelTextColor)}" font-size="9" ${fontAttr} ${strokeAttr}><textPath href="#${pathId}" startOffset="50%">Aa</textPath></text>`;
    } else {
      // HTML ラベルと揃えて background / 枠線もプレビューに反映する。
      // 背景 rect → 枠線 rect → テキスト (上から重ねる) の順で <g>。
      const rectW = 14, rectH = 12;
      const rectX = 28 - rectW / 2, rectY = 12 - rectH / 2 - 0.5;
      const bgRect = labelBgColor
        ? `<rect x="${rectX}" y="${rectY}" width="${rectW}" height="${rectH}" rx="2" ry="2" fill="${_bdEscAttr(labelBgColor)}" />`
        : '';
      const borderRect = (labelBorderColor && labelBorderWidth > 0)
        ? `<rect x="${rectX}" y="${rectY}" width="${rectW}" height="${rectH}" rx="2" ry="2" fill="none" stroke="${_bdEscAttr(labelBorderColor)}" stroke-width="${labelBorderWidth}" />`
        : '';
      labelSvg = `${bgRect}${borderRect}<text x="28" y="12" text-anchor="middle" dominant-baseline="middle" fill="${_bdEscAttr(labelTextColor)}" font-size="9" ${fontAttr} ${strokeAttr}>Aa</text>`;
    }
  }
  return `<svg width="62" height="20" viewBox="0 0 56 20" fill="none" xmlns="http://www.w3.org/2000/svg"><defs>${marker}</defs><path id="${pathId}" d="${d}" stroke="${_bdEscAttr(color)}" stroke-opacity="${colorOpacity}" stroke-width="${strokeWidth}" ${dash} stroke-linecap="${style.arrow ? 'butt' : 'round'}" stroke-linejoin="round" ${markerAttrs}/>${labelSvg}</svg>`;
}

function _bdStylePickerLargePreviewHtml(kind, style) {
  if (kind === 'card') return _bdCardStylePreviewHtml(style).replace('bd-style-card-preview', 'bd-style-card-preview bd-style-card-preview-large');
  return _bdLineStylePreviewHtml(style).replace('<svg ', '<svg class="bd-style-line-preview-large" ');
}
