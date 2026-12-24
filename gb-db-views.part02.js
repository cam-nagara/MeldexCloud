      type: 'submenu',
      label: lucide('layoutDashboard', 14) + ' ビュータイプを変更',
      children: VIEW_TYPES
        .filter(vt => isCalendarCapable || vt.mode !== 'calendar')
        .map(vt => ({
          label: (vt.mode === currentType ? lucide('check', 14) + ' ' : '<span style="display:inline-block;width:14px;"></span> ') + lucide(vt.icon, 14) + ' ' + vt.label,
          action: () => changeViewType(idx, vt.mode, ctx),
        })),
    },
    { type: 'sep' },
    { label: '左と入れ替え', disabled: idx === 0, action: () => swapViews(idx, idx - 1) },
    { label: '右と入れ替え', disabled: idx >= viewsCount - 1, action: () => swapViews(idx, idx + 1) },
    { type: 'sep' },
    { label: '削除', action: async () => {
      const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
      const cfg = getDbViewConfig(dbPath);
      const curIdx = _getCurrentDbViewIndexFromConfig(cfg, { ctx });
      const views = cfg.savedViews || [];
      views.splice(idx, 1);
      let nextIdx = curIdx;
      if (curIdx === idx) nextIdx = views.length > 0 ? Math.min(idx, views.length - 1) : -1;
      else if (curIdx > idx) nextIdx = curIdx - 1;
      cfg.currentViewIdx = nextIdx;
      ctx.currentViewIdx = nextIdx;
      ctx.currentViewId = String(views[nextIdx]?.id || '');
      saveDbViewConfig(dbPath, cfg, { skipHistory: true });
      if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
        pushDbViewConfigHistory(dbPath, 'シート表示: ビュー削除', before, captureDbViewConfigHistory(dbPath));
      }
      if (nextIdx >= 0) loadSavedView(nextIdx, ctx, { skipHistory: true });
      else {
        renderDbViewTabs(ctx);
        if (typeof renderDbNoViewsGuide === 'function') renderDbNoViewsGuide(ctx);
      }
    }},
  ];

  _renderDbViewTabMenuItems(menu, items);

  { const z = _getZoom(); menu.style.left = (e.clientX / z) + 'px'; menu.style.top = (e.clientY / z) + 'px'; }
  document.body.appendChild(menu);
  clampPopupToViewport(menu);
  // Hover submenus are portaled to body. Treat every menu in the family as
  // inside so pointerdown does not remove the type item before its click.
  _installColHeaderMenuDismissHandlers();
}

/* ==============================
   グループ化
   ============================== */
function getGroupBy(dbPath, ctx) {
  return getCurrentDbViewTypeSpecific(dbPath, 'pivot', { ctx })?.groupBy || null;
}

function _renderDbViewTabMenuItems(container, itemList) {
  itemList.forEach(item => {
    if (item.type === 'sep') {
      container.appendChild(Object.assign(document.createElement('div'), { className: 'gb-context-menu-sep' }));
      return;
    }
    if (item.type === 'submenu') {
      const wrapper = document.createElement('div');
      wrapper.className = 'gb-context-menu-submenu';
      const el = document.createElement('div');
      el.className = 'gb-context-menu-item';
      el.tabIndex = 0;
      el.setAttribute('role', 'menuitem');
      el.setAttribute('aria-haspopup', 'menu');
      el.innerHTML = item.label + (typeof submenuArrow === 'function' ? submenuArrow() : ' ▸');
      const sub = document.createElement('div');
      sub.className = 'gb-context-menu gb-context-submenu';
      sub.style.display = 'none';
      _renderDbViewTabMenuItems(sub, item.children || []);
      // A touch synthesizes mouseenter before click. On a narrow screen the
      // opened submenu overlaps this trigger and steals that same tap.
      let touchPointer = false;
      el.addEventListener('pointerenter', event => { touchPointer = event.pointerType !== 'mouse'; });
      el.addEventListener('mouseenter', event => {
        if (touchPointer && event.isTrusted) event.stopImmediatePropagation();
      });
      if (typeof attachHoverSubmenu === 'function') attachHoverSubmenu(el, sub);
      else {
        el.addEventListener('mouseenter', () => { sub.style.display = 'block'; });
        wrapper.addEventListener('mouseleave', () => { sub.style.display = 'none'; });
      }
      const openSubmenu = event => {
        event.preventDefault();
        event.stopPropagation();
        el.dispatchEvent(new MouseEvent('mouseenter'));
        el.setAttribute('aria-expanded', 'true');
      };
      el.addEventListener('click', openSubmenu);
      el.addEventListener('keydown', event => {
        if (['Enter', ' ', 'ArrowRight'].includes(event.key)) {
          openSubmenu(event);
          sub.querySelector('[role="menuitem"]')?.focus();
        }
      });
      wrapper.appendChild(el);
      wrapper.appendChild(sub);
      container.appendChild(wrapper);
      return;
    }
    const el = document.createElement('div');
    el.className = 'gb-context-menu-item';
    el.setAttribute('role', 'menuitem');
    el.innerHTML = item.label;
    if (item.disabled) {
      el.setAttribute('aria-disabled', 'true');
      el.style.opacity = '0.4';
      el.style.pointerEvents = 'none';
    } else {
      el.tabIndex = 0;
      el.addEventListener('keydown', event => {
        if (!['Enter', ' '].includes(event.key)) return;
        event.preventDefault();
        el.click();
      });
      el.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        closeColHeaderMenu();
        try {
          await item.action();
        } catch (err) {
          console.error(err);
          showStatus('ビュー操作に失敗しました: ' + (err?.message || err), true);
        }
      });
    }
    container.appendChild(el);
  });
}
function setGroupBy(dbPath, prop, options = {}) {
  _saveCurrentDbViewField(dbPath, options.label || 'シート表示: グループ化', options.detail || prop || '解除', options, (v) => {
    if (!v.typeSpecific || typeof v.typeSpecific !== 'object' || Array.isArray(v.typeSpecific)) v.typeSpecific = {};
    if (!v.typeSpecific.pivot || typeof v.typeSpecific.pivot !== 'object' || Array.isArray(v.typeSpecific.pivot)) v.typeSpecific.pivot = {};
    v.typeSpecific.pivot.groupBy = prop;
  });
}

// renderPivotに統合（後述のrenderPivot改修で使用）

function _dbValueMatchesAdvancedFilter(valueObj, filter, context = {}) {
  if (typeof window !== 'undefined' && window.MeldexDynamicViewValues?.isDynamicOperator(filter?.operator)) {
    return window.MeldexDynamicViewValues.matches(valueObj, filter, context) === true;
  }
  const target = filter.field === 'status' ? (valueObj?.status || '') : (valueObj?.value || '');
  switch (filter.operator) {
    case 'equals': return target === filter.value;
    case 'not_equals': return target !== filter.value;
    case 'contains': return target && target.includes(filter.value);
    case 'not_contains': return !target || !target.includes(filter.value);
    case 'empty': return !target || String(target).trim() === '';
    case 'not_empty': return target && String(target).trim() !== '';
    default: return true;
  }
}

function _dbValuesMatchAdvancedFilter(values, filter, context = {}) {
  const list = Array.isArray(values) ? values : [];
  if (!list.length) return ['empty', 'not_contains', 'not_equals'].includes(filter.operator);
  if (filter.operator === 'not_equals' || filter.operator === 'not_contains') {
    return list.every(v => _dbValueMatchesAdvancedFilter(v, filter, context));
  }
  return list.some(v => _dbValueMatchesAdvancedFilter(v, filter, context));
}

// 互換テスト用: function _dbFilterValuesForCurrentView(values)
function _dbFilterValuesForCurrentView(values, filterMode) {
  const list = Array.isArray(values) ? values : [];
  return typeof filterValues === 'function' ? filterValues(list, undefined, filterMode) : list;
}

function _dbEntityPassesAdvancedFilters(entityData, filters, filterMode, context = {}) {
  if (!Array.isArray(filters) || filters.length === 0) return true;
  return filters.every(filter => {
    if (filter.property === '*') {
      const allValues = Object.values(entityData || {})
        // 互換テスト用: .flatMap(vals => Array.isArray(vals) ? _dbFilterValuesForCurrentView(vals) : [])
        .flatMap(vals => Array.isArray(vals) ? _dbFilterValuesForCurrentView(vals, filterMode) : [])
        .filter(v => v && typeof v === 'object');
      return _dbValuesMatchAdvancedFilter(allValues, filter, context);
    }
    // 互換テスト用: const values = _dbFilterValuesForCurrentView(entityData?.[filter.property] || []);
    const values = _dbFilterValuesForCurrentView(entityData?.[filter.property] || [], filterMode);
    return _dbValuesMatchAdvancedFilter(values, filter, context);
  });
}

function _isKanbanGroupableProperty(dbPath, propName) {
  const ptc = getPropertyTypes(dbPath)[propName] || {};
  // グループ化は読み取り専用列でも表示できる。編集可否はカードのD&D時に
  // checkColumnEditable()で別途判定するため、取り込み列や計算列を候補から消さない。
  return !['button', 'multi-source-relation', 'chat', 'image'].includes(ptc.type || '');
}

function _kanbanStatusDefs(dbPath) {
  const preferredOrder = ['掲載済み', '採用', '案', 'ボツ'];
  const sourceList = (typeof getStatusList === 'function') ? getStatusList(dbPath) : [];
  const rawList = Array.isArray(sourceList) && sourceList.length
    ? sourceList
    : preferredOrder.map(name => ({ name, color: typeof _getStatusColor === 'function' ? _getStatusColor(name, dbPath) : '' }));
  const byName = new Map();
  rawList.forEach(item => {
    const name = String(item?.name ?? item ?? '').trim();
    if (!name || byName.has(name)) return;
    const color = item?.color || (typeof _getStatusColor === 'function' ? _getStatusColor(name, dbPath) : '');
    byName.set(name, { name, color });
  });
  const ordered = [];
  const seen = new Set();
  const push = (name) => {
    if (!byName.has(name) || seen.has(name)) return;
    ordered.push(byName.get(name));
    seen.add(name);
  };
  preferredOrder.forEach(push);
  rawList.forEach(item => push(String(item?.name ?? item ?? '').trim()));
  return ordered.length ? ordered : preferredOrder.map(name => ({ name, color: '' }));
}

function _kanbanEntityMainStatus(entityData, dbPath) {
  const order = _kanbanStatusDefs(dbPath).map(item => item.name);
  let best = '';
  let bestIdx = Infinity;
  Object.values(entityData || {}).forEach(propVals => {
    if (!Array.isArray(propVals)) return;
    propVals.forEach(v => {
      const status = String(v?.status || '採用').trim() || '採用';
      let idx = order.indexOf(status);
      if (idx < 0) idx = order.length;
      if (idx < bestIdx) {
        best = status;
        bestIdx = idx;
      }
    });
  });
  return best || order[0] || '採用';
}

function _kanbanValueRef(valueObj, propName) {
  return {
    file: valueObj?.file,
    property: valueObj?.property || propName,
    candidate_id: valueObj?.candidate_id, entry_id: valueObj?.entry_id, candidate_index: valueObj?.candidate_index,
  };
}

function _kanbanStatusMoveTargets(entityData, dbPath) {
  const entries = [];
  Object.entries(entityData || {}).forEach(([propName, propVals]) => {
    if (!Array.isArray(propVals)) return;
    propVals.forEach(v => {
      if (!v || typeof v !== 'object') return;
      const old = String(v.status || '採用').trim() || '採用';
      entries.push({ val: v, ref: _kanbanValueRef(v, propName), old, propName });
    });
  });
  const adopted = entries.filter(item => item.old === '採用' || item.old === '掲載済み');
  if (adopted.length) return adopted;
  const mainStatus = _kanbanEntityMainStatus(entityData, dbPath);
  return entries.filter(item => item.old === mainStatus);
}

async function _rollbackKanbanStatusMove(statusWriteOps, autoFillOps) {
  if (typeof _undoAutoFillStatusOps === 'function') {
    try { await _undoAutoFillStatusOps(autoFillOps); } catch {}
  }
  for (const op of [...(statusWriteOps || [])].reverse()) {
    try { await _apiPutValue(op.ref || op.val, { new_status: op.old }); } catch {}
  }
}

function _kanbanAdoptedValueForWrite(values) {
  if (typeof getAdoptedValueForWrite === 'function') return getAdoptedValueForWrite(values);
  const list = Array.isArray(values) ? values : [];
  return list.find(v => ['採用', '掲載済み'].includes(v?.status || '採用')) || null;
}

/* ==============================
   ギャラリービュー
   ============================== */
function _dbViewSurfaceEl(ctx, selector, id) {
  const belongsHere = element => element && (!element.classList?.contains('gb-form-app-surface')
    || (ctx?.containerEl && element.closest?.('.gb-form-app') === ctx.containerEl));
  if (ctx && ctx.containerEl) {
    const scoped = [...ctx.containerEl.querySelectorAll(selector)].find(belongsHere);
    if (scoped) return scoped;
  }
  const byId = document.getElementById(id);
  return (belongsHere(byId) && byId) || [...document.querySelectorAll(selector)].find(belongsHere) || null;
}

