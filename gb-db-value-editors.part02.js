// 共通タグ型セル表示: 値はタグID配列(カンマ区切り文字列)。タグの名前・色は
// .meldex/global-tags.json 側のカタログを非同期取得して解決する（キャッシュ付き）。
// 解除済み/削除済みのタグIDは表示をスキップする（積極的な掃除はしない）。
let _commonTagsRefreshTimer = null;

async function hydrateCommonTagsValueElement(container) {
  const api = (typeof window !== 'undefined') ? window.MeldexGlobalTags : null;
  const tagIds = Array.isArray(container?._commonTagIds) ? container._commonTagIds : [];
  if (!container || !tagIds.length || !api || typeof api.loadTagsCached !== 'function') return;
  const sourceFolder = String(container.dataset.tagSourceFolder || '').trim();
  // 辞書がキャッシュ済みなら、行を取り付ける前に結果が返る場合もある。
  // 同じセルで後から開始した改名の再描画を、古い取得結果で上書きしない。
  const generation = (container._commonTagsGeneration || 0) + 1;
  container._commonTagsGeneration = generation;
  const data = await api.loadTagsCached(sourceFolder);
  if (generation !== container._commonTagsGeneration || tagIds !== container._commonTagIds) return;
  const allTags = Array.isArray(data?.tags) ? data.tags : [];
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const groupsById = Object.fromEntries(groups.map(g => [g.id, g]));
  const tagsById = Object.fromEntries(allTags.map(t => [String(t.id), t]));
  const resolvedTags = tagIds.map(id => tagsById[id]).filter(Boolean);
  const visibleTags = window.MeldexTagDisplayPreferences?.filterVisibleTags?.(
    resolvedTags,
    groups,
    sourceFolder,
  ) || resolvedTags;
  const defaultTags = typeof api.sortTagsByGroupOrder === 'function'
    ? api.sortTagsByGroupOrder(visibleTags, groups)
    : visibleTags;
  const config = getPropertyTypes(container.dataset.dbPath)?.[container.dataset.propName];
  const orderedTags = _dbOrderTagOptions(defaultTags, config);
  const displayLimit = window.MeldexTagDisplayPreferences?.sheetTagDisplayLimit?.(
    container.dataset.dbPath || '',
  ) || api.getCompactTagDisplayLimit?.() || 10;
  const names = orderedTags.map(tag => String(tag?.name || '')).filter(Boolean);
  const allTagsTitle = `すべてのタグ（${names.length}件）\n${names.join('、')}`;
  container.textContent = '';
  container.title = allTagsTitle;
  orderedTags.slice(0, displayLimit).forEach(tag => {
    const chip = typeof api.createTagChip === 'function'
      ? api.createTagChip(tag, {
          compact: true,
          groupsById,
          className: 'multi-select-tag common-tags-tag',
        })
      : Object.assign(document.createElement('span'), {
          className: 'gb-tag-chip gb-tag-chip--compact multi-select-tag common-tags-tag',
          textContent: tag.name || '',
        });
    container.appendChild(chip);
  });
  if (orderedTags.length > displayLimit) {
    const label = `+${orderedTags.length - displayLimit}`;
    const more = typeof api.createTagChip === 'function'
      ? api.createTagChip(null, {
          compact: true,
          summary: true,
          label,
          title: allTagsTitle,
          className: 'multi-select-tag common-tags-tag common-tags-tag--more',
        })
      : Object.assign(document.createElement('span'), {
          className: 'gb-tag-chip gb-tag-chip--compact gb-tag-chip--summary multi-select-tag common-tags-tag common-tags-tag--more',
          textContent: label,
          title: allTagsTitle,
        });
    container.appendChild(more);
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('meldex:tag-dictionary-changed', () => {
    clearTimeout(_commonTagsRefreshTimer);
    _commonTagsRefreshTimer = setTimeout(() => {
      document.querySelectorAll('.common-tags-cell').forEach(container => {
        hydrateCommonTagsValueElement(container).catch(() => {});
      });
    }, 80);
  });
  window.addEventListener('meldex:compact-tag-display-limit-changed', () => {
    document.querySelectorAll('.common-tags-cell').forEach(container => {
      hydrateCommonTagsValueElement(container).catch(() => {
        // 個別セルの読込失敗表示はhydrateCommonTagsValueElement内で反映済み。
      });
    });
  });
  window.addEventListener('meldex:sheet-tag-display-limit-changed', () => {
    document.querySelectorAll('.common-tags-cell').forEach(container => {
      hydrateCommonTagsValueElement(container).catch(() => {});
    });
  });
  window.addEventListener('meldex:tag-group-visibility-changed', () => {
    document.querySelectorAll('.common-tags-cell').forEach(container => {
      hydrateCommonTagsValueElement(container).catch(() => {});
    });
  });
}

function createCommonTagsValueElement(rawValue, entityPath, propName, dbPath) {
  const tagIds = String(rawValue || '').split(',').map(s => s.trim()).filter(Boolean);
  const container = document.createElement('div');
  container.className = 'multi-select-tags common-tags-cell';
  container.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px;cursor:pointer;min-height:16px;';
  container._commonTagIds = tagIds;
  container.dataset.dbPath = String(dbPath || '');
  container.dataset.propName = String(propName || '');
  container.dataset.tagSourceFolder = String(
    dbPath && window.MeldexAutoTagSourceFolder?.(dbPath) || '',
  ).trim();
  hydrateCommonTagsValueElement(container).catch(() => {});
  container.addEventListener('click', (e) => {
    e.stopPropagation();
    const td = container.closest('td[data-prop-name]');
    const tr = container.closest('tr[data-entity-name]');
    if ((e.shiftKey || e.ctrlKey || e.metaKey) && td && typeof selectDbCellFromPointer === 'function') {
      selectDbCellFromPointer(td, e);
      return;
    }
    if (td && typeof setActiveCell === 'function') setActiveCell(td, { scroll: false });
    if (td && tr && typeof startCellInlineAdd === 'function') {
      const rowEntityName = tr.dataset.entityName || entityPath.replace(/\.md$/, '').split('/').pop();
      startCellInlineAdd(td, entityPath, rowEntityName, propName);
    }
  });
  return container;
}

function _multiSelectValueTokens(value) {
  return String(value || '').split(',').map(part => part.trim()).filter(Boolean);
}

function showMultiSelectValueDropdown(anchor,val,entityPath,propName,config,options={}){
  if(anchor._multiSelectSaving)return;
  const dbPath=options.dbPath||_valueEditorDbPath(entityPath,anchor);
  const ctx=options.ctx||_valueEditorContext(entityPath,anchor,dbPath);
  const blocked=options.readOnly?'読み取り専用です':_valueEditorLockMessage(dbPath,propName,ctx);
  if(blocked){showStatus(blocked,true);return;}
  closeAllDropdowns(ctx||anchor);
  const historyOptions={dbPath,ctx,historyScope:typeof options.historyScope==='function'?options.historyScope():options.historyScope,
    onHistoryChanged:options.onHistoryChanged};
  const draft=anchor._formMultiSelectDraft;
  const selected=new Set(draft?.values||_multiSelectValueTokens(val.value||''));
  const entity=options.entityData||{};
  const dynamic=window.MeldexDbDynamicOptions?.resolve?.(config,entity);
  const columnValues=!dynamic&&typeof collectDbColumnValues==='function'?collectDbColumnValues(ctx?.pivotData,propName,{splitCsv:true}):[];
  const candidates=new Set([...(config.options||[]),...(dynamic?.options||[]),...columnValues,...selected]);
  const popup=document.createElement('div');popup.className='cell-inline-dd status-dropdown db-multi-select-value-popup';
  popup.setAttribute('role','dialog');popup.setAttribute('aria-label',propName+'の複数選択');
  if(ctx?.paneId)popup.dataset.dbPaneId=ctx.paneId;
  popup.style.cssText='max-height:300px;overflow-y:auto;min-width:180px;';
  popup.addEventListener('pointerdown',event=>event.stopPropagation());
  popup.addEventListener('click',event=>event.stopPropagation());
  const search=document.createElement('input');search.type='search';search.className='gb-input';
  search.placeholder='検索...';search.setAttribute('aria-label',propName+'の選択肢を検索');
  const list=document.createElement('div'),error=document.createElement('div');
  const preview=document.createElement('output');preview.className='gb-input gb-value-save-preview';preview.hidden=true;
  preview.setAttribute('aria-label','保存中の値');
  let busy=false,closed=false,pointerCloser=null;
  function close(restoreFocus=false){
    if(closed)return;closed=true;
    const hadFocus=popup.contains(document.activeElement);
    if(pointerCloser)document.removeEventListener('pointerdown',pointerCloser);
    popup.remove();
    if(restoreFocus&&hadFocus&&anchor.isConnected)anchor.focus?.({preventScroll:true});
  }
  function render(){
    list.replaceChildren();const query=search.value.trim(),visible=[...candidates].filter(value=>value&&value.toLowerCase().includes(query.toLowerCase()));
    if(query&&!candidates.has(query))visible.push(query);
    for(const value of visible){
      const row=document.createElement('label');row.className='dd-nav-item status-dropdown-item';
      const input=document.createElement('input');input.type='checkbox';input.checked=selected.has(value);input.disabled=busy;
      input.setAttribute('aria-label',value);
      input.addEventListener('change',()=>{if(busy)return;if(input.checked)selected.add(value);else selected.delete(value);candidates.add(value);});
      const caption=document.createElement('span');caption.textContent=value;
      row.append(input,caption);
      row._ddActivate=()=>{if(busy)return;input.checked=!input.checked;input.dispatchEvent(new Event('change',{bubbles:true}));};
      list.appendChild(row);
    }
    if(!visible.length){const empty=document.createElement('p');empty.className='gb-section-desc';empty.textContent='選択肢がありません';list.appendChild(empty);}
  }
  const footer=document.createElement('div');footer.style.cssText='display:flex;gap:4px;flex-wrap:wrap;';
  const button=(label,handler)=>{const element=document.createElement('button');element.type='button';element.className='gb-btn gb-btn-xs status-dropdown-item';element.textContent=label;element.addEventListener('click',handler);return element;};
  const discardDraft=()=>{delete anchor._formMultiSelectDraft;delete anchor.dataset.formDirty;};
  const cancel=button('キャンセル',()=>{if(!busy){discardDraft();close(true);}});
  const clear=button('選択を解除',()=>{if(busy)return;selected.clear();render();void commit();});
  const apply=button('確定',()=>void commit());apply.classList.add('gb-btn-primary');
  footer.append(clear,cancel,apply);
  const setBusy=value=>{busy=value;popup.setAttribute('aria-busy',String(value));for(const input of popup.querySelectorAll('input,button'))input.disabled=value;};
  async function commit(){
    if(busy||closed)return;
    const next=[...selected].join(', '),before=String(val.value||'');
    if(next===before){discardDraft();close(true);return;}
    const lock=options.readOnly?'読み取り専用です':_valueEditorLockMessage(dbPath,propName,ctx);
    if(lock){error.replaceChildren(GBUI.createInlineError({message:lock}));return;}
    const ref={...val,entry_path:entityPath,property:propName};
    setBusy(true);error.replaceChildren();
    preview.textContent=next||'選択なし';preview.hidden=false;
    anchor._multiSelectSaving=true;anchor.dataset.formHasPending='true';anchor.setAttribute('aria-busy','true');
    options.onPreview?.(next);
    const pending=Promise.resolve().then(()=>_apiPutValue(ref,{new_value:next}));
    if(!anchor._formPendingSaves)anchor._formPendingSaves=new Set();
    anchor._formPendingSaves.add(pending);
    let saved=false;
    try{
      await pending;
      saved=true;
    }catch(failure){
      const message=propName+'を保存できません。選択は保持しています。'+(failure?.userMessage||failure?.message||failure);
      anchor._formMultiSelectDraft={values:[...selected],message};anchor.dataset.formDirty='true';
      if(anchor.isConnected)options.onSaved?.(before);
      if(popup.isConnected)error.replaceChildren(GBUI.createInlineError({message,onRetry:commit}));
    }finally{
      anchor._formPendingSaves.delete(pending);delete anchor.dataset.formHasPending;
      anchor._multiSelectSaving=false;anchor.setAttribute('aria-busy','false');preview.hidden=true;setBusy(false);
    }
    if(!saved)return;
    discardDraft();
    val.value=next;
    if(typeof _syncValueRefAfterSave==='function')_syncValueRefAfterSave(ref,val);
    _dbUndoValue(propName+': '+before+' → '+next,val,before,next,undefined,undefined,historyOptions);
    if(anchor.isConnected)options.onSaved?.(next);
    close(true);
  }
  popup.addEventListener('db-dropdown-cancel',()=>close(true));
  popup.addEventListener('keydown',event=>{
    if(event.isComposing)return;
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();if(!busy)close(true);}
    else if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)){event.preventDefault();event.stopPropagation();void commit();}
  });
  search.addEventListener('input',render);render();popup.append(search,list,preview,error,footer);
  if(draft?.message)error.appendChild(GBUI.createInlineError({message:draft.message,onRetry:commit}));
  _positionCellDropdown(popup,anchor,{gap:2,minWidth:180});
  if(typeof _enableDropdownKeyNav==='function')_enableDropdownKeyNav(popup,'.dd-nav-item');
  search.focus({preventScroll:true});
  setTimeout(()=>{
    if(closed)return;
    pointerCloser=event=>{if(!popup.contains(event.target)&&!busy)close();};
    document.addEventListener('pointerdown',pointerCloser);
  },0);
  return popup;
}

