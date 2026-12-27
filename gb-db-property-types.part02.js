    ${_renderCalendarSyncEditor(current.calendarSync || null)}`;
    _bindCalendarSyncEditor(scope);
    const srcSel = _ptGet('pt-date-source', scope);
    const rangeCb = _ptGet('pt-date-range', scope);
    const rangeNote = _ptGet('pt-date-range-note', scope);
    const syncCb = _ptGet('pt-calsync-enabled', scope);
    const syncBody = _ptGet('pt-calsync-body', scope);
    const refreshDateSourceUi = () => {
      if (!rangeCb || !rangeNote) return;
      if (_ptIsAutoDateSource(srcSel.value)) {
        rangeCb.disabled = true;
        rangeCb.checked = false;
        rangeNote.style.display = '';
        if (syncCb) {
          syncCb.disabled = true;
          syncCb.checked = false;
        }
        if (syncBody) syncBody.style.display = 'none';
      } else {
        rangeCb.disabled = false;
        rangeNote.style.display = 'none';
        if (syncCb) syncCb.disabled = false;
        if (syncBody && syncCb?.checked) syncBody.style.display = '';
      }
      _ptRefreshAutoFillVisibility(scope);
    };
    refreshDateSourceUi();
    srcSel?.addEventListener('change', refreshDateSourceUi);
  } else if (type === 'user' || type === 'multi-user') {
    const curSource = current.source || '';
    optDiv.innerHTML = `<div class="field"><label>データソース</label>
      <select id="pt-user-source">
        <option value="" ${!curSource?'selected':''}>候補値（通常）</option>
        <option value="modified_by" ${curSource==='modified_by'?'selected':''}>最終更新者（自動・読み取り専用）</option>
      </select>
    </div>`;
  } else if (type === 'image') {
    optDiv.innerHTML = _ptImageOptionsHtml(current.options || {});
  } else {
    optDiv.innerHTML = '';
  }
  // タグ・リレーション・ロールアップ列: 値の見た目どおりのプレビュー（クリックで書式設定）
  if (typeof renderDbColumnChipStyleField === 'function') renderDbColumnChipStyleField(optDiv, scope, type);
  if (type === 'common-tags' && typeof renderDbTagOptionOrderField === 'function') renderDbTagOptionOrderField(optDiv, scope);

  // Phase 3 §5.1 / §12.1: 全型共通の自動初期値設定（autoFillOnCreate）。
  // $ 接頭辞で動的評価: $today / $now / $currentUser / $version（§15.4.2）
  const curAutoCreate = (current.autoFillOnCreate != null) ? String(current.autoFillOnCreate) : '';
  const autoFillBlock = document.createElement('div');
  autoFillBlock.id = 'pt-auto-fill-block';
  autoFillBlock.className = 'gb-section-head';
  autoFillBlock.style.cssText = 'margin-top:12px;border-top:1px solid var(--border);padding-top:8px;';
  autoFillBlock.innerHTML = `
    <div class="field"><label>新規トピック作成時の初期値 ${fieldHelp('$today / $now / $currentUser / $version が使えます。空欄なら自動入力しません')}</label>
      <input id="pt-auto-fill-on-create" type="text" value="${esc(curAutoCreate)}" placeholder="例: $now / $currentUser / $version / 提案">
    </div>
  `;
  const autoFillHelp = autoFillBlock.querySelector('.gb-field-help');
  if (autoFillHelp) autoFillHelp.dataset.e2eId = 'pt-auto-fill-on-create-help';
  optDiv.appendChild(autoFillBlock);
  _ptRefreshAutoFillVisibility(scope);
}

function _ptIsAutoDateSource(source) {
  return source === 'created' || source === 'modified';
}

function _ptIsReadOnlySource(root) {
  const scope = _ptResolveRoot(root);
  const type = _ptReadUiType(scope);
  if (type === 'date') return _ptIsAutoDateSource(_ptGet('pt-date-source', scope)?.value || '');
  if (type === 'user' || type === 'multi-user') return (_ptGet('pt-user-source', scope)?.value || '') === 'modified_by';
  return false;
}

function _ptRefreshAutoFillVisibility(root) {
  const scope = _ptResolveRoot(root);
  const block = _ptGet('pt-auto-fill-block', scope);
  if (!block) return;
  block.hidden = _ptIsReadOnlySource(scope);
}

function _ptResolveRoot(root) {
  if (root && root.querySelector) return root;
  return window._ptActiveRoot || document.querySelector('[data-pt-root]') || document;
}

function _ptGet(id, root) {
  const scope = _ptResolveRoot(root);
  return scope.querySelector ? scope.querySelector('#' + id) : document.getElementById(id);
}

function _ptState(root) {
  const scope = _ptResolveRoot(root);
  const useWindowFallback = scope === document || !scope._ptDbPath;
  const dbPath = scope._ptDbPath || (useWindowFallback ? window._ptDbPath : '') || state.currentDbPath || '';
  const isCurrent = typeof _ptIsCurrentDbPath === 'function'
    ? _ptIsCurrentDbPath(dbPath)
    : (!dbPath || !state.currentDbPath || dbPath === state.currentDbPath);
  return {
    current: scope._ptCurrent || (useWindowFallback ? window._ptCurrent : null) || {},
    existing: scope._ptExistingValues || (useWindowFallback ? window._ptExistingValues : null) || [],
    propName: scope._ptPropName || (useWindowFallback ? window._ptPropName : '') || '',
    dbPath,
    pivotData: scope._ptPivotData || (useWindowFallback ? window._ptPivotData : null) || (isCurrent ? state.pivotData : null) || null,
    ctx: scope._ptCtx || (useWindowFallback ? window._ptCtx : null) || null,
  };
}

function _ptSetState(root, current, existing, propName, dbPath, pivotData, ctx) {
  const scope = _ptResolveRoot(root);
  scope._ptCurrent = current || {};
  scope._ptExistingValues = existing || [];
  scope._ptPropName = propName || '';
  scope._ptDbPath = dbPath || state.currentDbPath || '';
  scope._ptPivotData = pivotData || null;
  scope._ptCtx = ctx || null;
  window._ptCurrent = scope._ptCurrent;
  window._ptExistingValues = scope._ptExistingValues;
  window._ptPropName = scope._ptPropName;
  window._ptDbPath = scope._ptDbPath;
  window._ptPivotData = scope._ptPivotData;
  window._ptCtx = scope._ptCtx;
}

function _ptReadUiType(root) {
  const scope = _ptResolveRoot(root);
  const baseType = _ptGet('pt-type', scope)?.value || 'text';
  const multi = _ptGet('pt-multiplicity-multiple', scope);
  const multiplicity = multi?.checked ? 'multiple' : 'single';
  return typeof composePropertyTypeFromUi === 'function'
    ? composePropertyTypeFromUi(baseType, multiplicity)
    : baseType;
}

function _renderPropertyMultiplicityControls(currentType, scopeId) {
  const currentMultiplicity = typeof getPropertyTypeMultiplicity === 'function'
    ? getPropertyTypeMultiplicity(currentType)
    : 'single';
  const group = 'pt-multiplicity-' + (scopeId || 'default');
  return `<div id="pt-multiplicity-row" class="field" hidden>
    <label>選択数</label>
    <div class="pt-radio-row">
      <label class="pt-check-label"><input id="pt-multiplicity-single" class="gb-radio" type="radio" name="${esc(group)}" value="single" ${currentMultiplicity !== 'multiple' ? 'checked' : ''} data-onchange="onPropertyTypeChange(this.closest('[data-pt-root]'))"> 単一</label>
      <label class="pt-check-label"><input id="pt-multiplicity-multiple" class="gb-radio" type="radio" name="${esc(group)}" value="multiple" ${currentMultiplicity === 'multiple' ? 'checked' : ''} data-onchange="onPropertyTypeChange(this.closest('[data-pt-root]'))"> 複数</label>
    </div>
  </div>`;
}

function _ptPivotDataForDbPath(dbPath) {
  const ctx = _ptContextForDbPath(dbPath);
  if (ctx?.pivotData) return ctx.pivotData;
  if (typeof _ptIsCurrentDbPath === 'function' ? _ptIsCurrentDbPath(dbPath) : (!dbPath || dbPath === state.currentDbPath)) {
    return state.pivotData || null;
  }
  return null;
}

function _propertySettingsExistingValues(propName, pivotData) {
  const existingValues = new Set();
  const data = pivotData || state.pivotData;
  if (data?.entities) {
    Object.values(data.entities).forEach(ent => {
      (ent[propName] || []).forEach(v => existingValues.add(v.value));
    });
  }
  return [...existingValues];
}

async function _ptRollbackOperations(operations) {
  for (let index = operations.length - 1; index >= 0; index -= 1) {
    try { await operations[index](); } catch (error) {
      console.error('列設定のロールバックに失敗:', error);
    }
  }
}

async function _ptReloadOtherDbContexts(dbPath, currentCtx) {
  if (typeof _dbPaneContextsForPath !== 'function') return;
  const targets = _dbPaneContextsForPath(dbPath)
    .filter(ctx => ctx && ctx !== currentCtx && !ctx.destroyed);
  for (const target of targets) {
    try {
      if (globalThis.GbDbEntryIdentity) await globalThis.GbDbEntryIdentity.reload(target, dbPath);
      else if (typeof selectDatabase === 'function') {
        await selectDatabase(dbPath, target, { silent: true, skipRecent: true, skipNavPush: true });
      }
    } catch (error) {
      console.warn('別画面のシート再読込に失敗:', error);
    }
  }
}

// マウス・タッチを押している間は true。表の作り直しを押下中に行うとクリックが失われる。
let _ptPointerPressed = false;
if (typeof document !== 'undefined' && document.addEventListener) {
  const _ptPress = (event) => { if (event?.isPrimary !== false) _ptPointerPressed = true; };
  const _ptRelease = () => { _ptPointerPressed = false; };
  document.addEventListener('pointerdown', _ptPress, true);
  document.addEventListener('pointerup', _ptRelease, true);
  document.addEventListener('pointercancel', _ptRelease, true);
  window.addEventListener?.('blur', _ptRelease);
}

// 押下中なら離した後（クリックの処理が終わった次のタスク）まで待つ。最長1.5秒。
function _ptAfterPointerRelease() {
  if (!_ptPointerPressed) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      document.removeEventListener('pointerup', onRelease, true);
      document.removeEventListener('pointercancel', onRelease, true);
      clearTimeout(timer);
      setTimeout(resolve, 0);
    };
    const onRelease = () => finish();
    const timer = setTimeout(finish, 1500);
    document.addEventListener('pointerup', onRelease, true);
    document.addEventListener('pointercancel', onRelease, true);
  });
}

async function applyPropertyType(propName, root, options = {}) {
  const scope = _ptResolveRoot(root);
  window._ptActiveRoot = scope;
  const type = _ptReadUiType(scope);
  const config = { type };
  const stateInfo = _ptState(scope);
  const dbPath = stateInfo.dbPath || state.currentDbPath || '';
  const ctx = stateInfo.ctx || _ptContextForDbPath(dbPath);
  const pivotData = stateInfo.pivotData || _ptPivotDataForDbPath(dbPath);
  const storedTypes = typeof getPropertyTypes === 'function'
    ? getPropertyTypes(dbPath, ctx)
    : null;
  const prev = JSON.parse(JSON.stringify(
    storedTypes?.[propName] || stateInfo.current || {}
  ));
  const relationConfigRollbackOps = [];

  if (type === 'select' || type === 'multi-select') {
    const textarea = _ptGet('pt-select-options', scope);
    if (textarea) config.options = textarea.value.split('\n').map(s => s.trim()).filter(Boolean);
    if (typeof collectDbOptionColors === 'function') {
      const optionColors = collectDbOptionColors(scope, prev.optionColors, config.options);
      if (optionColors && Object.keys(optionColors).length) config.optionColors = optionColors;
    }
    if (typeof collectDbOptionStyles === 'function') {
      const optionStyles = collectDbOptionStyles(scope, prev.optionStyles);
      if (optionStyles && Object.keys(optionStyles).length) config.optionStyles = optionStyles;
    }
  } else if (type === 'relation' || type === 'multi-relation') {
    const dbInput = _ptGet('pt-relation-db', scope);
    if (dbInput) {
      const inputPath = typeof _dbRelationDbInputValue === 'function' ? _dbRelationDbInputValue(dbInput) : dbInput.value.trim();
      config.relationDb = typeof _dbCanonicalizeRelationDbPathForSave === 'function'
        ? _dbCanonicalizeRelationDbPathForSave(dbPath, inputPath)
        : inputPath;
    }
    const pairWith = _ptGet('pt-pair-with', scope)?.value || '';
    if (pairWith) config.pairWith = pairWith;
    const dependencyDirection = _ptGet('pt-dependency-direction', scope)?.value || '';
    if (dependencyDirection) config.dependencyDirection = dependencyDirection;
    const bidirectional = !!_ptGet('pt-bidirectional-enabled', scope)?.checked;
    const bidirectionalProp = _ptGet('pt-bidirectional-prop', scope)?.value?.trim() || propName;
    if (bidirectional) {
      config.bidirectional = true;
      config.bidirectionalProp = bidirectionalProp;
    }
    const cascadeFrom = _ptGet('pt-cascade-from', scope)?.value || '';
    const cascadeKey = _ptGet('pt-cascade-key', scope)?.value || '';
    if (cascadeFrom) { config.cascadeFrom = cascadeFrom; config.cascadeKey = cascadeKey || cascadeFrom; }
  } else if (type === 'furigana') {
    const base = _ptGet('pt-furigana-base', scope)?.value || '';
    if (base && base !== propName) config.rubyBaseProp = base;
  } else if (type === 'number') {
    const unitInput = _ptGet('pt-number-unit', scope);
    if (unitInput) config.unit = unitInput.value.trim();
  } else if (type === 'formula') {
    const src = _ptGet('pt-formula-src', scope);
    if (src) config.formula = src.value;
  } else if (type === 'rollup' && typeof collectRollupConfig === 'function') {
    Object.assign(config, collectRollupConfig(scope));
  } else if (type === 'button') {
    config.label = _ptGet('pt-btn-label', scope)?.value || '実行';
    config.actions = _collectButtonActions(scope);
  } else if (type === 'multi-source-relation') {
    config.mode = _ptGet('pt-msr-mode', scope)?.value || 'manual';
    config.sources = _collectMsrSources(scope);
  } else if (type === 'date') {
    const src = _ptGet('pt-date-source', scope)?.value || '';
    if (src) config.source = src;
    if (_ptGet('pt-date-with-time', scope)?.checked) config.withTime = true;
    if (!_ptIsAutoDateSource(src) && _ptGet('pt-date-range', scope)?.checked) config.range = true;
  } else if (type === 'user' || type === 'multi-user') {
    const src = _ptGet('pt-user-source', scope)?.value || '';
    if (src) config.source = src;
  } else if (type === 'image') {
    const maxRaw = _ptGet('pt-image-max-count', scope)?.value || '';
    const maxCount = maxRaw ? Math.max(1, Math.min(100, parseInt(maxRaw, 10) || 100)) : null;
    const acceptRaw = _ptGet('pt-image-accept', scope)?.value || '';
    const accept = acceptRaw.split(',').map(s => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
    const cellHeight = Math.max(32, Math.min(320, parseInt(_ptGet('pt-image-cell-height', scope)?.value || '96', 10) || 96));
    const thumbSize = Math.max(64, Math.min(1024, parseInt(_ptGet('pt-image-thumb-size', scope)?.value || '256', 10) || 256));
    config.options = {
      ...(prev.type === 'image' && prev.options && !Array.isArray(prev.options) ? prev.options : {}),
      max_count: maxCount,
      accept: accept.length ? accept.filter(ext => ext !== 'svg') : ['png', 'jpg', 'jpeg', 'gif', 'webp'],
      cell_height: cellHeight,
      view_thumbnail_sizes: { ...(prev.options?.view_thumbnail_sizes || {}), ...Object.fromEntries(['gallery', 'blog', 'kanban', 'tree', 'timeline', 'gantt', 'form'].map(view => [view,
        Math.max(32, Math.min(320, parseInt(_ptGet('pt-image-' + view + '-height', scope)?.value, 10) || cellHeight))])) },
      thumbnail_size: thumbSize,
    };
  }

  // Phase 3 §5.1: calendarSync（date 型のみ）
  if (type === 'date') {
    let cs = null;
    try { cs = _ptIsAutoDateSource(config.source) ? null : _collectCalendarSyncConfig(scope); }
    catch { return; /* バリデーションエラーは既に showStatus 済み */ }
    if (cs) config.calendarSync = cs;
  }

  // Phase 3 §12.1: autoFillOnCreate（全型共通。既存の autoFillOnStatus とは独立して共存）
  const autoCreateRaw = _ptIsReadOnlySource(scope) ? '' : (_ptGet('pt-auto-fill-on-create', scope)?.value?.trim() || '');
  if (autoCreateRaw) config.autoFillOnCreate = autoCreateRaw;
  // 以前の autoFillOnStatus は別UI（gb-db-props.js 793行あたり）で編集されるため、存在すれば保持する
  if (prev.autoFillOnStatus && !('autoFillOnStatus' in config)) {
    config.autoFillOnStatus = prev.autoFillOnStatus;
  }
  // writeStatus もプロパティレベルで保持（autoFillOnCreate/calendarSync 共通）
  if (prev.writeStatus && !('writeStatus' in config)) {
    config.writeStatus = prev.writeStatus;
  }
  // 列のユーザー設定アイコン（列一覧・エントリレイアウトのキャプション表示）は型と独立の設定なので、
  // 型設定の保存で消えないよう保持する
  if (prev.icon && !('icon' in config)) {
    config.icon = prev.icon;
  }
  // タグ・リレーション・ロールアップ列のチップ書式（列設定の「表示」）
  if (type === 'common-tags') config.tagOrder = [...(scope._dbTagOrderBuffer || prev.tagOrder || [])];
  if (['relation', 'multi-relation', 'common-tags', 'rollup'].includes(type) && typeof collectDbColumnChipStyle === 'function') {
    const chipStyle = collectDbColumnChipStyle(scope, prev.chipStyle);
    if (Object.keys(chipStyle).length) config.chipStyle = chipStyle;
  }
  // M-026: 参照先シートの番号（relationDbId）。同じ参照先なら前の番号を残し、参照先を変えたら
  // 前の番号を外して新しい参照先の番号を引く（分からなければ付けない）。
  if ((type === 'relation' || type === 'multi-relation') && typeof _dbRelationTargetIdForChangedConfig === 'function') {
    try { await _dbRelationTargetIdForChangedConfig(dbPath, prev, config); } catch { delete config.relationDbId; }
  }

  if ((type === 'relation' || type === 'multi-relation') && config.bidirectional && typeof _ensureBidirectionalRelationConfig === 'function') {
    try {
      const ensured = await _ensureBidirectionalRelationConfig(dbPath, propName, config);
      Object.assign(config, ensured?.config || ensured || {});
      if (ensured?.undo) relationConfigRollbackOps.push(ensured.undo);
    } catch (e) {
      await _ptRollbackOperations(relationConfigRollbackOps);
      showStatus('双方向リレーション設定に失敗: ' + (e?.message || e), true);
      return;
    }
  }
  if (typeof _disableBidirectionalRelationConfig === 'function') {
    try {
      const disabled = await _disableBidirectionalRelationConfig(dbPath, propName, prev, config);
      if (disabled?.undo) relationConfigRollbackOps.push(disabled.undo);
    } catch (e) {
      await _ptRollbackOperations(relationConfigRollbackOps);
      showStatus('双方向リレーション解除に失敗: ' + (e?.message || e), true);
      return;
    }
  }

  let optionMigration = null;
  if ((type === 'select' || type === 'multi-select') && globalThis.GbDbSchemaMutation) {
    try {
      const migration = await globalThis.GbDbSchemaMutation.migrateSelectOptions({
        dbPath,
        propName,
        type,
        oldOptions: prev.options || [],
        newOptions: config.options || [],
        pivotData,
        ctx,
      });
      optionMigration = migration;
      config.options = migration.options;
      const previousColors = { ...(config.optionColors || {}) };
      const optionColors = {};
      const renamedFrom = Object.fromEntries(
        Object.entries(migration.renamed || {}).map(([oldValue, newValue]) => [newValue, oldValue])
      );
      config.options.forEach((value) => {
        const color = previousColors[value] || previousColors[renamedFrom[value]];
        if (color) optionColors[value] = color;
      });
      if (Object.keys(optionColors).length) config.optionColors = optionColors;
      else delete config.optionColors;
      const previousStyles = { ...(config.optionStyles || {}) };
      const optionStyles = {};
      config.options.forEach((value) => {
        const style = previousStyles[value] || previousStyles[renamedFrom[value]];
        if (style) optionStyles[value] = style;
      });
      if (Object.keys(optionStyles).length) config.optionStyles = optionStyles;
      else delete config.optionStyles;
      const previousIds = { ...(prev.option_ids || {}) };
      const optionIds = {};
      Object.entries(migration.renamed || {}).forEach(([oldValue, newValue]) => {
        if (previousIds[oldValue]) optionIds[newValue] = previousIds[oldValue];
      });
      config.options.forEach(value => {
        optionIds[value] = optionIds[value] || previousIds[value] || globalThis.GbDbSchemaMutation.newId('option');
      });
      config.option_ids = optionIds;
      if (migration.preserved.length && typeof showStatus === 'function') {
        showStatus('使用中の候補は削除せず維持しました: ' + migration.preserved.join('、'));
      }
    } catch (e) {
      await _ptRollbackOperations(relationConfigRollbackOps);
      showStatus('候補値の移行に失敗: ' + (e?.message || e), true);
      return null;
    }
  }

  // 列メモ・AI自動生成は専用欄で保存する。入力の待ち時間中に保存された最新値も消さないよう、
  // 保存直前の値から引き継ぐ。
  if (typeof _ptPreserveIndependentColumnFields === 'function') {
    _ptPreserveIndependentColumnFields(config, (typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx)?.[propName] : null) || prev);
  }
  // リレーション⇔文字などの変更では、識別番号と名前を置き換える（保存の成功後に書き込む）。
  let typeValuePlan = { writes: [] };
  if (typeof _ptPlanTypeChangeValues === 'function') {
    try {
      typeValuePlan = await _ptPlanTypeChangeValues(dbPath, propName, prev, config, ctx);
    } catch (e) {
      try { await optionMigration?.rollback?.(); } catch {}
      await _ptRollbackOperations(relationConfigRollbackOps);
      showStatus('列の値の変換を準備できませんでした: ' + (e?.message || e), true);
      return null;
    }
  }
  // Undo/Redo 用に変更前の型設定を控える（setPropertyType が書き換える前に取る）
  const beforeCfg = JSON.parse(JSON.stringify(prev));
  // 分割ペインの初回表示直後は state のグローバル参照がまだ対象ペインへ追従していない場合がある。
  // 対象 ctx を明示して同じメタデータを更新し、初回の型設定から即座に表へ反映する。
  let savePromise;
  try {
    savePromise = Promise.resolve(setPropertyType(dbPath, propName, config, ctx));
  } catch (e) {
    try { await optionMigration?.rollback?.(); } catch (rollbackError) {
      console.error('列設定保存開始失敗後の候補値復旧に失敗:', rollbackError, e);
    }
    await _ptRollbackOperations(relationConfigRollbackOps);
    showStatus('列設定の保存に失敗: ' + (e?.message || e), true);
    return null;
  }
  // 手元の列設定は setPropertyType が即座に更新済み。保存（大きいシートやDropboxでは数秒）の
  // 完了を待たずに表を描き直し、リレーションの参照先も並行して読み込む。以前は保存完了→
  // 描画→参照先の読込→描画の直列で、設定が反映されるまで失敗したように見えていた。
  // 保存に失敗した場合は下の処理で元の設定へ戻して描き直す。
  const _relTypes = ['relation', 'multi-relation', 'multi-source-relation'];
  const _relTargetMayHaveChanged = _relTypes.includes(type)
    && (prev.type !== type
      || (config.relationDb || '') !== (prev.relationDb || '')
      || type === 'multi-source-relation');
  const _renderNow = () => {
    if (typeof _renderCurrentDbView === 'function') return _renderCurrentDbView(ctx, dbPath);
    if (options.render !== false) return renderPivot(ctx);
    return null;
  };
  let earlyRenderFailed = false;
  try {
    // 入力欄から表をクリックした時は、フォーカス移動の自動保存がここへ来る。押している間に
    // 表を作り直すとクリックが消える（新規トピック行のクリックが効かなかった）ため、離した後に描く。
    await _ptAfterPointerRelease();
    await Promise.resolve(_renderNow());
  } catch (error) {
    console.warn('列設定の即時反映に失敗:', error);
    earlyRenderFailed = true;
  }
  const relationPreload = (_relTargetMayHaveChanged && typeof _preloadRelationMapsForDb === 'function')
    ? Promise.resolve()
      .then(() => _preloadRelationMapsForDb(dbPath, pivotData, ctx))
      .then(() => ({ ok: true }), error => ({ ok: false, error }))
    : null;
  let typeValueMigration = null;
  try {
    const saved = await savePromise;
    if (saved === false) throw new Error('保護されている列のため変更できません');
    if (typeof _ptApplyTypeChangeValuePlan === 'function') typeValueMigration = await _ptApplyTypeChangeValuePlan(typeValuePlan);
    _ptSetState(scope, config, _propertySettingsExistingValues(propName, pivotData), propName, dbPath, pivotData, ctx);
  } catch (e) {
    try { await typeValueMigration?.rollback?.(); } catch (rollbackError) {
      console.error('列タイプ変更の値の復元に失敗:', rollbackError);
    }
    try { await optionMigration?.rollback?.(); } catch (rollbackError) {
      console.error('候補値のロールバックに失敗:', rollbackError);
    }
    await _ptRollbackOperations(relationConfigRollbackOps);
    const currentTypes = getPropertyTypes(dbPath, ctx) || {};
    if (Object.keys(beforeCfg).length) currentTypes[propName] = JSON.parse(JSON.stringify(beforeCfg));
    else delete currentTypes[propName];
    const localCfg = getDbViewConfig(dbPath);
    if (!localCfg.propertyTypes) localCfg.propertyTypes = {};
    if (Object.keys(beforeCfg).length) localCfg.propertyTypes[propName] = JSON.parse(JSON.stringify(beforeCfg));
    else delete localCfg.propertyTypes[propName];
    saveDbViewConfig(dbPath, localCfg, { skipBackend: true, skipHistory: true, ctx });
    const metadata = typeof _ptMetadataForDbPath === 'function' ? _ptMetadataForDbPath(dbPath, ctx) : null;
    if (metadata) metadata.property_types = currentTypes;
    try {
      if (typeof _renderCurrentDbView === 'function') await Promise.resolve(_renderCurrentDbView(ctx, dbPath));
    } catch (renderError) {
      console.warn('列設定保存失敗後の表示復元に失敗:', renderError);
    }
    if (globalThis.GbDbEntryIdentity && ctx) {
      try { await globalThis.GbDbEntryIdentity.reload(ctx, dbPath); } catch (reloadError) {
        console.error('列設定保存失敗後の再読み込みに失敗:', reloadError, e);
      }
    }
    showStatus('列設定の保存に失敗: ' + (e?.message || e), true);
    return null;
  }
  if (prev.type === 'image' && type !== 'image') {
    Promise.resolve(savePromise).then(() => apiPost('/media/rebuild-refs', {})).catch(() => {});
  }
  const overlay = scope.closest?.('.modal-overlay');
  if (overlay && !scope._ptModalApi) overlay.remove();
  // 数式キャッシュをクリア
  if (type === 'formula') {
    for (const k in _formulaCache) delete _formulaCache[k];
  }
  let refreshWarning = false;
  // 即時反映に失敗した時だけ、保存後にもう一度描き直す（成功していれば同じ内容の描き直しになる）。
  if (earlyRenderFailed) {
    try { await Promise.resolve(_renderNow()); } catch (error) {
      console.warn('列設定保存後の表示更新に失敗:', error);
      refreshWarning = true;
    }
  }
  // リレーションの参照先シートを変えた（または型をリレーションにした）直後は、新しい
  // 参照先の名前解決マップがまだ無く生ID（ent_xxx）が表示される。保存と並行して取得した
  // マップが揃ったら描き直し、再読み込みを押さなくても名前で表示されるようにする。
  if (relationPreload) {
    const loaded = await relationPreload;
    if (loaded.ok) {
      try { _renderNow(); } catch (error) {
        console.warn('列設定保存後の表示更新に失敗:', error);
        refreshWarning = true;
      }
    } else {
      console.warn('列設定保存後の参照先読み込みに失敗:', loaded.error);
      refreshWarning = true;
    }
  }
  // 保存が確定してから履歴へ積む（型が実際に変わった時のみ。ヘルパー側でゲート）
  try {
    await _ptReloadOtherDbContexts(dbPath, ctx);
    _ptPushTypeChangeHistory(dbPath, propName, beforeCfg, config, ctx, typeValueMigration, options.historyReservation || null);
  } catch (error) {
    console.warn('列設定保存後の履歴または別画面更新に失敗:', error);
    refreshWarning = true;
  }
  if (refreshWarning) showStatus('列設定は保存しましたが、表示を更新できませんでした', true);
  return config;
}

// 数式を先頭のトピックで計算する（数式の列設定の結果表示）。
function _ptEvaluateFormulaForEditor(scope, src) {
  const { dbPath, pivotData } = _ptState(scope);
  const data = pivotData || state.pivotData;
  if (!data || !data.entities) return { message: 'データがありません' };
  const firstEntity = Object.keys(data.entities)[0];
  if (!firstEntity) return { message: 'トピックがありません' };
  const entityData = data.entities[firstEntity];
  const entityLabel = (typeof _dbEntityDisplayName === 'function' ? _dbEntityDisplayName(firstEntity, entityData) : '') || firstEntity;
  let result;
  try {
    result = formulaEvalForEntity(src, entityData, { propTypes: getPropertyTypes(dbPath), dbPath });
  } catch (e) {
    result = { error: e?.message || String(e) };
  }
  return { ...result, entityLabel };
}

// 結果は入力に合わせて自動で計算する。この関数は今すぐ計算し直す入口として残す。
function testFormula(root) {
  const scope = _ptResolveRoot(root);
  const textarea = _ptGet('pt-formula-src', scope);
  if (!textarea) return;
  if (typeof _ptBindFormulaEditor === 'function') _ptBindFormulaEditor(scope);
  textarea.__meldexFormulaEditor?.evaluateNow?.();
}

function _ptFormulaProps(root) {
  const stateInfo = _ptState(root);
  const props = stateInfo.pivotData?.properties || state.pivotData?.properties || [];
  if (!Array.isArray(props)) return [];
  const dbPath = stateInfo.dbPath || state.currentDbPath || '';
  return typeof filterDeletedDbProperties === 'function' ? filterDeletedDbProperties(dbPath, props) : props;
}

// 入力欄のカーソル位置へ文字を入れる（AI自動生成の指示文でも使う）。
function _ptInsertFormulaText(textarea, text) {
  if (!textarea) return;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  const nextPos = start + text.length;
  textarea.focus();
  textarea.setSelectionRange(nextPos, nextPos);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

// 数式の列設定（gb-db-formula-editor.js）。入力欄は1行の全幅、列と関数は検索できる一覧から選ぶ。
function _ptBuildFormulaOptionsHtml(current, root) {
  return MeldexFormulaEditor.html(current);
}

function _ptBindFormulaEditor(root) {
  const scope = _ptResolveRoot(root);
  const textarea = _ptGet('pt-formula-src', scope);
  if (!textarea || textarea.__meldexFormulaEditor) return;
  const host = textarea.closest('.pt-formula-editor') || scope;
  textarea.__meldexFormulaEditor = MeldexFormulaEditor.bind(host, {
    getProps: () => _ptFormulaProps(scope),
    evaluate: (src) => _ptEvaluateFormulaForEditor(scope, src),
  });
}

function showDbPropertySettingsForColumn(dbPath, propName, opts) {
  if (!dbPath) return;
  const shouldSwitch = !opts || opts.switchTab !== false;
  const ctx = _ptContextForDbPath(dbPath, opts?.ctx);
  if (shouldSwitch && opts?.openPanel !== false && typeof _openDetailRightPanel === 'function'
      && _openDetailRightPanel(opts?.source || ctx?.paneId) === false) return;
  const selected = typeof _getSelectedColumns === 'function' ? _getSelectedColumns(dbPath) : [];
  const effectiveProp = propName || (selected.length === 1 ? selected[0] : '');
  if (typeof state !== 'undefined') state.selectedColumn = effectiveProp ? { dbPath, propName: effectiveProp } : { dbPath, propName: '' };

  const detailEl = typeof _resolveDetailEl === 'function' ? _resolveDetailEl() : document.getElementById('rp-detail');
  if (!detailEl) return;
  if (typeof _ensureDetailTabShell === 'function') _ensureDetailTabShell(detailEl);
  if (typeof showDbTabs === 'function') showDbTabs(true);
  const container = detailEl.querySelector('#detail-tab-db-property-settings');
  if (!container) return;

  if (shouldSwitch && typeof switchDetailTab === 'function') switchDetailTab('db-property-settings');
  renderDbPropertySettingsPanel(dbPath, effectiveProp, container, ctx);
}

// 列名の変更を、開いているオプションパネルの列設定タブと列管理へすぐ映す（2026-11-21 ユーザー報告:
// 列見出しで列名を変えても、列設定タブは旧名のまま、別の操作で描き直されるまで追従しなかった）。
//   'preview'  入力を確定した時点（保存前・列定義はまだ旧名）。列名欄の文字だけを新しい名前にする
//   'applied'  手元の列定義を新しい名前へ付け替えた後。選択中の列も付け替え、新しい名前で描き直す
//   'reverted' 保存に失敗・中止して元へ戻した時（fromName=新しい名前, toName=元の名前）。元の名前で描き直す
// 列設定タブの中で入力中の時は描き直さない（列設定タブ自身の列名変更はタブ側で描き直す）。
function _ptSyncColumnRenameToPanels(dbPath, fromName, toName, phase) {
  if (!dbPath || !fromName || !toName || fromName === toName) return;
  const norm = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const sameDb = value => norm(value) === norm(dbPath);
  if (phase !== 'preview') {
    if (typeof state !== 'undefined' && state.selectedColumn && sameDb(state.selectedColumn.dbPath)
        && state.selectedColumn.propName === fromName) {
      state.selectedColumn = { dbPath: state.selectedColumn.dbPath, propName: toName };
    }
    if (typeof _getSelectedColumns === 'function' && typeof _setSelectedColumns === 'function') {
      const selected = _getSelectedColumns(dbPath) || [];
      if (selected.includes(fromName)) _setSelectedColumns(dbPath, selected.map(name => (name === fromName ? toName : name)), toName);
    }
  }
  document.querySelectorAll('#detail-tab-db-property-settings').forEach(container => {
    const root = container.querySelector('[data-pt-root]');
    if (!root || !sameDb(root._ptDbPath)) return;
    const shows = root._ptPropName === fromName || (phase === 'reverted' && root._ptPreviewName === fromName);
    if (!shows || container.contains(document.activeElement)) return;
    if (phase === 'preview') {
      const nameInput = root.querySelector('#pt-prop-name');
      if (nameInput) nameInput.value = toName;
      root._ptPreviewName = toName;
      return;
    }
    try { renderDbPropertySettingsPanel(dbPath, toName, container, root._ptCtx || null); } catch (error) {
      console.warn('[Meldex] 列設定タブを列名の変更に合わせて描き直せませんでした', error);
    }
  });
  if (phase !== 'preview') {
    try { window.MeldexColumnManager?.refresh?.(); } catch (_) { /* 列管理が開いていない */ }
  }
}

function renderDbPropertySettingsPanel(dbPath, propName, container, ctxOverride) {
  const target = container || document.getElementById('detail-tab-db-property-settings');
  if (!target) return;
  // 列を選んでいない時は、表示中のビューの基準列（カンバンのグループ化列など）の設定を出す。
  // 明示的に列を選んだ時はその列を優先し、ビュー由来の表示は解除する。
  if (propName) {
    target._ptViewFallback = null;
    // 明示的に選んだ列は、そのビューにいる間だけ優先する。ビューを切り替えたら新しいビューの
    // 基準列（カンバンならグループ化の列）へ切り替えるため、選んだ時点のビューを覚える。
    target._ptExplicitView = typeof _ptActiveViewKey === 'function'
      ? { dbPath, key: _ptActiveViewKey(dbPath, _ptContextForDbPath(dbPath, ctxOverride)) } : null;
  } else if (typeof _ptViewFallbackForPanel === 'function') {
    target._ptExplicitView = null;
    propName = _ptViewFallbackForPanel(target, dbPath, _ptContextForDbPath(dbPath, ctxOverride));
  }
  if (!propName) {
    target.innerHTML = `<div class="gb-empty-placeholder" style="padding:16px;">列を選択してください</div>`;
    return;
  }
  const ctx = _ptContextForDbPath(dbPath, ctxOverride);
  const pivotData = ctx?.pivotData || _ptPivotDataForDbPath(dbPath);
  if (propName === '__entity__') {
    const entityColumnLabel = typeof _dbEntityColumnDisplayLabel === 'function'
      ? _dbEntityColumnDisplayLabel(dbPath, { ctx })
      : 'トピック名';
    const pinnedRange = typeof _dbPinnedRangeForMenu === 'function'
      ? _dbPinnedRangeForMenu(ctx, dbPath)
      : null;
    const pinned = pinnedRange
      ? pinnedRange.entityColumnPinned
      : (typeof getEntityColumnPinned === 'function'
        ? getEntityColumnPinned(dbPath, { ctx })
        : getDbViewConfig(dbPath).entityColumnPinned !== false);
    // 制作管理シートのエントリ名列は固定名（変更不可）
    const labelLocked = typeof isProductionManagementSheetPath === 'function'
      && isProductionManagementSheetPath(dbPath);
    let nameTemplate = getDbViewConfig(dbPath).entryNameTemplate || '';
    const propHints = (pivotData?.properties || []).map(p => `{${p}}`).join(', ');
    target.innerHTML = `<div class="db-prop-settings" data-db-property-settings-root>
      <div class="gb-section-head">${esc(entityColumnLabel)}列</div>
      ${typeof _ptColumnMemoFieldHtml === 'function' ? _ptColumnMemoFieldHtml(dbPath, '__entity__', ctx) : ''}
      <div class="field"><label for="entity-column-name-display">列名</label><input id="entity-column-name-display" type="text" value="${esc(entityColumnLabel)}"${labelLocked ? ' disabled' : ''} aria-label="列名"${labelLocked ? '' : ' placeholder="トピック名"'}></div>
      ${labelLocked ? '<div class="gb-info-box">制作管理に必要な列のため、列名は変更できません。</div>' : ''}
      ${labelLocked ? '' : `<div class="field">
        <label for="entity-column-name-template">トピック名生成 ${fieldHelp(`列名を {列名} の形で囲むと、採用値で自動置換されます。空の場合はトピック名の自動生成を行いません。使用可能: ${propHints || '(列なし)'}`, { e2eId: 'db-entry-name-template-help' })}</label>
        <input id="entity-column-name-template" class="gb-input" type="text" value="${esc(nameTemplate)}" placeholder="例: {キャラ}_{年齢}" data-e2e-id="entity-column-name-template">
        <div class="pt-autosave-status" aria-live="polite" data-e2e-id="entity-column-name-template-status"></div>
      </div>`}
      <div class="field"><label class="pt-check-label">
        <input id="entity-column-pinned" type="checkbox" ${pinned ? 'checked' : ''}>
        列を固定
      </label></div>
    </div>`;
    if (!labelLocked) {
      const labelInput = target.querySelector('#entity-column-name-display');
      let skipCommit = false;
      const commitLabel = () => {
        if (skipCommit) { skipCommit = false; return; }
        if (typeof setEntityColumnLabel !== 'function' || !labelInput) return;
        // 表示中のラベルと同じなら保存しない（開いて閉じただけで履歴を汚さない）
        if (labelInput.value.trim() === entityColumnLabel) return;
        setEntityColumnLabel(dbPath, labelInput.value, { ctx });
        if (typeof renderPivot === 'function') renderPivot(ctx);
      };
      labelInput?.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); labelInput.blur(); }
        else if (e.key === 'Escape') { e.preventDefault(); skipCommit = true; labelInput.value = entityColumnLabel; labelInput.blur(); }
      });
      if (labelInput && typeof attachInlineBlurCommit === 'function') attachInlineBlurCommit(labelInput, commitLabel);
      else labelInput?.addEventListener('blur', commitLabel);
      const entitySettingsRoot = target.querySelector('[data-db-property-settings-root]');
      entitySettingsRoot._ptDbPath = dbPath;
      const templateInput = target.querySelector('#entity-column-name-template');
      const templateStatus = target.querySelector('[data-e2e-id="entity-column-name-template-status"]');
      let templateSave = null;
      const commitTemplate = () => {
        if (templateSave) return templateSave;
        const nextTemplate = templateInput.value.trim();
        if (nextTemplate === nameTemplate) return Promise.resolve(true);
        templateInput.disabled = true;
        templateStatus.textContent = '保存中...';
        templateSave = (async () => {
          try {
            const config = _cloneDbViewObject(getDbViewConfig(dbPath));
            config.entryNameTemplate = nextTemplate;
            const saved = await saveDbViewConfigImmediate(dbPath, config, {
              ctx, historyLabel: 'シート設定: トピック名生成',
            });
            if (!saved) throw new Error('表示設定の保存に失敗しました');
            nameTemplate = nextTemplate;
            templateInput.value = nextTemplate;
            templateStatus.textContent = '保存しました';
            return true;
          } catch (error) {
            templateStatus.textContent = '保存できませんでした。Enterで再保存できます';
            showStatus('トピック名生成の設定を保存できませんでした: ' + (error?.message || error), true);
            return false;
          } finally {
            templateInput.disabled = false;
          }
        })().finally(() => { templateSave = null; });
        return templateSave;
      };
      entitySettingsRoot._ptFlushAutosave = async () => {
        if (!await commitTemplate()) throw new Error('トピック名生成の設定を保存できませんでした');
      };
      templateInput.addEventListener('keydown', event => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter') { event.preventDefault(); templateInput.blur(); }
        else if (event.key === 'Escape') {
          event.preventDefault(); templateInput.value = nameTemplate; templateStatus.textContent = ''; templateInput.blur();
        }
      });
      templateInput.addEventListener('blur', commitTemplate);
    }
    target.querySelector('#entity-column-pinned')?.addEventListener('change', function() {
      if (pinnedRange && typeof setPinnedColumnRange === 'function') {
        setPinnedColumnRange(dbPath, pinnedRange.renderedCols, '__entity__', !!this.checked, {
          ctx,
          detail: entityColumnLabel,
        });
      } else if (typeof setEntityColumnPinned === 'function') {
        setEntityColumnPinned(dbPath, !!this.checked, { ctx });
      } else {
        const c = getDbViewConfig(dbPath);
        c.entityColumnPinned = !!this.checked;
        saveDbViewConfig(dbPath, c, {
          historyLabel: `シート表示: ${entityColumnLabel}列固定`,
          historyDetail: this.checked ? '固定' : '解除',
        });
      }
      if (typeof renderPivot === 'function') renderPivot(ctx);
    });
    const entityRoot = target.querySelector('[data-db-property-settings-root]');
    if (entityRoot) entityRoot._ptDbPath = dbPath;
    if (typeof _ptBindColumnMemoField === 'function') _ptBindColumnMemoField(entityRoot, dbPath, '__entity__', ctx);
    if (typeof _ptDecorateViewFallback === 'function') _ptDecorateViewFallback(target, dbPath, ctx);
    return;
  }
  const types = getPropertyTypes(dbPath, ctx);
  if (typeof isProductionManagementSheetPath === 'function' && isProductionManagementSheetPath(dbPath)) {
    const current = types[propName] || { type: 'text' };
    const typeLabel = typeof getPropertyTypeMenuItems === 'function'
      ? (getPropertyTypeMenuItems().find(item => item.type === current.type)?.label || current.type || 'テキスト')
      : (current.type || 'テキスト');
    target.innerHTML = `<div class="db-prop-settings" data-db-property-settings-root>
      <div class="gb-section-head">${esc(propName)}列</div>
      <div class="field"><label>列名</label><input type="text" value="${esc(propName)}" disabled aria-label="列名"></div>
      <div class="field"><label>列タイプ</label><input type="text" value="${esc(typeLabel)}" disabled aria-label="列タイプ"></div>
      <div class="gb-info-box">制作管理に必要な列のため変更できません ${fieldHelp('列名と列タイプは変更できませんが、並べ替え・ソート・非表示・列幅の調整は利用できます')}</div>
    </div>`;
    return;
  }
  const colOrder = typeof getColOrder === 'function' ? getColOrder(dbPath, { ctx }) : null;
  const availableProps = [
    ...new Set([
      ...(pivotData?.properties || []),
      ...(Array.isArray(colOrder) ? colOrder : []),
      ...Object.keys(types || {}),
    ]),
  ];
  const visibleAvailableProps = typeof filterDeletedDbProperties === 'function'
    ? filterDeletedDbProperties(dbPath, availableProps)
    : availableProps;
  if (visibleAvailableProps.length && !visibleAvailableProps.includes(propName)) {
    target.innerHTML = `<div class="gb-empty-placeholder" style="padding:16px;">列を選択してください</div>`;
    return;
  }

  const current = types[propName] || { type: 'text' };
  const scopeId = 'tab-' + Math.random().toString(36).slice(2, 8);
  target.innerHTML = `<div class="db-prop-settings" data-pt-root>
    <div class="gb-section-head">列設定</div>
    ${typeof _ptColumnMemoFieldHtml === 'function' ? _ptColumnMemoFieldHtml(dbPath, propName, ctx) : ''}
    <div class="field"><label>列名</label>
      <input id="pt-prop-name" type="text" value="${esc(propName)}" placeholder="列名">
    </div>
    <div class="field"><label>型</label>
      <select id="pt-type" data-onchange="onPropertyTypeChange(this.closest('[data-pt-root]'))">
        ${renderPropertyTypeOptions(current.type)}
      </select>
    </div>
    ${_renderPropertyMultiplicityControls(current.type, scopeId)}
    <div class="field"><label>アイコン ${typeof fieldHelp === 'function' ? fieldHelp('列名の先頭に表示するアイコンです。列一覧とトピックレイアウトのキャプションに使われます。未設定のときは列タイプのアイコンが表示されます') : ''}</label>
      <button type="button" id="pt-icon-btn" class="gb-btn gb-btn-sm pt-icon-btn" data-e2e-id="pt-icon-btn" aria-haspopup="dialog"></button>
    </div>
    <div id="pt-options"></div>
    <div class="pt-autosave-status" aria-live="polite"></div>
  </div>`;
  const root = target.querySelector('[data-pt-root]');
  _ptSetState(root, current, _propertySettingsExistingValues(propName, pivotData), propName, dbPath, pivotData, ctx);
  onPropertyTypeChange(root);
  _bindDbPropertySettingsAutosave(root, propName);
  if (typeof enhancePropertyTypeSelect === 'function') enhancePropertyTypeSelect(root);
  _bindDbPropertyIconField(root, dbPath, propName, ctx);
  // 列メモ（一番上）とAI自動生成は専用の保存。列設定全体の自動保存とは別に保存する。
  if (typeof _ptBindColumnMemoField === 'function') _ptBindColumnMemoField(root, dbPath, propName, ctx);
  if (typeof _ptRenderAiAutofillSection === 'function') _ptRenderAiAutofillSection(root, dbPath, propName, ctx);
  if (typeof _ptDecorateViewFallback === 'function') _ptDecorateViewFallback(target, dbPath, ctx);
}

/* 列ごとのユーザー設定アイコン（property_types[prop].icon、GBIconAssets の spec 文字列）。
   列一覧・エントリレイアウトの field セルのキャプションで、列タイプの既定アイコンより優先される。 */
function _bindDbPropertyIconField(root, dbPath, propName, ctx) {
  ctx = (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null) || ctx;
  const btn = root?.querySelector?.('#pt-icon-btn');
  if (!btn) return;
  // UI部品検査（gb-e2e-coverage.js）の安定ID要件: ヘルプアイコンにも data-e2e-id を付ける
  const iconHelp = btn.closest('.field')?.querySelector('.gb-field-help');
  if (iconHelp) iconHelp.dataset.e2eId = 'pt-icon-help';
  const currentSpec = () => {
    const types = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : null;
    return types?.[propName]?.icon || '';
  };
  const renderBtn = () => {
    const spec = currentSpec();
    btn.innerHTML = '';
    const preview = document.createElement('span');
    preview.className = 'pt-icon-btn-preview';
    preview.setAttribute('aria-hidden', 'true');
    if (spec && typeof GBIconAssets !== 'undefined' && GBIconAssets?.render) {
      preview.innerHTML = GBIconAssets.render(spec, 16);
    } else if (typeof lucide === 'function' && typeof getPropertyTypeIcon === 'function') {
      const types = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : null;
      preview.innerHTML = lucide(getPropertyTypeIcon(types?.[propName]?.type), 14);
    }
    const label = document.createElement('span');
    label.textContent = spec ? 'アイコンを変更' : 'アイコンを選択';
    btn.appendChild(preview);
    btn.appendChild(label);
  };
  const saveIcon = (spec) => {
    if (typeof setPropertyType !== 'function' || typeof getPropertyTypes !== 'function') return;
    const types = getPropertyTypes(dbPath, ctx) || {};
    const next = { ...(types[propName] || { type: 'text' }) };
    // 取り消し・やり直し用に、変える前の列設定を控える（ほかの列設定と同じ「列設定変更」の履歴へ入れる）。
    const before = JSON.parse(JSON.stringify(types[propName] || { type: 'text' }));
    if (spec) next.icon = String(spec);
    else delete next.icon;
    // setPropertyType は保護列で同期的に false を返し、バックエンド保存失敗時は reject する。
    // どちらも握りつぶさず、成功時だけ成功メッセージを出す。
    Promise.resolve().then(() => setPropertyType(dbPath, propName, next, ctx))
      .then((ok) => {
        if (ok === false) {
          if (typeof showStatus === 'function') showStatus('この列のアイコンは変更できません', true);
          return;
        }
        // 保存できた時だけ履歴へ入れる（列のアイコンの変更は Ctrl+Z で戻せなかった。2026-12-25）。
        if (typeof _ptPushTypeChangeHistory === 'function') _ptPushTypeChangeHistory(dbPath, propName, before, next, ctx);
        const renderCtx = typeof _ptContextForDbPath === 'function' ? _ptContextForDbPath(dbPath, ctx) : ctx;
        if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(renderCtx, dbPath);
        if (typeof showStatus === 'function') {
          showStatus(spec ? '列のアイコンを設定しました' : '列のアイコンを既定へ戻しました');
        }
        renderBtn();
      })
      .catch((error) => {
        if (typeof showStatus === 'function') {
          showStatus('列のアイコンを保存できませんでした: ' + (error?.message || error), true);
        }
        renderBtn();
      });
  };
  renderBtn();
  btn.addEventListener('click', () => {
    if (typeof GBIconAssets === 'undefined' || !GBIconAssets?.openPicker) return;
    GBIconAssets.openPicker({
      anchorEl: btn,
      title: '列のアイコン',
      current: currentSpec(),
      allowReset: true,
      resetLabel: '列タイプの既定に戻す',
      onSelect: (spec) => saveIcon(spec || ''),
      onReset: () => saveIcon(''),
    });
  });
}

// #pt-type のネイティブ<select>を、列タイプアイコン付きのカスタムドロップダウンで見た目上置き換える。
// ネイティブselectは非表示で残し（値の読み取り・changeイベント互換を保つ）、選択時に
// select.value を更新して change を発火する。列設定モーダル/パネル両方から呼ばれる。
function enhancePropertyTypeSelect(root) {
  const select = root?.querySelector?.('#pt-type');
  if (!select || select.dataset.ptTypeEnhanced) return;
  select.dataset.ptTypeEnhanced = '1';
  select.style.display = 'none';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pt-type-select-btn';
  btn.dataset.e2eId = 'pt-type-select-btn';
  const syncBtn = () => {
    const t = select.value || 'text';
    const iconName = typeof getPropertyTypeIcon === 'function' ? getPropertyTypeIcon(t) : 'alignLeft';
    const label = typeof getPropertyTypeLabel === 'function' ? getPropertyTypeLabel(t) : t;
    btn.innerHTML = '';
    if (typeof lucide === 'function') {
      const ic = document.createElement('span');
      ic.className = 'pt-type-select-icon';
      ic.innerHTML = lucide(iconName, 14);
      btn.appendChild(ic);
    }
    const lb = document.createElement('span');
    lb.className = 'pt-type-select-label';
    lb.textContent = label;
    btn.appendChild(lb);
    if (typeof lucide === 'function') {
      const caret = document.createElement('span');
      caret.className = 'pt-type-select-caret';
      caret.innerHTML = lucide('chevronDown', 14);
      btn.appendChild(caret);
    }
  };
  syncBtn();
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    _openPropertyTypeMenu(btn, select.value, (newType) => {
      if (newType && newType !== select.value) {
        select.value = newType;
        syncBtn();
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (btn.isConnected) btn.focus(); // 選択後はトリガーへフォーカスを戻す
    });
  });
  select.insertAdjacentElement('afterend', btn);
  select.addEventListener('change', syncBtn);
}

// 列タイプ選択メニュー（アイコン付き）。getPropertyTypeMenuItems() の各項目を .gb-context-menu で表示する。
function _openPropertyTypeMenu(anchor, currentType, onPick) {
  document.querySelectorAll('.pt-type-menu').forEach(m => m.remove());
  const menu = document.createElement('div');
  menu.className = 'gb-context-menu pt-type-menu';
  menu.dataset.e2eId = 'pt-type-menu';
  let closer = null;
  const closeMenu = () => {
    if (menu.parentNode) menu.remove();
    if (closer) { document.removeEventListener('pointerdown', closer, true); closer = null; }
  };
  const items = typeof getPropertyTypeMenuItems === 'function' ? getPropertyTypeMenuItems() : [];
  const curBase = typeof getPropertyTypeUiBaseType === 'function' ? getPropertyTypeUiBaseType(currentType) : currentType;
  items.forEach(ti => {
    const item = document.createElement('div');
    item.className = 'gb-context-menu-item pt-type-menu-item' + (ti.type === curBase ? ' active' : '');
    item.dataset.type = ti.type;
    if (typeof lucide === 'function') {
      const ic = document.createElement('span');
      ic.className = 'pt-type-menu-icon';
      ic.innerHTML = lucide(ti.icon, 14);
      item.appendChild(ic);
    }
    const lb = document.createElement('span');
    lb.textContent = ti.label;
    item.appendChild(lb);
    item.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); onPick(ti.type); });
    menu.appendChild(item);
  });
  document.body.appendChild(menu);
  menu.style.position = 'fixed';
  menu.style.zIndex = '10050';
  if (typeof positionPopup === 'function') {
    positionPopup(menu, anchor.getBoundingClientRect());
  } else {
    const r = anchor.getBoundingClientRect();
    menu.style.left = r.left + 'px';
    menu.style.top = (r.bottom + 2) + 'px';
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
  }
  closer = (e) => { if (!menu.contains(e.target)) closeMenu(); };
  setTimeout(() => document.addEventListener('pointerdown', closer, true), 0);
}

function _ptSplitSelectOptionsFromTextarea(scope) {
  const textarea = _ptGet('pt-select-options', scope);
  if (!textarea) return null;
  return textarea.value.split('\n').map(s => s.trim()).filter(Boolean);
}

function _ptApplyFastLocalSettings(root) {
  const scope = _ptResolveRoot(root);
  const type = _ptReadUiType(scope);
  if (type !== 'select' && type !== 'multi-select') return false;
  const options = _ptSplitSelectOptionsFromTextarea(scope);
  if (!options) return false;
  const stateInfo = _ptState(scope);
  const dbPath = stateInfo.dbPath || state.currentDbPath || '';
  const propName = scope._ptAutosavePropName || stateInfo.propName;
  if (!dbPath || !propName) return false;

  const prev = stateInfo.current || getPropertyTypes(dbPath)?.[propName] || {};
  const config = { ...prev, type, options };
  if (typeof collectDbOptionColors === 'function') {
    const optionColors = collectDbOptionColors(scope, prev.optionColors, options);
    if (optionColors && Object.keys(optionColors).length) config.optionColors = optionColors;
    else delete config.optionColors;
  }
  if (typeof collectDbOptionStyles === 'function') {
    const optionStyles = collectDbOptionStyles(scope, prev.optionStyles);
    if (optionStyles && Object.keys(optionStyles).length) config.optionStyles = optionStyles;
    else delete config.optionStyles;
  }
  const ctx = stateInfo.ctx || _ptContextForDbPath(dbPath);
  // 入力中はDOMに紐づく一時状態だけを更新する。永続メタデータを先に書き換えると、
  // 保存時に「変更前候補」が失われ、候補値の改名移行と失敗時ロールバックができない。
  _ptSetState(scope, config, stateInfo.existing, propName, dbPath, stateInfo.pivotData, ctx || stateInfo.ctx);
  return true;
}

function _bindDbPropertySettingsAutosave(root, initialPropName) {
  if (!root || root.dataset.ptAutosaveBound) return;
  root.dataset.ptAutosaveBound = '1';
  root._ptAutosavePropName = initialPropName;
  let timer = null;
  let saving = false;
  let queued = false;
  const schedule = (delay = 450) => {
    if ((typeof _historyIsBusy === 'function' && _historyIsBusy())
      || (typeof isLocalStorageSettingsHistorySuppressed === 'function' && isLocalStorageSettingsHistorySuppressed())) {
      return;
    }
    _ptApplyFastLocalSettings(root);
    const status = root.querySelector('.pt-autosave-status');
    if (status && !saving) status.textContent = '保存待ち...';
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  };
  const run = async (force = false) => {
    timer = null;
    // force=true はパネルを閉じる直前の確定保存。root が DOM から外れていても保存する
    // （切り離された入力欄も値は保持されるため、編集内容を取りこぼさない）。
    if (!force && !root.isConnected) return;
    if (!force && document.querySelector('.pt-formula-picker, .pt-formula-picker-body')) {
      timer = setTimeout(run, 350);
      return;
    }
    if (saving) {
      queued = true;
      return;
    }
    saving = true;
    const status = root.querySelector('.pt-autosave-status');
    if (status) status.textContent = '保存中...';
    try {
      const result = await applyDbPropertySettings(root._ptAutosavePropName || initialPropName, root, { auto: true });
      if (result?.propName) root._ptAutosavePropName = result.propName;
      if (status) status.textContent = result ? '保存しました' : '';
    } finally {
      saving = false;
      if (queued) {
        queued = false;
        schedule(250);
      }
    }
  };
  // デバウンス待ちの編集を確定させる。パネルを閉じる/フォーカスが外へ出る直前に呼び、
  // 「選択肢の色・名前などを編集したまま閉じると保存されず消える」取りこぼしを防ぐ。
  const flushPending = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      return run(true);
    }
    // 先行保存中に queued が立った場合も、その後の250ms待ちを残さず最後まで確定する。
    if (saving) {
      return new Promise(resolve => {
        const settle = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
            Promise.resolve(run(true)).then(resolve, resolve);
            return;
          }
          if (saving) {
            setTimeout(settle, 10);
            return;
          }
          resolve();
        };
        settle();
      });
    }
  };
  root._ptFlushAutosave = flushPending;
  root.addEventListener('focusout', (e) => {
    // フォーカスがパネルの外へ移ったら（別の場所をクリック／閉じるなど）確定保存する。
    if ((typeof _historyIsBusy === 'function' && _historyIsBusy())
      || (typeof isLocalStorageSettingsHistorySuppressed === 'function' && isLocalStorageSettingsHistorySuppressed())) return;
    if (root.contains(e.relatedTarget)) return;
    if (e.relatedTarget?.closest?.('.pt-formula-picker, .pt-formula-picker-body, .meldex-input-suggest, .db-picker-popup, .gb-folder-picker-modal, .gb-palette-popup, .db-chip-format-popup')) return;
    flushPending();
  });
  // 列メモ・AI自動生成・ビューの基準列の切替（data-pt-independent）は専用に保存するため、
  // 列設定全体の自動保存を走らせない。
  // 選択肢の編集、追加、複製、削除は writeOptions が一覧の input を送る。
  // 個々の欄の change やボタンの click でも予約すると、拒否した変更を後から再送してしまう。
  const isIndependent = (e) => !!e.target?.closest?.('.pt-select-option-input, .pt-select-option-action, #pt-select-option-add')
    || (typeof _ptIsIndependentFieldEvent === 'function' && _ptIsIndependentFieldEvent(e));
  root.addEventListener('pointerdown', (e) => {
    if (timer && e.target?.closest?.('[data-e2e-id="pt-formula-insert-fn"], [data-e2e-id="pt-formula-insert-prop"]')) {
      clearTimeout(timer);
      timer = setTimeout(run, 800);
    }
  });
  root.addEventListener('input', (e) => {
    if (e.target?.closest?.('.db-picker-popup')) return;
    if (isIndependent(e)) return;
    schedule(e.target?.id === 'pt-formula-src' ? 800 : 450);
  });
  root.addEventListener('change', (e) => {
    if (isIndependent(e)) return;
    _ptRefreshAutoFillVisibility(root);
    schedule(120);
  });
  root.addEventListener('click', (e) => {
    // アイコンはピッカーの確定時に専用保存する。開く・取り消すだけでは列を保存しない。
    if (e.target?.closest?.('#pt-icon-btn, [data-e2e-id="pt-formula-insert-fn"], [data-e2e-id="pt-formula-insert-prop"], .db-picker-btn')) return;
    if (isIndependent(e) || e.target?.closest?.('[data-pt-view-context]')) return;
    if (e.target?.closest?.('button')) setTimeout(() => schedule(120), 0);
  });
  root.querySelector('#pt-type')?.addEventListener('change', () => {
    onPropertyTypeChange(root);
    _bindDbPropertySettingsAutosave(root, root._ptAutosavePropName || initialPropName);
    schedule(120);
  });
  // 列名欄は Enter で即確定・Escape で取り消し。既定の 450ms デバウンス待ちを挟まない。
  const nameInput = root.querySelector('#pt-prop-name');
  if (nameInput && !nameInput.dataset.ptNameKeyBound) {
    nameInput.dataset.ptNameKeyBound = '1';
    nameInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return; // IME変換中は無視
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(timer);
        timer = null; // blur→focusout→flushPending の再入による二重保存を防ぐ
        _ptApplyFastLocalSettings(root);
        run();
        nameInput.blur(); // Enter で確定したら編集状態を抜ける（フォーカスを外す）
      } else if (e.key === 'Escape') {
        e.preventDefault();
        nameInput.value = root._ptAutosavePropName || initialPropName;
        nameInput.blur();
      }
    });
  }
}

async function flushPendingDbPropertySettings(dbPath) {
  const target = _ptNormalizeDbPath(dbPath || '');
  if (typeof flushPendingDbColorSaves === 'function') await flushPendingDbColorSaves(target);
  const roots = Array.from(document.querySelectorAll('[data-pt-root]')).filter(root => {
    const rootPath = _ptNormalizeDbPath(_ptState(root)?.dbPath || '');
    return typeof root._ptFlushAutosave === 'function' && (!target || rootPath === target);
  });
  await Promise.allSettled(roots.map(root => Promise.resolve(root._ptFlushAutosave())));
  const entityRoots = Array.from(document.querySelectorAll('[data-db-property-settings-root]')).filter(root =>
    typeof root._ptFlushAutosave === 'function' && (!target || _ptNormalizeDbPath(root._ptDbPath) === target));
  // トピック名生成も再読込前に確定し、失敗時は入力欄を残して呼出元へ伝える。
  await Promise.all(entityRoots.map(root => root._ptFlushAutosave()));
  if (typeof waitForPendingDbPropertyTypeSaves === 'function') {
    await waitForPendingDbPropertyTypeSaves(target);
  }
  return true;
}

async function applyDbPropertySettings(originalPropName, root, options = {}) {
  const scope = _ptResolveRoot(root);
  const stateInfo = _ptState(scope);
  const dbPath = stateInfo.dbPath || state.currentDbPath;
  const ctx = stateInfo.ctx || _ptContextForDbPath(dbPath);
  const pivotData = stateInfo.pivotData || _ptPivotDataForDbPath(dbPath);
  if (!dbPath || !originalPropName) return null;
  let propName = originalPropName;
  const nameInput = scope.querySelector('#pt-prop-name');
  const newName = (nameInput?.value || '').trim();
  if (!newName) {
    showStatus('列名を入力してください', true);
    return null;
  }
  if (newName !== originalPropName) {
    const rawExistingProps = [
      ...(Array.isArray(pivotData?.properties) ? pivotData.properties : []),
      ...(Array.isArray(getDbViewConfig(dbPath).colOrder) ? getDbViewConfig(dbPath).colOrder : []),
      ...Object.keys(getPropertyTypes(dbPath) || {}),
    ];
    const existingProps = new Set(
      typeof filterDeletedDbProperties === 'function'
        ? filterDeletedDbProperties(dbPath, rawExistingProps)
        : rawExistingProps
    );
    if (existingProps.has(newName)) {
      showStatus('同じ名前の列が既にあります: ' + newName, true);
      return null;
    }
    try {
      const ok = await renameDbProperty(dbPath, originalPropName, newName, ctx);
      if (!ok) return null;
    } catch (e) {
      showStatus('列名変更に失敗: ' + (e?.message || e), true);
      return null;
    }
    // 列名の変更の履歴は保存の完了時に入るので、この関数へ戻る前に Ctrl+Z が始まっていることがある。
    // 取り消しの途中、または列名がもう元へ戻っている時は、新しい列名での列設定の保存を続けない
    // （続けると、取り消した後に新しい列名の列設定が保存され、古い列名と新しい列名の両方が残った。2026-12-24）。
    const liveTypes = getPropertyTypes(dbPath, ctx) || {};
    const liveProps = (_ptPivotDataForDbPath(dbPath) || pivotData)?.properties;
    const renameStillApplied = Object.prototype.hasOwnProperty.call(liveTypes, newName)
      || (Array.isArray(liveProps) && liveProps.includes(newName));
    if ((typeof _historyIsBusy === 'function' && _historyIsBusy()) || !renameStillApplied) return null;
    propName = newName;
    scope._ptPropName = propName;
  }
  _ptSetState(scope, getPropertyTypes(dbPath)[propName] || {}, _propertySettingsExistingValues(propName, pivotData), propName, dbPath, pivotData, ctx);
  // 列名を変えた直後に続けて走る列設定の保存の間に Ctrl+Z を押すと、取り消しがこの保存と重なり、
  // 取り消した後に新しい列名の列設定が保存され、やり直しの記録も消えていた（2026-12-24）。
  // 列名の変更と同じく、保存の完了を待たずに履歴の枠を先に取り、終わるまで取り消しを待たせる。変更が無ければ枠を取り除く。
  const renamedHere = propName !== originalPropName;
  const followScope = renamedHere && typeof historyReserve === 'function'
    ? (typeof _dbScopeForPath === 'function' ? _dbScopeForPath(dbPath) : (typeof _dbScope === 'function' ? _dbScope(dbPath) : '')) : '';
  const followReservation = followScope ? historyReserve('列設定変更: ' + propName, followScope, null, { preserveRedoOnCancel: true }) : null;
  let savedConfig = null;
  try {
    savedConfig = await applyPropertyType(propName, scope, { render: !options.auto, historyReservation: followReservation });
  } finally {
    if (followReservation && !followReservation.finished) followReservation.cancel();
  }
  if (!savedConfig) return null;
  // オプションパネルの自動保存（Enter確定）でも列タイプ変更をメインテーブルへ即座に反映する。
  // applyPropertyType は auto 時に描画しない（render:false）ため、ここで現在ビューを描き直す。
  // 表本体だけの再構築で、別サブツリーの設定パネルは閉じずフォーカスも維持される。
  if (options.auto && typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
  if (typeof _setSelectedColumns === 'function') _setSelectedColumns(dbPath, [propName], propName);
  if (typeof state !== 'undefined') state.selectedColumn = { dbPath, propName };
  if (!options.auto) {
    renderDbPropertySettingsPanel(dbPath, propName);
    showStatus('列設定を保存しました');
  }
  return { propName, config: savedConfig };
}

/* 型別値エディタ・ドロップダウン → gb-db-value-editors.js に分離 */

function _ptImageOptionsHtml(options) {
  const accept = Array.isArray(options.accept) ? options.accept.filter(ext => String(ext).toLowerCase() !== 'svg').join(', ') : 'png, jpg, jpeg, gif, webp';
  const uploadThumbSize = Math.max(64, Math.min(1024, parseInt(options.thumbnail_size, 10) || 256));
  const cellHeight = Math.max(32, Math.min(320, parseInt(options.cell_height ?? options.cell_thumbnail_size, 10) || Math.min(96, uploadThumbSize)));
  const row = (id, label, aria, value, min, max, suffix = 'px', note = '') => `
    <div class="gb-field-pair"><label for="${id}">${label}</label>
      <span class="gb-num-unit"><input id="${id}" aria-label="${aria}" ${note ? `aria-describedby="${id}-note"` : ''} class="gb-num-input" type="number" min="${min}" max="${max}" value="${esc(value)}"><span class="unit">${suffix}</span>${note ? `<span class="gb-section-desc" id="${id}-note">${esc(note)}</span>` : ''}</span>
    </div>`;
  return `<fieldset class="gb-field-pair-group">
      ${row('pt-image-max-count', '最大枚数', '最大枚数', options.max_count ?? '', 1, 100, '枚', '空欄＝100')}
    </fieldset>
    <div class="field"><label for="pt-image-accept">許可する拡張子</label>
      <input id="pt-image-accept" aria-label="許可する拡張子" type="text" value="${esc(accept)}" placeholder="png, jpg, webp">
    </div>
    <fieldset class="gb-field-pair-group"><legend>画像の高さ</legend>
      ${row('pt-image-cell-height', 'テーブル', '表の画像高さ(px)', cellHeight, 32, 320)}
      ${[['gallery', 'ギャラリー'], ['blog', 'フィード'], ['kanban', 'カンバン'], ['tree', 'ツリー'], ['timeline', 'タイムライン'], ['gantt', 'ガント'], ['form', 'フォーム']]
        .map(([view, label]) => row('pt-image-' + view + '-height', label, label + 'の画像高さ(px)',
          (typeof _imagePropViewHeightRaw === 'function' ? _imagePropViewHeightRaw(options, view) : options.view_thumbnail_sizes?.[view]) || cellHeight, 32, 320)).join('')}
    </fieldset>
    <fieldset class="gb-field-pair-group"><legend>保存用画像</legend>
      ${row('pt-image-thumb-size', 'サムネイルサイズ', '保存サムネイルサイズ(px)', uploadThumbSize, 64, 1024)}
    </fieldset>`;
}