function _galleryImageSrcFromValue(rawValue, dbPath, entityName) {
  const items = typeof parseImagePropertyValue === 'function' ? parseImagePropertyValue(rawValue) : [];
  if (items.length && typeof _imageSrc === 'function') {
    // 動画・PDFはカバー画像にできないので、画像の添付があればそれを使う
    const cover = typeof _attachmentKind === 'function'
      ? items.find(item => _attachmentKind(item) === 'image')
      : items[0];
    return cover ? _imageSrc(cover, true) : '';
  }
  const text = String(rawValue || '').trim();
  if (!text || !/\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(text)) return '';
  if (/^(https?:|data:|blob:|\/)/.test(text)) return text;
  return '/api/file-raw?path=' + encodeURIComponent(dbPath + '/' + entityName + '/' + text);
}

function _dbCardImageItemsFromValues(vals) {
  if (typeof parseImagePropertyValue !== 'function') return [];
  for (const val of vals || []) {
    const items = parseImagePropertyValue(val?.value);
    if (items.length) return items;
  }
  return [];
}

function _appendDbCardImagePreview(root, items, options = {}) {
  if (!root || !Array.isArray(items) || !items.length || typeof _imageSrc !== 'function') return false;
  const wrap = document.createElement('div');
  wrap.className = 'db-card-image-preview ' + (options.className || '');
  if (options.propName) wrap.title = options.propName;
  const size = _imagePropCellSize(options.ptc, options.viewType || options.ctx?.viewMode || 'gallery');
  wrap.style.setProperty('--db-card-image-height', size + 'px');
  const thumbCount = typeof _normalizeDbCardImageThumbCount === 'function'
    ? _normalizeDbCardImageThumbCount(options.thumbCount)
    : Math.max(1, Math.min(12, Math.round(Number(options.thumbCount || 3) || 3)));
  const thumbColumns = Math.max(1, Math.min(4, Math.round(Number(options.columns || Math.min(3, thumbCount)) || 3)));
  wrap.dataset.thumbCount = String(thumbCount);
  wrap.style.setProperty('--db-card-thumb-columns', String(thumbColumns));
  let appended = 0;
  items.slice(0, thumbCount).forEach((item, idx) => {
    const mediaKind = typeof _attachmentKind === 'function'
      ? _attachmentKind(item)
      : String(item?.asset_kind || item?.media_type || '').toLowerCase();
    // thumb_url は新方式では動画にも入る（生ファイル）ので、本物の縮小画像だけを preview として扱う
    const hasPreview = !!(item?.preview_url || item?.preview_src || item?.preview_image_url)
      || (mediaKind === 'video' && !!item?.path);
    if (mediaKind !== 'image' && !hasPreview) {
      const placeholder = document.createElement('div');
      placeholder.className = 'db-card-media-placeholder';
      placeholder.dataset.imageIndex = String(idx);
      const icon = mediaKind === 'video' ? 'video' : 'fileText';
      const caption = mediaKind === 'video' ? '動画' : (mediaKind === 'pdf' ? 'PDF' : 'ファイル');
      placeholder.innerHTML = (typeof lucide === 'function' ? lucide(icon, 16) : '') + `<span>${caption}</span>`;
      placeholder.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof openImagePropertyItemFromClick === 'function') openImagePropertyItemFromClick(items, idx, { ...options, sourceEl: placeholder });
        else if (typeof openImagePropertyItemInViewer === 'function') openImagePropertyItemInViewer(item, options);
      });
      placeholder.addEventListener('contextmenu', (ev) => {
        if (typeof showImagePropertyOpenMenu === 'function') showImagePropertyOpenMenu(ev, items, idx, { ...options, sourceEl: placeholder });
      });
      wrap.appendChild(typeof _setupAttachmentThumbDrag === 'function' ? _setupAttachmentThumbDrag(placeholder, item) : placeholder);
      appended += 1;
      return;
    }
    const src = _imageSrc(item, true);
    if (!src) return;
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.fetchPriority = 'low';
    const applySource = url => {
      if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.() && window.MeldexPwaFileUrl?.applyToElement) {
        window.MeldexPwaFileUrl.applyToElement(img, url);
      } else {
        img.src = url;
      }
    };
    let triedOriginal = false;
    img.addEventListener('error', () => {
      if (triedOriginal || !img.isConnected || mediaKind !== 'image') return;
      triedOriginal = true;
      const original = _imageSrc(item, false);
      if (original && original !== src) applySource(original);
    });
    applySource(src);
    img.alt = item.caption || item.filename || options.propName || '画像';
    img.dataset.imageIndex = String(idx);
    img.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof openImagePropertyItemFromClick === 'function') openImagePropertyItemFromClick(items, idx, { ...options, sourceEl: img });
      else if (typeof openImagePropertyItemInViewer === 'function') openImagePropertyItemInViewer(item, options);
    });
    img.addEventListener('contextmenu', (ev) => {
      if (typeof showImagePropertyOpenMenu === 'function') showImagePropertyOpenMenu(ev, items, idx, { ...options, sourceEl: img });
    });
    const imageHost = window.MeldexImageLoading?.createHost?.(img, { className: 'db-card-image-host' });
    wrap.appendChild(typeof _setupAttachmentThumbDrag === 'function' ? _setupAttachmentThumbDrag(imageHost || img, item) : (imageHost || img));
    window.MeldexImageLoading?.track?.(img, { host: imageHost, label: '画像を読み込んでいます' });
    appended += 1;
  });
  if (!appended) return false;
  if (items.length > appended) {
    const more = document.createElement('span');
    more.className = 'db-card-image-more';
    more.textContent = '+' + (items.length - appended);
    wrap.appendChild(more);
  }
  root.appendChild(wrap);
  return true;
}

function _appendFirstDbCardImagePreview(root, entityData, propNames, propTypes, ctx, options = {}) {
  if (!root || !entityData || !Array.isArray(propNames)) return false;
  const seen = new Set();
  for (const propName of propNames) {
    if (!propName || seen.has(propName)) continue;
    seen.add(propName);
    const ptc = propTypes?.[propName] || {};
    if (ptc.type && ptc.type !== 'image') continue;
    const vals = filterValues(entityData[propName] || [], undefined, ctx?.filter);
    const imageItems = _dbCardImageItemsFromValues(vals);
    if (imageItems.length && _appendDbCardImagePreview(root, imageItems, { ...options, propName, ptc, ctx })) {
      return true;
    }
  }
  return false;
}

function _getGalleryConfig(dbPath, ctx) {
  const cfg = getCurrentDbViewTypeSpecific(dbPath, 'gallery', { ctx }) || {};
  const displayCfg = typeof _dbCardViewDisplayConfig === 'function'
    ? _dbCardViewDisplayConfig(cfg)
    : { cardImageThumbCount: 3, cardPropLineCount: 1 };
  return {
    showEntryName: cfg.showEntryName !== false,
    showBodyExcerpt: cfg.showBodyExcerpt === true,
    thumbnailSizePx: Number(cfg.thumbnailSizePx) || 0,
    cardProps: Object.prototype.hasOwnProperty.call(cfg, 'cardProps') && Array.isArray(cfg.cardProps) ? cfg.cardProps : null,
    ...displayCfg,
  };
}

function _setGalleryDisplayProps(dbPath, cfg, options = {}) {
  const next = {
    ...cfg,
    cardProps: Array.isArray(cfg.cardProps) ? cfg.cardProps : [],
    showEntryName: cfg.showEntryName !== false,
    ...(typeof _dbCardViewDisplayConfig === 'function' ? _dbCardViewDisplayConfig(cfg) : {}),
  };
  setCurrentDbViewTypeSpecific(dbPath, 'gallery', next, {
    ctx: options.ctx || null,
    historyLabel: options.label || 'シート表示: ギャラリー表示列',
    detail: options.detail || '',
    skipHistory: options.skipHistory === true,
  });
}

function _galleryDefaultCardProps(visibleProps) {
  return (visibleProps || []).slice(0, 4);
}

function _attachDbCardInlineEditor(host, options) {
  const api = globalThis.MeldexDbCardInlineEditor;
  if (!api?.attach || !host) return null;
  const opts = options || {};
  const ptc = opts.propertyConfig || {};
  const type = String(ptc.type || 'text').replace(/_/g, '-');
  const values = Array.isArray(opts.values) ? opts.values : [];
  const valueRef = values[0] || { value: '', status: '採用', property: opts.propName };
  const entityPath = _entityPath(opts.dbPath, opts.entityName);
  const canEdit = () => {
    const message = typeof checkColumnEditable === 'function'
      ? checkColumnEditable(opts.dbPath, opts.propName, opts.ctx) : '';
    if (message) { if (typeof showStatus === 'function') showStatus(message, true); return false; }
    return !(typeof _cellUiRuntimeReadOnly === 'function' && _cellUiRuntimeReadOnly(host));
  };
  const save = async (newValue) => {
    const previous = valueRef.value;
    if (valueRef.file && valueRef.candidate_index != null) {
      await _apiPutValue(valueRef, { new_value: newValue });
    } else {
      const result = await _apiPostValue(entityPath, opts.propName, newValue, '採用', '');
      valueRef.file = result?.path || result?.file || entityPath;
      valueRef.candidate_index = result?.candidate_index;
      if (opts.entityData) {
        if (!Array.isArray(opts.entityData[opts.propName])) opts.entityData[opts.propName] = [];
        if (!opts.entityData[opts.propName].includes(valueRef)) opts.entityData[opts.propName].push(valueRef);
      }
    }
    valueRef.value = newValue;
    return { previous, valueRef };
  };
  return api.attach(host, {
    type, propertyConfig: ptc, propertyName: opts.propName,
    initialValue: valueRef.value, readOnly: opts.readOnly === true, canEdit, save,
    render: value => { host.textContent = value == null || value === '' ? '—' : String(value); },
    rollback: oldValue => { valueRef.value = oldValue; },
    pushUndo: ({ oldValue, newValue }) => {
      if (typeof _dbUndoValue === 'function') {
        _dbUndoValue(`${opts.propName}: ${oldValue} → ${newValue}`, valueRef, oldValue, newValue, undefined, undefined, { dbPath: opts.dbPath, ctx: opts.ctx });
      }
    },
    onError: message => { if (typeof showStatus === 'function') showStatus('保存に失敗: ' + message, true); },
    mountTypedEditor: root => {
      if (typeof createTypedValueElement !== 'function') return;
      root.replaceChildren(createTypedValueElement(valueRef, entityPath, opts.propName,
        typeof getThumbnailSize === 'function' ? getThumbnailSize(opts.dbPath, { ctx: opts.ctx }) : 80,
        ptc, { dbPath: opts.dbPath, ctx: opts.ctx, filter: opts.ctx?.filter, entityData: opts.entityData, entityName: opts.entityName }));
    },
  });
}

function _showGalleryDisplayPropsMenu(anchor, dbPath, cfg, props, ctx) {
  return _showDbCardPropsManager(anchor, {
    cfg: { ...cfg, showEntryName: cfg.showEntryName !== false },
    props,
    defaultCardProps: Array.isArray(cfg.cardProps) ? cfg.cardProps : (props || []).slice(0, 4),
    className: 'gallery-card-props-menu',
    e2eId: 'gallery-card-props-manager',
    save(next, detail) {
      _setGalleryDisplayProps(dbPath, { ...cfg, ...next }, { ctx, detail });
      renderGallery(ctx);
    },
  });
}

function _buildGalleryToolbar(dbPath, galleryCfg, visibleProps, activeCardProps, ctx) {
  const toolbar = document.createElement('div');
  toolbar.className = 'db-card-view-toolbar gallery-card-view-toolbar';
  const displayPropsBtn = document.createElement('button');
  displayPropsBtn.type = 'button';
  displayPropsBtn.className = 'tl-nav-btn db-card-view-toolbar-btn';
  displayPropsBtn.title = 'カードに表示する列';
  displayPropsBtn.dataset.e2eId = 'gallery-display-props';
  displayPropsBtn.innerHTML = (typeof lucide === 'function' ? lucide('listPlus', 12) + ' ' : '') + '表示列' + (activeCardProps.length ? ' (' + activeCardProps.length + ')' : '');
  displayPropsBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    _showGalleryDisplayPropsMenu(ev.currentTarget, dbPath, { ...galleryCfg, cardProps: activeCardProps }, visibleProps, ctx);
  });
  toolbar.appendChild(displayPropsBtn);
  return toolbar;
}

