function updateNoteToc(editor) {
  const pc = editor || window.GBEditorHost?.element('page-content') || document.getElementById('page-content');
  const toc = editor ? editor.closest('[data-editor-host],#page-view')?.querySelector('[data-editor-local-id="note-toc"],#note-toc')
    : window.GBEditorHost?.element('note-toc') || document.getElementById('note-toc');
  if (!pc || !toc) return;

  const mobileClose = '<button type="button" class="note-toc-mobile-close" data-e2e-id="note-toc-mobile-close" aria-label="目次を閉じる" title="目次を閉じる">×</button>';
  const bindMobileClose = () => {
    toc.querySelector('.note-toc-mobile-close')?.addEventListener('click', () => {
      if (typeof toggleNoteToc === 'function') toggleNoteToc();
    });
  };
  const headings = pc.querySelectorAll('h1, h2, h3, h4, h5, h6');
  if (headings.length === 0) {
    toc.innerHTML = mobileClose + '<div class="note-toc-empty">見出しがありません</div>';
    bindMobileClose();
    return;
  }

  let html = '';
  headings.forEach((h, i) => {
    const level = parseInt(h.tagName[1]);
    const text = h.textContent.trim() || '(無題)';
    // 見た目（インデント・色・省略）とホバーは gb-tools.part01.part02.css の
    // .note-toc-item / .note-toc-level-N に持たせる。インラインstyleでハイライトすると、
    // ポインタが乗ったまま目次を作り直したときに mouseleave が来ず消えなくなる。
    html += `<button type="button" class="note-toc-item note-toc-level-${level}" data-note-toc-level="${level}" data-note-toc-index="${i}"`
      + ` data-e2e-id="note-toc-item-${i}" title="${esc(text)}">${esc(text)}</button>`;
  });
  toc.innerHTML = mobileClose + html;
  bindMobileClose();
  // 目次はDOMごと差し替わるため、テーマの適用対象マークを付け直す。
  // これを省くとテーマ側のホバー色だけが失効する。
  try { window.MeldexThemeManager?.applyThemeUiApplications?.(null, { forceTargets: true }); } catch (_) { /* テーマ未初期化 */ }
  toc.querySelectorAll('[data-note-toc-index]').forEach(item => {
    const activate = () => {
      const index = Number(item.dataset.noteTocIndex);
      const target = pc.querySelectorAll('h1, h2, h3, h4, h5, h6')[index];
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    item._meldexActivateNoteToc = activate;
    item.addEventListener('click', activate);
  });
}

/* ==============================
   エントリページ描画 (グリッド + 編集 UI + D&D 並べ替え + 親DBリンク)
   ============================== */
function _entityParentDir(entityPath) {
  if (!entityPath) return '';
  const i = entityPath.lastIndexOf('/');
  return i >= 0 ? entityPath.substring(0, i) : '';
}

function _entityPropControlId(prefix, propName) {
  const suffix = Array.from(String(propName || 'property'))
    .map(ch => /[A-Za-z0-9_-]/.test(ch) ? ch : ch.codePointAt(0).toString(16))
    .join('-')
    .replace(/-+/g, '-')
    .slice(0, 80) || 'property';
  return `${prefix}-${suffix}`;
}

// エントリ単位のプロパティ並び順 (DB ごとに共有)
function getEntryPropOrder(dbPath) {
  if (typeof getDbViewConfig !== 'function' || !dbPath) return null;
  return getDbViewConfig(dbPath).entryPropOrder || null;
}
function setEntryPropOrder(dbPath, order) {
  if (typeof getDbViewConfig !== 'function' || !dbPath) return;
  const c = getDbViewConfig(dbPath);
  c.entryPropOrder = order;
  if (typeof saveDbViewConfig === 'function') saveDbViewConfig(dbPath, c);
}

async function _saveEntryPropAddedValue(grid, entityPath, propName, value, status, note, options) {
  const ownerHistoryScope = typeof options?.historyScope === 'function' ? options.historyScope() : undefined;
  let path = entityPath;
  let viewPath = grid.__entryPropEntityPath;
  let reference;
  const applyResult = result => {
    path = result.new_path || path;
    reference = { file: result.path || path, entry_path: path, property: propName,
      candidate_id: result.candidate_id, entry_id: result.entry_id,
      candidate_index: result.candidate_index, entry_revision: result.revision };
  };
  const refresh = async () => {
    try {
      const fresh = await apiFetch('/entity?path=' + encodeURIComponent(path));
      // Undo may run after another topic has reused this container.
      if (grid.isConnected && grid.__entryPropEntityPath === viewPath) {
        renderEntityPropsGridInto(grid, fresh, path, options);
        viewPath = path;
      }
    } catch (error) {
      showStatus('値は保存しました。表示を更新してください: ' + error.message, true);
    }
  };
  applyResult(await _apiPostValue(path, propName, value, status, note));
  if (typeof historyPush === 'function') {
    const db = options?.parentDb || _entityParentDir(path);
    const scope = ownerHistoryScope !== undefined ? ownerHistoryScope
      : typeof _dbScopeForPath === 'function' ? _dbScopeForPath(db)
      : typeof _dbScope === 'function' ? _dbScope(db) : 'db:' + db;
    historyPush('候補値追加: ' + propName + '=' + value, async () => {
      if (reference.candidate_id || reference.candidate_index != null) {
        await _apiPutValue(reference, { _delete: true });
      } else if (reference.file && reference.file !== path) {
        await apiPost('/outliner/delete', { path: reference.file });
      } else {
        throw new Error('追加した候補値を識別できません');
      }
      await refresh();
    }, async () => {
      const result = await _apiPostValue(path, propName, value, status, note, undefined, { entry_id: reference.entry_id });
      applyResult(result);
      await refresh();
    }, scope);
  }
  // A refresh failure after the write must not leave a retryable save button.
  showStatus('候補値を追加しました');
  await refresh();
}

function _showEntryPropInlineAdd(valuesEl, grid, data, entityPath, propName, options) {
  const opts = options || {};
  const parentDb = opts.parentDb || _entityParentDir(entityPath);
  const lockMsg = parentDb && typeof checkColumnEditable === 'function'
    ? checkColumnEditable(parentDb, propName)
    : '';
  if (lockMsg) { showStatus(lockMsg); return; }
  if (!valuesEl || valuesEl.querySelector('.entry-prop-inline-add')) {
    valuesEl?.querySelector?.('.entry-prop-inline-add input')?.focus();
    return;
  }
  const singleValueOnly = parentDb && (typeof hidesCandidateStatusUi === 'function'
    ? hidesCandidateStatusUi(parentDb) : typeof getStatusEnabled === 'function' && !getStatusEnabled(parentDb));
  if (singleValueOnly && valuesEl.querySelector('.cell-value')) {
    showStatus('このシートは1セル1値運用です（ステータス機能オフ）');
    return;
  }

  // カラー列は、テキスト入力ではなく共通カラーパレットで色を選んで追加する。
  const _ptcAdd = (parentDb && typeof getPropertyTypes === 'function') ? getPropertyTypes(parentDb)[propName] : null;
  if (_ptcAdd?.type === 'color' && typeof openColorPalette === 'function') {
    let saved = false;
    let saveTimer = null;
    openColorPalette(valuesEl, '', (color) => {
      if (saved) return;
      const hex = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(String(color || '').trim()) ? color.trim() : '';
      clearTimeout(saveTimer);
      if (!hex) return;
      // ライブ変更のたびに保存せず、色が落ち着いてから1回だけ候補値を追加する
      const persistColor = async () => {
        if (saved) return;
        if (!valuesEl.isConnected) return;
        const drawer = valuesEl.closest?.('#cloud-mobile-side-drawer');
        if (drawer && !drawer.classList.contains('open')) return;
        if (typeof _cellUiRuntimeReadOnly === 'function' && _cellUiRuntimeReadOnly(valuesEl)) {
          saveTimer = setTimeout(persistColor, 120);
          return;
        }
        saved = true;
        try {
          await _saveEntryPropAddedValue(grid, entityPath, propName, hex, '採用', '', opts);
        } catch (e) { saved = false; showStatus('候補値の追加に失敗しました', true); }
      };
      saveTimer = setTimeout(persistColor, 300);
    });
    return;
  }

  const statusOn = !parentDb || typeof getStatusEnabled !== 'function' || getStatusEnabled(parentDb);
  const row = document.createElement('div');
  row.className = 'entry-prop-inline-add';
  row.style.cssText = 'display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:4px;';

  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = '値を入力';
  input.style.cssText = 'flex:1 1 160px;min-width:120px;padding:3px 6px;background:var(--bg2);color:var(--fg);border:1px solid var(--accent);border-radius:3px;font-size:12px;';
  row.appendChild(input);

  let statusSelect = null;
  if (statusOn) {
    statusSelect = document.createElement('select');
    statusSelect.style.cssText = 'width:auto;padding:3px 6px;font-size:12px;';
    ['案', '採用', 'ボツ', '掲載済み'].forEach(status => {
      const opt = document.createElement('option');
      opt.value = status;
      opt.textContent = status;
      if (status === '案') opt.selected = true;
      statusSelect.appendChild(opt);
    });
    row.appendChild(statusSelect);
  }

  const noteInput = document.createElement('input');
  noteInput.type = 'text';
  noteInput.placeholder = '備考';
  noteInput.style.cssText = 'flex:1 1 120px;min-width:100px;padding:3px 6px;background:var(--bg2);color:var(--fg);border:1px solid var(--border);border-radius:3px;font-size:12px;';
  row.appendChild(noteInput);

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'gb-btn gb-btn-sm';
  saveBtn.title = '候補値を追加';
  saveBtn.setAttribute('aria-label', '候補値を追加');
  saveBtn.innerHTML = typeof lucide === 'function' ? lucide('check', 14) : '追加';
  row.appendChild(saveBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gb-btn gb-btn-sm';
  cancelBtn.title = 'キャンセル';
  cancelBtn.setAttribute('aria-label', 'キャンセル');
  cancelBtn.innerHTML = typeof lucide === 'function' ? lucide('x', 14) : '取消';
  row.appendChild(cancelBtn);

  let saving = false;
  const cancel = () => { if (!saving) row.remove(); };
  const submit = async () => {
    if (saving || !row.isConnected) return;
    const value = input.value.trim();
    if (!value) { showStatus('値を入力してください', true); input.focus(); return; }
    const status = statusSelect ? statusSelect.value : '採用';
    const note = noteInput.value.trim();
    saving = true;
    row.querySelectorAll('input, select, button').forEach(control => { control.disabled = true; });
    try {
      await _saveEntryPropAddedValue(grid, entityPath, propName, value, status, note, opts);
      row.remove();
    } catch (e) {
      saving = false;
      row.querySelectorAll('input, select, button').forEach(control => { control.disabled = false; });
      showStatus('候補値の追加に失敗しました', true);
    }
  };

  saveBtn.addEventListener('click', submit);
  cancelBtn.addEventListener('click', cancel);
  row.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  });
  valuesEl.appendChild(row);
  input.focus();
}

