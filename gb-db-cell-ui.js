/* 値セルUI・ドロップダウン共通 — gb-database.js から分離 */

function _cellUiValueToString(value) {
  return value == null ? '' : String(value);
}

function _cellUiIsComposing(e) {
  return !!(e && (e.isComposing || e.keyCode === 229));
}

function _cellUiConsumeImeBoundaryKey(e) {
  if (!e) return false;
  const justEnded = e.target?.dataset?.dbImeJustEnded === '1'
    || e.currentTarget?.dataset?.dbImeJustEnded === '1';
  if (!justEnded) return false;
  if (['Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'Spacebar', 'Escape'].includes(e.key)) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
  }
  return true;
}

function _cellUiNormalizePath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function _dbCellInteractiveE2eToken(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'item';
}

function _dbCellInteractiveE2eId(kind, entityPath, propName, value) {
  return [
    'db-cell',
    _dbCellInteractiveE2eToken(kind),
    _dbCellInteractiveE2eToken(entityPath),
    _dbCellInteractiveE2eToken(propName),
    _dbCellInteractiveE2eToken(value),
  ].join('-');
}

function _dbApplyCellInteractiveLinkA11y(link, kind, entityPath, propName, value) {
  if (!link) return;
  link.dataset.e2eId = _dbCellInteractiveE2eId(kind, entityPath, propName, value);
  link.setAttribute('aria-label', `${propName || 'URL'}を開く`);
}

function _cellUiDbPathForEntity(entityPath) {
  if (typeof _dbPathFromEntityPath === 'function') return _dbPathFromEntityPath(entityPath);
  const parts = _cellUiNormalizePath(entityPath).split('/');
  parts.pop();
  return parts.join('/');
}

function _cellUiEntityNameFromPath(entityPath) {
  const leaf = _cellUiNormalizePath(entityPath).split('/').pop() || '';
  return leaf.replace(/\.(md|json)$/i, '');
}

function _cellUiCssEscapeAttr(value) {
  return MeldexEscape.cssIdent(value);
}

function _cellUiResolveRenderedCell(editedTd, entityPath, propName, root) {
  if (editedTd?.isConnected) return editedTd;
  const entityName = editedTd?.closest?.('tr')?.dataset?.entityName || _cellUiEntityNameFromPath(entityPath);
  if (!entityName || !propName) return editedTd || null;
  const selector = 'tr[data-entity-name="' + _cellUiCssEscapeAttr(entityName) + '"] td[data-prop-name="' + _cellUiCssEscapeAttr(propName) + '"]';
  const roots = [];
  if (root?.querySelector) roots.push(root);
  const pane = editedTd?.closest?.('.gb-pane');
  if (pane?.querySelector && pane !== root) roots.push(pane);
  roots.push(document);
  for (const candidateRoot of roots) {
    if (candidateRoot !== document && candidateRoot?.isConnected === false) continue;
    const cell = candidateRoot?.querySelector?.(selector);
    if (cell) return cell;
  }
  return editedTd || null;
}

function _cellUiScheduleAfterPaint(task) {
  let ran = false;
  const run = () => {
    if (ran) return;
    ran = true;
    try {
      const result = task?.();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {}
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => setTimeout(run, 0));  // 描画後のタスクで保存を始め、次のフレームを待たない。
    setTimeout(run, 160);
  } else {
    setTimeout(run, 0);
  }
}

async function _cellUiRecoverMutationFailure(dbPath, ctx, error, actionLabel) {
  const detail = error?.message || String(error || '不明なエラー');
  if (typeof showStatus === 'function') showStatus(`${actionLabel || '保存'}に失敗: ${detail}`, true);
  if (!dbPath || typeof selectDatabase !== 'function') return;
  if (typeof _dbEntityCreateIsEditing === 'function' && _dbEntityCreateIsEditing(ctx)) return;
  try {
    await selectDatabase(dbPath, ctx || undefined, { silent: true });
  } catch {}
}

function _cellUiColumnLockMessage(dbPath, propName, ctx) {
  return (typeof checkColumnEditable === 'function') ? checkColumnEditable(dbPath, propName, ctx) : '';
}

function _cellUiWriteBlockedMessage(ctx) {
  if (ctx?.writeBlocked === true) {
    return String(ctx.writeBlockedReason || '閲覧専用のため変更できません');
  }
  if (ctx?.readOnly === true || ctx?.access === 'viewer') {
    return '閲覧専用のため変更できません';
  }
  const dataset = document.body?.dataset || {};
  if (dataset.cloudQuotaBlocked === '1') {
    return 'Dropbox容量が95%を超えているため編集を停止しています';
  }
  if (dataset.cloudReadonly === '1') {
    return '閲覧専用のため変更できません';
  }
  return '';
}

// Cloud/mobile の権限・容量状態はインライン入力開始後にも変化する。入力DOMを保ったまま
// 凍結している間は blur / 外側pointerdownからの確定保存を保留する。
function _cellUiRuntimeReadOnly(element) {
  const grid = element?.closest?.('.entity-props-grid-container, .cloud-mobile-side-drawer-props-grid');
  if (grid?.__MeldexRuntimeReadOnly === true) return true;
  const dataset = document.body?.dataset || {};
  return dataset.cloudQuotaBlocked === '1' || dataset.cloudReadonly === '1';
}

function _cellUiCanAddCandidate(dbPath, propName, ptc, ctx, options = {}) {
  const type = String(ptc?.type || 'text').replace(/_/g, '-');
  if (ptc?.source) return false;
  if (['button', 'formula', 'rollup', 'multi-source-relation', 'chat'].includes(type)) return false;
  if (typeof hidesCandidateStatusUi === 'function' && hidesCandidateStatusUi(dbPath)) return false;
  if (_cellUiWriteBlockedMessage(ctx)) return false;
  if (_cellUiColumnLockMessage(dbPath, propName, ctx)) return false;
  // 値のあるセルへの追加も、ステータス機能のオン・オフにかかわらずできる（ユーザー判断 案A 2026-07-25。
  // 1セル1値は制作管理のシートだけで、上の hidesCandidateStatusUi が止める）。以前はステータス機能がオフだと
  // 拒否していたため、既定のオフのシートでは表から候補値を足せなかった（2026-11-21 利用者報告）。
  return true;
}

// 値のあるセルにも、カーソルを合わせると「＋」を出す（2026-11-19 ユーザー指定。以前は候補値0件の時だけ）。
// 画像・チェックボックス・日付など、1セル1つの値を置き換える型は「…」メニューの操作に任せる。
const _CELL_UI_ADD_WITH_VALUES_TYPES = new Set(['', 'text', 'furigana', 'number', 'url', 'relation', 'multi-relation', 'multi-select', 'multi-user', 'multi-link', 'common-tags']);
function _cellUiShouldShowStandaloneAdd(rawValues, dbPath, propName, ptc, ctx) {
  const type = String(ptc?.type || '').replace(/_/g, '-');
  const hasValues = Array.isArray(rawValues) && rawValues.length > 0;
  if (!hasValues) return _cellUiCanAddCandidate(dbPath, propName, ptc, ctx);
  return _CELL_UI_ADD_WITH_VALUES_TYPES.has(type)
    && _cellUiCanAddCandidate(dbPath, propName, ptc, ctx, { hasExistingValue: true });
}

function _cellUiCanQuickRename(ptc) {
  const type = String(ptc?.type || 'text');
  return type === 'text' || type === 'furigana';
}

function _cellUiIsDeletableCandidate(val, entityPath) {
  if (val?.candidate_index != null) return true;
  if (!val?.file) return false;
  return _cellUiNormalizePath(val.file) !== _cellUiNormalizePath(entityPath);
}

function _cellUiRelationIds(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

async function _cellUiSelfPairRelationContext(dbPath, entityPath, ptc) {
  if (!dbPath || !ptc || ptc.relationDb !== '' || !ptc.pairWith) return null;
  let pivotData = (typeof state !== 'undefined' && state.currentDbPath === dbPath) ? state.pivotData : null;
  if (!pivotData && typeof apiFetch === 'function') {
    try { pivotData = await apiFetch('/pivot?path=' + encodeURIComponent(dbPath)); } catch {}
  }
  const entityName = typeof _dbPivotEntityNameForPath === 'function'
    ? _dbPivotEntityNameForPath(entityPath, pivotData) : _cellUiEntityNameFromPath(entityPath);
  const sourceId = pivotData?.entities?.[entityName]?._id || entityName;
  return { relDb: dbPath, pairPropName: ptc.pairWith, sourceId };
}

function _dbRichEscapeHtml(text) {
  return MeldexEscape.html(text);
}

function _dbRichComparableText(text) {
  return String(text == null ? '' : text)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function _dbRichPlainTextToHtml(text) {
  return _dbRichEscapeHtml(text).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');
}

function _dbRichStyleValueSafe(value) {
  const raw = String(value || '').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase().replace(/\s+/g, '');
  return !lower.includes('url(')
    && !lower.includes('expression(')
    && !lower.includes('javascript:')
    && !lower.includes('behavior:')
    && !raw.includes('<')
    && !raw.includes('>');
}

function _dbRichCopySafeStyles(source, target) {
  if (!source?.style || !target?.style) return;
  const styleProps = [
    'color',
    'backgroundColor',
    'fontSize',
    'fontFamily',
    'fontWeight',
    'fontStyle',
    'webkitTextStrokeColor',
    'webkitTextStrokeWidth',
    'paintOrder',
    'textDecorationLine',
    'textDecorationColor',
    'borderLeft',
    'paddingLeft',
  ];
  styleProps.forEach(prop => {
    const value = source.style[prop];
    if (value && _dbRichStyleValueSafe(value)) target.style[prop] = value;
  });
}

function _dbRichSanitizeHtml(rawHtml) {
  const raw = String(rawHtml || '');
  if (!raw || typeof document === 'undefined') return '';
  const template = document.createElement('template');
  template.innerHTML = raw;
  const out = document.createElement('div');
  const allowedInline = new Set(['span', 'b', 'strong', 'i', 'em', 'u']);
  const blocked = new Set(['script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'svg', 'math']);

  const appendChildren = (source, parent) => {
    Array.from(source.childNodes || []).forEach(node => {
      if (node.nodeType === Node.TEXT_NODE) {
        parent.appendChild(document.createTextNode(node.textContent || ''));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = String(node.tagName || '').toLowerCase();
      if (blocked.has(tag)) return;
      if (tag === 'br') {
        parent.appendChild(document.createElement('br'));
        return;
      }
      if (tag === 'div' || tag === 'p') {
        if (parent.childNodes.length) parent.appendChild(document.createElement('br'));
        appendChildren(node, parent);
        return;
      }
      if (!allowedInline.has(tag)) {
        if (tag === 'font') {
          const cleanFont = document.createElement('span');
          const color = node.getAttribute('color') || '';
          const face = node.getAttribute('face') || '';
          if (_dbRichStyleValueSafe(color)) cleanFont.style.color = color;
          if (_dbRichStyleValueSafe(face)) cleanFont.style.fontFamily = face;
          _dbRichCopySafeStyles(node, cleanFont);
          appendChildren(node, cleanFont);
          if (cleanFont.childNodes.length) parent.appendChild(cleanFont);
          return;
        }
        appendChildren(node, parent);
        return;
      }
      const clean = document.createElement(tag);
      _dbRichCopySafeStyles(node, clean);
      appendChildren(node, clean);
      if (clean.childNodes.length) parent.appendChild(clean);
    });
  };

  appendChildren(template.content, out);
  return out.innerHTML;
}

function _dbRichTextFromSanitizedHtml(sanitizedHtml) {
  if (!sanitizedHtml || typeof document === 'undefined') return '';
  const div = document.createElement('div');
  div.innerHTML = sanitizedHtml;
  const collect = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'br') return ' ';
    const text = Array.from(node.childNodes || []).map(collect).join('');
    return (tag === 'div' || tag === 'p') ? (' ' + text + ' ') : text;
  };
  return collect(div);
}

function _dbRichHtmlForValue(val) {
  const sanitized = _dbRichSanitizeHtml(val?.rich_html || '');
  if (!sanitized) return '';
  const htmlText = _dbRichComparableText(_dbRichTextFromSanitizedHtml(sanitized));
  const valueText = _dbRichComparableText(_cellUiValueToString(val?.value));
  return htmlText && htmlText === valueText ? sanitized : '';
}

function _dbRichHtmlHasFormatting(sanitizedHtml) {
  if (!sanitizedHtml || typeof document === 'undefined') return false;
  const div = document.createElement('div');
  div.innerHTML = sanitizedHtml;
  return !!div.querySelector('[style], b, strong, i, em, u');
}

function _dbRichTextFromEditable(editor) {
  const text = typeof editor?.innerText === 'string' ? editor.innerText : (editor?.textContent || '');
  return String(text || '').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');
}

function _dbRichAppendValuePreview(parent, vals, options = {}) {
  if (!parent) return;
  const sep = options.separator == null ? ', ' : String(options.separator);
  (vals || []).forEach((val, index) => {
    if (index > 0) parent.appendChild(document.createTextNode(sep));
    const richHtml = _dbRichHtmlForValue(val);
    const span = document.createElement('span');
    span.className = richHtml ? 'db-rich-value-preview' : 'db-plain-value-preview';
    if (richHtml) span.innerHTML = richHtml;
    else span.textContent = _cellUiValueToString(val?.value);
    parent.appendChild(span);
  });
}

function _setupCellValueDrag(row, val, entityPath, propName) {
  row.draggable = true;
  row.dataset.cvDragValue = _cellUiValueToString(val.value);
  row.dataset.cvDragEntityPath = entityPath;
  row.dataset.cvDragPropName = propName;
}

function _cellUiAutoLinkScopePath(entityPath) {
  const dbPath = _cellUiDbPathForEntity(entityPath) || ((typeof state !== 'undefined' && state?.currentDbPath) ? state.currentDbPath : '');
  return dbPath || entityPath || '';
}

function _cellUiApplyAutoLinks(el, rawText, entityPath) {
  if (!el || typeof MeldexAutoLink === 'undefined' || String(rawText || '').length < 2) return false;
  MeldexAutoLink.applyToDom(el, _cellUiAutoLinkScopePath(entityPath));
  return !!el.querySelector('.auto-link');
}

function _cellUiClosestFromEvent(e, selector) {
  const target = e?.target;
  return target && typeof target.closest === 'function' ? target.closest(selector) : null;
}

function _cellUiHandleAutoLinkClick(e, entityPath) {
  const al = _cellUiClosestFromEvent(e, '.auto-link');
  if (!al || typeof onAutoLinkClick !== 'function') return false;
  e.stopPropagation();
  if (entityPath && al.dataset.path && typeof _dbOpenConfiguredTarget === 'function') {
    e.preventDefault();
    const path = typeof _resolveAutoLinkPath === 'function' ? _resolveAutoLinkPath(al.dataset.path) : al.dataset.path;
    _dbOpenConfiguredTarget(path, al.textContent, {
      dbPath: _dbPathFromEntityPath(entityPath), sourceEl: al, linkType: al.dataset.linkType || al.dataset.type,
    });
    return true;
  }
  onAutoLinkClick(al, e);
  return true;
}

// document レベルの委譲ハンドラ (1 回だけ登録)
function _ensureCellValueDragDelegate() {
  if (globalThis.__gbCellValueDragInstalled) return;
  document.addEventListener('dragstart', (e) => {
    const row = _cellUiClosestFromEvent(e, '.cell-value[draggable]');
    if (!row || row.dataset.cvDragEntityPath === undefined) return;
    e.stopPropagation();
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && row.contains(selection.anchorNode) && row.contains(selection.focusNode)) {
      const text = selection.toString();
      const payload = { text };
      e.dataTransfer.setData('text/plain', text);
      e.dataTransfer.setData('application/x-meldex-text', JSON.stringify(payload));
      e.dataTransfer.effectAllowed = 'copy';
      if (typeof MeldexDnD !== 'undefined') MeldexDnD.beginCrossWindowDrag(e.dataTransfer, payload, 'text');
      return;
    }
    const value = row.dataset.cvDragValue || '';
    const entityPath = row.dataset.cvDragEntityPath || '';
    const propName = row.dataset.cvDragPropName || '';
    const label = propName + ': ' + value;
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData('text/plain', value);
    const payload = { name: label, path: entityPath, type: 'entity' };
    e.dataTransfer.setData('application/x-meldex-node', JSON.stringify(payload));
    if (typeof MeldexDnD !== 'undefined') MeldexDnD.beginCrossWindowDrag(e.dataTransfer, payload, 'node');
    row.classList.add('dragging');
  });
  document.addEventListener('dragend', (e) => {
    const row = _cellUiClosestFromEvent(e, '.cell-value[draggable]');
    if (row) row.classList.remove('dragging');
  });
  globalThis.__gbCellValueDragInstalled = true;
}

function _cellUiBindTextDrop(txt, val, entityPath, propName, dropTarget = txt, options = {}) {
  const accepts = e => !e.dataTransfer.files.length
    && !e.dataTransfer.types.includes('application/x-meldex-node')
    && !e.dataTransfer.types.includes('application/x-meldex-board-nodes')
    && (e.dataTransfer.types.includes('text/plain') || e.dataTransfer.types.includes('application/x-meldex-text'));
  dropTarget.addEventListener('dragover', e => {
    if (!accepts(e)) return;
    e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy';
  });
  dropTarget.addEventListener('drop', e => {
    if (!accepts(e)) return;
    e.preventDefault(); e.stopPropagation();
    let text = e.dataTransfer.getData('text/plain');
    try { text = JSON.parse(e.dataTransfer.getData('application/x-meldex-text')).text ?? text; } catch {}
    if (typeof text !== 'string' || !text) return;
    // 通常のセル編集を通すことで列ロック、保存失敗の復旧、Undoを維持する。
    startInlineEdit(txt, val, entityPath, propName, options);
    const editor = txt.querySelector('[contenteditable="true"]');
    if (!editor) return;
    editor.focus();
    document.execCommand('insertText', false, text);
  });
}
// 即時登録 (gb-database.js ロード時に有効化)
if (typeof document !== 'undefined') _ensureCellValueDragDelegate();

function _cellUiShouldRenderMultiSelectTags(propName, valueText) {
  const text = String(valueText || '');
  return propName.startsWith('タグ') || propName === 'tags' || (text.includes(',') && text.split(',').every(s => s.trim().length < 30));
}

function _cellUiRenderMultiSelectTags(container, val, entityPath, propName, options = {}) {
  if (!container) return false;
  const rawText = _cellUiValueToString(val?.value);
  if (!_cellUiShouldRenderMultiSelectTags(propName, rawText)) return false;
  const tags = rawText.split(',').map(s => s.trim()).filter(Boolean);
  if (tags.length <= 1) return false;
  container.className = 'multi-select-tags';
  container.textContent = '';
  tags.forEach(t => {
    const tag = document.createElement('span');
    tag.className = 'multi-select-tag';
    tag.textContent = t;
    if (_cellUiApplyAutoLinks(tag, t, entityPath)) {
      tag.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_cellUiHandleAutoLinkClick(e, entityPath)) return;
        startInlineEdit(container, val, entityPath, propName, options);
      });
    } else {
      tag.addEventListener('click', (e) => {
        e.stopPropagation();
        startInlineEdit(container, val, entityPath, propName, options);
      });
    }
    container.appendChild(tag);
  });
  container.addEventListener('click', (e) => {
    if (_cellUiHandleAutoLinkClick(e, entityPath)) return;
    e.stopPropagation();
    startInlineEdit(container, val, entityPath, propName, options);
  });
  return true;
}

