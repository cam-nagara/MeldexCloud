/* gb-data-access-dropbox-fileops-core.js
 *
 * gb-data-access-dropbox-fileops.* の共通土台(internals分割取り出し・パス変更
 * フック・trash・CSVサイドカー移設・その他の汎用ヘルパー)。
 *
 * 固有形式付随物廃止・管理データ一元化計画 Phase 0 監査ノート§5「切り出し範囲の
 * 決定」に基づき、`gb-data-access-dropbox-fileops.part01.part01.js`(1074行、
 * 1000行超過)を責務別へ分割した際の①パス変更フック・trash・CSVサイドカー
 * クラスタ。分割後もこのファイル単体では完結しない(このファイルは
 * `(function(){...` を開くだけで閉じない。閲覧ロック・アノテート・版・競合バックアップの
 * 各兄弟ファイル(gb-data-access-dropbox-fileops-annotations.js 等)と
 * gb-data-access-dropbox-fileops.part01.part02.js / .part02.js が同じ関数
 * スコープの続きとして連結され、最後に part02.js が `})();` で閉じる。
 * これは既存の `gb-data-access-dropbox-fileops-folder-versions.js` と同じ
 * 「IIFEを開かない継続ファイル」方式であり、build_split_bundles.py が
 * 単純にテキスト結合するだけの分割(1000行ルール用の物理分割。実行時の
 * モジュール境界ではない)である前提と一致する。
 *
 * 計画書: app/docs/proprietary-format-sidecar-cleanup-plan-2026-07-31.md
 * 監査ノート: app/docs/proprietary-format-sidecar-cleanup-audit-2026-08-01/notes.md
 *
 * ## このファイルの追加分(Phase 4)
 *
 * 閲覧ロック(view-lock)の読み書きを、`_meldex/view-locks/*.json` への直接読み書き
 * から、共通ストレージ層(gb-system-storage.js 経由、種別 view-locks)へ載せ替える。
 * 旧パスは読取フォールバックとしてのみ残す(移行はPhase 5)。
 */
(function () {
  'use strict';

  const internals = window.__MeldexPwaDataAccessInternals;
  const handlers = window.__MeldexPwaDataAccessExtensions;
  if (!internals || !Array.isArray(handlers)) return;
  const pathMutationHooks = window.__MeldexPwaPathMutationHooks = window.__MeldexPwaPathMutationHooks || [];

  const {
    NOT_HANDLED,
    PWA_HOME_KEY,
    PWA_TRASH_DIR,
    IMAGE_EXTS,
    _safeWriteJson,
    _normalizeFolderPath,
    _joinPath,
    _dirname,
    _basename,
    _splitNameAndExt,
    _boolParam,
    _displayLabelForPath,
    _phase1SurfaceType,
    _extractFrontmatterType,
    _isTextLikePath,
    _folderLinksStore,
    _writeFolderLinksStore,
    _readFolderLinks,
    _readFolderLinksManaged,
    _writeFolderLinks,
    _updateFolderLinksManaged,
    _normalizeOutlinerOperations,
    _managementScopeIdentity,
    _requirePwaProvider,
    _directoryHandle,
    _resolveEntryHandle,
    _listDirectoryEntries,
    _readJsonSafe,
    _fileStats,
    _validateItemName,
    _pathExists,
    _uniqueName,
    _moveConflictName,
    _writeBytes,
    _decodeUploadData,
    _copyEntryHandle,
    _removeEntry,
    _moveEntry,
    _classifyDirectoryType,
    _classifyFileType,
    _buildBrowseItem,
    _sortBrowseItems,
    _linkedItemsForFolder,
    _folderLinkPathKey,
    _rewriteStoredPaths,
    _rewriteStoredPathsForProvider,
    _rewriteStoredPathsBatchForProvider,
    _removeStoredPathEntries,
    _removeStoredPathEntriesForProvider,
    _iterateWorkspaceFiles,
    _relocateReferences,
    _relocateReferencesBatch,
    _queryBacklinks,
    _queryDeleteImpact,
    _fnvFileId,
    _databaseKind,
  } = internals;

  async function _consumeCloudDeleteConfirmation(provider, body, items, operation) {
    const gate = window.MeldexCloudDeleteConfirmation;
    if (!gate?.consumeProviderDelete) {
      const error = new Error('削除確認の永続ストレージを利用できません');
      error.status = 503;
      throw error;
    }
    return gate.consumeProviderDelete({
      provider, items, operation,
      confirmations: body?.confirmations,
      confirmationToken: body?.confirmationToken || body?.confirmation_token,
      graphRevision: body?.graphRevision || body?.graph_revision,
    });
  }

  function _productionSheetPathParts(path) {
    return _normalizeFolderPath(path).split('/').filter(Boolean);
  }

  function _isProductionFolderNotePath(path) {
    const parts = _productionSheetPathParts(path);
    return parts.length === 4 && parts[0] === '制作管理' && parts[1] === 'シート'
      && !!parts[2] && parts[3] === `${parts[2]}.md`;
  }

  const _rejectProductionStructureMutation = internals._rejectProductionStructureMutation || ((path, action = '変更') => {
    const parts = _productionSheetPathParts(path);
    const protectedPath = (parts.length === 1 && parts[0] === '制作管理')
      || (parts.length === 2 && parts[0] === '制作管理' && parts[1] === 'シート')
      || (parts.length === 3 && parts[0] === '制作管理' && parts[1] === 'シート' && !!parts[2])
      || _isProductionFolderNotePath(path);
    if (protectedPath) throw new Error(`制作管理のシート構造・列定義は${action}できません`);
  });

  // シートの中には「エントリ」しか置けない。シートの実体はフォルダなので、
  // ボード・シナリオ・画像などを落とすと「シートの中にボードがある」壊れた
  // 状態になる。デスクトップ版はサーバー側 meldex_api_outliner.
  // reject_non_entry_into_sheet が必ず通るが、クラウド版（Dropbox接続時）は
  // ブラウザが直接ファイル操作を行いサーバーを介さないため、同じ規則を
  // このIIFE内で明示的に適用する必要がある。判定規則の正本は
  // gb-sheet-attachments.js の MeldexSheetAttachments.itemFitsInSheet に
  // 一本化されているので再実装しない。
  async function _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, isDirectory) {
    if (typeof _databaseKind !== 'function') return;
    let kind = '';
    try {
      kind = await _databaseKind(provider, destFolder);
    } catch {
      return;
    }
    if (kind !== 'settings-db') return;
    const checker = window.MeldexSheetAttachments?.itemFitsInSheet;
    const fits = typeof checker === 'function'
      ? checker({ path: sourcePath, type: isDirectory ? 'folder' : '' })
      : true;
    if (fits) return;
    throw new Error(`シートの中にはトピックだけを置けます。「${_basename(sourcePath)}」はシートの外へ移動してください`);
  }

  const PRODUCTION_RESERVED_ENTRY_PROPERTIES = Object.freeze({
    '作品リスト': Object.freeze(['作品タイトル_話数', '作品タイトル']),
    '作業対象リスト': Object.freeze(['作業対象']),
    '作業内容リスト': Object.freeze(['作業内容']),
    '作業規模リスト': Object.freeze(['作業規模']),
    'スタッフリスト': Object.freeze(['スタッフ名']),
  });

  function _productionReservedEntryProperties(path) {
    const parts = _productionSheetPathParts(path);
    if (parts.length !== 4 || parts[0] !== '制作管理' || parts[1] !== 'シート'
      || !/\.md$/i.test(parts[3]) || parts[3] === `${parts[2]}.md`) return [];
    if (parts[2] === 'タスクリスト' || parts[2] === 'タスクリスト アーカイブ'
      || parts[2].startsWith('タスクリスト_')) return ['タスク名'];
    return PRODUCTION_RESERVED_ENTRY_PROPERTIES[parts[2]] || [];
  }

  const FRONTMATTER_BLOCK_RE = new RegExp('^' + String.fromCharCode(0xFEFF) + '?---\\r?\\n([\\s\\S]*?)\\r?\\n---(?:\\r?\\n|$)');

  function _frontmatterContainsProperty(text, property) {
    const match = String(text || '').match(FRONTMATTER_BLOCK_RE);
    if (!match || !property) return false;
    const frontmatter = match[1];
    const inline = frontmatter.match(/^properties:\s*(\{.*\})\s*$/m);
    if (inline) {
      try {
        const properties = JSON.parse(inline[1]);
        if (properties && typeof properties === 'object' && Object.prototype.hasOwnProperty.call(properties, property)) return true;
      } catch {}
    }
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^\\s+["']?${escaped}["']?\\s*:`, 'm').test(frontmatter);
  }

  function _rejectProductionLegacyEntryContent(path, text) {
    const reserved = _productionReservedEntryProperties(path)
      .find(property => _frontmatterContainsProperty(text, property));
    if (reserved) {
      throw new Error(`「${reserved}」列はトピック名へ統合済みのため再作成できません`);
    }
  }

  async function _runPathMutationHooks(event) {
    const errors = [];
    for (const hook of pathMutationHooks) {
      try {
        await hook(event);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      const error = new Error('パス変更後の保護メタデータ更新に失敗しました');
      error.hookErrors = errors;
      throw error;
    }
  }

  function _postMutationWarning(stage, error) {
    return {
      stage: String(stage || 'post-mutation'),
      message: error?.message || String(error),
      code: error?.code || '',
    };
  }

  async function _runPostMutationStep(warnings, stage, fn) {
    try {
      await fn();
    } catch (error) {
      warnings.push(_postMutationWarning(stage, error));
    }
  }

  async function _runPathMutationHooksSafe(event, warnings) {
    await _runPostMutationStep(warnings, 'path-mutation-hooks', () => _runPathMutationHooks(event));
  }

  function _resultWarnings(warnings) {
    return warnings.length ? { warnings } : {};
  }

  function _isBrowseContainerItem(item) {
    const type = String(item?.type || '');
    return type === 'folder' || type === 'database' || type === 'calendar';
  }

  async function _folderLinksForProvider(provider) {
    return typeof _readFolderLinks === 'function' ? _readFolderLinks(provider) : _folderLinksStore();
  }

  async function _writeFolderLinksForProvider(provider, linksOrUpdater) {
    if (typeof _writeFolderLinks === 'function') return _writeFolderLinks(provider, linksOrUpdater);
    const current = _folderLinksStore();
    const links = typeof linksOrUpdater === 'function' ? linksOrUpdater(current) : linksOrUpdater;
    _writeFolderLinksStore(links);
    return links;
  }

  async function _folderLinksStateForProvider(provider, documentId, writeSession = null) {
    if (typeof _readFolderLinksManaged !== 'function') {
      throw new Error('フォルダリンク管理データを読み込めません');
    }
    return _readFolderLinksManaged(provider, documentId, writeSession);
  }

  async function _updateFolderLinksStateForProvider(provider, updater, documentId, writeSession = null) {
    if (typeof _updateFolderLinksManaged !== 'function') {
      throw new Error('フォルダリンク管理データの原子的更新を利用できません');
    }
    return _updateFolderLinksManaged(provider, updater, documentId, writeSession);
  }

  async function _folderLinksManagementScope(provider) {
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.FOLDER_ASSOCIATIONS;
    if (!kind || typeof _managementScopeIdentity !== 'function') {
      throw new Error('フォルダリンク管理データの保存先を識別できません');
    }
    return _managementScopeIdentity(provider, kind);
  }

  async function _allowedTrashRoots() {
    const registry = window.MeldexSourceFolderRegistry;
    const physicalTrashPath = (dropboxPath) => {
      if (typeof registry?.normalizeDropboxPath !== 'function') return '';
      const base = registry.normalizeDropboxPath(dropboxPath || '');
      return base ? `${base === '/' ? '' : base}/_trash` : '';
    };
    const roots = [{
      path: _normalizeFolderPath(PWA_TRASH_DIR),
      name: 'Meldex',
      physicalPath: physicalTrashPath(window.MeldexDropboxAuth?.getVaultPath?.()),
    }];
    // Device-local storage has no Dropbox source roots or remote registry.
    if (window.MeldexRuntimeAdapter?.getMode?.() === 'browser') return roots;
    if (typeof registry?.loadRegistry !== 'function' || typeof registry?.sourcePath !== 'function') return roots;
    let payload;
    try {
      payload = await registry.loadRegistry({ writeIfMissing: false });
    } catch (error) {
      const wrapped = new Error('ソースフォルダのゴミ箱設定を確認できませんでした');
      wrapped.code = 'trash_roots_unavailable';
      wrapped.cause = error;
      throw wrapped;
    }
    const seen = new Set(roots.map((root) => root.path));
    for (const source of Array.isArray(payload?.roots) ? payload.roots : []) {
      if (!source || source.deleted === true || !source.id) continue;
      const path = _normalizeFolderPath(registry.sourcePath(source.id, '_trash'));
      if (!path || seen.has(path)) continue;
      seen.add(path);
      roots.push({
        path,
        name: String(source.name || source.dropboxPath || source.id).trim() || String(source.id),
        physicalPath: physicalTrashPath(source.dropboxPath),
      });
    }
    return roots;
  }

  async function _resolveAllowedTrashRoot(rawRoot) {
    const raw = String(rawRoot || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (raw.split('/').some((part) => part === '.' || part === '..')) {
      const error = new Error('許可されていないゴミ箱です');
      error.code = 'invalid_trash_root';
      throw error;
    }
    const requested = _normalizeFolderPath(raw || PWA_TRASH_DIR);
    const matched = (await _allowedTrashRoots()).find((root) => root.path === requested);
    if (matched) return matched;
    const error = new Error('許可されていないゴミ箱です');
    error.code = 'invalid_trash_root';
    throw error;
  }

  function _invalidTrashRestorePath() {
    return Object.assign(new Error('元の保存先が安全な復元先ではありません'), {
      code: 'invalid_trash_original_path', status: 400,
    });
  }

  function _safeTrashRestoreRelativePath(rawPath) {
    const raw = String(rawPath || '').trim().replace(/\\/g, '/');
    const segments = raw.split('/');
    const chatIndex = segments.indexOf('_chat');
    const chatDocument = chatIndex >= 0 && segments.length === chatIndex + 4
      && segments[chatIndex + 1] === 'llm' && /\.md$/i.test(segments[segments.length - 1]);
    const attachmentIndex = segments.indexOf('_attachments');
    const topicScenario = attachmentIndex > 0 && segments.length === attachmentIndex + 3
      && /^[a-z0-9_-]+$/i.test(segments[attachmentIndex + 1])
      && !/^_(?:chat|skills|models|knowledge|meldex|trash)$/i.test(segments[attachmentIndex + 1])
      && /\.mel-scenario$/i.test(segments[segments.length - 1]);
    if (!raw || raw.startsWith('/') || segments.some((segment, index) => !segment
      || segment === '.' || segment === '..' || segment.startsWith('.')
      || (segment.startsWith('_') && !(chatDocument && index >= chatIndex)
        && !(topicScenario && (index === attachmentIndex || index === attachmentIndex + 1))))) throw _invalidTrashRestorePath();
    const normalized = _normalizeFolderPath(raw);
    if (!normalized || normalized !== raw) throw _invalidTrashRestorePath();
    return normalized;
  }

  async function _resolveValidatedTrashRestorePath(trashRoot, originalPath, fallbackPath = '') {
    const registry = window.MeldexSourceFolderRegistry;
    const rootPath = _normalizeFolderPath(trashRoot?.path || '');
    const rawOriginal = String(originalPath || '').trim().replace(/\\/g, '/');
    const candidate = rawOriginal || String(fallbackPath || '').trim().replace(/\\/g, '/');
    if (!candidate || candidate.startsWith('/')) throw _invalidTrashRestorePath();
    const parsedRoot = registry?.parseSourcePath?.(rootPath);
    const parsedOriginal = registry?.parseSourcePath?.(candidate);
    if (parsedRoot) {
      if (parsedRoot.relativePath !== '_trash' || typeof registry?.sourcePath !== 'function') throw _invalidTrashRestorePath();
      const relativePath = _safeTrashRestoreRelativePath(parsedOriginal ? parsedOriginal.relativePath : candidate);
      return registry.sourcePath(parsedRoot.sourceId, relativePath);
    }
    if (rootPath !== _normalizeFolderPath(PWA_TRASH_DIR)) throw _invalidTrashRestorePath();
    if (!parsedOriginal) return _safeTrashRestoreRelativePath(candidate);
    const relativePath = _safeTrashRestoreRelativePath(parsedOriginal.relativePath);
    const allowedSourceIds = new Set((await _allowedTrashRoots())
      .map((root) => registry?.parseSourcePath?.(root.path)?.sourceId || '').filter(Boolean));
    if (!allowedSourceIds.has(parsedOriginal.sourceId) || typeof registry?.sourcePath !== 'function') throw _invalidTrashRestorePath();
    return registry.sourcePath(parsedOriginal.sourceId, relativePath);
  }

  function _csvMetadataPath(path) {
    if (window.MeldexCsv?.metadataPath) return window.MeldexCsv.metadataPath(path);
    const normalized = String(path || '').replace(/\\/g, '/');
    const slash = normalized.lastIndexOf('/');
    const parent = slash >= 0 ? normalized.slice(0, slash) : '';
    const file = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    const stem = file.replace(/\.csv$/i, '') || 'csv';
    let hash = 0x811c9dc5;
    normalized.toLowerCase().split('').forEach(char => {
      hash ^= char.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193);
    });
    const leaf = `${stem}-${(hash >>> 0).toString(16).padStart(8, '0')}.json`;
    return (parent ? `${parent}/` : '') + `.meldex/csv/${leaf}`;
  }

  async function _rewriteCsvSidecarSource(provider, path, sourcePath) {
    const payload = await _readJsonSafe(provider, path, null);
    if (!payload || typeof payload !== 'object') return;
    payload.sourcePath = sourcePath;
    await provider.writeJson(path, payload);
  }

  async function _relocateCsvSidecars(provider, oldPath, newPath, isFolder, copied) {
    const oldNormalized = _normalizeFolderPath(oldPath);
    const newNormalized = _normalizeFolderPath(newPath);
    async function moveOne(sourcePath, targetPath, sourceCsvPath, copyFile) {
      if (!await _pathExists(provider, sourcePath)) return;
      await _directoryHandle(provider, _dirname(targetPath), true);
      if (sourcePath !== targetPath) {
        if (copyFile) {
          const sourcePayload = await _readJsonSafe(provider, sourcePath, null);
          if (!sourcePayload || typeof sourcePayload !== 'object') throw new Error('CSV列設定を読み込めません');
          const expected = { ...sourcePayload, sourcePath: sourceCsvPath };
          if (await _pathExists(provider, targetPath)) {
            const current = await _readJsonSafe(provider, targetPath, null);
            if (JSON.stringify(_canonicalCloudCopyValue(current)) === JSON.stringify(_canonicalCloudCopyValue(expected))) return;
            throw Object.assign(new Error('CSV列設定の複製先が既存データと競合しています'), { status: 409 });
          }
          if (typeof provider.uploadBytesConditional !== 'function') throw new Error('CSV列設定のcreate-only保存を利用できません');
          await provider.uploadBytesConditional(targetPath, new TextEncoder().encode(JSON.stringify(expected)), null);
          return;
        }
        if (await _pathExists(provider, targetPath)) await _removeEntry(provider, targetPath);
        await _moveEntry(provider, sourcePath, targetPath);
      }
      await _rewriteCsvSidecarSource(provider, targetPath, sourceCsvPath);
    }
    if (!isFolder) {
      if (!/\.csv$/i.test(oldNormalized) || !/\.csv$/i.test(newNormalized)) return;
      await moveOne(
        _csvMetadataPath(oldNormalized),
        _csvMetadataPath(newNormalized),
        newNormalized,
        !!copied,
      );
      return;
    }
    async function walk(folderPath) {
      const entries = await _listDirectoryEntries(provider, folderPath);
      for (const entry of entries) {
        const childPath = entry.path || _joinPath(folderPath, entry.name);
        if (entry.handle.kind === 'directory') {
          if (entry.name === '.meldex') continue;
          await walk(childPath);
          continue;
        }
        if (!/\.csv$/i.test(entry.name)) continue;
        const relativeCsv = childPath.slice(newNormalized.length).replace(/^\/+/, '');
        const oldCsv = _joinPath(oldNormalized, relativeCsv);
        const oldMetadata = _csvMetadataPath(oldCsv);
        const relativeMetadata = oldMetadata.slice(oldNormalized.length).replace(/^\/+/, '');
        await moveOne(
          _joinPath(newNormalized, relativeMetadata),
          _csvMetadataPath(childPath),
          childPath,
          false,
        );
      }
    }
    await walk(newNormalized);
  }

  async function _deleteOutlinerPathToTrash(provider, rawPath, confirmation = {}) {
    const targetPath = _normalizeFolderPath(rawPath || '');
    _rejectProductionStructureMutation(targetPath, '削除');
    const source = await _resolveEntryHandle(provider, targetPath);
    const parsedSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(targetPath);
    const trashDir = parsedSource
      ? window.MeldexSourceFolderRegistry.sourcePath(parsedSource.sourceId, '_trash')
      : PWA_TRASH_DIR;
    const originalName = _basename(targetPath);
    const split = _splitNameAndExt(originalName);
    let destName = originalName;
    let destPath = _joinPath(trashDir, destName);
    for (let counter = 1; await _pathExists(provider, destPath) || (!source && await _pathExists(provider, destPath + '._trash_meta.json')); counter += 1) {
      destName = source?.kind !== 'directory'
        ? `${split.stem}_${String(counter).padStart(4, '0')}${split.ext}`
        : `${originalName}_${String(counter).padStart(4, '0')}`;
      destPath = _joinPath(trashDir, destName);
    }
    const metaPath = destPath + '._trash_meta.json';
    const csvSidecarPath = source?.kind === 'file' && /\.csv$/i.test(targetPath)
      ? _csvMetadataPath(targetPath)
      : '';
    const csvSidecarTrashPath = csvSidecarPath && await _pathExists(provider, csvSidecarPath)
      ? destPath + '._csv_meta.json'
      : '';
    const gate = window.MeldexCloudDeleteConfirmation;
    if (!gate?.revalidateProviderDelete || !confirmation?.receipt || !confirmation?.item) {
      throw Object.assign(new Error('削除直前の確認情報がありません'), { status: 409 });
    }
    await gate.revalidateProviderDelete({
      provider, receipt: confirmation.receipt, items: [confirmation.item],
      queryImpact: confirmation.queryImpact,
    });
    // tombstone を含む最初の書き込みは、上のfresh再検証より後に限定する。
    const sheetTombstone = await internals._deleteSheetStoreEntryIfNeeded?.(provider, targetPath, {
      beforeDelete: source ? undefined : async backup => {
        await _directoryHandle(provider, trashDir, true);
        // Keep an ordinary readable Markdown copy as well as the complete row.
        // Do not remove these backups after an uncertain/failed tombstone write.
        if (typeof provider.uploadBytesConditional !== 'function') throw new Error('回答の回復用保存を利用できません');
        await provider.uploadBytesConditional(destPath, new TextEncoder().encode(internals._sheetRowTrashText(backup.previousRow)), null);
        await provider.uploadBytesConditional(metaPath, new TextEncoder().encode(JSON.stringify({
          original_path: targetPath, trash_root: trashDir, deleted_at: backup.tombstone.deletedAt,
          sheet_row_backup: backup,
        })), null);
        // The recovery uploads take time. Recheck the confirmed row after them;
        // the subsequent sheet write still uses the revision read for backup.
        await gate.revalidateProviderDelete({
          provider, receipt: confirmation.receipt, items: [confirmation.item],
          queryImpact: confirmation.queryImpact,
        });
      },
    });
    if (!source) {
      if (!sheetTombstone) throw Object.assign(new Error('削除する回答が見つかりません'), { status: 404 });
      return { ok: true, trash_name: destName, trash_root: trashDir };
    }
    const annotationPlan = await _prepareAnnotationsForPathMutation(provider, {
      action: 'delete', oldPath: targetPath, newPath: destPath,
      isFolder: source.kind === 'directory',
    });
    try {
      await _directoryHandle(provider, trashDir, true);
      await provider.writeJson(metaPath, {
        original_path: targetPath,
        trash_root: trashDir,
        deleted_at: new Date().toISOString(),
        csv_sidecar_trash_path: csvSidecarTrashPath,
      });
      await _moveEntry(provider, targetPath, destPath);
      if (csvSidecarTrashPath) await _moveEntry(provider, csvSidecarPath, csvSidecarTrashPath);
    } catch (error) {
      if (await _pathExists(provider, destPath) && !await _pathExists(provider, targetPath)) {
        await _moveEntry(provider, destPath, targetPath).catch(() => {});
      }
      if (csvSidecarTrashPath && await _pathExists(provider, csvSidecarTrashPath)) {
        await _directoryHandle(provider, _dirname(csvSidecarPath), true).catch(() => {});
        await _moveEntry(provider, csvSidecarTrashPath, csvSidecarPath).catch(() => {});
      }
      await provider.deletePath(metaPath).catch(() => {});
      if (sheetTombstone) {
        await internals._restoreSheetStoreEntryAfterFailedDelete?.(
          provider, sheetTombstone.dbPath, sheetTombstone.fileName, sheetTombstone.previousRow
        );
      }
      throw error;
    }
    const warnings = [];
    await _runPostMutationStep(warnings, 'stored-paths', () => (
      typeof _removeStoredPathEntriesForProvider === 'function'
        ? _removeStoredPathEntriesForProvider(provider, targetPath, source.kind === 'directory')
        : Promise.resolve(_removeStoredPathEntries(targetPath, source.kind === 'directory'))
    ));
    await _runPathMutationHooksSafe({ action: 'delete', path: targetPath, isFolder: source.kind === 'directory', trashPath: destPath }, warnings);
    await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
      action: 'delete',
      oldPath: targetPath,
      isFolder: source.kind === 'directory',
      trashPath: destPath,
      annotationPlan,
    }));
    return { ok: true, trash_name: destName, trash_root: trashDir, ..._resultWarnings(warnings) };
  }

  async function _findPathByFileId(provider, fileId) {
    const wanted = String(fileId || '').trim();
    if (!wanted) return '';
    async function walk(relativePath) {
      const normalized = _normalizeFolderPath(relativePath);
      if (normalized && _fnvFileId(normalized) === wanted) return normalized;
      const entries = await _listDirectoryEntries(provider, normalized);
      for (const entry of entries) {
        if (!entry.name || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
        const nextPath = entry.path || _joinPath(normalized, entry.name);
        if (_fnvFileId(nextPath) === wanted) return nextPath;
        if (entry.handle.kind === 'directory') {
          const nested = await walk(nextPath);
          if (nested) return nested;
        }
      }
      return '';
    }
    return walk('');
  }

  function _pathLooksLikeBoardMarkdown(path) {
    return /\.board\.md$/i.test(String(path || ''));
  }

  async function _assertNoBoardTypeDowngrade(provider, path, nextContent) {
    let previous = '';
    try {
      previous = await provider.readText(path);
    } catch {}
    const wasBoard = _pathLooksLikeBoardMarkdown(path) || _extractFrontmatterType(previous) === 'board';
    if (!wasBoard || _extractFrontmatterType(nextContent) === 'board') return;
    const error = new Error('既存のボードファイルをノート形式のMarkdownで上書きしようとしたため保存を中止しました');
    error.code = 'board_type_downgrade';
    throw error;
  }

  function _llmConfigShape() {
    return {
      providers: {
        gemini: { configured: false },
        anthropic: { configured: false },
        openai: { configured: false },
      },
    };
  }

  function _phaseUnsupported(feature, phase) {
    return {
      ok: false,
      unsupported: true,
      error: `${feature}はブラウザ版Meldex ${phase} 対象です。現在はフォルダ・ノート・シナリオ・ボードの基本操作を先に安定化しています。`,
    };
  }

  async function _textPreview(provider, filePath, maxChars) {
    const text = await provider.readText(filePath);
    const limit = Number(maxChars || 200000);
    if (text.length <= limit) return { content: text, truncated: false, length: text.length };
    return { content: text.slice(0, limit), truncated: true, length: text.length };
  }

  function _nowIso() {
    return new Date().toISOString();
  }

  function _randomId(prefix) {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    const random = Math.random().toString(16).slice(2);
    return `${prefix || 'id'}-${Date.now().toString(36)}-${random}`;
  }

  function _safeNamePart(value, fallback) {
    const text = String(value || fallback || 'item')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
    return (text || fallback || 'item').slice(0, 80);
  }

  function _decodePathPart(value) {
    try {
      return decodeURIComponent(String(value || ''));
    } catch {
      return String(value || '');
    }
  }

  function _safeId(value, field) {
    const id = _decodePathPart(value).trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error(`${field || 'id'} が不正です`);
    return id;
  }

  function _safeRelativeFile(value, field) {
    const raw = _decodePathPart(value).replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = raw.split('/').filter(Boolean);
    if (!parts.length || parts.some(part => part === '.' || part === '..')) throw new Error(`${field || 'file'} が不正です`);
    return parts.join('/');
  }

  function _jsonMaybeParse(value, fallback) {
    if (typeof value !== 'string') return value == null ? fallback : value;
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }

  function _providerObjectRevision(value) {
    const meta = value?.meta || value || {};
    return {
      id: String(meta.id || meta.provider_id || ''),
      rev: String(meta.rev || meta.revision || meta.etag || meta.content_hash || ''),
    };
  }

  // --- 共通ストレージ層への保存先解決(固有形式付随物廃止・管理データ一元化計画 Phase 4) ---
  //
  // gb-dropbox-management-root-resolver.js(現在接続中のルートが個人領域か
  // 参加中の共有ワークスペースかを判定する共通モジュール)へ委譲する。
  // fileops関連モジュール(アノテート・閲覧ロック)はここから呼ぶ。gb-file-lock-store.js /
  // gb-active-lock-store.js は別IIFEスコープのため、同じリゾルバーへ
  // window.MeldexDropboxManagementRootResolver 経由で直接アクセスする。

  async function _managementAdapterForProvider(provider, kind, targetPath) {
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!resolver) throw new Error('gb-dropbox-management-root-resolver.js が読み込まれていません');
    if (kind && typeof resolver.resolveTypedAdapterForProvider === 'function') {
      return resolver.resolveTypedAdapterForProvider(provider, kind, targetPath ? { targetPath } : undefined);
    }
    return resolver.resolveAdapterForProvider(provider, targetPath ? { targetPath } : undefined);
  }

  // --- 閲覧ロック(view-lock。固有形式付随物廃止・管理データ一元化計画 Phase 4) ---
  //
  // 旧実装: `_meldex/view-locks/<viewKeyのfnvハッシュ>.json` への直接読み書き。
  // 新実装: 共通ストレージ層(種別 view-locks、document_id はfnvハッシュ)。
  // 旧パスは読取フォールバックとしてのみ残す(移行はPhase 5)。

  const VIEW_LOCK_DIR = '_meldex/view-locks'; // 旧パス読取フォールバック専用(新規書込では使わない)

  function _viewLockDefault(viewKey) {
    return { view_key: viewKey, target_path: '', pane_id: '', target_kind: '', locked: 0, state: {}, locked_at: '', locked_by: '' };
  }

  async function _readViewLockRecord(provider, viewKey) {
    const docId = _fnvFileId(viewKey);
    const contract = window.MeldexSystemStorage;
    try {
      const adapter = await _managementAdapterForProvider(provider, contract.SystemStorageKind.VIEW_LOCKS, viewKey);
      const record = await adapter.load(contract.SystemStorageKind.VIEW_LOCKS, docId);
      if (record) return record.payload;
    } catch (error) {
      if (!(error instanceof contract.SystemStorageNotFoundError)) {
        // 共通ストレージ層が使えない場合も、旧パスへフォールバックして機能を維持する。
      }
    }
    const legacy = await _readJsonSafe(provider, _joinPath(VIEW_LOCK_DIR, docId + '.json'), null);
    return legacy && typeof legacy === 'object' ? legacy : _viewLockDefault(viewKey);
  }

  async function _writeViewLockRecord(provider, viewKey, entry) {
    const docId = _fnvFileId(viewKey);
    const adapter = await _managementAdapterForProvider(
      provider,
      window.MeldexSystemStorage.SystemStorageKind.VIEW_LOCKS,
      entry?.target_path || viewKey,
    );
    await adapter.save(window.MeldexSystemStorage.SystemStorageKind.VIEW_LOCKS, docId, entry);
    return entry;
  }

  async function _commitScenarioRenameTitle(provider, oldPath, newPath, snapshot, content, readSnapshot) {
    const original = new TextDecoder('utf-8', { ignoreBOM: true }).decode(snapshot.bytes);
    const changesTitle = original !== content;
    if (changesTitle && (!snapshot.etag || typeof provider.uploadBytesConditional !== 'function')) {
      throw new Error('題名の保存に必要な版の確認ができません');
    }
    if (newPath !== oldPath) await _moveEntry(provider, oldPath, newPath);
    if (!changesTitle) return null;
    try {
      const moved = await readSnapshot(newPath);
      if (!moved.etag) throw new Error('移動後の版を確認できないため題名を保存しません');
      if (new TextDecoder('utf-8', { ignoreBOM: true }).decode(moved.bytes) !== original) {
        const conflict = new Error('改名の間に文書が更新されたため題名の保存を中止しました');
        conflict.status = 409;
        throw conflict;
      }
      return await provider.uploadBytesConditional(newPath, new TextEncoder().encode(content), moved.etag);
    } catch (error) {
      let current;
      try { current = await readSnapshot(newPath); } catch (_) { /* 応答不明の時は保存済み内容を戻し書きしない。 */ }
      if (current && new TextDecoder('utf-8', { ignoreBOM: true }).decode(current.bytes) === content) {
        // 保存できた後に応答だけが切れた。同じ内容と版を確認して完了にする。
        return { rev: current.etag };
      }
      if (current && newPath !== oldPath) {
        let restored = false;
        try {
          // 内容は書き戻さない。保存拒否・競合時は同じファイルを元の名前へ戻し、他の人の編集を保つ。
          await _moveEntry(provider, newPath, oldPath);
          restored = true;
        } catch (_) { /* 戻せなければ実在する保全先をエラーへ添える。 */ }
        if (restored) throw error;
      } else if (current) {
        throw error;
      }
      error.detail = { ...(error.detail || {}), recovery_path: newPath, source_path: oldPath };
      error.message += `。ファイルは「${newPath}」に保全されています。接続後にフォルダツリーから開き直してください`;
      throw error;
    }
  }
  // シナリオ改名の保存処理ここまで

  // 注意: このIIFEはここでは閉じない。gb-data-access-dropbox-fileops-conflict-backups.js /
  // gb-data-access-dropbox-fileops-annotations.js / gb-data-access-dropbox-fileops-versions.js /
  // gb-data-access-dropbox-fileops-folder-versions.js / .part01.part02.js / .part02.js が
  // 同じ関数スコープの続きとして連結され、最後に .part02.js が `})();` で閉じる
  // (ファイル冒頭のコメント参照。既存の -folder-versions.js と同じ「継続ファイル」方式)。
