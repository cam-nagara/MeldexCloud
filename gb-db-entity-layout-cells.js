/* gb-db-entity-layout-cells.js: エントリレイアウトのセル内容の描画とセル設定UI。
   - field: 列キャプション（ユーザー設定アイコン or 列タイプアイコン + 列名）+ 値（列一覧と同じ
     既存の値エディタ createTypedValueElement / createValueElement を共通ヘルパー経由で再利用）。
   - label: 自由テキスト（編集モードでダブルクリックすると直接編集）。
   - divider: 罫線（縦横はセルの縦横比で自動判定。色は設定で変更可）。
   - image: アップロード画像（/media/upload、シートの添付フォルダへ保存）または
     アイコンセット（GBIconAssets の Lucide/Noto絵文字）。HTML書き出しの embedImages() と
     噛み合うよう、常に <img> タグとして描画する（アイコンはSVGデータURIへラスタライズ）。
   - セルの文字書式は既存の汎用書式ポップアップ（openFormatPopup）をそのまま流用する。
   - 配色テーマ: レイアウト単位の --el-* ローカルCSS変数。未設定時は Meldex 現在のテーマへ
     追従する（var() フォールバック）。ユーザーが色を選んだトークンだけ固定される。
   - 編集モード中はセル内容を不活性にし、ドラッグ操作と値編集が競合しないようにする（CSS側）。
   chart セルは Phase D で追加する。 */
'use strict';

/* 列のキャプション用アイコンHTML。ユーザーが列に設定したアイコン（property_types[prop].icon、
   GBIconAssets の spec 文字列）があればそれを優先し、無ければ列タイプのアイコンを出す。 */
function _elPropIconHtml(propName, propTypes, size) {
  const px = size || 14;
  const userIcon = propTypes?.[propName]?.icon;
  if (userIcon && typeof GBIconAssets !== 'undefined' && GBIconAssets?.render) {
    return '<span class="el-prop-icon" aria-hidden="true">' + GBIconAssets.render(userIcon, px) + '</span>';
  }
  if (typeof lucide === 'function' && typeof getPropertyTypeIcon === 'function') {
    return '<span class="el-prop-icon" aria-hidden="true">'
      + lucide(getPropertyTypeIcon(propTypes?.[propName]?.type), px) + '</span>';
  }
  return '';
}

async function _elRefreshFormValueHistory(ctx, propName, snapshot) {
  const runtime = globalThis.MeldexDbFormRuntime;
  if (typeof runtime?.historyScope !== 'function') return ctx.rerender?.();
  const normalize = path => String(path || '').replace(/\\/g, '/');
  const entryId = data => String(data?.entry_id || data?.id || Object.values(data?.properties || {})
    .flatMap(values => Array.isArray(values) ? values : []).find(value => value?.entry_id)?.entry_id || '');
  const ownValues = data => Object.prototype.hasOwnProperty.call(data?.properties || {}, propName) ? data.properties[propName] : undefined;
  const scope = runtime.historyScope(ctx), id = entryId(ctx.data);
  const matches = live => {
    if (!live || live.editMode || runtime.historyScope(live) !== scope) return false;
    if (!scope && normalize(live.dbPath) !== normalize(ctx.dbPath)) return false;
    const currentId = entryId(live.data);
    return id && currentId ? id === currentId : normalize(live.entityPath) === normalize(ctx.entityPath);
  };
  for (const canvas of document.querySelectorAll('.el-canvas')) {
    const live = canvas._elContext;
    if (!canvas.isConnected || !live?.grid?.isConnected || !matches(live)) continue;
    const before = JSON.stringify(ownValues(live.data));
    const usableSnapshot = snapshot && normalize(snapshot.path) === normalize(live.entityPath)
      && (!entryId(live.data) || entryId(snapshot) === entryId(live.data))
      && snapshot.properties && Number.isInteger(snapshot.revision) && snapshot.revision >= Number(live.data?.revision || 0);
    const fresh = usableSnapshot ? snapshot
      : await apiFetch('/entity?path=' + encodeURIComponent(live.entityPath), { silentError: true, skipBrowseCache: true, cache: 'no-store' });
    if (!canvas.isConnected || !live.grid.isConnected || !matches(live)) continue;
    const currentValues = JSON.stringify(ownValues(live.data));
    if (currentValues !== before && currentValues !== JSON.stringify(ownValues(fresh))) continue;
    if (!live.data.properties) live.data.properties = {};
    Object.defineProperty(live.data.properties, propName, { value: Array.isArray(ownValues(fresh)) ? ownValues(fresh) : [], enumerable: true, writable: true, configurable: true });
    if (fresh.revision != null && Number(fresh.revision) >= Number(live.data.revision || 0)) { live.data.revision = fresh.revision; live.options?.onRevision?.(fresh.revision); }
    for (const cell of live.layout.cells.filter(cell => cell.type === 'field' && cell.prop === propName)) {
      const body = canvas.querySelector('.el-cell[data-cell-id="' + MeldexEscape.cssIdent(cell.id) + '"] .el-cell-body');
      if (!body || body.querySelector('[data-form-dirty="true"],.value-input,.cell-inline-input,.cell-inline-select,.cell-date-editor,[contenteditable="true"]')) continue;
      const replacement = _elBuildFieldCellContent(cell, live).querySelector('.el-cell-body');
      if (replacement) {
        body.replaceChildren(...replacement.childNodes);
        if (typeof _elAutoFitCellText === 'function') {
          const element = body.closest('.el-cell'); if (element) _elAutoFitCellText(element, cell);
        }
      }
    }
    if (typeof _elRefreshLayoutCharts === 'function') _elRefreshLayoutCharts(live);
  }
}

/* field セル: 列キャプション + 値エディタ。値の描画は列一覧（renderEntityPropsGridInto）と
   同じ共通ヘルパー renderEntityPropValuesInto を使い、見た目と編集挙動を揃える。 */