function createTypedValueElement(val, entityPath, propName, thumbSize, propTypeConfig, options = {}) {
  const dbPath = options.dbPath || _valueEditorDbPath(entityPath);
  const valueCtx = options.ctx || (
    typeof _valueEditorContext === 'function'
      ? _valueEditorContext(entityPath, null, dbPath)
      : null
  );
  const filterMode = options.filter ?? options.ctx?.filter ?? (dbPath === state.currentDbPath ? state.filter : 'disabled');
  if (!propTypeConfig || propTypeConfig.type === 'text') {
    return createValueElement(val, entityPath, propName, thumbSize, { ...options, dbPath, filter: filterMode });
  }
  const type = propTypeConfig.type;

  // ボタン型: 値なし、ボタンのみ表示
  if (propTypeConfig.type === 'button') {
    const row = document.createElement('div');
    row.className = 'cell-value';
    const btn = document.createElement('button');
    btn.className = 'db-action-btn';
    btn.dataset.e2eId = _typedCellControlE2eId('button', entityPath, propName);
    btn._dbButtonActions = Array.isArray(propTypeConfig.actions) ? propTypeConfig.actions.map(action => ({ ...action })) : [];
    btn.textContent = propTypeConfig.label || '実行';
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ctx = valueCtx || (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null);
      const entityName = typeof _dbPivotEntityNameForPath === 'function'
        ? _dbPivotEntityNameForPath(entityPath, ctx?.pivotData) : entityPath.replace(/\.md$/, '').split('/').pop();
      const livePtc = dbPath && typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx)?.[propName] : null;
      const renderedActions = Array.isArray(btn._dbButtonActions) ? btn._dbButtonActions : [];
      const actions = Array.isArray(livePtc?.actions) && livePtc.actions.length > 0
        ? livePtc.actions
        : (Array.isArray(propTypeConfig.actions) && propTypeConfig.actions.length > 0 ? propTypeConfig.actions : renderedActions);
      try {
        if (!actions.length) {
          if (typeof showStatus === 'function') showStatus('実行する操作がありません', true);
          return;
        }
        btn.disabled = true;
        await _executeButtonActions(dbPath, entityName, actions, ctx);
      } catch (err) {
        if (typeof showStatus === 'function') showStatus('ボタン実行失敗: ' + (err?.message || err), true);
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
    row.appendChild(btn);
    return row;
  }

  // ロールアップ/数式型: 保存値ではなくその場の計算結果を表示する（表セルの計算描画と揃える）。
  // 計算に必要なエントリ全体のプロパティ (options.entityData) を渡せない呼び出し元では、
  // 変換前の生値をそのまま出さないよう「計算列」の安全なフォールバック表示にする。
  if (type === 'rollup' || type === 'formula') {
    const row = document.createElement('div');
    row.className = 'cell-value';
    if (type === 'rollup' && typeof applyDbColumnChipStyle === 'function') applyDbColumnChipStyle(row, propTypeConfig);
    const span = document.createElement('span');
    span.className = 'db-cell-display-text';
    span.style.cssText = 'font-size:13px;color:var(--fg2);';
    row.appendChild(span);

    if (type === 'rollup' && (!propTypeConfig.relationProp || typeof calcRollupValue !== 'function')) {
      span.classList.add('db-cell-unconfigured');
      span.title = '列タイプの設定でリレーション列と参照先の列を指定してください';
      return row;
    }
    if (type === 'formula' && !propTypeConfig.formula) {
      span.classList.add('db-cell-unconfigured');
      span.title = '列タイプの設定で数式を入力してください';
      return row;
    }

    const entityData = options.entityData || null;
    const resolvedPropTypes = options.propTypes
      || (dbPath && typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, valueCtx) : null);
    if (!entityData || !resolvedPropTypes
        || (type === 'formula' && typeof formulaEvalForEntity !== 'function')) {
      span.textContent = '計算列';
      span.title = '計算結果を表示するための情報を取得できませんでした';
      return row;
    }

    const entityName = options.entityName || (typeof _dbPivotEntityNameForPath === 'function'
      ? _dbPivotEntityNameForPath(entityPath, valueCtx?.pivotData) : entityPath.replace(/\.md$/, '').split('/').pop());

    if (type === 'formula') {
      const result = formulaEvalForEntity(propTypeConfig.formula, entityData, { propTypes: resolvedPropTypes, dbPath });
      if (result.error) {
        span.style.color = 'var(--red)';
        span.textContent = '#ERROR';
        span.title = result.error;
      } else {
        span.style.color = 'var(--fg)';
        span.textContent = result.value === '' ? '' : String(result.value);
      }
      return row;
    }

    // ロールアップ: 参照先DBの取得を伴うため非同期で埋める
    span.textContent = '...';
    const entitiesMap = { [entityName]: entityData };
    calcRollupValue(entityName, entitiesMap, propTypeConfig, resolvedPropTypes, dbPath, filterMode)
      .then(result => {
        if (!span.isConnected) return;
        span.classList.remove('db-cell-unconfigured');
        span.style.color = 'var(--fg)';
        if (result && typeof result === 'object' && result.kind === 'rollup-values') {
          span.textContent = result.text || '—';
          return;
        }
        span.textContent = result === '-' ? '-' : String(result);
      })
      .catch(() => {
        if (!span.isConnected) return;
        span.textContent = '#ERR';
        span.style.color = 'var(--red)';
      });
    return row;
  }

  const row = document.createElement('div');
  row.dataset.chipType = type;
  row.className = 'cell-value' + (getStatusEnabled(dbPath) && val.status === 'ボツ' ? ' status-botsu' : '');
  _setupCellValueDrag(row, val, entityPath, propName);
  // タグ・リレーション列の列全体のチップ書式（列設定の「表示」）
  if ((type === 'relation' || type === 'multi-relation' || type === 'common-tags') && typeof applyDbColumnChipStyle === 'function') {
    applyDbColumnChipStyle(row, propTypeConfig);
  }

  // 列型・候補数による例外を設けず、シートのON/OFFに従う。
  if (getStatusEnabled(dbPath)) {
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    dot.style.background = _getStatusColor(val.status, dbPath);
    dot.title = val.status || '案';
    dot._dbStatusDropdownArgs = { val, entityPath, propName };
    dot.addEventListener('click', (e) => { e.stopPropagation(); showStatusDropdown(dot, val, entityPath, propName); });
    row.appendChild(dot);
  }

  // 共通「...」ホバーボタン（全型に削除等のコンテキストメニュー）
  row.style.position = 'relative';
  // シートの表（options.lazyMore）では、隠れている間は「…」を作らない（理由は gb-db-cell-ui.js の createValueElement を参照）。
  // 表の外（トピックの項目・フォームなど）は今までどおり先に作る。
  const buildMore = () => {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'cell-value-more';
    moreBtn.style.cssText = 'position:absolute;right:2px;top:50%;transform:translateY(-50%);display:none;cursor:pointer;padding:0 2px;color:var(--fg2);background:var(--bg3);border:0;border-radius:3px;z-index:2;';
    moreBtn.innerHTML = lucide('chevronDown', 12);
    moreBtn.title = 'メニュー';
    moreBtn.setAttribute('aria-label', '候補値のメニュー');
    moreBtn.dataset.e2eId = _typedCellControlE2eId('value-more', entityPath, propName)
      + '-' + String(val?.candidate_index ?? 0);
    moreBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      row._openCandidateMenu(e);
    });
    return moreBtn;
  };
  let moreBtn = null;
  // 後から作る時も、置く位置は先に作る時と同じ（状況の印があればその直後、無ければ行の先頭）。
  const ensureMore = () => {
    if (!moreBtn) {
      moreBtn = buildMore();
      const dot = row.querySelector(':scope > .status-dot');
      row.insertBefore(moreBtn, dot ? dot.nextSibling : row.firstChild);
    }
    return moreBtn;
  };
  row._openCandidateMenu = (e) => {
    if (!moreBtn) ensureMore();
    const ownerForm = row.closest('.gb-form-app');
    const imageReturnFocus = () => {
      // Touch menus hide the hover button. A save can also replace the row.
      if (e.target !== moreBtn && !moreBtn.contains(e.target) && ownerForm) {
        const trigger = ownerForm.querySelector(`[data-e2e-id="${MeldexEscape.cssIdent(moreBtn.dataset.e2eId)}"]`);
        const live = trigger?.closest('.cell-value');
        if (live) {
          const button = [...live.querySelectorAll('button:enabled')].find(el => el.getClientRects().length);
          if (button) return button;
          if (!live.hasAttribute('tabindex')) {
            live.tabIndex = -1;
            live.addEventListener('blur', () => live.removeAttribute('tabindex'), { once: true });
          }
          return live;
        }
      }
      const target = e.target === moreBtn || moreBtn.contains(e.target)
        ? document.querySelector(`[data-e2e-id="${MeldexEscape.cssIdent(moreBtn.dataset.e2eId || '')}"]`) || moreBtn
        : e.target.closest('button, [tabindex]') || row.closest('[tabindex]');
      if (target === moreBtn || target?.matches('.cell-value-more')) target.style.display = '';
      return target;
    };
    const imageOptions = { ...options, dbPath, ctx: valueCtx, returnFocus: imageReturnFocus };
    const imageManager = propTypeConfig.type === 'image' && typeof showImageGalleryModal === 'function'
      ? () => showImageGalleryModal(entityPath, propName, val, propTypeConfig, imageOptions)
      : null;
    _showValueContextMenu(e, val, entityPath, propName, { ...options, dbPath, ctx: valueCtx, ...(imageManager ? {
      onAddCandidate: () => showImageGalleryModal(entityPath, propName, { value: '' }, propTypeConfig, imageOptions),
      onManageImage: imageManager,
    } : {}) });
  };
  if (options.lazyMore === true) {
    // 載せた時・選んだ時・中へフォーカスが入った時に、表の側の受け口（_dbLazyCellValueMoreEvent）が作る。
    row._dbEnsureMore = ensureMore;
  } else {
    moreBtn = buildMore();
    row.appendChild(moreBtn);
    row.addEventListener('mouseenter', () => { moreBtn.style.display = ''; });
    row.addEventListener('mouseleave', () => { moreBtn.style.display = 'none'; });
  }

  const v = typeof _cellUiValueToString === 'function'
    ? _cellUiValueToString(val.value)
    : (val.value == null ? '' : String(val.value));
  if (type === 'image' && typeof createImagePropertyValueElement === 'function') {
    // 画像・場所のセルの「…」はセルの右上に置く（ユーザー判断 2026-11-20。UI共通ルール §19「シートのセルの「…」の位置」）
    row.dataset.morePlace = 'corner';
    row.appendChild(createImagePropertyValueElement(val, entityPath, propName, thumbSize, propTypeConfig, options));
    return row;
  }

  if (type === 'checkbox') {
    const cb = document.createElement('button');
    cb.type = 'button';
    cb.className = 'cell-checkbox';
    cb.setAttribute('role', 'checkbox');
    cb.setAttribute('aria-label', `${propName}を切り替え`);
    // 日本語の行名・列名を記号へ潰すと、別の行のチェックが同じ識別子になる。文字は残す。
    cb.dataset.e2eId = `db-checkbox-${String(entityPath)}-${String(propName)}`.replace(/[^\p{L}\p{N}_-]+/gu, '-');
    let checked = v === 'true' || v === 'はい' || v === '1' || v === 'yes';
    let saving = false;
    const renderCheckbox = () => {
      cb.setAttribute('aria-checked', checked ? 'true' : 'false');
      cb.classList.toggle('is-checked', checked);
      cb.innerHTML = checked ? lucide('check', 13) : '';
      cb.title = checked ? 'チェック済み' : '未チェック';
    };
    renderCheckbox();
    cb.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (saving) return;
      const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
      if (lockMsg) { showStatus(lockMsg); return; }
      const historyScope = typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope;
      const oldChecked = checked;
      // Undoでは論理値だけでなく、旧データの表現（「はい」「1」「yes」等）も忠実に戻す。
      const oldValue = typeof _cellUiValueToString === 'function'
        ? _cellUiValueToString(val.value) : (val.value == null ? '' : String(val.value));
      const nv = oldChecked ? 'false' : 'true';
      checked = !oldChecked;
      saving = true;
      cb.disabled = true;
      renderCheckbox();
      try {
        const hasExistingValue = val?.file && val.candidate_index != null;
        if (hasExistingValue) {
          await _apiPutValue(val, { new_value: nv });
          _dbUndoValue('チェック: ' + oldValue + ' → ' + nv, val, oldValue, nv, undefined, undefined, { dbPath, ctx: valueCtx, historyScope, onHistoryChanged: options.onHistoryChanged,
            // 取り消し・やり直しではこの項目の値だけを差し替える（回答欄全体を作り直すとキーボードの操作位置を失う）。
            valueProperty: propName });
        } else {
          const result = await _apiPostValue(entityPath, propName, nv, '採用', '');
          val.file = result?.path || entityPath;
          val.property = propName;
          val.candidate_index = result?.candidate_index;
          val.status = '採用';
          const pivotData = (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath)?.pivotData : null) || state.pivotData;
          const entityName = typeof _dbPivotEntityNameForPath === 'function'
            ? _dbPivotEntityNameForPath(entityPath, pivotData) : entityPath.replace(/\.md$/, '').split('/').pop();
          const entityData = pivotData?.entities?.[entityName];
          if (entityData) {
            if (!Array.isArray(entityData[propName])) entityData[propName] = [];
            if (!entityData[propName].includes(val)) entityData[propName].push(val);
          }
          if (val.file && typeof historyPush === 'function') {
            let currentRef = {
              file: val.file, entry_path: entityPath, property: propName,
              candidate_id: val?.candidate_id, entry_id: val?.entry_id, candidate_index: val.candidate_index,
            };
            const scope = typeof historyScope === 'string' ? historyScope : typeof _dbScope === 'function' ? _dbScope(dbPath) : '';
            historyPush('チェック: false → true',
              async () => {
                await _apiPutValue(currentRef, { _delete: true });
                if (typeof options.onHistoryChanged === 'function') await options.onHistoryChanged();
                else if (dbPath && typeof selectDatabase === 'function') await selectDatabase(dbPath, valueCtx, { silent: true });
              },
              async () => {
                const redo = await _apiPostValue(entityPath, propName, nv, '採用', '');
                currentRef = {
                  file: redo?.path || redo?.file || currentRef.file,
                  entry_path: entityPath,
                  property: redo?.property || propName,
                  candidate_id: redo?.candidate_id, entry_id: redo?.entry_id, candidate_index: redo?.candidate_index,
                };
                if (typeof options.onHistoryChanged === 'function') await options.onHistoryChanged();
                else if (dbPath && typeof selectDatabase === 'function') await selectDatabase(dbPath, valueCtx, { silent: true });
              },
              scope
            );
          }
        }
        val.value = nv;
        showStatus(nv === 'true' ? 'チェックしました' : 'チェックを外しました');
        // Step 3: 部分更新化 (checkbox) — 条件付き書式 / フィルタ・グループ・ソート再評価のため
        if (typeof _refreshAfterCellEdit === 'function') _refreshAfterCellEdit(cb, entityPath, propName);
      } catch (e) {
        checked = oldChecked;
        renderCheckbox();
        showStatus('保存に失敗: ' + (e?.message || e), true);
      } finally {
        saving = false;
        cb.disabled = false;
      }
    });
    row.appendChild(cb);
    return row;
  }

  if (type === 'color') {
    const swatch = document.createElement('span');
    swatch.className = 'cell-color-swatch value-text';
    const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
    const normalizeColor = color => typeof _normalizeCustomColor === 'function'
      ? _normalizeCustomColor(color) : HEX.test(String(color || '').trim()) ? String(color).trim() : '';
    const applyColor = color => {
      const value = normalizeColor(color), ok = !!value;
      swatch.style.background = value;
      swatch.classList.toggle('is-empty', !ok);
      swatch.textContent = ok ? '' : '色を設定';
      if (ok) swatch.title = value; else swatch.removeAttribute('title');
    };
    applyColor(v);
    swatch.addEventListener('click', (e) => {
      e.stopPropagation();
      const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
      if (lockMsg) { showStatus(lockMsg); return; }
      if (typeof openColorPalette !== 'function') return;
      openColorPalette(swatch, val.value || '', (color) => {
        applyColor(color); // ライブでスウォッチへ反映
        const persistColor = async () => {
          if (typeof _cellUiRuntimeReadOnly === 'function' && _cellUiRuntimeReadOnly(swatch)) {
            applyColor(val.value || '');
            return;
          }
          const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
          if (lockMsg) { applyColor(val.value || ''); showStatus(lockMsg, true); return; }
          const nv = normalizeColor(color);
          const oldColor = val.value || '';
          if (nv === oldColor) return;
          try {
            const hasExisting = val?.file && val.candidate_index != null;
            if (hasExisting) {
              await _apiPutValue(val, { new_value: nv });
              _dbUndoValue(propName + ': ' + oldColor + ' → ' + nv, val, oldColor, nv, undefined, undefined, {
                dbPath, ctx: valueCtx, historyScope: typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope,
                onHistoryChanged: options.onHistoryChanged,
              });
            } else {
              const result = await _apiPostValue(entityPath, propName, nv, '採用', '');
              val.file = result?.path || entityPath;
              val.property = propName;
              val.candidate_index = result?.candidate_index;
              val.status = '採用';
              const pivotData = (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath)?.pivotData : null) || state.pivotData;
              const entityName = typeof _dbPivotEntityNameForPath === 'function'
                ? _dbPivotEntityNameForPath(entityPath, pivotData) : entityPath.replace(/\.md$/, '').split('/').pop();
              const entityData = pivotData?.entities?.[entityName];
              if (entityData) {
                if (!Array.isArray(entityData[propName])) entityData[propName] = [];
                if (!entityData[propName].includes(val)) entityData[propName].push(val);
              }
            }
            val.value = nv;
            if (typeof _refreshAfterCellEdit === 'function') _refreshAfterCellEdit(swatch, entityPath, propName);
          } catch (err) {
            applyColor(val.value || '');
            showStatus('保存に失敗: ' + (err?.message || err), true);
          }
        };
        scheduleDbColorSave(swatch, dbPath, persistColor);
      });
    });
    row.appendChild(swatch);
    return row;
  }

  if (type === 'date') {
    const span = document.createElement('span');
    span.className = 'cell-date value-text';
    span.textContent = _formatDateDisplay(v, propTypeConfig);
    span.addEventListener('click', () => {
      const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
      if (lockMsg) { showStatus(lockMsg); return; }
      if (span.querySelector('.cell-date-editor')) return;
      const oldDate = typeof _cellUiValueToString === 'function' ? _cellUiValueToString(val.value) : String(val.value || '');
      const editor = typeof _dbDateCreateEditor === 'function'
        ? _dbDateCreateEditor(oldDate, propTypeConfig, {
          layout: 'inline',
          className: 'cell-date-editor',
          rootStyle: 'display:flex;align-items:center;gap:4px;flex-wrap:wrap;width:calc(100% - 28px);',
          inputStyle: 'flex:1 1 0;min-width:130px;padding:3px 6px;background:var(--bg2);color:var(--fg);border:1px solid var(--accent);border-radius:3px;font-size:12px;box-sizing:border-box;',
          inputClassName: 'value-input cell-date-input',
        })
        : null;
      if (!editor) return;
      span.textContent = '';
      span.appendChild(editor.root);
      // 編集中は同セル内の「...」「+」を隠す
      const moreBtn = row.querySelector('.cell-value-more');
      if (moreBtn) moreBtn.style.display = 'none';
      const td = row.closest('td');
      const editorSession = {};
      if (td) td._dbInlineEditorSession = editorSession;
      const ownsEditor = () => span.isConnected !== false && (!td || td._dbInlineEditorSession === editorSession);
      const addBtn = td ? td.querySelector('.cell-add-btn') : null;
      if (addBtn) { addBtn.dataset.editingHidden = '1'; addBtn.style.display = 'none'; }
      const restoreBtns = () => {
        if (addBtn && addBtn.dataset.editingHidden) { addBtn.style.display = ''; delete addBtn.dataset.editingHidden; }
        if (moreBtn) moreBtn.style.display = 'none';
      };
      editor.focus();
      let done = false;
      const finish = async () => {
        if (done) return;
        if (typeof _cellUiRuntimeReadOnly === 'function' && _cellUiRuntimeReadOnly(editor.root)) return;
        done = true;
        restoreBtns();
        const nv = editor.getValue();
        span.textContent = nv ? _formatDateDisplay(nv, propTypeConfig) : '';
        const oldNormalized = typeof _dbDateNormalizeForCompare === 'function'
          ? _dbDateNormalizeForCompare(oldDate, propTypeConfig)
          : _toInputDateValue(oldDate, editor.mode?.withTime);
        if (nv !== oldNormalized) {
          val.value = nv;
          try {
            await _apiPutValue(val, { new_value: nv });
            // 保存できたら、同じ値で残っていた未保存の記録を消す（数値の入力欄と同じ。M-014 不具合45）。
            window.MeldexSheetCellRecovery?.clear({ entryPath: entityPath, property: propName,
              candidateIndex: val.candidate_index, value: nv });
            // フォームの回答で変えた日付は、文字やチェックと同じくフォームの履歴へ入れる（シート側の履歴へ入り、
            // フォーム上の取り消しで戻せなかった。M-014 フォーム網羅で発見）。
            _dbUndoValue(propName + ': ' + oldDate + ' → ' + nv, val, oldDate, nv, undefined, undefined, { dbPath, ctx: valueCtx,
              historyScope: typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope,
              onHistoryChanged: options.onHistoryChanged, valueProperty: propName });
            // Step 3: 部分更新化 (ソート対象列等のフォールバックは _tryRefreshPivotCellLocal 内で判定)
            if (ownsEditor()) _refreshAfterCellEdit(span, entityPath, propName);
          } catch (e) {
            if (val.value === nv) val.value = oldDate;
            window.MeldexSheetCellRecovery?.keep({ dbPath, entryPath: entityPath, property: propName,
              candidateIndex: val.candidate_index, before: oldDate, value: nv });
            showStatus('保存に失敗: ' + (e?.message || e), true);
            if (ownsEditor()) span.textContent = _formatDateDisplay(oldDate, propTypeConfig);
          }
        }
      };
      editor.root.addEventListener('focusout', (e) => {
        if (editor.contains(e.relatedTarget)) return;
        finish();
      });
      editor.root.addEventListener('db-date-editor-commit', (e) => {
        e.preventDefault();
        finish();
      });
      if (!editor.mode?.withTime && !editor.mode?.range && editor.startInput) {
        editor.startInput.addEventListener('change', finish);
      }
      editor.root.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); finish(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); done = true; restoreBtns(); span.textContent = _formatDateDisplay(oldDate, propTypeConfig); }
      });
    });
    row.appendChild(span);
    return row;
  }

  if (type === 'location' && typeof MeldexSheetLocation !== 'undefined') {
    row.dataset.morePlace = 'corner';
    row.appendChild(MeldexSheetLocation.valueElement(val, entityPath, propName, { ...options, dbPath, ctx: valueCtx }));
    return row;
  }

  if (type === 'number') {
    const span = document.createElement('span');
    span.className = 'cell-number value-text';
    span.textContent = v;
    span.addEventListener('click', () => _startNumberValueEdit(span, val, entityPath, propName, dbPath, options));
    row.appendChild(span);
    if (propTypeConfig.unit) {
      const unit = document.createElement('span');
      unit.className = 'value-unit';
      unit.textContent = propTypeConfig.unit;
      row.appendChild(unit);
    }
    return row;
  }

  if ((type === 'link' || type === 'multi-link' || type === 'url') && typeof createDbLinkValueElement === 'function') {
    row.appendChild(createDbLinkValueElement(val, entityPath, propName, thumbSize, propTypeConfig, { ...options, dbPath }));
    return row;
  }

  if (type === 'select') {
    const span = document.createElement('span');
    span.className = 'cell-select-val';
    span.textContent = v;
    span.style.cursor = 'pointer';
    if (typeof applyDbChipStyle === 'function' && typeof getDbOptionStyle === 'function') {
      applyDbChipStyle(span, getDbOptionStyle(propTypeConfig, v));
    } else if (typeof applyDbOptionChipColor === 'function' && typeof getDbOptionColor === 'function') {
      applyDbOptionChipColor(span, getDbOptionColor(propTypeConfig, v));
    }
    span.addEventListener('click', (e) => {
      e.stopPropagation();
      const td = span.closest('td[data-prop-name]');
      const tr = span.closest('tr[data-entity-name]');
      if ((e.shiftKey || e.ctrlKey || e.metaKey) && td && typeof selectDbCellFromPointer === 'function') {
        selectDbCellFromPointer(td, e);
        return;
      }
      if (td && typeof setActiveCell === 'function') setActiveCell(td, { scroll: false });
      if (td && tr && typeof startCellInlineAdd === 'function') {
        const rowEntityName = tr.dataset.entityName || entityPath.replace(/\.md$/, '').split('/').pop();
        startCellInlineAdd(td, entityPath, rowEntityName, propName);
        return;
      }
      const latestConfig = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, valueCtx)?.[propName] : null;
      const latestOptions = Array.isArray(latestConfig?.options) ? latestConfig.options : (propTypeConfig.options || []);
      showSelectDropdown(span, val, entityPath, propName, latestOptions, dbPath);
    });
    row.appendChild(span);
    return row;
  }

  if (type === 'multi-select') {
    const tagContainer = document.createElement('div');
    tagContainer.className = 'multi-select-tags';
    tagContainer.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px;cursor:pointer;';
    const renderTags = value => {
      tagContainer.replaceChildren();
      _multiSelectValueTokens(value).forEach(t => {
      const tag = document.createElement('span');
      tag.className = 'multi-select-tag';
      tag.textContent = t;
      if (typeof applyDbChipStyle === 'function' && typeof getDbOptionStyle === 'function') {
        applyDbChipStyle(tag, getDbOptionStyle(propTypeConfig, t));
      } else if (typeof applyDbOptionChipColor === 'function' && typeof getDbOptionColor === 'function') {
        applyDbOptionChipColor(tag, getDbOptionColor(propTypeConfig, t));
      }
      tagContainer.appendChild(tag);
      });
      // 空のシートセルは空欄のまま、回答の編集欄には次の選択先を表示する。
      if (!tagContainer.childElementCount && options.ctx?.formApp) tagContainer.textContent = '選択...';
    };
    renderTags(v);
    tagContainer.addEventListener('click', (e) => {
      e.stopPropagation();
      const td = tagContainer.closest('td[data-prop-name]');
      const tr = tagContainer.closest('tr[data-entity-name]');
      if ((e.shiftKey || e.ctrlKey || e.metaKey) && td && typeof selectDbCellFromPointer === 'function') {
        selectDbCellFromPointer(td, e);
        return;
      }
      if (td && typeof setActiveCell === 'function') setActiveCell(td, { scroll: false });
      if (td && tr && typeof startCellInlineAdd === 'function') {
        const rowEntityName = tr.dataset.entityName || entityPath.replace(/\.md$/, '').split('/').pop();
        startCellInlineAdd(td, entityPath, rowEntityName, propName);
        return;
      }
      const latestConfig = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, valueCtx)?.[propName] : null;
      showMultiSelectValueDropdown(tagContainer, val, entityPath, propName, latestConfig || propTypeConfig,
        { ...options, dbPath, ctx: valueCtx, onPreview: renderTags, onSaved: renderTags });
    });
    {
      tagContainer.tabIndex = 0;
      tagContainer.setAttribute('role', 'button');
      tagContainer.setAttribute('aria-label', propName + 'の複数選択を編集');
      // 押せる部品として出すため、他の型の値の部品と同じ規則の安定した識別子を持たせる。
      tagContainer.dataset.e2eId = _typedCellControlE2eId('multi-select', entityPath, propName);
      tagContainer.addEventListener('keydown', event => {
        if (!tagContainer.closest('td') && !event.isComposing && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault(); event.stopPropagation(); tagContainer.click();
        }
      });
    }
    row.appendChild(tagContainer);
    return row;
  }

  if (type === 'common-tags') {
    row.appendChild(createCommonTagsValueElement(v, entityPath, propName, dbPath));
    return row;
  }

  if (type === 'user') {
    const span = document.createElement('span');
    span.className = 'cell-user-val';
    span.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer;';
    _renderUserValueControl(span, v, false);
    span.addEventListener('click', (e) => {
      e.stopPropagation();
      const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
      if (lockMsg) { showStatus(lockMsg); return; }
      _showUserDropdown(span, val, entityPath, propName, String(val.value ?? ''), false, { ...options, dbPath, ctx: valueCtx,
        onValueSaved(value) { if (span.isConnected) _renderUserValueControl(span, value, false); options.onValueSaved?.(value); } });
    });
    row.appendChild(span);
    return row;
  }

  if (type === 'multi-user') {
    const container = document.createElement('div');
    container.className = 'multi-user-tags';
    container.style.cssText = 'display:flex;flex-wrap:wrap;gap:2px;cursor:pointer;';
    _renderUserValueControl(container, v, true);
    container.addEventListener('click', (e) => {
      e.stopPropagation();
      const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
      if (lockMsg) { showStatus(lockMsg); return; }
      _showUserDropdown(container, val, entityPath, propName, String(val.value ?? ''), true, { ...options, dbPath, ctx: valueCtx,
        onValueSaved(value) { if (container.isConnected) _renderUserValueControl(container, value, true); options.onValueSaved?.(value); } });
    });
    row.appendChild(container);
    return row;
  }

  if (type === 'relation') {
    const span = document.createElement('span');
    span.className = 'relation-link';
    span.textContent = v || '';
    span.style.cursor = 'pointer';
    // 自己参照対応: relationDb === '' なら現在のDBを使う
    const _relDb = typeof _dbResolveRelationDbPath === 'function'
      ? _dbResolveRelationDbPath(dbPath, propTypeConfig)
      : ((propTypeConfig.relationDb === '' ? dbPath : propTypeConfig.relationDb) || '');
    span.dataset.dbPath = _relDb;
    span.dataset.entityId = v;
    // キャッシュ済みなら同期表示、未解決時のみ非同期フォロー
    if (v && _relDb) {
      const display = _getRelationDisplayInfo(v, _relDb);
      span.textContent = display.label || v;
      span.dataset.entityName = display.label || v;
      if (!display.resolved) {
        _resolveRelationName(v, _relDb).then(name => {
          span.textContent = name;
          span.dataset.entityName = name || v;
        });
      }
      // カスケード不整合警告
      if (propTypeConfig.cascadeFrom) {
        _validateCascadeValue(v, entityPath, propTypeConfig).then(valid => {
          if (!valid) {
            span.style.background = 'color-mix(in srgb, var(--red) 15%, transparent)';
            span.title = '依存元（' + propTypeConfig.cascadeFrom + '）の値と一致しません';
          }
        });
      }
    }
    span.addEventListener('click', (e) => {
      e.stopPropagation();
      const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
      if (lockMsg) { showStatus(lockMsg); return; }
      _showRelationDropdown(span, val, entityPath, propName, { ...propTypeConfig, __sourceDbPath: dbPath }, false);
    });
    if (v) span.ondblclick = async (e) => {
      e.stopPropagation();
      const name = _relDb && typeof _resolveRelationName === 'function'
        ? await _resolveRelationName(v, _relDb)
        : _resolveRelationNameSync(v, _relDb);
      // 互換テスト用: navigateToEntity(name, _relDb);
      navigateToEntity(name, _relDb, options.ctx);
    };
    row.appendChild(span);
    return row;
  }

  if (type === 'multi-relation') {
    const ids = v.split(',').map(s => s.trim()).filter(Boolean);
    const tagContainer = document.createElement('div');
    tagContainer.className = 'multi-select-tags';
    tagContainer.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px;cursor:pointer;';
    // 自己参照対応: relationDb === '' なら現在のDBを使う
    const _relDbM = typeof _dbResolveRelationDbPath === 'function'
      ? _dbResolveRelationDbPath(dbPath, propTypeConfig)
      : ((propTypeConfig.relationDb === '' ? dbPath : propTypeConfig.relationDb) || '');
    ids.forEach(idOrName => {
      const tag = document.createElement('span');
      tag.className = 'relation-link';
      const display = _relDbM ? _getRelationDisplayInfo(idOrName, _relDbM) : { label: idOrName, resolved: true };
      tag.textContent = display.label || idOrName;
      tag.dataset.dbPath = _relDbM;
      tag.dataset.entityId = idOrName;
      tag.dataset.entityName = display.label || idOrName;
      if (_relDbM && !display.resolved) {
        _resolveRelationName(idOrName, _relDbM).then(name => {
          tag.textContent = name;
          tag.dataset.entityName = name || idOrName;
        });
      }
      tag.ondblclick = async (e) => {
        e.stopPropagation();
        const name = _relDbM && typeof _resolveRelationName === 'function'
          ? await _resolveRelationName(idOrName, _relDbM)
          : _resolveRelationNameSync(idOrName, _relDbM);
        // 互換テスト用: navigateToEntity(name, _relDbM);
        navigateToEntity(name, _relDbM, options.ctx);
      };
      tagContainer.appendChild(tag);
    });
    tagContainer.addEventListener('click', (e) => {
      e.stopPropagation();
      const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
      if (lockMsg) { showStatus(lockMsg); return; }
      _showRelationDropdown(tagContainer, val, entityPath, propName, { ...propTypeConfig, __sourceDbPath: dbPath }, true);
    });
    row.appendChild(tagContainer);
    return row;
  }

  // マルチソースリレーション型
  if (type === 'multi-source-relation') {
    const tagContainer = document.createElement('div');
    tagContainer.className = 'msr-tags';
    const entries = _parseMsrValue(v);
    const sources = propTypeConfig.sources || [];

    if (entries.length === 0 && propTypeConfig.mode !== 'auto') {
      tagContainer.style.cssText = 'color:var(--fg2);font-size:12px;padding:2px;cursor:pointer;';
    }

    entries.forEach(entry => {
      const tag = document.createElement('span');
      tag.className = 'msr-tag';
      // DBラベルバッジ
      const srcIdx = sources.findIndex((s, index) =>
        (_msrRuntimeSourceId(s, index) === entry.sourceId)
        || (!entry.sourceId && s.db === entry.db));
      const source = srcIdx >= 0 ? sources[srcIdx] : null;
      const sheetLabel = entry.db.split('/').pop() || '?';
      const detailLabel = source?.label || (_msrSourceKind(source) === 'relation' ? source?.relationProp : '');
      const label = detailLabel ? sheetLabel + '/' + detailLabel : sheetLabel;
      const badge = document.createElement('span');
      badge.className = 'msr-badge msr-badge-' + Math.max(0, Math.min(srcIdx, 4));
      badge.textContent = label;
      tag.appendChild(badge);
      // エントリ名（非同期解決）
      const nameSpan = document.createElement('span');
      nameSpan.className = 'msr-name';
      const display = entry.db ? _getRelationDisplayInfo(entry.id, entry.db) : { label: entry.id, resolved: true };
      nameSpan.textContent = display.label || entry.id;
      if (entry.db && !display.resolved) {
        _resolveRelationName(entry.id, entry.db).then(name => { nameSpan.textContent = name; });
      }
      tag.appendChild(nameSpan);
      // ダブルクリック → ナビゲーション
      tag.ondblclick = async (e) => {
        e.stopPropagation();
        const name = await _resolveRelationName(entry.id, entry.db);
        if (name && typeof navigateToEntity === 'function') navigateToEntity(name, entry.db, options.ctx);
      };
      tagContainer.appendChild(tag);
    });

    // 自動モード: 読取専用
    if (propTypeConfig.mode === 'auto') {
      tagContainer.title = '自動収集（読み取り専用）';
    } else {
      // 手動モード: クリックでドロップダウン
      tagContainer.style.cursor = 'pointer';
      tagContainer.addEventListener('click', (e) => {
        e.stopPropagation();
        const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
        if (lockMsg) { showStatus(lockMsg); return; }
        _showMsrDropdown(tagContainer, val, entityPath, propName, { ...propTypeConfig, __sourceDbPath: dbPath });
      });
    }
    row.appendChild(tagContainer);
    return row;
  }

  // チャット型
  if (type === 'chat') {
    // チャットのセルは「…」の分だけ右側を常に空け、「チャットを追加」と重ねない（ユーザー判断 2026-11-20）
    row.dataset.morePlace = 'reserve';
    const container = document.createElement('div');
    container.className = 'chat-prop-cell';
    container.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px;align-items:center;flex:1 1 0;min-width:0;';
    const chatPaths = v ? v.split(',').map(s => s.trim()).filter(Boolean) : [];

    if (chatPaths.length === 0) {
      // チャットなし: ＋ボタンのみ
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'db-chat-add-btn';
      addBtn.dataset.e2eId = _typedCellControlE2eId('chat-add', entityPath, propName);
      addBtn.setAttribute('aria-label', 'チャットを追加');
      addBtn.innerHTML = lucide('plus', 12) + '<span class="db-chat-add-label" style="min-width:0;overflow:hidden;text-overflow:ellipsis;">チャット</span>';
      addBtn.style.cssText = 'display:inline-flex;align-items:center;gap:2px;min-width:0;max-width:100%;overflow:hidden;white-space:nowrap;flex:0 1 auto;padding:2px 8px;font-size:11px;background:var(--bg3);color:var(--fg2);border:1px solid var(--border);border-radius:3px;cursor:pointer;';
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
        if (lockMsg) { showStatus(lockMsg); return; }
        _createEntityChat(entityPath, val, propName, dbPath);
      });
      container.appendChild(addBtn);
    } else {
      // チャットあり: チャット名リンク + ＋ボタン
      chatPaths.forEach(cp => {
        const chatName = cp.split('/').pop().replace(/\.md$/, '');
        const link = document.createElement('span');
        link.className = 'chat-prop-link';
        link.textContent = chatName;
        link.dataset.chatPropPath = cp;
        link.dataset.gbTooltipDisabled = 'true';
        link.style.cssText = 'display:inline-flex;align-items:center;gap:2px;padding:1px 6px;font-size:11px;background:var(--bg3);border-radius:3px;cursor:pointer;color:var(--accent);';
        link.innerHTML = '<span style="opacity:0.7;">' + lucide('messagesSquare', 11) + '</span> ' + esc(chatName);
        link.addEventListener('click', (e) => {
          e.stopPropagation();
          _openEntityChat(cp);
        });
        container.appendChild(link);
      });
      // ＋ボタン
      const addMore = document.createElement('button');
      addMore.type = 'button';
      addMore.className = 'db-chat-add-btn db-chat-add-more-btn';
      addMore.dataset.e2eId = _typedCellControlE2eId('chat-add-more', entityPath, propName);
      addMore.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:var(--fg2);min-width:24px;height:24px;padding:0 6px;background:var(--bg3);border:1px solid var(--border);border-radius:3px;';
      addMore.innerHTML = lucide('plus', 12);
      addMore.title = 'チャットを追加';
      addMore.setAttribute('aria-label', 'チャットを追加');
      addMore.addEventListener('click', (e) => {
        e.stopPropagation();
        const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
        if (lockMsg) { showStatus(lockMsg); return; }
        _createEntityChat(entityPath, val, propName, dbPath);
      });
      container.appendChild(addMore);
    }
    row.appendChild(container);
    return row;
  }

  // fallback
  return createValueElement(val, entityPath, propName, thumbSize, { ...options, dbPath, filter: filterMode });
}

