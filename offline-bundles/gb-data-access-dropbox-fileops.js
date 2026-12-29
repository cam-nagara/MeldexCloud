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
  const uploadNameReservations = new WeakMap();
  'use strict';

  const internals = window.__MeldexPwaDataAccessInternals;
  const handlers = window.__MeldexPwaDataAccessExtensions;
  if (!internals || !Array.isArray(handlers)) return;
  const pathMutationHooks = window.__MeldexPwaPathMutationHooks = window.__MeldexPwaPathMutationHooks || [];
  // Dropboxの直接複製の控え（完了済みの応答・保存済みで後処理待ちのコピー）。要求ごとの処理の内側へ置くと
  // 再試行で参照できないため、ここで1回だけ作る。メモリだけに置き、通信は増やさない。
  const _directCopyOperationMemory = { completed: new Map(), published: new Map() };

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
    _readManagementPayload,
    _writeManagementPayload,
    _recordReferenceRead,
    _requirePwaProvider,
    _directoryHandle,
    _resolveEntryHandle,
    _resolveFileEntryHandle,
    _listDirectoryEntries,
    _readJsonSafe,
    _fileStats,
    _validateItemName,
    _pathExists,
    _uniqueUploadName,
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
    // 判定は gb-data-access.part02.js の1か所（現行の定義ファイルと旧形式の同名ノートの両方）を共有する。
    return !!internals._isProductionSheetSchemaFilePath(path);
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
  // 移動先・作成先がシートか。定義ファイルを持たない旧形式のシート（フォルダと同じ名前のノートの
  // type: settings-db で種類を示す）もシートとして扱う（デスクトップ版 meldex_sheet_folder_guard と同じ）。
  // 以前は定義ファイルだけを見ていたため、旧形式のシートへボードや画像を移動できていた。
  async function _isSheetDestination(provider, destFolder, readKind = _databaseKind) {
    if (typeof readKind !== 'function') return false;
    let kind = '';
    try {
      kind = await readKind(provider, destFolder);
    } catch {
      return false;
    }
    if (kind === 'settings-db') return true;
    if (kind || typeof internals._legacyFolderNoteType !== 'function') return false;
    try {
      return await internals._legacyFolderNoteType(provider, destFolder) === 'settings-db';
    } catch {
      return false;
    }
  }

  function _sheetRejection(name) {
    const message = `シートの中にはトピックだけを置けます。「${name}」はシートの外へ移動してください`;
    return Object.assign(new Error(message), { status: 409, userMessage: message, code: 'sheet_accepts_topics_only' });
  }

  // 移動・コピー・取り込み（ドロップ・貼り付け）の各入口が、書き込む前に呼ぶ。
  async function _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, isDirectory, readKind = _databaseKind) {
    const checker = window.MeldexSheetAttachments?.itemFitsInSheet;
    if (typeof checker !== 'function' || typeof readKind !== 'function'
        || checker({ path: sourcePath, type: isDirectory ? 'folder' : '' })) return;
    if (!await _isSheetDestination(provider, destFolder, readKind)) return;
    throw _sheetRejection(_basename(sourcePath));
  }

  // 新規作成（フォルダツリーの＋など）: シートの中にはトピック以外を作らせない（デスクトップ版と同じ）。
  async function _rejectCreateIntoSheet(provider, parentFolder) {
    if (!parentFolder || !await _isSheetDestination(provider, parentFolder)) return;
    const message = 'シートの中にはトピックだけを追加できます。ほかの項目はシートの外に作成してください';
    throw Object.assign(new Error(message), { status: 409, userMessage: message, code: 'sheet_accepts_topics_only' });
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
    const settled = await Promise.allSettled(
      pathMutationHooks.map(hook => Promise.resolve().then(() => hook(event))),
    );
    const errors = settled
      .filter(result => result.status === 'rejected')
      .map(result => result.reason);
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
      && segments[chatIndex + 1] === 'llm' && /\.mel-chat$/i.test(segments[segments.length - 1]);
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
  internals._resolveAllowedTrashRoot = _resolveAllowedTrashRoot;
  internals._resolveValidatedTrashRestorePath = _resolveValidatedTrashRestorePath;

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

  async function _rewriteCsvSidecarSource(provider, path, sourcePath, providerId = '', expectedSourcePath = '') {
    if (typeof provider.readBytesSnapshot === 'function' && typeof provider.uploadBytesConditional === 'function') {
      const snapshot = await provider.readBytesSnapshot(path, { includeIdentity: true });
      if (!snapshot.revision || (providerId && snapshot.providerId !== providerId)) {
        throw Object.assign(new Error('CSV列設定の実体または版が変わりました'), { status: 409 });
      }
      const payload = JSON.parse(new TextDecoder().decode(snapshot.bytes));
      if (expectedSourcePath && _normalizeFolderPath(payload?.sourcePath || '') !== _normalizeFolderPath(expectedSourcePath)) {
        throw Object.assign(new Error('CSV列設定の所有sourcePathが移動中に変わりました'), { status: 409 });
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.sourcePath === sourcePath) return;
      const content = new TextEncoder().encode(JSON.stringify({ ...payload, sourcePath }, null, 2));
      await provider.uploadBytesConditional(path, content, snapshot.revision);
      return;
    }
    const payload = await _readJsonSafe(provider, path, null);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.sourcePath === sourcePath) return;
    payload.sourcePath = sourcePath;
    await provider.writeJson(path, payload);
  }

  async function _relocateCsvSidecars(provider, oldPath, newPath, isFolder, copied, { recovering = false, destinationProviderId = '' } = {}) {
    const oldNormalized = _normalizeFolderPath(oldPath);
    const newNormalized = _normalizeFolderPath(newPath);
    async function moveOne(sourcePath, targetPath, sourceCsvPath, copyFile) {
      const sourceExists = await _pathExists(provider, sourcePath);
      if (!sourceExists) {
        // Only a journaled recovery can re-enter after Dropbox moved the
        // sidecar and before its JSON was updated. Require a conditional write
        // so the sidecar's source and revision are checked together.
        if (!recovering || copyFile || sourcePath === targetPath
            || typeof provider.readBytesSnapshot !== 'function' || typeof provider.uploadBytesConditional !== 'function'
            || !await _pathExists(provider, targetPath)) return;
        const existing = await _readJsonSafe(provider, targetPath, null);
        const claimedSource = _normalizeFolderPath(existing?.sourcePath || '');
        if (claimedSource === sourceCsvPath) return;
        const oldCsvPath = oldNormalized + sourceCsvPath.slice(newNormalized.length);
        if (claimedSource === oldCsvPath) {
          await _rewriteCsvSidecarSource(provider, targetPath, sourceCsvPath, '', claimedSource);
          return;
        }
        throw Object.assign(new Error('CSV列設定の移動先は別のsourcePathを所有しています'), { status: 409 });
      }
      let movedId = '';
      if (sourcePath !== targetPath) {
        if (copyFile) {
          const sourcePayload = await _readJsonSafe(provider, sourcePath, null);
          if (!sourcePayload || typeof sourcePayload !== 'object') throw new Error('CSV列設定を読み込めません');
          const oldCsvPath = oldNormalized + sourceCsvPath.slice(newNormalized.length);
          if (sourcePayload.sourcePath && _normalizeFolderPath(sourcePayload.sourcePath) !== oldCsvPath) return;
          const claimedSourceId = String(sourcePayload.sourceProviderId || sourcePayload.provider_id || '');
          if (claimedSourceId && typeof provider.statPathFresh === 'function') {
            const current = await provider.statPathFresh(oldCsvPath);
            if (String(current?.meta?.id || current?.meta?.provider_id || '') !== claimedSourceId) return;
          }
          let targetProviderId = String(destinationProviderId || '');
          if (!targetProviderId && typeof provider.statPathFresh === 'function') {
            const targetCsv = await provider.statPathFresh(sourceCsvPath);
            targetProviderId = String(targetCsv?.meta?.id || targetCsv?.meta?.provider_id || '');
          }
          const expected = { ...sourcePayload, sourcePath: sourceCsvPath };
          delete expected.provider_id;
          if (targetProviderId) expected.sourceProviderId = targetProviderId;
          else delete expected.sourceProviderId;
          if (await _pathExists(provider, targetPath)) {
            const current = await _readJsonSafe(provider, targetPath, null);
            if (JSON.stringify(_canonicalCloudCopyValue(current)) === JSON.stringify(_canonicalCloudCopyValue(expected))) return;
            throw Object.assign(new Error('CSV列設定の複製先が既存データと競合しています'), { status: 409 });
          }
          if (typeof provider.uploadBytesConditional !== 'function') throw new Error('CSV列設定のcreate-only保存を利用できません');
          await _directoryHandle(provider, _dirname(targetPath), true);
          await provider.uploadBytesConditional(targetPath, new TextEncoder().encode(JSON.stringify(expected)), null);
          return;
        }
        await _directoryHandle(provider, _dirname(targetPath), true);
        // The CSV may have moved while an independent sidecar already exists
        // at the destination. Keep both records when that happens.
        if (typeof provider.movePathNoReplace === 'function') {
          const receipt = await provider.movePathNoReplace(sourcePath, targetPath);
          movedId = String(receipt?.metadata?.id || '');
        } else {
          if (await _pathExists(provider, targetPath)) {
            throw Object.assign(new Error('CSV列設定の移動先が既存データと競合しています'), { status: 409 });
          }
          await _moveEntry(provider, sourcePath, targetPath);
        }
      }
      await _rewriteCsvSidecarSource(provider, targetPath, sourceCsvPath, movedId);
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
    const listingRoot = copied ? oldNormalized : newNormalized;
    const prefix = listingRoot + '/';
    if (typeof provider.listReferenceFiles === 'function') {
      const records = await provider.listReferenceFiles(listingRoot, {
        maxEntries: 100000, maxPathBytes: 8 * 1024 * 1024,
      });
      const knownPaths = new Set(records.map(record => _normalizeFolderPath(record.path).toLowerCase()));
      const prefixKey = prefix.toLowerCase();
      for (const record of records) {
        const childPath = _normalizeFolderPath(record.path);
        if (!childPath.toLowerCase().startsWith(prefixKey) || !/\.csv$/i.test(childPath)
            || childPath.toLowerCase().slice(prefix.length).split('/').slice(0, -1).includes('.meldex')) continue;
        const relativeCsv = childPath.slice(prefix.length);
        const sourceCsvPath = copied ? _joinPath(newNormalized, relativeCsv) : childPath;
        const legacyMetadata = _csvMetadataPath(_joinPath(oldNormalized, relativeCsv));
        const oldMetadata = copied
          ? _csvMetadataPath(childPath)
          : _joinPath(newNormalized, legacyMetadata.slice(oldNormalized.length).replace(/^\/+/, ''));
        const targetMetadata = _csvMetadataPath(sourceCsvPath);
        if (!knownPaths.has(oldMetadata.toLowerCase()) && !(recovering && knownPaths.has(targetMetadata.toLowerCase()))) continue;
        if (record.isCurrent?.() === false) throw new Error('CSV列設定の確認中にDropboxの保存先が変更されました');
        await moveOne(oldMetadata, targetMetadata, sourceCsvPath, !!copied);
      }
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
        const relativeCsv = childPath.slice(prefix.length);
        const sourceCsvPath = copied ? _joinPath(newNormalized, relativeCsv) : childPath;
        const legacyMetadata = _csvMetadataPath(_joinPath(oldNormalized, relativeCsv));
        await moveOne(
          copied
            ? _csvMetadataPath(childPath)
            : _joinPath(newNormalized, legacyMetadata.slice(oldNormalized.length).replace(/^\/+/, '')),
          _csvMetadataPath(sourceCsvPath),
          sourceCsvPath,
          !!copied,
        );
      }
    }
    await walk(listingRoot);
  }

  async function _deleteOutlinerPathToTrash(provider, rawPath, confirmation = {}) {
    const targetPath = _normalizeFolderPath(rawPath || '');
    _rejectProductionStructureMutation(targetPath, '削除');
    const source = await _resolveEntryHandle(provider, targetPath);
    const parsedSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(targetPath);
    const trashDir = parsedSource
      ? window.MeldexSourceFolderRegistry.sourcePath(parsedSource.sourceId, '_trash')
      : PWA_TRASH_DIR;
    const generation = provider._folderSnapshotGeneration;
    let trashReceipt;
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
      ...(confirmation.reuseRecentConfirmation ? { reuseRecentConfirmation: true } : {}),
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
          itemCount: 1,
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
    let trashItemCount = 1;
    if (source.kind === 'directory') {
      let knownDescendantCount = null;
      for (const grp of confirmation?.receipt?.groups || []) {
        const idx = Array.isArray(grp.localTargets)
          ? grp.localTargets.findIndex(t => _normalizeFolderPath(t?.path || '') === targetPath)
          : -1;
        if (idx >= 0 && Number.isFinite(Number(grp.states?.[idx]?.descendantCount))) {
          knownDescendantCount = Number(grp.states[idx].descendantCount);
          break;
        }
      }
      if (knownDescendantCount !== null) {
        trashItemCount = knownDescendantCount;
      } else if (typeof provider.listFolderTreeOnce === 'function') {
        const tree = await provider.listFolderTreeOnce(targetPath).catch(() => null);
        trashItemCount = Array.isArray(tree?.entries)
          ? tree.entries.filter(e => e?.kind === 'file').length
          : 0;
      } else {
        trashItemCount = await _countFolderEntriesIncludingTrash(provider, targetPath).catch(() => 0);
      }
    }
    try {
      await _directoryHandle(provider, trashDir, true);
      await provider.writeJson(metaPath, {
        original_path: targetPath,
        trash_root: trashDir,
        deleted_at: new Date().toISOString(),
        itemCount: trashItemCount,
        csv_sidecar_trash_path: csvSidecarTrashPath,
      });
      trashReceipt = await _moveEntry(provider, targetPath, destPath, { returnReceipt: true });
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
    window.MeldexCloudPathAlias?.rememberBacklinkTrash?.(provider, targetPath, trashReceipt?.metadata, generation);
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

  async function _assertNoBoardTypeDowngrade(provider, path, nextContent, knownPreviousContent) {
    let previous = '';
    if (knownPreviousContent !== undefined) {
      previous = String(knownPreviousContent || '');
    } else {
      try {
        previous = await provider.readText(path);
      } catch {}
    }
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
        // 共通ストレージ層から取得できない場合はデフォルトを返す（旧 _meldex/view-locks へのフォールバック通信は行わない）。
      }
    }
    return _viewLockDefault(viewKey);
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
    const codec = window.MeldexDocumentPackage;
    const format = codec?.formatForPath(oldPath);
    const packageSource = format ? await codec.decode(oldPath, snapshot.bytes) : null;
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const original = packageSource?.content ?? decoder.decode(snapshot.bytes);
    const changesTitle = original !== content;
    if (changesTitle && (!snapshot.etag || typeof provider.uploadBytesConditional !== 'function')) {
      throw new Error('題名の保存に必要な版の確認ができません');
    }
    const nextBytes = changesTitle && (packageSource
      ? await codec.encode(newPath, content, packageSource.attachments)
      : new TextEncoder().encode(content));
    const sourceId = String(snapshot.providerId || '');
    const receipt = newPath !== oldPath ? await _moveEntry(provider, oldPath, newPath, {
      returnReceipt: true, createParent: false,
      ...(sourceId ? { preparedSource: { id: sourceId, path: oldPath } } : {}),
    }) : null;
    const movedMeta = receipt?.metadata;
    if (!changesTitle) return movedMeta || null;
    const equalBytes = (a, b) => a.length === b.length && a.every((byte, index) => b[index] === byte);
    try {
      // Dropbox moves preserve the revision. A matching move receipt proves
      // which bytes moved, and the conditional write detects subsequent edits.
      const moved = movedMeta?.id && movedMeta.id === snapshot.providerId && movedMeta.rev === snapshot.etag
        ? snapshot : await readSnapshot(newPath);
      if (!moved.etag) throw new Error('移動後の版を確認できないため題名を保存しません');
      if ((sourceId && moved.providerId !== sourceId)
          || (packageSource ? !equalBytes(moved.bytes, snapshot.bytes) : decoder.decode(moved.bytes) !== original)) {
        const conflict = new Error('改名の間に文書が更新されたため題名の保存を中止しました');
        conflict.status = 409;
        throw conflict;
      }
      const saved = await provider.uploadBytesConditional(newPath, nextBytes, moved.etag);
      return { ...movedMeta, ...saved };
    } catch (error) {
      let current;
      try { current = await readSnapshot(newPath); } catch (_) { /* 応答不明の時は保存済み内容を戻し書きしない。 */ }
      if (sourceId && current && current.providerId !== sourceId) {
        error.detail = { ...(error.detail || {}), source_path: oldPath, target_path: newPath, provider_id: sourceId };
        error.message += '。改名先で元のファイルIDを確認できませんでした。フォルダを開き直してください';
        throw error;
      }
      if (current && (packageSource ? equalBytes(current.bytes, nextBytes) : decoder.decode(current.bytes) === content)) {
        // 保存できた後に応答だけが切れた。同じ内容と版を確認して完了にする。
        return { ...(current.providerId ? { id: current.providerId } : {}), rev: current.etag };
      }
      if (current && newPath !== oldPath) {
        let restored = false;
        try {
          // 内容は書き戻さない。保存拒否・競合時は同じファイルを元の名前へ戻し、他の人の編集を保つ。
          await _moveEntry(provider, newPath, oldPath, {
            ...(sourceId ? { preparedSource: { id: sourceId, path: newPath } } : {}),
          });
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
  // gb-data-access-dropbox-fileops-annotations.js / -edit-history.js / -versions.js /
  // gb-data-access-dropbox-fileops-folder-versions.js / .part01.part02.js / .part02.js が
  // 同じ関数スコープの続きとして連結され、最後に .part02.js が `})();` で閉じる
  // (ファイル冒頭のコメント参照。既存の -folder-versions.js と同じ「継続ファイル」方式)。
/* Durable CAS journals; image records stay outside the legacy copy document. */
  const _CLOUD_COPY_COMPLETED_LIMIT = 512;
  const _cloudCopyFlights = new Map();
  const _cloudImageJournalDocumentId = 'cloud-created-image-identities';
  const _cloudMoveJournalDocumentId = 'cloud-file-moves';
  const _CLOUD_MOVE_OPERATION = 'cloud-file-move';
  const _moveAliasJournalReads = new WeakMap();
  // 移動の後処理は、自分の記録を読んだ直後（同じ参照更新の順番待ちの中）に、旧パスへ別のファイルの
  // 移動が記録されていないかを同じ記録で確かめる。この画面で誰も記録を書き換えておらず、保存先も
  // アカウントも変わっていない数秒の間だけ、その読んだ内容で確かめる（同じ記録を続けて読み直さない）。
  // 他の端末がその数秒に書いた記録は、読み直しても読む時刻がわずかにずれるだけで同じく取りこぼし得る。
  // 移動の確定前の場所確認と、版を条件にした保存がそれを止める。
  const _RECENT_MOVE_JOURNAL_MS = 10000;
  const _recentMoveJournalReads = new WeakMap();
  let _moveJournalWrites = 0;
  let _moveJournalWritesInFlight = 0;

  // Moves whose path updates wait for the recovery worker, as seen by this tab
  // (its own deferred responses and the worker's pending listing). Readers use
  // it to include the not-yet-relocated path of a moved file without reading
  // the journal while nothing is pending.
  const _pendingDeferredMoves = new Map();

  // 画像の記録は、直前にこの画面で読んだ／書いた内容を数秒だけ続く後片付け・準備・記録で使い回す
  // （1件の取り込みで同じ記録を5回読み直し、通信1回0.3〜2秒が積み上がっていた。2026-12-03）。
  // 使い回すのは、この画面の誰も記録を書き換えていない間だけ。他の端末の更新は、保存時の版の照合が
  // 必ず検出し、その時だけ読み直して書き直す。
  const _RECENT_JOURNAL_MS = 3000;
  let _journalWriteEpoch = 0;
  const _recentJournalStates = new Map();
  const _imageJournalReads = new WeakMap();

  function _journalSessionHasRecord(session) {
    return !!session && Object.prototype.hasOwnProperty.call(session, 'record');
  }

  function _rememberJournalSession(provider, scope, documentId, session) {
    if (documentId !== _cloudImageJournalDocumentId || !scope || !session?.scope || !_journalSessionHasRecord(session)) return;
    if (session._journalEpoch !== _journalWriteEpoch) return;
    _recentJournalStates.set(`${scope}\u0000${documentId}`, {
      provider, at: Date.now(),
      seed: {
        scope: session.scope, provider: session.provider, adapter: session.adapter,
        expectedAccountId: session.expectedAccountId, record: session.record, _journalEpoch: session._journalEpoch,
      },
    });
  }

  function _recentJournalSession(provider, scope, documentId) {
    if (documentId !== _cloudImageJournalDocumentId || !scope) return null;
    const key = `${scope}\u0000${documentId}`;
    const entry = _recentJournalStates.get(key);
    if (!entry) return null;
    if (entry.provider !== provider || entry.seed._journalEpoch !== _journalWriteEpoch
        || Date.now() - entry.at > _RECENT_JOURNAL_MS) {
      _recentJournalStates.delete(key);
      return null;
    }
    return { ...entry.seed };
  }

  // 読み込み前に記録を持っていなかった＝今読んだ内容。読む間に書き換えが無ければ使い回せる。
  async function _readJournalIntoSession(provider, operation, session, scope) {
    const fresh = !_journalSessionHasRecord(session);
    const epoch = _journalWriteEpoch;
    const state = await _readCloudCopyJournal(provider, operation, session);
    if (fresh && epoch === _journalWriteEpoch) session._journalEpoch = epoch;
    _rememberJournalSession(provider, scope, _cloudCopyJournalDocumentId(operation), session);
    return state;
  }

  async function _readPreparedImageJournal(provider, operation, scope, priority) {
    let reads = _imageJournalReads.get(provider);
    if (!reads) _imageJournalReads.set(provider, reads = new Map());
    const epoch = _journalWriteEpoch;
    const previous = reads.get(scope);
    if (previous?.epoch === epoch) return previous.promise;
    const session = _recentJournalSession(provider, scope, _cloudImageJournalDocumentId) || {};
    if (priority != null) session.priority = priority;
    const flight = { epoch, promise: _readJournalIntoSession(provider, operation, session, scope) };
    reads.set(scope, flight);
    try { return await flight.promise; }
    finally { if (reads.get(scope) === flight) reads.delete(scope); }
  }

  function _rememberPendingMove(operationId, scope, intent) {
    const source = _normalizeMovePath(intent?.source);
    const destination = _normalizeMovePath(intent?.destination);
    if (!operationId || !intent?.provider_id || !source || !destination) return;
    let boundary = '';
    try { boundary = String(JSON.parse(intent.alias_scope || '[]')[1] || ''); } catch (_) { boundary = ''; }
    _pendingDeferredMoves.set(operationId, { scope: String(scope || ''), providerId: String(intent.provider_id),
      isFolder: intent.kind === 'directory', source, destination, boundary });
  }

  function _notePendingDeferredMoves(records, scope = '') {
    for (const record of records || []) {
      const intent = record?.intent;
      if (record?.operation !== _CLOUD_MOVE_OPERATION || intent?.aftercare_deferred !== true
          || !['prepared', 'awaiting_proof'].includes(record.state) || !intent.provider_id) continue;
      _rememberPendingMove(record.operation_id, scope || record.scope_id, intent);
    }
  }

  // The move route records a physically committed move whose related
  // updates continue after the response (in this tab or the worker).
  function _notePendingMove(operationId, scope, intent) {
    _rememberPendingMove(String(operationId || ''), scope, intent);
  }

  function _normalizeMovePath(path) { return String(path || '').replace(/^\/+|\/+$/g, ''); }

  // Previous locations of the file `providerId` (now at `path`) whose
  // path-bound records may not be relocated yet: its own pending moves, and
  // pending moves of a folder containing it.
  async function _pendingDeferredMovePaths(provider, providerId, path = '') {
    const current = _normalizeMovePath(path);
    const rows = [..._pendingDeferredMoves.values()].filter(row => (!row.isFolder && row.providerId === String(providerId || ''))
      || (row.isFolder && current && [row.source, row.destination].some(base => current.startsWith(base + '/'))));
    if (!rows.length) return [];
    const scope = await _cloudJournalScope(provider, _CLOUD_MOVE_OPERATION);
    const paths = [];
    for (const row of rows.filter(entry => entry.scope === scope)) {
      if (!row.isFolder) { paths.push(row.source, row.destination); continue; }
      for (const [from, to] of [[row.source, row.destination], [row.destination, row.source]]) {
        if (current.startsWith(from + '/')) paths.push(to + current.slice(from.length));
      }
    }
    return [...new Set(paths)];
  }

  // Folder moves whose compatibility alias is not published yet, as alias
  // rows bound to the storage boundary recorded before the physical move.
  function _pendingFolderAliasRows() {
    return [..._pendingDeferredMoves.values()].filter(row => row.isFolder && row.boundary).map(row => ({
      old_path: row.source, new_path: row.destination, provider_id: row.providerId,
      boundary: row.boundary, is_folder: true, pending: true,
    }));
  }

  function _cloudCopyJournalDocumentId(operation) {
    if (operation === _CLOUD_MOVE_OPERATION) return _cloudMoveJournalDocumentId;
    return operation === 'created-cloud-image-identity' ? _cloudImageJournalDocumentId : undefined;
  }

  function _cloudMoveJournalKind() {
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.BATCH_FILE_OPERATIONS;
    if (!kind) throw new Error('Cloud移動の保存種別を利用できません');
    return kind;
  }

  function _cloudJournalScope(provider, operation) {
    return operation === _CLOUD_MOVE_OPERATION
      ? _managementScopeIdentity(provider, _cloudMoveJournalKind())
      : _folderLinksManagementScope(provider);
  }

  function _normalizeCloudJournalOperations(raw, operation) {
    return _normalizeOutlinerOperations(raw, operation === _CLOUD_MOVE_OPERATION);
  }

  async function _readCloudCopyJournal(provider, operation, writeSession = null) {
    if (operation === _CLOUD_MOVE_OPERATION) {
      const { payload } = await _readManagementPayload(provider, _cloudMoveJournalKind(), _cloudMoveJournalDocumentId, writeSession || {});
      return { outliner_operations: _normalizeCloudJournalOperations(payload?.outliner_operations, operation) };
    }
    return _folderLinksStateForProvider(provider, _cloudCopyJournalDocumentId(operation), writeSession);
  }

  async function _updateCloudCopyJournal(provider, operation, updater, writeSession = null, expectedScope = null) {
    if (operation === _CLOUD_MOVE_OPERATION) {
      // Batch callers resolve the management boundary once before hashing all
      // entries. Reuse that snapshot here, but keep the CAS callback check
      // below: an account/workspace switch during hashing must still abort.
      const scope = expectedScope || await _cloudJournalScope(provider, operation);
      _journalWriteEpoch += 1;
      _moveJournalWrites += 1;
      _moveJournalWritesInFlight += 1;
      _moveAliasJournalReads.delete(provider);
      _recentMoveJournalReads.delete(provider);
      try {
        return await _writeManagementPayload(provider, _cloudMoveJournalKind(), _cloudMoveJournalDocumentId, async current => {
          if (scope !== await _cloudJournalScope(provider, operation)) throw new Error('Cloud移動の保存先が変わりました');
          const state = { outliner_operations: _normalizeCloudJournalOperations(current?.outliner_operations, operation) };
          const records = _normalizeCloudJournalOperations(updater(state).outliner_operations, operation);
          if (records.some(record => record.scope_id !== scope)) throw new Error('Cloud移動の記録が管理範囲と一致しません');
          return { version: 1, outliner_operations: records };
        }, 5, writeSession || {});
      } finally {
        _moveJournalWritesInFlight -= 1;
        _moveJournalWrites += 1;
        _moveAliasJournalReads.delete(provider);
        _recentMoveJournalReads.delete(provider);
      }
    }
    if (!writeSession) {
      _journalWriteEpoch += 1;
      return _updateFolderLinksStateForProvider(provider, updater, _cloudCopyJournalDocumentId(operation));
    }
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
              const epoch = ++_journalWriteEpoch;
              const saved = await _updateFolderLinksStateForProvider(provider, state => {
                batch ||= queue.splice(0);
                errors.clear();
                let next = state, accepted = 0;
                for (const item of batch) {
                  try {
                    const draft = structuredClone(next);
                    const updated = item.updater(draft);
                    if (updated !== draft) next = updated;
                    accepted++;
                  }
                  catch (error) { errors.set(item, error); }
                }
                if (!accepted) throw new Error('複製履歴の更新を適用できません');
                return next;
              }, _cloudCopyJournalDocumentId(operation), writeSession);
              // 自分の書き込みの後に他の書き換えが無ければ、保存後の内容を続く処理で使い回せる
              if (epoch === _journalWriteEpoch) {
                writeSession._journalEpoch = epoch;
                try {
                  _rememberJournalSession(provider, expectedScope || await _cloudJournalScope(provider, operation),
                    _cloudCopyJournalDocumentId(operation), writeSession);
                } catch (_) { /* 使い回しは省略可能。保存の結果は変えない */ }
              } else delete writeSession._journalEpoch;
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
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    return _cloudCopyIdentityForScope(operationId, operation, payload, scope,
      _cloudCopyFlights.get(`${scope}\u0000${operationId}`)?.writeSession || null);
  }

  async function _cloudCopyIdentityForScope(operationId, operation, payload, scope, writeSession = null) {
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const key = `${scope}\u0000${operationId}`;
    const session = writeSession || _cloudCopyFlights.get(key)?.writeSession || null;
    return { scope, fingerprint: await _cloudCopyDigest(scope, operation, payload), key, writeSession: session };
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

  async function _withCloudCopyFlight(provider, operationId, operation, payload, task, options = null) {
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
    // Publishing a new image must not queue behind recovery of another image.
    // Both sessions still compare Dropbox revisions and reload on conflict.
    const foreground = journalDocument === _cloudImageJournalDocumentId && options?.foreground === true;
    const peer = [..._cloudCopyFlights.values()].find(flight => flight.provider === provider
      && flight.scope === identity.scope && flight.journalDocument === journalDocument
      && flight.foreground === foreground);
    const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
    const browserStorage = BrowserStorageProvider && provider instanceof BrowserStorageProvider;
    const writeSession = browserStorage ? null
      : (peer?.writeSession || _recentJournalSession(provider, identity.scope, journalDocument) || {});
    if (foreground && writeSession && options?.priority != null) writeSession.priority = options.priority;
    identity.writeSession = writeSession;
    const promise = Promise.resolve().then(() => task(identity));
    const record = { fingerprint: identity.fingerprint, promise, writeSession, provider, scope: identity.scope,
      journalDocument, foreground };
    _cloudCopyFlights.set(identity.key, record);
    try { return await promise; }
    finally { if (_cloudCopyFlights.get(identity.key) === record) _cloudCopyFlights.delete(identity.key); }
  }

  async function _loadCloudCopyOperation(provider, operationId, operation, payload, identity = null) {
    const resolved = identity || await _cloudCopyIdentity(provider, operationId, operation, payload);
    const session = resolved.writeSession || _recentJournalSession(provider, resolved.scope, _cloudCopyJournalDocumentId(operation));
    const state = session && !resolved.writeSession
      ? await _readJournalIntoSession(provider, operation, session, resolved.scope)
      : await _readCloudCopyJournal(provider, operation, resolved.writeSession);
    const record = _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .find(row => row.operation_id === operationId) || null;
    _assertCloudCopyRecord(record, operationId, operation, resolved);
    return record;
  }

  async function _findCloudCopyOperation(provider, operationId, operation) {
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const moveRead = operation === _CLOUD_MOVE_OPERATION;
    const writesBefore = _moveJournalWrites;
    const generation = provider._folderSnapshotGeneration;
    const account = moveRead ? await _currentJournalAccount() : '';
    const state = await _readCloudCopyJournal(provider, operation);
    // 読む間にこの画面の誰も移動の記録を書かなかった時だけ、続く旧パスの確認で使えるよう覚える
    if (moveRead && writesBefore === _moveJournalWrites && _moveJournalWritesInFlight === 0
        && generation === provider._folderSnapshotGeneration) {
      _recentMoveJournalReads.set(provider, { scope, generation, account, writes: writesBefore, at: Date.now(), state });
    }
    const record = _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .find(row => row.operation_id === operationId && row.operation === operation && row.scope_id === scope);
    return record ? structuredClone(record) : null;
  }

  async function _currentJournalAccount() {
    if (window.MeldexRuntimeAdapter?.isBrowserMode?.()) return '';
    return String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
  }

  function _recentMoveJournalState(provider, scope, generation, account) {
    const recent = _recentMoveJournalReads.get(provider);
    if (!recent) return null;
    if (recent.scope !== scope || recent.generation !== generation || recent.account !== account
        || recent.writes !== _moveJournalWrites || _moveJournalWritesInFlight !== 0
        || Date.now() - recent.at > _RECENT_MOVE_JOURNAL_MS) {
      _recentMoveJournalReads.delete(provider);
      return null;
    }
    return recent.state;
  }

  async function _findCloudMoveAliasIntents(provider, sourcePath, aliasScope) {
    const operation = _CLOUD_MOVE_OPERATION;
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloud移動の保存境界を識別できません');
    const generation = provider._folderSnapshotGeneration;
    const currentAccount = _currentJournalAccount;
    const account = await currentAccount();
    // 同じ後処理が直前に読んだ記録（読む間に書き換え無し・数秒以内）があれば、それで確かめる
    let state = _recentMoveJournalState(provider, scope, generation, account);
    if (!state) {
      let flight = _moveAliasJournalReads.get(provider);
      if (flight?.scope !== scope || flight.generation !== generation || flight.account !== account) {
        // 旧パスを並行確認する間だけ同じ台帳読込を使う。完了した版は保持しない。
        flight = { scope, generation, account, pending: _readCloudCopyJournal(provider, operation) };
        _moveAliasJournalReads.set(provider, flight);
      }
      try { state = await flight.pending; }
      finally {
        if (_moveAliasJournalReads.get(provider) === flight) _moveAliasJournalReads.delete(provider);
      }
    }
    if (scope !== await _cloudJournalScope(provider, operation) || account !== await currentAccount()
        || generation !== provider._folderSnapshotGeneration) {
      throw new Error('旧パスの照合中にCloud移動の保存先が変わりました');
    }
    return state.outliner_operations
      .filter(row => row.scope_id === scope && row.intent.source === sourcePath
        && row.intent.kind === 'file' && row.intent.alias_scope === aliasScope)
      .map(row => ({ destination: row.intent.destination, providerId: row.intent.provider_id,
        completed: row.state === 'completed' || row.intent.reference_rewrite_pending === true }));
  }

  async function _listPreparedCloudCopyOperations(provider, operation, limit = 50, afterOperationId, priority) {
    const bounded = Math.max(1, Math.min(50, Number(limit) || 50));
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    // 画像の記録は、読んだ内容を続く準備・記録へ渡す（同じ記録の読み直しを省く）
    const imageJournal = _cloudCopyJournalDocumentId(operation) === _cloudImageJournalDocumentId;
    const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
    const sessionable = imageJournal && !(BrowserStorageProvider && provider instanceof BrowserStorageProvider);
    const state = sessionable
      ? await _readPreparedImageJournal(provider, operation, scope, priority)
      : await _readCloudCopyJournal(provider, operation);
    const prepared = _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .filter(record => (record.state === 'prepared' || record.state === 'awaiting_proof')
        && (!operation || record.operation === operation)
        && record.scope_id === scope);
    const page = typeof afterOperationId === 'string'
      ? prepared.filter(row => row.operation_id > afterOperationId).sort((a, b) => a.operation_id.localeCompare(b.operation_id))
      : prepared;
    const selected = page.slice(0, bounded).map(record => structuredClone(record));
    _notePendingDeferredMoves(selected, scope);
    return selected;
  }

  async function _listCloudMoveReferenceBatch(provider, batchId) {
    if (!/^[a-f0-9]{32}$/.test(String(batchId || ''))) throw new Error('一括参照更新のIDが不正です');
    const operation = _CLOUD_MOVE_OPERATION;
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloud移動の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    if (scope !== await _cloudJournalScope(provider, operation)) throw new Error('Cloudの保存先が変わりました');
    const rows = _normalizeCloudJournalOperations(state.outliner_operations, operation).filter(record =>
      record.operation === operation && record.scope_id === scope && record.state === 'prepared'
      && record.intent?.reference_rewrite_pending === true && record.intent.reference_batch_id === batchId);
    if (rows.length > 100) throw new Error('一括参照更新の記録件数が不正です');
    return rows.map(record => structuredClone(record));
  }

  async function _listCompletedCloudCopyOperations(provider, operation, limit = 512) {
    const bounded = Math.max(1, Math.min(_CLOUD_COPY_COMPLETED_LIMIT, Number(limit) || 512));
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation);
    return _normalizeCloudJournalOperations(state.outliner_operations, operation)
      .filter(record => record.state === 'completed'
        && (!operation || record.operation === operation)
        && record.scope_id === scope)
      .slice(-bounded)
      .map(record => structuredClone(record));
  }

  async function _listCloudCopyOperationsSnapshot(provider, operation, limit = 512, writeSession = null) {
    const bounded = Math.max(1, Math.min(_CLOUD_COPY_COMPLETED_LIMIT, Number(limit) || 512));
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const state = await _readCloudCopyJournal(provider, operation, writeSession);
    const rows = _normalizeCloudJournalOperations(state.outliner_operations, operation).filter(row =>
      (!operation || row.operation === operation) && row.scope_id === scope);
    return {
      prepared: rows.filter(row => row.state === 'prepared' || row.state === 'awaiting_proof').slice(0, bounded).map(row => structuredClone(row)),
      completed: rows.filter(row => row.state === 'completed').slice(-bounded).map(row => structuredClone(row)),
    };
  }

  // writeSession: a caller-owned CAS session reused by the following
  // updateIntent of the same operation (one conditional write, no re-read).
  async function _prepareCloudCopyOperation(provider, operationId, operation, payload, intent, identity = null, writeSession = null) {
    const resolved = identity || await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = null;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const previous = operations.find(row => row.operation_id === operationId) || null;
      _assertCloudCopyRecord(previous, operationId, operation, resolved);
      selected = previous || {
        operation_id: operationId, operation, fingerprint: resolved.fingerprint,
        scope_id: resolved.scope,
        state: intent?.operation_state === 'awaiting_proof' ? 'awaiting_proof' : 'prepared',
        intent: structuredClone(intent),
        saved_at: new Date().toISOString(),
      };
      return previous && operation === 'created-cloud-image-identity' ? state
        : { ...state, outliner_operations: previous ? operations : _pruneCloudCopyOperations([...operations, selected]) };
    }, resolved.writeSession || writeSession);
    return selected;
  }

  async function _updateCloudCopyIntent(provider, operationId, operation, payload, intent, writeSession = null) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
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
    }, identity.writeSession || writeSession);
    _notePendingDeferredMoves([{ operation_id: operationId, operation, state: 'prepared', intent }], identity.scope);
  }

  async function _updateCloudCopyIntentsBatch(provider, operation, entries) {
    if (!Array.isArray(entries) || !entries.length) throw new Error('Cloud batch intent is required');
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const seen = new Set();
    const resolvedEntries = [];
    for (const entry of entries) {
      const operationId = String(entry?.operationId || '');
      if (!operationId || seen.has(operationId)) {
        const error = new Error('Cloud batch intent operation_id is duplicated or missing');
        error.status = 409; error.meldexCode = 'journal_operation_id_duplicate';
        throw error;
      }
      seen.add(operationId);
      const resolved = await _cloudCopyIdentityForScope(operationId, operation, entry.payload, scope);
      resolvedEntries.push({ operationId, payload: entry.payload, intent: entry.intent, resolved });
    }
    const scopes = new Set(resolvedEntries.map(entry => entry.resolved.scope));
    if (scopes.size !== 1) {
      const error = new Error('Cloud batch journal mixes management scopes');
      error.status = 409; error.meldexCode = 'journal_scope_mixed';
      throw error;
    }
    const selected = new Map();
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const next = [...operations];
      for (const entry of resolvedEntries) {
        const index = next.findIndex(row => row.operation_id === entry.operationId);
        const previous = index < 0 ? null : next[index];
        _assertCloudCopyRecord(previous, entry.operationId, operation, entry.resolved);
        if (!previous || (previous.state !== 'prepared' && previous.state !== 'awaiting_proof')) {
          const error = new Error(previous?.state === 'completed'
            ? '完了済みのCloudファイル操作履歴は更新できません'
            : '再開可能なCloudファイル操作履歴がありません');
          error.status = 409; error.meldexCode = previous?.state === 'completed'
            ? 'journal_operation_completed' : 'journal_operation_not_prepared';
          throw error;
        }
        const updated = {
          ...previous,
          intent: structuredClone(entry.intent),
          saved_at: new Date().toISOString(),
        };
        next[index] = updated;
        selected.set(entry.operationId, structuredClone(updated));
      }
      return { ...state, outliner_operations: next };
    }, resolvedEntries[0].resolved.writeSession, scope);
    return [...selected.values()];
  }

  async function _failCloudCopyOperation(provider, operationId, operation, payload, reason) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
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
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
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

  async function _completeCloudCopyOperation(provider, operationId, operation, payload, result, intentOverride = null) {
    const identity = await _cloudCopyIdentity(provider, operationId, operation, payload);
    let selected = result;
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const index = operations.findIndex(row => row.operation_id === operationId);
      const previous = index < 0 ? null : operations[index];
      _assertCloudCopyRecord(previous, operationId, operation, identity);
      if (!previous) throw new Error('prepared Cloudファイル操作履歴がありません');
      if (previous.state === 'completed') selected = previous.result;
      else {
        if (result?.ok !== true || result.operation_id !== operationId) throw new Error('Cloudファイル操作結果が不正です');
        operations[index] = {
          ...previous,
          ...(intentOverride && typeof intentOverride === 'object' ? { intent: structuredClone(intentOverride) } : {}),
          state: 'completed',
          result: structuredClone(result),
          saved_at: new Date().toISOString(),
        };
      }
      return { ...state, outliner_operations: _pruneCloudCopyOperations(operations) };
    }, identity.writeSession);
    _pendingDeferredMoves.delete(operationId);
    return selected;
  }

  // Batch callers prepare and complete many independent operations under one
  // management-document CAS. Each item still keeps its own fingerprint and
  // operation ID, so replay/Undo semantics remain per-item.
  async function _prepareCloudCopyOperationsBatch(provider, operation, entries, writeSession = null) {
    const prepared = new Map();
    const completed = new Map();
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const resolvedEntries = [];
    for (const entry of entries || []) {
      const operationId = String(entry?.operationId || '');
      if (!operationId) throw new Error('Cloud batch operation_id is required');
      const resolved = await _cloudCopyIdentityForScope(operationId, operation, entry.payload, scope);
      resolvedEntries.push({ ...entry, operationId, resolved });
    }
    const scopes = new Set(resolvedEntries.map(entry => entry.resolved.scope));
    if (scopes.size > 1) {
      const error = new Error('Cloud batch journal mixes management scopes');
      error.status = 409; error.meldexCode = 'journal_scope_mixed';
      throw error;
    }
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      const next = [...operations];
      for (const entry of resolvedEntries) {
        const previous = next.find(row => row.operation_id === entry.operationId) || null;
        _assertCloudCopyRecord(previous, entry.operationId, operation, entry.resolved);
        if (previous) {
          if (previous.state === 'completed') completed.set(entry.operationId, structuredClone(previous.result));
          else prepared.set(entry.operationId, structuredClone(previous));
          continue;
        }
        const selected = {
          operation_id: entry.operationId, operation, fingerprint: entry.resolved.fingerprint,
          scope_id: entry.resolved.scope, state: entry.intent?.operation_state === 'awaiting_proof' ? 'awaiting_proof' : 'prepared',
          intent: structuredClone(entry.intent), saved_at: new Date().toISOString(),
        };
        next.push(selected);
        prepared.set(entry.operationId, structuredClone(selected));
      }
      return { ...state, outliner_operations: _pruneCloudCopyOperations(next) };
    }, writeSession, scope);
    return { prepared, completed };
  }

  async function _completeCloudCopyOperationsBatch(provider, operation, entries) {
    const selected = new Map();
    if (!entries?.length) return selected;
    const scope = await _cloudJournalScope(provider, operation);
    if (!scope) throw new Error('Cloudファイル操作の保存境界を識別できません');
    const resolvedEntries = [];
    for (const entry of entries || []) {
      const operationId = String(entry?.operationId || '');
      const resolved = await _cloudCopyIdentityForScope(operationId, operation, entry.payload, scope);
      resolvedEntries.push({ ...entry, operationId, resolved });
    }
    const scopes = new Set(resolvedEntries.map(entry => entry.resolved.scope));
    if (scopes.size > 1) {
      const error = new Error('Cloud batch journal mixes management scopes');
      error.status = 409; error.meldexCode = 'journal_scope_mixed';
      throw error;
    }
    await _updateCloudCopyJournal(provider, operation, state => {
      const operations = _normalizeCloudJournalOperations(state.outliner_operations, operation);
      for (const entry of resolvedEntries) {
        const index = operations.findIndex(row => row.operation_id === entry.operationId);
        const previous = index < 0 ? null : operations[index];
        _assertCloudCopyRecord(previous, entry.operationId, operation, entry.resolved);
        if (!previous) throw new Error('prepared Cloud batch operation history is missing');
        if (previous.state === 'completed') selected.set(entry.operationId, structuredClone(previous.result));
        else {
          if (entry.result?.ok !== true || entry.result.operation_id !== entry.operationId) throw new Error('Cloud batch result is invalid');
          const result = structuredClone(entry.result);
          operations[index] = {
            ...previous,
            ...(entry.intent && typeof entry.intent === 'object' ? { intent: structuredClone(entry.intent) } : {}),
            state: 'completed',
            result,
            saved_at: new Date().toISOString(),
          };
          selected.set(entry.operationId, result);
        }
      }
      return { ...state, outliner_operations: _pruneCloudCopyOperations(operations) };
    }, null, scope);
    for (const entry of resolvedEntries) _pendingDeferredMoves.delete(entry.operationId);
    return selected;
  }

  async function _runCloudCopyAftercare(provider, operationId, operation, payload, record, steps, checkpoint = null, options = null) {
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
    if (!checkpoint && options?.coalesceCompletion === true) {
      delete intent.aftercare_in_progress;
      try {
        for (const step of steps) {
          if (completed.has(step.name)) continue;
          await step.run();
          completed.add(step.name);
          intent.aftercare_completed = [...completed];
        }
      } catch (stepError) {
        try { await _updateCloudCopyIntent(provider, operationId, operation, payload, intent); }
        catch (checkpointError) { console.warn('[cloud-copy-aftercare] checkpoint failed', checkpointError); }
        throw stepError;
      }
      return { ...record, intent };
    }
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

  // Move transport retry state is intentionally separate from the durable copy journal.
  // It only reuses an operation when the caller supplied a provider identity and the
  // current authenticated storage boundary can be proven again.
  const _moveTransportPending = new Map();
  const _MOVE_TRANSPORT_TTL_MS = 10 * 60 * 1000;
  const _moveTransportNow = () => Date.now();
  const _moveTransportId = () => {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID().replace(/-/g, '').toLowerCase();
    return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.replace(/[^a-f0-9]/gi, '').toLowerCase().padEnd(32, '0').slice(0, 32);
  };
  const _moveTransportIdentity = value => /^id:.+$/i.test(String(value || ''));
  async function _moveTransportSnapshot() {
    const auth = window.MeldexDropboxAuth;
    const provider = window.MeldexStorageAdapter?.getProvider?.() || window.MeldexDropboxProvider;
    if (!auth?.getSession || !provider?._dropboxLocation) return null;
    const session = await Promise.resolve().then(() => auth.getSession()).catch(() => null);
    if (!session) return null;
    const describe = await Promise.resolve().then(() => provider.describe?.()).catch(() => null);
    const vaultPath = await Promise.resolve(auth.getVaultPath?.() ?? provider.getVaultPath?.()).catch(() => null);
    const rootInfo = session.root_info || session.rootInfo || session.account?.root_info || session.account?.rootInfo || null;
    const accountId = String(session.accountId || session.account?.account_id || session.account_id || '');
    const namespaceKind = String(auth.getVaultNamespaceKind?.() || 'home');
    const namespaceId = namespaceKind === 'team_root'
      ? String(rootInfo?.root_namespace_id || rootInfo?.rootNamespaceId || '')
      : String(rootInfo?.home_namespace_id || rootInfo?.homeNamespaceId || rootInfo?.root_namespace_id || rootInfo?.rootNamespaceId || '');
    const rootLocation = await Promise.resolve().then(() => provider._dropboxLocation('')).catch(() => null);
    const resolvedKind = String(rootLocation?.namespaceKind || namespaceKind);
    const boundary = String(describe?.boundary || describe?.namespace_kind || describe?.namespaceKind || resolvedKind);
    if (!accountId || !namespaceId || !boundary || !String(vaultPath || '') || resolvedKind !== namespaceKind) return null;
    return { accountId, namespace: `${namespaceKind}:${namespaceId}`, namespaceKind, boundary, vaultPath: String(vaultPath), provider };
  }
  function _moveTransportContext(snapshot, body, item = null) {
    const value = item ? { ...(body || {}), ...item } : (body || {});
    const expected = value.expected_provider_id;
    if (!snapshot || !_moveTransportIdentity(expected)) return null;
    const source = String(value.path || value.source || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const destination = String(value.dest_folder ?? value.destination_folder ?? value.destination ?? '')
      .replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!source) return null;
    let sourceLocation, destinationLocation;
    try {
      sourceLocation = snapshot.provider._dropboxLocation(source);
      const leaf = source.replace(/\/+$/, '').split('/').pop() || '';
      destinationLocation = snapshot.provider._dropboxLocation([destination, leaf].filter(Boolean).join('/'));
    } catch (_) { return null; }
    if (!sourceLocation || !destinationLocation) return null;
    const sourceNamespace = String(sourceLocation.namespaceKind || '');
    const destinationNamespace = String(destinationLocation.namespaceKind || '');
    if (sourceNamespace !== snapshot.namespaceKind || destinationNamespace !== snapshot.namespaceKind) return null;
    return { accountId: snapshot.accountId, namespace: snapshot.namespace, boundary: snapshot.boundary,
      vaultPath: snapshot.vaultPath, source: sourceLocation.path || source, destination: destinationLocation.path || destination,
      expectedProviderId: String(expected) };
  }
  function _moveTransportPrepare(endpoint, body, context, batchIndex = null, batchSize = null) {
    if (body?.operation_id) return { body, key: null, operationId: String(body.operation_id) };
    if (!context) {
      return { body: { ...(body || {}), operation_id: _moveTransportId() }, key: null, operationId: null };
    }
    const key = JSON.stringify({ endpoint, accountId: context.accountId, namespace: context.namespace,
      boundary: context.boundary, vaultPath: context.vaultPath, source: context.source, destination: context.destination,
      expectedProviderId: context.expectedProviderId, batchIndex, batchSize, body: _canonicalCloudCopyValue(body) });
    const current = _moveTransportPending.get(key);
    const now = _moveTransportNow();
    const operationId = current && current.expiresAt > now ? current.operationId : _moveTransportId();
    _moveTransportPending.set(key, { operationId, expiresAt: now + _MOVE_TRANSPORT_TTL_MS });
    while (_moveTransportPending.size > 256) _moveTransportPending.delete(_moveTransportPending.keys().next().value);
    return { body: { ...body, operation_id: operationId }, key, operationId };
  }
  function _moveTransportFinish(entry) {
    if (!entry?.key) return;
    const current = _moveTransportPending.get(entry.key);
    if (current?.operationId === entry.operationId) _moveTransportPending.delete(entry.key);
  }
  function _moveTransportDefinitiveStatus(status) {
    const code = Number(status);
    return Number.isFinite(code) && code >= 400 && code < 500 && ![408, 429, 499].includes(code);
  }
  function _moveTransportFinishResponse(data, entries, isBatch = false) {
    if (!Array.isArray(entries)) return;
    if (!isBatch) { if (data?.ok === true) entries.forEach(_moveTransportFinish); return; }
    const results = Array.isArray(data?.results) ? data.results : [];
    entries.forEach(entry => {
      const result = results[entry.index];
      if (result?.ok === true || _moveTransportDefinitiveStatus(result?.status)) _moveTransportFinish(entry);
    });
  }
  const _moveTransportClear = () => _moveTransportPending.clear();
  for (const name of ['meldex:dropbox-auth-session-changed', 'meldex:workspaces-changed',
    'meldex:batch-paths-renamed', 'meldex:file-path-renamed', 'meldex:mode-changed']) {
    window.addEventListener?.(name, _moveTransportClear);
  }
  window.MeldexCloudMoveOperationRequests = Object.freeze({
    snapshot: _moveTransportSnapshot,
    context: _moveTransportContext,
    prepare: _moveTransportPrepare,
    finish: _moveTransportFinish,
    finishResponse: _moveTransportFinishResponse,
    definitiveStatus: _moveTransportDefinitiveStatus,
    clear: _moveTransportClear,
  });

  window.MeldexCloudCopyOperationJournal = Object.freeze({
    withFlight: _withCloudCopyFlight,
    scope: _cloudJournalScope,
    load: _loadCloudCopyOperation,
    find: _findCloudCopyOperation,
    findMoveAliasIntents: _findCloudMoveAliasIntents,
    listPrepared: _listPreparedCloudCopyOperations,
    listMoveReferenceBatch: _listCloudMoveReferenceBatch,
    listCompleted: _listCompletedCloudCopyOperations,
    snapshot: _listCloudCopyOperationsSnapshot,
    prepare: _prepareCloudCopyOperation,
    updateIntent: _updateCloudCopyIntent,
    pendingDeferredMovePaths: _pendingDeferredMovePaths,
    pendingFolderAliasRows: _pendingFolderAliasRows,
    notePendingMove: _notePendingMove,
    // Read the move journal into a caller-owned CAS session while other
    // pre-move checks run; the following prepare writes without a re-read.
    prefetch: (provider, operation, writeSession) => _readCloudCopyJournal(provider, operation, writeSession),
    updateIntentsBatch: _updateCloudCopyIntentsBatch,
    complete: _completeCloudCopyOperation,
    prepareBatch: _prepareCloudCopyOperationsBatch,
    completeBatch: _completeCloudCopyOperationsBatch,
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
    if (bytes) return { ...await _decodeIdentityCopyBody(options.documentPath || path, bytes), bytes };
    return { text: await provider.readText(path), bytes: null };
  }
  async function _decodeIdentityCopyBody(path, bytes) {
    const codec = window.MeldexDocumentPackage;
    if (codec?.formatForPath(path)) {
      const decoded = await codec.decode(path, bytes);
      return { text: decoded.content, attachments: decoded.attachments };
    }
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  }
  async function _encodeIdentityCopyBody(path, text, attachments) {
    const codec = window.MeldexDocumentPackage;
    if (codec?.formatForPath(path)) {
      if (!attachments) throw new Error('複製元の添付を確認できません');
      return codec.encode(path, text, attachments);
    }
    return new TextEncoder().encode(text);
  }
  function _isIdentityTextPath(path) {
    return !!window.MeldexDocumentPackage?.formatForPath(path)
      || /\.(?:md|mel-board|mel-scenario|mel-timer|mel-sheet|mel-form)$/i.test(String(path || ''));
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

  function _supportsDirectContentHashCopy(provider) {
    const Constructor = window.MeldexStorageAdapter?.DropboxStorageProvider;
    return typeof Constructor === 'function'
      && provider instanceof Constructor
      && !Object.prototype.hasOwnProperty.call(provider, 'uploadBytesConditional')
      && !Object.prototype.hasOwnProperty.call(provider, 'copyPath')
      && typeof window.MeldexDropboxContentHash === 'function';
  }

  // IDを先に生成し、providerのcreate-only CASで保存してreadbackする。
  async function _copyFileWithNewIdentityTransaction(provider, sourcePath, destPath, isFile, options = {}) {
    if (!isFile) return { handled: false };
    if (!_isIdentityTextPath(destPath)) return { handled: false };
    const docIdentity = window.MeldexDocumentIdentity;
    const directMode = _supportsDirectContentHashCopy(provider) && typeof provider.readBytesSnapshot === 'function';
    let source;
    if (directMode) {
      const formSnapshot = options.includeFormContent === true && /\.(?:mel-form|mfrm)$/i.test(sourcePath);
      const expected = formSnapshot && typeof provider.getMetadata === 'function'
        ? _providerObjectRevision(await provider.getMetadata(sourcePath))
        : null;
      const snapshot = await provider.readBytesSnapshot(sourcePath, {
        includeIdentity: true,
        skipMissingGuard: formSnapshot || options.skipMissingGuard === true,
      });
      if (expected?.id && expected?.rev
          && (snapshot.providerId !== expected.id || snapshot.revision !== expected.rev)) {
        throw Object.assign(new Error('複製元が更新されたため、再読込してから複製してください'), {
          status: 409, meldexCode: 'copy_source_changed',
        });
      }
      source = await _decodeIdentityCopyBody(sourcePath, snapshot.bytes);
    } else {
      source = await _readIdentityTextPreservingBytes(provider, sourcePath, {
        skipMissingGuard: options.includeFormContent === true && /\.(?:mel-form|mfrm)$/i.test(sourcePath),
        identitySnapshot: options.includeFormContent === true && /\.(?:mel-form|mfrm)$/i.test(sourcePath),
      });
    }
    const content = source.text;
    const fmt = docIdentity?.formatForPath?.(destPath, content);
    if (!fmt) return { handled: false };
    const result = docIdentity.regenerateDocumentId(content, fmt);
    if (!result?.changed || !result?.documentId) throw new Error('複製先のdocument_idを生成できません');
    if (typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('create-only保存を利用できないため複製を中止しました');
      error.status = 503; error.meldexCode = 'strict_create_cas_unavailable';
      throw error;
    }
    const nextBytes = await _encodeIdentityCopyBody(destPath, result.text, source.attachments);
    if (directMode) {
      const expectedHash = await window.MeldexDropboxContentHash(nextBytes);
      let ownership = null;
      try {
        const written = await provider.uploadBytesConditional(destPath, nextBytes, null, { deferParentCreation: true });
        ownership = _providerObjectRevision(written);
        if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
        const actualHash = String(written?.content_hash || '').toLowerCase();
        if (actualHash && expectedHash && actualHash !== expectedHash) {
          throw new Error('複製先のcontent_hashが一致しません');
        }
        if (typeof options.persistPublishProof === 'function') {
          await options.persistPublishProof({
            provider_id: ownership.id,
            provider_rev: ownership.rev,
            manifest_digest: '',
            direct_publish: true,
          });
        }
        return {
          handled: true,
          ownership,
          publishedSnapshots: new Map([[destPath, { text: result.text, id: ownership.id, rev: ownership.rev }]]),
          ...(options.includeFormContent === true && fmt === 'form' && nextBytes.byteLength <= 2 * 1024 * 1024
            ? { form_content: { path: destPath, content: result.text, etag: ownership.rev } } : {}),
          rollback: () => _rollbackOwnedCloudCopy(provider, destPath, ownership),
        };
      } catch (err) {
        if (ownership?.id && ownership?.rev) {
          await _rollbackOwnedCloudCopy(provider, destPath, ownership);
        }
        throw err;
      }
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
        stagingPath, nextBytes, null,
      );
      const uploaded = _providerObjectRevision(written);
      const identityReadback = uploaded.id && uploaded.rev
        && typeof provider.readBytesIdentityFresh === 'function';
      ownership = identityReadback ? uploaded : await _providerObjectIdentity(provider, stagingPath, written);
      if (!ownership.id || !ownership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
      let readback, latest;
      if (identityReadback) {
        const snapshot = await provider.readBytesIdentityFresh(stagingPath);
        readback = (await _decodeIdentityCopyBody(destPath, snapshot.bytes)).text;
        latest = _providerObjectRevision(snapshot);
      } else {
        readback = (await _readIdentityTextPreservingBytes(provider, stagingPath, { documentPath: destPath })).text;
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
      path: row.path,
      kind: row.kind || row.handle?.kind || 'file',
      handle: row.handle || row,
      meta: row.meta || row.handle?.meta || null,
    }));
  }

  async function _copyCloudManifestFile(provider, row, sourceRoot, destRoot) {
    const relative = row.path.slice(sourceRoot.length).replace(/^\/+/, '');
    const destPath = _joinPath(destRoot, relative);
    let bytes;
    let expectedText = null;
    if (_isIdentityTextPath(destPath)) {
      const source = await _readIdentityTextPreservingBytes(provider, row.path);
      const sourceText = source.text;
      const fmt = window.MeldexDocumentIdentity?.formatForPath?.(destPath, sourceText);
      if (fmt) {
        const regenerated = window.MeldexDocumentIdentity.regenerateDocumentId(sourceText, fmt);
        if (!regenerated?.changed || !regenerated?.documentId) throw new Error('複製先のdocument_idを生成できません');
        expectedText = regenerated.text;
        bytes = await _encodeIdentityCopyBody(destPath, expectedText, source.attachments);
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

  async function _cloudFolderIdentityProof(provider, rootPath, prewalkedManifest = null, rootOwnershipHint = null) {
    const useFreshListedMeta = _supportsDirectContentHashCopy(provider);
    const root = (useFreshListedMeta && rootOwnershipHint?.id)
      ? rootOwnershipHint
      : await _providerObjectIdentity(provider, rootPath, null);
    if (!root.id) throw new Error('複製先folder IDを確認できません');
    const manifest = prewalkedManifest || await _boundedCloudFolderManifest(provider, rootPath);
    const rows = [{ path: '', kind: 'directory', id: root.id, rev: '' }];
    for (const row of manifest) {
      const listedIdentity = useFreshListedMeta && row.meta ? _providerObjectRevision(row.meta) : null;
      const identity = (listedIdentity?.id && (row.kind === 'directory' || listedIdentity.rev))
        ? listedIdentity
        : await _providerObjectIdentity(provider, row.path, row.handle);
      if (!identity.id || (row.kind !== 'directory' && !identity.rev)) {
        throw new Error('複製先folder manifest identityを確認できません');
      }
      rows.push({ path: row.path.slice(rootPath.length), kind: row.kind,
        id: identity.id, rev: row.kind === 'directory' ? '' : identity.rev });
    }
    return { provider_id: root.id, provider_rev: '',
      manifest_digest: await _cloudCopyDigest('', 'manifest', rows),
      manifest };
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
    if (_supportsDirectContentHashCopy(provider) && typeof provider.readBytesSnapshot === 'function') {
      const hasIdentityText = manifest.some(row => row.kind !== 'directory' && _isIdentityTextPath(row.path));
      const publishedSnapshots = new Map();
      const publishedImageMeta = new Map();
      if (!hasIdentityText) {
        const copied = await provider.copyPath(sourcePath, destPath);
        const rootOwnership = _providerObjectRevision(copied?.metadata || null);
        if (!rootOwnership.id) throw new Error('複製先folder IDを確認できません');
        const finalProof = await _cloudFolderIdentityProof(provider, destPath, null, rootOwnership);
        const files = [];
        const directories = [{ path: destPath, ownership: rootOwnership }];
        for (const row of finalProof.manifest || []) {
          const idRev = _providerObjectRevision(row.meta || row.handle);
          if (row.kind === 'directory') {
            directories.push({ path: row.path, ownership: idRev });
          } else {
            files.push({ path: row.path, ownership: idRev });
            if (row.meta && /\.(?:apng|jpe?g|png|webp)$/i.test(row.path)) {
              publishedImageMeta.set(row.path, row.meta);
            }
          }
        }
        if (typeof options.persistPublishProof === 'function') {
          await options.persistPublishProof({
            provider_id: finalProof.provider_id,
            provider_rev: '',
            manifest_digest: finalProof.manifest_digest,
            direct_publish: true,
          });
        }
        return {
          handled: true,
          ownership: rootOwnership,
          manifest_digest: finalProof.manifest_digest,
          publishedSnapshots,
          publishedImageMeta,
          manifestEntries: finalProof.manifest,
          rollback: () => _rollbackOwnedCloudFolder(provider, files, directories),
        };
      }
      let files = [];
      let directories = [];
      try {
        if (await _freshPathExists(provider, destPath)) {
          throw new Error('複製先が既に存在します');
        }
        await _directoryHandle(provider, destPath, true);
        const cachedRoot = provider._metaCache instanceof Map ? provider._metaCache.get(_normalizeFolderPath(destPath)) : null;
        const rootOwnership = cachedRoot?.id ? _providerObjectRevision(cachedRoot) : await _providerObjectIdentity(provider, destPath, null);
        if (!rootOwnership.id) throw new Error('複製先folder IDを確認できません');
        directories.push({ path: destPath, ownership: rootOwnership });
        const dirRows = manifest.filter(row => row.kind === 'directory')
          .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
        for (const row of dirRows) {
          const relative = row.path.slice(sourcePath.length).replace(/^\/+/, '');
          const target = _joinPath(destPath, relative);
          await _directoryHandle(provider, target, true);
          const cachedDir = provider._metaCache instanceof Map ? provider._metaCache.get(_normalizeFolderPath(target)) : null;
          const dirOwnership = cachedDir?.id ? _providerObjectRevision(cachedDir) : await _providerObjectIdentity(provider, target, null);
          if (!dirOwnership.id) throw new Error('複製先folder IDを確認できません');
          directories.push({ path: target, ownership: dirOwnership });
        }
        const identityRows = [];
        const binaryRows = [];
        for (const row of manifest) {
          if (row.kind === 'directory') continue;
          const relative = row.path.slice(sourcePath.length).replace(/^\/+/, '');
          const target = _joinPath(destPath, relative);
          if (_isIdentityTextPath(target)) identityRows.push({ row, target });
          else binaryRows.push({ row, target });
        }
        let nextTextIdx = 0;
        const textWorker = async () => {
          while (nextTextIdx < identityRows.length) {
            const { row, target } = identityRows[nextTextIdx++];
            const snap = await provider.readBytesSnapshot(row.path, { includeIdentity: true, skipMissingGuard: true });
            const source = await _decodeIdentityCopyBody(row.path, snap.bytes);
            const sourceText = source.text;
            const fmt = window.MeldexDocumentIdentity?.formatForPath?.(target, sourceText);
            if (!fmt) {
              binaryRows.push({ row, target });
              continue;
            }
            const regenerated = window.MeldexDocumentIdentity.regenerateDocumentId(sourceText, fmt);
            if (!regenerated?.changed || !regenerated?.documentId) throw new Error('複製先のdocument_idを生成できません');
            const nextBytes = await _encodeIdentityCopyBody(target, regenerated.text, source.attachments);
            if (nextBytes.byteLength > 8 * 1024 * 1024) throw new Error('identity対象textの複製上限を超えています');
            const expectedHash = await window.MeldexDropboxContentHash(nextBytes);
            const written = await provider.uploadBytesConditional(target, nextBytes, null);
            const fileOwnership = _providerObjectRevision(written);
            if (!fileOwnership.id || !fileOwnership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
            if (written?.content_hash && String(written.content_hash).toLowerCase() !== expectedHash) {
              await _rollbackOwnedCloudCopy(provider, target, fileOwnership);
              throw new Error('複製先のcontent_hashが一致しません');
            }
            files.push({ path: target, ownership: fileOwnership });
            publishedSnapshots.set(target, { text: regenerated.text, id: fileOwnership.id, rev: fileOwnership.rev });
          }
        };
        await Promise.all(Array.from({ length: Math.min(6, identityRows.length) }, textWorker));
        if (binaryRows.length === 1) {
          const { row, target } = binaryRows[0];
          const copied = await provider.copyPath(row.path, target);
          const meta = copied?.metadata || null;
          const fileOwnership = meta ? _providerObjectRevision(meta) : await _providerObjectIdentity(provider, target, null);
          if (!fileOwnership.id || !fileOwnership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
          files.push({ path: target, ownership: fileOwnership });
          if (meta && /\.(?:apng|jpe?g|png|webp)$/i.test(target)) publishedImageMeta.set(target, meta);
        } else if (binaryRows.length >= 2 && typeof provider.copyPathsBatch === 'function') {
          const batchResults = await provider.copyPathsBatch(
            binaryRows.map(({ row, target }) => ({ from_path: row.path, to_path: target })),
            { autorename: false, createParent: false },
          );
          for (let idx = 0; idx < binaryRows.length; idx += 1) {
            const { target } = binaryRows[idx];
            const res = batchResults[idx];
            if (!res?.ok) throw res?.error || new Error(`バイナリ一括コピーに失敗しました: ${target}`);
            const fileOwnership = _providerObjectRevision(res.metadata);
            if (!fileOwnership.id || !fileOwnership.rev) throw new Error('複製先のprovider ID/revisionを確認できません');
            files.push({ path: target, ownership: fileOwnership });
            if (res.metadata && /\.(?:apng|jpe?g|png|webp)$/i.test(target)) {
              publishedImageMeta.set(target, res.metadata);
            }
          }
        }
        const finalProof = await _cloudFolderIdentityProof(provider, destPath, null, rootOwnership);
        if (typeof options.persistPublishProof === 'function') {
          await options.persistPublishProof({
            provider_id: finalProof.provider_id,
            provider_rev: '',
            manifest_digest: finalProof.manifest_digest,
            direct_publish: true,
          });
        }
        return {
          handled: true,
          ownership: rootOwnership,
          manifest_digest: finalProof.manifest_digest,
          publishedSnapshots,
          publishedImageMeta,
          manifestEntries: finalProof.manifest,
          rollback: () => _rollbackOwnedCloudFolder(provider, files, directories),
        };
      } catch (error) {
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
        await options.persistPublishProof({ provider_id: stagingProof.provider_id,
          provider_rev: stagingProof.provider_rev, manifest_digest: stagingProof.manifest_digest,
          staging_path: stagingPath });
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
    if (_supportsDirectContentHashCopy(provider)) {
      const copied = await provider.copyPath(sourcePath, destPath);
      const meta = copied?.metadata || null;
      const ownership = meta ? _providerObjectRevision(meta) : await _providerObjectIdentity(provider, destPath, null);
      if (!ownership.id || !ownership.rev) throw new Error('binary copyのprovider ID/revisionを確認できません');
      if (typeof options.persistPublishProof === 'function') {
        await options.persistPublishProof({
          provider_id: ownership.id,
          provider_rev: ownership.rev,
          manifest_digest: '',
          direct_publish: true,
        });
      }
      return {
        handled: true,
        ownership,
        publishedImageMeta: meta ? new Map([[destPath, meta]]) : null,
        rollback: () => _rollbackOwnedCloudCopy(provider, destPath, ownership),
      };
    }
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
  return { path, bytes, revision, sha256: await _conflictSnapshotSha256(bytes),
    ...(read?.metadata?.id ? { providerId: read.metadata.id } : {}) };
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

// 同じ画面からの注釈の保存・復元・削除・一覧の読み直しは、前の処理の完了を待ってから1つずつ行う
// （取り消し・やり直しを続けて押すと、重なった読み書きが 409・410 になり失敗の表示が出ていた）。
let _annotationStoreTail = null;
function _annotationStoreInOrder(task) {
  const waiting = _annotationStoreTail;
  const run = waiting ? waiting.then(task, task) : Promise.resolve().then(task);
  const tail = run.then(() => {}, () => {});
  _annotationStoreTail = tail;
  tail.then(() => { if (_annotationStoreTail === tail) _annotationStoreTail = null; });
  return run;
}
// 各処理の本体はそのままにして、入口だけを順番待ちに通す。
function _annotationInOrder(run) {
  return function (...args) { return _annotationStoreInOrder(() => run.apply(this, args)); };
}
_writeAnnotationRecord = _annotationInOrder(_writeAnnotationRecord);
_restoreAnnotationRecord = _annotationInOrder(_restoreAnnotationRecord);
_deleteAnnotationRecordFully = _annotationInOrder(_deleteAnnotationRecordFully);
_listAnnotationRecords = _annotationInOrder(_listAnnotationRecords);


const ANNOTATION_DIR = '_events/annotations'; // 旧パス読取フォールバック専用(新規書込では使わない)
const _annotationMovedPathByProviderId = new Map();
const _annotationMovedPathByOldPath = new Map();
window.__MeldexPwaPathMutationHooks = window.__MeldexPwaPathMutationHooks || [];
window.__MeldexPwaPathMutationHooks.push(event => {
  if (!event || !['move', 'rename'].includes(String(event.action || ''))) return;
  const oldP = typeof _normalizeFolderPath === 'function' ? _normalizeFolderPath(event.oldPath || '') : String(event.oldPath || '');
  const newP = typeof _normalizeFolderPath === 'function' ? _normalizeFolderPath(event.newPath || '') : String(event.newPath || '');
  if (!oldP || !newP || oldP === newP) return;
  const pid = String(event.providerId || '').trim();
  if (pid && !event.isFolder) _annotationMovedPathByProviderId.set(pid, newP);
  if (event.isFolder) {
    for (const [k, v] of [..._annotationMovedPathByProviderId.entries()]) {
      if (v === oldP || v.startsWith(oldP + '/')) _annotationMovedPathByProviderId.set(k, newP + v.slice(oldP.length));
    }
    for (const [k, v] of [..._annotationMovedPathByOldPath.entries()]) {
      if (v === oldP || v.startsWith(oldP + '/')) _annotationMovedPathByOldPath.set(k, newP + v.slice(oldP.length));
    }
  } else {
    for (const [k, v] of [..._annotationMovedPathByOldPath.entries()]) {
      if (v === oldP) _annotationMovedPathByOldPath.set(k, newP);
    }
  }
  _annotationMovedPathByOldPath.set(oldP, newP);
});

async function _probeAnnotationFileMeta(provider, rawPath) {
  if (!rawPath || !provider) return { supported: false, exists: null, id: '', rev: '' };
  if (typeof provider.statPathFresh !== 'function' && typeof provider.refreshMetadata !== 'function'
      && provider._metaCache instanceof Map) {
    const cached = provider._metaCache.get(rawPath);
    if (cached && cached['.tag'] !== 'folder' && cached.id) {
      return { supported: true, exists: true, id: String(cached.id), rev: String(cached.rev || '') };
    }
  }
  if (typeof provider.statPathFresh === 'function') {
    try {
      const stat = await provider.statPathFresh(rawPath, { skipMissingGuard: true });
      if (!stat) return { supported: true, exists: false, id: '', rev: '' };
      const m = stat.meta || stat;
      return { supported: true, exists: stat.kind !== 'directory', id: String(m?.id || m?.provider_id || '').trim(), rev: String(m?.rev || m?.revision || '').trim() };
    } catch { return { supported: false, exists: null, id: '', rev: '' }; }
  }
  if (typeof provider.refreshMetadata === 'function') {
    try {
      const meta = await provider.refreshMetadata(rawPath, { skipMissingGuard: true });
      if (!meta) return { supported: true, exists: false, id: '', rev: '' };
      const m = meta.meta || meta;
      return { supported: true, exists: true, id: String(m?.id || m?.provider_id || '').trim(), rev: String(m?.rev || m?.revision || '').trim() };
    } catch { return { supported: false, exists: null, id: '', rev: '' }; }
  }
  return { supported: false, exists: null, id: '', rev: '' };
}

function _projectAnnotationPath(payload, newSourcePath) {
  if (!payload || !newSourcePath) return payload;
  const resolver = _annotationTargetResolver();
  const currentTarget = String(payload.target_path || '');
  const oldSource = typeof resolver?.sourcePath === 'function'
    ? resolver.sourcePath(currentTarget)
    : currentTarget.replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
  if (!oldSource || oldSource === newSourcePath) return payload;
  const suffix = currentTarget.slice(oldSource.length);
  const nextTargetPath = newSourcePath + suffix;
  let projected = {
    ...payload,
    target_path: nextTargetPath,
    target_id: typeof _fnvFileId === 'function' ? _fnvFileId(nextTargetPath) : payload.target_id,
  };
  if (typeof resolver?.rewriteRefPaths === 'function') {
    projected = resolver.rewriteRefPaths(projected, currentTarget, nextTargetPath);
  } else if (projected.target_ref) {
    const isStr = typeof projected.target_ref === 'string';
    let ref = isStr ? _jsonMaybeParse(projected.target_ref, null) : projected.target_ref;
    if (ref && typeof ref === 'object') {
      ref = { ...ref };
      for (const key of ['file', 'path', 'targetPath', 'target_path']) {
        const val = String(ref[key] || '');
        const valSrc = val.replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
        if (valSrc === oldSource) ref[key] = newSourcePath + val.slice(oldSource.length);
      }
      projected.target_ref = isStr ? JSON.stringify(ref) : ref;
    }
  }
  return projected;
}
const ANNOTATION_EXT_KEYS = [
  'target_kind', 'target_ref', 'target_file_name', 'target_snapshot',
  'orphan', 'orphaned_at', 'resolved', 'thread_parent_id', 'body',
  'copied_to_refs', 'monitor_id', 'monitor_w', 'monitor_h',
  'desktop_x', 'desktop_y', 'width', 'height', 'always_on_top',
  'z_order', 'collapsed', 'last_seen_at',
];
const ANNOTATION_UPDATE_KEYS = [
  'data', 'color', 'opacity', 'shape', 'type',
  'target_provider_id', 'target_provider_rev', 'provider_id', 'provider_rev',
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
  const read = existing && _annotationReadVersions.get(existing);
  if (read) _annotationReadVersions.set(record, read);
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
  if (body && (Object.prototype.hasOwnProperty.call(body, 'target_provider_id')
      || Object.prototype.hasOwnProperty.call(body, 'provider_id'))) {
    record.target_provider_id = String(body.target_provider_id || body.provider_id || '').trim();
  }
  if (body && (Object.prototype.hasOwnProperty.call(body, 'target_provider_rev')
      || Object.prototype.hasOwnProperty.call(body, 'provider_rev'))) {
    record.target_provider_rev = String(body.target_provider_rev || body.provider_rev || '').trim();
  }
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

// Keep the scope and CAS version out of serialized annotations and user input.
const _annotationReadVersions = new WeakMap();
function _annotationReadPayload(migrated, adapter) {
  const payload = migrated.record?.payload;
  if (!payload || typeof payload !== 'object') return null;
  _annotationReadVersions.set(payload, { scope: adapter.describe(), revision: migrated.record.revision });
  return payload;
}

function _sameAnnotationScope(a, b) {
  return !!a?.boundary && ['boundary', 'namespace_kind', 'management_root'].every(key => a[key] === b?.[key]);
}

async function _prepareAnnotationEdit(provider, adapter, saved, record, movedTo, moveProof) {
  return _annotationTargetResolver().prepareBoundEdit({
    provider, adapter, saved, record, fileId: _fnvFileId, movedTo, moveProof,
    async checkScope(locator, relocated) {
      if (window.isItemDropboxReadOnly?.(locator, provider)) {
        throw Object.assign(new Error('Dropboxの閲覧専用フォルダです'), { status: 403, code: 'dropbox_read_only' });
      }
      if (window.getItemDropboxLockInfo?.(locator, provider)?.dropbox_locked) {
        throw Object.assign(new Error('Dropboxの対象ファイルはロック中です'), { status: 423, code: 'dropbox_file_locked' });
      }
      if (!relocated) return;
      const target = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS, locator);
      if (!_sameAnnotationScope(adapter.describe(), target?.describe())) {
        const error = new Error('アノテート対象の管理スコープが変更されました');
        error.status = 409; error.code = 'annotation_scope_mismatch'; throw error;
      }
    },
  });
}

// Only for synchronous compatibility moves and explicit journal replay.
// No collection reads, legacy migration, or path-only fallback on a move.
async function _resumeBoundAnnotationMove(provider, event) {
  const { oldPath, newPath, providerId, providerRev } = event;
  if (event.isFolder || !providerId || !providerRev || !oldPath || !newPath || oldPath === newPath) return;
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  const resolver = _annotationTargetResolver();
  const adapter = await _managementAdapterForProvider(provider, kind, oldPath);
  const ids = await resolver.indexedMoveIds(adapter, kind, providerId, oldPath);
  for (const id of ids) {
    for (let attempt = 0; ; attempt += 1) {
      const current = await adapter.load(kind, id);
      const row = current?.payload;
      if (!row || _annotationDeleted(row)) break;
      const source = resolver.sourcePath(row.target_path);
      if (row.id !== id || !row.target_identity || ![oldPath, newPath].includes(source)
          || (row.target_provider_id || row.target_canonical?.provider_id) !== providerId) {
        throw Object.assign(new Error('移動後に注釈の対象が変わりました'), { status: 409 });
      }
      event.checkWorkspace?.();
      const next = await _prepareAnnotationEdit(provider, adapter, row, row, newPath, { id: providerId, rev: providerRev });
      event.checkWorkspace?.();
      try {
        if (source !== newPath) {
          await adapter.save(kind, id, next, { expectedRevision: current.revision });
        }
        // A previous attempt may have saved the annotation but not its index.
        const persisted = await adapter.load(kind, id);
        if (!persisted?.payload || _annotationDeleted(persisted.payload)) break;
        if (resolver.sourcePath(persisted.payload.target_path) !== newPath
            || persisted.payload.target_provider_id !== providerId) {
          throw Object.assign(new Error('移動後の注釈を検証できません'), { status: 409 });
        }
        await resolver.indexUpsert(adapter, kind, persisted.payload);
        break;
      } catch (error) {
        if (error?.name !== 'SystemStorageConflictError' || attempt >= 4) throw error;
      }
    }
  }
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
      return _annotationReadPayload(migrated, scope.adapter);
    }
    return null;
  }
  const matches = await _findAnnotationRecordsById(provider, docId);
  if (matches.length === 1) {
    const migrated = await _migrateAnnotationStoredRecord(provider, matches[0].scope.adapter, docId);
    return _annotationReadPayload(migrated, matches[0].scope.adapter);
  }
  return null;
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
  let verifiedEdit = false;
  if ('expectedModified' in options || (record.orphan && _annotationReadVersions.has(record))) {
    const read = _annotationReadVersions.get(record);
    const current = await adapter.load(kind, docId);
    if (!current || _annotationDeleted(current.payload)
        || ('expectedModified' in options && _annotationRow(current.payload || {}).modified !== options.expectedModified)
        || (read && (read.revision !== current.revision || !_sameAnnotationScope(read.scope, adapter.describe())))) {
      const error = new Error('他の画面で更新されたためアノテートを変更できません');
      error.status = 409; throw error;
    }
    saveOptions = { expectedRevision: current.revision };
    const saved = current.payload;
    if (saved.target_identity || saved.target_provider_id || saved.target_canonical?.provider_id) {
      record = await _prepareAnnotationEdit(provider, adapter, saved, record);
      verifiedEdit = true;
    }
  }
  // provider id is an optimization only when it was proven at the write
  // boundary.  Never let a caller bind an annotation to a reused path by
  // trusting an arbitrary id/revision pair.
  if (!record.target_provider_id && !record.target_identity && !record.target_canonical && (record.target_path || record.path) && typeof _probeAnnotationFileMeta === 'function') {
    const resolver = _annotationTargetResolver();
    const rawPath = typeof resolver?.sourcePath === 'function'
      ? resolver.sourcePath(record.target_path || record.path)
      : String(record.target_path || record.path).replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
    const probed = await _probeAnnotationFileMeta(provider, rawPath);
    if (probed.id) {
      record = {
        ...record,
        target_provider_id: probed.id,
        ...(!record.target_provider_rev && probed.rev ? { target_provider_rev: probed.rev } : {}),
      };
    }
  }
  if (!verifiedEdit && options.verifyProviderIdentity === true && record.target_provider_id) {
    const verified = await _annotationTargetResolver().freshProviderIdentity(provider, record.target_path || record.path || '');
    if (verified.id !== String(record.target_provider_id).trim()
        || (record.target_provider_rev && verified.rev !== String(record.target_provider_rev).trim())) {
      const error = new Error('アノテート対象のprovider identityが現在のファイルと一致しません');
      error.status = 409; error.code = 'annotation_target_provider_mismatch'; throw error;
    }
    record.target_provider_id = verified.id;
    record.target_provider_rev = verified.rev;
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
  let record = _mergeAnnotationRecord(existing, body, { id, now: _nowIso() });
  if (body.created) { record.created = body.created; record.created_at = body.created_at || body.created; }
  if (body.modified) { record.modified = body.modified; record.modified_at = body.modified_at || body.modified; }
  delete record.tombstone; delete record.deleted; delete record.deleted_at;
  if (record.state === 'deleted') delete record.state;
  if (record.status === 'tombstoned') delete record.status;
  if (existing?.target_identity || existing?.target_provider_id || existing?.target_canonical?.provider_id) {
    record = await _prepareAnnotationEdit(provider, adapter, existing, record);
  } else if (record.target_provider_id) {
    const meta = await _annotationTargetResolver().freshProviderIdentity(provider, record.target_path);
    if (record.target_provider_id !== meta.id || (record.target_provider_rev && record.target_provider_rev !== meta.rev)) reject();
  }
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
  if (options.expectedModified) {
    const error = new Error('他の画面で更新されたためアノテートを削除できません');
    error.status = 409; throw error;
  }
}

async function _coverAnnotationIndexBatch(provider, scope, kind) {
  const resolver = _annotationTargetResolver();
  const coverage = await resolver.indexCoverage(scope.adapter, kind);
  if (typeof scope.adapter.listDocumentHeaders !== 'function'
      || typeof scope.adapter.documentCollectionGeneration !== 'function') {
    throw _annotationUnavailable(new Error('metadata generation API unavailable'), '索引coverage確認');
  }
  const reportMissing = coverage.indexAbsent && !coverage.cursor;
  const generation = await scope.adapter.documentCollectionGeneration(kind, {
    excludeDocumentIds: [resolver.INDEX_ID], reportMissing,
  });
  if (reportMissing && generation?.folderMissing === true) {
    // A definite missing annotation directory contains neither typed rows nor
    // tombstones. The caller still checks for records in the legacy location.
    return { cursor: '', revision: generation.revision, complete: true, empty: true };
  }
  if (coverage.complete && coverage.revision === generation) return coverage;
  // Dropboxは保存済みの続き位置を無効にして「最初から取り直し」（reset）を返すことがある。
  // 同じ位置で再試行し続けるとアノテート一覧が読めないままになるため、その時だけ先頭から取り直す。
  let page;
  try {
    page = await scope.adapter.listDocumentHeaders(kind, { cursor: coverage.cursor, limit: 50 });
  } catch (error) {
    const status = Number(error?.httpStatus || error?.status || 0);
    if (!coverage.cursor || (status && status !== 409) || !/^reset(?:\/|$)/i.test(String(error?.message || ''))) throw error;
    page = await scope.adapter.listDocumentHeaders(kind, { cursor: '', limit: 50 });
  }
  const rows = [];
  for (const header of page.entries || []) {
    if (header.documentId === resolver.INDEX_ID) continue;
    const stored = await scope.adapter.load(kind, header.documentId);
    if (!stored?.payload) continue;
    if (_annotationDeleted(stored.payload)) { rows.push(stored.payload); continue; }
    let migrated;
    try { migrated = await _migrateAnnotationStoredRecord(provider, scope.adapter, header.documentId); }
    catch (error) {
      // 読んだ直後に別の画面・端末で削除された注釈は、削除済みとして数える（一覧全体を失敗にしない）。
      if (error?.status !== 410 || error?.meldexCode !== 'annotation_record_deleted') throw error;
      const deleted = await scope.adapter.load(kind, header.documentId);
      if (deleted?.payload) rows.push(deleted.payload);
      continue;
    }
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
  // A generation-confirmed, genuinely empty first page is a complete empty
  // scope.  Do not create an index document just to record that there are no
  // annotation documents; legacy event records are still scanned by the
  // caller below.  The marker also lets the caller avoid a second index read.
  if (complete && coverage.indexAbsent && !coverage.cursor && Array.isArray(page.entries) && page.entries.length === 0) {
    return { ...next, empty: true };
  }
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

// 同じ画面から出す注釈の読み書き（一覧・作成・更新・復元・削除）は、前の1件が終わってから次を始める。
// 続けて取り消し・やり直しを押した時や、保存の途中で一覧を読み直した時に、互いの照合（409・410）で
// 失敗しないようにする。待ちが無い通常の1件は、これまでと同じ通信のまま直ちに実行する。

async function _listAnnotationRecords(provider, query) {
  const contract = window.MeldexSystemStorage;
  const records = [];
  const seenIds = new Set();
  const scopeOwnersById = new Map();
  let scopes;
  try {
    // Always enumerate the complete authorized scope set. Nested/shared
    // management roots may contain typed tombstones or duplicate IDs, so a
    // path-derived single-scope shortcut is not safe for reads or mutations.
    scopes = await _annotationScopes(provider);
  } catch (error) { throw _annotationUnavailable(error, 'scope解決'); }
  let effectiveQuery = query;
  let queriedRawTarget = query?.providerId && query.scopeDescriptor?.boundary && query.targetPath
    ? _annotationTargetResolver().sourcePath(query.targetPath) : '';
  let targetProbe = { supported: false, exists: null, id: '', rev: '' };
  if (query && query.targetPath && !query.providerId && !query.folderPrefix && typeof _probeAnnotationFileMeta === 'function') {
    queriedRawTarget = typeof _normalizeFolderPath === 'function'
      ? _normalizeFolderPath(String(query.targetPath).replace(/(\.pdf)#page=[1-9]\d*$/i, '$1'))
      : String(query.targetPath).replace(/\\/g, '/').replace(/^\/+/, '').replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
    targetProbe = await _probeAnnotationFileMeta(provider, queriedRawTarget);
    if (targetProbe.id) {
      effectiveQuery = { ...query, providerId: targetProbe.id, includeLegacyPath: true };
    }
  }
  for (const scope of scopes) {
    if (effectiveQuery?.scopeDescriptor && typeof scope.adapter?.describe === 'function') {
      const actual = await scope.adapter.describe();
      const expected = effectiveQuery.scopeDescriptor;
      if (String(actual?.boundary || '') !== String(expected?.boundary || '')
          || String(actual?.namespace_kind || '') !== String(expected?.namespace_kind || '')
          || String(actual?.management_root || '') !== String(expected?.management_root || '')) continue;
    }
    let stored = [];
    let knownIds = null;
    try {
      const kind = contract.SystemStorageKind.ANNOTATIONS;
      if (effectiveQuery && (effectiveQuery.bulk || effectiveQuery.annId || effectiveQuery.targetId || effectiveQuery.targetPath || effectiveQuery.providerId)) {
        const coverage = await _ensureAnnotationIndexCoverage(provider, scope, kind);
        if (!coverage.complete) {
          const error = new Error('アノテートmetadata indexを構築中です。再試行してください');
          error.status = 503; error.code = 'annotation_index_incomplete'; throw error;
        }
        const selection = coverage.empty
          ? { ids: [], knownIds: [] }
          : await _annotationTargetResolver().indexSelection(scope.adapter, kind, effectiveQuery);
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
      let migrated;
      // This typed record remains authoritative over its old path even if it
      // is deleted between the index read and target resolution below.
      if (payload && typeof payload === 'object' && payload.id) seenIds.add(String(payload.id));
      if (_annotationDeleted(payload)) continue;
      if (payload && typeof payload === 'object' && payload.id) {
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
        const recordPid = String(payload.target_provider_id || payload.target_canonical?.provider_id || '').trim();
        if (recordPid && effectiveQuery?.providerId && effectiveQuery.providerId !== recordPid) continue;
        if (query?.targetPath && !effectiveQuery?.providerId && targetProbe.supported && targetProbe.exists === false
            && recordPid && !_annotationFlag(payload.orphan)) {
          continue;
        }
        if (effectiveQuery?.providerId && effectiveQuery.includeLegacyPath
            && !recordPid
            && _normalizeFolderPath(payload.target_path || '') === _normalizeFolderPath(effectiveQuery.targetPath || '')) {
          const alias = window.MeldexCloudPathAlias;
          if (typeof alias?.hasDifferentIdentity === 'function') {
            const different = await alias.hasDifferentIdentity(
              provider, _annotationTargetResolver().sourcePath(payload.target_path), effectiveQuery.providerId,
            );
            if (different) continue;
          }
        }
        if (queriedRawTarget && recordPid && effectiveQuery?.providerId === recordPid && typeof _projectAnnotationPath === 'function') {
          payload = _projectAnnotationPath(payload, queriedRawTarget);
        } else if (!query?.targetPath && payload.target_path && typeof _projectAnnotationPath === 'function') {
          const resolver = _annotationTargetResolver();
          const curSource = typeof resolver?.sourcePath === 'function'
            ? resolver.sourcePath(payload.target_path)
            : String(payload.target_path).replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
          const byPid = typeof _annotationMovedPathByProviderId !== 'undefined' ? _annotationMovedPathByProviderId : null;
          const byOld = typeof _annotationMovedPathByOldPath !== 'undefined' ? _annotationMovedPathByOldPath : null;
          // A fresh typed resolution supersedes aliases from a previous move.
          let relocatedSource = migrated.currentPath || (recordPid ? byPid?.get(recordPid) : byOld?.get(curSource)) || '';
          if (!relocatedSource && recordPid && typeof provider?.resolveFileIdentity === 'function' && typeof _probeAnnotationFileMeta === 'function') {
            const checkCur = await _probeAnnotationFileMeta(provider, curSource);
            if (checkCur.supported && (!checkCur.exists || (checkCur.id && checkCur.id !== recordPid))) {
              relocatedSource = await provider.resolveFileIdentity(recordPid, curSource, { kind: 'file' }).catch(() => '') || '';
            }
          }
          if (relocatedSource && relocatedSource !== curSource) {
            payload = _projectAnnotationPath(payload, relocatedSource);
          }
        }
        if (migrated.record.revision != null) {
          _annotationReadVersions.set(payload, { scope: scope.adapter.describe(), revision: migrated.record.revision });
        }
        records.push(payload); seenIds.add(id);
      }
    }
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
  const normalized = _annotationTargetResolver().sourcePath(path);
  const target = _normalizeFolderPath(targetPath);
  if (!normalized || !target) return false;
  return normalized === target || (!!isFolder && normalized.startsWith(target + '/'));
}

function _rewriteAnnotationPath(path, oldPath, newPath, isFolder) {
  const normalized = _normalizeFolderPath(path);
  const oldNormalized = _normalizeFolderPath(oldPath);
  const newNormalized = _normalizeFolderPath(newPath);
  if (!normalized || !oldNormalized) return normalized;
  const source = _annotationTargetResolver().sourcePath(normalized);
  if (source === oldNormalized) return newNormalized + normalized.slice(source.length);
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
  const rebound = new Set();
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
        documentId: String(record.id), oldPath: record.target_path,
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
            const resolver = _annotationTargetResolver();
            const key = JSON.stringify([prepared.boundary, record.target_identity, resolver.sourcePath(record.target_path),
              resolver.sourcePath(nextTargetPath), prepared.oldProviderIdentity]);
            if (!rebound.has(key)) {
              await resolver.rebindClaimAfterMove({
                provider, adapter: prepared.scope.adapter, boundary: prepared.boundary,
                targetIdentity: record.target_identity, oldPath: record.target_path,
                newPath: nextTargetPath, oldProviderIdentity: prepared.oldProviderIdentity,
              });
              rebound.add(key);
            }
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
  const records = await _listAnnotationRecords(provider, {
    targetPath: oldPath, folderPrefix: isFolder, includePdfPages: true, allMatches: true,
  });
  const plan = [];
  const scopesBySource = new Map(), proofsBySource = new Map();
  for (const record of records) {
    if (!_annotationPathMatches(record.target_path, oldPath, isFolder)) continue;
    const resolver = _annotationTargetResolver();
    const source = resolver.sourcePath(record.target_path);
    let scope;
    try {
      scope = scopesBySource.get(source);
      if (!scope) {
        scope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, source);
        scopesBySource.set(source, scope);
      }
    } catch (error) { throw _annotationUnavailable(error, '移動scope解決'); }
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
    if (!proofsBySource.has(source)) {
      proofsBySource.set(source, await resolver.freshProviderIdentity(provider, source));
    }
    const oldProviderIdentity = proofsBySource.get(source);
    plan.push({ record, scope, boundary, oldProviderIdentity });
  }
  return plan;
}
/* gb-data-access-dropbox-fileops-edit-history.js: versions.js から分けた共有編集履歴（操作者・復元点・編集記録の署名と確定）。
 * 分割: 2026-12-01（ソース1ファイル1000行の上限のため。動作は変えない）。
 * core.js の続きの継続ファイル（IIFEは開かない・閉じない）。版の保存・一覧・復元は直後の versions.js が担当する。
 */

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

function _isEditStableKey(value) {
  const raw = String(value || '').trim();
  return /^id:[A-Za-z0-9_-]+$/.test(raw)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
}

function _normalizeEditSubjectKey(subjectOrPath) {
  const raw = String(subjectOrPath || '').trim();
  return _isEditStableKey(raw) ? raw : _normalizeFolderPath(raw);
}

function _editDocumentId(subjectOrPath, eventId) {
  return `edit-${_fnvFileId(_normalizeEditSubjectKey(subjectOrPath))}-${_fnvFileId(eventId)}`;
}

function _extractEditStableDocumentId(path, content) {
  if (typeof content !== 'string' || !content) return '';
  const identity = typeof window !== 'undefined' ? window.MeldexDocumentIdentity : null;
  if (!identity || typeof identity.formatForPath !== 'function' || typeof identity.readDocumentId !== 'function') return '';
  try {
    const format = identity.formatForPath(path, content);
    return format ? String(identity.readDocumentId(content, format) || '').trim() : '';
  } catch {
    return '';
  }
}

function _cachedEditProviderId(provider, normalizedPath) {
  if (!provider || !normalizedPath) return '';
  if (provider._metaCache instanceof Map) {
    const direct = provider._metaCache.get(normalizedPath);
    if (direct?.id) return String(direct.id).trim();
    if (typeof provider._dropboxLocation === 'function') {
      try {
        const targetLoc = provider._dropboxLocation(normalizedPath);
        for (const [k, meta] of provider._metaCache.entries()) {
          if (!meta?.id) continue;
          const loc = provider._dropboxLocation(k);
          if (loc.namespaceKind === targetLoc.namespaceKind
              && String(loc.path || '').toLowerCase() === String(targetLoc.path || '').toLowerCase()) {
            return String(meta.id).trim();
          }
        }
      } catch {}
    }
  }
  if (provider._idPathIndex instanceof Map) {
    for (const [pid, mappedPath] of provider._idPathIndex.entries()) {
      if (_normalizeFolderPath(mappedPath) === normalizedPath) return String(pid).trim();
    }
  }
  return '';
}

function _matchesSharedEditSubject(payload, normalizedPath, recursive, targetProviderId, targetStableDocId) {
  if (payload?.object_type !== 'edit-record') return false;
  const currentPath = _normalizeFolderPath(payload.original_relative_path || '');
  if (recursive) {
    return currentPath === normalizedPath || currentPath.startsWith(normalizedPath + '/');
  }
  const recProviderId = String(payload.target_provider_id || '').trim();
  const recStableId = String(payload.stable_document_id || '').trim();
  if (targetProviderId && recProviderId === targetProviderId) return true;
  if (targetStableDocId && recStableId === targetStableDocId) return true;
  if (recProviderId && targetProviderId && recProviderId !== targetProviderId) return false;
  if (recStableId && targetStableDocId && recStableId !== targetStableDocId) return false;
  if (!recProviderId && !recStableId) return currentPath === normalizedPath;
  return !targetProviderId && !targetStableDocId && currentPath === normalizedPath;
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
  const targetProviderId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const targetStableDocId = String(options.stableDocumentId || '').trim();
  let records = options.records;
  if (!records) {
    const prefixes = Array.isArray(options.documentIdPrefixes) && options.documentIdPrefixes.length
      ? [...new Set(options.documentIdPrefixes.filter(Boolean))]
      : (options.documentIdPrefix ? [options.documentIdPrefix] : null);
    if (prefixes && prefixes.length === 1) {
      records = await adapter.listDocuments(kind, { documentIdPrefix: prefixes[0] });
    } else if (prefixes && prefixes.length > 1) {
      const batches = await Promise.all(prefixes.map(prefix => adapter.listDocuments(kind, { documentIdPrefix: prefix })));
      const byId = new Map();
      for (const batch of batches) {
        for (const row of batch || []) {
          if (row?.documentId && !byId.has(row.documentId)) byId.set(row.documentId, row);
        }
      }
      records = [...byId.values()];
    } else {
      records = await adapter.listDocuments(kind);
    }
  }
  const visible = records.filter(row => {
    const payload = row?.payload || {};
    if (!payload.committed || payload.aborted) return false;
    if (typeof _matchesSharedEditSubject === 'function') {
      return _matchesSharedEditSubject(payload, normalized, recursive, targetProviderId, targetStableDocId);
    }
    const currentPath = _normalizeFolderPath(payload.original_relative_path || '');
    return payload.object_type === 'edit-record'
      && (currentPath === normalized || (recursive && currentPath.startsWith(normalized + '/')));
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
function _editRecordPrefix(subjectOrPath) {
  const key = typeof _normalizeEditSubjectKey === 'function'
    ? _normalizeEditSubjectKey(subjectOrPath)
    : _normalizeFolderPath(subjectOrPath);
  return `edit-${_fnvFileId(key)}-`;
}

function _editRecordPrefixesForTarget(normalized, providerId, stableDocId) {
  const subjects = [providerId, stableDocId, normalized].map(v => String(v || '').trim()).filter(Boolean);
  return [...new Set(subjects.map(s => _editRecordPrefix(s)))];
}

async function _reconcileCloudEditIntents(provider, path, currentContent, options = {}) {
  const normalized = _normalizeFolderPath(path);
  await _awaitPendingEditFinalizations(options.includeAllRecords ? undefined : {provider, path:normalized});
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const targetProviderId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const targetStableDocId = String(
    options.stableDocumentId
    || (typeof _extractEditStableDocumentId === 'function' ? _extractEditStableDocumentId(normalized, currentContent) : '')
    || '',
  ).trim();
  let records;
  if (options.includeAllRecords) {
    records = await adapter.listDocuments(kind);
  } else {
    const prefixes = typeof _editRecordPrefixesForTarget === 'function'
      ? _editRecordPrefixesForTarget(normalized, targetProviderId, targetStableDocId)
      : [_editRecordPrefix(normalized)];
    if (prefixes.length <= 1) {
      records = await adapter.listDocuments(kind, { documentIdPrefix: prefixes[0] || _editRecordPrefix(normalized) });
    } else {
      const batches = await Promise.all(prefixes.map(prefix => adapter.listDocuments(kind, { documentIdPrefix: prefix })));
      const byId = new Map();
      for (const batch of batches) {
        for (const row of batch || []) {
          if (row?.documentId && !byId.has(row.documentId)) byId.set(row.documentId, row);
        }
      }
      records = [...byId.values()];
    }
  }
  const currentHash = _contentHistoryHash(currentContent);
  let changed = false;
  for (const row of records) {
    const payload = row?.payload || {};
    const matchesTarget = typeof _matchesSharedEditSubject === 'function'
      ? _matchesSharedEditSubject(payload, normalized, false, targetProviderId, targetStableDocId)
      : (payload.object_type === 'edit-record' && _normalizeFolderPath(payload.original_relative_path || '') === normalized);
    if (!matchesTarget || payload.committed || payload.aborted) continue;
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
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const providerId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const stableDocId = String(
    options.stableDocumentId
    || (typeof _extractEditStableDocumentId === 'function'
      ? (_extractEditStableDocumentId(normalized, nextContent) || _extractEditStableDocumentId(normalized, currentContent))
      : '')
    || '',
  ).trim();
  const subjectKey = providerId || stableDocId || normalized;
  const enrichedOptions = (providerId || stableDocId)
    ? { ...options, ...(providerId ? { targetProviderId: providerId } : {}), ...(stableDocId ? { stableDocumentId: stableDocId } : {}) }
    : options;
  const actorScopeKey = await _editHistoryActorScopeKey(adapter, subjectKey);
  if (_stableHistoryContent(currentContent) === _stableHistoryContent(nextContent)) {
    await _reconcileCloudEditIntents(provider, normalized, currentContent, enrichedOptions);
    return { adapter, kind, skipped: true, eventId: '', documentId: '', payload: null };
  }
  const actorToken = _actorIdentityToken(actor);
  const knownActor = exists && options.snapshotKind !== 'folder' && actorScopeKey
    ? _lastKnownEditActors.get(actorScopeKey)
    : null;
  if (knownActor && actorToken && knownActor.token === actorToken) {
    return {
      deferredSameActor: true,
      provider, adapter, kind, actorScopeKey,
      path: normalized, currentContent, nextContent, actor, sourceRevision, options: enrichedOptions,
    };
  }
  const prefixes = typeof _editRecordPrefixesForTarget === 'function'
    ? _editRecordPrefixesForTarget(normalized, providerId, stableDocId)
    : [_editRecordPrefix(normalized)];
  const reconciled = await _reconcileCloudEditIntents(provider, normalized, currentContent, enrichedOptions);
  const latest = (await _listSharedEditRecords(provider, normalized, false, {
    skipIntegrity: true, records: reconciled.records,
    documentIdPrefixes: prefixes, documentIdPrefix: prefixes[0],
    targetProviderId: providerId, stableDocumentId: stableDocId,
  }))[0]?.payload || {};
  const previous = latest.actor_id ? latest : actor;
  const transition = !!(latest.actor_id && actor.actor_id && latest.actor_id !== actor.actor_id);
  if (exists && options.snapshotKind !== 'folder' && !transition && actorToken && actorScopeKey) {
    _rememberLastKnownEditActor(actorScopeKey, actor);
    return {
      deferredSameActor: true,
      provider, adapter, kind, actorScopeKey,
      path: normalized, currentContent, nextContent, actor, sourceRevision, options: enrichedOptions,
    };
  }
  const eventId = `edit-${_versionTimestamp()}-${_randomId('e').slice(-8)}`;
  const documentId = _editDocumentId(subjectKey, eventId);
  const payload = {
    object_type: 'edit-record', original_relative_path: normalized, event_id: eventId,
    ...(providerId ? { target_provider_id: providerId } : {}),
    ...(stableDocId ? { stable_document_id: stableDocId } : {}),
    timestamp: _nowIso(), ...actor, action: exists ? 'update_body' : 'create_file',
    file_kind: String(options.fileKind || _historyFileKind(normalized, nextContent)),
    entity_name: _splitNameAndExt(_basename(normalized)).stem,
    property_name: String(options.propertyName || ''),
    body_diff_summary: String(options.bodyDiffSummary || _historyDiffSummary(currentContent, nextContent)).slice(0, 1000),
    planned_content_hash: _contentHistoryHash(nextContent), previous_revision: String(sourceRevision || ''),
    committed: false, committed_at: '', committed_revision: '', aborted: false,
    integrity_schema_version: 1,
  };
  const accountOpts = await _editHistorySaveAccountOpts();
  const intent = await adapter.save(kind, documentId, payload, {
    expectedRevision: null,
    baseRecordMissing: true,
    ...accountOpts,
  });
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
      }, { expectedRevision: intent?.revision || undefined, baseRecord: intent, ...accountOpts }).catch(() => null);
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
    }, { expectedRevision: intent?.revision || undefined, baseRecord: intent, ...accountOpts }).catch(() => null);
    if (aborted) await _protectSharedEditRevision(provider, adapter, aborted).catch(() => null);
    throw error;
  }
  return { provider, adapter, kind, documentId, intentRevision: intent?.revision || '', payload, eventId, intentRecord: intent, actorScopeKey, actor };
}

// 同一操作者の連続保存では、履歴レコード作成・署名を保存応答の後ろでファイル単位に集約する。
const _lastKnownEditActors = new Map();
const _coalescedEditHistoryQueues = new Map();

try {
  for (const eventName of ['meldex:dropbox-auth-session-changed', 'meldex:workspaces-changed']) {
    window.addEventListener?.(eventName, () => {
      _lastKnownEditActors.clear();
      _coalescedEditHistoryQueues.clear();
    });
  }
} catch {}

async function _editHistoryActorScopeKey(adapter, normalizedPath) {
  try {
    const desc = await adapter?.describe?.();
    const accountId = String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
    return JSON.stringify([
      accountId,
      String(desc?.boundary || ''),
      String(desc?.management_root || ''),
      String(desc?.namespace_kind || ''),
      normalizedPath,
    ]);
  } catch {
    return normalizedPath ? `default:${normalizedPath}` : '';
  }
}

function _actorIdentityToken(actor) {
  const id = String(actor?.actor_id || '').trim();
  if (id) return `id:${id}`;
  const user = String(actor?.user || '').trim();
  return `user:${user || 'anonymous'}`;
}

function _rememberLastKnownEditActor(actorScopeKey, actor) {
  const token = _actorIdentityToken(actor);
  if (!actorScopeKey || !token) return;
  if (_lastKnownEditActors.size >= 1024) {
    const oldest = _lastKnownEditActors.keys().next().value;
    if (oldest) _lastKnownEditActors.delete(oldest);
  }
  _lastKnownEditActors.set(actorScopeKey, {
    token,
    actor_id: String(actor?.actor_id || ''),
    user: String(actor?.user || 'anonymous'),
  });
}

async function _editHistorySaveAccountOpts() {
  const accountId = String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
  return accountId ? { expectedAccountId: accountId, reuseLoadedBaseWithExpectedAccount: true } : {};
}

async function _writeCommittedSameActorEditRecord(item) {
  const { provider, adapter, kind, path: normalized, currentContent, nextContent, actor, sourceRevision, committedRevision, options = {} } = item;
  if (_stableHistoryContent(currentContent) === _stableHistoryContent(nextContent)) return false;
  const providerId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const stableDocId = String(
    options.stableDocumentId
    || (typeof _extractEditStableDocumentId === 'function'
      ? (_extractEditStableDocumentId(normalized, nextContent) || _extractEditStableDocumentId(normalized, currentContent))
      : '')
    || '',
  ).trim();
  const subjectKey = providerId || stableDocId || normalized;
  const eventId = `edit-${_versionTimestamp()}-${_randomId('e').slice(-8)}`;
  const documentId = _editDocumentId(subjectKey, eventId);
  const payload = {
    object_type: 'edit-record', original_relative_path: normalized, event_id: eventId,
    ...(providerId ? { target_provider_id: providerId } : {}),
    ...(stableDocId ? { stable_document_id: stableDocId } : {}),
    timestamp: _nowIso(), ...actor, action: 'update_body',
    file_kind: String(options.fileKind || _historyFileKind(normalized, nextContent)),
    entity_name: _splitNameAndExt(_basename(normalized)).stem,
    property_name: String(options.propertyName || ''),
    body_diff_summary: String(options.bodyDiffSummary || _historyDiffSummary(currentContent, nextContent)).slice(0, 1000),
    planned_content_hash: _contentHistoryHash(nextContent), previous_revision: String(sourceRevision || ''),
    committed: true, committed_at: _nowIso(), committed_revision: String(committedRevision || ''), aborted: false,
    integrity_schema_version: 1,
  };
  const accountOpts = await _editHistorySaveAccountOpts();
  const saved = await adapter.save(kind, documentId, payload, {
    expectedRevision: null,
    baseRecordMissing: true,
    ...accountOpts,
  });
  await _protectSharedEditRevision(provider, adapter, saved);
  return false;
}

function _enqueueCoalescedSameActorEdit(prepared, committedRevision) {
  const key = prepared.actorScopeKey || `path:${prepared.path}`;
  _rememberLastKnownEditActor(key, prepared.actor);
  const incoming = {
    provider: prepared.provider,
    adapter: prepared.adapter,
    kind: prepared.kind,
    path: prepared.path,
    currentContent: prepared.currentContent,
    nextContent: prepared.nextContent,
    actor: prepared.actor,
    sourceRevision: prepared.sourceRevision,
    committedRevision: String(committedRevision || ''),
    options: prepared.options || {},
  };
  const existing = _coalescedEditHistoryQueues.get(key);
  if (existing) {
    if (existing.pending) {
      existing.pending.nextContent = incoming.nextContent;
      existing.pending.committedRevision = incoming.committedRevision;
      existing.pending.actor = incoming.actor;
      existing.pending.options = incoming.options;
    } else {
      existing.pending = incoming;
    }
    return Promise.resolve(false);
  }
  const state = { pending: incoming };
  _coalescedEditHistoryQueues.set(key, state);
  const runner = (async () => {
    let anyFailed = false;
    try {
      while (state.pending) {
        const nextItem = state.pending;
        state.pending = null;
        try {
          await _writeCommittedSameActorEditRecord(nextItem);
        } catch {
          anyFailed = true;
        }
      }
      if (anyFailed && typeof showStatus === 'function') {
        showStatus('本文は保存しました。変更履歴は接続回復後に同期します', true);
      }
      return anyFailed;
    } finally {
      if (_coalescedEditHistoryQueues.get(key) === state) _coalescedEditHistoryQueues.delete(key);
      _pendingEditFinalizations.delete(runner);
      _pendingEditFinalizationScopes.delete(runner);
    }
  })();
  _pendingEditFinalizationScopes.set(runner, { provider: prepared.provider, path: prepared.path });
  _pendingEditFinalizations.add(runner);
  return Promise.resolve(false);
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
  const paths = (target?.moves
    ? target.moves.flatMap(({ oldPath, newPath, isFolder }) => [
      { path: oldPath, isFolder }, { path: newPath, isFolder },
    ])
    : [{ path: target?.path }]
  ).map(({ path, isFolder }) => ({ path: _normalizeFolderPath(path || '').toLowerCase(), isFolder }))
    .filter(({ path }) => path);
  const deadline = Date.now() + PENDING_EDIT_FINALIZATION_WAIT_MS;
  while (_pendingEditFinalizations.size) {
    const pending = [..._pendingEditFinalizations].filter(promise => {
      if (!target?.provider || !paths.length) return true;
      const scope = _pendingEditFinalizationScopes.get(promise);
      // Unknown scopes remain conservative. Global history/exit callers still wait for all.
      if (!scope?.provider || !scope.path) return true;
      if (scope.provider !== target.provider) return false;
      const pendingPath = scope.path.toLowerCase();
      return paths.some(({ path, isFolder }) => pendingPath === path || (isFolder && pendingPath.startsWith(path + '/')));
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
  if (prepared.deferredSameActor) return _enqueueCoalescedSameActorEdit(prepared, committedRevision);
  if (prepared.actorScopeKey && prepared.actor) _rememberLastKnownEditActor(prepared.actorScopeKey, prepared.actor);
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
    const accountOpts = await _editHistorySaveAccountOpts();
    await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
    const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
      ...prepared.payload, committed: true, committed_at: _nowIso(),
      committed_revision: String(committedRevision || ''),
    }, {
      expectedRevision: prepared.intentRevision || undefined,
      baseRecord: prepared.intentRecord,
      ...accountOpts,
    });
    await _protectSharedEditRevision(prepared.provider, prepared.adapter, saved);
    return false;
  } catch {
    return true;
  }
}

async function _abortCloudFileEdit(prepared) {
  if (!prepared || prepared.skipped || prepared.deferredSameActor || !prepared.documentId) return;
  const accountOpts = await _editHistorySaveAccountOpts();
  await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
  const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
    ...prepared.payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'content_write_failed',
  }, {
    expectedRevision: prepared.intentRevision || undefined,
    baseRecord: prepared.intentRecord,
    ...accountOpts,
  }).catch(() => null);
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
/* gb-data-access-dropbox-fileops-versions.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される継続ファイル。IIFEは開かない・閉じない)。
 * 版クラスタ(ファイル版の自動作成・一覧・復元・論理削除/復元)。共有編集履歴は直前の
 * gb-data-access-dropbox-fileops-edit-history.js、フォルダ版は直後の gb-data-access-dropbox-fileops-folder-versions.js。
 * 版履歴は共通ストレージ層（種別 versions）へ保存し、`_meldex/versions/files` / `_meldex/versions/folders` は
 * 移行時の読取・照合・検証済み削除にのみ使用する。
 *
 * 版の定数（旧パス・フォルダ版の除外）はフォルダ版の folder-versions.js とも共有する。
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

async function _relocateVersionHistory(provider, oldPath, newPath, isFolder, { providerId = '' } = {}) {
  const normalizedOld = _normalizeFolderPath(oldPath);
  const normalizedNew = _normalizeFolderPath(newPath);
  if (!normalizedOld || normalizedOld === normalizedNew) return false;
  await _awaitPendingEditFinalizations({ provider, moves: [{ oldPath: normalizedOld, newPath: normalizedNew, isFolder }] });
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalizedOld);
  const scope = await adapter.describe?.();
  const accountId = window.MeldexRuntimeAdapter?.isBrowserMode?.() ? ''
    : String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
  const scopeKey = _relocationVersionScopeKey(scope, accountId);
  const projected = await _relocationVersionCandidates(adapter, kind, scopeKey, accountId,
    current => current === normalizedOld || (isFolder && current.startsWith(normalizedOld + '/')));
  const records = projected || await adapter.listDocuments(kind);
  const legacyIdentityChecks = new Map();
  let moved = 0;
  for (const record of records) {
    const payload = record?.payload || {};
    const current = _normalizeFolderPath(payload.original_relative_path || '');
    const matches = current === normalizedOld || (isFolder && current.startsWith(normalizedOld + '/'));
    if (!matches) continue;
    if (!isFolder && !await _canRelocateFileVersion(provider, payload, normalizedOld, providerId, legacyIdentityChecks)) continue;
    const suffix = current === normalizedOld ? '' : current.slice(normalizedOld.length);
    const nextPath = normalizedNew + suffix;
    _relocationPathProjection.delete(scopeKey + '\0' + record.documentId);
    const saved = await adapter.save(
      kind,
      record.documentId,
      { ...payload, original_relative_path: nextPath },
      { expectedRevision: record.revision, ...(accountId ? { expectedAccountId: accountId } : {}) },
    );
    if (scopeKey && saved?.revision) {
      _rememberRelocationPath(scopeKey + '\0' + record.documentId, String(saved.revision), nextPath);
    }
    moved += 1;
  }
  return moved > 0;
}

async function _relocateMovedVersionHistory(provider, moves) {
  if (!moves.length) return;
  await _awaitPendingEditFinalizations({ provider, moves: moves.map(({ mapping }) => mapping) });
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const auth = window.MeldexDropboxAuth;
  const currentAccountId = async () => (await auth?.getCurrentAccount?.(false))?.account_id || '';
  const accountId = window.MeldexRuntimeAdapter?.isBrowserMode?.() ? '' : await currentAccountId();
  const groups = new Map();
  for (const { mapping, warnings, value } of moves) {
    await _runPostMutationStep(warnings, 'version-history', async () => {
      const adapter = await _managementAdapterForProvider(provider, kind, mapping.oldPath);
      const scope = await adapter.describe?.();
      if (scope?.environment?.startsWith('dropbox') && !accountId) {
        throw new Error('版履歴のDropboxアカウントを確認できません');
      }
      const key = scope?.boundary && scope.management_root && scope.namespace_kind
        ? JSON.stringify([scope.environment, scope.boundary, scope.management_root, scope.namespace_kind])
        : adapter;
      if (!groups.has(key)) groups.set(key, { adapter, moves: [] });
      groups.get(key).moves.push({ mapping, warnings, value });
    });
  }
  for (const { adapter, moves: group } of groups.values()) {
    const groupWarnings = [];
    await _runPostMutationStep(groupWarnings, 'version-history', async () => {
      if (accountId && await currentAccountId() !== accountId) {
        throw new Error('版履歴の確認中にDropboxアカウントが変わりました');
      }
      const scope = await adapter.describe?.();
      const scopeKey = _relocationVersionScopeKey(scope, accountId);
      const records = await _relocationVersionCandidates(adapter, kind, scopeKey, accountId,
        current => group.some(({ mapping }) => current === mapping.oldPath
          || (mapping.isFolder && current.startsWith(mapping.oldPath + '/'))));
      const legacyIdentityChecks = new Map();
      for (const record of records || await adapter.listDocuments(kind)) {
        const payload = record?.payload || {};
        const current = _normalizeFolderPath(payload.original_relative_path || '');
        let next = current;
        const affected = [];
        for (const { mapping, warnings, value } of group) {
          const { oldPath, newPath, isFolder } = mapping;
          if (next !== oldPath && !(isFolder && next.startsWith(oldPath + '/'))) continue;
          if (!isFolder && !await _canRelocateFileVersion(provider, payload, oldPath, value?.provider_id, legacyIdentityChecks)) continue;
          next = newPath + next.slice(oldPath.length);
          affected.push(warnings);
        }
        if (next === current) continue;
        _relocationPathProjection.delete(scopeKey + '\0' + record.documentId);
        const saveWarnings = [];
        await _runPostMutationStep(saveWarnings, 'version-history', async () => {
          const saved = await adapter.save(
            kind, record.documentId, { ...payload, original_relative_path: next },
            { expectedRevision: record.revision, ...(accountId ? { expectedAccountId: accountId } : {}) },
          );
          if (scopeKey && saved?.revision) {
            _rememberRelocationPath(scopeKey + '\0' + record.documentId, String(saved.revision), next);
          }
        });
        for (const warnings of affected) warnings.push(...saveWarnings);
      }
    });
    for (const { warnings } of group) warnings.push(...groupWarnings);
  }
}

async function _canRelocateFileVersion(provider, payload, oldPath, providerId, checks) {
  if (!providerId) return true;
  if (payload.target_provider_id) return payload.target_provider_id === providerId;
  // 識別番号を持たない古い版は場所だけで結び付いている。その場所を別のファイルが使い直していたら引き継がない。
  const key = JSON.stringify([oldPath, providerId]);
  if (!checks.has(key)) checks.set(key, _legacyVersionPathIsReused(provider, oldPath, providerId));
  return !(await checks.get(key));
}

const _relocationPathProjection = new Map();
const _relocationProjectionLoads = new Map();
const _relocationHeaderSnapshots = new Map();
const _relocationHeaderFlights = new Map();
window.addEventListener?.('meldex:dropbox-auth-session-changed', () => {
  _relocationPathProjection.clear();
  _relocationProjectionLoads.clear();
  _relocationHeaderSnapshots.clear();
  _relocationHeaderFlights.clear();
});

function _relocationVersionScopeKey(scope, accountId) {
  const parts = [accountId, scope?.environment, scope?.boundary, scope?.management_root, scope?.namespace_kind];
  return parts.every(Boolean) ? JSON.stringify(parts) : '';
}

function _rememberRelocationPath(key, revision, path) {
  _relocationPathProjection.set(key, { revision, path });
  if (_relocationPathProjection.size > 100000) {
    _relocationPathProjection.delete(_relocationPathProjection.keys().next().value);
  }
}

async function _loadRelocationPaths(scopeKey, accountId) {
  const storage = window.MeldexSystemStorageDropbox;
  if (!storage?.readVersionPathProjection) return;
  let load = _relocationProjectionLoads.get(scopeKey);
  if (!load) {
    load = (async () => {
      const entries = await storage.readVersionPathProjection(scopeKey, accountId);
      for (const [id, revision, path] of entries || []) {
        const key = scopeKey + '\0' + id;
        if (!_relocationPathProjection.has(key)) _rememberRelocationPath(key, revision, path);
      }
    })().catch(() => {});
    if (_relocationProjectionLoads.size >= 8) {
      _relocationProjectionLoads.delete(_relocationProjectionLoads.keys().next().value);
    }
    _relocationProjectionLoads.set(scopeKey, load);
  }
  await load;
}

async function _readDropboxVersionHeadersIncremental(adapter, kind, scopeKey, accountId) {
  const auth = window.MeldexDropboxAuth;
  const contract = window.MeldexSystemStorage;
  if (typeof adapter?._folderFor !== 'function' || typeof auth?.apiRpc !== 'function' || !contract?.sanitizeDocumentId) {
    return null;
  }
  if (scopeKey && _relocationHeaderFlights.has(scopeKey)) {
    return _relocationHeaderFlights.get(scopeKey);
  }
  const run = (async () => {
    const folder = adapter._folderFor(kind);
    const namespaceKind = adapter.namespaceKind || 'home';
    const applyEntries = (entriesMap, rawEntries) => {
      for (const entry of rawEntries || []) {
        if (!/\.json$/i.test(entry?.name || '')) continue;
        const documentId = String(entry.name).slice(0, -5);
        try { contract.sanitizeDocumentId(documentId); } catch { continue; }
        if (entry['.tag'] === 'deleted') {
          entriesMap.delete(documentId);
        } else if (entry['.tag'] === 'file') {
          entriesMap.set(documentId, {
            documentId,
            revision: String(entry.rev || ''),
            size: Number(entry.size || 0),
            modified: String(entry.server_modified || entry.client_modified || ''),
          });
        }
      }
    };
    const rpcOpts = { namespaceKind, skipMissingGuard: true, ...(accountId ? { expectedAccountId: accountId } : {}) };
    const existing = _relocationHeaderSnapshots.get(scopeKey);
    if (existing?.cursor && existing.entriesMap instanceof Map) {
      try {
        const nextMap = new Map(existing.entriesMap);
        let payload = await auth.apiRpc('files/list_folder/continue', { cursor: existing.cursor }, rpcOpts);
        applyEntries(nextMap, payload?.entries);
        const seen = new Set([existing.cursor]);
        while (payload?.has_more) {
          if (!payload.cursor || seen.has(payload.cursor)) throw new Error('broken_cursor');
          seen.add(payload.cursor);
          payload = await auth.apiRpc('files/list_folder/continue', { cursor: payload.cursor }, rpcOpts);
          applyEntries(nextMap, payload?.entries);
        }
        if (payload?.cursor) {
          _relocationHeaderSnapshots.set(scopeKey, { cursor: String(payload.cursor), entriesMap: nextMap });
        }
        return [...nextMap.values()];
      } catch (err) {
        _relocationHeaderSnapshots.delete(scopeKey);
        const msg = String(err?.message || '');
        if (Number(err?.httpStatus || err?.status) !== 409 && msg !== 'broken_cursor') throw err;
      }
    }
    const freshMap = new Map();
    let payload;
    try {
      payload = await auth.apiRpc('files/list_folder', {
        path: folder, recursive: false, limit: 2000, include_deleted: true,
      }, rpcOpts);
    } catch (err) {
      if (Number(err?.httpStatus || err?.status) === 409 && /^(?:path(?:_lookup)?\/)?not_found(?:\/|$)/i.test(String(err?.message || ''))) {
        return [];
      }
      throw err;
    }
    applyEntries(freshMap, payload?.entries);
    const seen = new Set();
    while (payload?.has_more) {
      if (!payload.cursor || seen.has(payload.cursor)) return null;
      seen.add(payload.cursor);
      payload = await auth.apiRpc('files/list_folder/continue', { cursor: payload.cursor }, rpcOpts);
      applyEntries(freshMap, payload?.entries);
    }
    if (payload?.cursor) {
      if (_relocationHeaderSnapshots.size >= 8) {
        _relocationHeaderSnapshots.delete(_relocationHeaderSnapshots.keys().next().value);
      }
      _relocationHeaderSnapshots.set(scopeKey, { cursor: String(payload.cursor), entriesMap: freshMap });
    }
    return [...freshMap.values()];
  })();
  if (scopeKey) {
    _relocationHeaderFlights.set(scopeKey, run);
    return run.finally(() => {
      if (_relocationHeaderFlights.get(scopeKey) === run) _relocationHeaderFlights.delete(scopeKey);
    });
  }
  return run;
}

async function _relocationVersionCandidates(adapter, kind, scopeKey, accountId, matches) {
  // Enumerate only headers. A warm projection lets us skip unchanged,
  // unrelated bodies; unknown or revision-changed headers are hydrated once
  // to establish the path projection. Never use document-ID prefixes: IDs are
  // intentionally stable across moves and retain their original path hash.
  if (!scopeKey || typeof adapter.listDocumentHeaders !== 'function' || typeof adapter.load !== 'function') return null;
  let headers = await _readDropboxVersionHeadersIncremental(adapter, kind, scopeKey, accountId);
  if (!headers) {
    headers = [];
    let cursor = '';
    const cursors = new Set();
    do {
      // 移動のたびに読むので、1回で多く読む（200件ずつだと3,000件で約20回の通信になり移動が遅かった、2026-12-03）
      const page = await adapter.listDocumentHeaders(kind, cursor ? { cursor, limit: 2000 } : { limit: 2000 });
      if (!page || !Array.isArray(page.entries) || (!page.complete && !page.cursor)) return null;
      headers.push(...page.entries);
      if (page.complete) break;
      const nextCursor = String(page.cursor);
      if (cursors.has(nextCursor)) return null;
      cursors.add(nextCursor);
      cursor = nextCursor;
    } while (true);
  }
  await _loadRelocationPaths(scopeKey, accountId);
  const prefix = scopeKey + '\0';
  let projectionChanged = false;
  const rows = [];
  for (let offset = 0; offset < headers.length; offset += 4) {
    const batch = await Promise.all(headers.slice(offset, offset + 4).map(async ({ documentId, revision }) => {
      const key = prefix + documentId;
      const previous = _relocationPathProjection.get(key);
      if (revision && previous?.revision === revision && !matches(previous.path)) return null;
      const row = await adapter.load(kind, documentId, { fresh: true, expectedAccountId: accountId });
      if (!row) {
        projectionChanged = _relocationPathProjection.delete(key) || projectionChanged;
        return null;
      }
      const path = _normalizeFolderPath(row.payload?.original_relative_path || '');
      if (matches(path)) {
        // This version can now be changed using CAS. Do not publish its old
        // path in the index that another tab might read during that write.
        projectionChanged = _relocationPathProjection.delete(key) || projectionChanged;
        return row;
      }
      if (revision && row.revision === revision) {
        _rememberRelocationPath(key, revision, path);
        projectionChanged = true;
      } else {
        projectionChanged = _relocationPathProjection.delete(key) || projectionChanged;
      }
      return null;
    }));
    rows.push(...batch.filter(Boolean));
  }
  const storage = window.MeldexSystemStorageDropbox;
  if (storage?.writeVersionPathProjection) {
    const ids = new Set(headers.map(header => header.documentId));
    const saved = [];
    for (const [key, value] of _relocationPathProjection) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      if (ids.has(id)) saved.push([id, value.revision, value.path]);
      else {
        _relocationPathProjection.delete(key);
        projectionChanged = true;
      }
    }
    if (projectionChanged) {
      await storage.writeVersionPathProjection(scopeKey, accountId, saved).catch(() => {});
    }
  }
  return rows;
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

async function _fileVersionSubject(provider, path) {
  if (typeof provider.readBytesIdentityFresh !== 'function' || typeof provider.statPathFresh !== 'function') return null;
  const stat = await provider.statPathFresh(path, { skipMissingGuard: true });
  if (stat?.kind !== 'file') return '';
  return String(stat.meta?.id || '');
}

// A moved Cloud file may still be addressed by an old path while its version
// records are being reconciled. Resolve that path only through the durable
// provider-ID alias, and keep the caller's path for display/error messages.
async function _resolveCloudVersionTarget(provider, path, expectedKind = 'file') {
  const normalized = _normalizeFolderPath(path);
  if (typeof provider?.statPathFresh !== 'function') return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  const direct = await provider.statPathFresh(normalized, { skipMissingGuard: true });
  if (direct?.kind === expectedKind) return { requestedPath: normalized, effectivePath: normalized,
    providerId: String(direct.meta?.id || direct.meta?.provider_id || '') };
  if (direct) return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  const alias = await window.MeldexCloudPathAlias?.resolve?.(provider, normalized) || '';
  if (!alias) return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  const moved = await provider.statPathFresh(alias, { skipMissingGuard: true });
  if (!moved || moved.kind !== expectedKind) return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  return { requestedPath: normalized, effectivePath: _normalizeFolderPath(alias),
    providerId: String(moved.meta?.id || moved.meta?.provider_id || '') };
}

function _extractFileVersionStableDocId(path, content) {
  if (typeof content !== 'string' || !content) return '';
  const identity = typeof window !== 'undefined' ? window.MeldexDocumentIdentity : null;
  if (!identity || typeof identity.formatForPath !== 'function' || typeof identity.readDocumentId !== 'function') return '';
  try {
    const format = identity.formatForPath(path, content);
    return format ? String(identity.readDocumentId(content, format) || '').trim() : '';
  } catch {
    return '';
  }
}

async function _readTargetStableDocIdIfNeeded(provider, path, entries, hintContent) {
  if (typeof hintContent === 'string') return _extractFileVersionStableDocId(path, hintContent);
  const hasStableDocRecords = Array.isArray(entries) && entries.some(row => {
    const p = row?.payload;
    return p && (p.object_type === 'text-file' || p.object_type === 'edit-record') && p.stable_document_id;
  });
  if (!hasStableDocRecords || typeof _isTextLikePath !== 'function' || !_isTextLikePath(path)) return '';
  if (typeof provider?.readText !== 'function') return '';
  try {
    const text = await provider.readText(path);
    return _extractFileVersionStableDocId(path, text);
  } catch {
    return '';
  }
}

function _matchesFileVersionSubject(payload, path, providerId, stableDocId = '') {
  if (payload?.object_type !== 'text-file') return false;
  const recProviderId = String(payload.target_provider_id || '').trim();
  const recStableId = String(payload.stable_document_id || '').trim();
  const targetPid = String(providerId || '').trim();
  const targetSid = String(stableDocId || '').trim();
  if (targetPid && recProviderId === targetPid) return true;
  if (targetSid && recStableId === targetSid) return true;
  if (recProviderId && targetPid && recProviderId !== targetPid) return false;
  if (recStableId && targetSid && recStableId !== targetSid) return false;
  if (!recProviderId && !recStableId) {
    return _normalizeFolderPath(payload.original_relative_path || '') === _normalizeFolderPath(path);
  }
  return !targetPid && !targetSid
    && _normalizeFolderPath(payload.original_relative_path || '') === _normalizeFolderPath(path);
}

// While a moved file's history relocation waits for the recovery worker, its
// path-only records still name a previous location. Accept those paths only
// for moves of the same provider identity that this tab knows are pending;
// nothing is read when no move is pending for the file.
async function _pendingMoveVersionPaths(provider, path, providerId) {
  const journal = window.MeldexCloudCopyOperationJournal;
  if (!providerId || typeof journal?.pendingDeferredMovePaths !== 'function') return new Set();
  let candidates = [];
  try { candidates = await journal.pendingDeferredMovePaths(provider, providerId, path); }
  catch (_) { return new Set(); }
  const accepted = new Set();
  for (const candidate of candidates) {
    const oldPath = _normalizeFolderPath(candidate);
    if (!oldPath || oldPath === path) continue;
    // A different file now at that name keeps its own path-only history.
    const current = typeof provider.statPathFresh === 'function'
      ? await provider.statPathFresh(oldPath, { skipMissingGuard: true }).catch(() => undefined) : null;
    if (current === undefined || (current && String(current.meta?.id || current.meta?.provider_id || '') !== providerId)) continue;
    if (await _legacyVersionPathIsReused(provider, oldPath, providerId)) continue;
    accepted.add(oldPath);
  }
  return accepted;
}

function _matchesPendingMoveVersion(payload, pendingPaths) {
  return pendingPaths.size > 0 && payload?.object_type === 'text-file' && !payload.target_provider_id
    && pendingPaths.has(_normalizeFolderPath(payload.original_relative_path || ''));
}

// 古い版（識別番号なし）の使い直しの確認・持ち主の引き当て・識別番号の刻み込みは、続きの folder-versions.js の先頭にある。

function _isVersionTargetMissingError(error) {
  return error?.status === 404 || error?.code === 'file_missing'
    || (error?.httpStatus === 409 && /^path\/not_found(?:\/|$)/i.test(String(error?.message || '')));
}

async function _saveFileVersion(provider, path, options) {
  try {
    return await _saveFileVersionAt(provider, _normalizeFolderPath(path), options);
  } catch (error) {
    if (!_isVersionTargetMissingError(error)) throw error;
    // 移動・改名の直後に古い場所で版を取ろうとした時は、移動先を引き継いで取る。
    // どこにも無い時は、Dropboxの生の応答（path/not_found）ではなく「ファイルが見つからない」で返す。
    const target = await _resolveCloudVersionTarget(provider, path).catch(() => null);
    if (target && target.effectivePath !== target.requestedPath && target.providerId) {
      return _saveFileVersionAt(provider, target.effectivePath, { ...options, expectedProviderId: options?.expectedProviderId || target.providerId });
    }
    throw Object.assign(new Error(`ファイルが見つかりません: ${_normalizeFolderPath(path)}`), { status: 404, code: 'file_missing' });
  }
}

async function _saveFileVersionAt(provider, path, options) {
  const normalized = _normalizeFolderPath(path);
  const pointMetadata = _restorePointMetadata(options?.label || '', !!options?.auto, options?.metadata);
  if (!_shouldCreateRestorePoint(options?.label || '', !!options?.auto, options?.metadata)) {
    return { ok: true, skipped: true, reason: 'ordinary_write' };
  }
  const readIdentity = typeof provider.readBytesIdentityFresh === 'function';
  if (!readIdentity && (await _resolveEntryHandle(provider, normalized))?.kind !== 'file') {
    throw new Error(`ファイルが見つかりません: ${normalized}`);
  }
  // 標準の形式（.mscn / .mnot など）は ZIP。本文として文字に直すと中身が壊れ、その版を復元するとファイルが開けなくなる
  // （M-014 の実測で発見）。バイト列のまま保存する。
  const textFile = _isTextLikePath(normalized) && !window.MeldexDocumentPackage?.formatForPath?.(normalized);
  const versionName = _fileVersionName(normalized, options || {});
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  const expectedRevision = String(options?.expectedRevision || '');
  const snapshot = readIdentity
    ? await provider.readBytesIdentityFresh(normalized, { reuseVerifiedDownload: true }) : null;
  const subject = String(snapshot?.provider_id || '');
  const revisionOf = value => String(value?.revision || value?.rev || value?.etag || '');
  const before = !snapshot && expectedRevision ? await provider.getMetadata(normalized) : snapshot;
  const content = textFile ? (snapshot ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(snapshot.bytes)
    : await provider.readText(normalized)) : '';
  const binary = textFile ? {} : (snapshot ? _versionBytesBase64(snapshot.bytes) : await _versionFileBase64(provider, normalized));
  const after = !snapshot && expectedRevision ? await provider.getMetadata(normalized) : snapshot;
  if ((expectedRevision && (revisionOf(before) !== expectedRevision || revisionOf(after) !== expectedRevision))
      || (options?.expectedProviderId && subject !== options.expectedProviderId)) {
    throw Object.assign(new Error('Version保存中にCloudファイルが変更されました'), { status: 409 });
  }
  const extractedDocId = textFile ? _extractFileVersionStableDocId(normalized, content) : '';
  const stableDocId = String(extractedDocId || pointMetadata.stable_document_id || '').trim();
  const payload = {
    object_type: 'text-file',
    original_relative_path: normalized,
    ...(subject ? { target_provider_id: subject } : {}),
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
    ...(stableDocId ? { stable_document_id: stableDocId } : {}),
  };
  const docIdSubject = subject || extractedDocId || normalized;
  let documentId = `file-${_fnvFileId(docIdSubject)}-${_fnvFileId(versionName)}`;
  if (pointMetadata.restore_point_kind === 'periodic') {
    payload.content_hash = _contentHistoryHash((textFile ? content : binary.content_base64) + JSON.stringify(payload.annotation_snapshot));
    await _awaitPendingEditFinalizations();
    const rows = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
    const matching = rows.filter(row => {
      const value = row.payload || {};
      if (!_matchesFileVersionSubject(value, normalized, subject, stableDocId) || value.deleted_at) return false;
      const sameBucket = value.schedule_id === payload.schedule_id
        && value.schedule_bucket_id === payload.schedule_bucket_id;
      return sameBucket || value.content_hash === payload.content_hash;
    });
    const existing = matching.find(row => row.payload.target_provider_id || row.payload.stable_document_id) || matching[0];
    // 持ち主を確かめられない古い版（場所だけで結び付いた版）は「同じ内容の版が既にある」とみなさない
    if (existing && (!subject || !_isPathOnlyVersion(existing.payload))) {
      return { ok: true, skipped: true, reason: 'unchanged_or_duplicate', version: existing.payload?.version_name || '' };
    }
    if (payload.schedule_id && payload.schedule_bucket_id) {
      documentId = `file-${_fnvFileId(docIdSubject)}-periodic-${_fnvFileId(`${payload.schedule_id}:${payload.schedule_bucket_id}`)}`;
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
  const target = await _resolveCloudVersionTarget(provider, normalized);
  const subject = target.providerId || await _fileVersionSubject(provider, target.effectivePath);
  const missing = subject === null ? (await _resolveEntryHandle(provider, target.effectivePath))?.kind !== 'file' : !subject;
  if (missing) throw Object.assign(new Error(`ファイルが見つかりません: ${normalized}`), { status: 404, code: 'file_missing' });
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, target.effectivePath);
  await _awaitPendingEditFinalizations();
  const entries = options.records || await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
  if (typeof options.onManagementRecords === 'function') options.onManagementRecords(entries);
  const stableDocId = String(
    options.stableDocumentId
    || await _readTargetStableDocIdIfNeeded(provider, target.effectivePath, entries, options.currentContent)
    || '',
  ).trim();
  const pendingPaths = await _pendingMoveVersionPaths(provider, target.effectivePath, subject);
  const movedPaths = await _movedLegacyVersionPaths(provider, target.effectivePath, subject, entries);
  const matched = entries.filter(({ payload }) => !payload.deleted_at
    && (_matchesFileVersionSubject(payload, target.effectivePath, subject, stableDocId)
      || _matchesPendingMoveVersion(payload, pendingPaths) || _matchesPendingMoveVersion(payload, movedPaths)));
  const ownLegacy = matched.filter(({ payload }) => _isPathOnlyVersion(payload)
    && !_matchesPendingMoveVersion(payload, pendingPaths) && !_matchesPendingMoveVersion(payload, movedPaths));
  const legacyPathReused = ownLegacy.length > 0 && await _legacyVersionPathIsReused(provider, target.effectivePath, subject);
  const matching = legacyPathReused ? matched.filter(row => !ownLegacy.includes(row)) : matched;
  // 対応表で持ち主が1つに決まる古い版は、今のうちに識別番号を刻む（対応表の記録が消えた後も取り違えない）。
  const adopted = matched.filter(({ payload }) => _matchesPendingMoveVersion(payload, movedPaths));
  if (adopted.length) await _bindLegacyVersions(adapter, adopted, subject, target.effectivePath);
  if (legacyPathReused) {
    const owners = await _legacyVersionFormerOwners(provider, target.effectivePath, { left: 1 });
    if (owners?.length === 1 && owners[0] !== subject) await _bindLegacyVersions(adapter, ownLegacy, owners[0], '');
  }
  // 残った「場所だけで結び付いた版」は持ち主を確かめられない（別のファイルの版かもしれない）。一覧には出すが印を付け、
  // 復元は利用者が中身を確かめて進めた時だけにする。開いただけでは識別番号を刻まない。
  const unverified = new Set(legacyPathReused || !subject ? [] : ownLegacy.map(({ payload }) => payload.version_name));
  const versions = [];
  for (const { payload } of matching) {
    const entryInfo = _fileVersionInfoFromName(payload.version_name);
    versions.push({
      name: payload.version_name,
      auto: !!payload.auto,
      label: payload.label || entryInfo.label,
      created: payload.created_at || entryInfo.created || '',
      modified: payload.created_at || '',
      file_kind: String(payload.file_kind || _historyFileKind(normalized, payload.content || '')),
      size: payload.content_base64 != null ? Number(payload.byte_length || 0) : new TextEncoder().encode(payload.content || '').length,
      // 標準の形式（ZIP）を以前の方法で文字として積んだ版は中身が壊れていて復元できない。一覧の行で分かるようにする。
      ...(payload.content_base64 == null && window.MeldexDocumentPackage?.formatForPath?.(normalized) ? { unrestorable: true } : {}),
      _modifiedMs: Date.parse(payload.created_at || '') || 0,
      ...Object.fromEntries(Object.entries(payload).filter(([key]) =>
        key === 'event_id' || key === 'snapshot_reason' || key === 'restore_point_kind'
        || key === 'content_hash' || key === 'stable_document_id' || key === 'schedule_id'
        || key === 'schedule_bucket_id' || key === 'transaction_id' || key === 'created_by'
        || key.startsWith('content_last_editor_')
        || key.startsWith('snapshot_created_by_') || key.startsWith('next_editor_'))),
    });
  }
  versions.sort((a, b) => (b._modifiedMs || 0) - (a._modifiedMs || 0));
  return versions.map(({ _modifiedMs, ...row }) => (unverified.has(row.name) ? { ...row, owner_unverified: true } : row));
}

async function _buildCloudVersionTimeline(provider, url) {
  const path = _normalizeFolderPath(url.searchParams.get('target_path') || url.searchParams.get('path') || '');
  if (!path) return { ok: true, total: 0, entries: [] };
  const kinds = new Set(String(url.searchParams.get('kinds') || 'named,auto,edit').split(',').filter(Boolean));
  const entries = [];
  let cloudTarget = await _resolveCloudVersionTarget(provider, path, 'file');
  let effectivePath = cloudTarget.effectivePath;
  let target = await _resolveEntryHandle(provider, effectivePath);
  if (!target) {
    const folderAlias = await _resolveCloudVersionTarget(provider, path, 'directory');
    if (folderAlias.effectivePath !== effectivePath) {
      cloudTarget = folderAlias;
      effectivePath = folderAlias.effectivePath;
      target = await _resolveEntryHandle(provider, effectivePath);
    }
  }
  const folderTarget = target?.kind === 'directory';
  const includeFileVersions = !folderTarget && url.searchParams.get('include_file_versions') === '1';
  const targetProviderId = folderTarget ? '' : String(cloudTarget.providerId || await _fileVersionSubject(provider, effectivePath) || '');
  let targetStableDocId = '';
  let currentFileText;
  let fullFileVersions, managementRecords, reconciledRecords;
  if (target?.kind === 'file') {
    try {
      currentFileText = await provider.readText(effectivePath);
      targetStableDocId = _extractFileVersionStableDocId(effectivePath, currentFileText);
      const reconciled = await _reconcileCloudEditIntents(provider, effectivePath, currentFileText, {
        ...(includeFileVersions ? { includeAllRecords: true } : {}),
        ...(targetProviderId ? { targetProviderId } : {}),
        ...(targetStableDocId ? { stableDocumentId: targetStableDocId } : {}),
      });
      if (includeFileVersions) reconciledRecords = reconciled?.records || undefined;
    } catch (error) {
      console.warn('編集履歴の同期待ち確認に失敗しました:', error);
    }
  }
  if (kinds.has('named') || kinds.has('auto') || includeFileVersions) {
    const versions = folderTarget ? await _listFolderVersions(provider, path) : await _listFileVersions(provider, effectivePath, {
      ...(includeFileVersions ? { records: reconciledRecords,
        onManagementRecords: kinds.has('edit') ? records => { managementRecords = records; } : undefined } : {}),
      ...(targetStableDocId ? { stableDocumentId: targetStableDocId } : {}),
      ...(typeof currentFileText === 'string' ? { currentContent: currentFileText } : {}),
    });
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
        ...(row.owner_unverified ? { owner_unverified: true } : {}),
      });
    }
  }
  if (kinds.has('edit')) {
    // Both panels use this one post-reconciliation snapshot. Integrity checks
    // remain in _listSharedEditRecords; no records survive into another request.
    for (const record of await _listSharedEditRecords(provider, effectivePath, folderTarget, {
      ...(managementRecords ? { records: managementRecords } : {}),
      ...(targetProviderId ? { targetProviderId } : {}),
      ...(targetStableDocId ? { stableDocumentId: targetStableDocId } : {}),
    })) {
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
  void migrateLegacy;
  const normalized = _normalizeFolderPath(path);
  const name = _safeVersionName(version);
  const target = await _resolveCloudVersionTarget(provider, normalized);
  const effectivePath = target.effectivePath;
  const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, storageKind, effectivePath);
  const subject = target.providerId || await _fileVersionSubject(provider, effectivePath);
  await _awaitPendingEditFinalizations();
  const records = await adapter.listDocuments(storageKind);
  const stableDocId = await _readTargetStableDocIdIfNeeded(provider, effectivePath, records);
  const pendingPaths = await _pendingMoveVersionPaths(provider, effectivePath, subject);
  const named = records.filter(row => row?.payload?.version_name === name);
  const movedPaths = await _movedLegacyVersionPaths(provider, effectivePath, subject, named);
  const matching = named.filter(row => {
    const payload = row?.payload || {};
    return (_matchesFileVersionSubject(payload, effectivePath, subject, stableDocId)
        || _matchesPendingMoveVersion(payload, pendingPaths) || _matchesPendingMoveVersion(payload, movedPaths))
      && (includeDeleted || !payload.deleted_at);
  });
  const record = matching.find(row => row.payload.target_provider_id)
    || matching.find(row => row.payload.stable_document_id)
    || matching.find(row => row.payload.original_relative_path === effectivePath)
    || matching[0]
    || null;
  // 場所だけで結び付いた古い版は、その場所を別のファイルが使い直していたら、このファイルの版として渡さない。
  if (record && _isPathOnlyVersion(record.payload) && !_matchesPendingMoveVersion(record.payload, pendingPaths)
      && !_matchesPendingMoveVersion(record.payload, movedPaths)
      && await _legacyVersionPathIsReused(provider, effectivePath, subject)) {
    return { adapter, storageKind, record: null, name, target };
  }
  const ownerUnverified = !!(record && subject && _isPathOnlyVersion(record.payload)
    && !_matchesPendingMoveVersion(record.payload, pendingPaths) && !_matchesPendingMoveVersion(record.payload, movedPaths));
  return { adapter, storageKind, record, name, target, ownerUnverified, subject };
}

async function _readFileVersion(provider, path, version, { forRestore = false } = {}) {
  const { record, name, target, adapter, ownerUnverified, subject } = await _findFileVersionRecord(provider, path, version, false);
  if (!record || record.payload?.deleted_at) throw new Error('バージョンが見つかりません');
  const effectivePath = target?.effectivePath || _normalizeFolderPath(path);
  const current = await _readConflictSnapshot(provider, effectivePath);
  const expectedProviderId = record.payload.target_provider_id || target?.providerId;
  if (expectedProviderId && expectedProviderId !== current.providerId) {
    throw Object.assign(new Error('バージョンの対象ファイルが変更されました'), { status: 409 });
  }
  const currentAnnotations = record.payload?.annotation_snapshot == null ? null : await _captureVersionAnnotations(provider, effectivePath);
  return { content: String(record.payload?.content || ''), name,
    ...(record.payload?.content_base64 != null ? { binary: true, content_base64: record.payload.content_base64,
      size: record.payload.byte_length, sha256: await _conflictSnapshotSha256(Uint8Array.from(atob(record.payload.content_base64), c=>c.charCodeAt(0))), current_sha256: current.sha256 } : {}),
    annotation_snapshot: _rebindVersionAnnotations(record.payload?.annotation_snapshot, effectivePath), current_annotation_snapshot: currentAnnotations,
    annotation_revision: currentAnnotations ? _contentHistoryHash(JSON.stringify(currentAnnotations)) : '',
    etag: current.revision,
    ...(ownerUnverified ? { owner_unverified: true } : {}),
    ...(forRestore ? { currentBytes: current.bytes, currentProviderId: expectedProviderId || '',
      bindOwner: ownerUnverified ? () => _bindLegacyVersions(adapter, [record], subject, '') : null } : {}),
    transport_revision: { transport: 'provider-revision', token: current.revision } };
}

async function _restoreFileVersion(provider, path, version, options = {}) {
  const requestedPath = _normalizeFolderPath(path);
  const target = await _resolveCloudVersionTarget(provider, requestedPath, 'file');
  const normalized = target.effectivePath;
  if (_isProductionFolderNotePath(normalized)) {
    throw new Error('制作管理の列定義ファイルは汎用バージョン履歴から復元できません');
  }
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw new Error(`ファイルが見つかりません: ${normalized}`);
  const data = await _readFileVersion(provider, requestedPath, version, { forRestore: true });
  const transport = options.transport_revision;
  if (transport && transport.transport !== 'provider-revision') {
    throw Object.assign(new Error('復元のrevision transportが一致しません'), { status: 409 });
  }
  if (options.if_match_etag && transport?.token && options.if_match_etag !== transport.token) {
    throw Object.assign(new Error('復元のrevision指定が一致しません'), { status: 400 });
  }
  const expected = String(options.if_match_etag || options.transport_revision?.token || '').trim();
  if (!expected || expected !== data.etag) throw Object.assign(new Error('復元対象が更新されました。再確認してください'), { status: 409 });
  // 場所だけで結び付いた古い版は、別のファイルの版かもしれない。利用者が中身を確かめて進めた時だけ復元する。
  if (data.owner_unverified && options.confirm_unverified_owner !== true) {
    throw Object.assign(new Error('この版は持ち主を確認できていません（別のファイルの版の可能性があります）。現在のファイルは変更していません'),
      { status: 409, code: 'version_owner_unverified', detail: { code: 'version_owner_unverified' } });
  }
  _rejectProductionLegacyEntryContent(normalized, data.content || '');
  // 以前の保存で文字として積まれた標準の形式の版は中身が壊れている。書き戻すとファイルが開けなくなるので復元しない。
  if (!data.binary && window.MeldexDocumentPackage?.formatForPath?.(normalized)) {
    throw Object.assign(new Error('この版は以前の保存方法で内容が壊れているため復元できません。現在のファイルは変更していません'), { status: 409 });
  }
  let restoredContent = data.content || '';
  if (!data.binary) {
    const identity = window.MeldexDocumentIdentity;
    const currentText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data.currentBytes);
    const format = identity?.formatForPath?.(normalized, currentText);
    const existingId = format && identity.readDocumentId(currentText, format);
    if (existingId && identity.formatForPath(normalized, restoredContent) === format) {
      restoredContent = identity.ensureDocumentIdForOverwrite(restoredContent, format, existingId).text;
    }
  }
  await _saveFileVersion(provider, normalized, { auto: true, label: 'pre_restore', max_auto: 30,
    ...(data.currentProviderId ? { expectedRevision: expected, expectedProviderId: data.currentProviderId } : {}) });
  const rollbackAnnotations = await _restoreVersionAnnotations(provider, normalized, data.annotation_snapshot, options.annotation_revision);
  let saved;
  try { saved = await provider.uploadBytesConditional(normalized, data.binary
    ? Uint8Array.from(atob(data.content_base64),c=>c.charCodeAt(0)) : new TextEncoder().encode(restoredContent), expected); }
  catch(error) { await rollbackAnnotations(); throw error; }
  // 利用者が確かめて復元した版は、このファイルの版として識別番号を刻む（以後は確認なしで扱える）
  if (data.bindOwner) await data.bindOwner();
  const token = String(saved?.rev || saved?.revision || '');
  return { ok: true, etag: token, transport_revision: { transport: 'provider-revision', token } };
}

async function _captureVersionAnnotations(provider, path) {
  const normalized = _normalizeFolderPath(path);
  const rows = (await _listAnnotationRecords(provider, { targetPath: normalized, includePdfPages: true, allMatches: true }))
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

// ---- 場所だけで結び付いた古い版の持ち主（versions.js の1000行上限のためここに置く。同じ関数スコープ）----
// 識別番号を持たない古い版は、その場所にあったファイルのもの。旧パス対応表が「この場所から別のファイルが
// 移動していった」と示す時は、今その場所にあるファイルの版として扱わない（一覧・読み取り・復元・削除で同じ）。
async function _legacyVersionPathIsReused(provider, path, providerId) {
  return !!providerId && !!await window.MeldexCloudPathAlias?.hasDifferentIdentity?.(provider, path, providerId);
}

function _isPathOnlyVersion(payload) {
  return payload?.object_type === 'text-file' && !payload.target_provider_id && !payload.stable_document_id;
}

const LEGACY_VERSION_OWNER_LOOKUPS = 24;
const LEGACY_VERSION_OWNER_TTL_MS = 60000;
const _legacyVersionOwners = new WeakMap();

// 旧パス対応表が記録している「その場所から移動していったファイル」の識別番号。通信は版の一覧に古い版が
// 残っている場所の分だけで、移動の時には何も読まない。結果は保存先ごとに、対応表が変わるまで（長くて1分）覚える。
async function _legacyVersionFormerOwners(provider, path, budget) {
  const alias = window.MeldexCloudPathAlias;
  if (typeof alias?.formerIdentities !== 'function') return null;
  let known = _legacyVersionOwners.get(provider);
  const stamp = String(alias.formerGeneration?.() ?? 0);
  if (!known || known.stamp !== stamp) {
    known = { stamp, paths: new Map() };
    _legacyVersionOwners.set(provider, known);
  }
  const cached = known.paths.get(path);
  if (cached && Date.now() - cached.at < LEGACY_VERSION_OWNER_TTL_MS) return cached.ids;
  if (budget.left <= 0) return null;
  budget.left -= 1;
  let ids;
  try { ids = [...new Set(await alias.formerIdentities(provider, path))]; }
  catch (_) { return null; }
  known.paths.set(path, { ids, at: Date.now() });
  return ids;
}

// 移動の時に版の付け替えをしないので、識別番号を持たない古い版は元の場所の名前のまま残る。
// 対応表が「その場所から移動していったのはこのファイルだけ」と示す場所を返す（曖昧な場所は返さない）。
async function _movedLegacyVersionPaths(provider, path, providerId, records) {
  const accepted = new Set();
  if (!providerId) return accepted;
  const budget = { left: LEGACY_VERSION_OWNER_LOOKUPS };
  const seen = new Set([path]);
  for (const row of records || []) {
    const payload = row?.payload;
    if (!_isPathOnlyVersion(payload)) continue;
    const oldPath = _normalizeFolderPath(payload.original_relative_path || '');
    if (!oldPath || seen.has(oldPath)) continue;
    seen.add(oldPath);
    const owners = await _legacyVersionFormerOwners(provider, oldPath, budget);
    if (owners?.length === 1 && owners[0] === providerId) accepted.add(oldPath);
  }
  return accepted;
}

// 持ち主が分かった古い版へ識別番号を刻む（以後は場所に関係なくそのファイルの版として引ける）。
// 失敗しても一覧は変えない（読み取り専用の共有では書けない。次に開いた時にまた引き当てる）。
async function _bindLegacyVersions(adapter, rows, providerId, path) {
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  for (const row of rows) {
    try {
      const saved = await adapter.save(kind, row.documentId,
        { ...row.payload, target_provider_id: providerId, ...(path ? { original_relative_path: path } : {}) },
        { expectedRevision: row.revision });
      row.payload = { ...row.payload, target_provider_id: providerId, ...(path ? { original_relative_path: path } : {}) };
      if (saved?.revision) row.revision = saved.revision;
    } catch (_) { return; }
  }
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
  const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(path), 'file');
  const normalized = target.effectivePath;
  const safeToken = _safeVersionName(token);
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  await _awaitPendingEditFinalizations();
  const records = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
  const subject = target.providerId || await _fileVersionSubject(provider, normalized);
  const stableDocId = typeof _readTargetStableDocIdIfNeeded === 'function'
    ? await _readTargetStableDocIdIfNeeded(provider, normalized, records)
    : '';
  const matching = records.filter(row => _matchesFileVersionSubject(row.payload, normalized, subject, stableDocId)
    && row.payload.deleted_at && row.payload.deleted_token === safeToken);
  const record = matching.find(row => row.payload.target_provider_id)
    || matching.find(row => row.payload.stable_document_id)
    || matching[0];
  if (!record || (_isPathOnlyVersion(record.payload) && await _legacyVersionPathIsReused(provider, normalized, subject))) {
    throw new Error('削除済みバージョンが見つかりません');
  }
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
    return _versionBytesBase64(new Uint8Array(await source.arrayBuffer()));
  }

  function _versionBytesBase64(bytes) {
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
    const folderIdentity = await _resolveCloudVersionTarget(provider, normalized, 'directory');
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
      ...(folderIdentity.providerId ? { target_provider_id: folderIdentity.providerId } : {}),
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

async function _listFolderVersions(provider, folderPath) {
    const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory');
    const normalized = target.effectivePath;
    const subject = target.providerId;
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const entries = await adapter.listDocuments(storageKind);
    const versions = [];
    let reused;
    for (const entry of entries) {
      const meta = entry?.payload || {};
      if (meta.object_type !== 'folder' || meta.deleted_at) continue;
      if (meta.target_provider_id ? meta.target_provider_id !== subject : meta.original_relative_path !== normalized) continue;
      // 識別番号を持たない古い版は場所だけで結び付いている（ファイルの版と同じ扱い: 使い直した場所には出さず、残りは印を付ける）
      if (!meta.target_provider_id && (reused ??= await _legacyVersionPathIsReused(provider, normalized, subject))) continue;
      const files = Array.isArray(meta.files) ? meta.files : [];
      versions.push({
        name: meta.version_name,
        created: meta.created_at || _versionCreatedFromName(meta.version_name) || '',
        label: meta.label || '',
        auto: !!meta.auto,
        file_count: files.length,
        total_size: files.reduce((sum, file) => sum + Number(file?.size || 0), 0),
        ...(!meta.target_provider_id && subject ? { owner_unverified: true } : {}),
        ...Object.fromEntries(Object.entries(meta).filter(([key]) =>
          key === 'event_id' || key === 'snapshot_reason' || key.startsWith('content_last_editor_')
          || key.startsWith('snapshot_created_by_') || key.startsWith('next_editor_'))),
      });
    }
    versions.sort((a, b) => String(b.name).localeCompare(String(a.name)));
    return versions;
  }

  async function _findFolderVersionRecord(provider, folderPath, version, includeDeleted, migrateLegacy) {
    void migrateLegacy;
    const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory');
    const normalized = target.effectivePath;
    const subject = target.providerId;
    const safeVersion = _safeVersionName(version);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const records = await adapter.listDocuments(storageKind);
    const record = records.find(row => {
      const payload = row?.payload || {};
      return payload.object_type === 'folder'
        && (payload.target_provider_id ? payload.target_provider_id === subject : payload.original_relative_path === normalized)
        && payload.version_name === safeVersion
        && (includeDeleted || !payload.deleted_at);
    }) || null;
    const pathOnly = !!record && !record.payload.target_provider_id;
    if (pathOnly && await _legacyVersionPathIsReused(provider, normalized, subject)) return { adapter, storageKind, record: null };
    return { adapter, storageKind, record, effectivePath: normalized, subject, ownerUnverified: pathOnly && !!subject };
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
    const found = await _findFolderVersionRecord(provider, folderPath, version, false);
    const { record } = found;
    if (!record) throw new Error('フォルダバージョンが見つかりません');
    // 復元先は「今そのフォルダがある場所」。保存した時の場所（移動・改名の前）を基準にすると、確認の時と復元の時で照合が食い違う。
    const effectivePath = found.effectivePath || _normalizeFolderPath(folderPath);
    const payload={...record.payload,annotation_snapshot:_rebindVersionAnnotations(record.payload.annotation_snapshot,effectivePath),
      ...(found.ownerUnverified ? { owner_unverified: true } : {})};
    if (!includeRevision) return payload;
    const baseline = await _folderRestoreBaseline(provider, effectivePath, record.payload.files || []);
    if (!found.ownerUnverified) return { ...payload, restore_revision: baseline.token };
    // 持ち主未確認の版は、復元の確認に「今の内容との違い」を添える（ここで既に読んだ現在の内容で判定。追加の通信なし）
    const stored = new Map((record.payload.files || []).map(file => [file.rel_path, file.content_base64]));
    const restore_preview = baseline.plans.map(plan => {
      if (plan.bytes === null) return { rel_path: plan.relPath, state: 'missing' };
      let binary = '';
      for (let i = 0; i < plan.bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, plan.bytes.subarray(i, i + 0x8000));
      return { rel_path: plan.relPath, state: btoa(binary) === stored.get(plan.relPath) ? 'same' : 'different' };
    });
    return { ...payload, restore_revision: baseline.token, restore_preview };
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
    const normalized = (await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory')).effectivePath;
    const folder = await _resolveEntryHandle(provider, normalized);
    if (!folder || folder.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${normalized}`);
    const safeVersion = _safeVersionName(version);
    const meta = await _readFolderVersion(provider, normalized, safeVersion);
    if (meta.owner_unverified && options.confirm_unverified_owner !== true) {
      throw Object.assign(new Error('この版は持ち主を確認できていません（別のフォルダの版の可能性があります）。現在のフォルダは変更していません'),
        { status: 409, code: 'version_owner_unverified' });
    }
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
    if (meta.owner_unverified) {
      // 利用者が確かめて復元した版だけ、このフォルダのものとして識別番号を刻む（失敗しても復元は済んでいる）
      try {
        const found = await _findFolderVersionRecord(provider, normalized, safeVersion, false);
        if (found.record && found.subject && !found.record.payload.target_provider_id) {
          await found.adapter.save(found.storageKind, found.record.documentId,
            { ...found.record.payload, target_provider_id: found.subject, original_relative_path: normalized },
            { expectedRevision: found.record.revision });
        }
      } catch (_) {}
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
    const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory');
    const normalized = target.effectivePath;
    const safeToken = _safeVersionName(token);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const records = await adapter.listDocuments(storageKind);
    const record = records.find(row => {
      const payload = row?.payload || {};
      return payload.object_type === 'folder'
        && (payload.target_provider_id ? payload.target_provider_id === target.providerId : payload.original_relative_path === normalized)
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
    readForRestore: (provider, path, version) => _readFolderVersion(provider, path, version, true),
    find: (provider, path, version) => _findFolderVersionRecord(provider, path, version, false),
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
    let entriesByFolder = null;
    const generation = provider._folderSnapshotGeneration;
    const assertCurrent = () => {
      if (generation !== provider._folderSnapshotGeneration) {
        throw Object.assign(new Error('競合コピーの確認中にDropboxの保存先が変更されました'), { status: 409 });
      }
    };

    if (typeof provider._rpc === 'function' && typeof provider._dropboxLocation === 'function'
        && typeof provider._relativeFromDropboxPath === 'function') {
      const location = provider._dropboxLocation('');
      const basePath = String(location?.path || '').replace(/\/+$/, '');
      const baseLower = basePath.toLowerCase();
      const queries = ['conflicted copy', '競合コピー'];
      const seenPaths = new Set();
      const matchedEntries = [];
      let searchTruncated = false;
      for (const query of queries) {
        let payload = await provider._rpc('files/search_v2', {
          query,
          options: {
            path: basePath || '',
            max_results: Math.min(1000, Math.max(100, maxItems * 4)),
            file_status: 'active',
            filename_only: true,
          },
        }, { ...location, skipMissingGuard: true });
        assertCurrent();
        let pageCount = 0;
        while (payload) {
          for (const match of Array.isArray(payload?.matches) ? payload.matches : []) {
            const meta = match?.metadata?.metadata || match?.metadata;
            if (meta?.['.tag'] !== 'file') continue;
            const rawDisplay = String(meta.path_display || meta.path_lower || '');
            const lower = rawDisplay.toLowerCase();
            if (baseLower && lower !== baseLower && !lower.startsWith(baseLower + '/')) {
              throw Object.assign(new Error('競合コピー検索の対象範囲を確認できません'), { status: 503 });
            }
            const relPath = _normalizeFolderPath(provider._relativeFromDropboxPath(rawDisplay, ''));
            if (!relPath) continue;
            const parts = relPath.split('/');
            if (parts.some(part => !part || part.startsWith('.') || part === '_meldex' || part === '_trash' || part === 'node_modules')) {
              continue;
            }
            const name = _basename(relPath);
            if (!_isDropboxConflictName(name)) continue;
            const dedupeKey = relPath.toLowerCase();
            if (seenPaths.has(dedupeKey)) continue;
            seenPaths.add(dedupeKey);
            matchedEntries.push({
              path: relPath,
              name,
              size: Number(meta.size || 0),
              modified: String(meta.server_modified || meta.client_modified || ''),
            });
          }
          if (!payload.has_more || !payload.cursor || pageCount >= 10 || matchedEntries.length >= maxFiles) {
            if (payload.has_more) searchTruncated = true;
            break;
          }
          pageCount += 1;
          payload = await provider._rpc('files/search/continue_v2', {
            cursor: payload.cursor,
          }, { ...location, skipMissingGuard: true });
          assertCurrent();
        }
      }
      matchedEntries.sort((a, b) => a.path.localeCompare(b.path, 'ja', { sensitivity: 'base' }));
      for (const entry of matchedEntries) {
        scannedFiles += 1;
        try {
          const snapshot = await _readConflictSnapshot(provider, entry.path);
          assertCurrent();
          if (_resolvedConflictTombstone(snapshot.bytes)) continue;
        } catch {}
        assertCurrent();
        total += 1;
        if (items.length >= maxItems) continue;
        items.push({
          path: entry.path,
          name: entry.name,
          folder: _dirname(entry.path),
          original_path: _originalPathForConflict(entry.path),
          size: entry.size,
          modified: entry.modified,
        });
      }
      return {
        items,
        total,
        truncated: total > items.length || searchTruncated,
        scannedFiles,
        scannedDirs: 1,
      };
    }

    if (typeof provider.walkEntriesFresh === 'function') {
      try {
        const rows = await provider.walkEntriesFresh('', { maxEntries: 20000, maxPathBytes: 4 * 1024 * 1024 });
        entriesByFolder = new Map();
        for (const row of rows) {
          const path = _normalizeFolderPath(row.path);
          if (!path) continue;
          const folder = _dirname(path);
          if (!entriesByFolder.has(folder)) entriesByFolder.set(folder, []);
          entriesByFolder.get(folder).push({ path, name: _basename(path), kind: row.kind, stats: row });
        }
      } catch (error) {
        // Very large vaults still get the bounded conflict scan.
        if (error?.code !== 'dropbox_walk_budget_exceeded') throw error;
      }
    }

    async function walk(relativePath) {
      if (scanTruncated) return;
      scannedDirs += 1;
      if (scannedDirs > maxDirs) {
        scanTruncated = true;
        return;
      }
      const entries = entriesByFolder
        ? (entriesByFolder.get(relativePath) || []).sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' }))
        : await _listDirectoryEntries(provider, relativePath);
      assertCurrent();
      for (const entry of entries) {
        const nextPath = entry.path || _joinPath(relativePath, entry.name);
        if (!entry.name || entry.name.startsWith('.')) continue;
        if ((entry.kind || entry.handle.kind) === 'directory') {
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
          assertCurrent();
          if (_resolvedConflictTombstone(snapshot.bytes)) continue;
        } catch {}
        assertCurrent();
        total += 1;
        if (items.length >= maxItems) continue;
        const stats = entry.stats || await _fileStats(entry.handle).catch(() => ({ size: 0, modified: '' }));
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

  handlers.push(async ({ method, body, url, pathname, signal, headers, onBrowsePreview, onBacklinkProgress }) => {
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
      // 標準の形式（ZIPのパッケージ）は文字として読むと意味のない文字になるため、内容の比較には出さない。
      const packageFormat = window.MeldexDocumentPackage?.formatForPath?.(conflictPath)
        || (originalEntry ? window.MeldexDocumentPackage?.formatForPath?.(originalPath) : null);
      const textLike = !packageFormat && _isTextLikePath(conflictPath) && (!originalEntry || _isTextLikePath(originalPath));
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
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, conflictPath, { action: 'conflict-resolve' });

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

      if (_productionReservedEntryProperties(originalPath).length) {
        _rejectProductionLegacyEntryContent(originalPath, new TextDecoder().decode(conflictSnapshot.bytes));
      }
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, originalPath, { action: 'conflict-resolve' });
      backups.conflict = await _backupConflictSide(
        provider,
        'applied-conflict',
        conflictPath,
        backupStamp,
        conflictSnapshot,
      );
      if (!backups.conflict) {
        throw Object.assign(new Error('競合コピーのバックアップを確認できません。詳細を再確認してください'), {
          status: 409, code: 'conflict_generation_changed',
        });
      }
      if (originalSnapshot) {
        backups.original = await _backupConflictSide(
          provider,
          'replaced-original',
          originalPath,
          backupStamp,
          originalSnapshot,
        );
      }
      // null は、同名の項目がない場合だけ通常名への作成を許す。
      const applied = await provider.uploadBytesConditional(originalPath, conflictSnapshot.bytes, originalSnapshot?.revision ?? null);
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
        if (!originalSnapshot) {
          // Dropboxにrev条件付き削除がないため、復元後に編集された可能性のある原本を保全する。
          throw Object.assign(new Error('通常名で復元しました。競合コピーの整理を完了できなかったため、詳細を再確認してください', { cause: error }), {
            status: error?.status || 500, code: 'conflict_restore_cleanup_failed', backups,
            recoveryPath: error?.recoveryPath,
          });
        }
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
  if (requestedPath && folderId && folderId !== _fnvFileId(requestedPath)) {
    throw new Error('folder_path と folder_id が同じフォルダを指していません');
  }
  const folderPath = requestedPath || (folderId ? _normalizeFolderPath(await _findPathByFileId(provider, folderId)) : '');
  if (!folderPath && folderId) throw new Error('folder_id に対応するフォルダが見つかりません');
  if (!folderPath) throw new Error('リンク先フォルダが見つかりません');
  const folderEntry = await _resolveEntryHandle(provider, folderPath);
  if (!folderEntry || folderEntry.kind !== 'directory') throw new Error('リンク先フォルダが見つかりません');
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

async function _dropboxFolderLinkId(provider, path) {
  if (typeof provider.resolveFileIdentity !== 'function' || typeof provider.statPathFresh !== 'function') return '';
  const id = (await provider.statPathFresh(path))?.meta?.id;
  return /^id:[A-Za-z0-9_-]+$/.test(String(id || '')) ? id : '';
}

async function _cloudFolderLinkLocation(provider, hint, providerId) {
  if (!providerId) return hint;
  try {
    const path = await provider.resolveFileIdentity(providerId, hint);
    const parsed = window.MeldexSourceFolderRegistry?.parseSourcePath?.(path);
    const relative = _normalizeFolderPath(parsed?.relativePath ?? path);
    if (relative.split('/').some(part => part.startsWith('.') || /^_(?:trash|versions|backup|meldex|meldex_pwa)$/i.test(part))) {
      return null;
    }
    return path;
  } catch {
    // A replaced old path is not a fallback for a resolved identity.
    return null;
  }
}

async function _cloudFolderLinksInFolder(provider, folderPath, folderId = '') {
  const links = await _folderLinksForProvider(provider);
  const key = folderPath ? _folderLinkPathKey(provider, folderPath) : '';
  const scoped = !!key && links.some(link => link.provider_folder_id);
  const currentFolderId = scoped ? await _dropboxFolderLinkId(provider, folderPath).catch(() => '') : '';
  const matching = links.filter(link => {
    if (folderId) return link.folder_id === folderId && (!scoped || !link.provider_folder_id
      || link.provider_folder_id === currentFolderId);
    if (link.provider_folder_id) return link.provider_folder_id === currentFolderId;
    return !!key && key === _folderLinkPathKey(provider, link.folder_path);
  });
  const result = [];
  for (let offset = 0; offset < matching.length; offset += 6) {
    result.push(...await Promise.all(matching.slice(offset, offset + 6).map(async link => {
      const path = await _cloudFolderLinkLocation(provider, link.path, link.provider_file_id);
      const linkFolderPath = folderPath || await _cloudFolderLinkLocation(provider, link.folder_path, link.provider_folder_id);
      return { ...link, path: path ?? link.path, folder_path: linkFolderPath ?? link.folder_path,
        resolved: path !== null && linkFolderPath !== null };
    })));
  }
  return result;
}

async function _validateFolderLinkBatch(provider, operation, body) {
  const { folderPath, folderId } = await _resolveCloudLinkFolder(provider, body);
  const providerFolderId = await _dropboxFolderLinkId(provider, folderPath);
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
      const providerFileId = filePath ? await _dropboxFolderLinkId(provider, filePath) : '';
      validated.push({ file_path: filePath, file_id: fileId,
        ...(providerFileId ? { provider_file_id: providerFileId } : {}) });
    } catch (error) {
      validationFailures.push({ file_path: filePath, file_id: fileId, folder_path: folderPath, folder_id: folderId, status: 'failed', error: error?.message || String(error) });
    }
  }
  return { folderPath, folderId, providerFolderId, validated, validationFailures };
}

function _applyFolderLinkBatch(currentLinks, operation, validated, folderPath, folderId, pathKey, providerFolderId = '') {
  const next = currentLinks.map(link => ({ ...link }));
  const results = validated.map(item => {
    const result = { ...item, folder_path: folderPath, folder_id: folderId };
    const index = next.findIndex(link => {
      if (!link.provider_folder_id && !link.provider_file_id) {
        return _cloudFolderLinkMatches(link, item.file_id, folderPath, folderId, item.file_path, pathKey);
      }
      const sameFolder = link.provider_folder_id ? link.provider_folder_id === providerFolderId
        : pathKey ? pathKey(link.folder_path) === pathKey(folderPath) : link.folder_id === folderId;
      if (!sameFolder) return false;
      if (operation === 'remove' && item.file_id === link.file_id) return true;
      if (link.provider_file_id && item.provider_file_id) return link.provider_file_id === item.provider_file_id;
      return !link.provider_file_id && item.file_id === link.file_id;
    });
    if (operation === 'add') {
      if (index >= 0) {
        const existing = next[index];
        if (!existing.folder_id) next[index] = { ...existing, folder_path: folderPath, folder_id: folderId };
        result.status = 'unchanged';
      } else {
        const collision = next.some(link => link.file_id === item.file_id && link.folder_id === folderId);
        if (collision) {
          result.status = 'failed';
          result.error = '同じパスの旧リンクが別の実体を指しています。旧リンクを解除してください';
        } else {
          next.push({ ...item, path: item.file_path, name: _displayLabelForPath(item.file_path, ''),
            folder_path: folderPath, folder_id: folderId, added_at: new Date().toISOString(),
            ...(providerFolderId ? { provider_folder_id: providerFolderId } : {}) });
          result.status = 'created';
        }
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
  const { folderPath, folderId, providerFolderId, validated, validationFailures } = await _validateFolderLinkBatch(provider, operation, body);
  const committed = await _updateFolderLinksStateForProvider(provider, (state) => {
    if (!Array.isArray(state?.links) || !Array.isArray(state?.requests)) {
      throw new Error('フォルダリンクの再試行履歴が破損しています');
    }
    const previous = requestId ? state.requests.find(record => record.request_id === requestId) : null;
    _assertFolderLinkRequestFingerprint(previous, operation, fingerprint, scopeId);
    if (previous) return { ...state, result: previous.result };
    const applied = _applyFolderLinkBatch(state.links, operation, validated, folderPath, folderId,
      typeof _folderLinkPathKey === 'function' ? path => _folderLinkPathKey(provider, path) : undefined, providerFolderId);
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
      const formHierarchy = _boolParam(url.searchParams.get('form_hierarchy'));
      const treePreview = _boolParam(url.searchParams.get('tree_preview'));
      const showHidden = _boolParam(url.searchParams.get('show_hidden'));
      const isDropbox = typeof provider?._dropboxLocation === 'function';
      const folders = [];
      const files = [];
      let preview = typeof onBrowsePreview === 'function' ? onBrowsePreview : null;
      const buildItem = (entry, basicOnly = false, optimisticPreview = false) => _buildBrowseItem(
        provider,
        entry.path || _joinPath(browsePath, entry.name),
        entry.handle,
        {
          allFiles,
          detail,
          signal,
          classifyDirectories: allFiles || detail,
          shallowDirectory: isDropbox,
          basicOnly,
          optimisticPreview,
          showHidden,
        },
      );
      const publishPreview = items => {
        if (!preview || signal?.aborted) return;
        const ready = items.filter(item => item && (!foldersOnly || _isBrowseContainerItem(item))
          && (!formHierarchy || !['form-app', 'database'].includes(item.type)));
        if (!ready.length) return;
        const publish = preview;
        preview = null;
        try { publish(ready.map(item => ({ ...item }))); }
        catch (error) { console.warn('フォルダの先行表示に失敗しました', error); }
      };
      const publishTreePreview = rows => publishPreview(rows.filter(({ name }) => name && !name.startsWith('.') && (showHidden || !name.startsWith('_')))
        .slice(0, 8).map(row => ({ name: row.name, path: row.path || _joinPath(browsePath, row.name),
          type: row.handle.kind === 'directory' ? 'folder' : 'file' })));
      let entries;
      try {
        entries = await _listDirectoryEntries(provider, browsePath, preview ? (page, isCurrent) => {
          if (treePreview) {
            if (isCurrent()) publishTreePreview(page);
            return;
          }
          void (async () => {
            const basic = [];
            for (const entry of page.slice(0, 24)) {
              const item = await buildItem(entry, true);
              if (item) basic.push(item);
              if (basic.length >= 6) break;
            }
            if (isCurrent()) publishPreview(basic);
            if (!preview || !isCurrent()) return;
            const verified = await Promise.all(page.slice(0, 6).map(entry => buildItem(entry)));
            if (isCurrent()) publishPreview(verified);
          })().catch(() => { /* The complete listing can still succeed. */ });
        } : undefined);
      } catch (error) {
        preview = null;
        throw error;
      }
      if (isDropbox && entries.length) {
        await internals._warmBrowseMetaCache?.(provider, browsePath, entries);
      }
      if (treePreview) {
        publishTreePreview(entries);
      } else if (isDropbox && preview && internals._hasUncachedBrowseDocs?.(entries, foldersOnly)) {
        const previewFolders = [];
        const previewFiles = [];
        for (const entry of entries) {
          if (foldersOnly && entry.handle?.kind !== 'directory') continue;
          const item = await buildItem(entry, false, true);
          if (!item) continue;
          if (_isBrowseContainerItem(item)) previewFolders.push(item);
          else if (!foldersOnly) previewFiles.push(item);
        }
        publishPreview(_sortBrowseItems(previewFolders, sort, order).concat(_sortBrowseItems(previewFiles, sort, order)));
      }
      // Keep six reads available, even when one item needs a slow child listing.
      // The finishing order never changes the sorted result.
      const built = new Array(entries.length);
      let next = 0;
      let ready = 0;
      const enrich = async () => {
        while (next < entries.length) {
          signal?.throwIfAborted();
          const index = next++;
          const targetEntry = entries[index];
          if (isDropbox && foldersOnly && targetEntry?.handle?.kind !== 'directory') {
            built[index] = null;
            continue;
          }
          const item = await buildItem(targetEntry);
          signal?.throwIfAborted();
          built[index] = item;
          if (++ready === 6 && ready < entries.length) publishPreview(built.filter(Boolean));
        }
      };
      const [, links] = await Promise.all([
        Promise.all(Array.from({ length: Math.min(entries.length, 6) }, enrich)),
        _cloudFolderLinksInFolder(provider, browsePath),
      ]);
      preview = null;
      if (isDropbox) {
        if (!foldersOnly) await internals._learnFolderBrowseMetaFromEntries?.(provider, browsePath, entries);
        await internals._flushBrowseMetaWrites?.();
      }
      for (const item of built) {
        if (!item) continue;
        if (_isBrowseContainerItem(item)) folders.push(item);
        else if (!foldersOnly) files.push(item);
      }
      const items = _sortBrowseItems(folders, sort, order).concat(_sortBrowseItems(files, sort, order));
      const existing = new Set(items.map((item) => item.path));
      for (const linked of links) {
        signal?.throwIfAborted();
        if (!linked.resolved || existing.has(linked.path)) continue;
        const entry = await _resolveEntryHandle(provider, linked.path);
        if (!entry) continue;
        const item = await _buildBrowseItem(provider, linked.path, entry.handle, {
          allFiles,
          detail,
          signal,
          classifyDirectories: allFiles || detail,
          shallowDirectory: isDropbox,
          showHidden,
        });
        if (!item) continue;
        if (_isBrowseContainerItem(item)) {
          items.push({ ...item, linked: true, exists: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
          continue;
        }
        if (foldersOnly) continue;
        if (item) items.push({ ...item, linked: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
      }
      if (formHierarchy) {
        const nested = new Set();
        for (const item of items) {
          if (item.type !== 'form-app') continue;
          try {
            const doc = JSON.parse(await provider.readText(item.path));
            if (doc.meldex?.topic_attachment === true) continue;
            if (doc.fileType !== 'meldex-form' || doc.schema_version !== 1 || !doc.sheet?.path) continue;
            // M-026: シートの番号（sheet.cloud_id）を先に引く（覚えた番号だけ・通信0回）。無ければ sheet.path
            const sheetPath = _normalizeFolderPath(window.MeldexReferenceIds?.knownPathForId?.(provider, doc.sheet.cloud_id) || doc.sheet.path);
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
        // M-028: Dropboxでは一覧で分かった大きさ・更新日時を使う。以前は寸法も要らないのに
        // フォルダ内の全画像・動画の原寸を順にダウンロードしていた（ビューワーを開くたび）。
        const stats = entry.handle.listedStats || await _fileStats(entry.handle);
        items.push({ name: entry.name, path: itemPath, size: stats.size, modified: stats.modified });
      }
      return items;
    }

    if (pathname === '/file' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!filePath) throw new Error('path は必須です');
      if (!_isTextLikePath(filePath)) throw new Error('Binary file cannot be read as text');
      const metadataOnly = _boolParam(url.searchParams.get('metadata_only'));
      const expectedProviderId = String(url.searchParams.get('expected_provider_id') || '');
      const identityRead = !!expectedProviderId && !metadataOnly && typeof provider.readBytesSnapshot === 'function';
      const resolveFile = typeof _resolveFileEntryHandle === 'function' ? _resolveFileEntryHandle : _resolveEntryHandle;
      // A fresh identity-bound download is authoritative even when the prior
      // contents of its parent directory still show this path as missing.
      const entry = identityRead ? null : await resolveFile(provider, filePath);
      if (!identityRead && (!entry || entry.kind !== 'file')) {
        throw Object.assign(new Error(`ファイルが見つかりません: ${filePath}`), {
          status: 404, code: 'file_missing', meldexCode: 'file_missing',
        });
      }
      if (metadataOnly) {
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
        includeIdentity: true,
        skipMissingGuard: identityRead,
      });
      if (expectedProviderId && snapshot.providerId !== expectedProviderId) {
        throw Object.assign(new Error('読み込んだファイルの実体が変わりました'), {
          status: 409, code: 'cloud_file_identity_mismatch',
        });
      }
      const identityMeta = snapshot.providerId ? { id: snapshot.providerId } : null;
      _recordReferenceRead?.(provider, filePath, snapshot);
      const packageCodec = window.MeldexDocumentPackage;
      if (packageCodec?.formatForPath(filePath)) {
        const { content } = await packageCodec.decode(filePath, snapshot.bytes, { includeAttachments: false });
        return {
          path: filePath,
          content,
          display_title: window.GBPathUtils?.displayTitle?.read(content, filePath) || '',
          ...await _fileIdentityAndRevision(provider, filePath, entry, snapshot.etag, identityMeta, content),
        };
      }
      const rememberRevContent = (etagVal, rawTextVal) => {
        if (typeof _rememberCloudFileRevContent === 'function') _rememberCloudFileRevContent(provider, filePath, etagVal, rawTextVal);
      };
      if (_boolParam(url.searchParams.get('raw_text'))) {
        const content = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(snapshot.bytes);
        rememberRevContent(snapshot.etag, new TextDecoder('utf-8', { ignoreBOM: /\.md$/i.test(filePath) }).decode(snapshot.bytes));
        return {path:filePath,content,...await _fileIdentityAndRevision(provider,filePath,entry,snapshot.etag,identityMeta,content)};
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
        if (encoding !== 'cp932') rememberRevContent(etag, new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes));
        return {
          path: filePath,
          content,
          ...await _fileIdentityAndRevision(provider, filePath, entry, etag, identityMeta, content),
          encoding,
          bom,
          delimiter: dialect.delimiter || ',',
          newline: dialect.newline || '\n',
        };
      }
      const etag = snapshot.etag;
      const isNote = /\.md$/i.test(filePath);
      const raw = new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes);
      rememberRevContent(etag, raw);
      const content = isNote ? raw.replace(/\r\n?/g, '\n') : raw;
      return {
        path: filePath,
        content,
        display_title: window.GBPathUtils?.displayTitle?.read(content, filePath) || "",
        ...await _fileIdentityAndRevision(provider, filePath, entry, etag, identityMeta, content),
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
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(filePath, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため変更できません: ${filePath}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const knownDropboxLock = typeof window.getItemDropboxLockInfo === 'function'
        ? window.getItemDropboxLockInfo(filePath, provider) : null;
      if (knownDropboxLock?.dropbox_locked) {
        const holder = knownDropboxLock.dropbox_lockholder ? `（ロック中: ${knownDropboxLock.dropbox_lockholder}）` : '';
        throw Object.assign(new Error(`Dropbox上で他のユーザーがファイルをロックしているため変更できません${holder}: ${filePath}`), {
          status: 423, httpStatus: 423, code: 'dropbox_file_locked', meldexCode: 'dropbox_file_locked',
          lockholder: knownDropboxLock.dropbox_lockholder,
        });
      }
      const packageCodec = window.MeldexDocumentPackage;
      const packageKind = packageCodec?.formatForPath(filePath)?.[0];
      if (packageKind && (body?.binary || typeof body?.content !== 'string')) {
        throw Object.assign(new Error('Meldex文書の本文を指定してください'), { status: 422 });
      }
      if (packageKind) {
        if (typeof window.MeldexFileLockStore?.requireUnlocked !== 'function') {
          throw Object.assign(new Error('編集ロックを確認できません'), { status: 503 });
        }
        await window.MeldexFileLockStore.requireUnlocked(provider, filePath, { action: 'document-package-save' });
      }
      const rawInputContent = String(body?.content ?? '');
      let content = rawInputContent;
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
      const isNote = packageKind === 'note' || /\.md$/i.test(filePath);
      const canonical = value => isNote ? String(value).replace(/\r\n?/g, '\n') : String(value).replace(/\r\n/g, '\n');
      const rememberSavedRevContent = (etagVal, savedText) => {
        if (typeof _rememberCloudFileRevContent === 'function') _rememberCloudFileRevContent(provider, filePath, etagVal, savedText);
      };
      if (!packageKind && typeof _tryFastRevCloudFileSave === 'function') {
        const fastSaved = await _tryFastRevCloudFileSave({
          provider, filePath, rawInputContent, body, url, expectedEtag, createOnly, forceOverwrite, isNote, canonical,
        });
        if (fastSaved) return fastSaved;
      }
      const resolveFile = typeof _resolveFileEntryHandle === 'function' ? _resolveFileEntryHandle : _resolveEntryHandle;
      const entry = await resolveFile(provider, filePath);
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
      if (packageKind && forceOverwrite && entry && commitEtag !== snapshot.etag) {
        _throwEtagConflict(filePath, commitEtag, snapshot.etag);
      }
      const currentPackage = packageKind && snapshot ? await packageCodec.decode(filePath, snapshot.bytes) : null;
      const currentContent = currentPackage?.content
        ?? (snapshot ? new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes) : '');
      if (snapshot?.etag) rememberSavedRevContent(snapshot.etag, currentContent);
      const currentViewContent = isNote ? currentContent.replace(/\r\n?/g, '\n') : currentContent;
      if (packageKind === 'map' || /\.mel-map$/i.test(filePath)) {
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
      await _assertNoBoardTypeDowngrade(provider, filePath, content, entry ? currentViewContent : '');
      if ((packageKind === 'board' && _extractFrontmatterType(content) !== 'board')
          || (packageKind === 'note' && _extractFrontmatterType(content) === 'board')) {
        throw Object.assign(new Error('文書形式と本文が一致しません'), { status: 422 });
      }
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
      if (entry && isNote && !packageKind) content = _preserveNoteTextFormat(content, currentContent);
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
        if (!packageKind && docIdentityFmt === 'note' && typeof body?.base_content === 'string') {
          const id = window.MeldexDocumentIdentity.readDocumentId(currentContent, 'note');
          const baseline = id ? window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(body.base_content, 'note', id).text : body.base_content;
          baselineMatches = canonical(baseline) === canonical(currentContent);
        }
        if (!baselineMatches) _throwEtagConflict(filePath, expectedEtag, snapshot.etag);
        commitEtag = snapshot.etag;
      }
      const saveBytes = packageKind
        ? await packageCodec.encode(filePath, content, currentPackage?.attachments)
        : new TextEncoder().encode(content);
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
          saveBytes,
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
      rememberSavedRevContent(etag, content);
      internals._recordSavedFileBrowseMeta?.(provider, filePath, content, writeMeta, etag);
      await internals._flushBrowseMetaWrites?.();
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
      // 調査用の記録（取り込み中だけ）。段階ごとの時間を処理パネルの詳しい結果へ載せる。
      const stages = window.MeldexIntakeTrace?.fileStages?.(String(body?.filename || body?.name || 'ファイル').split(/[\\/]/).pop());
      stages?.mark('受け付けと保存前の確認');
      const binaryUpload = typeof Blob !== 'undefined' && body?.binary instanceof Blob;
      const uploadBytes = binaryUpload
        ? new Uint8Array(await body.binary.arrayBuffer()) : _decodeUploadData(body?.data || '');
      const embeddedSources = new Set([
        'note-drop', 'note-paste', 'note-standalone-drop',
        'board-drop', 'board-background', 'board-image-link', 'callout-icon',
      ]);
      const requestedDir = _normalizeFolderPath(url.searchParams.get('path') || body?.dir || '');
      const targetDir = embeddedSources.has(String(body?.source || '')) ? 'Meldexファイル' : requestedDir;
      const rawName = String(body?.filename || body?.name || 'file').split(/[\\/]/).pop();
      const fileName = _validateItemName(rawName || 'file', 'filename');
      const isImage = /\.(?:apng|jpe?g|png|webp)$/i.test(fileName);
      // 取り込み（ドロップ・貼り付け）でも、シートの直下へトピック以外を作らない。書き込む前に断る。
      // ノートやボードへ埋め込む画像は共有の置き場（Meldexファイル）へ入るので対象外（確認の通信を足さない。本体と同じ）。
      if (!embeddedSources.has(String(body?.source || '')) && targetDir) await _rejectNonEntryIntoSheet(provider, targetDir, fileName, false);
      const reservations = uploadNameReservations.get(provider) || new Set();
      uploadNameReservations.set(provider, reservations);
      const createOnlyUpload = binaryUpload && typeof provider.uploadBytesConditional === 'function';
      const DropboxProvider = window.MeldexStorageAdapter?.DropboxStorageProvider;
      const strictDropboxCreate = createOnlyUpload && DropboxProvider && provider instanceof DropboxProvider;
      const nameCollision = error => strictDropboxCreate && error?.code === 'etag_conflict'
        && error?.cause?.httpStatus === 409 && error.cause.dropboxRoute === 'files/upload'
        && /^path\/conflict(?:\/|$)/i.test(String(error.cause.message || ''));
      let resumeUnrelated;
      const foregroundImage = Boolean(strictDropboxCreate && isImage);
      const priority = foregroundImage ? window.MeldexDropboxAuth?.API_PRIORITY?.SAVE : undefined;
      const finishUpload = foregroundImage ? imageAftercare.beginUpload?.(provider) : null;
      const reservedPaths = [];
      try {
        const lockScope = window.MeldexFileLockStore?.verifyUploadLockScope?.(provider, targetDir, priority);
        // Prepare the shared image folder alongside the lock check. Only the
        // metadata read may run early if the folder does not exist.
        let destinationReady = lockScope;
        if (targetDir === 'Meldexファイル') {
          const directory = foregroundImage
            ? provider.ensureDirectory(targetDir, { beforeCreate: lockScope, priority })
            : Promise.resolve(lockScope).then(() => _directoryHandle(provider, targetDir, true));
          destinationReady = Promise.all([lockScope, directory]);
        }
        // Wait for the name reservation even on preflight error so finally can release it.
        const [nameResult, pendingResult, destinationResult] = await Promise.allSettled([
          _uniqueUploadName(provider, targetDir, fileName, reservations, { createOnly: strictDropboxCreate, priority }),
          isImage ? imageAftercare.drainPrepared(provider, null, '', {
            waitMs: binaryUpload ? 0 : 3000, bytes: uploadBytes, priority,
            scheduleUnrelated: createOnlyUpload ? resume => { resumeUnrelated = resume; } : null,
          }) : {},
          destinationReady,
        ]);
        if (nameResult.status === 'rejected') throw nameResult.reason;
        let targetName = nameResult.value;
        reservedPaths.push(_joinPath(targetDir, targetName).toLowerCase());
        if (pendingResult.status === 'rejected') throw pendingResult.reason;
        if (destinationResult.status === 'rejected') throw destinationResult.reason;
        const drainedIdentity = pendingResult.value;
        stages?.mark('前の取り込みの後片付けと同名確認（並行）',
          `保留 ${drainedIdentity.scanned || 0}件・完了 ${drainedIdentity.completed || 0}件・失敗 ${drainedIdentity.blocked || 0}件`
          + (drainedIdentity.deferred ? '・残りは裏で続行' : ''));
        for (let attempt = 0; ; attempt += 1) {
          const targetPath = _joinPath(targetDir, targetName);
          try {
            await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'upload' });
            const write = () => {
              if (!createOnlyUpload) return _writeBytes(provider, targetPath, uploadBytes);
              if (!foregroundImage) return provider.uploadBytesConditional(targetPath, uploadBytes, null);
              return provider.uploadBytesConditional(targetPath, uploadBytes, null, { priority });
            };
            stages?.mark('保存先と名前の確認', targetName !== fileName ? `同名があるため ${targetName}` : '');
            if (_isProductionFolderNotePath(targetPath)) {
              throw new Error('制作管理の列定義ファイルは汎用アップロードから変更できません');
            }
            if (_productionReservedEntryProperties(targetPath).length && /\.md$/i.test(targetPath)) {
              _rejectProductionLegacyEntryContent(targetPath, new TextDecoder().decode(uploadBytes));
            }
            let identity = null;
            if (isImage) {
              const prepared = await imageAftercare.prepare(provider, targetPath, uploadBytes, {
                source: 'upload-file', filename: targetName, foreground: foregroundImage, priority,
              });
              stages?.mark('画像の記録の準備');
              let uploadMeta = null;
              if (prepared.publish_required) {
                try {
                  uploadMeta = await write();
                } catch (error) {
                  stages?.mark('ファイルの書き込み', `失敗: ${error?.status || ''} ${error?.message || error}`.trim());
                  const cancellation = imageAftercare.cancel(provider, prepared, error?.message);
                  if (nameCollision(error)) await cancellation;
                  else await cancellation.catch(console.warn);
                  throw error;
                }
              }
              stages?.mark('ファイルの書き込み', `${Math.round(uploadBytes.length / 1024)}KB`);
              identity = await imageAftercare.record(
                provider, targetPath, uploadBytes, {
                  source: 'upload-file', prepared, uploadMeta, createOnlyUpload, backgroundAfterMs: createOnlyUpload ? 0 : 300,
                },
              );
              stages?.mark('画像の記録', identity?.aftercare_pending ? `後片付けを保留: ${identity.pending_reason || ''}` : '');
            } else {
              await write();
              stages?.mark('ファイルの書き込み', `${Math.round(uploadBytes.length / 1024)}KB`);
            }
            stages?.done?.();
            return {
              ok: true, path: targetPath, name: targetName,
              aftercare_pending: !!identity?.aftercare_pending || drainedIdentity.blocked > 0 || !!drainedIdentity.deferred,
            };
          } catch (error) {
            if (attempt || !nameCollision(error)) throw error;
            // Keep the collided name reserved until the retry selects a different path.
            targetName = await _uniqueUploadName(provider, targetDir, fileName, reservations, { priority });
            reservedPaths.push(_joinPath(targetDir, targetName).toLowerCase());
          }
        }
      } finally {
        for (const path of reservedPaths) reservations.delete(path);
        finishUpload?.();
        resumeUnrelated?.();
      }
    }

    if (pathname === '/file-meta' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (typeof _readCloudFileMetaResponse === 'function') return _readCloudFileMetaResponse(provider, targetPath);
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
      if (entry.kind === 'directory') return { created: '', modified: '', kind: 'folder', read_only: false, file_lock_info: null, dropbox_locked: false, dropbox_lockholder: '' };
      const stats = entry.handle?.listedStats || await _fileStats(entry.handle);
      return { created: stats.modified, modified: stats.modified, size: stats.size, kind: 'file', read_only: false, file_lock_info: null, dropbox_locked: false, dropbox_lockholder: '' };
    }
    if (pathname === '/file-meta' && method === 'POST') return _updateCloudFileMetaResponse(await _requirePwaProvider('readwrite'), body);

    if (pathname === '/folder-links' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const folderPath = _normalizeFolderPath(url.searchParams.get('folder') || '');
      const folderId = String(url.searchParams.get('folder_id') || '').trim();
      const result = [];
      for (const link of await _cloudFolderLinksInFolder(provider, folderPath, folderId)) {
        result.push({
          file_id: link.file_id,
          path: link.path,
          name: _displayLabelForPath(link.path, ''),
          exists: link.resolved && !!(await _resolveEntryHandle(provider, link.path)),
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
      const links = await _folderLinksForProvider(provider);
      const providerFileId = filePath && links.some(link => link.provider_file_id)
        ? await _dropboxFolderLinkId(provider, filePath).catch(() => '') : '';
      for (const link of links) {
        if (link.provider_file_id ? link.provider_file_id !== providerFileId : link.file_id !== fileId) continue;
        const folder = await _cloudFolderLinkLocation(provider, link.folder_path, link.provider_folder_id);
        if (folder !== null) result.push({ folder, type: 'link', file_id: link.file_id, added_at: link.added_at || '' });
      }
      return result;
    }

    if (pathname === '/backlinks' && method === 'GET' && url.searchParams.get('target')) {
      const provider = await _requirePwaProvider('read');
      return _queryBacklinks(provider, url.searchParams.get('target') || '');
    }

    if (pathname === '/backlinks/query' && method === 'POST') {
      if (!Array.isArray(body?.targets)) throw Object.assign(new Error('参照先の一覧が必要です'), { status: 400 });
      const provider = await _requirePwaProvider('read');
      return _queryBacklinks(provider, '', body, onBacklinkProgress);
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
      const providerId = String(url.searchParams.get('provider_id') || url.searchParams.get('target_provider_id') || '').trim();
      const annId = String(url.searchParams.get('ann_id') || '').trim();
      const user = String(url.searchParams.get('user') || '').trim();
      const annType = String(url.searchParams.get('ann_type') || '').trim();
      const limitValue = Number(url.searchParams.get('limit') || 200);
      const limit = Number.isFinite(limitValue) ? Math.floor(limitValue) : 200;
      if (providerId && (!targetPath || targetId || annId)) {
        const error = new Error('provider_id検索には対象パスだけを指定してください');
        error.status = 400; error.code = 'annotation_provider_query_requires_target_path'; throw error;
      }
      if (providerId) {
        const verified = await _annotationTargetResolver().freshProviderIdentity(provider, targetPath);
        if (verified.id !== providerId) {
          const error = new Error('アノテート対象のprovider identityが現在のファイルと一致しません');
          error.status = 409; error.code = 'annotation_target_provider_mismatch'; throw error;
        }
      }
      let scopeDescriptor = null;
      if (providerId) {
        const targetScope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, targetPath);
        scopeDescriptor = await targetScope?.adapter?.describe?.();
        if (!scopeDescriptor?.boundary) {
          const error = new Error('アノテート対象の管理スコープを確認できません');
          error.status = 409; error.code = 'annotation_scope_unverified'; throw error;
        }
      }
      let rows = (await _listAnnotationRecords(provider, {
        annId, targetId, targetPath, providerId,
        includeLegacyPath: url.searchParams.get('include_legacy_path') === '1', scopeDescriptor,
        user, annType, limit, bulk: true,
      })).map(_annotationRow);
      if (annId) rows = rows.filter(row => String(row.id || '') === annId);
      else if (providerId) rows = rows.filter(row => {
        const stableMatch = String(row.target_provider_id || row.target_canonical?.provider_id || '') === providerId;
        const legacyMatch = url.searchParams.get('include_legacy_path') === '1'
          && !row.target_provider_id && !row.target_canonical?.provider_id
          && _normalizeFolderPath(row.target_path || '') === targetPath;
        if (!stableMatch && !legacyMatch) return false;
        const page = targetPath.match(/#page=([1-9]\d*)$/i);
        return !page || new RegExp(`#page=${page[1]}$`, 'i').test(_normalizeFolderPath(row.target_path || ''));
      });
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
      const saved = await _writeAnnotationRecord(provider, record, {
        verifyProviderIdentity: Object.prototype.hasOwnProperty.call(body || {}, 'provider_id')
          || Object.prototype.hasOwnProperty.call(body || {}, 'target_provider_id'),
      });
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
      const drainedIdentity = await imageAftercare.drainPrepared(provider, null, '', { waitMs: 3000 });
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
      let uploadMeta = null;
      if (prepared.publish_required) {
        try {
          uploadMeta = await _writeBytes(provider, targetPath, screenshotBytes);
        } catch (error) {
          await imageAftercare.cancel(provider, prepared, error?.message).catch(console.warn);
          throw error;
        }
      }
      const identity = await imageAftercare.record(
        provider, targetPath, screenshotBytes, { source: 'annotation-screenshot', prepared, uploadMeta, backgroundAfterMs: 1500 },
      );
      return {
        ok: true, path: targetPath,
        id: annRecord.id, annotation_id: annRecord.id,
        aftercare_pending: !!identity.aftercare_pending || drainedIdentity.blocked > 0 || !!drainedIdentity.deferred,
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
      await _writeAnnotationRecord(provider, record, {
        expectedModified: modified,
        verifyProviderIdentity: Object.prototype.hasOwnProperty.call(updateBody, 'provider_id')
          || Object.prototype.hasOwnProperty.call(updateBody, 'target_provider_id'),
      });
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
/* Dropbox Cloud fileops continuation: /outliner/add・/outliner/rename 以降のルート（part02.js の1000行上限のため 2026-12-01 に分割。同じ関数スコープ・処理の続き）。 */
/* 2026-12-22: 同じ上限のため、版の復元・削除・復元取り消しと、カレンダー・チャットの未対応応答のルートも part02.js の末尾からここへ移した（順序と内容は同じ）。 */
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
        // フォルダパネルは同じ場所をルート別名つきの表記で送る。表記ではなく保存先の実際の位置で
        // ホーム配下かを判定する（別表記というだけでホーム直下へ作り替えない）。
        const located = path => {
          try {
            if (typeof provider?._dropboxLocation !== 'function') return null;
            const location = provider._dropboxLocation(path);
            return [String(location.namespaceKind || 'home'), String(location.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()];
          } catch (_) { return null; }
        };
        const personalAt = located(personal), parentAt = located(parent);
        const underHome = personalAt && parentAt
          ? personalAt[0] === parentAt[0] && (parentAt[1] === personalAt[1] || parentAt[1].startsWith(personalAt[1] + '/'))
          : parent === personal || parent.startsWith(personal + '/');
        if (parent.split('/').some(part => part === '..' || part === '.') || !underHome) parent = personal;
      }
      await _rejectCreateIntoSheet(provider, parent);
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
        const codec = window.MeldexDocumentPackage;
        const bytes = codec?.formatForPath(path) ? await codec.encode(path, content) : new TextEncoder().encode(content);
        return provider.uploadBytesConditional(path, bytes, null);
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
        const extension = window.MeldexDocumentPackage ? '.mnot' : '.md';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'outliner-add-note' });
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
        const extension = window.MeldexDocumentPackage ? '.mscn' : '.mel-scenario';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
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
        const extension = window.MeldexDocumentPackage ? '.mfrm' : '.mel-form';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        const createdSheet = await window.MeldexDataAccess.requestJson('/outliner/add', {
          method: 'POST', headers, body: { type: 'database', parent, label: labelName + 'のシート' },
        });
        const sheetPath = createdSheet?.node?.path;
        if (!sheetPath) throw new Error('シートを作成できませんでした');
        const sheet = { path: sheetPath };
        // Retain the same stable sheet identity on first open and on reload.
        const sheetId = window.MeldexReferenceIds?.knownIdForPath?.(provider, sheetPath);
        if (sheetId) sheet.cloud_id = sheetId;
        let content = JSON.stringify({fileType:'meldex-form',schema_version:1,title:shown(labelName),sheet,layout:null,formConfig:{mode:'entry'}},null,2);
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
        const extension = window.MeldexDocumentPackage ? '.mmap' : '.mel-map';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        if (typeof internals._requireUnlockedPath !== 'function') throw new Error('編集ロックを確認できません');
        await internals._requireUnlockedPath(provider, parent, { action: 'outliner-add-parent' });
        await internals._requireUnlockedPath(provider, targetPath, { action: 'outliner-add-map' });
        const doc = window.MeldexMapDocument.create(shown(labelName));
        await createText(targetPath, titled(JSON.stringify(doc, null, 2), targetPath));
        return { ok: true, node: { type: 'map', label: shown(labelName), path: targetPath } };
      }
      if (type === 'board') {
        const extension = window.MeldexDocumentPackage ? '.mbrd' : '.mel-board';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'outliner-add-board' });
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
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(oldPath, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため変更できません: ${oldPath}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const renameDropboxLock = typeof window.getItemDropboxLockInfo === 'function'
        ? window.getItemDropboxLockInfo(oldPath, provider) : null;
      if (renameDropboxLock?.dropbox_locked) {
        const holder = renameDropboxLock.dropbox_lockholder ? `（ロック中: ${renameDropboxLock.dropbox_lockholder}）` : '';
        throw Object.assign(new Error(`Dropbox上で他のユーザーがファイルをロックしているため変更できません${holder}: ${oldPath}`), {
          status: 423, httpStatus: 423, code: 'dropbox_file_locked', meldexCode: 'dropbox_file_locked',
          lockholder: renameDropboxLock.dropbox_lockholder,
        });
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const codec = window.MeldexDocumentPackage;
      const packageFormat = codec?.formatForPath(oldPath);
      const readTitleBody = async bytes => packageFormat
        ? (await codec.decode(oldPath, bytes, { includeAttachments: false })).content
        : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      const source = await _resolveEntryHandle(provider, oldPath);
      if (!source) throw new Error(`見つかりません: ${oldPath}`);
      const scenarioRename = source.kind !== 'directory' && ['scenario', 'scriptnote', 'form-app'].includes(body?.type);
      let titleSnapshot = null;
      let cachedTitleSourceText = null;
      // タイトル＝ファイル名（デスクトップ版の /api/outliner/rename と同じ規則）。
      // 使えない文字は置き換えたファイル名にし、元の表記は表示タイトルに残す。
      let titleOnly = false;
      let newName = '';
      let displayName = '';
      let keepDisplayTitle = false;
      const resolveDirectoryMetaPath = async dirPath => {
        for (const candidate of ['_meldex_sheet.json', '_meldex_calendar.json', '_meldex_folder.json']) {
          const p = _joinPath(dirPath, candidate);
          if (await _pathExists(provider, p)) return p;
        }
        const defaultName = body?.type === 'calendar' ? '_meldex_calendar.json' : body?.type === 'database' ? '_meldex_sheet.json' : '_meldex_folder.json';
        return _joinPath(dirPath, defaultName);
      };
      let existingDirMetaPath = '';
      if (titleHelper && ['page','board','database','calendar','scenario','scriptnote','form-app','map','chat'].includes(body?.type)) {
        displayName = titleHelper.validate(body?.new_name);
        const currentStem = source.kind === 'directory' ? _basename(oldPath) : _splitNameAndExt(_basename(oldPath), body?.type).stem;
        const fileName = titleHelper.storageName(displayName);
        titleOnly = body?.title_only === true || fileName === currentStem;
        newName = titleOnly ? displayName : fileName;
        if (!titleOnly) {
          existingDirMetaPath = source.kind === 'directory' ? await resolveDirectoryMetaPath(oldPath) : '';
          const existingTitlePath = source.kind === 'directory' ? existingDirMetaPath : oldPath;
          let hadDisplayTitle = false;
          if (source.kind !== 'directory') {
            titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
            cachedTitleSourceText = await readTitleBody(titleSnapshot.bytes);
            hadDisplayTitle = !!titleHelper.read(cachedTitleSourceText.replace(/^\uFEFF/, ''), existingTitlePath);
          } else if (await _pathExists(provider, existingTitlePath)) {
            cachedTitleSourceText = await provider.readText(existingTitlePath);
            hadDisplayTitle = !!titleHelper.read(cachedTitleSourceText, existingTitlePath);
          }
          keepDisplayTitle = hadDisplayTitle || displayName !== fileName;
        }
      } else {
        newName = _validateItemName(body?.new_name || '', 'new_name');
      }
      if (titleOnly) {
        const titlePath = source.kind === 'directory' ? await resolveDirectoryMetaPath(oldPath) : oldPath;
        const exists = source.kind !== 'directory' || await _pathExists(provider, titlePath);
        const loaded = exists
          ? await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{method:'GET'})
          : { content: JSON.stringify(body?.type === 'calendar' ? { fileType: 'meldex-calendar-schema', type: 'calendar-db', schema_version: 1 } : body?.type === 'database' ? { fileType: 'meldex-sheet-schema', type: 'settings-db', schema_version: 1 } : { fileType: 'meldex-folder', schema_version: 1 }), etag: '' };
        const content = titleHelper.write(loaded.content,newName,titlePath,body?.type);
        const saved = await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{
          method:'PUT',headers,body:{content,base_content:loaded.content,display_title:newName,if_match_etag:loaded.etag,create_only:!exists,transport_revision:loaded.transport_revision},
        });
        return {...saved,ok:true,new_path:oldPath,new_name:newName,title_only:true,file_id:_fnvFileId(oldPath)};
      }
      const isDropboxRename = Boolean(provider && typeof provider._dropboxLocation === 'function');
      const folderLinksTouchRename = (fromPath, isFolder) => {
        let raw = '';
        try { raw = String(globalThis.localStorage?.getItem?.('meldex-cloud-folder-links') || ''); } catch (_) { return false; }
        if (!raw || raw === '[]') return false;
        let parsed;
        try { parsed = JSON.parse(raw); } catch (_) { return false; }
        if (!Array.isArray(parsed) || !parsed.length) return false;
        const matches = (candidate) => {
          const norm = _normalizeFolderPath(candidate || '');
          return !!norm && (norm === fromPath || (isFolder && norm.startsWith(fromPath + '/')));
        };
        return parsed.some(link => matches(link?.path) || matches(link?.folder_path));
      };
      const recordRenameAlias = async (fromPath, toPath, isFolder, providerIdVal) => {
        const alias = window.MeldexCloudPathAlias;
        if (fromPath === toPath || !providerIdVal) return false;
        if (provider._idPathIndex instanceof Map && /^id:[A-Za-z0-9_-]+$/.test(providerIdVal)) {
          provider._idPathIndex.set(providerIdVal, toPath);
        }
        alias?.rememberInMemory?.(provider, { oldPath: fromPath, newPath: toPath, providerId: providerIdVal, isFolder });
        if (isDropboxRename) return true;
        if (typeof alias?.record !== 'function') return false;
        try {
          const result = await alias.record(provider, { oldPath: fromPath, newPath: toPath, providerId: providerIdVal, isFolder });
          return result?.ok === true && result.unchanged !== true;
        } catch (err) {
          console.warn('[cloud-rename] 旧パス互換の記録に失敗しました', err);
          return false;
        }
      };
      const scheduleDeferredRenameReferences = async (fromPath, toPath, isFolder, aliasRecorded, relocateOpts) => {
        const canDefer = fromPath !== toPath && aliasRecorded && !!globalThis.navigator?.locks?.request
          && (isFolder || /\.(?:md|txt|mel-board|mel-scenario|mel-sheet|mel-form|mel-map|mel-timer|pdf|csv|png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac)$/i.test(fromPath));
        if (!canDefer) return null;
        const scope = await window.MeldexCloudCopyOperationJournal?.scope?.(provider, 'cloud-file-move').catch(() => '') || _dirname(toPath);
        const refLockName = `meldex:cloud-move-reference:${scope}`;
        const running = globalThis.navigator.locks.request(refLockName, { mode: 'exclusive' }, async () => {
          try {
            const tailRelocate = await _relocateReferences(provider, fromPath, toPath, isFolder, { ...relocateOpts, pathAliases: true });
            if (tailRelocate?.rewritten_count > 0 && typeof window.handleRelocateResponse === 'function') {
              try { window.handleRelocateResponse({ relocate: tailRelocate }); } catch (_) {}
            }
          } catch (err) {
            console.warn('[cloud-rename] 名前変更後の参照更新に失敗しました', err);
          }
        });
        const tracked = window.__MeldexCloudMoveTails || (window.__MeldexCloudMoveTails = new Set());
        tracked.add(running);
        running.finally(() => tracked.delete(running));
        return { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      };
      const parentPath = _dirname(oldPath);
      const sourceName = _basename(oldPath);
      if (source.kind === 'directory') {
        const newPath = _joinPath(parentPath, newName);
        // Undo may restore the response sheet before the folder listing catches up.
        // 取り消しの直後のやり直しでは、一覧の控えに改名後の名前がまだ残っていることがある。
        // 控えが「ある」と答えた時だけ最新の一覧で確かめ直し、古い控えだけを理由に断らない。
        const destinationExists = !isDropboxRename ? _pathExists
          : body?.type === 'database' ? _freshPathExists
            : async (p, target) => await _pathExists(p, target) && await _freshPathExists(p, target);
        if (newPath !== oldPath && await destinationExists(provider, newPath)) throw new Error(`既に存在: ${newName}`);
        const warnings = [];
        let folderProviderId = '';
        if (newPath !== oldPath) {
          const receipt = await _moveEntry(provider, oldPath, newPath, { returnReceipt: true });
          folderProviderId = String(receipt?.metadata?.id || source.handle?.providerId || '');
          await _runPostMutationStep(warnings, 'csv-sidecars', () => (
            _relocateCsvSidecars(provider, oldPath, newPath, true, false)
          ));
        }
        if (keepDisplayTitle) {
          await _runPostMutationStep(warnings, 'folder-note', async () => {
            const newMetaPath = await resolveDirectoryMetaPath(newPath);
            if (await _pathExists(provider, newMetaPath)) {
              const snapshot = await _readFileSnapshot(provider, newMetaPath);
              const baseNoteText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(snapshot.bytes);
              const nextNoteText = titleHelper.write(baseNoteText, displayName, newMetaPath, body?.type);
              if (nextNoteText !== baseNoteText) {
                if (!snapshot.etag) throw new Error('題名の保存に必要な版の確認ができません');
                await provider.uploadBytesConditional(newMetaPath, new TextEncoder().encode(nextNoteText), snapshot.etag);
              }
            } else {
              const seed = body?.type === 'calendar'
                ? { fileType: 'meldex-calendar-schema', type: 'calendar-db', schema_version: 1, display_title: displayName }
                : body?.type === 'database'
                  ? { fileType: 'meldex-sheet-schema', type: 'settings-db', schema_version: 1, display_title: displayName }
                  : { fileType: 'meldex-folder', schema_version: 1, display_title: displayName };
              await provider.uploadBytesConditional(newMetaPath, new TextEncoder().encode(JSON.stringify(seed, null, 2) + '\n'), null);
            }
          });
        }
        if (!isDropboxRename && newPath !== oldPath) {
          await _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, newPath, true));
        }
        if (isDropboxRename && !folderLinksTouchRename(oldPath, true)) {
          if (typeof _rewriteStoredPaths === 'function') _rewriteStoredPaths(oldPath, newPath, true);
        } else {
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsForProvider === 'function'
              ? _rewriteStoredPathsForProvider(provider, oldPath, newPath, true)
              : Promise.resolve(_rewriteStoredPaths(oldPath, newPath, true))
          ));
        }
        await _runPathMutationHooksSafe({
          action: 'rename', oldPath, newPath, isFolder: true,
          ...(folderProviderId ? { providerId: folderProviderId } : {}),
          ...(isDropboxRename ? { deferAssetTracking: true } : {}),
        }, warnings);
        const aliasRecorded = await recordRenameAlias(oldPath, newPath, true, folderProviderId);
        if (isDropboxRename) {
          return {
            ok: true, new_path: newPath, file_id: _fnvFileId(newPath),
            relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
            ..._resultWarnings(warnings),
          };
        }
        const deferredRelocate = !warnings.length
          ? await scheduleDeferredRenameReferences(oldPath, newPath, true,
            aliasRecorded, { sameParentAliases: body?.type === 'database' })
          : null;
        let relocate = deferredRelocate || { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        if (!deferredRelocate) {
          await _runPostMutationStep(warnings, 'references', async () => {
            relocate = await _relocateReferences(provider, oldPath, newPath, true, { sameParentAliases: body?.type === 'database' });
          });
        }
        return {
          ok: true, new_path: newPath, file_id: _fnvFileId(newPath), relocate,
          ...(deferredRelocate ? { aftercare_pending: ['references'] } : {}),
          ..._resultWarnings(warnings),
        };
      }
      const split = _splitNameAndExt(sourceName, body?.type);
      const nextPath = _joinPath(parentPath, newName + split.ext);
      // Undo can immediately reuse the former name before the folder cache catches up.
      const checkDestination = !isDropboxRename ? _pathExists
        : body?.type === 'form-app' ? _freshPathExists
          : async (p, target) => await _pathExists(p, target) && await _freshPathExists(p, target);
      if (nextPath !== oldPath && await checkDestination(provider, nextPath)) throw new Error(`既に存在: ${newName + split.ext}`);
      // Forms also store their name inside JSON. Use the same conditional write
      // and rollback as scenarios, preserving the document ID and all other fields.
      let renamedContent = null;
      if (scenarioRename) {
        if (!titleSnapshot) titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
        const original = cachedTitleSourceText !== null
          ? cachedTitleSourceText
          : await readTitleBody(titleSnapshot.bytes);
        const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
        const doc = JSON.parse(original.replace(/^\uFEFF/, ''));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(body?.type === 'form-app' ? 'フォーム文書の形式が不正です' : 'シナリオ文書の形式が不正です');
        const hasDisplayTitle = !!titleHelper?.read(original.replace(/^\uFEFF/, ''), oldPath);
        const desiredTitle = displayName || newName;
        if (doc.title === desiredTitle && (!hasDisplayTitle || doc.display_title === desiredTitle)) {
          renamedContent = original;
        } else {
          doc.title = desiredTitle;
          if (hasDisplayTitle || keepDisplayTitle) doc.display_title = desiredTitle;
          renamedContent = bom + JSON.stringify(doc, null, 2);
        }
      }
      const needsPageHeadingCheck = split.ext === '.md' && String(body?.type || '') === 'page';
      const needsDisplayTitleWrite = keepDisplayTitle && !scenarioRename && !!titleHelper;
      if (needsPageHeadingCheck || needsDisplayTitleWrite) {
        if (!titleSnapshot) titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
        const original = cachedTitleSourceText ?? await readTitleBody(titleSnapshot.bytes);
        let updatedContent = original;
        if (needsPageHeadingCheck) {
          const heading = displayName || newName;
          // デスクトップ版（meldex_api_outliner の re.sub(r"^# .+", count=1)）と同じく、
          // ファイル先頭が見出しの時だけ書き換える。以前は m フラグで本文中の最初の
          // 「# 見出し」を探していたため、frontmatter付きノートの本文見出しを名前で
          // 上書きしていた（実データ388件が該当）。
          updatedContent = original.replace(/^# .+/, () => '# ' + heading);
        }
        if (needsDisplayTitleWrite) {
          updatedContent = titleHelper.write(updatedContent, displayName, oldPath, body?.type);
        }
        if (updatedContent !== original) {
          renamedContent = updatedContent;
        }
      }
      let renamedProviderId = '';
      let confirmedProviderId = '';
      let renameMeta = null;
      if (renamedContent !== null) {
        renameMeta = await _commitScenarioRenameTitle(provider, oldPath, nextPath, titleSnapshot, renamedContent,
          path => _readFileSnapshot(provider, path, null, { includeIdentity: true }));
        confirmedProviderId = String(renameMeta?.id || '');
        renamedProviderId = confirmedProviderId || String(titleSnapshot?.providerId || source.handle?.providerId || '');
      } else if (nextPath !== oldPath) {
        const receipt = await _moveEntry(provider, oldPath, nextPath, { returnReceipt: true, createParent: false });
        confirmedProviderId = String(receipt?.metadata?.id || '');
        renamedProviderId = confirmedProviderId || String(source.handle?.providerId || '');
      }
      const warnings = [];
      const renameEvent = { action: 'rename', oldPath, newPath: nextPath, isFolder: false };
      const isCsvRename = /\.csv$/i.test(oldPath);
      const [aliasRecorded] = await Promise.all([
        recordRenameAlias(oldPath, nextPath, false, renamedProviderId),
        (!isDropboxRename || isCsvRename)
          ? _runPostMutationStep(warnings, 'csv-sidecar', () => _relocateCsvSidecars(provider, oldPath, nextPath, false, false))
          : Promise.resolve(),
        (isDropboxRename && !folderLinksTouchRename(oldPath, false))
          ? Promise.resolve(typeof _rewriteStoredPaths === 'function' ? _rewriteStoredPaths(oldPath, nextPath, false) : undefined)
          : _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsForProvider === 'function'
              ? _rewriteStoredPathsForProvider(provider, oldPath, nextPath, false)
              : Promise.resolve(_rewriteStoredPaths(oldPath, nextPath, false))
          )),
        (!isDropboxRename && nextPath !== oldPath)
          ? _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, nextPath, false, { providerId: renamedProviderId }))
          : Promise.resolve(),
        _runPathMutationHooksSafe({
          ...renameEvent,
          ...(confirmedProviderId ? { providerId: confirmedProviderId } : (renamedProviderId ? { providerId: renamedProviderId } : {})),
          ...(isDropboxRename ? { deferAssetTracking: true } : {}),
        }, warnings),
      ]);
      if (isDropboxRename) {
        return {
          ok: true, new_path: nextPath, file_id: _fnvFileId(nextPath),
          relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
          ...(scenarioRename ? { etag: await _fileEtag(provider, nextPath, null, renameMeta) } : {}),
          ..._resultWarnings(warnings),
        };
      }
      const deferredRelocate = !warnings.length
        ? await scheduleDeferredRenameReferences(oldPath, nextPath, false, aliasRecorded, { sameParentAliases: body?.type === 'form-app' })
        : null;
      let relocate = deferredRelocate || { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      if (!deferredRelocate) {
        await _runPostMutationStep(warnings, 'references', async () => {
          relocate = await _relocateReferences(provider, oldPath, nextPath, false, { sameParentAliases: body?.type === 'form-app' });
        });
      }
      return {
        ok: true, new_path: nextPath, file_id: _fnvFileId(nextPath), relocate,
        ...(deferredRelocate ? { aftercare_pending: ['references'] } : {}),
        ...(scenarioRename ? { etag: await _fileEtag(provider, nextPath, null, renameMeta) } : {}),
        ..._resultWarnings(warnings),
      };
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
          return { bytes: snapshot.bytes, etag: String(snapshot.revision || ''), providerId: snapshot.providerId };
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

    function _cloudFileRevMap(provider) {
      if (!provider || typeof provider !== 'object') return null;
      const rootMap = (globalThis.__MeldexCloudFileRevContentCache ||= new WeakMap());
      let map = rootMap.get(provider);
      if (!map) {
        map = new Map();
        rootMap.set(provider, map);
      }
      return map;
    }

    function _evictCloudFileRevContent(provider, filePath) {
      const map = _cloudFileRevMap(provider);
      if (!map) return;
      const prefix = `${filePath}\n`;
      for (const k of [...map.keys()]) {
        if (k.startsWith(prefix)) map.delete(k);
      }
    }

    // 保存前の「いまの中身」を版つきで覚えておき、次の保存で取り直さない。
    // 以前は2MBを超える文書を覚えなかったため、数万トピックのボードなど大きい文書は
    // 自動保存のたびに全体をダウンロードしてから全体をアップロードしていた。
    // 1件の上限を外し、合計の文字数で上限を掛ける（大きい文書は新しいものを優先して残す）。
    // （上限は関数の中に置く。この関数は宣言より前の行から呼ばれるため、外側の const は初期化前になる。）
    function _rememberCloudFileRevContent(provider, filePath, etagVal, rawTextVal) {
      const maxChars = 48 * 1024 * 1024, totalChars = 96 * 1024 * 1024;
      const map = _cloudFileRevMap(provider);
      if (!map || !etagVal || typeof rawTextVal !== 'string' || rawTextVal.length > maxChars) return;
      _evictCloudFileRevContent(provider, filePath);
      map.set(`${filePath}\n${etagVal}`, rawTextVal);
      let total = 0;
      for (const value of map.values()) total += value.length;
      while (map.size > 1 && (map.size > 256 || total > totalChars)) {
        const oldest = map.keys().next().value;
        total -= map.get(oldest).length;
        map.delete(oldest);
      }
    }

    async function _tryFastRevCloudFileSave({
      provider, filePath, rawInputContent, body, url, expectedEtag, createOnly, forceOverwrite, isNote, canonical,
    }) {
      if (!expectedEtag || createOnly || forceOverwrite) return null;
      const supportsFastRevSave = typeof provider?.getVaultPath === 'function'
        && typeof provider?.uploadBytesConditional === 'function'
        && !Object.prototype.hasOwnProperty.call(provider, 'uploadBytesConditional');
      if (!supportsFastRevSave) return null;
      const providerRevMap = _cloudFileRevMap(provider);
      const cachedBaseRaw = providerRevMap ? providerRevMap.get(`${filePath}\n${expectedEtag}`) : undefined;
      if (cachedBaseRaw === undefined && typeof body?.base_content !== 'string') return null;
      const fastCurrent = cachedBaseRaw !== undefined ? cachedBaseRaw : body.base_content;
      const fastView = isNote ? fastCurrent.replace(/\r\n?/g, '\n') : fastCurrent;
      let fastCandidate = rawInputContent;
      if (/\.mel-map$/i.test(filePath)) {
        const map = window.MeldexMapDocument;
        if (!map?.parse) throw new Error('マップの保存検査を読み込めませんでした');
        try {
          map.parse(fastCandidate);
          if (fastCurrent) map.parse(fastCurrent);
        } catch (error) {
          error.status = 422; error.code = 'invalid_map_document'; error.meldexCode = 'invalid_map_document';
          throw error;
        }
      }
      if (!body?._file_icon_write && window.MeldexFileIcons) {
        fastCandidate = window.MeldexFileIcons.preserve(fastCandidate, fastView, filePath);
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const storedTitle = titleHelper?.read(fastView, filePath);
      if (titleHelper && (body?.display_title || storedTitle)) {
        fastCandidate = titleHelper.write(fastCandidate, body?.display_title || storedTitle, filePath);
      }
      await _assertNoBoardTypeDowngrade(provider, filePath, fastCandidate, fastView);
      const fastIncomingFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, fastCandidate);
      if (fastIncomingFmt) {
        const existingFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, fastView);
        const fmt = existingFmt === fastIncomingFmt ? fastIncomingFmt : null;
        if (fmt) {
          const existingDocId = String(window.MeldexDocumentIdentity?.readDocumentId?.(fastView, fmt) || '');
          fastCandidate = window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(fastCandidate, fmt, existingDocId).text;
        }
      }
      if (isNote) fastCandidate = _preserveNoteTextFormat(fastCandidate, fastCurrent);
      if (canonical(fastCandidate) === canonical(fastCurrent)) return null;
      const fastHistory = await _prepareCloudFileEdit(
        provider, filePath, fastCurrent, fastCandidate, _versionActor(url, body), expectedEtag, true,
      );
      _evictCloudFileRevContent(provider, filePath);
      let fastWriteMeta = null;
      try {
        fastWriteMeta = await provider.uploadBytesConditional(
          filePath, new TextEncoder().encode(fastCandidate), expectedEtag,
        );
      } catch (fastError) {
        const isConflictOrMissing = fastError?.status === 409 || fastError?.code === 'etag_conflict'
          || /conflict|not_found|path_lookup/i.test(fastError?.message || '');
        if (isConflictOrMissing) {
          await _abortCloudFileEdit(fastHistory);
          return null;
        }
        const uncertain = fastError?.isTimeout || fastError?.name === 'AbortError' || Number(fastError?.status) >= 500
          || (fastError?.name === 'TypeError' && /fetch|network|load/i.test(fastError.message || ''));
        if (!uncertain) await _abortCloudFileEdit(fastHistory);
        throw fastError;
      }
      const etag = await _fileEtag(provider, filePath, null, fastWriteMeta);
      _rememberCloudFileRevContent(provider, filePath, etag, fastCandidate);
      internals._recordSavedFileBrowseMeta?.(provider, filePath, fastCandidate, fastWriteMeta, etag);
      await internals._flushBrowseMetaWrites?.();
      const historySyncPending = await _commitCloudFileEdit(fastHistory, etag);
      return {
        ok: true,
        ...await _fileIdentityAndRevision(provider, filePath, null, etag, fastWriteMeta, fastCandidate),
        ..._savedNoteMetadata(filePath, fastCandidate),
        ...(body?.include_saved_content ? { saved_content: fastCandidate } : {}),
        history_recorded: !historySyncPending,
        history_sync_pending: historySyncPending,
      };
    }

    var _FM_IMAGE_SUFFIXES, _FM_EDITABLE_XMP_SUFFIXES, _FM_MAX_BYTES, _FM_MAX_XMP_BYTES;
    var _FM_MELDEX_NS, _FM_XMP_META_NS, _FM_RDF_NS, _FM_DC_NS, _FM_XMP_NS, _FM_XML_NS;
    var _FM_JPEG_HEADER, _FM_PNG_KEY, _FM_GIF_PREFIX, _FM_UTF8_DEC, _FM_UTF8_ENC, _FM_CRC_TABLE;
    function _fmInit() {
      if (_FM_IMAGE_SUFFIXES) return;
      _FM_IMAGE_SUFFIXES = new Set([
        '.apng', '.avif', '.bmp', '.gif', '.heic', '.heif', '.ico', '.jfif',
        '.jpe', '.jpeg', '.jpg', '.png', '.psb', '.psd', '.svg', '.tif', '.tiff', '.webp', '.xcf',
      ]);
      _FM_EDITABLE_XMP_SUFFIXES = new Set(['.apng', '.gif', '.jpeg', '.jpg', '.png', '.svg', '.webp']);
      _FM_MAX_BYTES = 27 * 1024 * 1024;
      _FM_MAX_XMP_BYTES = 512 * 1024;
      _FM_MELDEX_NS = 'https://meldex.app/ns/webclip/1.0/';
      _FM_XMP_META_NS = 'adobe:ns:meta/';
      _FM_RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
      _FM_DC_NS = 'http://purl.org/dc/elements/1.1/';
      _FM_XMP_NS = 'http://ns.adobe.com/xap/1.0/';
      _FM_XML_NS = 'http://www.w3.org/XML/1998/namespace';
      _FM_JPEG_HEADER = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
      _FM_PNG_KEY = new TextEncoder().encode('XML:com.adobe.xmp');
      _FM_GIF_PREFIX = new TextEncoder().encode('Meldex Web Clipper XMP\n');
      _FM_UTF8_DEC = new TextDecoder('utf-8', { fatal: false });
      _FM_UTF8_ENC = new TextEncoder();
      const table = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
      }
      _FM_CRC_TABLE = table;
    }

    function _fmHttpError(status, message, code = '') {
      return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
    }
    function _fmSuffix(path) {
      const m = /\.[^./\\]+$/.exec(String(path || '').trim());
      return m ? m[0].toLowerCase() : '';
    }
    function _fmBytesEq(a, b, offset = 0) {
      if (offset + b.length > a.length) return false;
      for (let i = 0; i < b.length; i++) if (a[offset + i] !== b[i]) return false;
      return true;
    }
    function _fmConcat(parts) {
      let total = 0;
      for (const p of parts) total += p.length;
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) { out.set(p, pos); pos += p.length; }
      return out;
    }
    function _fmU32BE(b, i) { return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0; }
    function _fmU32LE(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
    function _fmU16BE(b, i) { return (b[i] << 8) | b[i + 1]; }
    function _fmU16LE(b, i) { return b[i] | (b[i + 1] << 8); }
    function _fmPackU32BE(n) { return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }
    function _fmPackU32LE(n) { return new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]); }
    function _fmCrc32(typeBytes, payload) {
      let c = 0xffffffff;
      for (let i = 0; i < typeBytes.length; i++) c = _FM_CRC_TABLE[(c ^ typeBytes[i]) & 255] ^ (c >>> 8);
      for (let i = 0; i < payload.length; i++) c = _FM_CRC_TABLE[(c ^ payload[i]) & 255] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    }
    function _fmPngChunk(typeStr, payload) {
      const type = _FM_UTF8_ENC.encode(typeStr);
      return _fmConcat([_fmPackU32BE(payload.length), type, payload, _fmPackU32BE(_fmCrc32(type, payload))]);
    }
    function _fmPngChunks(data) {
      const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (!_fmBytesEq(data, sig)) throw _fmHttpError(400, 'PNGデータが不正です');
      const chunks = [];
      let off = 8;
      while (off + 12 <= data.length) {
        const len = _fmU32BE(data, off);
        const type = String.fromCharCode(data[off + 4], data[off + 5], data[off + 6], data[off + 7]);
        const end = off + 12 + len;
        if (end > data.length) throw _fmHttpError(400, 'PNGチャンクが途中で切れています');
        chunks.push([type, data.subarray(off + 8, off + 8 + len)]);
        off = end;
        if (type === 'IEND') {
          if (off !== data.length) throw _fmHttpError(400, 'PNGの終端後に不正なデータがあります');
          return chunks;
        }
      }
      throw _fmHttpError(400, 'PNGの終端が見つかりません');
    }
    function _fmPngItxt(payload) {
      const kwEnd = payload.indexOf(0);
      if (kwEnd < 0 || kwEnd + 3 > payload.length) return null;
      const key = payload.subarray(0, kwEnd);
      const compFlag = payload[kwEnd + 1];
      const compMethod = payload[kwEnd + 2];
      const langEnd = payload.indexOf(0, kwEnd + 3);
      if (langEnd < 0) return null;
      const transEnd = payload.indexOf(0, langEnd + 1);
      if (transEnd < 0) return null;
      return { key, compFlag, compMethod, text: payload.subarray(transEnd + 1) };
    }
    async function _fmPngXmp(data) {
      for (const [type, payload] of _fmPngChunks(data)) {
        if (type !== 'iTXt') continue;
        const parsed = _fmPngItxt(payload);
        if (!parsed || !_fmBytesEq(parsed.key, _FM_PNG_KEY) || parsed.key.length !== _FM_PNG_KEY.length) continue;
        if (parsed.compFlag === 1) {
          if (parsed.compMethod !== 0 || typeof DecompressionStream !== 'function') return null;
          const ds = new DecompressionStream('deflate');
          const out = new Uint8Array(await new Response(new Blob([parsed.text]).stream().pipeThrough(ds)).arrayBuffer());
          return out.length <= _FM_MAX_XMP_BYTES ? out : null;
        }
        return parsed.text.length <= _FM_MAX_XMP_BYTES ? parsed.text : null;
      }
      return null;
    }
    function _fmEmbedPng(data, xmp) {
      const out = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
      let inserted = false;
      for (const [type, payload] of _fmPngChunks(data)) {
        if (type === 'iTXt') {
          const parsed = _fmPngItxt(payload);
          if (parsed && parsed.key.length === _FM_PNG_KEY.length && _fmBytesEq(parsed.key, _FM_PNG_KEY)) continue;
        }
        if (type === 'IEND' && !inserted) {
          out.push(_fmPngChunk('iTXt', _fmConcat([_FM_PNG_KEY, new Uint8Array([0, 0, 0, 0, 0]), xmp])));
          inserted = true;
        }
        out.push(_fmPngChunk(type, payload));
      }
      if (!inserted) throw _fmHttpError(400, 'PNGへ情報を埋め込めませんでした');
      return _fmConcat(out);
    }
    function _fmJpegXmp(data) {
      if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
      let off = 2;
      while (off < data.length) {
        if (data[off] !== 0xff) return null;
        while (off < data.length && data[off] === 0xff) off++;
        if (off >= data.length) break;
        const marker = data[off++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (off + 2 > data.length) return null;
        const len = _fmU16BE(data, off);
        const end = off + len;
        if (len < 2 || end > data.length) return null;
        const payload = data.subarray(off + 2, end);
        if (marker === 0xe1 && _fmBytesEq(payload, _FM_JPEG_HEADER)) return payload.subarray(_FM_JPEG_HEADER.length);
        off = end;
      }
      return null;
    }
    function _fmEmbedJpeg(data, xmp) {
      if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw _fmHttpError(400, 'JPEGデータが不正です');
      const payload = _fmConcat([_FM_JPEG_HEADER, xmp]);
      if (payload.length + 2 > 0xffff) throw _fmHttpError(400, 'JPEGへ埋め込む情報が大きすぎます');
      const seg = _fmConcat([new Uint8Array([0xff, 0xe1, ((payload.length + 2) >>> 8) & 255, (payload.length + 2) & 255]), payload]);
      const out = [data.subarray(0, 2)];
      let inserted = false, off = 2;
      while (off < data.length) {
        const start = off;
        if (data[off] !== 0xff) throw _fmHttpError(400, 'JPEGのマーカーを読み取れません');
        while (off < data.length && data[off] === 0xff) off++;
        if (off >= data.length) break;
        const marker = data[off++];
        if (marker === 0xd9 || marker === 0xda) {
          if (!inserted) out.push(seg);
          out.push(data.subarray(start));
          return _fmConcat(out);
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          if (!inserted) { out.push(seg); inserted = true; }
          out.push(data.subarray(start, off));
          continue;
        }
        if (off + 2 > data.length) throw _fmHttpError(400, 'JPEGのセグメントが途中で切れています');
        const len = _fmU16BE(data, off);
        const end = off + len;
        if (len < 2 || end > data.length) throw _fmHttpError(400, 'JPEGのセグメント長が不正です');
        const isXmp = marker === 0xe1 && _fmBytesEq(data.subarray(off + 2, end), _FM_JPEG_HEADER);
        if (!inserted && marker !== 0xe0) { out.push(seg); inserted = true; }
        if (!isXmp) out.push(data.subarray(start, end));
        off = end;
      }
      throw _fmHttpError(400, 'JPEGの画像データが見つかりません');
    }
    function _fmRiffChunks(data) {
      if (data.length < 12 || _FM_UTF8_DEC.decode(data.subarray(0, 4)) !== 'RIFF' || _FM_UTF8_DEC.decode(data.subarray(8, 12)) !== 'WEBP') {
        throw _fmHttpError(400, 'WebPデータが不正です');
      }
      const declaredEnd = _fmU32LE(data, 4) + 8;
      if (declaredEnd !== data.length) throw _fmHttpError(400, 'WebPのファイルサイズが不正です');
      const chunks = [];
      let off = 12;
      while (off + 8 <= declaredEnd) {
        const type = String.fromCharCode(data[off], data[off + 1], data[off + 2], data[off + 3]);
        const len = _fmU32LE(data, off + 4);
        const payloadEnd = off + 8 + len;
        const paddedEnd = payloadEnd + (len & 1);
        if (paddedEnd > declaredEnd) throw _fmHttpError(400, 'WebPチャンクが途中で切れています');
        chunks.push([type, data.subarray(off + 8, payloadEnd)]);
        off = paddedEnd;
      }
      if (off !== declaredEnd) throw _fmHttpError(400, 'WebPチャンクの配置が不正です');
      return chunks;
    }
    function _fmWebpDims(chunks) {
      for (const [type, p] of chunks) {
        if (type === 'VP8X' && p.length >= 10) {
          return [(p[4] | (p[5] << 8) | (p[6] << 16)) + 1, (p[7] | (p[8] << 8) | (p[9] << 16)) + 1];
        }
        if (type === 'VP8 ' && p.length >= 10 && p[3] === 0x9d && p[4] === 0x01 && p[5] === 0x2a) {
          return [_fmU16LE(p, 6) & 0x3fff, _fmU16LE(p, 8) & 0x3fff];
        }
        if (type === 'VP8L' && p.length >= 5 && p[0] === 0x2f) {
          const b0 = p[1], b1 = p[2], b2 = p[3], b3 = p[4];
          return [(1 + (((b1 & 0x3f) << 8) | b0)), (1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)))];
        }
      }
      return [0, 0];
    }
    function _fmEmbedWebp(data, xmp) {
      const chunks = _fmRiffChunks(data);
      const updated = [];
      let hasVp8x = false;
      for (const [type, payload] of chunks) {
        if (type === 'XMP ') continue;
        if (type === 'VP8X') {
          if (payload.length < 10) throw _fmHttpError(400, 'WebPの拡張ヘッダーが不正です');
          const mutable = new Uint8Array(payload);
          mutable[0] |= 0x04;
          updated.push([type, mutable]);
          hasVp8x = true;
        } else updated.push([type, payload]);
      }
      if (!hasVp8x) {
        const [width, height] = _fmWebpDims(chunks);
        if (!width || !height) throw _fmHttpError(400, 'WebPの画像情報を読み取れません');
        let flags = 0x04;
        if (chunks.some(([t]) => t === 'ALPH')) flags |= 0x10;
        if (chunks.some(([t]) => t === 'ANIM')) flags |= 0x02;
        if (chunks.some(([t]) => t === 'ICCP')) flags |= 0x20;
        if (chunks.some(([t]) => t === 'EXIF')) flags |= 0x08;
        const w = width - 1, h = height - 1;
        updated.unshift(['VP8X', new Uint8Array([flags, 0, 0, 0, w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255])]);
      }
      updated.push(['XMP ', xmp]);
      const parts = updated.map(([type, payload]) => {
        const pad = (payload.length & 1) ? new Uint8Array([0]) : new Uint8Array(0);
        return _fmConcat([_FM_UTF8_ENC.encode(type), _fmPackU32LE(payload.length), payload, pad]);
      });
      const body = _fmConcat(parts);
      return _fmConcat([_FM_UTF8_ENC.encode('RIFF'), _fmPackU32LE(body.length + 4), _FM_UTF8_ENC.encode('WEBP'), body]);
    }
    function _fmGifMeldexComment(data) {
      let marker = -1;
      for (let i = data.length - 2; i >= 0; i--) {
        if (data[i] === 0x21 && data[i + 1] === 0xfe) { marker = i; break; }
      }
      if (marker < 0) return null;
      let off = marker + 2;
      const parts = [];
      while (off < data.length) {
        const size = data[off++];
        if (size === 0) break;
        if (off + size > data.length) return null;
        parts.push(data.subarray(off, off + size));
        off += size;
      }
      const comment = _fmConcat(parts);
      if (!_fmBytesEq(comment, _FM_GIF_PREFIX)) return null;
      return { xmp: comment.subarray(_FM_GIF_PREFIX.length), start: marker, end: off };
    }
    function _fmEmbedGif(data, xmp) {
      const head = _FM_UTF8_DEC.decode(data.subarray(0, 6));
      if ((head !== 'GIF87a' && head !== 'GIF89a') || data[data.length - 1] !== 0x3b) throw _fmHttpError(400, 'GIFデータが不正です');
      const existing = _fmGifMeldexComment(data);
      const base = existing ? _fmConcat([data.subarray(0, existing.start), data.subarray(existing.end)]) : data;
      const payload = _fmConcat([_FM_GIF_PREFIX, xmp]);
      const blocks = [new Uint8Array([0x21, 0xfe])];
      for (let i = 0; i < payload.length; i += 255) {
        const part = payload.subarray(i, Math.min(i + 255, payload.length));
        blocks.push(new Uint8Array([part.length]), part);
      }
      blocks.push(new Uint8Array([0]));
      return _fmConcat([base.subarray(0, base.length - 1), ...blocks, new Uint8Array([0x3b])]);
    }
    function _fmSvgXmp(data) {
      const text = _FM_UTF8_DEC.decode(data).replace(/^\uFEFF/, '');
      const m = /<metadata\b[^>]*\bid\s*=\s*(['"])meldex-webclip-metadata\1[^>]*>([\s\S]*?)<\/metadata>/i.exec(text);
      return m ? _FM_UTF8_ENC.encode(m[2].trim()) : null;
    }
    function _fmEmbedSvg(data, xmp) {
      let text = _FM_UTF8_DEC.decode(data);
      const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
      if (bom) text = text.slice(1);
      text = text.replace(/\s*<metadata\b(?=[^>]*\bid\s*=\s*(['"])meldex-webclip-metadata\1)[^>]*>[\s\S]*?<\/metadata>\s*/gi, '');
      const open = /<(?:[A-Za-z_][\w.-]*:)?svg\b/i.exec(text);
      if (!open) throw _fmHttpError(400, 'SVGのルート要素が見つかりません');
      let quote = '', insertAt = -1;
      for (let i = open.index + open[0].length; i < text.length; i++) {
        const ch = text[i];
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') { insertAt = i + 1; break; }
      }
      if (insertAt < 0) throw _fmHttpError(400, 'SVGの開始タグが閉じられていません');
      const xmpText = _FM_UTF8_DEC.decode(xmp);
      const s = xmpText.indexOf('<x:xmpmeta'), e = xmpText.lastIndexOf('</x:xmpmeta>');
      if (s < 0 || e < 0) throw _fmHttpError(400, 'XMP情報をSVGへ変換できません');
      const meta = '\n<metadata id="meldex-webclip-metadata">' + xmpText.slice(s, e + 12) + '</metadata>\n';
      return _FM_UTF8_ENC.encode(bom + text.slice(0, insertAt) + meta + text.slice(insertAt));
    }
    function _fmImageDims(data, suffix) {
      try {
        if ((suffix === '.png' || suffix === '.apng') && data.length >= 24) return [_fmU32BE(data, 16), _fmU32BE(data, 20)];
        if ((suffix === '.gif') && data.length >= 10) return [_fmU16LE(data, 6), _fmU16LE(data, 8)];
        if (suffix === '.webp') return _fmWebpDims(_fmRiffChunks(data));
        if (suffix === '.jpg' || suffix === '.jpeg' || suffix === '.jpe' || suffix === '.jfif') {
          let off = 2;
          while (off < data.length && data[off] === 0xff) {
            while (off < data.length && data[off] === 0xff) off++;
            const m = data[off++];
            if (m === 0xd9 || m === 0xda) break;
            if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
            const len = _fmU16BE(data, off);
            if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
              if (off + 7 <= data.length) return [_fmU16BE(data, off + 5), _fmU16BE(data, off + 3)];
            }
            off += len;
          }
        }
        if (suffix === '.svg') {
          const text = _FM_UTF8_DEC.decode(data);
          const vb = /viewBox\s*=\s*['"][^'"]*?[\d.]+\s+[\d.]+\s+([\d.]+)\s+([\d.]+)/i.exec(text);
          const w = /\bwidth\s*=\s*['"]([\d.]+)/i.exec(text);
          const h = /\bheight\s*=\s*['"]([\d.]+)/i.exec(text);
          return [Math.round(Number(w?.[1] || vb?.[1] || 0)), Math.round(Number(h?.[1] || vb?.[2] || 0))];
        }
      } catch { /* fall through */ }
      return [0, 0];
    }
    function _fmB64UrlEncode(bytes) {
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_');
    }
    function _fmB64UrlDecode(str) {
      const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function _fmXmlEsc(s) {
      return String(s || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function _fmCleanMeta(raw) {
      const src = raw && typeof raw === 'object' ? raw : {};
      const clean = (v, lim) => String(v || '').trim().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').slice(0, lim);
      const tags = [], seen = new Set();
      for (const rawTag of Array.isArray(src.tags) ? src.tags : []) {
        const tag = clean(rawTag, 60).replace(/^#+|#+$/g, '');
        const k = tag.toLowerCase();
        if (tag && !seen.has(k)) { seen.add(k); tags.push(tag); }
        if (tags.length >= 30) break;
      }
      const posInt = v => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 && n <= 100000 ? n : 0; };
      const r = Math.trunc(Number(src.rating));
      return {
        title: clean(src.title, 500),
        page_title: clean(src.page_title, 500),
        page_url: clean(src.page_url, 4000),
        image_url: clean(src.image_url, 4000),
        tags,
        note: clean(src.note, 5000),
        width: posInt(src.width),
        height: posInt(src.height),
        rating: Number.isFinite(r) ? Math.max(0, Math.min(5, r)) : 0,
        clipped_at: clean(src.clipped_at, 80),
        creator_tool: clean(src.creator_tool, 120) || 'Meldex Web Clipper',
      };
    }
    function _fmBuildXmp(metadata, existingBytes) {
      const norm = _fmCleanMeta(metadata);
      let existingInner = '';
      if (existingBytes && existingBytes.length && existingBytes.length <= _FM_MAX_XMP_BYTES && typeof DOMParser === 'function') {
        const raw = _FM_UTF8_DEC.decode(existingBytes).replace(/^\uFEFF/, '');
        if (!/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(raw)) {
          const doc = new DOMParser().parseFromString(raw, 'application/xml');
          if (!doc.querySelector('parsererror')) {
            const rdf = doc.getElementsByTagNameNS(_FM_RDF_NS, 'RDF')[0];
            if (rdf) {
              for (const child of Array.from(rdf.children)) {
                if (child.namespaceURI === _FM_RDF_NS && child.localName === 'Description'
                    && child.getAttributeNS(_FM_MELDEX_NS, 'Managed') === 'true') continue;
                existingInner += new XMLSerializer().serializeToString(child);
              }
            }
          }
        }
      }
      const altText = (tag, v) => v ? `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${_fmXmlEsc(v)}</rdf:li></rdf:Alt></${tag}>` : '';
      const bagText = (tag, arr) => arr.length ? `<${tag}><rdf:Bag>${arr.map(t => `<rdf:li>${_fmXmlEsc(t)}</rdf:li>`).join('')}</rdf:Bag></${tag}>` : '';
      const source = norm.page_url || norm.image_url;
      const fields = [['page_title', 'PageTitle'], ['page_url', 'PageURL'], ['image_url', 'ImageURL'], ['width', 'ImageWidth'], ['height', 'ImageHeight']];
      const encodedPayload = _fmB64UrlEncode(_FM_UTF8_ENC.encode(JSON.stringify(norm)));
      const desc = `<rdf:Description rdf:about="" meldex:Managed="true">`
        + altText('dc:title', norm.title)
        + altText('dc:description', norm.note)
        + (source ? `<dc:source>${_fmXmlEsc(source)}</dc:source>` : '')
        + bagText('dc:subject', norm.tags)
        + `<xmp:CreatorTool>${_fmXmlEsc(norm.creator_tool)}</xmp:CreatorTool>`
        + (norm.clipped_at ? `<xmp:MetadataDate>${_fmXmlEsc(norm.clipped_at)}</xmp:MetadataDate>` : '')
        + `<xmp:Rating>${norm.rating}</xmp:Rating>`
        + fields.map(([k, x]) => norm[k] ? `<meldex:${x}>${_fmXmlEsc(norm[k])}</meldex:${x}>` : '').join('')
        + `<meldex:Payload>${encodedPayload}</meldex:Payload>`
        + `</rdf:Description>`;
      const xml = `<x:xmpmeta xmlns:x="${_FM_XMP_META_NS}"><rdf:RDF xmlns:rdf="${_FM_RDF_NS}" xmlns:dc="${_FM_DC_NS}" xmlns:xmp="${_FM_XMP_NS}" xmlns:meldex="${_FM_MELDEX_NS}">${existingInner}${desc}</rdf:RDF></x:xmpmeta>`;
      const packet = _FM_UTF8_ENC.encode(`<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n${xml}\n<?xpacket end="w"?>`);
      if (packet.length > _FM_MAX_XMP_BYTES) throw _fmHttpError(400, '画像へ埋め込む情報が大きすぎます');
      return packet;
    }
    function _fmParseXmpPacket(packet) {
      if (!packet || !packet.length || packet.length > _FM_MAX_XMP_BYTES) return { rating: 0, note: '', items: [], webclip: {} };
      const raw = _FM_UTF8_DEC.decode(packet).replace(/^\uFEFF/, '');
      if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(raw)) return { rating: 0, note: '', items: [], webclip: {} };
      let rating = 0, note = '', webclip = {};
      const items = [];
      const payloadMatch = /<(?:\w+:)?Payload[^>]*>([^<]+)<\/(?:\w+:)?Payload>/i.exec(raw);
      if (payloadMatch) {
        try {
          const decoded = JSON.parse(_FM_UTF8_DEC.decode(_fmB64UrlDecode(payloadMatch[1].trim())));
          if (decoded && typeof decoded === 'object') webclip = decoded;
        } catch { /* ignore malformed payload */ }
      }
      if (typeof DOMParser === 'function') {
        const doc = new DOMParser().parseFromString(raw, 'application/xml');
        if (!doc.querySelector('parsererror')) {
          for (const el of doc.getElementsByTagName('*')) {
            const ns = el.namespaceURI, local = el.localName;
            if (ns === _FM_RDF_NS && local === 'Description') {
              for (const attr of Array.from(el.attributes)) {
                if ((attr.namespaceURI === _FM_RDF_NS && attr.localName === 'about')
                    || (attr.namespaceURI === _FM_MELDEX_NS && attr.localName === 'Managed')
                    || attr.name.startsWith('xmlns')) continue;
                items.push({ key: attr.name, label: attr.name, value: attr.value });
                if (attr.namespaceURI === _FM_XMP_NS && attr.localName === 'Rating') {
                  const n = Math.trunc(Number(attr.value));
                  if (Number.isFinite(n)) rating = Math.max(0, Math.min(5, n));
                }
                if (attr.namespaceURI === _FM_DC_NS && attr.localName === 'description' && !note) note = attr.value.trim();
              }
              continue;
            }
            if (ns === _FM_XMP_META_NS || ns === _FM_RDF_NS || (ns === _FM_MELDEX_NS && (local === 'Managed' || local === 'Payload'))) continue;
            const listItems = Array.from(el.getElementsByTagNameNS(_FM_RDF_NS, 'li')).map(li => li.textContent?.trim()).filter(Boolean);
            const value = listItems.length ? listItems.join(', ') : (el.children.length ? '' : String(el.textContent || '').trim());
            if (value) {
              items.push({ key: el.tagName, label: el.tagName, value });
              if (ns === _FM_XMP_NS && local === 'Rating') {
                const n = Math.trunc(Number(value));
                if (Number.isFinite(n)) rating = Math.max(0, Math.min(5, n));
              }
              if (ns === _FM_DC_NS && local === 'description' && !note) note = value;
            }
          }
        }
      }
      if ('rating' in webclip) rating = Math.max(0, Math.min(5, Math.trunc(Number(webclip.rating) || 0)));
      if ('note' in webclip) note = String(webclip.note || '');
      return { rating, note, items: items.slice(0, 400), webclip };
    }
    async function _fmExtractXmp(data, suffix) {
      try {
        if (suffix === '.png' || suffix === '.apng') return await _fmPngXmp(data);
        if (suffix === '.jpg' || suffix === '.jpeg' || suffix === '.jpe' || suffix === '.jfif') return _fmJpegXmp(data);
        if (suffix === '.webp') return _fmRiffChunks(data).find(([t]) => t === 'XMP ')?.[1] || null;
        if (suffix === '.gif') return _fmGifMeldexComment(data)?.xmp || null;
        if (suffix === '.svg') return _fmSvgXmp(data);
      } catch { /* unreadable container */ }
      return null;
    }
    function _fmEmbedXmp(data, suffix, xmp) {
      if (suffix === '.png' || suffix === '.apng') return _fmEmbedPng(data, xmp);
      if (suffix === '.jpg' || suffix === '.jpeg' || suffix === '.jpe' || suffix === '.jfif') return _fmEmbedJpeg(data, xmp);
      if (suffix === '.webp') return _fmEmbedWebp(data, xmp);
      if (suffix === '.gif') return _fmEmbedGif(data, xmp);
      if (suffix === '.svg') return _fmEmbedSvg(data, xmp);
      throw _fmHttpError(400, 'この画像形式は画質を保ったまま情報を編集できません');
    }
    async function _fmReadImageBytesAndRev(provider, targetPath) {
      if (typeof provider.readBytesSnapshot === 'function') {
        const snap = await provider.readBytesSnapshot(targetPath);
        if (!snap?.bytes) throw _fmHttpError(404, `ファイルが見つかりません: ${targetPath}`);
        return { bytes: snap.bytes instanceof Uint8Array ? snap.bytes : new Uint8Array(snap.bytes), revision: snap.revision ?? null, meta: snap.meta || null };
      }
      if (typeof provider.downloadAsFile === 'function') {
        const file = await provider.downloadAsFile(targetPath);
        const stat = typeof provider.statPath === 'function' ? await provider.statPath(targetPath).catch(() => null) : null;
        return { bytes: new Uint8Array(await file.arrayBuffer()), revision: stat?.rev || stat?.revision || stat?.etag || null, meta: stat };
      }
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry || entry.kind === 'directory') throw _fmHttpError(404, `ファイルが見つかりません: ${targetPath}`);
      const file = await entry.handle.getFile();
      return { bytes: new Uint8Array(await file.arrayBuffer()), revision: null, handle: entry.handle, meta: null };
    }
    async function _fmBuildEmbedded(bytes, suffix, size) {
      _fmInit();
      if (!_FM_IMAGE_SUFFIXES.has(suffix) || size > _FM_MAX_BYTES) return null;
      const [width, height] = _fmImageDims(bytes, suffix);
      const packet = await _fmExtractXmp(bytes, suffix);
      const { rating, note, items, webclip } = _fmParseXmpPacket(packet);
      const format = suffix.slice(1).toUpperCase();
      const basic = [{ key: 'format', label: '形式', value: format }];
      if (width > 0 && height > 0) basic.push({ key: 'dimensions', label: '画像サイズ', value: `${width} × ${height} px` });
      const groups = [{ name: '画像', items: basic }];
      if (items.length) groups.push({ name: 'XMP / IPTC', items });
      const isWebclip = Boolean(webclip.page_url || webclip.image_url || webclip.page_title || webclip.creator_tool === 'Meldex Web Clipper');
      return {
        embedded: {
          kind: 'image', format, width, height, rating, note,
          editable: _FM_EDITABLE_XMP_SUFFIXES.has(suffix) && size <= _FM_MAX_BYTES,
          groups, webclip: isWebclip ? webclip : {},
        },
        ...(isWebclip ? {
          webclip: {
            page_url: String(webclip.page_url || ''),
            image_url: String(webclip.image_url || ''),
            note: String(webclip.note || ''),
            tags: Array.isArray(webclip.tags) ? webclip.tags : [],
            clipped_at: String(webclip.clipped_at || ''),
          },
        } : {}),
        _packet: packet,
      };
    }

    async function _readCloudFileMetaResponse(provider, targetPath) {
      _fmInit();
      const resolveAccess = rawObj => {
        const readOnly = Boolean(
          rawObj?.read_only
          || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(targetPath, provider))
        );
        const lockInfo = rawObj?.file_lock_info !== undefined
          ? rawObj.file_lock_info
          : (typeof window.getItemDropboxLockInfo === 'function' ? window.getItemDropboxLockInfo(targetPath, provider) : null);
        const dropboxLocked = Boolean(rawObj?.dropbox_locked || (lockInfo?.is_locked && lockInfo?.is_lockholder === false));
        const dropboxLockholder = String(rawObj?.dropbox_lockholder || lockInfo?.lockholder_name || '');
        return { readOnly, lockInfo, dropboxLocked, dropboxLockholder };
      };
      const suffix = _fmSuffix(targetPath);
      const canReadBytes = _FM_IMAGE_SUFFIXES.has(suffix) && (
        typeof provider.readBytesSnapshot === 'function'
        || typeof provider.downloadAsFile === 'function'
        || typeof provider.getFileHandle === 'function'
      );
      if (typeof provider.statPath === 'function') {
        const stat = await provider.statPath(targetPath);
        if (!stat) throw _fmHttpError(404, `ファイルまたはフォルダが見つかりません: ${targetPath}`);
        const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(stat);
        const isDir = stat.kind === 'directory' || stat.kind === 'folder' || stat.isDir;
        const size = Number(stat.size || 0);
        const base = {
          created: stat.created || stat.modified || '',
          modified: stat.modified || '',
          ...(isDir ? {} : { size }),
          kind: isDir ? 'folder' : 'file',
          read_only: readOnly,
          file_lock_info: isDir ? (lockInfo ?? null) : (lockInfo || null),
          dropbox_locked: dropboxLocked,
          dropbox_lockholder: dropboxLockholder,
        };
        if (!isDir && canReadBytes && size <= _FM_MAX_BYTES) {
          try {
            const loaded = await _fmReadImageBytesAndRev(provider, targetPath);
            const info = await _fmBuildEmbedded(loaded.bytes, suffix, loaded.bytes.length);
            if (info) {
              const { _packet, ...pub } = info;
              return { ...base, ...pub };
            }
          } catch { /* return stat-only metadata if image fetch fails */ }
        }
        return base;
      }
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry) throw _fmHttpError(404, `ファイルまたはフォルダが見つかりません: ${targetPath}`);
      const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(entry.handle);
      if (entry.kind === 'directory') {
        return {
          created: '', modified: '', kind: 'folder',
          read_only: readOnly, file_lock_info: lockInfo ?? null,
          dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
        };
      }
      const stats = entry.handle?.listedStats || await _fileStats(entry.handle);
      const base = {
        created: stats.modified, modified: stats.modified, size: stats.size, kind: 'file',
        read_only: readOnly, file_lock_info: lockInfo || null,
        dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
      };
      if (canReadBytes && stats.size <= _FM_MAX_BYTES) {
        try {
          const file = await entry.handle.getFile();
          const bytes = new Uint8Array(await file.arrayBuffer());
          const info = await _fmBuildEmbedded(bytes, suffix, bytes.length);
          if (info) {
            const { _packet, ...pub } = info;
            return { ...base, ...pub };
          }
        } catch { /* return stat-only fallback */ }
      }
      return base;
    }

    async function _updateCloudFileMetaResponse(provider, body) {
      _fmInit();
      const targetPath = _normalizeFolderPath(body?.path || '');
      if (!targetPath) throw _fmHttpError(400, 'path は必須です');
      const suffix = _fmSuffix(targetPath);
      if (!_FM_IMAGE_SUFFIXES.has(suffix)) throw _fmHttpError(400, 'このファイルには編集可能な画像情報がありません');
      if (!_FM_EDITABLE_XMP_SUFFIXES.has(suffix)) throw _fmHttpError(400, 'この画像形式は画質を保ったまま情報を編集できません');
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(body || {}, 'note')) patch.note = String(body.note ?? '');
      if (Object.prototype.hasOwnProperty.call(body || {}, 'rating')) {
        const rawRating = body.rating;
        if (rawRating !== '' && rawRating !== null && rawRating !== undefined && !/^-?\d+$/.test(String(rawRating).trim())) {
          throw _fmHttpError(400, '評価は0から5で指定してください');
        }
        const n = rawRating === '' || rawRating == null ? 0 : Number(rawRating);
        if (!Number.isInteger(n) || n < 0 || n > 5) throw _fmHttpError(400, '評価は0から5で指定してください');
        patch.rating = n;
      }
      if (!Object.keys(patch).length) throw _fmHttpError(400, '変更する情報が指定されていません');
      const stat = typeof provider.statPath === 'function' ? await provider.statPath(targetPath).catch(() => null) : null;
      const readOnly = Boolean(
        stat?.read_only
        || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(targetPath, provider))
      );
      if (readOnly) throw _fmHttpError(403, '読み取り専用のファイルは編集できません', 'dropbox_read_only');
      const lockInfo = stat?.file_lock_info !== undefined
        ? stat.file_lock_info
        : (typeof window.getItemDropboxLockInfo === 'function' ? window.getItemDropboxLockInfo(targetPath, provider) : null);
      if (stat?.dropbox_locked || (lockInfo?.is_locked && lockInfo?.is_lockholder === false)) {
        throw _fmHttpError(423, 'Dropboxでロックされているファイルは編集できません', 'dropbox_locked');
      }
      const loaded = await _fmReadImageBytesAndRev(provider, targetPath);
      if (loaded.bytes.length > _FM_MAX_BYTES) throw _fmHttpError(400, '画像サイズが大きすぎるため編集できません');
      const current = await _fmBuildEmbedded(loaded.bytes, suffix, loaded.bytes.length);
      if (!current?.embedded?.editable) throw _fmHttpError(400, 'この画像形式は画質を保ったまま情報を編集できません');
      const merged = {
        ...(current.embedded.webclip || {}),
        width: current.embedded.width || 0,
        height: current.embedded.height || 0,
        note: 'note' in patch ? patch.note : (current.embedded.note || ''),
        rating: 'rating' in patch ? patch.rating : (current.embedded.rating || 0),
        creator_tool: 'Meldex',
      };
      const xmp = _fmBuildXmp(merged, current._packet);
      const nextBytes = _fmEmbedXmp(loaded.bytes, suffix, xmp);
      let writeMeta = null;
      if (typeof provider.uploadBytesConditional === 'function') {
        try {
          writeMeta = await provider.uploadBytesConditional(targetPath, nextBytes, loaded.revision);
        } catch (err) {
          if (err?.status === 409 || err?.code === 'etag_conflict' || /conflict/i.test(err?.message || '')) {
            throw _fmHttpError(409, 'ファイルが他の操作で更新されました。再読み込みしてから再試行してください', 'etag_conflict');
          }
          throw err;
        }
      } else if (loaded.handle?.createWritable) {
        const writable = await loaded.handle.createWritable();
        await writable.write(nextBytes);
        await writable.close();
      } else {
        throw _fmHttpError(500, 'この保存先では画像プロパティを書き込めません');
      }
      const updated = await _fmBuildEmbedded(nextBytes, suffix, nextBytes.length);
      const { _packet, ...pub } = updated;
      return {
        created: writeMeta?.created || stat?.created || stat?.modified || _nowIso(),
        modified: writeMeta?.modified || _nowIso(),
        size: nextBytes.length,
        kind: 'file',
        read_only: false,
        file_lock_info: lockInfo || null,
        dropbox_locked: false,
        dropbox_lockholder: '',
        ...pub,
      };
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
          { name: 'csv-sidecars', noop: source.kind !== 'directory' && !/\.csv$/i.test(payload.path), run: async () => {
            const destination = source.kind === 'file' ? await provider.statPathFresh?.(destPath) : null;
            return _relocateCsvSidecars(provider, payload.path, destPath, source.kind === 'directory', true, {
              destinationProviderId: String(destination?.meta?.id || destination?.meta?.provider_id || ''),
            });
          } },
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

    async function _allocateUniqueCopyDest(provider, destFolder, baseStem, ext, isFile, { alwaysSuffixCopy = false, takenSet = null, rejectConflict = false } = {}) {
      const folder = _normalizeFolderPath(destFolder);
      let taken = takenSet;
      if (!taken && typeof provider?.listEntries === 'function' && _supportsDirectContentHashCopy(provider)) {
        try {
          const rows = await provider.listEntries(folder);
          taken = new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase()));
        } catch (_) {
          taken = null;
        }
      }
      const makeName = counter => {
        if (!alwaysSuffixCopy && counter === 1) return isFile ? `${baseStem}${ext}` : baseStem;
        const suffix = alwaysSuffixCopy
          ? (counter === 1 ? '_copy' : `_copy${counter}`)
          : `_${counter}`;
        return isFile ? `${baseStem}${suffix}${ext}` : `${baseStem}${suffix}`;
      };
      if (taken) {
        let destName = makeName(1);
        if (rejectConflict && taken.has(destName.toLowerCase())) {
          throw Object.assign(new Error(`既に存在します: ${destName}`), { status: 409 });
        }
        for (let counter = 2; taken.has(destName.toLowerCase()); counter += 1) {
          destName = makeName(counter);
        }
        taken.add(destName.toLowerCase());
        return { destName, destPath: _joinPath(folder, destName) };
      }
      let destName = makeName(1);
      let destPath = _joinPath(folder, destName);
      if (rejectConflict && await _freshPathExists(provider, destPath)) {
        throw Object.assign(new Error(`既に存在します: ${destName}`), { status: 409 });
      }
      for (let counter = 2; await _freshPathExists(provider, destPath); counter += 1) {
        destName = makeName(counter);
        destPath = _joinPath(folder, destName);
      }
      return { destName, destPath };
    }

    const _completedDirectCopyOps = _directCopyOperationMemory.completed;
    const _publishedDirectCopyOps = _directCopyOperationMemory.published;

    async function runDirectDropboxCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options = {}) {
      const memKey = `${provider?.getVaultPath?.() || ''}|${operation}|${operationId}`;
      const memoized = _completedDirectCopyOps.get(memKey);
      if (memoized && JSON.stringify(memoized.payload) === JSON.stringify(payload)) {
        return JSON.parse(JSON.stringify(memoized.response));
      }
      // 保存済みのコピーの後処理（保護情報の更新・識別番号の登録）だけが失敗した時、同じ操作の
      // 再試行で2つ目のコピーを作らない。保存済みの控えはメモリだけに置き、通常の複製の通信を増やさない。
      const pending = _publishedDirectCopyOps.get(memKey);
      const resuming = !!pending && JSON.stringify(pending.payload) === JSON.stringify(payload);
      let destPath, destName, transaction;
      if (resuming) {
        ({ destPath, destName, transaction } = pending);
        const current = _providerObjectRevision(await provider.getMetadata(destPath));
        if (current?.id !== transaction.ownership.id
            || (source.kind !== 'directory' && current?.rev !== transaction.ownership.rev)) {
          _publishedDirectCopyOps.delete(memKey);
          throw Object.assign(new Error('保存済みのコピーが変更されたため、複製を再開できません'), { status: 409 });
        }
      } else {
        ({ destPath, destName } = await chooseDestination());
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, destPath, {
          action: 'copy-destination',
          includeDescendants: source.kind === 'directory',
        });
        transaction = await _copyPathWithIdentityTransaction(
          provider,
          payload.path,
          destPath,
          source.kind,
          { includeFormContent: options.includeFormContent === true },
        );
      }
      const ownership = transaction.ownership;
      const formContent = transaction.form_content || null;
      if (!ownership?.id || (source.kind !== 'directory' && !ownership?.rev)) {
        throw new Error('Cloud複製先のprovider identityを確認できません');
      }
      if (!resuming) {
        if (_publishedDirectCopyOps.size >= 256) {
          _publishedDirectCopyOps.delete(_publishedDirectCopyOps.keys().next().value);
        }
        _publishedDirectCopyOps.set(memKey, { payload: JSON.parse(JSON.stringify(payload)), destPath, destName, transaction });
      }
      try {
        window.dispatchEvent?.(new CustomEvent('meldex:copy-published', { detail: {
          operation_id: operationId, source_path: payload.path, new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
          ...(formContent ? { form_content: formContent } : {}),
        } }));
      } catch (error) { console.warn('[copy] 公開済みの表示通知に失敗', error); }
      if (source.kind === 'directory' || /\.csv$/i.test(payload.path)) {
        await _relocateCsvSidecars(
          provider, payload.path, destPath, source.kind === 'directory', true,
          { destinationProviderId: source.kind === 'file' ? String(ownership.id || '') : '' },
        );
      }
      await _runPathMutationHooks({
        action: 'copy', oldPath: payload.path, newPath: destPath,
        isFolder: source.kind === 'directory', operationId,
      });
      await _claimPublishedCloudIdentities(provider, destPath, source.kind, {
        publishedSnapshots: transaction.publishedSnapshots || null,
        publishedImageMeta: transaction.publishedImageMeta || null,
        manifestEntries: transaction.manifestEntries || null,
      });
      const result = {
        ok: true,
        operation_id: operationId,
        new_path: destPath,
        new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
        provider_id: ownership.id,
        provider_rev: ownership.rev,
        manifest_digest: transaction.manifest_digest || '',
      };
      const response = formContent ? { ...result, form_content: formContent } : result;
      if (_completedDirectCopyOps.size >= 256) {
        _completedDirectCopyOps.delete(_completedDirectCopyOps.keys().next().value);
      }
      _publishedDirectCopyOps.delete(memKey);
      _completedDirectCopyOps.set(memKey, { payload: JSON.parse(JSON.stringify(payload)), response: JSON.parse(JSON.stringify(response)) });
      return response;
    }

    async function runCloudIdentityCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options = {}) {
      if (!operationId) throw Object.assign(new Error('operation_id は必須です'), { status: 400 });
      const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
      if (BrowserStorageProvider && provider instanceof BrowserStorageProvider) {
        const journal = window.MeldexCloudCopyOperationJournal;
        if (!journal) throw Object.assign(new Error('Cloudファイル操作履歴を利用できません'), { status: 503 });
        return runBrowserCopyOperation(journal, provider, operation, operationId, payload, source, chooseDestination, options);
      }
      if (Boolean(provider && typeof provider._dropboxLocation === 'function')) {
        return runDirectDropboxCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options);
      }
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!journal) throw Object.assign(new Error('Cloudファイル操作履歴を利用できません'), { status: 503 });
      let formContent = null;
      const savedResult = await journal.withFlight(provider, operationId, operation, payload, async identity => {
        // Direct file copies only read the destination listing at this point.
        // A durable retry keeps its recorded path, even when this lookup fails.
        const destinationLookup = source.kind === 'file' && _supportsDirectContentHashCopy(provider)
          ? chooseDestination().then(destination => ({ destination }), error => ({ error })) : null;
        let record = await journal.load(provider, operationId, operation, payload, identity);
        if (record?.state === 'completed') return record.result;
        const resuming = !!record;
        let destPath = String(record?.intent?.destination || '');
        let destName = _basename(destPath);
        if (!record) {
          if (destinationLookup) {
            const lookup = await destinationLookup;
            if (!lookup.destination) throw lookup.error;
            ({ destPath, destName } = lookup.destination);
          } else {
            ({ destPath, destName } = await chooseDestination());
          }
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
        const stagingCandidates = proof?.staging_path ? (await _freshDirectEntries(provider, _dirname(destPath)))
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
        let claimPublishedSnapshots = null;
        let claimPublishedImageMeta = null;
        let claimManifestEntries = null;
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
                  record.intent = {
                    ...record.intent,
                    publish_proof: publishProof,
                    ...(publishProof?.direct_publish ? {
                      provider_id: String(publishProof.provider_id || ''),
                      provider_rev: String(publishProof.provider_rev || ''),
                      manifest_digest: String(publishProof.manifest_digest || ''),
                    } : {}),
                  };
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
          claimPublishedSnapshots = transaction.publishedSnapshots || null;
          claimPublishedImageMeta = transaction.publishedImageMeta || null;
          claimManifestEntries = transaction.manifestEntries || null;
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
            && !record.intent.aftercare_in_progress && !claimManifestEntries) {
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
        const coalesceAftercare = !folderCheckpoint
          && typeof _supportsDirectContentHashCopy === 'function'
          && _supportsDirectContentHashCopy(provider);
        record = await journal.runAftercare(provider, operationId, operation, payload, record, [
          { name: 'csv-sidecars', noop: source.kind !== 'directory' && !/\.csv$/i.test(payload.path), run: async () => _relocateCsvSidecars(
            provider, payload.path, destPath, source.kind === 'directory', true,
            { destinationProviderId: source.kind === 'file' ? String(ownership?.id || '') : '' },
          ) },
          { name: 'path-mutation-hooks', run: () => _runPathMutationHooks({
            action: 'copy', oldPath: payload.path, newPath: destPath,
            isFolder: source.kind === 'directory', operationId,
          }) },
          { name: 'identity-claims', run: () => _claimPublishedCloudIdentities(
            provider, destPath, source.kind, {
              publishedSnapshots: claimPublishedSnapshots,
              publishedImageMeta: claimPublishedImageMeta,
              manifestEntries: claimManifestEntries,
            },
          ) },
        ], folderCheckpoint, coalesceAftercare ? { coalesceCompletion: true } : null);
        const result = { ok: true, operation_id: operationId, new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
          provider_id: ownership.id, provider_rev: ownership.rev,
          manifest_digest: record.intent.manifest_digest || '' };
        return journal.complete(
          provider, operationId, operation, payload, result,
          ...(coalesceAftercare ? [record.intent] : []),
        );
      });
      // Keep document bytes out of the durable journal; this is a transient response.
      return formContent ? { ...savedResult, form_content: formContent } : savedResult;
    }
    if (pathname === '/outliner/duplicate' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const sourcePath = _normalizeFolderPath(body?.path || '');
      const parentDir = _dirname(sourcePath);
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(parentDir, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため複製を作成できません: ${parentDir || '/'}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const source = await _resolveEntryHandle(provider, sourcePath);
      if (!source) throw new Error(`見つかりません: ${sourcePath}`);
      const operationId = String(body?.operation_id || '').trim();
      const payload = { path: sourcePath };
      return runCloudIdentityCopyOperation(provider, 'duplicate', operationId, payload, source, async () => {
        const sourceName = _basename(sourcePath); const sourceSplit = _splitNameAndExt(sourceName);
        const allocated = await _allocateUniqueCopyDest(
          provider, parentDir, source.kind === 'file' ? sourceSplit.stem : sourceName,
          source.kind === 'file' ? sourceSplit.ext : '', source.kind === 'file',
          { alwaysSuffixCopy: true },
        );
        if (!_supportsDirectContentHashCopy(provider)) await _directoryHandle(provider, parentDir, true);
        return allocated;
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
      // 別の場所への保存・コピーでも、シートの中へトピック以外を入れない（同じフォルダ内の複製は従来どおり）。
      if (destFolder !== _normalizeFolderPath(_dirname(sourcePath))) await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(destFolder, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため保存できません: ${destFolder || '/'}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const operationId = String(body?.operation_id || '').trim();
      const payload = { path: sourcePath, new_name: newName, dest_folder: destFolder };
      return runCloudIdentityCopyOperation(provider, 'save-as', operationId, payload, source, async () => {
        if (source.kind === 'directory' || !_supportsDirectContentHashCopy(provider)) {
          await _directoryHandle(provider, destFolder, true);
        }
        return _allocateUniqueCopyDest(
          provider, destFolder, newName, source.kind === 'file' ? sourceSplit.ext : '',
          source.kind === 'file', { alwaysSuffixCopy: false },
        );
      });
    }

    if (pathname === '/outliner/copy-batch' && method === 'POST') {
      signal?.throwIfAborted();
      const provider = await _requirePwaProvider('readwrite');
      const items = body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) {
        throw Object.assign(new Error('複製する項目は1〜100件まで指定できます'), { status: 400 });
      }
      const hasExplicitDest = body?.dest_folder !== undefined && body?.dest_folder !== null;
      const defaultDestFolder = hasExplicitDest ? _normalizeFolderPath(body.dest_folder) : null;
      if (defaultDestFolder !== null && typeof window.isItemDropboxReadOnly === 'function'
          && window.isItemDropboxReadOnly(defaultDestFolder, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため複製できません: ${defaultDestFolder || '/'}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const rejectConflict = body?.conflict_policy === 'error';
      const isDropboxDirectCopy = Boolean(provider && typeof provider._dropboxLocation === 'function');
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!isDropboxDirectCopy && (!journal?.prepareBatch || !journal?.completeBatch)) {
        throw Object.assign(new Error('Cloud一括複製履歴を利用できません'), { status: 503 });
      }
      const newCopyOpId = () => (typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().replaceAll('-', '')
        : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, '0').slice(0, 32));
      const results = new Array(items.length);
      const takenByDestFolder = new Map();
      const getTakenSet = async folder => {
        const key = _normalizeFolderPath(folder);
        if (takenByDestFolder.has(key)) return takenByDestFolder.get(key);
        await _directoryHandle(provider, key, true);
        let set = null;
        if (typeof provider.listEntries === 'function') {
          try {
            const rows = await provider.listEntries(key);
            set = new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase()));
          } catch (_) { set = null; }
        }
        takenByDestFolder.set(key, set);
        return set;
      };
      // Warm source parent listings when >=2 items come from the same parent folder.
      if (typeof provider.listEntries === 'function' && provider._metaCache instanceof Map) {
        const missingSourceParents = new Map();
        for (const item of items) {
          const src = _normalizeFolderPath(item?.path || '');
          if (src && !provider._metaCache.has(src)) {
            const parent = _dirname(src);
            missingSourceParents.set(parent, (missingSourceParents.get(parent) || 0) + 1);
          }
        }
        await Promise.all(
          [...missingSourceParents.entries()]
            .filter(([, count]) => count >= 2)
            .map(([parent]) => provider.listEntries(parent).catch(() => null)),
        );
      }
      const resolvedItems = [];
      const batchJournalEntries = [];
      for (let index = 0; index < items.length; index += 1) {
        const raw = items[index] || {};
        const sourcePath = _normalizeFolderPath(raw.path || '');
        if (!sourcePath) {
          results[index] = { ok: false, path: raw.path || '', status: 400, detail: '複製元が指定されていません' };
          continue;
        }
        const destFolder = raw.dest_folder !== undefined
          ? _normalizeFolderPath(raw.dest_folder)
          : (defaultDestFolder !== null ? defaultDestFolder : _dirname(sourcePath));
        if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(destFolder, provider)) {
          results[index] = { ok: false, path: sourcePath, status: 403, detail: `Dropboxの閲覧専用フォルダのため複製できません: ${destFolder || '/'}` };
          continue;
        }
        try {
          const cachedMeta = provider._metaCache instanceof Map ? provider._metaCache.get(sourcePath) : null;
          const source = cachedMeta
            ? { kind: cachedMeta['.tag'] === 'folder' ? 'directory' : 'file', path: sourcePath }
            : await _resolveEntryHandle(provider, sourcePath);
          if (!source) throw Object.assign(new Error(`見つかりません: ${sourcePath}`), { status: 404 });
          if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) {
            throw Object.assign(new Error('フォルダ自身の中には複製できません'), { status: 400 });
          }
          // 別の場所へのコピーでも、シートの中へトピック以外を入れない（同じフォルダ内の複製は従来どおり）。
          if (destFolder !== _dirname(sourcePath)) await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
          const operationId = String(raw.operation_id || newCopyOpId()).trim();
          const sourceName = _basename(sourcePath);
          const sourceSplit = _splitNameAndExt(sourceName);
          const customStem = raw.new_name ? _validateItemName(String(raw.new_name).trim(), 'new_name') : '';
          const sameFolder = destFolder === _dirname(sourcePath) && !customStem;
          const takenSet = await getTakenSet(destFolder);
          const { destName, destPath } = await _allocateUniqueCopyDest(
            provider, destFolder,
            customStem || (source.kind === 'file' ? sourceSplit.stem : sourceName),
            source.kind === 'file' ? sourceSplit.ext : '',
            source.kind === 'file',
            { alwaysSuffixCopy: sameFolder, takenSet, rejectConflict },
          );
          const payload = { path: sourcePath, dest_folder: destFolder, ...(customStem ? { new_name: customStem } : {}) };
          const intent = {
            source: sourcePath, destination: destPath, kind: source.kind,
            provider_id: '', provider_rev: '', manifest_digest: '', aftercare_completed: [],
          };
          batchJournalEntries.push({ operationId, payload, intent });
          resolvedItems.push({ index, sourcePath, destFolder, destName, destPath, kind: source.kind, operationId, payload, intent });
        } catch (prepErr) {
          results[index] = {
            ok: false, path: sourcePath, status: Number(prepErr?.status) || 500,
            detail: prepErr?.message || '複製の準備に失敗しました',
          };
        }
      }
      if (!resolvedItems.length) {
        const failed = results.filter(row => !row?.ok);
        return { ok: false, results, failed };
      }
      const batchWriteSession = {};
      const preparedBatch = isDropboxDirectCopy
        ? { completed: new Map(), prepared: new Map() }
        : await journal.prepareBatch(provider, 'copy-batch', batchJournalEntries, batchWriteSession);
      const pendingItems = [];
      const storeReads = new Map();
      for (const item of resolvedItems) {
        if (preparedBatch.completed.has(item.operationId)) {
          results[item.index] = { ok: true, path: item.sourcePath, value: preparedBatch.completed.get(item.operationId) };
          continue;
        }
        const stored = preparedBatch.prepared.get(item.operationId);
        if (stored?.intent?.destination) {
          item.destPath = String(stored.intent.destination);
          item.destName = _basename(item.destPath);
          item.intent = stored.intent;
        }
        try {
          await window.MeldexFileLockStore?.requireUnlocked?.(provider, item.destPath, {
            action: 'copy-destination', includeDescendants: item.kind === 'directory', storeReads,
          });
        } catch (error) {
          results[item.index] = { ok: false, path: item.sourcePath, status: Number(error?.status) || 500,
            detail: error?.message || '複製先の編集ロックを確認できません' };
          continue;
        }
        pendingItems.push(item);
      }
      // Classify items into server-side batch copyable (binaries & plain folders) vs identity text/mixed folders.
      const directBatchCalls = [];
      const transactionItems = [];
      const canBatchServerSide = _supportsDirectContentHashCopy(provider) && typeof provider.copyPathsBatch === 'function';
      if (canBatchServerSide) {
        await Promise.all(pendingItems.map(async item => {
          if (item.kind === 'file') {
            if (_isIdentityTextPath(item.destPath)) transactionItems.push(item);
            else directBatchCalls.push(item);
            return;
          }
          try {
            const manifest = await _boundedCloudFolderManifest(provider, item.sourcePath);
            if (manifest.some(row => row.kind !== 'directory' && _isIdentityTextPath(row.path))) {
              transactionItems.push(item);
            } else {
              directBatchCalls.push(item);
            }
          } catch (manifestErr) {
            item.earlyError = manifestErr;
            transactionItems.push(item);
          }
        }));
      } else {
        transactionItems.push(...pendingItems);
      }
      const executed = new Map();
      if (directBatchCalls.length === 1) {
        transactionItems.push(directBatchCalls[0]);
      } else if (directBatchCalls.length >= 2) {
        const batchRows = await provider.copyPathsBatch(
          directBatchCalls.map(item => ({ from_path: item.sourcePath, to_path: item.destPath })),
          { autorename: false, createParent: false, perEntryAccessErrors: true },
        );
        await Promise.all(directBatchCalls.map(async (item, idx) => {
          const row = batchRows[idx];
          if (!row?.ok) {
            executed.set(item.operationId, { ok: false, error: row?.error || new Error('一括コピーに失敗しました') });
            return;
          }
          const ownership = _providerObjectRevision(row.metadata || null);
          if (item.kind === 'directory') {
            const proof = await _cloudFolderIdentityProof(provider, item.destPath, null, ownership);
            const publishedImageMeta = new Map();
            for (const entry of proof.manifest || []) {
              if (entry.kind !== 'directory' && entry.meta && /\.(?:apng|jpe?g|png|webp)$/i.test(entry.path)) {
                publishedImageMeta.set(entry.path, entry.meta);
              }
            }
            executed.set(item.operationId, {
              ok: true, ownership, manifest_digest: proof.manifest_digest,
              publishedImageMeta, manifestEntries: proof.manifest,
            });
          } else {
            executed.set(item.operationId, {
              ok: true, ownership, manifest_digest: '',
              publishedImageMeta: row.metadata ? new Map([[item.destPath, row.metadata]]) : null,
            });
          }
        }));
      }
      let nextTx = 0;
      const txWorker = async () => {
        while (nextTx < transactionItems.length) {
          const item = transactionItems[nextTx++];
          if (item.earlyError) {
            executed.set(item.operationId, { ok: false, error: item.earlyError });
            continue;
          }
          try {
            const tx = await _copyPathWithIdentityTransaction(provider, item.sourcePath, item.destPath, item.kind, {});
            executed.set(item.operationId, {
              ok: true,
              ownership: tx.ownership,
              manifest_digest: tx.manifest_digest || '',
              publishedSnapshots: tx.publishedSnapshots || null,
              publishedImageMeta: tx.publishedImageMeta || null,
              manifestEntries: tx.manifestEntries || null,
            });
          } catch (txErr) {
            executed.set(item.operationId, { ok: false, error: txErr });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, transactionItems.length) }, txWorker));
      const completionEntries = [];
      let nextAftercare = 0;
      const aftercareWorker = async () => {
        while (nextAftercare < pendingItems.length) {
          const item = pendingItems[nextAftercare++];
          const outcome = executed.get(item.operationId);
          if (!outcome?.ok) {
            const err = outcome?.error;
            results[item.index] = {
              ok: false, path: item.sourcePath, status: Number(err?.status) || 500,
              detail: err?.message || '複製に失敗しました',
            };
            continue;
          }
          window.dispatchEvent?.(new CustomEvent('meldex:copy-published', { detail: {
            operation_id: item.operationId, source_path: item.sourcePath, new_path: item.destPath,
            new_name: item.kind === 'file' ? _splitNameAndExt(item.destName).stem : item.destName,
          } }));
          try {
            if (item.kind === 'directory' || /\.csv$/i.test(item.sourcePath)) {
              await _relocateCsvSidecars(provider, item.sourcePath, item.destPath, item.kind === 'directory', true, {
                destinationProviderId: item.kind === 'file' ? String(outcome.ownership?.id || '') : '',
              });
            }
            await _runPathMutationHooks({
              action: 'copy', oldPath: item.sourcePath, newPath: item.destPath,
              isFolder: item.kind === 'directory', operationId: item.operationId,
            });
            await _claimPublishedCloudIdentities(provider, item.destPath, item.kind, {
              publishedSnapshots: outcome.publishedSnapshots,
              publishedImageMeta: outcome.publishedImageMeta,
              manifestEntries: outcome.manifestEntries,
            });
            const value = {
              ok: true,
              operation_id: item.operationId,
              new_path: item.destPath,
              new_name: item.kind === 'file' ? _splitNameAndExt(item.destName).stem : item.destName,
              provider_id: outcome.ownership.id,
              provider_rev: outcome.ownership.rev,
              manifest_digest: outcome.manifest_digest || '',
            };
            const finalIntent = {
              ...item.intent,
              provider_id: outcome.ownership.id,
              provider_rev: outcome.ownership.rev,
              manifest_digest: outcome.manifest_digest || '',
              publish_proof: {
                provider_id: outcome.ownership.id,
                provider_rev: outcome.ownership.rev || '',
                manifest_digest: outcome.manifest_digest || '',
                direct_publish: true,
              },
              aftercare_required: ['csv-sidecars', 'path-mutation-hooks', 'identity-claims'],
              aftercare_completed: ['csv-sidecars', 'path-mutation-hooks', 'identity-claims'],
            };
            completionEntries.push({ operationId: item.operationId, payload: item.payload, intent: finalIntent, result: value });
            results[item.index] = { ok: true, path: item.sourcePath, value };
          } catch (afterErr) {
            results[item.index] = {
              ok: false, path: item.sourcePath, status: Number(afterErr?.status) || 500,
              detail: afterErr?.message || '複製後の関連データ更新に失敗しました',
            };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, pendingItems.length) }, aftercareWorker));
      if (!isDropboxDirectCopy && completionEntries.length) {
        await journal.completeBatch(provider, 'copy-batch', completionEntries);
      }
      const failed = results.filter(row => !row?.ok);
      return { ok: !failed.length, results, failed };
    }
/* gb-data-access-dropbox-fileops move-route continuation. */
    const statMovePath = (provider, path) => provider.statPathFresh?.(path, { skipMissingGuard: true });
    // Old paths of these objects are read through the identity-bound alias:
    // notes, media opened by file URL, and folders whose children resolve
    // through the folder ID. Other types keep synchronous reference updates.
    const DEFERRED_REFERENCE_FILE = /\.(txt|png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac)$/i;
    const canDeferMoveReferences = (path, kind) => kind === 'directory'
      || (kind === 'file' && (/\.md$/i.test(String(path || '')) || DEFERRED_REFERENCE_FILE.test(String(path || ''))));
    // A folder defers only when one recursive Dropbox page proves that every
    // descendant file is a deferrable type. More pages, a failed listing or
    // an unsupported provider keep the synchronous update.
    async function folderAllowsDeferredReferences(provider, folderPath) {
      if (typeof provider?.listFolderTreeOnce !== 'function') return false;
      try {
        const listed = await provider.listFolderTreeOnce(folderPath);
        return listed?.complete === true && Array.isArray(listed.entries)
          && listed.entries.every(entry => entry?.kind === 'directory'
            || (entry?.kind === 'file' && DEFERRED_REFERENCE_FILE.test(String(entry.path || ''))));
      } catch {
        return false;
      }
    }
    const movedEntryName = (path, kind) => (kind === 'directory' ? _basename(path) : _splitNameAndExt(_basename(path)).stem);

    function pendingMoveFollowUp(intent) {
      const pending = ['references'];
      if (intent.alias_publication_pending === true) pending.unshift('path-alias');
      return pending;
    }

    const changedMoveLocation = () => Object.assign(new Error('参照更新中に移動先が変更されました'), {
      status: 409, meldexCode: 'move_reference_location_changed',
    });

    async function mapMoveChunks(rows, mapper) {
      const results = [];
      for (let index = 0; index < rows.length; index += 4) {
        results.push(...await Promise.allSettled(rows.slice(index, index + 4).map(mapper)));
      }
      return results;
    }

    async function verifyMovePlans(plans) {
      const checks = await mapMoveChunks(plans, plan => plan.verify());
      const failure = checks.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }

    async function deferredMovePlan(provider, selected) {
      const { source, destination, provider_id: providerId, alias_scope: scope } = selected.intent;
      const kind = selected.intent.kind === 'directory' ? 'directory' : 'file';
      const alias = window.MeldexCloudPathAlias;
      const workspaceGeneration = provider._folderSnapshotGeneration;
      const locate = () => provider.resolveFileIdentity(providerId, destination, { kind });
      // 移動元が空いたかの確認は、今の場所の確認と互いの結果を使わない。待ち合わせず同時に問い合わせる。
      const sourceNow = statMovePath(provider, source);
      sourceNow?.catch?.(() => {});
      const currentPath = _normalizeFolderPath(await locate());
      if (!currentPath || await alias.scopeForMove(provider, source, currentPath) !== scope) throw changedMoveLocation();
      const mappings = [];
      for (const path of new Set([source, destination])) {
        if (path === currentPath || await (path === source ? sourceNow : statMovePath(provider, path))) continue;
        if (await alias.hasDifferentIdentity(provider, path, providerId)) continue;
        mappings.push({ oldPath: path, newPath: currentPath, isFolder: kind === 'directory' });
      }
      // 保存先の切り替えだけは通信なしで確かめられる。直前に場所を確かめた直後で、間に書き換えが無い時に使う。
      const checkWorkspace = () => {
        if (workspaceGeneration !== provider._folderSnapshotGeneration) throw changedMoveLocation();
      };
      // 今の場所と旧パスが空いていることは、どちらも同じ時点の確認で足りる。1つずつ待たず同時に問い合わせる。
      const verifyMoveLocation = async () => {
        checkWorkspace();
        const [located, ...occupied] = await Promise.all([
          locate(), ...mappings.map(({ oldPath }) => statMovePath(provider, oldPath)),
        ]);
        if (_normalizeFolderPath(located) !== currentPath || occupied.some(Boolean)) throw changedMoveLocation();
        checkWorkspace();
      };
      return { selected, mappings, verify: verifyMoveLocation, checkWorkspace };
    }

    // A single same-scope file move can return as soon as Dropbox confirms the
    // physical move. Its remaining path updates run here, bound to the file's
    // current location: an immediate Undo/Redo maps every endpoint of this
    // operation to wherever the provider identity is now, so retries converge.
    async function runDeferredMoveAftercare(provider, plan, { verified = false, aliasesVerifyAfter = false, deferStoredPaths = false } = {}) {
      const providerId = String(plan.selected.intent.provider_id || '');
      const operationId = plan.selected.operation_id;
      // 計画を作った時に場所を確かめたばかりで、まだ何も書き換えていなければ、同じ確認を繰り返さない
      // （以前は1回の後処理で同じファイルの場所を最大5回確かめ、Dropboxでは1回ごとに約1秒待っていた）。
      if (verified) plan.checkWorkspace();
      else await plan.verify();
      for (const { oldPath, newPath } of plan.mappings) {
        const failures = [];
        const event = { action: 'move', oldPath, newPath, isFolder: false };
        await Promise.all([
          _runPostMutationStep(failures, 'csv-sidecars', () =>
            _relocateCsvSidecars(provider, oldPath, newPath, false, false, { recovering: true })),
          deferStoredPaths ? null : _runPostMutationStep(failures, 'stored-paths', () => (typeof _rewriteStoredPathsForProvider === 'function'
            ? _rewriteStoredPathsForProvider(provider, oldPath, newPath, false)
            : Promise.resolve(_rewriteStoredPaths(oldPath, newPath, false)))),
          _runPathMutationHooksSafe({ ...event, providerId, operationId }, failures),
          typeof _resumeBoundAnnotationMove !== 'function' ? null : _runPostMutationStep(failures, 'annotations', () =>
            _resumeBoundAnnotationMove(provider, { ...event, providerId, providerRev: plan.selected.intent.provider_rev,
              checkWorkspace: plan.checkWorkspace })),
        ]);
        if (failures.length) {
          throw Object.assign(new Error('移動後の関連データを更新できませんでした'), {
            status: 409, meldexCode: 'move_aftercare_incomplete', warnings: failures,
          });
        }
      }
      // 続けて旧パスの対応表を書く時は、その記録の直前に新しい場所の中身と旧パスが空いていることを
      // 改めて確かめる。同じ確認をここで重ねない（保存先の切り替えだけは通信なしで確かめる）。
      if (aliasesVerifyAfter) plan.checkWorkspace();
      else await plan.verify();
    }

    // Lock and protection hooks write independent management documents. On
    // the response path of a deferred move they run side by side instead of
    // one Dropbox round trip after another.
    async function runPathHooksTogether(event, warnings) {
      const hooks = window.__MeldexPwaPathMutationHooks;
      if (!Array.isArray(hooks)) return _runPathMutationHooksSafe(event, warnings);
      const settled = await Promise.allSettled([...hooks].map(hook => Promise.resolve().then(() => hook(event))));
      const errors = settled.filter(row => row.status === 'rejected').map(row => row.reason);
      if (errors.length) {
        console.warn('[cloud-move] パス変更後の保護メタデータ更新に失敗しました', errors);
        warnings.push({ stage: 'path-mutation-hooks', message: 'パス変更後の保護メタデータ更新に失敗しました', code: '' });
      }
    }

    function moveCompletion(plan, relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false }) {
      const { source, destination, provider_id: providerId, provider_rev: revision } = plan.selected.intent;
      const kind = plan.selected.intent.kind === 'directory' ? 'directory' : 'file';
      const operationId = plan.selected.operation_id;
      return {
        operationId,
        payload: { path: source, destination, kind, provider_id: providerId,
          provider_rev: revision, aftercare_completed: [] },
        result: { ok: true, operation_id: operationId, new_path: destination, provider_id: providerId,
          new_name: movedEntryName(destination, kind), file_id: _fnvFileId(destination), relocate },
      };
    }

    async function finishDeferredMoveReferences(provider, journal, selected, related = []) {
      const group = selected.intent.reference_batch_id;
      const candidates = group ? await journal.listMoveReferenceBatch(provider, group) : [selected];
      if (!group && selected.intent.aftercare_deferred && selected.intent.kind === 'file'
          && typeof _rewriteStoredPathsBatchForProvider === 'function' && typeof journal.completeBatch === 'function') {
        const occupied = new Set([selected.intent.source, selected.intent.destination].map(path => path.toLowerCase()));
        const identities = new Set([selected.intent.provider_id]);
        for (const record of related) {
          const intent = record.intent;
          if (record.operation_id === selected.operation_id || record.state !== 'prepared'
              || intent.kind !== 'file' || intent.reference_batch_id
              || intent.reference_rewrite_pending !== true || intent.aftercare_deferred !== true
              || intent.alias_scope !== selected.intent.alias_scope || identities.has(intent.provider_id)) continue;
          const paths = [intent.source, intent.destination].map(path => path.toLowerCase());
          if (paths.some(path => occupied.has(path))) continue;
          paths.forEach(path => occupied.add(path));
          identities.add(intent.provider_id);
          candidates.push(record);
        }
      }
      const checks = await mapMoveChunks(candidates, record => deferredMovePlan(provider, record));
      const plans = checks.filter(result => result.status === 'fulfilled').map(result => result.value);
      if (!plans.length || (!group && !plans.some(plan => plan.selected.operation_id === selected.operation_id))) {
        throw checks[0]?.reason || changedMoveLocation();
      }
      const plansByPath = new Map();
      const mappings = [];
      const aliases = new Map();
      for (const plan of plans) {
        const providerId = plan.selected.intent.provider_id;
        for (const mapping of plan.mappings) {
          const key = mapping.oldPath.toLowerCase();
          const previous = plansByPath.get(key);
          if (previous && (previous.selected.intent.provider_id !== providerId
              || !previous.mappings.some(edge => edge.oldPath === mapping.oldPath && edge.newPath === mapping.newPath))) {
            throw changedMoveLocation();
          }
          if (!previous) {
            plansByPath.set(key, plan);
            mappings.push(mapping);
          }
          if (plan.selected.intent.alias_publication_pending === true) aliases.set(key, { ...mapping, providerId });
        }
      }
      // 計画を作る時に、全件の今の場所と旧パスが空いていることを確かめたばかり（まだ何も書き換えていない）。
      let verifiedSinceWrite = true;
      // 旧パスの対応表は、記録する直前に旧パスが空いていて新しい場所に同じファイルがあることを1件ずつ確かめる。
      // 1件の移動で全ての旧パスを記録する時は、それが後処理の後の場所確認を兼ねる。
      const combinedSingles = !group && plans.length > 1;
      if (combinedSingles) {
        // Distinct files can share one folder-link update, alias publication
        // and scan of referring documents.
        for (const plan of plans) {
          await runDeferredMoveAftercare(provider, plan, { deferStoredPaths: true });
        }
        await verifyMovePlans(plans);
        await _rewriteStoredPathsBatchForProvider(provider, mappings);
        verifiedSinceWrite = false;
      }
      const aliasesCoverPlan = plans.length === 1 && plans[0].mappings.length > 0
        && plans[0].mappings.every(mapping => aliases.has(mapping.oldPath.toLowerCase()));
      let aliasesVerifyLocation = false;
      if (!group && !combinedSingles && plans[0].selected.intent.aftercare_deferred === true) {
        await runDeferredMoveAftercare(provider, plans[0], { verified: plans.length === 1, aliasesVerifyAfter: aliasesCoverPlan });
        // 後処理は書き換えの後に場所を確かめ直してから戻る（対応表の記録が確かめる時を除く）
        verifiedSinceWrite = plans.length === 1 && !aliasesCoverPlan;
        aliasesVerifyLocation = aliasesCoverPlan;
      }
      if (aliases.size) {
        if (verifiedSinceWrite || aliasesVerifyLocation) plans.forEach(plan => plan.checkWorkspace());
        else await verifyMovePlans(plans);
        let published;
        try {
          published = await window.MeldexCloudPathAlias.recordBatch(provider, [...aliases.values()]);
        } catch (error) {
          // 後処理の間にファイルが別の場所へ動いた時は、以前と同じ「移動先が変更された」として扱う
          if (aliasesVerifyLocation && error?.meldexCode === 'alias_identity_unproven') throw changedMoveLocation();
          throw error;
        }
        if (published?.count !== aliases.size) throw changedMoveLocation();
      }
      const verifyMoveLocation = paths => {
        if ((!group && !combinedSingles) || !paths?.length) return verifyMovePlans(plans);
        const affected = new Set(paths.map(path => plansByPath.get(path.toLowerCase())));
        if (affected.has(undefined)) throw changedMoveLocation();
        return verifyMovePlans([...affected]);
      };
      const relocate = await _relocateReferencesBatch(provider, mappings, { pathAliases: true, verifyMoveLocation });
      if (relocate.failed_count) throw Object.assign(new Error('移動後の参照更新が残っています'), {
        status: 409, meldexCode: 'move_reference_update_incomplete',
      });
      await verifyMovePlans(plans);
      if (!group && !combinedSingles) {
        const entry = moveCompletion(plans[0], relocate);
        return journal.complete(provider, entry.operationId, 'cloud-file-move', entry.payload, entry.result);
      }
      const entries = plans.map((plan, index) => moveCompletion(plan, index ? undefined : relocate));
      const completed = await journal.completeBatch(provider, 'cloud-file-move', entries);
      const requested = completed.get(selected.operation_id);
      return { ok: false, ...requested, completed_operation_ids: [...completed.keys()] };
    }

    if (method === 'POST' && pathname === '/outliner/move-aftercare') {
      signal?.throwIfAborted();
      const provider = await _requirePwaProvider('readwrite');
      const operationId = String(body?.operation_id || '').trim();
      if (!/^[a-f0-9]{32}$/.test(operationId)) throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!journal?.find || !journal?.load || !journal?.updateIntent || !journal?.complete) {
        throw Object.assign(new Error('Cloud移動の復旧契約を利用できません'), { status: 503 });
      }
      const recoveryLockScope = await journal.scope(provider, 'cloud-file-move');
      const pending = await journal.find(provider, operationId, 'cloud-file-move');
      if (pending?.state === 'completed') return pending.result;
      const scheduleReferenceRecovery = () => {
        const runReferences = async () => {
          const selected = await journal.find(provider, operationId, 'cloud-file-move');
          if (!selected || selected.intent.reference_rewrite_pending !== true) {
            throw Object.assign(new Error('参照更新の復旧記録が見つかりません'), { status: 409 });
          }
          let related = [];
          if (selected.intent.aftercare_deferred === true && !selected.intent.reference_batch_id
              && Array.isArray(body?.related_operation_ids) && journal.snapshot) {
            const ids = new Set(body.related_operation_ids.slice(0, 5).filter(id => /^[a-f0-9]{32}$/.test(id)));
            const snapshot = ids.size ? await journal.snapshot(provider, 'cloud-file-move') : null;
            related = (snapshot?.prepared || []).filter(record => ids.has(record.operation_id));
          }
          return finishDeferredMoveReferences(provider, journal, selected, related);
        };
        // Reference documents are compared and saved by revision. Keep long
        // reference work outside the physical move lock so Undo can move again.
        const referenceLock = `meldex:cloud-move-reference:${recoveryLockScope}`;
        return globalThis.navigator?.locks?.request
          ? globalThis.navigator.locks.request(referenceLock, { mode: 'exclusive' }, runReferences)
          : runReferences();
      };
      if (pending?.intent?.reference_rewrite_pending === true) return scheduleReferenceRecovery();
      let hasDeferredReferenceWork = false;
      let finishReferencesOutsideMoveLock = null;
      const runRecovery = async () => {
      const selected = globalThis.navigator?.locks?.request
        ? await journal.find(provider, operationId, 'cloud-file-move') : pending;
      if (selected?.state === 'completed') return selected.result;
      if (selected?.intent?.reference_rewrite_pending === true) {
        hasDeferredReferenceWork = true;
        return null;
      }
      if (!['prepared', 'awaiting_proof'].includes(selected?.state)
          || !selected?.intent?.source || !selected.intent.destination || !selected.intent.provider_id) {
        throw Object.assign(new Error('移動の永続意図が不完全です'), { status: 409 });
      }
      const sourcePath = _normalizeFolderPath(selected.intent.source);
      const destPath = _normalizeFolderPath(selected.intent.destination);
      const kind = selected.intent.kind === 'directory' ? 'directory' : 'file';
      const payload = { path: sourcePath, destination: destPath, kind,
        provider_id: String(selected.intent.provider_id), provider_rev: String(selected.intent.provider_rev || ''), aftercare_completed: [] };
      const record = await journal.load(provider, operationId, 'cloud-file-move', payload);
      if (record?.state === 'completed') return record.result;
      if (!record?.intent) throw Object.assign(new Error('移動の復旧記録が見つかりません'), { status: 409 });
      const sourceNow = await statMovePath(provider, sourcePath);
      const destinationNow = await statMovePath(provider, destPath);
      const destinationId = String(destinationNow?.meta?.id || destinationNow?.meta?.provider_id || '');
      if (sourceNow || !destinationNow || destinationNow.kind !== kind || destinationId !== String(selected.intent.provider_id)) {
        throw Object.assign(new Error('移動済みファイルのprovider identityを確認できません'), { status: 409, meldexCode: 'move_identity_unproven' });
      }
      const mapping = { oldPath: sourcePath, newPath: destPath, isFolder: kind === 'directory' };
      if (typeof window.MeldexCloudPathAlias?.record !== 'function') {
        throw Object.assign(new Error('Cloud移動の旧パス互換台帳を利用できません'), { status: 503 });
      }
      await window.MeldexCloudPathAlias.record(provider, {
        oldPath: sourcePath, newPath: destPath, providerId: destinationId, isFolder: kind === 'directory',
      });
      let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      const fastAftercare = [
        { name: 'csv-sidecars', run: () => _relocateCsvSidecars(provider, sourcePath, destPath, kind === 'directory', false, { recovering: true }) },
        { name: 'stored-paths', run: () => (typeof _rewriteStoredPathsForProvider === 'function'
          ? _rewriteStoredPathsForProvider(provider, sourcePath, destPath, kind === 'directory')
          : Promise.resolve(_rewriteStoredPaths(sourcePath, destPath, kind === 'directory'))) },
        ...(kind === 'file' && typeof _resumeBoundAnnotationMove === 'function' ? [{
          name: 'annotations', run: () => _resumeBoundAnnotationMove(provider, {
            ...mapping, providerId: destinationId, providerRev: selected.intent.provider_rev,
          }),
        }] : []),
        { name: 'path-mutation-hooks', run: async () => {
          const warnings = [];
          await _runPathMutationHooksSafe({ action: 'move', ...mapping, providerId: destinationId, operationId }, warnings);
          if (warnings.length) throw new Error('移動後の関連データを更新できませんでした');
        } },
      ];
      const allStepNames = [...fastAftercare.map(step => step.name), 'references'];
      const completed = new Set(record.intent.aftercare_completed || []);
      const previouslyCompleted = completed.size;
      const saveCheckpoint = async () => {
        if (completed.size <= previouslyCompleted) return;
        const intent = { ...record.intent, aftercare_required: allStepNames,
          aftercare_completed: [...completed] };
        delete intent.aftercare_in_progress;
        try { await journal.updateIntent(provider, operationId, 'cloud-file-move', payload, intent); }
        catch (checkpointError) { console.warn('[cloud-move-aftercare] checkpoint failed', checkpointError); }
      };
      try {
        for (const step of fastAftercare) {
          if (completed.has(step.name)) continue;
          await step.run();
          completed.add(step.name);
        }
      } catch (error) {
        await saveCheckpoint();
        throw error;
      }
      if (completed.has('references')) {
        return journal.complete(provider, operationId, 'cloud-file-move', payload, {
          ok: true, operation_id: operationId, new_path: destPath, provider_id: destinationId, relocate,
          recovered: true, aftercare_completed: [...completed],
        });
      }
      finishReferencesOutsideMoveLock = async () => {
        try {
          const destCheck = await statMovePath(provider, destPath);
          const destCheckId = String(destCheck?.meta?.id || destCheck?.meta?.provider_id || '');
          if (!destCheck || destCheckId !== destinationId) {
            throw Object.assign(new Error('参照更新中に移動先が変更されました'), { status: 409, meldexCode: 'move_reference_location_changed' });
          }
          relocate = await _relocateReferences(provider, sourcePath, destPath, kind === 'directory', { pathAliases: true });
          if (relocate.failed_count) throw Object.assign(new Error('移動後の参照更新が残っています'), { status: 409 });
          completed.add('references');
          return journal.complete(provider, operationId, 'cloud-file-move', payload, {
            ok: true, operation_id: operationId, new_path: destPath, provider_id: destinationId, relocate,
            recovered: true, aftercare_completed: [...completed],
          });
        } catch (refError) {
          await saveCheckpoint();
          throw refError;
        }
      };
      return null;
      };
      const lockName = `meldex:cloud-file-move:${recoveryLockScope || 'recovery'}`;
      const recovered = globalThis.navigator?.locks?.request
        ? await globalThis.navigator.locks.request(lockName, { mode: 'exclusive' }, runRecovery)
        : await runRecovery();
      if (hasDeferredReferenceWork) return scheduleReferenceRecovery();
      if (finishReferencesOutsideMoveLock) {
        const referenceLock = `meldex:cloud-move-reference:${recoveryLockScope || 'recovery'}`;
        return globalThis.navigator?.locks?.request
          ? globalThis.navigator.locks.request(referenceLock, { mode: 'exclusive' }, finishReferencesOutsideMoveLock)
          : finishReferencesOutsideMoveLock();
      }
      return recovered;
    }
    if (method === 'POST' && ['/outliner/move', '/outliner/move-batch'].includes(pathname)) {
      signal?.throwIfAborted();
      const provider = await _requirePwaProvider('readwrite');
      const destFolder = _normalizeFolderPath(body?.dest_folder || '');
      if (pathname === '/outliner/move') {
        // Protected production paths are rejected before the destination or
        // move journal is consulted (batch items keep per-item results below).
        const guardedPath = _normalizeFolderPath(body?.path || '');
        _rejectProductionStructureMutation(guardedPath, '移動');
        if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(guardedPath)) {
          throw new Error('制作管理の管理リストトピックの配置は変更できません');
        }
      }
      const rejectConflict = body?.conflict_policy === 'error';
      const isDropboxFastMove = Boolean(provider && typeof provider._dropboxLocation === 'function');
      if (isDropboxFastMove) {
        const FAST_DOC_RE = /\.(?:md|mel-[a-z0-9-]+|scriptnote\.json|scenario\.json)$/i;
        const FAST_CSV_RE = /\.csv$/i;
        const zeroRelocate = () => ({ rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false });
        const requestedOperationId = String(body?.operation_id || '').trim();
        if (requestedOperationId && !/^[a-f0-9]{32}$/.test(requestedOperationId)) {
          throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
        }
        const newFastOperationId = () => {
          if (requestedOperationId && pathname === '/outliner/move') return requestedOperationId;
          if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID().replaceAll('-', '');
          return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, '0').slice(0, 32);
        };
        const sourceChanged = '選択した項目が同じ場所の別の項目に置き換わりました。一覧を読み直してください';
        const requireExpectedSource = (expected, current) => {
          if (expected && expected !== current) {
            throw Object.assign(new Error(sourceChanged), { status: 409, meldexCode: 'move_expected_provider_mismatch' });
          }
        };
        const dropboxCanonicalKey = (rawPath) => {
          try {
            const loc = provider._dropboxLocation(rawPath);
            return `${loc?.namespaceKind || 'home'}|${String(loc?.path || '').toLowerCase()}`;
          } catch (_) {
            return '';
          }
        };
        const findCachedDropboxMeta = (itemPath) => {
          if (!(provider._metaCache instanceof Map)) return undefined;
          if (provider._metaCache.has(itemPath)) return provider._metaCache.get(itemPath);
          const targetKey = dropboxCanonicalKey(itemPath);
          if (!targetKey) return undefined;
          for (const [k, v] of provider._metaCache.entries()) {
            if (dropboxCanonicalKey(k) === targetKey) return v;
          }
          return undefined;
        };
        const findCachedListRows = (folderPath) => {
          if (typeof provider._cachedListEntries === 'function') {
            try {
              const rows = provider._cachedListEntries(folderPath);
              if (Array.isArray(rows)) return rows;
            } catch (_) {}
          }
          if (provider._listCache instanceof Map) {
            if (provider._listCache.has(folderPath)) {
              const cached = provider._listCache.get(folderPath);
              const rows = Array.isArray(cached) ? cached : cached?.entries;
              if (Array.isArray(rows)) return rows;
            }
            const targetKey = dropboxCanonicalKey(folderPath);
            if (targetKey) {
              for (const [k, cached] of provider._listCache.entries()) {
                if (dropboxCanonicalKey(k) !== targetKey) continue;
                const rows = Array.isArray(cached) ? cached : cached?.entries;
                if (Array.isArray(rows)) return rows;
              }
            }
          }
          return null;
        };
        const cachedDropboxSource = (itemPath, expectedId) => {
          const meta = findCachedDropboxMeta(itemPath);
          if (!meta || !meta.id || (meta['.tag'] !== 'folder' && !meta.rev)) return undefined;
          if (expectedId && String(meta.id) !== expectedId) return undefined;
          return {
            kind: meta['.tag'] === 'folder' ? 'directory' : 'file',
            path: itemPath,
            meta,
          };
        };
        const hasCachedDestConflict = (folderPath, childName) => {
          const needle = String(childName || '').toLowerCase();
          if (!needle) return false;
          if (typeof provider._hasListedChild === 'function') {
            try { if (provider._hasListedChild(folderPath, childName) === true) return true; } catch (_) {}
          }
          const rows = findCachedListRows(folderPath);
          return Array.isArray(rows) && rows.some(row => String(row?.name || '').toLowerCase() === needle);
        };
        const resolveFastDestinationFolder = async () => {
          if (!destFolder) return { kind: 'directory', path: '' };
          const cachedMeta = findCachedDropboxMeta(destFolder);
          if (cachedMeta?.['.tag'] === 'folder') {
            return { kind: 'directory', path: destFolder, meta: cachedMeta };
          }
          if (Array.isArray(findCachedListRows(destFolder))) {
            return { kind: 'directory', path: destFolder };
          }
          return typeof provider.statPathFresh === 'function'
            ? await statMovePath(provider, destFolder)
            : await _resolveEntryHandle(provider, destFolder);
        };
        const folderLinksTouchMovedPaths = (mappings) => {
          let raw = '';
          try { raw = String(globalThis.localStorage?.getItem?.('meldex-cloud-folder-links') || ''); } catch (_) { return false; }
          if (!raw || raw === '[]') return false;
          let parsed;
          try { parsed = JSON.parse(raw); } catch (_) { return false; }
          if (!Array.isArray(parsed) || !parsed.length) return false;
          const matches = (candidate, oldPath, isFolder) => {
            const norm = _normalizeFolderPath(candidate || '');
            if (!norm) return false;
            return norm === oldPath || (isFolder && norm.startsWith(oldPath + '/'));
          };
          return parsed.some(link => mappings.some(({ oldPath, isFolder }) =>
            matches(link?.path, oldPath, isFolder) || matches(link?.folder_path, oldPath, isFolder)));
        };
        const fastLockScope = String(provider.getVaultPath?.() || destFolder || 'dropbox');
        const fastMoveLockName = 'meldex:cloud-file-move:' + fastLockScope;
        const fastTailLockName = 'meldex:cloud-move-tail:' + fastLockScope;
        const withFastMoveLock = fn => globalThis.navigator?.locks?.request
          ? globalThis.navigator.locks.request(fastMoveLockName, { mode: 'exclusive' }, fn)
          : fn();
        const enqueueFastBackgroundTail = (job) => {
          const run = () => Promise.resolve().then(job).catch(err => {
            console.warn('[cloud-move] 移動後の付随メタデータ更新に失敗しました', err);
          });
          const task = globalThis.navigator?.locks?.request
            ? globalThis.navigator.locks.request(fastTailLockName, { mode: 'exclusive' }, run)
            : run();
          const tracked = window.__MeldexCloudMoveTails || (window.__MeldexCloudMoveTails = new Set());
          tracked.add(task);
          task.finally(() => tracked.delete(task));
        };
        const alias = window.MeldexCloudPathAlias;

        if (pathname === '/outliner/move') {
          return withFastMoveLock(async () => {
            signal?.throwIfAborted();
            const destEntry = await resolveFastDestinationFolder();
            if (!destEntry || destEntry.kind !== 'directory') {
              throw Object.assign(new Error(`移動先フォルダが見つかりません: ${destFolder}`), { status: 404 });
            }
            const sourcePath = _normalizeFolderPath(body?.path || '');
            const expectedProviderId = String(body?.expected_provider_id || '').trim();
            let source = cachedDropboxSource(sourcePath, expectedProviderId);
            if (!source) {
              source = typeof provider.statPathFresh === 'function'
                ? await statMovePath(provider, sourcePath)
                : await _resolveEntryHandle(provider, sourcePath);
            }
            if (!source) throw new Error('見つかりません');
            const sourceProviderId = String(source?.meta?.id || source?.meta?.provider_id || '');
            const sourceProviderRev = String(source?.meta?.rev || source?.meta?.revision || '');
            requireExpectedSource(expectedProviderId, sourceProviderId);
            if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) {
              throw new Error('フォルダ自身の中には移動できません');
            }
            if (destFolder) {
              await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
            }
            if (destFolder === _dirname(sourcePath)) {
              if (expectedProviderId && !source?.meta?.id && typeof provider.statPathFresh === 'function') {
                const unchangedFresh = await statMovePath(provider, sourcePath);
                requireExpectedSource(expectedProviderId, String(unchangedFresh?.meta?.id || unchangedFresh?.meta?.provider_id || ''));
              }
              return {
                ok: true,
                unchanged: true,
                new_path: sourcePath,
                new_name: movedEntryName(sourcePath, source.kind),
                file_id: _fnvFileId(sourcePath),
                relocate: zeroRelocate(),
              };
            }
            const entryName = _basename(sourcePath);
            let destPath;
            if (rejectConflict) {
              if (hasCachedDestConflict(destFolder, entryName)) {
                throw Object.assign(new Error('path/conflict/file/'), { status: 409, httpStatus: 409 });
              }
              destPath = _joinPath(destFolder, entryName);
            } else {
              const cachedRows = findCachedListRows(destFolder);
              if (Array.isArray(cachedRows) && !cachedRows.some(r => String(r?.name || '').toLowerCase() === entryName.toLowerCase())) {
                destPath = _joinPath(destFolder, entryName);
              } else {
                destPath = (await _moveConflictName(provider, destFolder, entryName, source.kind === 'file')).path;
              }
            }
            signal?.throwIfAborted();
            const operationId = newFastOperationId();
            const receipt = await _moveEntry(provider, sourcePath, destPath, {
              returnReceipt: true,
              createParent: false,
              preparedSource: sourceProviderId ? { id: sourceProviderId, rev: sourceProviderRev, path: sourcePath } : null,
            });
            const effectiveDestPath = destPath;
            const providerId = String(receipt?.metadata?.id || sourceProviderId || '');
            const isFolder = source.kind === 'directory';
            const mapping = { oldPath: sourcePath, newPath: effectiveDestPath, isFolder };
            if (provider._idPathIndex instanceof Map && /^id:[A-Za-z0-9_-]+$/.test(providerId)) {
              provider._idPathIndex.set(providerId, effectiveDestPath);
            }
            alias?.rememberInMemory?.(provider, { ...mapping, providerId });
            const needsProviderFolderLinks = typeof _rewriteStoredPathsForProvider === 'function'
              && folderLinksTouchMovedPaths([mapping]);
            if (typeof _rewriteStoredPaths === 'function') {
              _rewriteStoredPaths(sourcePath, effectiveDestPath, isFolder);
            }
            const warnings = [];
            const pathEvent = {
              action: 'move', ...mapping, operationId,
              ...(providerId ? { providerId } : {}),
              deferAssetTracking: true,
            };
            await runPathHooksTogether(pathEvent, warnings);
            const isCsvFile = !isFolder && FAST_CSV_RE.test(sourcePath);
            const needsTail = isFolder || isCsvFile || needsProviderFolderLinks;
            if (needsTail) {
              enqueueFastBackgroundTail(async () => {
                const tailWarnings = [];
                const tasks = [];
                if (isFolder || isCsvFile) {
                  tasks.push(_runPostMutationStep(tailWarnings, 'csv-sidecars', () =>
                    _relocateCsvSidecars(provider, sourcePath, effectiveDestPath, isFolder, false)));
                }
                if (needsProviderFolderLinks) {
                  tasks.push(_runPostMutationStep(tailWarnings, 'stored-paths', () =>
                    _rewriteStoredPathsForProvider(provider, sourcePath, effectiveDestPath, isFolder)));
                }
                await Promise.all(tasks);
              });
            }
            return {
              ok: true,
              new_path: effectiveDestPath,
              new_name: movedEntryName(effectiveDestPath, source.kind),
              file_id: _fnvFileId(effectiveDestPath),
              ...(providerId ? { provider_id: providerId } : {}),
              operation_id: operationId,
              ...(needsTail ? { aftercare_pending: ['background'] } : {}),
              relocate: zeroRelocate(),
              ..._resultWarnings(warnings),
            };
          });
        }

        // POST /outliner/move-batch (isDropboxFastMove === true)
        const items = body?.items;
        if (!Array.isArray(items) || !items.length || items.length > 100) {
          throw Object.assign(new Error('移動する項目は1〜100件まで指定できます'), { status: 400 });
        }
        return withFastMoveLock(async () => {
          signal?.throwIfAborted();
          const destEntry = await resolveFastDestinationFolder();
          if (!destEntry || destEntry.kind !== 'directory') {
            throw Object.assign(new Error(`移動先フォルダが見つかりません: ${destFolder}`), { status: 404 });
          }
          const preStats = new Array(items.length);
          const missingByParent = new Map();
          for (let idx = 0; idx < items.length; idx += 1) {
            const rawPath = items[idx]?.path;
            if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
            const itemPath = _normalizeFolderPath(rawPath);
            if (!itemPath) continue;
            const expectedId = String(items[idx]?.expected_provider_id || '').trim();
            const hit = cachedDropboxSource(itemPath, expectedId);
            if (hit) {
              preStats[idx] = hit;
            } else {
              const parentDir = _dirname(itemPath);
              if (!missingByParent.has(parentDir)) missingByParent.set(parentDir, []);
              missingByParent.get(parentDir).push(idx);
            }
          }
          if (typeof provider.listEntries === 'function') {
            const bulkParents = [...missingByParent.entries()].filter(([, idxs]) => idxs.length >= 2);
            await Promise.all(bulkParents.map(async ([parentDir, idxs]) => {
              try {
                await provider.listEntries(parentDir);
                for (const idx of idxs) {
                  const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                  const expectedId = String(items[idx]?.expected_provider_id || '').trim();
                  const hit = cachedDropboxSource(itemPath, expectedId);
                  if (hit) preStats[idx] = hit;
                }
              } catch (_) {}
            }));
          }
          const remaining = [];
          for (let idx = 0; idx < items.length; idx += 1) {
            const rawPath = items[idx]?.path;
            const itemPath = typeof rawPath === 'string' && rawPath.trim() ? _normalizeFolderPath(rawPath) : '';
            if (itemPath && preStats[idx] === undefined) remaining.push(idx);
          }
          if (remaining.length) {
            let cursor = 0;
            const worker = async () => {
              while (cursor < remaining.length) {
                const idx = remaining[cursor++];
                const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                preStats[idx] = typeof provider.statPathFresh === 'function'
                  ? await statMovePath(provider, itemPath).then(v => v || null, () => null)
                  : await _resolveEntryHandle(provider, itemPath).then(v => v || null, () => null);
              }
            };
            await Promise.all(Array.from({ length: Math.min(4, remaining.length) }, worker));
          }
          let destTakenNames = null;
          if (!rejectConflict) {
            const cachedRows = findCachedListRows(destFolder);
            if (Array.isArray(cachedRows)) {
              destTakenNames = new Set(cachedRows.map(r => String(r?.name || '').toLowerCase()));
            } else if (typeof provider.listEntries === 'function') {
              destTakenNames = await provider.listEntries(destFolder).then(
                rows => new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase())),
                () => null,
              );
            }
          }
          const allocateFastConflictDest = async (entryName, isFile) => {
            if (!destTakenNames) return (await _moveConflictName(provider, destFolder, entryName, isFile)).path;
            const split = _splitNameAndExt(entryName);
            const baseName = isFile ? split.stem : entryName;
            const ext = isFile ? split.ext : '';
            let candidateName = isFile ? (baseName + ext) : baseName;
            if (!destTakenNames.has(candidateName.toLowerCase())) {
              destTakenNames.add(candidateName.toLowerCase());
              return _joinPath(destFolder, candidateName);
            }
            for (let counter = 1; counter < 10000; counter += 1) {
              candidateName = `${baseName}_${String(counter).padStart(4, '0')}${ext}`;
              if (!destTakenNames.has(candidateName.toLowerCase())) {
                destTakenNames.add(candidateName.toLowerCase());
                return _joinPath(destFolder, candidateName);
              }
            }
            candidateName = `${baseName}_${Date.now()}${ext}`;
            destTakenNames.add(candidateName.toLowerCase());
            return _joinPath(destFolder, candidateName);
          };

          let destinationKind;
          const readDestinationKind = typeof _databaseKind === 'function'
            ? () => destinationKind ??= _databaseKind(provider, destFolder)
            : undefined;
          const results = new Array(items.length);
          const validMoves = [];
          const claimedTargets = new Set();

          for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
            const item = items[itemIndex];
            const rawPath = item?.path;
            try {
              signal?.throwIfAborted();
              if (typeof rawPath !== 'string' || !rawPath.trim()) {
                throw Object.assign(new Error('移動元が指定されていません'), { status: 400 });
              }
              const explicitOperationId = String(item?.operation_id || '').trim();
              if (explicitOperationId && !/^[a-f0-9]{32}$/.test(explicitOperationId)) {
                throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
              }
              const sourcePath = _normalizeFolderPath(rawPath);
              _rejectProductionStructureMutation(sourcePath, '移動');
              if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(sourcePath)) {
                throw new Error('制作管理の管理リストトピックの配置は変更できません');
              }
              const source = preStats[itemIndex];
              if (!source) throw new Error('見つかりません');
              const sourceProviderId = String(source?.meta?.id || source?.meta?.provider_id || '');
              const sourceProviderRev = String(source?.meta?.rev || source?.meta?.revision || '');
              const expectedProviderId = String(item?.expected_provider_id || '').trim();
              requireExpectedSource(expectedProviderId, sourceProviderId);
              if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) {
                throw new Error('フォルダ自身の中には移動できません');
              }
              if (destFolder) {
                await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory', readDestinationKind);
              }
              if (destFolder === _dirname(sourcePath)) {
                results[itemIndex] = {
                  ok: true,
                  path: rawPath,
                  value: {
                    ok: true,
                    unchanged: true,
                    new_path: sourcePath,
                    new_name: movedEntryName(sourcePath, source.kind),
                    file_id: _fnvFileId(sourcePath),
                    relocate: zeroRelocate(),
                  },
                };
                continue;
              }
              const entryName = _basename(sourcePath);
              let destPath;
              if (rejectConflict) {
                const targetKey = _joinPath(destFolder, entryName).toLowerCase();
                if (hasCachedDestConflict(destFolder, entryName) || claimedTargets.has(targetKey)) {
                  throw Object.assign(new Error('path/conflict/file/'), { status: 409, httpStatus: 409 });
                }
                claimedTargets.add(targetKey);
                destPath = _joinPath(destFolder, entryName);
              } else {
                destPath = await allocateFastConflictDest(entryName, source.kind === 'file');
              }
              validMoves.push({
                itemIndex,
                rawPath,
                sourcePath,
                destPath,
                kind: source.kind,
                providerId: sourceProviderId,
                providerRev: sourceProviderRev,
                operationId: explicitOperationId || newFastOperationId(),
              });
            } catch (error) {
              const cancelled = error?.name === 'AbortError';
              results[itemIndex] = {
                ok: false,
                path: rawPath,
                status: cancelled ? 499 : Number(error?.status) || 500,
                detail: cancelled ? '時間内に移動を開始できませんでした' : error?.message || '移動できませんでした',
              };
            }
          }

          const committed = [];
          if (validMoves.length >= 2 && typeof provider.movePathsBatch === 'function') {
            const batchRows = await provider.movePathsBatch(validMoves.map(m => ({
              operationId: m.operationId,
              from_path: m.sourcePath,
              to_path: m.destPath,
              preparedSource: m.providerId ? { id: m.providerId, rev: m.providerRev, path: m.sourcePath } : null,
            })), {
              autorename: !rejectConflict,
              createParent: false,
              perEntryAccessErrors: true,
            });
            for (let idx = 0; idx < validMoves.length; idx += 1) {
              const m = validMoves[idx];
              const row = batchRows[idx];
              if (!row?.ok) {
                const err = row?.error || Object.assign(new Error('一括移動に失敗しました'), { status: row?.status || 500 });
                results[m.itemIndex] = {
                  ok: false,
                  path: m.rawPath,
                  status: Number(err?.status) || 500,
                  detail: err?.message || '移動できませんでした',
                };
                continue;
              }
              const effectiveDestPath = row.to_path ? _normalizeFolderPath(row.to_path) : m.destPath;
              const providerId = String(row.metadata?.id || m.providerId || '');
              committed.push({ ...m, effectiveDestPath, providerId });
            }
          } else {
            for (const m of validMoves) {
              try {
                signal?.throwIfAborted();
                const receipt = await _moveEntry(provider, m.sourcePath, m.destPath, {
                  returnReceipt: true,
                  createParent: false,
                  preparedSource: m.providerId ? { id: m.providerId, rev: m.providerRev, path: m.sourcePath } : null,
                });
                const providerId = String(receipt?.metadata?.id || m.providerId || '');
                committed.push({ ...m, effectiveDestPath: m.destPath, providerId });
              } catch (error) {
                const cancelled = error?.name === 'AbortError';
                results[m.itemIndex] = {
                  ok: false,
                  path: m.rawPath,
                  status: cancelled ? 499 : Number(error?.status) || 500,
                  detail: cancelled ? '時間内に移動を開始できませんでした' : error?.message || '移動できませんでした',
                };
              }
            }
          }

          if (committed.length) {
            const committedMappings = committed.map(m => ({
              oldPath: m.sourcePath,
              newPath: m.effectiveDestPath,
              isFolder: m.kind === 'directory',
            }));
            for (const m of committed) {
              if (provider._idPathIndex instanceof Map && /^id:[A-Za-z0-9_-]+$/.test(m.providerId)) {
                provider._idPathIndex.set(m.providerId, m.effectiveDestPath);
              }
            }
            alias?.rememberBatchInMemory?.(provider, committed.map(m => ({
              oldPath: m.sourcePath,
              newPath: m.effectiveDestPath,
              providerId: m.providerId,
              isFolder: m.kind === 'directory',
            })));
            const needsProviderFolderLinks = typeof _rewriteStoredPathsBatchForProvider === 'function'
              && folderLinksTouchMovedPaths(committedMappings);
            if (typeof _rewriteStoredPaths === 'function') {
              for (const mapping of committedMappings) {
                _rewriteStoredPaths(mapping.oldPath, mapping.newPath, mapping.isFolder);
              }
            }
            const csvOrFolderMoves = [];
            for (let idx = 0; idx < committed.length; idx += 1) {
              const m = committed[idx];
              const mapping = committedMappings[idx];
              const warnings = [];
              await runPathHooksTogether({
                action: 'move', ...mapping, operationId: m.operationId,
                ...(m.providerId ? { providerId: m.providerId } : {}),
                deferAssetTracking: true,
              }, warnings);
              const isCsvFile = !mapping.isFolder && FAST_CSV_RE.test(m.sourcePath);
              const itemNeedsTail = mapping.isFolder || isCsvFile || needsProviderFolderLinks;
              const value = {
                ok: true,
                new_path: m.effectiveDestPath,
                new_name: movedEntryName(m.effectiveDestPath, m.kind),
                file_id: _fnvFileId(m.effectiveDestPath),
                ...(m.providerId ? { provider_id: m.providerId } : {}),
                operation_id: m.operationId,
                ...(itemNeedsTail ? { aftercare_pending: ['background'] } : {}),
                relocate: zeroRelocate(),
                ..._resultWarnings(warnings),
              };
              if (mapping.isFolder || isCsvFile) {
                csvOrFolderMoves.push(mapping);
              }
              results[m.itemIndex] = { ok: true, path: m.rawPath, value };
            }
            if (csvOrFolderMoves.length || needsProviderFolderLinks) {
              enqueueFastBackgroundTail(async () => {
                const tailWarnings = [];
                if (csvOrFolderMoves.length) {
                  await Promise.all(csvOrFolderMoves.map(mapping =>
                    _runPostMutationStep(tailWarnings, 'csv-sidecars', () =>
                      _relocateCsvSidecars(provider, mapping.oldPath, mapping.newPath, mapping.isFolder, false))));
                }
                if (needsProviderFolderLinks) {
                  await _runPostMutationStep(tailWarnings, 'stored-paths', () =>
                    _rewriteStoredPathsBatchForProvider(provider, committedMappings));
                }
              });
            }
          }
          const failed = results.filter(row => !row?.ok);
          return { ok: !failed.length, results, failed };
        });
      }
      const assetRecovery = window.MeldexDropboxAssetRecovery;
      const assetMoves = pathname === '/outliner/move-batch' && typeof assetRecovery?.handleMutations === 'function' ? [] : null;
      const moveJournal = window.MeldexCloudCopyOperationJournal;
      const moveLockScope = await moveJournal?.scope?.(provider, 'cloud-file-move') || '';
      const alias = window.MeldexCloudPathAlias;
      const referenceWorker = window.MeldexCloudMoveAftercare;
      const supportsDeferredReferences = typeof provider.resolveFileIdentity === 'function'
        && typeof provider.uploadBytesConditional === 'function' && referenceWorker?.enqueue;
      const supportsDeferredAlias = supportsDeferredReferences && typeof alias?.recordBatch === 'function'
        && typeof alias?.resolveTarget === 'function' && typeof alias?.scopeForMove === 'function';
      const supportsDeferredBatch = supportsDeferredAlias && moveJournal?.updateIntentsBatch
        && moveJournal?.listMoveReferenceBatch && moveJournal?.completeBatch;
      const requestedOperationId = String(body?.operation_id || '').trim();
      if (requestedOperationId && !/^[a-f0-9]{32}$/.test(requestedOperationId)) {
        throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
      }
      const newMoveOperationId = () => {
        if (requestedOperationId && pathname === '/outliner/move') return requestedOperationId;
        if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID().replaceAll('-', '');
        return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, '0').slice(0, 32);
      };
      const assertMoveReplay = (record, sourcePath) => {
        const previousPath = _normalizeFolderPath(record.intent?.source || '');
        const previousDestination = _normalizeFolderPath(record.intent?.destination || '');
        if (previousPath !== sourcePath || !previousDestination || _dirname(previousDestination) !== destFolder
            || (rejectConflict && _basename(previousDestination) !== _basename(sourcePath))) {
          throw Object.assign(new Error('同じ操作IDを異なる移動元や移動先に使用できません'), {
            status: 409, meldexCode: 'operation_id_conflict',
          });
        }
      };
      const flushAssetMoves = async () => {
        if (!assetMoves?.length) return;
        const batch = assetMoves.splice(0);
        const warnings = [];
        await _runPostMutationStep(warnings, 'path-mutation-hooks',
          () => assetRecovery.handleMutations(batch.map(row => row.event), provider));
        if (warnings.length) {
          for (const { value } of batch) value.warnings = [...(value.warnings || []), ...warnings];
        }
      };
      const listedDestination = await _resolveEntryHandle(provider, destFolder);
      const destEntry = listedDestination || await statMovePath(provider, destFolder);
      if (!destEntry || destEntry.kind !== 'directory') {
        throw Object.assign(new Error(`移動先フォルダが見つかりません: ${destFolder}`), { status: 404 });
      }
      const sourceChanged = '選択した項目が同じ場所の別の項目に置き換わりました。一覧を読み直してください';
      const requireExpectedSource = (expected, current) => {
        if (expected && expected !== current) {
          throw Object.assign(new Error(sourceChanged), { status: 409, meldexCode: 'move_expected_provider_mismatch' });
        }
      };
      // After Dropbox confirms a journaled physical move, the response (the
      // screen and its Undo) does not wait for the related path updates. They
      // continue while this scope's move lock is held, so the next move (an
      // Undo or Redo) and the recovery worker start only after they finish.
      // The journal record written before the physical move lets the worker
      // finish them after a reload. Without Web Locks the order cannot be
      // guaranteed and the response keeps waiting as before.
      const earlyResponse = !!globalThis.navigator?.locks?.request && typeof referenceWorker?.enqueue === 'function'
        && typeof moveJournal?.prepare === 'function';
      const moveLockName = 'meldex:cloud-file-move:' + (moveLockScope || destFolder);
      const moveRefLockName = 'meldex:cloud-move-reference:' + (moveLockScope || destFolder);
      const runWithTail = work => new Promise((resolve, reject) => {
        const tails = [];
        tails.referenceTails = [];
        let answered = false;
        const body = async () => {
          try { resolve(await work(tails)); }
          catch (error) { reject(error); }
          finally { answered = true; }
          for (const tail of tails.splice(0)) {
            try { await tail(); }
            catch (error) {
              console.warn('[cloud-move] 移動後の関連データの更新を後で再試行します。', error);
              try { referenceWorker.enqueue(); } catch (_) { /* the worker also starts on reload */ }
            }
          }
        };
        const runRefTails = async () => {
          const refJobs = tails.referenceTails.splice(0);
          if (!refJobs.length) return;
          const execRefs = async () => {
            for (const refJob of refJobs) {
              try { await refJob(); }
              catch (error) {
                console.warn('[cloud-move] 移動後の参照更新を後で再試行します。', error);
                try { referenceWorker.enqueue(); } catch (_) {}
              }
            }
          };
          await globalThis.navigator.locks.request(moveRefLockName, { mode: 'exclusive' }, execRefs);
        };
        const running = globalThis.navigator.locks.request(moveLockName, { mode: 'exclusive' }, body)
          .then(runRefTails);
        const tracked = window.__MeldexCloudMoveTails || (window.__MeldexCloudMoveTails = new Set());
        tracked.add(running);
        running.catch(error => { if (!answered) reject(error); }).finally(() => tracked.delete(running));
      });
      const finishedTail = (value, warnings) => {
        if (value?.relocate?.rewritten_count > 0 && typeof window.handleRelocateResponse === 'function') {
          try { window.handleRelocateResponse(value); } catch (error) { console.warn('[cloud-move] 参照更新後の再読込に失敗しました', error); }
        }
        const remaining = [...(warnings || []), ...(value?.warnings || [])];
        if (remaining.length) {
          console.warn('[cloud-move] 移動後の関連データの更新が残っています。自動で再試行します。', remaining);
          try { referenceWorker.enqueue(); } catch (_) { /* reload resumes it */ }
        }
      };
      const moveOneUnlocked = async (path, mappings, versionMoves, operationIdOverride = '', batchJournalContext = null, expectedProviderIdOverride = '', tailSink = null) => {
        signal?.throwIfAborted();
        if (operationIdOverride && !/^[a-f0-9]{32}$/.test(String(operationIdOverride))) {
          throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
        }
        const sourcePath = _normalizeFolderPath(path || '');
        const expectedProviderId = String(expectedProviderIdOverride || '').trim();
        _rejectProductionStructureMutation(sourcePath, '移動');
        if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(sourcePath)) {
          throw new Error('制作管理の管理リストトピックの配置は変更できません');
        }
        let recoveredIntent = null;
        let completedRetry = null;
        const retryOperationId = String(operationIdOverride || requestedOperationId || '');
        if (retryOperationId && batchJournalContext) {
          const prepared = batchJournalContext.prepared.get(retryOperationId);
          const completed = batchJournalContext.completed.get(retryOperationId);
          recoveredIntent = prepared?.intent || null;
          completedRetry = completed || null;
        } else if (retryOperationId && moveJournal?.find) {
          const previous = await moveJournal.find(provider, retryOperationId, 'cloud-file-move');
          if (previous) {
            assertMoveReplay(previous, sourcePath);
            if (previous.state === 'completed') completedRetry = previous.result;
            else if (previous.state === 'prepared' || previous.state === 'awaiting_proof') recoveredIntent = previous.intent;
            else throw Object.assign(new Error('この移動操作は終了しています'), { status: 409 });
          }
        }
        if (completedRetry) {
          requireExpectedSource(expectedProviderId, String(completedRetry.provider_id || ''));
          return completedRetry;
        }
        // A batch stats every new item once during its preflight; reuse that
        // fresh stat instead of reading the same metadata twice more.
        const preflightStat = batchJournalContext?.freshStats?.has(retryOperationId)
          ? batchJournalContext.freshStats.get(retryOperationId) : undefined;
        let source = preflightStat !== undefined ? preflightStat
          : recoveredIntent && typeof provider.statPathFresh === 'function'
            ? await statMovePath(provider, sourcePath)
            : await _resolveEntryHandle(provider, sourcePath) || await statMovePath(provider, sourcePath);
        const sourceMissing = !source;
        if (sourceMissing && recoveredIntent?.source === sourcePath && recoveredIntent?.destination) {
          source = { kind: recoveredIntent.kind === 'directory' ? 'directory' : 'file', path: sourcePath };
        }
        if (!source) throw new Error('見つかりません');
        if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) throw new Error('フォルダ自身の中には移動できません');
        if (!batchJournalContext?.batchReceipts?.get(retryOperationId)?.ok) {
          await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
        }
        if (destFolder === _dirname(sourcePath)) {
          if (expectedProviderId) {
            const unchangedFresh = await statMovePath(provider, sourcePath);
            requireExpectedSource(expectedProviderId, String(unchangedFresh?.meta?.id || unchangedFresh?.meta?.provider_id || ''));
          }
          return {
            ok: true,
            unchanged: true,
            new_path: sourcePath,
            new_name: source.kind === 'file' ? _splitNameAndExt(_basename(sourcePath)).stem : _basename(sourcePath),
            file_id: _fnvFileId(sourcePath),
            relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
          };
        }
        if (source.kind === 'directory') await flushAssetMoves();
        const entryName = _basename(sourcePath);
        // Dropbox's move_v2 with autorename:false performs the conflict check
        // at commit. A separate existence probe cannot eliminate a race.
        let physicalAlreadyApplied = false;
        const batchEntry = batchJournalContext?.entries?.find(entry => entry.operationId === retryOperationId);
        const destPath = batchEntry?.payload?.destination
          || (recoveredIntent?.source === sourcePath && recoveredIntent?.destination
          ? _normalizeFolderPath(recoveredIntent.destination)
          : (rejectConflict ? _joinPath(destFolder, entryName)
            : (await _moveConflictName(provider, destFolder, entryName, source.kind === 'file')).path));
        if (recoveredIntent?.source === sourcePath && recoveredIntent?.destination && sourceMissing) {
          const destinationNow = await statMovePath(provider, destPath);
          const destinationId = String(destinationNow?.meta?.id || destinationNow?.meta?.provider_id || '');
          if (!destinationNow || destinationNow.kind !== source.kind || destinationId !== String(recoveredIntent.provider_id || '')) {
            throw Object.assign(new Error('再送された移動のprovider identityを確認できません'), { status: 409, meldexCode: 'move_identity_unproven' });
          }
          physicalAlreadyApplied = true;
        }
        if (recoveredIntent?.reference_rewrite_pending === true) {
          requireExpectedSource(expectedProviderId, recoveredIntent.provider_id);
          if (!physicalAlreadyApplied) {
            throw Object.assign(new Error('再送した移動の後にファイルが別の場所へ変更されました'), {
              status: 409, meldexCode: 'move_reference_location_changed',
            });
          }
          window.MeldexCloudMoveAftercare?.enqueue?.();
          return { ok: true, new_path: destPath, new_name: movedEntryName(destPath, source.kind),
            file_id: _fnvFileId(destPath), provider_id: recoveredIntent.provider_id,
            operation_id: retryOperationId, aftercare_pending: pendingMoveFollowUp(recoveredIntent) };
        }
        signal?.throwIfAborted();
        const operationId = operationIdOverride || newMoveOperationId();
        // Pre-move and post-move journal writes share one CAS base, so the
        // durable marker after the physical move is a single conditional write.
        const journalWriteSession = {};
        // The journal read and the alias scope are independent of the source
        // stat; start them together instead of one round trip after another.
        const journalPrefetch = !batchJournalContext && !recoveredIntent && typeof moveJournal?.prefetch === 'function'
          ? Promise.resolve().then(() => moveJournal.prefetch(provider, 'cloud-file-move', journalWriteSession)).catch(() => null)
          : null;
        const aliasScopeRead = !mappings && canDeferMoveReferences(sourcePath, source.kind) && !recoveredIntent
          && window.MeldexCloudPathAlias?.scopeForMove
          ? Promise.resolve().then(() => window.MeldexCloudPathAlias.scopeForMove(provider, sourcePath, destPath)).catch(() => '')
          : null;
        const sourceFresh = physicalAlreadyApplied ? null
          : preflightStat !== undefined ? preflightStat : await statMovePath(provider, sourcePath);
        const sourceProviderId = String(sourceFresh?.meta?.id || sourceFresh?.meta?.provider_id || recoveredIntent?.provider_id || '');
        const sourceProviderRev = String(sourceFresh?.meta?.rev || sourceFresh?.meta?.revision || recoveredIntent?.provider_rev || '');
        const preparedSource = batchEntry?.payload || recoveredIntent;
        requireExpectedSource(expectedProviderId, sourceProviderId);
        if (!physicalAlreadyApplied && sourceFresh && sourceFresh.kind !== source.kind) {
          throw Object.assign(new Error(sourceChanged), { status: 409, meldexCode: 'move_expected_provider_mismatch' });
        }
        if (preparedSource && !physicalAlreadyApplied
            && (!sourceFresh || sourceFresh.kind !== preparedSource.kind
              || sourceProviderId !== preparedSource.provider_id || sourceProviderRev !== preparedSource.provider_rev)) {
          throw Object.assign(new Error('移動を準備した後に移動元の実体または版が変わりました'), {
            status: 409, meldexCode: 'move_identity_unproven',
          });
        }
        const canRecordMove = !!moveJournal?.prepare && !!sourceProviderId;
        const journalPayload = { path: sourcePath, destination: destPath, kind: source.kind,
          provider_id: sourceProviderId, provider_rev: sourceProviderRev, aftercare_completed: [] };
        let journalRecord = null;
        if (canRecordMove) {
          const preparedBatchRecord = batchJournalContext?.prepared?.get(operationId);
          const aliasScope = aliasScopeRead ? await aliasScopeRead : '';
          await journalPrefetch;
          journalRecord = preparedBatchRecord || (recoveredIntent
            ? await moveJournal.load(provider, operationId, 'cloud-file-move', journalPayload)
            : await moveJournal.prepare(provider, operationId, 'cloud-file-move', journalPayload, {
              source: sourcePath, destination: destPath, kind: source.kind, provider_id: sourceProviderId,
              provider_rev: sourceProviderRev, aftercare_completed: [],
              ...(aliasScope ? { alias_scope: aliasScope } : {}),
            }, null, journalWriteSession));
        }
        // Known before the physical move: whether every non-protection path
        // update for this item can wait for the durable recovery queue.
        let deferAftercare = !mappings && source.kind === 'file' && !recoveredIntent && !!journalRecord?.intent?.alias_scope
          && (/\.(?:md|txt)$/i.test(sourcePath) || (!!tailSink && DEFERRED_REFERENCE_FILE.test(sourcePath)))
          && supportsDeferredAlias && typeof moveJournal?.updateIntent === 'function';
        const answersEarly = !!tailSink && !!journalRecord;
        // Older synchronous providers return no move receipt. Preserve the
        // source proof before it disappears. Dropbox's fast route exits above.
        let compatibilityProof = null;
        if (!sourceFresh && !journalRecord && !physicalAlreadyApplied && source.kind === 'file'
            && !provider.statPathFresh && provider.refreshMetadata && window.MeldexCloudAnnotationTargetResolver?.hasRecentAsset) {
          const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS, sourcePath);
          if (_annotationTargetResolver().hasRecentAsset(adapter, sourcePath)) {
            compatibilityProof = await _annotationTargetResolver().freshProviderIdentity(provider, sourcePath);
          }
        }
        signal?.throwIfAborted();
        let effectiveDestPath = destPath;
        let receipt;
        const markDefinitiveMoveFailure = async moveError => {
          const code = Number(moveError?.status || moveError?.httpStatus);
          if (!journalRecord || recoveredIntent || typeof moveJournal?.fail !== 'function') return;
          if (!Number.isFinite(code) || code < 400 || code >= 500 || [408, 429, 499].includes(code)) return;
          await moveJournal.fail(provider, operationId, 'cloud-file-move', journalPayload, moveError?.message || 'move-rejected').catch(() => {});
        };
        const preBatchReceipt = batchJournalContext?.batchReceipts?.get(operationId);
        if (preBatchReceipt !== undefined) {
          batchJournalContext.batchReceipts.delete(operationId);
          if (!preBatchReceipt.ok) {
            const batchErr = preBatchReceipt.error || Object.assign(new Error('一括移動に失敗しました'), { status: preBatchReceipt.status || 500 });
            await markDefinitiveMoveFailure(batchErr);
            throw batchErr;
          }
          if (preBatchReceipt.to_path && preBatchReceipt.to_path !== effectiveDestPath) {
            effectiveDestPath = _normalizeFolderPath(preBatchReceipt.to_path);
            journalPayload.destination = effectiveDestPath;
            if (journalRecord?.intent) journalRecord.intent.destination = effectiveDestPath;
          }
          receipt = { metadata: preBatchReceipt.metadata || null };
        } else if (physicalAlreadyApplied) {
          receipt = { metadata: { id: String(recoveredIntent.provider_id || '') } };
        } else {
          try {
            receipt = await _moveEntry(provider, sourcePath, destPath, {
              returnReceipt: true, createParent: false,
              preparedSource: sourceProviderId ? { id: sourceProviderId, rev: sourceProviderRev, path: sourcePath } : null,
            });
          } catch (moveError) {
            // Dropbox may have committed before the transport failed. One
            // read-back can safely adopt that result; all other failures are
            // rethrown without speculative retries.
            if (!canRecordMove || typeof provider.statPathFresh !== 'function') throw moveError;
            const sourceAfterError = await statMovePath(provider, sourcePath);
            const destinationAfterError = await statMovePath(provider, destPath);
            const destinationIdAfterError = String(destinationAfterError?.meta?.id || destinationAfterError?.meta?.provider_id || '');
            if (sourceAfterError || !destinationAfterError || destinationIdAfterError !== sourceProviderId) {
              if (sourceAfterError && String(sourceAfterError?.meta?.id || sourceAfterError?.meta?.provider_id || '') === sourceProviderId) {
                await markDefinitiveMoveFailure(moveError);
              }
              throw moveError;
            }
            physicalAlreadyApplied = true;
            receipt = { metadata: { id: destinationIdAfterError } };
          }
        }
        const providerId = String(receipt?.metadata?.id || '');
        const identityMatches = !!sourceProviderId && !!providerId && providerId === sourceProviderId;
        const mapping = { oldPath: sourcePath, newPath: effectiveDestPath, isFolder: source.kind === 'directory' };
        const warnings = [];
        if (journalRecord && !identityMatches) {
          throw Object.assign(new Error('移動後のCloud provider identityを確認できません'), {
            status: 409, meldexCode: 'move_identity_unproven',
          });
        }
        const pathEvent = { action: 'move', ...mapping, operationId, ...(providerId ? { providerId } : {}) };
        const finishMove = async () => {
        if (deferAftercare && identityMatches) {
          const intent = { ...journalRecord.intent, destination: effectiveDestPath, reference_rewrite_pending: true,
            alias_publication_pending: true, aftercare_deferred: true };
          // Edit/file lock records move with the file before the response.
          // Tags, history, links, annotations and references are replayed by
          // the recovery worker against the provider identity's location.
          const [marker] = await Promise.allSettled([
            moveJournal.updateIntent(provider, operationId, 'cloud-file-move', journalPayload, intent, journalWriteSession),
            runPathHooksTogether({ ...pathEvent, deferAssetTracking: true }, warnings),
          ]);
          if (marker.status === 'fulfilled') {
            try { referenceWorker.enqueue(); }
            catch (error) { console.warn('[cloud-move] 起動時に移動の後処理を再開します。', error); }
            return {
              ok: true, new_path: effectiveDestPath, new_name: _splitNameAndExt(_basename(effectiveDestPath)).stem,
              file_id: _fnvFileId(effectiveDestPath), provider_id: providerId, operation_id: operationId,
              aftercare_pending: ['path-alias', 'references'],
              relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
              ..._resultWarnings(warnings),
            };
          }
          console.warn('[cloud-move] 後処理を予約できないため、移動の応答前に更新します。', marker.reason);
          deferAftercare = false;
        }
        const canDeferReferences = !mappings && identityMatches && journalRecord?.intent?.alias_scope
          && canDeferMoveReferences(sourcePath, source.kind) && supportsDeferredReferences && moveJournal?.updateIntent
          && (source.kind !== 'directory' || await folderAllowsDeferredReferences(provider, effectiveDestPath));
        // A folder alias is one ledger row and is published before success;
        // the pre-move journal only resolves exact file paths.
        const deferAliasPublication = canDeferReferences && source.kind === 'file' && typeof alias?.recordBatch === 'function'
          && typeof alias?.resolveTarget === 'function';
        const publishAlias = () => _runPostMutationStep(warnings, 'path-alias', async () => {
          if (typeof alias?.record !== 'function') throw new Error('Cloud移動の旧パス互換台帳を利用できません');
          await alias.record(provider, { ...mapping, providerId: providerId || sourceProviderId });
        });
        if (compatibilityProof) {
          await _runPostMutationStep(warnings, 'annotations', () => _resumeBoundAnnotationMove(provider, {
            ...mapping, providerId: compatibilityProof.id, providerRev: compatibilityProof.rev,
          }));
        }
        // The pre-move journal already gives current clients an identity-bound
        // old path. Materialize the separate compatibility record later.
        if (!mappings && !deferAliasPublication) await publishAlias();
        await _runPostMutationStep(warnings, 'csv-sidecars', () => (
          _relocateCsvSidecars(provider, sourcePath, effectiveDestPath, source.kind === 'directory', false, { recovering: physicalAlreadyApplied && identityMatches })
        ));
        if (!mappings && window.MeldexRuntimeAdapter?.isBrowserMode?.()) {
          await _runPostMutationStep(warnings, 'version-history', () => (
            _relocateVersionHistory(provider, sourcePath, effectiveDestPath, source.kind === 'directory', { providerId })
          ));
        }
        if (!mappings || typeof _rewriteStoredPathsBatchForProvider !== 'function') {
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsForProvider === 'function'
              ? _rewriteStoredPathsForProvider(provider, sourcePath, effectiveDestPath, source.kind === 'directory')
              : Promise.resolve(_rewriteStoredPaths(sourcePath, effectiveDestPath, source.kind === 'directory'))
          ));
        }
        const deferAssetTracking = !!assetMoves && !mapping.isFolder && /^id:[A-Za-z0-9_-]+$/.test(providerId);
        // A folder or an unverified move keeps its ordering against file moves
        // whose tag updates are still waiting for the shared write.
        if (!deferAssetTracking) await flushAssetMoves();
        await _runPathMutationHooksSafe(deferAssetTracking ? { ...pathEvent, deferAssetTracking } : pathEvent, warnings);
        let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        let pendingFollowUp = null;
        if (canDeferReferences && !warnings.length) {
          try {
            const intent = {
              ...journalRecord.intent, destination: effectiveDestPath, reference_rewrite_pending: true,
              ...(deferAliasPublication ? { alias_publication_pending: true } : {}),
            };
            await moveJournal.updateIntent(provider, operationId, 'cloud-file-move', journalPayload, intent);
            pendingFollowUp = pendingMoveFollowUp(intent);
            referenceWorker.enqueue();
          } catch (error) {
            console.warn('[cloud-move] 参照更新の予約を保存できません。移動の応答前に更新します。', error);
          }
        }
        if (deferAliasPublication && !pendingFollowUp) await publishAlias();
        const deferReferenceToRefLock = !mappings && !pendingFollowUp && Array.isArray(tailSink?.referenceTails);
        if (mappings) mappings.push(mapping);
        else if (!pendingFollowUp && !deferReferenceToRefLock) {
          await _runPostMutationStep(warnings, 'references', async () => {
            relocate = await _relocateReferences(provider, sourcePath, effectiveDestPath, source.kind === 'directory', { pathAliases: true });
          });
        }
        const value = {
          ok: true,
          new_path: effectiveDestPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(_basename(effectiveDestPath)).stem : _basename(effectiveDestPath),
          file_id: _fnvFileId(effectiveDestPath),
          ...(providerId ? { provider_id: providerId } : {}),
          ...(journalRecord ? { operation_id: operationId } : {}),
          ...(pendingFollowUp ? { aftercare_pending: pendingFollowUp } : {}),
          relocate,
          ..._resultWarnings(warnings),
        };
        if (deferAssetTracking) assetMoves.push({ event: pathEvent, value });
        if (deferReferenceToRefLock) {
          tailSink.referenceTails.push(async () => {
            const refWarnings = [];
            await _runPostMutationStep(refWarnings, 'references', async () => {
              const refRelocate = await _relocateReferences(provider, sourcePath, effectiveDestPath, source.kind === 'directory', { pathAliases: true });
              value.relocate = refRelocate;
            });
            if (journalRecord && identityMatches && !warnings.length && !refWarnings.length && !value.relocate?.failed_count && moveJournal?.complete) {
              await _runPostMutationStep(refWarnings, 'move-journal-complete', () => moveJournal.complete(
                provider, operationId, 'cloud-file-move', journalPayload, value,
              ));
            }
            if (refWarnings.length) Object.assign(value, _resultWarnings([...warnings, ...refWarnings]));
            finishedTail(value, [...warnings, ...refWarnings]);
          });
        } else if (!mappings && !pendingFollowUp && journalRecord && identityMatches && !warnings.length && !relocate.failed_count && moveJournal?.complete) {
          await _runPostMutationStep(warnings, 'move-journal-complete', () => moveJournal.complete(
            provider, operationId, 'cloud-file-move', journalPayload, value,
          ));
          Object.assign(value, _resultWarnings(warnings));
        }
        versionMoves?.push({ mapping, warnings, value, journalRecord, operationId, journalPayload });
        return value;
        };
        if (answersEarly && identityMatches) {
          // Readers of history and of old folder paths see this move as
          // pending until its records are relocated.
          moveJournal.notePendingMove?.(operationId, moveLockScope, journalRecord.intent);
          tailSink.push(async () => {
            const committed = await finishMove();
            if (!tailSink.referenceTails?.length) finishedTail(committed, []);
          });
          return {
            ok: true, new_path: effectiveDestPath, new_name: movedEntryName(effectiveDestPath, source.kind),
            file_id: _fnvFileId(effectiveDestPath), provider_id: providerId, operation_id: operationId,
            aftercare_pending: ['background'],
            relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
          };
        }
        return finishMove();
      };
      const moveOne = async (path, mappings, versionMoves, operationIdOverride = '', batchJournalContext = null, expectedProviderIdOverride = '') => {
        const lockName = `meldex:cloud-file-move:${moveLockScope || destFolder}`;
        const run = () => moveOneUnlocked(path, mappings, versionMoves, operationIdOverride, batchJournalContext, expectedProviderIdOverride);
        if (!globalThis.navigator?.locks?.request) return run();
        return globalThis.navigator.locks.request(lockName, { mode: 'exclusive' }, run);
      };
      if (pathname === '/outliner/move') {
        return earlyResponse
          ? runWithTail(tails => moveOneUnlocked(body?.path, null, null, '', null, body?.expected_provider_id, tails))
          : moveOne(body?.path, null, null, '', null, body?.expected_provider_id);
      }
      const items = body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) {
        throw Object.assign(new Error('移動する項目は1〜100件まで指定できます'), { status: 400 });
      }
      // Folders cannot be recognized from the path, so every well-formed batch
      // is staged; the final checkpoint decides whether references defer.
      const stageBatchTogether = supportsDeferredBatch && items.every(item => typeof item?.path === 'string' && item.path.trim());
      const runBatch = async (tails = null) => {
        const results = [];
        const mappings = [];
        const versionMoves = [];
        const batchResult = () => {
          const failed = results.filter(row => !row.ok);
          return { ok: !failed.length, results, failed };
        };
        let batchJournalContext = null;
        const preflightFailures = new Map();
        const cachedStatForMoveItem = (itemPath, expectedId) => {
          if (!(provider._metaCache instanceof Map)) return undefined;
          let meta = provider._metaCache.get(itemPath);
          if (meta === undefined && typeof provider._dropboxLocation === 'function') {
            try {
              const targetLoc = provider._dropboxLocation(itemPath);
              const targetKey = `${targetLoc?.namespaceKind || 'home'}|${String(targetLoc?.path || '').toLowerCase()}`;
              for (const [k, v] of provider._metaCache.entries()) {
                const loc = provider._dropboxLocation(k);
                if (`${loc?.namespaceKind || 'home'}|${String(loc?.path || '').toLowerCase()}` === targetKey) {
                  meta = v;
                  break;
                }
              }
            } catch (_) {}
          }
          if (!meta || !meta.id || (meta['.tag'] !== 'folder' && !meta.rev)) return undefined;
          if (expectedId && String(meta.id) !== expectedId) return undefined;
          return {
            kind: meta['.tag'] === 'folder' ? 'directory' : 'file',
            path: itemPath,
            meta,
          };
        };
        if (moveJournal?.prepareBatch && moveJournal?.snapshot) {
          try {
            // One CAS session: the snapshot read is the base of prepareBatch.
            const batchWriteSession = { prepareMoveJournal: stageBatchTogether };
            const statAll = (async () => {
              const stats = new Array(items.length);
              const missingByParent = new Map();
              for (let idx = 0; idx < items.length; idx += 1) {
                const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                if (!itemPath) continue;
                const expectedId = String(items[idx]?.expected_provider_id || '').trim();
                const hit = cachedStatForMoveItem(itemPath, expectedId);
                if (hit) {
                  stats[idx] = hit;
                } else {
                  const parentDir = _dirname(itemPath);
                  if (!missingByParent.has(parentDir)) missingByParent.set(parentDir, []);
                  missingByParent.get(parentDir).push(idx);
                }
              }
              if (typeof provider.listEntries === 'function') {
                const bulkParents = [...missingByParent.entries()].filter(([, idxs]) => idxs.length >= 2);
                await Promise.all(bulkParents.map(async ([parentDir, idxs]) => {
                  try {
                    await provider.listEntries(parentDir);
                    for (const idx of idxs) {
                      const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                      const expectedId = String(items[idx]?.expected_provider_id || '').trim();
                      const hit = cachedStatForMoveItem(itemPath, expectedId);
                      if (hit) stats[idx] = hit;
                    }
                  } catch (_) {}
                }));
              }
              const remaining = [];
              for (let idx = 0; idx < items.length; idx += 1) {
                const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                if (itemPath && stats[idx] === undefined) remaining.push(idx);
              }
              let next = 0;
              const worker = async () => {
                while (next < remaining.length) {
                  const index = remaining[next++];
                  const itemPath = _normalizeFolderPath(items[index]?.path || '');
                  stats[index] = await statMovePath(provider, itemPath).then(value => value || null, () => undefined);
                }
              };
              await Promise.all(Array.from({ length: Math.min(6, remaining.length) }, worker));
              return stats;
            })();
            const destNamesPromise = !rejectConflict && typeof provider.listEntries === 'function'
              ? provider.listEntries(destFolder).then(
                rows => new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase())),
                () => null,
              )
              : Promise.resolve(null);
            // Validate the target during journal staging. Every non-entry in
            // this batch has the same destination and uses the same type read.
            let destinationKind;
            const readDestinationKind = typeof _databaseKind === 'function'
              ? () => destinationKind ??= _databaseKind(provider, destFolder) : undefined;
            const destinationChecks = statAll.then(stats => Promise.all(stats.map((stat, index) => {
              if (!stat) return false;
              return _rejectNonEntryIntoSheet(provider, destFolder, _normalizeFolderPath(items[index].path),
                stat.kind === 'directory', readDestinationKind).then(() => true, () => false);
            })), () => []);
            const [snapshot, preStats, destTakenNames] = await Promise.all([
              moveJournal.snapshot(provider, 'cloud-file-move', 512, batchWriteSession), statAll, destNamesPromise,
            ]);
            const allocateBatchConflictDest = async (entryName, isFile) => {
              if (!destTakenNames) return (await _moveConflictName(provider, destFolder, entryName, isFile)).path;
              const split = _splitNameAndExt(entryName);
              const baseName = isFile ? split.stem : entryName;
              const ext = isFile ? split.ext : '';
              let candidateName = isFile ? (baseName + ext) : baseName;
              if (!destTakenNames.has(candidateName.toLowerCase())) {
                destTakenNames.add(candidateName.toLowerCase());
                return _joinPath(destFolder, candidateName);
              }
              for (let counter = 1; counter < 10000; counter += 1) {
                candidateName = `${baseName}_${String(counter).padStart(4, '0')}${ext}`;
                if (!destTakenNames.has(candidateName.toLowerCase())) {
                  destTakenNames.add(candidateName.toLowerCase());
                  return _joinPath(destFolder, candidateName);
                }
              }
              candidateName = `${baseName}_${Date.now()}${ext}`;
              destTakenNames.add(candidateName.toLowerCase());
              return _joinPath(destFolder, candidateName);
            };
            const previousById = new Map([...snapshot.prepared, ...snapshot.completed].map(row => [row.operation_id, row]));
            const entries = [];
            const itemOperationIds = [];
            const freshStats = new Map();
            for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
              const item = items[itemIndex];
              const sourcePath = _normalizeFolderPath(item?.path || '');
              if (!sourcePath) throw new Error('移動元が指定されていません');
              const explicitOperationId = String(item?.operation_id || '');
              const previous = previousById.get(explicitOperationId);
              if (previous) assertMoveReplay(previous, sourcePath);
              const operationId = explicitOperationId || newMoveOperationId();
              if (!/^[a-f0-9]{32}$/.test(operationId)) throw new Error('移動操作IDが不正です');
              itemOperationIds[itemIndex] = operationId;
              const fresh = previous ? null : preStats[itemIndex] !== undefined ? preStats[itemIndex]
                : await statMovePath(provider, sourcePath);
              if (!previous) freshStats.set(operationId, fresh);
              const source = previous ? null : fresh || await _resolveEntryHandle(provider, sourcePath);
              const kind = previous?.intent?.kind || source?.kind;
              if (!kind) throw new Error('一括記録を作成する移動ではありません');
              if (destFolder === _dirname(sourcePath)) continue;
              const destination = previous?.intent?.destination
                || (rejectConflict ? _joinPath(destFolder, _basename(sourcePath))
                  : await allocateBatchConflictDest(_basename(sourcePath), kind === 'file'));
              const providerId = String(fresh?.meta?.id || fresh?.meta?.provider_id || previous?.intent?.provider_id || '');
              const providerRev = String(fresh?.meta?.rev || fresh?.meta?.revision || previous?.intent?.provider_rev || '');
              if (!providerId) throw new Error('移動元のprovider identityを確認できません');
              const expectedProviderId = String(item?.expected_provider_id || '').trim();
              if (expectedProviderId && providerId !== expectedProviderId) {
                preflightFailures.set(itemIndex, { status: 409, detail: sourceChanged });
                continue;
              }
              const payload = { path: sourcePath, destination, kind, provider_id: providerId, provider_rev: providerRev, aftercare_completed: [] };
              const aliasScope = previous?.intent?.alias_scope || (!previous && stageBatchTogether && canDeferMoveReferences(sourcePath, kind)
                ? await alias.scopeForMove(provider, sourcePath, destination).catch(() => '') : '');
              entries.push({ operationId, payload, itemIndex, intent: {
                source: sourcePath, destination, kind, provider_id: providerId, provider_rev: providerRev,
                aftercare_completed: [], ...(aliasScope ? { alias_scope: aliasScope } : {}),
              } });
            }
            const preparedResult = entries.length
              ? await moveJournal.prepareBatch(provider, 'cloud-file-move', entries, batchWriteSession)
              : { prepared: new Map(), completed: new Map() };
            batchJournalContext = {
              entries, itemOperationIds, prepared: preparedResult.prepared, completed: preparedResult.completed,
              freshStats, batchReceipts: new Map(),
            };
            if (typeof provider.movePathsBatch === 'function' && entries.length >= 2) {
              const allowedInDestination = await destinationChecks;
              const batchMoveCalls = [];
              for (const entry of entries) {
                if (preparedResult.completed.has(entry.operationId)) continue;
                const { path: srcPath, destination: dstPath, kind: entryKind, provider_id: pid, provider_rev: prev } = entry.payload;
                const fStat = freshStats.get(entry.operationId);
                if (!fStat && !freshStats.has(entry.operationId)) continue;
                if (!fStat) continue;
                let eligible = allowedInDestination[entry.itemIndex] === true;
                try {
                  _rejectProductionStructureMutation(srcPath, '移動');
                  if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(srcPath)) eligible = false;
                  if (entryKind === 'directory' && (destFolder === srcPath || destFolder.startsWith(srcPath + '/'))) eligible = false;
                } catch (_) {
                  eligible = false;
                }
                if (!eligible) continue;
                batchMoveCalls.push({
                  operationId: entry.operationId,
                  from_path: srcPath,
                  to_path: dstPath,
                  preparedSource: pid ? { id: pid, rev: prev, path: srcPath } : null,
                });
              }
              if (batchMoveCalls.length >= 2) {
                const batchRows = await provider.movePathsBatch(batchMoveCalls, {
                  autorename: !rejectConflict,
                  createParent: false,
                  perEntryAccessErrors: true,
                });
                for (let idx = 0; idx < batchMoveCalls.length; idx += 1) {
                  batchJournalContext.batchReceipts.set(batchMoveCalls[idx].operationId, batchRows[idx]);
                }
              }
            }
          } catch (error) {
            // Preflight is an optimization. A failed preflight leaves the
            // existing per-item journal path as the safe fallback.
            batchJournalContext = null;
          }
        }
        for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
          const item = items[itemIndex];
          const path = item?.path;
          try {
            if (typeof path !== 'string' || !path.trim()) {
              throw Object.assign(new Error('移動元が指定されていません'), { status: 400 });
            }
            const preflightFailure = preflightFailures.get(itemIndex);
            if (preflightFailure) {
              results.push({ ok: false, path, status: preflightFailure.status, detail: preflightFailure.detail });
              continue;
            }
            const executeItem = stageBatchTogether ? moveOneUnlocked : moveOne;
            const value = await executeItem(path, mappings, versionMoves,
              item?.operation_id || batchJournalContext?.itemOperationIds?.[itemIndex], batchJournalContext, item?.expected_provider_id,
              stageBatchTogether && batchJournalContext ? tails : null);
            results.push({ ok: true, path, value });
          } catch (error) {
            const cancelled = error?.name === 'AbortError';
            results.push({
              ok: false, path, status: cancelled ? 499 : Number(error?.status) || 500,
              detail: cancelled ? '時間内に移動を開始できませんでした' : error?.message || '移動できませんでした',
            });
          }
        }
        const finishBatch = async () => {
        if (mappings.length) {
          let batchAftercareFailed = false;
          await flushAssetMoves();
          if (window.MeldexRuntimeAdapter?.isBrowserMode?.()) {
            await _relocateMovedVersionHistory(provider, versionMoves);
          }
          for (const { value, warnings } of versionMoves) {
            if (warnings.length) {
              value.warnings = [...(value.warnings || []), ...new Set(warnings)];
            }
          }
          if (typeof _rewriteStoredPathsBatchForProvider === 'function') {
            const warnings = [];
            await _runPostMutationStep(warnings, 'stored-paths', () => _rewriteStoredPathsBatchForProvider(provider, mappings));
            batchAftercareFailed ||= warnings.length > 0;
            if (warnings.length) {
              for (const row of results) {
                if (row.ok && !row.value.unchanged) row.value.warnings = [...(row.value.warnings || []), ...warnings];
              }
            }
          }
          if (batchJournalContext && stageBatchTogether && !batchAftercareFailed
              && versionMoves.every(row => !row.value.warnings?.length && row.journalRecord?.state === 'prepared'
                && row.journalRecord.intent?.alias_scope
                && canDeferMoveReferences(row.mapping.oldPath, row.mapping.isFolder ? 'directory' : 'file'))
              && await (async () => {
                for (const row of versionMoves) {
                  if (row.mapping.isFolder && !await folderAllowsDeferredReferences(provider, row.mapping.newPath)) return false;
                }
                return true;
              })()) {
            const group = newMoveOperationId();
            const entries = versionMoves.map(({ operationId, journalPayload, journalRecord, mapping }) => ({
              operationId, payload: journalPayload, intent: { ...journalRecord.intent, reference_rewrite_pending: true,
                ...(mapping.isFolder ? {} : { alias_publication_pending: true }), reference_batch_id: group },
            }));
            let deferred = false;
            try {
              const folderAliases = versionMoves.filter(row => row.mapping.isFolder).map(({ mapping, value }) => ({
                oldPath: mapping.oldPath, newPath: mapping.newPath, providerId: value.provider_id || '', isFolder: true,
              }));
              // Children of moved folders resolve only through a published
              // folder alias; publish it before references are deferred.
              if (folderAliases.length) {
                const published = await alias.recordBatch(provider, folderAliases);
                if (published?.count !== folderAliases.length) throw new Error('フォルダの旧パス互換を記録できません');
              }
              await moveJournal.updateIntentsBatch(provider, 'cloud-file-move', entries);
              deferred = true;
            } catch (error) {
              console.warn('[cloud-move] 一括移動の参照更新を予約できないため、移動の応答前に更新します。', error);
            }
            if (deferred) {
              for (let index = 0; index < versionMoves.length; index += 1) {
                versionMoves[index].value.aftercare_pending = pendingMoveFollowUp(entries[index].intent);
              }
              try { referenceWorker.enqueue(); }
              catch (error) { console.warn('[cloud-move] 起動時に一括移動の参照更新を再開します。', error); }
              return batchResult();
            }
          }
          const aliasWarnings = [];
          await _runPostMutationStep(aliasWarnings, 'path-alias', async () => {
            const alias = window.MeldexCloudPathAlias;
            if (typeof alias?.recordBatch !== 'function') throw new Error('Cloud移動の旧パス互換台帳を利用できません');
            await alias.recordBatch(provider, versionMoves.map(({ mapping, value }) => ({
              oldPath: mapping.oldPath, newPath: mapping.newPath, providerId: value.provider_id || '',
              isFolder: mapping.isFolder,
            })));
          });
          batchAftercareFailed ||= aliasWarnings.length > 0;
          if (aliasWarnings.length) {
            const { value } = versionMoves[0];
            value.warnings = [...(value.warnings || []), ...aliasWarnings];
          }
          const finalizeBatchReferencesAndJournal = async () => {
            const warnings = [];
            await _runPostMutationStep(warnings, 'references', async () => {
              const relocate = await _relocateReferencesBatch(provider, mappings, { pathAliases: true });
              versionMoves[0].value.relocate = relocate;
              batchAftercareFailed ||= !!relocate.failed_count;
            });
            batchAftercareFailed ||= warnings.length > 0;
            if (warnings.length) {
              const { value } = versionMoves[0];
              value.warnings = [...(value.warnings || []), ...warnings];
            }
            if (!batchAftercareFailed && moveJournal?.complete) {
              const completionEntries = versionMoves.filter(row => row.journalRecord && !row.value.warnings?.length).map(row => ({
                operationId: row.operationId, payload: row.journalPayload,
                result: { ...row.value, operation_id: row.operationId },
              }));
              const journalWarnings = [];
              await _runPostMutationStep(journalWarnings, 'move-journal-complete', async () => {
                if (batchJournalContext && moveJournal.completeBatch) {
                  await moveJournal.completeBatch(provider, 'cloud-file-move', completionEntries);
                } else {
                  await Promise.all(completionEntries.map(entry => moveJournal.complete(
                    provider, entry.operationId, 'cloud-file-move', entry.payload, entry.result,
                  )));
                }
              });
              if (journalWarnings.length) {
                for (const { value } of versionMoves) {
                  if (value.operation_id) value.warnings = [...(value.warnings || []), ...journalWarnings];
                }
              }
            }
            return warnings;
          };
          if (Array.isArray(tails?.referenceTails)) {
            tails.referenceTails.push(async () => {
              await finalizeBatchReferencesAndJournal();
              finishedTail(versionMoves[0]?.value, versionMoves.flatMap(row => row.value.warnings || []));
            });
          } else {
            await finalizeBatchReferencesAndJournal();
          }
        }
        };
        if (tails?.length) {
          // Every committed item answers now; the batch updates follow the
          // item updates inside the same move lock.
          tails.push(async () => {
            await finishBatch();
            if (!tails.referenceTails?.length) {
              finishedTail(versionMoves[0]?.value, versionMoves.flatMap(row => row.value.warnings || []));
            }
          });
          return batchResult();
        }
        await finishBatch();
        return batchResult();
      };
      // Keep the prepared batch intact until its final checkpoint. A worker
      // in another tab must not recover an individual move mid-batch.
      if (stageBatchTogether && earlyResponse) return runWithTail(tails => runBatch(tails));
      const lockName = `meldex:cloud-file-move:${moveLockScope || destFolder}`;
      return stageBatchTogether && globalThis.navigator?.locks?.request
        ? globalThis.navigator.locks.request(lockName, { mode: 'exclusive' }, () => runBatch()) : runBatch();
    }

    // 一括改名の物理移動はproviderがまとめて行い、副作用はこの同一操作IDの
    // aftercareへ集約する。単件/outliner/moveをファイル数分呼ばない。
    if (!window.MeldexCloudBatchRenameAftercare) {
      window.MeldexCloudBatchRenameAftercare = {
        async prepare() {
          return new Map();
        },
        async apply({ provider, entries, operationId, direction }) {
          const warnings = [];
          const mappings = (entries || []).map(entry => ({
            oldPath: direction === 'reverse' ? entry.destination : entry.source,
            newPath: direction === 'reverse' ? entry.source : entry.destination,
            isFolder: false,
          }));
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsBatchForProvider === 'function'
              ? _rewriteStoredPathsBatchForProvider(provider, mappings)
              : Promise.all(mappings.map(row => _rewriteStoredPathsForProvider(provider, row.oldPath, row.newPath, false)))
          ));
          for (const entry of entries || []) {
            const oldPath = direction === 'reverse' ? entry.destination : entry.source;
            const newPath = direction === 'reverse' ? entry.source : entry.destination;
            await _runPostMutationStep(warnings, 'csv-sidecars', () => _relocateCsvSidecars(provider, oldPath, newPath, false, false));
            await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath, isFolder: false, operationId,
              ...(/^id:[A-Za-z0-9_-]+$/.test(entry.stable_id) && provider._idPathIndex?.get?.(entry.stable_id) === newPath
                ? { providerId: entry.stable_id } : {}) }, warnings);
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
          return { ok: warnings.length === 0 && !relocate.failed_count, warnings, relocate };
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
      const stack = Array.isArray(options.manifestEntries) && sourceKind === 'directory'
        ? options.manifestEntries
            .filter(entry => entry && entry.kind !== 'directory' && entry.path)
            .map(entry => ({ path: entry.path, kind: 'file' }))
        : [{ path, kind: sourceKind }];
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
          const publishedMeta = options.publishedImageMeta?.get?.(item.path) || null;
          imageCopies.push({
            path: item.path,
            source_locator: sourceLocator,
            ...(publishedMeta ? { meta: publishedMeta } : {}),
          });
          continue;
        }
        // 新形式（.mfrm など1ファイルにまとめた文書）も、旧形式と同じく複製後の識別番号を登録する。
        const packageFormat = window.MeldexDocumentPackage?.formatForPath?.(sourceLocator) || null;
        if (!packageFormat && !/\.(?:md|mel-board|mel-scenario|mel-sheet|mel-form|mel-map|mel-chat)$/i.test(sourceLocator)) {
          continue;
        }
        const preverified = options.publishedSnapshots?.get?.(item.path) || null;
        let text;
        let meta;
        if (preverified && typeof preverified.text === 'string' && preverified.id && preverified.rev) {
          text = preverified.text;
          meta = { id: preverified.id, rev: preverified.rev };
        } else {
          const verifiedRead = typeof provider.readBytesIdentityFresh === 'function';
          if (!verifiedRead && typeof provider.readBytesFresh !== 'function') throw new Error('Dropbox bytes fresh read契約を利用できません');
          const read = verifiedRead ? await provider.readBytesIdentityFresh(item.path) : await provider.readBytesFresh(item.path);
          text = packageFormat
            ? String((await window.MeldexDocumentPackage.decode(sourceLocator, read.bytes, { includeAttachments: false, hydrateImages: false })).content || '')
            : new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
          // The strict snapshot binds bytes to the downloaded object and checks
          // its current identity. Older providers retain their readback checks.
          meta = verifiedRead ? { id: read.provider_id, rev: read.revision }
            : read.metadata?.id && read.metadata?.rev === read.revision
              ? read.metadata : await _providerObjectIdentity(provider, item.path, null);
          if (!meta?.id || !meta?.rev || String(read.revision || '') !== String(meta.rev)) {
            throw Object.assign(new Error('Dropbox bytes readback後にprovider identityが変更されました'), { status: 409 });
          }
        }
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
      const preMeta = item.meta
        || (provider?._metaCache instanceof Map ? provider._metaCache.get(_normalizeFolderPath(item.path)) : null);
      if (preMeta?.id && preMeta?.rev && /^[a-f0-9]{64}$/i.test(String(preMeta.content_hash || ''))) {
        const contentHash = String(preMeta.content_hash).toLowerCase();
        const prepared = await aftercare.prepare(provider, item.path, null, {
          filename: _basename(item.source_locator),
          source: 'cloud-copy',
          stableIntent: `cloud-copy-derivative:${preMeta.id}`,
          contentHash,
        });
        const result = await aftercare.record(provider, item.path, null, {
          prepared,
          contentHash,
          uploadMeta: preMeta,
        });
        if (result?.aftercare_pending) {
          throw Object.assign(new Error('Cloud画像identity claimが再試行待ちです'), {
            status: 503, meldexCode: 'cloud_image_copy_claim_pending',
          });
        }
        return result;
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

    async function _claimPublishedCloudIdentities(provider, path, sourceKind, options = {}) {
      const collected = await _collectCloudIdentityCandidates(provider, path, sourceKind, path, options);
      let nextDoc = 0;
      const docWorker = async () => {
        while (nextDoc < collected.items.length) {
          const item = collected.items[nextDoc++];
          await window.MeldexIdentityClaims.claimIdentity(
            collected.adapter, collected.boundary, item.kind, item.uid, item.canonical,
          );
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, collected.items.length) }, docWorker));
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
        reuseRecentConfirmation: true,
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
      if (confirmationItems.length >= 2 && typeof provider.movePathsBatch === 'function') {
        const results = new Array(confirmationItems.length);
        const batchPlans = [];
        const trashTakenByDir = new Map();
        const getTrashTaken = async trashDir => {
          if (trashTakenByDir.has(trashDir)) return trashTakenByDir.get(trashDir);
          await _directoryHandle(provider, trashDir, true);
          let set = new Set();
          try {
            const rows = await _listDirectoryEntries(provider, trashDir);
            set = new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase()));
          } catch (_) {}
          trashTakenByDir.set(trashDir, set);
          return set;
        };
        const findDescendantCount = (targetPath) => {
          for (const grp of consumed?.receipt?.groups || []) {
            const idx = Array.isArray(grp.localTargets)
              ? grp.localTargets.findIndex(t => _normalizeFolderPath(t?.path || '') === targetPath)
              : -1;
            if (idx >= 0 && Number.isFinite(Number(grp.states?.[idx]?.descendantCount))) {
              return Number(grp.states[idx].descendantCount);
            }
          }
          return 0;
        };
        for (let idx = 0; idx < confirmationItems.length; idx += 1) {
          const item = confirmationItems[idx];
          const targetPath = _normalizeFolderPath(item.path);
          try {
            if (!targetPath) throw new Error('削除対象が指定されていません');
            await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, {
              action: 'delete', includeDescendants: item.kind === 'folder',
            });
            const source = await _resolveEntryHandle(provider, targetPath);
            if (!source || /\.csv$/i.test(targetPath)) {
              results[idx] = {
                ok: true,
                value: await _deleteOutlinerPathToTrash(provider, item.path, {
                  item, receipt: consumed.receipt, reuseRecentConfirmation: true,
                  queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
                }),
              };
              continue;
            }
            const parsedSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(targetPath);
            const trashDir = parsedSource && window.MeldexSourceFolderRegistry?.sourcePath
              ? window.MeldexSourceFolderRegistry.sourcePath(parsedSource.sourceId, '_trash')
              : PWA_TRASH_DIR;
            const taken = await getTrashTaken(trashDir);
            const originalName = _basename(targetPath);
            const split = _splitNameAndExt(originalName);
            let destName = originalName;
            for (let counter = 1; taken.has(destName.toLowerCase()) || taken.has((destName + '._trash_meta.json').toLowerCase()); counter += 1) {
              destName = source.kind !== 'directory'
                ? `${split.stem}_${String(counter).padStart(4, '0')}${split.ext}`
                : `${originalName}_${String(counter).padStart(4, '0')}`;
            }
            taken.add(destName.toLowerCase());
            taken.add((destName + '._trash_meta.json').toLowerCase());
            const destPath = _joinPath(trashDir, destName);
            const metaPath = destPath + '._trash_meta.json';
            const annotationPlan = await _prepareAnnotationsForPathMutation(provider, {
              action: 'delete', oldPath: targetPath, newPath: destPath, isFolder: source.kind === 'directory',
            });
            batchPlans.push({
              idx, item, targetPath, source, trashDir, destName, destPath, metaPath, annotationPlan,
              itemCount: source.kind === 'directory' ? findDescendantCount(targetPath) : 1,
            });
          } catch (error) {
            results[idx] = { ok: false, error: error?.message || String(error) };
          }
        }
        if (batchPlans.length === 1) {
          const p = batchPlans[0];
          try {
            results[p.idx] = {
              ok: true,
              value: await _deleteOutlinerPathToTrash(provider, p.item.path, {
                item: p.item, receipt: consumed.receipt, reuseRecentConfirmation: true,
                queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
              }),
            };
          } catch (error) {
            results[p.idx] = { ok: false, error: error?.message || String(error) };
          }
        } else if (batchPlans.length >= 2) {
          const gate = window.MeldexCloudDeleteConfirmation;
          await gate.revalidateProviderDelete({
            provider, receipt: consumed.receipt, items: batchPlans.map(p => p.item),
            reuseRecentConfirmation: true,
            queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
          });
          await Promise.all(batchPlans.map(p => provider.writeJson(p.metaPath, {
            original_path: p.targetPath,
            trash_root: p.trashDir,
            deleted_at: new Date().toISOString(),
            itemCount: p.itemCount,
            csv_sidecar_trash_path: '',
          })));
          const generation = provider._folderSnapshotGeneration;
          const moveRows = await provider.movePathsBatch(
            batchPlans.map(p => ({ from_path: p.targetPath, to_path: p.destPath })),
            { autorename: false, createParent: false, perEntryAccessErrors: true },
          );
          for (let i = 0; i < batchPlans.length; i += 1) {
            const p = batchPlans[i];
            const row = moveRows[i];
            if (!row?.ok) {
              await provider.deletePath(p.metaPath).catch(() => {});
              results[p.idx] = { ok: false, error: row?.error?.message || '削除に失敗しました' };
              continue;
            }
            const warnings = [];
            window.MeldexCloudPathAlias?.rememberBacklinkTrash?.(provider, p.targetPath, row.metadata, generation);
            if (typeof _removeStoredPathEntries === 'function') {
              _removeStoredPathEntries(p.targetPath, p.source.kind === 'directory');
            }
            await _runPathMutationHooksSafe({
              action: 'delete', path: p.targetPath, isFolder: p.source.kind === 'directory', trashPath: p.destPath,
            }, warnings);
            await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
              action: 'delete', oldPath: p.targetPath, isFolder: p.source.kind === 'directory',
              trashPath: p.destPath, annotationPlan: p.annotationPlan,
            }));
            results[p.idx] = { ok: true, value: { ok: true, trash_name: p.destName, trash_root: p.trashDir, ..._resultWarnings(warnings) } };
          }
        }
        return { ok: true, results };
      }
      const results = [];
      for (const item of confirmationItems) {
        try {
          results.push({ ok: true, value: await _deleteOutlinerPathToTrash(provider, item.path, {
            item, receipt: consumed.receipt,
            reuseRecentConfirmation: true,
            queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
          }) });
        } catch (error) {
          results.push({ ok: false, error: error?.message || String(error) });
        }
      }
      return { ok: true, results };
    }

    async function trashRestoreDestinationExists(provider, path) {
      // Undo may have moved the file under an equivalent spelling of its
      // Dropbox path. Use fresh metadata for the restore conflict decision.
      if (typeof provider.statPathFresh === 'function') {
        return !!(await provider.statPathFresh(path, { skipMissingGuard: true }));
      }
      return _pathExists(provider, path);
    }

    async function restoreOutlinerItem(provider, body) {
      const trashName = _validateItemName(body?.trash_name || '', 'trash_name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, trashName);
      const metaPath = trashPath + '._trash_meta.json';
      const source = await _resolveEntryHandle(provider, trashPath);
      const meta = await _readJsonSafe(provider, metaPath, {});
      let originalPath = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '');
      const requireUnlocked = path => window.MeldexFileLockStore?.requireUnlocked?.(provider, path,
        { action: 'restore', includeDescendants: source?.kind === 'directory' });
      await requireUnlocked(originalPath);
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
      if (await trashRestoreDestinationExists(provider, originalPath)) {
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
        for (let counter = 2; await trashRestoreDestinationExists(provider, originalPath); counter += 1) {
          originalPath = _joinPath(baseDir, source.kind === 'directory'
            ? `${_basename(basePath)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
        }
        await requireUnlocked(originalPath);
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

    if (pathname === '/outliner/restore' && method === 'POST') {
      return restoreOutlinerItem(await _requirePwaProvider('readwrite'), body);
    }

    if (pathname === '/outliner/restore-batch' && method === 'POST') {
      const items = body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) {
        throw Object.assign(new Error('復元対象は1件以上100件以下です'), { status: 400 });
      }
      const provider = await _requirePwaProvider('readwrite');
      if (items.length >= 2 && typeof provider.movePathsBatch === 'function') {
        const results = new Array(items.length);
        const batchRestores = [];
        const claimedRestoreTargets = new Set();
        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx];
          try {
            const trashName = _validateItemName(item?.trash_name || '', 'trash_name');
            const trashRoot = await _resolveAllowedTrashRoot(item?.trash_root);
            const trashPath = _joinPath(trashRoot.path, trashName);
            const metaPath = trashPath + '._trash_meta.json';
            const source = await _resolveEntryHandle(provider, trashPath);
            const meta = await _readJsonSafe(provider, metaPath, {});
            if (meta.sheet_row_backup || meta.sheet_row_restored || meta?.csv_sidecar_trash_path) {
              const value = await restoreOutlinerItem(provider, item);
              results[idx] = { ok: true, value, skipped: !!value.skipped };
              continue;
            }
            if (!source) throw new Error(`ゴミ箱にありません: ${trashName}`);
            let originalPath = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '');
            const requireUnlocked = path => window.MeldexFileLockStore?.requireUnlocked?.(provider, path,
              { action: 'restore', includeDescendants: source?.kind === 'directory' });
            await requireUnlocked(originalPath);
            const existsOrClaimed = async p => claimedRestoreTargets.has(p.toLowerCase()) || await trashRestoreDestinationExists(provider, p);
            if (await existsOrClaimed(originalPath)) {
              const policy = String(item?.conflict_policy || '');
              if (policy === 'skip') {
                results[idx] = { ok: true, value: { ok: true, skipped: true, conflict: true, trash_name: trashName }, skipped: true };
                continue;
              }
              if (policy !== 'keep_both') {
                const conflict = new Error(`復元先に同じ名前の項目があります: ${originalPath}`);
                conflict.status = 409; conflict.code = 'RESTORE_CONFLICT';
                throw conflict;
              }
              const split = _splitNameAndExt(_basename(originalPath));
              const baseDir = _dirname(originalPath);
              const basePath = originalPath;
              for (let counter = 2; await existsOrClaimed(originalPath); counter += 1) {
                originalPath = _joinPath(baseDir, source.kind === 'directory'
                  ? `${_basename(basePath)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
              }
              await requireUnlocked(originalPath);
            }
            claimedRestoreTargets.add(originalPath.toLowerCase());
            batchRestores.push({ idx, item, trashName, trashRoot, trashPath, metaPath, source, originalPath });
          } catch (error) {
            const detail = error?.code === 'RESTORE_CONFLICT'
              ? { code: error.code, message: error.message, choices: ['skip', 'keep_both'] }
              : error?.detail || error?.message || String(error);
            results[idx] = { ok: false, status: Number(error?.status) || 500, detail };
          }
        }
        if (batchRestores.length === 1) {
          const r = batchRestores[0];
          try {
            const value = await restoreOutlinerItem(provider, r.item);
            results[r.idx] = { ok: true, value, skipped: !!value.skipped };
          } catch (error) {
            const detail = error?.code === 'RESTORE_CONFLICT'
              ? { code: error.code, message: error.message, choices: ['skip', 'keep_both'] }
              : error?.detail || error?.message || String(error);
            results[r.idx] = { ok: false, status: Number(error?.status) || 500, detail };
          }
        } else if (batchRestores.length >= 2) {
          const parents = [...new Set(batchRestores.map(r => _dirname(r.originalPath)).filter(Boolean))];
          await Promise.all(parents.map(p => _directoryHandle(provider, p, true)));
          const moveRows = await provider.movePathsBatch(
            batchRestores.map(r => ({ from_path: r.trashPath, to_path: r.originalPath })),
            { autorename: false, createParent: false, perEntryAccessErrors: true },
          );
          await Promise.all(batchRestores.map(async (r, i) => {
            const row = moveRows[i];
            if (!row?.ok) {
              const err = row?.error;
              results[r.idx] = { ok: false, status: Number(err?.status) || 500, detail: err?.message || '復元に失敗しました' };
              return;
            }
            const warnings = [];
            await _runPathMutationHooksSafe({
              action: 'restore', oldPath: r.trashPath, newPath: r.originalPath,
              isFolder: r.source.kind === 'directory',
            }, warnings);
            await _runPostMutationStep(warnings, 'trash-metadata', async () => {
              await provider.deletePath(r.metaPath).catch(() => {});
            });
            results[r.idx] = {
              ok: true,
              value: { ok: true, restored_path: r.originalPath, trash_root: r.trashRoot.path, ..._resultWarnings(warnings) },
              skipped: false,
            };
          }));
        }
        return { ok: results.every(result => result?.ok), results };
      }
      const results = [];
      for (const item of items) {
        try {
          const value = await restoreOutlinerItem(provider, item);
          results.push({ ok: true, value, skipped: !!value.skipped });
        } catch (error) {
          const detail = error?.code === 'RESTORE_CONFLICT'
            ? { code: error.code, message: error.message, choices: ['skip', 'keep_both'] }
            : error?.detail || error?.message || String(error);
          results.push({ ok: false, status: Number(error?.status) || 500, detail });
        }
      }
      return { ok: results.every(result => result.ok), results };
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
          const isDropboxTrash = Boolean(provider && typeof provider._dropboxLocation === 'function');
          const visibleTrashEntries = entries.filter(entry => !entry.name.endsWith('._trash_meta.json') && !entry.name.endsWith('._csv_meta.json'));
          const loadedRows = new Array(visibleTrashEntries.length);
          let nextTrashIdx = 0;
          await Promise.all(Array.from({ length: Math.min(4, visibleTrashEntries.length) }, async () => {
            while (nextTrashIdx < visibleTrashEntries.length) {
              const idx = nextTrashIdx++;
              const entry = visibleTrashEntries[idx];
              const entryPath = _joinPath(trashRoot.path, entry.name);
              const meta = await _readJsonSafe(provider, entryPath + '._trash_meta.json', {});
              let size = 1;
              if (entry.handle.kind === 'directory') {
                if (meta?.itemCount !== undefined && Number.isFinite(Number(meta.itemCount))) {
                  size = Math.max(0, Number(meta.itemCount));
                } else if (!isDropboxTrash) {
                  size = await _countFolderEntriesIncludingTrash(provider, entryPath).catch(() => 0);
                } else {
                  size = Number.isFinite(Number(meta?.file_count)) ? Number(meta.file_count) : 0;
                }
              }
              loadedRows[idx] = { entry, entryPath, meta, size };
            }
          }));
          for (const { entry, entryPath, meta, size } of loadedRows) {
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
      if (await trashRestoreDestinationExists(provider, destPath)) {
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
        for (let counter = 2; await trashRestoreDestinationExists(provider, destPath); counter += 1) {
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