// 1列分の値一覧を valuesEl へ描画する共通ヘルパー。
// 列一覧のカードとエントリレイアウトの field セル（gb-db-entity-layout-cells.js）が共有し、
// 値の見た目と編集挙動を1箇所に揃える。戻り値の isComputedProp は「候補値を追加できない
// 計算列（rollup/formula）か」で、呼び出し元の＋ボタン表示判定に使う。
function _applyEntityPropReadOnly(valuesEl) {
  if (!valuesEl) return;
  valuesEl.classList.add('entity-prop-values-readonly');
  valuesEl.setAttribute('aria-readonly', 'true');
  valuesEl.querySelectorAll('button').forEach(button => {
    button.hidden = true;
    button.disabled = true;
  });
  valuesEl.querySelectorAll('input, select, textarea').forEach(control => { control.disabled = true; });
  valuesEl.querySelectorAll('[contenteditable="true"]').forEach(editor => editor.setAttribute('contenteditable', 'false'));
  valuesEl.querySelectorAll('[draggable="true"]').forEach(item => { item.draggable = false; });
  const blockMutation = (event) => {
    if (event.target?.closest?.('a, .relation-link')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  // pointerdown は遮断しない。閲覧専用でも文字選択・コピー開始とタッチスクロールは必要で、
  // 値の変更開始は click / dblclick / contextmenu / dragstart / mutation keys 側で止める。
  ['click', 'dblclick', 'contextmenu', 'dragstart'].forEach(type => {
    valuesEl.addEventListener(type, blockMutation, true);
  });
  valuesEl.addEventListener('keydown', (event) => {
    if (!['Enter', ' ', 'F2', 'Delete', 'Backspace'].includes(event.key)) return;
    blockMutation(event);
  }, true);
}

function renderEntityPropValuesInto(valuesEl, propName, data, entityPath, propTypes, options = {}) {
  const ownValues = Object.prototype.hasOwnProperty.call(data.properties || {}, propName) ? data.properties[propName] : [];
  const values = filterValues(ownValues || []);
  const ptc = propTypes[propName];
  // ロールアップ/数式型は保存値でなくその場の計算結果を1つだけ表示する（表セルと同じ見え方）。
  // 未変換の生値が複数残っていても計算結果は1本にまとめ、値が無くても空の計算結果を表示する。
  const isComputedProp = ptc?.type === 'rollup' || ptc?.type === 'formula';
  const renderValues = isComputedProp
    ? [values[0] || { value: '', status: '採用' }]
    : (['image', 'location'].includes(ptc?.type) && values.length === 0)
      ? [{ value: '', status: '採用', file: entityPath, property: propName, candidate_index: null }]
      : values;
  renderValues.forEach(val => {
    let valEl;
    if (typeof createTypedValueElement === 'function' && ptc) {
      valEl = createTypedValueElement(val, entityPath, propName, 'small', ptc, {
        entityData: data.properties,
        propTypes,
        viewType: options.viewType,
        dbPath: options.dbPath, ctx: options.ctx,
        historyScope: options.historyScope,
        onHistoryChanged: options.onHistoryChanged,
        readOnly: options.readOnly === true,
      });
    } else if (typeof createValueElement === 'function') {
      valEl = createValueElement(val, entityPath, propName, undefined, {
        readOnly: options.readOnly === true, dbPath: options.dbPath, ctx: options.ctx,
      });
    }
    if (valEl) valuesEl.appendChild(valEl);
    if (val.relations && val.relations.length > 0) {
      const relDiv = document.createElement('div');
      relDiv.className = 'relation-links';
      relDiv.style.marginLeft = '12px';
      val.relations.forEach(r => {
        const link = document.createElement('span');
        link.className = 'relation-link';
        link.textContent = (r.entity || '') + (r.role ? ' (' + r.role + ')' : '');
        link.addEventListener('click', (e) => { e.stopPropagation(); navigateToEntity(r.entity); });
        relDiv.appendChild(link);
      });
      valuesEl.appendChild(relDiv);
    }
  });
  if (options.readOnly === true) _applyEntityPropReadOnly(valuesEl);
  return { isComputedProp };
}

// プロパティグリッドを指定 container に描画する共通関数 (entity-view と詳細パネルで共有)
function renderEntityPropsGridInto(grid, data, entityPath, options) {
  if (!grid) return;
  grid.__entryPropEntityPath = entityPath;
  const opts = options || {};
  // Cloud/mobile の容量・ロック状態は表示中にも変化する。古い描画closureが false を
  // 捕捉していても、grid の現在状態を優先して変更操作を再生成しない。
  const readOnly = opts.readOnly === true || grid.__MeldexRuntimeReadOnly === true;
  if (grid.__MeldexRuntimeReadOnly === true) grid.__MeldexRuntimeNeedsEditableRerender = true;
  const effectiveOptions = { ...opts, readOnly };
  const parentDb = opts.parentDb || _entityParentDir(entityPath);
  const propTypes = opts.propTypes || (typeof getPropertyTypes === 'function' ? getPropertyTypes(parentDb) : null) || {};
  const emptyProperties = Array.isArray(opts.emptyProperties)
    ? opts.emptyProperties.filter(name => typeof name === 'string' && Object.prototype.hasOwnProperty.call(propTypes, name)) : [];
  const allProps = [...new Set([...Object.keys(data.properties || {}), ...emptyProperties])].filter(name => !(data.quick_memo === true && name === '種別'
    && ((data.properties || {})[name] || []).every(item => item.value === 'メモ')));
  const layout = typeof getPropertyLayout === 'function'
    ? getPropertyLayout(parentDb, allProps, { ctx: opts.ctx })
    : { order: getEntryPropOrder(parentDb) || [...allProps].sort(), hidden: [], groups: [] };
  const groupedProps = typeof applyPropertyLayout === 'function'
    ? applyPropertyLayout(allProps, layout)
    : [{ title: '', props: layout.order || allProps }];
  const propNames = groupedProps.flatMap(group => group.props || []);
  const layoutEditMode = !readOnly && typeof isPropertyLayoutEditMode === 'function' && isPropertyLayoutEditMode(parentDb);
  grid.innerHTML = '';
  // grid container にもクラスを付けて CSS が当たるように
  grid.classList.add('entity-props-grid-container');
  if (!grid._candidateLongPressBound && typeof addLongPressHandler === 'function') {
    grid._candidateLongPressBound = true;
    addLongPressHandler(grid, event => event.target.closest('.cell-value')?._openCandidateMenu?.(event), {
      shouldStart: event => !event.target.closest('input, textarea, select, [contenteditable="true"], .cell-value-more')
        && !!event.target.closest('.cell-value')?._openCandidateMenu,
    });
    grid.addEventListener('contextmenu', event => {
      if (event.defaultPrevented || event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      const value = event.target.closest('.cell-value');
      const trigger = value?.querySelector(':scope > .cell-value-more:not([hidden])');
      if (!trigger || !value._openCandidateMenu || getComputedStyle(trigger).display !== 'none') return;
      event.preventDefault();
      event.stopPropagation();
      value._openCandidateMenu(event);
    });
  }

  // 開閉状態・列幅は dbPath (エントリの親フォルダ) 単位で view_config に保存する。
  // フルページ/サブパネル/モバイルドロワーいずれもこの共通関数を経由するため自動的に反映される。
  const storedViewState = typeof _entityPropsViewState === 'function'
    ? _entityPropsViewState(parentDb, entityPath)
    : { collapsed: false, colWidth: 300 };
  const viewState = readOnly && typeof grid.__entityPropsReadonlyCollapsed === 'boolean'
    ? { ...storedViewState, collapsed: grid.__entityPropsReadonlyCollapsed }
    : storedViewState;
  grid.style.setProperty('--entity-prop-col-width', viewState.colWidth + 'px');
  // エントリレイアウト: 「列一覧 ⇄ エントリレイアウト」タブ行（シート配下のエントリのみ表示）。
  // レイアウトタブが選ばれている間は、列一覧のヘッダー/本体の代わりに自由配置キャンバスを描画する。
  let activeEntityLayoutTab = null;
  let entityLayoutRerender = null;
  let entityLayoutOptions = null;
  if (opts.topicTabs === true && opts.topicLayoutId && typeof GBEntityLayout !== 'undefined') {
    const state = GBEntityLayout.getState?.(parentDb);
    const requested = String(opts.topicLayoutId);
    const exists = requested === GBEntityLayout.COLUMNS_TAB_ID
      || state?.layouts?.some(layout => layout.id === requested);
    if (exists) {
      activeEntityLayoutTab = requested;
      entityLayoutRerender = () => renderEntityPropsGridInto(grid, data, entityPath, options);
      entityLayoutOptions = { ...effectiveOptions, parentDb, propTypes };
    }
  } else if (opts.topicTabs !== true && typeof GBEntityLayout !== 'undefined' && GBEntityLayout?.buildTabBar) {
    const elRerender = () => renderEntityPropsGridInto(grid, data, entityPath, options);
    const elOpts = { ...effectiveOptions, parentDb, propTypes };
    const elTabBar = GBEntityLayout.buildTabBar(grid, data, entityPath, elOpts, parentDb, elRerender);
    if (elTabBar) {
      grid.appendChild(elTabBar.el);
      activeEntityLayoutTab = elTabBar.activeTab;
      entityLayoutRerender = elRerender;
      entityLayoutOptions = elOpts;
    }
  }

  // ヘッダーの表示可否は「プロパティが1つも定義されていないか」で判定する (allProps基準)。
  // レイアウト編集で全プロパティを非表示にしただけの場合はヘッダー(と並び替えツールバーへの導線)を残す。
  if (typeof _buildEntityPropsHeader === 'function') {
    const headerOptions = activeEntityLayoutTab && activeEntityLayoutTab !== GBEntityLayout.COLUMNS_TAB_ID
      ? { ...effectiveOptions, showColumnWidth: false }
      : effectiveOptions;
    grid.appendChild(_buildEntityPropsHeader(grid, data, entityPath, headerOptions, parentDb, allProps.length > 0, viewState));
  }

  // 開閉状態は列一覧タブだけでなく、同じシートで共有するカスタムレイアウトにも適用する。
  // タブ行と開閉ヘッダーは残し、どのレイアウトを表示していたかを保ったまま再表示できるようにする。
  if (activeEntityLayoutTab && activeEntityLayoutTab !== GBEntityLayout.COLUMNS_TAB_ID) {
    if (viewState.collapsed) return;
    GBEntityLayout.renderLayoutBody(
      grid,
      data,
      entityPath,
      entityLayoutOptions,
      parentDb,
      activeEntityLayoutTab,
      entityLayoutRerender,
    );
    return;
  }

  // プロパティ本体 (並び替えツールバー + グループ見出し + カード)。閉じている間は丸ごと隠す。
  // display:contents にすることで、このラッパー自体はグリッドのレイアウトに関与せず、
  // 子要素 (カード等) が引き続き外側グリッドの直接の子として複数列に配置される。
  const body = document.createElement('div');
  body.className = 'entity-props-body';
  body.dataset.e2eId = 'entity-props-body';
  body.style.display = viewState.collapsed ? 'none' : 'contents';
  grid.appendChild(body);

  if (!readOnly && typeof renderPropertyLayoutToolbar === 'function') {
    renderPropertyLayoutToolbar(grid, data, entityPath, effectiveOptions, body);
  }
  groupedProps.forEach(group => {
    if (group.title) {
      const title = document.createElement('h4');
      title.className = 'gb-prop-group-title';
      title.textContent = group.title;
      body.appendChild(title);
    }
    (group.props || []).forEach(propName => {
    const card = document.createElement('div');
    card.className = 'entry-prop-card' + (layoutEditMode ? ' layout-editing' : '');
    card.dataset.propName = propName;
    // カード自体は draggable にしない。専用ハンドル（entry-prop-drag-handle）だけで
    // 並べ替えられるようにし、値要素の文字選択（gb-entity-props-selection.js）と
    // ゴーストカードが競合しないようにする（シート表示・ビュー状態・エントリ操作の
    // 改善計画 2026-08-04。行ドラッグハンドル row-drag-handle と同じ慣行）。
    card.draggable = false;
    let dragHandle = null;
    const nameEl = document.createElement('div');
    nameEl.className = 'entry-prop-name';
    if (layoutEditMode) {
      dragHandle = document.createElement('span');
      dragHandle.className = 'entry-prop-drag-handle';
      dragHandle.draggable = true;
      dragHandle.title = 'ドラッグして並べ替え';
      dragHandle.dataset.e2eId = _entityPropControlId('entry-prop-drag', propName);
      dragHandle.setAttribute('role', 'button');
      dragHandle.setAttribute('aria-label', 'ドラッグして並べ替え: ' + propName);
      dragHandle.innerHTML = typeof lucide === 'function' ? lucide('gripVertical', 14) : '☰';
      dragHandle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      nameEl.appendChild(dragHandle);
    }
    // 各列名の前にアイコンを表示する（列へユーザーが設定したアイコンを優先、無ければ列タイプのアイコン）
    const userPropIcon = propTypes[propName]?.icon;
    if (userPropIcon && typeof GBIconAssets !== 'undefined' && GBIconAssets?.render) {
      const typeIcon = document.createElement('span');
      typeIcon.className = 'entry-prop-type-icon';
      typeIcon.setAttribute('aria-hidden', 'true');
      typeIcon.innerHTML = GBIconAssets.render(userPropIcon, 14);
      nameEl.appendChild(typeIcon);
    } else if (typeof lucide === 'function' && typeof getPropertyTypeIcon === 'function') {
      const typeIcon = document.createElement('span');
      typeIcon.className = 'entry-prop-type-icon';
      typeIcon.setAttribute('aria-hidden', 'true');
      typeIcon.innerHTML = lucide(getPropertyTypeIcon(propTypes[propName]?.type), 14);
      nameEl.appendChild(typeIcon);
    }
    const nameText = document.createElement('span');
    nameText.className = 'entry-prop-name-text';
    const nameCharacters = Array.from(propName);
    for (let start = 0; start < nameCharacters.length; start += 5) {
      if (start) nameText.appendChild(document.createElement('br'));
      nameText.appendChild(document.createTextNode(nameCharacters.slice(start, start + 5).join('')));
    }
    nameEl.appendChild(nameText);
    card.appendChild(nameEl);
    const valuesEl = document.createElement('div');
    valuesEl.className = 'entry-prop-values cell-values';
    const { isComputedProp } = renderEntityPropValuesInto(valuesEl, propName, data, entityPath, propTypes, { readOnly, dbPath: opts.ctx?.dbPath || parentDb, ctx: opts.ctx, historyScope: opts.historyScope, onHistoryChanged: opts.onHistoryChanged });
    if (layoutEditMode) {
      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.className = 'gb-prop-hide-btn';
      hideBtn.title = '列一覧から非表示';
      hideBtn.dataset.e2eId = _entityPropControlId('entity-prop-hide', propName);
      hideBtn.dataset.propName = propName;
      hideBtn.innerHTML = typeof lucide === 'function' ? lucide('eyeOff', 12) : '非表示';
      hideBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const next = typeof getPropertyLayout === 'function' ? getPropertyLayout(parentDb, allProps, { ctx: opts.ctx }) : layout;
        next.hidden = Array.from(new Set([...(next.hidden || []), propName]));
        if (!await savePropertyLayout(parentDb, next, { ctx: opts.ctx })) return;
        renderEntityPropsGridInto(grid, data, entityPath, options);
      });
      valuesEl.appendChild(hideBtn);
    }
    // ロールアップ/数式型は計算結果であり候補値を追加できないため、＋ボタンは出さない
    // （シート表側の _nonValueTypes 除外と同じ扱い）。1セル1値で運用するシート（制作管理）
    // も同様に出さない — 押しても _showEntryPropInlineAdd が拒否する空振りボタンになり、
    // シート表側と見た目が食い違うため（シート表: gb-db-table.part02.js の _allowAdd）。
    const _hideAddButton = parentDb && typeof hidesCandidateStatusUi === 'function'
      && hidesCandidateStatusUi(parentDb);
    if (!readOnly && !isComputedProp && !_hideAddButton) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'cell-add-btn';
      addBtn.dataset.e2eId = _entityPropControlId('entity-prop-add', propName);
      addBtn.dataset.propName = propName;
      addBtn.innerHTML = typeof lucide === 'function' ? lucide('plus', 14) : '+';
      addBtn.title = '候補値を追加';
      addBtn.setAttribute('aria-label', '候補値を追加');
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _showEntryPropInlineAdd(valuesEl, grid, data, entityPath, propName, effectiveOptions);
      });
      // ＋（候補値を追加）は独立行ではなく、値群の末尾（最後の値と同じ行）にインライン配置する。
      const lastValueEl = !layoutEditMode
        ? Array.from(valuesEl.children).reverse().find(el => el.classList && el.classList.contains('cell-value'))
        : null;
      if (lastValueEl) {
        const tail = document.createElement('div');
        tail.className = 'entry-prop-value-tail';
        valuesEl.insertBefore(tail, lastValueEl);
        tail.appendChild(lastValueEl);
        tail.appendChild(addBtn);
      } else {
        valuesEl.appendChild(addBtn);
      }
    }
    card.appendChild(valuesEl);

    // D&D 並べ替え (DB 単位の順序保存。同 DB のすべてのエントリ表示で共有)
    // dragstart/dragend はドラッグ操作を実際に開始できる要素（専用ハンドル）へ付ける。
    // dragover/dragleave/drop はドロップ先判定なのでカード全体のままでよい
    // （ハンドル以外の場所へドロップしても、そのカードの位置へ挿入される）。
    if (dragHandle) {
      dragHandle.addEventListener('dragstart', (e) => {
        if (!layoutEditMode) return;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/x-meldex-entry-prop', propName);
        card.classList.add('dragging');
      });
      dragHandle.addEventListener('dragend', () => {
        card.classList.remove('dragging');
        grid.querySelectorAll('.entry-prop-card.drag-over-left, .entry-prop-card.drag-over-right')
          .forEach(el => el.classList.remove('drag-over-left', 'drag-over-right'));
      });
    }
    card.addEventListener('dragover', (e) => {
      if (!layoutEditMode) return;
      if (!e.dataTransfer.types.includes('text/x-meldex-entry-prop')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = card.getBoundingClientRect();
      const isLeft = (e.clientX - rect.left) < rect.width / 2;
      card.classList.toggle('drag-over-left', isLeft);
      card.classList.toggle('drag-over-right', !isLeft);
    });
    card.addEventListener('dragleave', () => {
      card.classList.remove('drag-over-left', 'drag-over-right');
    });
    card.addEventListener('drop', async (e) => {
      if (!layoutEditMode) return;
      e.preventDefault();
      const fromName = e.dataTransfer.getData('text/x-meldex-entry-prop');
      const isLeft = card.classList.contains('drag-over-left');
      card.classList.remove('drag-over-left', 'drag-over-right');
      if (!fromName || fromName === propName) return;
      const arr = propNames.filter(n => n !== fromName);
      const idx = arr.indexOf(propName);
      const insertIdx = idx >= 0 ? idx + (isLeft ? 0 : 1) : arr.length;
      arr.splice(insertIdx, 0, fromName);
      if (parentDb) {
        const next = typeof getPropertyLayout === 'function' ? getPropertyLayout(parentDb, allProps, { ctx: opts.ctx }) : { order: arr, hidden: [], groups: [] };
        next.order = arr;
        if (typeof savePropertyLayout === 'function') {
          const owner = typeof opts.historyScope === 'function' ? opts.historyScope() : opts.historyScope;
          const historyScope = typeof owner === 'string' ? owner : undefined;
          const renderCurrent = () => {
            if (!grid.isConnected || grid.__entryPropEntityPath !== entityPath) return false;
            renderEntityPropsGridInto(grid, data, entityPath, options);
            return true;
          };
          const onRestore = _entityPropsHistoryRestore(parentDb, renderCurrent,
            historyScope ?? (typeof _dbViewConfigHistoryScope === 'function' ? _dbViewConfigHistoryScope(parentDb) : undefined));
          const pending = savePropertyLayout(parentDb, next, { ctx: opts.ctx, historyScope, onRestore });
          // The immediate saver records the draft before its first await.
          // Show that order now, then repaint the rolled-back state if rejected.
          renderCurrent();
          if (!await pending) renderCurrent();
          return;
        } else {
          setEntryPropOrder(parentDb, arr);
        }
      }
      // 同じ container を再描画 (entity-view からも詳細パネルからも呼べる)
      renderEntityPropsGridInto(grid, data, entityPath, options);
    });
    body.appendChild(card);
  });
  });
}