function _elBuildFieldCellContent(cell, ctx) {
  const wrap = document.createElement('div');
  wrap.className = 'el-cell-content';
  const propName = String(cell.prop || '');
  const formConfig = ctx.layout?.formConfig && globalThis.MeldexDbFormModel?.forLayout(ctx.layout);

  const caption = document.createElement('div');
  caption.className = 'el-cell-caption';
  caption.innerHTML = _elPropIconHtml(propName, ctx.propTypes, 13);
  const captionText = document.createElement('span');
  captionText.className = 'el-cell-caption-text';
  captionText.textContent = formConfig?.labels?.[propName] || propName || '(列未設定)';
  if (formConfig?.required?.includes(propName)) captionText.textContent += ' *';
  caption.appendChild(captionText);
  wrap.appendChild(caption);

  const body = document.createElement('div');
  body.className = 'el-cell-body cell-values';
  const hasColumn = propName && (Object.prototype.hasOwnProperty.call(ctx.data?.properties || {}, propName)
    || Object.prototype.hasOwnProperty.call(ctx.propTypes || {}, propName));
  if (hasColumn) {
    if (globalThis.MeldexDbFormRuntime?.renderField(body, cell, ctx)) {
      // Both form views and topic layouts use the same rule-aware input controls.
    } else if (typeof renderEntityPropValuesInto === 'function') {
      renderEntityPropValuesInto(body, propName, ctx.data, ctx.entityPath, ctx.propTypes, {
        readOnly: ctx.readOnly === true || !!formConfig && !formConfig.fields.includes(propName),
        dbPath: ctx.options?.ctx?.dbPath || ctx.dbPath, ctx: ctx.options?.ctx,
        historyScope: formConfig && typeof globalThis.MeldexDbFormRuntime?.historyScope === 'function'
          ? () => globalThis.MeldexDbFormRuntime.historyScope(ctx) : ctx.options?.historyScope,
        onHistoryChanged: ctx.options?.onHistoryChanged || (formConfig ? change => _elRefreshFormValueHistory(ctx, propName, change?.entitySnapshot) : undefined),
      });
    } else {
      const values = Array.isArray(ctx.data.properties[propName]) ? ctx.data.properties[propName] : [];
      values.forEach(val => {
        const div = document.createElement('div');
        div.className = 'cell-value';
        div.textContent = val?.value != null ? String(val.value) : '';
        body.appendChild(div);
      });
    }
  } else if (propName) {
    const missing = document.createElement('div');
    missing.className = 'el-cell-missing';
    missing.textContent = 'この列はシートにありません: ' + propName;
    body.appendChild(missing);
    if (!ctx.options?.layoutDraft && ctx.dbPath && !ctx.readOnly && _elCanMutateGrid(ctx.grid, ctx.options)
        && !(typeof isProductionManagementWriteBlocked === 'function' && isProductionManagementWriteBlocked(ctx.dbPath, ctx.options?.ctx))) {
      const add = document.createElement('button'); add.type = 'button';
      add.className = 'gb-btn el-cell-add-column'; add.dataset.e2eId = 'entity-layout-add-missing-column';
      add.textContent = '列を追加';
      add.setAttribute('aria-label', '「' + propName + '」列をシートに追加');
      add.title = 'この項目に対応する列をシートに追加します';
      const message = document.createElement('div'); message.className = 'el-cell-missing'; message.setAttribute('role', 'status');
      body.append(add, message);
      add.addEventListener('pointerdown', event => event.stopPropagation());
      add.addEventListener('click', async event => {
        event.stopPropagation();
        if (add.disabled || !_elCanMutateGrid(ctx.grid, ctx.options)) return;
        add.disabled = true; message.textContent = '列を追加しています…';
        let saved = false;
        try {
          const requestCtx = ctx.options?.ctx?.formApp ? { ...ctx, options: { ...ctx.options,
            onSchemaWriteError: error => _elReportFormColumnError(ctx.grid, add, message, error) } } : ctx;
          const result = await _elAddMissingColumn(requestCtx, cell);
          if (!result) { message.textContent = ''; return; }
          saved = true;
          // Adding this scalar column changes schema, not answers. A Form keeps
          // its loaded record and editing controls; an entry switch is checked
          // by the targeted refresh before that snapshot can be reused.
          const fresh = ctx.options?.ctx?.formApp
            ? { ...ctx.data, properties: { ...(ctx.data.properties || {}) } }
            : await apiFetch('/entity?path=' + encodeURIComponent(ctx.entityPath), { silentError: true });
          if (!ctx.grid.isConnected) return;
          ctx.data.properties = fresh.properties || {};
          // 空の列も追加直後からシート上の項目として表示する。
          if (!Object.prototype.hasOwnProperty.call(ctx.data.properties, propName)) Object.defineProperty(ctx.data.properties, propName, {
            value: [], enumerable: true, configurable: true, writable: true,
          });
          Object.defineProperties(ctx.propTypes, Object.getOwnPropertyDescriptors(result.propertyTypes));
          if (ctx.options?.ctx?.formApp) await _elRefreshFormColumnSchema(ctx.options.ctx, ctx.options.ctx.dbMetadata, propName, fresh, ctx.entityPath);
          else ctx.rerender();
          if (typeof showStatus === 'function') showStatus('列を追加しました: ' + propName);
        } catch (error) {
          message.textContent = (saved ? '列は追加済みです。再表示できませんでした: ' : '列を追加できません: ')
            + (error?.userMessage || error?.message || error);
          if (saved) add.textContent = '再表示';
        } finally { add.disabled = false; }
      });
    }
  }
  wrap.appendChild(body);
  globalThis.MeldexDbTopicLayoutStyle?.applyCaptionMode?.(caption, captionText, body, cell, propName || '未設定の列');
  return wrap;
}