// カード系ビュー（ギャラリー・フィード）の「列名: 値」の1行。画像以外の列を表示し、値はその場で編集できる。
function _dbCardPropRow(dbPath, entityName, entityData, propName, ptcG, ctx, options = {}) {
  const classPrefix = options.classPrefix || 'gallery-card';
  const e2ePrefix = options.e2ePrefix || 'gallery-card-property';
  let displayVal = '';
  const metadataSource = typeof _dbPropertyMetadataSource === 'function'
    ? _dbPropertyMetadataSource(ptcG)
    : (['created', 'modified', 'modified_by'].includes(ptcG?.source) ? ptcG.source : '');
  if (metadataSource) {
    const metaKey = '_' + metadataSource;
    const mv = entityData[metaKey] || '';
    if ((metadataSource === 'created' || metadataSource === 'modified') && mv) displayVal = mv.replace('T', ' ').substring(0, 16);
    else displayVal = mv || '';
  } else {
    const vals = filterValues(entityData[propName] || [], undefined, ctx?.filter);
    displayVal = vals.map(v => v.value).join(', ');
  }
  if (!displayVal && metadataSource) return null;
  const propRow = document.createElement('div');
  propRow.className = classPrefix + '-prop';
  const nameSpan = document.createElement('span');
  nameSpan.className = classPrefix + '-prop-name';
  nameSpan.textContent = propName + ':';
  propRow.appendChild(nameSpan);
  const valSpan = document.createElement('span');
  valSpan.className = classPrefix + '-prop-val';
  valSpan.dataset.e2eId = [e2ePrefix, dbPath, entityName, propName]
    .map(value => encodeURIComponent(String(value || ''))).join(':');
  valSpan.dataset.entityName = String(entityName || '');
  valSpan.dataset.propertyName = String(propName || '');
  // リレーション・共通タグは内部の識別番号ではなく名前で出す（表と同じ。2026-11-21 探索: カードに ent_… が並んでいた）。
  const cardIdType = String(ptcG?.type || '').replace(/_/g, '-');
  const cardNameText = (() => {
    if (!['relation', 'multi-relation', 'common-tags'].includes(cardIdType)) return null;
    const raws = filterValues(entityData[propName] || [], undefined, ctx?.filter).map(v => String(v?.value ?? '')).filter(Boolean);
    if (cardIdType === 'common-tags') {
      return typeof _dbClipboardCommonTagsText === 'function' ? raws.map(raw => _dbClipboardCommonTagsText(raw, dbPath)).join(', ') : null;
    }
    const relDb = typeof _dbResolveRelationDbPath === 'function' ? _dbResolveRelationDbPath(dbPath, ptcG) : '';
    return raws.map(raw => raw.split(',').map(t => t.trim()).filter(Boolean)
      .map(t => (typeof _resolveRelationNameSync === 'function' ? _resolveRelationNameSync(t, relDb) : t)).join(', ')).join(', ');
  })();
  if (cardNameText !== null) {
    valSpan.textContent = cardNameText;
  } else if (!ptcG?.source && typeof _dbRichAppendValuePreview === 'function') {
    // 互換テスト用: _dbRichAppendValuePreview(valSpan, filterValues(entityData[propName] || []));
    _dbRichAppendValuePreview(valSpan, filterValues(entityData[propName] || [], undefined, ctx?.filter));
  } else {
    valSpan.textContent = displayVal;
  }
  if (!valSpan.textContent && !valSpan.children.length) valSpan.textContent = '—';
  propRow.appendChild(valSpan);
  _attachDbCardInlineEditor(valSpan, {
    dbPath, entityName, propName, propertyConfig: ptcG, values: entityData[propName] || [],
    entityData, ctx, readOnly: !!metadataSource,
  });
  return propRow;
}
// ギャラリー・フィードで最後に触ったトピック（Ctrl+Enter の追加位置。表の選択行に当たる）
function _dbMarkCardViewActiveEntity(ctx, entityName) {
  if (ctx && entityName) ctx._dbCardActiveEntity = { name: entityName, viewIdx: ctx.currentViewIdx, mode: ctx.viewMode };
}

// Ctrl+Enter（トピック追加）をギャラリー・フィードでも使う。最後に触ったトピックの下、
// 触っていなければ末尾に追加する。追加の処理・取り消し履歴はカードの「下にトピックを追加」と同じ。
function _dbCardViewAddEntryFromShortcut(ctx) {
  ctx = ctx || (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const dbPath = ctx?.dbPath || '';
  if (!ctx || !dbPath || !['gallery', 'blog'].includes(ctx.viewMode)) return false;
  if (typeof isProductionManagementSheetPath === 'function' && isProductionManagementSheetPath(dbPath)) return false;
  const names = Array.isArray(ctx._lastEntityNames) ? ctx._lastEntityNames : [];
  if (!names.length) {
    const surface = _dbViewSurfaceEl(ctx, '.gallery-view', 'gallery-view');
    const create = surface?.querySelector?.('.db-empty-create-entry-btn');
    if (!create) return false;
    create.click();
    return true;
  }
  if (typeof _handleInsertRowRelative !== 'function') return false;
  // 別のビューで触ったトピックは使わない（ビューを切り替えた後は末尾へ）
  const active = ctx._dbCardActiveEntity;
  const activeName = active && active.viewIdx === ctx.currentViewIdx && active.mode === ctx.viewMode ? active.name : '';
  const anchor = names.includes(activeName) ? activeName : names[names.length - 1];
  _handleInsertRowRelative(ctx, anchor, 'below');
  return true;
}

// フィード（内部のビュータイプ名は旧名の blog のまま。保存済みビューの互換のため変えない）
function _getFeedConfig(dbPath, ctx) {
  const cfg = getCurrentDbViewTypeSpecific(dbPath, 'blog', { ctx }) || {};
  const displayCfg = typeof _dbCardViewDisplayConfig === 'function'
    ? _dbCardViewDisplayConfig(cfg)
    : { cardImageThumbCount: 3, cardPropLineCount: 1 };
  return {
    showEntryName: cfg.showEntryName !== false,
    cardProps: Object.prototype.hasOwnProperty.call(cfg, 'cardProps') && Array.isArray(cfg.cardProps) ? cfg.cardProps : null,
    ...displayCfg,
    // フィードは読むためのビューなので、本文冒頭は未設定なら表示する
    showBodyExcerpt: cfg.showBodyExcerpt !== false,
    // カード左上のアイコンに使う画像列。null=既定（ポストの形のシートは「投稿者アイコン」列）、''=出さない
    avatarProp: typeof cfg.avatarProp === 'string' ? cfg.avatarProp : null,
    // 「値の行数」を表示列ポップアップで変えたか。変えていないフィードはポストの本文を全文出す
    cardPropLineCountSet: cfg.cardPropLineCountSet === true,
    // 2 = 表示列の並び順でカードの中身を並べる形で保存した（2026-12-02以降の表示列ポップアップ）
    feedCardOrder: Number(cfg.feedCardOrder) === 2 ? 2 : 0,
  };
}

// アイコンの列を決める（設定が消えた列を指していたら既定へ戻す）
function _dbFeedResolveAvatarProp(feedCfg, imageProps, postCols) {
  if (feedCfg.avatarProp === '') return '';
  if (feedCfg.avatarProp && imageProps.includes(feedCfg.avatarProp)) return feedCfg.avatarProp;
  return postCols?.icon && imageProps.includes(postCols.icon) ? postCols.icon : (postCols?.icon || '');
}

// 値の行数をポストの本文・訳にも効かせるか（未設定の既定1行で全文が切れないよう、変えた時だけ）
function _dbFeedTextLineClamped(feedCfg) {
  return feedCfg.cardPropLineCountSet === true || Number(feedCfg.cardPropLineCount) !== 1;
}

function _setFeedDisplayProps(dbPath, cfg, options = {}) {
  const next = {
    ...cfg,
    cardProps: Array.isArray(cfg.cardProps) ? cfg.cardProps : [],
    showEntryName: cfg.showEntryName !== false,
    ...(typeof _dbCardViewDisplayConfig === 'function' ? _dbCardViewDisplayConfig(cfg) : {}),
    showBodyExcerpt: cfg.showBodyExcerpt !== false,
  };
  setCurrentDbViewTypeSpecific(dbPath, 'blog', next, {
    ctx: options.ctx || null,
    historyLabel: options.label || 'シート表示: フィード表示列',
    detail: options.detail || '',
    skipHistory: options.skipHistory === true,
  });
}

function _buildFeedToolbar(dbPath, feedCfg, visibleProps, activeCardProps, ctx, avatarOptions) {
  const toolbar = document.createElement('div');
  toolbar.className = 'db-card-view-toolbar db-blog-feed-toolbar';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tl-nav-btn db-card-view-toolbar-btn';
  btn.title = 'フィードに表示する列';
  btn.dataset.e2eId = 'feed-display-props';
  btn.innerHTML = (typeof lucide === 'function' ? lucide('listPlus', 12) + ' ' : '') + '表示列' + (activeCardProps.length ? ' (' + activeCardProps.length + ')' : '');
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    _showDbCardPropsManager(ev.currentTarget, {
      cfg: { ...feedCfg, cardProps: activeCardProps },
      props: visibleProps,
      defaultCardProps: activeCardProps,
      className: 'feed-card-props-menu',
      e2eId: 'feed-card-props-manager',
      avatarOptions,
      save(next, detail) {
        // 「値の行数を変えた」印は、ポップアップの中で後から別の項目を変えても消さない（保存済みの値も引き継ぐ）
        const lineCountSet = detail === '値の行数' || next.cardPropLineCountSet === true
          || _getFeedConfig(dbPath, ctx).cardPropLineCountSet === true;
        const patch = { ...next, feedCardOrder: 2, ...(lineCountSet ? { cardPropLineCountSet: true } : {}) };
        _setFeedDisplayProps(dbPath, { ...feedCfg, ...patch }, { ctx, detail });
        renderGallery(ctx);
      },
    });
  });
  toolbar.appendChild(btn);
  return toolbar;
}

// ポストの形のシート（Xアカウント・Xブックマーク等）は、フィードをXのタイムラインと同じ
// 形で出す: 左に投稿者アイコン、名前・@ユーザー名・時刻、改行を保った本文、画像・動画（2026-12-01）。
// 列名で判定する（取り込みが作る列の名前。sheetの種類の印は持たないため）。
const DB_FEED_POST_COLUMNS = Object.freeze({
  text: 'ポスト', translation: 'ポスト（日本語訳）', author: '投稿者', username: 'ユーザー名',
  time: '投稿日時', icon: '投稿者アイコン', media: '画像',
});

function _dbFeedPostColumns(allProps) {
  const props = new Set(allProps || []);
  const c = DB_FEED_POST_COLUMNS;
  if (!props.has(c.text) || !(props.has(c.author) || props.has(c.username))) return null;
  const found = {};
  for (const [key, name] of Object.entries(c)) if (props.has(name)) found[key] = name;
  return found;
}

function _dbFeedFirstText(entityData, propName, ctx) {
  if (!propName) return '';
  const vals = filterValues(entityData?.[propName] || [], undefined, ctx?.filter);
  for (const v of vals) {
    const text = String(v?.value ?? '');
    if (text.trim()) return text;
  }
  return '';
}

function _dbFeedPostImageItems(entityData, propName, ctx) {
  if (!propName) return [];
  return _dbCardImageItemsFromValues(filterValues(entityData?.[propName] || [], undefined, ctx?.filter));
}

function _dbFeedRelativeTime(ms) {
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (diff >= 0 && diff < 60 * 1000) return Math.max(1, Math.floor(diff / 1000)) + '秒';
  if (diff >= 0 && diff < 3600 * 1000) return Math.floor(diff / 60000) + '分';
  if (diff >= 0 && diff < 24 * 3600 * 1000) return Math.floor(diff / 3600000) + '時間';
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return (sameYear ? '' : d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

// 本文の改行はそのまま（white-space: pre-wrap）。URLだけリンクにし、外部ブラウザで開く。
function _dbFeedAppendPostText(el, text) {
  const re = /https?:\/\/[^\s<>"'）」』】]+/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a');
    a.href = m[0];
    a.className = 'db-feed-post-link';
    a.textContent = m[0].length > 60 ? m[0].slice(0, 57) + '…' : m[0];
    a.title = m[0];
    a.addEventListener('click', (ev) => {
      if (typeof openExternalBrowserUrl === 'function') openExternalBrowserUrl(m[0], ev);
    });
    el.appendChild(a);
    last = m.index + m[0].length;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

function _dbFeedPostAvatar(iconItems, label) {
  const box = document.createElement('div');
  box.className = 'db-feed-post-avatar';
  const item = (iconItems || []).find(it => (typeof _attachmentKind !== 'function') || _attachmentKind(it) === 'image');
  const initial = () => {
    box.replaceChildren();
    box.classList.add('is-initial');
    box.textContent = (String(label || '').replace(/^@/, '').trim()[0] || '?').toUpperCase();
  };
  const src = item && typeof _imageSrc === 'function' ? _imageSrc(item, false) : '';
  if (!src) { initial(); return box; }
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.addEventListener('error', initial, { once: true });
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.() && window.MeldexPwaFileUrl?.applyToElement) {
    window.MeldexPwaFileUrl.applyToElement(img, src);
  } else {
    img.src = src;
  }
  box.appendChild(img);
  return box;
}

// 画像・動画はXと同じ並び: 1枚=全幅、2枚=左右、3枚=左1+右2、4枚=2×2。動画はその場で再生できる。
function _dbFeedAppendPostMedia(root, items, options = {}) {
  const shown = (items || []).slice(0, 4);
  if (!shown.length || typeof _imageSrc !== 'function') return false;
  const grid = document.createElement('div');
  grid.className = 'db-feed-post-media';
  grid.dataset.count = String(shown.length);
  shown.forEach((item, idx) => {
    const kind = typeof _attachmentKind === 'function' ? _attachmentKind(item) : 'image';
    const cell = document.createElement('div');
    cell.className = 'db-feed-post-media-item';
    cell.dataset.imageIndex = String(idx);
    if (kind === 'video') {
      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.playsInline = true;
      const poster = _imageSrc(item, true);
      const src = _imageSrc({ ...item, thumb_url: '', thumb: '', preview_url: '', preview_src: '' }, false);
      if (poster && poster !== src) video.poster = poster;
      video.src = src;
      video.addEventListener('click', ev => ev.stopPropagation());
      cell.classList.add('is-video');
      cell.appendChild(video);
    } else {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = item.caption || item.filename || '画像';
      const thumb = _imageSrc(item, true);
      const original = _imageSrc(item, false);
      // 1枚だけの時は大きく出るので原寸、複数の時は縮小画像から（失敗したら原寸へ）
      const first = shown.length === 1 ? original : (thumb || original);
      let triedOriginal = first === original;
      img.addEventListener('error', () => {
        if (triedOriginal || !original) return;
        triedOriginal = true;
        img.src = original;
      });
      if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.() && window.MeldexPwaFileUrl?.applyToElement) {
        window.MeldexPwaFileUrl.applyToElement(img, first);
      } else {
        img.src = first;
      }
      img.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof openImagePropertyItemFromClick === 'function') openImagePropertyItemFromClick(items, idx, { ...options, sourceEl: img });
        else if (typeof openImagePropertyItemInViewer === 'function') openImagePropertyItemInViewer(item, options);
      });
      img.addEventListener('contextmenu', (ev) => {
        if (typeof showImagePropertyOpenMenu === 'function') showImagePropertyOpenMenu(ev, items, idx, { ...options, sourceEl: img });
      });
      cell.appendChild(typeof _setupAttachmentThumbDrag === 'function' ? _setupAttachmentThumbDrag(img, item) : img);
    }
    grid.appendChild(cell);
  });
  if (items.length > shown.length) {
    const more = document.createElement('span');
    more.className = 'db-card-image-more';
    more.textContent = '+' + (items.length - shown.length);
    grid.lastChild.appendChild(more);
  }
  root.appendChild(grid);
  return true;
}