function createValueElement(val, entityPath, propName, thumbSize, options = {}) {
  const dbPath = options.dbPath || _cellUiDbPathForEntity(entityPath) || state.currentDbPath || '';
  if (val && entityPath) val.entry_path = _cellUiNormalizePath(entityPath);
  const row = document.createElement('div');
  row.className = 'cell-value' + (getStatusEnabled(dbPath) && val.status === 'ボツ' ? ' status-botsu' : '');
  row.style.position = 'relative';
  _setupCellValueDrag(row, val, entityPath, propName);

  // ホバー時の「...」メニューボタン。
  // シートの表（options.lazyMore）では、隠れている間は作らない（1行に列の数だけあり、3万行のシートで
  // 離れた位置へ移る時に作る要素の3分の1を占めていた）。載せた時・キーで選んだ時・中へフォーカスが入った時に、
  // 同じ位置へ同じ中身のものを作る。表の外（トピックの項目・フォームなど）は今までどおり先に作る。
  const buildMore = () => {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'cell-value-more';
    moreBtn.style.cssText = 'position:absolute;right:2px;top:50%;transform:translateY(-50%);display:none;cursor:pointer;padding:0 2px;color:var(--fg2);font-size:11px;background:var(--bg3);border:0;border-radius:3px;z-index:2;';
    moreBtn.innerHTML = lucide('chevronDown', 12);
    moreBtn.title = 'メニュー';
    moreBtn.setAttribute('aria-label', '候補値のメニュー');
    moreBtn.dataset.e2eId = _dbCellInteractiveE2eId(
      'value-more',
      entityPath,
      propName,
      val?.candidate_index ?? val?.value,
    );
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      row._openCandidateMenu(e);
    });
    return moreBtn;
  };
  let moreBtn = null;
  row._openCandidateMenu = (event) => _showValueContextMenu(event, val, entityPath, propName);
  if (options.lazyMore === true) {
    row._dbEnsureMore = () => {
      if (!moreBtn) {
        moreBtn = buildMore();
        row.insertBefore(moreBtn, row.firstChild);
      }
      return moreBtn;
    };
  } else {
    moreBtn = buildMore();
    row.appendChild(moreBtn);
    row.addEventListener('mouseenter', () => { moreBtn.style.display = ''; });
    row.addEventListener('mouseleave', () => { moreBtn.style.display = 'none'; });
  }

  // 候補数や絞り込みモードにかかわらず、シートのON/OFFに従う。
  if (getStatusEnabled(dbPath)) {
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    const _stColor = _getStatusColor(val.status, dbPath);
    dot.style.background = _stColor;
    dot.title = val.status || '案';
    dot.addEventListener('click', (e) => { e.stopPropagation(); showStatusDropdown(dot, val, entityPath, propName); });
    row.appendChild(dot);
  }

  const v = _cellUiValueToString(val.value);

  // URL判定
  if (/^https?:\/\/\S+$/.test(v)) {
    const link = document.createElement('a');
    link.className = 'value-url';
    link.href = v;
    link.target = '_blank';
    link.rel = 'noopener';
    _dbApplyCellInteractiveLinkA11y(link, 'url', entityPath, propName, v);
    // ドメインだけ表示
    try { link.textContent = new URL(v).hostname + '…'; } catch { link.textContent = v; }
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      _dbOpenConfiguredTarget(v, link.textContent, { dbPath: _dbPathFromEntityPath(entityPath), sourceEl: link,
        entry: { type: 'html', path: v, label: v, urlExternal: true } });
    });
    // キーボード（Enter・F2・候補値の選択中の Enter）で編集を始める時は、リンクを開かずに値の編集欄にする
    // （以前はリンクのクリックとして扱われ、URLの値のセルで Enter を押すと既定のブラウザが開いていた。2026-11-21）。
    link.addEventListener('meldex:edit-value', (e) => {
      e.stopPropagation();
      const span = document.createElement('span');
      span.className = 'value-text';
      span.textContent = v;
      link.replaceWith(span);
      startInlineEdit(span, val, entityPath, propName, { ...options, dbPath });
    });
    row.appendChild(link);
    return row;
  }

  // 画像サムネイル判定
  if (/\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(v)) {
    const img = document.createElement('img');
    img.className = 'cell-thumbnail' + (thumbSize === 'large' ? ' large' : '');
    const imagePath = entityPath + '/' + v;
    const rawSrc = '/api/file-raw?path=' + encodeURIComponent(imagePath);
    const thumbPx = thumbSize === 'large' ? 320 : 160;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.fetchPriority = 'low';
    const browserFiles = window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
      && window.MeldexPwaFileUrl?.applyToElement;
    const thumbnailSrc = '/api/thumbnail?path=' + encodeURIComponent(imagePath) + '&size=' + thumbPx;
    if (!browserFiles) img.src = thumbnailSrc;
    img.alt = v;
    img.onerror = () => {
      if (browserFiles) {
        img.replaceWith(document.createTextNode(v));
        return;
      }
      if (img.dataset.rawFallback !== '1') {
        img.dataset.rawFallback = '1';
        img.src = rawSrc;
        return;
      }
      img.replaceWith(document.createTextNode(v));
    };
    img.addEventListener('click', (e) => {
      e.stopPropagation();
      const fileItem = [{ path: imagePath, filename: v }];
      if (typeof openImagePropertyItemFromClick === 'function') openImagePropertyItemFromClick(fileItem, 0, { entityPath, propName, sourceEl: img });
      else openImagePropertyItemInViewer(fileItem[0], { entityPath, propName });
    });
    img.addEventListener('contextmenu', (e) => {
      if (typeof showImagePropertyOpenMenu === 'function') showImagePropertyOpenMenu(e, [{ path: imagePath, filename: v }], 0, { entityPath, propName, sourceEl: img });
    });
    const imageHost = window.MeldexImageLoading?.createHost?.(img, {
      className: 'cell-thumbnail-host' + (thumbSize === 'large' ? ' large' : ''),
    });
    row.appendChild(imageHost || img);
    if (browserFiles) window.MeldexPwaFileUrl.applyToElement(img, thumbnailSrc);
    window.MeldexImageLoading?.track?.(img, { host: imageHost, label: '画像セルを読み込んでいます', errorMode: 'silent' });
    return row;
  }

  // マルチセレクト判定（カンマ区切り値）
  if (_cellUiShouldRenderMultiSelectTags(propName, v)) {
    const tagContainer = document.createElement('div');
    if (_cellUiRenderMultiSelectTags(tagContainer, val, entityPath, propName, { ...options, dbPath })) {
      row.appendChild(tagContainer);
      return row;
    }
  }

  // 通常テキスト（カスタム数値単位対応）
  const txt = document.createElement('span');
  txt.className = 'value-text';
  _cellUiBindTextDrop(txt, val, entityPath, propName, row, { ...options, dbPath });
  const richHtml = _dbRichHtmlForValue(val);
  if (richHtml) {
    txt.classList.add('value-text--rich');
    txt.innerHTML = richHtml;
  } else {
    txt.textContent = v;
  }
  // DB セル内の自動リンク適用
  if (_cellUiApplyAutoLinks(txt, v, entityPath)) {
    // auto-link がある場合はクリックハンドラを分岐
    txt.addEventListener('click', (e) => {
      if (_cellUiHandleAutoLinkClick(e, entityPath)) return;
      startInlineEdit(txt, val, entityPath, propName, { ...options, dbPath });
    });
  } else {
    txt.addEventListener('click', () => startInlineEdit(txt, val, entityPath, propName, { ...options, dbPath }));
  }
  row.appendChild(txt);

  // 数値+単位: frontmatterにunit指定がある場合は表示（将来拡張用。現状はnoteフィールドに"unit:ページ"形式で指定可）
  if (val.note && val.note.startsWith('unit:')) {
    const unit = document.createElement('span');
    unit.className = 'value-unit';
    unit.textContent = val.note.substring(5);
    row.appendChild(unit);
  }

  return row;
}