/* Durable CAS journals; image records stay outside the legacy copy document. */
  const _CLOUD_COPY_COMPLETED_LIMIT = 512;
  const _cloudCopyFlights = new Map();
  const _cloudImageJournalDocumentId = 'cloud-created-image-identities';

  function _cloudCopyJournalDocumentId(operation) {
    return operation === 'created-cloud-image-identity' ? _cloudImageJournalDocumentId : undefined;
  }

  async function _readCloudCopyJournal(provider, operation, writeSession = null) {
    return _folderLinksStateForProvider(provider, _cloudCopyJournalDocumentId(operation), writeSession);
  }

  async function _updateCloudCopyJournal(provider, operation, updater, writeSession = null) {
    if (!writeSession) return _updateFolderLinksStateForProvider(provider, updater, _cloudCopyJournalDocumentId(operation));
    // Only live copies of the same provider/scope/document share this session.
    // Collect updates that are already waiting when the fresh base arrives;
    // each member completes only after the combined CAS has been acknowledged.
    const queue = writeSession.journalUpdates || (writeSession.journalUpdates = []);
    const pending = new Promise((resolve, reject) => queue.push({ updater, resolve, reject }));
    if (!writeSession.journalDraining) {
      writeSession.journalDraining = true;
      void Promise.resolve().then(async () => {
        try {
          while (queue.length) {
            let batch = null;
            const errors = new Map();
            try {
              const saved = await _updateFolderLinksStateForProvider(provider, state => {
                batch ||= queue.splice(0);
                errors.clear();
                let next = state, accepted = 0;
                for (const item of batch) {
                  try { next = item.updater(structuredClone(next)); accepted++; }
                  catch (error) { errors.set(item, error); }
                }
                if (!accepted) throw new Error('複製履歴の更新を適用できません');
                return next;
              }, _cloudCopyJournalDocumentId(operation), writeSession);
              for (const item of batch) {
                if (errors.has(item)) item.reject(errors.get(item));
                else item.resolve(saved);
              }
            } catch (error) {
              // A failure before the updater ran (for example an account
              // switch) still rejects the requests waiting for this write.
              batch ||= queue.splice(0);
              for (const item of batch) item.reject(errors.get(item) || error);
            }
          }
        } finally { writeSession.journalDraining = false; }
      });
    }
    return pending;
  }

  function _canonicalCloudCopyValue(value) {
    if (Array.isArray(value)) return value.map(_canonicalCloudCopyValue);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, _canonicalCloudCopyValue(value[key])]));
  }

  async function _cloudCopyDigest(scope, operation, payload) {
    const encoded = new TextEncoder().encode(JSON.stringify(_canonicalCloudCopyValue({ scope, operation, payload })));
    const bytes = await crypto.subtle.digest('SHA-256', encoded);
    return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
  }

  async function _cloudCopyIdentity(provider, operationId, operation, payload) {
    const scope = await _folderLinksManagementScope(provider);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const key = `${scope}\u0000${operationId}`;
    return { scope, fingerprint: await _cloudCopyDigest(scope, operation, payload), key,
      writeSession: _cloudCopyFlights.get(key)?.writeSession || null };
  }

  function _assertCloudCopyRecord(record, operationId, operation, identity) {
    if (!record) return;
    if (record.operation_id !== operationId || record.operation !== operation
        || record.scope_id !== identity.scope || record.fingerprint !== identity.fingerprint) {
      const error = new Error('同じ operation_id を異なるCloudファイル操作へ再利用できません');
      error.status = 409; error.meldexCode = 'operation_id_conflict';
      throw error;
    }
  }

  function _pruneCloudCopyOperations(operations) {
    const terminal = operations.filter(record => record.state === 'completed' || record.state === 'failed');
    const keep = new Set(terminal.slice(-_CLOUD_COPY_COMPLETED_LIMIT));
    return operations.filter(record => (record.state !== 'completed' && record.state !== 'failed')
      || keep.has(record));
  }

  async function _withCloudCopyFlight(provider, operationId, operation, payload, task) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    const previous = _cloudCopyFlights.get(identity.key);
    if (previous) {
      if (previous.fingerprint !== identity.fingerprint) {
        const error = new Error('同じ operation_id を異なるCloudファイル操作へ再利用できません');
        error.status = 409; error.meldexCode = 'operation_id_conflict';
        throw error;
      }
      return previous.promise;
    }
    const journalDocument = _cloudCopyJournalDocumentId(operation) || '';
    const peer = [..._cloudCopyFlights.values()].find(flight => flight.provider === provider
      && flight.scope === identity.scope && flight.journalDocument === journalDocument);
    const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
    const browserStorage = BrowserStorageProvider && provider instanceof BrowserStorageProvider;
    const writeSession = browserStorage ? null : (peer?.writeSession || {});
    identity.writeSession = writeSession;
    const promise = Promise.resolve().then(() => task(identity));
    const record = { fingerprint: identity.fingerprint, promise, writeSession, provider, scope: identity.scope, journalDocument };
    _cloudCopyFlights.set(identity.key, record);
    try { return await promise; }
    finally { if (_cloudCopyFlights.get(identity.key) === record) _cloudCopyFlights.delete(identity.key); }
  }

  async function _loadCloudCopyOperation(provider, operationId, operation, payload, identity = null) {
    const resolved = identity || await _cloudCopyIdentity(provider, operationId, operation, payload);
    const state = await _readCloudCopyJournal(provider, operation, resolved.writeSession);
    const record = _normalizeOutlinerOperations(state.outliner_operations)
      .find(row => row.operation_id === operationId) || null;
    _assertCloudCopyRecord(record, operationId, operation, resolved);
    return record;
  }

  async function _listPreparedCloudCopyOperations(provider, operation, limit = 50) {
    const bounded = Math.max(1, Math.min(50, Number(limit) || 50));
    const scope = await _folderLinksManagementScope(provider);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    return _normalizeOutlinerOperations(state.outliner_operations)
      .filter(record => (record.state === 'prepared' || record.state === 'awaiting_proof')
        && (!operation || record.operation === operation)
        && record.scope_id === scope)
      .slice(0, bounded)
      .map(record => structuredClone(record));
  }

  async function _listCompletedCloudCopyOperations(provider, operation, limit = 512) {
    const bounded = Math.max(1, Math.min(_CLOUD_COPY_COMPLETED_LIMIT, Number(limit) || 512));
    const scope = await _folderLinksManagementScope(provider);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    return _normalizeOutlinerOperations(state.outliner_operations)
      .filter(record => record.state === 'completed'
        && (!operation || record.operation === operation)
        && record.scope_id === scope)
      .slice(-bounded)
      .map(record => structuredClone(record));
  }

  async function _prepareCloudCopyOperation(provider, operationId, operation, payload, intent, identity = null) {
    const resolved = identity || await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = null;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeOutlinerOperations(state.outliner_operations);
      const previous = operations.find(row => row.operation_id === operationId) || null;
      _assertCloudCopyRecord(previous, operationId, operation, resolved);
      selected = previous || {
        operation_id: operationId, operation, fingerprint: resolved.fingerprint,
        scope_id: resolved.scope,
        state: intent?.operation_state === 'awaiting_proof' ? 'awaiting_proof' : 'prepared',
        intent: structuredClone(intent),
        saved_at: new Date().toISOString(),
      };
      return { ...state, outliner_operations: previous ? operations
        : _pruneCloudCopyOperations([...operations, selected]) };
    }, resolved.writeSession);
    return selected;
  }

  async function _updateCloudCopyIntent(provider, operationId, operation, payload, intent) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeOutlinerOperations(state.outliner_operations);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous || (previous.state !== 'prepared' && previous.state !== 'awaiting_proof')) {
        throw new Error('再開可能なCloudファイル操作履歴がありません');
      }
      const nextState = intent?.operation_state === 'proof_ready' ? 'prepared' : previous.state;
      operations[index] = {
        ...previous, state: nextState, intent: structuredClone(intent), saved_at: new Date().toISOString(),
      };
      return { ...state, outliner_operations: operations };
    }, identity.writeSession);
  }

  async function _failCloudCopyOperation(provider, operationId, operation, payload, reason) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeOutlinerOperations(state.outliner_operations);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous) throw new Error('再開可能なCloudファイル操作履歴がありません');
      if (previous.state === 'completed') return state;
      operations[index] = {
        ...previous, state: 'failed', failure_reason: String(reason || 'publish-failed'),
        saved_at: new Date().toISOString(),
      };
      return { ...state, outliner_operations: _pruneCloudCopyOperations(operations) };
    });
  }

  async function _rearmCloudCopyOperation(provider, operationId, operation, payload, publisherToken) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = null;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeOutlinerOperations(state.outliner_operations);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous) throw new Error('再開対象のCloudファイル操作履歴がありません');
      if (previous.state !== 'failed') {
        selected = previous;
        return state;
      }
      const intent = { ...previous.intent };
      delete intent.provider_id;
      delete intent.provider_rev;
      delete intent.sha256;
      delete intent.aftercare_in_progress;
      delete intent.aftercare_effects;
      intent.operation_state = 'awaiting_proof';
      intent.publisher_token = String(publisherToken || '');
      intent.claim_boundary = '';
      intent.aftercare_completed = [];
      selected = {
        ...previous, state: 'awaiting_proof', intent,
        failure_reason: '', saved_at: new Date().toISOString(),
      };
      operations[index] = selected;
      return { ...state, outliner_operations: operations };
    });
    return selected;
  }

  async function _completeCloudCopyOperation(provider, operationId, operation, payload, result) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = result;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeOutlinerOperations(state.outliner_operations);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous) throw new Error('prepared Cloudファイル操作履歴がありません');
      if (previous.state === 'completed') selected = previous.result;
      else {
        if (result?.ok !== true || result.operation_id !== operationId) throw new Error('Cloudファイル操作結果が不正です');
        operations[index] = { ...previous, state: 'completed', result: structuredClone(result),
          saved_at: new Date().toISOString() };
      }
      return { ...state, outliner_operations: _pruneCloudCopyOperations(operations) };
    }, identity.writeSession);
    return selected;
  }

  async function _runCloudCopyAftercare(provider, operationId, operation, payload, record, steps, checkpoint = null) {
    let intent = structuredClone(record.intent || {});
    const completed = new Set(Array.isArray(intent.aftercare_completed) ? intent.aftercare_completed : []);
    // 呼出元が対象形式から副作用なしと証明できる手順は、最初の保存へ完了をまとめる。
    for (const step of steps) {
      if (step.noop !== true) continue;
      completed.add(step.name);
      if (intent.aftercare_in_progress?.name === step.name) delete intent.aftercare_in_progress;
    }
    intent.aftercare_required = steps.map(step => step.name);
    intent.aftercare_completed = [...completed];
    // 最初の手順の開始と同時に必要な手順一覧を確定する。効果の実行前の保存は保つ。
    if (steps.every(step => completed.has(step.name))) {
      await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
    }
    for (const [stepIndex, step] of steps.entries()) {
      if (completed.has(step.name)) continue;
      const inProgress = intent.aftercare_in_progress || null;
      if (inProgress && inProgress.name !== step.name) throw new Error('Cloud aftercareの実行中stepが一致しません');
      let current = null;
      if (checkpoint) {
        current = await checkpoint();
        const expected = intent.aftercare_manifest_digest || intent.manifest_digest;
        if (expected && current.manifest_digest !== expected && !inProgress) {
          throw Object.assign(new Error('Cloud folderがaftercare前に変更されています'), { status: 409 });
        }
      }
      const effect = intent.aftercare_effects?.[step.name] || null;
      if (inProgress) {
        const before = String(inProgress.before_manifest_digest || '');
        const currentDigest = String(current?.manifest_digest || '');
        if (effect && currentDigest === String(effect.after_manifest_digest || '')) {
          completed.add(step.name);
          intent.aftercare_completed = [...completed];
          if (checkpoint) intent.aftercare_manifest_digest = currentDigest;
          delete intent.aftercare_in_progress;
          await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
          continue;
        }
        if (checkpoint && currentDigest !== before) {
          throw Object.assign(new Error('実行中Cloud aftercareの前後manifestを証明できません'), { status: 409 });
        }
      }
      if (!inProgress) {
        intent.aftercare_in_progress = { name: step.name,
          before_manifest_digest: String(current?.manifest_digest || '') };
        await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
      }
      await step.run();
      const after = checkpoint ? await checkpoint() : null;
      intent.aftercare_effects = { ...(intent.aftercare_effects || {}),
        [step.name]: {
          before_manifest_digest: String(intent.aftercare_in_progress?.before_manifest_digest || ''),
          after_manifest_digest: String(after?.manifest_digest || ''),
        } };
      completed.add(step.name);
      intent.aftercare_completed = [...completed];
      if (checkpoint) intent.aftercare_manifest_digest = after.manifest_digest;
      const next = steps.slice(stepIndex + 1).find(candidate => !completed.has(candidate.name));
      if (next) intent.aftercare_in_progress = { name: next.name,
        before_manifest_digest: String(after?.manifest_digest || '') };
      else delete intent.aftercare_in_progress;
      await _updateCloudCopyIntent(provider, operationId, operation, payload, intent);
    }
    return { ...record, intent };
  }

  window.MeldexCloudCopyOperationJournal = Object.freeze({
    withFlight: _withCloudCopyFlight,
    load: _loadCloudCopyOperation,
    listPrepared: _listPreparedCloudCopyOperations,
    listCompleted: _listCompletedCloudCopyOperations,
    prepare: _prepareCloudCopyOperation,
    updateIntent: _updateCloudCopyIntent,
    complete: _completeCloudCopyOperation,
    fail: _failCloudCopyOperation,
    rearm: _rearmCloudCopyOperation,
    runAftercare: _runCloudCopyAftercare,
  });
/* Stable identity copy transaction helpers. This continuation file is loaded
 * inside the gb-data-access-dropbox-fileops IIFE after the operation journal. */
  async function _freshProviderStat(provider, path, options = {}) {
    if (typeof provider?.refreshMetadata === 'function') {
      return options.skipMissingGuard ? provider.refreshMetadata(path, options) : provider.refreshMetadata(path);
    } else if (typeof provider?.statPathFresh === 'function') {
      return provider.statPathFresh(path);
    }
    const error = new Error('fresh provider identityを取得できないため安全に停止しました');
    error.status = 503; error.meldexCode = 'fresh_provider_identity_unavailable';
    throw error;
  }
  async function _providerObjectIdentity(provider, path, fallback, options) {
    const value = await _freshProviderStat(provider, path, options);
    return _providerObjectRevision(value);
  }
  async function _freshPathExists(provider, path) {
    return Boolean(await _freshProviderStat(provider, path, { skipMissingGuard: true }));
  }
  async function _freshWalkEntries(provider, path, limit = 1000) {
    if (typeof provider?.walkEntriesFresh !== 'function') {
      const error = new Error('fresh provider listingを取得できないため安全に停止しました');
      error.status = 503; error.meldexCode = 'fresh_provider_listing_unavailable';
      throw error;
    }
    return provider.walkEntriesFresh(path, { maxEntries: limit, maxPathBytes: 4 * 1024 * 1024 });
  }
  async function _freshDirectEntries(provider, path, limit = 1000) {
    const normalized = _normalizeFolderPath(path);
    return (await _freshWalkEntries(provider, normalized, limit))
      .filter(row => _dirname(row.path) === normalized)
      .map(row => ({ ...row, name: row.name || _basename(row.path), handle: row.handle || row }));
  }
  async function _readIdentityTextPreservingBytes(provider, path, options = {}) {
    let bytes = null;
    if (options.identitySnapshot && typeof provider?.getMetadata === 'function' && typeof provider?.readBytesIdentityFresh === 'function') {
      const expected = _providerObjectRevision(await provider.getMetadata(path));
      if (expected.id && expected.rev) {
        const snapshot = await provider.readBytesIdentityFresh(path), actual = _providerObjectRevision(snapshot);
        if (actual.id !== expected.id || actual.rev !== expected.rev) {
          throw Object.assign(new Error('複製元が更新されたため、再読込してから複製してください'), { status: 409, meldexCode: 'copy_source_changed' });
        }
        bytes = snapshot.bytes;
        if (!bytes) throw new Error('複製元の本文を確認できません');
      }
    }
    if (!bytes && typeof provider?.readBytesIdentityFresh === 'function') {
      const snapshot = await provider.readBytesIdentityFresh(path);
      const identity = _providerObjectRevision(snapshot);
      if (!snapshot?.bytes || !identity.id || !identity.rev) {
        throw Object.assign(new Error('本文とprovider identityの確認済み読込を利用できません'), {
          status: 503, meldexCode: 'strict_identity_readback_unavailable',
        });
      }
      bytes = snapshot.bytes;
    } else if (!bytes && typeof provider?.readBytesFresh === 'function') {
      bytes = (await provider.readBytesFresh(path, options))?.bytes || null;
    } else if (!bytes && typeof provider?.downloadAsFile === 'function') {
      bytes = new Uint8Array(await (await provider.downloadAsFile(path)).arrayBuffer());
    }
    if (bytes) return {
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), bytes,
    };
    return { text: await provider.readText(path), bytes: null };
  }
  function _isIdentityTextPath(path) {
    return /\.(?:md|mel-board|mel-scenario|mel-timer|mel-sheet|mel-form)$/i.test(String(path || ''));
  }
  function _cloudOrphanPayload(path, ownership, reason) {
    const providerId = ownership?.id || '';
    const providerRev = ownership?.rev || '';
    return {
      path, provider_id: providerId, provider_rev: providerRev,
      manifest_digest: '', proof: { provider_id: providerId, provider_rev: providerRev },
      reason,
    };
  }
  function _attachCloudOrphan(error, path, ownership, reason) {
    error.meldexOrphanStaging = _cloudOrphanPayload(path, ownership, reason);
    error.meldexCode = error.meldexCode || 'copy_staging_orphan_retained';
    return error;
  }
  async function _rollbackOwnedCloudCopy(provider, destPath, ownership) {
    const current = await _providerObjectIdentity(provider, destPath, null);
    if (!ownership?.id || !ownership?.rev || current.id !== ownership.id || current.rev !== ownership.rev) {
      const error = new Error('複製先が作成後に変更されたため自動補償を停止しました');
      error.status = 409; error.meldexCode = 'copy_rollback_ownership_conflict';
      throw error;
    }
    if (typeof provider.deletePathConditional !== 'function') {
      const error = new Error('revision条件付き削除を利用できないため自動補償を停止しました');
      error.status = 503; error.meldexCode = 'copy_rollback_strict_cas_unavailable';
      throw _attachCloudOrphan(error, destPath, ownership, 'strict_conditional_delete_unavailable');
    }
    try {
      await provider.deletePathConditional(destPath, ownership.rev);
    } catch (error) {
      if (Number(error?.status || 0) === 503) {
        throw _attachCloudOrphan(error, destPath, ownership, 'strict_conditional_delete_failed');
      }
      throw error;
    }
  }

  // IDを先に生成し、providerのcreate-only CASで保存してreadbackする。
  async function _copyFileWithNewIdentityTransaction(provider, sourcePath, destPath, isFile, options = {}) {
    if (!isFile) return { handled: false };
    if (!_isIdentityTextPath(destPath)) return { handled: false };
    const docIdentity = window.MeldexDocumentIdentity;
    const content = (await _readIdentityTextPreservingBytes(provider, sourcePath, {
      skipMissingGuard: options.includeFormContent === true && /\.mel-form$/i.test(sourcePath),
      identitySnapshot: options.includeFormContent === true && /\.mel-form$/i.test(sourcePath),
    })).text;
    const fmt = docIdentity?.formatForPath?.(destPath, content);
    if (!fmt) return { handled: false };
    const result = docIdentity.regenerateDocumentId(content, fmt);
    if (!result?.changed || !result?.documentId) throw new Error('複製先のdocument_idを生成できません');
    if (typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('create-only保存を利用できないため複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_create_cas_unavailable';
      throw error;
    }
    if (typeof provider?.movePathNoReplace !== 'function') {
      const error = new Error('atomic no-replace publishを利用できないため複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_move_cas_unavailable';
      throw error;
    }
    const nonce = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const stagingPath = _joinPath(_dirname(destPath), `.${_basename(destPath)}.meldex-copy-${nonce}.tmp`);
    let ownership = null;
    let published = false;
    try {
      const written = await provider.uploadBytesConditional(
        stagingPath, new TextEncoder().encode(result.text), null,
      );
      const uploaded = _providerObjectRevision(written);
      const identityReadback = uploaded.id && uploaded.rev
        && typeof provider.readBytesIdentityFresh === 'function';
      ownership = identityReadback ? uploaded : await _providerObjectIdentity(provider, stagingPath, written);
      if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
      let readback, latest;
      if (identityReadback) {
        const snapshot = await provider.readBytesIdentityFresh(stagingPath);
        readback = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes);
        latest = _providerObjectRevision(snapshot);
      } else {
        readback = (await _readIdentityTextPreservingBytes(provider, stagingPath)).text;
        latest = await _providerObjectIdentity(provider, stagingPath, null);
      }
      const readbackId = docIdentity.readDocumentId(readback, fmt);
      if (readback !== result.text || readbackId !== result.documentId
        || latest.id !== ownership.id || latest.rev !== ownership.rev) {
        throw new Error('複製先のidentity/revision readbackが一致しません');
      }
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({ provider_id: ownership.id,
          provider_rev: ownership.rev, manifest_digest: '', staging_path: stagingPath });
      }
      await provider.movePathNoReplace(stagingPath, destPath);
      published = true;
      const finalOwnership = await _providerObjectIdentity(provider, destPath, null, { skipMissingGuard: !!identityReadback });
      if (finalOwnership.id !== ownership.id || finalOwnership.rev !== ownership.rev) {
        throw new Error('atomic publish後のprovider ID/revisionが一致しません');
      }
      return {
        handled: true, ownership: finalOwnership,
        ...(options.includeFormContent === true && fmt === 'form'
          && new TextEncoder().encode(readback).byteLength <= 2 * 1024 * 1024
          ? { form_content: { path: destPath, content: readback, etag: finalOwnership.rev } } : {}),
        rollback: () => _rollbackOwnedCloudCopy(provider, destPath, ownership),
      };
    } catch (err) {
      if (ownership?.id && ownership?.rev) {
        await _rollbackOwnedCloudCopy(provider, published ? destPath : stagingPath, ownership);
      }
      throw err;
    }
  }

  async function _boundedCloudFolderManifest(provider, sourcePath, limit = 1000) {
    const rows = await _freshWalkEntries(provider, sourcePath, limit + 1);
    if (rows.length > limit) throw new Error('フォルダ複製の上限件数を超えています');
    return rows.map(row => ({
      path: row.path, kind: row.kind || row.handle?.kind || 'file', handle: row.handle || row,
    }));
  }

  async function _copyCloudManifestFile(provider, row, sourceRoot, destRoot) {
    const relative = row.path.slice(sourceRoot.length).replace(/^\/+/, '');
    const destPath = _joinPath(destRoot, relative);
    let bytes;
    let expectedText = null;
    if (_isIdentityTextPath(destPath)) {
      const sourceText = (await _readIdentityTextPreservingBytes(provider, row.path)).text;
      const fmt = window.MeldexDocumentIdentity?.formatForPath?.(destPath, sourceText);
      if (fmt) {
        const regenerated = window.MeldexDocumentIdentity.regenerateDocumentId(sourceText, fmt);
        if (!regenerated?.changed || !regenerated?.documentId) throw new Error('複製先のdocument_idを生成できません');
        expectedText = regenerated.text;
        bytes = new TextEncoder().encode(expectedText);
        if (bytes.byteLength > 8 * 1024 * 1024) throw new Error('identity対象textの複製上限を超えています');
      }
    }
    if (!bytes) {
      if (typeof provider?.copyPath !== 'function') throw new Error('binary streaming copyを利用できません');
      await provider.copyPath(row.path, destPath);
      const ownership = await _providerObjectIdentity(provider, destPath, null);
      if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
      return { path: destPath, ownership };
    }
    const written = await provider.uploadBytesConditional(destPath, bytes, null);
    const ownership = await _providerObjectIdentity(provider, destPath, written);
    if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
    if (expectedText != null
        && (await _readIdentityTextPreservingBytes(provider, destPath)).text !== expectedText) {
      await _rollbackOwnedCloudCopy(provider, destPath, ownership);
      throw new Error('複製先のidentity readbackが一致しません');
    }
    return { path: destPath, ownership };
  }

  async function _cloudFolderIdentityProof(provider, rootPath) {
    const root = await _providerObjectIdentity(provider, rootPath, null);
    if (!root.id) throw new Error('複製先folder IDを確認できません');
    const rows = [{ path: '', kind: 'directory', id: root.id, rev: '' }];
    for (const row of await _boundedCloudFolderManifest(provider, rootPath)) {
      const identity = await _providerObjectIdentity(provider, row.path, row.handle);
      if (!identity.id || (row.kind !== 'directory' && !identity.rev)) {
        throw new Error('複製先folder manifest identityを確認できません');
      }
      rows.push({ path: row.path.slice(rootPath.length), kind: row.kind,
        id: identity.id, rev: row.kind === 'directory' ? '' : identity.rev });
    }
    return { provider_id: root.id, provider_rev: '',
      manifest_digest: await _cloudCopyDigest('', 'manifest', rows) };
  }

  async function _rollbackOwnedCloudFolder(provider, files, directories) {
    const errors = [];
    for (const item of [...files].reverse()) {
      try { await _rollbackOwnedCloudCopy(provider, item.path, item.ownership); }
      catch (error) { errors.push(error); }
    }
    if (directories.some(item => !item.ownership?.rev)) {
      const root = directories[0];
      const orphanPayload = _cloudOrphanPayload(
        root.path, root.ownership, 'directory_revision_unavailable');
      if (errors.length) {
        errors[0].meldexOrphanStaging = orphanPayload;
        errors[0].meldexCode = errors[0].meldexCode || 'copy_staging_orphan_retained';
        throw errors[0];
      }
      const orphan = new Error('revision条件付きfolder削除を利用できないため孤立一時フォルダを保全しました');
      orphan.status = 503; orphan.meldexCode = 'copy_staging_orphan_retained';
      orphan.meldexOrphanStaging = orphanPayload;
      throw orphan;
    }
    for (const item of [...directories].reverse()) {
      try {
        const current = await _providerObjectIdentity(provider, item.path, null);
        const children = await _freshDirectEntries(provider, item.path);
        if (current.id !== item.ownership.id
            || (item.ownership.rev && current.rev !== item.ownership.rev) || children.length) {
          throw new Error('複製先フォルダが変更されたため自動補償を停止しました');
        }
        if (!item.ownership.rev || typeof provider.deletePathConditional !== 'function') {
          const orphan = new Error('revision条件付きfolder削除を利用できないため孤立一時フォルダを保全しました');
          orphan.status = 503; orphan.meldexCode = 'copy_staging_orphan_retained';
          orphan.meldexOrphanStaging = _cloudOrphanPayload(
            item.path, item.ownership, 'directory_revision_unavailable');
          throw orphan;
        }
        await provider.deletePathConditional(item.path, item.ownership.rev);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  }

  async function _copyFolderWithIdentityTransaction(provider, sourcePath, destPath, isDirectory, options = {}) {
    if (!isDirectory) return { handled: false };
    if (typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('create-only保存を利用できないためフォルダ複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_create_cas_unavailable';
      throw error;
    }
    const manifest = await _boundedCloudFolderManifest(provider, sourcePath);
    const nonce = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const stagingPath = _joinPath(_dirname(destPath), `.${_basename(destPath)}.meldex-copy-${nonce}.tmp`);
    let files = [];
    let directories = [];
    let published = false;
    try {
      if (await _freshPathExists(provider, stagingPath) || await _freshPathExists(provider, destPath)) {
        throw new Error('複製先または一時保存先が既に存在します');
      }
      await _directoryHandle(provider, stagingPath, true);
      const rootOwnership = await _providerObjectIdentity(provider, stagingPath, null);
      if (!rootOwnership.id) throw new Error('複製先folder IDを確認できません');
      directories.push({ path: stagingPath, ownership: rootOwnership });
      for (const row of manifest) {
        const relative = row.path.slice(sourcePath.length).replace(/^\/+/, '');
        const target = _joinPath(stagingPath, relative);
        if (row.kind === 'directory') {
          await _directoryHandle(provider, target, true);
          const ownership = await _providerObjectIdentity(provider, target, null);
          if (!ownership.id) throw new Error('複製先folder IDを確認できません');
          directories.push({ path: target, ownership });
        } else {
          files.push(await _copyCloudManifestFile(provider, row, sourcePath, stagingPath));
        }
      }
      const stagingProof = await _cloudFolderIdentityProof(provider, stagingPath);
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({ ...stagingProof, staging_path: stagingPath });
      }
      if (typeof provider?.movePathNoReplace !== 'function') throw new Error('atomic no-replace folder publishを利用できません');
      if (await _freshPathExists(provider, destPath)) throw new Error('複製先が同時に作成されました');
      await provider.movePathNoReplace(stagingPath, destPath);
      published = true;
      const rebind = async item => {
        const path = destPath + item.path.slice(stagingPath.length);
        const current = await _providerObjectIdentity(provider, path, null);
        const isFile = Boolean(item.ownership.rev);
        if (current.id !== item.ownership.id || (isFile && current.rev !== item.ownership.rev)) {
          throw new Error('atomic publish後のprovider ID/revisionが一致しません');
        }
        return { path, ownership: current };
      };
      files = await Promise.all(files.map(rebind));
      directories = await Promise.all(directories.map(rebind));
      const finalProof = await _cloudFolderIdentityProof(provider, destPath);
      if (finalProof.provider_id !== stagingProof.provider_id
          || finalProof.manifest_digest !== stagingProof.manifest_digest) {
        throw new Error('atomic publish後のfolder manifestが一致しません');
      }
      return {
        handled: true, ownership: directories[0]?.ownership || null,
        manifest_digest: finalProof.manifest_digest,
        rollback: () => _rollbackOwnedCloudFolder(provider, files, directories),
      };
    } catch (error) {
      if (published) {
        files = files.map(item => ({ ...item, path: destPath + item.path.slice(stagingPath.length) }));
        directories = directories.map(item => ({ ...item, path: destPath + item.path.slice(stagingPath.length) }));
      }
      try {
        await _rollbackOwnedCloudFolder(provider, files, directories);
      } catch (rollbackError) {
        if (rollbackError?.meldexOrphanStaging) {
          error.meldexOrphanStaging = rollbackError.meldexOrphanStaging;
          error.meldexCode = error.meldexCode || rollbackError.meldexCode;
        } else {
          throw rollbackError;
        }
      }
      throw error;
    }
  }

  async function _copyPathWithIdentityTransaction(provider, sourcePath, destPath, kind, options = {}) {
    if (kind === 'directory') {
      return _copyFolderWithIdentityTransaction(provider, sourcePath, destPath, true, options);
    }
    const identityCopy = await _copyFileWithNewIdentityTransaction(
      provider, sourcePath, destPath, true, options,
    );
    if (identityCopy.handled) return identityCopy;
    if (typeof provider?.copyPath !== 'function' || typeof provider?.movePathNoReplace !== 'function') {
      throw new Error('atomic binary copyを利用できません');
    }
    const nonce = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const stagingPath = _joinPath(_dirname(destPath), `.${_basename(destPath)}.meldex-copy-${nonce}.tmp`);
    await provider.copyPath(sourcePath, stagingPath);
    const ownership = await _providerObjectIdentity(provider, stagingPath, null);
    if (!ownership.id || !ownership.rev) throw new Error('binary copyのprovider ID/revisionを確認できません');
    try {
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({ provider_id: ownership.id,
          provider_rev: ownership.rev, manifest_digest: '', staging_path: stagingPath });
      }
      await provider.movePathNoReplace(stagingPath, destPath);
      const published = await _providerObjectIdentity(provider, destPath, null);
      if (published.id !== ownership.id || published.rev !== ownership.rev) {
        throw new Error('binary copyのatomic publish結果が一致しません');
      }
      return { handled: true, ownership: published,
        rollback: () => _rollbackOwnedCloudCopy(provider, destPath, published) };
    } catch (error) {
      await _rollbackOwnedCloudCopy(provider, stagingPath, ownership);
      throw error;
    }
  }
/* gb-data-access-dropbox-fileops-conflict-backups.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される
 * 継続ファイル。IIFEはここでは開かない・閉じない。詳細は core.js 冒頭コメント参照)。
 *
 * 固有形式付随物廃止・管理データ一元化計画 Phase 0 監査ノート§5「切り出し範囲の
 * 決定」の②競合バックアップクラスタ(Dropbox自身の競合コピーの検出・
 * バックアップ)。
 *
 * 競合バックアップはファイル／フォルダ内容を管理レコードへ埋め込み、
 * `SystemStorageKind.CONFLICT_BACKUPS` へ保存する。ユーザーの保存場所に
 * `_meldex/conflict-backups` を新規作成・更新しない。
 */

function _isDropboxConflictName(name) {
  const normalized = String(name || '').toLowerCase();
  return /\([^)]*\bconflicted\s+copy\b[^)]*\)(?:\.[^.]*)?$/i.test(normalized)
    || /\([^)]*競合[^)]*コピー[^)]*\)(?:\.[^.]*)?$/.test(normalized);
}

function _originalPathForConflict(conflictPath) {
  const normalized = _normalizeFolderPath(conflictPath);
  const name = _basename(normalized);
  const match = /^(.*)\s+\((?:[^)]*conflicted\s+copy[^)]*|[^)]*競合[^)]*コピー[^)]*)\)(\.[^.]*)?$/i.exec(name);
  if (!match) return '';
  const originalName = `${match[1]}${match[2] || ''}`.trim();
  if (!originalName) return '';
  return _joinPath(_dirname(normalized), originalName);
}

function _conflictBackupStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function _bytesToManagedBase64(bytes) {
  let binary = '';
  const data = new Uint8Array(bytes || []);
  for (let offset = 0; offset < data.length; offset += 0x8000) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function _conflictObject(provider, sourcePath, snapshot = null) {
  const normalized = _normalizeFolderPath(sourcePath);
  if (snapshot && _normalizeFolderPath(snapshot.path) === normalized) {
    return {
      type: 'file',
      name: _basename(normalized),
      bytes_base64: _bytesToManagedBase64(snapshot.bytes),
    };
  }
  const entry = await _resolveEntryHandle(provider, normalized);
  if (!entry) return null;
  if (entry.kind === 'file') {
    const file = await entry.handle.getFile();
    return {
      type: 'file',
      name: _basename(normalized),
      bytes_base64: _bytesToManagedBase64(await file.arrayBuffer()),
    };
  }
  const children = [];
  for (const child of await _listDirectoryEntries(provider, normalized)) {
    children.push(await _conflictObject(provider, child.path || _joinPath(normalized, child.name)));
  }
  return { type: 'folder', name: _basename(normalized), children: children.filter(Boolean) };
}

async function _backupConflictSide(provider, kind, sourcePath, stamp, snapshot = null) {
  const normalized = _normalizeFolderPath(sourcePath);
  if (!normalized || !await _pathExists(provider, normalized)) return '';
  const adapter = await _managementAdapterForProvider(
    provider,
    window.MeldexSystemStorage.SystemStorageKind.CONFLICT_BACKUPS,
    normalized,
  );
  const documentId = `${_fnvFileId(normalized)}-${_randomId('c').replace(/[^a-z0-9]/gi, '').slice(-12)}`;
  await adapter.save(window.MeldexSystemStorage.SystemStorageKind.CONFLICT_BACKUPS, documentId, {
    kind,
    original_relative_path: normalized,
    created_at: stamp || _conflictBackupStamp(),
    object: await _conflictObject(provider, normalized, snapshot),
  });
  return `${window.MeldexSystemStorage.SystemStorageKind.CONFLICT_BACKUPS}/${documentId}`;
}

async function _conflictSnapshotSha256(bytes) {
  if (!globalThis.crypto?.subtle?.digest) {
    const error = new Error('競合世代の安全なhash確認に対応していません');
    error.status = 503;
    error.code = 'strict_cas_unavailable';
    throw error;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', view));
  return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
}

async function _readConflictSnapshot(provider, path) {
  if (typeof provider?.readBytesFresh !== 'function' || typeof provider?.uploadBytesConditional !== 'function') {
    const error = new Error('競合世代を固定する条件付き保存に対応していません');
    error.status = 503;
    error.code = 'strict_cas_unavailable';
    throw error;
  }
  const read = await provider.readBytesFresh(path);
  const bytes = read?.bytes instanceof Uint8Array ? read.bytes.slice() : new Uint8Array(read?.bytes || []);
  const revision = String(read?.revision || read?.rev || '').trim();
  if (!revision) {
    const error = new Error('競合ファイルの現在世代を確認できません');
    error.status = 503;
    error.code = 'strict_cas_unavailable';
    throw error;
  }
  return { path, bytes, revision, sha256: await _conflictSnapshotSha256(bytes) };
}

function _resolvedConflictTombstone(bytes) {
  try {
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return payload?.meldex_resolved_conflict === 1 ? payload : null;
  } catch {
    return null;
  }
}

function _conflictSnapshotPreview(snapshot, maxChars) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(snapshot?.bytes || new Uint8Array()); }
  catch { return { content: '', truncated: false, length: 0 }; }
  const limit = Number(maxChars || 200000);
  return {
    content: text.length <= limit ? text : text.slice(0, limit),
    truncated: text.length > limit,
    length: text.length,
  };
}

