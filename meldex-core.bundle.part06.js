}, true);

// ============================================================
// 確認ダイアログ（モーダル）
// ============================================================
let _showConfirmDialogSeq = 0;
function showConfirmDialog(message, onOk, onCancel) {
  const focusReturnTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialogId = 'show-confirm-dialog-' + (++_showConfirmDialogSeq);
  if (typeof window.GBUI?.createModal !== 'function') {
    throw new Error('確認ダイアログを初期化できませんでした。');
  }

  const body = document.createElement('div');
  body.id = dialogId + '-body';
  body.className = 'modal-body show-confirm-dialog-body';
  body.dataset.e2eId = 'show-confirm-dialog-body';
  body.textContent = String(message ?? '');

  const buttonRow = document.createElement('div');
  buttonRow.className = 'btn-row show-confirm-dialog-actions';
  buttonRow.dataset.e2eId = 'show-confirm-dialog-actions';

  // 2026-08-13: 133ダイアログ統一で外枠が旧 .modal から共通の .gb-modal へ変わり、
  // .modal button 側にしか無かった見た目（パディング・枠線・サイズ）が当たらなくなって
  // いた。cancel-btn/ok-btn/primary は既存のE2E・呼び出し側が参照するクラス名なので残し、
  // 見た目は他の共通ダイアログ（例: db-template-editor-ui の cancel/save ボタン）と揃える
  // 共通ボタンクラスを追加する。
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gb-btn gb-btn-sm cancel-btn';
  cancelBtn.dataset.e2eId = 'show-confirm-dialog-cancel';
  cancelBtn.textContent = 'キャンセル';

  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'gb-btn gb-btn-sm gb-btn-primary primary ok-btn';
  okBtn.dataset.e2eId = 'show-confirm-dialog-ok';
  okBtn.textContent = 'OK';

  buttonRow.append(cancelBtn, okBtn);
  let confirmed = false;
  const modalApi = window.GBUI.createModal({
    id: dialogId,
    title: '確認',
    body,
    footer: buttonRow,
    variant: 'standard',
    extraClass: 'show-confirm-dialog',
    geometryKey: 'show-confirm-dialog',
    initialFocus: okBtn,
    returnFocus: focusReturnTarget || undefined,
    closeLabel: '確認を閉じる',
    closeOnEsc: true,
    closeOnOverlay: true,
    onClose: () => {
      if (confirmed) onOk?.();
      else onCancel?.();
    },
  });
  const { overlay, modal } = modalApi;
  overlay.classList.add('modal-overlay');
  overlay.dataset.e2eId = 'show-confirm-dialog-overlay';
  overlay.dataset.confirmDialog = '1';
  overlay._showConfirmDialogApi = modalApi;
  modal.dataset.e2eId = 'show-confirm-dialog';
  modal.setAttribute('role', 'alertdialog');
  modal.setAttribute('aria-label', '確認');
  modal.setAttribute('aria-describedby', dialogId + '-body');
  okBtn.addEventListener('click', () => {
    confirmed = true;
    modalApi.close('submit');
  });
  cancelBtn.addEventListener('click', () => modalApi.close('cancel'));
  modalApi.open();
  return overlay;
}

// ============================================================
// contentEditable外クリック時の即時blur（2回クリック問題の回避）
// ============================================================
// WebView2/Chromiumでは、contentEditable要素にフォーカスがある状態で
// その外をクリックすると、最初のクリックがフォーカス解除に消費され、
// ターゲットのクリックハンドラが動作しない。
// capture phaseでblurを先に実行することで、1回のクリックで操作可能にする。
function _focusedContentEditableHost(active = document.activeElement) {
  if (!active || active === document.body || active === document.documentElement) return null;
  if (active.contentEditable === 'true' || active.contentEditable === 'plaintext-only' || active.isContentEditable) {
    return active.closest?.('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable]:not([contenteditable="false"])') || active;
  }
  return null;
}

document.addEventListener('pointerdown', (e) => {
  const focused = _focusedContentEditableHost();
  // スマホのボード本文では、書式の選択中に編集を確定しない。
  if (focused && window.MeldexCloudMobileEditBar?.isBoardFormatTarget?.(focused, e.target)) return;
  if (focused && !focused.contains(e.target)) focused.blur();
}, true);

// Export for ES module usage (optional)
if (typeof window !== 'undefined') {
  window.CF = {
    API_BASE, apiFetch, apiPost, apiPut,
    esc, formatFileSize, showStatus, getCssVar, rgbToHex,
    LUCIDE, lucide, fileTypeIcon, replaceIcons,
    FILE_TYPE_LABELS, NATIVE_TYPES, PALETTE_COLORS, PALETTE_BG_COLORS,
    inheritParentTheme, loadThemeFromServer,
    positionPopup,
    initIframeMarkup, initStandaloneMarkup, createMarkupToolbar,
  };
}

