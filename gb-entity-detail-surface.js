/* Shared editable entity detail surface for main and right-sidebar panels. */
(function () {
  'use strict';

  let instanceSeq = 0;

  function parentDir(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/[^/]+$/, '');
  }

  // トピックの場所が今の保存先ではない時（タブや参照が、トピックのIDや表示名のファイルを指したまま残っている）に、
  // そのシート、またはそのシートのリレーション先のシートから、IDか表示名が同じトピックの今の保存先を探す
  // （2026-11-27 起動時に戻したサブパネルのタブが ent_xxx.md を指して404になっていた）。
  async function findStoredEntityPath(path) {
    const normalized = String(path || '').replace(/\\/g, '/');
    const parent = parentDir(normalized);
    const key = normalized.split('/').pop()?.replace(/\.md$/i, '') || '';
    if (!parent || !key) return null;
    const probe = { silentError: true, skipBrowseCache: true, headers: { 'X-Meldex-Relation-Probe': 'true' } };
    const lookIn = async sheet => {
      const pivot = await apiFetch('/pivot?path=' + encodeURIComponent(sheet), probe).catch(() => null);
      if (!pivot || pivot.relation_target_unavailable) return null;
      for (const [name, entity] of Object.entries(pivot.entities || {})) {
        const stored = String(entity?._entry_path || '').replace(/\\/g, '/');
        if (!stored || stored === normalized) continue;
        if ((entity?._id || entity?.entry_id) === key || name === key) return { path: stored, name };
      }
      return null;
    };
    const direct = await lookIn(parent);
    if (direct) return direct;
    const meta = await apiFetch('/db-metadata?path=' + encodeURIComponent(parent), probe).catch(() => null);
    // M-026: 参照先シートは番号で分かっている今の場所を先に使う（1回のまとめた照会。分からなければ書かれたパス）。
    if (meta?.property_types && typeof _dbPrimeRelationTargetIds === 'function') {
      await _dbPrimeRelationTargetIds(parent, meta.property_types).catch(() => 0);
    }
    const relationSheets = [...new Set(Object.values(meta?.property_types || {})
      .map(type => String((typeof _dbRelationTargetPathById === 'function' && _dbRelationTargetPathById(type))
        || type?.relationDb || '').trim()).filter(Boolean))].slice(0, 8);
    for (const sheet of relationSheets) {
      const found = await lookIn(sheet);
      if (found) return found;
    }
    return null;
  }

  function entityName(data, path) {
    const name = data?.entity || String(path || '').split(/[\\/]/).pop()?.replace(/\.md$/i, '') || '';
    return typeof _dbTopicDisplayName === 'function' ? _dbTopicDisplayName(name, data) : name;
  }

  function xPostId(data) {
    const direct = String(data?.post_id || '').trim();
    if (direct) return direct;
    const values = data?.properties?.['ポストID'];
    for (const item of Array.isArray(values) ? values : []) {
      const value = String(item?.value ?? item ?? '').trim();
      if (value) return value;
    }
    return '';
  }

  // Xからの再インポートは、本体（デスクトップ版）のサーバーが X を読み取って保存する（/x-bookmarks/reimport）。
  // Cloud（ブラウザからDropboxへ直接保存する版）にはその読み取り口が無く、押しても必ず失敗するのでボタンを出さない。
  function xReimportAvailable() {
    return typeof window.reimportXBookmarkPost === 'function'
      && window.MeldexRuntimeAdapter?.isBrowserDataMode?.() !== true;
  }

  // 再インポートの取り消し・やり直し用に、回答の値（列ごとの候補）を保存先の並び順で控える。
  function xReimportCandidate(item) {
    return { value: item?.value == null ? '' : String(item.value), status: String(item?.status || '採用'),
      note: String(item?.note || ''), rich_html: String(item?.rich_html || ''),
      link: item?.link && typeof item.link === 'object' ? { ...item.link } : null };
  }

  function xReimportStored(values) {
    return (Array.isArray(values) ? values : []).filter(item => item && typeof item === 'object')
      .map((item, order) => ({ item, order }))
      .sort((a, b) => (Number(a.item.candidate_index ?? a.order) - Number(b.item.candidate_index ?? b.order)) || (a.order - b.order))
      .map(row => row.item);
  }

  function xReimportSnapshot(data) {
    const snapshot = {};
    for (const [name, values] of Object.entries(data?.properties || {})) {
      snapshot[name] = xReimportStored(values).map(xReimportCandidate);
    }
    return snapshot;
  }

  // 取り消しで戻すのは、利用者が編集できる列だけ。取り込み列（property_types の source 付き。ポスト本文・投稿者など）は
  // 画面でも保存の入口（/value）でも編集を受け付けないので手直しが存在せず、書き戻そうとすると403で取り消し全体が失敗する。
  function xReimportChangedProps(before, after, propertyTypes) {
    return [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])]
      .filter(name => !propertyTypes?.[name]?.source)
      .filter(name => JSON.stringify(before?.[name] || []) !== JSON.stringify(after?.[name] || []));
  }

  // 控えた内容へ、変わった列だけを書き戻す。書き込みは回答の値の編集と同じ入口（_apiPutValue / _apiPostValue）を通す。
  // 保存先をいま読み直した版と、その時のセルの中身を添えるので、画面が覚えている古い版で拒否されない。
  async function applyXReimportSnapshot(path, names, target) {
    const current = await apiFetch('/entity?path=' + encodeURIComponent(path), { cache: 'no-store', skipBrowseCache: true });
    let revision = Number(current?.revision);
    const entryId = String(current?.entry_id || current?.id || '');
    for (const name of names) {
      const live = xReimportStored(current?.properties?.[name]).map((item, idx) => ({
        ...item,
        file: item?.file || path,
        entry_path: item?.entry_path || path,
        property: item?.property || name,
        candidate_index: item?.candidate_index ?? idx,
        ...(entryId && !item?.entry_id ? { entry_id: entryId } : {}),
      }));
      const want = target?.[name] || [];
      const guard = () => ({
        cell_base: live.map(item => ({ value: item.value == null ? '' : String(item.value), status: String(item.status || '採用') })),
        ...(Number.isInteger(revision) && revision >= 0 ? { baseRevision: revision, __revisionFromRead: true } : {}),
      });
      const stamp = result => { if (result?.revision != null) revision = Number(result.revision); };
      for (let index = 0; index < Math.min(live.length, want.length); index += 1) {
        const next = want[index];
        if (JSON.stringify(xReimportCandidate(live[index])) === JSON.stringify(next)) continue;
        stamp(await _apiPutValue(live[index], { new_value: next.value, new_rich_html: next.rich_html,
          new_status: next.status, new_note: next.note, new_link: next.link, ...guard() }));
        live[index].value = next.value; live[index].status = next.status;
      }
      for (let index = live.length - 1; index >= want.length; index -= 1) {
        stamp(await _apiPutValue(live[index], { _delete: true, ...guard() }));
        live.pop();
      }
      for (let index = live.length; index < want.length; index += 1) {
        const next = want[index];
        const created = await _apiPostValue(path, name, next.value, next.status, next.note, next.rich_html || undefined, {
          ...(entryId ? { entry_id: entryId } : {}), ...(next.link ? { link: next.link } : {}),
          ...(Number.isInteger(revision) && revision >= 0 ? { baseRevision: revision } : {}),
        });
        stamp(created);
        live.push({
          file: created?.path || created?.file || path,
          entry_path: created?.new_path || created?.path || path,
          property: name,
          candidate_index: created?.candidate_index ?? index,
          ...(created?.candidate_id ? { candidate_id: created.candidate_id } : {}),
          ...(entryId ? { entry_id: entryId } : {}),
          value: next.value,
          status: next.status,
        });
      }
    }
  }

  function firstPropertyValue(data, name) {
    const values = data?.properties?.[name];
    for (const item of Array.isArray(values) ? values : []) {
      const value = String(item?.value ?? item ?? '').trim();
      if (value) return value;
    }
    return '';
  }

  // HTMLスナップショットの書かれたパスと、添付から取った時はその添付の参照の番号（dropbox_id）。
  function htmlSnapshotReference(data) {
    const direct = data?.html_snapshot ?? data?.htmlSnapshot;
    const candidates = [
      { path: firstPropertyValue(data, 'HTML'), id: '' },
      { path: typeof direct === 'string' ? direct : direct?.path || direct?.src || direct?.file, id: '' },
    ];
    for (const item of Array.isArray(data?.entry_attachments) ? data.entry_attachments : []) {
      const path = String(item?.path || item?.src || '');
      if (String(item?.kind || '').toLowerCase() === 'html' || /\.html?(?:$|[?#])/i.test(path)) {
        candidates.push({ path, id: typeof item?.dropbox_id === 'string' ? item.dropbox_id : '' });
      }
    }
    const found = candidates.map(row => ({ path: String(row.path || '').trim(), id: row.id }))
      .find(row => /\.html?(?:$|[?#])/i.test(row.path));
    return found ? { path: found.path.replace(/\\/g, '/'), id: found.id } : { path: '', id: '' };
  }

  function htmlSnapshotPath(data) {
    return htmlSnapshotReference(data).path;
  }

  function fileRawUrl(path) {
    if (/^(?:https?:|data:|blob:|\/api\/)/i.test(path)) return path;
    return window.MeldexResourceUrl?.fileRaw?.(path, {static_preview: 1}) || '/api/file-raw?path=' + encodeURIComponent(path) + '&static_preview=1';
  }

  function icon(name, size = 14) {
    return typeof lucide === 'function' ? lucide(name, size) : '';
  }

  function button(label, iconName, action, e2eId = '') {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'entity-create-action-btn meldex-entity-detail-action';
    el.dataset.e2eId = e2eId || ('entity-detail-action-' + iconName);
    el.setAttribute('aria-label', label);
    el.title = label;
    const iconBox = document.createElement('span');
    iconBox.className = 'entity-create-action-icon';
    iconBox.setAttribute('aria-hidden', 'true');
    iconBox.innerHTML = icon(iconName, 14);
    el.appendChild(iconBox);
    const text = document.createElement('span');
    text.className = 'entity-create-action-label';
    text.textContent = label;
    el.appendChild(text);
    el.addEventListener('click', action);
    return el;
  }

  function stripIds(root, surface) {
    root.querySelectorAll('[id]').forEach(el => { if (!el.id.startsWith('linked-')) el.removeAttribute('id'); });
    // DOM の id は同時表示面で重複できないため除去する。一方 data-e2e-id は
    // 表示面をまたぐ製品契約であり、呼び出し側が各 surface の root 内へ
    // スコープして参照する。ここで接頭辞を付けると、右サイドバーだけ
    // プロパティ・リンクファイル・作成操作を特定できなくなる。
  }

  function applyReadOnly(root, readOnly, reason) {
    root.dataset.readOnly = readOnly ? '1' : '0';
    root.setAttribute('aria-readonly', readOnly ? 'true' : 'false');
    // トピック名のように書式なしの入力欄は、編集できる状態へ戻す時も書式なし（plaintext-only）のまま戻す。
    root.querySelectorAll('[contenteditable]').forEach(el => {
      const mode = el.dataset.editableMode || (el.matches('.callout-block,.callout-icon,.quote-cite,._nl-id') ? 'false' : 'true');
      el.setAttribute('contenteditable', readOnly ? 'false' : mode);
    });
    root.querySelectorAll('input, textarea, select').forEach(el => {
      if ('readOnly' in el) el.readOnly = readOnly;
      if (el.tagName === 'SELECT') el.disabled = readOnly;
    });
    root.querySelectorAll('button').forEach(el => {
      if (el.dataset.allowReadonly === '1') return;
      el.disabled = readOnly;
      if (readOnly) el.setAttribute('aria-disabled', 'true');
    });
    let notice = root.querySelector('.meldex-entity-detail-readonly');
    if (!readOnly) {
      notice?.remove();
      return;
    }
    if (!notice) {
      notice = document.createElement('div');
      notice.className = 'meldex-entity-detail-readonly';
      notice.setAttribute('role', 'status');
      root.prepend(notice);
    }
    notice.textContent = reason || '読み取り専用です';
  }

  async function resolveReadOnly(path, explicit) {
    if (document.body?.dataset?.cloudQuotaBlocked === '1') {
      return { readOnly: true, reason: '容量上限のため編集できません' };
    }
    if (explicit === true || document.body?.dataset?.cloudReadonly === '1') {
      return { readOnly: true, reason: '閲覧専用のため編集できません' };
    }
    try {
      const result = await apiFetch('/file-lock/check?path=' + encodeURIComponent(path), { silentError: true });
      if (result?.locked) {
        return {
          readOnly: true,
          reason: '編集ロック中' + (result.entry?.lock_reason ? '（' + result.entry.lock_reason + '）' : '') + 'です',
        };
      }
    } catch {}
    return { readOnly: !!explicit, reason: '' };
  }

  function formatButton(label, iconName, command, value) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'tb-icon-btn';
    el.dataset.e2eId = 'entity-detail-format-' + command;
    el.title = label;
    el.setAttribute('aria-label', label);
    el.innerHTML = icon(iconName, 15) || label;
    el.addEventListener('mousedown', event => event.preventDefault());
    el.addEventListener('click', () => document.execCommand(command, false, value || null));
    return el;
  }

  function buildToolbar(editor) {
    const toolbar = document.createElement('div');
    toolbar.className = 'gb-toolbar meldex-entity-detail-toolbar';
    [
      ['太字', 'bold', 'bold'],
      ['斜体', 'italic', 'italic'],
      ['下線', 'underline', 'underline'],
      ['箇条書き', 'list', 'insertUnorderedList'],
      ['番号付きリスト', 'listOrdered', 'insertOrderedList'],
    ].forEach(([label, iconName, command]) => toolbar.appendChild(formatButton(label, iconName, command)));
    const link = formatButton('リンク', 'link', 'createLink');
    link.addEventListener('click', event => {
      event.stopImmediatePropagation();
      const selection = window.getSelection?.();
      const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
      if (typeof showLinkInsertModal === 'function') {
        showLinkInsertModal(range);
      }
    }, true);
    toolbar.appendChild(link);
    const types = window.MeldexNoteBlockTypes;
    if (types) {
      const blockButtons = new Map();
      for (const id of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'quote', 'callout', 'code']) {
        const definition = types.getType(id);
        const control = button(definition.label, definition.icon, () => {
          const selection = window.getSelection();
          if (!selection?.rangeCount) return;
          const range = selection.getRangeAt(0).cloneRange();
          types.convertSelectionTo(id, { editable: editor, range, toggle: true });
        });
        control.classList.add('tb-icon-btn');
        control.dataset.meldexEditAction = '1';
        control.addEventListener('mousedown', event => event.preventDefault());
        toolbar.appendChild(control);
        blockButtons.set(id, control);
      }
      const sync = () => {
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        const id = range && editor.contains(range.startContainer)
          ? types.getBlockTypeId(types.resolveCurrentBlock(editor, range)) : '';
        blockButtons.forEach((control, key) => {
          control.setAttribute('aria-pressed', String(key === id));
          control.classList.toggle('active', key === id);
        });
      };
      editor.addEventListener('keyup', sync);
      editor.addEventListener('pointerup', sync);
      editor.addEventListener('focusin', sync);
      editor.addEventListener('input', sync);
      sync();
    }
    return toolbar;
  }

  async function refreshValueHistory(scope, entryId, path, change) {
    for (const root of document.querySelectorAll('[data-meldex-entity-detail]')) {
      const controller = root._meldexEntityDetailController;
      const target = controller?.valueHistoryTarget?.();
      if (!target?.connected || target.scope !== scope) continue;
      await controller.ready;
      const current = controller.valueHistoryTarget();
      if (!current.connected || current.scope !== scope) continue;
      if (entryId ? current.entryId !== entryId : current.path !== path) continue;
      const focused = document.activeElement;
      const focusId = root.contains(focused) ? focused?.dataset?.e2eId : '';
      const sameControls = () => Array.from(root.querySelectorAll('[data-e2e-id]'))
        .filter(control => control.dataset.e2eId === focusId);
      const focusIndex = focusId ? sameControls().indexOf(focused) : -1;
      const propertyRefreshed = !!change?.property && typeof controller.refreshValueProperty === 'function'
        && await controller.refreshValueProperty(change.property, change.entitySnapshot);
      if (!propertyRefreshed) {
        await controller.rerender();
        // The columns tab is selected asynchronously and may replace its controls once more.
        await root.querySelector('.meldex-entity-attachments-section')?._linkedFiles?.flush?.();
      }
      // Do not steal focus if the user moved elsewhere while the value was loading.
      if (focusIndex >= 0 && (document.activeElement === focused || document.activeElement === document.body)) {
        sameControls()[focusIndex]?.focus({ preventScroll: true });
      }
    }
  }

  async function refreshTitleHistoryOwners(scope, entryId, path, flushOnly = false) {
    const matches = target => target?.connected && target.scope === scope
      && (entryId ? target.entryId === entryId : target.path === path);
    for (const root of document.querySelectorAll('[data-meldex-entity-detail]')) {
      const controller = root._meldexEntityDetailController;
      if (!matches(controller?.valueHistoryTarget?.())) continue;
      await controller.ready;
      if (root._meldexEntityDetailController !== controller || !matches(controller.valueHistoryTarget())) continue;
      if (flushOnly) {
        if (await controller.flush() === false) throw new Error('回答の編集を保存できませんでした');
      } else await controller.refreshTitleHistory?.();
    }
  }

  async function refreshAttachmentsHistory(path, scope, selectedId, flushOnly = false) {
    // 添付の履歴は添付の欄と同じ範囲（シートの横ではシートの範囲）に積まれるので、その範囲で照合する。
    // 回答の値の範囲で照合すると、シートの横のトピックで取り消し・やり直しの後に添付の欄が描き直されなかった（2026-11-21 から）。
    const matches = target => target?.connected && target.path === path && (target.scope || '') === (scope || '');
    const targetOf = controller => controller?.attachmentHistoryTarget?.() || controller?.valueHistoryTarget?.();
    for (const root of document.querySelectorAll('[data-meldex-entity-detail]')) {
      const controller = root._meldexEntityDetailController;
      if (!matches(targetOf(controller))) continue;
      await controller.ready;
      if (root._meldexEntityDetailController !== controller || !matches(targetOf(controller))) continue;
      if (flushOnly) {
        if (await controller.flush() === false) throw new Error('回答の編集を保存できませんでした');
      } else {
        // 取り消し・やり直しで戻した添付は表示するが、その編集画面へは入らない（入るとその画面の履歴の範囲になり、
        // 続く Ctrl+Y・Ctrl+Z がトピックの操作に効かなかった）。
        await controller.refreshAttachments(selectedId, { activate: false });
      }
    }
  }

  async function refreshViewConfigHistory(dbPath, scope) {
    const matches = target => target?.connected && target.path === dbPath
      && (typeof scope !== 'string' || target.scope === scope);
    for (const root of document.querySelectorAll('[data-meldex-entity-detail]')) {
      const controller = root._meldexEntityDetailController;
      if (!matches(controller?.viewConfigHistoryTarget?.())) continue;
      await controller.ready;
      if (root._meldexEntityDetailController !== controller || !matches(controller.viewConfigHistoryTarget())) continue;
      await controller.refreshViewConfig?.();
    }
  }

  function mount(rootOrOptions, path, surface, readOnly) {
    const options = rootOrOptions?.nodeType
      ? { root: rootOrOptions, path, surface, readOnly }
      : (rootOrOptions || {});
    const root = options.root;
    if (!root || !options.path) {
      return { ready: Promise.resolve(false), flush: async () => false, dispose: async () => false };
    }
    const previous = root._meldexEntityDetailController || null;
    const previousDispose = previous?.dispose?.();
    const id = 'entity-detail-' + (++instanceSeq);
    const state = {
      id,
      root,
      path: options.path,
      surface: options.surface || 'main',
      disposed: false,
      dirty: false,
      changeSeq: 0,
      timer: 0,
      saving: null,
      editor: null,
      data: options.data || null,
      staticContent: false,
      attachmentRefreshSeq: 0,
      titleSaving: null,
      titleFailed: false,
    };

    async function save() {
      if (state.disposed) return false;
      while (state.saving) {
        if (!await state.saving.catch(() => false)) return false;
      }
      if (state.staticContent || !state.dirty) return true;
      if (!state.editor || state.root.dataset.readOnly === '1') return state.root.dataset.readOnly === '1';
      clearTimeout(state.timer);
      state.timer = 0;
      const savingSeq = state.changeSeq;
      const markdown = window.MeldexNoteSaveAdapter?.serialize?.(state.editor)
        ?? (typeof htmlToMd === 'function' ? htmlToMd(state.editor.innerHTML) : state.editor.textContent);
      state.saving = Promise.resolve(_saveEntityFreeText(
        state.editor,
        state.path,
        markdown,
        { reason: 'entity-detail-surface' },
      ))
        .then(saved => {
          if (saved) {
            if (state.data && state.editor?.dataset.lastSavedRevision) {
              state.data.revision = Number(state.editor.dataset.lastSavedRevision);
              state.data.page_content = state.editor.dataset.lastSavedMd || '';
            }
            if (state.changeSeq === savingSeq) state.dirty = false;
          }
          return !!saved;
        })
        .finally(() => { state.saving = null; });
      return state.saving;
    }

    async function flush() {
      clearTimeout(state.timer);
      state.timer = 0;
      if (state.saving && !await state.saving.catch(() => false)) return false;
      if (state.titleSaving && !await state.titleSaving) return false;
      if (state.titleFailed) return false;
      const links = root.querySelector('.meldex-entity-attachments-section');
      if (links?._linkedFiles && !await links._linkedFiles.flush()) return false;
      if (state.defaultForm && !await state.defaultForm.flush()) return false;
      return save();
    }

    async function dispose() {
      if (state.disposed) return true;
      // 片付けの時に保存待ちの入力があったか（次に同じトピックを描く側が、古い内容で描かないための印）。
      if (state.dirty || state.saving || state.timer) controller.savedWhileClosing = true;
      if (!await flush().catch(() => false)) return false;
      if (await root.querySelector('.meldex-entity-attachments-section')?._linkedFiles?.dispose?.() === false) return false;
      state.disposed = true;
      state.editorCleanup?.();
      state.editorCleanup = null;
      state.valuesCleanup?.();
      state.titleCleanup?.();
      if (options.parentHost) options.parentHost.replaceChildren();
      clearTimeout(state.timer);
      if (root._meldexEntityDetailController === controller) delete root._meldexEntityDetailController;
      return true;
    }

    async function refreshAttachmentsOnly(selectedId, refreshOptions = {}) {
      const refreshSeq = ++state.attachmentRefreshSeq;
      const localViewConfigOnly = refreshOptions.localViewConfigOnly === true;
      try {
        const committed = refreshOptions.committedEntity;
        const entityId = value => String(value?.entry_id || value?._id || value?.id || '');
        const usableCommit = committed && committed.path === state.path && entityId(committed)
          && entityId(committed) === entityId(state.data) && Number.isInteger(committed.revision)
          && committed.revision >= Number(state.data?.revision || 0) && Array.isArray(committed.entry_attachments);
        let refreshed = localViewConfigOnly ? null : usableCommit ? committed
          : await apiFetch('/entity?path=' + encodeURIComponent(state.path), { silentError: true });
        if (state.disposed || root.dataset.meldexEntityDetail !== id || refreshSeq !== state.attachmentRefreshSeq) {
          return false;
        }
        const currentSection = root.querySelector('.meldex-entity-attachments-section');
        if (!currentSection
          || typeof MeldexSheetEntryAttachments === 'undefined'
          || typeof MeldexSheetEntryAttachments.renderEntryAttachmentsSection !== 'function') {
          return false;
        }
        const canRefreshInPlace = typeof currentSection._linkedFiles?.refresh === 'function';
        if (!canRefreshInPlace && currentSection._linkedFiles && !await currentSection._linkedFiles.dispose()) return false;
        if (state.disposed || refreshSeq !== state.attachmentRefreshSeq) return false;
        // Layout settings change neither attachments nor the record's CAS base.
        // Read the current snapshot after linked editors finish flushing.
        if (localViewConfigOnly) refreshed = state.data;
        const nextSectionData = {
          ...(state.data || {}),
          entry_attachments: Array.isArray(refreshed?.entry_attachments) ? refreshed.entry_attachments : [],
          revision: refreshed?.revision ?? state.data?.revision,
        };
        if (canRefreshInPlace) {
          if (!await currentSection._linkedFiles.refresh(nextSectionData, {
            selectedId,
            ...(typeof refreshOptions.activate === 'boolean' ? { activate: refreshOptions.activate } : {}),
            htmlSnapshotPath: htmlSnapshotPath(nextSectionData),
          })) return false;
        } else {
          const staging = document.createElement('div');
          MeldexSheetEntryAttachments.renderEntryAttachmentsSection(staging, nextSectionData, state.path, {
            readOnly: root.dataset.readOnly === '1',
            surface: state.surface,
            parentDb: state.parentDb,
            columnsPanel: state.columnsPane,
            inlineNotePanel: state.inlineNotePanel,
            htmlPanel: state.htmlPanel,
            htmlSnapshotPath: htmlSnapshotPath(nextSectionData),
            saveInlineNote: save,
            onReload: refreshAttachmentsOnly,
            beforeMutation: flush,
            getCurrentEntity: () => state.data,
            selectTopicLayout: state.selectTopicLayout,
            topicLayoutContext: state.topicLayoutContext,
            historyScope: () => state.topicHistoryScope?.() || '',
            selectedId: typeof selectedId === 'string' ? selectedId : currentSection.dataset.selectedAttachment,
          });
          if (state.disposed || root.dataset.meldexEntityDetail !== id || refreshSeq !== state.attachmentRefreshSeq) {
            return false;
          }
          const nextSection = staging.firstElementChild;
          if (!nextSection) return false;
          currentSection.replaceWith(nextSection);
        }
        if (state.disposed || root.dataset.meldexEntityDetail !== id || refreshSeq !== state.attachmentRefreshSeq) return false;
        // 添付操作でもエントリrevisionは進む。ただし別端末が本文を更新していた
        // 場合まで本文側のCAS基準を進めると、その変更を次回保存で上書きできて
        // しまう。取得本文が現在の保存済みbaselineと一致し、保存処理も進行中で
        // ない時だけ、添付操作によるrevision更新として追随する。
        const bodyBaselineUnchanged = !localViewConfigOnly && !state.saving
          && refreshed?.page_content != null
          && String(refreshed.page_content) === String(state.editor?.dataset.lastSavedMd || '');
        state.data = {
          ...(state.data || {}),
          entry_attachments: nextSectionData.entry_attachments,
          ...(bodyBaselineUnchanged && refreshed?.revision != null ? { revision: refreshed.revision } : {}),
          ...(bodyBaselineUnchanged && refreshed?.freetext_etag ? { freetext_etag: refreshed.freetext_etag } : {}),
        };
        if (bodyBaselineUnchanged && state.editor && refreshed?.revision != null) {
          state.editor.dataset.lastSavedRevision = String(refreshed.revision);
        }
        if (bodyBaselineUnchanged && state.editor && refreshed?.freetext_etag) {
          state.editor.dataset.lastSavedEtag = String(refreshed.freetext_etag);
        }
        if (typeof replaceIcons === 'function') replaceIcons();
        return true;
      } catch (error) {
        if (!state.disposed && root.dataset.meldexEntityDetail === id && typeof showStatus === 'function') {
          showStatus('リンク一覧を再読み込みできませんでした: ' + (error?.userMessage || error?.message || error), true);
        }
        return false;
      }
    }

    async function render() {
      // 全面再描画を開始した時点で、旧DOM向けの添付一覧応答を無効化する。
      state.attachmentRefreshSeq += 1;
      root.dataset.meldexEntityDetail = id;
      root.dataset.surface = state.surface;
      root.dataset.path = state.path;
      state.editorCleanup?.();
      state.editorCleanup = null;
      state.titleCleanup?.();
      state.titleCleanup = null;
      state.valuesCleanup?.();
      state.valuesCleanup = null;
      if (options.parentHost) options.parentHost.replaceChildren();
      root.replaceChildren();
      const loading = document.createElement('div');
      loading.className = 'meldex-entity-detail-loading';
      loading.textContent = 'トピックを読み込み中...';
      root.appendChild(loading);

      if (!state.data) {
        // 場所が今の保存先ではない時は、今の保存先を探して開き直す。本当に無い時は「見つかりません」とだけ出す
        // （エラーの知らせは出さない）。それ以外の失敗は今までどおり知らせる。
        try {
          state.data = await apiFetch('/entity?path=' + encodeURIComponent(state.path), { silentError: true });
        } catch (error) {
          if (Number(error?.status) !== 404) {
            if (typeof showStatus === 'function') showStatus('トピックを読み込めませんでした: ' + (error?.userMessage || error?.message || error), true);
            throw error;
          }
          const found = await findStoredEntityPath(state.path);
          if (state.disposed || root.dataset.meldexEntityDetail !== id) return false;
          if (!found) {
            const missing = new Error('トピックが見つかりません');
            missing.entityNotFound = true;
            throw missing;
          }
          const previousPath = state.path;
          state.path = found.path;
          root.dataset.path = state.path;
          state.data = await apiFetch('/entity?path=' + encodeURIComponent(state.path));
          try { options.onPathResolved?.(found.path, found.name, previousPath); } catch (_) {}
        }
        if (state.disposed || root.dataset.meldexEntityDetail !== id) return false;
      }
      const parent = parentDir(state.path);
      // The sheet's default form is looked up apart from the topic (M-030):
      // name, body, and columns appear as soon as the topic and the sheet's
      // columns arrive, and the form tab joins when its lookup finishes.
      const renderToken = state.renderToken = {};
      state.defaultForm = null;
      const formLookup = parent
        ? apiFetch('/db-metadata?include_form=true&path=' + encodeURIComponent(parent), { silentError: true }).catch(() => null)
        : Promise.resolve(null);
      const [data, meta, access] = await Promise.all([
        state.data,
        // M-026: リレーション列の参照先シートの番号を、トピックの読み込みと並行して引く（覚えていれば照会しない）。
        parent ? apiFetch('/db-metadata?path=' + encodeURIComponent(parent), { silentError: true }).catch(() => null)
          .then(async metadata => {
            if (metadata?.property_types && typeof _dbPrimeRelationTargetIds === 'function') {
              await _dbPrimeRelationTargetIds(parent, metadata.property_types).catch(() => 0);
            }
            return metadata;
          }) : null,
        resolveReadOnly(state.path, options.readOnly),
      ]);
      if (state.disposed || root.dataset.meldexEntityDetail !== id) return false;
      state.data = data || {};
      root.replaceChildren();
      root.classList.add('meldex-entity-detail');

      if (options.showParent !== false && parent) {
        const parentButton = document.createElement('button');
        parentButton.type = 'button';
        parentButton.className = 'gb-subpanel-link-button meldex-entity-detail-parent';
        parentButton.dataset.e2eId = 'entity-detail-parent-link';
        parentButton.dataset.allowReadonly = '1';
        parentButton.textContent = '← ' + (parent.split('/').pop() || parent);
        parentButton.title = parent;
        parentButton.setAttribute('aria-label', '親シートを開く');
        parentButton.addEventListener('click', () => {
          if (typeof options.onOpenParent === 'function') options.onOpenParent(parent);
          else openParentInMain(parent);
        });
        if (state.surface === 'main') parentButton.id = 'entity-parent-link';
        (options.parentHost || root).appendChild(parentButton);
      }

      const title = options.titleEl || document.createElement('h2');
      if (!options.titleEl) title.className = 'meldex-entity-detail-title';
      else title.classList.add('meldex-entity-detail-header-title');
      title.textContent = entityName(data, state.path);
      title.dataset.e2eId = 'entity-detail-title';
      title.dataset.editableMode = 'plaintext-only';
      title.contentEditable = access.readOnly ? 'false' : 'plaintext-only';
      title.setAttribute('role', 'textbox');
      title.setAttribute('aria-label', 'トピック名');
      title.setAttribute('aria-multiline', 'false');
      let savedTitle = title.textContent;
      let cancellingTitle = false;
      const entryId = state.data?.entry_id || state.data?.id
        || Object.values(state.data?.properties || {}).flat().find(value => value?.entry_id)?.entry_id || '';
      state.valueHistoryEntryId = entryId;
      const renameCtx = options.ctx || (typeof getAllPanes === 'function' ? Object.values(getAllPanes() || {}) : [])
        .find(ctx => !ctx.destroyed && Object.values(ctx.pivotData?.entities || {}).some(entity =>
          (entryId && (entity?._id || entity?.entry_id) === entryId)
          || entity?._entry_path === state.path
          || Object.values(entity || {}).some(values => Array.isArray(values) && values.some(value => value?.file === state.path))));
      const renameDbPath = renameCtx?.dbPath || parent;
      const formTitleScope = renameCtx?.formApp
        ? (typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope) : undefined;
      const titleScope = typeof formTitleScope === 'string' ? formTitleScope
        : (typeof _dbScope === 'function' ? _dbScope(renameDbPath) : '');
      const refreshTitleBaseline = async () => {
        if (state.disposed || !root.isConnected) return false;
        const path = state.path;
        const refreshed = await apiFetch('/entity?path=' + encodeURIComponent(path));
        if (state.disposed || !root.isConnected || state.path !== path) return false;
        if (!state.saving && String(refreshed.page_content || '') === String(state.editor?.dataset.lastSavedMd || '')) {
          state.data.revision = refreshed.revision;
          state.data.freetext_etag = refreshed.freetext_etag;
          if (state.editor) {
            state.editor.dataset.lastSavedRevision = String(refreshed.revision);
            state.editor.dataset.lastSavedEtag = refreshed.freetext_etag || '';
          }
        }
        return true;
      };
      state.refreshTitleHistory = refreshTitleBaseline;
      const titleOwner = window.GBEditorHost?.register(title, {
        path: state.path, kind: 'entity', label: savedTitle, surface: state.surface,
        ctx: { viewMode: 'entity', entityPath: state.path, dbPath: renameDbPath },
        activate: () => { if (typeof historySetScope === 'function') historySetScope(titleScope); },
        historyScope: () => titleScope, flush,
        syncDetail: () => { if (typeof GBPaneBridge !== 'undefined') GBPaneBridge.clearDetailPaneShell?.(); },
      });
      const updateTitle = event => {
        if (state.disposed || event.detail?.path !== state.path) return;
        const editing = title === document.activeElement && title.textContent !== savedTitle && !state.titleSaving;
        savedTitle = event.detail.name;
        state.data.entity = savedTitle;
        if (!editing) title.textContent = savedTitle;
        if (titleOwner) titleOwner.host.label = savedTitle;
        options.onTitleChange?.(savedTitle);
        root.querySelectorAll('.gb-form-record-nav select option').forEach(option => {
          if (option.value === state.path) option.textContent = savedTitle;
        });
      };
      window.addEventListener('meldex:entity-renamed', updateTitle);
      const titleKeydown = event => {
        if (event.isComposing) return;
        if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())
            && title.textContent === savedTitle && !state.titleSaving) {
          event.preventDefault(); event.stopPropagation();
          titleOwner?.activate();
          const redo = event.key.toLowerCase() === 'y' || event.shiftKey;
          void (redo ? meldexRedo() : meldexUndo());
          return;
        }
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === 'Escape') { cancellingTitle = true; title.textContent = savedTitle; state.titleFailed = false; }
          title.blur();
        }
      };
      const titleBlur = () => {
        if (state.titleSaving || state.disposed) return;
        const next = title.textContent.replace(/[\r\n]+/g, ' ').trim();
        if (cancellingTitle || !next || next === savedTitle || root.dataset.readOnly === '1') {
          cancellingTitle = false;
          state.titleFailed = false;
          title.textContent = savedTitle;
          return;
        }
        title.contentEditable = 'false';
        state.titleFailed = false;
        const titlePath = state.path;
        const displayTitle = name => {
          if (state.disposed || !root.isConnected || state.path !== titlePath) return;
          options.onTitleChange?.(name);
          root.querySelectorAll('.gb-form-record-nav select option').forEach(option => {
            if (option.value === titlePath) option.textContent = name;
          });
        };
        // The confirmed Form label is visible immediately; the persisted name
        // and history change only after storage accepts it. Keep a failed draft.
        if (typeof formTitleScope === 'string') displayTitle(next);
        state.titleSaving = (async () => {
          try {
            if (!await save()) throw new Error('本文を保存できませんでした');
            const oldName = savedTitle;
            const renamed = await window.GbDbEntryIdentity.rename({
              path: state.path, dbPath: renameDbPath, oldName: savedTitle, newName: next,
              entryId, ctx: renameCtx,
            });
            if (renamed?.ok === false) throw new Error('名前を変更できませんでした');
            if (typeof _dbUndoRename === 'function') {
              const ref = { path: state.path, entryId };
              if (typeof formTitleScope === 'string') {
                const path = state.path;
                ref.historyScope = titleScope;
                ref.beforeRestore = () => refreshTitleHistoryOwners(titleScope, entryId, path, true);
                ref.onRestored = () => refreshTitleHistoryOwners(titleScope, entryId, path);
              }
              _dbUndoRename(renameDbPath, oldName, next, renameCtx, ref);
            }
            savedTitle = next;
            state.data.entity = next;
            displayTitle(next);
            // Retained form editors keep their inputs and undo stack. Only the
            // enclosing record's display label changes after this rename.
            // 表示名変更は同じ論理パス・IDを維持する。保存基準だけ取り直す。
            // A display-name change must preserve the live linked editors and
            // their undo stacks. Refresh only the entry's save baseline.
            await refreshTitleBaseline();
            return true;
          } catch (error) {
            state.titleFailed = true;
            if (typeof formTitleScope === 'string') displayTitle(savedTitle);
            if (typeof showStatus === 'function') showStatus('トピック名の保存に失敗しました: ' + (error.userMessage || error.message || error), true);
            return false;
          } finally {
            title.textContent = state.titleFailed ? next : savedTitle;
            title.contentEditable = root.dataset.readOnly === '1' ? 'false' : 'plaintext-only';
            state.titleSaving = null;
          }
        })();
      };
      title.addEventListener('keydown', titleKeydown);
      title.addEventListener('blur', titleBlur);
      state.titleCleanup = () => {
        window.removeEventListener('meldex:entity-renamed', updateTitle);
        titleOwner?.dispose();
        title.removeEventListener('keydown', titleKeydown); title.removeEventListener('blur', titleBlur);
        if (options.titleEl) { title.contentEditable = 'false'; title.removeAttribute('role'); title.removeAttribute('aria-label'); title.classList.remove('meldex-entity-detail-header-title'); }
      };
      if (state.surface === 'main') title.id = 'entity-title';
      if (!options.titleEl) root.appendChild(title);

      const actions = document.createElement('div');
      actions.className = 'meldex-entity-detail-actions';
      if (state.surface === 'main') actions.id = 'entity-create-note-btn';
      // 旧・専用コピー用ボタンは廃止した（シート表示・ビュー状態・エントリ操作の改善計画
      // 2026-08-04）。列一覧内の文字選択に応じたコピーポップアップ（gb-entity-props-selection.js）
      // に置き換わったため、専用ボタンは不要になった。
      const postId = xPostId(data);
      if (postId && xReimportAvailable()) {
        actions.appendChild(button('Xからこのポストを再インポート', 'refreshCw', async () => {
          try {
            await flush();
            const entityPath = state.path;
            const entityUrl = '/entity?path=' + encodeURIComponent(entityPath);
            // 再インポートは利用者の手直しを上書きする。取り消せるよう、上書き前の値を保存先から控える。
            const before = xReimportSnapshot(await apiFetch(entityUrl, { silentError: true, cache: 'no-store', skipBrowseCache: true }));
            const imported = await window.reimportXBookmarkPost(postId);
            const refreshed = await apiFetch(entityUrl, { silentError: true });
            const after = xReimportSnapshot(refreshed);
            const changed = imported ? xReimportChangedProps(before, after, meta?.property_types || options.propTypes) : [];
            if (changed.length && typeof historyPush === 'function') {
              // 履歴の入り先は、同じ画面での回答の値の編集（_dbUndoValue）と同じ範囲にそろえる。
              const owner = typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope;
              const sheetPath = (typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : '') || parent;
              const scope = typeof options.historyScope === 'function' || typeof owner === 'string' ? owner
                : (typeof _dbScope === 'function' ? _dbScope(sheetPath) : '');
              const restore = async target => {
                await applyXReimportSnapshot(entityPath, changed, target);
                if (typeof owner === 'string') await refreshValueHistory(owner, entryId, entityPath);
                else if (!state.disposed && root.isConnected && state.path === entityPath) await rerender();
              };
              historyPush('Xから再インポート: ' + entityName(refreshed, entityPath), () => restore(before), () => restore(after), scope);
            }
            if (!state.disposed) {
              state.data = refreshed;
              options.data = refreshed;
              await render();
            }
          } catch (error) {
            if (typeof showStatus === 'function') showStatus('再インポートに失敗: ' + (error?.userMessage || error?.message || error), true);
          }
        }));
      }
      if (actions.childElementCount) root.appendChild(actions);

      const columnsPane = document.createElement('div');
      columnsPane.className = 'meldex-topic-columns-pane';
      columnsPane.setAttribute('role', 'tabpanel');
      columnsPane.setAttribute('aria-label', '列一覧');
      state.columnsPane = columnsPane;
      const inlineNotePanel = String(data?.page_content || '').trim() && !htmlSnapshotPath(data)
        ? document.createElement('section') : null;
      if (inlineNotePanel) {
        inlineNotePanel.className = 'meldex-topic-inline-note-pane';
        inlineNotePanel.setAttribute('role', 'tabpanel');
        inlineNotePanel.setAttribute('aria-label', 'ノート');
      }
      state.inlineNotePanel = inlineNotePanel;
      const grid = document.createElement('div');
      grid.className = 'meldex-entity-detail-props';
      if (state.surface === 'main') grid.id = 'entity-props-grid';
      columnsPane.appendChild(grid);
      state.parentDb = parent;
      const valueHistoryScope = typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope;
      const valueHistoryPath = state.path;
      const entityGridOptions = {
        parentDb: parent,
        emptyProperties: options.emptyProperties,
        propTypes: meta?.property_types || options.propTypes || undefined,
        surface: state.surface,
        topicTabs: true,
        historyScope: options.historyScope,
        onHistoryChanged: typeof valueHistoryScope === 'string' ? change => refreshValueHistory(valueHistoryScope, entryId, valueHistoryPath, change) : undefined,
        readOnly: access.readOnly,
        ctx: options.ctx,
      };
      let propertyRefreshSeq = new Map();
      state.refreshValueProperty = async (property, snapshot) => {
        const columnsId = window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns';
        if (state.currentTopicLayoutId && state.currentTopicLayoutId !== columnsId) return false;
        const card = Array.from(grid.querySelectorAll('.entry-prop-card')).find(el => el.dataset.propName === property);
        const values = card?.querySelector('.entry-prop-values');
        if (!values || typeof renderEntityPropValuesInto !== 'function') return false;
        const seq = (propertyRefreshSeq.get(property) || 0) + 1, baseline = state.data;
        propertyRefreshSeq.set(property, seq);
        const normalize = path => String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
        const currentId = String(baseline?.entry_id || baseline?.id || '');
        const snapshotId = String(snapshot?.entry_id || snapshot?.id || '');
        const usableSnapshot = snapshot && normalize(snapshot.path) === normalize(state.path)
          && (!currentId || snapshotId === currentId) && snapshot.properties && Number.isInteger(snapshot.revision) && snapshot.revision >= Number(baseline?.revision || 0);
        const fresh = usableSnapshot ? snapshot
          : await apiFetch('/entity?path=' + encodeURIComponent(state.path), { cache: 'no-store', skipBrowseCache: true });
        if (state.disposed || !grid.isConnected || !values.isConnected || root.dataset.meldexEntityDetail !== id
          || seq !== propertyRefreshSeq.get(property) || state.data !== baseline) return true;
        const props = { ...(state.data?.properties || data.properties || {}), [property]: fresh.properties?.[property] || [] };
        data.properties = props; state.data.properties = props;
        // 値だけの変更で本文の入力や保存基準を置き換えない。
        const bodyUnchanged = !state.saving && Number(fresh.revision ?? 0) >= Number(state.data?.revision || 0) && fresh.page_content != null
          && String(fresh.page_content) === String(state.editor?.dataset.lastSavedMd || '');
        if (bodyUnchanged) {
          for (const target of new Set([data, state.data])) {
            if (fresh.revision != null) target.revision = fresh.revision;
            if (fresh.freetext_etag) target.freetext_etag = fresh.freetext_etag;
          }
          if (state.editor && fresh.revision != null) state.editor.dataset.lastSavedRevision = String(fresh.revision);
          if (state.editor && fresh.freetext_etag) state.editor.dataset.lastSavedEtag = fresh.freetext_etag;
        }
        const nextValues = values.cloneNode(false);
        renderEntityPropValuesInto(nextValues, property, data, state.path, entityGridOptions.propTypes || {}, {
          ...entityGridOptions, dbPath: options.ctx?.dbPath || parent,
          readOnly: entityGridOptions.readOnly || root.dataset.readOnly === '1',
        });
        values.replaceWith(nextValues);
        return true;
      };
      state.selectTopicLayout = async (layoutId, selection = {}) => {
        // Mounting the outer columns panel must retain the default form inside it.
        const initialColumns = selection.initial && layoutId === (window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns');
        if (!initialColumns && await state.defaultForm?.showColumns?.() === false) return false;
        state.currentTopicLayoutId = layoutId;
        if (typeof renderEntityPropsGridInto === 'function') {
          renderEntityPropsGridInto(grid, data, state.path, { ...entityGridOptions, topicLayoutId: layoutId });
        }
        return true;
      };
      // 統合タブの「＋」「…」からトピックレイアウトを操作する時の対象（表示中の列一覧の枠とシート）。
      // 操作の後はタブの並びと表示中のレイアウトを描き直す。
      state.topicHistoryScope = () => {
        const owner = typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope;
        if (typeof owner === 'string') return owner;
        return state.surface === 'main' ? '' : (typeof _dbScopeForPath === 'function'
          ? _dbScopeForPath(renameDbPath) : (typeof _dbScope === 'function' ? _dbScope(renameDbPath) : ''));
      };
      state.topicLayoutContext = () => {
        grid._elHistoryScope = state.topicHistoryScope();
        return {
        grid, entityPath: state.path, dbPath: parent, pivotData: options.ctx?.pivotData || data,
        layoutId: state.currentTopicLayoutId || (window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns'),
        options: entityGridOptions,
        rerender: async () => {
          if (state.disposed) return;
          // 描き直しでトピックの画面が操作の対象に切り替わると、次の Ctrl+Y が別の履歴の範囲へ行く。元の対象へ戻す。
          const previousHost = window.GBEditorHost?.get?.() || null;
          const previousScope = typeof _historyActiveScope !== 'undefined' ? _historyActiveScope : null;
          const layoutTabPrefix = '__layout__:';
          // 「＋」からの追加・複製などでトピックレイアウト側が選んだレイアウトを、統合タブの選択にも反映する
          // （追加しても列一覧のタブのままで、新しいレイアウトが開かず編集もできなかった。2026-11-24）。
          const sessionTab = window.GBEntityLayout?.sessionTab?.(grid, state.path);
          if (sessionTab && sessionTab !== state.currentTopicLayoutId) state.currentTopicLayoutId = sessionTab;
          const selected = state.currentTopicLayoutId && state.currentTopicLayoutId !== (window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns')
            ? layoutTabPrefix + state.currentTopicLayoutId : undefined;
          await refreshAttachmentsOnly(selected, { localViewConfigOnly: true });
          const layouts = (typeof getDbViewConfig === 'function' ? getDbViewConfig(parent).entityLayouts : null) || [];
          const keep = layouts.some(layout => layout.id === state.currentTopicLayoutId) ? state.currentTopicLayoutId : (window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns');
          if (typeof renderEntityPropsGridInto === 'function') {
            renderEntityPropsGridInto(grid, data, state.path, { ...entityGridOptions, topicLayoutId: keep });
          }
          if (previousHost && window.GBEditorHost?.get?.() !== previousHost && typeof window.GBEditorHost?.activate === 'function') {
            try { window.GBEditorHost.activate(previousHost); } catch {}
          }
          if (previousScope !== null && typeof historySetScope === 'function' && _historyActiveScope !== previousScope) {
            historySetScope(previousScope);
          }
        },
        };
      };
      if (typeof renderEntityPropsGridInto === 'function') {
        renderEntityPropsGridInto(grid, data, state.path, {
          ...entityGridOptions, topicLayoutId: window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns',
        });
      }
      // 別の面（シートの表など）でこのトピックの値が保存されたら、列一覧を最新の値で描き直す
      // （2026-11-21 反応の速さの検査で、サブパネルのトピックが古い値のままになるのを検出）。
      // この画面の中で入力している間・既定のフォームの時は描き直さない（入力中の内容を消さないため）。
      let valuesRefreshSeq = 0;
      // Submitting disables the input (and can move focus to an error notice).
      // The unsaved editor still owns its contents until it succeeds/cancels.
      const editingHere = () => !!root.querySelector('.entry-prop-inline-add, .gb-inline-error, .value-input, [data-value-saving="1"]')
        || root.contains(document.activeElement) && document.activeElement !== document.body;
      const redrawProps = () => {
        if (typeof renderEntityPropsGridInto === 'function') {
          renderEntityPropsGridInto(grid, data, state.path, {
            ...entityGridOptions, topicLayoutId: state.currentTopicLayoutId || window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns',
          });
        }
      };
      // シートの表が持っている値（保存の前に画面へ反映済みの値）を使えば、保存の往復を待たずに描き直せる。
      const valuesFromOpenSheet = () => {
        const contexts = typeof _dbPaneContextsForPath === 'function' && parent ? (_dbPaneContextsForPath(parent) || []) : [];
        const name = String(state.path || '').split('/').pop().replace(/\.md$/i, '');
        for (const ctx of contexts) {
          const entity = ctx?.pivotData?.entities?.[name];
          if (entity && typeof entity === 'object') return entity;
        }
        return null;
      };
      const onValuesChanged = async event => {
        if (state.disposed || root.dataset.meldexEntityDetail !== id) return;
        if (String(event.detail?.path || '') !== String(state.path || '')) return;
        if (state.defaultForm || editingHere()) return;
        const phase = event.detail?.phase || 'saved';
        const local = valuesFromOpenSheet();
        if (local) {
          const props = { ...(data.properties || {}) };
          Object.keys(props).concat(Object.keys(local)).forEach(prop => {
            if (Array.isArray(local[prop])) props[prop] = local[prop];
          });
          data.properties = props;
          redrawProps();
        }
        if (phase === 'pending') return;
        const seq = ++valuesRefreshSeq;
        const fresh = await apiFetch('/entity?path=' + encodeURIComponent(state.path), { silentError: true, skipBrowseCache: true }).catch(() => null);
        if (!fresh || state.disposed || seq !== valuesRefreshSeq || root.dataset.meldexEntityDetail !== id || editingHere()) return;
        Object.assign(data, { properties: fresh.properties, revision: fresh.revision ?? data.revision });
        redrawProps();
      };
      window.addEventListener('meldex:entity-values-changed', onValuesChanged);
      state.valuesCleanup = () => window.removeEventListener('meldex:entity-values-changed', onValuesChanged);

      const formHistoryScope = () => {
        const owner = typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope;
        return typeof owner === 'string' ? owner : titleScope;
      };
      const mountDefaultForm = formMeta => {
        if (!formMeta?.default_form_path || state.defaultForm || state.renderToken !== renderToken
            || state.disposed || root.dataset.meldexEntityDetail !== id) return;
        // Someone already typing in the columns keeps them; the form tab waits beside it.
        const editingColumns = grid.contains(document.activeElement) || state.dirty || state.preferredFormView === 'columns';
        state.preferredFormView = '';
        state.defaultForm = window.MeldexSheetDefaultForm?.mount(grid, data, state.path, {
          ...(meta || {}), ...formMeta, property_types: formMeta.property_types || meta?.property_types || {},
        }, {
          ...entityGridOptions, initialView: editingColumns ? 'columns' : 'form',
          historyScope: formHistoryScope, beforeWrite: save, onRevision: revision => {
            if (state.editor && !state.dirty && !state.saving
              && String(data.page_content || '') === (state.editor.dataset.lastSavedMd || '')) {
              state.editor.dataset.lastSavedRevision = String(revision);
            }
          },
        }) || null;
        if (state.defaultForm) root.dataset.defaultFormState = 'mounted';
      };
      root.dataset.defaultFormState = 'pending';
      void formLookup.then(formMeta => {
        if (state.renderToken !== renderToken) return;
        if (!formMeta?.default_form_path && root.dataset.defaultFormState === 'pending') root.dataset.defaultFormState = 'none';
        mountDefaultForm(formMeta);
      });
      if (state.disposed || root.dataset.meldexEntityDetail !== id) return false;

      state.htmlPanel = null;
      const snapshotRef = htmlSnapshotReference(data);
      const snapshotPath = snapshotRef.path;

      if (snapshotPath) {
        state.staticContent = true;
        const preview = document.createElement('section');
        preview.className = 'meldex-entity-detail-webclip';
        const previewBar = document.createElement('div');
        previewBar.className = 'meldex-entity-detail-webclip-toolbar';
        const previewLabel = document.createElement('span');
        previewLabel.textContent = 'HTMLスナップショット';
        const openSnapshot = document.createElement('a');
        openSnapshot.target = '_blank';
        openSnapshot.rel = 'noopener noreferrer';
        openSnapshot.dataset.meldexBrowserNavigation = '1';
        openSnapshot.textContent = '別画面で開く';
        const frame = document.createElement('iframe');
        frame.className = 'meldex-entity-detail-webclip-frame';
        frame.title = '保存したHTML';
        frame.setAttribute('sandbox', 'allow-same-origin allow-popups');
        const missing = document.createElement('div');
        missing.className = 'meldex-entity-detail-webclip-missing';
        missing.dataset.e2eId = 'entity-topic-html-missing';
        missing.hidden = true;
        missing.textContent = '保存したHTMLファイルが見つかりません。シート内のファイル表示で保存先を確認してください。';
        previewBar.append(previewLabel, openSnapshot);
        preview.append(previewBar, frame, missing);
        preview.setAttribute('role', 'tabpanel');
        preview.setAttribute('aria-label', 'HTML');
        state.htmlPanel = preview;
        const showSnapshot = currentPath => {
          openSnapshot.href = fileRawUrl(currentPath);
          frame.src = fileRawUrl(currentPath);
          Promise.resolve(typeof apiPost === 'function'
            ? apiPost('/paths/exist', { paths: [currentPath] })
            : null).then(result => {
              if (state.disposed || !preview.isConnected || result?.results?.[currentPath] !== false) return;
              frame.remove();
              missing.hidden = false;
              openSnapshot.removeAttribute('href');
              openSnapshot.setAttribute('aria-disabled', 'true');
            }).catch(() => {
              // 存在確認自体が失敗した場合は、従来どおりiframe側の応答を表示する。
            });
        };
        const referenceIds = window.MeldexReferenceIds;
        if (snapshotRef.id && referenceIds?.isDropboxId?.(snapshotRef.id) && typeof referenceIds.resolveRef === 'function') {
          // M-026: 添付のHTMLは番号（dropbox_id）を先に引く（デスクトップ版は端末内の写し・Cloud版は覚えた番号を
          // 先に使い、無ければ1回だけ照会）。移動で書き換えを省いた添付は書かれたパスが古い。
          // 見つからなければ書かれたパスで開く（別のファイルへ結び付けない）。
          Promise.resolve(referenceIds.resolveRef({ id: snapshotRef.id, path: snapshotPath, kind: 'file' }))
            .then(found => ((found?.via === 'id' || found?.via === 'cache') && found.path ? found.path : snapshotPath))
            .catch(() => snapshotPath)
            .then(currentPath => {
              if (state.disposed || state.renderToken !== renderToken) return;
              showSnapshot(currentPath);
            });
        } else {
          showSnapshot(snapshotPath);
        }

      }

      if (typeof MeldexSheetEntryAttachments !== 'undefined' && typeof MeldexSheetEntryAttachments.renderEntryAttachmentsSection === 'function') {
        MeldexSheetEntryAttachments.renderEntryAttachmentsSection(root, data, state.path, {
          readOnly: access.readOnly,
          surface: state.surface,
          parentDb: parent,
          columnsPanel: state.columnsPane,
          inlineNotePanel: state.inlineNotePanel,
          htmlPanel: state.htmlPanel,
          htmlSnapshotPath: snapshotPath,
          selectedId: options.selectedAttachmentId,
          saveInlineNote: save,
          onReload: refreshAttachmentsOnly,
          beforeMutation: flush,
          getCurrentEntity: () => state.data,
          selectTopicLayout: state.selectTopicLayout,
          topicLayoutContext: state.topicLayoutContext,
          historyScope: () => state.topicHistoryScope?.() || '',
        });
      }

      if (snapshotPath) {
        applyReadOnly(root, true, access.reason || '保存したHTMLを表示しています');
        if (state.surface !== 'main') stripIds(root, state.surface);
        delete root.dataset.loadFailed;
        return true;
      }

      const raw = String(data?.page_content || '');
      // 旧トピックの本文は保全する。空のトピックには暗黙のノートを作らない。
      if (!raw.trim()) {
        if (state.surface !== 'main') stripIds(root, state.surface);
        applyReadOnly(root, access.readOnly, access.reason);
        delete root.dataset.loadFailed;
        if (typeof replaceIcons === 'function') replaceIcons();
        return true;
      }
      const editor = document.createElement('div');
      editor.className = 'meldex-entity-detail-editor';
      editor.dataset.e2eId = 'entity-detail-editor';
      if (state.surface === 'main') editor.id = 'entity-freetext';
      editor.setAttribute('contenteditable', access.readOnly ? 'false' : 'true');
      editor.dataset.entityPath = state.path;
      editor.dataset.path = state.path;
      editor.dataset.lastSavedMd = raw;
      editor.dataset.lastSavedRevision = (data?.revision != null) ? String(data.revision) : '';
      editor.dataset.lastSavedEtag = data?.freetext_etag || '';
      editor.dataset.lastSavedTransportRevision = '';
      editor.innerHTML = raw.trim() && typeof mdToHtml === 'function'
        ? (typeof applyAutoLinks === 'function' ? applyAutoLinks(mdToHtml(raw, { basePath: state.path }), state.path, { addresses: true }) : mdToHtml(raw))
        : '';
      // 旧クイックメモの自動見出しは表示だけ隠す。保存原文は保持する。
      if (data.quick_memo_legacy_title === true && /^# [^\r\n]+(?:\r?\n|$)/.test(raw)) {
        const heading = editor.firstElementChild;
        if (heading?.tagName === 'H1') heading.hidden = true;
      }
      state.editor = editor;
      if (typeof _bindEntityFreeTextParticipant === 'function') {
        _bindEntityFreeTextParticipant(editor, state.path);
      }
      const toolbar = buildToolbar(editor);
      if (state.surface === 'main') toolbar.id = 'entity-rt-toolbar';
      (inlineNotePanel || columnsPane).appendChild(toolbar);
      (inlineNotePanel || columnsPane).appendChild(editor);
      const releaseNote = typeof bindNoteEditorContextMenu === 'function' ? bindNoteEditorContextMenu(editor) : null;
      const releaseTable = typeof bindTableCellContextMenu === 'function' ? bindTableCellContextMenu(editor) : null;
      state.editorCleanup = () => { releaseNote?.(); releaseTable?.(); };
      if (typeof _wireNotePasteHandler === 'function') _wireNotePasteHandler(editor);
      window.MeldexNoteBlockReorder?.initHandle?.();

      // 新規ファイル作成は「ファイルを追加」メニューへ集約する。

      editor.addEventListener('click', event => {
        const link = event.target.closest?.('.auto-link');
        if (!link || typeof onAutoLinkClick !== 'function') return;
        event.preventDefault();
        onAutoLinkClick(link, event);
      });
      editor.addEventListener('input', () => {
        state.dirty = true;
        state.changeSeq += 1;
        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          save().then(saved => {
            // 保存されなかった（版の食い違いなど）時も黙らない。入力は画面に残っている。
            if (saved === false && !state.disposed && typeof showStatus === 'function') showStatus('トピック本文を保存できませんでした。入力は画面に残っています', true);
          }).catch(() => {
            if (typeof showStatus === 'function') showStatus('トピック本文の自動保存に失敗しました', true);
          });
        }, 2000);
      });
      editor.addEventListener('focusout', event => {
        if (editor.contains(event.relatedTarget)) return;
        flush().then(saved => {
          if (saved && typeof showStatus === 'function') showStatus('トピック本文を保存しました', false, { passiveSave: true });
          else if (saved === false && state.dirty && !state.disposed && typeof showStatus === 'function') showStatus('トピック本文を保存できませんでした。入力は画面に残っています', true);
        }).catch(() => {
          if (typeof showStatus === 'function') showStatus('トピック本文の保存に失敗しました', true);
        });
      });

      if (state.surface !== 'main') stripIds(root, state.surface);
      applyReadOnly(root, access.readOnly, access.reason);
      delete root.dataset.loadFailed;
      // 表示用の変換で失われる原文の体裁も、取り消しで元の表示へ戻った時に復元する。
      window.MeldexNoteSaveAdapter?.rememberLoadedBaseline?.(editor, raw);
      if (typeof replaceIcons === 'function') replaceIcons();
      return true;
    }

    async function rerender() {
      try {
        if (!await flush()) return false;
        const refreshed = await apiFetch('/entity?path=' + encodeURIComponent(state.path));
        if (await root.querySelector('.meldex-entity-attachments-section')?._linkedFiles?.dispose?.() === false) return false;
        // The form mounts after render() returns; it reopens on the view shown before.
        state.preferredFormView = state.defaultForm?.getView?.() || '';
        state.data = refreshed;
        return await render();
      } catch (error) {
        if (typeof showStatus === 'function') showStatus('トピックを再表示できませんでした: ' + (error.userMessage || error.message || error), true);
        return false;
      }
    }
    const controller = {
      get editor() { return state.editor; },
      get path() { return state.path; },
      get revision() { return state.data?.revision; },
      valueHistoryTarget() { return { path: state.path, entryId: state.valueHistoryEntryId || '', connected: root.isConnected && !state.disposed,
        scope: typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope }; },
      attachmentHistoryTarget() { return { path: state.path, connected: root.isConnected && !state.disposed,
        scope: state.topicHistoryScope?.() || '' }; },
      viewConfigHistoryTarget() { return { path: state.parentDb, connected: root.isConnected && !state.disposed,
        scope: state.topicHistoryScope?.() || '' }; },
      refreshViewConfig() {
        if (state.disposed || !root.isConnected) return false;
        return state.topicLayoutContext?.().rerender?.() || false;
      },
      refreshAttachments: refreshAttachmentsOnly,
      refreshTitleHistory: () => state.refreshTitleHistory?.() || false,
      flush, dispose, rerender, refreshValueProperty: (property, snapshot) => state.refreshValueProperty?.(property, snapshot) || false, ready: null,
    };
    controller.ready = Promise.resolve(previousDispose).catch(() => false).then(async saved => {
      if (saved === false) {
        // 前の画面の未保存の入力を保存できない。画面を置き換えると入力が消えるので、置き換えずに知らせる。
        if (typeof showStatus === 'function') showStatus('トピックの未保存の変更を保存できないため、再読み込みを見送りました', true);
        return false;
      }
      // 同じトピックを描き直す時、渡された内容は「前の画面の入力を保存する前」に読んだものかもしれない
      // （読み直し: 読む → 前の画面を片付けて保存 → 描く）。古い内容と古い版の番号で描くと、画面から
      // 直前の入力が消え、その後に打った文字は版の番号が合わず保存されなかった。保存が挟まった時は読み直す。
      const previousRevision = Number(previous?.revision);
      if (previous && previous.path === state.path && state.data
          && (previous.savedWhileClosing || (Number.isFinite(previousRevision) && previousRevision > Number(state.data.revision || 0)))) {
        state.data = await apiFetch('/entity?path=' + encodeURIComponent(state.path), { skipBrowseCache: true });
      }
      root._meldexEntityDetailController = controller;
      return render();
    }).catch(error => {
      if (!state.disposed) {
        root.replaceChildren();
        const message = document.createElement('div');
        message.className = 'meldex-entity-detail-loading';
        if (error?.entityNotFound) {
          // 移動・削除されたトピック。読み込みの失敗としては扱わない（エラーの知らせ・再読み込みの画面を出さない）。
          message.dataset.e2eId = 'entity-detail-not-found';
          message.textContent = 'トピックが見つかりません（移動または削除された可能性があります）';
        } else {
          root.dataset.loadFailed = '1';
          message.textContent = 'トピックを読み込めませんでした';
        }
        root.appendChild(message);
      }
      if (error?.entityNotFound) return false;
      console.error('[entity-detail] render failed', error);
      return false;
    });
    return controller;
  }

  function sameSheetPath(a, b) {
    const base = typeof state !== 'undefined' ? state.vaultPath : '';
    const normalize = path => {
      let value = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (value && base && window.GBPathUtils && !window.GBPathUtils.isAbsolute(value)) {
        value = window.GBPathUtils.join(base, value).replace(/\\/g, '/');
      }
      return /^(?:[a-z]:\/|\/\/)/i.test(value) ? value.toLowerCase() : value;
    };
    const path = normalize(a);
    return !!path && path === normalize(b);
  }

  async function openParentInMain(path, origin) {
    if (typeof GBTabs !== 'undefined') {
      const isParentSheet = tab => ['database', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form']
        .includes(tab.type) && sameSheetPath(tab.path, path);
      const paneId = origin?.tabId ? GBTabs.findPaneIdForTab?.(origin.tabId) : '';
      const original = paneId && GBTabs.getTabs(paneId).find(tab => tab.id === origin.tabId && isParentSheet(tab));
      const destination = original ? paneId : window.GBPaneDefaultLayout?.resolveMainPaneId?.({ contentOnly: true });
      const existing = original || (destination && GBTabs.getTabs(destination).find(isParentSheet));
      if (existing) {
        const activated = await GBTabs.activateTab(destination, existing.id);
        if (activated !== false) {
          window.GBEditorHost?.returnToMain?.();
          const content = typeof GBLayout !== 'undefined' ? GBLayout.paneMap?.[destination]?.contentEl : null;
          if (content) {
            content.tabIndex = -1;
            content.focus({ preventScroll: true });
          }
        }
        return activated;
      }
    }
    if (typeof selectDatabase === 'function') return selectDatabase(path);
    return false;
  }

  // 直接エントリを描画するCloudモバイル経路も、同じ閲覧専用・編集ロック判定を
  // 再利用できるよう公開する。判定の二重実装を作らない。
  window.MeldexEntityDetail = { mount, resolveReadOnly, refreshViewConfigHistory, refreshAttachmentsHistory, sameSheetPath, openParentInMain };
  window.MeldexEntityDetail.xReimport = { available: xReimportAvailable, snapshot: xReimportSnapshot, changedProps: xReimportChangedProps, apply: applyXReimportSnapshot };
})();
