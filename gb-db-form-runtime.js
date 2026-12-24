/* Shared scalar inputs, record navigation and form-view rendering. */
(function () {
  'use strict';
  const model = () => globalThis.MeldexDbFormModel;
  const viewSessions = new WeakMap();
  const normalPath = path => String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  function writable(root, dbPath, ctx) {
    return !!root?.isConnected && root.__MeldexRuntimeReadOnly !== true && !ctx?.destroyed && !ctx?.writeBlocked && ctx?.readOnly !== true && ctx?.access !== 'viewer'
      && !_cellUiRuntimeReadOnly(root)
      && !isProductionManagementWriteBlocked(dbPath, ctx);
  }
  async function canWrite(root, dbPath, path, ctx) {
    if (!writable(root, dbPath, ctx)) return false;
    const access = await globalThis.MeldexEntityDetail?.resolveReadOnly?.(path || dbPath, false);
    return writable(root, dbPath, ctx) && !access?.readOnly;
  }
  function validation(cfg, prop, value, ctx) {
    const sheetRules = typeof getValidationRules === 'function' ? getValidationRules(ctx.dbPath) : [];
    const rule = model().ruleFor(cfg, prop, sheetRules);
    const type = ctx.propTypes?.[prop]?.type || 'text';
    const error = model().validate(cfg.labels?.[prop] || prop, value, type, rule);
    if (error) return error;
    if (typeof _validateRangeCheck === 'function') {
      const properties = { ...(ctx.data.properties || {}), [prop]: [{ value, status: '採用' }] };
      for (const item of sheetRules.filter(item => item.enabled !== false && item.type === 'range_check'
        && [item.config?.property, item.config?.compareProperty].includes(prop))) {
        const result = _validateRangeCheck(item, { record: properties }, ['record'], ctx.dbPath, ctx.propTypes);
        if (result.length) return result[0].message;
      }
    }
    return '';
  }
  // 値入力の履歴は、表示中のフォーム（フォームアプリ）またはシートのフォーム表示の範囲へ積む。
  // 範囲なし（共通履歴）へ積むと、別ファイルのCtrl+Zで画面外の入力が戻ってしまう。
  function historyScope(ctx) {
    const app = ctx.options?.ctx?.formApp;
    if (app && typeof app._historyScope === 'function') return app._historyScope();
    if (typeof ctx.options?.historyScope === 'function') return ctx.options.historyScope();
    const dbPath = ctx.options?.ctx?.dbPath || ctx.dbPath || '';
    if (dbPath && typeof _dbViewConfigHistoryScope === 'function') return _dbViewConfigHistoryScope(dbPath);
    return dbPath ? 'db:' + String(dbPath).replace(/\\/g, '/') : '';
  }
  async function saveScalar(ctx, prop, value, candidate) {
    const path = ctx.entityPath;
    const dbPath = typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(path) : ctx.dbPath;
    if (ctx.readOnly || !_elCanMutateGrid(ctx.grid, ctx.options)
      || ctx.options?.beforeWrite && !await ctx.options.beforeWrite()
      || !await canWrite(ctx.grid, dbPath, path, ctx.options?.ctx)) {
      throw new Error('このトピックは読み取り専用です');
    }
    const blocked = typeof checkColumnEditable === 'function' ? checkColumnEditable(dbPath, prop, ctx.options?.ctx) : '';
    if (blocked) throw new Error(blocked);
    if (candidate) {
      // Forms also render outside a Sheet pane. Bind the known entry path and
      // column instead of inferring the format from the currently active app.
      candidate.entry_path = path;
      candidate.property = prop;
      if (ctx.options?.onRevision && ctx.data.revision != null) candidate.entry_revision = ctx.data.revision;
      const old = candidate.value;
      const result = await _apiPutValue(candidate, { new_value: value,
        ...(ctx.options?.onRevision && ctx.data.revision != null ? { baseRevision: ctx.data.revision } : {}) });
      noteRevision(ctx, result);
      candidate.value = value;
      if (typeof historyPush === 'function' && old !== value) {
        const restore = async next => { noteRevision(ctx, await _apiPutValue(candidate, { new_value: next })); candidate.value = next; ctx.rerender(prop); };
        historyPush('フォーム: ' + prop + 'を変更', () => restore(old), () => restore(value), historyScope(ctx), prop);
      }
      return candidate;
    }
    const result = await _apiPostValue(path, prop, value, '採用', '', undefined, { baseRevision: ctx.data.revision });
    noteRevision(ctx, result);
    const created = { property: prop, value, status: '採用', note: '', file: result.path || path,
      entry_path: result.new_path || path, candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result.candidate_index, entry_revision: result.revision };
    if (!ctx.data.properties) ctx.data.properties = {};
    if (!Array.isArray(ctx.data.properties[prop])) ctx.data.properties[prop] = [];
    ctx.data.properties[prop].push(created);
    if (typeof historyPush === 'function') {
      historyPush('フォーム: 項目を入力 ' + prop, async () => {
        noteRevision(ctx, await _apiPutValue(created, { _delete: true }));
        ctx.data.properties[prop] = ctx.data.properties[prop].filter(item => item !== created); ctx.rerender(prop);
      }, async () => {
        const next = await _apiPostValue(path, prop, value, '採用', '');
        noteRevision(ctx, next);
        Object.assign(created, { candidate_id: next?.candidate_id, entry_id: next?.entry_id, candidate_index: next.candidate_index, entry_revision: next.revision, file: next.path || path });
        ctx.data.properties[prop].push(created); ctx.rerender(prop);
      }, historyScope(ctx), prop);
    }
    return created;
  }
  function noteRevision(ctx, result) {
    if (result?.revision == null) return;
    ctx.data.revision = result.revision;
    ctx.options?.onRevision?.(result.revision);
    Object.values(ctx.data.properties || {}).forEach(values => {
      if (Array.isArray(values)) values.forEach(value => { value.entry_revision = result.revision; });
    });
  }
  function renderField(body, cell, ctx) {
    if (!ctx.layout.formConfig || !model().supportsScalar(ctx.propTypes?.[cell.prop]?.type)) return false;
    const cfg = model().forLayout(ctx.layout);
    const prop = cell.prop;
    if (!cfg.fields.includes(prop)) return false;
    const storedValues = Object.hasOwn(ctx.data?.properties || {}, prop) ? ctx.data.properties[prop] : null;
    const values = Array.isArray(storedValues) ? storedValues : [];
    const candidates = typeof filterValues === 'function' ? filterValues(values) : values;
    if (candidates.some(item => item.rich_html)) return false;
    let candidate = candidates[0] || null;
    const row = _buildFormInputRow(prop, cfg, ctx.propTypes?.[prop] || { type: 'text' });
    row.classList.add('gb-form-layout-field'); row.querySelector('.gb-form-input-label')?.remove();
    row.dataset.formField = prop;
    const input = row.querySelector('input,textarea,select');
    const type = input.dataset.formType;
    let savedValue = String(candidate?.value ?? '');
    if (type === 'select' && savedValue && ![...input.options].some(option => option.value === savedValue)) {
      const retained = document.createElement('option'); retained.value = savedValue; retained.textContent = savedValue + '（既存の値）'; input.appendChild(retained);
    }
    if (type === 'checkbox') input.checked = ['true', '1'].includes(savedValue);
    else input.value = type === 'date' && typeof _toInputDateValue === 'function'
      ? _toInputDateValue(savedValue, ctx.propTypes[prop]?.withTime) : savedValue;
    input.disabled = ctx.editMode || ctx.readOnly || !_elCanMutateGrid(ctx.grid, ctx.options)
      || !!checkColumnEditable(ctx.dbPath, prop, ctx.options?.ctx);
    const message = row.querySelector('.gb-form-field-error');
    const read = () => type === 'checkbox' ? String(input.checked) : input.value;
    // Compare the input representation; opening a legacy date/checkbox is not an edit.
    savedValue = read();
    let busy = false;
    const commit = async () => {
      if (busy || input.disabled || !row.isConnected || read() === savedValue) return;
      const value = read(), error = validation(cfg, prop, value, ctx);
      input.setCustomValidity(error); input.setAttribute('aria-invalid', String(!!error));
      message.textContent = error;
      if (error) return;
      busy = true; message.textContent = '保存しています…';
      let succeeded = false;
      const pending = saveScalar(ctx, prop, value, candidate);
      if (!ctx.grid._formPendingSaves) ctx.grid._formPendingSaves = new Set();
      ctx.grid._formPendingSaves.add(pending); ctx.grid.dataset.formHasPending = 'true';
      try {
        candidate = await pending; succeeded = true;
        savedValue = value; input.dataset.formDirty = String(read() !== savedValue);
        message.textContent = '保存しました';
        ctx.grid.querySelectorAll('.gb-form-layout-field').forEach(peer => peer._refreshFormField?.(prop, value, candidate));
        if (typeof _elRefreshLayoutCharts === 'function') _elRefreshLayoutCharts(ctx);
      } catch (error) {
        message.textContent = '保存できません: ' + (error.userMessage || error.message || error);
        input.dataset.formDirty = 'true';
      } finally {
        busy = false; ctx.grid._formPendingSaves.delete(pending);
        if (!ctx.grid._formPendingSaves.size) delete ctx.grid.dataset.formHasPending;
        if (succeeded && row.isConnected && read() !== savedValue) queueMicrotask(commit);
      }
    };
    input.addEventListener('input', () => { input.dataset.formDirty = String(read() !== savedValue); });
    row._refreshFormField = (property, value, latest) => {
      if (property !== prop || busy || input.dataset.formDirty === 'true') return;
      candidate = latest; savedValue = value;
      if (type === 'checkbox') input.checked = value === 'true'; else input.value = value;
      input.setCustomValidity(''); input.removeAttribute('aria-invalid'); message.textContent = '';
    };
    input.addEventListener('change', commit);
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' && !busy) {
        event.preventDefault(); event.stopPropagation();
        if (type === 'checkbox') input.checked = ['true', '1'].includes(savedValue); else input.value = savedValue;
        input.dataset.formDirty = 'false'; input.setCustomValidity(''); input.removeAttribute('aria-invalid'); message.textContent = '';
      }
      if (event.key === 'Enter' && input.tagName !== 'TEXTAREA') { event.preventDefault(); commit(); }
    });
    const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'gb-btn'; retry.textContent = '保存';
    retry.disabled = input.disabled; retry.setAttribute('aria-label', prop + 'を保存'); retry.dataset.e2eId = 'form-field-save-' + prop; retry.addEventListener('click', commit);
    row.appendChild(retry); body.appendChild(row);
    if (candidates.length > 1) {
      const more = document.createElement('details'), summary = document.createElement('summary'); summary.textContent = '候補一覧（' + candidates.length + '件）'; more.appendChild(summary);
      const list = document.createElement('div');
      renderEntityPropValuesInto(list, prop, ctx.data, ctx.entityPath, ctx.propTypes, {
        readOnly: true, viewType: 'form', dbPath: ctx.options?.ctx?.dbPath || ctx.dbPath, ctx: ctx.options?.ctx,
      });
      more.appendChild(list); body.appendChild(more);
    }
    return true;
  }
  function applyNewLayout(form, layout, propTypes, dbPath, ctx) {
    form.classList.add('gb-form-custom-layout');
    const host = document.createElement('div'); host.className = 'el-host';
    const viewport = document.createElement('div'); viewport.className = 'el-viewport';
    const canvas = document.createElement('div'); canvas.className = 'el-canvas';
    canvas.style.width = layout.canvasSize.w + 'px'; canvas.style.height = layout.canvasSize.h + 'px';
    viewport.appendChild(canvas); host.appendChild(viewport);
    if (typeof _elApplyLayoutTheme === 'function') _elApplyLayoutTheme(canvas, layout);
    const rows = [...form.querySelectorAll('.gb-form-input-row')];
    const placed = new Map();
    const chartData = { properties: {} }, charts = [];
    const refreshCharts = () => {
      chartData.properties = Object.fromEntries([...placed].map(([prop, rows]) => {
        const input = rows[0]?.querySelector('input,textarea,select');
        return [prop, input ? [{ value: input.type === 'checkbox' ? input.checked : input.value, status: '採用' }] : []];
      }));
      charts.forEach(({ cell, element, context }) => {
        if (element.isConnected) element.replaceChildren(_elBuildChartCellContent(cell, context, canvas));
      });
    };
    const sync = event => {
      const source = event.target;
      for (const row of placed.get(source.name) || []) {
        const control = row.querySelector('input,textarea,select');
        if (!control || control === source || control.type === 'file') continue;
        control.value = source.value; control.checked = source.checked;
        control.setCustomValidity(source.validity.customError ? source.validationMessage : '');
        control.dataset.formDirty = 'true';
        row.querySelector('.gb-form-field-error').textContent = source.closest('.gb-form-input-row').querySelector('.gb-form-field-error').textContent;
      }
      refreshCharts();
    };
    form.addEventListener('input', sync); form.addEventListener('change', sync);
    for (const cell of model().orderedCells(layout)) {
      if (cell.type !== 'field') {
        const context = { grid: host, entityPath: '', dbPath, data: chartData, layout,
          editMode: false, readOnly: true, options: { ctx, readOnly: true, layoutDraft: { layout } }, propTypes, rerender() {} };
        const element = _elBuildCellElement(cell, context, canvas);
        if (cell.type === 'chart' && (cell.chart?.chartType === 'radar' || cell.chart?.dataSource === 'entry')) charts.push({ cell, element, context });
        element.style.zIndex = String(layout.cells.indexOf(cell)); canvas.appendChild(element);
        continue;
      }
      let row = rows.find(row => row.dataset.formProp === cell.prop);
      if (!row) continue;
      const peers = placed.get(cell.prop) || [];
      if (peers.length && row.querySelector('input')?.type !== 'file') {
        row = _buildFormInputRow(cell.prop, model().forLayout(layout), Object.hasOwn(propTypes, cell.prop) ? propTypes[cell.prop]
          : { type: cell.columnType || 'text', options: cell.columnOptions || [] });
      } else if (peers.length) {
        // File inputs have one upload source; additional placements display the chosen names.
        row = document.createElement('div'); row.textContent = '画像は同じ項目の入力欄から追加してください';
        const source = peers[0].querySelector('input');
        source.addEventListener('change', () => { row.textContent = [...source.files].map(file => file.name).join('、') || '画像未選択'; });
      }
      peers.push(row); placed.set(cell.prop, peers);
      const element = document.createElement('div'); element.className = 'el-cell el-cell-field gb-form-new-cell';
      element.dataset.cellId = cell.id;
      element.dataset.formField = cell.prop;
      element.style.zIndex = String(layout.cells.indexOf(cell));
      for (const [key, value] of Object.entries({ left: cell.x, top: cell.y, width: cell.w, height: cell.h })) element.style[key] = value + 'px';
      _elApplyCellStyle(element, cell, { editMode: false });
      const content = document.createElement('div'); content.className = 'el-cell-content'; content.appendChild(row); element.appendChild(content); canvas.appendChild(element);
      const caption = row.querySelector('.gb-form-input-label');
      if (caption) {
        const text = document.createElement('span'); text.textContent = caption.textContent;
        caption.replaceChildren(); caption.insertAdjacentHTML('beforeend', _elPropIconHtml(cell.prop, propTypes, 13)); caption.appendChild(text);
        MeldexDbTopicLayoutStyle.applyCaptionMode(caption, text, row.querySelector('input,textarea,select'), cell,
          model().forLayout(layout).labels?.[cell.prop] || cell.prop);
        // The input owns the accessible label; the decorative caption must not be a second target.
        caption.removeAttribute('aria-label');
      }
      let wasMissing = false;
      row._syncFormMissingColumn = () => {
        const missing = !Object.prototype.hasOwnProperty.call(propTypes, cell.prop);
        if (!missing && !wasMissing) return;
        wasMissing = missing;
        row.querySelectorAll('input,textarea,select').forEach(input => {
          input.disabled = missing || ctx?.readOnly === true || ctx?.writeBlocked === true || ctx?.destroyed === true
            || _dbFormIsAutomaticColumn(propTypes[cell.prop]) || !!checkColumnEditable(dbPath, cell.prop, ctx);
        });
        if (!missing) {
          row.querySelectorAll('[data-form-add-column],[data-form-add-column-message]').forEach(element => element.remove());
          return;
        }
        if (row.querySelector('[data-form-add-column]')) return;
        const add = document.createElement('button'); add.type = 'button'; add.className = 'gb-btn'; add.textContent = '列を追加';
        add.setAttribute('aria-label', '「' + cell.prop + '」列をシートに追加');
        const message = document.createElement('span'); message.setAttribute('role', 'status'); message.dataset.formAddColumnMessage = cell.prop;
        row.append(add, message);
        add.addEventListener('click', async () => {
          if (!await canWrite(host, dbPath, dbPath, ctx)) return;
          add.disabled = true;
          try {
            const result = await _elAddMissingColumn({ grid: host, dbPath, options: { ctx,
              onSchemaWriteError: ctx?.formApp ? error => _elReportFormColumnError(host, add, message, error) : undefined } }, cell);
            if (result && host.isConnected) {
              Object.defineProperties(propTypes, Object.getOwnPropertyDescriptors(result.propertyTypes));
              peers.forEach(peer => peer._syncFormMissingColumn?.());
              message.textContent = '';
            }
          } catch (error) { message.textContent = error.userMessage || error.message || String(error); }
          finally { add.disabled = false; }
        });
        add.dataset.formAddColumn = cell.prop;
      };
      row._syncFormMissingColumn();
    }
    if (ctx?.formApp) ctx._onFormColumnSchemaChanged = metadata => {
      if (!form.isConnected) return;
      const types = { ...(metadata.property_types || {}) };
      Object.keys(propTypes).forEach(name => delete propTypes[name]); Object.defineProperties(propTypes, Object.getOwnPropertyDescriptors(types));
      for (const peers of placed.values()) peers.forEach(row => row._syncFormMissingColumn?.());
      refreshCharts();
      return true;
    };
    form.querySelector('button[type=submit]').before(host);
    refreshCharts();
    requestAnimationFrame(() => {
      for (const element of canvas.querySelectorAll('.gb-form-new-cell')) {
        const cell = layout.cells.find(cell => cell.id === element.dataset.cellId);
        if (cell) _elAutoFitCellText(element, cell);
      }
    });
  }
  async function confirmLeave(root) {
    for (const popup of document.querySelectorAll('.gb-form-subform-editor,.el-preset-popup')) {
      if (popup._formOwner && (popup._formOwner === root || root.contains(popup._formOwner))
        && popup._requestClose && !await popup._requestClose()) return false;
    }
    if ([root, ...root.querySelectorAll('form')].some(form => form._dbFormSubmitting)) {
      if (typeof showStatus === 'function') showStatus('送信完了までお待ちください');
      return false;
    }
    const hosts = [root, ...root.querySelectorAll('[data-form-has-pending]')];
    await Promise.allSettled(hosts.flatMap(host => [...(host._formPendingSaves || [])]));
    return !root.querySelector('[data-form-dirty="true"]') || await cfConfirm('保存できていない入力を破棄して切り替えますか？');
  }
  function beginSubmissionPreview(form, cfg, {nav, fresh, previous, next}) {
    const preview = document.createElement('section');
    preview.className = 'gb-form-pending-response';
    preview.dataset.formHasPending = 'true'; preview.setAttribute('aria-busy', 'true');
    preview.setAttribute('aria-label', '保存中の回答');
    const title = document.createElement('h3'); title.textContent = '保存中の回答'; preview.appendChild(title);
    const status = document.createElement('p'); status.className = 'gb-form-description'; status.setAttribute('role', 'status');
    status.textContent = '内容を保存しています。保存が確定すると編集できます。'; preview.appendChild(status);
    for (const prop of cfg.fields || []) {
      const input = Array.from(form.elements).find(control => control.name === prop);
      if (!input || input.disabled) continue;
      const row = document.createElement('div'); row.className = 'gb-form-input-row';
      const label = document.createElement('span'); label.className = 'gb-form-input-label'; label.textContent = cfg.labels?.[prop] || prop;
      const output = document.createElement(input.type === 'checkbox' ? 'input' : 'output');
      output.dataset.formPendingProp = prop;
      output.dataset.e2eId = _dbFormControlIdentity(cfg, prop, 'pending-value');
      output.setAttribute('aria-label', label.textContent);
      if (input.type === 'checkbox') { output.type = 'checkbox'; output.checked = input.checked; output.disabled = true; }
      else {
        output.className = 'gb-input gb-form-pending-value';
        output.textContent = input.type === 'file' ? Array.from(input.files || []).map(file => file.name).join(', ') : input.value;
      }
      row.append(label, output); preview.appendChild(row);
    }
    const controls = Array.from(nav.querySelectorAll('button,select,input')).map(control => [control, control.disabled]);
    const focused = document.activeElement, hidden = form.hidden, freshLabel = fresh.textContent;
    const caret = typeof focused?.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
    controls.forEach(([control]) => { control.disabled = true; }); fresh.textContent = '新しい回答（保存中）';
    form.hidden = true; form.after(preview);
    let finished = false;
    return { finish(confirmed) {
      if (finished) return; finished = true;
      const active = document.activeElement;
      const ownsFocus = active === document.body || preview.contains(active) || form.contains(active);
      preview.remove(); form.hidden = hidden; fresh.textContent = freshLabel;
      for (const [control, disabled] of controls) {
        if (!confirmed || control !== previous && control !== next) control.disabled = disabled;
      }
      if (!confirmed && ownsFocus && focused?.isConnected && form.contains(focused) && form.getClientRects().length) {
        focused.focus({preventScroll:true});
        if (caret && focused.setSelectionRange) focused.setSelectionRange(...caret);
      }
    }};
  }
  function renderView(root, dbPath, cfg, propTypes, ctx) {
    const owner = ctx?.containerEl || root;
    let session = viewSessions.get(owner);
    if (!session || session.dbPath !== dbPath) {
      const linkedEntry = ctx?.formApp?._embeddedEntryPath || '';
      const base = typeof state !== 'undefined' ? state.vaultPath : '';
      const comparable = path => normalPath(globalThis.GBPathUtils?.resolveForClipboard?.(path, base) || path);
      const initial = comparable(linkedEntry).replace(/\/[^/]+$/, '') === comparable(dbPath) ? linkedEntry : '';
      session = { dbPath, path: initial, continuous: false, created: new Map() }; viewSessions.set(owner, session);
    }
    const nav = document.createElement('div'); nav.className = 'gb-form-record-nav'; root.appendChild(nav);
    const select = document.createElement('select'); select.className = 'gb-select'; select.setAttribute('aria-label', '入力・閲覧するトピック'); select.dataset.e2eId = 'form-record-select';
    const fresh = document.createElement('option'); fresh.value = ''; fresh.textContent = '新規入力'; select.appendChild(fresh);
    const pivot = ctx?.pivotData || globalThis.state?.pivotData || { entities: {} };
    for (const name of Object.keys(pivot.entities || {})) {
      const option = document.createElement('option'); option.value = _entityPath(dbPath, name, pivot); option.textContent = name;
      select.appendChild(option);
    }
    for (const [path, name] of session.created) {
      if ([...select.options].some(option => normalPath(option.value) === normalPath(path))) continue;
      const option = document.createElement('option'); option.value = path; option.textContent = name; select.appendChild(option);
    }
    select.value = session.path;
    function updateRecordTitle(path, name) {
      if (!select.isConnected) return;
      const target = normalPath(path);
      for (const option of select.options) {
        if (normalPath(option.value) === target) option.textContent = name;
      }
      for (const key of session.created.keys()) {
        if (normalPath(key) === target) session.created.set(key, name);
      }
    }
    const change = async path => {
      const request = ++changeRequest;
      if (!await confirmLeave(panel)) {
        if (request === changeRequest) select.value = session.path;
        return;
      }
      if (request !== changeRequest || !panel.isConnected) return;
      // 詳細が読み込み中でも、旧レコードの遅い描画で新規入力を上書きさせない。
      // 保存を完了できないときは詳細と選択先を保持する。
      const detail = panel._meldexEntityDetailController;
      if (detail) {
        const closed = await detail.dispose().catch(() => false);
        if (request !== changeRequest || !panel.isConnected) return;
        if (!closed) { select.value = session.path; return; }
      }
      session.path = path; select.value = path; await renderRecord();
    };
    const button = (label, fn, e2eId) => { const result = document.createElement('button'); result.type = 'button'; result.className = 'gb-btn'; result.textContent = label; result.dataset.e2eId = e2eId; result.addEventListener('click', fn); nav.appendChild(result); return result; };
    const previous = button('前のトピック', () => change(select.options[Math.max(1, select.selectedIndex - 1)]?.value || ''), 'form-record-previous');
    nav.appendChild(select);
    const next = button('次のトピック', () => change(select.options[Math.min(select.options.length - 1, select.selectedIndex + 1)]?.value || ''), 'form-record-next');
    button('新規入力', () => change(''), 'form-record-new');
    const continuous = document.createElement('label');
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = session.continuous; checkbox.dataset.e2eId = 'form-record-continuous';
    continuous.append(checkbox, document.createTextNode('続けて新規入力')); nav.appendChild(continuous);
    checkbox.addEventListener('change', () => { session.continuous = checkbox.checked; });
    select.addEventListener('change', () => change(select.value));
    const panel = document.createElement('div'); panel.className = 'gb-form-record-panel'; root.appendChild(panel);
    let generation = 0, changeRequest = 0;
    async function renderRecord() {
      const current = ++generation;
      panel.replaceChildren();
      previous.disabled = select.selectedIndex <= 1; next.disabled = select.selectedIndex >= select.options.length - 1;
      if (!session.path) {
        const fields = cfg.fields.filter(prop => !checkColumnEditable(dbPath, prop, ctx));
        const effective = { ...cfg, fields, required: cfg.required.filter(prop => fields.includes(prop)), submitLabel: 'トピックを作成' };
        const layout = ctx?.formApp?.getLayout() || _elGetState(dbPath).layouts.find(item => item.id === cfg.layoutId);
        const displayTypes = { ...propTypes };
        (layout?.cells || []).forEach(cell => {
          if (cell.type === 'field' && !Object.hasOwn(displayTypes, cell.prop)) Object.defineProperty(displayTypes, cell.prop, {
            value: { type: cell.columnType || 'text', options: cell.columnOptions || [] }, enumerable: true, writable: true, configurable: true,
          });
        });
        const ownerApp = ctx?.formApp, ownerDoc = ownerApp?.store?.doc?.meldex?.document_id;
        const form = _buildFormAnswerPanel(dbPath, effective, displayTypes, false, { ctx,
          historyScope: () => ownerApp?._historyScope?.() || (typeof _dbViewConfigHistoryScope === 'function' ? _dbViewConfigHistoryScope(dbPath) : 'db:' + dbPath),
          ownerRoot: () => ctx?.containerEl || panel,
          async onHistoryChanged() {
            const updated = await apiFetch('/pivot?path=' + encodeURIComponent(dbPath));
            const paths = new Set(Object.keys(updated.entities || {}).map(name => normalPath(_entityPath(dbPath, name, updated))));
            for (const path of session.created.keys()) if (!paths.has(normalPath(path))) session.created.delete(path);
            if (session.path && !paths.has(normalPath(session.path))) { session.historyPath = session.path; session.path = ''; }
            else if (!session.path && session.historyPath && paths.has(normalPath(session.historyPath))) { session.path = session.historyPath; session.historyPath = ''; }
            if (ctx) ctx.pivotData = updated;
            if (typeof _elInvalidatePivotData === 'function') _elInvalidatePivotData(dbPath);
            if (panel.isConnected) {
              select.replaceChildren(fresh);
              for (const name of Object.keys(updated.entities || {})) {
                const option = document.createElement('option'); option.value = _entityPath(dbPath, name, updated); option.textContent = name; select.appendChild(option);
              }
              select.value = session.path; await renderRecord();
            } else if (ownerApp?.el && ownerApp.ctx?.dbPath === dbPath && (!ownerDoc || ownerApp.store?.doc?.meldex?.document_id === ownerDoc)) {
              ownerApp.ctx.pivotData = updated; renderDbFormView(ownerApp.ctx);
            }
          },
          onSubmitting: form => beginSubmissionPreview(form, effective, {nav, fresh, previous, next}),
          canWrite: () => canWrite(panel, dbPath, dbPath, ctx), async onCreated(result) {
          if (typeof _elInvalidatePivotData === 'function') _elInvalidatePivotData(dbPath);
          const name = result.name || result.entity || (result.path || '').split(/[\\/]/).at(-1)?.replace(/\.md$/, '') || 'トピック';
          session.created.set(result.path, name);
          const option = document.createElement('option'); option.value = result.path; option.textContent = name; select.appendChild(option);
          session.path = session.continuous ? '' : result.path; select.value = session.path; await renderRecord();
        } });
        if (layout) applyNewLayout(form, layout, propTypes, dbPath, ctx);
        form.addEventListener('input', event => { if (event.target.matches('input,textarea,select')) event.target.dataset.formDirty = 'true'; });
        panel.appendChild(form);
        if (!writable(panel, dbPath, ctx)) form.querySelectorAll('input,textarea,select,button').forEach(control => { control.disabled = true; });
        return;
      }
      const path = session.path;
      panel.textContent = 'トピックを読み込んでいます…';
      try {
        const [data, access] = await Promise.all([apiFetch('/entity?path=' + encodeURIComponent(path)), MeldexEntityDetail.resolveReadOnly(path, false)]);
        if (!panel.isConnected || generation !== current) return;
        panel.replaceChildren();
        const layout = ctx?.formApp?.getLayout() || _elGetState(dbPath).layouts.find(item => item.id === cfg.layoutId);
        if (layout) _elRenderLayoutBody(panel, data, path, { propTypes, ctx, readOnly: access.readOnly || ctx?.readOnly, formLayout: ctx?.formApp?.getLayout() }, dbPath, layout.id, renderRecord);
        else {
          if (ctx?.formApp?._embeddedEntryPath) {
            // A topic form edits the enclosing record. Do not recursively mount
            // that topic's linked files inside its own form application.
            renderEntityPropsGridInto(panel, data, path, { parentDb: dbPath, propTypes, ctx, emptyProperties: cfg.fields,
              topicTabs: true, readOnly: access.readOnly || ctx?.readOnly });
          } else {
            const hint = document.createElement('p'); hint.textContent = '既存トピックの編集には共通レイアウトを選択してください。'; panel.appendChild(hint);
            await MeldexEntityDetail.mount({ root: panel, path, data, surface: 'main', readOnly: access.readOnly, ctx, emptyProperties: cfg.fields,
              onTitleChange: name => updateRecordTitle(path, name),
              historyScope: () => ctx?.formApp?._historyScope?.() || (typeof _dbViewConfigHistoryScope === 'function' ? _dbViewConfigHistoryScope(dbPath) : 'db:' + dbPath),
            }).ready;
          }
        }
      } catch (error) {
        if (generation === current && panel.isConnected) {
          panel.textContent = '読み込めません: ' + (error.userMessage || error.message || error);
          const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '再読込'; retry.addEventListener('click', renderRecord); panel.appendChild(retry);
        }
      }
    }
    renderRecord();
  }
  globalThis.MeldexDbFormRuntime = { renderField, renderView, canWrite, writable, validation, saveScalar, confirmLeave, normalPath, applyNewLayout, historyScope };
})();