// エントリ自由記述の保存先/方式を決定する。
// - entityPathが.mdで終わる（新形式=1エントリ1ファイル）: /value経由、entry_revisionでCAS
// - それ以外（旧形式=フォルダ型エントリ）: 実体は ep + '/_freetext.md' への/file保存、etagでCAS
function _entityFreeTextTarget(entityPath) {
  const path = String(entityPath || '');
  if (!path) return { path: '', mode: 'file' };
  return path.endsWith('.md') ? { path, mode: 'value' } : { path: path + '/_freetext.md', mode: 'file' };
}

function _entityFreeTextShowConflictPending(hostEl, entityPath, documentKey) {
  window.MeldexConflictPendingBanner?.show?.(documentKey, {
    label: '競合を保留中',
    e2eId: 'entity-freetext-conflict-pending-banner',
    onConfirm: () => {
      _entityFreeTextReviewConflict(hostEl, entityPath, documentKey)
        .catch(() => showStatus('トピック本文の競合確認に失敗しました', true));
    },
  });
}

function _entityFreeTextRestoreConflictReview(hostEl, entityPath, documentKey, record) {
  const coordinator = window.MeldexDocumentSaveCoordinator;
  if (coordinator && record) {
    const current = coordinator.getConflict?.(documentKey);
    if (!current || current.generation !== record.generation) return;
    coordinator.restoreConflict?.(documentKey, record);
  }
  _entityFreeTextShowConflictPending(hostEl, entityPath, documentKey);
}

async function _entityFreeTextReviewConflict(hostEl, entityPath, documentKey) {
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const record = coordinator?.requestConflictReview?.(documentKey) || null;
  if (coordinator && !record) return;
  const generation = record?.generation ?? null;
  const target = _entityFreeTextTarget(entityPath);
  const localMd = hostEl && typeof htmlToMd === 'function'
    ? (window.MeldexNoteSaveAdapter?.serialize?.(hostEl) ?? htmlToMd(hostEl.innerHTML))
    : String(record?.localMd || '');
  window.MeldexConflictPendingBanner?.hide?.(documentKey);
  const keepLocal = typeof cfConfirm === 'function'
    ? await cfConfirm('このトピック本文は他の場所で更新されています。今の編集内容で上書きしますか？（キャンセルすると最新版を読み込み、今の編集内容は下書きに残ります）')
    : false;
  try {
    if (!hostEl || hostEl.dataset.entityPath !== entityPath) {
      _entityFreeTextRestoreConflictReview(hostEl, entityPath, documentKey, record);
      return;
    }
    if (keepLocal) {
      const result = target.mode === 'value'
        ? await apiPut('/value?path=' + encodeURIComponent(target.path), {
            new_body: localMd,
            skip_if_missing: true,
          })
        : await apiPut('/file?path=' + encodeURIComponent(target.path), {
            content: localMd,
            force_overwrite: true,
          });
      const resolved = coordinator?.resolveConflict?.(documentKey, generation);
      if (coordinator && !resolved) {
        throw new Error('トピック本文の競合状態が更新されたため、上書き結果を確定できません');
      }
      hostEl.dataset.lastSavedMd = localMd;
      if (target.mode === 'value') {
        hostEl.dataset.lastSavedRevision = (result?.revision != null)
          ? String(result.revision)
          : hostEl.dataset.lastSavedRevision || '';
      } else {
        hostEl.dataset.lastSavedEtag = result?.etag || hostEl.dataset.lastSavedEtag || '';
        if (result?.transport_revision && coordinator?.normalizeTransportRevision) {
          hostEl.dataset.lastSavedTransportRevision = coordinator.normalizeTransportRevision(
            coordinator.currentTransportName(),
            result.transport_revision,
          );
        }
      }
      coordinator?.bindDocumentIdentity?.(target.path, result || {});
      if (resolved) window.MeldexConflictPendingBanner?.hide?.(documentKey);
      await window.MeldexDraftRecovery?.markSynced?.(target.path);
      showStatus('自分の編集でトピック本文を上書き保存しました');
      return;
    }

    await window.MeldexDraftRecovery?.saveDraft?.(
      target.path,
      localMd,
      hostEl.dataset.lastSavedEtag || hostEl.dataset.lastSavedRevision || '',
    );
    const latest = await apiFetch('/entity?path=' + encodeURIComponent(entityPath));
    if (!hostEl || hostEl.dataset.entityPath !== entityPath) {
      _entityFreeTextRestoreConflictReview(hostEl, entityPath, documentKey, record);
      return;
    }
    const latestMd = String(latest?.page_content || '');
    hostEl.innerHTML = latestMd.trim() && typeof mdToHtml === 'function'
      ? (typeof applyAutoLinks === 'function'
          ? applyAutoLinks(mdToHtml(latestMd, { basePath: entityPath }), entityPath, { displayPath: _entityFreeTextDisplayPath(entityPath) })
          : mdToHtml(latestMd))
      : '';
    window.MeldexImageLoading?.trackAll?.(hostEl);
    hostEl.dataset.lastSavedMd = latestMd;
    hostEl.dataset.lastSavedRevision = (latest?.revision != null) ? String(latest.revision) : '';
    hostEl.dataset.lastSavedEtag = latest?.freetext_etag || '';
    hostEl.dataset.lastSavedTransportRevision = '';
    window.MeldexNoteSaveAdapter?.rememberLoadedBaseline?.(hostEl, latestMd);
    const resolved = coordinator?.resolveConflict?.(documentKey, generation);
    if (coordinator && !resolved) {
      throw new Error('トピック本文の競合状態が更新されたため、再読込結果を確定できません');
    }
    if (resolved) window.MeldexConflictPendingBanner?.hide?.(documentKey);
    _bindEntityFreeTextParticipant(hostEl, entityPath);
    showStatus('最新版のトピック本文を読み込みました');
  } catch (error) {
    _entityFreeTextRestoreConflictReview(hostEl, entityPath, documentKey, record);
    throw error;
  }
}

// /api/entity のrevisionは新形式エントリの論理版、/api/file の
// transport_revisionは実ファイルの保存先固有版で役割が異なる。参加登録時は
// metadata_onlyのidentityだけを文書キー統合へ使い、/valueのCASへファイルetagを
// 流用しない。旧形式の_freetext.mdだけは同じ/file経路なので読込etagも保持する。
function _bindEntityFreeTextParticipant(hostEl, entityPath) {
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const target = _entityFreeTextTarget(entityPath);
  if (!coordinator || !hostEl || !target.path) return;
  const provisionalKey = coordinator.documentKeyForPath(target.path);
  coordinator.registerParticipant(provisionalKey, hostEl);
  if (coordinator.isConflictPending?.(provisionalKey)) {
    _entityFreeTextShowConflictPending(hostEl, entityPath, provisionalKey);
  }
  Promise.resolve(apiFetch(
    '/file?path=' + encodeURIComponent(target.path) + '&metadata_only=true',
    { silentError: true },
  )).then((metadata) => {
    if (!metadata || hostEl.dataset.entityPath !== entityPath) return;
    const documentKey = coordinator.bindDocumentIdentity?.(target.path, metadata) || provisionalKey;
    coordinator.registerParticipant(documentKey, hostEl);
    if (target.mode === 'file' && metadata.transport_revision && coordinator.normalizeTransportRevision) {
      hostEl.dataset.lastSavedTransportRevision = coordinator.normalizeTransportRevision(
        coordinator.currentTransportName(),
        metadata.transport_revision,
      );
    }
    if (coordinator.isConflictPending?.(documentKey)) {
      _entityFreeTextShowConflictPending(hostEl, entityPath, documentKey);
    }
  }).catch(() => {
    // 新規の旧形式エントリ本文では _freetext.md がまだ無い。初回保存の
    // create_onlyで生成するため、metadata 404は表示や入力を妨げない。
  });
}

// 工程2-C項目5・6: エントリ自由記述の保存を保存コーディネーター経由へ接続する。
// メインパネル（ft.oninput/onblur）とタブ/パネル切替flush（flushPendingEditorAutosave）の
// 双方から呼ばれる共有関数にすることで、同じ文書に対する保存経路の分断を無くす。
// hostEl は dataset.lastSavedMd / lastSavedRevision / lastSavedEtag を保持する
// contenteditable要素（メインパネルの#entity-freetext、モバイルドロワーの本文editor等）。
async function _saveEntityFreeText(hostEl, entityPath, md, opts) {
  const target = _entityFreeTextTarget(entityPath);
  if (!target.path) return true;
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const revision = (hostEl && hostEl.dataset && hostEl.dataset.lastSavedRevision) || '';
  const transportRevision = (hostEl && hostEl.dataset && hostEl.dataset.lastSavedTransportRevision) || '';
  const etag = (hostEl && hostEl.dataset && hostEl.dataset.lastSavedEtag) || '';
  if (!coordinator) {
    // コーディネーター未ロード時のフォールバック（従来の直接呼び出し。旧シグネチャ互換）。
    const res = target.mode === 'value'
      ? await apiPut('/value?path=' + encodeURIComponent(target.path), {
          new_body: md,
          skip_if_missing: true,
          ...(revision !== '' ? { base_revision: Number(revision) } : {}),
        })
      : await apiPut('/file?path=' + encodeURIComponent(target.path), {
          content: md,
          ...((transportRevision || etag) ? {
            if_match_etag: etag,
            transport_revision: transportRevision,
            skip_if_missing: true,
          } : {
            create_only: true,
          }),
        });
    if (typeof _handleFreeTextSkippedMissingSave === 'function' && _handleFreeTextSkippedMissingSave(res)) return false;
    return true;
  }
  const documentKey = coordinator.documentKeyForPath(target.path);
  if (hostEl) coordinator.registerParticipant(documentKey, hostEl);
  const guardedTransportRevision = transportRevision || etag;
  const sendFn = (previousResult) => (target.mode === 'value'
    ? apiPut('/value?path=' + encodeURIComponent(target.path), {
        new_body: md, skip_if_missing: true,
        ...((previousResult?.revision ?? revision) !== ''
          ? { base_revision: Number(previousResult?.revision ?? revision) }
          : {}),
      })
    : apiPut('/file?path=' + encodeURIComponent(target.path), {
        content: md,
        ...((previousResult?.transport_revision || previousResult?.etag || guardedTransportRevision) ? {
          if_match_etag: coordinator.revisionTokenForWrite(
            previousResult?.transport_revision || previousResult?.etag || guardedTransportRevision,
          ),
          transport_revision: previousResult?.transport_revision
            || previousResult?.etag
            || guardedTransportRevision,
          skip_if_missing: true,
        } : {
          create_only: true,
        }),
      }));
  try {
    const res = await coordinator.requestSave(documentKey, hostEl, target.path, md, sendFn, {
      reason: (opts && opts.reason) || 'entity-freetext',
    });
    if (res && res.conflictPending) return false;
    if (typeof _handleFreeTextSkippedMissingSave === 'function' && _handleFreeTextSkippedMissingSave(res)) return false;
    if (hostEl && hostEl.dataset && hostEl.dataset.entityPath === entityPath) {
      hostEl.dataset.lastSavedMd = (res && res.savedMd != null) ? res.savedMd : md;
      if (target.mode === 'value') hostEl.dataset.lastSavedRevision = (res && res.revision != null) ? String(res.revision) : revision;
      else {
        hostEl.dataset.lastSavedEtag = (res && res.etag) || etag;
        if (res?.transport_revision && coordinator.normalizeTransportRevision) {
          hostEl.dataset.lastSavedTransportRevision = coordinator.normalizeTransportRevision(
            coordinator.currentTransportName(),
            res.transport_revision,
          );
        }
      }
    }
    if (res) coordinator.bindDocumentIdentity?.(target.path, res);
    return true;
  } catch (error) {
    if (error?.status === 409 || error?.meldexCode === 'etag_conflict') {
      coordinator.reportConflict(documentKey, {
        path: target.path,
        localMd: md,
        localEtag: target.mode === 'value' ? revision : etag,
        serverDetail: (error && error.meldexDetail && typeof error.meldexDetail === 'object') ? error.meldexDetail : null,
      });
      _entityFreeTextShowConflictPending(hostEl, entityPath, documentKey);
    }
    throw error;
  }
}