function _msrSourceKind(source) {
  return source?.kind === 'relation' ? 'relation' : 'sheet';
}

function _msrRuntimeSourceId(source, index) {
  if (source?.sourceId) return source.sourceId;
  const seed = [_msrSourceKind(source), source?.db || '', source?.relationProp || '', source?.label || '', index].join('|');
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 'msr-legacy-' + (hash >>> 0).toString(36);
}

function _msrCanonicalValue(values) {
  return (values || []).map(value => {
    const base = [value.db || '', value.id || ''].join('::');
    return value.sourceId ? base + '::' + value.sourceId : base;
  }).join(', ');
}

function _msrAdoptedValues(values) {
  return (Array.isArray(values) ? values : []).filter(value => {
    const status = value?.status || '採用';
    return status === '採用' || status === '掲載済み';
  });
}

function _msrRelationValueReferences(values, currentId, currentName) {
  const expected = new Set([String(currentId || ''), String(currentName || '')].filter(Boolean));
  return _msrAdoptedValues(values).some(value =>
    String(value?.value || '').split(',').map(item => item.trim()).filter(Boolean).some(item => expected.has(item))
  );
}

function _msrCurrentEntityIdentity(entityPath, dbPath, ctx) {
  const name = typeof _getPivotEntityName === 'function'
    ? _getPivotEntityName(entityPath, ctx)
    : String(entityPath || '').split('/').pop().replace(/\.md$/i, '');
  const data = ctx?.pivotData || state.pivotData;
  const entityData = data?.entities?.[name] || {};
  return { name, id: entityData._id || name };
}