function _showValueContextMenu(e, val, entityPath, propName, options = {}) {
  // A long press opens from the value itself when the hover button is hidden.
  const touchRow = e?.target?.closest?.('.gb-form-app .entry-prop-card .cell-value');
  const more = touchRow?.querySelector(':scope > .cell-value-more');
  const returnFocus = more && getComputedStyle(more).display === 'none'
    ? touchRow : e?.target?.closest?.('button, [tabindex]') || e?.currentTarget || e?.target;
  document.querySelectorAll('.gb-context-menu').forEach(m => m.remove());
  const menu = document.createElement('div');
  menu.className = 'gb-context-menu';
  menu.setAttribute('role', 'menu');
  const currentDbPath = options.dbPath || _cellUiDbPathForEntity(entityPath) || state.currentDbPath || '';
  const currentCtx = options.ctx || (typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(e?.target || null, { dbPath: currentDbPath })
    : null);
  const _ptc = currentDbPath ? getPropertyTypes(currentDbPath, currentCtx)[propName] : null;
  const lockMsg = _cellUiWriteBlockedMessage(currentCtx)
    || (typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(entityPath))
    || _cellUiColumnLockMessage(currentDbPath, propName, currentCtx);
  const addCandidate = document.createElement('div');
  addCandidate.className = 'gb-context-menu-item';
  addCandidate.innerHTML = lucide('plus', 14) + ' 候補値を追加';
  addCandidate.dataset.valueMenuAction = 'add';
  const canAddCandidate = _cellUiCanAddCandidate(currentDbPath, propName, _ptc, currentCtx, { hasExistingValue: true });
  if (!canAddCandidate) {
    addCandidate.classList.add('disabled');
    addCandidate.setAttribute('aria-disabled', 'true');
  }
  addCandidate.addEventListener('click', () => {
    const currentCanAddCandidate = _cellUiCanAddCandidate(
      currentDbPath,
      propName,
      _ptc,
      currentCtx,
      { hasExistingValue: true },
    );
    if (!canAddCandidate || !currentCanAddCandidate) {
      const blockedMessage = _cellUiWriteBlockedMessage(currentCtx)
        || _cellUiColumnLockMessage(currentDbPath, propName, currentCtx);
      if (blockedMessage && typeof showStatus === 'function') showStatus(blockedMessage, true);
      return;
    }
    const td = e?.target?.closest?.('td');
    const entityName = td?.closest?.('tr[data-entity-name]')?.dataset?.entityName
      || String(entityPath || '').split('/').pop()?.replace(/\.(md|json)$/i, '')
      || '';
    menu.remove();
    if (typeof options.onAddCandidate === 'function') {
      options.onAddCandidate();
    } else if (td && typeof startCellInlineAdd === 'function') {
      startCellInlineAdd(td, entityPath, entityName, propName);
    }
  });
  menu.appendChild(addCandidate);
  if (typeof options.onManageImage === 'function') {
    const manageImage = document.createElement('div');
    manageImage.className = 'gb-context-menu-item';
    manageImage.innerHTML = lucide('images', 14) + ' 画像を管理';
    manageImage.addEventListener('click', () => {
      menu.remove();
      options.onManageImage();
    });
    menu.appendChild(manageImage);
  }
  const actionSep = document.createElement('div');
  actionSep.className = 'gb-context-menu-sep';
  menu.appendChild(actionSep);
  const browserUrl = _cellUiValueToString(val?.value).trim();
  if (/^https?:\/\/\S+$/i.test(browserUrl)) {
    const browserItem = document.createElement('div');
    browserItem.className = 'gb-context-menu-item';
    browserItem.dataset.e2eId = 'db-url-open-browser';
    browserItem.innerHTML = lucide('externalLink', 14) + ' ブラウザで開く';
    browserItem.addEventListener('click', () => {
      menu.remove();
      // URLセルの通常クリックと同じ共通経路を使い、デスクトップ版では
      // OSの既定ブラウザ、Cloud版では安全な新規タブへ開く。
      _dbOpenConfiguredTarget(browserUrl, browserUrl, {
        dbPath: currentDbPath,
        sourceEl: e?.target || null,
        entry: { type: 'html', path: browserUrl, label: browserUrl, urlExternal: true },
      });
    });
    menu.appendChild(browserItem);
    const browserSep = document.createElement('div');
    browserSep.className = 'gb-context-menu-sep';
    menu.appendChild(browserSep);
  }
  // 上部にリネーム入力欄: 値テキストを変更
  if (typeof _addMenuRenameInput === 'function' && !lockMsg && _cellUiCanQuickRename(_ptc)) {
    const old = _cellUiValueToString(val.value);
    const oldRichHtml = _dbRichHtmlForValue(val);
    const _menuAnchor = e?.target || null;
    _addMenuRenameInput(menu, old, async (newValue) => {
      try {
        await _apiPutValue(val, { new_value: newValue, new_rich_html: '' });
        if (typeof _dbUndoValue === 'function') _dbUndoValue(propName + ': ' + old + ' → ' + newValue, val, old, newValue, oldRichHtml, '');
        val.value = newValue;
        delete val.rich_html;
        showStatus('保存しました', false, { passiveSave: true });
        // Step 3: 部分更新化 (コンテキストメニュー値変更) — _refreshAfterCellEdit がフォールバックも内包
        if (typeof _refreshAfterCellEdit === 'function') _refreshAfterCellEdit(_menuAnchor, entityPath, propName);
        else if (currentDbPath) selectDatabase(currentDbPath, currentCtx || undefined, { silent: true });
      } catch (e) {
        await _cellUiRecoverMutationFailure(currentDbPath, currentCtx, e, '保存');
      }
    }, { placeholder: '値を変更...' });
  }
  // relation型の場合: 「リンク先を開く」を追加
  if (_ptc && (_ptc.type === 'relation' || _ptc.type === 'multi-relation') && val.value) {
    // 自己参照判定: relationDb === '' (空文字) のみ自己参照。undefinedは単に未設定
    const isSelfRef = (_ptc.relationDb === '');
    const relDb = typeof _dbResolveRelationDbPath === 'function'
      ? _dbResolveRelationDbPath(currentDbPath, _ptc)
      : (isSelfRef ? currentDbPath : (_ptc.relationDb || ''));
    // multi-relationで複数IDがある場合は各IDを個別にメニュー項目として展開
    // relDbが解決できない場合は「リンク先を開く」を表示しない
    const ids = relDb ? String(val.value).split(',').map(s => s.trim()).filter(Boolean) : [];
    if (ids.length > 0) {
      ids.forEach(idOrName => {
        const wrapper = document.createElement('div');
        wrapper.className = 'gb-context-menu-submenu';
        const relItem = document.createElement('div');
        relItem.className = 'gb-context-menu-item';
        const labelSpan = document.createElement('span');
        labelSpan.textContent = idOrName;
        relItem.innerHTML = lucide('link2', 14) + ' ';
        relItem.appendChild(labelSpan);
        relItem.insertAdjacentHTML('beforeend', submenuArrow());
        const sub = document.createElement('div');
        sub.className = 'gb-context-menu gb-context-submenu';
        sub.style.display = 'none';
        // リンク先のトピックの今の保存先（シートが持つ保存先）。表示名から組み立てると、表示名とファイル名が違う
        // トピック（索引で持つシートの「無題_4.md」など）で、存在しない場所を開いてしまう（2026-11-27）。
        const resolveRelationTarget = async () => {
          let name = idOrName;
          if (typeof _resolveRelationName === 'function' && relDb) name = (await _resolveRelationName(idOrName, relDb)) || idOrName;
          let path = '';
          if (relDb && typeof _getRelationMap === 'function' && typeof _relationEntityPathFromMap === 'function') {
            const map = await _getRelationMap(relDb).catch(() => null);
            if (map?.entities?.[name]) path = _relationEntityPathFromMap(relDb, name, map);
          }
          if (!path && typeof _entityPath === 'function') path = _entityPath(relDb, name);
          return { name, path };
        };
        const openItem = document.createElement('div');
        openItem.className = 'gb-context-menu-item';
        openItem.innerHTML = lucide('externalLink', 14) + ' リンク先を開く';
        openItem.addEventListener('click', async () => {
          menu.remove();
          let name = idOrName;
          if (typeof _resolveRelationName === 'function' && relDb) {
            name = await _resolveRelationName(idOrName, relDb);
          }
          navigateToEntity(name || idOrName, relDb, currentCtx);
        });
        sub.appendChild(openItem);
        const copyItem = document.createElement('div');
        copyItem.className = 'gb-context-menu-item';
        copyItem.innerHTML = lucide('copy', 14) + ' パスをコピー';
        copyItem.addEventListener('click', async () => {
          menu.remove();
          const { name, path } = await resolveRelationTarget();
          const basePath = typeof state !== 'undefined' ? (state.vaultPath || '') : '';
          const copied = await window.GBPathUtils?.copyToClipboard?.(path, basePath);
          if (typeof showStatus === 'function') showStatus(copied ? 'パスをコピーしました' : 'パスをコピーできませんでした', !copied);
        });
        sub.appendChild(copyItem);
        const rightItem = document.createElement('div');
        rightItem.className = 'gb-context-menu-item';
        rightItem.innerHTML = lucide('panelRight', 14) + ' サブパネルで開く';
        rightItem.addEventListener('click', async () => {
          menu.remove();
          const { name, path } = await resolveRelationTarget();
          if (path) return _dbOpenConfiguredTarget(path, name || idOrName, {
            ctx: currentCtx, sourceEl: e?.target, linkType: 'entity', targetPanel: 'right-sidebar',
          });
          else navigateToEntity(name || idOrName, relDb, currentCtx);
        });
        sub.appendChild(rightItem);
        if (typeof window.revealPathInFolderTree === 'function') {
          const revealItem = document.createElement('div');
          revealItem.className = 'gb-context-menu-item';
          revealItem.innerHTML = lucide('folderTree', 14) + ' フォルダツリーに表示';
          revealItem.addEventListener('click', async () => {
            menu.remove();
            const { path } = await resolveRelationTarget();
            if (path) window.revealPathInFolderTree(path);
          });
          sub.appendChild(revealItem);
        }
        attachHoverSubmenu(relItem, sub);
        wrapper.appendChild(relItem);
        wrapper.appendChild(sub);
        if (typeof _resolveRelationName === 'function' && relDb) {
          _resolveRelationName(idOrName, relDb).then(name => { labelSpan.textContent = name || idOrName; });
        }
        menu.appendChild(wrapper);
      });
      // セパレータ
      const sep = document.createElement('div');
      sep.className = 'gb-context-menu-sep';
      menu.appendChild(sep);
    }
  }
  // link型: 「リンク先を変更」を追加
  if (_ptc && (_ptc.type === 'link' || _ptc.type === 'multi-link')) {
    const changeItem = document.createElement('div');
    changeItem.className = 'gb-context-menu-item';
    changeItem.innerHTML = lucide('folderTree', 14) + ' リンク先を変更...';
    changeItem.addEventListener('click', () => {
      const anchorForRefresh = e?.target || null;
      menu.remove();
      if (typeof startDbLinkCellPick === 'function') {
        startDbLinkCellPick(val, entityPath, propName, currentDbPath, currentCtx, anchorForRefresh, options);
      }
    });
    menu.appendChild(changeItem);
    if (_ptc.type === 'multi-link' && typeof moveDbMultiLinkValue === 'function') {
      const moveRow = document.createElement('div');
      moveRow.className = 'gb-context-menu-item-row';
      [['上へ', -1], ['下へ', 1]].forEach(([label, direction]) => {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'gb-btn gb-btn-sm'; button.textContent = label;
        button.addEventListener('click', async () => {
          menu.remove();
          await moveDbMultiLinkValue(val, entityPath, propName, currentDbPath, currentCtx, direction);
        });
        moveRow.appendChild(button);
      });
      menu.appendChild(moveRow);
    }
    const linkSep = document.createElement('div');
    linkSep.className = 'gb-context-menu-sep';
    menu.appendChild(linkSep);
  }
  // コメントを追加（Phase 2e-iii）
  {
    const cmtItem = document.createElement('div');
    cmtItem.className = 'gb-context-menu-item';
    cmtItem.innerHTML = '💬 コメントを追加';
    cmtItem.addEventListener('click', () => {
      menu.remove();
      if (typeof addCommentHere !== 'function') return;
      const dbPath = currentDbPath || '';
      // entityPath は "DBパス/エントリ名.md" 等のフルパス。tr.dataset.entityName と一致させるため
      // 拡張子を剥いだ basename を entryId にする
      let entityName = (entityPath || '').split('/').pop() || '';
      entityName = entityName.replace(/\.(md|json)$/i, '');
      const snap = _cellUiValueToString(val?.value).trim().slice(0, 120);
      addCommentHere({
        targetKind: 'sheet_cell', filePath: dbPath,
        targetRef: { file: dbPath, entryId: entityName, colId: propName },
        snapshot: snap,
      }, { anchorEl: e?.target || menu });
    });
    menu.appendChild(cmtItem);
    const cmtListItem = document.createElement('div');
    cmtListItem.className = 'gb-context-menu-item';
    cmtListItem.innerHTML = 'コメント一覧を開く';
    cmtListItem.addEventListener('click', () => {
      menu.remove();
      const dbPath = currentDbPath || '';
      if (dbPath && typeof CommentBadges !== 'undefined' && typeof CommentBadges.openPanelForFileComments === 'function') {
        CommentBadges.openPanelForFileComments(dbPath);
      }
    });
    menu.appendChild(cmtListItem);
    const _sep = document.createElement('div');
    _sep.className = 'gb-context-menu-sep';
    menu.appendChild(_sep);
  }
  // 削除
  const delItem = document.createElement('div');
  delItem.className = 'gb-context-menu-item';
  delItem.style.color = 'var(--red)';
  delItem.innerHTML = lucide('trash2', 14) + ' 候補値を削除';
  delItem.dataset.valueMenuAction = 'delete';
  delItem.addEventListener('click', async () => {
    menu.remove();
    if (lockMsg) { showStatus(lockMsg, true); return; }
    if (!_cellUiIsDeletableCandidate(val, entityPath)) {
      showStatus('削除できる候補値がありません', true);
      return;
    }
    // 確認は出さない。候補値の削除は Ctrl+Z・やり直し・共通の履歴で戻せる（app/AGENTS.md、2026-11-21 予期しないダイアログの検査）。
    try {
      const bidirectionalCtx = (_ptc && (_ptc.type === 'relation' || _ptc.type === 'multi-relation') && _ptc.bidirectional)
        ? { entityPath, propName, ptc: _ptc }
        : null;
      const relationValue = _cellUiValueToString(val.value);
      const savedStatus = val.status || '案';
      const savedNote = val.note || '';
      const savedRichHtml = _dbRichHtmlForValue(val);
      const pairCtx = (_ptc && (_ptc.type === 'relation' || _ptc.type === 'multi-relation'))
        ? await _cellUiSelfPairRelationContext(currentDbPath, entityPath, _ptc)
        : null;
      const pairIds = pairCtx ? _cellUiRelationIds(relationValue) : [];
      let currentVal = { ...val };
      // Cloudの候補を末尾へ追加し直すと、先頭の削除を取り消したとき順序・ID・作成日時が変わる。
      // 保存側の配列を使い、他の画面で変更済みなら履歴の復元を拒否する。
      const cloudCell = (currentCtx?.pivotData || state.pivotData)?.cloud_sheet_store
        && val.entry_id && val.candidate_index != null && !val._topicCanonicalOnly
        && !['relation', 'multi-relation', 'multi-source-relation'].includes(_ptc?.type)
        ? { cloud: true, entryId: val.entry_id, entityPath, propName } : null;
      let cascadeClears = [];
      const pairRollbackOps = [];
      let bidirectionalOp = null;
      try {
        if (_ptc && (_ptc.type === 'relation' || _ptc.type === 'multi-relation')
            && typeof _clearCascadeDependentValues === 'function') {
          cascadeClears = await _clearCascadeDependentValues(entityPath, propName, relationValue, '', { dbPath: currentDbPath, ctx: currentCtx });
        }
        if (pairCtx && typeof _syncPairRelation === 'function') {
          for (const id of pairIds) {
            const op = await _syncPairRelation(pairCtx.relDb, id, pairCtx.pairPropName, pairCtx.sourceId, false);
            if (op?.undo) pairRollbackOps.push(op.undo);
          }
        }
        if (bidirectionalCtx && typeof _applyBidirectionalRelationSync === 'function') {
          bidirectionalOp = await _applyBidirectionalRelationSync({
            sourceDbPath: currentDbPath,
            entityPath,
            propName,
            ptc: _ptc,
            oldValue: relationValue,
            newValue: '',
          });
        }
        const candIdx = val.candidate_index;
        if (candIdx != null) {
          const deleted = await _apiPutValue(val, { _delete: true, ...(cloudCell ? { _return_cell_history: true } : {}) });
          if (cloudCell) _dbSaveClipboardHistoryRecord(cloudCell, deleted);
        } else if (val.file) {
          await apiPost('/outliner/delete', { path: val.file });
        }
      } catch (err) {
        if (bidirectionalOp?.undo) {
          try { await bidirectionalOp.undo(); } catch (rollbackError) {
            console.error('候補値削除の双方向リレーション復旧に失敗:', rollbackError, err);
          }
        }
        for (let i = pairRollbackOps.length - 1; i >= 0; i -= 1) {
          try { await pairRollbackOps[i](); } catch (rollbackError) {
            console.error('候補値削除の自己リレーション復旧に失敗:', rollbackError, err);
          }
        }
        if (cascadeClears.length && typeof _restoreCascadeDependentValues === 'function') {
          try {
            await _restoreCascadeDependentValues(entityPath, cascadeClears, { dbPath: currentDbPath, ctx: currentCtx });
          } catch (rollbackError) {
            console.error('候補値削除のカスケード値復旧に失敗:', rollbackError, err);
          }
        }
        throw err;
      }
      const restoreCell = async undo => {
        await _dbRestoreClipboardHistory(cloudCell, undo ? cloudCell.before : cloudCell.after,
          undo ? cloudCell.after : cloudCell.before, currentCtx);
        await _dbRefreshCandidateHistory(currentDbPath, currentCtx || undefined, cloudCell);
      };
      historyPush('候補値削除: ' + propName + '=' + relationValue,
        async () => {
          if (cloudCell) return restoreCell(true);
          const result = await _apiPostValue(entityPath, propName, relationValue, savedStatus, savedNote, savedRichHtml);
          if (result) {
            currentVal = {
              file: result.path || currentVal.file,
              entry_path: entityPath,
              property: propName,
              candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result.candidate_index,
              value: relationValue,
              status: savedStatus,
              note: savedNote,
            };
            if (savedRichHtml) currentVal.rich_html = savedRichHtml;
          }
          if (pairCtx && typeof _syncPairRelation === 'function') {
            for (const id of pairIds) await _syncPairRelation(pairCtx.relDb, id, pairCtx.pairPropName, pairCtx.sourceId, true);
          }
          if (bidirectionalCtx && typeof _applyBidirectionalRelationSync === 'function') {
            await _applyBidirectionalRelationSync({
              sourceDbPath: currentDbPath,
              entityPath,
              propName,
              ptc: _ptc,
              oldValue: '',
              newValue: relationValue,
            });
          }
          if (cascadeClears.length && typeof _restoreCascadeDependentValues === 'function') {
            await _restoreCascadeDependentValues(entityPath, cascadeClears, { dbPath: currentDbPath, ctx: currentCtx });
          }
          await selectDatabase(currentDbPath, currentCtx || undefined, { silent: true });
        },
        async () => {
          if (cloudCell) return restoreCell(false);
          if (pairCtx && typeof _syncPairRelation === 'function') {
            for (const id of pairIds) await _syncPairRelation(pairCtx.relDb, id, pairCtx.pairPropName, pairCtx.sourceId, false);
          }
          if (bidirectionalCtx && typeof _applyBidirectionalRelationSync === 'function') {
            await _applyBidirectionalRelationSync({
              sourceDbPath: currentDbPath,
              entityPath,
              propName,
              ptc: _ptc,
              oldValue: relationValue,
              newValue: '',
            });
          }
          if (currentVal.candidate_index != null) await _apiPutValue(currentVal, { _delete: true });
          else if (currentVal.file) await apiPost('/outliner/delete', { path: currentVal.file });
          if (cascadeClears.length && typeof _redoCascadeDependentValues === 'function') {
            await _redoCascadeDependentValues(entityPath, cascadeClears, { dbPath: currentDbPath, ctx: currentCtx });
          }
          await selectDatabase(currentDbPath, currentCtx || undefined, { silent: true });
        },
        _dbScope(currentDbPath)
      );
      await selectDatabase(currentDbPath, currentCtx || undefined, { silent: true });
    } catch (err) {
      await _cellUiRecoverMutationFailure(currentDbPath, currentCtx, err, '削除');
    }
  });
  menu.appendChild(delItem);
  // 位置
  const _z = parseFloat(document.documentElement.style.zoom) || 1;
  menu.style.left = (e.clientX / _z) + 'px';
  menu.style.top = (e.clientY / _z) + 'px';
  document.body.appendChild(menu);
  const keyboardItems = Array.from(menu.querySelectorAll(
    ':scope > .gb-context-menu-item, :scope > div > .gb-context-menu-item',
  ));
  keyboardItems.forEach(item => {
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
  });
  const enabledKeyboardItems = () => keyboardItems.filter(item => item.getAttribute('aria-disabled') !== 'true');
  const closeAndReturnFocus = () => {
    menu.remove();
    if (returnFocus && returnFocus === touchRow && !touchRow.hasAttribute('tabindex')) {
      touchRow.tabIndex = -1;
      touchRow.addEventListener('blur', () => touchRow.removeAttribute('tabindex'), { once: true });
    }
    returnFocus?.focus?.();
  };
  // 長押しの直後など、メニューの項目へ操作位置が入る前の Escape は画面全体の処理が受ける。
  // その場合も、消すだけでなく開いた値へ操作位置を戻す。
  menu._requestClose = closeAndReturnFocus;
  menu.addEventListener('keydown', event => {
    const items = enabledKeyboardItems();
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement);
    let nextIndex = currentIndex;
    if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1 + items.length) % items.length;
    else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = items.length - 1;
    else if ((event.key === 'Enter' || event.key === ' ') && currentIndex >= 0) {
      event.preventDefault();
      items[currentIndex].click();
      return;
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeAndReturnFocus();
      return;
    } else {
      return;
    }
    event.preventDefault();
    items[nextIndex]?.focus();
  });
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
  if (touchRow && returnFocus === touchRow) {
    // 長押しを離したとき、ブラウザがメニューの操作位置を body に戻すことがある。
    touchRow.addEventListener('touchend', () => requestAnimationFrame(() => {
      if (menu.isConnected && document.activeElement === document.body) enabledKeyboardItems()[0]?.focus();
    }), { once: true, passive: true });
  }
  setTimeout(() => {
    enabledKeyboardItems()[0]?.focus();
    const closer = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('pointerdown', closer); } };
    document.addEventListener('pointerdown', closer);
  }, 0);
}