function _setEntityCreateActionButton(button, iconName, label) {
  if (!button) return;
  button.type = 'button';
  button.className = 'entity-create-action-btn';
  button.setAttribute('aria-label', label);
  button.textContent = '';
  if (typeof lucide === 'function') {
    const icon = document.createElement('span');
    icon.className = 'entity-create-action-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = lucide(iconName, 14);
    button.appendChild(icon);
  }
  const text = document.createElement('span');
  text.className = 'entity-create-action-label';
  text.textContent = label;
  button.appendChild(text);
}

function renderEntityPage(data) {
  // data = {entity, properties: {propName: [{value, status, note, file, ...}]}, page_content}
  if (window.MeldexEntityDetail?.mount) {
    const entityPath = state.currentEntityPath;
    const mainPaneId = window.GBPaneDefaultLayout?.resolveMainPaneId?.({ contentOnly: true });
    const entityTab = typeof GBTabs !== 'undefined' ? GBTabs.getActiveTab(mainPaneId) : null;
    const origin = entityTab?.type === 'entity' && entityTab.path === entityPath
      ? entityTab.state?.parentSheetOrigin : null;
    const controller = window.MeldexEntityDetail.mount({
      root: document.getElementById('entity-view'),
      path: entityPath,
      surface: 'main',
      data,
      onOpenParent: async parent => {
        if (origin?.surface === 'subpanel' && window.GBSubPanel?.openParentSheet) {
          const saved = await controller.flush();
          if (saved === false || saved?.ok === false || state.currentEntityPath !== entityPath) return false;
          return window.GBSubPanel.openParentSheet(parent, origin);
        }
        return window.MeldexEntityDetail.openParentInMain(parent, origin);
      },
    });
    // 描き終わりを返す。読み直しの入口はこれを待つ（待たないと「読み直しが終わった」後に描き直しが来て、
    // その間に打った文字が画面から消えていた）。
    return controller.ready.then((mounted) => {
      if (!mounted || state.currentEntityPath !== entityPath) return mounted;
      if (typeof _renderEntityActions === 'function') _renderEntityActions(data, entityPath);
      if (typeof _renderEntityBacklinks === 'function') _renderEntityBacklinks(data, entityPath);
      return mounted;
    });
  }
  document.getElementById('entity-title').textContent = data.entity || '';

  const entityPath = state.currentEntityPath;
  const parentDb = _entityParentDir(entityPath);

  // 親 DB へのリンク
  const linkBox = document.getElementById('entity-parent-link');
  if (linkBox) {
    linkBox.innerHTML = '';
    if (parentDb) {
      const parentName = parentDb.split('/').pop() || parentDb;
      const a = document.createElement('a');
      a.textContent = '← ' + parentName;
      a.title = parentDb;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof selectDatabase === 'function') selectDatabase(parentDb);
      });
      linkBox.appendChild(a);
    }
  }

  // プロパティグリッド描画 (共通関数を使用)
  const grid = document.getElementById('entity-props-grid');
  if (grid) {
    renderEntityPropsGridInto(grid, data, entityPath, { parentDb });
  }

  // ノートエリア (entity-freetext): page_content が空なら隠して「ノートを作成」ボタン表示
  const ft = document.getElementById('entity-freetext');
  const noteBtnBox = document.getElementById('entity-create-note-btn');
  const rtToolbar = document.getElementById('entity-rt-toolbar');
  const rawContent = data.page_content || '';
  const hasNote = rawContent.trim() !== '';
  if (ft) ft.dataset.entityNoteCreated = hasNote ? '1' : '0';
  if (noteBtnBox) {
    noteBtnBox.innerHTML = '';
    const chatBtn = document.createElement('button');
    _setEntityCreateActionButton(chatBtn, 'messageSquare', 'チャットを作成');
    chatBtn.dataset.e2eId = 'entity-create-chat';
    chatBtn.addEventListener('click', () => {
      if (typeof window.openEntityChatForPath === 'function') {
        window.openEntityChatForPath(entityPath);
      } else if (typeof openFileChat === 'function') {
        openFileChat(entityPath);
      }
    });
    if (!hasNote) {
      ft.style.display = 'none';
      if (rtToolbar) rtToolbar.style.display = 'none';
      const btn = document.createElement('button');
      _setEntityCreateActionButton(btn, 'filePlus', 'ノートを作成');
      btn.dataset.e2eId = 'entity-create-note';
      btn.addEventListener('click', () => {
        // ノートを作成: 空のコンテンツで初期化、エディタを表示
        ft.style.display = '';
        ft.dataset.entityNoteCreated = '1';
        if (rtToolbar) rtToolbar.style.display = '';
        ft.innerHTML = '<p><br></p>';
        noteBtnBox.style.display = 'none';
        // 即時保存 (空ノートを作成)
        const ep = ft.dataset.entityPath;
        if (ep) {
          _saveEntityFreeText(ft, ep, '', { reason: 'entity-freetext-create' }).catch(() => { showStatus('自由記述の作成に失敗しました', true); });
        }
        ft.focus();
      });
      noteBtnBox.appendChild(btn);
      noteBtnBox.appendChild(chatBtn);
      noteBtnBox.style.display = '';
    } else {
      noteBtnBox.appendChild(chatBtn);
      noteBtnBox.style.display = '';
      ft.style.display = '';
      if (rtToolbar) rtToolbar.style.display = '';
    }
  }

  // Free text (with auto-links)
  ft.dataset.entityPath = entityPath;
  // 工程2-C項目5・6: 読込直後の保存済みbaseline（内容+revision/etag）をdatasetへ保持し、
  // 文書ID単位のarbiterへ参加登録する（新形式=revision、旧形式=freetext_etagのどちらか）。
  ft.dataset.lastSavedMd = hasNote ? rawContent : '';
  ft.dataset.lastSavedRevision = (data.revision != null) ? String(data.revision) : '';
  ft.dataset.lastSavedEtag = data.freetext_etag || '';
  ft.dataset.lastSavedTransportRevision = '';
  _bindEntityFreeTextParticipant(ft, entityPath);
  // Markdown→HTML変換してからauto-link適用 (rawContent は冒頭で取得済み)
  if (hasNote) {
    window.MeldexNoteDisplaySettings?.applyRubyPresentation?.(ft, window.MeldexNoteDisplaySettings.rubyPresentationFromFrontmatter(''));
    const ftHtml = applyAutoLinks(mdToHtml(rawContent, { basePath: entityPath }), entityPath, { displayPath: _entityFreeTextDisplayPath(entityPath) });
    ft.innerHTML = ftHtml;
    window.MeldexImageLoading?.trackAll?.(ft);
  } else {
    // ノート未作成時はエディタ自体を非表示にしているため innerHTML 不要
    ft.innerHTML = '';
  }

  if (ft._autoLinkHandler) ft.removeEventListener('click', ft._autoLinkHandler);
  if (ft._autoLinkDblHandler) { ft.removeEventListener('dblclick', ft._autoLinkDblHandler); ft._autoLinkDblHandler = null; }
  ft._autoLinkHandler = function(e) {
    const link = e.target.closest('.auto-link');
    if (link) { e.preventDefault(); onAutoLinkClick(link, e); }
  };
  ft.addEventListener('click', ft._autoLinkHandler);

  // 自動保存タイマー（2秒デバウンス）
  ft.oninput = function() {
    clearTimeout(window._ftAutoSaveTimer);
    window._ftAutoSaveTimer = setTimeout(() => {
      if (ft.textContent.trim() === '自由記述エリア（クリックして編集）') return;
      const md = htmlToMd(ft.innerHTML);
      const ep = ft.dataset.entityPath;
      if (!ep) return;
      _saveEntityFreeText(ft, ep, md, { reason: 'entity-freetext-auto' }).catch(() => { showStatus('自由記述の自動保存に失敗しました', true); });
    }, 2000);
  };

  ft.onblur = async function() {
    clearTimeout(window._ftAutoSaveTimer);
    if (this.textContent.trim() === '自由記述エリア（クリックして編集）') return;
    // 検索ハイライトのmarkタグを除去
    this.querySelectorAll('mark.file-search-highlight').forEach(m => m.replaceWith(...m.childNodes));
    this.normalize();

    const md = htmlToMd(this.innerHTML);

    const ep = this.dataset.entityPath;
    if (!ep) return;
    try {
      const saved = await _saveEntityFreeText(this, ep, md, { reason: 'entity-freetext-blur' });
      if (!saved) return;
      showStatus('自由記述を保存しました', false, { passiveSave: true });
      this.innerHTML = applyAutoLinks(mdToHtml(md, { basePath: ep }), ep, { displayPath: _entityFreeTextDisplayPath(ep) });
      window.MeldexImageLoading?.trackAll?.(this);
    } catch (e) { showStatus('自由記述の保存に失敗しました', true); }
  };

  // DBアクションボタン + バックリンク表示（gb-db-actions.js）
  if (typeof _renderEntityActions === 'function') _renderEntityActions(data, entityPath);
  if (typeof _renderEntityBacklinks === 'function') _renderEntityBacklinks(data, entityPath);
}

/* ==============================
   カスタムアンドゥ（execCommandが効かないDOM操作用）
   ============================== */
/* ヒストリー（Undo/Redo）→ gb-history.js に移動 */

