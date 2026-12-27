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
    const inferred = globalThis.MeldexDocumentPackage?.browseTypeForPath?.(name || '') || { md: 'page', 'mel-board': 'board', 'mel-scenario': 'scriptnote', 'mel-sheet': 'database', 'mel-form': 'form-app', mfrm: 'form-app' }[ext];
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

  // M-026: 添付ごとの参照の番号（Dropboxの番号 id:…）。`id` は添付自身の番号（att_…）なので別の欄に書く。
  // 追加の欄なので、旧版は未知の欄として残し、パスで開く（デスクトップ版は meldex_sheet_entry_intake.py が同じ規則）。
  const ATTACHMENT_DROPBOX_ID_FIELD = 'dropbox_id';

  function _attachmentDropboxId(item) {
    const value = item ? item[ATTACHMENT_DROPBOX_ID_FIELD] : '';
    return global.MeldexReferenceIds?.isDropboxId?.(value) ? value : '';
  }

  // 2つの添付の記録が同じファイルを指すか。パスが同じか、同じ番号を持つ時（移動で書き換えを省いた側は
  // パスが古い。デスクトップ版 _same_attachment_target と同じ）。
  function _sameAttachmentTarget(left, right) {
    if (String(left?.path || '') === String(right?.path || '')) return true;
    const id = _attachmentDropboxId(left);
    return !!id && id === _attachmentDropboxId(right);
  }

  // 添付の今の場所（保存先からのパス）。一覧・移動の応答で覚えた番号だけを使い（通信0回）、
  // 番号で分かった場所が今あればそれを、無ければ書かれたパスを返す。
  async function _knownAttachmentPath(provider, item) {
    const written = String(item?.path || '').replace(/\\/g, '/');
    const id = _attachmentDropboxId(item);
    const known = id ? global.MeldexReferenceIds?.knownPathForId?.(provider, id) : null;
    const located = typeof known === 'string' ? _normalizePath(known).replace(/^\/+/, '') : '';
    if (!located || located === written) return written;
    const stat = typeof provider?.statPath === 'function' ? await provider.statPath(located).catch(() => null) : null;
    return stat ? located : written;
  }

  // 開く直前に番号で今の場所を引く（移動で書かれたパスが古くなっても開ける）。
  // 番号の無い添付は照会しない。番号で見つからなければ書かれたパスで開く（別のファイルへ結び付けない）。
  async function currentAttachmentPath(item) {
    const path = String(item?.path || '');
    const id = _attachmentDropboxId(item);
    if (!path || !id) return path;
    try {
      const found = await global.MeldexReferenceIds.resolveRef({ id, path, kind: '' });
      return (found?.via === 'id' || found?.via === 'cache') && found.path ? found.path : path;
    } catch (_) {
      return path;
    }
  }

  function openAttachment(item, entryPath, options = {}) {
    // 番号のある添付だけ、今の場所を引いてから開く。番号の無い添付は従来どおりすぐ開く。
    if (_attachmentDropboxId(item)) {
      return currentAttachmentPath(item).then(path => _openAttachmentAt(item, path, entryPath, options));
    }
    return _openAttachmentAt(item, item.path, entryPath, options);
  }

  function _openAttachmentAt(item, path, entryPath, options = {}) {
    const name = item.name || path.split('/').pop();
    if (entryPath && !options.explicitMain && typeof _dbOpenConfiguredTarget === 'function') {
      const dbPath = typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entryPath) : _normalizePath(entryPath).split('/').slice(0, -1).join('/');
      const linkType = { note: 'page', sheet: 'pivot', database: 'pivot', scenario: 'scriptnote', form: 'form-app' }[item.kind] || item.kind;
      return _dbOpenConfiguredTarget(path, name, { dbPath, linkType });
    }
    const ext = name.split('.').pop()?.toLowerCase();
    if ((item.kind === 'form' || ext === 'mel-form' || ext === 'mfrm') && typeof openFormFile === 'function') return openFormFile(name, path);
    if (item.kind === 'folder' && typeof openFolder === 'function') return openFolder(name, path);
    if (['sheet', 'database'].includes(item.kind) && typeof selectDatabase === 'function') return selectDatabase(path);
    if (item.kind === 'chat' && typeof window.openSavedChat === 'function') return window.openSavedChat(path);

    // Meldex内部形式
    if (ext === 'mel-board' && typeof openBoard === 'function') {
      openBoard(name.replace(/\.mel-board$/, ''), path);
      return;
    }
    // 以前は存在しない関数（openScenario）を見ていて、この分岐に入らずビューワーで開いていた（M-014）。
    if ((item.kind === 'scenario' || ext === 'mel-scenario' || globalThis.MeldexDocumentPackage?.browseTypeForPath?.(name) === 'scriptnote')
      && typeof openScenarioInScriptNote === 'function') {
      return openScenarioInScriptNote(path, name.replace(/\.(?:mel-scenario|mscn)$/, ''));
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
    const reference = !isOsDrop && !event.shiftKey;
    event.dataTransfer.dropEffect = isOsDrop ? 'copy' : (isAlt || reference ? 'link' : 'move');
    if (element) {
      element.classList.add('gb-sheet-dropzone-active');
    }
    // ドロップ前に実行する操作を出す（M-024 段階2）。通常＝参照トピック、Shift＝移動して取り込み
    if (typeof MeldexDnD !== 'undefined') {
      MeldexDnD.showDropHint?.(event, { operation: isOsDrop ? 'import' : (isAlt || reference ? 'sheet-reference' : 'sheet-move') });
    }
    return true;
  }

  function handleSheetDragLeave(event, element) {
    if (typeof MeldexDnD !== 'undefined' && !(element && event?.relatedTarget && element.contains(event.relatedTarget))) MeldexDnD.hideDropHint?.();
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
    const types = Array.from(event.dataTransfer?.types || []);
    const isOsDrop = types.includes('Files') && !types.includes('application/x-meldex-node');
    // Meldex内のドロップ: 通常（と Alt）は元ファイルを参照するトピックを追加し、Shift の時だけ移動して取り込む（M-024 段階2）。
    // OS からのドロップは従来どおり取り込み（OS 側の元ファイルは残る）。
    const mode = options.mode || (isOsDrop ? (isAlt ? 'link' : 'move') : (event.shiftKey ? 'move' : 'link'));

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
      // 呼び出し側（フォルダパネル）がドロップの内容を先に読んでいる時はそれを使う。待った後のイベントからは
      // 内容を読み直せないため、以前はシートのカードへのドロップが「取り込める項目がありません」で止まっていた。
      const override = options.payloadOverride || null;
      const resolved = !override && typeof MeldexDnD !== 'undefined' ? await MeldexDnD.resolveDropData(event, 'node') : null;
      let items = [];
      if (Array.isArray(override?.items) && override.items.length) {
        items = override.items;
      } else if (override?.path) {
        items = [override];
      } else if (resolved?.payload?.items) {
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

      const progressToken = progress?.beginOperation?.(mode === 'link' ? '元ファイルを参照するトピックを追加中' : 'トピックとして取り込み中', validItems.length);
      try {
        for (const item of validItems) {
          try {
            const structural = ['folder', 'database', 'calendar', 'entity'].includes(String(item?.type || '').toLowerCase());
            const itemMode = mode === 'link' && structural && !isAlt && !options.mode ? 'move' : mode;
            const res = await apiPost('/sheet-entry/intake', {
              sheet_path: normSheet,
              source_path: item.path,
              mode: itemMode,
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
    const actionLabel = mode === 'link' ? '追加' : '取込';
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
  async function _registerCreatedScenarioHistory(entryPath, result, options = {}) {
    if (typeof historyPush !== 'function' || result?.attachment?.kind !== 'scenario') return null;
    const attachment = JSON.parse(JSON.stringify(result.attachment));
    let documentId = result.document_id;
    if (!documentId) {
      const file = await apiFetch('/file?path=' + encodeURIComponent(attachment.path));
      documentId = JSON.parse(file.content || '{}').meldex?.document_id;
    }
    if (!documentId) throw new Error('作成したシナリオの識別子を確認できません');
    const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    // M-026: 後の書き込みで足された参照の番号は、作成したリンクの変更とみなさない。
    const withoutRefId = value => {
      if (!value || typeof value !== 'object') return value;
      const { [ATTACHMENT_DROPBOX_ID_FIELD]: _refId, ...rest } = value;
      return rest;
    };
    const equal = (a, b) => JSON.stringify(canonical(withoutRefId(a))) === JSON.stringify(canonical(withoutRefId(b)));
    const read = () => apiFetch('/entity?path=' + encodeURIComponent(entryPath), { skipBrowseCache: true });
    let trashRef = null, detached = false, fileRestored = true;
    const verifyCreatedFile = async () => {
      const file = await apiFetch('/file?path=' + encodeURIComponent(attachment.path), { silentError: true, skipBrowseCache: true });
      const document = JSON.parse(String(file.content || '').replace(/^\uFEFF/, ''));
      if (document.fileType !== 'meldex-scriptnote' || document.meldex?.document_id !== documentId) {
        throw new Error('作成したものと別の文書へ変わっているため取り消せません');
      }
    };
    const restoreLink = async () => {
      const current = await read();
      const restored = await apiPost('/sheet-entry/restore-created-scenario', {
        entry_path: entryPath, attachment, document_id: documentId, expected_revision: current.revision,
      });
      if (!restored?.ok) throw new Error('シナリオのリンクの復元を確認できません');
      detached = false;
    };
    const detachLink = async () => {
      const current = await read();
      const linked = (current.entry_attachments || []).find(item => item.id === attachment.id);
      if (!linked && detached) return;
      if (!linked || !equal(linked, attachment)) throw new Error('作成したリンクが変更されているため取り消せません');
      try {
        const result = await apiPost('/sheet-entry/detach', {
          entry_path: entryPath, attachment_id: attachment.id, delete_file: false, expected_revision: current.revision,
        });
        if (!result?.ok) throw new Error('リンクの解除を確認できません');
      } catch (error) {
        // 応答だけを失った場合も、実際の保存内容を確認してから次へ進む。
        const latest = await read();
        if ((latest.entry_attachments || []).some(item => item.id === attachment.id)) throw error;
      }
      detached = true;
    };
    const trashFile = async () => {
      const warning = typeof MeldexDeleteImpactWarning !== 'undefined' ? MeldexDeleteImpactWarning : null;
      const confirmation = warning?.authorizeReversibleDelete
        ? await warning.authorizeReversibleDelete([{ path: attachment.path, kind: 'file' }]) : { confirmed: true, operation: 'trash' };
      if (!confirmation) throw new Error('参照を確認できないため取り消しを中止しました');
      // 確認の控えを取った後にも識別子を照合する。それ以後の差し替えは控えの実体検証が止める。
      await verifyCreatedFile();
      const [result] = await _deleteOutlinerTargetsSequentially([{ path: attachment.path, type: 'scriptnote', kind: 'file' }], { confirmation });
      if (result?.status !== 'fulfilled') throw new Error(String(result?.reason?.message || result?.reason || 'シナリオをゴミ箱へ移せません'));
      const reference = _outlinerTrashRefFromResponse(result.value);
      if (!reference) throw new Error('ゴミ箱の復元情報を確認できません');
      trashRef = reference;
      fileRestored = false;
    };
    // 開き直し後も、その時点で接続している同じトピックの面だけを更新する。
    const surfaces = () => typeof document === 'undefined' ? [] : [...document.querySelectorAll('.meldex-entity-attachments-section')]
      .filter(section => section.isConnected && _normalizePath(section._createdScenarioHistorySurface?.path) === _normalizePath(entryPath))
      .map(section => section._createdScenarioHistorySurface);
    const prepare = async () => {
      for (const surface of surfaces()) {
        if (typeof surface.flush === 'function' && await surface.flush() === false) throw new Error('未保存の編集を保存できませんでした');
      }
    };
    const refresh = async phase => {
      for (const surface of surfaces()) {
        if (typeof surface.refresh === 'function' && await surface.refresh(phase === 'redo' ? attachment.id : undefined) === false) {
          throw new Error('リンク一覧を更新できないためファイル操作を中止しました');
        }
      }
    };
    const entry = historyPush('トピック: シナリオを新規作成', async () => {
      if (!fileRestored && trashRef) { await refresh('undo'); return; }
      await verifyCreatedFile();
      await prepare();
      await detachLink();
      // リンク先の編集部品は、実体がある間に保存して終了させる。
      try { await refresh('undo'); await trashFile(); }
      catch (error) {
        try { await restoreLink(); await refresh('redo'); }
        catch (compensation) { throw new Error(`${error.message}（リンクの復旧も失敗しました: ${compensation.message}）`); }
        throw error;
      }
    }, async () => {
      if (!fileRestored) {
        if (!trashRef) throw new Error('ゴミ箱の復元情報がありません');
        const restored = await apiPost('/outliner/restore', {
          trash_name: trashRef.trash_name, ...(trashRef.trash_root ? { trash_root: trashRef.trash_root } : {}),
        });
        if (!restored?.ok) throw new Error('シナリオの復元を確認できません');
        fileRestored = true;
      }
      try { await restoreLink(); }
      catch (error) {
        const latest = await read();
        if ((latest.entry_attachments || []).some(item => equal(item, attachment))) {
          detached = false;
        } else {
          try { await trashFile(); }
          catch (compensation) { throw new Error(`${error.message}（復元したファイルの退避も失敗しました: ${compensation.message}）`); }
          throw error;
        }
      }
      await refresh('redo');
    }, '');
    if (typeof historyMarkFileEffects === 'function') historyMarkFileEffects(entry, { undoDeletes: [attachment.path] });
    return entry;
  }

  // 添付ファイル（参照）: 元のファイルを移さず参照している添付（mode: link）。フォルダの表示と同じ
  // 共通の印（MeldexLinkMarks、クリップ）を、元の種類のアイコンに重ねる（M-024 段階1）。
  const REFERENCE_ATTACHMENT_MARK = Object.freeze({
    kind: 'attachment-reference', icon: 'paperclip',
    label: '添付ファイル（参照）: 元のファイルを参照しています。開いて編集すると元のファイルが変わります',
  });
  function referenceMarkFor(item) {
    return item?.mode === 'link' ? REFERENCE_ATTACHMENT_MARK : null;
  }
  function attachmentAccessibleName(item, name) {
    return referenceMarkFor(item) ? '添付ファイル（参照）: ' + name : name;
  }
  function syncReferenceMark(host, item, className) {
    if (!host) return;
    const mark = referenceMarkFor(item);
    const current = host.querySelector(':scope > [data-link-mark="attachment-reference"]');
    if (mark && !current) {
      const el = global.MeldexLinkMarks?.createMarkElement?.(mark, { className, size: 9 });
      if (el) host.appendChild(el);
    } else if (!mark && current) {
      current.remove();
    }
  }

  function renderEntryAttachmentsSection(container, data, entryPath, options = {}) {
    const section = document.createElement('section');
    section.className = 'meldex-entity-attachments-section';
    section.dataset.e2eId = 'entity-attachments-section';
    section.dataset.instanceId = String(++sectionSequence);
    section._createdScenarioHistorySurface = { path: entryPath, flush: options.beforeMutation, refresh: options.onReload };

    const header = document.createElement('div');
    header.className = 'meldex-entity-attachments-header gb-pane-tabs';
    header.dataset.mobileTabContainer = '1';

    const snapshotPath = String(options.htmlSnapshotPath || '').replace(/\\/g, '/');
    const visibleAttachments = value => (Array.isArray(value?.entry_attachments) ? value.entry_attachments : []).filter(item => {
      const itemPath = String(item?.path || item?.src || '').replace(/\\/g, '/');
      // Old Web imports sometimes linked the same HTML file as a generic
      // attachment.  The dedicated HTML panel is its single presentation.
      return !snapshotPath || itemPath !== snapshotPath;
    });
    let attachments = visibleAttachments(data);
    const columns = options.columnsPanel;
    const columnsId = '__columns__';
    const layoutIdPrefix = '__layout__:';
    const readLayoutState = () => columns && typeof window.GBEntityLayout?.getState === 'function'
      ? window.GBEntityLayout.getState(options.parentDb || _normalizePath(entryPath).replace(/\/[^/]*$/, ''))
      : null;
    const layoutState = readLayoutState();
    const layoutsById = new Map((layoutState?.layouts || []).map(layout => [String(layout.id), layout]));
    let topicLayouts = (layoutState?.tabOrder || [])
      .filter(id => id !== window.GBEntityLayout?.COLUMNS_TAB_ID && layoutsById.has(String(id)))
      .map(id => layoutsById.get(String(id)));
    const htmlPanel = options.htmlPanel;
    const htmlId = '__html__';
    const inlineNote = options.inlineNotePanel;
    const inlineNoteId = '__inline_note__';
    const isTopicSlotId = id => id === columnsId || String(id || '').startsWith(layoutIdPrefix);
    function builtinTopicOrder(state) {
      const colsKey = window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns';
      const ordered = [];
      for (const rawId of (state?.tabOrder || [])) {
        if (rawId === colsKey) {
          if (columns && !ordered.includes(columnsId)) ordered.push(columnsId);
        } else if (layoutsById.has(String(rawId))) {
          const lid = layoutIdPrefix + String(rawId);
          if (!ordered.includes(lid)) ordered.push(lid);
        }
      }
      if (columns && !ordered.includes(columnsId)) ordered.unshift(columnsId);
      topicLayouts.forEach(layout => {
        const lid = layoutIdPrefix + layout.id;
        if (!ordered.includes(lid)) ordered.push(lid);
      });
      return ordered;
    }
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
    const pendingLoads = new Map();
    let selectedId = '';
    let selectionSequence = 0;
    let switching = Promise.resolve(true);
    let disposed = false;
    const flushEditors = async (navigation = false) => {
      // Loading panes are inert, so navigation need only save ready editors.
      // Explicit save, refresh and dispose still wait for every pending read.
      if (!navigation) while (pendingLoads.size) await Promise.all([...pendingLoads.values()].map(slot => slot.promise));
      if (inlineNote && await options.saveInlineNote?.() === false) return false;
      for (const [id, editor] of editors) {
        if (navigation && pendingLoads.has(id)) continue;
        if (await editor.flush?.() === false) return false;
      }
      return true;
    };
    section._linkedFiles = {
      flush: async () => { await switching; return disposed || flushEditors(); },
      refresh: async (nextData, nextOptions = {}) => {
        const previousScroll = list.scrollLeft;
        const update = switching.catch(() => false).then(async () => {
          if (disposed || !await flushEditors()) return false;
          const nextSnapshotPath = String(nextOptions.htmlSnapshotPath || '').replace(/\\/g, '/');
          // A different HTML source needs the ordinary explicit source-change
          // path; metadata changes keep the mounted document and editors.
          if (nextSnapshotPath !== snapshotPath) return false;
          const nextAttachments = visibleAttachments(nextData);
          const sameSource = (a, b) => a && b && ['path', 'kind', 'mode', 'file_id'].every(key => a[key] === b[key]);
          for (const [attachmentId, editor] of editors) {
            if (sameSource(attachments.find(item => item.id === attachmentId), nextAttachments.find(item => item.id === attachmentId))) continue;
            if (await editor.dispose?.() === false) return false;
            editors.delete(attachmentId);
            Array.from(content.children).find(pane => pane.dataset.attachmentId === attachmentId)?.remove();
          }
          if (disposed) return false;
          section._closeAttachmentMenu?.(); section._closeAddMenu?.();
          data = nextData; attachments = nextAttachments;
          const currentLayouts = readLayoutState();
          layoutsById.clear();
          (currentLayouts?.layouts || []).forEach(layout => layoutsById.set(String(layout.id), layout));
          topicLayouts = (currentLayouts?.tabOrder || [])
            .filter(id => id !== window.GBEntityLayout?.COLUMNS_TAB_ID && layoutsById.has(String(id)))
            .map(id => layoutsById.get(String(id)));
          const scrollLeft = list.scrollLeft;
          const focusedId = list.contains(document.activeElement) ? document.activeElement?.dataset.attachmentId : null;
          const defaultOrder = [
            ...builtinTopicOrder(currentLayouts),
            ...(htmlPanel ? [htmlId] : []), ...(inlineNote ? [inlineNoteId] : []), ...attachments.map(item => item.id),
          ];
          const remaining = new Set(defaultOrder);
          tabRows().forEach(row => {
            const id = row.dataset.attachmentId;
            if (remaining.has(id)) return;
            row.remove(); tabItems.delete(id); tabDescriptors.delete(id);
          });
          appendBuiltinTabs(); appendAttachmentTabs(); applyTabPrefs(defaultOrder);
          section.classList.toggle('is-empty', attachments.length === 0 && !columns && !inlineNote);
          if (!header.contains(list) && (attachments.length || columns || inlineNote || htmlPanel)) header.prepend(list);
          list.scrollLeft = scrollLeft;
          if (focusedId) Array.from(list.querySelectorAll('[role=tab]')).find(tab => tab.dataset.attachmentId === focusedId)?.focus({ preventScroll: true });
          return true;
        });
        switching = update;
        if (!await update) return false;
        const requestedId = typeof nextOptions.selectedId === 'string' ? nextOptions.selectedId : selectedId;
        const nextItem = tabItems.get(requestedId) || tabItems.get(visibleTabRows()[0]?.dataset.attachmentId);
        if (!nextItem) { selectedId = ''; updateSelection(); return true; }
        const selected = await selectAttachment(nextItem, {
          activate: typeof nextOptions.activate === 'boolean' ? nextOptions.activate : typeof nextOptions.selectedId === 'string',
        });
        if (typeof nextOptions.selectedId !== 'string') list.scrollLeft = previousScroll;
        return selected;
      },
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
      let selectedTab = null;
      list.querySelectorAll('[role=tab]').forEach(tab => {
        const selected = tab.dataset.attachmentId === selectedId;
        tab.closest('.gb-tab')?.classList.toggle('active', selected);
        tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
        if (selected) selectedTab = tab;
      });
      const paneId = selectedId.startsWith(layoutIdPrefix) ? columnsId : selectedId;
      Array.from(content.children).forEach(pane => { pane.hidden = pane.dataset.attachmentId !== paneId; });
      // Scroll can force layout. Hide the previous (potentially large) editor
      // first so it is not laid out again immediately before being hidden.
      selectedTab?.closest('.gb-tab')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    function selectAttachment(item, selectionOptions = {}) {
      const requestSequence = ++selectionSequence;
      const previousSelection = switching;
      let releaseSelection;
      const committedSelection = new Promise(resolve => { releaseSelection = resolve; });
      let operation, ownedLoad = null;
      const activate = id => {
        if (!disposed && requestSequence === selectionSequence && selectedId === id && selectionOptions.activate !== false)
          editors.get(id)?.activate?.();
      };
      const restoreSelection = id => {
        if (disposed || requestSequence !== selectionSequence || selectedId !== item.id) return;
        selectedId = id; updateSelection();
        const pending = pendingLoads.get(id);
        if (pending && pending !== ownedLoad) pending.promise.then(ok => { if (ok) activate(id); });
        else activate(id);
      };
      operation = previousSelection.catch(() => false).then(async () => {
        if (disposed) return false;
        // A queued click may follow a metadata refresh or a detach.
        const currentItem = tabItems.get(item.id);
        if (!currentItem) return false;
        item = currentItem;
        let selectionNotified = false;
        const notifySelected = () => {
          if (selectionNotified) return;
          selectionNotified = true;
          selectionOptions.onSelected?.();
          releaseSelection(true);
        };
        const builtin = item.id === columnsId || item.id === inlineNoteId || item.id === htmlId || item.topicLayoutId;
        if (selectedId === item.id && !pendingLoads.has(item.id) && (builtin || editors.has(item.id) && !editors.get(item.id).failed)) {
          updateSelection();
          notifySelected();
          if (selectionOptions.activate !== false) editors.get(item.id)?.activate?.();
          return true;
        }
        if (!await flushEditors(true)) return false;
        if (disposed) return false;
        if (item.id === columnsId || item.id === inlineNoteId || item.id === htmlId || item.topicLayoutId) {
          editors.get(selectedId)?.deactivate?.();
          if ((item.id === columnsId || item.topicLayoutId)
            && await options.selectTopicLayout?.(item.topicLayoutId || window.GBEntityLayout?.COLUMNS_TAB_ID, { initial: selectionOptions.initial === true }) === false) {
            return false;
          }
          selectedId = item.id; updateSelection();
          notifySelected();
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
        const pending = pendingLoads.get(item.id);
        if (pending) {
          const previousId = selectedId === item.id ? pending.previousId : selectedId;
          editors.get(selectedId)?.deactivate?.();
          selectedId = item.id; updateSelection(); notifySelected();
          const ok = await pending.promise;
          if (!ok) { restoreSelection(previousId); return false; }
          activate(item.id);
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
          const previousId = selectedId;
          const pane = document.createElement('div');
          pane.className = 'meldex-entity-linked-pane';
          pane.setAttribute('role', 'tabpanel');
          pane.setAttribute('aria-label', item.name || item.path);
          pane.dataset.attachmentId = item.id;
          pane.id = 'linked-pane-' + section.dataset.instanceId + '-' + item.id;
          content.appendChild(pane);
          selectedId = item.id;
          updateSelection();
          pane.textContent = '読み込み中…';
          pane.setAttribute('aria-busy', 'true');
          pane.inert = true;
          ownedLoad = { promise: operation, previousId };
          pendingLoads.set(item.id, ownedLoad);
          notifySelected();
          // Paint the committed selection before mounting a board or other
          // editor that can do substantial synchronous initialization.
          await new Promise(resolve => {
            let firstFrame = null, secondFrame = null, finished = false;
            const finish = () => {
              if (finished) return;
              finished = true;
              clearTimeout(timer);
              if (typeof cancelAnimationFrame === 'function') {
                if (firstFrame !== null) cancelAnimationFrame(firstFrame);
                if (secondFrame !== null) cancelAnimationFrame(secondFrame);
              }
              resolve();
            };
            // Hidden windows can suspend animation frames. Save and close
            // must still be able to flush the selected editor.
            // A busy visible window can miss several frames. Give it a chance
            // to paint before heavy mounting; hidden windows need no paint.
            const timer = setTimeout(finish, document.visibilityState === 'hidden' ? 50 : 200);
            if (typeof requestAnimationFrame === 'function') {
              firstFrame = requestAnimationFrame(() => {
                if (!finished) secondFrame = requestAnimationFrame(finish);
              });
            }
          });
          if (disposed) { pane.remove(); return false; }
          let editor;
          try {
            pane.textContent = '';
            editor = window.MeldexTopicLinkedEditor.mount(pane, item, entryPath, options);
            editors.set(item.id, editor);
            if (selectedId !== item.id) editor.deactivate?.();
            await editor.ready;
            pane.removeAttribute('aria-busy');
            pane.inert = false;
          } catch (error) {
            try { await editor?.dispose?.(); } catch (_) {}
            editors.delete(item.id); pane.remove(); restoreSelection(previousId);
            throw error;
          }
        }
        if (disposed || requestSequence !== selectionSequence) return !disposed;
        if (selectedId !== item.id) {
          selectedId = item.id;
          updateSelection();
        }
        notifySelected();
        if (selectionOptions.activate !== false) editors.get(selectedId)?.activate?.();
        return true;
      }).catch(error => {
        if (typeof showStatus === 'function') showStatus('リンク先を開けませんでした: ' + (error.message || error), true);
        return false;
      }).finally(() => {
        if (ownedLoad && pendingLoads.get(item.id) === ownedLoad) pendingLoads.delete(item.id);
        releaseSelection(true);
      });
      switching = committedSelection;
      return operation;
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
    const tabDescriptors = new Map();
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
    function applyTabPrefs(defaultOrder) {
      const prefs = readTabPrefs();
      const rows = tabRows();
      if (prefs.order.length || defaultOrder?.length || topicLayouts.length) {
        const rank = new Map(prefs.order.map((id, index) => [id, index]));
        const baseRank = new Map((defaultOrder || rows.map(row => row.dataset.attachmentId)).map((id, index) => [id, index]));
        let ordered = rows.map((row, index) => ({ row, index: baseRank.get(row.dataset.attachmentId) ?? index, rank: rank.has(row.dataset.attachmentId) ? rank.get(row.dataset.attachmentId) : Infinity }))
          .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
          .map(item => item.row);
        if (topicLayouts.length > 0) {
          const byId = new Map(ordered.map(row => [row.dataset.attachmentId, row]));
          const topicRows = builtinTopicOrder(readLayoutState()).map(id => byId.get(id)).filter(Boolean);
          let cursor = 0;
          ordered = ordered.map(row => (isTopicSlotId(row.dataset.attachmentId) && cursor < topicRows.length ? topicRows[cursor++] : row));
        }
        ordered.forEach((row, index) => {
          const current = tabRows()[index];
          if (current !== row) list.insertBefore(row, current || null);
        });
      }
      const hidden = new Set(prefs.hidden);
      rows.forEach(row => { row.hidden = hidden.has(row.dataset.attachmentId); });
      if (rows.length && !visibleTabRows().length) rows.forEach(row => { row.hidden = false; });
    }
    function selectTabById(id, selectionOptions) {
      const item = tabItems.get(id);
      return item ? selectAttachment(item, selectionOptions) : Promise.resolve(false);
    }
    let tabChangeTail = Promise.resolve();
    function changeTabs(action) {
      const pending = tabChangeTail.catch(() => false).then(action);
      tabChangeTail = pending;
      return pending;
    }
    function closeTabs(ids, preferredId) {
      return changeTabs(async () => {
        const closing = new Set(ids);
        const rows = visibleTabRows();
        const remaining = rows.filter(row => !closing.has(row.dataset.attachmentId));
        if (!closing.size || !remaining.length) return;
        let hidden = false;
        const hide = () => {
          rows.forEach(row => { if (closing.has(row.dataset.attachmentId)) row.hidden = true; });
          hidden = true;
        };
        const restore = () => {
          if (hidden) rows.forEach(row => { if (closing.has(row.dataset.attachmentId)) row.hidden = false; });
        };
        const selectedIndex = rows.findIndex(row => row.dataset.attachmentId === selectedId);
        if (closing.has(selectedId)) {
          const fallback = (preferredId && remaining.some(row => row.dataset.attachmentId === preferredId) ? preferredId : '')
            || rows.slice(selectedIndex + 1).find(row => !closing.has(row.dataset.attachmentId))?.dataset.attachmentId
            || rows.slice(0, Math.max(0, selectedIndex)).reverse().find(row => !closing.has(row.dataset.attachmentId))?.dataset.attachmentId
            || remaining[0].dataset.attachmentId;
          try {
            if (await selectTabById(fallback, { onSelected: hide }) === false) { restore(); return false; }
          } catch (error) { restore(); throw error; }
        }
        hide();
        saveTabPrefs();
        return true;
      });
    }
    function reopenClosedTabs() {
      return changeTabs(() => {
        tabRows().forEach(row => { row.hidden = false; });
        saveTabPrefs();
      });
    }
    function moveTab(id, direction) {
      return changeTabs(() => {
        const rows = visibleTabRows();
        const index = rows.findIndex(row => row.dataset.attachmentId === id);
        const neighbor = rows[index + direction];
        if (index < 0 || !neighbor) return false;
        list.insertBefore(rows[index], direction < 0 ? neighbor : neighbor.nextSibling);
        saveTabPrefs();
        return true;
      });
    }

    const historyScope = (typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope) || '';
    const entryRef = { entry_id: String(data.entry_id || data._id || data.id || ''), entry_path: entryPath };
    // 添付の追加・解除はトピックの範囲へ積むので、直後の Ctrl+Z・Ctrl+Y がそれに効くよう範囲もそこへ合わせる。
    // 合わせないと、外した添付ノートの範囲（もう表示していない）や、取り消しで戻して開いた添付ノートの範囲が
    // 残り、取り消し・やり直しが効かなかった。
    const keepTopicHistoryScope = () => {
      if (typeof historySetScope === 'function' && typeof _historyActiveScope !== 'undefined' && _historyActiveScope !== historyScope)
        historySetScope(historyScope);
    };
    const reserveAttachment = (label = '添付ファイルの追加') => {
      if (typeof historyReserve !== 'function') return null;
      keepTopicHistoryScope();
      return historyReserve(label, historyScope, entryPath, { preserveRedoOnCancel: true });
    };
    const committedAppend = (current, result) => result?.attachment && result.revision === current?.revision + 1
      ? { ...current, entry_attachments: [...(current.entry_attachments || []), result.attachment], revision: result.revision } : undefined;
    const committedRemoval = (current, result, attachmentId) => {
      const remaining = (current?.entry_attachments || []).filter(item => item.id !== attachmentId);
      return result?.detached_id === attachmentId && result.revision === current?.revision + 1
        && result.remaining_count === remaining.length
        ? { ...current, entry_attachments: remaining, revision: result.revision } : undefined;
    };
    async function appendWithRevision(send, initial) {
      let current = initial || options.getCurrentEntity?.() || data;
      const readCurrent = () => apiFetch('/entity?path=' + encodeURIComponent(entryPath), { cache: 'no-store', skipBrowseCache: true });
      if (current?.path !== entryPath || !Number.isInteger(current?.revision)) current = await readCurrent();
      if (entryRef.entry_id && String(current.entry_id || current._id || current.id || '') !== entryRef.entry_id)
        throw new Error('回答の識別子が変わっています');
      let result;
      try { result = await send(current); }
      catch (error) {
        if (Number(error.status || error.httpStatus) !== 409 || !/他の端末で更新/.test(error.message || '') || /保持|復元.*失敗/.test(error.message || '') || error.preserve_asset || error.orphanPath) throw error;
        current = await readCurrent();
        if (String(current.entry_id || current._id || current.id || '') !== entryRef.entry_id) throw new Error('回答の識別子が変わっています');
        result = await send(current);
      }
      return { current, result };
    }
    function fillAttachmentHistory(reservation, created, history = {}) {
      if (!created.length) { reservation?.cancel(); return; }
      let items = created.map(item => JSON.parse(JSON.stringify(item))), positions = { ...(history.positions || {}) };
      const restoreFirst = history.restoreFirst === true;
      const apply = async restore => {
        const path = window.GbDbEntryIdentity?.resolvePath(entryRef, entryPath, options.parentDb) || entryPath;
        await window.MeldexEntityDetail?.refreshAttachmentsHistory(path, historyScope, null, true);
        const current = await apiFetch('/entity?path=' + encodeURIComponent(path), { cache: 'no-store', skipBrowseCache: true });
        if (String(current.entry_id || current._id || current.id || '') !== entryRef.entry_id) throw new Error('回答の識別子が変わっています');
        const result = await apiPost('/sheet-entry/attachment-history', {
          entry_path: path, expected_entry_id: entryRef.entry_id, expected_revision: current.revision,
          ...(restore ? { restore: items, positions } : { remove_ids: items.map(item => item.id) }),
        });
        if (!result?.ok) throw new Error('添付の履歴を保存できませんでした');
        if (!restore && result.removed?.length) { items = result.removed; positions = result.positions || {}; }
        await window.MeldexEntityDetail?.refreshAttachmentsHistory(path, historyScope, restore ? items.at(-1)?.id : undefined);
        keepTopicHistoryScope();
      };
      reservation?.fill(() => apply(restoreFirst), () => apply(!restoreFirst));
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
          const url = '/?open=' + encodeURIComponent(type) + '&path=' + encodeURIComponent(await currentAttachmentPath(item)) + '&label=' + encodeURIComponent(item.name || '');
          if (typeof _open_app_window_js === 'function') return _open_app_window_js(url);
          window.open(url, '_blank');
        });
        add('フォルダツリーで表示', 'folderTree', async () => globalThis.revealPathInFolderTree?.(await currentAttachmentPath(item)));
        separator();
      }
      const rows = visibleTabRows();
      const ids = rows.map(row => row.dataset.attachmentId);
      const index = ids.indexOf(desc.id);
      add('左へ移動', 'chevronLeft', () => moveTab(desc.id, -1), index <= 0);
      add('右へ移動', 'chevronRight', () => moveTab(desc.id, 1), index < 0 || index >= ids.length - 1);
      separator();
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
          const target = Object.fromEntries(['id', 'path', 'kind', 'mode', 'file_id'].map(key => [key, item[key]]));
          const name = item.name || item.path;
          const question = deleteFile ? `ファイル「${name}」を削除してトピックから外しますか？ この削除はUndoでは元に戻せません。` : `「${name}」をトピックから外しますか？ ファイルは残ります。`;
          // ファイルを残して外すだけの時は確認を出さない（Ctrl+Z・やり直し・共通の履歴で戻せる。app/AGENTS.md、
          // 2026-11-21 予期しないダイアログの検査）。ファイルも消す時は元に戻せないので確認する。
          const mutate = async () => {
            if (options.beforeMutation && !await options.beforeMutation()) return;
            let reservation = deleteFile ? null : reserveAttachment('添付ファイルの解除');
            try {
              const { current, result } = await appendWithRevision(current => {
              const currentTarget = (current.entry_attachments || []).find(candidate => candidate.id === target.id);
              if (!currentTarget)
                  throw new Error('解除する添付の保存前情報がありません');
              if (!['path', 'kind', 'mode', 'file_id'].every(key => currentTarget[key] === target[key]))
                throw new Error('添付が変更されています。再読込して確認してください');
                return apiPost('/sheet-entry/detach', {
                entry_path: entryPath, attachment_id: target.id, delete_file: deleteFile, expected_revision: current.revision,
                ...(entryRef.entry_id ? { expected_entry_id: entryRef.entry_id } : {}),
                });
              });
              if (!result?.ok) throw new Error('添付の解除を保存できませんでした');
              if (!deleteFile) {
              const removed = (current.entry_attachments || []).find(candidate => candidate.id === target.id);
                if (!removed) throw new Error('解除した添付の保存前情報がありません');
                fillAttachmentHistory(reservation, [removed], { restoreFirst: true,
                positions: { [target.id]: current.entry_attachments.findIndex(candidate => candidate.id === target.id) } });
              }
              reservation = null;
              if (result.delete_warning) globalThis.showStatus?.('リンクは外れましたが、' +
                (typeof result.delete_warning === 'string' ? result.delete_warning : JSON.stringify(result.delete_warning)), true);
              else globalThis.showStatus?.(deleteFile ? 'リンク先ファイルを削除しました' : 'トピックから外しました（ファイルは残ります）');
            await options.onReload?.(undefined, { committedEntity: committedRemoval(current, result, target.id) });
            } catch (error) { reservation?.cancel(); throw error; }
          };
          if (!deleteFile) return mutate();
          let pending = null;
          const begin = () => {
            if (!pending) pending = mutate().then(() => ({ ok: true }), error => ({ ok: false, error }));
          };
          const confirmed = typeof cfConfirm === 'function'
            ? await cfConfirm(question, { onAccept: begin }) : confirm(question);
          if (!confirmed) return;
          begin(); // Older confirmation hosts may ignore onAccept.
          const outcome = await pending;
          if (!outcome.ok) throw outcome.error;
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
        const placeAfter = target.classList.contains('gb-tab-drop-after');
        const fromAttr = draggingTabRow.dataset.attachmentId;
        const toAttr = target.dataset.attachmentId;
        list.insertBefore(draggingTabRow, placeAfter ? target.nextSibling : target);
        saveTabPrefs();
        if (!options.readOnly && typeof options.topicLayoutContext === 'function'
            && isTopicSlotId(fromAttr) && isTopicSlotId(toAttr) && window.GBEntityLayout?.reorderTabs) {
          const colsKey = window.GBEntityLayout?.COLUMNS_TAB_ID || 'columns';
          const toLayoutKey = id => (id === columnsId ? colsKey : String(id).slice(layoutIdPrefix.length));
          const ctx = options.topicLayoutContext() || {};
          if (ctx.grid && ctx.dbPath) {
            window.GBEntityLayout.reorderTabs(ctx.grid, ctx.dbPath, toLayoutKey(fromAttr), toLayoutKey(toAttr), placeAfter, ctx.rerender);
          }
        }
      }
      clearTabDropMarks();
    });

    // タブ1つ分（アイコン＋名前＋ホバー時の「…」）。構造とクラスはメインパネルのタブに揃える。
    function appendTabRow(desc) {
      const existing = tabDescriptors.get(desc.id);
      if (existing) {
        const { row, descriptor } = existing;
        const oldIcon = getAttachmentIcon(descriptor.iconSource.kind, descriptor.iconSource.name);
        const newIcon = getAttachmentIcon(desc.iconSource.kind, desc.iconSource.name);
        Object.assign(descriptor, desc);
        tabItems.set(desc.id, desc.selectable);
        const tab = row.querySelector('[role=tab]'), label = tab.querySelector('.gb-tab-label'), more = row.querySelector('.gb-tab-more');
        if (label.textContent !== desc.label) label.textContent = desc.label;
        if (row.dataset.tabTitle !== desc.label) row.dataset.tabTitle = desc.label;
        if (tab.dataset.tabTitle !== desc.label) tab.dataset.tabTitle = desc.label;
        if (tab.title !== (desc.title || '')) tab.title = desc.title || '';
        if (tab.getAttribute('aria-controls') !== desc.controls) tab.setAttribute('aria-controls', desc.controls);
        if (more.getAttribute('aria-label') !== desc.label + 'のタブ操作') more.setAttribute('aria-label', desc.label + 'のタブ操作');
        if (oldIcon !== newIcon) row.querySelector('.gb-tab-icon').innerHTML = _icon(newIcon, 14);
        if (desc.attachment) {
          syncReferenceMark(row.querySelector('.gb-tab-icon'), desc.attachment, 'meldex-link-mark meldex-entity-attachment-mark');
          const accessible = attachmentAccessibleName(desc.attachment, desc.label);
          if (tab.getAttribute('aria-label') !== accessible) tab.setAttribute('aria-label', accessible);
          row.dataset.attachmentReference = referenceMarkFor(desc.attachment) ? '1' : '0';
        }
        const pane = Array.from(content.children).find(item => item.dataset.attachmentId === desc.id);
        if (desc.attachment && pane && pane.getAttribute('aria-label') !== desc.label) pane.setAttribute('aria-label', desc.label);
        return row;
      }
      const row = document.createElement('div'); row.className = 'gb-tab meldex-entity-attachment-item';
      row.dataset.attachmentId = desc.id;
      row.dataset.tabTitle = desc.label;
      const item = desc.iconSource;
      const iconBox = document.createElement('span');
      iconBox.className = 'gb-tab-icon meldex-entity-attachment-icon';
      iconBox.innerHTML = _icon(getAttachmentIcon(item.kind, item.name), 14);
      if (desc.attachment) syncReferenceMark(iconBox, desc.attachment, 'meldex-link-mark meldex-entity-attachment-mark');
      const tab = document.createElement('button'); tab.type = 'button';
      tab.className = 'meldex-entity-attachment-name'; tab.setAttribute('role', 'tab');
      const label = document.createElement('span'); label.className = 'gb-tab-label'; label.textContent = desc.label;
      tab.appendChild(label);
      tab.dataset.tabTitle = desc.label; tab.dataset.attachmentId = desc.id;
      tab.dataset.allowReadonly = '1'; tab.dataset.e2eId = desc.e2eId;
      if (desc.action) tab.dataset.action = desc.action;
      if (desc.title) tab.title = desc.title;
      if (desc.attachment) {
        tab.setAttribute('aria-label', attachmentAccessibleName(desc.attachment, desc.label));
        row.dataset.attachmentReference = referenceMarkFor(desc.attachment) ? '1' : '0';
      }
      tab.setAttribute('aria-controls', desc.controls); tab.setAttribute('aria-selected', 'false');
      tab.tabIndex = -1;
      tab.addEventListener('click', event => { event.stopPropagation(); selectAttachment(desc.selectable); });
      tab.addEventListener('dblclick', event => {
        const layoutId = tabDescriptors.get(desc.id)?.descriptor?.selectable?.topicLayoutId;
        if (!layoutId || options.readOnly || typeof options.topicLayoutContext !== 'function') return;
        event.preventDefault(); event.stopPropagation();
        const renameItem = window.GBEntityLayout?.topicLayoutTabMenuItems?.(more, { ...options.topicLayoutContext(), layoutId })
          ?.find(entry => entry.key === 'rename');
        renameItem?.run?.();
      });
      tab.addEventListener('keydown', event => navigateTab(event, tab));
      row.addEventListener('click', event => { if (!event.target.closest('button')) selectAttachment(desc.selectable); });
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'gb-tab-more meldex-entity-attachment-more';
      more.draggable = false;
      more.dataset.allowReadonly = '1'; more.dataset.e2eId = `entity-attachment-menu-${desc.id}`;
      more.setAttribute('aria-label', desc.label + 'のタブ操作');
      more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', 'false');
      more.innerHTML = _icon('list', 14);
      more.addEventListener('pointerdown', event => event.stopPropagation());
      more.addEventListener('click', event => showTabMenu(event, desc, more));
      tab._meldexOpenTabMenu = anchor => showTabMenu(null, desc, anchor || more);
      row.addEventListener('contextmenu', event => showTabMenu(event, desc, more));
      row.append(iconBox, tab, more);
      wireTabDrag(row);
      tabItems.set(desc.id, desc.selectable);
      tabDescriptors.set(desc.id, { row, descriptor: desc });
      list.appendChild(row);
      return row;
    }

    function appendBuiltinTabs() {
      for (const slotId of builtinTopicOrder(readLayoutState())) {
        if (slotId === columnsId) {
          if (columns) appendTabRow({
            id: columnsId, label: '列一覧', selectable: { id: columnsId }, iconSource: { kind: 'sheet', name: '' },
            e2eId: 'entity-topic-columns-tab', controls: columns.id,
          });
        } else {
          const layout = layoutsById.get(slotId.slice(layoutIdPrefix.length));
          if (layout) appendTabRow({
            id: slotId, label: layout.name || 'レイアウト', selectable: { id: slotId, topicLayoutId: layout.id },
            iconSource: { kind: 'sheet', name: '' }, e2eId: 'entity-topic-layout-tab', controls: columns.id,
          });
        }
      }
      if (htmlPanel) appendTabRow({
        id: htmlId, label: 'HTML', selectable: { id: htmlId }, iconSource: { kind: 'file', name: 'page.html' },
        e2eId: 'entity-topic-html-tab', controls: htmlPanel.id,
      });
      if (inlineNote) appendTabRow({
        id: inlineNoteId, label: 'ノート', selectable: { id: inlineNoteId }, iconSource: { kind: 'note', name: '' },
        e2eId: 'entity-topic-inline-note-tab', controls: inlineNote.id,
      });
    }
    appendBuiltinTabs();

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
        const reservation = reserveAttachment(), created = [];
        let count = 0;
        let selectedId;
        let committedEntity;
        for (const file of files) {
          try {
            const formData = new FormData();
            formData.append('entry_path', entryPath);
            formData.append('file', file);
            formData.append('mode', 'move');
            const { current, result } = await appendWithRevision(current => {
              formData.set('expected_revision', String(current.revision));
              return apiPostForm('/sheet-entry/upload-intake', formData);
            }, committedEntity);
            if (!result?.ok) throw new Error('ファイルの保存を確認できませんでした');
            count += 1;
            selectedId = result.attachment?.id;
            if (result.attachment) created.push(result.attachment);
            committedEntity = committedAppend(current, result);
          } catch (err) {
            if (typeof showStatus === 'function') showStatus('リンクの追加に失敗しました: ' + (err.message || err), true);
          }
        }
        fillAttachmentHistory(reservation, created);
        if (count && typeof showStatus === 'function') showStatus(`${count}件のファイルをリンクしました`);
        if (count && typeof options.onReload === 'function') await options.onReload(selectedId, count === files.length ? { committedEntity } : {});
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
        const reservation = reserveAttachment();
        try {
          if (options.beforeMutation && !await options.beforeMutation()) throw new Error('未保存の編集を保存できませんでした');
          // Append against the saved CAS base. Only a stale append needs another
          // read; the server retains the current body, values and other links.
          const { current, result: res } = await appendWithRevision(current => apiPost('/sheet-entry/create-file', {
            entry_path: entryPath,
            type: type,
            label: label.trim() || defaultLabel,
            expected_revision: current?.revision != null ? current.revision : undefined,
          // 索引のwriter待ち・共有ミラー確定まで待つ。既定15秒で中断すると、
          // サーバーだけ作成が完了して利用者が重複作成してしまう。
          }, { timeoutMs: 120000 }));
          if (res?.ok) {
            if (type === 'scriptnote' && !historyScope) {
              reservation?.cancel();
              await _registerCreatedScenarioHistory(entryPath, res, options);
            } else fillAttachmentHistory(reservation, res.attachment ? [res.attachment] : []);
            if (typeof showStatus === 'function') showStatus(`「${label}」を作成してリンクしました`);
            if (typeof options.onReload === 'function') await options.onReload(res.attachment?.id, { committedEntity: committedAppend(current, res) });
          } else throw new Error('ファイルの保存を確認できませんでした');
        } catch (err) {
          reservation?.cancel();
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

    function appendAttachmentTabs() {
      attachments.forEach((item) => {
        const name = item.name || item.path.split('/').pop();
        appendTabRow({
          id: item.id, label: name, selectable: item, attachment: item, iconSource: item,
          e2eId: `entity-attachment-select-${item.id}`, action: 'select-attachment', title: item.path || '',
          controls: 'linked-pane-' + section.dataset.instanceId + '-' + item.id,
        });
      });
    }
    appendAttachmentTabs();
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

  // シートの設定（定義ファイル）から、添付の置き場のフォルダ名と「シートかどうか」を読む（デスクトップ版と同じ決め方）。
  // 設定はめったに変わらないので、同じシートへの連続した取り込みで読み直さないよう短い時間だけ覚える。
  const _cloudSheetSettingsMemo = new Map();
  const CLOUD_SHEET_SETTINGS_MEMO_MS = 10000;

  function _cloudDefaultAttachmentFolder() {
    return global.MeldexSheetAttachments?.ATTACHMENT_FOLDER_NAME || '添付ファイル';
  }

  function _cloudKnownAttachmentFolder(sheetPath) {
    return _cloudSheetSettingsMemo.get(_normalizePath(sheetPath))?.folder || _cloudDefaultAttachmentFolder();
  }

  async function _cloudSheetSettings(provider, sheetPath) {
    const key = _normalizePath(sheetPath);
    const memo = _cloudSheetSettingsMemo.get(key);
    if (memo && Date.now() - memo.at < CLOUD_SHEET_SETTINGS_MEMO_MS) return memo;
    let schema = null;
    try {
      schema = JSON.parse(await provider.readText(`${key}/_meldex_sheet.json`));
    } catch (error) {
      const missing = global.MeldexCloudFrontmatterLite?.isNotFoundError?.(error) || error?.status === 404 || error?.httpStatus === 404
        || error?.name === 'NotFoundError' || error?.code === 'not_found';
      if (!missing && !(error instanceof SyntaxError)) throw error;
    }
    const isSheet = String(schema?.type || '') === 'settings-db';
    const named = isSheet ? global.MeldexSheetAttachments?.attachmentFolderNameFromFrontmatter?.(schema) : '';
    const settings = { at: Date.now(), isSheet, folder: named || _cloudDefaultAttachmentFolder() };
    // 「シートではない」は覚えない（直後にシートへ変えた時に、古い判定で断らないため）。
    if (isSheet) _cloudSheetSettingsMemo.set(key, settings);
    else _cloudSheetSettingsMemo.delete(key);
    return settings;
  }

  // シートへ取り込んで「行（トピック）＋添付」を作る。Meldex内のファイルを落とした時と、端末のファイルを落とした時の共通部分。
  // place(attachmentDir) が添付を置いて、置いた先のパスを返す（参照だけの時は元のパス）。
  async function _cloudIntakeIntoSheet(provider, { sheetPath, entryName, mode, metadataCols, place }) {
    const sheet = _normalizePath(sheetPath);
    const settings = await _cloudSheetSettings(provider, sheet);
    // 定義ファイルの無いフォルダ（旧形式のシートノートだけのフォルダを含む）へは取り込まない（デスクトップ版と同じ）。
    if (!settings.isSheet) throw _httpError(400, '添付先はシートではありません');
    const safeBase = String(entryName || '').replace(/[\\/\x00-\x1f]/g, '_').trim() || '無題';
    // 同じ名前のトピックがある時は上書きせず、「名前 (2)」のように別の名前で作る（デスクトップ版と同じ）。
    let candidate = safeBase;
    for (let index = 2; await provider.statPath(`${sheet}/${candidate}.md`).catch(() => null); index += 1) {
      candidate = `${safeBase} (${index})`;
    }
    const entryFile = `${sheet}/${candidate}.md`;
    const entryId = 'ent_' + (global.crypto?.randomUUID ? global.crypto.randomUUID().replace(/-/g, '') : String(Date.now()));
    const attachmentDir = `${sheet}/${settings.folder}/${entryId}`;
    const targetPath = await place(attachmentDir);
    const stat = await provider.statPath(targetPath).catch(() => null);
    const attId = 'att_' + (global.crypto?.randomUUID ? global.crypto.randomUUID().replace(/-/g, '') : String(Date.now()));
    const targetId = _cloudDropboxIdFor(provider, targetPath, stat);
    const attachmentItem = {
      id: attId,
      path: targetPath,
      name: targetPath.split('/').pop(),
      kind: getAttachmentIcon(null, targetPath),
      mode,
      created_at: new Date().toISOString(),
      size: stat?.size,
      ...(targetId ? { [ATTACHMENT_DROPBOX_ID_FIELD]: targetId } : {}),
    };
    const entryFm = { type: 'settings-entry', id: entryId, meldex_revision: 1, entry_attachments: [attachmentItem], properties: {} };
    if (metadataCols && typeof metadataCols === 'object') {
      for (const [semantic, def] of Object.entries(metadataCols)) {
        const prop = def?.property;
        if (!prop) continue;
        const val = semantic === 'name' ? attachmentItem.name : (semantic === 'kind' ? attachmentItem.kind : (semantic === 'size' ? attachmentItem.size : null));
        if (val != null) entryFm.properties[prop] = [{ value: val, status: '採用', created: new Date().toISOString() }];
      }
    }
    try {
      await provider.writeText(entryFile, global.MeldexCloudFrontmatterLite.frontmatterText(entryFm, ''));
    } catch (error) {
      // 行を作れなかった時に、置いたばかりの添付だけが残らないようにする（移動で取り込んだ元のファイルは消さない）。
      if (mode === 'copy' && targetPath.startsWith(attachmentDir + '/')) await provider.deletePath(targetPath).catch(() => null);
      throw error;
    }
    return { ok: true, entry_path: entryFile, entry_name: candidate, attachment: attachmentItem };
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
    // 添付の置き場は、以前の `_attachments` と、シートの設定の添付フォルダ（既定「添付ファイル」）のどちらも認める。
    const folderIndex = sheetSegments.length;
    const folderNames = new Set(['_attachments', _cloudKnownAttachmentFolder(sheetSegments.join('/'))]);
    for (let i = 0; i < allowedSegments.length; i++) {
      if (i === folderIndex ? !folderNames.has(rawSegments[i]) : rawSegments[i] !== allowedSegments[i]) {
        return null;
      }
    }

    return rawSegments.join('/');
  }

  // M-026: Cloud版で作った添付に書く番号。一覧・照会・保存の応答で覚えた番号だけを使う（追加の通信なし）。
  function _cloudDropboxIdFor(provider, path, stat) {
    const ids = global.MeldexReferenceIds;
    if (!ids?.isDropboxId) return '';
    if (ids.isDropboxId(stat?.meta?.id)) return stat.meta.id;
    return ids.knownIdForPath?.(provider, path) || '';
  }

  // M-026: 書き込みの時だけ、既存の添付の参照を今の場所へ合わせる（デスクトップ版の
  // refresh_attachment_references と同じ規則）。番号のある添付は覚えた番号の場所へパスを直し、
  // 番号の無い添付は覚えた番号を足す。通信しない。他の添付と重なる場所へは直さない。
  function _refreshCloudAttachmentReferences(provider, attachments) {
    const ids = global.MeldexReferenceIds;
    const list = Array.isArray(attachments) ? attachments : [];
    if (!ids?.isDropboxId || !provider) return list;
    const keyOf = (mode, path) => String(mode || '') + '\n' + String(path || '').toLowerCase();
    const taken = new Set(list.map(item => keyOf(item?.mode, item?.path)));
    return list.map(item => {
      if (!item || typeof item !== 'object') return item;
      const path = String(item.path || '');
      const id = item[ATTACHMENT_DROPBOX_ID_FIELD];
      if (ids.isDropboxId(id)) {
        const current = ids.knownPathForId?.(provider, id);
        if (!current || current.toLowerCase() === path.toLowerCase() || taken.has(keyOf(item.mode, current))) return item;
        taken.add(keyOf(item.mode, current));
        return { ...item, path: current };
      }
      if ((id == null || id === '') && path) {
        const found = ids.knownIdForPath?.(provider, path) || '';
        if (found) return { ...item, [ATTACHMENT_DROPBOX_ID_FIELD]: found };
      }
      return item;
    });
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
    const writeEntryDocument = async (path, frontmatter, textBody, expectedRevision, snapshot) => {
      if (await entryDocuments?.patch?.(provider, path, frontmatter, expectedRevision)) return;
      if (snapshot) return frontmatterLite.writeFrontmatter(provider, path, frontmatter, textBody, snapshot);
      await provider.writeText(path, frontmatterLite.frontmatterText(frontmatter, textBody));
    };

    if (pathname === '/sheet-entry/attachments' && normMethod === 'GET') {
      const entryPath = url.searchParams.get('entry_path') || url.searchParams.get('path');
      if (!entryPath) throw _httpError(400, 'entry_path は必須です');
      const { frontmatter } = await readEntryDocument(entryPath);
      const attachments = Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : [];
      const resolved = [];
      const ids = global.MeldexReferenceIds;
      for (const item of attachments) {
        // M-026: 番号を先に引く。覚えた番号は通信0回。書かれたパスに同じ番号のファイルがあれば照会しない。
        // 書かれたパスに無い・別のファイルに置き換わった時だけ、番号で1回照会する。見つからなければ書かれたパスで開く。
        // 開いただけでは保存しない（古いパスは次の添付の書き込みで直る）。
        const id = _attachmentDropboxId(item);
        let path = item.path;
        let via = 'path';
        let stat = null;
        const cached = id ? ids.knownPathForId?.(provider, id) : null;
        if (cached && cached !== item.path) {
          stat = await provider.statPath(cached).catch(() => null);
          if (stat) { path = cached; via = 'cache'; }
        }
        if (!stat) stat = await provider.statPath(item.path).catch(() => null);
        const statId = stat?.meta?.id;
        if (id && via === 'path' && (!stat || (ids.isDropboxId(statId) && statId !== id))) {
          const found = await ids.resolveReferencePath(provider, { id, path: item.path }, {}).catch(() => null);
          if ((found?.via === 'id' || found?.via === 'cache') && found.path) {
            path = found.path;
            via = found.via;
            stat = await provider.statPath(path).catch(() => null);
          }
        }
        resolved.push({
          ...item,
          client_path: path,
          resolved_via: via,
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

    if (pathname === '/sheet-entry/attachment-history' && normMethod === 'POST') {
      const payload = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
      const entryPath = payload.entry_path, remove = payload.remove_ids || [], restore = payload.restore || [], positions = payload.positions || {};
      if (!entryPath || !payload.expected_entry_id || payload.expected_revision == null
          || !Array.isArray(remove) || !Array.isArray(restore) || !!remove.length === !!restore.length
          || remove.length > 100 || restore.length > 100 || remove.some(id => typeof id !== 'string' || !id)) {
        throw _httpError(400, '添付の履歴が不正です');
      }
      return _withEntryLock(entryPath, async () => {
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, entryPath, { action: 'attachment-history' });
        const snapshot = await readEntryDocument(entryPath);
        const { frontmatter, body: textBody } = snapshot;
        if (String(frontmatter.type || '').trim().toLowerCase() !== 'settings-entry') throw _httpError(400, '回答ではありません');
        const revision = Number(frontmatter.meldex_revision || 0);
        if (String(frontmatter.id || '') !== payload.expected_entry_id || revision !== Number(payload.expected_revision)) {
          throw _httpError(409, 'この回答は他の端末で更新されています');
        }
        const current = Array.isArray(frontmatter.entry_attachments) ? frontmatter.entry_attachments : [];
        const removed = current.filter(item => remove.includes(item.id));
        const removedPositions = Object.fromEntries(current.map((item, index) => [item.id, index]).filter(([id]) => remove.includes(id)));
        const next = current.filter(item => !remove.includes(item.id));
        const parent = String(entryPath).replace(/\\/g, '/').split('/').slice(0, -1).join('/');
        const settings = await frontmatterLite.readFrontmatter(provider, parent + '/' + parent.split('/').pop() + '.md').catch(error => {
          if (frontmatterLite.isNotFoundError?.(error)) return { frontmatter: {} };
          throw error;
        });
        const folder = String(settings.frontmatter?.attachment_folder || '添付ファイル').replace(/\\/g, '/').split('/').pop();
        const owner = String(frontmatter.id).replace(/[^a-zA-Z0-9_-]/g, '_');
        const roots = ['_attachments', folder].map(name => parent + '/' + name + '/' + owner + '/');
        const seen = new Set();
        for (const item of restore) {
          if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)
              || !['link', 'move', 'copy'].includes(item.mode) || !item.name || !item.kind || !item.created_at) {
            throw _httpError(400, '添付の履歴が不正です');
          }
          seen.add(item.id);
          const existing = next.find(row => row.id === item.id);
          if (existing) {
            if (['kind', 'mode'].some(key => existing[key] !== item[key]) || !_sameAttachmentTarget(existing, item)) {
              throw _httpError(409, '添付の識別子が変わっています');
            }
            continue;
          }
          // M-026: 番号（dropbox_id）を先に引く（覚えた番号だけ・通信0回）。移動で書き換えを省いた添付は
          // 書かれたパスが古いので、番号で分かった今の場所で確かめて戻す（下の領域の確認も同じように通す）。
          const path = await _knownAttachmentPath(provider, item);
          if (/^[\/]|^[a-z]:/i.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')
              || !roots.some(root => path.startsWith(root) && path.length > root.length)) throw _httpError(400, '回答専用の添付領域外には復元できません');
          const stat = await provider.statPath(path);
          if (!stat) throw _httpError(404, '復元する添付が見つかりません');
          const directory = stat.kind === 'directory' || stat.type === 'dir' || stat.type === 'folder' || stat.isDirectory === true || stat['.tag'] === 'folder';
          const kind = directory ? 'sheet' : /\.mel-board$/i.test(path) ? 'board' : /\.(?:mel-scenario|mscn)$/i.test(path) ? 'scenario' : /\.(?:mel-form|mfrm)$/i.test(path) ? 'form'
            : /\.(png|jpe?g|gif|webp|bmp)$/i.test(path) ? 'image' : /\.pdf$/i.test(path) ? 'pdf' : /\.(mp4|webm|mov|mkv)$/i.test(path) ? 'video' : 'file';
          if (item.kind !== kind && !(/\.md$/i.test(path) && ['note', 'file'].includes(item.kind))) throw _httpError(400, '添付の種類が変わっています');
          if (item.file_id) {
            const links = await window.__MeldexPwaDataAccessInternals?._readFolderLinks?.(provider) || [];
            const identity = stat.file_id || links.find(link => _normalizePath(link.path) === path)?.file_id;
            if (item.file_id !== identity) throw _httpError(409, '添付ファイルの識別子を確認できません');
          }
          const index = positions[item.id] ?? next.length;
          if (!Number.isInteger(index) || index < 0) throw _httpError(400, '添付の位置が不正です');
          if (next.some(row => row.mode === item.mode && String(row.path).toLowerCase() === path.toLowerCase())) throw _httpError(409, '添付が重複しています');
          next.splice(Math.min(index, next.length), 0, JSON.parse(JSON.stringify({ ...item, path })));
        }
        const changed = JSON.stringify(next) !== JSON.stringify(current);
        if (changed) await writeEntryDocument(entryPath, { ...frontmatter, entry_attachments: next, meldex_revision: revision + 1 }, textBody, revision, snapshot);
        return { ok: true, revision: revision + Number(changed), removed, positions: removedPositions };
      });
    }

    // 端末のファイルをシートへ落とした時: 行（トピック）を作り、ファイルを添付フォルダへ入れる（デスクトップ版と同じ動き）。
    if (pathname === '/sheet-entry/upload-intake' && normMethod === 'POST' && body instanceof FormData
        && !body.get('entry_path') && body.get('sheet_path')) {
      const file = body.get('file');
      if (!file || typeof file.arrayBuffer !== 'function') throw _httpError(400, 'ファイルがありません');
      const name = String(file.name || '');
      if (!name || /[\\/\x00-\x1f]/.test(name) || name === '.' || name === '..') throw _httpError(400, 'ファイル名が不正です');
      let metadataCols = null;
      try { metadataCols = JSON.parse(String(body.get('metadata_columns') || 'null')); } catch { metadataCols = null; }
      const sheetPath = String(body.get('sheet_path'));
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, sheetPath, { action: 'attachment-upload' });
      return _cloudIntakeIntoSheet(provider, {
        sheetPath, entryName: String(body.get('entry_name') || name.replace(/\.[^.]+$/, '')), mode: 'copy', metadataCols,
        place: async attachmentDir => {
          const targetPath = `${attachmentDir}/${name}`;
          const bytes = new Uint8Array(await file.arrayBuffer());
          // 行ごとに新しいフォルダへ入れるので既存のファイルとは重ならない。重なった時は上書きせず失敗にする。
          if (typeof provider.uploadBytesConditional === 'function') await provider.uploadBytesConditional(targetPath, bytes, null);
          else await provider.uploadBytes(targetPath, bytes);
          return targetPath;
        },
      });
    }

    if (pathname === '/sheet-entry/upload-intake' && normMethod === 'POST' && body instanceof FormData && body.get('entry_path')) {
      const entryPath = String(body.get('entry_path')), file = body.get('file');
      if (!file || typeof file.arrayBuffer !== 'function') throw _httpError(400, 'ファイルがありません');
      const name = String(file.name || '');
      if (!name || /[\\/\x00-\x1f]/.test(name) || name === '.' || name === '..') throw _httpError(400, 'ファイル名が不正です');
      return _withEntryLock(entryPath, async () => {
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, entryPath, { action: 'attachment-upload' });
        const snapshot = await readEntryDocument(entryPath), fm = snapshot.frontmatter;
        if (String(fm.type || '').trim().toLowerCase() !== 'settings-entry') throw _httpError(400, '回答ではありません');
        const revision = Number(fm.meldex_revision || 0), expected = body.get('expected_revision');
        if (expected != null && Number(expected) !== revision) throw _httpError(409, 'この回答は他の端末で更新されています');
        const parent = entryPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
        const owner = String(fm.id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
        if (!owner) throw _httpError(400, '回答の識別子がありません');
        const id = global.crypto.randomUUID().replace(/-/g, '');
        // 置き場はシートの設定の添付フォルダ（本体と同じ）。定義ファイルの無いフォルダでは従来の場所のまま。
        const sheetSettings = await _cloudSheetSettings(provider, parent);
        const path = `${parent}/${sheetSettings.isSheet ? sheetSettings.folder : '_attachments'}/${owner}/${id}/${name}`;
        if (typeof provider.uploadBytesConditional !== 'function') throw _httpError(503, '条件付き保存に対応していません');
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, path, { action: 'attachment-upload' });
        let bytes = new Uint8Array(await file.arrayBuffer());
        const identity = global.MeldexDocumentIdentity;
        // 標準の形式（ZIP）は中の本文を読み、文書IDだけ付け替えて同じ形式で書き戻す（添付はそのまま）。
        const codec = global.MeldexDocumentPackage;
        const packaged = codec?.formatForPath?.(name) ? await codec.decode(name, bytes, { hydrateImages: false }) : null;
        const text = packaged ? String(packaged.content ?? '')
          : /\.(md|mel-board|mel-scenario|mel-sheet|mel-form|mel-timer|mel-map)$/i.test(name) ? new TextDecoder().decode(bytes) : null;
        const header = text?.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        if (/\.(?:md|mnot)$/i.test(name) && header && String(frontmatterLite.yamlLite(header[1]).type || '').trim().toLowerCase() === 'chat') throw _httpError(400, 'トピックにチャットは追加できません');
        if (text != null && !identity) throw _httpError(503, '添付ファイルの識別子処理を利用できません');
        const format = text != null ? identity?.formatForPath?.(name, text) : null;
        if (format) {
          const copied = identity.regenerateDocumentId(text, format);
          if (!copied.documentId) throw _httpError(400, '添付ファイルの識別子を作成できません');
          bytes = packaged ? await codec.encode(name, copied.text, packaged.attachments) : new TextEncoder().encode(copied.text);
        } else if (packaged) throw _httpError(400, '添付ファイルの識別子を作成できません');
        const kind = /\.mel-board$/i.test(name) ? 'board' : /\.mel-scenario$/i.test(name) ? 'scenario' : /\.(?:mel-form|mfrm)$/i.test(name) ? 'form' : /\.mel-sheet$/i.test(name) ? 'sheet'
          : /\.(png|jpe?g|gif|webp|bmp)$/i.test(name) ? 'image' : /\.pdf$/i.test(name) ? 'pdf' : /\.(mp4|webm|mov|mkv)$/i.test(name) ? 'video' : 'file';
        const item = { id: 'att_' + id, path, name, kind, mode: 'copy', size: bytes.length, created_at: new Date().toISOString() };
        await provider.uploadBytesConditional(path, bytes, null);
        const uploadedId = _cloudDropboxIdFor(provider, path, null);
        if (uploadedId) item[ATTACHMENT_DROPBOX_ID_FIELD] = uploadedId;
        try {
          const existing = _refreshCloudAttachmentReferences(provider, fm.entry_attachments || []);
          await writeEntryDocument(entryPath, { ...fm, entry_attachments: [...existing, item], meldex_revision: revision + 1 }, snapshot.body, revision, snapshot);
        } catch (error) {
          let committed;
          try { committed = await readEntryDocument(entryPath); }
          catch (_) { throw error; } // An uncertain save must retain its document.
          if (committed.frontmatter?.entry_attachments?.some(row => row.id === item.id && row.path === path)) {
            return { ok: true, attachment: item, revision: Number(committed.frontmatter.meldex_revision), entry_path: entryPath };
          }
          // Remove only our unique, unchanged upload; preserve an externally edited file.
          try {
            const current = new Uint8Array(await (await provider.downloadAsFile(path)).arrayBuffer());
            if (current.length === bytes.length && current.every((byte, i) => byte === bytes[i])) await provider.deletePath(path);
          } catch (cleanupError) { console.warn('添付の後片付けに失敗しました', cleanupError); }
          throw error;
        }
        return { ok: true, attachment: item, revision: revision + 1, entry_path: entryPath };
      });
    }

    if (pathname === '/sheet-entry/restore-created-scenario' && normMethod === 'POST') {
      const payload = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
      const entryPath = payload.entry_path;
      const attachment = payload.attachment;
      if (!entryPath || !Number.isInteger(payload.expected_revision) || payload.expected_revision < 0
        || !attachment || ['id', 'path', 'name', 'kind', 'mode', 'created_at'].some(key => typeof attachment[key] !== 'string' || !attachment[key].trim())
        || attachment.kind !== 'scenario' || attachment.mode !== 'move'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.document_id || '')) {
        throw _httpError(400, '作成したシナリオの復元情報が不正です');
      }
      return _withEntryLock(entryPath, async () => {
        const snapshot = await readEntryDocument(entryPath);
        const { frontmatter, body: textBody } = snapshot;
        if (frontmatter?.type !== 'settings-entry') throw _httpError(400, '添付先はトピックではありません');
        frontmatterLite.assertWritable(frontmatter);
        const revision = Number(frontmatter.meldex_revision || 0);
        if (revision !== payload.expected_revision) throw _httpError(409, 'このトピックは他の端末で更新されています');
        const safePath = _validateAttachmentPathToDelete(attachment.path, entryPath, frontmatter);
        if (!safePath || !safePath.endsWith('.mel-scenario') || safePath.split('/').pop() !== attachment.name
          || safePath.split('/').length !== _normalizePath(entryPath).split('/').length + 2) {
          throw _httpError(400, 'トピック専用のシナリオ領域外のリンクは復元できません');
        }
        const checker = global.MeldexFileLockStore?.requireUnlocked;
        if (typeof checker !== 'function') throw _httpError(503, '編集ロックを確認できません');
        await checker(provider, entryPath, { action: 'restore-created-scenario' });
        await checker(provider, safePath, { action: 'restore-created-scenario' });
        const document = JSON.parse(await provider.readText(safePath));
        if (document.fileType !== 'meldex-scriptnote' || document.meldex?.document_id !== payload.document_id) {
          throw _httpError(409, '復元先は作成したシナリオと別の文書です');
        }
        const attachments = Array.isArray(frontmatter.entry_attachments) ? frontmatter.entry_attachments : [];
        const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
        const existing = attachments.find(item => item.id === attachment.id);
        if (existing) {
          if (JSON.stringify(canonical(existing)) !== JSON.stringify(canonical(attachment))) throw _httpError(409, '同じ識別子の別のリンクが既にあります');
          return { ok: true, attachment: existing, revision };
        }
        if (attachments.some(item => item.mode === attachment.mode && _normalizePath(item.path).toLowerCase() === safePath.toLowerCase())) {
          throw _httpError(409, '同じ添付が既に登録されています');
        }
        const updated = { ...frontmatter, entry_attachments: [...attachments, { ...attachment }], meldex_revision: revision + 1 };
        await writeEntryDocument(entryPath, updated, textBody, revision, snapshot);
        return { ok: true, attachment: { ...attachment }, revision: revision + 1 };
      });
    }


    if (pathname === '/sheet-entry/detach' && normMethod === 'POST') {
      const payload = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
      const entryPath = payload.entry_path || payload.path;
      const attachmentId = payload.attachment_id;
      const deleteFile = !!payload.delete_file;
      const expectedRevision = payload.expected_revision;

      if (!entryPath) throw _httpError(400, 'entry_path は必須です');
      if (!attachmentId) throw _httpError(400, 'attachment_id は必須です');

      await window.__MeldexPwaDataAccessInternals?._requirePwaProvider?.('readwrite');
      return _withEntryLock(entryPath, async () => {
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, entryPath, { action: 'attachment-detach' });
        const { frontmatter, body: textBody } = await readEntryDocument(entryPath);
        if (Object.prototype.hasOwnProperty.call(payload, 'expected_entry_id')) {
          if (typeof payload.expected_entry_id !== 'string' || !payload.expected_entry_id.trim()) {
            throw _httpError(400, 'expected_entry_id は空でない文字列が必要です');
          }
          if (frontmatter?.id !== payload.expected_entry_id) {
            throw _httpError(409, '回答トピックが置き換わっています');
          }
        }
        const currentRevision = Number(frontmatter?.meldex_revision || 0);
        if (expectedRevision != null && Number(expectedRevision) !== currentRevision) {
          throw _httpError(409, 'このトピックは他の端末で更新されています');
        }

        const attachments = Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : [];
        const target = attachments.find(a => a.id === attachmentId);
        if (!target) {
          throw _httpError(404, '指定されたリンクファイルが見つかりません');
        }
        // M-026: 残す添付の古いパスを覚えた番号で直す（通信しない）。外す添付の削除は下で番号を先に引いて判定する。
        const remaining = _refreshCloudAttachmentReferences(provider, attachments.filter(a => a.id !== attachmentId));

        let normTargetToDelete = null;
        if (deleteFile && target && target.mode !== 'link') {
          // M-026: 番号（dropbox_id）を先に引く（覚えた番号だけ・通信0回）。番号で分かった場所も、
          // トピック専用の領域の中にある時だけ消す（領域の外を指す時は消さずに止める）。
          const validated = _validateAttachmentPathToDelete(await _knownAttachmentPath(provider, target), entryPath, frontmatter);
          if (!validated) {
            throw _httpError(400, 'トピック専用のリンクファイル領域外のファイルは削除できません');
          }
          normTargetToDelete = validated;
          await window.MeldexFileLockStore?.requireUnlocked?.(provider, normTargetToDelete, { action: 'attachment-delete' });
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

      const snapshot = await readEntryDocument(entryPath);
      const { frontmatter, body: textBody } = snapshot;
      if (String(frontmatter?.type || '').trim().toLowerCase() !== 'settings-entry') {
        throw _httpError(400, '回答ではありません');
      }
      const currentRevision = Number(frontmatter?.meldex_revision || 0);
      if (expectedRevision != null && Number(expectedRevision) !== currentRevision) {
        throw _httpError(409, 'このトピックは他の端末で更新されています');
      }

      const sheetDir = entryPath.split('/').slice(0, -1).join('/');
      const entryId = String(frontmatter?.id || entryPath.split('/').pop().replace(/\.md$/, '')).replace(/[^a-zA-Z0-9_-]/g, '_');
      // 置き場はシートの設定の添付フォルダ（本体と同じ）。定義ファイルの無いフォルダでは従来の場所のまま。
      const sheetSettings = await _cloudSheetSettings(provider, sheetDir);
      const attachmentDir = `${sheetDir}/${sheetSettings.isSheet ? sheetSettings.folder : '_attachments'}/${entryId}`;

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
      let createdDocumentId = '';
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
        const content = JSON.stringify({
          fileType: 'meldex-sheet-schema',
          type: 'settings-db',
          schema_version: 1,
          storage: 'markdown',
          body: `# ${name}\n\n`,
        }, null, 2) + '\n';
        await provider.writeText(`${createdPath}/_meldex_sheet.json`, content);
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
        createdDocumentId = emptyDoc.meldex.document_id;
        createdContent = JSON.stringify(emptyDoc, null, 2);
        await provider.writeText(createdPath, createdContent);
      } else if (itemType === 'form-app') {
        const name = await uniqueName(label, '.mel-form');
        createdPath = `${attachmentDir}/${name}`;
        kind = 'form';
        const doc = { fileType: 'meldex-form', schema_version: 1, title: name.replace(/\.mel-form$/, ''),
          sheet: { path: sheetDir }, layout: null, formConfig: { mode: 'entry' },
          meldex: { metadata_version: 1, document_id: global.crypto?.randomUUID?.() || `form-${Date.now()}`, topic_attachment: true } };
        createdContent = JSON.stringify(doc, null, 2);
        await provider.writeText(createdPath, createdContent);
      } else if (itemType === 'board') {
        const name = await uniqueName(label, '.mel-board');
        createdPath = `${attachmentDir}/${name}`;
        kind = 'board';
        const documentId = global.MeldexDocumentIdentity?.newDocumentId?.() || global.crypto?.randomUUID?.() || `board-${Date.now()}`;
        const boardContent = `---\ntype: board\nschema_version: 1\nmeldex:\n  metadata_version: 1\n  document_id: ${JSON.stringify(documentId)}\nxmind:\n  n0: {autoStyle: true}\n---\n# ${name.replace(/\.mel-board$/, '')}\n\n`;
        createdContent = boardContent;
        await provider.writeText(createdPath, boardContent);
      } else {
        throw _httpError(400, `未対応のファイルタイプです: ${itemType}`);
      }

      const attId = 'att_' + (global.crypto?.randomUUID ? global.crypto.randomUUID().replace(/-/g, '') : String(Date.now()));
      const createdId = _cloudDropboxIdFor(provider, createdPath, null);
      const attachmentItem = {
        id: attId,
        path: createdPath,
        name: createdPath.split('/').pop(),
        kind: kind,
        mode: linkMode ? 'link' : 'move',
        created_at: new Date().toISOString(),
        ...(createdId ? { [ATTACHMENT_DROPBOX_ID_FIELD]: createdId } : {}),
      };

      const attachments = _refreshCloudAttachmentReferences(provider, Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : []);
      const updated = {
        ...frontmatter,
        entry_attachments: [...attachments, attachmentItem],
        meldex_revision: currentRevision + 1,
      };

      try {
        await writeEntryDocument(entryPath, updated, textBody, currentRevision, snapshot);
      } catch (err) {
        let compensated = false;
        try {
          const committed = await readEntryDocument(entryPath);
          const referenced = committed.frontmatter?.entry_attachments?.some(item => item.path === createdPath);
          const safeToDelete = !referenced && createdContent != null && await provider.readText(createdPath) === createdContent;
          if (safeToDelete) {
            await provider.deletePath(createdPath);
            compensated = true;
          }
        } catch (_) {}
        if (!compensated) {
          err.orphanPath = createdPath;
          err.message += '（作成したファイルを保持しました）';
        }
        throw err;
      }

      return {
        ok: true,
        entry_path: entryPath,
        attachment: attachmentItem,
        ...(createdDocumentId ? { document_id: createdDocumentId } : {}),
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

      return _cloudIntakeIntoSheet(provider, {
        sheetPath, entryName, mode, metadataCols,
        place: async attachmentDir => {
          if (mode !== 'move' && mode !== 'copy') return sourcePath;
          const targetPath = `${attachmentDir}/${sourcePath.split('/').pop()}`;
          if (mode === 'move') {
            await provider.movePath(sourcePath, targetPath);
          } else {
            const fileData = await provider.downloadAsFile(sourcePath);
            await provider.uploadBytes(targetPath, new Uint8Array(await fileData.arrayBuffer()));
          }
          return targetPath;
        },
      });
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
      const targetId = _cloudDropboxIdFor(provider, targetPath, stat);
      const attachmentItem = {
        id: attId,
        path: targetPath,
        name: targetPath.split('/').pop(),
        kind: directory ? 'sheet' : /\.mel-board$/i.test(sourcePath) ? 'board' : /\.(?:mel-scenario|mscn)$/i.test(sourcePath) ? 'scenario' : /\.(?:mel-form|mfrm)$/i.test(sourcePath) ? 'form' : /\.md$/i.test(sourcePath) ? 'note' : /\.(png|jpe?g|webp|gif|svg)$/i.test(sourcePath) ? 'image' : 'file',
        mode: mode,
        created_at: new Date().toISOString(),
        size: stat?.size,
        ...(targetId ? { [ATTACHMENT_DROPBOX_ID_FIELD]: targetId } : {}),
      };

      // M-026: 既存の添付の古いパスを覚えた番号で直し、番号の無い添付へ番号を足す（通信しない）。
      const attachments = _refreshCloudAttachmentReferences(provider, Array.isArray(frontmatter?.entry_attachments) ? frontmatter.entry_attachments : []);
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
    referenceMarkFor,
    attachmentAccessibleName,
    apiPostForm,
    _handleSheetEntryCloudRequest,
  };
})(window);