async function _retireResolvedConflict(provider, snapshot, action, backupPath) {
  const markerBytes = new TextEncoder().encode(JSON.stringify({
    meldex_resolved_conflict: 1,
    resolved_at: new Date().toISOString(),
    action: String(action || ''),
    source_revision: snapshot.revision,
    source_sha256: snapshot.sha256,
    backup_path: String(backupPath || ''),
  }));
  const markerSha256 = await _conflictSnapshotSha256(markerBytes);
  const marked = await provider.uploadBytesConditional(snapshot.path, markerBytes, snapshot.revision);
  const markerRevision = String(marked?.revision || marked?.rev || '').trim();
  if (!markerRevision) {
    const error = new Error('競合コピー退役後の世代を確認できません');
    error.status = 503;
    error.code = 'strict_cas_unavailable';
    throw error;
  }

  const hiddenName = `.${_safeNamePart(_basename(snapshot.path), 'conflict')}.meldex-resolved-${_randomId('r').replace(/[^a-z0-9]/gi, '')}.json`;
  const hiddenPath = _joinPath(_dirname(snapshot.path), hiddenName);
  try {
    await provider.movePath(snapshot.path, hiddenPath);
    const moved = await _readConflictSnapshot(provider, hiddenPath);
    if (moved.sha256 !== markerSha256) {
      let recoveryPath = hiddenPath;
      try {
        await provider.movePath(hiddenPath, snapshot.path);
        recoveryPath = snapshot.path;
      } catch {}
      const error = new Error('競合コピーが解消処理中に更新されました。新しい世代は上書きしていません');
      error.status = 409;
      error.code = 'conflict_generation_changed';
      error.recoveryPath = recoveryPath;
      throw error;
    }
    await provider.deletePath(hiddenPath);
    return { removed_path: snapshot.path, cleanup_pending: false };
  } catch (error) {
    if (error?.code === 'conflict_generation_changed') throw error;
    // CAS済みmarkerは元内容を管理backupへ移したことを示す。cleanupに失敗しても
    // markerを競合として再提示せず、利用者データを無条件deleteしない。
    return { removed_path: snapshot.path, cleanup_pending: true };
  }
}
/* gb-data-access-dropbox-fileops-annotations.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される
 * 継続ファイル。IIFEはここでは開かない・閉じない。詳細は core.js 冒頭コメント参照)。
 *
 * 固有形式付随物廃止・管理データ一元化計画 Phase 0 監査ノート§5「切り出し範囲の
 * 決定」の③アノテートクラスタ。Phase 4でこのクラスタを実際に共通ストレージ層
 * (gb-system-storage.js、種別 annotations)へ載せ替える。
 *
 * ## 保存先の変更
 *
 * 旧: `_events/annotations/<id>.json` への直接読み書き。
 * 新: 共通ストレージ層(document_id = アノテートid)。個人領域は `/MeldexSettings/system/v1`、
 *     参加中の共有ワークスペースに接続している場合は `<ワークスペース>/MeldexShare/system/v1`
 *     (gb-dropbox-management-root-resolver.js が判定)。
 *
 * 旧パスは読取フォールバックとしてのみ残す(移行はPhase 5。新規の書込は一切
 * 旧パスへ行わない)。SystemStorage上の削除は対象scope/revisionを一意に確定し、
 * CAS tombstoneとして保持する。旧パスだけに存在するrecordのみ旧削除経路を使う。
 */

const ANNOTATION_DIR = '_events/annotations'; // 旧パス読取フォールバック専用(新規書込では使わない)
const ANNOTATION_EXT_KEYS = [
  'target_kind', 'target_ref', 'target_file_name', 'target_snapshot',
  'orphan', 'orphaned_at', 'resolved', 'thread_parent_id', 'body',
  'copied_to_refs', 'monitor_id', 'monitor_w', 'monitor_h',
  'desktop_x', 'desktop_y', 'width', 'height', 'always_on_top',
  'z_order', 'collapsed', 'last_seen_at',
];
const ANNOTATION_UPDATE_KEYS = [
  'data', 'color', 'opacity', 'shape', 'type',
  ...ANNOTATION_EXT_KEYS,
];

function _annotationTargetResolver() {
  const resolver = window.MeldexCloudAnnotationTargetResolver;
  if (!resolver) throw new Error('gb-cloud-annotation-target-resolver.js が読み込まれていません');
  return resolver;
}

async function _migrateAnnotationStoredRecord(provider, adapter, docId) {
  const contract = window.MeldexSystemStorage;
  const boundary = adapter?.describe?.().boundary;
  if (!boundary) throw new Error('アノテートのDropbox adapter boundaryを確認できません');
  return _annotationTargetResolver().migrateRecord({
    provider, adapter, boundary, kind: contract.SystemStorageKind.ANNOTATIONS,
    documentId: docId, operationId: `annotation-lazy-migrate:${docId}`,
  });
}

function _annotationPath(id) {
  return _joinPath(ANNOTATION_DIR, _safeId(id, 'annotation id') + '.json');
}

function _annotationJsonField(value, fallback) {
  const parsed = _jsonMaybeParse(value, null);
  if (parsed && typeof parsed === 'object') return parsed;
  if (value && typeof value !== 'string') return value;
  return fallback;
}

function _annotationFlag(value) {
  if (value === true || value === 1 || value === '1') return 1;
  if (String(value || '').toLowerCase() === 'true') return 1;
  return 0;
}

function _currentUserName(body) {
  const fromBody = String(body?.user || '').trim();
  if (fromBody) return fromBody;
  try {
    const username = typeof getUsername === 'function' ? getUsername() : '';
    if (username) return username;
  } catch {}
  return 'anonymous';
}

function _annotationRow(record) {
  const out = { ...(record || {}) };
  out.id = String(out.id || '');
  out.data = typeof out.data === 'string'
    ? out.data
    : JSON.stringify(out.data && typeof out.data === 'object' ? out.data : {}, null, 0);
  if (out.target_ref && typeof out.target_ref !== 'string') out.target_ref = JSON.stringify(out.target_ref, null, 0);
  if (out.copied_to_refs && typeof out.copied_to_refs !== 'string') out.copied_to_refs = JSON.stringify(out.copied_to_refs, null, 0);
  out.orphan = _annotationFlag(out.orphan);
  out.resolved = _annotationFlag(out.resolved);
  out.created = out.created || out.created_at || '';
  out.modified = out.modified || out.modified_at || out.created;
  out.created_at = out.created_at || out.created;
  out.modified_at = out.modified_at || out.modified;
  return out;
}

function _mergeAnnotationRecord(existing, body, options) {
  const now = options?.now || _nowIso();
  const record = { ...(existing || {}) };
  if (!record.id) record.id = options?.id || _randomId('ann');
  if (!record.created) record.created = now;
  if (!record.created_at) record.created_at = record.created;
  record.modified = now;
  record.modified_at = now;
  if (!record.target_path && body?.target_path) record.target_path = _normalizeFolderPath(body.target_path);
  if (!record.target_id && record.target_path) record.target_id = _fnvFileId(record.target_path);
  if (!record.user) record.user = _currentUserName(body);
  if (body && Object.prototype.hasOwnProperty.call(body, 'target_path')) {
    record.target_path = _normalizeFolderPath(body.target_path || '');
    record.target_id = body.target_id || (record.target_path ? _fnvFileId(record.target_path) : '');
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'target_id')) record.target_id = String(body.target_id || '');
  if (body && Object.prototype.hasOwnProperty.call(body, 'type')) record.type = String(body.type || 'stroke');
  if (body && Object.prototype.hasOwnProperty.call(body, 'shape')) record.shape = String(body.shape || '');
  if (body && Object.prototype.hasOwnProperty.call(body, 'data')) record.data = _annotationJsonField(body.data, {});
  if (body && Object.prototype.hasOwnProperty.call(body, 'color')) record.color = String(body.color || '#ffeb3b');
  if (body && Object.prototype.hasOwnProperty.call(body, 'opacity')) record.opacity = Number(body.opacity == null ? 1 : body.opacity);
  if (body && Object.prototype.hasOwnProperty.call(body, 'user')) record.user = _currentUserName(body);
  ANNOTATION_EXT_KEYS.forEach((key) => {
    if (!body || !Object.prototype.hasOwnProperty.call(body, key)) return;
    if (key === 'target_ref' || key === 'copied_to_refs') record[key] = _annotationJsonField(body[key], key === 'copied_to_refs' ? [] : null);
    else if (key === 'orphan' || key === 'resolved') record[key] = _annotationFlag(body[key]);
    else record[key] = body[key];
  });
  if (!record.type) record.type = 'stroke';
  if (record.data == null) record.data = {};
  if (!record.color) record.color = '#ffeb3b';
  if (record.opacity == null || !Number.isFinite(Number(record.opacity))) record.opacity = 1;
  return record;
}

// --- 保存(共通ストレージ層。固有形式付随物廃止・管理データ一元化計画 Phase 4) ---
//
// 書込は record.target_path から個人/共有ワークスペースの管理スコープを解決する。
// 一方、idしか受け取らない読取・削除と全件一覧は書込先スコープを一意に特定
// できないため、resolveManagementScopesForProvider が返す全スコープ(接続中
// ルート + 登録ソース由来の共有ワークスペース)を集約して、書込先と読取・
// 削除先が分裂しないようにする(個人Vault接続のまま共有ソースの文書へアノテートを
// 付けた場合、共有管理領域に保存されたそのアノテートを同じセッションで読めること)。

async function _annotationScopes(provider) {
  const resolver = window.MeldexDropboxManagementRootResolver;
  if (!resolver || typeof resolver.resolveManagementScopesForProvider !== 'function') {
    throw new Error('gb-dropbox-management-root-resolver.js が読み込まれていません');
  }
  return resolver.resolveManagementScopesForProvider(provider);
}

function _annotationUnavailable(error, operation) {
  if (error?.status === 409 || error?.status === 410 || error?.status === 503) return error;
  const wrapped = new Error(`アノテートSystemStorageの${operation}に失敗しました`);
  wrapped.status = 503; wrapped.code = 'annotation_storage_unavailable'; wrapped.cause = error;
  return wrapped;
}

function _annotationDeleted(record) {
  return record?.deleted === true || record?.tombstone === true
    || String(record?.state || '') === 'deleted' || String(record?.status || '') === 'tombstoned';
}

async function _findAnnotationRecordsById(provider, docId) {
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  let scopes;
  try { scopes = await _annotationScopes(provider); } catch (error) { throw _annotationUnavailable(error, 'scope解決'); }
  const matches = [];
  for (const scope of scopes) {
    let stored;
    try { stored = await scope.adapter.load(kind, docId); } catch (error) { throw _annotationUnavailable(error, '読込'); }
    if (stored) matches.push({ scope, stored });
  }
  if (matches.length > 1) {
    const error = new Error('同じアノテートIDが複数の管理スコープに存在します');
    error.status = 409; error.code = 'annotation_scope_ambiguous'; throw error;
  }
  return matches;
}

async function _readAnnotationRecord(provider, id, targetPathHint) {
  const docId = _safeId(id, 'annotation id');
  const contract = window.MeldexSystemStorage;
  const hint = _normalizeFolderPath(targetPathHint || '');
  if (hint) {
    let scope; let stored;
    try { scope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, hint); }
    catch (error) { throw _annotationUnavailable(error, 'scope解決'); }
    try { stored = await scope.adapter.load(contract.SystemStorageKind.ANNOTATIONS, docId); }
    catch (error) { throw _annotationUnavailable(error, '読込'); }
    if (stored) {
      const migrated = await _migrateAnnotationStoredRecord(provider, scope.adapter, docId);
      return migrated.record?.payload && typeof migrated.record.payload === 'object' ? migrated.record.payload : null;
    }
    const legacy = await _readJsonSafe(provider, _annotationPath(docId), null);
    return legacy && typeof legacy === 'object' ? legacy : null;
  }
  const matches = await _findAnnotationRecordsById(provider, docId);
  if (matches.length === 1) {
    const migrated = await _migrateAnnotationStoredRecord(provider, matches[0].scope.adapter, docId);
    return migrated.record?.payload && typeof migrated.record.payload === 'object' ? migrated.record.payload : null;
  }
  const legacy = await _readJsonSafe(provider, _annotationPath(docId), null);
  return legacy && typeof legacy === 'object' ? legacy : null;
}

async function _writeAnnotationRecord(provider, record, options = {}) {
  const docId = _safeId(record.id, 'annotation id');
  const adapter = await _managementAdapterForProvider(
    provider,
    window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS,
    record.target_path || record.path || '',
  );
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  let saveOptions;
  if (options.expectedModified) {
    let current = await adapter.load(kind, docId);
    if (!current) {
      const legacy = await _readJsonSafe(provider, _annotationPath(docId), null);
      if (legacy && _annotationRow(legacy).modified === options.expectedModified) {
        // Retain the legacy source and claim an absent common-store slot first.
        // A retry can then edit that same snapshot with the normal CAS guard.
        await adapter.save(kind, docId, legacy, { expectedRevision: null });
        current = await adapter.load(kind, docId);
      }
    }
    if (!current || _annotationRow(current.payload || {}).modified !== options.expectedModified) {
      const error = new Error('他の画面で更新されたためアノテートを変更できません');
      error.status = 409; throw error;
    }
    saveOptions = { expectedRevision: current.revision };
  }
  if (!record.target_identity) {
    record = await _annotationTargetResolver().prepareWrite({
      provider, adapter, boundary: adapter.describe().boundary, record,
      operationId: `annotation-write:${docId}`,
    });
  }
  const resolver = _annotationTargetResolver();
  const [written, indexBase] = await Promise.allSettled([
    adapter.save(kind, docId, record, saveOptions),
    adapter.load(kind, resolver.INDEX_ID),
  ]);
  // Both operations must finish even when one fails: a retry must not race
  // a write still running from the previous request.
  if (written.status === 'rejected') throw written.reason;
  if (indexBase.status === 'rejected') throw indexBase.reason;
  const migrated = await _migrateAnnotationStoredRecord(provider, adapter, docId);
  await resolver.indexUpsert(adapter, kind, migrated.record?.payload || record, { baseRecord: indexBase.value });
  return migrated.record?.payload || record;
}

// 履歴復元では、削除記録を通常の読込・移行へ渡さない。削除記録は残したまま
// 読んだ版を条件に復元するので、取り消し後の他画面の更新を上書きしない。
async function _restoreAnnotationRecord(provider, body) {
  const id = _safeId(body.id, 'annotation id');
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, body.target_path || '');
  const matches = await _findAnnotationRecordsById(provider, id);
  const match = matches[0];
  const current = match?.stored || null;
  const existing = current?.payload || null;
  const reject = () => { const error = new Error('他の画面で更新されたためアノテートを復元できません'); error.status = 409; throw error; };
  if (match && match.scope.adapter.describe().boundary !== adapter.describe().boundary) reject();
  if (body.expected_absent && existing && !_annotationDeleted(existing)) reject();
  if (body.expected_modified && (!existing || _annotationDeleted(existing) || existing.modified !== body.expected_modified)) reject();
  const record = _mergeAnnotationRecord(existing, body, { id, now: _nowIso() });
  if (body.created) { record.created = body.created; record.created_at = body.created_at || body.created; }
  if (body.modified) { record.modified = body.modified; record.modified_at = body.modified_at || body.modified; }
  delete record.tombstone; delete record.deleted; delete record.deleted_at;
  if (record.state === 'deleted') delete record.state;
  if (record.status === 'tombstoned') delete record.status;
  await adapter.save(kind, id, record, { expectedRevision: current?.revision || null });
  const migrated = await _migrateAnnotationStoredRecord(provider, adapter, id);
  await _annotationTargetResolver().indexUpsert(adapter, kind, migrated.record?.payload || record);
  return { ok: true, id };
}

// created-image-identity aftercare(gb-created-image-identity-aftercare.js)が
// identity claimと同じ保留/復帰の対象へアノテート書込みを含められるようにする登録。
// 素のオブジェクトへの代入のみで行い、2ファイル間の読込順に依存しない
// (aftercare側は実行時にこのレジストリを参照するため、このファイルが
// aftercare側より先に読み込まれても後に読み込まれても問題ない)。
window.MeldexCreatedImageIdentityAftercarePendingWriters = window.MeldexCreatedImageIdentityAftercarePendingWriters || {};
window.MeldexCreatedImageIdentityAftercarePendingWriters['annotation-record'] = (provider, payload) => _writeAnnotationRecord(provider, payload);

async function _deleteAnnotationRecordFully(provider, id, options = {}) {
  const docId = _safeId(id, 'annotation id');
  const contract = window.MeldexSystemStorage;
  const matches = await _findAnnotationRecordsById(provider, docId);
  if (matches.length === 1) {
    const match = matches[0];
    if (options.expectedModified && _annotationRow(match.stored.payload || {}).modified !== options.expectedModified) {
      const error = new Error('他の画面で更新されたためアノテートを削除できません');
      error.status = 409; throw error;
    }
    const tombstoned = await _annotationTargetResolver().tombstoneStoredRecord({
      adapter: match.scope.adapter, kind: contract.SystemStorageKind.ANNOTATIONS,
      documentId: docId, expectedRevision: match.stored.revision,
    });
    await _annotationTargetResolver().indexTombstone(
      match.scope.adapter, contract.SystemStorageKind.ANNOTATIONS, tombstoned.payload,
    );
    return;
  }
  const legacy = await _readJsonSafe(provider, _annotationPath(docId), null);
  if (options.expectedModified && (!legacy || _annotationRow(legacy).modified !== options.expectedModified)) {
    const error = new Error('他の画面で更新されたためアノテートを削除できません');
    error.status = 409; throw error;
  }
  if (legacy) await provider.deletePath(_annotationPath(docId));
}

async function _coverAnnotationIndexBatch(provider, scope, kind) {
  const resolver = _annotationTargetResolver();
  const coverage = await resolver.indexCoverage(scope.adapter, kind);
  if (typeof scope.adapter.listDocumentHeaders !== 'function'
      || typeof scope.adapter.documentCollectionGeneration !== 'function') {
    throw _annotationUnavailable(new Error('metadata generation API unavailable'), '索引coverage確認');
  }
  const generation = await scope.adapter.documentCollectionGeneration(kind, {
    excludeDocumentIds: [resolver.INDEX_ID],
  });
  if (coverage.complete && coverage.revision === generation) return coverage;
  const page = await scope.adapter.listDocumentHeaders(kind, { cursor: coverage.cursor, limit: 50 });
  const rows = [];
  for (const header of page.entries || []) {
    if (header.documentId === resolver.INDEX_ID) continue;
    const stored = await scope.adapter.load(kind, header.documentId);
    if (!stored?.payload) continue;
    if (_annotationDeleted(stored.payload)) { rows.push(stored.payload); continue; }
    const migrated = await _migrateAnnotationStoredRecord(provider, scope.adapter, header.documentId);
    if (migrated.record?.payload) rows.push(migrated.record.payload);
  }
  let complete = page.complete === true;
  if (complete) {
    const readbackGeneration = await scope.adapter.documentCollectionGeneration(kind, {
      excludeDocumentIds: [resolver.INDEX_ID],
    });
    complete = readbackGeneration === generation;
  }
  const next = { cursor: page.cursor || '', revision: generation, complete };
  await resolver.indexCoverBatch(scope.adapter, kind, rows, next);
  return next;
}

async function _ensureAnnotationIndexCoverage(provider, scope, kind) {
  // A normal first read can require several 50-record pages, followed by a
  // second pass after legacy migration changes the collection generation.
  // Finish that work before reporting a startup failure. Bound the work and
  // stop on stalled coverage; storage/CAS errors still propagate unchanged.
  const seen = new Set();
  let coverage;
  for (let batch = 0; batch < 200; batch++) {
    coverage = await _coverAnnotationIndexBatch(provider, scope, kind);
    if (coverage.complete) return coverage;
    const progress = JSON.stringify([coverage.cursor, coverage.revision]);
    if (seen.has(progress)) break;
    seen.add(progress);
  }
  return coverage;
}

async function _listAnnotationRecords(provider, query) {
  const contract = window.MeldexSystemStorage;
  const records = [];
  const seenIds = new Set();
  const scopeOwnersById = new Map();
  let scopes;
  try { scopes = await _annotationScopes(provider); } catch (error) { throw _annotationUnavailable(error, 'scope解決'); }
  for (const scope of scopes) {
    let stored = [];
    let knownIds = null;
    try {
      const kind = contract.SystemStorageKind.ANNOTATIONS;
      if (query && (query.bulk || query.annId || query.targetId || query.targetPath)) {
        const coverage = await _ensureAnnotationIndexCoverage(provider, scope, kind);
        if (!coverage.complete) {
          const error = new Error('アノテートmetadata indexを構築中です。再試行してください');
          error.status = 503; error.code = 'annotation_index_incomplete'; throw error;
        }
        const selection = await _annotationTargetResolver().indexSelection(scope.adapter, kind, query);
        const ids = selection.ids;
        knownIds = selection.knownIds;
        for (const id of ids) {
          const item = await scope.adapter.load(kind, id);
          if (item) stored.push(item);
        }
      } else {
        let cursor = '';
        do {
          if (typeof scope.adapter.listDocumentHeaders !== 'function') throw new Error('metadata header API unavailable');
          const page = await scope.adapter.listDocumentHeaders(kind, { cursor, limit: 100 });
          for (const header of page.entries || []) {
            if (header.documentId === _annotationTargetResolver().INDEX_ID) continue;
            const item = await scope.adapter.load(kind, header.documentId);
            if (item) stored.push(item);
          }
          cursor = page.complete ? '' : page.cursor;
          if (!page.complete && !cursor) throw new Error('metadata cursor missing');
        } while (cursor);
      }
    } catch (error) { throw _annotationUnavailable(error, '一覧読込'); }
    for (const id of knownIds || await _annotationTargetResolver().indexedKnownIds(
      scope.adapter, contract.SystemStorageKind.ANNOTATIONS,
    )) {
      const key = String(id);
      const owners = scopeOwnersById.get(key) || new Set();
      owners.add(String(scope.scopeKey || scope.adapter?.describe?.().boundary || 'unknown'));
      scopeOwnersById.set(key, owners);
      if (owners.size > 1) {
        const error = new Error('同じアノテートIDが複数の管理スコープに存在します');
        error.status = 409; error.code = 'annotation_scope_ambiguous'; throw error;
      }
      seenIds.add(key);
    }
    for (const item of stored) {
      let payload = item?.payload;
      // This typed record remains authoritative over its old path even if it
      // is deleted between the index read and target resolution below.
      if (payload && typeof payload === 'object' && payload.id) seenIds.add(String(payload.id));
      if (_annotationDeleted(payload)) continue;
      if (payload && typeof payload === 'object' && payload.id) {
        let migrated;
        try { migrated = await _migrateAnnotationStoredRecord(provider, scope.adapter, String(payload.id)); }
        catch (error) {
          if (error?.status === 410 && error?.meldexCode === 'annotation_record_deleted') continue;
          throw error;
        }
        payload = migrated.record?.payload;
        if (!payload || _annotationDeleted(payload)) continue;
      }
      if (payload && typeof payload === 'object' && payload.id) {
        const id = String(payload.id);
        if (records.some(existing => String(existing.id) === id)) {
          const error = new Error('同じアノテートIDが複数の管理スコープに存在します');
          error.status = 409; error.code = 'annotation_scope_ambiguous'; throw error;
        }
        records.push(payload); seenIds.add(id);
      }
    }
  }
  // 旧パス(_events/annotations)は読取フォールバック専用。新ストレージに
  // 既にある同一idは、新ストレージ側の内容を優先する(移行はPhase 5)。
  let legacyEntries = [];
  try {
    legacyEntries = await _listDirectoryEntries(provider, ANNOTATION_DIR);
  } catch {
    legacyEntries = [];
  }
  for (const entry of legacyEntries) {
    if (entry.handle.kind !== 'file' || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (seenIds.has(id)) continue;
    const record = await _readJsonSafe(provider, _annotationPath(id), null);
    if (record?.id) records.push(record);
  }
  return records;
}

function _annotationRef(record) {
  const ref = _annotationJsonField(record?.target_ref, null);
  return ref && typeof ref === 'object' ? ref : {};
}

function _annotationMatchesOrphan(record, body, cascade) {
  if (!record || _annotationFlag(record.orphan)) return false;
  const targetKind = String(body?.target_kind || '');
  const itemId = String(body?.item_id || '');
  const colId = String(body?.col_id || '');
  const targetFile = _normalizeFolderPath(body?.target_file || '');
  if (!targetKind || !itemId) return false;
  const ref = _annotationRef(record);
  if (targetFile && _normalizeFolderPath(ref.file || record.target_path || '') !== targetFile) return false;

  const kind = String(record.target_kind || '');
  const directKindOk = targetKind === 'sheet_col'
    ? (kind === 'sheet_col' || kind === 'sheet_cell')
    : kind === targetKind;
  if (directKindOk) {
    if ((targetKind === 'note_line' || targetKind === 'scriptnote_line') && String(ref.lineId || '') === itemId) return true;
    if (targetKind === 'board_card' && String(ref.cardId || '') === itemId) return true;
    if (targetKind === 'board_line' && String(ref.lineId || '') === itemId) return true;
    if (targetKind === 'sheet_entry' && String(ref.entryId || '') === itemId) return true;
    if (targetKind === 'sheet_cell' && String(ref.entryId || '') === itemId && (!colId || String(ref.colId || '') === colId)) return true;
    if (targetKind === 'sheet_col' && String(ref.colId || '') === itemId) return true;
    if (targetKind === 'calendar_event' && String(ref.eventId || '') === itemId) return true;
  }

  if (!cascade || kind !== 'text_range' || !ref.container) return false;
  const container = ref.container;
  if ((targetKind === 'note_line' || targetKind === 'scriptnote_line' || targetKind === 'board_card' || targetKind === 'board_line' || targetKind === 'calendar_event')) {
    const containerId = container.id || container.lineId || container.cardId || '';
    return String(container.kind || '') === targetKind && String(containerId || '') === itemId;
  }
  if (targetKind === 'sheet_cell') {
    return String(container.kind || '') === 'sheet_cell'
      && String(container.entryId || '') === itemId
      && (!colId || String(container.colId || '') === colId);
  }
  if (targetKind === 'sheet_entry') {
    return String(container.kind || '') === 'sheet_cell' && String(container.entryId || '') === itemId;
  }
  if (targetKind === 'sheet_col') {
    return String(container.kind || '') === 'sheet_cell' && String(container.colId || '') === itemId;
  }
  return false;
}

function _annotationPathMatches(path, targetPath, isFolder) {
  const normalized = _normalizeFolderPath(path);
  const target = _normalizeFolderPath(targetPath);
  if (!normalized || !target) return false;
  return normalized === target || (!!isFolder && normalized.startsWith(target + '/'));
}

function _rewriteAnnotationPath(path, oldPath, newPath, isFolder) {
  const normalized = _normalizeFolderPath(path);
  const oldNormalized = _normalizeFolderPath(oldPath);
  const newNormalized = _normalizeFolderPath(newPath);
  if (!normalized || !oldNormalized) return normalized;
  if (normalized === oldNormalized) return newNormalized;
  if (isFolder && normalized.startsWith(oldNormalized + '/')) return newNormalized + normalized.slice(oldNormalized.length);
  return normalized;
}

async function _updateAnnotationsForPathMutation(provider, event) {
  const action = String(event?.action || '');
  const oldPath = _normalizeFolderPath(event?.oldPath || event?.path || '');
  const newPath = _normalizeFolderPath(event?.newPath || '');
  const isFolder = !!event?.isFolder;
  if (!oldPath || (action !== 'delete' && !newPath)) return { ok: true, updated: 0 };
  const now = _nowIso();
  let updated = 0;
  const plan = Array.isArray(event?.annotationPlan)
    ? event.annotationPlan
    : await _prepareAnnotationsForPathMutation(provider, { oldPath, newPath, isFolder, action });
  for (const prepared of plan) {
    const record = prepared.record;
    let changed = false;
    const ref = _annotationRef(record);
    const recordPaths = [
      record.target_path,
      ref.file,
      ref.path,
      ref.targetPath,
      ref.target_path,
    ].filter(Boolean);
    const matches = recordPaths.some(path => _annotationPathMatches(path, oldPath, isFolder));
    if (!matches) continue;

    if (action === 'delete') {
      const saved = await _annotationTargetResolver().markStoredRecordOrphan({
        adapter: prepared.scope.adapter,
        kind: window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS,
        documentId: String(record.id), oldPath,
      });
      await _annotationTargetResolver().indexUpsert(
        prepared.scope.adapter, window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS, saved.payload,
      );
      Object.assign(record, saved.payload);
      changed = true;
    } else if (action === 'rename' || action === 'move') {
      if (record.target_path) {
        const nextTargetPath = _rewriteAnnotationPath(record.target_path, oldPath, newPath, isFolder);
        if (nextTargetPath !== _normalizeFolderPath(record.target_path)) {
          if (record.target_identity) {
            await _annotationTargetResolver().rebindClaimAfterMove({
              provider, adapter: prepared.scope.adapter, boundary: prepared.boundary,
              targetIdentity: record.target_identity, oldPath: record.target_path,
              newPath: nextTargetPath, oldProviderIdentity: prepared.oldProviderIdentity,
            });
          }
          const saved = await _annotationTargetResolver().rewriteStoredRecordAfterMove({
            adapter: prepared.scope.adapter,
            kind: window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS,
            documentId: String(record.id), oldPath: record.target_path, newPath: nextTargetPath,
            targetId: nextTargetPath ? _fnvFileId(nextTargetPath) : '',
            operationId: `annotation-${action}:${record.id}:${oldPath}`,
          });
          await _annotationTargetResolver().indexUpsert(
            prepared.scope.adapter, window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS, saved.payload,
          );
          Object.assign(record, saved.payload);
          changed = true;
        }
      }
      ['file', 'path', 'targetPath', 'target_path'].forEach((key) => {
        if (!ref[key]) return;
        const rewritten = _rewriteAnnotationPath(ref[key], oldPath, newPath, isFolder);
        if (rewritten !== _normalizeFolderPath(ref[key])) {
          ref[key] = rewritten;
          changed = true;
        }
      });
      if (changed) record.target_ref = ref;
    }
    if (!changed) continue;
    record.modified = now;
    record.modified_at = now;
    updated += 1;
  }
  return { ok: true, updated };
}

async function _prepareAnnotationsForPathMutation(provider, event) {
  const oldPath = _normalizeFolderPath(event?.oldPath || event?.path || '');
  const newPath = _normalizeFolderPath(event?.newPath || '');
  const action = String(event?.action || 'move');
  const isFolder = !!event?.isFolder;
  if (!oldPath) return [];
  const records = await _listAnnotationRecords(provider, { targetPath: oldPath, folderPrefix: isFolder });
  const plan = [];
  for (const record of records) {
    if (!_annotationPathMatches(record.target_path, oldPath, isFolder)) continue;
    let scope;
    try { scope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, record.target_path); }
    catch (error) { throw _annotationUnavailable(error, '移動scope解決'); }
    const boundary = scope.adapter?.describe?.().boundary;
    if (!boundary) throw _annotationUnavailable(new Error('adapter boundary missing'), '移動scope解決');
    const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
    let stored = await scope.adapter.load(kind, String(record.id));
    if (!stored) {
      if (!newPath || !new Set(['rename', 'move', 'delete']).has(action)) {
        throw Object.assign(new Error('legacyアノテートを安全に移行できません'), { status: 409 });
      }
      const nextTargetPath = _rewriteAnnotationPath(record.target_path, oldPath, newPath, isFolder);
      stored = await _annotationTargetResolver().prepareLegacyRecordForMove({
        provider, adapter: scope.adapter, boundary, kind, record,
        oldPath: record.target_path, newPath: nextTargetPath,
        operationId: `annotation-${action}:${record.id}:${record.target_path}:${nextTargetPath}`,
      });
      await _annotationTargetResolver().indexUpsert(scope.adapter, kind, stored.payload);
      Object.assign(record, stored.payload);
    }
    const oldProviderIdentity = await _annotationTargetResolver().freshProviderIdentity(provider, record.target_path);
    plan.push({ record, scope, boundary, oldProviderIdentity });
  }
  return plan;
}
/* gb-data-access-dropbox-fileops-versions.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される
 * 継続ファイル。IIFEはここでは開かない・閉じない。詳細は core.js 冒頭コメント参照)。
 *
 * 固有形式付随物廃止・管理データ一元化計画 Phase 0 監査ノート§5「切り出し範囲の
 * 決定」の④版クラスタ(ファイル版・フォルダ版の自動作成・一覧・復元・
 * 論理削除/復元)。フォルダ版のヘルパーは兄弟ファイル
 * gb-data-access-dropbox-fileops-folder-versions.js が担当し、このファイルの
 * 旧パス読取ヘルパーと共通管理領域アダプターを共有する。
 *
 * 版履歴は共通ストレージ層（種別 versions）へ内容とメタデータを保存する。
 * `_meldex/versions/files` / `_meldex/versions/folders` は移行時の読取・照合・
 * 検証済み削除にのみ使用し、通常運用では作成・更新しない。
 */

const LEGACY_VERSION_FILE_DIR = '_meldex/versions/files';
const LEGACY_VERSION_FOLDER_DIR = '_meldex/versions/folders';
const FOLDER_VERSION_EXCLUDE = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg',
  '.mp4', '.avi', '.mov', '.wmv', '.mkv', '.webm',
  '.mp3', '.wav', '.ogg', '.flac', '.aac',
  '.zip', '.rar', '.7z', '.tar', '.gz',
  '.exe', '.dll', '.so', '.dylib', '.psd', '.ai', '.sketch',
]);
const FOLDER_VERSION_EXCLUDE_PREFIXES = ['_meldex/', '_events/', '_trash/', 'node_modules/'];
const SHARED_EDIT_SIGNATURE_SCOPE = 'shared-edit-history';

function _versionActor(url, body) {
  const query = url?.searchParams;
  const snapshot = window.MeldexProfileIdentity?.getActorSnapshot?.() || {};
  return {
    actor_id: String(query?.get('_actor_id') || body?._actor_id || snapshot.actorId || '').trim(),
    user: String(query?.get('_user') || body?._user || snapshot.displayName || 'anonymous').trim() || 'anonymous',
    actor_kind: String(query?.get('_actor_kind') || body?._actor_kind || snapshot.kind || 'human'),
    actor_model: String(query?.get('_actor_model') || body?._actor_model || ''),
    actor_provider: String(query?.get('_actor_provider') || body?._actor_provider || ''),
    chat_session_id: String(query?.get('_chat_session_id') || body?._chat_session_id || ''),
    tool_name: String(query?.get('_tool_name') || body?._tool_name || 'cloud_file'),
  };
}

function _actorMetadata(actor, prefix) {
  return {
    [`${prefix}_id`]: String(actor?.actor_id || ''),
    [`${prefix}_display_name`]: String(actor?.user || 'anonymous'),
    [`${prefix}_kind`]: String(actor?.actor_kind || 'human'),
    [`${prefix}_model`]: String(actor?.actor_model || ''),
    [`${prefix}_provider`]: String(actor?.actor_provider || ''),
    [`${prefix}_session_id`]: String(actor?.chat_session_id || ''),
    [`${prefix}_tool`]: String(actor?.tool_name || ''),
  };
}

function _snapshotActorMetadata(previous, creator, reason, eventId, nextEditor, sourceRevision) {
  return {
    metadata_schema_version: 2,
    restore_point_kind: _restorePointKind(reason, true),
    snapshot_reason: String(reason || ''),
    source_revision: String(sourceRevision || ''),
    event_id: String(eventId || ''),
    ..._actorMetadata(previous, 'content_last_editor'),
    ..._actorMetadata(creator, 'snapshot_created_by'),
    ...(nextEditor ? _actorMetadata(nextEditor, 'next_editor') : {}),
  };
}

function _restorePointKind(labelOrReason, auto, metadata) {
  const explicit = String(metadata?.restore_point_kind || '');
  const allowed = new Set([
    'manual', 'periodic', 'before_restore', 'before_llm', 'before_editor_transition',
    'before_migration', 'before_bulk_operation', 'before_external_sync',
    'before_permanent_delete', 'before_conflict_resolution', 'disaster_recovery', 'legacy',
  ]);
  if (allowed.has(explicit)) return explicit;
  const text = `${labelOrReason || ''} ${metadata?.snapshot_reason || ''}`.toLowerCase();
  const rules = [
    ['before_editor_transition', ['before_editor_transition', '編集者交代']],
    ['before_restore', ['before_restore', 'pre_restore', '復元前', '復元直前']],
    ['before_llm', ['before_llm', 'llm', 'ai編集']],
    ['before_migration', ['before_migration', '移行前', '変換前', '取り込み前']],
    ['before_bulk_operation', ['before_bulk', '一括', 'bulk', 'replace']],
    ['before_external_sync', ['before_external_sync', '同期前', '取得前']],
    ['before_permanent_delete', ['before_permanent_delete', '完全削除前', '空にする前']],
    ['before_conflict_resolution', ['before_conflict', '競合解決前']],
    ['disaster_recovery', ['disaster_recovery', '災害復旧', '安全網']],
    ['periodic', ['periodic', '周期復元', '定期復元']],
  ];
  for (const [kind, tokens] of rules) {
    if (tokens.some(token => text.includes(token))) return kind;
  }
  return auto ? 'legacy' : 'manual';
}

function _restorePointMetadata(label, auto, metadata) {
  return {
    ...(metadata || {}),
    metadata_schema_version: Math.max(2, Number(metadata?.metadata_schema_version || 0)),
    restore_point_kind: _restorePointKind(label, auto, metadata),
  };
}

function _shouldCreateRestorePoint(label, auto, metadata) {
  if (!auto) return true;
  if (_restorePointKind(label, auto, metadata) !== 'legacy') return true;
  const text = String(label || '').toLowerCase();
  if (!text) return true;
  return text !== 'file write before' && text !== 'file write create before'
    && !text.endsWith('更新前') && !text.endsWith('作成前') && !text.endsWith('通常保存前');
}

function _stableHistoryContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  const canonicalize = value => {
    if (value === null) return 'null';
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (typeof value === 'object') {
      return `{${Object.keys(value).sort().map(key =>
        `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  };
  return canonicalize(content);
}

function _contentHistoryHash(content) {
  return `fnv64:${_fnvFileId(_stableHistoryContent(content))}`;
}