// 既存のcontenteditable用カスタムundo
const _CUSTOM_UNDO_MAX = 50;
// HTML配列の既存契約を保ち、選択位置は配列に対応する別の弱参照へ保存する。
const _customUndoSelections = new WeakMap();
function _customUndoSelection(editable) {
  const sel = window.getSelection();
  if (!sel?.rangeCount || !editable.contains(sel.anchorNode) || !editable.contains(sel.focusNode)) return null;
  function point(node, offset) {
    const path = [];
    for (let current = node; current !== editable; current = current.parentNode) {
      path.unshift(Array.prototype.indexOf.call(current.parentNode.childNodes, current));
    }
    return { path, offset };
  }
  return { anchor: point(sel.anchorNode, sel.anchorOffset), focus: point(sel.focusNode, sel.focusOffset) };
}
function _restoreCustomUndoSelection(editable, snapshot) {
  function point(value) {
    let node = editable;
    for (const index of value.path) { node = node.childNodes[index]; if (!node) return null; }
    return { node, offset: Math.min(value.offset, node.nodeType === 3 ? node.length : node.childNodes.length) };
  }
  const anchor = snapshot && point(snapshot.anchor), focus = snapshot && point(snapshot.focus);
  const island = (anchor?.node.nodeType === 1 ? anchor.node : anchor?.node.parentElement)?.closest('[contenteditable="true"]');
  (island && editable.contains(island) ? island : editable).focus({ preventScroll: true });
  const sel = window.getSelection();
  if (anchor && focus && sel) sel.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
}
function _resetCustomUndo(editable) {
  editable._customUndoStack = []; editable._customRedoStack = [];
  editable._lastCustomOp = false; editable._customUndoInputPending = false;
  editable._customUndoDocument = _customUndoDocumentIdentity(editable);
}
function _customUndoDocumentIdentity(editable) {
  return JSON.stringify([editable.dataset.path || editable.dataset.entityPath || globalThis.GBEditorHost?.ownerOf?.(editable)?.path || '', editable._openPageLoadSeq]);
}
function _ensureCustomUndoDocument(editable) {
  const identity = _customUndoDocumentIdentity(editable);
  if (editable._customUndoDocument !== identity) _resetCustomUndo(editable);
}
// 編集面の現在のHTML。ノート本文は段落ごとの文字列を再利用する（1文字ごとに全体を書き出さない）。
// 返る文字列は editable.innerHTML と同じ。
function _customUndoHtml(editable) {
  const tracker = globalThis.MeldexNoteDomTracker;
  return tracker?.isTracked?.(editable) ? tracker.html(editable) : editable.innerHTML;
}
// 入力のたびに持つ「直前の内容」は、ノート本文では全体の文字列を作らずに控え（snap）で持ち、
// 元に戻す履歴へ積む時にだけ文字列にする。控えが無い面は従来どおり html の文字列で持つ。
function _customUndoSnap(editable) {
  const tracker = globalThis.MeldexNoteDomTracker;
  return tracker?.isTracked?.(editable) ? tracker.snapshot(editable) : null;
}
function _customUndoPush(stack, editable, snapshot = null) {
  const selections = _customUndoSelections.get(stack) || [];
  selections.length = stack.length; // no-op操作が既存の配列からpopされた場合も揃える。
  const html = snapshot ? snapshot.html : _customUndoHtml(editable);
  stack.push(html);
  selections.push({ html, selection: snapshot ? snapshot.selection : _customUndoSelection(editable),
    frontmatter: snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'frontmatter') ? snapshot.frontmatter : editable.dataset.frontmatter,
    embeds: html.includes('meldex-note-embed') ? globalThis.MeldexNoteEmbedBlock?.captureUndo?.(editable, html) : undefined });
  if (stack.length > _CUSTOM_UNDO_MAX) { stack.shift(); selections.shift(); }
  _customUndoSelections.set(stack, selections);
}
function _customUndoPop(stack) {
  const selections = _customUndoSelections.get(stack);
  const entry = selections?.[stack.length - 1];
  const html = stack.pop();
  if (selections) selections.length = stack.length;
  return { html, selection: entry?.html === html ? entry.selection : null,
    frontmatter: entry?.html === html ? entry.frontmatter : undefined,
    embeds: entry?.html === html ? entry.embeds : undefined };
}
function _pushCustomUndo(editable, snapshot = null) {
  _ensureCustomUndoDocument(editable);
  _customUndoPush(editable._customUndoStack, editable, snapshot);
  editable._customRedoStack.length = 0;
  editable._lastCustomOp = true;
  editable._customUndoInputPending = true;
}
function _customUndoHost(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  const host = el?.closest?.('#page-content, #entity-freetext, #dp-editable, .meldex-entity-detail-editor')
    || el?.closest?.('[contenteditable="true"]');
  if (!host?.isContentEditable) return null;
  const ownControl = el?.closest?.('input.note-checklist-check, [data-embed-action], .embed-media');
  if (!ownControl && el?.closest?.('[contenteditable]')?.getAttribute('contenteditable') === 'false') return null;
  if (host.matches(window.MeldexNoteBlockTypes?.EDITABLE_SELECTOR || ':not(*)')
      && !window.MeldexNoteBlockTypes.isEditableWritable(host)) return null;
  return host;
}
let _customUndoInProgress = false;
const _scopedNoteUndoStates = new WeakMap();
function _scopedNoteUndoState(editable) {
  if (!editable || globalThis.GBEditorHost?.ownerOf?.(editable)?.kind !== 'page') return null;
  _ensureCustomUndoDocument(editable);
  let value = _scopedNoteUndoStates.get(editable);
  if (!value || value.stack !== editable._customUndoStack) {
    const snap = _customUndoSnap(editable);
    value = { stack: editable._customUndoStack, snap, html: snap ? null : editable.innerHTML,
      selection: _customUndoSelection(editable), kind: '', time: 0, after: null, pending: null, composing: false };
    _scopedNoteUndoStates.set(editable, value);
  }
  return value;
}
function _syncScopedNoteUndoState(editable, value, kind = '') {
  if (!value) return;
  const tracker = globalThis.MeldexNoteDomTracker;
  value.snap = tracker?.isTracked?.(editable) ? tracker.snapshot(editable) : null;
  value.html = value.snap ? null : editable.innerHTML;
  value.selection = _customUndoSelection(editable);
  value.after = value.selection;
  value.kind = kind;
  value.time = Date.now();
  value.pending = null;
}
document.addEventListener('focusin', event => {
  _scopedNoteUndoState(_customUndoHost(event.target));
}, true);
document.addEventListener('selectionchange', () => {
  const editable = _customUndoHost(document.activeElement);
  const value = _scopedNoteUndoState(editable);
  if (value && !value.pending) value.selection = _customUndoSelection(editable);
});
document.addEventListener('beforeinput', event => {
  const editable = _customUndoHost(event.target);
  const value = _scopedNoteUndoState(editable);
  if (!value) return;
  if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
    event.preventDefault();
    _applyCustomUndo(editable, event.inputType === 'historyRedo');
    return;
  }
  const snap = _customUndoSnap(editable);
  value.pending = { snap, html: snap ? null : editable.innerHTML, selection: _customUndoSelection(editable) };
}, true);
document.addEventListener('compositionstart', event => {
  const value = _scopedNoteUndoState(_customUndoHost(event.target));
  if (value) { value.composing = true; value.kind = ''; }
}, true);
document.addEventListener('compositionend', event => {
  const editable = _customUndoHost(event.target);
  const value = _scopedNoteUndoState(editable);
  if (!value) return;
  value.composing = false;
  if (value.kind === 'composition' && editable._customUndoStack.at(-1) === _customUndoHtml(editable)) {
    _customUndoPop(editable._customUndoStack);
    editable._lastCustomOp = editable._customUndoStack.length > 0;
    value.kind = '';
  }
}, true);
function _applyCustomUndo(editable, redo) {
  if (!editable || !editable.isContentEditable) return false;
  _ensureCustomUndoDocument(editable);
  const source = redo ? editable._customRedoStack : editable._customUndoStack;
  if (!source.length || (!redo && !editable._lastCustomOp)) return false;
  const scroll = window.MeldexNoteRuby?.captureScroll?.(editable);
  _customUndoPush(redo ? editable._customUndoStack : editable._customRedoStack, editable);
  const snapshot = _customUndoPop(source);
  // 違う段落だけを差し替える。差し替えで再現できない時（埋め込みブロックを含む等）は全体を置き換える。
  if (!globalThis.MeldexNoteDomTracker?.applyHtml?.(editable, snapshot.html)) editable.innerHTML = snapshot.html;
  globalThis.MeldexNoteEmbedBlock?.restoreUndo?.(editable, snapshot.embeds);
  globalThis.MeldexNoteFileEmbed?.hydrateWithin?.(editable);
  if (snapshot.frontmatter !== undefined && editable.dataset.frontmatter !== snapshot.frontmatter) {
    editable.dataset.frontmatter = snapshot.frontmatter;
    editable._noteEditSerializeCache = null;
    window.MeldexNoteDisplaySettings?.applyToHost?.(editable, editable.dataset.path, snapshot.frontmatter);
  }
  editable._lastCustomOp = redo || editable._customUndoStack.length > 0;
  editable._customUndoInputPending = false;
  _restoreCustomUndoSelection(editable, snapshot.selection);
  _customUndoInProgress = true;
  try { editable.dispatchEvent(new Event('input', { bubbles: true })); }
  finally { _customUndoInProgress = false; window.MeldexNoteRuby?.restoreScroll?.(scroll); }
  return true;
}
document.addEventListener('keydown', function(e) {
  if (!e.ctrlKey || e.altKey || e.defaultPrevented || e.isComposing) return;
  const key = String(e.key).toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  const editable = _customUndoHost(document.activeElement);
  if (_applyCustomUndo(editable, key === 'y' || (key === 'z' && e.shiftKey)) || _scopedNoteUndoState(editable)) e.preventDefault();
}, true);

// Undo後の通常入力は古いRedoを破棄する。コールアウト内部からのinputも同じ文書へ集約する。
document.addEventListener('input', function(e) {
  const editable = _customUndoHost(e.target);
  if (!editable) return;
  _ensureCustomUndoDocument(editable);
  const scoped = _scopedNoteUndoState(editable);
  if (_customUndoInProgress) { _syncScopedNoteUndoState(editable, scoped); return; }
  if (editable._customUndoInputPending) {
    editable._customUndoInputPending = false;
    editable._lastCustomOp = true;
    _syncScopedNoteUndoState(editable, scoped);
    return;
  }
  if (scoped) {
    const before = scoped.pending || { html: scoped.html, snap: scoped.snap, selection: scoped.selection };
    const kind = scoped.composing || e.isComposing || /Composition/.test(e.inputType || '') ? 'composition' : e.inputType || 'command';
    const continuous = kind === scoped.kind && Date.now() - scoped.time < 750
      && (kind === 'composition' || (['insertText', 'deleteContentBackward', 'deleteContentForward'].includes(kind)
        && JSON.stringify(before.selection) === JSON.stringify(scoped.after)));
    // 直前の内容と変わったか。ノート本文は段落ごとの控え同士で比べ、全体の文字列は履歴へ積む時だけ作る。
    const tracker = globalThis.MeldexNoteDomTracker;
    const nowSnap = before.snap && tracker?.isTracked?.(editable) ? tracker.snapshot(editable) : null;
    const known = nowSnap ? tracker.sameSnapshot(before.snap, nowSnap) : null;
    const beforeHtml = () => (before.snap ? before.snap.html() : before.html);
    const changed = known == null ? beforeHtml() !== (nowSnap ? nowSnap.html() : editable.innerHTML) : !known;
    if (changed) {
      if (!continuous) _customUndoPush(editable._customUndoStack, editable, { html: beforeHtml(), selection: before.selection });
      editable._customRedoStack.length = 0;
      editable._lastCustomOp = true;
    }
    _syncScopedNoteUndoState(editable, scoped, kind);
    return;
  }
  editable._customRedoStack.length = 0;
  editable._lastCustomOp = false;
});

/* ==============================
   リッチテキスト
   ============================== */
let rtTarget = null;
let rtSavedSelection = null;

function _rtEditableFromNode(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  const editable = el?.closest?.('#page-content, #entity-freetext, #dp-editable, [data-editor-local-id="page-content"], .meldex-entity-detail-editor') || null;
  if (!editable || editable.contentEditable !== 'true') return null;
  return editable;
}

function _rtSelectionEditable(range) {
  const editable = _rtEditableFromNode(range?.commonAncestorContainer);
  if (!editable || !range) return null;
  if (!editable.contains(range.startContainer) || !editable.contains(range.endContainer)) return null;
  return editable;
}

function rtCaptureSelectionFromToolbar() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0).cloneRange();
  const editable = _rtSelectionEditable(range);
  if (!editable) return false;
  const host = window.GBEditorHost?.get();
  if (host?.kind === 'page' && !host.root.contains(editable)) return false;
  rtSavedSelection = range;
  rtTarget = editable;
  return true;
}

function rtRestoreSelection() {
  if (rtTarget && !rtTarget.isConnected) {
    rtTarget = null;
    rtSavedSelection = null;
    return;
  }
  if (rtTarget) rtTarget.focus();
  if (rtSavedSelection && _rtSelectionEditable(rtSavedSelection)) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(rtSavedSelection);
  }
}

function _rtEnsureEditableSelection() {
  let sel = window.getSelection();
  let range = sel?.rangeCount ? sel.getRangeAt(0) : null;
  let editable = _rtSelectionEditable(range);
  // 本文にカーソルを置き直したキー操作では、以前のツールバー用の範囲へ戻さない。
  // 色の入力欄などへフォーカスを移した場合だけ、退避した選択を復元する。
  if (!editable || !(editable === document.activeElement || editable.contains(document.activeElement))) {
    rtRestoreSelection();
    sel = window.getSelection();
    range = sel?.rangeCount ? sel.getRangeAt(0) : null;
    editable = _rtSelectionEditable(range);
  }
  if (!editable) return null;
  rtTarget = editable;
  rtSavedSelection = range.cloneRange();
  return editable;
}

function _rtBlockAtSelection(editable) {
  const sel = window.getSelection();
  if (!editable || !sel || sel.rangeCount === 0) return null;
  let node = sel.getRangeAt(0).startContainer;
  if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
  const block = node?.closest?.('h1,h2,h3,h4,h5,h6,p,div,blockquote,pre,li');
  if (!block || block === editable || !editable.contains(block)) return null;
  if (block.tagName === 'PRE' || block.closest('table, pre, code')) return null;
  return block;
}

function _rtReplaceBlockTag(block, tag) {
  if (!block || block.tagName === tag) return block;
  const next = document.createElement(tag.toLowerCase());
  while (block.firstChild) next.appendChild(block.firstChild);
  block.replaceWith(next);
  return next;
}

function _rtPlaceCaretInBlock(block) {
  if (!block) return;
  if (!block.childNodes.length) block.appendChild(document.createElement('br'));
  const range = document.createRange();
  range.selectNodeContents(block);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  rtSavedSelection = range.cloneRange();
}

function _rtDispatchEditableInput(editable) {
  if (!editable) return;
  editable.dispatchEvent(new Event('input', { bubbles: true }));
  const toc = document.getElementById('note-toc');
  if (toc && toc.style.display !== 'none' && typeof updateNoteToc === 'function') updateNoteToc();
}

function _rtClearNoteTitleAtSelection(editable) {
  const block = _rtBlockAtSelection(editable);
  if (!block) return;
  block.classList.remove('note-title');
  delete block.dataset.noteTitle;
}

function _rtApplyNoteTitle() {
  const editable = _rtEnsureEditableSelection();
  if (!editable) return;
  if (window.MeldexNoteBlockTypes) {
    return window.MeldexNoteBlockTypes.convertCurrentLineTo('h1', { editable, force: true,
      afterConvert: ({ newRoot }) => { newRoot.classList.add('note-title'); newRoot.dataset.noteTitle = '1'; },
    });
  }
  if (typeof _pushCustomUndo === 'function') _pushCustomUndo(editable);
  let block = _rtBlockAtSelection(editable);
  if (!block) {
    document.execCommand('formatBlock', false, 'H1');
    block = _rtBlockAtSelection(editable);
  }
  if (!block) return;
  block = _rtReplaceBlockTag(block, 'H1');
  block.classList.add('note-title');
  block.dataset.noteTitle = '1';
  _rtPlaceCaretInBlock(block);
  _rtDispatchEditableInput(editable);
}