// canonical: "db::entryId::sourceId"。旧 "db::entryId" も読み取る。
function _parseMsrValue(v) {
  if (!v) return [];
  return v.split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const parts = s.split('::');
    if (parts.length < 2) return { db: '', id: s, sourceId: '' };
    return { db: parts[0], id: parts[1], sourceId: parts.slice(2).join('::') };
  });
}

// マルチソースリレーション手動ドロップダウン
async function _showMsrDropdown(anchor, val, entityPath, propName, ptc) {
  const dbPath = ptc.__sourceDbPath || _valueEditorDbPath(entityPath, anchor);
  const ctx = typeof _valueEditorContext === 'function' ? _valueEditorContext(entityPath, anchor, dbPath) : null;
  const lockMsg = _valueEditorLockMessage(dbPath, propName, ctx);
  if (lockMsg) { showStatus(lockMsg); return; }
  closeAllDropdowns(ctx || anchor);
  const sources = ptc.sources || [];
  if (sources.length === 0) { showStatus('ソースシートが設定されていません', true); return; }

  const dd = document.createElement('div');
  dd.className = 'status-dropdown';
  if (ctx?.paneId) dd.dataset.dbPaneId = ctx.paneId;
  dd.style.cssText = 'max-height:350px;overflow-y:auto;min-width:250px;';
  dd.addEventListener('pointerdown', e => e.stopPropagation());
  dd.addEventListener('click', e => e.stopPropagation());

  // 検索ボックス
  const search = document.createElement('input');
  search.type = 'text'; search.placeholder = 'トピックを検索...';
  search.style.cssText = 'width:100%;padding:4px 6px;margin-bottom:4px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:3px;font-size:12px;';
  dd.appendChild(search);

  const currentVals = _parseMsrValue(val?.value || '');
  const hadLegacyValues = currentVals.some(value => !value.sourceId);
  currentVals.forEach(value => {
    if (value.sourceId) return;
    const sourceIndex = sources.findIndex(source => source.db === value.db);
    value.sourceId = sourceIndex >= 0
      ? _msrRuntimeSourceId(sources[sourceIndex], sourceIndex)
      : _msrRuntimeSourceId({ kind: 'sheet', db: value.db }, -1);
  });
  const initialVals = currentVals.map(v => ({ ...v }));
  const msrValueText = _msrCanonicalValue;
  let didChange = false;
  const isSelected = (db, id, sourceId) => currentVals.some(v =>
    v.db === db && v.id === id && (v.sourceId ? v.sourceId === sourceId : true));

  const listDiv = document.createElement('div');

  // 全ソースDBのエントリをロード
  const allEntries = []; // { db, id, name, label, sourceId, dangling? }
  const currentIdentity = _msrCurrentEntityIdentity(entityPath, dbPath, ctx);
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
    const src = sources[sourceIndex];
    if (!src.db) continue;
    const sourceId = _msrRuntimeSourceId(src, sourceIndex);
    try {
      const map = await _getRelationMap(src.db);
      const sheetName = src.db.split('/').pop();
      const detailLabel = src.label || (_msrSourceKind(src) === 'relation' ? src.relationProp : '');
      const label = detailLabel ? sheetName + '/' + detailLabel : sheetName;
      for (const [id, name] of Object.entries(map.idToName)) {
        if (_msrSourceKind(src) === 'relation') {
          const remoteData = map.entities?.[name] || {};
          if (!src.relationProp
            || !_msrRelationValueReferences(remoteData[src.relationProp], currentIdentity.id, currentIdentity.name)) continue;
        }
        allEntries.push({ db: src.db, id, name, label, sourceId });
      }
    } catch (error) {
      console.warn('マルチソースリレーションの候補を読み込めませんでした:', src.db, error);
    }
  }
  for (const selected of currentVals) {
    const selectedSourceIndex = sources.findIndex((source, index) =>
      (_msrRuntimeSourceId(source, index) === selected.sourceId)
      || (!selected.sourceId && source.db === selected.db));
    const selectedSource = selectedSourceIndex >= 0 ? sources[selectedSourceIndex] : null;
    const sourceId = selected.sourceId || (selectedSource ? _msrRuntimeSourceId(selectedSource, selectedSourceIndex) : '');
    if (allEntries.some(entry => entry.db === selected.db && entry.id === selected.id && entry.sourceId === sourceId)) continue;
    let name = selected.id;
    try {
      name = await _resolveRelationName(selected.id, selected.db) || selected.id;
    } catch (error) {
      console.warn('マルチソースリレーションの現在値を解決できませんでした:', selected.db, selected.id, error);
    }
    const sheetName = selected.db.split('/').pop() || '?';
    const detailLabel = selectedSource?.label
      || (_msrSourceKind(selectedSource) === 'relation' ? selectedSource?.relationProp : '');
    allEntries.unshift({
      db: selected.db,
      id: selected.id,
      name,
      label: detailLabel ? sheetName + '/' + detailLabel : sheetName,
      sourceId,
      dangling: true,
    });
  }

  const renderList = (filter) => {
    listDiv.innerHTML = '';
    const filtered = filter ? allEntries.filter(e => e.name.toLowerCase().includes(filter.toLowerCase())) : allEntries;

    // ソースDB別にグループ化
    const groups = {};
    filtered.forEach(e => {
      const groupKey = e.db + '::' + e.sourceId;
      if (!groups[groupKey]) groups[groupKey] = { db: e.db, label: e.label, entries: [] };
      groups[groupKey].entries.push(e);
    });

    for (const group of Object.values(groups)) {
      // グループヘッダー
      const header = document.createElement('div');
      header.style.cssText = 'padding:4px 8px;font-size:11px;font-weight:bold;color:var(--fg2);border-bottom:1px solid var(--border);';
      header.textContent = '── ' + group.label + ' ──';
      listDiv.appendChild(header);

      group.entries.forEach(entry => {
        const sel = isSelected(entry.db, entry.id, entry.sourceId);
        const item = document.createElement('div');
        item.className = 'dd-nav-item';
        item.style.cssText = 'padding:4px 8px;cursor:pointer;font-size:12px;display:flex;align-items:center;gap:6px;';
        if (sel) item.style.background = 'color-mix(in srgb, var(--ui-selection-bg) 15%, transparent)';
        item.onmouseenter = () => { item.style.background = 'var(--bg4)'; };
        item.onmouseleave = () => { item.style.background = sel ? 'color-mix(in srgb, var(--ui-selection-bg) 15%, transparent)' : ''; };
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = sel;
        item.appendChild(cb);
        item.appendChild(document.createTextNode(entry.name + (entry.dangling ? '（現在の値・候補外）' : '')));
        item.addEventListener('click', () => {
          const idx = currentVals.findIndex(v =>
            v.db === entry.db && v.id === entry.id
            && (v.sourceId ? v.sourceId === entry.sourceId : true));
          const nextVals = currentVals.slice();
          if (idx >= 0) nextVals.splice(idx, 1);
          else nextVals.push({ db: entry.db, id: entry.id, sourceId: entry.sourceId });
          currentVals.splice(0, currentVals.length, ...nextVals);
          didChange = hadLegacyValues || msrValueText(currentVals) !== msrValueText(initialVals);
          renderList(search.value);
          if (dd.isConnected) search.focus({ preventScroll: true });
        });
        listDiv.appendChild(item);
      });
    }
  };
  renderList('');
  search.oninput = () => renderList(search.value);
  dd.appendChild(listDiv);

  // 確定ボタン
  const doneBtn = document.createElement('div');
  doneBtn.className = 'dd-nav-item';
  doneBtn.style.cssText = 'padding:4px 8px;text-align:center;cursor:pointer;font-size:12px;font-weight:bold;color:var(--accent);border-top:1px solid var(--border);margin-top:4px;';
  doneBtn.innerHTML = lucide('check', 12) + ' 確定';
  const commitMultiSourceRelationDropdown = async () => {
    const oldVal = msrValueText(initialVals);
    const nv = msrValueText(currentVals);
    dd.remove();
    if (!didChange || oldVal === nv) return;
    try {
      if (val?.file) {
        await _apiPutValue(val, { new_value: nv });
        if (typeof _dbUndoValue === 'function') _dbUndoValue(propName, val, oldVal, nv);
        val.value = nv;
      } else {
        const created = await _apiPostValue(entityPath, propName, nv, '採用', '');
        // 空のセルへの最初の選択も、値の書き換えと同じく取り消せるようにする
        if (typeof _dbUndoCreatedValue === 'function') _dbUndoCreatedValue(propName, entityPath, propName, nv, created, { dbPath, ctx });
        if (val && created) {
          val.file = created.path || created.file || val.file;
          val.property = created.property || propName;
          val.candidate_index = created.candidate_index;
          val.status = val.status || '採用';
          val.value = nv;
        }
      }
      await _valueEditorReload(dbPath, ctx);
    } catch (e) {
      showStatus('保存に失敗: ' + (e?.message || e), true);
      await _valueEditorReload(dbPath, ctx);
    }
  };
  doneBtn._ddActivate = commitMultiSourceRelationDropdown;
  doneBtn.addEventListener('click', commitMultiSourceRelationDropdown);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.altKey)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      commitMultiSourceRelationDropdown();
    }
  });
  dd.appendChild(doneBtn);

  if (typeof _positionCellDropdown === 'function') {
    _positionCellDropdown(dd, anchor, { gap: 2, minWidth: 180 });
  } else {
    const rect = anchor.getBoundingClientRect();
    const _zr = _getZoom();
    dd.style.position = 'fixed'; dd.style.left = (rect.left / _zr) + 'px'; dd.style.top = (rect.bottom / _zr + 2) + 'px';
    document.body.appendChild(dd);
    clampPopupToViewport(dd);
  }
  _enableDropdownKeyNav(dd, '.dd-nav-item');
  search.focus();

  setTimeout(() => {
    const closer = (e) => {
      if (!dd.contains(e.target)) { dd.remove(); document.removeEventListener('pointerdown', closer); }
    };
    document.addEventListener('pointerdown', closer);
  }, 0);
}