// 同じ投稿者のアイコンは、取得に失敗した行でも別の行に保存済みならそれを使う
function _dbFeedAuthorIconIndex(entities, names, cols, ctx) {
  const index = new Map();
  if (!cols?.icon) return index;
  for (const name of names) {
    const row = entities[name] || {};
    const key = _dbFeedFirstText(row, cols.username, ctx).trim() || _dbFeedFirstText(row, cols.author, ctx).trim();
    if (!key || index.has(key)) continue;
    const items = _dbFeedPostImageItems(row, cols.icon, ctx);
    if (items.length) index.set(key, items);
  }
  return index;
}

function _dbFeedRenderPostArticle(article, ctx, dbPath, name, entityData, path, cols, iconIndex, feedCfg, cardProps, propTypes, avatarProp) {
  article.classList.add('db-feed-post');
  // カードの中身は表示列ポップアップの並び・表示どおり。名前・@ユーザー名・時刻は見出しの行、
  // 本文・訳・画像・その他の列はその並び順で下へ積む（2026-12-02）
  const shown = new Set(cardProps);
  const author = shown.has(cols.author) ? _dbFeedFirstText(entityData, cols.author, ctx).trim() : '';
  const username = shown.has(cols.username) ? _dbFeedFirstText(entityData, cols.username, ctx).trim() : '';
  const handle = username ? (username.startsWith('@') ? username : '@' + username) : '';
  if (avatarProp) {
    let icons = _dbFeedPostImageItems(entityData, avatarProp, ctx);
    if (!icons.length && avatarProp === cols.icon) {
      const authorKey = _dbFeedFirstText(entityData, cols.username, ctx).trim() || _dbFeedFirstText(entityData, cols.author, ctx).trim();
      icons = iconIndex.get(authorKey) || [];
    }
    article.appendChild(_dbFeedPostAvatar(icons, author || username || _dbTopicDisplayName(name, entityData)));
  } else {
    article.classList.add('is-no-avatar');
  }

  const main = document.createElement('div');
  main.className = 'db-feed-post-main';
  const header = document.createElement('div');
  header.className = 'db-feed-post-header';
  const nameEl = document.createElement('span');
  nameEl.className = 'db-feed-post-name';
  nameEl.textContent = author || username || (feedCfg.showEntryName !== false ? _dbTopicDisplayName(name, entityData) : '');
  if (nameEl.textContent) header.appendChild(nameEl);
  if (handle && handle !== nameEl.textContent) {
    const handleEl = document.createElement('span');
    handleEl.className = 'db-feed-post-handle';
    handleEl.textContent = handle;
    header.appendChild(handleEl);
  }
  const postedRaw = shown.has(cols.time) ? _dbFeedFirstText(entityData, cols.time, ctx).trim() : '';
  const postedMs = shown.has(cols.time) ? (Date.parse(postedRaw || '') || Date.parse(entityData?._created || '') || 0) : 0;
  if (postedMs && header.childElementCount) {
    const dot = document.createElement('span');
    dot.className = 'db-feed-post-dot';
    dot.textContent = '·';
    dot.setAttribute('aria-hidden', 'true');
    header.appendChild(dot);
  }
  const time = document.createElement('button');
  time.type = 'button';
  time.className = 'db-feed-post-time';
  time.dataset.e2eId = 'feed-post-open';
  time.title = (postedMs ? new Date(postedMs).toLocaleString('ja-JP') + ' — ' : '') + 'トピックを開く';
  time.textContent = postedMs ? _dbFeedRelativeTime(postedMs) : '開く';
  time.addEventListener('click', (ev) => {
    ev.stopPropagation();
    _dbOpenConfiguredEntity(path, name, ctx, time);
  });
  header.appendChild(time);
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'db-blog-feed-more';
  more.title = 'メニュー';
  more.setAttribute('aria-label', 'メニュー');
  more.innerHTML = typeof lucide === 'function' ? lucide('moreHorizontal', 14) : '…';
  more.addEventListener('click', (e) => { e.stopPropagation(); showDbCardContextMenu(e, dbPath, name); });
  header.appendChild(more);
  main.appendChild(header);

  const clamp = _dbFeedTextLineClamped(feedCfg);
  const headerProps = new Set([cols.author, cols.username, cols.time, avatarProp].filter(Boolean));
  const text = _dbFeedFirstText(entityData, cols.text, ctx);
  let propsDiv = null;
  for (const propName of cardProps) {
    if (headerProps.has(propName)) continue;
    if (propName === cols.text) {
      propsDiv = null;
      if (!text) continue;
      const body = document.createElement('div');
      body.className = 'db-feed-post-text' + (clamp ? ' is-line-clamped' : '');
      body.dataset.propName = propName;
      _dbFeedAppendPostText(body, text.replace(/\r\n?/g, '\n').replace(/\s+$/, ''));
      main.appendChild(body);
      continue;
    }
    if (propName === cols.translation) {
      propsDiv = null;
      const translation = _dbFeedFirstText(entityData, cols.translation, ctx).trim();
      if (!translation || (shown.has(cols.text) && translation === text.trim())) continue;
      const tr = document.createElement('div');
      tr.className = 'db-feed-post-translation';
      tr.dataset.propName = propName;
      const label = document.createElement('div');
      label.className = 'db-feed-post-translation-label';
      label.textContent = '日本語訳';
      const trText = document.createElement('div');
      trText.className = 'db-feed-post-text' + (clamp ? ' is-line-clamped' : '');
      _dbFeedAppendPostText(trText, translation);
      tr.append(label, trText);
      main.appendChild(tr);
      continue;
    }
    if (propName === cols.media) {
      propsDiv = null;
      _dbFeedAppendPostMedia(main, _dbFeedPostImageItems(entityData, cols.media, ctx), {
        entityPath: path, ctx, ptc: propTypes[cols.media], viewType: 'blog', propName: cols.media,
      });
      continue;
    }
    const ptc = propTypes[propName];
    if (ptc?.type === 'image') {
      const imageItems = _dbCardImageItemsFromValues(filterValues(entityData[propName] || [], undefined, ctx?.filter));
      if (imageItems.length) {
        _appendDbCardImagePreview(main, imageItems, {
          className: 'gallery-card-image-preview db-blog-feed-images', entityPath: path, ctx, ptc, viewType: 'blog',
          thumbCount: feedCfg.cardImageThumbCount, columns: feedCfg.cardImageThumbCount, propName,
        });
      }
      propsDiv = null;
      continue;
    }
    const row = _dbCardPropRow(dbPath, name, entityData, propName, ptc, ctx, { classPrefix: 'db-blog-feed', e2ePrefix: 'feed-property' });
    if (!row) continue;
    if (!propsDiv) {
      propsDiv = document.createElement('div');
      propsDiv.className = 'db-blog-feed-props';
      main.appendChild(propsDiv);
    }
    propsDiv.appendChild(row);
  }
  article.appendChild(main);
  // Xと同じく、本文のどこを押してもトピックを開く（リンク・画像・動画・ボタン・文字の選択中は除く）
  article.addEventListener('click', (ev) => {
    if (ev.target.closest?.('a,button,img,video,input,textarea,select,[contenteditable="true"],.db-blog-feed-props')) return;
    if (String(window.getSelection?.() || '').trim()) return;
    _dbOpenConfiguredEntity(path, name, ctx, article);
  });
}

function _renderDbBlog(container, ctx, dbPath, entities, names, visibleProps, propTypes, allProps) {
  const creationTime = name => Date.parse(entities[name]?._created || '') || 0;
  const sorted = getDbSortConfig(dbPath, { ctx })?.key
    ? names : names.slice().sort((a, b) => creationTime(b) - creationTime(a));
  ctx._lastEntityNames = sorted;
  if (!sorted.length) {
    if (typeof _dbRenderEmptyStateWithCreate === 'function') {
      _dbRenderEmptyStateWithCreate(container, 'fileText', 'トピックがありません', 'トピックを追加して開始してください', ctx);
    } else {
      renderEmptyState(container, 'fileText', 'トピックがありません', 'トピックを追加して開始してください');
    }
    return;
  }
  visibleProps = Array.isArray(visibleProps) ? visibleProps : [];
  propTypes = propTypes || {};
  const feedCfg = _getFeedConfig(dbPath, ctx);
  const postCols = _dbFeedPostColumns(Array.isArray(allProps) && allProps.length ? allProps : visibleProps);
  // ポストの形のシートの中心の列（見出しの名前・@ユーザー名・時刻と、本文・訳・画像）
  const postCore = postCols
    ? [postCols.author, postCols.username, postCols.time, postCols.text, postCols.translation, postCols.media].filter(Boolean)
    : [];
  // 表示列をまだ選んでいない時は、中心の列の後に従来の既定の追加列（先頭の列のうち中心とアイコン以外）を出す
  const defaultCardProps = postCols
    ? [...postCore, ..._galleryDefaultCardProps(visibleProps).filter(propName => !postCore.includes(propName) && propName !== postCols.icon)]
    : _galleryDefaultCardProps(visibleProps);
  let savedCardProps = Array.isArray(feedCfg.cardProps) ? feedCfg.cardProps : null;
  // 2026-12-02より前に保存した表示列は、中心の列を常に出す前提で追加の列だけを持つ。並び順を持つ形
  // （feedCardOrder: 2）で保存し直すまでは中心の列を先頭に補い、本文が消えないよう旧版と同じ見た目を保つ
  // （旧版は列を隠していても中心の列を出していたので、その間は隠した列でも中心の列は残す）
  const legacyPostLayout = !!postCols && feedCfg.feedCardOrder !== 2;
  if (legacyPostLayout && savedCardProps) {
    savedCardProps = [...postCore, ...savedCardProps.filter(propName => !postCore.includes(propName))];
  }
  const activeCardProps = (savedCardProps || defaultCardProps)
    .filter(propName => visibleProps.includes(propName) || (legacyPostLayout && postCore.includes(propName)));
  const imageProps = (Array.isArray(allProps) && allProps.length ? allProps : visibleProps)
    .filter(propName => propTypes[propName]?.type === 'image');
  const avatarProp = _dbFeedResolveAvatarProp(feedCfg, imageProps, postCols);
  const feed = document.createElement('div');
  feed.className = 'db-blog-feed';
  feed.dataset.e2eId = 'sheet-feed';
  if (postCols) feed.classList.add('is-post-feed');
  const iconIndex = postCols ? _dbFeedAuthorIconIndex(entities, sorted, postCols, ctx) : new Map();
  for (const name of sorted) {
    const entityData = entities[name] || {};
    const path = _entityPath(dbPath, name, ctx.pivotData);
    const article = document.createElement('article');
    article.className = 'db-blog-feed-item';
    article.dataset.entity = name;
    article.dataset.entityName = name;
    article.dataset.meldexEntityPath = path;
    article.style.setProperty('--db-card-prop-lines', String(feedCfg.cardPropLineCount));
    article.draggable = true;
    article.addEventListener('dragstart', (event) => {
      window.MeldexBoardTransfer?.setEntityDragData?.(event.dataTransfer, dbPath, name, path);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy';
    });
    article.addEventListener('pointerdown', () => _dbMarkCardViewActiveEntity(ctx, name));
    article.addEventListener('focusin', () => _dbMarkCardViewActiveEntity(ctx, name));
    article.addEventListener('contextmenu', (e) => { e.preventDefault(); showDbCardContextMenu(e, dbPath, name); });
    if (typeof addLongPressHandler === 'function') addLongPressHandler(article, (e) => showDbCardContextMenu(e, dbPath, name));
    if (postCols) {
      _dbFeedRenderPostArticle(article, ctx, dbPath, name, entityData, path, postCols, iconIndex, feedCfg, activeCardProps, propTypes, avatarProp);
      feed.appendChild(article);
      continue;
    }
    const header = document.createElement('div');
    header.className = 'db-blog-feed-header';
    const heading = document.createElement('h2');
    heading.className = 'db-blog-feed-heading';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'db-blog-feed-title';
    open.textContent = _dbTopicDisplayName(name, entityData);
    open.addEventListener('click', (ev) => {
      ev.stopPropagation();
      _dbOpenConfiguredEntity(path, name, ctx, open);
    });
    heading.appendChild(open);
    if (feedCfg.showEntryName) header.appendChild(heading);
    else header.classList.add('is-title-hidden');
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'db-blog-feed-more';
    more.title = 'メニュー';
    more.setAttribute('aria-label', 'メニュー');
    more.innerHTML = typeof lucide === 'function' ? lucide('moreHorizontal', 14) : '…';
    more.addEventListener('click', (e) => { e.stopPropagation(); showDbCardContextMenu(e, dbPath, name); });
    header.appendChild(more);
    article.appendChild(header);
    if (creationTime(name)) {
      const time = document.createElement('time');
      time.className = 'db-blog-feed-time';
      time.dateTime = new Date(creationTime(name)).toISOString();
      time.textContent = new Date(creationTime(name)).toLocaleString('ja-JP');
      article.appendChild(time);
    }
    let propsDiv = null;
    for (const propName of activeCardProps) {
      const ptc = propTypes[propName];
      if (ptc?.type === 'image') {
        propsDiv = null;
        const imageItems = _dbCardImageItemsFromValues(filterValues(entityData[propName] || [], undefined, ctx?.filter));
        if (imageItems.length) {
          _appendDbCardImagePreview(article, imageItems, {
            className: 'gallery-card-image-preview db-blog-feed-images',
            entityPath: path, ctx, ptc, viewType: 'blog',
            thumbCount: feedCfg.cardImageThumbCount,
            columns: feedCfg.cardImageThumbCount,
            propName,
          });
        }
        continue;
      }
      const row = _dbCardPropRow(dbPath, name, entityData, propName, ptc, ctx, { classPrefix: 'db-blog-feed', e2ePrefix: 'feed-property' });
      if (!row) continue;
      if (!propsDiv) {
        propsDiv = document.createElement('div');
        propsDiv.className = 'db-blog-feed-props';
        article.appendChild(propsDiv);
      }
      propsDiv.appendChild(row);
    }
    if (feedCfg.showBodyExcerpt) window.MeldexDbBodyExcerpt?.append(article, path);
    feed.appendChild(article);
  }
  container.replaceChildren(_buildFeedToolbar(dbPath, feedCfg, visibleProps, activeCardProps, ctx,
    postCols ? { props: imageProps, value: avatarProp } : null), feed);
}