// 同じシートの複数セルから同時に追加しても、最新メタデータを読み直して1列ずつ確定する。
const _elColumnAddQueues = new Map();
function _elReportFormColumnError(grid, button, message, error) {
  if (!grid?.isConnected || !button?.isConnected) return;
  const text = error?.userMessage || error?.message || String(error);
  message.textContent = text;
  if (typeof showStatus === 'function' && button.getClientRects().length) showStatus('列を追加できません: ' + text, true);
}
async function _elRefreshFormColumnSchema(ownerCtx, metadata, name, snapshot, snapshotPath) {
  if (typeof document === 'undefined') return;
  const root = ownerCtx?.containerEl;
  if (!root?.isConnected) return;
  const normalize = value => String(value || '').replace(/\\/g, '/');
  for (const canvas of root.querySelectorAll('.el-canvas')) {
    const live = canvas._elContext;
    if (!canvas.isConnected || !live?.grid?.isConnected || live.editMode || live.options?.ctx !== ownerCtx) continue;
    const fresh = snapshot && normalize(snapshotPath || snapshot.path) === normalize(live.entityPath) ? snapshot
      : await apiFetch('/entity?path=' + encodeURIComponent(live.entityPath), { skipBrowseCache: true, cache: 'no-store' });
    if (!canvas.isConnected || !live.grid.isConnected || live.options?.ctx !== ownerCtx) continue;
    const types = { ...(metadata.property_types || {}) };
    Object.keys(live.propTypes).forEach(key => delete live.propTypes[key]); Object.defineProperties(live.propTypes, Object.getOwnPropertyDescriptors(types));
    if (Object.hasOwn(fresh.properties || {}, name)) Object.defineProperty(live.data.properties, name, {
      value: fresh.properties[name], enumerable: true, configurable: true, writable: true,
    }); else delete live.data.properties[name];
    if (Number(fresh.revision) >= Number(live.data.revision || 0)) {
      live.data.revision = fresh.revision; live.options?.onRevision?.(fresh.revision);
    }
    for (const cell of live.layout.cells.filter(cell => cell.type === 'field' && cell.prop === name)) {
      const element = canvas.querySelector('.el-cell[data-cell-id="' + MeldexEscape.cssIdent(cell.id) + '"]');
      if (!element || element.querySelector('[data-form-dirty="true"],.value-input,.cell-inline-input,.cell-inline-select,.cell-date-editor,[contenteditable="true"]')) continue;
      const previous = element.querySelector(':scope > .el-cell-content');
      if (previous) previous.replaceWith(_elBuildFieldCellContent(cell, live));
      if (typeof _elAutoFitCellText === 'function') _elAutoFitCellText(element, cell);
    }
    if (typeof _elRefreshLayoutCharts === 'function') _elRefreshLayoutCharts(live);
  }
}
function _elRegisterFormColumnAddHistory(owner, dbPath, name, config, propertyId) {
  if (!owner || typeof historyPush !== 'function') return;
  const scope = owner._historyScope(), after = JSON.parse(JSON.stringify(config));
  const own = object => Object.hasOwn(object || {}, name) ? object[name] : undefined;
  const assign = (object, value) => Object.defineProperty(object, name, { value, enumerable: true, writable: true, configurable: true });
  const canonical = value => JSON.stringify((function sorted(item) {
    if (Array.isArray(item)) return item.map(sorted);
    if (item && typeof item === 'object') return Object.fromEntries(Object.keys(item).sort().map(key => [key, sorted(item[key])]));
    return item;
  })(value));
  const normalized = path => globalThis.MeldexDbFormRuntime?.normalPath?.(path) || String(path || '').replace(/\\/g, '/');
  const restore = async present => {
    let app = owner;
    const matches = candidate => candidate?.el?.isConnected && candidate._historyScope?.() === scope
      && normalized(candidate.ctx?.dbPath) === normalized(dbPath);
    if (!matches(app) && typeof forEachComponent === 'function') forEachComponent(candidate => { if (matches(candidate)) app = candidate; });
    if (!matches(app)) throw new Error('列を変更したフォームを開き直してください');
    const live = app.ctx;
    if (live.destroyed || live.writeBlocked || live.readOnly
      || globalThis.MeldexDbFormRuntime?.canWrite && !await MeldexDbFormRuntime.canWrite(app.el, dbPath, dbPath, live))
      throw new Error('このシートの列は変更できません');
    const metadata = await apiFetch('/db-metadata?path=' + encodeURIComponent(dbPath), { skipBrowseCache: true, cache: 'no-store' });
    if (live.destroyed || live.writeBlocked || live.readOnly
      || globalThis.MeldexDbFormRuntime?.canWrite && !await MeldexDbFormRuntime.canWrite(app.el, dbPath, dbPath, live))
      throw new Error('このシートの列は変更できません');
    const types = { ...(metadata.property_types || {}) }, ids = { ...(metadata.property_ids || {}) };
    if (present ? Object.hasOwn(types, name) || Object.hasOwn(ids, name) : canonical(own(types)) !== canonical(after) || own(ids) !== propertyId)
      throw new Error('他の編集で列の設定が変わりました。開き直してください');
    if (present) { assign(types, JSON.parse(JSON.stringify(after))); assign(ids, propertyId); }
    else { delete types[name]; delete ids[name]; }
    const schema = globalThis.GbDbSchemaMutation;
    if (!schema?.saveMetadata) throw new Error('列の保存処理を利用できません');
    const payload = { property_types: types, property_ids: ids };
    const result = await schema.saveMetadata(dbPath, payload, { dbPath, dbMetadata: metadata });
    const localValue = canonical(own(live.dbMetadata.property_types));
    const synchronize = localValue === canonical(present ? undefined : after) || localValue === canonical(present ? after : undefined);
    live.dbMetadata.schema_revision = Math.max(Number(live.dbMetadata.schema_revision) || 0, Number(result?.schema_revision) || 0);
    if (synchronize) {
      const localTypes = { ...(live.dbMetadata.property_types || {}) }, localIds = { ...(live.dbMetadata.property_ids || {}) };
      if (present) { assign(localTypes, JSON.parse(JSON.stringify(after))); assign(localIds, propertyId); }
      else { delete localTypes[name]; delete localIds[name]; }
      live.dbMetadata.property_types = localTypes; live.dbMetadata.property_ids = localIds;
    }
    if (synchronize && typeof getDbViewConfig === 'function' && typeof saveDbViewConfig === 'function') {
      const local = getDbViewConfig(dbPath); local.propertyTypes = { ...(local.propertyTypes || {}) };
      if (present) assign(local.propertyTypes, JSON.parse(JSON.stringify(after))); else delete local.propertyTypes[name];
      saveDbViewConfig(dbPath, local, { skipBackend: true, skipHistory: true, ctx: live });
    }
    if (synchronize && !await live._onFormColumnSchemaChanged?.(live.dbMetadata)) await _elRefreshFormColumnSchema(live, live.dbMetadata, name);
  };
  historyPush('列追加: ' + name, () => restore(false), () => restore(true), scope);
}
function _elAddMissingColumn(ctx, cell) {
  const key = String(ctx.dbPath || '').replace(/\\/g, '/');
  const previous = _elColumnAddQueues.get(key);
  const pending = Promise.resolve(previous).catch(() => {}).then(async () => {
    const allowed = () => ctx.grid.isConnected && _elCanMutateGrid(ctx.grid, ctx.options)
      && !ctx.options?.layoutDraft
      && !(typeof isProductionManagementWriteBlocked === 'function' && isProductionManagementWriteBlocked(ctx.dbPath, ctx.options?.ctx));
    if (!allowed()) return null;
    const metadata = await apiFetch('/db-metadata?path=' + encodeURIComponent(ctx.dbPath), { silentError: true });
    if (!allowed()) return null;
    const schemaCtx = { dbPath: ctx.dbPath, dbMetadata: metadata,
      deferSchemaUnlock: !!ctx.options?.ctx?.formApp, onSchemaWriteError: ctx.options?.onSchemaWriteError };
    const name = String(cell.prop || '').trim();
    if (!name) throw new Error('列名が設定されていません');
    if (!Object.prototype.hasOwnProperty.call(metadata.property_types || {}, name)) {
      const allowedTypes = ['text', 'number', 'checkbox', 'date', 'image', 'color', 'link', 'select', 'multi-select'];
      const type = allowedTypes.includes(cell.columnType) ? cell.columnType : 'text';
      const config = { type };
      if (['select', 'multi-select'].includes(type) && Array.isArray(cell.columnOptions))
        config.options = [...new Set(cell.columnOptions.filter(option => typeof option === 'string' && option))];
      const saved = await setPropertyType(ctx.dbPath, name, config, schemaCtx);
      if (saved === false) throw new Error('このシートには列を追加できません');
      const owner = ctx.options?.ctx?.formApp;
      if (owner) {
        const types = getPropertyTypes(ctx.dbPath, schemaCtx) || {}, id = schemaCtx.dbMetadata.property_ids?.[name] || types[name]?.property_id;
        _elRegisterFormColumnAddHistory(owner, ctx.dbPath, name, types[name], id);
        if (owner.ctx?.dbMetadata) Object.assign(owner.ctx.dbMetadata, schemaCtx.dbMetadata);
      }
    }
    return { propertyTypes: getPropertyTypes(ctx.dbPath, schemaCtx) || {} };
  });
  _elColumnAddQueues.set(key, pending);
  pending.finally(() => { if (_elColumnAddQueues.get(key) === pending) _elColumnAddQueues.delete(key); }).catch(() => {});
  return pending;
}