function _historyFileKind(path, content) {
  const name = _basename(_normalizeFolderPath(path)).toLowerCase();
  const text = String(content || '').slice(0, 4000).toLowerCase();
  if (name.endsWith('.mel-scenario') || name.endsWith('.scriptnote.json')) return 'scenario';
  if (name.endsWith('.mel-board') || name.endsWith('.board.json')) return 'board';
  if (name.endsWith('.mel-form')) return 'form';
  if (name.endsWith('.mel-map')) return 'map';
  if (name.endsWith('.mel-sheet')) return 'sheet';
  if (name.endsWith('.md')) {
    if (text.includes('type: settings-entry')) return 'settings-entry';
    if (text.includes('type: calendar-event')) return 'calendar-event';
    if (text.includes('type: board')) return 'board';
    return 'note';
  }
  const ext = _splitNameAndExt(name).ext.replace(/^\./, '');
  return ext || 'file';
}

function _historyDiffSummary(before, after) {
  const previous = _stableHistoryContent(before);
  const current = _stableHistoryContent(after);
  if (previous === current) return '';
  const beforeLines = previous.split(/\r?\n/).length;
  const afterLines = current.split(/\r?\n/).length;
  const preview = current.replace(/\s+/g, ' ').trim().slice(0, 200);
  const delta = afterLines - beforeLines;
  return `行数 ${beforeLines} → ${afterLines} (${delta >= 0 ? '+' : ''}${delta})${preview ? ': ' + preview : ''}`;
}

function _editDocumentId(path, eventId) {
  return `edit-${_fnvFileId(_normalizeFolderPath(path))}-${_fnvFileId(eventId)}`;
}

function _isSharedHistoryOwner() {
  let role = '';
  try { role = String(window.MeldexKnowledgeCloudStore?.role?.() || '').toLowerCase(); } catch {}
  let workspace = null;
  try { workspace = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || null; } catch {}
  const workspaceRole = String(workspace?.access?.role || workspace?.role || workspace?.access || '').toLowerCase();
  return role === 'owner' || workspace?.isOwner === true || workspaceRole === 'owner';
}

async function _protectSharedEditRevision(provider, adapter, record) {
  const signature = window.MeldexKnowledgeSignature;
  if (!signature || !record?.documentId) return { ok: false, skipped: true };
  const actor = record.payload || {};
  if (_isSharedHistoryOwner()) {
    return signature.signRecord?.(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
      managementAdapter: adapter,
      signer: String(actor.user || ''),
      createKey: true,
    });
  }
  return signature.markRecordPending?.(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
    managementAdapter: adapter,
    requestedBy: String(actor.user || ''),
  });
}

async function _markSharedEditMutationPending(provider, adapter, record) {
  const signature = window.MeldexKnowledgeSignature;
  if (!signature?.markRecordPending || !record?.documentId) return;
  await signature.markRecordPending(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
    managementAdapter: adapter,
    requestedBy: String(record?.payload?.user || ''),
  });
}

async function _editRecordIntegrity(provider, adapter, record) {
  const signature = window.MeldexKnowledgeSignature;
  if (!signature?.verifyRecord) {
    return Number(record?.payload?.integrity_schema_version || 0) >= 1
      ? { ok: false, status: 'pending-owner-signature' }
      : { ok: false, status: 'legacy-unsigned' };
  }
  if (Number(record?.payload?.integrity_schema_version || 0) < 1) {
    return { ok: false, status: 'legacy-unsigned', reason: 'legacy-unsigned' };
  }
  if (!_isSharedHistoryOwner()) {
    const saved = await signature.readRecordSignature?.(
      provider, SHARED_EDIT_SIGNATURE_SCOPE, record.documentId, { managementAdapter: adapter },
    );
    return saved?.hmac
      ? { ok: false, status: 'owner-verification-required', reason: 'owner-key-not-distributed' }
      : { ok: false, status: 'pending-owner-signature', reason: 'pending-owner-signature' };
  }
  let result = await signature.verifyRecord(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
    managementAdapter: adapter,
  });
  if (result?.status === 'pending-owner-signature' && _isSharedHistoryOwner()) {
    const signed = await signature.signRecord(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
      managementAdapter: adapter,
      signer: String(record?.payload?.user || ''),
      createKey: true,
    }).catch(() => null);
    if (signed?.ok) {
      result = await signature.verifyRecord(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
        managementAdapter: adapter,
      });
    }
  }
  return result || { ok: false, status: 'pending-owner-signature' };
}

// 所有者の保存のたびに行っていた「署名待ちの記録への自動署名」を、保存を待たせない形で
// 続ける。対象は新しい順に数件、同じファイルにつき一定間隔まで。
const _backgroundSignedAt = new Map();
const BACKGROUND_SIGN_INTERVAL_MS = 10 * 60 * 1000;
const BACKGROUND_SIGN_RECORD_LIMIT = 10;

function _signPendingEditRecordsInBackground(provider, adapter, path, records) {
  if (!_isSharedHistoryOwner() || !records?.length) return;
  const last = _backgroundSignedAt.get(path) || 0;
  if (Date.now() - last < BACKGROUND_SIGN_INTERVAL_MS) return;
  if (_backgroundSignedAt.size >= 500) _backgroundSignedAt.clear();
  _backgroundSignedAt.set(path, Date.now());
  const targets = records.slice(0, BACKGROUND_SIGN_RECORD_LIMIT);
  (async () => {
    for (const row of targets) {
      await _editRecordIntegrity(provider, adapter, row).catch(() => null);
    }
  })().catch(() => {});
}

async function _listSharedEditRecords(provider, path, recursive, options = {}) {
  const normalized = _normalizeFolderPath(path);
  await _awaitPendingEditFinalizations(options.skipIntegrity && !recursive ? {provider, path:normalized} : undefined);
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const records = options.records || await adapter.listDocuments(kind,
    options.documentIdPrefix ? { documentIdPrefix: options.documentIdPrefix } : undefined);
  const visible = records.filter(row => {
    const payload = row?.payload || {};
    const currentPath = _normalizeFolderPath(payload.original_relative_path || '');
    return payload.object_type === 'edit-record'
      && (currentPath === normalized || (recursive && currentPath.startsWith(normalized + '/')))
      && payload.committed && !payload.aborted;
  }).sort((a, b) => String(b.payload?.committed_at || b.payload?.timestamp || '')
    .localeCompare(String(a.payload?.committed_at || a.payload?.timestamp || '')));
  // 保存の前処理は「直前の編集者」を知るために最新1件の内容を見るだけで、署名の検証結果は
  // 使わない。検証は履歴1件ごとに通信が発生し、保存のたびに履歴の件数ぶん遅くなっていた。
  // 履歴画面など検証結果を表示する呼び出しでは従来どおり全件を検証する。
  if (options.skipIntegrity) {
    _signPendingEditRecordsInBackground(provider, adapter, normalized, visible);
    return visible;
  }
  // 署名の確認は1件ごとに通信が要る。順番に行うと履歴が十数件を超えた時点で履歴画面が
  // 時間切れになっていたので、同時4件で進める。確認が取れた結果は同じ版の記録に限り
  // 2分間だけ使い回す（パネルを開き直すたびに全件を取り直さない）。
  let next = 0;
  const worker = async () => {
    while (next < visible.length) {
      const row = visible[next++];
      const memoKey = `${row.documentId}|${row.revision || ''}`;
      const memo = _verifiedIntegrityMemo.get(memoKey);
      if (memo && Date.now() - memo.at < 120000) { row.integrity = memo.result; continue; }
      row.integrity = await _editRecordIntegrity(provider, adapter, row).catch(() => ({
        ok: false, status: 'pending-owner-signature', reason: 'integrity-check-failed',
      }));
      if (row.integrity?.ok === true && row.revision) {
        if (_verifiedIntegrityMemo.size >= 5000) _verifiedIntegrityMemo.clear();
        _verifiedIntegrityMemo.set(memoKey, { at: Date.now(), result: row.integrity });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, visible.length) }, worker));
  return visible;
}
const _verifiedIntegrityMemo = new Map();

// 保存の前処理が読む編集履歴は、対象パスのものだけ（記録名の先頭が対象パスのハッシュ）。
// 種別全体を読むと、無関係な履歴・フォルダの控え（実データで3199件・307MB）を保存のたびに
// ダウンロードし、スマホのクイックメモ送信が終わらなかった（2026-11-26）。
// 移動で付け替えた記録は元の名前のままなので、ここでは読まない（直前の編集者の判定と
// 未確定の記録の回収が、移動後の最初の1回だけ効かない。内容は失われない）。
function _editRecordPrefix(path) {
  return `edit-${_fnvFileId(_normalizeFolderPath(path))}-`;
}

async function _reconcileCloudEditIntents(provider, path, currentContent, options = {}) {
  const normalized = _normalizeFolderPath(path);
  await _awaitPendingEditFinalizations(options.includeAllRecords ? undefined : {provider, path:normalized});
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const records = await adapter.listDocuments(kind, options.includeAllRecords
    ? undefined : { documentIdPrefix: _editRecordPrefix(normalized) });
  const currentHash = _contentHistoryHash(currentContent);
  let changed = false;
  for (const row of records) {
    const payload = row?.payload || {};
    if (payload.object_type !== 'edit-record' || payload.original_relative_path !== normalized
        || payload.committed || payload.aborted) continue;
    const intentAge = Date.now() - Date.parse(payload.timestamp || '');
    // 書こうとした内容が今の本文と一致していれば、その保存は成立している。保存直後に
    // 画面を閉じて確定が終わらなかった記録も、何日後でもここで確定する（期限切れ扱いに
    // して履歴から落とさない）。
    const contentWritten = payload.planned_content_hash === currentHash;
    if (!contentWritten && (!Number.isFinite(intentAge) || intentAge > 24 * 60 * 60 * 1000)) {
      changed = true;
      await _markSharedEditMutationPending(provider, adapter, row).catch(() => null);
      const saved = await adapter.save(kind, row.documentId, {
        ...payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'expired_intent',
      }, { expectedRevision: row.revision }).catch(() => null);
      if (saved) await _protectSharedEditRevision(provider, adapter, saved).catch(() => null);
      continue;
    }
    if (payload.planned_content_hash !== currentHash) continue;
    changed = true;
    await _markSharedEditMutationPending(provider, adapter, row).catch(() => null);
    const saved = await adapter.save(kind, row.documentId, {
      ...payload, committed: true, committed_at: _nowIso(), recovered_from_intent: true,
    }, { expectedRevision: row.revision }).catch(() => null);
    if (saved) await _protectSharedEditRevision(provider, adapter, saved).catch(() => null);
  }
  // 何も書き換えなかった時だけ、読んだ一覧を直後の処理で使い回せるように返す。
  return { adapter, kind, records: changed ? null : records };
}

async function _prepareCloudFileEdit(provider, path, currentContent, nextContent, actor, sourceRevision, exists, options = {}) {
  const normalized = _normalizeFolderPath(path);
  const { adapter, kind, records } = await _reconcileCloudEditIntents(provider, normalized, currentContent);
  if (_stableHistoryContent(currentContent) === _stableHistoryContent(nextContent)) {
    return { adapter, kind, skipped: true, eventId: '', documentId: '', payload: null };
  }
  const latest = (await _listSharedEditRecords(provider, normalized, false, {
    skipIntegrity: true, records, documentIdPrefix: _editRecordPrefix(normalized),
  }))[0]?.payload || {};
  const previous = latest.actor_id ? latest : actor;
  const transition = !!(latest.actor_id && actor.actor_id && latest.actor_id !== actor.actor_id);
  const eventId = `edit-${_versionTimestamp()}-${_randomId('e').slice(-8)}`;
  const documentId = _editDocumentId(normalized, eventId);
  const payload = {
    object_type: 'edit-record', original_relative_path: normalized, event_id: eventId,
    timestamp: _nowIso(), ...actor, action: exists ? 'update_body' : 'create_file',
    file_kind: String(options.fileKind || _historyFileKind(normalized, nextContent)),
    entity_name: _splitNameAndExt(_basename(normalized)).stem,
    property_name: String(options.propertyName || ''),
    body_diff_summary: String(options.bodyDiffSummary || _historyDiffSummary(currentContent, nextContent)).slice(0, 1000),
    planned_content_hash: _contentHistoryHash(nextContent), previous_revision: String(sourceRevision || ''),
    committed: false, committed_at: '', committed_revision: '', aborted: false,
    integrity_schema_version: 1,
  };
  const intent = await adapter.save(kind, documentId, payload, { expectedRevision: null });
  if (_isSharedHistoryOwner()) {
    let protectedIntent = null;
    let protectionError = null;
    try {
      protectedIntent = await _protectSharedEditRevision(provider, adapter, intent);
    } catch (error) {
      protectionError = error;
    }
    if ((!protectedIntent?.ok && !protectedIntent?.skipped) || protectionError) {
      await adapter.save(kind, documentId, {
        ...payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'owner_signature_failed',
      }, { expectedRevision: intent?.revision || undefined }).catch(() => null);
      throw protectionError || new Error('変更レコードへ管理者署名を保存できませんでした');
    }
  } else {
    await _protectSharedEditRevision(provider, adapter, intent).catch(() => null);
  }
  const metadata = _snapshotActorMetadata(
    previous, actor, transition ? 'before_editor_transition' : 'before_write',
    eventId, transition ? actor : null, sourceRevision,
  );
  try {
    const snapshotPath = _normalizeFolderPath(options.snapshotPath || normalized);
    if (options.snapshotKind === 'folder') {
      if (transition) await _saveFolderVersion(provider, snapshotPath, {
        auto: true, label: '編集者交代前', metadata,
      });
    } else if (exists && transition) {
      await _saveFileVersion(provider, snapshotPath, {
        auto: true, label: '編集者交代前', max_auto: 30,
        expectedRevision: sourceRevision, metadata,
      });
    }
  } catch (error) {
    await _markSharedEditMutationPending(provider, adapter, intent).catch(() => null);
    const aborted = await adapter.save(kind, documentId, {
      ...payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'snapshot_failed',
    }, { expectedRevision: intent?.revision || undefined }).catch(() => null);
    if (aborted) await _protectSharedEditRevision(provider, adapter, aborted).catch(() => null);
    throw error;
  }
  return { provider, adapter, kind, documentId, intentRevision: intent?.revision || '', payload, eventId, intentRecord: intent };
}

// 本文の保存が終わった後の「履歴の確定」は、通信を10回以上（実測で約15秒）使う。
// 本文はこの時点で保存済みなので、確定は裏で続け、保存の完了を待たせない。
// 確定が終わる前に同じ履歴を読む処理（次の保存・履歴表示・移動に伴う付け替え）は、
// _awaitPendingEditFinalizations で先に完了を待つので、順序は従来と変わらない。
// 確定できなかった場合は従来どおり、次回の保存時に内容の一致で回収される。
const _pendingEditFinalizations = new Set();
const _pendingEditFinalizationScopes = new WeakMap();

const PENDING_EDIT_FINALIZATION_WAIT_MS = 45000;

async function _awaitPendingEditFinalizations(target) {
  const normalized = target?.path ? _normalizeFolderPath(target.path) : '';
  const deadline = Date.now() + PENDING_EDIT_FINALIZATION_WAIT_MS;
  while (_pendingEditFinalizations.size) {
    const pending = [..._pendingEditFinalizations].filter(promise => {
      if (!target?.provider || !normalized) return true;
      const scope = _pendingEditFinalizationScopes.get(promise);
      // Unknown scopes remain conservative. Global history/exit callers still wait for all.
      return !scope?.provider || !scope.path || (scope.provider === target.provider && scope.path === normalized);
    });
    if (!pending.length) return;
    const remaining = deadline - Date.now();
    // 通信が返らず確定が終わらない場合でも、以後の保存や履歴表示を止め続けない。
    // 待ちきれなかった記録は未確定のまま残り、次回の保存時に内容の一致で回収される。
    if (remaining <= 0) return;
    const settled = Promise.allSettled(pending);
    await (typeof setTimeout === 'function'
      ? Promise.race([settled, new Promise(resolve => setTimeout(resolve, remaining))])
      : settled);
  }
}

// 確定が終わる前に画面を閉じようとしたら、ブラウザの離脱確認を出す。
try {
  window.addEventListener?.('beforeunload', (event) => {
    if (!_pendingEditFinalizations.size) return;
    event.preventDefault();
    event.returnValue = '';
  });
} catch {}

function _commitCloudFileEdit(prepared, committedRevision) {
  if (!prepared || prepared.skipped) return Promise.resolve(false);
  const finalization = _finalizeCloudFileEdit(prepared, committedRevision).then((pending) => {
    if (pending && typeof showStatus === 'function') {
      showStatus('本文は保存しました。変更履歴は接続回復後に同期します', true);
    }
    return pending;
  }).catch(() => true).finally(() => {
    _pendingEditFinalizations.delete(finalization);
    _pendingEditFinalizationScopes.delete(finalization);
  });
  _pendingEditFinalizationScopes.set(finalization, {provider:prepared.provider,
    path:_normalizeFolderPath(prepared.payload?.original_relative_path || '')});
  _pendingEditFinalizations.add(finalization);
  return Promise.resolve(false);
}

async function _finalizeCloudFileEdit(prepared, committedRevision) {
  if (!prepared || prepared.skipped) return false;
  try {
    await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
    const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
      ...prepared.payload, committed: true, committed_at: _nowIso(),
      committed_revision: String(committedRevision || ''),
    }, { expectedRevision: prepared.intentRevision || undefined });
    await _protectSharedEditRevision(prepared.provider, prepared.adapter, saved);
    return false;
  } catch {
    return true;
  }
}

async function _abortCloudFileEdit(prepared) {
  if (!prepared || prepared.skipped || !prepared.documentId) return;
  await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
  const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
    ...prepared.payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'content_write_failed',
  }, { expectedRevision: prepared.intentRevision || undefined }).catch(() => null);
  if (saved) await _protectSharedEditRevision(prepared.provider, prepared.adapter, saved).catch(() => null);
}

async function _trackCloudEdit(provider, options, mutation) {
  if (typeof mutation !== 'function') throw new Error('編集処理が指定されていません');
  const actor = options.actor || _versionActor(null, {});
  const prepared = await _prepareCloudFileEdit(
    provider,
    options.path,
    options.currentContent,
    options.nextContent,
    actor,
    options.sourceRevision || '',
    options.exists !== false,
    options,
  );
  let result;
  try {
    result = await mutation();
  } catch (error) {
    await _abortCloudFileEdit(prepared);
    throw error;
  }
  const pending = await _commitCloudFileEdit(prepared, options.committedRevision || '');
  if (result && typeof result === 'object') {
    result.history_recorded = !pending;
    result.history_sync_pending = pending;
  }
  return result;
}

window.MeldexSharedEditHistory = {
  actor: _versionActor,
  prepare: _prepareCloudFileEdit,
  commit: _commitCloudFileEdit,
  settled: _awaitPendingEditFinalizations,
  abort: _abortCloudFileEdit,
  track: _trackCloudEdit,
  fileKind: _historyFileKind,
  stableContent: _stableHistoryContent,
};

function _versionTimestamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${y}${m}${day}T${hh}${mm}${ss}_${ms}_${_randomId('v').replace(/[^a-z0-9]/gi, '').slice(-6)}`;
}

function _fileVersionDir(path) {
  const normalized = _normalizeFolderPath(path);
  return _joinPath(LEGACY_VERSION_FILE_DIR, _fnvFileId(normalized));
}

function _folderVersionDir(path) {
  const normalized = _normalizeFolderPath(path);
  return _joinPath(LEGACY_VERSION_FOLDER_DIR, _fnvFileId(normalized || '.'));
}

async function _fileEtag(provider, path, entry, writeMeta) {
  const meta = writeMeta?.meta || writeMeta || {};
  const metaToken = meta.rev || meta.revision || meta.content_hash || meta.etag || '';
  if (metaToken) return String(metaToken);
  if (window.MeldexRuntimeAdapter?.isBrowserMode?.() && typeof provider.getMetadata === 'function') {
    const browserMeta = await provider.getMetadata(path);
    return String(browserMeta?.revision || '');
  }
  const stat = typeof provider.statPath === 'function' ? await provider.statPath(path).catch(() => null) : null;
  const statMeta = stat?.meta || {};
  const statToken = statMeta.rev || statMeta.revision || statMeta.content_hash || statMeta.etag || '';
  if (statToken) return String(statToken);
  const handle = entry?.handle || (await _resolveEntryHandle(provider, path))?.handle;
  const stats = handle ? await _fileStats(handle).catch(() => null) : null;
  return stats ? `${Number(stats.modifiedMs || 0)}:${Number(stats.size || 0)}` : '';
}

function _throwEtagConflict(path, expected, current) {
  const error = new Error('他のタブまたは別プロセスで更新されたため保存を中止しました');
  error.status = 409;
  error.code = 'etag_conflict';
  error.detail = {
    code: 'etag_conflict',
    path: _normalizeFolderPath(path),
    expected_etag: String(expected || ''),
    current_etag: String(current || ''),
  };
  throw error;
}

async function _relocateVersionHistory(provider, oldPath, newPath, isFolder) {
  await _awaitPendingEditFinalizations();
  const normalizedOld = _normalizeFolderPath(oldPath);
  const normalizedNew = _normalizeFolderPath(newPath);
  if (!normalizedOld || normalizedOld === normalizedNew) return false;
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalizedOld);
  const records = await adapter.listDocuments(kind);
  let moved = 0;
  for (const record of records) {
    const payload = record?.payload || {};
    const current = _normalizeFolderPath(payload.original_relative_path || '');
    const matches = current === normalizedOld || (isFolder && current.startsWith(normalizedOld + '/'));
    if (!matches) continue;
    const suffix = current === normalizedOld ? '' : current.slice(normalizedOld.length);
    await adapter.save(
      kind,
      record.documentId,
      { ...payload, original_relative_path: normalizedNew + suffix },
      { expectedRevision: record.revision },
    );
    moved += 1;
  }
  return moved > 0;
}

function _fileVersionName(path, options) {
  const split = _splitNameAndExt(_basename(path));
  const label = _safeNamePart(options?.label || '', '').replace(/^_+|_+$/g, '');
  const prefix = options?.auto ? 'auto_' : '';
  return `${_safeNamePart(split.stem, 'file')}_${prefix}${_versionTimestamp()}${label ? '_' + label : ''}${split.ext || '.txt'}`;
}

function _fileVersionInfoFromName(name) {
  const stem = _splitNameAndExt(name).stem;
  const match = /(?:^|_)(auto_)?(\d{8})T(\d{6})_(\d{3})_[A-Za-z0-9]+(?:_(.*))?$/.exec(stem);
  if (!match) return { auto: false, label: '', created: '' };
  const date = match[2];
  const time = match[3];
  return {
    auto: !!match[1],
    label: match[5] || '',
    created: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}.${match[4]}`,
  };
}

function _versionLabelFromName(path, name) {
  return _fileVersionInfoFromName(name).label || '';
}

function _versionCreatedFromName(name) {
  return _fileVersionInfoFromName(name).created || '';
}

async function _listEntriesSafe(provider, dir) {
  try {
    return await _listDirectoryEntries(provider, dir);
  } catch {
    return [];
  }
}

async function _saveFileVersion(provider, path, options) {
  const normalized = _normalizeFolderPath(path);
  const pointMetadata = _restorePointMetadata(options?.label || '', !!options?.auto, options?.metadata);
  if (!_shouldCreateRestorePoint(options?.label || '', !!options?.auto, options?.metadata)) {
    return { ok: true, skipped: true, reason: 'ordinary_write' };
  }
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw new Error(`ファイルが見つかりません: ${normalized}`);
  const textFile = _isTextLikePath(normalized);
  const versionName = _fileVersionName(normalized, options || {});
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  const expectedRevision = String(options?.expectedRevision || '');
  const revisionOf = value => String(value?.revision || value?.rev || value?.etag || '');
  const before = expectedRevision ? await provider.getMetadata(normalized) : null;
  const content = textFile ? await provider.readText(normalized) : '';
  const binary = textFile ? {} : await _versionFileBase64(provider, normalized);
  const after = expectedRevision ? await provider.getMetadata(normalized) : null;
  if (expectedRevision && (revisionOf(before) !== expectedRevision || revisionOf(after) !== expectedRevision)) {
    throw Object.assign(new Error('Version保存中にCloudファイルが変更されました'), { status: 409 });
  }
  const payload = {
    object_type: 'text-file',
    original_relative_path: normalized,
    version_name: versionName,
    content,
    ...binary,
    annotation_snapshot: await _captureVersionAnnotations(provider, normalized),
    auto: !!options?.auto,
    label: String(options?.label || ''),
    file_kind: _historyFileKind(normalized, content),
    created_at: _nowIso(),
    deleted_at: '',
    ...pointMetadata,
  };
  let documentId = `file-${_fnvFileId(normalized)}-${_fnvFileId(versionName)}`;
  if (pointMetadata.restore_point_kind === 'periodic') {
    payload.content_hash = _contentHistoryHash((textFile ? content : binary.content_base64) + JSON.stringify(payload.annotation_snapshot));
    await _awaitPendingEditFinalizations();
    const rows = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
    const existing = rows.find(row => {
      const value = row.payload || {};
      if (value.object_type !== 'text-file' || value.original_relative_path !== normalized || value.deleted_at) return false;
      const sameBucket = value.schedule_id === payload.schedule_id
        && value.schedule_bucket_id === payload.schedule_bucket_id;
      return sameBucket || value.content_hash === payload.content_hash;
    });
    if (existing) {
      return { ok: true, skipped: true, reason: 'unchanged_or_duplicate', version: existing.payload?.version_name || '' };
    }
    if (payload.schedule_id && payload.schedule_bucket_id) {
      documentId = `file-${_fnvFileId(normalized)}-periodic-${_fnvFileId(`${payload.schedule_id}:${payload.schedule_bucket_id}`)}`;
    }
  }
  try {
    await adapter.save(window.MeldexSystemStorage.SystemStorageKind.VERSIONS, documentId, payload, { expectedRevision: null });
  } catch (error) {
    if (pointMetadata.restore_point_kind === 'periodic' && (error?.status === 409 || error?.code === 'revision_conflict')) {
      return { ok: true, skipped: true, reason: 'duplicate_schedule_bucket' };
    }
    throw error;
  }
  return { ok: true, version: versionName };
}

async function _listFileVersions(provider, path, options = {}) {
  const normalized = _normalizeFolderPath(path);
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw Object.assign(new Error(`ファイルが見つかりません: ${normalized}`), { status: 404, code: 'file_missing' });
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  await _awaitPendingEditFinalizations();
  const entries = options.records || await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
  if (typeof options.onManagementRecords === 'function') options.onManagementRecords(entries);
  const versions = [];
  for (const entry of entries) {
    const payload = entry.payload || {};
    if (payload.original_relative_path !== normalized || payload.object_type !== 'text-file' || payload.deleted_at) continue;
    const entryInfo = _fileVersionInfoFromName(payload.version_name);
    versions.push({
      name: payload.version_name,
      auto: !!payload.auto,
      label: payload.label || entryInfo.label,
      created: payload.created_at || entryInfo.created || '',
      modified: payload.created_at || '',
      file_kind: String(payload.file_kind || _historyFileKind(normalized, payload.content || '')),
      size: new TextEncoder().encode(payload.content || '').length,
      _modifiedMs: Date.parse(payload.created_at || '') || 0,
      ...Object.fromEntries(Object.entries(payload).filter(([key]) =>
        key === 'event_id' || key === 'snapshot_reason' || key === 'restore_point_kind'
        || key === 'content_hash' || key === 'stable_document_id' || key === 'schedule_id'
        || key === 'schedule_bucket_id' || key === 'transaction_id' || key === 'created_by'
        || key.startsWith('content_last_editor_')
        || key.startsWith('snapshot_created_by_') || key.startsWith('next_editor_'))),
    });
  }
  const known = new Set(versions.map(row => row.name));
  for (const entry of await _listEntriesSafe(provider, _fileVersionDir(normalized))) {
    if (entry.handle.kind !== 'file' || known.has(entry.name)) continue;
    const entryInfo = _fileVersionInfoFromName(entry.name);
    if (!entryInfo.created) continue;
    const stats = await _fileStats(entry.handle).catch(() => ({ size: 0, modified: '', modifiedMs: 0 }));
    versions.push({
      name: entry.name,
      auto: entryInfo.auto,
      label: entryInfo.label,
      created: entryInfo.created || stats.modified || '',
      modified: stats.modified || '',
      size: stats.size || 0,
      _modifiedMs: stats.modifiedMs || Date.parse(entryInfo.created || '') || 0,
    });
  }
  versions.sort((a, b) => (b._modifiedMs || 0) - (a._modifiedMs || 0));
  return versions.map(({ _modifiedMs, ...row }) => row);
}

async function _buildCloudVersionTimeline(provider, url) {
  const path = _normalizeFolderPath(url.searchParams.get('target_path') || url.searchParams.get('path') || '');
  if (!path) return { ok: true, total: 0, entries: [] };
  const kinds = new Set(String(url.searchParams.get('kinds') || 'named,auto,edit').split(',').filter(Boolean));
  const entries = [];
  const target = await _resolveEntryHandle(provider, path);
  const folderTarget = target?.kind === 'directory';
  const includeFileVersions = !folderTarget && url.searchParams.get('include_file_versions') === '1';
  let fullFileVersions, managementRecords, reconciledRecords;
  if (target?.kind === 'file') {
    try {
      const reconciled = await _reconcileCloudEditIntents(provider, path, await provider.readText(path),
        includeFileVersions ? { includeAllRecords: true } : undefined);
      if (includeFileVersions) reconciledRecords = reconciled?.records || undefined;
    } catch (error) {
      console.warn('編集履歴の同期待ち確認に失敗しました:', error);
    }
  }
  if (kinds.has('named') || kinds.has('auto') || includeFileVersions) {
    const versions = folderTarget ? await _listFolderVersions(provider, path) : await _listFileVersions(provider, path,
      includeFileVersions ? { records: reconciledRecords,
        onManagementRecords: kinds.has('edit') ? records => { managementRecords = records; } : undefined } : undefined);
    if (includeFileVersions) fullFileVersions = versions;
    for (const row of versions) {
      const auto = !!row.auto;
      if (!kinds.has(auto ? 'auto' : 'named')) continue;
      const previousName = row.content_last_editor_display_name || '';
      const nextName = row.next_editor_display_name || '';
      entries.push({
        ...row, id: `file:${path}:${row.name}`, type: auto ? 'auto' : 'named',
        timestamp: row.created || row.modified || '', path,
        file_kind: folderTarget ? 'folder' : (row.file_kind || _historyFileKind(path, '')),
        user: previousName, actor_id: row.content_last_editor_id || '',
        actor_kind: row.content_last_editor_kind || '', actor_model: row.content_last_editor_model || '',
        actor_provider: row.content_last_editor_provider || '',
        chat_session_id: row.content_last_editor_session_id || '', tool_name: row.content_last_editor_tool || '',
        label: row.snapshot_reason === 'before_editor_transition'
          ? `${previousName || '編集者不明'}の最終編集 — ${nextName || '別のユーザー'}が編集を開始する前に自動保存`
          : (row.label || (auto ? '自動復元ポイント' : 'スナップショット')),
        snapshot_ref: row.name, snapshot_kind: folderTarget ? 'folder' : 'file', snapshot_version: row.name,
        version_type: folderTarget ? 'folder' : 'file', auto,
      });
    }
  }
  if (kinds.has('edit')) {
    // Both panels use this one post-reconciliation snapshot. Integrity checks
    // remain in _listSharedEditRecords; no records survive into another request.
    for (const record of await _listSharedEditRecords(provider, path, folderTarget,
      managementRecords ? { records: managementRecords } : undefined)) {
      const row = record.payload || {};
      const integrityStatus = String(record.integrity?.status || 'pending-owner-signature');
      entries.push({
        ...row, id: `edit:${row.event_id || record.documentId}`, type: 'edit',
        timestamp: row.committed_at || row.timestamp || '',
        path: row.original_relative_path || path,
        label: row.body_diff_summary || row.action || '編集', auto: false,
        snapshot_ref: '', snapshot_kind: '', snapshot_version: '', version_type: '',
        integrity_status: integrityStatus,
        integrity_verified: record.integrity?.ok === true,
        integrity_warning: integrityStatus === 'tampered'
          ? '署名後に変更レコードが改変された可能性があります。内容を残したまま、管理者鍵の復旧または安全な版への復元を確認してください。'
          : (integrityStatus === 'owner-key-missing'
            ? 'この端末に検証用の管理者鍵がありません。管理者鍵を復旧してから整合性を確認してください。'
            : ''),
        integrity_recovery_action: ['tampered', 'owner-key-missing'].includes(integrityStatus)
          ? 'open-owner-key-recovery' : '',
      });
    }
  }
  const filters = {
    actor_id: 'actor_id', actor_kind: 'actor_kind', actor_model: 'actor_model',
    actor_provider: 'actor_provider', chat_session_id: 'chat_session_id', user: 'user',
    tool_name: 'tool_name', file_kind: 'file_kind', action: 'action',
    entity: 'entity_name', prop: 'property_name',
  };
  const since = String(url.searchParams.get('since') || '');
  const until = String(url.searchParams.get('until') || '');
  const filtered = entries.filter(entry => Object.entries(filters).every(([queryKey, entryKey]) => {
    const expected = String(url.searchParams.get(queryKey) || '');
    return !expected || String(entry[entryKey] || '') === expected;
  }) && (!since || String(entry.timestamp || '') >= since)
    && (!until || String(entry.timestamp || '') <= until))
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 100)));
  return { ok: true, total: filtered.length, entries: filtered.slice(offset, offset + limit),
    ...(includeFileVersions ? { file_versions: fullFileVersions } : {}) };
}

function _safeVersionName(value) {
  const name = _decodePathPart(value).trim();
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('version が不正です');
  return name;
}

function _deletedVersionToken() {
  return `d_${_versionTimestamp()}`;
}

async function _findFileVersionRecord(provider, path, version, includeDeleted, migrateLegacy) {
  const normalized = _normalizeFolderPath(path);
  const name = _safeVersionName(version);
  const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
  await _awaitPendingEditFinalizations();
  const records = await adapter.listDocuments(storageKind);
  let record = records.find(row => {
    const payload = row?.payload || {};
    return payload.object_type === 'text-file'
      && payload.original_relative_path === normalized
      && payload.version_name === name
      && (includeDeleted || !payload.deleted_at);
  });
  if (!record) {
    const legacyPath = _joinPath(_fileVersionDir(normalized), name);
    const legacyEntry = await _resolveEntryHandle(provider, legacyPath);
    if (legacyEntry?.kind === 'file') {
      const info = _fileVersionInfoFromName(name);
      const stats = await _fileStats(legacyEntry.handle).catch(() => ({ modified: '' }));
      const payload = {
        object_type: 'text-file',
        original_relative_path: normalized,
        version_name: name,
        content: await provider.readText(legacyPath),
        auto: info.auto,
        label: info.label,
        created_at: info.created || stats.modified || '',
        deleted_at: '',
        deleted_token: '',
        migrated_from_legacy: true,
      };
      if (migrateLegacy) {
        const documentId = `file-${_fnvFileId(normalized)}-${_fnvFileId(name)}`;
        record = await adapter.save(storageKind, documentId, payload, { expectedRevision: null });
      } else {
        record = { documentId: '', revision: '', payload };
      }
    }
  }
  return { adapter, storageKind, record, name };
}

async function _readFileVersion(provider, path, version) {
  const { record, name } = await _findFileVersionRecord(provider, path, version, false);
  if (!record || record.payload?.deleted_at) throw new Error('バージョンが見つかりません');
  const current = await _readConflictSnapshot(provider, _normalizeFolderPath(path));
  const currentAnnotations = record.payload?.annotation_snapshot == null ? null : await _captureVersionAnnotations(provider, path);
  return { content: String(record.payload?.content || ''), name,
    ...(record.payload?.content_base64 != null ? { binary: true, content_base64: record.payload.content_base64,
      size: record.payload.byte_length, sha256: await _conflictSnapshotSha256(Uint8Array.from(atob(record.payload.content_base64), c=>c.charCodeAt(0))), current_sha256: current.sha256 } : {}),
    annotation_snapshot: _rebindVersionAnnotations(record.payload?.annotation_snapshot, _normalizeFolderPath(path)), current_annotation_snapshot: currentAnnotations,
    annotation_revision: currentAnnotations ? _contentHistoryHash(JSON.stringify(currentAnnotations)) : '',
    etag: current.revision, transport_revision: { transport: 'provider-revision', token: current.revision } };
}