function renderGallery(ctx) {
  ctx = ctx || _currentPaneState();
  const data = ctx.pivotData || state.pivotData;
  const container = _dbViewSurfaceEl(ctx, '.gallery-view', 'gallery-view');
  if (!container) {
    if (typeof showStatus === 'function') showStatus('シートのギャラリー表示領域を準備できませんでした。シートを開き直してください。', true);
    return;
  }
  container.style.display = 'flex';
  if (!data || !data.entities) { container.innerHTML = '<div style="padding:40px;text-align:center;color:var(--fg2);">データがありません</div>'; return; }

  const dbPath = ctx.dbPath || state.currentDbPath;
  const hiddenCols = getHiddenCols(dbPath, { ctx });
  const advFilters = getAdvancedFilters(dbPath, { ctx });
  const columnValueFilters = typeof getColumnValueFilters === 'function' ? getColumnValueFilters(dbPath, { ctx }) : {};
  const propTypes = getPropertyTypes(dbPath, ctx);
  const colOrder = getColOrder(dbPath, { ctx });
  const entitiesMap = data.entities;
  const entityNames = typeof _dbSortedEntityNames === 'function'
    ? _dbSortedEntityNames(data, dbPath, ctx, { applyAdvancedFilters: true, advFilters, columnValueFilters, propTypes })
    : Object.keys(entitiesMap)
      .filter(name => _dbEntityPassesAdvancedFilters(entitiesMap[name], advFilters, ctx?.filter)
        && (typeof _dbEntityPassesColumnValueFilters !== 'function'
          || _dbEntityPassesColumnValueFilters(name, entitiesMap[name], columnValueFilters, dbPath, ctx, ctx?.filter)))
      .sort();
  ctx._lastEntityNames = [...entityNames];
  if (ctx.viewMode === 'blog') {
    let feedProps = colOrder ? colOrder.filter(p => data.properties.includes(p)) : [...data.properties];
    data.properties.forEach(p => { if (!feedProps.includes(p)) feedProps.push(p); });
    if (typeof filterDeletedDbProperties === 'function') feedProps = filterDeletedDbProperties(dbPath, feedProps);
    _renderDbBlog(container, ctx, dbPath, entitiesMap, entityNames, feedProps.filter(p => !hiddenCols.includes(p)), propTypes, feedProps);
    return;
  }
  if (entityNames.length === 0) {
    if (typeof _dbRenderEmptyStateWithCreate === 'function') {
      _dbRenderEmptyStateWithCreate(container, 'layoutGrid', 'トピックがありません', 'トピックを追加して開始してください', ctx);
    } else {
      renderEmptyState(container, 'layoutGrid', 'トピックがありません', 'トピックを追加して開始してください');
    }
    return;
  }
  // colOrder適用（renderPivotと同じ順序ロジック）
  let orderedProps = colOrder ? colOrder.filter(p => data.properties.includes(p)) : [...data.properties];
  data.properties.forEach(p => { if (!orderedProps.includes(p)) orderedProps.push(p); });
  if (typeof filterDeletedDbProperties === 'function') orderedProps = filterDeletedDbProperties(dbPath, orderedProps);
  const visibleProps = orderedProps.filter(p => !hiddenCols.includes(p));
  const galleryCfg = _getGalleryConfig(dbPath, ctx);
  const activeCardProps = Array.isArray(galleryCfg.cardProps) ? galleryCfg.cardProps : _galleryDefaultCardProps(visibleProps);

  if (ctx?._galleryVirtualObserver) {
    try { ctx._galleryVirtualObserver.disconnect(); } catch {}
    ctx._galleryVirtualObserver = null;
  }

  const toolbar = _buildGalleryToolbar(dbPath, galleryCfg, visibleProps, activeCardProps, ctx);
  const grid = document.createElement('div');
  grid.className = 'gallery-grid';
  if (galleryCfg.thumbnailSizePx > 0) {
    grid.classList.add('db-fixed-content-thumbnail-grid');
    grid.style.setProperty('--db-content-thumbnail-size', galleryCfg.thumbnailSizePx + 'px');
  }

  const visiblePropsSet = new Set(visibleProps);
  const cardPropNames = Array.isArray(galleryCfg.cardProps)
    ? galleryCfg.cardProps.filter(propName => visiblePropsSet.has(propName))
    : _galleryDefaultCardProps(visibleProps);

  const buildGalleryCard = (entityName) => {
    const entityData = entitiesMap[entityName];
    const card = document.createElement('div');
    card.className = 'gallery-card';
    card.dataset.entity = entityName;
    card.dataset.entityName = entityName;
    card.dataset.meldexEntityPath = _entityPath(dbPath, entityName, ctx?.pivotData);
    card.draggable = true;
    card.addEventListener('dragstart', (event) => {
      window.MeldexBoardTransfer?.setEntityDragData?.(
        event.dataTransfer,
        dbPath,
        entityName,
        card.dataset.meldexEntityPath,
      );
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy';
    });
    card.addEventListener('pointerdown', () => _dbMarkCardViewActiveEntity(ctx, entityName));
    card.addEventListener('click', () => _dbOpenConfiguredEntity(_entityPath(dbPath, entityName), entityName, ctx));
    card.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      if (typeof _navPushWithViewState === 'function') _navPushWithViewState(ctx, entityName);
      _dbOpenConfiguredEntity(_entityPath(dbPath, entityName), entityName, ctx);
    });
    card.addEventListener('contextmenu', (e) => { e.preventDefault(); showDbCardContextMenu(e, dbPath, entityName); });
    if (typeof addLongPressHandler === 'function') {
      addLongPressHandler(card, (e) => showDbCardContextMenu(e, dbPath, entityName));
    }

    // タッチ用メニューボタン
    const moreBtn = document.createElement('span');
    moreBtn.className = 'card-more-btn';
    moreBtn.innerHTML = lucide('list', 12);
    moreBtn.title = 'メニュー';
    moreBtn.style.cssText = 'position:absolute;top:4px;right:4px;cursor:pointer;font-size:14px;color:var(--fg2);padding:2px 4px;border-radius:3px;z-index:5;';
    moreBtn.addEventListener('click', (e) => { e.stopPropagation(); showDbCardContextMenu(e, dbPath, entityName); });
    card.style.position = 'relative';
    card.style.setProperty('--db-card-prop-lines', String(galleryCfg.cardPropLineCount));
    if (galleryCfg.thumbnailSizePx > 0) {
      card.classList.add('db-fixed-content-thumbnail');
      card.style.setProperty('--db-content-thumbnail-size', galleryCfg.thumbnailSizePx + 'px');
    }
    card.appendChild(moreBtn);

    let title = null;
    if (galleryCfg.showEntryName !== false) {
      title = document.createElement('div');
      title.className = 'gallery-card-title';
      title.textContent = _dbTopicDisplayName(entityName, entityData);
      card.appendChild(title);
    }

    let shown = 0;
    let hasContentImage = false;
    let propsDiv = null;
    const currentPropsDiv = () => {
      if (!propsDiv) {
        propsDiv = document.createElement('div');
        propsDiv.className = 'gallery-card-props';
        card.appendChild(propsDiv);
      }
      return propsDiv;
    };
    const appendImageColumn = (propName) => {
      propsDiv = null;
      const vals = filterValues(entityData[propName] || [], undefined, ctx?.filter);
      const imageItems = _dbCardImageItemsFromValues(vals);
      if (!imageItems.length) {
        if (galleryCfg.showBodyExcerpt === true) return;
        const empty = document.createElement('span');
        empty.className = 'gallery-card-image-preview';
        empty.textContent = '画像を追加';
        _attachDbCardInlineEditor(empty, {
          dbPath, entityName, propName, propertyConfig: propTypes[propName] || {},
          values: entityData[propName] || [], entityData, ctx,
        });
        card.appendChild(empty);
        return;
      }
      hasContentImage = _appendDbCardImagePreview(card, imageItems, {
        className: 'gallery-card-image-preview',
        entityPath: _entityPath(dbPath, entityName, ctx?.pivotData), ctx, ptc: propTypes[propName], viewType: 'gallery',
        thumbCount: galleryCfg.cardImageThumbCount,
        columns: Math.min(2, galleryCfg.cardImageThumbCount),
        propName,
      }) || hasContentImage;
    };
    // 本文冒頭は画像が1枚も無い時だけ、トピック名の直後に出す（カンバンと同じ位置）。
    const hasAnyImage = cardPropNames.some(propName => propTypes[propName]?.type === 'image'
      && _dbCardImageItemsFromValues(filterValues(entityData[propName] || [], undefined, ctx?.filter)).length);
    if (galleryCfg.showBodyExcerpt === true && !hasAnyImage) {
      window.MeldexDbBodyExcerpt?.append(card, card.dataset.meldexEntityPath);
    }
    for (const propName of cardPropNames) {
      const ptcG = propTypes[propName];
      if (ptcG?.type === 'image') { appendImageColumn(propName); continue; }
      const propRow = _dbCardPropRow(dbPath, entityName, entityData, propName, ptcG, ctx);
      if (!propRow) continue;
      currentPropsDiv().appendChild(propRow);
      shown++;
    }
    void hasContentImage;

    // リレーション表示
    const allRelations = [];
    Object.values(entityData).forEach(vals => {
      if (!Array.isArray(vals)) return;
      vals.forEach(v => {
        if (v.relations && v.relations.length > 0) {
          v.relations.forEach(r => allRelations.push(r));
        }
      });
    });
    if (allRelations.length > 0) {
      const relDiv = document.createElement('div');
      relDiv.className = 'relation-links';
      relDiv.style.marginTop = '6px';
      allRelations.slice(0, 3).forEach(r => {
        const link = document.createElement('span');
        link.className = 'relation-link';
        link.textContent = (r.entity || '') + (r.role ? ' (' + r.role + ')' : '');
        link.dataset.dbPath = r.db_path || r.dbPath || r.database || dbPath;
        link.dataset.entityName = r.entity || '';
        link.addEventListener('click', (e) => { e.stopPropagation(); navigateToEntity(r.entity, link.dataset.dbPath || dbPath, ctx); });
        relDiv.appendChild(link);
      });
      card.appendChild(relDiv);
    }

    return card;
  };

  const GALLERY_VIRTUAL_THRESHOLD = 200;
  const GALLERY_INITIAL_BATCH = 120;
  const GALLERY_BATCH_STEP = 120;
  if (entityNames.length <= GALLERY_VIRTUAL_THRESHOLD || ctx?._dbDisableCardVirtualization === true) {
    const frag = document.createDocumentFragment();
    entityNames.forEach(entityName => frag.appendChild(buildGalleryCard(entityName)));
    grid.appendChild(frag);
  } else {
    let renderedCount = 0;
    const sentinel = document.createElement('button');
    sentinel.type = 'button';
    sentinel.className = 'gallery-virtual-sentinel';
    sentinel.dataset.e2eId = 'gallery-virtual-sentinel';
    sentinel.style.cssText = 'grid-column:1 / -1;padding:10px 14px;margin:8px 0;border:1px dashed var(--border);border-radius:6px;background:transparent;color:var(--fg2);font-size:12px;cursor:pointer;text-align:center;';
    const updateSentinelText = () => {
      const rem = Math.max(0, entityNames.length - renderedCount);
      sentinel.textContent = `さらに表示（残り ${rem.toLocaleString()} / 全 ${entityNames.length.toLocaleString()} 件）`;
    };
    const appendGalleryBatch = (batchSize = GALLERY_BATCH_STEP) => {
      if (renderedCount >= entityNames.length) return false;
      const end = Math.min(entityNames.length, renderedCount + batchSize);
      const frag = document.createDocumentFragment();
      const stubNames = [];
      for (let i = renderedCount; i < end; i++) {
        const nm = entityNames[i];
        if (data.entities?.[nm]?._stub === true) stubNames.push(nm);
        frag.appendChild(buildGalleryCard(nm));
      }
      if (stubNames.length && typeof window._dbRequestPivotWindowHydration === 'function') {
        window._dbRequestPivotWindowHydration(ctx, dbPath, stubNames);
      }
      renderedCount = end;
      if (sentinel.parentNode === grid) grid.insertBefore(frag, sentinel);
      else grid.appendChild(frag);
      if (renderedCount >= entityNames.length) {
        if (ctx?._galleryVirtualObserver) {
          try { ctx._galleryVirtualObserver.disconnect(); } catch {}
          ctx._galleryVirtualObserver = null;
        }
        sentinel.remove();
        return false;
      }
      updateSentinelText();
      return true;
    };
    grid.appendChild(sentinel);
    appendGalleryBatch(GALLERY_INITIAL_BATCH);
    sentinel.addEventListener('click', () => appendGalleryBatch(GALLERY_BATCH_STEP * 2));
    if (typeof IntersectionObserver === 'function') {
      const io = new IntersectionObserver((entries) => {
        if (entries.some(e => e.isIntersecting)) appendGalleryBatch(GALLERY_BATCH_STEP);
      }, { root: null, rootMargin: '800px 0px' });
      io.observe(sentinel);
      ctx._galleryVirtualObserver = io;
    }
    container.onscroll = () => {
      if (renderedCount >= entityNames.length) return;
      if (container.scrollTop + container.clientHeight + 800 >= container.scrollHeight) {
        appendGalleryBatch(GALLERY_BATCH_STEP);
      }
    };
  }

  container.innerHTML = '';
  container.appendChild(toolbar);
  container.appendChild(grid);
}