function enableCheckboxDragToggle(container, scopeSelector) {
  if (!container || container._cbDragToggleInstalled) return;
  container._cbDragToggleInstalled = true;
  container.addEventListener('pointerdown', (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb || cb.disabled) return;
    if (scopeSelector && !cb.closest(scopeSelector)) return;
    const newState = !cb.checked;
    cb.checked = newState;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    container._cbDragState = { checked: newState };
    e.preventDefault();
    // pointerdown で手動トグル済みのため、同じチェックボックスへ届く後続の
    // ネイティブ click（既定のトグル動作）を1回だけ打ち消す。
    // これが無いと「pointerdownでON→clickでOFF」と往復し、クリックで切り替わらなくなる
    const suppressClick = (clickEv) => {
      // チェックボックス本体だけでなく、包んでいる label 経由の activation も打ち消す
      // （チェックボックスで押してラベル上で離した場合の二重トグル防止）
      const label = cb.closest('label');
      if (clickEv.target !== cb && !(label && label.contains(clickEv.target))) return;
      clickEv.preventDefault();
      clickEv.stopImmediatePropagation();
    };
    document.addEventListener('click', suppressClick, true);
    const onUp = () => {
      delete container._cbDragState;
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      // click は pointerup の後・同一タスク内で配送されるため、打ち消しは次のタスクで解除する
      setTimeout(() => document.removeEventListener('click', suppressClick, true), 0);
    };
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
  container.addEventListener('pointerover', (e) => {
    if (!container._cbDragState) return;
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb || cb.disabled) return;
    if (scopeSelector && !cb.closest(scopeSelector)) return;
    if (cb.checked === container._cbDragState.checked) return;
    cb.checked = container._cbDragState.checked;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
document.addEventListener('DOMContentLoaded', () => {
  enableCheckboxDragToggle(document.body, '.modal-overlay');
}, { once: true });

// ================================================================
// メニュー項目の共通アイコン対応表（2026-11-24）
// メインメニュー・右クリックメニューで、同じ操作には同じアイコンを出すための単一正本。
// 項目側でアイコンを指定していない時だけ、表示名（末尾の「...」「（N件）」等を除いた形）で引く。
// 表にない名前（ファイル名・タグ名など利用者のデータ）には何も足さない。
// ICONLESS は「意図してアイコンを付けない」項目（状態の選択肢・空の印）。
// 対応表は app/tests/test_meldex_menu_icons.py が全メニュー定義と突き合わせる。
// ================================================================
(function () {
  const ICONS = Object.freeze({
    '新規作成': 'plus',
    '検索・置換': 'replace',
    '検索': 'search',
    '開く': 'folderOpen',
    '現在のフォルダを開く': 'folderOpen',
    'Markdownファイルを開く': 'fileText',
    'スライドショー': 'image',
    '表示設定': 'eye',
    'オプションを表示': 'slidersHorizontal',
    'フォルダツリーで表示': 'folderTree',
    'バージョン管理': 'gitBranch',
    'バージョンを保存': 'save',
    'パスをコピー': 'copy',
    'リンクをコピー': 'link',
    'URLをコピー': 'link',
    '移動…': 'folderInput',
    'リンクファイルを作成…': 'link',
    '独立コピーを作成…': 'copyPlus',
    '元ファイルを表示': 'fileSearch',
    'このリンクファイルを外す': 'unlink',
    'リンクファイルとして貼り付け': 'clipboardPaste',
    'Markdownをコピー': 'copy',
    '最近使ったファイル': 'clock',
    '閉じる': 'x',
    '別名で保存': 'save',
    '名前を付けて保存': 'save',
    'ファイルを複製': 'copyPlus',
    'ファイルを削除': 'trash2',
    '印刷': 'printer',
    'CSVからインポート': 'import',
    'Excelからインポート': 'import',
    '旧シナリオからインポート': 'import',
    'シフト表を取り込む': 'import',
    'Excelからシナリオを作成': 'fileSpreadsheet',
    'CSVとして保存': 'download',
    'Excelとして保存': 'download',
    'HTMLとして保存': 'download',
    'Markdownとして保存': 'download',
    'Wordとして保存': 'download',
    'シナリオ形式として保存': 'download',
    '勤怠CSVとして保存': 'download',
    '辞書ファイルを出力': 'download',
    'シフト、実績、作業予定を書き出す': 'download',
    'PNG画像として保存': 'image',
    '画像（PNG）として保存': 'image',
    'SVG画像として保存': 'image',
    'B-MANGAへ送信': 'send',
    'CLIP STUDIO PAINTへ送信': 'send',
    'アーカイブ管理': 'archive',
    'シートに変換': 'db',
    'シートから一括読込': 'db',
    'テンプレート': 'layoutTemplate',
    'シートテンプレート': 'layoutTemplate',
    'ノートテンプレート': 'layoutTemplate',
    '新規トピックのノートテンプレート': 'layoutTemplate',
    'テンプレートに登録': 'bookmarkPlus',
    '現在のノートからテンプレートを作成': 'layoutTemplate',
    '現在のシナリオからテンプレートを作成': 'layoutTemplate',
    '現在のシートからテンプレートを作成': 'layoutTemplate',
    '現在のボードからテンプレートを作成': 'layoutTemplate',
    'シート横断検索': 'databaseSearch',
    '整合性検証': 'shieldCheck',
    '検証ルール管理': 'listChecks',
    '列の表示と順序': 'columns',
    '列を追加': 'columns',
    '行を追加': 'rows3',
    '公開設定': 'globe',
    '公開を更新': 'refreshCw',
    '新規イベント': 'calendarPlus',
    '同期設定': 'calendarSync',
    '新規リンクトピック: ノート': 'link2',
    '新規リンクトピック: シート': 'link2',
    '新規リンクトピック: ボード': 'link2',
    '既存ファイルへのリンクトピック': 'link2',
    'ツール': 'wrench',
    '重複ファイルを検出': 'scanSearch',
    'このフォルダで重複検出': 'scanSearch',
    '画像インデックスを作成': 'fileSearch',
    'このフォルダのインデックス作成': 'fileSearch',
    'この階層を閉じる': 'chevronsDownUp',
    'リネーム': 'pencil',
    'パスを変更': 'folderPen',
    'ワークスペースの管理': 'settings',
    'システム保護': 'shield',
    'プロパティ': 'info',
    'チャットを開く': 'messageSquare',
    '比較': 'columns',
  });
  // 色見本が先頭に付く行（色設定）は色見本をアイコンとして扱う。読み込み中の一時表示は付けない。
  const ICONLESS = Object.freeze(new Set(['(なし)', '（なし）', '設定する', '解除する', 'OS メニュー 読み込み中']));

  function normalizeLabel(label) {
    let text = String(label ?? '').replace(/\s+/g, ' ').trim();
    text = text.replace(/^[✓✔]\s*/, '');
    text = text.replace(/(?:\.\.\.|…)$/, '').trim();
    text = text.replace(/\s*[（(][^（）()]*(?:件|枚)[）)]$/, '').trim();
    return text;
  }

  function resolve(label) {
    const key = normalizeLabel(label);
    if (!key || ICONLESS.has(key)) return '';
    return ICONS[key] || '';
  }

  // 既に描画済みのメニューで、アイコンの無い項目へ対応表のアイコンを足す。
  // 位置合わせの共通処理（positionPopup / clampPopupToViewport）から呼ばれる。何度呼んでもよい。
  function decorate(menu) {
    if (!menu?.querySelectorAll || typeof lucide !== 'function') return;
    if (!menu.matches?.('.gb-context-menu, .ab-dropdown') && !menu.querySelector?.('.gb-context-menu-item')) return;
    menu.querySelectorAll('.gb-context-menu-item, .ab-dropdown-item').forEach((row) => {
      if (row.dataset.menuIconResolved === '1') return;
      row.dataset.menuIconResolved = '1';
      if (row.querySelector('svg, img, .menu-icon, [data-icon], .gb-color-swatch')) return;
      const labelEl = row.querySelector('.menu-label');
      const name = resolve(labelEl ? labelEl.textContent : row.textContent);
      if (!name) return;
      const icon = document.createElement('span');
      icon.className = 'menu-icon';
      icon.dataset.menuIconSource = 'shared';
      icon.innerHTML = lucide(name, 14);
      row.insertBefore(icon, row.firstChild);
    });
  }

  if (typeof window !== 'undefined') {
    window.MeldexMenuIcons = Object.freeze({ icons: ICONS, iconless: ICONLESS, normalizeLabel, resolve, decorate });
  }
})();

// アノテートの塗りの透け具合（2026-11-27）。以前の塗り（投げ縄・矩形塗り・円形塗り）は、保存した
// 不透明度に0.4（描画中は0.2）を掛けて必ず半透明で描いていた。新しい塗りは data.opacityModel に
// 'color-alpha-v1' を持ち、色そのものの不透明度（共通カラーパレットで選ぶ）だけで描く。
// 印のない既存の塗りは、以前と同じ見た目のまま描く（読む時に解釈し、保存し直さない）。
const MELDEX_ANNOTATION_OPACITY_MODEL = 'color-alpha-v1';
const _MELDEX_ANNOTATION_FILL_TYPES = new Set(['lasso', 'rect', 'ellipse-fill']);
function _annotationUsesColorAlpha(data) {
  return !!data && typeof data === 'object' && data.opacityModel === MELDEX_ANNOTATION_OPACITY_MODEL;
}
function _annotationFillOpacity(data, opacity, preview) {
  const value = _normalizeCoreAnnotationOpacity(opacity, 1);
  return _annotationUsesColorAlpha(data) ? value : value * (preview ? 0.2 : 0.4);
}
function _annotationColorAlpha(color) {
  if (typeof parseColorToHexAlpha === 'function') return parseColorToHexAlpha(color).alpha;
  const match = /^#(?:[0-9a-f]{6})([0-9a-f]{2})$/i.exec(String(color || '').trim());
  return match ? parseInt(match[1], 16) / 255 : 1;
}
function _annotationColorWithAlpha(color, alpha) {
  const value = Math.max(0, Math.min(1, Number(alpha)));
  if (typeof parseColorToHexAlpha === 'function' && typeof hexAlphaToRgba === 'function') {
    const parsed = parseColorToHexAlpha(color);
    if (/^#[0-9a-f]{6}$/i.test(parsed.hex)) return hexAlphaToRgba(parsed.hex.toLowerCase(), Math.round(value * 1000) / 1000);
  }
  return color;
}
function _parseCoreAnnotationData(row) {
  const raw = row?.data;
  if (raw && typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw || '{}'); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}
// 描いた後の色の変更（右クリックの「色...」）で、パレットに最初に出す色。今の見た目の透け具合を色に含める。
function _annotationRecolorInitialColor(row) {
  const data = _parseCoreAnnotationData(row);
  const opacity = _normalizeCoreAnnotationOpacity(row?.opacity, 1);
  const color = row?.color || '#c48080';
  if (row?.type === 'marker') return _annotationColorWithAlpha(color, _annotationColorAlpha(color) * opacity * 0.5);
  // 以前の文字のハイライトは色を42%に薄めて描いていた
  if (row?.type === 'highlight' && !_annotationUsesColorAlpha(data)) return _annotationColorWithAlpha(color, _annotationColorAlpha(color) * 0.42);
  if (_MELDEX_ANNOTATION_FILL_TYPES.has(row?.type) && !_annotationUsesColorAlpha(data)) {
    return _annotationColorWithAlpha(color, _annotationColorAlpha(color) * opacity * 0.4);
  }
  return color;
}
// 色の変更で保存する差分。以前のマーカーは通常の線（stroke）へ、以前の塗りは色の不透明度で描く形へ移す
// （保存し直すのは利用者が色を変えたこの時だけ）。どちらも見た目の透け具合は色に引き継ぐ。
function _annotationRecolorUpdate(row, color) {
  const data = _parseCoreAnnotationData(row);
  if (row?.type === 'marker') return { type: 'stroke', color, opacity: 1, data: { ...data, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL } };
  if (row?.type === 'highlight' && !_annotationUsesColorAlpha(data)) {
    return { color, opacity: 1, data: { ...data, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL } };
  }
  if (_MELDEX_ANNOTATION_FILL_TYPES.has(row?.type) && !_annotationUsesColorAlpha(data)) {
    return { color, opacity: 1, data: { ...data, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL } };
  }
  return { color };
}
// 色を選んでいる間の見た目（保存は閉じた時）。row は色を変えた後の行。
function _paintAnnotationRecolorPreview(el, row) {
  if (!el || !row) return;
  const data = _parseCoreAnnotationData(row);
  const opacity = _normalizeCoreAnnotationOpacity(row.opacity, 1);
  const parts = el.matches?.('path,polygon,rect,ellipse') ? [el] : [...(el.querySelectorAll?.('path,polygon,rect,ellipse') || [])];
  parts.forEach(part => {
    part.setAttribute('stroke', row.color);
    part.setAttribute('stroke-opacity', String(row.type === 'marker' ? opacity * 0.5 : opacity));
    const fill = part.getAttribute('fill');
    if (fill && fill !== 'none') {
      part.setAttribute('fill', row.color);
      part.setAttribute('fill-opacity', String(_annotationFillOpacity(data, opacity, false)));
    }
  });
}
if (typeof window !== 'undefined') {
  Object.assign(window, { MELDEX_ANNOTATION_OPACITY_MODEL, _annotationUsesColorAlpha, _annotationFillOpacity,
    _annotationColorWithAlpha, _annotationRecolorInitialColor, _annotationRecolorUpdate, _paintAnnotationRecolorPreview });
}