async function _restoreFileVersion(provider, path, version, options = {}) {
  const normalized = _normalizeFolderPath(path);
  if (_isProductionFolderNotePath(normalized)) {
    throw new Error('制作管理の列定義ファイルは汎用バージョン履歴から復元できません');
  }
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw new Error(`ファイルが見つかりません: ${normalized}`);
  const data = await _readFileVersion(provider, normalized, version);
  const transport = options.transport_revision;
  if (transport && transport.transport !== 'provider-revision') {
    throw Object.assign(new Error('復元のrevision transportが一致しません'), { status: 409 });
  }
  if (options.if_match_etag && transport?.token && options.if_match_etag !== transport.token) {
    throw Object.assign(new Error('復元のrevision指定が一致しません'), { status: 400 });
  }
  const expected = String(options.if_match_etag || options.transport_revision?.token || '').trim();
  if (!expected || expected !== data.etag) throw Object.assign(new Error('復元対象が更新されました。再確認してください'), { status: 409 });
  _rejectProductionLegacyEntryContent(normalized, data.content || '');
  await _saveFileVersion(provider, normalized, { auto: true, label: 'pre_restore', max_auto: 30 });
  const rollbackAnnotations = await _restoreVersionAnnotations(provider, normalized, data.annotation_snapshot, options.annotation_revision);
  let saved;
  try { saved = await provider.uploadBytesConditional(normalized, data.binary
    ? Uint8Array.from(atob(data.content_base64),c=>c.charCodeAt(0)) : new TextEncoder().encode(data.content || ''), expected); }
  catch(error) { await rollbackAnnotations(); throw error; }
  const token = String(saved?.rev || saved?.revision || '');
  return { ok: true, etag: token, transport_revision: { transport: 'provider-revision', token } };
}

async function _captureVersionAnnotations(provider, path) {
  const normalized = _normalizeFolderPath(path);
  const rows = (await _listAnnotationRecords(provider, { targetPath: normalized, includePdfPages: true }))
    .filter(row => _normalizeFolderPath(row.target_path) === normalized || _normalizeFolderPath(row.target_path).startsWith(normalized+'#page='))
    .sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  return { schemaVersion: 1, targets: { [normalized]: rows } };
}

function _rebindVersionAnnotations(snapshot, path) {
  if(snapshot==null)return snapshot;
  const invalid=()=>{throw Object.assign(new Error('アノテートの保存版の対象が不正です'),{status:400});};
  if(snapshot.schemaVersion!==1||!snapshot.targets||Array.isArray(snapshot.targets))invalid();
  const roots=[...new Set(Object.keys(snapshot.targets).map(key=>key.replace(/\\/g,'/').split('#page=')[0]))];
  if(roots.length!==1)invalid();
  const owner=roots[0],rows=[];
  const map=value=>{
    const parts=String(value||'').replace(/\\/g,'/').split('#page='),base=parts[0];
    if(base!==owner&&!(/^(?:[a-z]:\/|\/)/i.test(owner)&&owner.endsWith('/'+base))||parts.length>2||parts.length===2&&!/^[1-9]\d*$/.test(parts[1]))invalid();
    return path+(parts.length===2?'#page='+parts[1]:'');
  };
  for(const [key,items] of Object.entries(snapshot.targets)){
    map(key);if(!Array.isArray(items))invalid();
    for(const item of items){
      const row={...item,target_path:map(item.target_path)};
      let ref=row.target_ref;const stringRef=typeof ref==='string';
      if(stringRef){try{ref=JSON.parse(ref);}catch{ref=null;}}
      if(ref&&typeof ref==='object'){
        ref={...ref};for(const field of ['file','path'])if(field in ref)ref[field]=map(ref[field]);
        row.target_ref=stringRef?JSON.stringify(ref):ref;
      }
      if('target_file_name' in row)row.target_file_name=path.split('/').pop();
      rows.push(row);
    }
  }
  return {schemaVersion:1,targets:{[path]:rows}};
}