// リレーションエントリへのナビゲーション
/* ==============================
   カンバンビュー
   ============================== */
function getKanbanGroupBy(dbPath, ctx) {
  return getCurrentDbViewTypeSpecific(dbPath, 'kanban', { ctx })?.groupBy || '_status';
}
function setKanbanGroupBy(dbPath, prop, options = {}) {
  _saveCurrentDbViewField(dbPath, options.label || 'シート表示: カンバングループ', options.detail || prop || '', options, (v) => {
    if (!v.typeSpecific || typeof v.typeSpecific !== 'object' || Array.isArray(v.typeSpecific)) v.typeSpecific = {};
    if (!v.typeSpecific.kanban || typeof v.typeSpecific.kanban !== 'object' || Array.isArray(v.typeSpecific.kanban)) v.typeSpecific.kanban = {};
    v.typeSpecific.kanban.groupBy = prop;
  });
}

function _getKanbanConfig(dbPath, ctx) {
  const cfg = getCurrentDbViewTypeSpecific(dbPath, 'kanban', { ctx }) || {};
  const displayCfg = typeof _dbCardViewDisplayConfig === 'function'
    ? _dbCardViewDisplayConfig(cfg)
    : { cardImageThumbCount: 3, cardPropLineCount: 1 };
  return {
    groupBy: cfg.groupBy || '_status',
    visibleGroup: cfg.visibleGroup || null,
    groupOrders: cfg.groupOrders || {},
    showEntryName: cfg.showEntryName !== false,
    showBodyExcerpt: cfg.showBodyExcerpt === true,
    thumbnailSizePx: Number(cfg.thumbnailSizePx) || 0,
    cardProps: Object.prototype.hasOwnProperty.call(cfg, 'cardProps') && Array.isArray(cfg.cardProps) ? cfg.cardProps : null,
    ...displayCfg,
  };
}

function _setKanbanDisplayProps(dbPath, cfg, options = {}) {
  const next = {
    ...cfg,
    cardProps: Array.isArray(cfg.cardProps) ? cfg.cardProps : [],
    showEntryName: cfg.showEntryName !== false,
    ...(typeof _dbCardViewDisplayConfig === 'function' ? _dbCardViewDisplayConfig(cfg) : {}),
  };
  setCurrentDbViewTypeSpecific(dbPath, 'kanban', next, {
    ctx: options.ctx || null,
    historyLabel: options.label || 'シート表示: カンバン表示列',
    detail: options.detail || '',
    skipHistory: options.skipHistory === true,
  });
}

function _kanbanDefaultCardProps(visibleProps, groupByProp) {
  return (visibleProps || []).filter(propName => propName !== groupByProp).slice(0, 3);
}

function _renderKanbanCardProps(root, card, propNames, ctx, options = {}) {
  const dbPath = ctx?.dbPath || state.currentDbPath;
  const propTypes = dbPath && typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath) : {};
  let hasContentImage = false;
  propNames.forEach(propName => {
    const vals = filterValues(card.data[propName] || [], undefined, ctx?.filter);
    const ptc = propTypes[propName] || {};
    if (ptc?.type === 'image') {
      const imageItems = _dbCardImageItemsFromValues(vals);
      if (imageItems.length) {
        hasContentImage = _appendDbCardImagePreview(root, imageItems, {
          className: 'kanban-card-image-preview',
          entityPath: _entityPath(dbPath, card.name, ctx?.pivotData), ctx, ptc, viewType: 'kanban',
          propName,
          thumbCount: options.cardImageThumbCount,
        }) || hasContentImage;
      } else {
        if (options.contentFallback) return;
        const empty = document.createElement('span');
        empty.className = 'kanban-card-image-preview';
        empty.dataset.e2eId = ['kanban-card-property', dbPath, card.name, propName]
          .map(value => encodeURIComponent(String(value || ''))).join(':');
        empty.textContent = '画像を追加';
        _attachDbCardInlineEditor(empty, {
          dbPath, entityName: card.name, propName, propertyConfig: ptc, values: card.data[propName] || [],
          entityData: card.data, ctx,
        });
        root.appendChild(empty);
      }
      return;
    }
    const propRow = document.createElement('div');
    propRow.className = 'kanban-card-prop';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'kanban-card-prop-name';
    nameSpan.textContent = propName + ': ';
    propRow.appendChild(nameSpan);
    const valueHost = document.createElement('span');
    valueHost.className = 'kanban-card-prop-value';
    valueHost.dataset.e2eId = ['kanban-card-property', dbPath, card.name, propName]
      .map(value => encodeURIComponent(String(value || ''))).join(':');
    if (typeof _dbRichAppendValuePreview === 'function' && vals.length) {
      _dbRichAppendValuePreview(valueHost, vals);
    } else {
      valueHost.textContent = vals.map(v => v.value).join(', ') || '—';
    }
    propRow.appendChild(valueHost);
    _attachDbCardInlineEditor(valueHost, {
      dbPath, entityName: card.name, propName, propertyConfig: ptc, values: card.data[propName] || [],
      entityData: card.data, ctx,
    });
    root.appendChild(propRow);
  });
  return hasContentImage;
}

function _showKanbanDisplayPropsMenu(anchor, dbPath, cfg, props, ctx) {
  return _showDbCardPropsManager(anchor, {
    cfg: { ...cfg, showEntryName: cfg.showEntryName !== false },
    props,
    defaultCardProps: Array.isArray(cfg.cardProps) ? cfg.cardProps : _kanbanDefaultCardProps(props, cfg.groupBy),
    className: 'kanban-card-props-menu',
    e2eId: 'kanban-card-props-manager',
    save(next, detail) {
      _setKanbanDisplayProps(dbPath, { ...cfg, ...next }, { ctx, detail });
      renderKanban(ctx);
    },
  });
}

function _buildKanbanToolbar(dbPath, groupByProp, visibleProps, kanbanCfg, activeCardProps, ctx) {
  const toolbar = document.createElement('div');
  toolbar.className = 'db-card-view-toolbar kanban-card-view-toolbar';
  const label = document.createElement('span');
  label.className = 'chart-label';
  label.textContent = 'グループ化';
  toolbar.appendChild(label);

  const sel = document.createElement('select');
  sel.className = 'chart-select';
  sel.dataset.e2eId = 'kanban-group-by-select';
  sel.setAttribute('aria-label', 'カンバンのグループ化');
  const optStatus = document.createElement('option');
  optStatus.value = '_status'; optStatus.textContent = 'ステータス';
  if (groupByProp === '_status') optStatus.selected = true;
  sel.appendChild(optStatus);
  visibleProps.filter(p => _isKanbanGroupableProperty(dbPath, p)).forEach(p => {
    const opt = document.createElement('option');
    opt.value = p; opt.textContent = p;
    if (groupByProp === p) opt.selected = true;
    sel.appendChild(opt);
  });
  sel.onchange = () => { setKanbanGroupBy(dbPath, sel.value, { ctx }); renderKanban(ctx); };
  toolbar.appendChild(sel);

  const displayPropsBtn = document.createElement('button');
  displayPropsBtn.type = 'button';
  displayPropsBtn.className = 'tl-nav-btn db-card-view-toolbar-btn';
  displayPropsBtn.title = 'カードに表示する列';
  displayPropsBtn.dataset.e2eId = 'kanban-display-props';
  displayPropsBtn.innerHTML = (typeof lucide === 'function' ? lucide('listPlus', 12) + ' ' : '') + '表示列' + (activeCardProps.length ? ' (' + activeCardProps.length + ')' : '');
  displayPropsBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    _showKanbanDisplayPropsMenu(ev.currentTarget, dbPath, { ...kanbanCfg, groupBy: groupByProp, cardProps: activeCardProps }, visibleProps.filter(p => p !== groupByProp), ctx);
  });
  toolbar.appendChild(displayPropsBtn);
  return toolbar;
}

// カンバンのカード移動の後、動かしたトピック1件だけを取り直して手元のデータを差し替え、カンバンを描き直す。
// 差し替えられなかった時は false を返し、呼び出し側が従来どおりシートを読み直す。
async function _kanbanRefreshMovedCard(dbPath, ctx, entityName, propName) {
  try {
    const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || state.pivotData;
    if (!pivotData?.entities || pivotData.windowed_slice || typeof renderKanban !== 'function') return false;
    const current = pivotData.entities[entityName];
    if (!current || current._stub === true) return false;
    const pts = (typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : null) || {};
    if (Object.values(pts).some(cfg => cfg && ['rollup', 'multi-source-relation'].includes(cfg.type))) return false;
    if (propName !== '_status' && typeof _shouldReloadPivotAfterRelationChange === 'function'
        && _shouldReloadPivotAfterRelationChange(propName, pts[propName], [], { dbPath, ctx })) return false;
    const loadSeq = ctx?._dbLoadSeq;
    const filterParam = typeof getFilterParam === 'function' ? getFilterParam(ctx?.filter) : '';
    const slice = await apiPost('/pivot/window', { path: dbPath, status_filter: filterParam || null, entity_names: [entityName] });
    const livePivot = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || state.pivotData;
    // 取り直しの間に別のシートへ切り替わった・読み直しが始まった場合は、そちらが最新を表示する。
    if (ctx?.destroyed || livePivot !== pivotData || ctx?._dbLoadSeq !== loadSeq) return true;
    const fresh = slice?.entities?.[entityName];
    if (!fresh || typeof fresh !== 'object' || pivotData.entities[entityName] !== current) return false;
    if (current._id && fresh._id && current._id !== fresh._id) return false;
    const single = { entities: { [entityName]: fresh } };
    if (typeof _stampPivotValueEntityPaths === 'function') _stampPivotValueEntityPaths(dbPath, single);
    window.GbDbEntryIdentity?.registerPivot?.(dbPath, single);
    // 行の入れ物は替えない（同じ行を参照している他の面にも届く）。
    Object.keys(current).forEach(key => { if (!key.startsWith('_') && !Object.prototype.hasOwnProperty.call(fresh, key)) delete current[key]; });
    Object.keys(fresh).forEach(key => { current[key] = fresh[key]; });
    if (typeof _dbRecordLoadedCellBases === 'function') _dbRecordLoadedCellBases(current);
    renderKanban(ctx);
    return true;
  } catch (_) {
    return false;
  }
}