/* ==============================
   インライン編集
   ============================== */
function startInlineEdit(span, val, entityPath, propName, options = {}) {
  const dropboxProtection = typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(entityPath);
  if (dropboxProtection) {
    if (typeof showStatus === 'function') showStatus(dropboxProtection, true);
    return;
  }
  const dbPath = options.dbPath || _cellUiDbPathForEntity(entityPath) || state.currentDbPath || '';
  const ctx = options.ctx || (typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(span, { dbPath })
    : null);
  const historyOptions = { dbPath, ctx,
    historyScope: typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope,
    onHistoryChanged: options.onHistoryChanged };
  // 列ロックチェック
  const lockMsg = checkColumnEditable(dbPath, propName, ctx);
  if (lockMsg) { showStatus(lockMsg); return; }
  if (span.querySelector('input,textarea,[contenteditable="true"]')) return;
  // user / multi-user 型: クリックでドロップダウンを表示
  const ptc = dbPath ? getPropertyTypes(dbPath, ctx)[propName] : null;
  if (ptc && (ptc.type === 'user' || ptc.type === 'multi-user')) {
    _showUserDropdown(span, val, entityPath, propName, _cellUiValueToString(val.value), ptc.type === 'multi-user', { ...options, ...historyOptions });
    return;
  }
  const old = _cellUiValueToString(val.value);
  const oldRichHtml = _dbRichHtmlForValue(val);
  const editedTd = span.closest('td');
  const editorSession = {};
  if (editedTd) editedTd._dbInlineEditorSession = editorSession;
  const ownsEditor = () => span.isConnected !== false
    && (!editedTd || (editedTd.isConnected !== false && editedTd._dbInlineEditorSession === editorSession));
  const editedPos = editedTd && typeof _cellPos === 'function' ? _cellPos(editedTd) : null;
  const editedFocusSeq = Number(editedPos?.__sourceSeq || editedTd?.dataset?.dbActiveSeq || 0);
  const editedRoot = editedTd?.closest?.('.gb-pane') || editedTd?.closest?.('.gb-pane-content') || document;
  // 表示中のセル高を編集面へ引き継ぐ。contenteditable の既定 min-height や
  // autosize で、編集開始/終了のたびに行が上下へ跳ねるのを防ぐ。
  const stableEditorHeight = Math.max(1, span.getBoundingClientRect?.().height || span.offsetHeight || 0);
  const input = document.createElement('span');
  input.className = 'value-input value-input--textarea value-rich-editor';
  input.setAttribute('contenteditable', 'true');
  input.setAttribute('role', 'textbox');
  input.setAttribute('aria-multiline', 'true');
  input.dataset.dbFixedEditorHeight = String(stableEditorHeight);
  input.addEventListener('dragstart', e => {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed || !input.contains(selection.anchorNode) || !input.contains(selection.focusNode)) return;
    const text = selection.toString();
    const payload = { text };
    e.dataTransfer.setData('text/plain', text);
    e.dataTransfer.setData('application/x-meldex-text', JSON.stringify(payload));
    e.dataTransfer.effectAllowed = 'copy';
    e.stopPropagation(); // 行並べ替え側の「編集中はドラッグ禁止」へ渡さない。
    if (typeof MeldexDnD !== 'undefined') MeldexDnD.beginCrossWindowDrag(e.dataTransfer, payload, 'text');
  });
  input.innerHTML = oldRichHtml || _dbRichPlainTextToHtml(old);
  span.textContent = '';
  span.appendChild(input);
  // 確定前に画面を閉じた時は、未保存の入力として退避する（gb-db-cell-recovery.js）。
  window.MeldexSheetCellRecovery?.watchEditor?.({ element: input, dbPath, entryPath: entityPath, property: propName,
    candidateIndex: val?.candidate_index ?? null, before: old, read: () => String(input.innerText || '').replace(/\n$/, '') });
  _cellUiAutosizeTextarea(input);
  input.focus();
  const selection = window.getSelection?.();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(input);
    selection.removeAllRanges();
    selection.addRange(range);
    // 編集の開始の全選択は利用者の文字選択ではないので、書式設定ポップアップを出さない（2026-11-22 探索）。
    window.GBTextSelectionFormat?.ignoreCurrentSelection?.();
  }

  const restoreOldDisplay = () => {
    span.textContent = '';
    if (span.classList?.contains('multi-select-tags') && _cellUiRenderMultiSelectTags(span, { ...val, value: old }, entityPath, propName, options)) return;
    if (oldRichHtml) span.innerHTML = oldRichHtml;
    else {
      span.textContent = old;
      _cellUiApplyAutoLinks(span, old, entityPath);
    }
  };
  let focusMovedOutside = false;
  const restoreEditedCellSelection = (afterRender = false, moveTo = null) => {
    const restore = () => {
      if (!ownsEditor()) return;
      // 別パネルへのクリック後や保存中のフォーカス移動を、古いセルの復元で奪わない。
      const focused = document.activeElement;
      if (focusMovedOutside) return;
      if (focused && focused !== document.body && focused !== input
          && !input.contains(focused) && !editedTd?.contains(focused)) {
        focusMovedOutside = true;
        return;
      }
      const currentActive = typeof _dbCurrentVisualActiveCell === 'function'
        ? _dbCurrentVisualActiveCell()
        : activeCell;
      const currentFocusSeq = Number(currentActive?.dataset?.dbActiveSeq || 0);
      // 保存待ちの間に次の編集・選択が始まった場合、古い保存の遅延復元で
      // 新しいフォーカスやTab移動を上書きしない。
      if (editedFocusSeq > 0 && currentFocusSeq > editedFocusSeq) return;
      if (moveTo && editedPos && typeof _restoreCellPos === 'function') {
        _restoreCellPos(editedPos, moveTo);
        return;
      }
      const target = _cellUiResolveRenderedCell(editedTd, entityPath, propName, editedRoot);
      if (target && typeof setActiveCell === 'function') setActiveCell(target, { scroll: false });
    };
    restore();
    if (!afterRender) return;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    setTimeout(restore, 80);
  };

  let canceled = false;
  let done = false;
  let composing = false;
  let pendingBlurFinish = false;
  const isFormatSurface = (target) => !!target?.closest?.('.gb-fmt-popup, .gb-palette-popup');
  // 別のセルのクリック・フォーカス移動での確定は、少し遅らせて（フォーカスが落ち着いてから）行う。
  // その間に次のセルの入力が確定しても取り消しの順番が逆転しないよう、確定の予定が立った時点で
  // 履歴の枠を取っておく（確定しなかった・変更が無かった時は取り除く）。
  let earlyHistorySlot = null;
  let failedDraft = null;
  let editorGeneration = 0;
  const refreshValueHistory = async () => {
    if (typeof historyOptions.onHistoryChanged === 'function') await historyOptions.onHistoryChanged();
    else if (dbPath) await selectDatabase(dbPath, ctx || undefined, { silent: true });
  };
  const retainRejectedInput = error => {
    if (!ownsEditor() || editedTd) return false;
    editorGeneration++;
    done = false;
    span.textContent = '';
    span.appendChild(input);
    const message = GBUI.createInlineError({
      message: propName + 'を保存できません。入力した値は保持しています。' + (error?.message || error),
      onRetry: () => finish(),
    });
    message.addEventListener('click', event => event.stopPropagation());
    message.addEventListener('pointerdown', event => event.stopPropagation());
    span.appendChild(message);
    document.addEventListener('pointerdown', outsidePointerDown, true);
    showStatus('保存に失敗: ' + (error?.message || error), true);
    return true;
  };
  const reserveEarlyHistorySlot = () => {
    if (done || canceled || earlyHistorySlot || typeof _dbReserveValueHistory !== 'function') return;
    // 変更の無い確定で枠を取ると、やり直しの記録まで消えてしまうため、変更がある時だけ取る。
    const nvNow = _dbRichTextFromEditable(input).trim();
    const richNow = _dbRichSanitizeHtml(input.innerHTML);
    const nextRichNow = _dbRichHtmlHasFormatting(richNow) ? richNow : '';
    if (nvNow ? (nvNow === old && nextRichNow === oldRichHtml) : !old) return;
    earlyHistorySlot = _dbReserveValueHistory(propName + ': ' + old, val, dbPath, historyOptions);
  };
  const releaseEarlyHistorySlot = () => {
    const slot = earlyHistorySlot;
    earlyHistorySlot = null;
    slot?.cancel();
  };

  const finish = async (moveTo = null) => {
    if (done) { releaseEarlyHistorySlot(); return; }
    if (!canceled && _cellUiRuntimeReadOnly(input)) { releaseEarlyHistorySlot(); return; }
    done = true;
    const earlySlot = earlyHistorySlot;
    earlyHistorySlot = null;
    document.removeEventListener('pointerdown', outsidePointerDown, true);
    if (canceled) {
      earlySlot?.cancel();
      restoreOldDisplay();
      restoreEditedCellSelection();
      return;
    }
    const nv = _dbRichTextFromEditable(input).trim();
    const sanitizedRichHtml = _dbRichSanitizeHtml(input.innerHTML);
    const nextRichHtml = _dbRichHtmlHasFormatting(sanitizedRichHtml) ? sanitizedRichHtml : '';
    // 空文字列で確定 → 候補値を削除
    if (!nv && old) {
      // 入力要素を即座に消して見た目をクリア
      span.textContent = '';
      const deleteSlot = earlySlot || (typeof _dbReserveValueHistory === 'function'
        ? _dbReserveValueHistory('値削除: ' + propName + '=' + old, val, dbPath, historyOptions) : null);
      try {
        const candidates = options.entityData?.[propName];
        // Restoring an atomic snapshot keeps the same candidate ID. A new POST
        // would give it another ID and invalidate earlier edits in the history.
        const canRestoreIdentity = val.candidate_id && val.entry_id && Array.isArray(candidates)
          && typeof _dbPersistAtomicCellCandidates === 'function';
        if (canRestoreIdentity && candidates.filter(candidate => candidate.candidate_id === val.candidate_id).length !== 1) {
          throw new Error('候補が変更されています。再読込してから削除してください。');
        }
        const atomic = canRestoreIdentity ? await _dbPersistAtomicCellCandidates(entityPath, propName,
            candidates.filter(candidate => candidate.candidate_id !== val.candidate_id), ctx, val.entry_id)
          : null;
        if (!atomic) await _apiPutValue(val, { _delete: true });
        showStatus('削除しました');
        // 値削除の Undo: _dbUndoValue は _apiPutValue で書き戻すが、削除済みファイルへの
        // PUT は失敗するため、専用の undo (再作成) / redo (再削除) を組む
        // currentVal は redo 時に削除する対象。undo の都度、再作成された新しいファイルに更新する
        const savedStatus = val.status || '採用';
        const savedNote = val.note || '';
        const savedRichHtml = oldRichHtml;
        let currentVal = { ...val };
        const pushDeleteHistory = () => {
          historyPush('値削除: ' + propName + '=' + old,
            async () => {
              if (atomic) {
                await _dbPersistAtomicCellCandidates(entityPath, propName, atomic.previous_candidates, ctx, val.entry_id, true);
                await refreshValueHistory();
                return;
              }
              const result = await _apiPostValue(entityPath, propName, old, savedStatus, savedNote, savedRichHtml);
              if (result) {
                currentVal = {
                  file: result.path || currentVal.file,
                  entry_path: entityPath,
                  property: propName,
                  candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result.candidate_index,
                  value: old,
                  status: savedStatus,
                  note: savedNote,
                };
                if (savedRichHtml) currentVal.rich_html = savedRichHtml;
              }
              await refreshValueHistory();
            },
            async () => {
              if (atomic) await _dbPersistAtomicCellCandidates(entityPath, propName, atomic.candidates, ctx, val.entry_id, true);
              else await _apiPutValue(currentVal, { _delete: true });
              await refreshValueHistory();
            },
            typeof historyOptions.historyScope === 'string' ? historyOptions.historyScope : _dbScope(dbPath)
          );
        };
        if (typeof historyPush === 'function') {
          if (deleteSlot) deleteSlot.capture(pushDeleteHistory);
          else pushDeleteHistory();
        }
        deleteSlot?.cancel();
        window.MeldexSheetCellRecovery?.clear({ entryPath: entityPath, property: propName,
          candidateIndex: val.candidate_index, value: '', operation: 'delete' });
        if (failedDraft) window.MeldexSheetCellRecovery?.clear(failedDraft);
        failedDraft = null;
        // Step 3: 部分更新化 (空文字列 delete) — 削除済み val をローカル pivotData から除去
        if (typeof _removeLocalPivotValue === 'function') _removeLocalPivotValue(val, entityPath, propName);
        if (ownsEditor()) {
          if (typeof _refreshAfterCellEdit === 'function') _refreshAfterCellEdit(span, entityPath, propName);
          else if (dbPath) selectDatabase(dbPath, ctx || undefined, { silent: true });
        }
        restoreEditedCellSelection(true, moveTo);
      } catch (e) {
        deleteSlot?.cancel();
        if (ownsEditor()) span.textContent = old;
        failedDraft = window.MeldexSheetCellRecovery?.keep({ dbPath, entryPath: entityPath, property: propName,
          candidateIndex: val.candidate_index, before: old, beforeRichHtml: oldRichHtml, value: '', operation: 'delete' });
        if (retainRejectedInput(e)) return;
        restoreEditedCellSelection(true);
        await _cellUiRecoverMutationFailure(dbPath, ctx, e, '削除');
      }
      return;
    }
    if (nextRichHtml) span.innerHTML = nextRichHtml;
    else span.textContent = nv || old;
    restoreEditedCellSelection(false, moveTo);
    if (nv && (nv !== old || nextRichHtml !== oldRichHtml)) {
      const saveRef = { ...val };
      val.value = nv;
      if (nextRichHtml) val.rich_html = nextRichHtml;
      else delete val.rich_html;
      // 取り消しの順番は保存の完了順ではなく確定の順にする。確定時に履歴の枠だけ先に取る。
      const historySlot = earlySlot || (typeof _dbReserveValueHistory === 'function'
        ? _dbReserveValueHistory(propName + ': ' + old + ' → ' + nv, val, dbPath, historyOptions) : null);
      // 描画後に送る保存も、送るまでの間から保存待ちとして数える（再読込・取り消しが追い越さないように）。
      let releaseScheduled = null;
      const scheduled = new Promise(resolve => { releaseScheduled = resolve; });
      if (typeof _dbTrackValueMutation === 'function') _dbTrackValueMutation(dbPath || '', scheduled);
      _cellUiScheduleAfterPaint(async () => {
        try {
          await _apiPutValue(saveRef, { new_value: nv, new_rich_html: nextRichHtml });
          releaseScheduled();
          if (typeof _syncValueRefAfterSave === 'function') _syncValueRefAfterSave(saveRef, val);
          else if (saveRef.file) val.file = saveRef.file;
          const pushUndo = () => {
            _dbUndoValue(propName + ': ' + old + ' → ' + nv, val, old, nv, oldRichHtml, nextRichHtml, historyOptions);
          };
          if (historySlot) historySlot.capture(pushUndo);
          else pushUndo();
          showStatus('保存しました', false, { passiveSave: true });
          window.MeldexSheetCellRecovery?.clear({ entryPath: entityPath, property: propName,
            candidateIndex: val.candidate_index, value: nv });
          if (failedDraft) window.MeldexSheetCellRecovery?.clear(failedDraft);
          failedDraft = null;
          if (ownsEditor()) {
            if (typeof _refreshAfterCellEdit === 'function') _refreshAfterCellEdit(span, entityPath, propName);
            else if (dbPath) selectDatabase(dbPath, ctx || undefined, { silent: true });
          }
          restoreEditedCellSelection(true, moveTo);
        } catch (e) {
          releaseScheduled();
          historySlot?.cancel();
          failedDraft = window.MeldexSheetCellRecovery?.keep({ dbPath, entryPath: entityPath, property: propName,
            candidateIndex: saveRef.candidate_index, before: old, beforeRichHtml: oldRichHtml, value: nv, richHtml: nextRichHtml });
          if (val.value === nv) {
            val.value = old;
            if (oldRichHtml) val.rich_html = oldRichHtml;
            else delete val.rich_html;
          }
          if (retainRejectedInput(e)) return;
          if (ownsEditor()) restoreOldDisplay();
          restoreEditedCellSelection(true);
          await _cellUiRecoverMutationFailure(dbPath, ctx, e, '保存');
        }
      });
    } else {
      earlySlot?.cancel();
    }
  };

  input.addEventListener('input', () => _cellUiAutosizeTextarea(input));
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => {
    composing = false;
    input.dataset.dbImeJustEnded = '1';
    setTimeout(() => { delete input.dataset.dbImeJustEnded; }, 0);
    if (!pendingBlurFinish) return;
    pendingBlurFinish = false;
    scheduleBlurFinish();
  });
  const scheduleBlurFinish = () => {
    if (composing) {
      pendingBlurFinish = true;
      return;
    }
    reserveEarlyHistorySlot();
    const generation = editorGeneration;
    setTimeout(() => {
      if (done || generation !== editorGeneration) return;
      const active = document.activeElement;
      if (active === input || input.contains(active) || isFormatSurface(active)) { releaseEarlyHistorySlot(); return; }
      finish();
    }, 0);
  };
  const outsidePointerDown = (ev) => {
    if (done || input.contains(ev.target) || isFormatSurface(ev.target)) return;
    if (!editedTd?.contains(ev.target)) focusMovedOutside = true;
    if (composing) {
      pendingBlurFinish = true;
      return;
    }
    reserveEarlyHistorySlot();
    const generation = editorGeneration;
    setTimeout(() => { if (generation === editorGeneration) finish(); }, 0);
  };
  document.addEventListener('pointerdown', outsidePointerDown, true);
  input.addEventListener('blur', scheduleBlurFinish);
  input.addEventListener('keydown', (e) => {
    if (_cellUiIsComposing(e)) return;
    if (_cellUiConsumeImeBoundaryKey(e)) return;
    if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); finish(); }
    if (e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); finish(e.shiftKey ? 'left' : 'right'); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); canceled = true; finish(); }
  });
}