async function _restoreVersionAnnotations(provider, path, snapshot, expectedRevision) {
  if (snapshot == null) return async()=>{};
  const normalized = _normalizeFolderPath(path);
  const current = await _captureVersionAnnotations(provider, normalized);
  if (snapshot.schemaVersion !== 1 || !snapshot.targets || Object.keys(snapshot.targets).some(key=>key!==normalized))
    throw Object.assign(new Error('別ファイルのアノテートは復元できません'),{status:400});
  if (expectedRevision && expectedRevision !== _contentHistoryHash(JSON.stringify(current)))
    throw Object.assign(new Error('アノテートが更新されました。再確認してください'),{status:409});
  const desired = snapshot.targets[normalized] || [], before = current.targets[normalized];
  if (!Array.isArray(desired) || desired.some(row=>_normalizeFolderPath(row.target_path).replace(/#page=\d+$/,'')!==normalized)
    || new Set(desired.map(row=>row.id)).size!==desired.length) throw Object.assign(new Error('アノテートの版が不正です'),{status:400});
  const applied=[];
  async function restoreRow(row, previous) {
    if(row) {
      const existing=(await _findAnnotationRecordsById(provider,row.id))[0]?.stored?.payload;
      if(existing && !_annotationDeleted(existing) && _normalizeFolderPath(existing.target_path).replace(/#page=\d+$/,'')!==normalized)
        throw Object.assign(new Error('アノテートは別の対象へ移動されています'),{status:409});
      await _restoreAnnotationRecord(provider,{...row,...(previous?{expected_modified:previous.modified}:{expected_absent:true})});
    } else await _deleteAnnotationRecordFully(provider,previous.id,{expectedModified:previous.modified});
  }
  async function rollback() { for(const [old,next] of [...applied].reverse()) await restoreRow(old,next); }
  try {
    for(const row of desired) {
      const old=before.find(item=>item.id===row.id)||null;
      if(JSON.stringify(old)===JSON.stringify(row))continue;
      await restoreRow(row,old);applied.push([old,row]);
    }
    for(const old of before) if(!desired.some(row=>row.id===old.id)) { await restoreRow(null,old);applied.push([old,null]); }
  }catch(error){await rollback();throw error;}
  return rollback;
}

window.MeldexFileVersionProviderOps = Object.freeze({
  save: (provider, path, options) => _saveFileVersion(provider, path, options || {}),
  read: (provider, path, version) => _readFileVersion(provider, path, version),
  captureAnnotations: (provider,path) => _captureVersionAnnotations(provider,path),
});
  /* Folder-version helpers share the enclosing Dropbox file-operations scope. */
  /* 以下の3つは gb-data-access-dropbox-fileops-versions.js が1000行を超えたため、ここへ移した（同じ関数スコープに連結される）: フォルダの中身の件数・ファイルの版の論理削除と復元。 */
async function _countFolderEntriesIncludingTrash(provider, folderPath) {
  let size = 0;
  async function walk(current) {
    for (const entry of await _listDirectoryEntries(provider, current)) {
      if (entry.handle.kind === 'directory') await walk(entry.path || _joinPath(current, entry.name));
      else size += 1;
    }
  }
  await walk(folderPath);
  return size;
}

async function _deleteFileVersion(provider, path, version) {
  const { adapter, storageKind, record, name } = await _findFileVersionRecord(provider, path, version, false, true);
  if (!record) throw new Error('バージョンが見つかりません');
  const token = _deletedVersionToken();
  await adapter.save(
    storageKind,
    record.documentId,
    { ...record.payload, deleted_at: _nowIso(), deleted_token: token },
    { expectedRevision: record.revision },
  );
  return { ok: true, token, version: name };
}

async function _undeleteFileVersion(provider, path, token) {
  const normalized = _normalizeFolderPath(path);
  const safeToken = _safeVersionName(token);
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  await _awaitPendingEditFinalizations();
  const records = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
  const record = records.find(row => row.payload?.original_relative_path === normalized && row.payload?.deleted_token === safeToken);
  if (!record) throw new Error('削除済みバージョンが見つかりません');
  await adapter.save(
    window.MeldexSystemStorage.SystemStorageKind.VERSIONS,
    record.documentId,
    { ...record.payload, deleted_at: '', deleted_token: '' },
    { expectedRevision: record.revision },
  );
  return { ok: true, version: record.payload.version_name };
}

  function _relativeToFolder(folderPath, filePath) {
    const folder = _normalizeFolderPath(folderPath);
    const file = _normalizeFolderPath(filePath);
    if (!folder) return file;
    return file === folder ? '' : (file.startsWith(folder + '/') ? file.slice(folder.length + 1) : file);
  }

  function _isFormCandidateReceiptRelPath(relPath) {
    return _normalizeFolderPath(relPath).split('/').some(part => part === '_form-candidate-receipts'
      || /^_form-candidate-[a-f0-9]{64}\.json$/i.test(part));
  }

  function _skipFolderVersionRelPath(relPath) {
    const normalized = _normalizeFolderPath(relPath);
    return _isFormCandidateReceiptRelPath(normalized) || FOLDER_VERSION_EXCLUDE_PREFIXES.some(prefix => normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix));
  }

  async function _versionFileBase64(provider, path) {
    const source = await provider.downloadAsFile(path);
    const bytes = new Uint8Array(await source.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return { content_base64: btoa(binary), byte_length: bytes.length };
  }

  async function _collectFolderVersionFiles(provider, folderPath, options = {}) {
    const base = _normalizeFolderPath(folderPath);
    const files = [];
    async function walk(current) {
      const entries = await _listDirectoryEntries(provider, current);
      for (const entry of entries) {
        if (!entry.name || (!options.includeAll && entry.name.startsWith('.'))) continue;
        const fullPath = _joinPath(current, entry.name);
        const relPath = _relativeToFolder(base, fullPath);
        if (!options.includeAll && _skipFolderVersionRelPath(relPath)) continue;
        if (entry.handle.kind === 'directory') {
          files.push({ rel_path: relPath, entry_type: 'directory', size: 0, modified: '', content_base64: null });
          await walk(fullPath);
          continue;
        }
        const ext = _splitNameAndExt(entry.name).ext.toLowerCase();
        if (!options.includeAll && FOLDER_VERSION_EXCLUDE.has(ext)) continue;
        const stats = await _fileStats(entry.handle).catch(() => ({ size: 0, modified: '' }));
        const encoded = await _versionFileBase64(provider, fullPath);
        files.push({
          rel_path: relPath,
          entry_type: 'file',
          size: stats.size || encoded.byte_length,
          modified: stats.modified || '',
          content_base64: encoded.content_base64,
        });
      }
    }
    await walk(base);
    return files;
  }

  async function _saveFolderVersion(provider, folderPath, options) {
    const normalized = _normalizeFolderPath(folderPath);
    const pointMetadata = _restorePointMetadata(options?.label || '', !!options?.auto, options?.metadata);
    if (!_shouldCreateRestorePoint(options?.label || '', !!options?.auto, options?.metadata)) {
      return { ok: true, skipped: true, reason: 'ordinary_write' };
    }
    const folder = await _resolveEntryHandle(provider, normalized);
    if (!folder || folder.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${normalized}`);
    const label = _safeNamePart(options?.label || '', '').replace(/^_+|_+$/g, '');
    const kind = options?.auto ? 'auto' : 'manual';
    const versionName = `v_${_versionTimestamp()}_${kind}${label ? '_' + label : ''}`;
    const files = await _collectFolderVersionFiles(provider, normalized, options || {});
    const totalSize = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const documentId = `folder-${_fnvFileId(normalized)}-${_fnvFileId(versionName)}`;
    await adapter.save(storageKind, documentId, {
      object_type: 'folder',
      original_relative_path: normalized,
      version_name: versionName,
      created_at: _nowIso(),
      label: options?.label || '',
      auto: !!options?.auto,
      files,
      ...(options?.include_annotations ? { annotation_snapshot: await _captureVersionAnnotations(provider, normalized) } : {}),
      exclude_patterns: [...FOLDER_VERSION_EXCLUDE],
      deleted_at: '',
      deleted_token: '',
      ...pointMetadata,
    }, { expectedRevision: null });
    return { ok: true, version: versionName, file_count: files.length, total_size: totalSize };
  }

  async function _readLegacyFolderVersion(provider, folderPath, version) {
    const normalized = _normalizeFolderPath(folderPath);
    const safeVersion = _safeVersionName(version);
    const versionDir = _joinPath(_folderVersionDir(normalized), safeVersion);
    const meta = await _readJsonSafe(provider, _joinPath(versionDir, '_meta.json'), null);
    if (!meta || typeof meta !== 'object') return null;
    const files = [];
    for (const file of (Array.isArray(meta.files) ? meta.files : [])) {
      const relPath = _safeRelativeFile(file?.rel_path || '', 'rel_path');
      const encoded = await _versionFileBase64(provider, _joinPath(versionDir, 'files', relPath));
      files.push({
        rel_path: relPath,
        size: Number(file?.size || encoded.byte_length),
        modified: file?.modified || '',
        content_base64: encoded.content_base64,
      });
    }
    return {
      object_type: 'folder',
      original_relative_path: normalized,
      version_name: safeVersion,
      created_at: meta.created || _versionCreatedFromName(safeVersion) || '',
      label: meta.label || '',
      auto: !!meta.auto,
      files,
      exclude_patterns: Array.isArray(meta.exclude_patterns) ? meta.exclude_patterns : [...FOLDER_VERSION_EXCLUDE],
      deleted_at: '',
      deleted_token: '',
      migrated_from_legacy: true,
    };
  }

  async function _listFolderVersions(provider, folderPath) {
    const normalized = _normalizeFolderPath(folderPath);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const entries = await adapter.listDocuments(storageKind);
    const versions = [];
    for (const entry of entries) {
      const meta = entry?.payload || {};
      if (meta.object_type !== 'folder' || meta.original_relative_path !== normalized || meta.deleted_at) continue;
      const files = Array.isArray(meta.files) ? meta.files : [];
      versions.push({
        name: meta.version_name,
        created: meta.created_at || _versionCreatedFromName(meta.version_name) || '',
        label: meta.label || '',
        auto: !!meta.auto,
        file_count: files.length,
        total_size: files.reduce((sum, file) => sum + Number(file?.size || 0), 0),
        ...Object.fromEntries(Object.entries(meta).filter(([key]) =>
          key === 'event_id' || key === 'snapshot_reason' || key.startsWith('content_last_editor_')
          || key.startsWith('snapshot_created_by_') || key.startsWith('next_editor_'))),
      });
    }
    const known = new Set(versions.map(row => row.name));
    const legacyDir = _folderVersionDir(normalized);
    for (const entry of await _listEntriesSafe(provider, legacyDir)) {
      if (entry.handle.kind !== 'directory' || !entry.name.startsWith('v_') || known.has(entry.name)) continue;
      const meta = await _readJsonSafe(provider, _joinPath(legacyDir, entry.name, '_meta.json'), null);
      if (!meta || typeof meta !== 'object') continue;
      const files = Array.isArray(meta.files) ? meta.files : [];
      versions.push({
        name: entry.name,
        created: meta.created || _versionCreatedFromName(entry.name) || '',
        label: meta.label || '',
        auto: !!meta.auto,
        file_count: files.length,
        total_size: files.reduce((sum, file) => sum + Number(file?.size || 0), 0),
      });
    }
    versions.sort((a, b) => String(b.name).localeCompare(String(a.name)));
    return versions;
  }

  async function _findFolderVersionRecord(provider, folderPath, version, includeDeleted, migrateLegacy) {
    const normalized = _normalizeFolderPath(folderPath);
    const safeVersion = _safeVersionName(version);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const records = await adapter.listDocuments(storageKind);
    let record = records.find(row => {
      const payload = row?.payload || {};
      return payload.object_type === 'folder'
        && payload.original_relative_path === normalized
        && payload.version_name === safeVersion
        && (includeDeleted || !payload.deleted_at);
    });
    if (!record) {
      const legacyPayload = await _readLegacyFolderVersion(provider, normalized, safeVersion);
      if (legacyPayload && migrateLegacy) {
        const documentId = `folder-${_fnvFileId(normalized)}-${_fnvFileId(safeVersion)}`;
        record = await adapter.save(storageKind, documentId, legacyPayload, { expectedRevision: null });
      } else if (legacyPayload) {
        record = { documentId: '', revision: '', payload: legacyPayload };
      }
    }
    return { adapter, storageKind, record };
  }

  async function _folderRestoreBaseline(provider, folderPath, files) {
    const plans = [];
    const seen = new Set();
    for (const file of files) {
      if (file.entry_type === 'directory') continue;
      const relPath = _safeRelativeFile(file.rel_path, 'rel_path');
      // Older snapshots may contain a prepared receipt. Never roll operation
      // completion back together with user contents, or a replay could resurrect data.
      if (_isFormCandidateReceiptRelPath(relPath)) continue;
      if (seen.has(relPath.toLowerCase())) throw new Error('復元対象のパスが重複しています');
      seen.add(relPath.toLowerCase());
      const path = _joinPath(folderPath, relPath);
      const entry = await _resolveEntryHandle(provider, path);
      if (entry && entry.kind !== 'file') throw new Error('復元先にファイル以外の項目があります');
      const current = entry ? await _readConflictSnapshot(provider, path) : { bytes: null, revision: null };
      plans.push({ path, relPath, ...current });
    }
    const token = await _conflictSnapshotSha256(new TextEncoder().encode(JSON.stringify(plans.map(plan => [plan.relPath, plan.revision]))));
    return { plans, token };
  }

  async function _readFolderVersion(provider, folderPath, version, includeRevision = false) {
    const { record } = await _findFolderVersionRecord(provider, folderPath, version, false);
    if (!record) throw new Error('フォルダバージョンが見つかりません');
    const payload={...record.payload,annotation_snapshot:_rebindVersionAnnotations(record.payload.annotation_snapshot,_normalizeFolderPath(folderPath))};
    if (!includeRevision) return payload;
    const baseline = await _folderRestoreBaseline(provider, _normalizeFolderPath(folderPath), record.payload.files || []);
    return { ...payload, restore_revision: baseline.token };
  }

  async function _readFolderVersionFile(provider, folderPath, version, file) {
    const relFile = _safeRelativeFile(file, 'file');
    const meta = await _readFolderVersion(provider, folderPath, version);
    const snapshot = (Array.isArray(meta.files) ? meta.files : []).find(row => row?.rel_path === relFile);
    if (!snapshot?.content_base64) throw new Error('バージョン内のファイルが見つかりません');
    const binary = atob(snapshot.content_base64);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return { content: new TextDecoder().decode(bytes) };
  }

  async function _restoreFolderVersion(provider, folderPath, version, options = {}) {
    const normalized = _normalizeFolderPath(folderPath);
    const folder = await _resolveEntryHandle(provider, normalized);
    if (!folder || folder.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${normalized}`);
    const safeVersion = _safeVersionName(version);
    const meta = await _readFolderVersion(provider, normalized, safeVersion);
    const protectedFile = (Array.isArray(meta.files) ? meta.files : []).find(file => {
      const relPath = _normalizeFolderPath(file?.rel_path || '');
      return relPath && _isProductionFolderNotePath(_joinPath(normalized, relPath));
    });
    if (protectedFile) {
      throw new Error('制作管理の列定義を含むフォルダ履歴は汎用復元できません');
    }
    for (const file of (Array.isArray(meta.files) ? meta.files : [])) {
      const relPath = _safeRelativeFile(file.rel_path, 'rel_path');
      const dst = _joinPath(normalized, relPath);
      if (!_productionReservedEntryProperties(dst).length) continue;
      const snapshot = meta.files.find(row => row?.rel_path === relPath);
      if (!snapshot?.content_base64) throw new Error('バージョン内のファイルが見つかりません');
      const binary = atob(snapshot.content_base64);
      _rejectProductionLegacyEntryContent(dst, new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0))));
    }
    if (typeof provider.uploadBytesConditional !== 'function') throw new Error('安全な条件付き復元を利用できません');
    const baseline = await _folderRestoreBaseline(provider, normalized, meta.files || []);
    if (options.restore_revision && options.restore_revision !== baseline.token) {
      throw Object.assign(new Error('確認後にフォルダ内のファイルが更新されました。再確認してください'), { status: 409 });
    }
    for (const plan of baseline.plans) {
      const file = meta.files.find(file => file.rel_path === plan.relPath);
      if (typeof file.content_base64 !== 'string') throw new Error('保存版の内容がありません');
      plan.nextBytes = Uint8Array.from(atob(file.content_base64), char => char.charCodeAt(0));
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, plan.path, { action: 'folder-version-restore' });
    }
    const backup = await _saveFolderVersion(provider, normalized, { auto: true, label: 'pre_restore', include_annotations: meta.annotation_snapshot != null });
    const committed = [];
    try {
      for (const plan of baseline.plans) {
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, plan.path, { action: 'folder-version-restore' });
        const saved = await provider.uploadBytesConditional(plan.path, plan.nextBytes, plan.revision);
        const revision = String(saved?.rev || saved?.revision || '');
        committed.push({ plan, revision });
        if (!revision) throw new Error('復元後の更新情報を確認できません');
        const readback = await _readConflictSnapshot(provider, plan.path);
        if (readback.sha256 !== await _conflictSnapshotSha256(plan.nextBytes)) throw new Error('復元後の内容が一致しません');
      }
      await _restoreVersionAnnotations(provider, normalized, meta.annotation_snapshot, options.annotation_revision);
    } catch (error) {
      const incomplete = [];
      for (const { plan, revision } of [...committed].reverse()) {
        try {
          if (!revision) throw new Error('更新情報不明');
          if (plan.bytes === null) await provider.deletePathConditional(plan.path, revision);
          else await provider.uploadBytesConditional(plan.path, plan.bytes, revision);
        } catch { incomplete.push(plan.relPath); }
      }
      throw Object.assign(new Error(incomplete.length
        ? `復元を完了できませんでした。元データは復元前版「${backup.version}」に保持しています。再読込してください。`
        : '復元を完了できなかったため、変更したファイルを元に戻しました。' + (error?.message || '')), { status: Number(error?.status || 500) });
    }
    return { ok: true, restored_count: baseline.plans.length, restored_files: baseline.plans.map(plan => plan.relPath) };
  }

  async function _deleteFolderVersion(provider, folderPath, version) {
    const { adapter, storageKind, record } = await _findFolderVersionRecord(provider, folderPath, version, false, true);
    if (!record) throw new Error('フォルダバージョンが見つかりません');
    const token = _deletedVersionToken();
    await adapter.save(
      storageKind,
      record.documentId,
      { ...record.payload, deleted_at: _nowIso(), deleted_token: token },
      { expectedRevision: record.revision },
    );
    return { ok: true, token, version: record.payload.version_name };
  }

  async function _undeleteFolderVersion(provider, folderPath, token) {
    const normalized = _normalizeFolderPath(folderPath);
    const safeToken = _safeVersionName(token);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const records = await adapter.listDocuments(storageKind);
    const record = records.find(row => {
      const payload = row?.payload || {};
      return payload.object_type === 'folder'
        && payload.original_relative_path === normalized
        && payload.deleted_token === safeToken;
    });
    if (!record) throw new Error('削除済みバージョンが見つかりません');
    await adapter.save(
      storageKind,
      record.documentId,
      { ...record.payload, deleted_at: '', deleted_token: '' },
      { expectedRevision: record.revision },
    );
    return { ok: true, version: record.payload.version_name };
  }

  window.MeldexFolderVersionProviderOps = Object.freeze({
    save: (provider, path, options) => _saveFolderVersion(provider, path, options || {}),
    read: (provider, path, version) => _readFolderVersion(provider, path, version),
    restoreRevision: async (provider,path,files) => (await _folderRestoreBaseline(provider,path,files)).token,
  });
  async function _findDropboxConflictedCopies(provider, limit) {
    const maxItems = Math.max(1, Math.min(Number(limit || 50), 200));
    const maxFiles = 2500;
    const maxDirs = 500;
    const items = [];
    let total = 0;
    let scannedFiles = 0;
    let scannedDirs = 0;
    let scanTruncated = false;

    async function walk(relativePath) {
      if (scanTruncated) return;
      scannedDirs += 1;
      if (scannedDirs > maxDirs) {
        scanTruncated = true;
        return;
      }
      const entries = await _listDirectoryEntries(provider, relativePath);
      for (const entry of entries) {
        const nextPath = entry.path || _joinPath(relativePath, entry.name);
        if (!entry.name || entry.name.startsWith('.')) continue;
        if (entry.handle.kind === 'directory') {
          if (entry.name === '_meldex' || entry.name === '_trash' || entry.name === 'node_modules') continue;
          await walk(nextPath);
          if (scanTruncated) return;
          continue;
        }
        scannedFiles += 1;
        if (scannedFiles > maxFiles) {
          scanTruncated = true;
          return;
        }
        if (!_isDropboxConflictName(entry.name)) continue;
        try {
          const snapshot = await _readConflictSnapshot(provider, nextPath);
          if (_resolvedConflictTombstone(snapshot.bytes)) continue;
        } catch {}
        total += 1;
        if (items.length >= maxItems) continue;
        const stats = await _fileStats(entry.handle).catch(() => ({ size: 0, modified: '' }));
        const originalPath = _originalPathForConflict(nextPath);
        items.push({
          path: nextPath,
          name: entry.name,
          folder: _dirname(nextPath),
          original_path: originalPath,
          size: Number(stats.size || 0),
          modified: stats.modified || '',
        });
      }
    }

    await walk('');
    return { items, total, truncated: total > items.length || scanTruncated, scannedFiles, scannedDirs };
  }

  handlers.push(async ({ method, body, url, pathname, signal, headers }) => {
    if (pathname === '/cloud/space-usage' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      if (typeof provider.refreshSharedSpaceUsage !== 'function') return { ok: false, error: 'Dropbox 容量確認に未対応です' };
      return provider.refreshSharedSpaceUsage();
    }

    if (pathname === '/cloud/conflicts' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const result = await _findDropboxConflictedCopies(provider, url.searchParams.get('limit') || 50);
      return {
        ok: true,
        count: result.total,
        truncated: result.truncated,
        scanned_files: result.scannedFiles,
        scanned_dirs: result.scannedDirs,
        items: result.items,
      };
    }

    if (pathname === '/cloud/conflict-detail' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const conflictPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!conflictPath || !_isDropboxConflictName(_basename(conflictPath))) throw new Error('競合コピーのパスが不正です');
      const originalPath = _originalPathForConflict(conflictPath);
      if (!originalPath) throw new Error('元ファイルの推定に失敗しました');
      const conflictEntry = await _resolveEntryHandle(provider, conflictPath);
      if (!conflictEntry || conflictEntry.kind !== 'file') throw new Error(`競合コピーが見つかりません: ${conflictPath}`);
      const originalEntry = await _resolveEntryHandle(provider, originalPath);
      const conflictSnapshot = await _readConflictSnapshot(provider, conflictPath);
      if (_resolvedConflictTombstone(conflictSnapshot.bytes)) throw new Error('この競合コピーは解消済みです');
      const originalSnapshot = originalEntry?.kind === 'file' ? await _readConflictSnapshot(provider, originalPath) : null;
      const conflictStats = await _fileStats(conflictEntry.handle).catch(() => ({ size: 0, modified: '' }));
      const originalStats = originalEntry?.kind === 'file'
        ? await _fileStats(originalEntry.handle).catch(() => ({ size: 0, modified: '' }))
        : { size: 0, modified: '' };
      const textLike = _isTextLikePath(conflictPath) && (!originalEntry || _isTextLikePath(originalPath));
      const payload = {
        ok: true,
        text_like: textLike,
        original: {
          path: originalPath,
          name: _basename(originalPath),
          exists: originalEntry?.kind === 'file',
          size: Number(originalStats.size || 0),
          modified: originalStats.modified || '',
          content: '',
          truncated: false,
          length: 0,
          revision: originalSnapshot?.revision || '',
          sha256: originalSnapshot?.sha256 || '',
        },
        conflict: {
          path: conflictPath,
          name: _basename(conflictPath),
          exists: true,
          size: Number(conflictStats.size || 0),
          modified: conflictStats.modified || '',
          content: '',
          truncated: false,
          length: 0,
          revision: conflictSnapshot.revision,
          sha256: conflictSnapshot.sha256,
        },
      };
      if (textLike) {
        const conflictPreview = _conflictSnapshotPreview(conflictSnapshot, 200000);
        payload.conflict.content = conflictPreview.content;
        payload.conflict.truncated = conflictPreview.truncated;
        payload.conflict.length = conflictPreview.length;
        if (originalEntry?.kind === 'file') {
          const originalPreview = _conflictSnapshotPreview(originalSnapshot, 200000);
          payload.original.content = originalPreview.content;
          payload.original.truncated = originalPreview.truncated;
          payload.original.length = originalPreview.length;
        }
      }
      return payload;
    }

    if (pathname === '/cloud/conflict-resolve' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const conflictPath = _normalizeFolderPath(body?.conflict_path || '');
      const action = String(body?.action || '');
      if (!conflictPath || !_isDropboxConflictName(_basename(conflictPath))) throw new Error('競合コピーのパスが不正です');
      if (!['keep_original', 'keep_conflict'].includes(action)) throw new Error('競合解消アクションが不正です');
      const originalPath = _originalPathForConflict(conflictPath);
      if (!originalPath) throw new Error('元ファイルの推定に失敗しました');
      if (action === 'keep_conflict' && _isProductionFolderNotePath(originalPath)) {
        throw new Error('制作管理の列定義へ競合コピーを適用できません');
      }
      if (action === 'keep_conflict' && _productionReservedEntryProperties(originalPath).length) {
        _rejectProductionLegacyEntryContent(originalPath, await provider.readText(conflictPath));
      }
      const conflictEntry = await _resolveEntryHandle(provider, conflictPath);
      if (!conflictEntry || conflictEntry.kind !== 'file') throw new Error(`競合コピーが見つかりません: ${conflictPath}`);
      const originalEntry = await _resolveEntryHandle(provider, originalPath);
      const expectedConflictRevision = String(body?.conflict_revision || '').trim();
      const expectedConflictSha256 = String(body?.conflict_sha256 || '').trim();
      const expectedOriginalRevision = String(body?.original_revision || '').trim();
      const expectedOriginalSha256 = String(body?.original_sha256 || '').trim();
      if (!expectedConflictRevision || !expectedConflictSha256) {
        const error = new Error('競合詳細を再読込してから解消してください');
        error.status = 428;
        error.code = 'precondition_required';
        throw error;
      }
      const conflictSnapshot = await _readConflictSnapshot(provider, conflictPath);
      const originalSnapshot = originalEntry?.kind === 'file' ? await _readConflictSnapshot(provider, originalPath) : null;
      if (conflictSnapshot.revision !== expectedConflictRevision || conflictSnapshot.sha256 !== expectedConflictSha256
        || String(originalSnapshot?.revision || '') !== expectedOriginalRevision
        || String(originalSnapshot?.sha256 || '') !== expectedOriginalSha256) {
        const error = new Error('比較後に原本または競合コピーが更新されました。詳細を再確認してください');
        error.status = 409;
        error.code = 'conflict_generation_changed';
        throw error;
      }
      const backups = {};
      const backupStamp = _conflictBackupStamp();

      if (action === 'keep_original') {
        if (originalEntry?.kind !== 'file') throw new Error('元ファイルが見つからないため、元ファイルを残す解消はできません');
        backups.conflict = await _backupConflictSide(
          provider,
          'discarded-conflict',
          conflictPath,
          backupStamp,
          conflictSnapshot,
        );
        const retired = await _retireResolvedConflict(provider, conflictSnapshot, action, backups.conflict);
        return { ok: true, action, original_path: originalPath, backups, ...retired };
      }

      if (originalEntry?.kind !== 'file') {
        const error = new Error('元ファイルがない競合コピーの安全な適用はデスクトップ版で行ってください');
        error.status = 409;
        error.code = 'missing_original_requires_desktop';
        throw error;
      }
      backups.conflict = await _backupConflictSide(
        provider,
        'applied-conflict',
        conflictPath,
        backupStamp,
        conflictSnapshot,
      );
      backups.original = await _backupConflictSide(
        provider,
        'replaced-original',
        originalPath,
        backupStamp,
        originalSnapshot,
      );
      const applied = await provider.uploadBytesConditional(originalPath, conflictSnapshot.bytes, originalSnapshot.revision);
      const appliedRevision = String(applied?.revision || applied?.rev || '').trim();
      if (!appliedRevision) {
        const error = new Error('競合コピー適用後の原本世代を確認できません');
        error.status = 503;
        error.code = 'strict_cas_unavailable';
        throw error;
      }
      let retired;
      try {
        retired = await _retireResolvedConflict(provider, conflictSnapshot, action, backups.conflict);
      } catch (error) {
        try {
          await provider.uploadBytesConditional(originalPath, originalSnapshot.bytes, appliedRevision);
        } catch (rollbackError) {
          const failed = new Error('競合解消の補償復旧に失敗しました。両世代のbackupを保持しています');
          failed.status = 500;
          failed.code = 'conflict_resolution_compensation_failed';
          failed.backups = backups;
          throw failed;
        }
        throw error;
      }
      return { ok: true, action, original_path: originalPath, backups, ...retired };
    }

    if (pathname === '/home-folder' && method === 'PUT') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(body?.path || '');
      if (!targetPath) throw new Error('path は必須です');
      const entry = await _resolveEntryHandle(provider, targetPath);
      if (!entry || entry.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${targetPath}`);
      _safeWriteJson(PWA_HOME_KEY, {
        path: targetPath,
        name: _basename(targetPath),
        namespaceKind: body?.namespaceKind === 'team_root' ? 'team_root' : 'home',
        exists: true,
        locked_folders: [],
        locked_paths: [],
      });
      return { ok: true, path: targetPath };
    }

    if (pathname === '/add-outliner-root' && method === 'POST') {
      const provider = await _requirePwaProvider('read');
      const rawPath = _normalizeFolderPath(body?.path || '');
      if (!rawPath) return { ok: false, needManualInput: true };
      const entry = await _resolveEntryHandle(provider, rawPath);
      if (!entry || entry.kind !== 'directory') return { ok: false, error: 'フォルダが見つかりません' };
      return { ok: true, path: rawPath, name: _basename(rawPath) || rawPath || 'vault' };
    }

    if (pathname === '/browse' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const browsePath = _normalizeFolderPath(url.searchParams.get('path') || url.searchParams.get('root') || '');
      const sort = url.searchParams.get('sort') || 'name';
      const order = url.searchParams.get('order') || 'asc';
/* Atomic, retry-safe batch folder-link routes shared by Cloud/PWA surfaces. */
const _folderLinkBatchFlights = new Map();
const _FOLDER_LINK_REQUEST_LIMIT = 512;

function _folderLinkBatchSummary(operation, requestId, results) {
  const summary = { ok: !results.some(row => row.status === 'failed'), operation, request_id: requestId, results };
  ['created', 'removed', 'unchanged', 'failed'].forEach(status => {
    summary[`${status}_count`] = results.filter(row => row.status === status).length;
  });
  return summary;
}

function _folderLinkBatchFingerprint(operation, body) {
  return JSON.stringify({
    operation,
    folder_path: _normalizeFolderPath(body?.folder_path || ''),
    folder_id: String(body?.folder_id || '').trim(),
    items: (Array.isArray(body?.items) ? body.items : []).map(item => ({
      file_path: _normalizeFolderPath(item?.file_path || item?.path || ''),
      file_id: String(item?.file_id || '').trim(),
    })),
  });
}

function _assertFolderLinkRequestFingerprint(record, operation, fingerprint, scopeId) {
  if (record && (record.operation !== operation || record.fingerprint !== fingerprint || record.scope_id !== scopeId)) {
    throw new Error('同じ request_id を異なるリンク操作へ再利用できません');
  }
}

async function _resolveCloudLinkFolder(provider, body) {
  const requestedPath = _normalizeFolderPath(body?.folder_path || '');
  let folderId = String(body?.folder_id || '').trim();
  let folderPath = requestedPath;
  if (folderId) {
    const byId = _normalizeFolderPath(await _findPathByFileId(provider, folderId));
    if (!byId) throw new Error('folder_id に対応するフォルダが見つかりません');
    if (requestedPath && requestedPath !== byId) throw new Error('folder_path と folder_id が同じフォルダを指していません');
    folderPath = byId;
  }
  const folderEntry = await _resolveEntryHandle(provider, folderPath);
  if (!folderPath || !folderEntry || folderEntry.kind !== 'directory') throw new Error('リンク先フォルダが見つかりません');
  const canonicalId = _fnvFileId(folderPath);
  if (folderId && folderId !== canonicalId) throw new Error('folder_id が現在のフォルダ識別子と一致しません');
  folderId = canonicalId;
  if (typeof isItemLocked === 'function' && isItemLocked(folderPath)) throw new Error('編集ロック中のフォルダにはリンクを変更できません');
  return { folderPath, folderId };
}

function _cloudFolderLinkMatches(link, fileId, folderPath, folderId, filePath, pathKey) {
  if (pathKey) {
    const folderKey = pathKey(folderPath);
    const fileKey = filePath ? pathKey(filePath) : '';
    return !!folderKey && folderKey === pathKey(link.folder_path)
      && (link.file_id === fileId || (!!fileKey && fileKey === pathKey(link.path)));
  }
  return link.file_id === fileId && (link.folder_id === folderId || (!link.folder_id && link.folder_path === folderPath));
}

async function _validateFolderLinkBatch(provider, operation, body) {
  const { folderPath, folderId } = await _resolveCloudLinkFolder(provider, body);
  const inputItems = Array.isArray(body?.items) ? body.items : [];
  if (!inputItems.length) throw new Error('items は1件以上必要です');
  const validated = [];
  const validationFailures = [];
  for (const input of inputItems) {
    const filePath = _normalizeFolderPath(input?.file_path || input?.path || '');
    let fileId = String(input?.file_id || '').trim();
    try {
      if (operation === 'add') {
        const entry = await _resolveEntryHandle(provider, filePath);
        if (!entry) throw new Error('ファイル/フォルダが見つかりません');
        if (entry.kind === 'directory' && (filePath === folderPath || folderPath.startsWith(`${filePath}/`))) {
          throw new Error('元フォルダ自身またはその配下にはリンクできません');
        }
      }
      fileId = fileId || (filePath ? _fnvFileId(filePath) : '');
      if (!fileId) throw new Error('file_id が見つかりません');
      validated.push({ file_path: filePath, file_id: fileId });
    } catch (error) {
      validationFailures.push({ file_path: filePath, file_id: fileId, folder_path: folderPath, folder_id: folderId, status: 'failed', error: error?.message || String(error) });
    }
  }
  return { folderPath, folderId, validated, validationFailures };
}

function _applyFolderLinkBatch(currentLinks, operation, validated, folderPath, folderId, pathKey) {
  const next = currentLinks.map(link => ({ ...link }));
  const results = validated.map(item => {
    const result = { ...item, folder_path: folderPath, folder_id: folderId };
    const index = next.findIndex(link => _cloudFolderLinkMatches(link, item.file_id, folderPath, folderId, item.file_path, pathKey));
    if (operation === 'add') {
      if (index >= 0) {
        if (!next[index].folder_id) next[index] = { ...next[index], folder_path: folderPath, folder_id: folderId };
        result.status = 'unchanged';
      } else {
        next.push({ ...item, path: item.file_path, name: _displayLabelForPath(item.file_path, ''), folder_path: folderPath, folder_id: folderId, added_at: new Date().toISOString() });
        result.status = 'created';
      }
    } else if (index < 0) result.status = 'unchanged';
    else {
      next.splice(index, 1);
      result.status = 'removed';
    }
    return result;
  });
  return { links: next, results };
}

async function _executeFolderLinkBatch(provider, operation, body, scopeId, fingerprint) {
  const requestId = String(body?.request_id || '').trim();
  if (requestId) {
    const current = await _folderLinksStateForProvider(provider);
    if (!Array.isArray(current?.requests)) throw new Error('フォルダリンクの再試行履歴が破損しています');
    const previous = current.requests.find(record => record.request_id === requestId);
    _assertFolderLinkRequestFingerprint(previous, operation, fingerprint, scopeId);
    if (previous) return previous.result;
  }
  const { folderPath, folderId, validated, validationFailures } = await _validateFolderLinkBatch(provider, operation, body);
  const committed = await _updateFolderLinksStateForProvider(provider, (state) => {
    if (!Array.isArray(state?.links) || !Array.isArray(state?.requests)) {
      throw new Error('フォルダリンクの再試行履歴が破損しています');
    }
    const previous = requestId ? state.requests.find(record => record.request_id === requestId) : null;
    _assertFolderLinkRequestFingerprint(previous, operation, fingerprint, scopeId);
    if (previous) return { ...state, result: previous.result };
    const applied = _applyFolderLinkBatch(state.links, operation, validated, folderPath, folderId,
      typeof _folderLinkPathKey === 'function' ? path => _folderLinkPathKey(provider, path) : undefined);
    const result = _folderLinkBatchSummary(operation, requestId, applied.results.concat(validationFailures));
    const requests = requestId ? [...state.requests, {
      request_id: requestId,
      operation,
      fingerprint,
      scope_id: scopeId,
      result,
      saved_at: new Date().toISOString(),
    }].slice(-_FOLDER_LINK_REQUEST_LIMIT) : state.requests;
    return { ...state, links: applied.links, requests, result };
  });
  return committed.result;
}

async function _handleFolderLinkBatchRoute(pathname, method, body) {
  const operation = pathname === '/folder-links/batch/add' && method === 'POST' ? 'add'
    : (pathname === '/folder-links/batch/remove' && method === 'POST' ? 'remove' : '');
  if (!operation) return undefined;
  const provider = await _requirePwaProvider('readwrite');
  const scopeId = await _folderLinksManagementScope(provider);
  const requestId = String(body?.request_id || '').trim();
  const fingerprint = _folderLinkBatchFingerprint(operation, body);
  const key = `${scopeId}:${requestId}`;
  if (requestId) {
    const flight = _folderLinkBatchFlights.get(key);
    _assertFolderLinkRequestFingerprint(flight, operation, fingerprint, scopeId);
    if (flight) return flight.promise;
  }
  const promise = _executeFolderLinkBatch(provider, operation, body, scopeId, fingerprint);
  if (requestId) _folderLinkBatchFlights.set(key, { operation, fingerprint, scope_id: scopeId, promise });
  try { return await promise; }
  finally { if (requestId) _folderLinkBatchFlights.delete(key); }
}

// Generated split parts execute at separate script boundaries in real browsers.
// Export through the established internals object instead of relying on a cross-part lexical binding.
if (globalThis.__MeldexPwaDataAccessInternals) {
  globalThis.__MeldexPwaDataAccessInternals._handleFolderLinkBatchRoute = _handleFolderLinkBatchRoute;
}
      const allFiles = _boolParam(url.searchParams.get('all_files'));
      const detail = _boolParam(url.searchParams.get('detail'));
      const foldersOnly = _boolParam(url.searchParams.get('folders_only'));
      const entries = await _listDirectoryEntries(provider, browsePath);
      const folders = [];
      const files = [];
      // Bound remote reads while avoiding one network round trip per item in
      // series. Keep input order so sorting and folder/file grouping are stable.
      for (let offset = 0; offset < entries.length; offset += 6) {
        signal?.throwIfAborted();
        const batch = await Promise.all(entries.slice(offset, offset + 6).map(entry => {
          const itemPath = entry.path || _joinPath(browsePath, entry.name);
          return _buildBrowseItem(provider, itemPath, entry.handle, { allFiles, detail, signal, classifyDirectories: allFiles || detail });
        }));
        signal?.throwIfAborted();
        for (const item of batch) {
          if (!item) continue;
          if (_isBrowseContainerItem(item)) folders.push(item);
          else if (!foldersOnly) files.push(item);
        }
      }
      const items = _sortBrowseItems(folders, sort, order).concat(_sortBrowseItems(files, sort, order));
      const existing = new Set(items.map((item) => item.path));
      const folderLinks = await _folderLinksForProvider(provider);
      for (const linked of _linkedItemsForFolder(browsePath, folderLinks, path => _folderLinkPathKey(provider, path))) {
        signal?.throwIfAborted();
        if (existing.has(linked.path)) continue;
        const entry = await _resolveEntryHandle(provider, linked.path);
        if (!entry) continue;
        const item = await _buildBrowseItem(provider, linked.path, entry.handle, { allFiles, detail, signal, classifyDirectories: allFiles || detail });
        if (!item) continue;
        if (_isBrowseContainerItem(item)) {
          items.push({ ...item, linked: true, exists: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
          continue;
        }
        if (foldersOnly) continue;
        if (item) items.push({ ...item, linked: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
      }
      if (_boolParam(url.searchParams.get('form_hierarchy'))) {
        const nested = new Set();
        for (const item of items) {
          if (item.type !== 'form-app') continue;
          try {
            const doc = JSON.parse(await provider.readText(item.path));
            if (doc.meldex?.topic_attachment === true) continue;
            if (doc.fileType !== 'meldex-form' || doc.schema_version !== 1 || !doc.sheet?.path) continue;
            const sheetPath = _normalizeFolderPath(doc.sheet.path);
            const handle = await _resolveEntryHandle(provider, sheetPath);
            if (!handle) continue;
            const child = await _buildBrowseItem(provider, sheetPath, handle, { allFiles, detail, signal, classifyDirectories: true });
            if (child?.type !== 'database') continue;
            item.children = [{ ...child, _form_parent_path: item.path }]; nested.add(sheetPath);
          } catch (_) { /* A broken form reference never hides its sheet. */ }
        }
        return items.filter(item => item.type !== 'database' || !nested.has(_normalizeFolderPath(item.path)));
      }
      return items;
    }
    if (pathname === '/check-type' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      const entry = await _resolveEntryHandle(provider, targetPath);
      if (!entry) return { type: 'unknown', exists: false };
      if (entry.kind === 'directory') {
        return { type: await _classifyDirectoryType(provider, targetPath, { signal }), exists: true };
      }
      return { type: (await _classifyFileType(provider, targetPath, {})) || 'unknown', exists: true };
    }
    if (pathname === '/images-in-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      // include_videos=1 はビューワーのフォルダ内前後移動用（サーバー版 /api/images-in-folder と同じ拡張子集合）
      const includeVideos = url.searchParams.get('include_videos') === '1';
      const videoExts = new Set(['.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v', '.ogv']);
      const includeAudio = url.searchParams.get('include_audio') === '1';
      const audioExts = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac']);
      const entries = await _listDirectoryEntries(provider, targetPath);
      const items = [];
      for (const entry of entries) {
        if (entry.handle.kind !== 'file') continue;
        const ext = _splitNameAndExt(entry.name).ext.toLowerCase();
        if (!IMAGE_EXTS.has(ext) && !(includeVideos && videoExts.has(ext)) && !(includeAudio && audioExts.has(ext))) continue;
        const itemPath = entry.path || _joinPath(targetPath, entry.name);
        const stats = await _fileStats(entry.handle);
        items.push({ name: entry.name, path: itemPath, size: stats.size, modified: stats.modified });
      }
      return items;
    }

    if (pathname === '/file' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!filePath) throw new Error('path は必須です');
      if (!_isTextLikePath(filePath)) throw new Error('Binary file cannot be read as text');
      const entry = await _resolveEntryHandle(provider, filePath);
      if (!entry || entry.kind !== 'file') {
        throw Object.assign(new Error(`ファイルが見つかりません: ${filePath}`), {
          status: 404, code: 'file_missing', meldexCode: 'file_missing',
        });
      }
      if (_boolParam(url.searchParams.get('metadata_only'))) {
        const etag = await _fileEtag(provider, filePath, entry);
        const stats = await _fileStats(entry.handle).catch(() => ({ size: 0 }));
        return {
          path: filePath,
          ...await _fileIdentityAndRevision(provider, filePath, entry, etag),
          size: Number(stats.size || 0),
        };
      }
      const snapshot = await _readFileSnapshot(provider, filePath, entry, {
        revisit: _boolParam(url.searchParams.get('note_revisit')),
      });
      if (_boolParam(url.searchParams.get('raw_text'))) {
        const content = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(snapshot.bytes);
        return {path:filePath,content,...await _fileIdentityAndRevision(provider,filePath,entry,snapshot.etag,null,content)};
      }
      if (/\.csv$/i.test(filePath)) {
        const bytes = snapshot.bytes;
        const view = new Uint8Array(bytes);
        const bom = view.length >= 3 && view[0] === 0xEF && view[1] === 0xBB && view[2] === 0xBF;
        let content;
        let encoding = bom ? 'utf-8-bom' : 'utf-8';
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          content = new TextDecoder('shift_jis', { fatal: true }).decode(bytes);
          encoding = 'cp932';
        }
        const dialect = window.MeldexCsv?.detectDialect?.(content, { encoding, bom }) || {};
        const etag = snapshot.etag;
        return {
          path: filePath,
          content,
          ...await _fileIdentityAndRevision(provider, filePath, entry, etag),
          encoding,
          bom,
          delimiter: dialect.delimiter || ',',
          newline: dialect.newline || '\n',
        };
      }
      const etag = snapshot.etag;
      const isNote = /\.md$/i.test(filePath);
      const raw = new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes);
      const content = isNote ? raw.replace(/\r\n?/g, '\n') : raw;
      return {
        path: filePath,
        content,
        display_title: window.GBPathUtils?.displayTitle?.read(content, filePath) || "",
        ...await _fileIdentityAndRevision(provider, filePath, entry, etag, null, content),
      };
    }

    if (pathname === '/file' && (method === 'PUT' || method === 'POST')) {
      const provider = await _requirePwaProvider('readwrite');
      if (body?._file_icon_write && !window.MeldexFileIcons?.matchesScope(body._file_icon_scope,provider)) {
        throw new Error('保存先が変わりました。アイコンを開き直してください');
      }
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!filePath) throw new Error('path は必須です');
      if (_isProductionFolderNotePath(filePath)) {
        throw new Error('制作管理の列定義ファイルは汎用ファイル保存から変更できません');
      }
      let content = String(body?.content ?? '');
      _rejectProductionLegacyEntryContent(filePath, content);
      const skipIfMissing = !!(body?.skip_if_missing || body?.skipIfMissing);
      const forceOverwrite = !!(body?.force_overwrite || body?.forceOverwrite);
      const createOnly = !!(body?.create_only || body?.createOnly);
      const explicitEtag = String(body?.if_match_etag || body?.ifMatchEtag || '').trim();
      const transportEtag = _dropboxTransportRevisionToken(body);
      if (explicitEtag && transportEtag && explicitEtag !== transportEtag) {
        const error = new Error('if_match_etagとtransport_revisionが一致しません');
        error.status = 400; error.code = 'revision_field_mismatch'; error.meldexCode = 'revision_field_mismatch';
        throw error;
      }
      const expectedEtag = explicitEtag || transportEtag;
      const entry = await _resolveEntryHandle(provider, filePath);
      if (!entry && skipIfMissing) return { ok: true, skipped: true, missing: true, etag: '' };
      if (entry?.kind === 'directory') throw new Error(`フォルダはファイルとして保存できません: ${filePath}`);
      if ((createOnly && entry) || (expectedEtag && !entry)) {
        _throwEtagConflict(filePath, expectedEtag, entry ? await _fileEtag(provider, filePath, entry) : '');
      }
      if (entry && !expectedEtag && !forceOverwrite && !createOnly) {
        _throwPreconditionRequired(filePath, await _fileEtag(provider, filePath, entry));
      }
      const snapshot = entry ? await _readFileSnapshot(provider, filePath, entry) : null;
      let commitEtag = expectedEtag;
      if (forceOverwrite && entry && !commitEtag) {
        if (typeof provider.refreshMetadata !== 'function') {
          const error = new Error('厳密な競合検出に必要な最新revisionを取得できません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
        const freshMeta = await provider.refreshMetadata(filePath);
        commitEtag = await _fileEtag(provider, filePath, entry, freshMeta);
        if (!commitEtag) {
          const error = new Error('厳密な競合検出に必要な最新revisionを確認できません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
      }
      const isNote = /\.md$/i.test(filePath);
      const currentContent = snapshot ? new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes) : '';
      const currentViewContent = isNote ? currentContent.replace(/\r\n?/g, '\n') : currentContent;
      if (/\.mel-map$/i.test(filePath)) {
        // Validate both sides before preparing history or uploading. Unknown future
        // formats must never be silently overwritten by an older Cloud client.
        const map = window.MeldexMapDocument;
        if (!map?.parse) throw new Error('マップの保存検査を読み込めませんでした');
        try {
          map.parse(content);
          if (currentContent) map.parse(currentContent);
        } catch (error) {
          error.status = 422; error.code = 'invalid_map_document'; error.meldexCode = 'invalid_map_document';
          throw error;
        }
      }
      if (!body?._file_icon_write && window.MeldexFileIcons) {
        content = window.MeldexFileIcons.preserve(content, currentViewContent, filePath);
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const storedTitle = titleHelper?.read(currentViewContent, filePath);
      if (titleHelper && (body?.display_title || storedTitle)) {
        content = titleHelper.write(content, body?.display_title || storedTitle, filePath);
      }
      await _assertNoBoardTypeDowngrade(provider, filePath, content);
      const incomingIdentityFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, content);
      let docIdentityFmt = incomingIdentityFmt;
      if (incomingIdentityFmt) {
        let existingDocumentId = '';
        if (entry) {
          const existingIdentityFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, currentViewContent);
          docIdentityFmt = existingIdentityFmt === incomingIdentityFmt ? incomingIdentityFmt : null;
          existingDocumentId = String(
            docIdentityFmt && window.MeldexDocumentIdentity?.readDocumentId?.(currentViewContent, docIdentityFmt)
            || '',
          );
        }
        if (docIdentityFmt) {
          content = window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(
            content,
            docIdentityFmt,
            existingDocumentId,
          ).text;
        }
      }
      if (entry && isNote) content = _preserveNoteTextFormat(content, currentContent);
      const canonical = value => isNote ? String(value).replace(/\r\n?/g, '\n') : String(value).replace(/\r\n/g, '\n');
      if (entry && canonical(content) === canonical(currentContent)) {
        // A committed write may have lost its response. Acknowledge the exact
        // current snapshot without another upload or another history version.
        await _prepareCloudFileEdit(provider, filePath, currentContent, currentContent, _versionActor(url, body), snapshot.etag, true);
        return {
          ok: true, unchanged: true,
          ...await _fileIdentityAndRevision(provider, filePath, entry, snapshot.etag, null, currentContent),
          ..._savedNoteMetadata(filePath, currentContent),
          ...(body?.include_saved_content?{saved_content:currentContent}:{}),
        };
      }
      if (entry && expectedEtag && expectedEtag !== snapshot.etag) {
        let baselineMatches = false;
        if (docIdentityFmt === 'note' && typeof body?.base_content === 'string') {
          const id = window.MeldexDocumentIdentity.readDocumentId(currentContent, 'note');
          const baseline = id ? window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(body.base_content, 'note', id).text : body.base_content;
          baselineMatches = canonical(baseline) === canonical(currentContent);
        }
        if (!baselineMatches) _throwEtagConflict(filePath, expectedEtag, snapshot.etag);
        commitEtag = snapshot.etag;
      }
      const history = await _prepareCloudFileEdit(
        provider, filePath, currentContent, content, _versionActor(url, body), commitEtag, !!entry,
      );
      let writeMeta;
      try {
        if (typeof provider.uploadBytesConditional !== 'function') {
          const error = new Error('この保存先は厳密なrevision条件付き保存に対応していません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
        writeMeta = await provider.uploadBytesConditional(
          filePath,
          new TextEncoder().encode(content),
          entry ? commitEtag : null,
        );
      } catch (error) {
        const uncertain = error?.isTimeout || error?.name === 'AbortError' || Number(error?.status) >= 500
          || (error?.name === 'TypeError' && /fetch|network|load/i.test(error.message || ''));
        // A lost upload ACK is not proof of an aborted write. Keep its durable
        // intent so the next identical-content confirmation can reconcile it.
        if (!uncertain) await _abortCloudFileEdit(history);
        throw error;
      }
      const etag = await _fileEtag(provider, filePath, null, writeMeta);
      const historySyncPending = await _commitCloudFileEdit(history, etag);
      return {
        ok: true,
        ...await _fileIdentityAndRevision(provider, filePath, null, etag, writeMeta, content),
        ..._savedNoteMetadata(filePath, content),
        ...(body?.include_saved_content?{saved_content:content}:{}),
        history_recorded: !historySyncPending,
        history_sync_pending: historySyncPending,
      };
    }

    if (pathname === '/upload-file' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!imageAftercare?.prepare || !imageAftercare?.record
          || !imageAftercare?.cancel || !imageAftercare?.drainPrepared) {
        throw new Error('Cloud画像identity aftercareが読み込まれていません');
      }
      const drainedIdentity = await imageAftercare.drainPrepared(provider);
      const embeddedSources = new Set([
        'note-drop', 'note-paste', 'note-standalone-drop',
        'board-drop', 'board-background', 'board-image-link', 'callout-icon',
      ]);
      const requestedDir = _normalizeFolderPath(url.searchParams.get('path') || body?.dir || '');
      const targetDir = embeddedSources.has(String(body?.source || '')) ? 'Meldexファイル' : requestedDir;
      if (targetDir === 'Meldexファイル') await _directoryHandle(provider, targetDir, true);
      const rawName = String(body?.filename || body?.name || 'file').split(/[\\/]/).pop();
      const fileName = _validateItemName(rawName || 'file', 'filename');
      const split = _splitNameAndExt(fileName);
      let targetName = fileName;
      let targetPath = _joinPath(targetDir, targetName);
      for (let counter = 1; await _pathExists(provider, targetPath); counter += 1) {
        targetName = `${split.stem}_${counter}${split.ext}`;
        targetPath = _joinPath(targetDir, targetName);
      }
      if (_isProductionFolderNotePath(targetPath)) {
        throw new Error('制作管理の列定義ファイルは汎用アップロードから変更できません');
      }
      const uploadBytes = _decodeUploadData(body?.data || '');
      if (_productionReservedEntryProperties(targetPath).length && /\.md$/i.test(targetPath)) {
        _rejectProductionLegacyEntryContent(targetPath, new TextDecoder().decode(uploadBytes));
      }
      let identity = null;
      if (/\.(?:apng|jpe?g|png|webp)$/i.test(targetPath)) {
        const prepared = await imageAftercare.prepare(provider, targetPath, uploadBytes, {
          source: 'upload-file', filename: targetName,
        });
        if (prepared.publish_required) {
          try {
            await _writeBytes(provider, targetPath, uploadBytes);
          } catch (error) {
            await imageAftercare.cancel(provider, prepared, error?.message).catch(console.warn);
            throw error;
          }
        }
        identity = await imageAftercare.record(
          provider, targetPath, uploadBytes, { source: 'upload-file', prepared },
        );
      } else {
        await _writeBytes(provider, targetPath, uploadBytes);
      }
      return {
        ok: true, path: targetPath, name: targetName,
        aftercare_pending: !!identity?.aftercare_pending || drainedIdentity.blocked > 0,
      };
    }

    if (pathname === '/file-meta' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      const entry = await _resolveEntryHandle(provider, targetPath);
      if (!entry) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
      if (entry.kind === 'directory') {
        const directoryStats = typeof provider.statPath === 'function'
          ? await provider.statPath(targetPath).catch(() => null)
          : null;
        return {
          created: directoryStats?.created || directoryStats?.modified || '',
          modified: directoryStats?.modified || '',
          kind: 'folder',
        };
      }
      const stats = await _fileStats(entry.handle);
      return {
        created: stats.modified,
        modified: stats.modified,
        size: stats.size,
        kind: 'file',
      };
    }

    if (pathname === '/folder-links' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      let folderPath = _normalizeFolderPath(url.searchParams.get('folder') || '');
      const folderId = String(url.searchParams.get('folder_id') || '').trim();
      if (!folderPath && folderId) folderPath = await _findPathByFileId(provider, folderId);
      const result = [];
      for (const link of (await _folderLinksForProvider(provider)).filter((row) => (folderId ? row.folder_id === folderId : row.folder_path === folderPath))) {
        result.push({
          file_id: link.file_id,
          path: link.path,
          name: _displayLabelForPath(link.path, ''),
          exists: !!(await _resolveEntryHandle(provider, link.path)),
          linked: true,
          link_folder_path: link.folder_path || folderPath,
        });
      }
      return result;
    }

    const folderLinkRoute = internals._handleFolderLinkBatchRoute;
    const folderLinkBatchResult = typeof folderLinkRoute === 'function'
      ? await folderLinkRoute(pathname, method, body) : undefined;
    if (folderLinkBatchResult !== undefined) return folderLinkBatchResult;

    if (pathname === '/folder-links/add' && method === 'POST') {
      const filePath = _normalizeFolderPath(body?.file_path || '');
      if (typeof folderLinkRoute !== 'function') throw new Error('フォルダリンク一括処理を利用できません');
      const batch = await folderLinkRoute('/folder-links/batch/add', 'POST', {
        ...body,
        items: [{ file_path: filePath }],
        request_id: String(body?.request_id || `single-add-${Date.now()}-${Math.random()}`),
      });
      const row = batch.results[0];
      if (row?.status === 'failed') throw new Error(row.error || 'リンク登録に失敗しました');
      return { ok: true, file_id: row.file_id, folder_path: row.folder_path, folder_id: row.folder_id, created: row.status === 'created' };
    }

    if (pathname === '/folder-links/remove' && method === 'POST') {
      const fileId = String(body?.file_id || '').trim();
      if (typeof folderLinkRoute !== 'function') throw new Error('フォルダリンク一括処理を利用できません');
      const batch = await folderLinkRoute('/folder-links/batch/remove', 'POST', {
        ...body,
        items: [{ file_id: fileId, file_path: _normalizeFolderPath(body?.file_path || '') }],
        request_id: String(body?.request_id || `single-remove-${Date.now()}-${Math.random()}`),
      });
      const row = batch.results[0];
      if (row?.status === 'failed') throw new Error(row.error || 'リンク解除に失敗しました');
      return { ok: true, removed: row.status === 'removed' };
    }

    if (pathname === '/file-folders' && method === 'GET') {
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      const result = [];
      const physical = _dirname(filePath);
      if (physical) result.push({ folder: physical, type: 'physical' });
      const fileId = filePath ? _fnvFileId(filePath) : '';
      const provider = await _requirePwaProvider('read');
      (await _folderLinksForProvider(provider)).filter((link) => link.file_id === fileId).forEach((link) => {
        result.push({ folder: link.folder_path, type: 'link', file_id: fileId, added_at: link.added_at || '' });
      });
      return result;
    }

    if (pathname === '/backlinks' && method === 'GET' && url.searchParams.get('target')) {
      const provider = await _requirePwaProvider('read');
      return _queryBacklinks(provider, url.searchParams.get('target') || '');
    }

    if (pathname === '/backlinks/rebuild' && method === 'POST') return { ok: true, mode: 'live-scan' };
    if (pathname === '/backlinks/update' && method === 'POST') {
      const normalizedPath = _normalizeFolderPath(body?.path || '');
      if (!normalizedPath) return { ok: false, error: 'path required' };
      return { ok: true, path: normalizedPath };
    }

    if (pathname === '/references/delete-impact' && method === 'POST') {
      // ファイル参照整合性・削除警告・全ファイルバックリンク実装計画 Phase 4:
      // 削除確認ダイアログの被参照警告(gb-delete-impact-warning.js)向け。
      // Desktop側 /api/references/delete-impact の Cloud（Dropbox直結）等価。
      const provider = await _requirePwaProvider('read');
      const items = Array.isArray(body?.items) ? body.items : [];
      const gate = window.MeldexCloudDeleteConfirmation;
      if (!gate?.prepareProviderDelete) {
        const error = new Error('削除確認の永続ストレージを利用できません');
        error.status = 503;
        throw error;
      }
      return gate.prepareProviderDelete({
        provider, items, operation: body?.operation,
        queryImpact: (currentProvider, currentItems) => _queryDeleteImpact(currentProvider, currentItems),
      });
    }

    if (pathname === '/annotations' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('target') || '');
      const targetId = String(url.searchParams.get('target_id') || '').trim();
      const annId = String(url.searchParams.get('ann_id') || '').trim();
      const user = String(url.searchParams.get('user') || '').trim();
      const annType = String(url.searchParams.get('ann_type') || '').trim();
      const limitValue = Number(url.searchParams.get('limit') || 200);
      const limit = Number.isFinite(limitValue) ? Math.floor(limitValue) : 200;
      let rows = (await _listAnnotationRecords(provider, {
        annId, targetId, targetPath, user, annType, limit, bulk: true,
      })).map(_annotationRow);
      if (annId) rows = rows.filter(row => String(row.id || '') === annId);
      else if (targetId) rows = rows.filter(row => String(row.target_id || '') === targetId);
      else if (targetPath) rows = rows.filter(row => _normalizeFolderPath(row.target_path || '') === targetPath);
      if (user) rows = rows.filter(row => String(row.user || '') === user);
      if (annType) rows = rows.filter(row => String(row.type || '') === annType);
      rows.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
      return limit > 0 ? rows.slice(0, limit) : rows;
    }
    if (pathname === '/annotations' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const now = _nowIso();
      const record = _mergeAnnotationRecord(null, body || {}, { id: _randomId('ann'), now });
      const saved = await _writeAnnotationRecord(provider, record);
      return { ok: true, id: record.id, created: record.created, modified: record.modified,
        ...(body?.return_saved_row === true ? { saved_annotation: _annotationRow(saved) } : {}) };
    }
    if (pathname === '/annotations/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const id = body?.id ? _safeId(body.id, 'annotation id') : _randomId('ann');
      return _restoreAnnotationRecord(provider, { ...(body || {}), id });
    }
    if (pathname === '/annotations/orphan-by-target' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const now = _nowIso();
      const targetFileName = _basename(body?.target_file || '');
      const cascade = !!body?.cascade_container;
      let directCount = 0;
      let cascadeCount = 0;
      const records = await _listAnnotationRecords(provider);
      for (const record of records) {
        const matchedWithoutCascade = _annotationMatchesOrphan(record, body || {}, false);
        const matchedWithCascade = !matchedWithoutCascade && _annotationMatchesOrphan(record, body || {}, cascade);
        if (!matchedWithoutCascade && !matchedWithCascade) continue;
        record.orphan = 1;
        record.orphaned_at = now;
        record.target_file_name = targetFileName;
        if (body?.target_snapshot && !record.target_snapshot) record.target_snapshot = body.target_snapshot;
        record.modified = now;
        record.modified_at = now;
        if (matchedWithoutCascade) directCount += 1;
        else cascadeCount += 1;
        await _writeAnnotationRecord(provider, record);
      }
      return { ok: true, orphaned: directCount, cascade_orphaned: cascadeCount };
    }
    if (pathname === '/annotation/screenshot-source' && method === 'GET') {
      const provider=await _requirePwaProvider('read');
      const path=url.searchParams.get('path')||'';
      if(!/\.png$/i.test(path))return {source_link:null};
      const file=await provider.downloadAsFile(path);
      return {source_link:window.GBScreenshotPng.read(new Uint8Array(await file.arrayBuffer()))};
    }
    if (pathname === '/annotation/screenshot' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!imageAftercare?.prepare || !imageAftercare?.record
          || !imageAftercare?.cancel || !imageAftercare?.drainPrepared) {
        throw new Error('Cloud画像identity aftercareが読み込まれていません');
      }
      const drainedIdentity = await imageAftercare.drainPrepared(provider);
      const dataUrl = String(body?.data || '');
      if (!dataUrl) throw new Error('data は必須です');
      const ts = _versionTimestamp();
      const configuredFolder = String(body?.target_path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const targetPath = _joinPath(configuredFolder || 'スクリーンショット', `screenshot_${ts}.png`);
      let screenshotBytes = _decodeUploadData(dataUrl);
      const sourceTarget = String(body?.source_target || body?.sourceTarget || '').trim();
      const sourceLink=window.GBScreenshotPng.validate(body?.source_link,sourceTarget);
      if(sourceLink)screenshotBytes=window.GBScreenshotPng.embed(screenshotBytes,sourceLink);
      const annotationTarget = sourceTarget || targetPath;
      // アノテートrecordはbytes publish前に確定させ、identity claimと同じ
      // prepare済みintentへ連動書込みとして持たせる(固有形式付随物廃止・
      // 管理データ一元化計画 §10.1)。これによりアノテート書込みの失敗も
      // aftercare_pending化され、identity claimと同じdrain/復帰対象になる。
      const annRecord = _mergeAnnotationRecord(null, {
        type: 'screenshot',
        target_path: annotationTarget,
        user: _currentUserName(body),
        data: {
          path: targetPath,
          mode: String(body?.mode || ''),
          width: body?.width || null,
          height: body?.height || null,
          source_file: sourceTarget ? _basename(sourceTarget) : null,
          ...(sourceLink?{source_link:sourceLink}:{}),
        },
      }, { id: _randomId('ann'), now: _nowIso() });
      const prepared = await imageAftercare.prepare(provider, targetPath, screenshotBytes, {
        source: 'annotation-screenshot', filename: _basename(targetPath),
        linkedWrite: { kind: 'annotation-record', payload: annRecord },
      });
      if (prepared.publish_required) {
        try {
          await _writeBytes(provider, targetPath, screenshotBytes);
        } catch (error) {
          await imageAftercare.cancel(provider, prepared, error?.message).catch(console.warn);
          throw error;
        }
      }
      const identity = await imageAftercare.record(
        provider, targetPath, screenshotBytes, { source: 'annotation-screenshot', prepared },
      );
      return {
        ok: true, path: targetPath,
        id: annRecord.id, annotation_id: annRecord.id,
        aftercare_pending: !!identity.aftercare_pending || drainedIdentity.blocked > 0,
      };
    }
    if (/^\/annotations\/[^/]+$/.test(pathname) && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      const id = _safeId(pathname.split('/').pop(), 'annotation id');
      const existing = await _readAnnotationRecord(provider, id);
      if (!existing) throw new Error('アノテートが見つかりません');
      const modified = existing.modified || existing.modified_at || existing.created || existing.created_at || '';
      if (body?.expected_modified && modified !== body.expected_modified) {
        const error = new Error('他の画面で更新されたためアノテートを変更できません');
        error.status = 409; throw error;
      }
      const updateBody = {};
      ANNOTATION_UPDATE_KEYS.forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(body || {}, key)) updateBody[key] = body[key];
      });
      const record = _mergeAnnotationRecord(existing, updateBody, { id, now: _nowIso() });
      await _writeAnnotationRecord(provider, record, { expectedModified: modified });
      return { ok: true, modified: record.modified };
    }
    if (/^\/annotations\/[^/]+$/.test(pathname) && method === 'DELETE') {
      const provider = await _requirePwaProvider('readwrite');
      const id = _safeId(pathname.split('/').pop(), 'annotation id');
      await _deleteAnnotationRecordFully(provider, id, { expectedModified: url.searchParams.get('expected_modified') || '' });
      return { ok: true };
    }

    if (pathname === '/view-lock' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const viewKey = String(url.searchParams.get('view_key') || '').trim();
      if (!viewKey) throw new Error('view_key required');
      return _readViewLockRecord(provider, viewKey);
    }
    if (pathname === '/view-lock' && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      const viewKey = String(body?.view_key || '').trim();
      if (!viewKey) throw new Error('view_key required');
      const locked = _annotationFlag(body?.locked);
      const entry = {
        view_key: viewKey,
        target_path: _normalizeFolderPath(body?.target_path || ''),
        pane_id: String(body?.pane_id || ''),
        target_kind: String(body?.target_kind || ''),
        locked,
        state: body?.state && typeof body.state === 'object' ? body.state : {},
        locked_at: locked ? _nowIso() : '',
        locked_by: String(body?.locked_by || ''),
      };
      await _writeViewLockRecord(provider, viewKey, entry);
      return { ok: true, view_key: viewKey, locked };
    }

    if (/^\/version\/(list-db|read-db|save-db|restore-db)/.test(pathname)) return _phaseUnsupported('シート履歴', 'Phase 4');
    if (pathname === '/version/list-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _listFolderVersions(provider, url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFolderVersion(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '', true);
    }
    if (pathname === '/version/read-folder-file' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFolderVersionFile(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '', url.searchParams.get('file') || '');
    }
    if (pathname === '/version/save-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const actor = _versionActor(url, body);
      return _saveFolderVersion(provider, body?.path || '', {
        label: body?.label || '', auto: !!body?.auto,
        include_annotations: !!body?.include_annotations,
        metadata: _snapshotActorMetadata(actor, actor, body?.auto ? 'periodic_auto' : 'manual', '', null, ''),
      });
    }
    if (pathname === '/version/restore-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _restoreFolderVersion(provider, body?.path || '', body?.version || '', body || {});
    }
    if (pathname === '/version/delete-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _deleteFolderVersion(provider, body?.path || '', body?.version || '');
    }
    if (pathname === '/version/undelete-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _undeleteFolderVersion(provider, body?.path || '', body?.token || '');
    }
    if (pathname === '/version/list' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _listFileVersions(provider, url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFileVersion(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '');
    }
    if (pathname === '/version/save' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const actor = _versionActor(url, body);
      return _saveFileVersion(provider, body?.path || '', {
        label: body?.label || '', auto: !!body?.auto, max_auto: body?.max_auto,
        metadata: _snapshotActorMetadata(actor, actor, body?.auto ? 'periodic_auto' : 'manual', '', null, ''),
      });
    }
    if (pathname === '/version-panel/timeline' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _buildCloudVersionTimeline(provider, url);
    }
    if (pathname === '/version/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _restoreFileVersion(provider, body?.path || '', body?.version || '', body || {});
    }
    if (pathname === '/version/delete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _deleteFileVersion(provider, body?.path || '', body?.version || '');
    }
    if (pathname === '/version/undelete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _undeleteFileVersion(provider, body?.path || '', body?.token || '');
    }

    if (/^\/cal(\/|$)/.test(pathname)) {
      if (method === 'GET') {
        if (pathname === '/cal/sync/status') return { enabled: false, configured: false, unsupported: true };
        return [];
      }
      return _phaseUnsupported('カレンダー', 'Phase 3');
    }
    if (/^\/calendar-db(\/|$)/.test(pathname)) {
      if (method === 'GET') return [];
      return _phaseUnsupported('カレンダー', 'Phase 3');
    }
    if (/^\/chat\/(list|search)/.test(pathname) && method === 'GET') return [];
    if (pathname === '/chat/load' && method === 'GET') return { messages: [], title: '', unsupported: true };
    if (pathname === '/chat/save' && method === 'POST') return _phaseUnsupported('チャット', 'Phase 3');
    if (pathname === '/chat/stream' && method === 'POST') return _phaseUnsupported('チャット', 'Phase 3');
    if (/^\/collab\/(rooms|messages)/.test(pathname) && method === 'GET') return [];
    if (/^\/collab\//.test(pathname)) return _phaseUnsupported('チャット', 'Phase 3');

    if (pathname === '/outliner/add' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      let parent = _normalizeFolderPath(body?.parent || '');
      const type = String(body?.type || '');
      if (type === 'form-app') {
        const home = await window.MeldexDataAccess.requestJson('/home-folder', { method: 'GET' });
        const personal = _normalizeFolderPath(home?.path || '');
        if (!personal || home.exists === false || personal.split('/').some(part => part === '..' || part === '.'))
          throw new Error('個人のホームを設定してください');
        if (parent.split('/').some(part => part === '..' || part === '.')
          || parent !== personal && !parent.startsWith(personal + '/')) parent = personal;
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const managed = ['page','board','database','calendar','scriptnote','form-app','map'].includes(type);
      const title = managed && titleHelper ? titleHelper.validate(body?.label || '無題') : null;
      const label = title !== null ? titleHelper.storageName(title) : _validateItemName(body?.label || '無題', 'label');
      const shown = name => title !== null && title !== label ? title : name;
      const titled = (text, path) => title !== null && title !== label ? titleHelper.write(text,title,path,type) : text;
      const createText = async (path, text) => {
        if (typeof provider.uploadBytesConditional !== 'function') {
          throw Object.assign(new Error('新規ファイルの安全な作成を利用できません'), { status: 503, code: 'strict_cas_unavailable' });
        }
        const identity = window.MeldexDocumentIdentity;
        const format = identity?.formatForPath?.(path, text);
        const content = format ? identity.ensureDocumentId(text, format).text : text;
        return provider.uploadBytesConditional(path, new TextEncoder().encode(content), null);
      };
      const blockedCreate = {
        database: ['シート', 'Phase 4'],
        calendar: ['カレンダー', 'Phase 3'],
      }[type];
      if (blockedCreate) throw new Error(_phaseUnsupported(blockedCreate[0], blockedCreate[1]).error);
      if (type === 'folder') {
        const labelName = await _uniqueName(provider, parent, label, '');
        const targetPath = _joinPath(parent, labelName);
        await _directoryHandle(provider, targetPath, true);
        return { ok: true, node: { type: 'folder', label: shown(labelName), path: targetPath, children: [] } };
      }
      if (type === 'page') {
        const labelName = await _uniqueName(provider, parent, label, '.md');
        const targetPath = _joinPath(parent, labelName + '.md');
        await createText(targetPath, titled(`# ${shown(labelName)}\n\n`, targetPath));
        return { ok: true, node: { type: 'page', label: shown(labelName), path: targetPath } };
      }
      if (type === 'database') {
        const labelName = await _uniqueName(provider, parent, label, '');
        const targetPath = _joinPath(parent, labelName);
        await _directoryHandle(provider, targetPath, true);
        await provider.writeText(_joinPath(targetPath, labelName + '.md'), `# ${labelName}\n\n`);
        return { ok: true, node: { type: _phase1SurfaceType('database', 'directory'), label: shown(labelName), path: targetPath } };
      }
      if (type === 'scriptnote') {
        const labelName = await _uniqueName(provider, parent, label, '.mel-scenario');
        const targetPath = _joinPath(parent, labelName + '.mel-scenario');
        await createText(targetPath, JSON.stringify({
          fileType: 'meldex-scriptnote',
          schema_version: 4,
          version: 1,
          title: shown(labelName),
          ...(title !== null && title !== label ? {display_title:title} : {}),
          layoutMode: 'manga',
          editor: { viewMode: 'horizontal', wrapMode: true, textWidth: 20, lineHeight: 1.5, letterSpacing: 0.02, fontH: '', fontV: '', colors: null },
          scenarioTypes: [],
          characters: [],
          characterDb: [],
          notes: [],
          rows: [],
          source: { importedFrom: '', modeName: 'マンガ縦書き' },
        }, null, 2));
        return { ok: true, node: { type: 'scriptnote', label: shown(labelName), path: targetPath } };
      }
      if (type === 'form-app') {
        const labelName = await _uniqueName(provider, parent, label, '.mel-form');
        const targetPath = _joinPath(parent, labelName + '.mel-form');
        const createdSheet = await window.MeldexDataAccess.requestJson('/outliner/add', {
          method: 'POST', headers, body: { type: 'database', parent, label: labelName + 'のシート' },
        });
        const sheetPath = createdSheet?.node?.path;
        if (!sheetPath) throw new Error('シートを作成できませんでした');
        let content = JSON.stringify({fileType:'meldex-form',schema_version:1,title:shown(labelName),sheet:{path:sheetPath},layout:null,formConfig:{mode:'entry'}},null,2);
        content = titled(content,targetPath);
        if (window.MeldexDocumentIdentity) content = window.MeldexDocumentIdentity.ensureDocumentId(content,'form').text;
        let formContent = null;
        try {
          await window.MeldexDataAccess.requestJson('/db-metadata?path=' + encodeURIComponent(sheetPath), {
            method: 'PUT', headers, body: { default_form_path: targetPath },
          });
          const saved = await window.MeldexDataAccess.requestJson('/file?path=' + encodeURIComponent(targetPath), {
            method: 'PUT', headers, body: { content, create_only: true, ...(body?.include_form_content === true ? { include_saved_content: true } : {}) },
          });
          if (body?.include_form_content === true && saved?.etag && typeof saved.saved_content === 'string') {
            formContent = { path: targetPath, content: saved.saved_content, etag: saved.etag };
          }
        } catch (error) {
          // A remote write may have committed before its response was lost.
          // Retain the sheet rather than risk deleting a form's answer data.
          error.userMessage = 'フォームの作成を確認できませんでした。シートは「' + sheetPath + '」に残っています。';
          throw error;
        }
        return {ok:true,node:{type:'form-app',label:shown(labelName),path:targetPath,companion_paths:[sheetPath]},
          ...(formContent ? {form_content:formContent} : {})};
      }
      if (type === 'map') {
        const labelName = await _uniqueName(provider, parent, label, '.mel-map');
        const targetPath = _joinPath(parent, labelName + '.mel-map');
        if (typeof internals._requireUnlockedPath !== 'function') throw new Error('編集ロックを確認できません');
        await internals._requireUnlockedPath(provider, parent, { action: 'outliner-add-parent' });
        await internals._requireUnlockedPath(provider, targetPath, { action: 'outliner-add-map' });
        const doc = window.MeldexMapDocument.create(shown(labelName));
        await createText(targetPath, titled(JSON.stringify(doc, null, 2), targetPath));
        return { ok: true, node: { type: 'map', label: shown(labelName), path: targetPath } };
      }
      if (type === 'board') {
        const labelName = await _uniqueName(provider, parent, label, '.mel-board');
        const targetPath = _joinPath(parent, labelName + '.mel-board');
        let boardContent = '---\ntype: board\nschema_version: 1\n---\n';
        boardContent = titled(boardContent, targetPath);
        if (window.MeldexDocumentIdentity) boardContent = window.MeldexDocumentIdentity.ensureDocumentId(boardContent, 'board').text;
        await createText(targetPath, boardContent);
        return { ok: true, node: { type: _phase1SurfaceType('board', 'file'), label: shown(labelName), path: targetPath } };
      }
      if (type === 'calendar') {
        const labelName = await _uniqueName(provider, parent, label, '');
        const targetPath = _joinPath(parent, labelName);
        await _directoryHandle(provider, targetPath, true);
        await provider.writeText(_joinPath(targetPath, labelName + '.md'), `---\ntype: calendar-db\n---\n# ${labelName}\n\n`);
        return { ok: true, node: { type: _phase1SurfaceType('calendar', 'directory'), label: shown(labelName), path: targetPath } };
      }
      throw new Error(`不正なタイプ: ${type}`);
    }

    if (pathname === '/outliner/rename' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const oldPath = _normalizeFolderPath(body?.old_path || '');
      _rejectProductionStructureMutation(oldPath, '名前変更');
      if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(oldPath)) {
        throw new Error('制作管理の管理リスト名はシート上のトピック名から変更してください');
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const source = await _resolveEntryHandle(provider, oldPath);
      if (!source) throw new Error(`見つかりません: ${oldPath}`);
      // タイトル＝ファイル名（デスクトップ版の /api/outliner/rename と同じ規則）。
      // 使えない文字は置き換えたファイル名にし、元の表記は表示タイトルに残す。
      let titleOnly = false;
      let newName = '';
      let displayName = '';
      let keepDisplayTitle = false;
      if (titleHelper && ['page','board','database','calendar','scenario','scriptnote','timer','form-app'].includes(body?.type)) {
        displayName = titleHelper.validate(body?.new_name);
        const currentStem = source.kind === 'directory' ? _basename(oldPath) : _splitNameAndExt(_basename(oldPath)).stem;
        const fileName = titleHelper.storageName(displayName);
        titleOnly = body?.title_only === true || fileName === currentStem;
        newName = titleOnly ? displayName : fileName;
        if (!titleOnly) {
          const existingTitlePath = source.kind === 'directory' ? _joinPath(oldPath,_basename(oldPath)+'.md') : oldPath;
          let hadDisplayTitle = false;
          if (source.kind !== 'directory' || await _pathExists(provider,existingTitlePath)) {
            hadDisplayTitle = !!titleHelper.read(await provider.readText(existingTitlePath),existingTitlePath);
          }
          keepDisplayTitle = hadDisplayTitle || displayName !== fileName;
        }
      } else {
        newName = _validateItemName(body?.new_name || '', 'new_name');
      }
      if (titleOnly) {
        const titlePath = source.kind === 'directory' ? _joinPath(oldPath,_basename(oldPath)+'.md') : oldPath;
        const loaded = await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{method:'GET'});
        const content = titleHelper.write(loaded.content,newName,titlePath,body?.type);
        const saved = await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{
          method:'PUT',headers,body:{content,display_title:newName,if_match_etag:loaded.etag,transport_revision:loaded.transport_revision},
        });
        return {...saved,ok:true,new_path:oldPath,new_name:newName,title_only:true,file_id:_fnvFileId(oldPath)};
      }
      const parentPath = _dirname(oldPath);
      const sourceName = _basename(oldPath);
      if (source.kind === 'directory') {
        const newPath = _joinPath(parentPath, newName);
        if (newPath !== oldPath && await _pathExists(provider, newPath)) throw new Error(`既に存在: ${newName}`);
        const annotationPlan = newPath !== oldPath
          ? await _prepareAnnotationsForPathMutation(provider, {
            action: 'rename', oldPath, newPath, isFolder: true,
          }) : [];
        const warnings = [];
        if (newPath !== oldPath) {
          await _moveEntry(provider, oldPath, newPath);
          await _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, newPath, true));
          await _runPostMutationStep(warnings, 'csv-sidecars', () => (
            _relocateCsvSidecars(provider, oldPath, newPath, true, false)
          ));
        }
        await _runPostMutationStep(warnings, 'folder-note', async () => {
          const oldNotePath = _joinPath(newPath, sourceName + '.md');
          const newNotePath = _joinPath(newPath, newName + '.md');
          if (await _pathExists(provider, oldNotePath) && !await _pathExists(provider, newNotePath)) {
            await _moveEntry(provider, oldNotePath, newNotePath);
            await _runPostMutationStep(warnings, 'folder-note-version-history', () => _relocateVersionHistory(provider, _joinPath(oldPath, sourceName + '.md'), newNotePath, false));
          }
          if (keepDisplayTitle && await _pathExists(provider, newNotePath)) {
            await provider.writeText(newNotePath, titleHelper.write(await provider.readText(newNotePath), displayName, newNotePath, body?.type));
          }
        });
        await _runPostMutationStep(warnings, 'stored-paths', () => (
          typeof _rewriteStoredPathsForProvider === 'function'
            ? _rewriteStoredPathsForProvider(provider, oldPath, newPath, true)
            : Promise.resolve(_rewriteStoredPaths(oldPath, newPath, true))
        ));
        await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath, isFolder: true }, warnings);
        await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
          action: 'rename', oldPath, newPath, isFolder: true, annotationPlan,
        }));
        let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        await _runPostMutationStep(warnings, 'references', async () => {
          relocate = await _relocateReferences(provider, oldPath, newPath, true, { sameParentAliases: body?.type === 'database' });
        });
        return { ok: true, new_path: newPath, file_id: _fnvFileId(newPath), relocate, ..._resultWarnings(warnings) };
      }
      const split = _splitNameAndExt(sourceName);
      const nextPath = _joinPath(parentPath, newName + split.ext);
      if (nextPath !== oldPath && await _pathExists(provider, nextPath)) throw new Error(`既に存在: ${newName + split.ext}`);
      const annotationPlan = nextPath !== oldPath
        ? await _prepareAnnotationsForPathMutation(provider, {
          action: 'rename', oldPath, newPath: nextPath, isFolder: false,
        }) : [];
      // Forms also store their name inside JSON. Use the same conditional write
      // and rollback as scenarios, preserving the document ID and all other fields.
      const scenarioRename = ['scenario', 'scriptnote', 'form-app'].includes(body?.type);
      let scenarioSnapshot = null;
      let scenarioContent = '';
      if (scenarioRename) {
        scenarioSnapshot = await _readFileSnapshot(provider, oldPath, source);
        const original = new TextDecoder('utf-8', { ignoreBOM: true }).decode(scenarioSnapshot.bytes);
        const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
        const doc = JSON.parse(original.replace(/^\uFEFF/, ''));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(body?.type === 'form-app' ? 'フォーム文書の形式が不正です' : 'シナリオ文書の形式が不正です');
        const hasDisplayTitle = !!titleHelper?.read(original.replace(/^\uFEFF/, ''), oldPath);
        const desiredTitle = displayName || newName;
        if (doc.title === desiredTitle && (!hasDisplayTitle || doc.display_title === desiredTitle)) {
          scenarioContent = original;
        } else {
          doc.title = desiredTitle;
          if (hasDisplayTitle || keepDisplayTitle) doc.display_title = desiredTitle;
          scenarioContent = bom + JSON.stringify(doc, null, 2);
        }
      }
      if (split.ext === '.md' && String(body?.type || '') === 'page') {
        const original = await provider.readText(oldPath);
        const heading = displayName || newName;
        // デスクトップ版（meldex_api_outliner の re.sub(r"^# .+", count=1)）と同じく、
        // ファイル先頭が見出しの時だけ書き換える。以前は m フラグで本文中の最初の
        // 「# 見出し」を探していたため、frontmatter付きノートの本文見出しを名前で
        // 上書きしていた（実データ388件が該当）。
        await provider.writeText(oldPath, original.replace(/^# .+/, () => '# ' + heading));
      }
      if (keepDisplayTitle && !scenarioRename) {
        await provider.writeText(oldPath, titleHelper.write(await provider.readText(oldPath), displayName, oldPath, body?.type));
      }
      if (scenarioRename) {
        await _commitScenarioRenameTitle(provider, oldPath, nextPath, scenarioSnapshot, scenarioContent,
          path => _readFileSnapshot(provider, path));
      } else if (nextPath !== oldPath) {
        await _moveEntry(provider, oldPath, nextPath);
      }
      const warnings = [];
      await _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, nextPath, false));
      await _runPostMutationStep(warnings, 'csv-sidecar', () => (
        _relocateCsvSidecars(provider, oldPath, nextPath, false, false)
      ));
      await _runPostMutationStep(warnings, 'stored-paths', () => (
        typeof _rewriteStoredPathsForProvider === 'function'
          ? _rewriteStoredPathsForProvider(provider, oldPath, nextPath, false)
          : Promise.resolve(_rewriteStoredPaths(oldPath, nextPath, false))
      ));
      await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath: nextPath, isFolder: false }, warnings);
      await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
        action: 'rename', oldPath, newPath: nextPath, isFolder: false, annotationPlan,
      }));
      let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      await _runPostMutationStep(warnings, 'references', async () => {
        relocate = await _relocateReferences(provider, oldPath, nextPath, false, { sameParentAliases: body?.type === 'form-app' });
      });
      return { ok: true, new_path: nextPath, file_id: _fnvFileId(nextPath), relocate,
        ...(scenarioRename ? { etag: await _fileEtag(provider, nextPath) } : {}), ..._resultWarnings(warnings) };
    }