// マルチソースリレーション自動収集
async function _autoCollectMultiSourceRelation(entityName, entityData, ptc, dbPath, ctx) {
  const results = [];
  const pts = getPropertyTypes(dbPath, ctx);
  const currentId = entityData?._id || entityName;

  const sources = ptc.sources || [];
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
    const src = sources[sourceIndex];
    if (!src.db) continue;
    try {
      const map = await _getRelationMap(src.db);
      if (!_msrPivotCache[src.db]) {
        _msrPivotCache[src.db] = await apiFetch('/pivot?path=' + encodeURIComponent(src.db));
      }
      const pivotData = _msrPivotCache[src.db];
      const remoteEntities = pivotData.entities || {};

      for (const [remoteName, remoteData] of Object.entries(remoteEntities)) {
        const remoteId = remoteData._id || remoteName;
        if (_msrSourceKind(src) === 'relation') {
          if (src.relationProp
            && _msrRelationValueReferences(remoteData[src.relationProp], currentId, entityName)) {
            results.push({
              db: src.db,
              id: remoteId,
              sourceId: _msrRuntimeSourceId(src, sourceIndex),
              name: remoteName,
              label: src.label || src.relationProp || src.db.split('/').pop(),
            });
          }
          continue;
        }
        let allMatch = true;

        for (const rule of (src.matchRules || [])) {
          if (!rule.myProp || !rule.remoteProp) { allMatch = false; break; }

          // 自DBの値
          const myVals = entityData[rule.myProp] || [];
          const myAdopted = myVals.find(v => v.status === '採用' || v.status === '掲載済み') || myVals[0];
          let myVal = myAdopted?.value || '';

          // 参照先DBの値
          const remoteVals = remoteData[rule.remoteProp] || [];
          const remoteAdopted = remoteVals.find(v => v.status === '採用' || v.status === '掲載済み') || remoteVals[0];
          let remoteVal = remoteAdopted?.value || '';

          if (!myVal || !remoteVal) { allMatch = false; break; }

          // 日付型 or 日付形式の値は日付部分のみで比較
          const myPtc = pts[rule.myProp];
          const isDateLike = (s) => /^\d{4}[-/]\d{2}[-/]\d{2}/.test(s);
          if ((myPtc && myPtc.type === 'date') || (isDateLike(myVal) && isDateLike(remoteVal))) {
            myVal = myVal.substring(0, 10);
            remoteVal = remoteVal.substring(0, 10);
          }

          if (myVal !== remoteVal) { allMatch = false; break; }
        }

        if (allMatch && (src.matchRules || []).length > 0) {
          results.push({
            db: src.db,
            id: remoteId,
            sourceId: _msrRuntimeSourceId(src, sourceIndex),
            name: remoteName,
            label: src.label || src.db.split('/').pop(),
          });
        }
      }
    } catch (e) {
      console.warn('MSR自動収集エラー:', src.db, e);
      throw e;
    }
  }
  return results;
}