/* label セル: 固定テキスト（見出し・キャプション）。編集はダブルクリック（canvas側で配線）。 */
function _elBuildLabelCellContent(cell, ctx) {
  const wrap = document.createElement('div');
  wrap.className = 'el-cell-content el-cell-label-content';
  const body = document.createElement('div');
  body.className = 'el-cell-body el-label-text';
  body.textContent = String(cell.text || '');
  if (!cell.text && ctx.editMode) {
    body.classList.add('el-label-empty');
    body.textContent = 'ダブルクリックで編集';
  }
  wrap.appendChild(body);
  return wrap;
}

/* divider セル: 罫線。横長なら水平線、縦長なら垂直線として描く。 */
function _elBuildDividerCellContent(cell, ctx) {
  const wrap = document.createElement('div');
  wrap.className = 'el-cell-content el-cell-divider-content';
  const line = document.createElement('div');
  line.className = 'el-divider-line ' + (cell.w >= cell.h ? 'el-divider-h' : 'el-divider-v');
  if (cell.lineColor) line.style.background = cell.lineColor;
  wrap.appendChild(line);
  return wrap;
}

/* アイコンspecを <img src> 用のSVGデータURIへラスタライズする。
   色は描画時点のキャンバス実効色（テーマ）を焼き込む（書き出しでもそのまま使えるようにするため）。 */
function _elIconDataUri(spec, color) {
  if (typeof GBIconAssets === 'undefined' || !GBIconAssets?.parseSpec) return '';
  const parsed = GBIconAssets.parseSpec(spec);
  const esc = MeldexEscape.xml;
  if (parsed?.type === 'noto') {
    const emoji = parsed.emoji || (GBIconAssets.codeToEmoji ? GBIconAssets.codeToEmoji(parsed.code) : '') || '?';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">'
      + '<text x="64" y="78" text-anchor="middle" dominant-baseline="middle" '
      + 'font-family="Meldex Noto Emoji, Noto Color Emoji, Segoe UI Emoji, Apple Color Emoji, sans-serif" '
      + 'font-size="100">' + esc(emoji) + '</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  if (parsed?.type === 'material' || parsed?.type === 'pack') {
    return GBIconAssets.materialImageDataUrlSync?.(spec, { size: 128, color: color || '#9aa0a6' }) || '';
  }
  if (parsed?.type === 'lucide' && typeof lucide === 'function') {
    let markup = lucide(parsed.name, 96) || '';
    if (!markup) return '';
    if (!markup.includes('xmlns=')) markup = markup.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
    // 単体SVG化すると currentColor が黒へ落ちるため、実効色を明示的に焼き込む
    markup = markup.replace(/currentColor/g, esc(color || '#9aa0a6'));
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup);
  }
  return '';
}

/* image セル: source 'upload'（シート添付フォルダの画像）/ 'icon'（アイコンセット）。
   いずれも <img> として描画する（HTML書き出しの embedImages() 対象にするため。背景画像方式は使わない）。 */
function _elBuildImageCellContent(cell, ctx, canvasEl) {
  const wrap = document.createElement('div');
  wrap.className = 'el-cell-content el-cell-image-content';
  const image = _elIsObj(cell.image) ? cell.image : {};
  let src = '';
  if (image.source === 'icon' && image.spec) {
    const effectiveFg = image.color
      || (canvasEl ? getComputedStyle(canvasEl).color : '') || '#9aa0a6';
    src = _elIconDataUri(image.spec, effectiveFg);
    // Material Symbols・塗る素材集はフォント／画像の読み込み後に画像化する（未読込の間は空の画像を置いて後から差し込む）。
    if (!src && ['material', 'pack'].includes(GBIconAssets?.parseSpec?.(image.spec)?.type) && GBIconAssets.materialImageDataUrl) {
      const img = document.createElement('img');
      img.className = 'el-cell-image';
      img.alt = String(image.alt || cell.type || '');
      img.draggable = false;
      img.style.objectFit = image.fit === 'cover' ? 'cover' : 'contain';
      GBIconAssets.materialImageDataUrl(image.spec, { size: 128, color: effectiveFg })
        .then((url) => { if (url) img.src = url; }).catch(() => {});
      wrap.appendChild(img);
      return wrap;
    }
  } else if (typeof image.dataUri === 'string' && image.dataUri.startsWith('data:')) {
    // テンプレートへ同梱された画像（gb-db-template-entity-layouts.js）。パスが無くてもそのまま表示できる
    src = image.dataUri;
  } else if (image.path || image.url) {
    if (image.path) {
      const rawPath = String(image.path);
      src = typeof fileRawUrl === 'function'
        ? fileRawUrl(rawPath)
        : (/^(?:https?:|data:|blob:|\/api\/)/i.test(rawPath)
          ? rawPath
          : (globalThis.MeldexResourceUrl?.fileRaw?.(rawPath) || ('/api/file-raw?path=' + encodeURIComponent(rawPath))));
    } else {
      src = image.url || '';
    }
  }
  if (!src) {
    const empty = document.createElement('div');
    empty.className = 'el-cell-placeholder';
    empty.textContent = ctx.editMode ? '画像未設定（歯車ボタンで選択）' : '';
    wrap.appendChild(empty);
    return wrap;
  }
  const img = document.createElement('img');
  img.className = 'el-cell-image';
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.() && window.MeldexPwaFileUrl?.applyToElement) {
    window.MeldexPwaFileUrl.applyToElement(img, src);
  } else {
    img.src = src;
  }
  img.alt = String(image.alt || cell.type || '');
  img.draggable = false;
  img.style.objectFit = image.fit === 'cover' ? 'cover' : 'contain';
  wrap.appendChild(img);
  window.MeldexImageLoading?.track?.(img, { host: wrap, label: '画像を読み込んでいます', allowDetached: true });
  return wrap;
}

/* セル内容のディスパッチ。未実装タイプはタイプ名のプレースホルダを出す
   （通常は到達しない。テンプレート適用等で先行データが来ても壊れないための保険）。 */
function _elBuildCellContent(cell, ctx, canvasEl) {
  if (cell.type === 'subform' && globalThis.MeldexDbFormSubform) return MeldexDbFormSubform.render(cell, ctx);
  if (cell.type === 'field') return _elBuildFieldCellContent(cell, ctx);
  if (cell.type === 'label') return _elBuildLabelCellContent(cell, ctx);
  if (cell.type === 'divider') return _elBuildDividerCellContent(cell, ctx);
  if (cell.type === 'image') return _elBuildImageCellContent(cell, ctx, canvasEl);
  if (cell.type === 'chart' && typeof _elBuildChartCellContent === 'function') {
    return _elBuildChartCellContent(cell, ctx, canvasEl);
  }
  const placeholder = document.createElement('div');
  placeholder.className = 'el-cell-content el-cell-placeholder';
  placeholder.textContent = cell.type;
  return placeholder;
}

/* --- セルの見た目（書式）の適用 --- */

