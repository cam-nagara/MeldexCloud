/* gb-sheet-entry-attachments.js:
   シート全ファイル取込・エントリ添付のフロントエンド共通モジュール (Phase 2 & Phase 3)。
   フォルダツリー、フォルダパネル、開いているシートビューからのD&D取込、
   およびエントリ詳細での添付表示・操作を集約する。 */
(function (global) {
  'use strict';
  let sectionSequence = 0;

  function _normalizePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function _icon(name, size = 14) {
    return typeof lucide === 'function' ? lucide(name, size) : '';
  }

  function formatBytes(bytes) {
    if (bytes == null || isNaN(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function getAttachmentIcon(kind, name) {
    const ext = (name || '').split('.').pop()?.toLowerCase();
    const inferred = { md: 'page', 'mel-board': 'board', 'mel-scenario': 'scriptnote', 'mel-sheet': 'database', 'mel-form': 'form-app' }[ext];
    const type = { note: 'page', sheet: 'database', scenario: 'scriptnote', form: 'form-app' }[kind]
      || ((!kind || kind === 'file') && inferred) || kind;
    const shared = typeof uiTypeIconName === 'function' ? uiTypeIconName(type) : '';
    if (shared) return shared;
    if (kind === 'image' || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return 'image';
    if (kind === 'pdf' || ext === 'pdf') return 'fileText';
    if (kind === 'board' || ext === 'mel-board') return 'kanban';
    if (kind === 'scenario' || ext === 'mel-scenario') return 'bookOpen';
    if (kind === 'sheet' || ['mel-sheet', 'csv', 'tsv'].includes(ext)) return 'table';
    if (kind === 'video' || ['mp4', 'webm', 'mov'].includes(ext)) return 'film';
    if (kind === 'folder') return 'folder';
    return 'file';
  }

  function openAttachment(item, entryPath, options = {}) {
    const path = item.path;
    const name = item.name || path.split('/').pop();
    if (entryPath && !options.explicitMain && typeof _dbOpenConfiguredTarget === 'function') {
      const dbPath = typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entryPath) : _normalizePath(entryPath).split('/').slice(0, -1).join('/');
      const linkType = { note: 'page', sheet: 'pivot', database: 'pivot', scenario: 'scriptnote', form: 'form-app' }[item.kind] || item.kind;
      return _dbOpenConfiguredTarget(path, name, { dbPath, linkType });
    }
    const ext = name.split('.').pop()?.toLowerCase();
    if ((item.kind === 'form' || ext === 'mel-form') && typeof openFormFile === 'function') return openFormFile(name, path);
    if (item.kind === 'folder' && typeof openFolder === 'function') return openFolder(name, path);
    if (['sheet', 'database'].includes(item.kind) && typeof selectDatabase === 'function') return selectDatabase(path);
    if (item.kind === 'chat' && typeof window.openSavedChat === 'function') return window.openSavedChat(path);

    // Meldex内部形式
    if (ext === 'mel-board' && typeof openBoard === 'function') {
      openBoard(name.replace(/\.mel-board$/, ''), path);
      return;
    }
    if (ext === 'mel-scenario' && typeof openScenario === 'function') {
      openScenario(name.replace(/\.mel-scenario$/, ''), path);
      return;
    }
    if ((ext === 'mel-sheet' || ext === 'csv') && typeof selectDatabase === 'function') {
      selectDatabase(path);
      return;
    }
    if (ext === 'md' && /(?:^|\/)\_chat\/llm\//.test(_normalizePath(path))) {
      if (typeof window.openSavedChat === 'function') window.openSavedChat(path);
      else if (typeof window.openChatHistoryItem === 'function') window.openChatHistoryItem(path);
      else if (typeof window.openEntityChatForPath === 'function') window.openEntityChatForPath(path);
      else if (typeof showStatus === 'function') showStatus('保存済みチャットを開けません', true);
      return;
    }
    if (ext === 'md' && typeof openPage === 'function') {
      openPage(name.replace(/\.md$/, ''), path);
      return;
    }

    // ビューワー（画像・PDF・動画等）
    if (typeof openViewer === 'function' || typeof window.openViewer === 'function') {
      const viewerFn = typeof openViewer === 'function' ? openViewer : window.openViewer;
      const fileUrl = window.MeldexResourceUrl?.fileRaw?.(path) || ('/api/file-raw?path=' + encodeURIComponent(path));
      viewerFn(name, fileUrl, ext, path);
      return;
    }

    // サブパネル・リンクルーター
    if (window.GBSubPanel && typeof window.GBSubPanel.open === 'function') {
      window.GBSubPanel.open(path);
      return;
    }

    // フォールバック: 別タブで開く
    window.open('/api/file-raw?path=' + encodeURIComponent(path), '_blank');
  }

  /**
   * シートへのD&Dを受理できるか判定する。
   */
  function canAcceptSheetDrop(event, sheetPath) {
    if (!event || !sheetPath) return false;
    if (typeof isItemLocked === 'function' && isItemLocked(sheetPath)) return false;
    const types = Array.from(event.dataTransfer?.types || []);
    const hasFiles = types.includes('Files');
    const hasMeldexNode = types.includes('application/x-meldex-node')
      || (typeof MeldexDnD !== 'undefined' && MeldexDnD.hasDropKind(event, 'node'));
    return hasFiles || hasMeldexNode;
  }

  /**
   * シート上でのdragover共通処理。
   */
  function handleSheetDragOver(event, sheetPath, element) {
    if (!canAcceptSheetDrop(event, sheetPath)) return false;
    event.preventDefault();
    event.stopPropagation();
    const isAlt = !!event.altKey;
    const types = Array.from(event.dataTransfer?.types || []);
    const isOsDrop = types.includes('Files') && !types.includes('application/x-meldex-node');
    event.dataTransfer.dropEffect = isAlt ? 'link' : (isOsDrop ? 'copy' : 'move');
    if (element) {
      element.classList.add('gb-sheet-dropzone-active');
    }
    return true;
  }

  function handleSheetDragLeave(event, element) {
    if (element) {
      element.classList.remove('gb-sheet-dropzone-active');
    }
  }

  /**
   * OSファイルツリー（webkitEntries等）からフラットなFileリストを取得する。
   */
  async function _extractFilesFromDataTransfer(dataTransfer) {
    if (!dataTransfer) return [];
    if (dataTransfer.items && dataTransfer.items.length > 0 && typeof dataTransfer.items[0].webkitGetAsEntry === 'function') {
      const files = [];
      const queue = [];
      for (let i = 0; i < dataTransfer.items.length; i++) {
        const entry = dataTransfer.items[i].webkitGetAsEntry();
        if (entry) queue.push(entry);
      }
      async function readEntry(entry) {
        if (entry.isFile) {
          return new Promise((resolve) => {
            entry.file(f => { files.push(f); resolve(); }, () => resolve());
          });
        }
        if (entry.isDirectory) {
          const dirReader = entry.createReader();
          const entries = await new Promise((resolve) => {
            dirReader.readEntries(results => resolve(results || []), () => resolve([]));
          });
          for (const child of entries) {
            await readEntry(child);
          }
        }
      }
      for (const item of queue) {
        await readEntry(item);
      }
      if (files.length > 0) return files;
    }
    if (dataTransfer.files && dataTransfer.files.length > 0) {
      return Array.from(dataTransfer.files);
    }
    return [];
  }

  /**
   * シートへドロップされたファイル/ノードを取り込んでエントリを作成する。
   */
  async function intakeDropToSheet(sheetPath, event, options = {}) {
    const normSheet = _normalizePath(sheetPath);
    if (!normSheet) return 0;
    if (typeof isItemLocked === 'function' && isItemLocked(normSheet)) {
      if (typeof showStatus === 'function') showStatus('編集ロック中のシートには取り込めません', true);
      return 0;
    }

    event.preventDefault();
    event.stopPropagation();
    const isAlt = !!event.altKey;
    const mode = isAlt ? 'link' : (options.mode || 'move');
    const types = Array.from(event.dataTransfer?.types || []);
    const isOsDrop = types.includes('Files') && !types.includes('application/x-meldex-node');

    const progress = window.MeldexImportProgress;
    let ok = 0;
    let failed = 0;
    const failures = [];

    if (isOsDrop) {
      const files = await _extractFilesFromDataTransfer(event.dataTransfer);
      if (files.length === 0) {
        if (typeof showStatus === 'function') showStatus('取り込めるファイルがありません', true);
        return 0;
      }
      const progressToken = progress?.beginOperation?.('ファイルを取り込み中', files.length);
      try {
        for (const file of files) {
          try {
            const formData = new FormData();
            formData.append('sheet_path', normSheet);
            formData.append('file', file);
            formData.append('mode', mode);
            if (options.metadataColumns) {
              formData.append('metadata_columns', JSON.stringify(options.metadataColumns));
            }
            const res = await apiPostForm('/sheet-entry/upload-intake', formData);
            if (res?.ok) ok += 1;
            else { failed += 1; failures.push({ name: file.name, error: res?.error || '取込失敗' }); }
          } catch (err) {
            failed += 1;
            failures.push({ name: file.name, error: err });
          }
          progress?.updateOperation?.(ok + failed, null, progressToken);
        }
      } finally {
        progress?.finishOperation?.(progressToken, { failed, summary: `${ok}件保存・${failed}件失敗`, details: failures });
      }
    } else {
      // Meldex内D&D
      const resolved = typeof MeldexDnD !== 'undefined' ? await MeldexDnD.resolveDropData(event, 'node') : null;
      let items = [];
      if (resolved?.payload?.items) {
        items = resolved.payload.items;
      } else if (typeof _folderDragPayloadItemsFromEvent === 'function') {
        items = _folderDragPayloadItemsFromEvent(event, resolved?.payload);
      } else if (typeof draggedNodes !== 'undefined' && draggedNodes && draggedNodes.length) {
        items = draggedNodes.map(n => n._nodeData).filter(Boolean);
      } else if (typeof draggedNode !== 'undefined' && draggedNode?._nodeData) {
        items = [draggedNode._nodeData];
      }

      const validItems = items.filter(item => {
        const p = _normalizePath(item.path);
        return p && p !== normSheet && !p.startsWith(normSheet + '/');
      });

      if (validItems.length === 0) {
        if (typeof showStatus === 'function') showStatus('取り込める項目がありません', true);
        if (resolved) MeldexDnD.failDrop(resolved);
        return 0;
      }

      const progressToken = progress?.beginOperation?.(isAlt ? 'リンクトピックを作成中' : 'トピックとして取り込み中', validItems.length);
      try {
        for (const item of validItems) {
          try {
            const res = await apiPost('/sheet-entry/intake', {
              sheet_path: normSheet,
              source_path: item.path,
              mode: mode,
              metadata_columns: options.metadataColumns || undefined,
              entry_name: item.name || undefined,
            });
            if (res?.ok) ok += 1;
            else { failed += 1; failures.push({ name: item.name || item.path, error: res?.error || '取込失敗' }); }
          } catch (err) {
            failed += 1;
            failures.push({ name: item.name || item.path, error: err });
          }
          progress?.updateOperation?.(ok + failed, null, progressToken);
        }
      } finally {
        progress?.finishOperation?.(progressToken, { failed, summary: `${ok}件保存・${failed}件失敗`, details: failures });
      }
      if (resolved && ok > 0) MeldexDnD.completeDrop(resolved);
      else if (resolved) MeldexDnD.failDrop(resolved);
    }

    if (ok > 0) {
      if (typeof loadOutliner === 'function') {
        await loadOutliner({ force: true, reason: 'sheet-entry-intake' });
      }
      // 開いているシートがあれば再読込
      if (typeof options.refreshView === 'function') {
        await options.refreshView();
      } else if (typeof selectDatabase === 'function' && window.activeDatabasePath === normSheet) {
        await selectDatabase(normSheet, undefined, { silent: true, forceReload: true });
      }
    }

    const first = failures[0];
    const reason = String(first?.error?.userMessage || first?.error?.message || first?.error || '');
    const actionLabel = isAlt ? 'リンク' : '取込';
    if (typeof showStatus === 'function') {
      showStatus(
        failed > 0
          ? `${ok}件をトピックとして${actionLabel}し、${failed}件は失敗しました${reason ? `（${reason}）` : ''}`
          : `${ok}件を「${normSheet.split('/').pop()}」へトピックとして${actionLabel}しました`,
        failed > 0 && ok === 0
      );
    }

    return ok;
  }

  /**
   * エントリ詳細画面に添付ファイル一覧・追加・削除・プレビューセクションを描画する (Phase 3)。
   */
  function renderEntryAttachmentsSection(container, data, entryPath, options = {}) {
    const section = document.createElement('section');
    section.className = 'meldex-entity-attachments-section';
    section.dataset.e2eId = 'entity-attachments-section';
    section.dataset.instanceId = String(++sectionSequence);

    const header = document.createElement('div');
    header.className = 'meldex-entity-attachments-header gb-pane-tabs';
    header.dataset.mobileTabContainer = '1';

    const snapshotPath = String(options.htmlSnapshotPath || '').replace(/\\/g, '/');
    const attachments = (Array.isArray(data?.entry_attachments) ? data.entry_attachments : []).filter(item => {
      const itemPath = String(item?.path || item?.src || '').replace(/\\/g, '/');
      // Old Web imports sometimes linked the same HTML file as a generic
      // attachment.  The dedicated HTML panel is its single presentation.
      return !snapshotPath || itemPath !== snapshotPath;
    });
    const columns = options.columnsPanel;
    const columnsId = '__columns__';
    const layoutIdPrefix = '__layout__:';
    const layoutState = columns && typeof window.GBEntityLayout?.getState === 'function'
      ? window.GBEntityLayout.getState(options.parentDb || _normalizePath(entryPath).replace(/\/[^/]*$/, ''))
      : null;
    const layoutsById = new Map((layoutState?.layouts || []).map(layout => [String(layout.id), layout]));
    const topicLayouts = (layoutState?.tabOrder || [])
      .filter(id => id !== window.GBEntityLayout?.COLUMNS_TAB_ID && layoutsById.has(String(id)))
      .map(id => layoutsById.get(String(id)));
    const htmlPanel = options.htmlPanel;
    const htmlId = '__html__';
    const inlineNote = options.inlineNotePanel;
    const inlineNoteId = '__inline_note__';
    section.classList.toggle('is-unified', !!columns);
    section.classList.toggle('is-empty', attachments.length === 0 && !columns && !inlineNote);
    const list = document.createElement('div');
    list.className = 'meldex-entity-attachments-list gb-pane-tabs-scroll';
    list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', columns ? 'トピックのタブ' : 'リンクファイル');
    if (attachments.length || columns || inlineNote) header.appendChild(list);
    const content = document.createElement('div');
    content.className = 'meldex-entity-linked-content';
    if (columns) {
      columns.dataset.attachmentId = columnsId;
      columns.id = 'linked-columns-' + section.dataset.instanceId;
      content.appendChild(columns);
    }
    if (htmlPanel) {
      htmlPanel.dataset.attachmentId = htmlId;
      htmlPanel.id = 'linked-html-' + section.dataset.instanceId;
      content.appendChild(htmlPanel);
    }
    if (inlineNote) {
      inlineNote.dataset.attachmentId = inlineNoteId;
      inlineNote.id = 'linked-inline-note-' + section.dataset.instanceId;
      content.appendChild(inlineNote);
    }
    const editors = new Map();
    let selectedId = '';
    let switching = Promise.resolve(true);
    let disposed = false;
    const flushEditors = async () => {
      if (inlineNote && await options.saveInlineNote?.() === false) return false;
      for (const editor of editors.values()) if (await editor.flush?.() === false) return false;
      return true;
    };
    section._linkedFiles = {
      flush: async () => { await switching; return disposed || flushEditors(); },
      dispose: async () => {
        await switching;
        if (disposed) return true;
        if (!await flushEditors()) return false;
        for (const editor of editors.values()) if (await editor.dispose?.() === false) return false;
        section._closeAttachmentMenu?.();
        section._closeAddMenu?.();
        disposed = true;
        return true;
      },
    };
    function updateSelection() {
      section.dataset.selectedAttachment = selectedId;
      list.querySelectorAll('[role=tab]').forEach(tab => {
        const selected = tab.dataset.attachmentId === selectedId;
        tab.closest('.gb-tab')?.classList.toggle('active', selected);
        tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
        if (selected) tab.closest('.gb-tab')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      });
      const paneId = selectedId.startsWith(layoutIdPrefix) ? columnsId : selectedId;
      Array.from(content.children).forEach(pane => { pane.hidden = pane.dataset.attachmentId !== paneId; });
    }
    function selectAttachment(item, selectionOptions = {}) {
      switching = switching.catch(() => false).then(async () => {
        if (disposed) return false;
        if (selectedId === item.id && !editors.get(item.id)?.failed) {
          if (selectionOptions.activate !== false) editors.get(item.id)?.activate?.();
          return true;
        }
        if (!await flushEditors()) return false;
        if (disposed) return false;
        if (item.id === columnsId || item.id === inlineNoteId || item.id === htmlId || item.topicLayoutId) {
          editors.get(selectedId)?.deactivate?.();
          if ((item.id === columnsId || item.topicLayoutId)
            && await options.selectTopicLayout?.(item.topicLayoutId || window.GBEntityLayout?.COLUMNS_TAB_ID, { initial: selectionOptions.initial === true }) === false) {
            return false;
          }
          selectedId = item.id; updateSelection();
          // A hidden linked editor must not remain the target of the inspector.
          if (selectionOptions.activate !== false) {
            const builtin = columns || inlineNote;
            const parent = window.GBEditorHost?.ownerOf?.(builtin.closest('.meldex-entity-detail') || builtin);
            if (parent) window.GBEditorHost.activate(parent);
            else {
              if (typeof state !== 'undefined') { state.view = 'entity'; state.currentEntityPath = entryPath; }
              window.GBOptionTargetContext?.set({ path: entryPath, kind: 'entity' }, 'topic-columns');
              // シートの横（サブパネル・ドロワー）では、そのシートの履歴の範囲にする（列一覧・レイアウトの操作がそこへ積まれる）。
              // 単独のタブのトピックの画面は共通の範囲のまま。
              if (typeof historySetScope === 'function') historySetScope(typeof options.historyScope === 'function' ? (options.historyScope() || '') : '');
              // The topic is already mounted: the legacy entity-detail sync
              // reopens the subpanel and would discard retained file editors.
              if (typeof GBPaneBridge !== 'undefined') GBPaneBridge.clearDetailPaneShell?.();
              if (typeof GBPaneBridge !== 'undefined') GBPaneBridge.syncFollowingVersionTabs?.();
            }
          }
          if (item.id === inlineNoteId && selectionOptions.activate !== false) {
            inlineNote.querySelector('[contenteditable="true"]')?.focus();
          }
          return true;
        }
        if (editors.get(item.id)?.failed) {
          await editors.get(item.id).dispose();
          editors.delete(item.id);
          Array.from(content.children).find(pane => pane.dataset.attachmentId === item.id)?.remove();
        }
        const previous = editors.get(selectedId);
        previous?.deactivate?.();
        if (!editors.has(item.id)) {
          const pane = document.createElement('div');
          pane.className = 'meldex-entity-linked-pane';
          pane.setAttribute('role', 'tabpanel');
          pane.setAttribute('aria-label', item.name || item.path);
          pane.dataset.attachmentId = item.id;
          pane.id = 'linked-pane-' + section.dataset.instanceId + '-' + item.id;
          content.appendChild(pane);
          const editor = window.MeldexTopicLinkedEditor.mount(pane, item, entryPath, options);
          editors.set(item.id, editor);
          await editor.ready;
        }
        selectedId = item.id;
        updateSelection();
        if (selectionOptions.activate !== false) editors.get(selectedId)?.activate?.();
        return true;
      }).catch(error => {
        if (typeof showStatus === 'function') showStatus('リンク先を開けませんでした: ' + (error.message || error), true);
        return false;
      });
      return switching;
    }

    function navigateTab(event, current) {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const tabs = visibleTabRows().map(row => row.querySelector('[role=tab]')).filter(Boolean);
      const index = tabs.indexOf(current);
      const target = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)
        : tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      if (!target) return;
      event.preventDefault();
      target.click(); target.focus();
    }

    // ---- トピックのタブをメインパネルのタブと同じ操作にする ----
    // 並べ替え（D&D・ドロップ位置の縦線表示）、ホバー時の「…」メニュー
    // （閉じる／左・右・他のタブを閉じる）、右クリックで同じメニュー。
    // 「閉じる」はタブを一覧から隠すだけで、リンクやファイルは変更しない。
    // 並び順と閉じたタブはこの端末の表示設定としてトピックごとに保存し、
    // 並び順は同じシートの他のトピックの既定にも使う。
    const tabItems = new Map();
    const tabPrefKeyBase = 'meldex.topicTabs.v1:';
    const tabPrefEntryKey = tabPrefKeyBase + 'entry:' + _normalizePath(entryPath);
    const tabPrefSheetKey = tabPrefKeyBase + 'sheet:' + _normalizePath(entryPath).replace(/\/[^/]*$/, '');
    function readTabPref(key) {
      try {
        const parsed = JSON.parse(global.localStorage?.getItem(key) || 'null');
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch { return null; }
    }
    function readTabPrefs() {
      const entry = readTabPref(tabPrefEntryKey);
      const sheet = entry ? null : readTabPref(tabPrefSheetKey);
      const pick = value => (Array.isArray(value) ? value.map(String) : []);
      return { order: pick((entry || sheet)?.order), hidden: pick(entry?.hidden) };
    }
    function tabRows() {
      return [...list.querySelectorAll(':scope > .meldex-entity-attachment-item')];
    }
    function visibleTabRows() {
      return tabRows().filter(row => !row.hidden);
    }
    function saveTabPrefs() {
      const rows = tabRows();
      const order = rows.map(row => row.dataset.attachmentId);
      const hidden = rows.filter(row => row.hidden).map(row => row.dataset.attachmentId);
      try {
        global.localStorage?.setItem(tabPrefEntryKey, JSON.stringify({ order, hidden }));
        global.localStorage?.setItem(tabPrefSheetKey, JSON.stringify({ order }));
      } catch { /* 表示設定のため、保存できなくても操作は続ける */ }
    }
    function applyTabPrefs() {
      const prefs = readTabPrefs();
      const rows = tabRows();
      if (prefs.order.length) {
        const rank = new Map(prefs.order.map((id, index) => [id, index]));
        rows.map((row, index) => ({ row, index, rank: rank.has(row.dataset.attachmentId) ? rank.get(row.dataset.attachmentId) : Infinity }))
          .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
          .forEach(({ row }) => list.appendChild(row));
      }
      const hidden = new Set(prefs.hidden);
      rows.forEach(row => { row.hidden = hidden.has(row.dataset.attachmentId); });
      if (rows.length && !visibleTabRows().length) rows.forEach(row => { row.hidden = false; });
    }
    function selectTabById(id) {
      const item = tabItems.get(id);
      if (item) selectAttachment(item);
    }
    function closeTabs(ids, preferredId) {
      const closing = new Set(ids);
      const rows = visibleTabRows();
      const remaining = rows.filter(row => !closing.has(row.dataset.attachmentId));
      if (!closing.size || !remaining.length) return;
      const selectedIndex = rows.findIndex(row => row.dataset.attachmentId === selectedId);
      rows.forEach(row => { if (closing.has(row.dataset.attachmentId)) row.hidden = true; });
      saveTabPrefs();
      if (!closing.has(selectedId)) return;
      const fallback = (preferredId && !closing.has(preferredId) ? preferredId : '')
        || rows.slice(selectedIndex + 1).find(row => !row.hidden)?.dataset.attachmentId
        || rows.slice(0, Math.max(0, selectedIndex)).reverse().find(row => !row.hidden)?.dataset.attachmentId
        || remaining[0].dataset.attachmentId;
      selectTabById(fallback);
    }
    function reopenClosedTabs() {
      tabRows().forEach(row => { row.hidden = false; });
      saveTabPrefs();
    }

    function closeAllTabMenus() {
      section._closeAttachmentMenu?.();
      section._closeAddMenu?.();
      document.querySelectorAll('.gb-context-menu').forEach(menu => {
        if (menu._closeAttachmentMenu) menu._closeAttachmentMenu();
        else if (menu._closeTabMenu) menu._closeTabMenu();
        else menu.remove();
      });
    }
    function showTabMenu(event, desc, more) {
      event?.preventDefault?.(); event?.stopPropagation?.();
      closeAllTabMenus();
      const item = desc.attachment;
      const menu = document.createElement('div'); menu.className = 'gb-context-menu tab-context-menu';
      menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', 'タブ操作');
      more.setAttribute('aria-expanded', 'true');
      const close = () => { menu.remove(); more.setAttribute('aria-expanded', 'false'); document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', escape, true); if (section._closeAttachmentMenu === close) section._closeAttachmentMenu = null; };
      section._closeAttachmentMenu = menu._closeAttachmentMenu = close;
      const outside = e => { if (!menu.contains(e.target) && !more.contains(e.target)) close(); };
      const escape = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); more.focus(); return; }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const items = [...menu.querySelectorAll('[role=menuitem]:not(:disabled)')];
        const index = items.indexOf(document.activeElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
          : (index + (e.key === 'ArrowUp' ? items.length - 1 : 1)) % items.length;
        items[next]?.focus();
      };
      const add = (label, icon, action, disabled = false) => {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'gb-context-menu-item';
        button.setAttribute('role', 'menuitem'); button.innerHTML = _icon(icon, 14);
        button.appendChild(document.createTextNode(label));
        if (disabled) { button.disabled = true; button.setAttribute('aria-disabled', 'true'); }
        button.addEventListener('click', async () => { close(); try { await action(); } catch (error) { globalThis.showStatus?.(error.userMessage || error.message, true); } });
        menu.appendChild(button);
      };
      const separator = () => {
        if (!menu.lastElementChild || menu.lastElementChild.classList.contains('gb-context-menu-sep')) return;
        const sep = document.createElement('div'); sep.className = 'gb-context-menu-sep'; sep.setAttribute('role', 'separator');
        menu.appendChild(sep);
      };
      if (item) {
        add('メインパネルで開く', 'externalLink', async () => { if (await flushEditors()) openAttachment(item, entryPath, { explicitMain: true }); });
        add('新しいウィンドウで開く', 'monitor', async () => {
          if (!await flushEditors()) return;
          const type = { note: 'page', sheet: 'pivot', scenario: 'scriptnote', form: 'form-app' }[item.kind] || item.kind || 'page';
          const url = '/?open=' + encodeURIComponent(type) + '&path=' + encodeURIComponent(item.path) + '&label=' + encodeURIComponent(item.name || '');
          if (typeof _open_app_window_js === 'function') return _open_app_window_js(url);
          window.open(url, '_blank');
        });
        add('フォルダツリーで表示', 'folderTree', () => globalThis.revealPathInFolderTree?.(item.path));
        separator();
      }
      const rows = visibleTabRows();
      const ids = rows.map(row => row.dataset.attachmentId);
      const index = ids.indexOf(desc.id);
      add('タブを閉じる', 'x', () => closeTabs([desc.id]), index < 0 || ids.length <= 1);
      add('左のタブを閉じる', 'panelLeftClose', () => closeTabs(ids.slice(0, index), desc.id), index <= 0);
      add('右のタブを閉じる', 'panelRightClose', () => closeTabs(ids.slice(index + 1), desc.id), index < 0 || index >= ids.length - 1);
      add('他のタブをすべて閉じる', 'x', () => closeTabs(ids.filter(id => id !== desc.id), desc.id), index < 0 || ids.length <= 1);
      const closedCount = tabRows().length - rows.length;
      if (closedCount > 0) add(`閉じたタブを再表示（${closedCount}）`, 'eye', reopenClosedTabs);
      // レイアウトのタブの「…」に、トピックレイアウトの編集・名前の変更・複製・書き出し・削除を出す（2026-11-21 ユーザー決定）
      const layoutId = desc.selectable?.topicLayoutId;
      if (layoutId && typeof options.topicLayoutContext === 'function' && window.GBEntityLayout?.topicLayoutTabMenuItems) {
        // 閲覧専用でも書き出しは使える（変更しない操作。旧タブ行の書き出しボタンは閲覧専用でも出ていた。2026-11-24）。
        const layoutItems = window.GBEntityLayout.topicLayoutTabMenuItems(more, { ...options.topicLayoutContext(), layoutId })
          .filter(entry => !options.readOnly || entry.key === 'export');
        if (layoutItems.length) {
          separator();
          layoutItems.forEach(entry => add(entry.label, entry.icon, async () => {
            // 編集は、そのレイアウトのタブを選んでから始める（タブの表示と編集中の配置をそろえる）
            if (entry.key === 'edit' && await selectAttachment(desc.selectable) === false) return;
            await entry.run();
          }));
        }
      }
      if (item && !options.readOnly) {
        const remove = async deleteFile => {
          const name = item.name || item.path;
          const question = deleteFile ? `ファイル「${name}」を削除してトピックから外しますか？ この削除はUndoでは元に戻せません。` : `「${name}」をトピックから外しますか？ ファイルは残ります。`;
          // ファイルを残して外すだけの時は確認を出さない（Ctrl+Z・やり直し・共通の履歴で戻せる。app/AGENTS.md、
          // 2026-11-21 予期しないダイアログの検査）。ファイルも消す時は元に戻せないので確認する。
          const confirmed = !deleteFile || (typeof cfConfirm === 'function' ? await cfConfirm(question) : confirm(question));
          if (!confirmed || options.beforeMutation && !await options.beforeMutation()) return;
          const current = await apiFetch('/entity?path=' + encodeURIComponent(entryPath));
          const result = await apiPost('/sheet-entry/detach', { entry_path: entryPath, attachment_id: item.id, delete_file: deleteFile, expected_revision: current.revision });
          if (result?.ok) {
            if (result.delete_warning) globalThis.showStatus?.('リンクは外れましたが、' +
              (typeof result.delete_warning === 'string' ? result.delete_warning : JSON.stringify(result.delete_warning)), true);
            else globalThis.showStatus?.(deleteFile ? 'リンク先ファイルを削除しました' : 'トピックから外しました（ファイルは残ります）');
            await options.onReload?.();
          }
        };
        separator();
        add('トピックから外す', 'unlink', () => remove(false));
        if (['copy', 'move'].includes(item.mode)) add('ファイルを削除', 'trash2', () => remove(true));
      }
      document.body.appendChild(menu);
      const anchor = more.getBoundingClientRect();
      if (typeof positionPopup === 'function') positionPopup(menu, anchor, { prefer: 'below', gap: 4 });
      if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
      menu.querySelector('button:not(:disabled)')?.focus();
      document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', escape, true);
    }

    // D&D並べ替え（メインパネルのタブと同じ gb-tab-drop-before/after の縦線表示）
    let draggingTabRow = null;
    function clearTabDropMarks() {
      list.querySelectorAll('.gb-tab-drop-before, .gb-tab-drop-after')
        .forEach(el => el.classList.remove('gb-tab-drop-before', 'gb-tab-drop-after'));
    }
    function wireTabDrag(row) {
      row.draggable = true;
      row.addEventListener('dragstart', event => {
        if (event.target?.closest?.('.gb-tab-more')) { event.preventDefault(); return; }
        event.stopPropagation();
        closeAllTabMenus();
        draggingTabRow = row;
        section._topicTabDragging = true;
        event.dataTransfer.effectAllowed = 'move';
        try { event.dataTransfer.setData('application/x-meldex-topic-tab', row.dataset.attachmentId); } catch { /* ignore */ }
        row.classList.add('dragging');
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        clearTabDropMarks();
        draggingTabRow = null;
        section._topicTabDragging = false;
      });
    }
    list.addEventListener('dragover', event => {
      if (!draggingTabRow) return;
      event.preventDefault(); event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      const target = event.target?.closest?.('.meldex-entity-attachment-item');
      clearTabDropMarks();
      if (!target || target === draggingTabRow || target.parentElement !== list) return;
      const rect = target.getBoundingClientRect();
      target.classList.add(event.clientX < rect.left + rect.width / 2 ? 'gb-tab-drop-before' : 'gb-tab-drop-after');
    });
    list.addEventListener('dragleave', event => {
      if (draggingTabRow && !list.contains(event.relatedTarget)) clearTabDropMarks();
    });
    list.addEventListener('drop', event => {
      if (!draggingTabRow) return;
      event.preventDefault(); event.stopPropagation();
      const target = list.querySelector('.gb-tab-drop-before, .gb-tab-drop-after');
      if (target && target !== draggingTabRow) {
        list.insertBefore(draggingTabRow, target.classList.contains('gb-tab-drop-before') ? target : target.nextSibling);
        saveTabPrefs();
      }
      clearTabDropMarks();
    });

    // タブ1つ分（アイコン＋名前＋ホバー時の「…」）。構造とクラスはメインパネルのタブに揃える。
    function appendTabRow(desc) {
      const row = document.createElement('div'); row.className = 'gb-tab meldex-entity-attachment-item';
      row.dataset.attachmentId = desc.id;
      row.dataset.tabTitle = desc.label;
      const item = desc.iconSource;
      const iconBox = document.createElement('span');
      iconBox.className = 'gb-tab-icon meldex-entity-attachment-icon';
      iconBox.innerHTML = _icon(getAttachmentIcon(item.kind, item.name), 14);
      const tab = document.createElement('button'); tab.type = 'button';
      tab.className = 'meldex-entity-attachment-name'; tab.setAttribute('role', 'tab');
      const label = document.createElement('span'); label.className = 'gb-tab-label'; label.textContent = desc.label;
      tab.appendChild(label);
      tab.dataset.tabTitle = desc.label; tab.dataset.attachmentId = desc.id;
      tab.dataset.allowReadonly = '1'; tab.dataset.e2eId = desc.e2eId;
      if (desc.action) tab.dataset.action = desc.action;
      if (desc.title) tab.title = desc.title;
      tab.setAttribute('aria-controls', desc.controls); tab.setAttribute('aria-selected', 'false');
      tab.tabIndex = -1;
      tab.addEventListener('click', event => { event.stopPropagation(); selectAttachment(desc.selectable); });
      tab.addEventListener('keydown', event => navigateTab(event, tab));
      row.addEventListener('click', event => { if (!event.target.closest('button')) selectAttachment(desc.selectable); });
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'gb-tab-more meldex-entity-attachment-more';
      more.draggable = false;
      more.dataset.allowReadonly = '1'; more.dataset.e2eId = `entity-attachment-menu-${desc.id}`;
      more.setAttribute('aria-label', desc.label + 'のタブ操作');
      more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', 'false');
      more.innerHTML = _icon('ellipsis', 14);
      more.addEventListener('pointerdown', event => event.stopPropagation());
      more.addEventListener('click', event => showTabMenu(event, desc, more));
      tab._meldexOpenTabMenu = anchor => showTabMenu(null, desc, anchor || more);
      row.addEventListener('contextmenu', event => showTabMenu(event, desc, more));
      row.append(iconBox, tab, more);
      wireTabDrag(row);
      tabItems.set(desc.id, desc.selectable);
      list.appendChild(row);
      return row;
    }

    if (columns) appendTabRow({
      id: columnsId, label: '列一覧', selectable: { id: columnsId }, iconSource: { kind: 'sheet', name: '' },
      e2eId: 'entity-topic-columns-tab', controls: columns.id,
    });
    topicLayouts.forEach(layout => {
      const id = layoutIdPrefix + layout.id;
      appendTabRow({
        id, label: layout.name || 'レイアウト', selectable: { id, topicLayoutId: layout.id },
        iconSource: { kind: 'sheet', name: '' }, e2eId: 'entity-topic-layout-tab', controls: columns.id,
      });
    });
    if (htmlPanel) appendTabRow({
      id: htmlId, label: 'HTML', selectable: { id: htmlId }, iconSource: { kind: 'file', name: 'page.html' },
      e2eId: 'entity-topic-html-tab', controls: htmlPanel.id,
    });
    if (inlineNote) appendTabRow({
      id: inlineNoteId, label: 'ノート', selectable: { id: inlineNoteId }, iconSource: { kind: 'note', name: '' },
      e2eId: 'entity-topic-inline-note-tab', controls: inlineNote.id,
    });

    if (!options.readOnly) {
      const addContainer = document.createElement('div');
      addContainer.className = 'meldex-entity-attachment-add-container';
      addContainer.style.position = 'relative';

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'gb-tab-add meldex-entity-attachment-add-btn';
      addBtn.dataset.e2eId = 'entity-attachment-add-btn';
      addBtn.title = '既存ファイルをリンクまたは新規作成';
      addBtn.ariaLabel = 'ファイルを追加';
      addBtn.innerHTML = columns ? _icon('plus', 14) : `${_icon('plus', 12)} <span>ファイルを追加</span>`;

      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.multiple = true;
      fileInput.dataset.e2eId = 'entity-attachment-file-input';
      fileInput.style.display = 'none';

      async function uploadFiles(files) {
        if (files.length === 0) return;
        if (options.beforeMutation && !await options.beforeMutation()) return;
        let count = 0;
        let selectedId;
        for (const file of files) {
          try {
            const formData = new FormData();
            formData.append('entry_path', entryPath);
            formData.append('file', file);
            formData.append('mode', 'move');
            const result = await apiPostForm('/sheet-entry/upload-intake', formData);
            if (!result?.ok) throw new Error('ファイルの保存を確認できませんでした');
            count += 1;
            selectedId = result.attachment?.id;
          } catch (err) {
            if (typeof showStatus === 'function') showStatus('リンクの追加に失敗しました: ' + (err.message || err), true);
          }
        }
        if (count && typeof showStatus === 'function') showStatus(`${count}件のファイルをリンクしました`);
        if (count && typeof options.onReload === 'function') await options.onReload(selectedId);
      }
      fileInput.addEventListener('change', async (e) => {
        try { await uploadFiles(Array.from(e.target.files || [])); }
        catch (error) { if (typeof showStatus === 'function') showStatus('リンクの追加に失敗しました: ' + (error.message || error), true); }
        finally { fileInput.value = ''; }
      });
      section._uploadLinkedFiles = uploadFiles;

      async function handleCreateNew(type, defaultLabel) {
        const label = '無題';
        addBtn.disabled = true;
        try {
          if (options.beforeMutation && !await options.beforeMutation()) throw new Error('未保存の編集を保存できませんでした');
          // 列の編集でもrevisionは進む。追加は最新の本文・既存リンクを保ったまま行う。
          const current = typeof apiFetch === 'function'
            ? await apiFetch('/entity?path=' + encodeURIComponent(entryPath)) : data;
          const res = await apiPost('/sheet-entry/create-file', {
            entry_path: entryPath,
            type: type,
            label: label.trim() || defaultLabel,
            expected_revision: current?.revision != null ? current.revision : undefined,
          // 索引のwriter待ち・共有ミラー確定まで待つ。既定15秒で中断すると、
          // サーバーだけ作成が完了して利用者が重複作成してしまう。
          }, { timeoutMs: 120000 });
          if (res?.ok) {
            if (typeof showStatus === 'function') showStatus(`「${label}」を作成してリンクしました`);
            if (typeof options.onReload === 'function') await options.onReload(res.attachment?.id);
          }
        } catch (err) {
          if (typeof showStatus === 'function') showStatus('新規作成に失敗しました: ' + (err.message || err), true);
        } finally {
          addBtn.disabled = false;
        }
      }

      function showAddMenu(event) {
        event.stopPropagation();
        const existing = document.querySelector('.meldex-entity-attachment-menu');
        if (existing) {
          existing._closeAddMenu?.();
          return;
        }

        const menu = document.createElement('div');
        menu.className = 'meldex-entity-attachment-menu ab-dropdown-menu';
        menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', 'ファイルを追加');
        const close = () => {
          menu.remove(); addBtn.setAttribute('aria-expanded', 'false');
          document.removeEventListener('pointerdown', closeHandler, true);
          document.removeEventListener('keydown', keyHandler, true);
          if (section._closeAddMenu === close) section._closeAddMenu = null;
        };
        section._closeAddMenu = menu._closeAddMenu = close;
        const closeHandler = e => { if (!menu.contains(e.target) && !addBtn.contains(e.target)) close(); };
        const keyHandler = e => {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); addBtn.focus(); return; }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault(); e.stopPropagation();
          const items = [...menu.querySelectorAll('[role=menuitem]')];
          const index = items.indexOf(document.activeElement);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
            : (index + (e.key === 'ArrowUp' ? items.length - 1 : 1)) % items.length;
          items[next]?.focus();
        };
        addBtn.setAttribute('aria-haspopup', 'menu'); addBtn.setAttribute('aria-expanded', 'true');
        menu.style.position = 'fixed';
        menu.style.zIndex = '1000';
        menu.style.background = 'var(--bg-panel, #252526)';
        menu.style.border = '1px solid var(--border-color, #3c3c3c)';
        menu.style.borderRadius = '4px';
        menu.style.boxShadow = '0 4px 12px rgba(0,0,0,0.3)';
        menu.style.padding = '4px 0';
        menu.style.minWidth = '180px';

        const menuItems = [
          { id: 'link-existing', icon: 'link2', label: '既存ファイルをリンク...', action: () => fileInput.click() },
          { divider: true },
          { id: 'create-note', icon: getAttachmentIcon('note'), label: '新規ノート', action: () => handleCreateNew('note', 'ノート') },
          { id: 'create-database', icon: getAttachmentIcon('sheet'), label: '新規シート', action: () => handleCreateNew('database', 'シート') },
          { id: 'create-scriptnote', icon: getAttachmentIcon('scenario'), label: '新規シナリオ', action: () => handleCreateNew('scriptnote', 'シナリオ') },
          { id: 'create-board', icon: getAttachmentIcon('board'), label: '新規ボード', action: () => handleCreateNew('board', 'ボード') },
          { id: 'create-form', icon: getAttachmentIcon('form'), label: '新規フォーム', action: () => handleCreateNew('form-app', 'フォーム') },
        ];
        // トピックレイアウトの追加も統合タブの「＋」から行う（2026-11-21 ユーザー決定）
        if (columns && typeof options.topicLayoutContext === 'function' && window.GBEntityLayout?.showAddLayoutMenu) {
          menuItems.push({ divider: true }, {
            id: 'add-topic-layout', icon: 'layoutTemplate', label: 'トピックレイアウトを追加…',
            action: () => window.GBEntityLayout.showAddLayoutMenu(addBtn, options.topicLayoutContext()),
          });
        }

        menuItems.forEach((item) => {
          if (item.divider) {
            const sep = document.createElement('div');
            sep.style.height = '1px';
            sep.style.background = 'var(--border-color, #3c3c3c)';
            sep.style.margin = '4px 0';
            menu.appendChild(sep);
            return;
          }
          const row = document.createElement('button');
          row.type = 'button';
          row.setAttribute('role', 'menuitem');
          row.className = 'ab-dropdown-item';
          if (item.id) row.dataset.e2eId = `entity-attachment-${item.id}`;
          row.style.display = 'flex';
          row.style.alignItems = 'center';
          row.style.gap = '8px';
          row.style.width = '100%';
          row.style.padding = '6px 12px';
          row.style.border = 'none';
          row.style.background = 'transparent';
          row.style.color = 'inherit';
          row.style.cursor = 'pointer';
          row.style.textAlign = 'left';
          row.style.fontSize = '12px';
          row.innerHTML = `${_icon(item.icon, 14)} <span>${item.label}</span>`;
          row.addEventListener('click', () => {
            close();
            item.action();
          });
          menu.appendChild(row);
        });

        document.addEventListener('pointerdown', closeHandler, true);
        document.addEventListener('keydown', keyHandler, true);

        // The common positioner uses viewport coordinates. Mount outside the
        // scrolling entity pane so its offsets and clipping do not apply.
        document.body.appendChild(menu);
        const anchor = addBtn.getBoundingClientRect();
        if (typeof positionPopup === 'function') positionPopup(menu, anchor, { prefer: 'below', gap: 4 });
        else {
          menu.style.left = Math.max(4, anchor.right - menu.offsetWidth) + 'px';
          menu.style.top = anchor.bottom + 4 + 'px';
        }
        if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
        menu.querySelector('button')?.focus();
      }

      addBtn.addEventListener('click', showAddMenu);
      addContainer.appendChild(addBtn);
      addContainer.appendChild(fileInput);
      header.appendChild(addContainer);
    }

    section.appendChild(header);

    attachments.forEach((item) => {
      const name = item.name || item.path.split('/').pop();
      appendTabRow({
        id: item.id, label: name, selectable: item, attachment: item, iconSource: item,
        e2eId: `entity-attachment-select-${item.id}`, action: 'select-attachment', title: item.path || '',
        controls: 'linked-pane-' + section.dataset.instanceId + '-' + item.id,
      });
    });
    applyTabPrefs();

    // 添付セクションへのファイルドロップ
    if (!options.readOnly) {
      section.addEventListener('dragover', (e) => {
        if (section._topicTabDragging) return;
        e.preventDefault();
        e.stopPropagation();
        section.classList.add('gb-attachment-dropzone-active');
        e.dataTransfer.dropEffect = e.altKey ? 'link' : 'copy';
      });
      section.addEventListener('dragleave', () => {
        section.classList.remove('gb-attachment-dropzone-active');
      });
      section.addEventListener('drop', async (e) => {
        if (section._topicTabDragging) return;
        e.preventDefault();
        e.stopPropagation();
        section.classList.remove('gb-attachment-dropzone-active');
        const files = Array.from(e.dataTransfer.files || []);
        if (files.length > 0) {
          try { await section._uploadLinkedFiles(files); }
          catch (error) { if (typeof showStatus === 'function') showStatus('リンクの追加に失敗しました: ' + (error.message || error), true); }
        }
      });
    }

    if (attachments.length || columns || inlineNote) section.appendChild(content);
    container.appendChild(section);
    const initial = (typeof options.selectedId === 'string' ? tabItems.get(options.selectedId) : null)
      || (htmlPanel ? { id: htmlId } : columns ? { id: columnsId } : inlineNote ? { id: inlineNoteId } : attachments[0]);
    // 閉じた（非表示の）タブは、明示的に開く指定があった時だけ表示へ戻す。
    // 既定の選択先が閉じられていれば、表示中の先頭タブを選ぶ。
    const initialRow = initial ? tabRows().find(row => row.dataset.attachmentId === initial.id) : null;
    let firstSelection = initial;
    if (initialRow?.hidden) {
      if (options.selectedId === initial.id) { initialRow.hidden = false; saveTabPrefs(); }
      else firstSelection = tabItems.get(visibleTabRows()[0]?.dataset.attachmentId) || initial;
    }
    if (firstSelection) selectAttachment(firstSelection, { activate: !!options.selectedId, initial: !options.selectedId });
    return section;
  }

  /**
   * コンテナ（開いているシートビューなど）にD&Dハンドラをバインドする。
   */
  function bindSheetContainer(container, getSheetPath) {
    if (!container || container._sheetDropBound) return;
    container._sheetDropBound = true;

    container.addEventListener('dragover', (e) => {
      const sheetPath = typeof getSheetPath === 'function' ? getSheetPath() : getSheetPath;
      if (!sheetPath) return;
      handleSheetDragOver(e, sheetPath, container);
    });

    container.addEventListener('dragleave', (e) => {
      handleSheetDragLeave(e, container);
    });

    container.addEventListener('drop', (e) => {
      const sheetPath = typeof getSheetPath === 'function' ? getSheetPath() : getSheetPath;
      if (!sheetPath) return;
      handleSheetDragLeave(e, container);
      intakeDropToSheet(sheetPath, e);
    });
  }

  function initAutoBinding() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const el = document.getElementById('db-view-container');
    if (el) {
      bindSheetContainer(el, () => window.activeDatabasePath || window.currentDbPath || '');
    }
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initAutoBinding);
    } else {
      initAutoBinding();
    }
  }

  /**
   * FormDataをPOSTするヘルパー。
   */
  async function apiPostForm(endpoint, formData) {
    const route = endpoint.startsWith('/') ? endpoint : '/' + endpoint;
    const url = '/api' + route;
    const headers = {};
    if (typeof LOCAL_API_TOKEN !== 'undefined' && LOCAL_API_TOKEN) {
      headers['Authorization'] = 'Bearer ' + LOCAL_API_TOKEN;
    }
    // 通常のAPI経路で現在の編集者・デバイスのロック情報も送る。
    // FormDataのContent-Type（boundary）はブラウザに設定させる。
    if (typeof apiFetch === 'function') return apiFetch(route, { method: 'POST', headers, body: formData });
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: formData,
    });
    if (!response.ok) {
      let message = 'HTTP ' + response.status;
      try {
        const body = await response.json();
        if (body?.detail) message = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
      } catch {}
      throw new Error(message);
    }
    return response.json();
  }

  function _httpError(status, message) {
    const err = new Error(message || `HTTP ${status}`);
    err.status = status;
    err.httpStatus = status;
    return err;
  }

  function _validateAttachmentPathToDelete(targetPath, entryPath, frontmatter) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return null;
    }
    const raw = targetPath.trim();
    if (raw.startsWith('/') || raw.startsWith('\\') || raw.startsWith('//') || raw.startsWith('\\\\') || /^[a-zA-Z]:/.test(raw)) {
      return null;
    }

    const normRaw = raw.replace(/\\/g, '/');
    const rawSegments = normRaw.split('/');
    for (const seg of rawSegments) {
      if (!seg || seg === '.' || seg === '..') {
        return null;
      }
    }

    const normEntry = _normalizePath(entryPath);
    const entrySegments = normEntry.split('/').filter(Boolean);
    if (entrySegments.length === 0) return null;
    const sheetSegments = entrySegments.slice(0, -1);
    const entryId = String(frontmatter?.id || (entrySegments[entrySegments.length - 1] || '').replace(/\.md$/, '')).replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!entryId) return null;

    const allowedSegments = [...sheetSegments, '_attachments', entryId];
    if (rawSegments.length <= allowedSegments.length) {
      return null;
    }
    for (let i = 0; i < allowedSegments.length; i++) {
      if (rawSegments[i] !== allowedSegments[i]) {
        return null;
      }
    }

    return rawSegments.join('/');
  }

  const _entryLocks = new Map();

  async function _withEntryLock(entryPath, fn) {
    const key = _normalizePath(entryPath);
    const prev = _entryLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    _entryLocks.set(key, current);

    try {
      await prev;
    } catch (_) {}

    try {
      return await fn();
    } finally {
      if (_entryLocks.get(key) === current) {
        _entryLocks.delete(key);
      }
      release();
    }
  }

  // Phase 5: Cloud static (PWA/Dropbox) 用のデータアクセス拡張ハンドラ
  async function _handleSheetEntryCloudRequest(ctx) {
    const { method, pathname, body, url } = ctx;
    if (!pathname || !pathname.startsWith('/sheet-entry/')) return undefined;

    const provider = window.MeldexStorageAdapter?.getProvider?.();
    if (!provider) throw new Error('ブラウザの保存先が未初期化です');
    const frontmatterLite = window.MeldexCloudFrontmatterLite;
    if (!frontmatterLite) throw new Error('Cloud frontmatter lite が読み込まれていません');

    const normMethod = String(method || 'GET').toUpperCase();
    const entryDocuments = window.__MeldexPwaDataAccessInternals?.sheetEntryAttachmentDocument;
    const readEntryDocument = async path => (await entryDocuments?.read?.(provider, path))
      || frontmatterLite.readFrontmatter(provider, path);
    const writeEntryDocument = async (path, frontmatter, textBody, expectedRevision) => {
      if (await entryDocuments?.patch?.(provider, path, frontmatter, expectedRevision)) return;
      await provider.writeText(path, frontmatterLite.frontmatterText(frontmatter, textBody));
    };

    if (pathname === '/sheet-entry/attachments' && normMethod === 'GET') {
      const entryPath = url.searchParams.get('entry_path') || url.searchParams.get('path');
      if (!entryPath) throw _httpError(400, 'entry_path は必須です');
      const { frontmatter } = await readEntryDocument(entryPath);
      const attachments = Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : [];
      const resolved = [];
      for (const item of attachments) {
        const stat = await provider.statPath(item.path).catch(() => null);
        resolved.push({
          ...item,
          exists: !!stat,
          size: stat?.size ?? item.size,
        });
      }
      return {
        ok: true,
        entry_path: entryPath,
        revision: Number(frontmatter?.meldex_revision || 0),
        attachments: resolved,
      };
    }

    if (pathname === '/sheet-entry/detach' && normMethod === 'POST') {
      const payload = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
      const entryPath = payload.entry_path || payload.path;
      const attachmentId = payload.attachment_id;
      const deleteFile = !!payload.delete_file;
      const expectedRevision = payload.expected_revision;

      if (!entryPath) throw _httpError(400, 'entry_path は必須です');
      if (!attachmentId) throw _httpError(400, 'attachment_id は必須です');

      return _withEntryLock(entryPath, async () => {
        const { frontmatter, body: textBody } = await readEntryDocument(entryPath);
        const currentRevision = Number(frontmatter?.meldex_revision || 0);
        if (expectedRevision != null && Number(expectedRevision) !== currentRevision) {
          throw _httpError(409, 'このトピックは他の端末で更新されています');
        }

        const attachments = Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : [];
        const target = attachments.find(a => a.id === attachmentId);
        if (!target) {
          throw _httpError(404, '指定されたリンクファイルが見つかりません');
        }
        const remaining = attachments.filter(a => a.id !== attachmentId);

        let normTargetToDelete = null;
        if (deleteFile && target && target.mode !== 'link') {
          const validated = _validateAttachmentPathToDelete(target.path, entryPath, frontmatter);
          if (!validated) {
            throw _httpError(400, 'トピック専用のリンクファイル領域外のファイルは削除できません');
          }
          normTargetToDelete = validated;
        }

        let targetExists = false;
        if (normTargetToDelete) {
          if (typeof provider.statPath === 'function') {
            try {
              const stat = await provider.statPath(normTargetToDelete);
              targetExists = !!stat;
            } catch (statErr) {
              const is404 = (typeof frontmatterLite?.isNotFoundError === 'function' && frontmatterLite.isNotFoundError(statErr)) ||
                            /not[ -]?found|404|no such/i.test(statErr?.message || statErr?.name || '');
              if (is404) {
                targetExists = false;
              } else {
                // stat非404エラー（ネットワーク切断、認可エラー等）は事前検知して失敗させる
                throw statErr;
              }
            }
          } else {
            targetExists = true;
          }
        }

        const updated = {
          ...frontmatter,
          entry_attachments: remaining,
          meldex_revision: currentRevision + 1,
        };

        // メタデータ/CAS書き込みを先に実行（失敗時にファイルを失わない）
        await writeEntryDocument(entryPath, updated, textBody, currentRevision);

        // メタデータ保存成功後に物理削除を実行
        if (normTargetToDelete && targetExists && typeof provider.deletePath === 'function') {
          try {
            await provider.deletePath(normTargetToDelete);
          } catch (delErr) {
            const is404 = (typeof frontmatterLite?.isNotFoundError === 'function' && frontmatterLite.isNotFoundError(delErr)) ||
                          /not[ -]?found|404|no such/i.test(delErr?.message || delErr?.name || '');
            if (!is404) {
              // 物理削除失敗時はメタデータを復元（ロールバック）
              let compErr = null;
              try {
                await provider.writeText(entryPath, frontmatterLite.frontmatterText(frontmatter, textBody));
              } catch (cErr) {
                compErr = cErr;
              }

              if (compErr) {
                // 物理削除失敗かつ補償復元も失敗した場合は複合報告
                const combined = _httpError(
                  500,
                  `リンク先ファイルの削除に失敗し (${delErr.message || delErr})、リンク情報の復元にも失敗しました (${compErr.message || compErr})`
                );
                combined.originalError = delErr;
                combined.compensationError = compErr;
                throw combined;
              }
              throw delErr;
            }
          }
        }

        return {
          ok: true,
          detached_id: attachmentId,
          revision: currentRevision + 1,
          remaining_count: remaining.length,
        };
      });
    }

    if (pathname === '/sheet-entry/create-file' && normMethod === 'POST') {
      const payload = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
      const entryPath = payload.entry_path || payload.path;
      let itemType = String(payload.type || '').trim().toLowerCase();
      const label = String(payload.label || payload.name || '無題').trim() || '無題';
      const expectedRevision = payload.expected_revision;

      if (!entryPath) throw _httpError(400, 'entry_path は必須です');
      if (!itemType) throw _httpError(400, 'type は必須です');

      const typeAlias = {
        sheet: 'database',
        db: 'database',
        scenario: 'scriptnote',
        script: 'scriptnote',
        form: 'form-app',
      };
      itemType = typeAlias[itemType] || itemType;
      if (['chat', 'folder'].includes(itemType)) throw _httpError(400, 'トピックにチャットとフォルダは追加できません');

      const { frontmatter, body: textBody } = await readEntryDocument(entryPath);
      const currentRevision = Number(frontmatter?.meldex_revision || 0);
      if (expectedRevision != null && Number(expectedRevision) !== currentRevision) {
        throw _httpError(409, 'このトピックは他の端末で更新されています');
      }

      const sheetDir = entryPath.split('/').slice(0, -1).join('/');
      const entryId = String(frontmatter?.id || entryPath.split('/').pop().replace(/\.md$/, '')).replace(/[^a-zA-Z0-9_-]/g, '_');
      const attachmentDir = `${sheetDir}/_attachments/${entryId}`;

      // ユニーク名解決
      async function uniqueName(base, ext) {
        let cand = ext ? `${base}${ext}` : base;
        let idx = 1;
        while (await provider.statPath(`${attachmentDir}/${cand}`).catch(() => null)) {
          cand = ext ? `${base} (${idx})${ext}` : `${base} (${idx})`;
          idx += 1;
        }
        return cand;
      }

      let createdPath = '';
      let createdContent = null;
      let kind = 'file';
      let linkMode = false;

      if (itemType === 'note') {
        const name = await uniqueName(label, '.md');
        createdPath = `${attachmentDir}/${name}`;
        kind = 'note';
        linkMode = true;
        const documentId = global.crypto?.randomUUID ? global.crypto.randomUUID() : `note-${Date.now()}`;
        createdContent = `---\nmeldex:\n  metadata_version: 1\n  document_id: ${JSON.stringify(documentId)}\n---\n# ${name.replace(/\.md$/, '')}\n\n`;
        await provider.writeText(createdPath, createdContent);
      } else if (itemType === 'database') {
        const name = await uniqueName(label, '');
        createdPath = `${attachmentDir}/${name}`;
        kind = 'sheet';
        const notePath = `${createdPath}/${name}.md`;
        const content = `---\ntype: settings-db\nschema_version: 1\nstorage: markdown\n---\n# ${name}\n\n`;
        await provider.writeText(notePath, content);
      } else if (itemType === 'scriptnote') {
        const name = await uniqueName(label, '.mel-scenario');
        createdPath = `${attachmentDir}/${name}`;
        kind = 'scenario';
        // 本体の新規作成と同じ現行の形（schema_version 4・文書IDつき）で作る（M-014 S9）。
        const emptyDoc = {
          fileType: 'meldex-scriptnote',
          schema_version: 4,
          version: 1,
          title: name.replace(/\.mel-scenario$/, ''),
          layoutMode: 'manga',
          editor: { viewMode: 'horizontal', wrapMode: true, textWidth: 20, lineHeight: 1.5, letterSpacing: 0.02 },
          scenarioTypes: [], characters: [], characterDb: [], notes: [], rows: [],
          source: { importedFrom: '', modeName: 'マンガ縦書き' },
          meldex: { metadata_version: 1, document_id: global.MeldexDocumentIdentity?.newDocumentId?.() || global.crypto?.randomUUID?.() || `scenario-${Date.now()}` },
        };
        await provider.writeText(createdPath, JSON.stringify(emptyDoc, null, 2));
      } else if (itemType === 'form-app') {
        const name = await uniqueName(label, '.mel-form');
        createdPath = `${attachmentDir}/${name}`;
        kind = 'form';
        const doc = { fileType: 'meldex-form', schema_version: 1, title: name.replace(/\.mel-form$/, ''),
          sheet: { path: sheetDir }, layout: null, formConfig: { mode: 'entry' },
          meldex: { metadata_version: 1, document_id: global.crypto?.randomUUID?.() || `form-${Date.now()}`, topic_attachment: true } };
        await provider.writeText(createdPath, JSON.stringify(doc, null, 2));
      } else if (itemType === 'board') {
        const name = await uniqueName(label, '.mel-board');
        createdPath = `${attachmentDir}/${name}`;
        kind = 'board';
        const boardContent = `---\ntype: board\nschema_version: 1\nxmind:\n  n0: {autoStyle: true}\n---\n# ${name.replace(/\.mel-board$/, '')}\n\n`;
        await provider.writeText(createdPath, boardContent);
      } else {
        throw _httpError(400, `未対応のファイルタイプです: ${itemType}`);
      }

      const attId = 'att_' + (global.crypto?.randomUUID ? global.crypto.randomUUID().replace(/-/g, '') : String(Date.now()));
      const attachmentItem = {
        id: attId,
        path: createdPath,
        name: createdPath.split('/').pop(),
        kind: kind,
        mode: linkMode ? 'link' : 'move',
        created_at: new Date().toISOString(),
      };

      const attachments = Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : [];
      const updated = {
        ...frontmatter,
        entry_attachments: [...attachments, attachmentItem],
        meldex_revision: currentRevision + 1,
      };

      try {
        await writeEntryDocument(entryPath, updated, textBody, currentRevision);
      } catch (err) {
        let compensated = false;
        try {
          const safeToDelete = createdContent == null || await provider.readText(createdPath) === createdContent;
          if (safeToDelete) {
            await provider.deletePath(createdPath);
            compensated = true;
          }
        } catch (_) {}
        if (!compensated) err.orphanPath = createdPath;
        throw err;
      }

      return {
        ok: true,
        entry_path: entryPath,
        attachment: attachmentItem,
        revision: currentRevision + 1,
        created: linkMode ? { kind, path: createdPath } : undefined,
      };
    }

    if (pathname === '/sheet-entry/intake' && normMethod === 'POST') {
      const payload = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
      const sheetPath = payload.sheet_path || payload.path;
      const sourcePath = payload.source_path;
      const mode = payload.mode || 'move';
      const entryName = payload.entry_name || payload.name || sourcePath.split('/').pop().replace(/\.[^.]+$/, '');
      const metadataCols = payload.metadata_columns;

      if (!sheetPath) throw _httpError(400, 'sheet_path は必須です');
      if (!sourcePath) throw _httpError(400, 'source_path は必須です');

      const entryFile = `${sheetPath}/${entryName}.md`;
      const entryId = 'ent_' + (global.crypto?.randomUUID ? global.crypto.randomUUID().replace(/-/g, '') : String(Date.now()));
      const attachmentDir = `${sheetPath}/_attachments/${entryId}`;

      let targetPath = sourcePath;
      let finalMode = mode;

      if (mode === 'move' || mode === 'copy') {
        const filename = sourcePath.split('/').pop();
        targetPath = `${attachmentDir}/${filename}`;
        if (mode === 'move') {
          await provider.movePath(sourcePath, targetPath);
        } else {
          const fileData = await provider.downloadAsFile(sourcePath);
          await provider.uploadBytes(targetPath, new Uint8Array(await fileData.arrayBuffer()));
        }
      }

      const stat = await provider.statPath(targetPath).catch(() => null);
      const attId = 'att_' + (global.crypto?.randomUUID ? global.crypto.randomUUID().replace(/-/g, '') : String(Date.now()));
      const attachmentItem = {
        id: attId,
        path: targetPath,
        name: targetPath.split('/').pop(),
        kind: getAttachmentIcon(null, targetPath),
        mode: finalMode,
        created_at: new Date().toISOString(),
        size: stat?.size,
      };

      const entryFm = {
        type: 'settings-entry',
        id: entryId,
        meldex_revision: 1,
        entry_attachments: [attachmentItem],
        properties: {},
      };

      if (metadataCols && typeof metadataCols === 'object') {
        for (const [semantic, def] of Object.entries(metadataCols)) {
          const prop = def?.property;
          if (prop) {
            let val = semantic === 'name' ? attachmentItem.name : (semantic === 'kind' ? attachmentItem.kind : (semantic === 'size' ? attachmentItem.size : null));
            if (val != null) {
              entryFm.properties[prop] = [{ value: val, status: '採用', created: new Date().toISOString() }];
            }
          }
        }
      }

      await provider.writeText(entryFile, frontmatterLite.frontmatterText(entryFm, ''));
      return {
        ok: true,
        entry_path: entryFile,
        entry_name: entryName,
        attachment: attachmentItem,
      };
    }

    if (pathname === '/sheet-entry/attach' && normMethod === 'POST') {
      const payload = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
      const entryPath = payload.entry_path || payload.path;
      const sourcePath = payload.source_path;
      const mode = payload.mode || 'move';
      const expectedRevision = payload.expected_revision;

      if (!entryPath) throw _httpError(400, 'entry_path は必須です');
      if (!sourcePath) throw _httpError(400, 'source_path は必須です');

      const sourceStat = await provider.statPath(sourcePath);
      const directory = sourceStat?.kind === 'directory' || sourceStat?.type === 'dir' || sourceStat?.type === 'folder'
        || sourceStat?.isDirectory === true || sourceStat?.['.tag'] === 'folder';
      if (directory) {
        const name = sourcePath.replace(/\/$/, '').split('/').pop();
        const settings = await frontmatterLite.readFrontmatter(provider, `${sourcePath}/${name}.md`).catch(() => null);
        if (settings?.frontmatter?.type !== 'settings-db') throw _httpError(400, 'トピックにフォルダは追加できません');
      } else if (/\.md$/i.test(sourcePath)) {
        const source = await frontmatterLite.readFrontmatter(provider, sourcePath);
        if (String(source?.frontmatter?.type || '').trim().toLowerCase() === 'chat' || /(?:^|\/)\_chat\/llm\//i.test(sourcePath)) {
          throw _httpError(400, 'トピックにチャットは追加できません');
        }
      }

      const { frontmatter, body: textBody } = await readEntryDocument(entryPath);
      const currentRevision = Number(frontmatter?.meldex_revision || 0);
      if (expectedRevision != null && Number(expectedRevision) !== currentRevision) {
        throw _httpError(409, 'このトピックは他の端末で更新されています');
      }

      const sheetDir = entryPath.split('/').slice(0, -1).join('/');
      const entryId = String(frontmatter?.id || entryPath.split('/').pop().replace(/\.md$/, '')).replace(/[^a-zA-Z0-9_-]/g, '_');
      const attachmentDir = `${sheetDir}/_attachments/${entryId}`;

      let targetPath = sourcePath;
      if (mode === 'move') {
        const filename = sourcePath.split('/').pop();
        targetPath = `${attachmentDir}/${filename}`;
        await provider.movePath(sourcePath, targetPath);
      } else if (mode === 'copy') {
        const filename = sourcePath.split('/').pop();
        targetPath = `${attachmentDir}/${filename}`;
        const fileData = await provider.downloadAsFile(sourcePath);
        await provider.uploadBytes(targetPath, new Uint8Array(await fileData.arrayBuffer()));
      }

      const stat = await provider.statPath(targetPath).catch(() => null);
      const attId = 'att_' + (global.crypto?.randomUUID ? global.crypto.randomUUID().replace(/-/g, '') : String(Date.now()));
      const attachmentItem = {
        id: attId,
        path: targetPath,
        name: targetPath.split('/').pop(),
        kind: directory ? 'sheet' : /\.mel-board$/i.test(sourcePath) ? 'board' : /\.mel-scenario$/i.test(sourcePath) ? 'scenario' : /\.mel-form$/i.test(sourcePath) ? 'form' : /\.md$/i.test(sourcePath) ? 'note' : /\.(png|jpe?g|webp|gif|svg)$/i.test(sourcePath) ? 'image' : 'file',
        mode: mode,
        created_at: new Date().toISOString(),
        size: stat?.size,
      };

      const attachments = Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : [];
      const updated = {
        ...frontmatter,
        entry_attachments: [...attachments, attachmentItem],
        meldex_revision: currentRevision + 1,
      };

      await writeEntryDocument(entryPath, updated, textBody, currentRevision);
      return {
        ok: true,
        entry_path: entryPath,
        attachment: attachmentItem,
        revision: currentRevision + 1,
      };
    }

    return undefined;
  }

  if (typeof window !== 'undefined') {
    window.__MeldexPwaDataAccessExtensions = window.__MeldexPwaDataAccessExtensions || [];
    window.__MeldexPwaDataAccessExtensions.push(async ctx => {
      const result = await _handleSheetEntryCloudRequest(ctx);
      // このモジュールの未対応値(undefined)を共通ルーターの契約へ変換する。
      // 空の成功応答にすると、後続の担当ハンドラまで到達できない。
      return result === undefined ? window.__MeldexPwaDataAccessInternals.NOT_HANDLED : result;
    });
  }

  global.MeldexSheetEntryAttachments = {
    canAcceptSheetDrop,
    handleSheetDragOver,
    handleSheetDragLeave,
    intakeDropToSheet,
    renderEntryAttachmentsSection,
    bindSheetContainer,
    openAttachment,
    getAttachmentIcon,
    apiPostForm,
    _handleSheetEntryCloudRequest,
  };
})(window);