// MSR自動収集用のpivotキャッシュ（_autoCollectAllMsrProps実行中のみ有効）
let _msrPivotCache = {};

// 全マルチソースリレーションプロパティの自動収集
async function _autoCollectAllMsrProps(dbPath, ctx) {
  _msrPivotCache = {}; // 実行開始時にクリア
  const pts = getPropertyTypes(dbPath, ctx);
  const data = ctx.pivotData || state.pivotData;
  if (!pts || !data?.entities) return;


  const msrProps = Object.entries(pts).filter(([_, cfg]) =>
    cfg.type === 'multi-source-relation' && cfg.mode === 'auto'
  );
  if (msrProps.length === 0) return;
  let changed = false;

  for (const entityName of Object.keys(data.entities)) {
    const entityData = data.entities[entityName];
    for (const [propName, ptc] of msrProps) {
      try {
        const collected = await _autoCollectMultiSourceRelation(entityName, entityData, ptc, dbPath, ctx);
        const newValue = _msrCanonicalValue(collected);

        const vals = entityData[propName] || [];
        const adoptedVal = vals.find(v => {
          const status = v?.status || '採用';
          return status === '採用' || status === '掲載済み';
        }) || null;
        const currentValue = adoptedVal ? (adoptedVal.value || '') : '';
        if (newValue === currentValue) continue;

        const entityPath = _entityPath(dbPath, entityName, data);
        if (adoptedVal) {
          await _apiPutValue(adoptedVal, { new_value: newValue });
          adoptedVal.value = newValue;
        } else if (newValue) {
          const result = await _apiPostValue(entityPath, propName, newValue, '採用', '');
          if (!Array.isArray(entityData[propName])) entityData[propName] = [];
          entityData[propName].push({
            property: propName,
            value: newValue,
            status: '採用',
            note: '',
            file: result?.path,
            candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result?.candidate_index,
          });
        } else {
          continue;
        }
        changed = true;
      } catch (e) { console.warn('MSR自動収集エラー:', entityName, propName, e); }
    }
  }
  _msrPivotCache = {}; // 実行完了時にクリア
  if (changed && typeof renderPivot === 'function') renderPivot(ctx);
}