/* cell.style（openFormatPopup と同じプロパティ名で保存）をセル要素へ反映する。 */
function _elApplyCellStyle(el, cell, ctx) {
  const s = _elIsObj(cell.style) ? cell.style : {};
  if (s.bgColor) el.style.background = s.bgColor;
  if (s.textColor) el.style.color = s.textColor;
  if (s.fontSize) el.style.fontSize = _elClampNum(s.fontSize, 6, 200, 13) + 'px';
  if (s.fontFamily) el.style.fontFamily = s.fontFamily;
  if (s.fontWeight) el.style.fontWeight = s.fontWeight;
  if (s.fontStyle) el.style.fontStyle = s.fontStyle;
  const deco = [];
  if (s.underline) deco.push('underline');
  if (s.strike) deco.push('line-through');
  if (deco.length) el.style.textDecoration = deco.join(' ');
  if (Number(s.textStrokeWidth) > 0) {
    el.style.webkitTextStroke = Number(s.textStrokeWidth) + 'px ' + (s.textStrokeColor || 'currentColor');
  }
  if (s.textAlign) el.style.textAlign = s.textAlign;
  globalThis.MeldexDbTopicLayoutStyle?.applyCellStyle?.(el, cell, { editMode: ctx?.editMode === true });
}

/* 長文の自動フィット（要望10）: セルに収まらない場合、切り詰めずにフォントサイズを
   段階的に縮小して収める。下限(8px)でも収まらない場合はスクロール（CSS側のoverflow）が最終手段。 */
function _elAutoFitCellText(el, cell) {
  // 既定では周囲のUIと同じ文字サイズを保ち、長文はスクロールする。
  if (cell.style?.autoFit !== true) return;
  if (cell.type !== 'field' && cell.type !== 'label') return;
  const body = el.querySelector('.el-cell-body, .gb-form-input-row');
  if (!body || !body.isConnected || body.clientHeight === 0) return;
  body.style.fontSize = '';
  const base = parseFloat(getComputedStyle(body).fontSize) || 13;
  const content = el.querySelector('.el-cell-content');
  const availableHeight = content?.clientHeight || body.clientHeight;
  const availableWidth = content?.clientWidth || body.clientWidth;
  let size = base;
  let guard = 60;
  while (guard-- > 0 && size > 8
    && (body.scrollHeight > Math.min(body.clientHeight, availableHeight) + 1 || body.scrollWidth > Math.min(body.clientWidth, availableWidth) + 1)) {
    size -= 1;
    body.style.fontSize = size + 'px';
  }
}

/* --- セル設定（書式ポップアップ / 画像ソース / 罫線色） --- */

const EL_FORMAT_FIELDS = [
  'textColor', 'fontSize', 'fontFamily', 'bold', 'italic', 'underline',
  'textStrokeColor', 'textStrokeWidth', 'bgColor', 'textAlign',
];

function _elOpenCellFormatPopup(anchorEl, cell, ctx, cellEl) {
  if (typeof openFormatPopup !== 'function') {
    if (typeof showStatus === 'function') showStatus('書式設定を利用できません', true);
    return;
  }
  const values = { ..._elIsObj(cell.style) ? cell.style : {} };
  const preview = { ...cell, style: values };
  // カラーパレットのドラッグは中間色ごとに onChange が飛ぶため、永続化（+取り消し履歴）は
  // 300msのデバウンスで1回にまとめる。画面への反映だけライブで行う。
  let persistTimer = null;
  let closing = false;
  const flushPersist = () => {
    persistTimer = null;
    if (!ctx.grid?.isConnected) return;
    const drawer = ctx.grid.closest?.('#cloud-mobile-side-drawer');
    if (drawer && !drawer.classList.contains('open')) return;
    const blocked = (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options))
      || (typeof _cellUiRuntimeReadOnly === 'function' && _cellUiRuntimeReadOnly(ctx.grid));
    if (blocked) {
      // 表示中に容量停止へ変わった場合も、ライブ反映済みの書式下書きを捨てない。
      // 同じ画面で解除された時だけ保存を再開し、画面を閉じた場合は破棄する。
      persistTimer = setTimeout(flushPersist, 120);
      return;
    }
    const snapshot = { ...values };
    _elPersistCellPatch(ctx, cell, 'トピックレイアウト: セル書式', (target) => {
      target.style = snapshot;
    });
  };
  const popup = openFormatPopup(anchorEl, {
    className: ctx.options?.layoutDraft ? 'el-edit-popup' : '',
    fields: EL_FORMAT_FIELDS,
    values,
    onReset: () => {
      if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return;
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      _elPersistCellPatch(ctx, cell, 'トピックレイアウト: セル書式リセット', (target) => { target.style = {}; });
      ctx.rerender();
    },
    onChange: (prop, value) => {
      if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return;
      if (value === '' || value == null || value === false) delete values[prop];
      else values[prop] = value;
      // ポップアップを開いたまま即時反映（再描画はしない）
      if (cellEl?.isConnected) {
        const zIndex = cellEl.style.zIndex;
        cellEl.removeAttribute('style');
        cellEl.style.zIndex = zIndex;
        cellEl.style.left = cell.x + 'px';
        cellEl.style.top = cell.y + 'px';
        cellEl.style.width = cell.w + 'px';
        cellEl.style.height = cell.h + 'px';
        _elApplyCellStyle(cellEl, preview, ctx);
        _elAutoFitCellText(cellEl, preview);
      }
      if (persistTimer) clearTimeout(persistTimer);
      if (closing) flushPersist(); else persistTimer = setTimeout(flushPersist, 300);
    },
  });
  if (popup) {
    const cleanup = popup._gbFmtCleanup;
    popup._gbFmtCleanup = () => {
      closing = true;
      if (persistTimer) { clearTimeout(persistTimer); flushPersist(); }
      cleanup?.();
    };
  }
  if (ctx.options?.layoutDraft && popup) popup._cleanup = () => closeAllFormatPopups();
}

/* セル1件へのパッチを永続化する共通ヘルパー */
function _elPersistCellPatch(ctx, cell, label, mutator) {
  if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return null;
  return ctx.persist(label, cell.type, (layout) => {
    const target = layout.cells.find(c => c.id === cell.id);
    if (!target) return false;
    mutator(target);
  });
}

/* 画像ソースを切り替えるときは、以前テンプレートへ同梱された dataUri を持ち越さない。
   dataUri は表示時に path/url より優先されるため、残すとアップロード後も古い画像が出続ける。 */
function _elMergeImagePatch(currentImage, imagePatch) {
  const next = { ..._elIsObj(currentImage) ? currentImage : {}, ..._elIsObj(imagePatch) ? imagePatch : {} };
  if (Object.prototype.hasOwnProperty.call(imagePatch || {}, 'source')
    && !Object.prototype.hasOwnProperty.call(imagePatch || {}, 'dataUri')) {
    delete next.dataUri;
  }
  return next;
}