/* Dropbox Cloud file identity/revision helpers continuation (hoisted declarations used by the /file routes in part02). */
    function _preserveNoteTextFormat(text, original) {
      const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
      original = original.replace(/^\uFEFF/, '');
      text = String(text).replace(/^\uFEFF/, '');
      const endings = original.match(/\r\n|\r|\n/g) || [];
      if (!endings.length) return bom + text;
      const counts = new Map();
      for (const ending of endings) counts.set(ending, (counts.get(ending) || 0) + 1);
      const majority = [...counts].sort((a, b) => b[1] - a[1])[0][0];
      const normalized = text.replace(/\r\n?/g, '\n');
      if (counts.size === 1) return bom + normalized.replace(/\n/g, majority);
      const split = value => (value.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) || []).filter(Boolean)
        .map(line => { const end = /(?:\r\n|\r|\n)$/.exec(line)?.[0] || ''; return [line.slice(0, line.length - end.length), end]; });
      const old = split(original), next = split(normalized);
      const result = next.map(line => line[1] ? majority : '');
      const keep = (a, b) => { if (result[b]) result[b] = old[a][1] || majority; };
      // Match unchanged edges and unique lines (patience anchors). Repeated-line
      // gaps of equal size keep their positional endings; new lines use majority.
      // Uniform files, including large notes, take the linear fast path above.
      const segments = [[0, old.length, 0, next.length]];
      while (segments.length) {
        let [a, b, c, d] = segments.pop();
        while (a < b && c < d && old[a][0] === next[c][0]) keep(a++, c++);
        while (a < b && c < d && old[b-1][0] === next[d-1][0]) keep(--b, --d);
        if (a === b || c === d) continue;
        const indices = (rows, start, end) => {
          const map = new Map();
          for (let i = start; i < end; i++) map.set(rows[i][0], map.has(rows[i][0]) ? -1 : i);
          return map;
        };
        const left = indices(old, a, b), right = indices(next, c, d), pairs = [];
        for (const [line, i] of left) if (i >= 0 && right.get(line) >= 0) pairs.push([i, right.get(line)]);
        const tails = [], previous = [];
        for (let i = 0; i < pairs.length; i++) {
          let lo = 0, hi = tails.length;
          while (lo < hi) { const mid = (lo + hi) >>> 1; if (pairs[tails[mid]][1] < pairs[i][1]) lo = mid + 1; else hi = mid; }
          previous[i] = lo ? tails[lo-1] : -1; tails[lo] = i;
        }
        if (!tails.length) { if (b-a === d-c) for (let i = 0; i < b-a; i++) keep(a+i, c+i); continue; }
        const anchors = [];
        for (let i = tails[tails.length-1]; i >= 0; i = previous[i]) anchors.push(pairs[i]);
        for (const [i, j] of anchors.reverse()) { segments.push([a, i, c, j]); keep(i, j); a = i+1; c = j+1; }
        segments.push([a, b, c, d]);
      }
      return bom + next.map((line, i) => line[0] + result[i]).join('');
    }

    function _pwaFileTransport() {
      return window.MeldexRuntimeAdapter?.isBrowserMode?.() ? 'browser-local' : 'dropbox-rev';
    }

    async function _fileIdentityAndRevision(provider, filePath, entry, etag, writeMeta, fileContent) {
      let meta = writeMeta?.meta || writeMeta || null;
      if (!meta?.id && typeof provider?.getMetadata === 'function') {
        meta = await provider.getMetadata(filePath).catch(() => meta);
      }
      if (!meta?.id) {
        const stat = typeof provider?.statPath === 'function'
          ? await provider.statPath(filePath).catch(() => null)
          : null;
        meta = stat?.meta || meta;
      }
      const token = String(etag || '');
      const providerId = String(meta?.id || '');
      const identity = window.MeldexDocumentIdentity;
      let content = fileContent;
      if (content == null && identity?.formatForPath?.(filePath) && typeof provider?.readText === 'function') {
        content = await provider.readText(filePath).catch(() => '');
      }
      const identityContent = /\.md$/i.test(filePath) ? String(content || '').replace(/\r\n?/g, '\n') : content;
      const identityFormat = identity?.formatForPath?.(filePath, identityContent);
      const documentId = identityFormat
        ? String(identity?.readDocumentId?.(String(identityContent || ''), identityFormat) || '')
        : '';
      return {
        etag: token,
        transport_revision: { transport: _pwaFileTransport(), token },
        ...(documentId ? {
          document_id: documentId,
          document_key: `document:${documentId}`,
        } : {}),
        ...(providerId ? {
          provider_id: providerId,
          ...(!documentId ? { document_key: `dropbox-item:${providerId}` } : {}),
        } : {}),
      };
    }

    function _throwPreconditionRequired(filePath, currentEtag) {
      const error = new Error('既存ファイルを更新するには読込時のrevisionが必要です');
      error.status = 428;
      error.code = 'precondition_required';
      error.meldexCode = 'precondition_required';
      error.detail = {
        code: 'precondition_required',
        path: _normalizeFolderPath(filePath),
        current_etag: String(currentEtag || ''),
      };
      throw error;
    }

    function _dropboxTransportRevisionToken(bodyValue) {
      const expectedTransport = _pwaFileTransport();
      const revision = bodyValue?.transport_revision || bodyValue?.transportRevision || '';
      let transport = '';
      let token = '';
      if (revision && typeof revision === 'object') {
        transport = String(revision.transport || revision.kind || expectedTransport);
        token = String(revision.token || revision.revision || revision.etag || '').trim();
      } else {
        const raw = String(revision || '').trim();
        if (raw.startsWith('local-etag:')) transport = 'local-etag';
        else if (raw.startsWith('browser-local:')) {
          transport = 'browser-local';
          token = raw.slice('browser-local:'.length);
        }
        else if (raw.startsWith('dropbox-rev:')) {
          transport = 'dropbox-rev';
          token = raw.slice('dropbox-rev:'.length);
        } else {
          transport = expectedTransport;
          token = raw;
        }
      }
      if (transport && transport !== expectedTransport) {
        const error = new Error('異なる保存経路のrevisionは使用できません');
        error.status = 400; error.code = 'transport_mismatch'; error.meldexCode = 'transport_mismatch';
        error.detail = { code: 'transport_mismatch', expected_transport: expectedTransport, actual_transport: transport };
        throw error;
      }
      return token;
    }

    async function _readFileSnapshot(provider, filePath, entry, options) {
      try {
        if (typeof provider.readBytesSnapshot === 'function') {
          const snapshot = await provider.readBytesSnapshot(filePath, options);
          return { bytes: snapshot.bytes, etag: String(snapshot.revision || '') };
        }
        if (typeof provider.readBytesFresh === 'function') {
          const snapshot = await provider.readBytesFresh(filePath);
          return { bytes: snapshot.bytes, etag: String(snapshot.revision || '') };
        }
        const before = await _fileEtag(provider, filePath, entry);
        const bytes = new TextEncoder().encode(await provider.readText(filePath));
        const after = await _fileEtag(provider, filePath, entry);
        if (!before || before !== after) _throwEtagConflict(filePath, before, after);
        return { bytes, etag: after };
      } catch (error) {
        // 古い一覧に項目が残っていても、実際の読み取りで無ければ同じ404契約へそろえる。
        if (error?.status === 404 || error?.code === 'path_not_found'
          || ((error?.status ?? error?.httpStatus) === 409
            && /^path\/not_found(?:\/|$)/i.test(String(error?.message || '')))) {
          throw Object.assign(new Error(`ファイルが見つかりません: ${filePath}`), {
            status: 404, httpStatus: 404, code: 'file_missing', meldexCode: 'file_missing', cause: error,
          });
        }
        throw error;
      }
    }

    function _savedNoteMetadata(filePath, content) {
      content = String(content || '').replace(/\r\n?/g, '\n');
      if (window.MeldexDocumentIdentity?.formatForPath?.(filePath, content) !== 'note') return {};
      return { saved_frontmatter: /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content)?.[0] || '' };
    }
/* Dropbox Cloud duplicate/save-as route orchestration continuation. */
    async function runBrowserCopyOperation(journal, provider, operation, operationId, payload, source, chooseDestination, options) {
      const result = await journal.withFlight(provider, operationId, operation, payload, async identity => {
        let record = await journal.load(provider, operationId, operation, payload, identity);
        if (!record) {
          const { destPath } = await chooseDestination();
          record = await journal.prepare(provider, operationId, operation, payload, {
            source: payload.path, destination: destPath, kind: source.kind, aftercare_completed: [],
          }, identity);
        }
        if (record.state === 'completed') return record.result;
        const destPath = String(record.intent?.destination || '');
        if (!destPath) throw new Error('コピー先を確認できません');
        if (!record.intent.browser_published) {
          // copyPath checks for a pre-existing destination under the OPFS write lock.
          // An interrupted copy that already reached disk must never overwrite it on retry.
          await provider.copyPath(payload.path, destPath);
          record = { ...record, intent: { ...record.intent, browser_published: true } };
          await journal.updateIntent(provider, operationId, operation, payload, record.intent);
        } else if ((await provider.statPathFresh(destPath))?.kind !== source.kind) {
          throw Object.assign(new Error('保存済みのコピー先を確認できません'), { status: 409 });
        }
        const destName = _basename(destPath);
        await journal.runAftercare(provider, operationId, operation, payload, record, [
          { name: 'csv-sidecars', noop: source.kind !== 'directory' && !/\.csv$/i.test(payload.path), run: () => _relocateCsvSidecars(
            provider, payload.path, destPath, source.kind === 'directory', true,
          ) },
          { name: 'path-mutation-hooks', run: () => _runPathMutationHooks({
            action: 'copy', oldPath: payload.path, newPath: destPath, isFolder: source.kind === 'directory', operationId,
          }) },
        ]);
        return journal.complete(provider, operationId, operation, payload, {
          ok: true, operation_id: operationId, new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
        });
      });
      if (options.includeFormContent === true && source.kind === 'file' && /\.mel-form$/i.test(result.new_path)) {
        const file = await provider.downloadAsFile(result.new_path);
        if (file.size <= 2 * 1024 * 1024) return { ...result, form_content: { path: result.new_path, content: await file.text() } };
      }
      return result;
    }

    async function runCloudIdentityCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options = {}) {
      if (!operationId) throw Object.assign(new Error('operation_id は必須です'), { status: 400 });
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!journal) throw Object.assign(new Error('Cloudファイル操作履歴を利用できません'), { status: 503 });
      const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
      if (BrowserStorageProvider && provider instanceof BrowserStorageProvider) {
        return runBrowserCopyOperation(journal, provider, operation, operationId, payload, source, chooseDestination, options);
      }
      let formContent = null;
      const savedResult = await journal.withFlight(provider, operationId, operation, payload, async identity => {
        let record = await journal.load(provider, operationId, operation, payload, identity);
        if (record?.state === 'completed') return record.result;
        const resuming = !!record;
        let destPath = String(record?.intent?.destination || '');
        let destName = _basename(destPath);
        if (!record) {
          ({ destPath, destName } = await chooseDestination());
          record = await journal.prepare(provider, operationId, operation, payload, {
            source: payload.path, destination: destPath, kind: source.kind,
            provider_id: '', provider_rev: '', manifest_digest: '', aftercare_completed: [],
          }, identity);
          // Another screen can prepare or complete the same operation between
          // load and prepare. Its durable destination/result owns the retry.
          if (record?.state === 'completed') return record.result;
          destPath = String(record?.intent?.destination || '');
          destName = _basename(destPath);
        }
        if (!destPath) throw new Error('prepared Cloudファイル操作の保存先が不正です');
        const proof = record.intent.publish_proof || null;
        const stagingPrefix = `.${_basename(destPath)}.meldex-copy-`;
        const stagingCandidates = proof ? (await _freshDirectEntries(provider, _dirname(destPath)))
          .map(entry => _joinPath(_dirname(destPath), entry.name))
          .filter(path => _basename(path).startsWith(stagingPrefix) && _basename(path).endsWith('.tmp')
            && path === proof.staging_path) : [];
        if (stagingCandidates.length > 1) {
          throw Object.assign(new Error('prepared Cloud複製の一時候補が複数あるため自動再開できません'), { status: 409 });
        }
        // A new destination was freshly checked by chooseDestination. Atomic
        // no-replace publication still rejects arrivals after that check. A
        // recovered record (including one returned by a racing prepare) keeps
        // the fresh ownership check before it can adopt any existing file.
        const needsRecoveryCheck = resuming || !!proof || !!record.intent.provider_id;
        const destinationExists = needsRecoveryCheck ? await _freshPathExists(provider, destPath) : false;
        if (destinationExists && stagingCandidates.length) {
          throw Object.assign(new Error('prepared Cloud複製のfinalとstagingが同時に存在します'), { status: 409 });
        }
        if (!destinationExists && stagingCandidates.length === 1) {
          const stagingPath = stagingCandidates[0];
          const stagingProof = source.kind === 'directory'
            ? await _cloudFolderIdentityProof(provider, stagingPath)
            : await _providerObjectIdentity(provider, stagingPath, null).then(value => ({
                provider_id: value.id, provider_rev: value.rev, manifest_digest: '',
              }));
          if (stagingPath !== proof.staging_path || stagingProof.provider_id !== proof.provider_id
              || stagingProof.provider_rev !== proof.provider_rev
              || stagingProof.manifest_digest !== proof.manifest_digest) {
            throw Object.assign(new Error('prepared Cloud複製のstagingがpublish proofと一致しません'), { status: 409 });
          }
          await provider.movePathNoReplace(stagingPath, destPath);
        }
        // A fresh negative result above needs no second identity lookup before
        // publication. Concurrent arrivals still fail at atomic no-replace.
        // Existing/recovered destinations retain the full ownership check.
        let ownership = destinationExists || stagingCandidates.length === 1
          ? await _providerObjectIdentity(provider, destPath, null).catch(() => null) : null;
        const ownershipComplete = ownership?.id && (source.kind === 'directory' || ownership?.rev);
        if (ownershipComplete && !record.intent.provider_id && proof) {
          const freshProof = source.kind === 'directory'
            ? await _cloudFolderIdentityProof(provider, destPath)
            : { provider_id: ownership.id, provider_rev: ownership.rev, manifest_digest: '' };
          if (freshProof.provider_id !== proof.provider_id
              || freshProof.provider_rev !== proof.provider_rev
              || freshProof.manifest_digest !== proof.manifest_digest) {
            throw Object.assign(new Error('prepared Cloud複製先がpublish proofと一致しません'), { status: 409 });
          }
          record.intent = { ...record.intent, provider_id: ownership.id,
            provider_rev: ownership.rev || '', manifest_digest: freshProof.manifest_digest || '' };
          await journal.updateIntent(provider, operationId, operation, payload, record.intent);
        } else if (!ownershipComplete) {
          const orphan = record.intent.orphan_staging;
          if (orphan?.path) {
            const currentOrphan = await _providerObjectIdentity(provider, orphan.path, null)
              .catch(() => null);
            if (currentOrphan?.id) {
              if (currentOrphan.id !== orphan.provider_id
                  || (orphan.provider_rev && currentOrphan.rev !== orphan.provider_rev)) {
                throw Object.assign(new Error('前回の孤立一時項目がforeign変更されています'), { status: 409 });
              }
              throw Object.assign(new Error('前回の孤立一時項目が保全されています'), {
                status: 503, meldexCode: 'copy_staging_orphan_retained',
              });
            }
            record.intent = { ...record.intent };
            delete record.intent.orphan_staging;
            await journal.updateIntent(provider, operationId, operation, payload, record.intent);
          }
          let transaction;
          try {
            transaction = await _copyPathWithIdentityTransaction(
              provider, payload.path, destPath, source.kind, {
                includeFormContent: options.includeFormContent === true,
                persistPublishProof: async publishProof => {
                  record.intent = { ...record.intent, publish_proof: publishProof };
                  await journal.updateIntent(provider, operationId, operation, payload, record.intent);
                },
              },
            );
          } catch (error) {
            if (error?.meldexOrphanStaging) {
              record.intent = { ...record.intent,
                orphan_staging: error.meldexOrphanStaging };
              await journal.updateIntent(provider, operationId, operation, payload, record.intent);
            }
            throw error;
          }
          ownership = transaction.ownership;
          formContent = transaction.form_content || null;
          if (!ownership?.id || (source.kind !== 'directory' && !ownership?.rev)) {
            throw new Error('Cloud複製先のprovider identityを確認できません');
          }
          record.intent = {
            ...record.intent, provider_id: ownership.id, provider_rev: ownership.rev,
            manifest_digest: transaction.manifest_digest || '',
          };
          // publish前の証明は既に永続化済み。所有情報は直後のaftercare開始と一緒に、効果の実行前に確定する。
        } else if (ownership.id !== record.intent.provider_id
            || (source.kind !== 'directory' && ownership.rev !== record.intent.provider_rev)) {
          throw Object.assign(new Error('prepared Cloud複製先が後続更新と競合しています'), { status: 409 });
        }
        const folderCheckpoint = source.kind === 'directory'
          ? () => _cloudFolderIdentityProof(provider, destPath) : null;
        if (folderCheckpoint && record.intent.manifest_digest
            && !record.intent.aftercare_in_progress) {
          const current = await folderCheckpoint();
          const expected = record.intent.aftercare_manifest_digest || record.intent.manifest_digest;
          if (current.manifest_digest !== expected) {
            throw Object.assign(new Error('prepared Cloud folder manifestが後続更新と競合しています'), { status: 409 });
          }
        }
        if (resuming && options.includeFormContent === true && source.kind === 'file' && /\.mel-form$/i.test(destPath)) {
          const snapshot = await _readFileSnapshot(provider, destPath);
          if (!snapshot.etag || snapshot.etag !== ownership.rev) {
            throw Object.assign(new Error('再開するフォームの本文が保存時のrevisionと一致しません'), { status: 409 });
          }
          if (snapshot.bytes.byteLength <= 2 * 1024 * 1024) formContent = {
            path: destPath, content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes), etag: snapshot.etag,
          };
        }
        // 実体と公開前の復旧証明を確認済み。後処理中の表示だけを先に通知する。
        try {
          window.dispatchEvent?.(new CustomEvent('meldex:copy-published', { detail: {
            operation_id: operationId, source_path: payload.path, new_path: destPath,
            new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
            ...(formContent ? { form_content: formContent } : {}),
          } }));
        } catch (error) { console.warn('[copy] 公開済みの表示通知に失敗', error); }
        record = await journal.runAftercare(provider, operationId, operation, payload, record, [
          { name: 'csv-sidecars', noop: source.kind !== 'directory' && !/\.csv$/i.test(payload.path), run: () => _relocateCsvSidecars(
            provider, payload.path, destPath, source.kind === 'directory', true,
          ) },
          { name: 'path-mutation-hooks', run: () => _runPathMutationHooks({
            action: 'copy', oldPath: payload.path, newPath: destPath,
            isFolder: source.kind === 'directory', operationId,
          }) },
          { name: 'identity-claims', run: () => _claimPublishedCloudIdentities(
            provider, destPath, source.kind,
          ) },
        ], folderCheckpoint);
        const result = { ok: true, operation_id: operationId, new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
          provider_id: ownership.id, provider_rev: ownership.rev,
          manifest_digest: record.intent.manifest_digest || '' };
        return journal.complete(provider, operationId, operation, payload, result);
      });
      // Keep document bytes out of the durable journal; this is a transient response.
      return formContent ? { ...savedResult, form_content: formContent } : savedResult;
    }
    if (pathname === '/outliner/duplicate' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const sourcePath = _normalizeFolderPath(body?.path || '');
      const source = await _resolveEntryHandle(provider, sourcePath);
      if (!source) throw new Error(`見つかりません: ${sourcePath}`);
      const operationId = String(body?.operation_id || '').trim();
      const payload = { path: sourcePath };
      return runCloudIdentityCopyOperation(provider, 'duplicate', operationId, payload, source, async () => {
        const sourceName = _basename(sourcePath); const sourceSplit = _splitNameAndExt(sourceName);
        let destName = source.kind === 'file' ? `${sourceSplit.stem}_copy${sourceSplit.ext}` : `${sourceName}_copy`;
        let destPath = _joinPath(_dirname(sourcePath), destName);
        for (let counter = 2; await _freshPathExists(provider, destPath); counter += 1) {
          destName = source.kind === 'file' ? `${sourceSplit.stem}_copy${counter}${sourceSplit.ext}` : `${sourceName}_copy${counter}`;
          destPath = _joinPath(_dirname(sourcePath), destName);
        }
        await _directoryHandle(provider, _dirname(destPath), true);
        return { destName, destPath };
      }, { includeFormContent: body?.include_form_content === true });
    }

    if (pathname === '/outliner/save-as' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const sourcePath = _normalizeFolderPath(body?.path || '');
      const source = await _resolveEntryHandle(provider, sourcePath);
      if (!source) throw new Error(`見つかりません: ${sourcePath}`);
      const sourceName = _basename(sourcePath); const sourceSplit = _splitNameAndExt(sourceName);
      const newName = _validateItemName(String(body?.new_name || (source.kind === 'file' ? sourceSplit.stem : sourceName)).replace(/[\\/]/g, '').replace(/\.\./g, '').trim(), 'new_name');
      const destFolder = _normalizeFolderPath(body?.dest_folder || _dirname(sourcePath));
      const operationId = String(body?.operation_id || '').trim();
      const payload = { path: sourcePath, new_name: newName, dest_folder: destFolder };
      return runCloudIdentityCopyOperation(provider, 'save-as', operationId, payload, source, async () => {
        let destName = source.kind === 'file' ? newName + sourceSplit.ext : newName;
        let destPath = _joinPath(destFolder, destName);
        for (let counter = 2; await _freshPathExists(provider, destPath); counter += 1) {
          destName = source.kind === 'file' ? `${newName}_${counter}${sourceSplit.ext}` : `${newName}_${counter}`;
          destPath = _joinPath(destFolder, destName);
        }
        await _directoryHandle(provider, destFolder, true);
        return { destName, destPath };
      });
    }