function rtCmd(cmd, value, historyEditor) {
  const historyCommand = cmd === 'undo' || cmd === 'redo';
  const editable = historyCommand && historyEditor ? _customUndoHost(historyEditor) : _rtEnsureEditableSelection();
  if (!editable) return;
  if (historyCommand) {
    if (_applyCustomUndo(editable, cmd === 'redo') || _scopedNoteUndoState(editable)) return;
    if (historyEditor) editable.focus({ preventScroll: true });
  }
  const blockType = cmd === 'insertUnorderedList' ? 'ul' : cmd === 'insertOrderedList' ? 'ol'
    : cmd === 'insertCodeBlock' ? 'code'
    : cmd === 'formatBlock' ? (/^h[1-6]$/i.test(value || '') ? String(value).toLowerCase() : /^(p|div)$/i.test(value || '') ? 'body' : String(value || '').toLowerCase() === 'blockquote' ? 'quote' : '') : '';
  if (blockType && window.MeldexNoteBlockTypes) {
    const types = window.MeldexNoteBlockTypes;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    return types.convertSelectionTo(blockType, { editable, range, toggle: blockType !== 'body' });
  }
  document.execCommand(cmd, false, value || null);
  if (cmd === 'formatBlock') _rtClearNoteTitleAtSelection(editable);
}

function rtColor(cmd, value) {
  if (!_rtEnsureEditableSelection()) return;
  document.execCommand(cmd, false, value);
}

function openRtColorPalette(anchorEl, cmd) {
  if (!anchorEl || typeof openColorPalette !== 'function') return;
  const currentColor = getColorSwatchValue(anchorEl, anchorEl.dataset.rtColor || '');
  openColorPalette(anchorEl, currentColor, (color) => {
    const appliedColor = color || anchorEl.dataset.rtColor || (cmd === 'hiliteColor' ? '#1e1e1e' : '#d4d4d4');
    document.querySelectorAll(`.rt-color-swatch[data-rt-cmd="${cmd}"]`).forEach((swatch) => {
      swatch.dataset.rtColor = appliedColor;
      setColorSwatchValue(swatch, appliedColor);
    });
    rtColor(cmd, appliedColor);
  });
}

function syncRtToolbarColorSwatches(root) {
  (root || document).querySelectorAll('.rt-color-swatch').forEach((swatch) => {
    const color = swatch.dataset.rtColor || getColorSwatchValue(swatch, '');
    setColorSwatchValue(swatch, color);
  });
}

function rtHeading(tag) {
  if (!tag) return;
  if (String(tag).toUpperCase() === 'TITLE') {
    _rtApplyNoteTitle();
    return;
  }
  const editable = _rtEnsureEditableSelection();
  if (!editable) return;
  return rtCmd('formatBlock', tag);
}

function showRtToolbar(show) {
  const el = document.getElementById('rt-toolbar');
  if (el) el.style.display = show ? '' : 'none';
}

setTimeout(() => syncRtToolbarColorSwatches(), 0);

// === コールアウトブロック ===
const CALLOUT_PRESETS = [
  { icon: 'lightbulb', color: '#e6a700', type: '', label: 'ヒント' },
  { icon: 'circleAlert', color: '#3898ec', type: 'info', label: '情報' },
  { icon: 'alertTriangle', color: '#ecb438', type: 'warning', label: '注意' },
  { icon: 'zap', color: '#ec3838', type: 'danger', label: '重要' },
  { icon: 'checkSquare', color: '#38b450', type: 'success', label: '完了' },
  { icon: 'pencil', color: '', type: '', label: '注釈' },
  { icon: 'messageSquare', color: '#9b59b6', type: '', label: '考察' },
  { icon: 'crosshair', color: '#e67e22', type: '', label: '目標' },
  { icon: 'mapPin', color: '#e74c3c', type: '', label: 'ピン' },
  { icon: 'bookmark', color: '#1abc9c', type: '', label: 'ブックマーク' },
];

function _calloutMetadata(value) {
  const meta = {};
  for (const key of ['background', 'border', 'iconColor']) {
    const color = String(value?.[key] || '');
    if (/^(transparent|#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([\d\s.,%+-]+\))$/i.test(color)
      && CSS.supports('color', color)) meta[key] = color;
  }
  for (const key of ['label', 'keywords']) {
    if (value?.[key]) meta[key] = String(value[key]).slice(0, 500);
  }
  if (typeof value?.colorLinked === 'boolean') meta.colorLinked = value.colorLinked;
  return meta;
}

// 取り込んだXのポスト（> [!アイコン x-post] 名前 (@id) · 日時）を、Xと同じ形のカードにする。
// 画像・動画は取り込みが保存した _media の行だけを表示し、本文中のMarkdown風の文字は文字のまま出す。
const X_POST_MEDIA_LINE_RE = /^!\[([^\]]*)\]\(\/api\/media\/file\?path=(_media\/(?:blobs|thumbs)\/[0-9a-f]{2}\/[0-9a-f]{64}\.[A-Za-z0-9]{2,5})\)$/;

function _xPostFormatTime(raw) {
  const ms = Date.parse(String(raw || ''));
  if (!ms) return String(raw || '');
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function _xPostCardHtml(iconRaw, headerText, bodyLines, rawMarkdown, lineIndex) {
  const header = String(headerText || '').match(/^(.*) \(@([^)]*)\) · (.*)$/);
  const name = header ? header[1] : String(headerText || '');
  const handle = header ? header[2] : '';
  const time = header ? header[3] : '';
  const iconSpec = typeof GBIconAssets !== 'undefined' ? GBIconAssets.normalizeSpec(iconRaw) : iconRaw;
  const iconHtml = typeof GBIconAssets !== 'undefined'
    ? GBIconAssets.render(iconSpec, 40, { contextPath: _mdMediaBasePath })
    : (typeof lucide === 'function' ? lucide('userRound', 24) : '');
  const textParts = [];
  const media = [];
  for (const raw of bodyLines || []) {
    const lineText = String(raw ?? '');
    const m = lineText.match(X_POST_MEDIA_LINE_RE);
    if (m) {
      const isVideo = /\|type=video(?:\||$)/.test(m[1]);
      const label = m[1].split('|')[0] || (isVideo ? '動画' : '画像');
      media.push({ path: m[2], isVideo, label });
      continue;
    }
    textParts.push(lineText);
  }
  while (textParts.length && !textParts[textParts.length - 1].trim()) textParts.pop();
  const linkify = text => esc(text).replace(/https?:\/\/[^\s<>"'）」』】&]+/g,
    url => `<a href="${url}" class="x-post-link" style="color:var(--accent2);">${url}</a>`);
  const textHtml = textParts.map(t => t === '日本語訳'
    ? '<span class="x-post-translation-label">日本語訳</span>' : linkify(t)).join('\n');
  const shown = media.slice(0, 4);
  const mediaHtml = shown.length ? `<div class="x-post-media" data-count="${shown.length}">${shown.map(item => {
    const src = '/api/media/file?path=' + encodeURIComponent(item.path).replace(/%2F/g, '/');
    return item.isVideo
      ? `<div class="x-post-media-item is-video"><video src="${esc(src)}" controls preload="metadata" playsinline></video></div>`
      : `<div class="x-post-media-item" data-meldex-image-host data-path="${esc(item.path)}"><img data-meldex-content-image src="${esc(src)}" alt="${esc(item.label)}" loading="lazy"></div>`;
  }).join('')}</div>` : '';
  return `<div class="callout-block callout-x-post x-post-card" contenteditable="false" data-x-post-md="${esc(encodeURIComponent(rawMarkdown))}" data-e2e-id="note-x-post:${lineIndex}">`
    + `<span class="x-post-avatar" data-icon="${esc(iconSpec)}">${iconHtml}</span>`
    + `<div class="callout-body x-post-main" contenteditable="false">`
    + `<div class="x-post-header"><span class="x-post-name">${esc(name)}</span>`
    + (handle ? `<span class="x-post-handle">@${esc(handle)}</span>` : '')
    + (time ? `<span class="x-post-dot" aria-hidden="true">·</span><span class="x-post-time" title="${esc(time)}">${esc(_xPostFormatTime(time))}</span>` : '')
    + `</div><div class="x-post-text">${textHtml}</div>${mediaHtml}</div></div>`;
}

function _calloutColorsLinked(value) {
  if (typeof value?.colorLinked === 'boolean') return value.colorLinked;
  // 旧ノートの個別指定は保持し、指定のないコールアウトは連動を既定にする。
  return !(value?.background || value?.border);
}

function _calloutColorStyles(value, iconColor) {
  const meta = _calloutMetadata(value);
  if (!_calloutColorsLinked(meta)) return { background: meta.background || '', border: meta.border || '' };
  const accent = _calloutMetadata({ border: iconColor }).border || 'var(--page-callout-icon-fg, currentColor)';
  return { background: `color-mix(in srgb, ${accent} 10%, transparent)`,
    border: `color-mix(in srgb, ${accent} 30%, transparent)` };
}

function _calloutBlockColors(block) {
  return { background: block.dataset.calloutBackground, border: block.dataset.calloutBorder,
    colorLinked: block.dataset.calloutColorLinked === 'true' ? true
      : block.dataset.calloutColorLinked === 'false' ? false : undefined };
}

function _applyCalloutColorStyles(block) {
  const value = _calloutBlockColors(block);
  const iconColor = block.querySelector('.callout-icon')?.dataset.color;
  const linked = _calloutColorsLinked(value);
  const styles = _calloutColorStyles(value, iconColor);
  block.dataset.calloutColorLinked = String(linked);
  block.style.setProperty('--callout-linked-color', linked ? _calloutMetadata({ border: iconColor }).border || '' : '');
  // 入力時にChromiumが背景のインライン指定を整理しても、連動状態を失わない。
  block.style.backgroundColor = linked ? '' : styles.background;
  block.style.borderColor = linked ? '' : styles.border;
}

function _calloutImageLibraryKey(editable) {
  const workspace = window.MeldexRuntimeAdapter?.getWorkspaceState?.();
  const scope = workspace?.workspaceId || workspace?.workspace_id || workspace?.stableId
    || window.MeldexWorkspaces?.getActiveId?.() || window.MeldexStandaloneFS?.rootPathLabel?.();
  if (scope) return 'meldex-callout-images-v1:' + scope;
  // 通常のDesktopはworkspace IDを持たない。ノートの保存先ソースで分離する。
  const path = editable?.dataset?.path || editable?.dataset?.entityPath || '';
  if (!path) return null;
  const source = typeof _detectSourceFolderFromPath === 'function' ? _detectSourceFolderFromPath(path) : '';
  const base = source || path.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  let folder = String(base).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-z]:\//i.test(folder)) folder = folder.toLowerCase();
  return folder ? 'meldex-callout-images-v1:source:' + encodeURIComponent(folder) : null;
}

function _calloutRegisteredImages(key) {
  if (!key) return [];
  try {
    const list = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(list) ? list.filter(item => item && typeof item.spec === 'string'
      && GBIconAssets.normalizeSpec(item.spec).startsWith('image:')).map(item => ({
        spec: item.spec, type: 'image', label: String(item.label || '登録画像').slice(0, 500),
        keywords: String(item.keywords || '画像 写真 カスタム').slice(0, 500),
      })) : [];
  } catch (_) { return []; }
}

async function _prepareCalloutIconImage(file) {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
    throw new Error('10MB以下のPNG・JPEG・GIF・WebP画像を選択してください');
  }
  const image = new Image();
  // 本体の画像URL制約でも読み込める既存のdata URL経路を使う。
  const data = await _readFileAsDataURL(file);
  let canvas;
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('画像を読み込めませんでした'));
      image.src = data;
    });
    const width = image.naturalWidth, height = image.naturalHeight;
    if (!width || !height) throw new Error('画像の大きさを読み込めませんでした');
    if (width <= 512 && height <= 512) return file;
    const scale = 512 / Math.max(width, height);
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('画像を縮小できませんでした');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const type = file.type === 'image/jpeg' || file.type === 'image/webp' ? file.type : 'image/png';
    const blob = await new Promise(resolve => canvas.toBlob(resolve, type, 0.92));
    if (!blob) throw new Error('画像を縮小できませんでした');
    const ext = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png' }[blob.type];
    if (!ext) throw new Error('画像を保存可能な形式に変換できませんでした');
    const name = file.name.replace(/\.[^.]*$/, '') + '.' + ext;
    return new File([blob], name, { type: blob.type, lastModified: file.lastModified });
  } finally {
    image.src = '';
    if (canvas) canvas.width = canvas.height = 0;
  }
}