/* 画像セルのソース設定ポップアップ（アップロード / アイコン / 表示方法） */
function _elShowImageCellPopup(anchorBtn, ctx, existingCell) {
  _elCloseEditPopups();
  const popup = document.createElement('div');
  popup.className = 'gb-context-menu el-edit-popup el-image-popup';
  popup.dataset.e2eId = 'entity-layout-image-popup';

  const title = document.createElement('div');
  title.className = 'el-popup-title';
  title.textContent = existingCell ? '画像セルの設定' : '画像セルを追加';
  popup.appendChild(title);

  const applyImage = (imagePatch) => {
    if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return;
    if (existingCell) {
      _elPersistCellPatch(ctx, existingCell, 'トピックレイアウト: 画像変更', (target) => {
        target.image = _elMergeImagePatch(target.image, imagePatch);
      });
    } else {
      _elAddCell(ctx, { type: 'image', w: 180, h: 180, image: { fit: 'contain', ...imagePatch } }, '画像');
      return;
    }
    ctx.rerender();
  };

  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'el-tab-menu-item';
  uploadBtn.dataset.e2eId = 'entity-layout-image-upload';
  uploadBtn.innerHTML = (typeof lucide === 'function' ? lucide('image', 13) : '') + '<span>画像をアップロード</span>';
  const uploadStatus = document.createElement('div');
  uploadStatus.className = 'gb-muted';
  uploadStatus.dataset.e2eId = 'entity-layout-image-upload-status';
  uploadStatus.setAttribute('role', 'status');
  uploadStatus.hidden = true;
  const retryUpload = document.createElement('button');
  retryUpload.type = 'button'; retryUpload.className = 'el-tab-menu-item';
  retryUpload.dataset.e2eId = 'entity-layout-image-upload-retry';
  retryUpload.textContent = '再試行'; retryUpload.hidden = true;
  let selectedFile = null, uploading = false;
  const uploadPreview = document.createElement('img');
  uploadPreview.className = 'el-image-upload-preview'; uploadPreview.hidden = true;
  uploadPreview.dataset.e2eId = 'entity-layout-image-upload-preview';
  uploadPreview.width = 160; uploadPreview.height = 120;
  let previewUrl = '';
  const releasePreview = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = ''; uploadPreview.removeAttribute('src'); uploadPreview.hidden = true;
  };
  const positionUploadPopup = () => {
    if (typeof positionPopup === 'function') positionPopup(popup, anchorBtn.getBoundingClientRect(), { gap: 4 });
    else if (typeof clampPopupToViewport === 'function') clampPopupToViewport(popup);
  };
  const uploadSelected = async () => {
    if (uploading || !selectedFile) return;
    if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return;
    const file = selectedFile;
    uploading = true; uploadBtn.disabled = true; retryUpload.disabled = true; iconBtn.disabled = true;
    popup.dataset.imageUploadBusy = '1';
    uploadStatus.hidden = false; retryUpload.hidden = true;
    uploadStatus.className = 'gb-muted';
    uploadStatus.textContent = file.name + ' を追加しています…';
    try {
      const meta = await _elUploadLayoutImage(file, ctx);
      if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) {
        throw new Error('編集できない状態に変わったため、画像を配置しませんでした。編集できる状態に戻して再試行してください');
      }
      applyImage({ source: 'upload', path: meta.path || '', url: meta.url || '', spec: '', alt: meta.filename || file.name });
      close();
      if (typeof showStatus === 'function') showStatus('画像を設定しました');
    } catch (error) {
      uploadStatus.className = 'el-cell-missing';
      uploadStatus.textContent = file.name + ' を追加できません: ' + (error?.message || error);
      retryUpload.hidden = false;
      positionUploadPopup();
      if (typeof showStatus === 'function') showStatus('画像のアップロードに失敗しました: ' + (error?.message || error), true);
    } finally {
      uploading = false; popup.dataset.imageUploadBusy = '0';
      uploadBtn.disabled = false; retryUpload.disabled = false; iconBtn.disabled = false;
    }
  };
  retryUpload.addEventListener('click', uploadSelected);
  uploadBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/gif,image/webp';
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      if (!file || uploading) return;
      releasePreview(); selectedFile = file;
      previewUrl = URL.createObjectURL(file); uploadPreview.src = previewUrl;
      uploadPreview.alt = file.name; uploadPreview.hidden = false;
      positionUploadPopup(); void uploadSelected();
    });
    input.click();
  });
  popup.appendChild(uploadBtn);
  popup.append(uploadPreview, uploadStatus, retryUpload);

  const iconBtn = document.createElement('button');
  iconBtn.type = 'button';
  iconBtn.className = 'el-tab-menu-item';
  iconBtn.dataset.e2eId = 'entity-layout-image-icon';
  iconBtn.innerHTML = (typeof lucide === 'function' ? lucide('palette', 13) : '') + '<span>アイコンから選ぶ</span>';
  iconBtn.addEventListener('click', () => {
    if (typeof GBIconAssets === 'undefined' || !GBIconAssets?.openPicker) return;
    close();
    GBIconAssets.openPicker({
      anchorEl: anchorBtn,
      title: '画像セルのアイコン',
      current: existingCell?.image?.spec || '',
      onSelect: (spec) => {
        applyImage({ source: 'icon', spec: spec || '', path: '', url: '' });
      },
    });
  });
  popup.appendChild(iconBtn);

  if (existingCell) {
    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'el-tab-menu-item';
    fitBtn.dataset.e2eId = 'entity-layout-image-fit';
    const cover = existingCell.image?.fit === 'cover';
    fitBtn.innerHTML = (typeof lucide === 'function' ? lucide('maximize', 13) : '') + '<span>'
      + (cover ? '全体を表示（余白あり）に切替' : 'セル全体に敷き詰めに切替') + '</span>';
    fitBtn.addEventListener('click', () => {
      close();
      applyImage({ fit: cover ? 'contain' : 'cover' });
    });
    popup.appendChild(fitBtn);
  }

  const close = _elAttachPopupCommon(popup, anchorBtn);
  const cleanupUploadPopup = popup._cleanup;
  popup._cleanup = () => { selectedFile = null; releasePreview(); cleanupUploadPopup?.(); };
}

/* レイアウト用画像のアップロード。画像型列と同じ /media/upload（sheet_pathスコープ）を使い、
   シートの添付フォルダへ保存する。 */
async function _elUploadLayoutImage(file, ctx) {
  const fd = new FormData();
  fd.append('file', file);
  if (ctx.dbPath) fd.append('sheet_path', ctx.dbPath);
  const headers = typeof _attachmentUploadHeaders === 'function' ? _attachmentUploadHeaders() : undefined;
  const base = typeof API_BASE !== 'undefined' ? API_BASE : '/api';
  const res = await fetch(base + '/media/upload', { method: 'POST', body: fd, headers });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const meta = await res.json();
  if (!meta || meta.ok === false) throw new Error(meta?.error || 'アップロードに失敗しました');
  return meta;
}

/* 罫線セルの色設定 */
function _elShowDividerColorPopup(anchorBtn, ctx, cell) {
  if (typeof openColorPalette !== 'function') return;
  openColorPalette(anchorBtn, cell.lineColor || '', (color) => {
    if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return;
    _elPersistCellPatch(ctx, cell, 'トピックレイアウト: 罫線の色', (target) => {
      if (color) target.lineColor = color;
      else delete target.lineColor;
    });
    ctx.rerender();
  });
}