function renderKanban(ctx) {
  ctx = ctx || _currentPaneState();
  const data = ctx.pivotData || state.pivotData;
  const container = _dbViewSurfaceEl(ctx, '.kanban-view', 'kanban-view');
  if (!container) {
    if (typeof showStatus === 'function') showStatus('シートのカンバン表示領域を準備できませんでした。シートを開き直してください。', true);
    return;
  }
  container.style.display = 'flex';
  if (!data || !data.entities) { container.innerHTML = '<div style="padding:40px;text-align:center;color:var(--fg2);">データがありません</div>'; return; }

  const dbPath = ctx.dbPath || state.currentDbPath;
  const entitiesMap = data.entities;
  const advFilters = getAdvancedFilters(dbPath, { ctx });
  const columnValueFilters = typeof getColumnValueFilters === 'function' ? getColumnValueFilters(dbPath, { ctx }) : {};
  const propTypes = getPropertyTypes(dbPath, ctx);
  const entityNames = typeof _dbSortedEntityNames === 'function'
    ? _dbSortedEntityNames(data, dbPath, ctx, { applyAdvancedFilters: true, advFilters, columnValueFilters, propTypes })
    : Object.keys(entitiesMap)
      .filter(name => _dbEntityPassesAdvancedFilters(entitiesMap[name], advFilters, ctx?.filter)
        && (typeof _dbEntityPassesColumnValueFilters !== 'function'
          || _dbEntityPassesColumnValueFilters(name, entitiesMap[name], columnValueFilters, dbPath, ctx, ctx?.filter)))
      .sort();
  ctx._lastEntityNames = [...entityNames];
  if (entityNames.length === 0) {
    if (typeof _dbRenderEmptyStateWithCreate === 'function') {
      _dbRenderEmptyStateWithCreate(container, 'columns', 'トピックがありません', 'トピックを追加して開始してください', ctx);
    } else {
      renderEmptyState(container, 'columns', 'トピックがありません', 'トピックを追加して開始してください');
    }
    return;
  }
  const hiddenCols = getHiddenCols(dbPath, { ctx });
  const colOrder = getColOrder(dbPath, { ctx });
  let orderedProps = colOrder ? colOrder.filter(p => data.properties.includes(p)) : [...data.properties];
  data.properties.forEach(p => { if (!orderedProps.includes(p)) orderedProps.push(p); });
  if (typeof filterDeletedDbProperties === 'function') orderedProps = filterDeletedDbProperties(dbPath, orderedProps);
  const visibleProps = orderedProps.filter(p => !hiddenCols.includes(p));
  const kanbanCfg = _getKanbanConfig(dbPath, ctx);
  let groupByProp = kanbanCfg.groupBy || getKanbanGroupBy(dbPath, ctx);
  if (groupByProp !== '_status' && !_isKanbanGroupableProperty(dbPath, groupByProp)) {
    groupByProp = '_status';
    setKanbanGroupBy(dbPath, groupByProp, { ctx, skipHistory: true });
  }

  // グループ化: ステータスまたはSelect型プロパティで分類
  const columns = new Map();

  if (groupByProp === '_status') {
    // ステータスベースのカンバン
    const statusDefs = _kanbanStatusDefs(dbPath);
    statusDefs.forEach(st => columns.set(st.name, []));

    entityNames.forEach(entityName => {
      const entityData = entitiesMap[entityName];
      const mainStatus = _kanbanEntityMainStatus(entityData, dbPath);
      if (!columns.has(mainStatus)) columns.set(mainStatus, []);
      columns.get(mainStatus).push({ name: entityName, data: entityData, status: mainStatus });
    });
  } else {
    // プロパティベースのカンバン
    // 選択肢は、カードが1枚も無くても列として出す（そこへカードを移せるように。2026-11-21 ユーザー決定）。
    const groupOptions = Array.isArray(propTypes?.[groupByProp]?.options) ? propTypes[groupByProp].options : [];
    groupOptions.forEach(option => {
      const key = String(option && typeof option === 'object' ? (option.value ?? option.name ?? '') : (option ?? '')).trim();
      if (key && !columns.has(key)) columns.set(key, []);
    });
    entityNames.forEach(entityName => {
      const entityData = entitiesMap[entityName];
      const vals = filterValues(entityData[groupByProp] || [], undefined, ctx?.filter);
      const groupKey = vals.length > 0 ? vals[0].value : '(未設定)';
      if (!columns.has(groupKey)) columns.set(groupKey, []);
      columns.get(groupKey).push({ name: entityName, data: entityData, groupValue: groupKey });
    });
  }

  const activeCardProps = Array.isArray(kanbanCfg.cardProps) ? kanbanCfg.cardProps : _kanbanDefaultCardProps(visibleProps, groupByProp);
  const toolbar = _buildKanbanToolbar(dbPath, groupByProp, visibleProps, kanbanCfg, activeCardProps, ctx);

  // ボード描画
  const board = document.createElement('div');
  board.className = 'kanban-board';
  if (kanbanCfg.thumbnailSizePx > 0) {
    board.classList.add('db-fixed-content-thumbnail-grid');
    board.style.setProperty('--db-content-thumbnail-size', kanbanCfg.thumbnailSizePx + 'px');
  }

  const statusColors = new Map(_kanbanStatusDefs(dbPath).map(st => [st.name, st.color]));

  const groupKeys = _dbOrderedGroupKeys([...columns.keys()], kanbanCfg.groupOrders[groupByProp] || propTypes[groupByProp]?.tagOrder);
  const groupFilter = document.createElement('select');
  groupFilter.className = 'chart-select';
  groupFilter.dataset.e2eId = 'kanban-group-filter';
  groupFilter.setAttribute('aria-label', '表示するグループ');
  groupFilter.add(new Option('すべてのグループ', ''));
  groupKeys.forEach((key, index) => groupFilter.add(new Option(String(key), String(index))));
  toolbar.insertBefore(groupFilter, toolbar.querySelector('[data-e2e-id="kanban-display-props"]'));
  const selectedGroup = kanbanCfg.visibleGroup;
  const savedIndex = selectedGroup?.by === groupByProp ? groupKeys.indexOf(selectedGroup.key) : -1;
  groupFilter.value = savedIndex < 0 ? '' : String(savedIndex);
  groupFilter.onchange = () => {
    const restoreFocus = document.activeElement === groupFilter;
    const key = groupFilter.value === '' ? undefined : groupKeys[Number(groupFilter.value)];
    const current = getCurrentDbViewTypeSpecific(dbPath, 'kanban', { ctx }) || {};
    const next = { ...current };
    if (key === undefined) delete next.visibleGroup;
    else next.visibleGroup = { by: groupByProp, key };
    setCurrentDbViewTypeSpecific(dbPath, 'kanban', next, {
      ctx, historyLabel: 'シート表示: カンバンの表示グループ',
      detail: key === undefined ? 'すべてのグループ' : String(key),
    });
    renderKanban(ctx);
    if (restoreFocus) container.querySelector('[data-e2e-id="kanban-group-filter"]')?.focus({ preventScroll: true });
  };
  if (Array.isArray(ctx?._kanbanVirtualObservers)) {
    ctx._kanbanVirtualObservers.forEach(io => { try { io.disconnect(); } catch {} });
  }
  ctx._kanbanVirtualObservers = [];
  const kanbanVisiblePropsSet = new Set(visibleProps);
  const kanbanCardPropNames = Array.isArray(kanbanCfg.cardProps)
    ? kanbanCfg.cardProps.filter(propName => kanbanVisiblePropsSet.has(propName) && propName !== groupByProp)
    : _kanbanDefaultCardProps(visibleProps, groupByProp);
  const isMassiveKanban = entityNames.length > 300;
  const KANBAN_COL_VIRTUAL_THRESHOLD = isMassiveKanban ? 50 : 160;
  const KANBAN_INITIAL_BATCH = isMassiveKanban ? 50 : 100;
  const KANBAN_BATCH_STEP = 100;

  const visibleGroupKeys = savedIndex < 0 ? groupKeys : [groupKeys[savedIndex]];
  visibleGroupKeys.forEach(colKey => {
    const cards = columns.get(colKey);
    const col = document.createElement('div');
    col.className = 'kanban-column';
    col.dataset.reorderKey = colKey;

    // カラムヘッダー
    const colHeader = document.createElement('div');
    colHeader.className = 'kanban-column-header';
    _dbBindReorderHandle(colHeader, {
      label: colKey, key: colKey, root: board, selector: '.kanban-column', axis: 'x', keys: () => groupKeys,
      disabled: () => savedIndex >= 0 || board.dataset.reorderSaving === '1',
      commit: async next => {
        if (board.dataset.reorderSaving === '1') return;
        board.dataset.reorderSaving = '1';
        const nodes = new Map([...board.children].map(node => [node.dataset.reorderKey, node]));
        next.forEach(key => window.GBPaneKeepAlive?.move ? GBPaneKeepAlive.move(board, nodes.get(key)) : board.appendChild(nodes.get(key)));
        const cfg = JSON.parse(JSON.stringify(getDbViewConfig(dbPath)));
        const view = _getCurrentDbViewConfigEntryFromConfig(cfg, { ctx });
        if (!view) return;
        if (!view.typeSpecific) view.typeSpecific = {};
        const specific = view.typeSpecific.kanban || {};
        view.typeSpecific.kanban = { ...specific, groupOrders: { ...specific.groupOrders, [groupByProp]: next } };
        try {
          const saved = await saveDbViewConfigImmediate(dbPath, cfg, {
            ctx, historyLabel: 'カンバンのグループを並べ替え', onRestore: () => renderKanban(ctx),
          });
          if (!saved) throw new Error('保存できませんでした');
          groupKeys.splice(0, groupKeys.length, ...next);
          colHeader.focus({ preventScroll: true });
        } catch (error) {
          groupKeys.forEach(key => window.GBPaneKeepAlive?.move ? GBPaneKeepAlive.move(board, nodes.get(key)) : board.appendChild(nodes.get(key)));
          showStatus('グループの並べ替えを保存できませんでした: ' + (error?.message || error), true);
        } finally { delete board.dataset.reorderSaving; }
      },
    });
    let optionHeaderColor = '';
    if (groupByProp === '_status') {
      const dot = document.createElement('span');
      dot.className = 'kanban-dot';
      dot.style.background = statusColors.get(colKey) || (typeof _getStatusColor === 'function' ? _getStatusColor(colKey, dbPath) : '#888');
      colHeader.appendChild(dot);
    } else if (typeof createDbOptionColorDot === 'function' && typeof getDbOptionColor === 'function') {
      const groupPtc = propTypes[groupByProp];
      if (groupPtc && (groupPtc.type === 'select' || groupPtc.type === 'multi-select')) {
        // セル・チップと同じ解決順（書式の背景色 → 選択肢の色）。以前は選択肢の色だけを見ており、
        // 書式で背景色を付けた選択肢のグループが無色になっていた。
        optionHeaderColor = (typeof getDbOptionStyle === 'function' ? getDbOptionStyle(groupPtc, colKey)?.bgColor : '')
          || getDbOptionColor(groupPtc, colKey);
        const optionDot = createDbOptionColorDot(optionHeaderColor);
        if (optionDot) { optionDot.classList.add('kanban-dot'); colHeader.appendChild(optionDot); }
      }
    }
    if (typeof applyDbOptionHeaderColor === 'function') applyDbOptionHeaderColor(colHeader, optionHeaderColor);
    if (typeof applyDbOptionKanbanColumnColor === 'function') applyDbOptionKanbanColumnColor(col, optionHeaderColor);
    const colTitle = document.createElement('span');
    colTitle.textContent = colKey;
    colHeader.appendChild(colTitle);
    const countBadge = document.createElement('span');
    countBadge.className = 'kanban-count';
    countBadge.textContent = cards.length;
    colHeader.appendChild(countBadge);
    col.appendChild(colHeader);

    // カラムボディ（カード一覧 + D&Dドロップ先）
    const colBody = document.createElement('div');
    colBody.className = 'kanban-column-body';
    colBody.dataset.column = colKey;

    // D&D: ドロップ先
    colBody.addEventListener('dragover', (e) => { e.preventDefault(); colBody.classList.add('drag-over'); });
    colBody.addEventListener('dragleave', () => colBody.classList.remove('drag-over'));
    colBody.addEventListener('drop', async (e) => {
      e.preventDefault();
      colBody.classList.remove('drag-over');
      const entityName = e.dataTransfer.getData('text/x-kanban-entity');
      if (!entityName) return;

      // ロックチェック（プロパティベースのグループ化の場合）
      if (groupByProp !== '_status') {
        const lockMsg = checkColumnEditable(dbPath, groupByProp);
        if (lockMsg) { showStatus(lockMsg); return; }
      }

      if (groupByProp === '_status') {
        // ステータスベース: 代表候補だけを変更し、案/ボツなどの別候補を巻き込まない
        const entityData = entitiesMap[entityName];
        const statusWriteOps = [];
        const autoFillOps = [];
        try {
          const statusTargets = _kanbanStatusMoveTargets(entityData, dbPath);
          for (const target of statusTargets) {
            if (target.old === colKey) continue;
            await _apiPutValue(target.ref, { new_status: colKey });
            statusWriteOps.push(target);
            if (typeof _autoFillOnStatusChange === 'function') {
              const entityPath = _entityPath(dbPath, entityName);
              const ops = await _autoFillOnStatusChange(entityPath, target.propName, colKey, dbPath, { ctx });
              if (Array.isArray(ops)) autoFillOps.push(...ops);
            }
          }
        } catch(err) {
          await _rollbackKanbanStatusMove(statusWriteOps, autoFillOps);
          showStatus('ステータス更新に失敗: ' + (err.message || err), true);
          await selectDatabase(dbPath, ctx);
          return;
        }
        if (statusWriteOps.length > 0) {
          historyPush('カンバン移動: ' + entityName + ' → ' + colKey,
            async () => {
              if (typeof _undoAutoFillStatusOps === 'function') await _undoAutoFillStatusOps(autoFillOps);
              for (const s of [...statusWriteOps].reverse()) { try { await _apiPutValue(s.ref, { new_status: s.old }); } catch {} }
              await selectDatabase(dbPath, ctx);
            },
            async () => {
              for (const s of statusWriteOps) { try { await _apiPutValue(s.ref, { new_status: colKey }); } catch {} }
              if (typeof _redoAutoFillStatusOps === 'function') await _redoAutoFillStatusOps(autoFillOps);
              await selectDatabase(dbPath, ctx);
            },
            _dbScope(dbPath)
          );
        }
      } else {
        // プロパティベース: 該当プロパティの採用値を変更
        const entityData = entitiesMap[entityName];
        const rawVals = entityData[groupByProp] || [];
        // 案/ボツの先頭候補を書き換えないよう、採用/掲載済みの代表候補だけを対象にする
        const target = _kanbanAdoptedValueForWrite(rawVals);
        if (target) {
          const oldVal = target.value || '';
          try {
            if (colKey === '(未設定)') {
              const ok = await (typeof cfConfirm === 'function'
                ? cfConfirm(`「${entityName}」の「${groupByProp}」を未設定にします。\n\n現在の値は削除されますが、元に戻せるよう履歴へ記録します。続行しますか？`)
                : Promise.resolve(window.confirm(`「${entityName}」の値を未設定にしますか？`)));
              if (!ok) return;
              const oldStatus = target.status || '採用';
              const oldNote = target.note || '';
              const oldRichHtml = target.rich_html || '';
              const oldRelations = Array.isArray(target.relations) ? JSON.parse(JSON.stringify(target.relations)) : [];
              const oldPublishedIn = Array.isArray(target.published_in) ? JSON.parse(JSON.stringify(target.published_in)) : [];
              const entityPath = _entityPath(dbPath, entityName);
              let currentRef = { file: target.file, entry_path: entityPath, property: target.property || groupByProp, candidate_id: target?.candidate_id, entry_id: target?.entry_id, candidate_index: target.candidate_index };
              await _apiPutValue(target, { _delete: true });
              historyPush('カンバン移動: ' + entityName,
                async () => {
                  const result = await _apiPostValue(entityPath, groupByProp, oldVal, oldStatus, oldNote, oldRichHtml, {
                    relations: oldRelations,
                    published_in: oldPublishedIn,
                    created: target.created || '',
                  });
                  currentRef = { file: result?.path || result?.file || currentRef.file, entry_path: entityPath, property: result?.property || groupByProp, candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result?.candidate_index };
                  await selectDatabase(dbPath, ctx);
                },
                async () => { await _apiPutValue(currentRef, { _delete: true }); await selectDatabase(dbPath, ctx); },
                _dbScope(dbPath)
              );
            } else {
              await _apiPutValue(target, { new_value: colKey });
              _dbUndoValue('カンバン移動: ' + entityName, target, oldVal, colKey);
            }
          } catch(err) {
            showStatus('値の更新に失敗: ' + (err.message || err), true);
            await selectDatabase(dbPath, ctx);
            return;
          }
        } else {
          // 値が存在しない場合は新規に採用値を追加
          if (colKey !== '(未設定)') {
            try {
              const entityPath = _entityPath(dbPath, entityName);
              const result = await _apiPostValue(entityPath, groupByProp, colKey, '採用', '');
              let createdRef = { file: result?.path || result?.file, entry_path: entityPath, property: result?.property || groupByProp, candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result?.candidate_index };
              if (createdRef.file) {
                historyPush('カンバン移動: ' + entityName,
                  async () => { await _apiPutValue(createdRef, { _delete: true }); await selectDatabase(dbPath, ctx); },
                  async () => {
                    const redo = await _apiPostValue(entityPath, groupByProp, colKey, '採用', '');
                    createdRef = { file: redo?.path || redo?.file || createdRef.file, entry_path: entityPath, property: redo?.property || groupByProp, candidate_id: redo?.candidate_id, entry_id: redo?.entry_id, candidate_index: redo?.candidate_index };
                    await selectDatabase(dbPath, ctx);
                  },
                  _dbScope(dbPath)
                );
              }
            } catch(err) { showStatus('値の更新に失敗: ' + (err.message || err), true); await selectDatabase(dbPath, ctx); return; }
          }
        }
      }
      showStatus(entityName + ' → ' + colKey);
      // カードを1枚動かしただけでシート全体を読み直さない。動かしたトピックだけ取り直して、手元のデータからカンバンを描き直す。
      // 他のトピックや計算列へ波及しうるシートだけ、従来どおり全体を読み直す。
      if (!await _kanbanRefreshMovedCard(dbPath, ctx, entityName, groupByProp)) selectDatabase(dbPath, ctx);
    });

    // カード描画
    const buildKanbanCard = (card) => {
      const cardEl = document.createElement('div');
      cardEl.className = 'kanban-card';
      cardEl.dataset.entity = card.name;
      cardEl.dataset.entityName = card.name;
      cardEl.dataset.meldexEntityPath = _entityPath(dbPath, card.name, ctx?.pivotData);
      cardEl.draggable = true;

      // D&D: ドラッグ開始
      cardEl.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/x-kanban-entity', card.name);
        window.MeldexBoardTransfer?.setEntityDragData?.(
          e.dataTransfer,
          dbPath,
          card.name,
          cardEl.dataset.meldexEntityPath,
        );
        e.dataTransfer.effectAllowed = 'copyMove';
        cardEl.classList.add('dragging');
      });
      cardEl.addEventListener('dragend', () => cardEl.classList.remove('dragging'));

      // クリック: サイドバーに詳細表示
      cardEl.addEventListener('click', () => _dbOpenConfiguredEntity(_entityPath(dbPath, card.name), card.name, ctx));
      cardEl.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        if (typeof _navPushWithViewState === 'function') _navPushWithViewState(ctx, card.name);
        _dbOpenConfiguredEntity(_entityPath(dbPath, card.name), card.name, ctx);
      });
      cardEl.addEventListener('contextmenu', (e) => { e.preventDefault(); showDbCardContextMenu(e, dbPath, card.name); });
      if (typeof addLongPressHandler === 'function') {
        addLongPressHandler(cardEl, (e) => showDbCardContextMenu(e, dbPath, card.name));
      }

      // タッチ用メニューボタン
      const moreBtn = document.createElement('span');
      moreBtn.className = 'card-more-btn';
      moreBtn.innerHTML = lucide('list', 12);
      moreBtn.title = 'メニュー';
      moreBtn.style.cssText = 'position:absolute;top:4px;right:4px;cursor:pointer;font-size:14px;color:var(--fg2);padding:2px 4px;border-radius:3px;z-index:5;';
      moreBtn.addEventListener('click', (e) => { e.stopPropagation(); showDbCardContextMenu(e, dbPath, card.name); });
      cardEl.style.position = 'relative';
      cardEl.style.setProperty('--db-card-prop-lines', String(kanbanCfg.cardPropLineCount));
      if (kanbanCfg.thumbnailSizePx > 0) {
        cardEl.classList.add('db-fixed-content-thumbnail');
        cardEl.style.setProperty('--db-content-thumbnail-size', kanbanCfg.thumbnailSizePx + 'px');
      }
      cardEl.appendChild(moreBtn);

      if (kanbanCfg.showEntryName !== false) {
        const title = document.createElement('div');
        title.className = 'kanban-card-title';
        title.textContent = _dbTopicDisplayName(card.name, card.data);
        cardEl.appendChild(title);
      }

      const propsDiv = document.createElement('div');
      propsDiv.className = 'kanban-card-props';
      const hasContentImage = _renderKanbanCardProps(propsDiv, card, kanbanCardPropNames, ctx, {
        cardImageThumbCount: kanbanCfg.cardImageThumbCount,
        contentFallback: kanbanCfg.showBodyExcerpt === true,
      });
      if (kanbanCfg.showBodyExcerpt === true && !hasContentImage) {
        window.MeldexDbBodyExcerpt?.append(cardEl, _entityPath(dbPath, card.name, ctx?.pivotData));
      }
      cardEl.appendChild(propsDiv);

      return cardEl;
    };

    if (cards.length <= KANBAN_COL_VIRTUAL_THRESHOLD || ctx?._dbDisableCardVirtualization === true) {
      const frag = document.createDocumentFragment();
      cards.forEach(card => frag.appendChild(buildKanbanCard(card)));
      colBody.appendChild(frag);
    } else {
      let renderedCount = 0;
      const sentinel = document.createElement('button');
      sentinel.type = 'button';
      sentinel.className = 'kanban-virtual-sentinel';
      sentinel.dataset.e2eId = 'kanban-virtual-sentinel';
      sentinel.style.cssText = 'width:100%;padding:8px 10px;margin-top:6px;border:1px dashed var(--border);border-radius:6px;background:transparent;color:var(--fg2);font-size:12px;cursor:pointer;text-align:center;';
      const updateSentinelText = () => {
        const rem = Math.max(0, cards.length - renderedCount);
        sentinel.textContent = `さらに表示（残り ${rem.toLocaleString()} / ${cards.length.toLocaleString()} 件）`;
      };
      const appendKanbanBatch = (batchSize = KANBAN_BATCH_STEP) => {
        if (renderedCount >= cards.length) return false;
        const end = Math.min(cards.length, renderedCount + batchSize);
        const frag = document.createDocumentFragment();
        for (let i = renderedCount; i < end; i++) {
          frag.appendChild(buildKanbanCard(cards[i]));
        }
        renderedCount = end;
        if (sentinel.parentNode === colBody) colBody.insertBefore(frag, sentinel);
        else colBody.appendChild(frag);
        if (renderedCount >= cards.length) {
          sentinel.remove();
          return false;
        }
        updateSentinelText();
        return true;
      };
      colBody.appendChild(sentinel);
      appendKanbanBatch(KANBAN_INITIAL_BATCH);
      sentinel.addEventListener('click', () => appendKanbanBatch(KANBAN_BATCH_STEP * 2));
      if (typeof IntersectionObserver === 'function') {
        const io = new IntersectionObserver((entries) => {
          if (entries.some(e => e.isIntersecting)) appendKanbanBatch(KANBAN_BATCH_STEP);
        }, { root: colBody, rootMargin: '600px 0px' });
        io.observe(sentinel);
        ctx._kanbanVirtualObservers.push(io);
      }
      colBody.addEventListener('scroll', () => {
        if (renderedCount >= cards.length) return;
        if (colBody.scrollTop + colBody.clientHeight + 600 >= colBody.scrollHeight) {
          appendKanbanBatch(KANBAN_BATCH_STEP);
        }
      }, { passive: true });
    }

    col.appendChild(colBody);
    board.appendChild(col);
  });

  container.innerHTML = '';
  container.appendChild(toolbar);
  container.appendChild(board);
}


// 表・カンバン・ギャラリーの描画1回の間、表示設定の読み取りを使い回す（gb-sheet-view-config.js）。
(function wrapDbRenderersWithViewConfigMemo() {
  if (typeof _withDbViewConfigReadMemo !== 'function') return;
  ['renderPivot', 'renderKanban', 'renderGallery', '_renderCurrentDbView', 'loadSavedView'].forEach((name) => {
    const inner = globalThis[name];
    if (typeof inner !== 'function' || inner.__meldexViewConfigMemo) return;
    const wrapped = function (...args) {
      return _withDbViewConfigReadMemo(() => inner.apply(this, args));
    };
    wrapped.__meldexViewConfigMemo = true;
    wrapped.__meldexInner = inner;
    globalThis[name] = wrapped;
  });
})();

/* ==============================
   タイムラインビュー
   ============================== */