function _calloutImageOptions(editable, isCurrent) {
  const libraryKey = _calloutImageLibraryKey(editable);
  const current = () => isCurrent() && _calloutImageLibraryKey(editable) === libraryKey;
  const imageItems = [...editable.querySelectorAll('.callout-icon[data-icon^="image:"]')].map(icon => ({
    spec: icon.dataset.icon, label: icon.dataset.iconLabel || '登録画像',
    keywords: icon.dataset.iconKeywords || '画像 写真 カスタム', type: 'image',
  }));
  const registered = _calloutRegisteredImages(libraryKey);
  // 旧Desktop版で一覧へ登録されなかった画像も、ノートから読み戻して保全する。
  if (libraryKey && imageItems.length) {
    const items = new Map(registered.map(item => [GBIconAssets.normalizeSpec(item.spec), item]));
    imageItems.forEach(item => items.set(GBIconAssets.normalizeSpec(item.spec), item));
    try { localStorage.setItem(libraryKey, JSON.stringify([...items.values()])); } catch (_) {}
  }
  imageItems.push(...registered);
  return {
    presetsIconOnly: true, imageItems,
    imageContextPath: editable.dataset.path || editable.dataset.entityPath || '',
    onUploadImage: async (file, details) => {
      if (!current()) throw new Error('編集対象が変わったため、もう一度開いてください');
      const prepared = await _prepareCalloutIconImage(file);
      if (!current()) throw new Error('編集対象が変わりました');
      if (prepared.size > 10 * 1024 * 1024) {
        throw new Error('10MB以下のPNG・JPEG・GIF・WebP画像を選択してください');
      }
      const path = editable.dataset.path || editable.dataset.entityPath || '';
      if (!path) throw new Error('先にノートを保存してください');
      const home = typeof _homeFolderPath !== 'undefined' ? String(_homeFolderPath || '').replace(/\\/g, '/').replace(/\/$/, '') : '';
      const dir = (home ? home + '/' : '') + 'Meldexファイル';
      const data = await _readFileAsDataURL(prepared);
      if (!current()) throw new Error('編集対象が変わりました');
      const result = await apiFetch('/upload-file?path=' + encodeURIComponent(dir), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data, filename: prepared.name, source: 'callout-icon' }),
      });
      if (!result.ok || !result.path) throw new Error(result.error || '画像を登録できませんでした');
      if (!current()) throw new Error('編集対象が変わりました。元のノートで画像を選び直してください');
      const spec = GBIconAssets.normalizeSpec('image:' + encodeURIComponent(result.icon_path || result.path));
      if (!spec) throw new Error('画像の保存先を読み込めませんでした');
      const item = { spec, type: 'image', label: (details.label || file.name).slice(0, 500), keywords: (details.keywords || '画像 写真 カスタム').slice(0, 500) };
      if (libraryKey) {
        const items = _calloutRegisteredImages(libraryKey).filter(existing => existing.spec !== spec);
        try { localStorage.setItem(libraryKey, JSON.stringify([...items, item])); }
        catch (_) { if (typeof showStatus === 'function') showStatus('画像はノートに設定できますが、この端末の登録画像一覧を保存できませんでした', true); }
      }
      return item;
    },
  };
}

function insertNoteTable(rows = 3, cols = 3) {
  const editable = _rtEnsureEditableSelection()
                || document.activeElement?.closest('#page-content, #entity-freetext, #dp-editable')
                || document.getElementById('page-content');
  if (!editable) return;
  editable.focus();
  // 既存セレクションがあればそこに挿入、無ければ末尾に追加
  let html = '<table><thead><tr>';
  for (let c = 0; c < cols; c++) html += '<th>列' + (c + 1) + '</th>';
  html += '</tr></thead><tbody>';
  for (let r = 0; r < rows - 1; r++) {
    html += '<tr>';
    for (let c = 0; c < cols; c++) html += '<td></td>';
    html += '</tr>';
  }
  html += '</tbody></table><p><br></p>';
  // execCommand で挿入 (undo 対応)
  if (document.queryCommandSupported && document.queryCommandSupported('insertHTML')) {
    document.execCommand('insertHTML', false, html);
  } else {
    editable.insertAdjacentHTML('beforeend', html);
  }
  editable.dispatchEvent(new Event('input'));
}

function insertCallout() {
  const types = window.MeldexNoteBlockTypes;
  const current = _rtEnsureEditableSelection();
  const range = window.getSelection()?.rangeCount ? window.getSelection().getRangeAt(0) : null;
  const info = current && range && types?.resolveCurrentBlock(current, range);
  if (info) {
    return types.convertSelectionTo('callout', { editable: current, range, toggle: true });
  }
  // パネル内のツールバーへフォーカスが移った場合も、本文の選択位置へ戻す。
  const hosts = '#page-content, #entity-freetext, #dp-editable, [data-editor-local-id="page-content"], .meldex-entity-detail-editor';
  const editable = document.activeElement?.closest(hosts) || _rtEnsureEditableSelection()?.closest(hosts);
  if (!editable) return;
  const originalPath = editable.dataset.path || editable.dataset.entityPath;
  const originalGeneration = editable._openPageLoadSeq;
  const isCurrent = () => editable.isConnected && editable.isContentEditable
    && (editable.dataset.path || editable.dataset.entityPath) === originalPath
    && editable._openPageLoadSeq === originalGeneration;
  const insertRange = (rtTarget === editable && rtSavedSelection && _rtSelectionEditable(rtSavedSelection))
    ? rtSavedSelection.cloneRange()
    : null;
  const btns = document.querySelectorAll('[data-action="insertCallout()"]');
  let btn = null;
  for (const b of btns) { if (b.offsetParent !== null) { btn = b; break; } }
  if (typeof GBIconAssets === 'undefined') {
    _insertCalloutBlock(editable, 'lightbulb', '', '#e6a700', insertRange);
    return;
  }
  GBIconAssets.openPicker({
    title: 'コールアウトアイコン',
    className: 'callout-picker',
    ..._calloutImageOptions(editable, () => isCurrent() && (!insertRange || editable.contains(insertRange.startContainer))),
    anchorEl: btn || editable,
    restoreFocusEl: editable,
    includeLucide: true,
    includeNoto: true,
    presets: CALLOUT_PRESETS.map((p) => ({ ...p, spec: p.icon })),
    onSelect: (spec, item) => {
      if (!isCurrent() || (insertRange && !editable.contains(insertRange.startContainer))) return;
      _insertCalloutBlock(editable, spec, _calloutPresetForSpec(spec)?.type || '', item?.color || '', insertRange, item);
    },
  });
}

function _insertCalloutBlock(editable, iconName, type, color, insertRange, item) {
  editable.focus();
  if (insertRange && _rtSelectionEditable(insertRange)) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(insertRange);
  }
  const cls = type ? ' callout-' + type : '';
  const colorStyle = color ? ' style="color:' + esc(color) + ';"' : '';
  const spec = typeof GBIconAssets !== 'undefined' ? GBIconAssets.normalizeSpec(iconName || 'lightbulb') : iconName;
  const iconHtml = typeof GBIconAssets !== 'undefined' ? GBIconAssets.render(spec, 20,
    { contextPath: editable.dataset.path || editable.dataset.entityPath }) : lucide(iconName, 20);
  const imageAttrs = item?.type === 'image'
    ? ` data-icon-label="${esc(item.label || '登録画像')}" data-icon-keywords="${esc(item.keywords || '画像 写真 カスタム')}"` : '';
  const blockStyle = color ? `--callout-linked-color:${color};` : '';
  const html = `<div class="callout-block${cls}" data-callout-color-linked="true" style="${esc(blockStyle)}" contenteditable="false"><span class="callout-icon" data-e2e-id="note-callout-icon:${crypto.randomUUID()}" role="button" tabindex="0" aria-label="コールアウトアイコンを変更" data-icon="${esc(spec)}"${imageAttrs}${color ? ' data-color="' + esc(color) + '"' : ''} title="アイコンをクリックして変更"${colorStyle}>${iconHtml}</span><div class="callout-body" data-e2e-id="note-callout-body:${crypto.randomUUID()}" contenteditable="true">ここにテキストを入力...</div></div><p><br></p>`;
  document.execCommand('insertHTML', false, html);
  setTimeout(() => {
    const blocks = editable.querySelectorAll('.callout-block');
    const last = blocks[blocks.length - 1];
    if (last) {
      const body = last.querySelector('.callout-body');
      if (body) { body.focus(); const s = window.getSelection(); s.selectAllChildren(body); s.collapseToEnd(); }
    }
  }, 50);
}

// contenteditable=false の外枠に入れ子にした編集領域では、ブラウザの既定 Enter が
// まれに新しい行を外枠の外へ生成する。保存後にその行が通常引用として解釈されるため、
// コールアウト本文内の改行は明示的に本文へ挿入する。
if (!window.__meldexCalloutEnterGuardInstalled) {
  window.__meldexCalloutEnterGuardInstalled = true;
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const body = event.target?.closest?.('.callout-body[contenteditable="true"]');
    if (!body) return;
    const selection = window.getSelection?.();
    if (!selection?.rangeCount || !body.contains(selection.anchorNode)) return;
    event.preventDefault();
    event.stopPropagation();
    document.execCommand('insertLineBreak', false, null);
    body.dispatchEvent(new Event('input', { bubbles: true }));
  }, true);
}

function _calloutPresetForSpec(spec) {
  if (typeof GBIconAssets === 'undefined') {
    return CALLOUT_PRESETS.find(p => p.icon === spec) || null;
  }
  return CALLOUT_PRESETS.find(p => GBIconAssets.sameSpec(p.icon, spec)) || null;
}

function _dispatchCalloutInput(iconEl) {
  const editable = iconEl?.closest?.('#page-content, #entity-freetext, #dp-editable');
  if (editable) editable.dispatchEvent(new Event('input', { bubbles: true }));
}

// コールアウトアイコンクリックで変更（Lucide + Noto Emoji + 色選択）
function _openCalloutIconPicker(iconEl) {
  if (!iconEl) return false;
  if (typeof GBIconAssets === 'undefined') return;
  const editable = iconEl.closest('#page-content, #entity-freetext, #dp-editable');
  const nbt = window.MeldexNoteBlockTypes;
  if (!editable || (nbt ? !nbt.isEditableWritable(editable) : !editable.isContentEditable)) return false;
  const path = editable.dataset.path || editable.dataset.entityPath;
  const generation = editable._openPageLoadSeq;
  const isCurrent = () => iconEl.isConnected && editable.contains(iconEl)
    && (editable.dataset.path || editable.dataset.entityPath) === path
    && editable._openPageLoadSeq === generation && (nbt ? nbt.isEditableWritable(editable) : editable.isContentEditable);

  function applyIcon(spec, color, item) {
    if (!isCurrent()) return;
    _pushCustomUndo(editable);
    const normalized = GBIconAssets.normalizeSpec(spec);
    iconEl.innerHTML = GBIconAssets.render(normalized, 20, { contextPath: path });
    iconEl.dataset.icon = normalized;
    iconEl.dataset.color = color || '';
    iconEl.style.color = color || '';
    iconEl.dataset.iconLabel = item?.type === 'image' ? item.label || '登録画像' : '';
    iconEl.dataset.iconKeywords = item?.type === 'image' ? item.keywords || '画像 写真 カスタム' : '';
    const block = iconEl.closest('.callout-block');
    // プリセットに一致するtypeがあれば適用
    if (block) {
      const preset = _calloutPresetForSpec(normalized);
      for (const type of ['info', 'warning', 'danger', 'success']) block.classList.toggle('callout-' + type, preset?.type === type);
      _applyCalloutColorStyles(block);
    }
    _dispatchCalloutInput(iconEl);
  }

  GBIconAssets.openPicker({
    title: 'コールアウトアイコン',
    className: 'callout-picker',
    ..._calloutImageOptions(editable, isCurrent),
    anchorEl: iconEl,
    restoreFocusEl: editable,
    current: iconEl.dataset.icon || '',
    includeLucide: true,
    includeNoto: true,
    presets: CALLOUT_PRESETS.map((p) => ({ ...p, spec: p.icon })),
    onSelect: (spec, item) => applyIcon(spec, item?.color || iconEl.dataset.color || '', item),
    extraFooter: (picker) => {
      const colorWrap = document.createElement('div');
      colorWrap.className = 'callout-color-settings';
      if (typeof openColorPalette === 'function' && typeof setColorSwatchValue === 'function') {
        const block = iconEl.closest('.callout-block');
        const linkLabel = document.createElement('label'); linkLabel.className = 'callout-color-setting';
        const link = document.createElement('input'); link.type = 'checkbox';
        link.dataset.e2eId = 'callout-color-linked';
        link.checked = _calloutColorsLinked(_calloutBlockColors(block));
        const linkText = document.createElement('span'); linkText.textContent = 'アイコン色に連動';
        linkLabel.title = '枠はアイコン色の30％、背景は10％の濃さで表示します。オフで個別に設定できます';
        linkLabel.append(link, linkText);
        const swatches = [];
        const refreshColors = () => {
          link.checked = _calloutColorsLinked(_calloutBlockColors(block));
          const styles = _calloutColorStyles(_calloutBlockColors(block), iconEl.dataset.color);
          swatches.forEach(({ swatch, target, key, label }) => {
            const linked = target === block && link.checked;
            setColorSwatchValue(swatch, linked ? styles[label === '枠' ? 'border' : 'background'] : target.dataset[key] || '');
            swatch.disabled = linked;
            swatch.title = linked ? '「アイコン色に連動」をオフにすると個別に設定できます' : label + 'の色を選択';
          });
        };
        link.addEventListener('change', () => {
          if (!picker.isConnected || !isCurrent()) { refreshColors(); return; }
          _pushCustomUndo(editable);
          block.dataset.calloutColorLinked = String(link.checked);
          _applyCalloutColorStyles(block);
          refreshColors();
          _dispatchCalloutInput(iconEl);
        });
        const targets = [['アイコン', iconEl, 'color', 'color'], ['枠', block, 'calloutBorder', 'borderColor'],
          ['背景', block, 'calloutBackground', 'backgroundColor']];
        colorWrap.setAttribute('role', 'group'); colorWrap.setAttribute('aria-label', 'コールアウトの色');
        targets.forEach(([label, target, key, property]) => {
          const control = document.createElement('label'); control.className = 'callout-color-setting';
          const text = document.createElement('span'); text.textContent = label;
          const swatch = document.createElement('button'); swatch.type = 'button';
          swatch.className = 'gb-color-swatch gb-color-swatch--field';
          swatch.setAttribute('aria-label', label + 'の色を選択'); swatch.title = label + 'の色を選択';
          swatch.setAttribute('aria-haspopup', 'dialog');
          swatches.push({ swatch, target, key, label });
          swatch.addEventListener('click', () => {
            if (!isCurrent()) return;
            const applyColor = (color) => {
              if (!picker.isConnected || !isCurrent() || (target === block && link.checked)) return;
              _pushCustomUndo(editable);
              target.style[property] = color || ''; target.dataset[key] = color || '';
              _applyCalloutColorStyles(block);
              refreshColors();
              _dispatchCalloutInput(iconEl);
            };
            openColorPalette(swatch, target.dataset[key] || '', applyColor);
            const palette = document.querySelector('.gb-palette-popup');
            if (palette) {
              palette.addEventListener('click', event => event.stopPropagation());
              // 個別指定の解除も、開いた共通パレット内で行う。
              const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'gb-btn gb-btn-xs';
              reset.textContent = 'デフォルト'; reset.setAttribute('aria-label', 'デフォルトを選択');
              reset.addEventListener('click', () => { applyColor(''); closeColorPalette({ restoreFocus: true }); });
              palette.querySelector('.gb-palette-close-row')?.prepend(reset);
              picker._registerChildPopup(palette, () => closeColorPalette(), '.gb-palette-context-menu, .gb-ctx-menu');
            }
          });
          control.append(text, swatch); colorWrap.appendChild(control);
        });
        colorWrap.appendChild(linkLabel);
        refreshColors();
      }
      return colorWrap;
    },
  });
  return true;
}