/* セルの設定入口（歯車ボタン）。タイプ別に適切な設定UIを開く。 */
function _elOpenCellSettings(anchorBtn, cell, ctx, cellEl) {
  if (cell.type === 'subform' && globalThis.MeldexDbFormSubform) {
    MeldexDbFormSubform.settings(anchorBtn, cell, ctx); return;
  }
  if (cell.type === 'image') {
    _elShowImageCellPopup(anchorBtn, ctx, cell);
    return;
  }
  if (cell.type === 'divider') {
    _elShowDividerColorPopup(anchorBtn, ctx, cell);
    return;
  }
  if (cell.type === 'chart') {
    if (typeof _elShowChartCellPopup === 'function') _elShowChartCellPopup(anchorBtn, ctx, cell);
    return;
  }
  if (globalThis.MeldexDbTopicLayoutStyle?.createStyleControls) {
    _elShowTopicLayoutCellStylePopup(anchorBtn, cell, ctx, cellEl);
  } else {
    _elOpenCellFormatPopup(anchorBtn, cell, ctx, cellEl);
  }
}

function _elShowTopicLayoutCellStylePopup(anchorBtn, cell, ctx, cellEl) {
  _elCloseEditPopups();
  const popup = document.createElement('div');
  popup.className = 'gb-context-menu el-edit-popup topic-layout-cell-style-popup';
  popup.dataset.e2eId = 'topic-layout-cell-style-popup';
  const title = document.createElement('div');
  title.className = 'el-popup-title';
  title.textContent = 'セルの枠・背景・キャプション';
  popup.appendChild(title);
  let latest = globalThis.MeldexDbTopicLayoutStyle.normalizeCellStyleContract(cell);
  popup.appendChild(globalThis.MeldexDbTopicLayoutStyle.createStyleControls(document, latest, (next) => {
    latest = next;
    if (cellEl?.isConnected) _elApplyCellStyle(cellEl, next, ctx);
    const caption = cellEl?.querySelector?.('.el-cell-caption');
    const captionText = cellEl?.querySelector?.('.el-cell-caption-text');
    const body = cellEl?.querySelector?.('.el-cell-body');
    globalThis.MeldexDbTopicLayoutStyle.applyCaptionMode(caption, captionText, body, next, cell.prop || '列');
  }, { caption: cell.type === 'field' }));
  const textStyleBtn = document.createElement('button');
  textStyleBtn.type = 'button';
  textStyleBtn.className = 'gb-btn';
  textStyleBtn.textContent = '文字書式を開く';
  if (['field', 'label'].includes(cell.type)) popup.appendChild(textStyleBtn);
  const close = _elAttachPopupCommon(popup, anchorBtn);
  const persist = () => {
    _elPersistCellPatch(ctx, cell, 'トピックレイアウト: セルの見た目', (target) => {
      target.frameStyle = latest.frameStyle;
      target.background = latest.background;
      target.captionMode = latest.captionMode;
    });
  };
  popup.addEventListener('change', persist);
  textStyleBtn.addEventListener('click', () => { close(); _elOpenCellFormatPopup(anchorBtn, latest, ctx, cellEl); });
}

/* Always-visible toolbar entry: every cell remains configurable without hover or dragging. */
function _elShowCellInspector(anchor, ctx) {
  _elCloseEditPopups();
  const popup = document.createElement('div'); popup.className = 'gb-context-menu el-edit-popup el-cell-inspector';
  popup.setAttribute('role', 'dialog'); popup.setAttribute('aria-label', 'セル一覧・設定');
  const types = { field: '列', label: '見出し', image: '画像', divider: '罫線', chart: 'チャート', subform: '繰り返し項目' };
  const select = document.createElement('select'); select.className = 'gb-select gb-select-column'; select.setAttribute('aria-label', '設定するセル');
  ctx.layout.cells.forEach((cell, index) => select.add(new Option(`${index + 1}. ${types[cell.type] || cell.type}: ${cell.prop || cell.text || cell.subform?.title || ''}`, cell.id)));
  select.value = ctx.session.selectedIds?.[0] || ctx.layout.cells[0]?.id || '';
  popup.appendChild(select);
  const body = document.createElement('div'); popup.appendChild(body);
  const close = _elAttachPopupCommon(popup, anchor);
  const render = () => {
    body.replaceChildren();
    close.footer.querySelector('[data-cell-apply]')?.remove();
    const cell = ctx.layout.cells.find(item => item.id === select.value);
    if (!cell) { body.textContent = '「列を配置」などからセルを追加してください。'; return; }
    const element = [...ctx.grid.querySelectorAll('.el-cell')].find(item => item.dataset.cellId === cell.id);
    if (element) _elSelectCellElement(element.parentElement, element);
    const row = (label, input) => {
      const check = input.type === 'checkbox';
      if (!check) input.classList.add('gb-input');
      input.setAttribute('aria-label', label);
      const wrap = document.createElement('label'); wrap.className = check ? 'gb-check' : 'el-popup-row';
      const text = document.createElement('span'); text.textContent = label;
      wrap.append(...(check ? [input, text] : [text, input])); body.appendChild(wrap); return input;
    };
    const inputs = {};
    for (const [key, label] of [['x','左から (px)'], ['y','上から (px)'], ['w','幅 (px)'], ['h','高さ (px)']]) {
      const input = document.createElement('input'); input.type = 'number'; input.required = true; input.min = ['w','h'].includes(key) ? '24' : '0'; input.max = '8000'; input.value = cell[key]; input.disabled = !!cell.locked;
      inputs[key] = row(label, input);
    }
    let prop, text;
    if (cell.type === 'field') {
      prop = document.createElement('select'); prop.className = 'gb-select gb-select-column';
      const names = [...new Set([cell.prop, ...Object.keys(ctx.propTypes || {})])].filter(Boolean);
      names.forEach(name => prop.add(new Option(name + (ctx.propTypes[name] ? '' : '（シートにない列）'), name)));
      prop.value = cell.prop || ''; row('参照する列', prop);
    }
    if (cell.type === 'label') { text = document.createElement('textarea'); text.value = cell.text || ''; row('見出しの本文', text); }
    let autoFit;
    if (['field', 'label'].includes(cell.type)) { autoFit = document.createElement('input'); autoFit.type = 'checkbox'; autoFit.checked = cell.style?.autoFit === true; row('文字をセルに自動フィット', autoFit); }
    let alt;
    if (cell.type === 'image') { alt = document.createElement('input'); alt.value = cell.image?.alt || ''; row('画像の代替テキスト', alt); }
    const button = (label, run) => { const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'gb-btn'; btn.textContent = label; btn.addEventListener('click', event => {
      // Opening a child removes this inspector. The document's outside-click
      // handler would then treat its detached opener as outside the new popup.
      event.stopPropagation(); run();
    }); body.appendChild(btn); return btn; };
    const apply = button('位置・サイズ・内容を適用', () => {
      if ([...Object.values(inputs)].some(input => !input.checkValidity())) { Object.values(inputs).find(input => !input.checkValidity())?.reportValidity(); return; }
      ctx.persist('トピックレイアウト: セル設定', '', layout => {
        const target = layout.cells.find(item => item.id === cell.id);
        if (!target) return false;
        if (!target.locked) Object.entries(inputs).forEach(([key, input]) => { target[key] = Number(input.value); });
        if (text) target.text = text.value;
        if (autoFit) target.style = { ...target.style, autoFit: autoFit.checked };
        if (alt) target.image = { ...target.image, alt: alt.value };
        if (prop) {
          target.prop = prop.value; target.columnId = ctx.propTypes[prop.value]?.property_id || '';
          if (ctx.propTypes[prop.value]) { delete target.unresolvedColumn; target.columnType = ctx.propTypes[prop.value].type; }
          if (layout.formConfig && !layout.formConfig.fields?.includes(prop.value)) layout.formConfig.fields = [...(layout.formConfig.fields || []), prop.value];
        }
      });
      close(); ctx.rerender();
    });
    apply.dataset.cellApply = '1'; apply.classList.add('gb-btn-primary'); close.footer.appendChild(apply);
    button(cell.type === 'chart' ? 'チャートのデータ・表示設定' : '内容の詳細設定', () => { close(); _elOpenCellSettings(anchor, cell, ctx, element); });
    button(['field', 'label'].includes(cell.type) ? '枠・背景・文字書式' : '枠・背景', () => { close(); _elShowTopicLayoutCellStylePopup(anchor, cell, ctx, element); });
    for (const [label, front] of [['最前面へ', true], ['最背面へ', false]]) {
      const btn = button(label, () => { ctx.persist('トピックレイアウト: 重なり順', '', layout => {
        const index = layout.cells.findIndex(item => item.id === cell.id);
        if (index < 0 || layout.cells[index].locked) return false;
        const [target] = layout.cells.splice(index, 1); if (front) layout.cells.push(target); else layout.cells.unshift(target);
      }); close(); ctx.rerender(); }); btn.disabled = !!cell.locked;
    }
  };
  select.addEventListener('change', render); render();
}