function _cellUiAutosizeTextarea(input) {
  if (!input) return;
  const fixedHeight = Number(input.dataset?.dbFixedEditorHeight || 0);
  if (fixedHeight > 0) {
    input.style.height = fixedHeight + 'px';
    input.style.minHeight = fixedHeight + 'px';
    input.style.maxHeight = fixedHeight + 'px';
    // 固定高ではブラウザに収まりを判定させ、入力のたびの同期レイアウトを避ける。
    input.style.overflowY = 'auto';
    return;
  }
  const lineHeight = parseFloat(getComputedStyle(input).lineHeight) || 18;
  const maxHeight = Math.max(lineHeight * 10 + 8, 80);
  input.style.height = 'auto';
  const nextHeight = Math.min(input.scrollHeight, maxHeight);
  input.style.height = nextHeight + 'px';
  input.style.overflowY = input.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

/* ==============================
   ステータスドロップダウン
   ============================== */
function showStatusDropdown(dotEl, val, entityPath, propName) {
  // 列ロックチェック
  const dbPath = _cellUiDbPathForEntity(entityPath) || state.currentDbPath || '';
  const ctx = typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(dotEl, { dbPath })
    : null;
  const lockMsg = _cellUiColumnLockMessage(dbPath, propName, ctx);
  if (lockMsg) { showStatus(lockMsg); return; }
  closeAllDropdowns(ctx || dotEl);
  const dd = document.createElement('div');
  dd.className = 'status-dropdown';
  if (ctx?.paneId) dd.dataset.dbPaneId = ctx.paneId;

  const statuses = getStatusList(dbPath);
  if (typeof _dbApplyChipTypeTheme === 'function') _dbApplyChipTypeTheme(dd, dbPath, ctx);
  statuses.forEach(stObj => {
    const st = stObj.name;
    const item = document.createElement('div');
    item.className = 'status-dropdown-item';
    const d = document.createElement('span');
    d.style.cssText = 'width:8px;height:8px;border-radius:50%;display:inline-block;';
    d.style.background = stObj.color;
    item.appendChild(d);
    const label = document.createElement('span');
    label.className = 'db-status-label';
    label.textContent = st;
    item.appendChild(label);
    if (val.status === st) item.classList.add('selected');
    item.addEventListener('click', async () => {
      closeAllDropdowns(ctx || dotEl);
      const oldStatus = val.status || statuses[0]?.name || '案';
      try {
        await _apiPutValue(val, { new_status: st });
        _dbUndoStatus(val, oldStatus, st, { dbPath, ctx, entityPath });
        val.status = st;
        dotEl.style.background = stObj.color;
        dotEl.title = st;
        showStatus('ステータス更新: ' + st);
        // ステータス連動の自動日時入力
        const _ep = entityPath || state.currentEntityPath || val.file || '';
        let autoFilled = false;
        if (_ep && dbPath && typeof _autoFillOnStatusChange === 'function') {
          await _autoFillOnStatusChange(_ep, val.property || '', st, dbPath, { ctx });
          autoFilled = true;
        }
        const currentView = typeof _dbCurrentViewModeForContext === 'function'
          ? _dbCurrentViewModeForContext(ctx, dbPath)
          : (ctx?.viewMode || state.view);
        if (currentView === 'pivot' && dbPath) {
          if (autoFilled) {
            await selectDatabase(dbPath, ctx || undefined, { silent: true });
            return;
          }
          const _td = dotEl.closest('td');
          const _epRow = _td?.closest('tr')?.dataset?.entityName
            ? _entityPath(dbPath, _td.closest('tr').dataset.entityName)
            : (state.currentEntityPath || '');
          const _refreshed = _td && _epRow && typeof _tryRefreshPivotCellLocal === 'function'
            && _tryRefreshPivotCellLocal(_td, _epRow, propName, { dbPath, ctx });
          if (!_refreshed) selectDatabase(dbPath, ctx || undefined, { silent: true });
        }
        else if (state.view === 'entity' && state.currentEntityPath) selectEntity(state.currentEntityPath);
      } catch (e) {
        val.status = oldStatus;
        dotEl.style.background = _getStatusColor(oldStatus, dbPath);
        dotEl.title = oldStatus;
        await _cellUiRecoverMutationFailure(dbPath, ctx, e, 'ステータスの更新');
      }
    });
    dd.appendChild(item);
  });

  const rect = dotEl.getBoundingClientRect();
  const _z = _getZoom();
  dd.style.position = 'fixed';
  dd.style.left = (rect.left / _z) + 'px';
  dd.style.top = (rect.bottom / _z + 2) + 'px';
  document.body.appendChild(dd);
  clampPopupToViewport(dd);
  _enableDropdownKeyNav(dd, '.status-dropdown-item');

  setTimeout(() => {
    const closer = (e) => {
      if (!dd.contains(e.target)) { closeAllDropdowns(ctx || dotEl); document.removeEventListener('pointerdown', closer); }
    };
    document.addEventListener('pointerdown', closer);
  }, 0);
}

function closeAllDropdowns(scope) {
  const paneId = scope?.paneId
    || scope?.dataset?.dbPaneId
    || scope?.dataset?.paneId
    || scope?.closest?.('[data-pane-id]')?.dataset?.paneId
    || '';
  const escapedPaneId = MeldexEscape.cssIdent(paneId);
  const paneRoot = scope?.containerEl
    || (paneId ? document.querySelector(`[data-pane-id="${escapedPaneId}"]`) : null);
  document.querySelectorAll('.status-dropdown, .cell-inline-dd, .user-dropdown').forEach(el => {
    if (paneId && el.dataset.dbPaneId && el.dataset.dbPaneId !== paneId) return;
    if (paneId && !el.dataset.dbPaneId && (!paneRoot || !paneRoot.contains(el))) return;
    try { el.dispatchEvent(new CustomEvent('db-dropdown-cancel')); } catch {}
    el.remove();
  });
}

function _positionCellDropdown(dd, anchorEl, options = {}) {
  if (!dd) return;
  const fallbackAnchor = typeof _dbCurrentVisualActiveCell === 'function' ? _dbCurrentVisualActiveCell() : null;
  const anchor = (anchorEl && anchorEl.isConnected ? anchorEl : null)
    || (fallbackAnchor && fallbackAnchor.isConnected ? fallbackAnchor : null);
  const rect = anchor?.getBoundingClientRect?.();
  const validRect = rect
    && Number.isFinite(rect.left)
    && Number.isFinite(rect.top)
    && Number.isFinite(rect.bottom)
    && rect.width >= 0
    && rect.height >= 0;
  dd.style.position = 'fixed';
  dd.style.visibility = 'hidden';
  if (options.minWidth !== false && validRect) {
    const z = typeof _getZoom === 'function' ? _getZoom() : 1;
    const minWidth = Math.max(Number(options.minWidth || 0), rect.width / z);
    if (minWidth > 0) dd.style.minWidth = minWidth + 'px';
  }
  if (validRect && typeof positionPopup === 'function') {
    positionPopup(dd, rect, { prefer: options.prefer || 'below', gap: options.gap ?? 2 });
    return;
  }
  if (!dd.parentNode) document.body.appendChild(dd);
  const gap = options.gap ?? 2;
  const z = typeof _getZoom === 'function' ? _getZoom() : 1;
  dd.style.left = validRect ? (rect.left / z) + 'px' : gap + 'px';
  dd.style.top = validRect ? (rect.bottom / z + gap) + 'px' : gap + 'px';
  dd.style.visibility = 'visible';
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(dd);
}

// ドロップダウンにキーボードナビゲーションを付与（上下左右キー + Enter）
function _enableDropdownKeyNav(dd, itemSelector) {
  let activeIdx = -1;
  const isNavItemVisible = (el) => {
    if (!el?.isConnected) return false;
    if (el.offsetParent !== null) return true;
    const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : null;
    if (rects && rects.length > 0) return true;
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    return !style || (style.display !== 'none' && style.visibility !== 'hidden');
  };
  const getItems = () => [...dd.querySelectorAll(itemSelector)].filter(isNavItemVisible);
  const activeInputText = (target) => {
    const tag = String(target?.tagName || '').toUpperCase();
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return '';
    return String(target.value || '').trim();
  };
  const findAddItemIndex = (items, query) => {
    if (!query) return -1;
    const lower = query.toLowerCase();
    return items.findIndex(item => {
      const text = String(item.textContent || '').trim();
      return item.dataset?.ddAdd === '1'
        || (text.includes('追加') && text.toLowerCase().includes(lower));
    });
  };
  // 強調中の候補要素（検索で候補が作り直されたかの判定に使う）。
  let activeEl = null;
  const highlight = (items, idx) => {
    activeEl = items[idx] || null;
    items.forEach((el, i) => {
      el.style.outline = i === idx ? '2px solid var(--accent)' : '';
      el.style.outlineOffset = i === idx ? '-2px' : '';
    });
    if (items[idx]) items[idx].scrollIntoView({ block: 'nearest' });
  };
  const setActiveFromItem = (item) => {
    const items = getItems();
    const idx = items.indexOf(item);
    if (idx >= 0) {
      activeIdx = idx;
      highlight(items, activeIdx);
    }
  };
  const bindItems = () => {
    getItems().forEach(item => {
      if (item.dataset.ddNavBound === '1') return;
      item.dataset.ddNavBound = '1';
      item.addEventListener('pointerenter', () => setActiveFromItem(item));
    });
  };
  // 開いた時の強調は、今の値の候補（data-dd-initial）を優先し、無ければ先頭の候補にする。「解除」は既定にしない
  // （2026-11-21 探索: セレクトで Enter→Enter と押すだけで値が消え、画面には元の値が残っていた）。
  const ensureInitialActive = () => {
    bindItems();
    const items = getItems();
    if (items.length > 0 && activeIdx < 0) {
      let idx = items.findIndex(item => item.dataset?.ddInitial === '1');
      if (idx < 0) idx = items.findIndex(item => !item.classList?.contains('status-dropdown-clear'));
      if (idx < 0) idx = 0;
      activeIdx = idx;
      highlight(items, idx);
    }
  };
  // 初期状態で先頭をアクティブにする。キー入力が次フレームより先に来ても選択位置を安定させる。
  ensureInitialActive();
  requestAnimationFrame(ensureInitialActive);
  const handler = (e) => {
    if (!document.body.contains(dd)) {
      document.removeEventListener('keydown', handler, true);
      return;
    }
    if (_cellUiIsComposing(e)) return;
    if (_cellUiConsumeImeBoundaryKey(e)) return;
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', 'Tab', 'Delete'].includes(e.key)) return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.altKey)) return;
    if (e.key === 'Delete' && (e.ctrlKey || e.metaKey || e.altKey)) return;
    // 検索・新規値入力欄では左右キーを候補移動に奪わず、通常のキャレット移動に任せる。
    // 上下キーと Enter/Tab は候補ナビゲーションとして引き続き扱う。
    const targetTag = String(e.target?.tagName || '').toUpperCase();
    if (e.key === 'Delete' && (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || e.target?.isContentEditable)) return;
    // 行内の削除・色設定ボタンでは、Enter/Tabを候補の選択へ置き換えない。
    if (targetTag === 'BUTTON' && dd.contains(e.target) && e.key !== 'Escape') return;
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight')
        && (targetTag === 'INPUT' || targetTag === 'TEXTAREA')) return;
    bindItems();
    const items = getItems();
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    const recordDebug = (phase) => {
      try {
        window.__meldexLastDropdownNav = {
          phase,
          key: e.key,
          activeIdx,
          itemTexts: items.map(item => (item.textContent || '').trim()),
          activeText: items[activeIdx] ? (items[activeIdx].textContent || '').trim() : '',
        };
      } catch {}
    };
    recordDebug('before');
    if (items.length === 0 && e.key !== 'Escape') return;
    if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
      const addIdx = e.key === 'ArrowDown' ? findAddItemIndex(items, activeInputText(e.target)) : -1;
      // 末尾から先頭へ循環する（追加候補へのジャンプは、まだそこに居ない時だけ）
      // 検索入力で候補が作り直された直後は、古い番号が偶然追加候補と同じでも
      // 追加候補は表示上まだ選ばれていない（強調は消えた要素に付いていた）。
      const onAddItem = addIdx >= 0 && addIdx === activeIdx && items[addIdx] === activeEl;
      activeIdx = (addIdx >= 0 && !onAddItem)
        ? addIdx
        : (activeIdx >= items.length - 1 ? 0 : activeIdx + 1);
      highlight(items, activeIdx);
    } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
      // 先頭から末尾へ循環する
      activeIdx = activeIdx <= 0 ? items.length - 1 : activeIdx - 1;
      highlight(items, activeIdx);
    } else if (e.key === 'ArrowLeft') {
      activeIdx = 0;
      highlight(items, activeIdx);
    } else if (e.key === 'ArrowRight') {
      activeIdx = items.length - 1;
      highlight(items, activeIdx);
    } else if (e.key === 'Enter') {
      if (activeIdx < 0 && items.length) activeIdx = 0;
      const activeItem = items[activeIdx];
      if (activeItem && typeof activeItem._ddActivate === 'function') activeItem._ddActivate();
      else if (activeItem) activeItem.click();
    } else if (e.key === 'Delete') {
      const deleteButton = items[activeIdx]?.querySelector('.db-option-delete');
      if (deleteButton && !deleteButton.disabled) deleteButton.click();
    } else if (e.key === 'Escape') {
      try { dd.dispatchEvent(new CustomEvent('db-dropdown-cancel')); } catch {}
      closeAllDropdowns(dd);
    }
    recordDebug('after');
  };
  document.addEventListener('keydown', handler, true);
  // ドロップダウンが消えたらリスナーを解除
  const cleanup = () => {
    if (!document.body.contains(dd)) {
      document.removeEventListener('keydown', handler, true);
      observer?.disconnect?.();
    }
  };
  const filter = (mutation) => !document.body.contains(dd)
    || Array.from(mutation.removedNodes || []).some((node) => node === dd || !!node.contains?.(dd));
  const observer = window.GBMutationBus
    ? window.GBMutationBus.subscribe('db-cell-dropdown-' + Math.random().toString(36).slice(2), { filter, callback: cleanup, throttle: 30 })
    : new MutationObserver(cleanup);
  if (!window.GBMutationBus) observer.observe(document.body, { childList: true, subtree: true });
}