document.addEventListener('click', (e) => {
  const iconEl = e.target.closest('.callout-icon');
  if (!iconEl) return;
  e.preventDefault();
  _openCalloutIconPicker(iconEl);
});
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || !['Enter', ' '].includes(e.key)) return;
  const iconEl = e.target.closest?.('.callout-icon[role="button"]');
  if (!iconEl) return;
  e.preventDefault(); e.stopImmediatePropagation();
  // clickを経由し、表示ロックの確認・解除を通常のマウス操作と同じ経路へ通す。
  iconEl.click();
}, true);

// エントリ用リッチテキストツールバーを初期化（メインと同じボタン構成）
function _shouldAllowToolbarMouseDefault(target) {
  const editable = target?.closest?.('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable]:not([contenteditable="false"]), [role="textbox"]');
  if (editable) return true;
  const tag = target?.tagName;
  if (tag === 'SELECT' || tag === 'OPTION') return true;
  if (tag === 'INPUT') {
    const type = String(target.type || '').toLowerCase();
    return ['color', 'range', 'number', 'text', 'search'].includes(type);
  }
  if (tag === 'TEXTAREA') return true;
  return false;
}

(function() {
  const src = document.getElementById('rt-toolbar');
  const dst = document.getElementById('entity-rt-toolbar');
  if (!src || !dst) return;
  dst.innerHTML = src.innerHTML;
  // イベントを複製（data-actionはインラインなのでそのまま動く）
  // mousedownでフォーカスを奪わないようにする
  dst.addEventListener('mousedown', function(e) {
    rtCaptureSelectionFromToolbar();
    if (_shouldAllowToolbarMouseDefault(e.target)) return;
    e.preventDefault();
  });
})();

document.getElementById('rt-toolbar').addEventListener('mousedown', function(e) {
  rtCaptureSelectionFromToolbar();
  if (_shouldAllowToolbarMouseDefault(e.target)) return;
  e.preventDefault();
});

// page-view内の専用ツールバー（#page-rt-toolbar）にも同じmousedownハンドラ
{
  const pageRtTb = document.getElementById('page-rt-toolbar');
  if (pageRtTb) pageRtTb.addEventListener('mousedown', function(e) {
    rtCaptureSelectionFromToolbar();
    if (_shouldAllowToolbarMouseDefault(e.target)) return;
    e.preventDefault();
  });
}

document.addEventListener('focusin', function(e) {
  if (e.target.id === 'entity-freetext' || e.target.id === 'page-content' || e.target.id === 'dp-editable') {
    rtTarget = e.target;
  }
});
// ツールバーはshowViewで表示/非表示を制御（focusoutでは閉じない）

/* ==============================
   自動リンク
   ============================== */
// linkDict は MeldexAutoLink に委譲。互換性のためゲッターを提供
let linkDict = typeof MeldexAutoLink !== 'undefined' ? MeldexAutoLink.getDict() : [];

// 作品フォルダ設定
const WORK_FOLDER_KEY = 'outliner-work-folder';
const WORK_FOLDER_ID_KEY = 'outliner-work-folder-id';
const WORK_FOLDERS_KEY = 'outliner-work-folders';
function _workFolderPathKey(path) {
  const value = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:/i.test(value) ? value.toLowerCase() : value;
}
function getWorkFolders() {
  let records;
  try { records = JSON.parse(localStorage.getItem(WORK_FOLDERS_KEY)); } catch {}
  if (!Array.isArray(records)) {
    const path = localStorage.getItem(WORK_FOLDER_KEY) || '';
    records = path ? [{ path, fileId: localStorage.getItem(WORK_FOLDER_ID_KEY) || '' }] : [];
  }
  const seen = new Set();
  return records.flatMap(record => {
    const fileId = record?.fileId || '';
    const resolved = fileId && typeof _fileIdToPath === 'function' ? _fileIdToPath(fileId) : '';
    const path = resolved || record?.path || '';
    const key = _workFolderPathKey(path);
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ path, fileId }];
  });
}
function isWorkFolder(path) {
  return getWorkFolders().some(record => _workFolderPathKey(record.path) === _workFolderPathKey(path));
}
function getWorkFolder(path) {
  const records = getWorkFolders();
  if (path === undefined) {
    const tab = typeof GBLayout !== 'undefined' && typeof GBTabs !== 'undefined' ? GBTabs.getActiveTab?.(GBLayout.activePane) : null;
    path = tab?.path || (typeof state !== 'undefined'
      ? state.currentEntityPath || state.currentPagePath || state.currentDbPath || state.currentFolderPath : '') || '';
    if (!path) return records.at(-1)?.path || '';
  }
  const key = _workFolderPathKey(path);
  const vault = typeof state !== 'undefined' ? _workFolderPathKey(state.vaultPath) : '';
  const absolute = value => /^(?:[a-z]:|\/)/i.test(value);
  const candidates = [key, ...(!absolute(key) && vault ? [_workFolderPathKey(vault + '/' + key)] : [])];
  return records.filter(record => {
    const root = _workFolderPathKey(record.path);
    const roots = [root, ...(!absolute(root) && vault ? [_workFolderPathKey(vault + '/' + root)] : [])];
    return candidates.some(candidate => roots.some(base => candidate === base || candidate.startsWith(base + '/')));
  }).sort((a, b) => b.path.length - a.path.length)[0]?.path || '';
}
function _saveWorkFolders(records) {
  // 先に新形式を保存。旧版向けの単一値は最後に選んだ作品を指す。
  localStorage.setItem(WORK_FOLDERS_KEY, JSON.stringify(records));
  const last = records.at(-1);
  if (last) {
    localStorage.setItem(WORK_FOLDER_KEY, last.path);
    if (last.fileId) localStorage.setItem(WORK_FOLDER_ID_KEY, last.fileId);
    else localStorage.removeItem(WORK_FOLDER_ID_KEY);
  } else {
    localStorage.removeItem(WORK_FOLDER_KEY);
    localStorage.removeItem(WORK_FOLDER_ID_KEY);
  }
}
function removeWorkFolder(path) {
  _saveWorkFolders(getWorkFolders().filter(record => _workFolderPathKey(record.path) !== _workFolderPathKey(path)));
}
function setWorkFolder(path) {
  if (path) {
    const fid = typeof _pathToFileId === 'function' ? _pathToFileId(path) : '';
    _saveWorkFolders([...getWorkFolders().filter(record => _workFolderPathKey(record.path) !== _workFolderPathKey(path)), { path, fileId: fid || '' }]);
  } else {
    removeWorkFolder(getWorkFolder());
  }
}

async function loadLinkDict() {
  if (typeof MeldexAutoLink !== 'undefined') {
    await MeldexAutoLink.loadDict(getWorkFolder());
    linkDict = MeldexAutoLink.getDict();
  } else {
    try {
      const work = getWorkFolder();
      const url = work ? '/link-dict?work=' + encodeURIComponent(work) : '/link-dict';
      const data = await apiFetch(url);
      linkDict = data.entries || [];
    } catch (e) { linkDict = []; }
  }
}

// シートのトピックの自由記述は、シートの自動リンクの切り替えに従う（シートのツールバーで切り替える）。
function _entityFreeTextDisplayPath(entityPath) {
  return typeof _cellUiAutoLinkScopePath === 'function' ? _cellUiAutoLinkScopePath(entityPath) : entityPath;
}

function applyAutoLinks(html, filePath, options = {}) {
  if (typeof MeldexAutoLink !== 'undefined') return MeldexAutoLink.applyToHtml(html, filePath, options);
  return html;
}

function stripAutoLinks(html) {
  if (typeof MeldexAutoLink !== 'undefined') return MeldexAutoLink.stripFromHtml(html);
  const div = document.createElement('div');
  div.innerHTML = html;
  div.querySelectorAll('.auto-link').forEach(el => el.replaceWith(...el.childNodes));
  return div.innerHTML;
}

/* ==============================
   Markdown ↔ HTML 変換
   ============================== */
// クイックメモが保存するHTMLブロックだけを、通常のMarkdownと区別して往復する。
// 任意のHTMLを有効化せず、本文の書式・画像・音声に必要な要素と属性だけを残す。
function _quickMemoStoredHtml(element) {
  const body = element?.tagName === 'DIV' && element.classList.contains('meldex-quick-memo-body');
  const drawing = element?.tagName === 'FIGURE' && element.classList.contains('meldex-quick-memo-drawing');
  const audio = element?.tagName === 'FIGURE' && element.classList.contains('meldex-quick-memo-audio');
  if (!body && !drawing && !audio) return null;
  const root = element.cloneNode(true);
  const allowed = new Set('DIV P BR B STRONG I EM U S DEL SPAN A UL OL LI BLOCKQUOTE PRE CODE H1 H2 H3 H4 H5 H6 IMG FIGURE FIGCAPTION HR AUDIO VIDEO SOURCE TABLE THEAD TBODY TFOOT TR TD TH CAPTION COLGROUP COL'.split(' '));
  const forbidden = new Set('SCRIPT STYLE IFRAME OBJECT EMBED SVG MATH TEMPLATE FORM INPUT BUTTON LINK META BASE'.split(' '));
  const safeUrl = (value, media) => {
    const url = String(value || '').replace(/[\u0000-\u0020\u007f]/g, '');
    if (/^(?:https?:|blob:)/i.test(url)) return true;
    if (media && /^data:(?:image\/(?:png|jpeg|gif|webp)|audio\/(?:wav|ogg|mpeg|mp4|webm)|video\/(?:mp4|webm));base64,[a-z0-9+/=]+$/i.test(url)) return true;
    if (!media && /^(?:mailto:|tel:)/i.test(url)) return true;
    return !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('//') && !url.startsWith('\\');
  };
  const styleNames = ['font-weight', 'font-style', 'text-decoration', 'text-decoration-line', 'color', 'background-color', 'text-align', 'font-size', 'font-family', 'line-height', 'letter-spacing'];
  for (const node of [root, ...root.querySelectorAll('*')]) {
    if (forbidden.has(node.tagName)) { node.remove(); continue; }
    const attrs = {};
    const styles = styleNames.map(name => [name, node.style.getPropertyValue(name)])
      .filter(([, value]) => value && !/url\s*\(|expression\s*\(|@/i.test(value));
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase(), value = attr.value;
      if (name === 'href' && node.tagName === 'A' && safeUrl(value, false)) attrs.href = value;
      if (name === 'src' && ['IMG', 'AUDIO', 'VIDEO', 'SOURCE'].includes(node.tagName) && safeUrl(value, true)) attrs.src = value;
      if (['alt', 'title'].includes(name)) attrs[name] = value;
      if (['width', 'height', 'colspan', 'rowspan'].includes(name) && /^\d{1,4}$/.test(value)) attrs[name] = value;
      if (name === 'controls' && ['AUDIO', 'VIDEO'].includes(node.tagName)) attrs.controls = '';
      node.removeAttribute(attr.name);
    }
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    for (const [name, value] of styles) node.style.setProperty(name, value);
    if (!allowed.has(node.tagName)) node.replaceWith(...node.childNodes);
  }
  // 単独アプリの既存読込形式と同じ開始タグを保つ。
  if (root.getAttribute('style')) {
    const content = document.createElement('div');
    content.setAttribute('style', root.getAttribute('style'));
    content.append(...root.childNodes);
    root.replaceChildren(content);
    root.removeAttribute('style');
  }
  [...root.attributes].forEach(attr => root.removeAttribute(attr.name));
  root.setAttribute('class', body ? 'meldex-quick-memo-body' : audio ? 'meldex-quick-memo-audio' : 'meldex-quick-memo-drawing');
  return root.outerHTML;
}

function _quickMemoMarkdownBlock(lines, start) {
  const opening = lines[start].match(/^\s*<(div|figure)\b[^>]*\bclass\s*=\s*["']meldex-quick-memo-(?:body|drawing|audio)["']/i);
  if (!opening) return null;
  const tag = opening[1].toLowerCase();
  const tokens = new RegExp('<\\/?' + tag + '(?=[\\s>])[^>]*>', 'gi');
  let depth = 0;
  for (let end = start; end < lines.length; end++) {
    for (const token of lines[end].match(tokens) || []) depth += token.startsWith('</') ? -1 : 1;
    if (depth > 0) continue;
    const template = document.createElement('template');
    template.innerHTML = lines.slice(start, end + 1).join('\n');
    if ([...template.content.childNodes].some(node => node.nodeType !== 1 && node.textContent.trim())) return null;
    if (template.content.children.length !== 1) return null;
    const html = _quickMemoStoredHtml(template.content.firstElementChild);
    return html == null ? null : { html, end };
  }
  return null;
}

// options.basePath: 本文が属するノートのパス。相対メディアパス（WebClipperのクリップ本文など）を
// 解決する基準になる。省略した場合は従来どおり src をそのまま出力する。
function mdToHtml(md, options) {
  if (!md) return '';
  const _prevMediaBasePath = _mdMediaBasePath;
  _mdMediaBasePath = String((options && options.basePath) || '');
  try {