// チャットプロパティ: エントリに紐づくチャットを作成
async function _createEntityChat(entityPath, val, propName, dbPath) {
  const sourceDbPath = dbPath || _valueEditorDbPath(entityPath);
  const sourceCtx = typeof _valueEditorContext === 'function' ? _valueEditorContext(entityPath, null, sourceDbPath) : null;
  const lockMsg = _valueEditorLockMessage(sourceDbPath, propName, sourceCtx);
  if (lockMsg) { showStatus(lockMsg); return; }
  // セッションID生成
  const now = new Date();
  const pad = (n, d=2) => String(n).padStart(d, '0');
  const sessionId = now.getFullYear() + pad(now.getMonth()+1) + pad(now.getDate()) + '_' +
    pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + '_' +
    Math.random().toString(36).slice(2, 6);
  if (typeof _initChatSourceFolderSelector === 'function') await _initChatSourceFolderSelector();
  const sourceFolder = typeof _detectSourceFolderFromPath === 'function' ? _detectSourceFolderFromPath(entityPath) : '';
  const chatPath = typeof _chatSavedPathForSession === 'function' ? _chatSavedPathForSession(sessionId) : ('_chat/llm/' + sessionId + '.mel-chat');

  // 空のチャットファイルを保存
  const entityName = entityPath.replace(/\.md$/, '').split('/').pop();
  try {
    const message = { role: 'system', content: 'トピック「' + entityName + '」のチャット' };
    if (typeof _ensureChatMessageId === 'function') _ensureChatMessageId(message);
    await apiPost('/chat/save', {
      path: chatPath,
      source_folder: sourceFolder,
      provider: localStorage.getItem('chat-provider') || 'gemini',
      model: localStorage.getItem('chat-model') || '',
      messages: [message],
      targetPath: entityPath,
      user: typeof getUsername === 'function' ? getUsername() : '',
    });
  } catch (e) { showStatus('チャット作成に失敗', true); return; }

  // プロパティ値にチャットパスを追加
  const currentPaths = (val?.value || '').split(',').map(s => s.trim()).filter(Boolean);
  currentPaths.push(chatPath);
  const newValue = currentPaths.join(', ');
  try {
    // セルへのチャットの紐付けは値の変更と同じく取り消せる（作ったチャット自体は残す）
    if (val?.file) {
      const oldValue = val.value || '';
      await _apiPutValue(val, { new_value: newValue });
      if (typeof _dbUndoValue === 'function') _dbUndoValue('チャットを追加: ' + propName, val, oldValue, newValue, undefined, undefined, { dbPath: sourceDbPath, ctx: sourceCtx, entityPath });
      val.value = newValue;
    } else {
      const created = await _apiPostValue(entityPath, propName, newValue, '採用', '');
      if (typeof _dbUndoCreatedValue === 'function') _dbUndoCreatedValue('チャットを追加: ' + propName, entityPath, propName, newValue, created, { dbPath: sourceDbPath, ctx: sourceCtx });
    }
  } catch (e) {
    showStatus('チャットは作成されましたが、トピックへの紐付け保存に失敗: ' + (e?.message || e), true);
    _openEntityChat(chatPath, sourceFolder);
    await _valueEditorReload(sourceDbPath, sourceCtx);
    return;
  }

  showStatus('チャットを作成しました');
  // チャットを開く
  _openEntityChat(chatPath, sourceFolder);
  // DB再描画
  await _valueEditorReload(sourceDbPath, sourceCtx);
}