/* --- レイアウト単位の配色テーマ（要望9） --- */

const EL_THEME_TOKENS = [
  { key: 'bg', label: '背景色', cssVar: '--el-bg', fallback: '--bg2' },
  { key: 'fg', label: '文字色', cssVar: '--el-fg', fallback: '--fg' },
  { key: 'fg2', label: '補助文字色', cssVar: '--el-fg2', fallback: '--fg2' },
  { key: 'accent', label: 'アクセント色', cssVar: '--el-accent', fallback: '--accent' },
  { key: 'border', label: '枠線色', cssVar: '--el-border', fallback: '--border' },
];

function _elShowThemePopup(anchorBtn, ctx) {
  _elCloseEditPopups();
  const popup = document.createElement('div');
  popup.className = 'gb-context-menu el-edit-popup el-theme-popup';
  popup.dataset.e2eId = 'entity-layout-theme-popup';

  const title = document.createElement('div');
  title.className = 'el-popup-title';
  title.textContent = 'レイアウトの配色';
  popup.appendChild(title);

  const rootStyle = getComputedStyle(document.documentElement);
  EL_THEME_TOKENS.forEach(token => {
    const row = document.createElement('div');
    row.className = 'el-popup-row';
    const label = document.createElement('span');
    label.textContent = token.label;
    row.appendChild(label);
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'el-theme-swatch';
    swatch.dataset.e2eId = 'entity-layout-theme-' + token.key;
    swatch.setAttribute('aria-label', token.label + 'を選択');
    const current = () => ctx.layout.theme?.[token.key]
      || rootStyle.getPropertyValue(token.fallback).trim() || '#888888';
    swatch.style.background = current();
    swatch.addEventListener('click', () => {
      if (typeof openColorPalette !== 'function') return;
      openColorPalette(swatch, current(), (color) => {
        if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return;
        if (!color) return;
        swatch.style.background = color;
        ctx.persist('トピックレイアウト: 配色', token.label, (layout) => {
          if (!_elIsObj(layout.theme)) layout.theme = {};
          layout.theme[token.key] = color;
        });
        // 開いたまま即時反映
        const canvas = ctx.grid?.querySelector?.('.el-canvas');
        if (canvas) canvas.style.setProperty(token.cssVar, color);
        if (!_elIsObj(ctx.layout.theme)) ctx.layout.theme = {};
        ctx.layout.theme[token.key] = color;
      });
    });
    row.appendChild(swatch);
    popup.appendChild(row);
  });

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'gb-btn';
  resetBtn.dataset.e2eId = 'entity-layout-theme-reset';
  resetBtn.textContent = 'アプリのテーマに合わせる';
  resetBtn.addEventListener('click', () => {
    if (typeof _elCanMutateGrid === 'function' && !_elCanMutateGrid(ctx.grid, ctx.options)) return;
    close();
    ctx.persist('トピックレイアウト: 配色リセット', '', (layout) => { layout.theme = null; });
    ctx.rerender();
  });
  popup.appendChild(resetBtn);

  const close = _elAttachPopupCommon(popup, anchorBtn);
}

/* レイアウト単位の配色テーマ（Phase C で編集UIを実装）。theme が保存されていれば
   キャンバスルートへスコープしたローカルCSS変数として適用する。 */
function _elApplyLayoutTheme(canvas, layout) {
  const theme = layout?.theme;
  if (!theme || typeof theme !== 'object') return;
  const map = { bg: '--el-bg', fg: '--el-fg', fg2: '--el-fg2', accent: '--el-accent', border: '--el-border' };
  Object.entries(map).forEach(([key, cssVar]) => {
    const value = theme[key];
    if (typeof value === 'string' && value) canvas.style.setProperty(cssVar, value);
  });
}

/* 編集ツールバーへ追加するセル種別ボタン（見出し/罫線/画像 + 配色。チャートは Phase D）。 */
function _elEditToolbarExtraItems(ctx) {
  const items = [];
  const make = (e2eId, icon, label, onClick, popup) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn';
    btn.dataset.e2eId = e2eId;
    if (popup) btn.setAttribute('aria-haspopup', popup);
    btn.innerHTML = (typeof lucide === 'function' ? lucide(icon, 13) : '') + '<span>' + label + '</span>';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick(btn);
    });
    items.push(btn);
    return btn;
  };
  make('entity-layout-add-label', 'heading', '見出し', () => {
    _elAddCell(ctx, { type: 'label', text: '見出し', w: 200, h: 40 }, '見出し');
  });
  make('entity-layout-add-divider', 'minus', '罫線', () => {
    _elAddCell(ctx, { type: 'divider', w: 300, h: 24 }, '罫線');
  });
  make('entity-layout-add-image', 'image', '画像', (btn) => {
    _elShowImageCellPopup(btn, ctx, null);
  }, 'dialog');
  if (typeof _elShowChartCellPopup === 'function') {
    make('entity-layout-add-chart', 'barChart2', 'チャート', (btn) => {
      _elShowChartCellPopup(btn, ctx, null);
    }, 'dialog');
  }
  make('entity-layout-theme-btn', 'palette', '配色', (btn) => {
    _elShowThemePopup(btn, ctx);
  }, 'dialog');
  return items;
}