/* gb-data-access-dropbox-fileops move-route continuation. */
    if (method === 'POST' && ['/outliner/move', '/outliner/move-batch'].includes(pathname)) {
      signal?.throwIfAborted();
      const provider = await _requirePwaProvider('readwrite');
      const destFolder = _normalizeFolderPath(body?.dest_folder || '');
      const destEntry = await _resolveEntryHandle(provider, destFolder);
      if (!destEntry || destEntry.kind !== 'directory') {
        throw Object.assign(new Error(`移動先フォルダが見つかりません: ${destFolder}`), { status: 404 });
      }
      const moveOne = async (path, mappings) => {
        signal?.throwIfAborted();
        const sourcePath = _normalizeFolderPath(path || '');
        _rejectProductionStructureMutation(sourcePath, '移動');
        if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(sourcePath)) {
          throw new Error('制作管理の管理リストトピックの配置は変更できません');
        }
        const source = await _resolveEntryHandle(provider, sourcePath);
        if (!source) throw new Error('見つかりません');
        if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) throw new Error('フォルダ自身の中には移動できません');
        await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
        if (destFolder === _dirname(sourcePath)) {
          return {
            ok: true,
            unchanged: true,
            new_path: sourcePath,
            new_name: source.kind === 'file' ? _splitNameAndExt(_basename(sourcePath)).stem : _basename(sourcePath),
            file_id: _fnvFileId(sourcePath),
            relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
          };
        }
        const conflict = await _moveConflictName(provider, destFolder, _basename(sourcePath), source.kind === 'file');
        const annotationPlan = await _prepareAnnotationsForPathMutation(provider, {
          action: 'move', oldPath: sourcePath, newPath: conflict.path,
          isFolder: source.kind === 'directory',
        });
        signal?.throwIfAborted();
        await _moveEntry(provider, sourcePath, conflict.path);
        const mapping = { oldPath: sourcePath, newPath: conflict.path, isFolder: source.kind === 'directory' };
        const warnings = [];
        await _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, sourcePath, conflict.path, source.kind === 'directory'));
        await _runPostMutationStep(warnings, 'csv-sidecars', () => (
          _relocateCsvSidecars(provider, sourcePath, conflict.path, source.kind === 'directory', false)
        ));
        await _runPostMutationStep(warnings, 'stored-paths', () => (
          typeof _rewriteStoredPathsForProvider === 'function'
            ? _rewriteStoredPathsForProvider(provider, sourcePath, conflict.path, source.kind === 'directory')
            : Promise.resolve(_rewriteStoredPaths(sourcePath, conflict.path, source.kind === 'directory'))
        ));
        await _runPathMutationHooksSafe({ action: 'move', oldPath: sourcePath, newPath: conflict.path, isFolder: source.kind === 'directory' }, warnings);
        await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
          action: 'move', oldPath: sourcePath, newPath: conflict.path,
          isFolder: source.kind === 'directory', annotationPlan,
        }));
        let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        if (mappings) mappings.push(mapping);
        else await _runPostMutationStep(warnings, 'references', async () => {
          relocate = await _relocateReferences(provider, sourcePath, conflict.path, source.kind === 'directory', { pathAliases: true });
        });
        return {
          ok: true,
          new_path: conflict.path,
          new_name: source.kind === 'file' ? _splitNameAndExt(_basename(conflict.path)).stem : _basename(conflict.path),
          file_id: _fnvFileId(conflict.path),
          relocate,
          ..._resultWarnings(warnings),
        };
      };
      if (pathname === '/outliner/move') return moveOne(body?.path);
      const items = body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) {
        throw Object.assign(new Error('移動する項目は1〜100件まで指定できます'), { status: 400 });
      }
      const results = [];
      const mappings = [];
      for (const item of items) {
        const path = item?.path;
        try {
          if (typeof path !== 'string' || !path.trim()) {
            throw Object.assign(new Error('移動元が指定されていません'), { status: 400 });
          }
          const value = await moveOne(path, mappings);
          results.push({ ok: true, path, value });
        } catch (error) {
          const cancelled = error?.name === 'AbortError';
          results.push({
            ok: false, path, status: cancelled ? 499 : Number(error?.status) || 500,
            detail: cancelled ? '時間内に移動を開始できませんでした' : error?.message || '移動できませんでした',
          });
        }
      }
      if (mappings.length) {
        const warnings = [];
        await _runPostMutationStep(warnings, 'references', async () => {
          const relocate = await _relocateReferencesBatch(provider, mappings, { pathAliases: true });
          results.find(row => row.value && !row.value.unchanged).value.relocate = relocate;
        });
        if (warnings.length) {
          const value = results.find(row => row.value && !row.value.unchanged).value;
          value.warnings = [...(value.warnings || []), ...warnings];
        }
      }
      const failed = results.filter(row => !row.ok);
      return { ok: !failed.length, results, failed };
    }

    // 一括改名の物理移動はproviderがまとめて行い、副作用はこの同一操作IDの
    // aftercareへ集約する。単件/outliner/moveをファイル数分呼ばない。
    if (!window.MeldexCloudBatchRenameAftercare) {
      window.MeldexCloudBatchRenameAftercare = {
        async prepare({ provider, entries, direction }) {
          const plans = new Map();
          for (const entry of entries || []) {
            const oldPath = direction === 'reverse' ? entry.destination : entry.source;
            const newPath = direction === 'reverse' ? entry.source : entry.destination;
            const annotationPlan = await _prepareAnnotationsForPathMutation(provider, {
              action: 'rename', oldPath, newPath, isFolder: false,
            });
            plans.set(oldPath, annotationPlan);
          }
          return plans;
        },
        async apply({ provider, entries, operationId, direction, prepared }) {
          const warnings = [];
          const mappings = (entries || []).map(entry => ({
            oldPath: direction === 'reverse' ? entry.destination : entry.source,
            newPath: direction === 'reverse' ? entry.source : entry.destination,
            isFolder: false,
          }));
          await _runPostMutationStep(warnings, 'version-history', async () => {
            if (!mappings.length) return;
            await _awaitPendingEditFinalizations();
            const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
            const adapter = await _managementAdapterForProvider(provider, kind, mappings[0].oldPath);
            const records = await adapter.listDocuments(kind);
            for (const record of records) {
              const current = _normalizeFolderPath(record?.payload?.original_relative_path || '');
              const mapping = mappings.find(row => row.oldPath === current);
              if (!mapping) continue;
              await adapter.save(kind, record.documentId, { ...record.payload, original_relative_path: mapping.newPath }, { expectedRevision: record.revision });
            }
          });
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsBatchForProvider === 'function'
              ? _rewriteStoredPathsBatchForProvider(provider, mappings)
              : Promise.all(mappings.map(row => _rewriteStoredPathsForProvider(provider, row.oldPath, row.newPath, false)))
          ));
          for (const entry of entries || []) {
            const oldPath = direction === 'reverse' ? entry.destination : entry.source;
            const newPath = direction === 'reverse' ? entry.source : entry.destination;
            await _runPostMutationStep(warnings, 'csv-sidecars', () => _relocateCsvSidecars(provider, oldPath, newPath, false, false));
            await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath, isFolder: false, operationId }, warnings);
            await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
              action: 'rename', oldPath, newPath, isFolder: false,
              annotationPlan: prepared?.get?.(oldPath),
            }));
          }
          let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
          await _runPostMutationStep(warnings, 'references', async () => {
            relocate = typeof _relocateReferencesBatch === 'function'
              ? await _relocateReferencesBatch(provider, mappings)
              : await _relocateReferences(provider, mappings[0]?.oldPath, mappings[0]?.newPath, false);
          });
          for (const mapping of mappings) {
            window.MeldexDocumentSaveCoordinator?.rebindDocumentPathPrefix?.(mapping.oldPath, mapping.newPath);
          }
          window.dispatchEvent(new CustomEvent('meldex:batch-paths-renamed', {
            detail: { operationId, direction, entries: (entries || []).map(entry => ({ source: entry.source, destination: entry.destination })) },
          }));
          return { ok: warnings.length === 0, warnings, relocate };
        },
      };
    }
    if (pathname === '/outliner/batch-rename-aftercare' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const entries = Array.isArray(body?.entries) ? body.entries : [];
      if (!entries.length || entries.length > 10000) throw new Error('一括変更mapが不正です');
      const operationId = String(body?.operation_id || '');
      if (!/^[a-f0-9]{32}$/.test(operationId)) throw new Error('一括変更の操作IDが不正です');
      const direction = body?.direction === 'reverse' ? 'reverse' : 'forward';
      if (body?.phase === 'prepare') {
        const token = await window.MeldexCloudBatchRenameAftercare.prepare({ provider, entries, operationId, direction });
        // 同一タブ内だけで物理移動直後まで保持する。永続化すべき計画・状態は
        // typed journal側が正本で、アノテートのCAS読取結果は短命である。
        window.__MeldexBatchRenameAftercareTokens ||= new Map();
        window.__MeldexBatchRenameAftercareTokens.set(operationId + ':' + direction, token);
        return { ok: true, token: operationId + ':' + direction };
      }
      if (body?.phase === 'apply') {
        const key = operationId + ':' + direction;
        const prepared = window.__MeldexBatchRenameAftercareTokens?.get?.(key) || null;
        window.__MeldexBatchRenameAftercareTokens?.delete?.(key);
        return window.MeldexCloudBatchRenameAftercare.apply({ provider, entries, operationId, direction, prepared });
      }
      throw new Error('一括変更aftercareの段階が不正です');
    }
/* gb-data-access-dropbox-fileops identity claim continuation. */
    function _settingsEntryIdForClaim(text) {
      const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/^\ufeff/, '');
      if (!normalized.startsWith('---\n')) return '';
      const end = normalized.indexOf('\n---', 4);
      if (end < 0) return '';
      const values = {};
      for (const line of normalized.slice(4, end).split('\n')) {
        if (!line || /^\s/.test(line) || !line.includes(':')) continue;
        const split = line.indexOf(':');
        const key = line.slice(0, split).trim();
        if (Object.prototype.hasOwnProperty.call(values, key)) return '';
        values[key] = line.slice(split + 1).trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, '$1$2');
      }
      return values.type === 'settings-entry' ? String(values.id || '').trim() : '';
    }

    async function _collectCloudIdentityCandidates(
      provider, path, sourceKind, sourceLocatorRoot = path, options = {},
    ) {
      const stack = [{ path, kind: sourceKind }];
      let visited = 0;
      const items = [];
      const imageCopies = [];
      while (stack.length) {
        const item = stack.pop();
        visited += 1;
        if (visited > 1000) throw new Error('identity claim対象が1000項目を超えました');
        if (item.kind === 'directory') {
          const children = await _freshDirectEntries(provider, item.path, 1000);
          children.forEach(child => stack.push({ path: _joinPath(item.path, child.name), kind: child.kind }));
          continue;
        }
        const suffix = item.path === path ? '' : item.path.slice(path.length).replace(/^\/+/, '');
        const sourceLocator = suffix ? _joinPath(sourceLocatorRoot, suffix) : sourceLocatorRoot;
        const isImageCopy = /\.(?:apng|jpe?g|png|webp)$/i.test(sourceLocator);
        const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
        if (isImageCopy) {
          if (!imageAftercare?.imagePath?.(sourceLocator)) {
            throw Object.assign(new Error('Cloud画像identity aftercareを利用できません'), { status: 503 });
          }
          if (options.includeCompletedImageClaims) {
            if (!imageAftercare.lookupCompleted) {
              throw Object.assign(new Error('Cloud画像completed identityを参照できません'), { status: 503 });
            }
            const completed = await imageAftercare.lookupCompleted(
              provider, item.path, sourceLocator,
            );
            if (completed) {
              items.push(completed);
              continue;
            }
          }
          imageCopies.push({ path: item.path, source_locator: sourceLocator });
          continue;
        }
        if (!/\.(?:md|mel-board|mel-scenario|mel-timer|mel-sheet|mel-form)$/i.test(sourceLocator)) {
          continue;
        }
        const verifiedRead = typeof provider.readBytesIdentityFresh === 'function';
        if (!verifiedRead && typeof provider.readBytesFresh !== 'function') throw new Error('Dropbox bytes fresh read契約を利用できません');
        const read = verifiedRead ? await provider.readBytesIdentityFresh(item.path) : await provider.readBytesFresh(item.path);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
        const entryId = /\.md$/i.test(sourceLocator) ? _settingsEntryIdForClaim(text) : '';
        let kind = entryId ? 'entry' : '';
        let uid = entryId;
        if (!uid) {
          const identity = window.MeldexDocumentIdentity;
          const format = identity?.formatForPath?.(sourceLocator, text);
          uid = format ? String(identity.readDocumentId(text, format) || '') : '';
          kind = uid ? 'document' : '';
        }
        if (!uid) continue;
        // The strict snapshot binds bytes to the downloaded object and checks
        // its current identity. Older providers retain their readback checks.
        const meta = verifiedRead ? { id: read.provider_id, rev: read.revision }
          : read.metadata?.id && read.metadata?.rev === read.revision
            ? read.metadata : await _providerObjectIdentity(provider, item.path, null);
        if (!meta?.id || !meta?.rev || String(read.revision || '') !== String(meta.rev)) {
          throw Object.assign(new Error('Dropbox bytes readback後にprovider identityが変更されました'), { status: 409 });
        }
        items.push({ kind, uid, provider_revision: meta.rev, canonical: {
          provider: 'dropbox', provider_id: meta.id, source_locator: sourceLocator,
        } });
      }
      if (!items.length) return { adapter: null, boundary: '', target_path: path, items, image_copies: imageCopies };
      const claims = window.MeldexIdentityClaims;
      const contract = window.MeldexSystemStorage;
      if (!claims || !contract) throw new Error('identity claim契約を利用できません');
      const adapter = await _managementAdapterForProvider(provider, contract.SystemStorageKind.IDENTITY_CLAIMS, path);
      const boundary = adapter.describe().boundary;
      if (items.some(item => item.boundary && item.boundary !== boundary)) {
        throw Object.assign(new Error('Cloud画像claimの保存境界が一致しません'), { status: 409 });
      }
      return { adapter, boundary, target_path: path, items,
        image_copies: imageCopies };
    }

    async function _claimPublishedCloudImageCopy(provider, item) {
      const aftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!aftercare?.prepare || !aftercare?.record) {
        throw Object.assign(new Error('Cloud画像identity aftercareを利用できません'), { status: 503 });
      }
      if (typeof provider.readBytesFresh !== 'function') {
        throw new Error('Dropbox bytes fresh read契約を利用できません');
      }
      const read = await provider.readBytesFresh(item.path);
      const meta = await _providerObjectIdentity(provider, item.path, null);
      if (!meta?.id || !meta?.rev || String(read.revision || '') !== String(meta.rev)) {
        throw Object.assign(new Error('Dropbox画像readback後にprovider identityが変更されました'), { status: 409 });
      }
      const encodedBytes = new Uint8Array(read.bytes);
      const prepared = await aftercare.prepare(provider, item.path, encodedBytes, {
        filename: _basename(item.source_locator), source: 'cloud-copy',
        stableIntent: `cloud-copy-derivative:${meta.id}`,
      });
      const result = await aftercare.record(provider, item.path, encodedBytes, { prepared });
      if (result?.aftercare_pending) {
        throw Object.assign(new Error('Cloud画像identity claimが再試行待ちです'), {
          status: 503, meldexCode: 'cloud_image_copy_claim_pending',
        });
      }
      return result;
    }

    async function _claimPublishedCloudIdentities(provider, path, sourceKind) {
      const collected = await _collectCloudIdentityCandidates(provider, path, sourceKind);
      for (const item of collected.items) {
        await window.MeldexIdentityClaims.claimIdentity(
          collected.adapter, collected.boundary, item.kind, item.uid, item.canonical,
        );
      }
      for (const item of collected.image_copies) {
        await _claimPublishedCloudImageCopy(provider, item);
      }
      return { ok: true, claimed: collected.items.length + collected.image_copies.length };
    }

    async function _tombstoneCollectedCloudIdentities(collected, provider = null) {
      let adapter = collected.adapter;
      if (!adapter && collected.items.length) {
        adapter = await _managementAdapterForProvider(
          provider,
          window.MeldexSystemStorage.SystemStorageKind.IDENTITY_CLAIMS,
          collected.target_path,
        );
        if (adapter.describe().boundary !== collected.boundary) {
          throw Object.assign(new Error('削除claimの保存境界が変更されています'), { status: 409 });
        }
      }
      for (const item of collected.items) {
        await window.MeldexIdentityClaims.tombstoneIdentity(
          adapter, collected.boundary, item.kind, item.uid, item.canonical,
        );
        if (item.provider_locator) {
          if (!window.MeldexIdentityClaims.tombstoneProviderLocator) {
            throw new Error('Cloud画像provider locator tombstone契約を利用できません');
          }
          await window.MeldexIdentityClaims.tombstoneProviderLocator(
            adapter, collected.boundary, item.kind, item.uid, item.canonical,
            item.provider_locator,
          );
        }
      }
      return { ok: true, tombstoned: collected.items.length };
    }

    window.MeldexCloudIdentityClaimAftercare = Object.freeze({
      collect: _collectCloudIdentityCandidates,
      claimPublished: _claimPublishedCloudIdentities,
      tombstoneCollected: _tombstoneCollectedCloudIdentities,
      durableDelete: async (provider, options) => {
        const operationId = String(options?.operationId || '').trim();
        if (!operationId) throw Object.assign(new Error('confirmationToken は必須です'), { status: 409 });
        const operation = String(options.operation || 'permanent-delete');
        const payload = options.payload || {};
        const journal = window.MeldexCloudCopyOperationJournal;
        return journal.withFlight(provider, operationId, operation, payload, async identity => {
          let record = await journal.load(provider, operationId, operation, payload, identity);
          if (record?.state === 'completed') return record.result;
          if (!record) {
            const intent = await options.prepare();
            record = await journal.prepare(provider, operationId, operation, payload,
              { ...intent, aftercare_completed: [] }, identity);
          }
          record = await journal.runAftercare(
            provider, operationId, operation, payload, record, options.steps(record.intent),
          );
          return journal.complete(
            provider, operationId, operation, payload,
            { ...options.result(record.intent), operation_id: operationId },
          );
        });
      },
    });
/* gb-data-access-dropbox-fileops-trash-routes.js
 * Dropbox static runtime: trash listing, restore, permanent delete, empty,
 * and the terminal capability fallbacks. Continues the shared fileops IIFE.
 */
    if (pathname === '/outliner/delete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      _rejectProductionStructureMutation(body?.path || '', '削除');
      const confirmationItem = {
        path: body?.path || '', kind: body?.kind === 'folder' ? 'folder' : 'file',
      };
      const consumed = await _consumeCloudDeleteConfirmation(provider, body, [confirmationItem], 'trash');
      return _deleteOutlinerPathToTrash(provider, body?.path || '', {
        item: confirmationItem, receipt: consumed.receipt,
        queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
      });
    }

    if (pathname === '/outliner/delete-batch' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const items = Array.isArray(body?.items) ? body.items : [];
      for (const item of items) _rejectProductionStructureMutation(item?.path || '', '削除');
      const confirmationItems = items.map(item => ({
        path: item?.path || '', kind: item?.kind === 'folder' ? 'folder' : 'file',
      }));
      const consumed = await _consumeCloudDeleteConfirmation(provider, body, confirmationItems, 'trash');
      const results = [];
      for (const item of confirmationItems) {
        try {
          results.push({ ok: true, value: await _deleteOutlinerPathToTrash(provider, item.path, {
            item, receipt: consumed.receipt,
            queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
          }) });
        } catch (error) {
          results.push({ ok: false, error: error?.message || String(error) });
        }
      }
      return { ok: true, results };
    }

    if (pathname === '/outliner/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const trashName = _validateItemName(body?.trash_name || '', 'trash_name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, trashName);
      const metaPath = trashPath + '._trash_meta.json';
      const source = await _resolveEntryHandle(provider, trashPath);
      const meta = await _readJsonSafe(provider, metaPath, {});
      let originalPath = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '');
      if (meta.sheet_row_backup || meta.sheet_row_restored) {
        const receipt = await internals._restoreTrashedSheetStoreEntry(provider, originalPath, meta);
        await internals._completeSheetRowTrashRestore(provider, metaPath, meta, receipt);
        const warnings = [];
        // The metadata is the durable retry receipt. Remove the visible trash
        // copy only after the row is safely restored; an uncertain write keeps it.
        if (source) await _runPostMutationStep(warnings, 'trash-copy', () => _removeEntry(provider, trashPath));
        return { ok: true, restored_path: originalPath, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
      }
      if (!source) throw new Error(`ゴミ箱にありません: ${trashName}`);
      if (await _pathExists(provider, originalPath)) {
        // 同じ名前を黙って上書きも別名にもしない。利用者が選んだ扱い（スキップ／両方残す）だけを行う。
        // 置き換えは、Dropbox では今ある方を回復できる形で退避できないので受け付けない。
        const policy = String(body?.conflict_policy || '');
        if (policy === 'skip') return { ok: true, skipped: true, conflict: true, trash_name: trashName };
        if (policy !== 'keep_both') {
          const conflict = new Error(`復元先に同じ名前の項目があります: ${originalPath}`);
          conflict.status = 409; conflict.code = 'RESTORE_CONFLICT';
          throw conflict;
        }
        const split = _splitNameAndExt(_basename(originalPath));
        const baseDir = _dirname(originalPath);
        const basePath = originalPath;
        for (let counter = 2; await _pathExists(provider, originalPath); counter += 1) {
          originalPath = _joinPath(baseDir, source.kind === 'directory'
            ? `${_basename(basePath)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
        }
      }
      await _moveEntry(provider, trashPath, originalPath);
      const warnings = [];
      const sidecarTrashPath = _normalizeFolderPath(meta?.csv_sidecar_trash_path || '');
      if (sidecarTrashPath && await _pathExists(provider, sidecarTrashPath)) {
        await _runPostMutationStep(warnings, 'csv-sidecar', async () => {
          const sidecarPath = _csvMetadataPath(originalPath);
          await _directoryHandle(provider, _dirname(sidecarPath), true);
          await _moveEntry(provider, sidecarTrashPath, sidecarPath);
          await _rewriteCsvSidecarSource(provider, sidecarPath, originalPath);
        });
      }
      await _runPathMutationHooksSafe({
        action: 'restore', oldPath: trashPath, newPath: originalPath,
        isFolder: source.kind === 'directory',
      }, warnings);
      await _runPostMutationStep(warnings, 'trash-metadata', async () => {
        if (await _pathExists(provider, metaPath)) await _removeEntry(provider, metaPath);
      });
      return { ok: true, restored_path: originalPath, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
    }

    if (pathname === '/trash' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const items = [];
      const warnings = [];
      let allowedRoots;
      try {
        allowedRoots = await _allowedTrashRoots();
      } catch (error) {
        allowedRoots = [{ path: _normalizeFolderPath(PWA_TRASH_DIR), name: 'Meldex', physicalPath: '' }];
        warnings.push({
          trash_root: '', trash_root_name: '', stage: 'trash-roots',
          message: error?.message || String(error), code: error?.code || '',
        });
      }
      const rootsByPath = new Map(allowedRoots.map((root) => [root.path, root]));
      const sourceRootsByPhysical = new Map(allowedRoots.filter((root) => (
        window.MeldexSourceFolderRegistry?.parseSourcePath?.(root.path)
      )).map((root) => [String(root.physicalPath || root.path).toLowerCase(), root]));
      const listedPhysicalRoots = new Set();
      for (const trashRoot of allowedRoots) {
        const physicalKey = String(trashRoot.physicalPath || trashRoot.path).toLowerCase();
        if (listedPhysicalRoots.has(physicalKey)) continue;
        try {
          const trashEntry = await _resolveEntryHandle(provider, trashRoot.path);
          if (!trashEntry || trashEntry.kind !== 'directory') {
            listedPhysicalRoots.add(physicalKey);
            continue;
          }
          const entries = await _listDirectoryEntries(provider, trashRoot.path);
          listedPhysicalRoots.add(physicalKey);
          for (const entry of entries) {
            if (entry.name.endsWith('._trash_meta.json')) continue;
            const entryPath = _joinPath(trashRoot.path, entry.name);
            const meta = await _readJsonSafe(provider, entryPath + '._trash_meta.json', {});
            let size = 1;
            if (entry.handle.kind === 'directory') {
              size = await _countFolderEntriesIncludingTrash(provider, entryPath).catch(() => 0);
            }
            const metaHasVirtualSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(
              meta?.trash_root || meta?.original_path || '',
            );
            const declaredTrashRoot = rootsByPath.get(_normalizeFolderPath(meta?.trash_root || ''));
            const declaredPhysicalKey = String(declaredTrashRoot?.physicalPath || declaredTrashRoot?.path || '').toLowerCase();
            const itemTrashRoot = (declaredTrashRoot && declaredPhysicalKey === physicalKey ? declaredTrashRoot : null)
              || (metaHasVirtualSource ? sourceRootsByPhysical.get(physicalKey) : null)
              || trashRoot;
            items.push({
              name: entry.name,
              type: entry.handle.kind === 'directory' ? 'folder' : 'file',
              size,
              original_path: String(meta?.original_path || ''),
              deleted_at: String(meta?.deleted_at || ''),
              trash_root: itemTrashRoot.path,
              trash_root_name: itemTrashRoot.name,
              trash_path: entryPath,
            });
          }
        } catch (error) {
          warnings.push({
            trash_root: trashRoot.path, trash_root_name: trashRoot.name, stage: 'trash-list',
            message: error?.message || String(error), code: error?.code || '',
          });
        }
      }
      return warnings.length
        ? { items, warnings, partial: true, failed: warnings.length }
        : { items };
    }

    if (pathname === '/trash/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const name = _validateItemName(body?.name || '', 'name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, name);
      const metaPath = trashPath + '._trash_meta.json';
      const source = await _resolveEntryHandle(provider, trashPath);
      const meta = await _readJsonSafe(provider, metaPath, {});
      const baseDest = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '', name);
      if (meta.sheet_row_backup || meta.sheet_row_restored) {
        const receipt = await internals._restoreTrashedSheetStoreEntry(provider, baseDest, meta);
        await internals._completeSheetRowTrashRestore(provider, metaPath, meta, receipt);
        const warnings = [];
        if (source) await _runPostMutationStep(warnings, 'trash-copy', () => _removeEntry(provider, trashPath));
        return { ok: true, restored_to: baseDest, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
      }
      if (!source) throw new Error('ゴミ箱に見つかりません');
      let destPath = baseDest;
      if (await _pathExists(provider, destPath)) {
        // 同じ名前がある時は、黙って別名にしない。利用者が選んだ扱い（スキップ／両方残す）だけを行う。
        const policy = String(body?.conflict_policy || '');
        if (policy === 'skip') return { ok: true, skipped: true, conflict: true };
        if (policy !== 'keep_both') {
          const conflict = new Error(`復元先に同じ名前の項目があります: ${baseDest}`);
          conflict.status = 409; conflict.code = 'RESTORE_CONFLICT';
          throw conflict;
        }
        const split = _splitNameAndExt(_basename(baseDest));
        const baseDir = _dirname(baseDest);
        for (let counter = 2; await _pathExists(provider, destPath); counter += 1) {
          destPath = _joinPath(baseDir, source.kind === 'directory'
            ? `${_basename(baseDest)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
        }
      }
      await _moveEntry(provider, trashPath, destPath);
      const warnings = [];
      await _runPathMutationHooksSafe({
        action: 'restore', oldPath: trashPath, newPath: destPath,
        isFolder: source.kind === 'directory',
      }, warnings);
      await _runPostMutationStep(warnings, 'trash-metadata', async () => {
        if (await _pathExists(provider, metaPath)) await _removeEntry(provider, metaPath);
      });
      return { ok: true, restored_to: destPath, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
    }

    if (pathname === '/trash/delete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const name = _validateItemName(body?.name || '', 'name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, name);
      const metaPath = trashPath + '._trash_meta.json';
      const durable = window.MeldexCloudIdentityClaimAftercare?.durableDelete;
      if (!durable) throw Object.assign(new Error('完全削除journalを利用できません'), { status: 503 });
      const result = await durable(provider, {
        operationId: body?.confirmationToken || body?.confirmation_token,
        operation: 'permanent-delete', payload: { name, trash_root: trashRoot.path },
        prepare: async () => {
          const entry = await _resolveEntryHandle(provider, trashPath);
          const meta = await _readJsonSafe(provider, metaPath, null);
          const originalPath = _normalizeFolderPath(meta?.original_path || '');
          if (!entry || !originalPath) throw new Error('削除元情報を確認できないため完全削除できません');
          const confirmationItems = [{
            path: originalPath, kind: entry.kind === 'directory' ? 'folder' : 'file',
            physicalPath: trashPath,
          }];
          const consumed = await _consumeCloudDeleteConfirmation(provider, body, confirmationItems, 'permanent');
          const collected = await _collectCloudIdentityCandidates(
            provider, trashPath, entry.kind, originalPath,
            { includeCompletedImageClaims: true },
          );
          return { trash_path: trashPath, meta_path: metaPath, original_path: originalPath,
            source_kind: entry.kind, confirmation_items: confirmationItems,
            receipt: consumed.receipt, identity_claims: {
              boundary: collected.boundary, target_path: collected.target_path, items: collected.items,
            } };
        },
        steps: intent => [{ name: 'physical-delete', run: async () => {
          const current = await _resolveEntryHandle(provider, intent.trash_path);
          if (!current) return { ok: true, already_missing: true };
          await window.MeldexCloudDeleteConfirmation.revalidateProviderDelete({
            provider, receipt: intent.receipt, items: intent.confirmation_items,
          });
          await _removeEntry(provider, intent.trash_path);
          return { ok: true };
        } }, { name: 'identity-claims', run: () => (
          _tombstoneCollectedCloudIdentities(intent.identity_claims, provider)
        ) }],
        result: () => ({ ok: true, trash_root: trashRoot.path }),
      });
      const warnings = [];
      await _runPostMutationStep(warnings, 'trash-metadata', async () => {
        if (await _pathExists(provider, metaPath)) await _removeEntry(provider, metaPath);
      });
      return { ...result, ..._resultWarnings(warnings) };
    }

    if (pathname === '/trash/empty' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const requestedRoots = body?.trash_root
        ? [await _resolveAllowedTrashRoot(body.trash_root)]
        : await _allowedTrashRoots();
      const seenPhysicalRoots = new Set();
      const roots = requestedRoots.filter((root) => {
        const key = String(root.physicalPath || root.path).toLowerCase();
        if (seenPhysicalRoots.has(key)) return false;
        seenPhysicalRoots.add(key);
        return true;
      });
      const durable = window.MeldexCloudIdentityClaimAftercare?.durableDelete;
      if (!durable) throw Object.assign(new Error('完全削除journalを利用できません'), { status: 503 });
      try { return await durable(provider, {
        operationId: body?.confirmationToken || body?.confirmation_token,
        operation: 'empty-trash', payload: { trash_roots: roots.map(root => root.path) },
        prepare: async () => {
          const confirmationItems = [];
          const entries = [];
          for (const trashRoot of roots) {
            const trash = await _resolveEntryHandle(provider, trashRoot.path);
            if (!trash || trash.kind !== 'directory') continue;
            for (const entry of await _listDirectoryEntries(provider, trashRoot.path)) {
              if (entry.name.endsWith('._trash_meta.json')) continue;
              const itemPath = _joinPath(trashRoot.path, entry.name);
              const metaPath = itemPath + '._trash_meta.json';
              const meta = await _readJsonSafe(provider, metaPath, null);
              const originalPath = _normalizeFolderPath(meta?.original_path || '');
              if (!originalPath) throw new Error('削除元情報を確認できない項目があるためゴミ箱を空にできません');
              confirmationItems.push({ path: originalPath,
                kind: entry.handle.kind === 'directory' ? 'folder' : 'file', physicalPath: itemPath });
              const collected = await _collectCloudIdentityCandidates(
                provider, itemPath, entry.handle.kind, originalPath,
                { includeCompletedImageClaims: true },
              );
              entries.push({ trash_path: itemPath, meta_path: metaPath,
                identity_claims: { boundary: collected.boundary,
                  target_path: collected.target_path, items: collected.items } });
            }
          }
          const consumed = confirmationItems.length
            ? await _consumeCloudDeleteConfirmation(provider, body, confirmationItems, 'permanent') : null;
          return { confirmation_items: confirmationItems, receipt: consumed?.receipt || null, entries };
        },
        steps: intent => intent.entries.flatMap((entry, index) => [{
          name: `${index}:physical-delete`, run: async () => {
            if (!(await _pathExists(provider, entry.trash_path))) return { ok: true, already_missing: true };
            if (!intent.receipt) throw new Error('削除直前の確認情報がありません');
            await window.MeldexCloudDeleteConfirmation.revalidateProviderDelete({
              provider, receipt: intent.receipt,
              items: intent.confirmation_items.filter(item => item.physicalPath === entry.trash_path),
            });
            await _removeEntry(provider, entry.trash_path);
            return { ok: true };
          },
        }, { name: `${index}:identity-claims`, run: () => (
          _tombstoneCollectedCloudIdentities(entry.identity_claims, provider)
        ) }, { name: `${index}:trash-metadata`, run: async () => {
          if (await _pathExists(provider, entry.meta_path)) await _removeEntry(provider, entry.meta_path);
          return { ok: true };
        } }]),
        result: intent => ({ ok: true, removed: intent.entries.length,
          trash_roots: roots.map(root => root.path) }),
      }); } catch (cause) {
        const error = new Error('ゴミ箱を完全に空にできませんでした（1件）');
        error.code = 'trash_empty_partial_failure';
        error.failures = [{ trash_root: '', name: '', error: cause?.message || String(cause) }];
        throw error;
      }
    }

    if (pathname === '/server-info' && method === 'GET') return { local_ip: 'ブラウザ版ではローカルIPは利用しません' };
    if (pathname === '/autostart' && method === 'GET') return { supported: false, enabled: false };
    if (pathname === '/autostart' && method === 'POST') return { ok: false, supported: false };
    if (pathname === '/chat/config' && method === 'GET') return _llmConfigShape();
    if (pathname === '/chat/config' && (method === 'PUT' || method === 'POST')) return { ok: false, unsupported: true };
    if (pathname === '/extensions/status' && method === 'GET') return { pillow: false, clip: false, caldav: false };
    if (pathname === '/extensions/install' && method === 'POST') return { ok: false, error: 'ブラウザ版では拡張インストールに対応していません' };
    if (pathname === '/caldav/info' && method === 'GET') return { url: '', instructions: { iphone: '', thunderbird: '', google: '' } };
    if (pathname === '/caldav/sync-to-ics' && method === 'POST') return { ok: false, synced: 0 };
    if (pathname === '/caldav/sync-from-ics' && method === 'POST') return { ok: false, imported: 0, updated: 0 };
    if (pathname === '/auth/users' && method === 'GET') return [];
    if (pathname === '/auth/me' && method === 'GET') {
      const username = url.searchParams.get('username') || 'anonymous';
      const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
      return { user: username, username, role: state.isOwner ? 'owner' : state.access === 'viewer' ? 'viewer' : 'editor' };
    }
    if (pathname === '/pick-folder' && method === 'GET') return { ok: false, needManualInput: true };

    return NOT_HANDLED;
  });
  window.MeldexCloudIdentityCopyTransaction = Object.freeze({
    copyPath: _copyPathWithIdentityTransaction,
  });
})();