// チャットプロパティ: 保存済みチャットを開く
function _openEntityChat(chatPath, sourceFolder) {
  // 右パネルを開く（閉じていれば）
  const rp = document.getElementById('right-panel');
  if (rp && rp.classList.contains('collapsed')) {
    const toggle = document.getElementById('btn-right-panel');
    if (toggle) toggle.click();
  }
  // openSavedChat が右パネルのチャットタブを開いてロードする
  if (typeof openSavedChat === 'function') {
    openSavedChat(chatPath, '', sourceFolder);
  }
}

// エントリ単位のチャット起動フック
// 汎用: エントリパスから既存または新規のチャットを開始する
// - 右パネルを開き、openFileChat で targetPath 紐付きチャットを復元または作成
window.openEntityChatForPath = async function openEntityChatForPath(entityPath) {
  if (!entityPath) return;
  const rp = document.getElementById('right-panel');
  if (rp && rp.classList.contains('collapsed')) {
    const toggle = document.getElementById('btn-right-panel');
    if (toggle) toggle.click();
  }
  if (typeof openFileChat === 'function') {
    return await openFileChat(entityPath);
  }
  return false;
};
window.openEntityAiChat = window.openEntityChatForPath;

// ユーザープロパティ: 小型アバター
function _renderUserValueControl(control, value, multi) {
  const text = String(value ?? '');
  const names = multi ? text.split(',').map(name => name.trim()).filter(Boolean) : text ? [text] : [];
  control.replaceChildren();
  control.style.color = names.length ? '' : 'var(--fg2)';
  if (multi) {
    control.style.fontSize = names.length ? '' : '12px';
    control.style.padding = names.length ? '' : '2px';
  }
  if (!names.length) return;
  if (!multi) { control.innerHTML = _userAvatarSmall(String(value)) + ' ' + esc(String(value)); return; }
  names.forEach(name => {
    const tag = document.createElement('span'); tag.className = 'multi-user-tag';
    tag.style.cssText = 'display:inline-flex;align-items:center;gap:3px;';
    tag.innerHTML = _userAvatarSmall(name) + ' ' + esc(name); control.appendChild(tag);
  });
}

function _userAvatarSmall(username) {
  // avatar URL は属性だけに入れ、onerror 内にユーザー由来文字列を埋め込まない。
  const teamAvatar = window.MeldexDataAccess?.team?.avatarUrl?.(username || 'anonymous', {}) || ('/api/team/avatar/' + encodeURIComponent(username));
  return '<img src="' + esc(teamAvatar) + '" '
    + 'style="width:16px;height:16px;border-radius:50%;object-fit:cover;vertical-align:middle;" '
    + 'onerror="this.hidden=true;this.nextElementSibling.style.display=\'inline-flex\';">'
    + '<span style="display:none;width:16px;height:16px;border-radius:50%;background:var(--accent);color:var(--ui-accent-fg, var(--ui-fg-strong));font-size:9px;font-weight:bold;align-items:center;justify-content:center;vertical-align:middle;">'
    + esc((username || '?')[0].toUpperCase()) + '</span>';
}

// ユーザー選択ドロップダウン
