/* ==============================
   gb-db-core.js: シート共通 helper

   gb-database.js / gb-db-props.js から共有される基礎 helper を分離。
   panel-local state と互換 global state の境界をここで吸収する。
   ============================== */

const DB_CACHE_TTL_MS = {
  relation: 30000,
  metadata: 30000,
  rollup: 30000,
};

// メニュー項目の実行。項目の処理が Promise を返す場合も完了まで待ち、
// 失敗を握り潰さずに理由つきで表示する（メニュー描画側の共通実行関数）。
async function _dbRunMenuItemAction(action, ...args) {
  if (typeof action !== 'function') return undefined;
  try {
    return await action(...args);
  } catch (error) {
    console.warn('[Meldex] メニューの操作に失敗しました', error);
    if (typeof showStatus === 'function') {
      showStatus('操作を完了できませんでした: ' + (error?.message || String(error || '原因不明のエラー')), true);
    }
    return undefined;
  }
}

// Start a topic read at the beginning of a Sheet open gesture, before editor
// flushing and pane retargeting. selectEntity() consumes the same promise once;
// this overlaps one request and deliberately does not become a stale data cache.
const _dbEntityOpenLoads = new Map();

function _dbWarmEntityForOpen(entityPath) {
  const path = String(entityPath || '').trim();
  if (!path || typeof apiFetch !== 'function') return null;
  const existing = _dbEntityOpenLoads.get(path);
  if (existing?.promise) return existing.promise;
  const entry = { promise: null, cleanupTimer: null };
  entry.promise = Promise.resolve().then(() => apiFetch(
    '/entity?path=' + encodeURIComponent(path),
    { foreground: true },
  )).catch((error) => {
    if (_dbEntityOpenLoads.get(path) === entry) _dbEntityOpenLoads.delete(path);
    throw error;
  });
  entry.cleanupTimer = setTimeout(() => {
    if (_dbEntityOpenLoads.get(path) === entry) _dbEntityOpenLoads.delete(path);
  }, 5000);
  _dbEntityOpenLoads.set(path, entry);
  return entry.promise;
}

async function _dbFetchEntityForOpen(entityPath) {
  const path = String(entityPath || '').trim();
  const entry = _dbEntityOpenLoads.get(path);
  const promise = entry?.promise || _dbWarmEntityForOpen(path);
  try {
    return await promise;
  } finally {
    const activeEntry = _dbEntityOpenLoads.get(path);
    if (activeEntry?.promise === promise) {
      if (activeEntry.cleanupTimer) clearTimeout(activeEntry.cleanupTimer);
      _dbEntityOpenLoads.delete(path);
    }
  }
}

function _dbForgetEntityOpenLoad(entityPath) {
  const path = String(entityPath || '').trim();
  const entry = _dbEntityOpenLoads.get(path);
  if (entry?.cleanupTimer) clearTimeout(entry.cleanupTimer);
  _dbEntityOpenLoads.delete(path);
}

function _dbEntityHasPendingEditorFlush(entityPath) {
  const path = String(entityPath || '').replace(/\\/g, '/');
  if (!path) return false;
  const pendingNotePath = window._noteAutoSaveTimer
    ? String(window._pendingNoteAutoSavePc?.dataset?.path || '').replace(/\\/g, '/')
    : '';
  const entityEditor = document.getElementById('entity-freetext');
  const pendingEntityPath = window._ftAutoSaveTimer
    ? String(entityEditor?.dataset?.entityPath || '').replace(/\\/g, '/')
    : '';
  return pendingNotePath === path || pendingEntityPath === path;
}

function _dbSheetTransitionRoot(ctx) {
  return (typeof _paneElById === 'function' ? _paneElById(ctx, 'db-view-container') : null)
    || (!ctx ? document.getElementById('db-view-container') : null);
}

// Sheet surfaces are shared between pane tabs. Mask and clear them before an
// async open so a previous Sheet or view cannot be painted as the destination.
function _dbBeginSheetTransition(ctx, dbPath) {
  const root = _dbSheetTransitionRoot(ctx);
  if (!root) return 0;
  const requestedPath = String(dbPath || '');
  const token = (Number(ctx?._dbTransitionSeq || root.dataset.dbTransitionToken || 0) || 0) + 1;
  if (ctx) ctx._dbTransitionSeq = token;
  root.dataset.dbTransitionToken = String(token);
  root.dataset.dbTransitionPath = requestedPath;
  root.setAttribute('aria-busy', 'true');

  if (typeof clearPivot === 'function') clearPivot(ctx);
  const surfaces = ['tree-view', 'gallery-view', 'kanban-view', 'timeline-view', 'chart-view', 'graph-view', 'form-view'];
  for (const id of surfaces) {
    const surface = root.querySelector('#' + id + ', .' + id);
    if (surface) surface.replaceChildren();
  }
  root.querySelectorAll(':scope > .db-sheet-transition-mask').forEach(el => el.remove());
  const mask = document.createElement('div');
  mask.className = 'db-sheet-transition-mask';
  mask.dataset.transitionToken = String(token);
  mask.setAttribute('role', 'status');
  mask.setAttribute('aria-live', 'polite');
  mask.innerHTML = (typeof lucide === 'function' ? lucide('loaderCircle', 17) : '') + '<span>シートを読み込み中...</span>';
  root.appendChild(mask);
  return token;
}

function _dbEndSheetTransition(ctx, token) {
  if (!token) return;
  const root = _dbSheetTransitionRoot(ctx);
  if (!root || Number(root.dataset.dbTransitionToken || 0) !== Number(token)) return;
  root.querySelectorAll(':scope > .db-sheet-transition-mask').forEach(el => el.remove());
  root.removeAttribute('aria-busy');
  delete root.dataset.dbTransitionPath;
}

// All ordinary opens originating in a sheet use the source sheet's preference,
// including related rows in another sheet and files displayed in image columns.
async function _dbOpenConfiguredTarget(path, label, options = {}) {
  if (!path) return false;
  if (/^https?:\/\//i.test(String(path).trim())) {
    if (typeof openExternalBrowserUrl === 'function') return (await openExternalBrowserUrl(path)) !== false;
    if (typeof apiPost === 'function') {
      await apiPost('/open-external-url', { url: path }, { silentError: true })
        .catch(() => window.open?.(path, '_blank', 'noopener'));
      return true;
    }
    window.open?.(path, '_blank', 'noopener');
    return true;
  }
  const ctx = options.ctx || (typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(options.sourceEl, { dbPath: options.dbPath }) : null);
  const dbPath = options.dbPath || ctx?.dbPath || state.currentDbPath || '';
  const cfg = typeof getDbViewConfig === 'function' ? getDbViewConfig(dbPath) : {};
  const panel = options.targetPanel || cfg.defaultPanel;
  const target = !options.state?.selectedAttachmentId && panel === 'main' ? 'main' : 'right-sidebar';
  const source = options.sourceEl || ctx?.containerEl;
  const fromSubpanel = !!source?.closest?.('.gb-subpanel');
  const paneId = source?.closest?.('.gb-pane')?.dataset?.paneId || ctx?.paneId;
  const pane = paneId && typeof GBLayout !== 'undefined' ? GBLayout.findNode?.(GBLayout.root, paneId)?.node : null;
  const parentSheetOrigin = {
    surface: fromSubpanel ? 'subpanel' : 'main',
    tabId: fromSubpanel ? window.GBSubPanel?.getActiveTabId?.() : pane?.tabs?.[pane.activeTabIndex]?.id,
  };
  if (target === 'main' && options.linkType === 'entity') {
    if (_dbEntityHasPendingEditorFlush(path)) {
      // A previous gesture may still have left a fulfilled read in the short
      // hand-off cache. Never consume it after saving newer editor contents.
      _dbForgetEntityOpenLoad(path);
    } else {
      // Do not await: overlap the read with the flush and pane transition below.
      _dbWarmEntityForOpen(path)?.catch(() => {});
    }
  }
  try {
    if (typeof flushPendingEditorAutosave === 'function') {
      const saved = await flushPendingEditorAutosave();
      if (saved === false || saved?.ok === false || (Array.isArray(saved) && saved.some(result =>
        result.status === 'rejected' || result.value === false || result.value?.ok === false))) {
        throw new Error('編集中の内容を保存できないため、開く操作を中止しました');
      }
    }
    if (target === 'main') {
      if (typeof openLinkInMainPane !== 'function') return false;
      if (fromSubpanel && typeof GBSubPanel !== 'undefined' && !await GBSubPanel.flush()) return false;
      if (typeof _captureDbNavigationBeforeLeave === 'function') _captureDbNavigationBeforeLeave(ctx?.paneId);
      return await openLinkInMainPane(path, label, {
        ...options,
        ...(options.linkType === 'entity' ? { state: { ...options.state, parentSheetOrigin } } : {}),
      });
    }
    if (typeof GBSubPanel === 'undefined' || typeof GBSubPanel.open !== 'function') {
      if (options.targetPanel && typeof openLinkInRightPane === 'function') return openLinkInRightPane(path, label, options);
      return false;
    }
    const entry = options.entry || await _bdResolveLinkedEntryAsync(path, label, options.linkType);
    // Reuse the same subpanel when the source sheet itself is in it. Its own
    // transition guard flushes pending edits before replacing the content.
    return await GBSubPanel.open({ type: entry.type, path: entry.path, label: entry.label,
      state: { ...(typeof GBLinkRouter !== 'undefined' ? GBLinkRouter.stateForEntry(entry) : {}),
        ...(entry.state || {}), ...(options.state || {}),
        ...(entry.type === 'entity' ? { parentSheetOrigin } : {}) } });
  } catch (error) {
    if (typeof showStatus === 'function') showStatus(error?.message || '開くことができませんでした', true);
    return false;
  }
}

async function _dbOpenConfiguredEntity(path, label, ctx, sourceEl, selectedAttachmentId) {
  try {
    const dbPath = ctx?.dbPath || _dbPathFromEntityPath(path);
    const resolvedPath = await _dbResolveEntityPathForOpen(dbPath, label, path);
    const displayName = _dbTopicDisplayName(label, ctx?.pivotData?.entities?.[label]);
    return await _dbOpenConfiguredTarget(resolvedPath, displayName, { ctx, sourceEl, linkType: 'entity',
      state: selectedAttachmentId ? { selectedAttachmentId } : undefined });
  } catch (error) {
    if (typeof showStatus === 'function') showStatus(error?.message || 'トピックの作成完了を確認できませんでした', true);
    return false;
  }
}

// property_types.source は、作成日時などのエントリメタデータ参照と、
// 外部取り込み列の管理元（例: "import"）の両方で使われている。
// 表示側が後者まで entityData._<source> と解釈すると、通常の列値を読めず空表示になるため、
// エントリメタデータを参照する予約値だけをここで明示的に判定する。
const DB_ENTITY_METADATA_PROPERTY_SOURCES = new Set(['created', 'modified', 'modified_by']);

function _dbTopicDisplayName(name, row) {
  if (typeof row?._quick_memo_title !== 'string') return name;
  const legacyTitle = String(name).match(/^\d{4}-?\d{2}-?\d{2}(?:_\d{6})?_(.+?)_(?:memo[\w-]*|[a-z0-9]{1,8})(?:_\d+)?$/i)?.[1];
  return row._quick_memo_title || legacyTitle || name;
}

function _dbPropertyMetadataSource(ptc) {
  const source = String(ptc?.source || '').trim();
  return DB_ENTITY_METADATA_PROPERTY_SOURCES.has(source) ? source : '';
}

function _dbCacheTtl(kind) {
  return DB_CACHE_TTL_MS[kind] || DB_CACHE_TTL_MS.relation;
}

function _dbCacheIsFresh(entry, kind) {
  return !!entry && Date.now() - (entry.timestamp || 0) < _dbCacheTtl(kind);
}

function _dbCloneJsonSafe(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function _dbCacheWrap(data) {
  return { data: _dbCloneJsonSafe(data), timestamp: Date.now() };
}

// 列のロック設定を取得: 'none' | 'admin' | 'locked'
function getColumnLock(dbPath, propName) {
  const cfg = getDbViewConfig(dbPath);
  return (cfg.columnLocks && cfg.columnLocks[propName]) || 'none';
}

function setColumnLock(dbPath, propName, lock, options = {}) {
  const cfg = getDbViewConfig(dbPath);
  if (!cfg.columnLocks) cfg.columnLocks = {};
  if (lock === 'none') {
    delete cfg.columnLocks[propName];
    if (Object.keys(cfg.columnLocks).length === 0) delete cfg.columnLocks;
  } else {
    cfg.columnLocks[propName] = lock;
  }
  saveDbViewConfig(dbPath, cfg, {
    historyLabel: options.label || 'シート表示: 列ロック',
    historyDetail: options.detail || propName || '',
    skipHistory: options.skipHistory === true,
  });
}

function _isAdminUser(filePath) {
  if (typeof getMyRoleForPath === 'function') return getMyRoleForPath(filePath || '') === 'owner';
  if (typeof _myTeamRole !== 'undefined') return _myTeamRole === 'owner';
  return false;
}

function checkColumnEditable(dbPath, propName, ctxOverride) {
  const dropboxProtection = typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(dbPath);
  if (dropboxProtection) return dropboxProtection;
  const ptc = dbPath ? getPropertyTypes(dbPath, ctxOverride)[propName] : null;
  if (ptc && ptc.source) {
    return ptc.source === 'import'
      ? '取り込み列のため編集できません'
      : 'この列は自動入力（読み取り専用）です';
  }
  // 計算列（読み取り専用・コードが更新する列。gb-db-computed-columns.js）
  const computedMsg = typeof window !== 'undefined' ? window.MeldexComputedColumns?.editBlockedMessage?.(dbPath, propName, ctxOverride) : null;
  if (computedMsg) return computedMsg;
  const lock = getColumnLock(dbPath, propName);
  if (lock === 'locked') return 'この列はロックされています';
  if (lock === 'admin' && !_isAdminUser(dbPath)) return 'この列は管理者のみ編集できます';
  return null;
}

function _isNewFormatDb() {
  return !!(state.pivotData && state.pivotData.new_format);
}

function _dbNormalizePath(path) {
  if (typeof path === 'string' && !path.includes('\\') && !path.endsWith('/')) return path;
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

// 制作管理の各シートは列名と型設定を契約として相互参照しているため、既存列の
// 削除・改名・型変更を許可しない。ヴォールト相対パスだけでなく、ソースフォルダ名やドライブ名を含む
// 絶対パスでも末尾の「制作管理/シート/<シート名>」を同じように判定する。
function isProductionManagementSheetPath(path) {
  const parts = _dbNormalizePath(path).split('/').filter(Boolean);
  if (parts.length < 3) return false;
  const sheetIndex = parts.length - 3;
  return parts[sheetIndex] === '制作管理'
    && parts[sheetIndex + 1] === 'シート'
    && !!parts[sheetIndex + 2];
}

// 1セル1値で運用するシートかどうか。true のシートでは、候補値の追加（＋ボタン）と
// ステータスマークを出さない。
//
// 通常のシートでは、値のある列に常に＋を出し、候補値が2つ以上あるセルにはステータス機能
// オフでもマークを出す（ユーザー判断・案A 2026-07-25）。ただし制作管理のシートは機械が
// 維持する1セル1値の運用で、リレーション列（作品タイトル・タスクリスト・作業対象リスト
// など）が多いため、リレーションを無条件でステータス編集可能にしている扱いと合わさって
// 「ステータス機能が常にオン」に見えていた（ユーザー報告 2026-08-08）。制作管理シートに
// 限ってこれらを出さず、シート設定の「ステータス機能」に従わせる。
// 制作管理スキーマにロールアップ列は無いため、リレーションの採用/ボツで参照可否を切り替える
// 必要も無い（gb-db-value-editors.part02.js のリレーション特例の理由はここには当てはまらない）。
function isSingleValueSheetPath(path) {
  return isProductionManagementSheetPath(path);
}

// 候補値追加の「＋」とステータスマークを出さないシートか。
//
// 1セル1値運用のシートでは既定で出さないが、シート設定の「ステータス機能」を明示的に
// オンにした場合は従来どおり出す。無条件に殺すと「設定をオンにしても何も変わらない」＝
// 設定が壊れて見える状態になり、誤判定でこの扱いになったシート（末尾3階層が
// 制作管理/シート/… と一致するユーザー作成フォルダ）から抜け出す手段も無くなる。
function hidesCandidateStatusUi(dbPath) {
  if (!isSingleValueSheetPath(dbPath)) return false;
  return typeof getStatusEnabled !== 'function' || !getStatusEnabled(dbPath);
}

// OFFにしても保存済みのステータスやビューの絞り込み設定は保持する。
// 描画・ロールアップへ渡す実効フィルタだけを無効化する。
function _dbStatusFilterMode(dbPath, filterMode) {
  return dbPath && typeof getStatusEnabled === 'function' && !getStatusEnabled(dbPath)
    ? 'disabled' : filterMode;
}

// スタッフ管理シート（正本）の列保護レベルを判定する。
// 返り値: 'all'（制作管理シート・従来動作を維持、全列ロック）/
//         'required'（正本シートの必須列。名前・型変更と削除のみ拒否、
//         管理者追加の任意列は自由に削除・改名・型変更できる）/ null（無保護）。
// 置き場所が設定で変更できる正本シートは固定パスパターンでは判定できないため、
// primeConfigCache() でウォームアップ済みの設定キャッシュに対する dbPath の
// 一致で判定する（バックエンド側は meldex_registry マーカーで同等の判定をする。
// 計画書§5.1・§5.2参照）。
function getSchemaProtectionLevel(dbPath, propName) {
  const targetPath = dbPath || (typeof state !== 'undefined' ? state.currentDbPath : '') || '';
  if (window.MeldexChatManagementSheet?.isPath?.(targetPath)) return 'all';
  if (isProductionManagementSheetPath(targetPath)) return 'all';
  if (typeof window === 'undefined') return null;
  if (window.MeldexUserRegistry?.isRegistryPathSync?.(targetPath)) {
    return window.MeldexStaffRegistrySchema?.isRequiredProperty?.(propName) ? 'required' : null;
  }
  // 計算列（読み取り専用・コードが更新する列。gb-db-computed-columns.js）は
  // 削除・改名・型変更を不変にする（v0.6.191 必須列保護と同じ経路。制作管理UX改善計画§5-1）。
  if (window.MeldexComputedColumns?.isComputedColumn?.(targetPath, propName)) return 'computed';
  return null;
}

function _dbDeleteCalendarSyncWarningMessage(responses) {
  const items = Array.isArray(responses) ? responses : [responses];
  const warningCount = items.filter(item => {
    if (!item || typeof item !== 'object') return false;
    return item.calendar_sync_warning === true || item.value?.calendar_sync_warning === true;
  }).length;
  if (!warningCount) return '';
  const subject = warningCount === 1 ? 'タスクの削除自体' : `${warningCount}件のタスク削除自体`;
  return `${subject}は完了しましたが、スケジュールとの同期に失敗しました。スケジュールを再読み込みし、残っている予定を確認してください。`;
}

// 制作管理の表示設定はローカルで変更できる一方、Cloud の閲覧専用・容量制限中、
// または埋め込み先ファイルの編集ロック中はバックエンドへ書き込まない。
function isProductionManagementWriteBlocked(dbPath, ctx) {
  if (typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(dbPath)) return true;
  if (window.MeldexChatManagementSheet?.isPath?.(dbPath)) return true;
  if (!isProductionManagementSheetPath(dbPath)) return false;
  const availability = typeof window !== 'undefined'
    ? window.MeldexProductionUiAvailability?.current?.()
    : null;
  if (availability?.blocked) return true;
  if (ctx) return !!ctx.writeBlocked;
  // 古い表示操作には ctx を引き回さない呼び出しも残る。通常ペインと埋め込みが
  // 同じシートを開いている場合に先頭の通常ペインだけを見て保存を許可しないよう、
  // パスに結び付く全コンテキストのうち一つでもロック中なら書き込みを止める。
  return _dbPaneContextsForPath(dbPath).some(candidate => !!candidate?.writeBlocked);
}

function showProductionManagementSchemaLockedStatus() {
  if (typeof showStatus === 'function') {
    showStatus('制作管理に必要な列の名前・種類・設定は変更できません。表示順、列幅、フィルタ、並べ替え、非表示は変更できます', true);
  }
}

// 旧版で既に削除扱いになった制作管理列も復帰できるよう、読み込んだ表示設定から
// 列削除の tombstone だけを除去する。非表示・順序・ソート等の表示設定は触らない。
function repairProductionManagementDbViewConfig(dbPath, cfg) {
  if (!isProductionManagementSheetPath(dbPath) || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
  if (!Object.prototype.hasOwnProperty.call(cfg, 'deletedProps')) return false;
  delete cfg.deletedProps;
  return true;
}

function _dbPathContains(path, rootPath) {
  const p = _dbNormalizePath(path);
  const root = _dbNormalizePath(rootPath);
  return !!root && (p === root || p.startsWith(root + '/'));
}

function _dbIsAbsolutePath(path) {
  const normalized = _dbNormalizePath(path);
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/');
}

// 作品フォルダー内のシートで使われている「設定/用語」のような参照先は、
// vault 相対として送ると複数ルート環境で別の場所へ解決される。編集中シートと
// 作品フォルダーがともに絶対パスで、実際に包含関係にある場合だけ絶対化する。
// それ以外の従来の vault 相対パス／Cloud パスは形式を変えずに維持する。
function _dbResolveConfiguredRelationPath(sourceDbPath, relationDbPath) {
  const relationPath = _dbNormalizePath(String(relationDbPath || '').trim());
  if (!relationPath || _dbIsAbsolutePath(relationPath)) return relationPath;
  const sourcePath = _dbNormalizePath(sourceDbPath);
  if (!_dbIsAbsolutePath(sourcePath) || typeof getWorkFolder !== 'function') return relationPath;
  let workFolder = '';
  try { workFolder = _dbNormalizePath(getWorkFolder(sourceDbPath)); } catch { workFolder = ''; }
  if (!_dbIsAbsolutePath(workFolder) || !_dbPathContains(sourcePath, workFolder)) return relationPath;
  return `${workFolder}/${relationPath.replace(/^\/+/, '')}`;
}

function _dbCanonicalizeRelationDbPathForSave(sourceDbPath, relationDbPath) {
  if (relationDbPath === '') return '';
  return _dbResolveConfiguredRelationPath(sourceDbPath, relationDbPath);
}

// M-026: リレーション列の参照先シートの番号（列設定の relationDbId）。
// 列設定の relationDb（パス）の横に参照先シートのDropboxの番号（id:…）を併記する。追加の欄なので、
// 旧版は未知の欄を無視してパスで読む。開くときは番号を先に引き、今の場所が分かればそれを使い、
// 分からなければ従来どおり書かれたパスで開く（別のシートへ自動で結び付けない）。
// 番号→今の場所は、シートを開くとき1回まとめて引いてここに覚える（セルごとには引かない）。
const DB_RELATION_TARGET_ID_KEY = 'relationDbId';
const _dbRelationTargetIdPaths = new Map(); // 番号 → { path: 今の場所（分からなければ ''）, timestamp }

// 番号は Dropbox の番号（id:…）か、Dropboxの外のシートにこの端末で付ける番号（local:…）。
// local: はこの端末だけで通じ、Cloud版・別の端末では見つからないので書かれたパスで開く。
function _dbIsDropboxId(value) {
  const ids = typeof window !== 'undefined' ? window.MeldexReferenceIds : null;
  const shared = ids?.isReferenceId || ids?.isDropboxId;
  if (typeof shared === 'function' && shared(value)) return true;
  return typeof value === 'string' && /^(?:id:[A-Za-z0-9_-]+|local:[0-9a-f]{32})$/.test(value);
}

function _dbRelationTargetIdOf(ptc) {
  if (!ptc || typeof ptc !== 'object' || !ptc.relationDb) return '';
  const id = ptc[DB_RELATION_TARGET_ID_KEY];
  return _dbIsDropboxId(id) ? id : '';
}

// 参照先シートの種類（番号で見つかった物の種類が違えば採らない）。.mel-sheet はファイル、それ以外はフォルダ。
function _dbRelationTargetKind(path) {
  return /\.mel-sheet$/i.test(String(path || '')) ? 'file' : 'directory';
}

// 番号で分かっている参照先シートの今の場所（分からなければ ''）。通信しない。
function _dbRelationTargetPathById(ptc) {
  const id = _dbRelationTargetIdOf(ptc);
  if (!id) return '';
  const known = _dbRelationTargetIdPaths.get(id);
  return known && known.path ? known.path : '';
}

// 制作管理のシートは列設定を変えられない（保存すると拒否される）ので、番号の補充・手元のパスの更新をしない。
function _dbRelationTargetIdsWritable(sourceDbPath) {
  return !(typeof isProductionManagementSheetPath === 'function' && isProductionManagementSheetPath(sourceDbPath));
}

function _dbRelationConfigsWithTarget(propertyTypes) {
  return Object.values(propertyTypes && typeof propertyTypes === 'object' ? propertyTypes : {})
    .filter(ptc => ptc && typeof ptc === 'object'
      && (ptc.type === 'relation' || ptc.type === 'multi-relation')
      && typeof ptc.relationDb === 'string' && ptc.relationDb.trim());
}

// 番号で分かった今の場所が書かれたパスと違う列は、手元の列設定（メモリ上）だけを今の場所へ直す。
// 保存も「変更あり」の印も付けない。次に利用者が列設定を保存した時に今の場所が書き込まれる（番号は残す）。
function _dbApplyKnownRelationTargetPaths(sourceDbPath, propertyTypes) {
  let changed = 0;
  if (!_dbRelationTargetIdsWritable(sourceDbPath)) return changed;
  _dbRelationConfigsWithTarget(propertyTypes).forEach(ptc => {
    const current = _dbRelationTargetPathById(ptc);
    if (!current) return;
    const written = _dbNormalizePath(_dbResolveConfiguredRelationPath(sourceDbPath, ptc.relationDb));
    if (written === current) return;
    // 書いた値を読み直して同じ場所にならない形（作品フォルダ相対として読まれる等）は書かない。番号で開ける。
    if (_dbNormalizePath(_dbResolveConfiguredRelationPath(sourceDbPath, current)) !== current) return;
    ptc.relationDb = current;
    changed += 1;
  });
  return changed;
}

// シートを開く時（描画の前）に、番号つきの参照先シートの今の場所を1回の照会でまとめて引く。
// 覚えた結果は一定時間使い回す（同じシートの描き直し・他のパネルでは引き直さない）。失敗してもパスで開く。
async function _dbPrimeRelationTargetIds(sourceDbPath, propertyTypes) {
  const configs = _dbRelationConfigsWithTarget(propertyTypes).filter(ptc => _dbRelationTargetIdOf(ptc));
  if (!configs.length) return 0;
  const refs = [];
  const seen = new Set();
  configs.forEach(ptc => {
    const id = ptc[DB_RELATION_TARGET_ID_KEY];
    if (seen.has(id) || _dbCacheIsFresh(_dbRelationTargetIdPaths.get(id), 'relation')) return;
    seen.add(id);
    const path = _dbResolveConfiguredRelationPath(sourceDbPath, ptc.relationDb);
    refs.push({ id, path, kind: _dbRelationTargetKind(path) });
  });
  const api = typeof window !== 'undefined' ? window.MeldexReferenceIds : null;
  if (refs.length && typeof api?.resolveRefs === 'function') {
    let results = [];
    try { results = await api.resolveRefs(refs); } catch { results = []; }
    refs.forEach((ref, index) => {
      const result = Array.isArray(results) ? results[index] : null;
      const found = result && (result.via === 'id' || result.via === 'cache') && result.path
        ? _dbNormalizePath(result.path) : '';
      _dbRelationTargetIdPaths.set(ref.id, { path: found, timestamp: Date.now() });
    });
  }
  return _dbApplyKnownRelationTargetPaths(sourceDbPath, propertyTypes);
}

// 列設定を保存する前に、参照先シートの番号を整える（保存する列設定そのものを書き換える）。
// - 番号で今の場所が分かっている列は、書かれたパスを今の場所へ（通信なし）。
// - 番号の無い列は、1回のまとめた照会（通信しない照会）で番号を補う。分からなければ付けない。
// - 自分自身を指す列（relationDb が空）や、リレーション以外の列からは番号を外す。
async function _dbFillRelationTargetIds(sourceDbPath, propertyTypes) {
  if (!propertyTypes || typeof propertyTypes !== 'object' || !_dbRelationTargetIdsWritable(sourceDbPath)) return 0;
  let changed = 0;
  Object.values(propertyTypes).forEach(ptc => {
    if (!ptc || typeof ptc !== 'object' || !Object.prototype.hasOwnProperty.call(ptc, DB_RELATION_TARGET_ID_KEY)) return;
    const keep = (ptc.type === 'relation' || ptc.type === 'multi-relation') && ptc.relationDb
      && _dbIsDropboxId(ptc[DB_RELATION_TARGET_ID_KEY]);
    if (!keep) { delete ptc[DB_RELATION_TARGET_ID_KEY]; changed += 1; }
  });
  changed += _dbApplyKnownRelationTargetPaths(sourceDbPath, propertyTypes);
  const missing = _dbRelationConfigsWithTarget(propertyTypes).filter(ptc => !_dbRelationTargetIdOf(ptc));
  const api = typeof window !== 'undefined' ? window.MeldexReferenceIds : null;
  if (!missing.length || typeof api?.lookupIds !== 'function') return changed;
  const pathFor = ptc => _dbResolveConfiguredRelationPath(sourceDbPath, ptc.relationDb);
  let ids = {};
  try { ids = await api.lookupIds(missing.map(pathFor)); } catch { ids = {}; }
  missing.forEach(ptc => {
    const id = ids && ids[pathFor(ptc)];
    if (!_dbIsDropboxId(id)) return;
    ptc[DB_RELATION_TARGET_ID_KEY] = id;
    changed += 1;
  });
  return changed;
}

// 参照先シートを利用者が変えた列の番号を決める。同じ参照先なら前の番号を残し、
// 変わったら前の番号を外して新しい参照先の番号を引く（分からなければ付けない）。
async function _dbRelationTargetIdForChangedConfig(sourceDbPath, previousConfig, nextConfig) {
  if (!nextConfig || typeof nextConfig !== 'object') return '';
  delete nextConfig[DB_RELATION_TARGET_ID_KEY];
  if ((nextConfig.type !== 'relation' && nextConfig.type !== 'multi-relation') || !nextConfig.relationDb) return '';
  const nextPath = _dbNormalizePath(_dbResolveConfiguredRelationPath(sourceDbPath, nextConfig.relationDb));
  const previousId = _dbRelationTargetIdOf(previousConfig);
  if (previousId) {
    const previousPath = _dbRelationTargetPathById(previousConfig)
      || _dbNormalizePath(_dbResolveConfiguredRelationPath(sourceDbPath, previousConfig.relationDb));
    if (previousPath === nextPath) {
      nextConfig[DB_RELATION_TARGET_ID_KEY] = previousId;
      return previousId;
    }
  }
  const api = typeof window !== 'undefined' ? window.MeldexReferenceIds : null;
  if (typeof api?.lookupId !== 'function') return '';
  let id = '';
  try { id = await api.lookupId(nextPath); } catch { id = ''; }
  if (!_dbIsDropboxId(id)) return '';
  nextConfig[DB_RELATION_TARGET_ID_KEY] = id;
  return id;
}

function _dbResolveRelationDbPath(sourceDbPath, propTypeConfig) {
  const ptc = propTypeConfig || {};
  if (ptc.relationDb === '' && ptc.relationDb !== undefined) return sourceDbPath || '';
  if (ptc.relationDb) return _dbRelationTargetPathById(ptc) || _dbResolveConfiguredRelationPath(sourceDbPath, ptc.relationDb);
  const target = String(ptc.target || '').trim();
  if (!target) return '';
  if (target.includes('/') || target.includes('\\')) return _dbResolveConfiguredRelationPath(sourceDbPath, target);
  const source = String(sourceDbPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const base = source.includes('/') ? source.replace(/\/[^/]*$/, '') : '';
  return base ? `${base}/${target}` : target;
}

function _dbFormatInfoFromPivotData(pivotData) {
  if (pivotData && Object.prototype.hasOwnProperty.call(pivotData, 'new_format')) {
    return { known: true, newFormat: !!pivotData.new_format };
  }
  return { known: false, newFormat: false };
}

function _dbFormatInfoForPath(dbPath, pivotData) {
  const explicit = _dbFormatInfoFromPivotData(pivotData);
  if (explicit.known) return explicit;
  const target = _dbNormalizePath(dbPath);
  if (typeof state !== 'undefined') {
    const current = _dbNormalizePath(state.currentDbPath);
    const currentInfo = _dbFormatInfoFromPivotData(state.pivotData);
    if (currentInfo.known && (!target || target === current)) return currentInfo;
  }
  const ctx = target && typeof _dbFindPaneContextForPath === 'function'
    ? _dbFindPaneContextForPath(target)
    : null;
  const ctxInfo = _dbFormatInfoFromPivotData(ctx?.pivotData);
  if (ctxInfo.known) return ctxInfo;
  return { known: false, newFormat: _isNewFormatDb() };
}

function _dbFormatInfoForValueFile(filePath) {
  const target = _dbNormalizePath(filePath);
  let best = null;
  const consider = (dbPath, pivotData) => {
    const root = _dbNormalizePath(dbPath);
    if (!root || !_dbPathContains(target, root)) return;
    const info = _dbFormatInfoFromPivotData(pivotData);
    if (!info.known) return;
    if (!best || root.length > best.root.length) best = { root, ...info };
  };
  if (typeof state !== 'undefined') consider(state.currentDbPath, state.pivotData);
  if (typeof getAllPanes === 'function') {
    try {
      const panes = getAllPanes() || {};
      Object.values(panes).forEach(ctx => consider(ctx?.dbPath, ctx?.pivotData));
    } catch {}
  }
  return best || { known: false, newFormat: _isNewFormatDb() };
}

function _dbIsNewFormat(dbPath, pivotData) {
  return _dbFormatInfoForPath(dbPath, pivotData).newFormat;
}

function _entityPath(dbPath, entityName, pivotData) {
  const pivot = pivotData || (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath)?.pivotData : null) || (typeof state !== 'undefined' && state.currentDbPath === dbPath ? state.pivotData : null);
  const storedPath = pivot?.entities?.[entityName]?._entry_path;
  if (storedPath) return storedPath;
  return _dbIsNewFormat(dbPath, pivotData) ? dbPath + '/' + entityName + '.md' : dbPath + '/' + entityName;
}

// 保存先から読み込んだ時の各セルの中身（値と状態）。セルの保存に添えて送り、行の版が古くても
// そのセル自体が誰にも変えられていなければ保存させる（別の画面・AIが同じ行の別のセルを書き換えた時に、
// 利用者の入力が「他の端末で更新されています」で拒否されて消えていた。2026-11-21）。
function _dbCellSnapshot(values) {
  return (Array.isArray(values) ? values : [])
    .filter(value => value && typeof value === 'object' && !value._pendingCreate)
    .map(value => ({ value: value.value == null ? '' : String(value.value), status: String(value.status || '採用') }));
}

function _dbRecordLoadedCellBases(entityData) {
  if (!entityData || typeof entityData !== 'object') return;
  const bases = {};
  Object.entries(entityData).forEach(([prop, values]) => {
    if (!prop.startsWith('_') && Array.isArray(values)) bases[prop] = _dbCellSnapshot(values);
  });
  Object.defineProperty(entityData, '_dbLoadedCellBases', { value: bases, writable: true, configurable: true, enumerable: false });
}

function _dbEntityDataForPath(entityPath) {
  const normalized = _dbNormalizePath(entityPath || '');
  const dbPath = _dbPathFromEntityPath(normalized);
  if (!dbPath) return null;
  const pivot = (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath)?.pivotData : null)
    || (typeof state !== 'undefined' && _dbNormalizePath(state.currentDbPath || '') === dbPath ? state.pivotData : null);
  if (!pivot?.entities) return null;
  const name = _dbPivotEntityNameForPath(normalized, pivot);
  return (name && pivot.entities[name]) || null;
}

// セルの保存に添える「読み込んだ時のセルの中身」。分からない時は null（従来どおり行の版だけで判定）。
function _dbCellBaseForSave(entityPath, propName) {
  if (!propName) return null;
  const entityData = _dbEntityDataForPath(entityPath);
  const bases = entityData?._dbLoadedCellBases;
  if (!bases) return null;
  return Object.prototype.hasOwnProperty.call(bases, propName) ? bases[propName].map(item => ({ ...item })) : [];
}

// 保存が成功した後、そのセルの「読み込んだ時の中身」を保存先の今の中身へ進める。
function _dbUpdateCellBaseAfterSave(entityPath, propName, candidates) {
  if (!propName) return;
  const entityData = _dbEntityDataForPath(entityPath);
  if (!entityData?._dbLoadedCellBases) return;
  entityData._dbLoadedCellBases[propName] = _dbCellSnapshot(Array.isArray(candidates) ? candidates : entityData[propName]);
}

function _stampPivotValueEntityPaths(dbPath, pivotData) {
  if (!dbPath || !pivotData?.entities) return pivotData;
  const entities = pivotData.entities;
  for (const entityName of Object.keys(entities)) {
    const entityData = entities[entityName];
    // 名前・ID・パスだけの行にはまだ競合判定に使えるセルがない。
    // 値の到着時に通常の処理を通す。先行入力のある行はここでも対象にする。
    if (entityData?._stub === true) {
      let hasValues = false;
      for (const key in entityData) {
        if (Array.isArray(entityData[key]) && Object.hasOwn(entityData, key)) { hasValues = true; break; }
      }
      if (!hasValues) continue;
    }
    const entryPath = _dbNormalizePath(_entityPath(dbPath, entityName, pivotData));
    const entryId = String(entityData?._id || entityData?.entry_id || '').trim();
    if (!entryPath || !entityData || typeof entityData !== 'object') continue;
    if (!entityData._dbLoadedCellBases) _dbRecordLoadedCellBases(entityData);
    Object.values(entityData).forEach(values => {
      if (!Array.isArray(values)) return;
      values.forEach(value => {
        if (value && typeof value === 'object') {
          value.entry_path = entryPath;
          if (entryId) value.entry_id = entryId;
        }
      });
    });
  }
  return pivotData;
}

function _dbPivotEntityNameForPath(entityPath, pivotData) {
  const sourcePath = _dbNormalizePath(entityPath);
  const dbPath = _dbPathFromEntityPath(sourcePath);
  const path = _dbNormalizePath(window.GbDbEntryIdentity?.resolvePath?.({}, sourcePath, dbPath) || sourcePath);
  const name = _dbEntityNameFromPath(path);
  const entities = pivotData?.entities || {};
  const direct = entities[name];
  if (direct && (!direct._entry_path || _dbNormalizePath(direct._entry_path) === path)) return name;
  // 表示名だけの改名では保存先は変わらない。同名の別行より保存先の一致を優先する。
  const found = Object.entries(entities).find(([, entity]) => entity?._entry_path && _dbNormalizePath(entity._entry_path) === path);
  return found?.[0] || (direct?._entry_path ? '' : name);
}

function _resolveEntityPathFromValObj(val) {
  if (!val) return state.currentEntityPath || '';
  if (window.GbDbEntryIdentity) {
    const resolved = window.GbDbEntryIdentity.resolvePath(val, '', '');
    if (resolved) return resolved;
  }
  if (val.entry_path || val.entity_path || val.folder_path) {
    return _dbNormalizePath(val.entry_path || val.entity_path || val.folder_path);
  }
  if (!val.file) return state.currentEntityPath || '';
  const f = String(val.file).replace(/\\/g, '/');
  const parts = f.split('/');
  const leaf = parts[parts.length - 1] || '';
  if (!leaf.endsWith('.md')) return f;
  const stem = leaf.replace(/\.md$/, '');
  const format = _dbFormatInfoForValueFile(f);
  if (format.known) {
    if (!format.newFormat && stem.includes('_')) {
      parts.pop();
      return parts.join('/');
    }
    return f;
  }
  if (!_isNewFormatDb() && stem.includes('_')) {
    parts.pop();
    return parts.join('/');
  }
  return f;
}

function _dbPathFromEntityPath(entityPath) {
  const p = String(entityPath || '').replace(/\\/g, '/');
  if (!p) return '';
  const parts = p.split('/');
  if (parts.length < 2) return '';
  parts.pop();
  return parts.join('/');
}

function _dbEntityNameFromPath(entityPath) {
  const p = String(entityPath || '').replace(/\\/g, '/');
  const leaf = p.split('/').filter(Boolean).pop() || '';
  return leaf.replace(/\.md$/i, '');
}

function _dbRewriteEntityValuePaths(entityData, oldPath, newPath) {
  if (!entityData || !oldPath || !newPath || oldPath === newPath) return;
  if (String(entityData._entry_path || '').replace(/\\/g, '/') === oldPath) entityData._entry_path = newPath;
  Object.values(entityData).forEach(values => {
    if (!Array.isArray(values)) return;
    values.forEach(value => {
      if (!value) return;
      if (String(value.file || '').replace(/\\/g, '/') === oldPath) value.file = newPath;
      if (String(value.entry_path || '').replace(/\\/g, '/') === oldPath) value.entry_path = newPath;
      if (String(value.entity_path || '').replace(/\\/g, '/') === oldPath) value.entity_path = newPath;
      if (String(value.folder_path || '').replace(/\\/g, '/') === oldPath) value.folder_path = newPath;
    });
  });
}

function _dbNotifyCalendarEntryRenamed(dbPath, oldPath, newPath, oldName, newName) {
  try {
    if (!window.GbDbCalendarSync || typeof window.GbDbCalendarSync.onEntryRenamed !== 'function') return;
    Promise.resolve(window.GbDbCalendarSync.onEntryRenamed(dbPath, oldPath, newPath, oldName, newName)).catch(() => {});
  } catch {}
}

function _dbApplyEntityRenameInfo(info) {
  if (!info?.auto_generated) return;
  const oldPath = String(info.old_path || '').replace(/\\/g, '/');
  const newPath = String(info.new_path || '').replace(/\\/g, '/');
  const oldName = String(info.old_name || _dbEntityNameFromPath(oldPath) || '');
  const newName = String(info.new_name || _dbEntityNameFromPath(newPath) || '');
  if (!oldName || !newName || oldName === newName) return;
  const dbPath = _dbPathFromEntityPath(newPath || oldPath) || state.currentDbPath || '';
  if (window.GbDbEntryIdentity?.applyRename) {
    const owner = typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null;
    const entry = owner?.pivotData?.entities?.[oldName]
      || (state.currentDbPath === dbPath ? state.pivotData?.entities?.[oldName] : null);
    window.GbDbEntryIdentity.applyRename({ new_path: newPath, entry_id: info.entry_id || entry?._id || '', revision: info.revision }, {
      dbPath, path: oldPath, oldName, newName,
    });
    return;
  }
  const ctx = typeof _currentPaneState === 'function' ? _currentPaneState() : null;
  const targets = [];
  const addTarget = (target) => {
    if (target && !targets.includes(target)) targets.push(target);
  };
  addTarget(ctx);
  if (typeof state !== 'undefined') addTarget(state);
  targets.forEach(target => {
    const entities = target?.pivotData?.entities;
    if (!entities) return;
    if (Object.prototype.hasOwnProperty.call(entities, oldName)) {
      entities[newName] = entities[oldName] || {};
      delete entities[oldName];
    }
    if (entities[newName]) _dbRewriteEntityValuePaths(entities[newName], oldPath, newPath);
    if (Array.isArray(target._lastEntityNames)) {
      target._lastEntityNames = target._lastEntityNames.map(name => name === oldName ? newName : name);
    }
    if (target._selectedEntities?.has?.(oldName)) {
      target._selectedEntities.delete(oldName);
      target._selectedEntities.add(newName);
    }
  });
  if (typeof _dbApplyEntityRenameLocally === 'function') {
    try { _dbApplyEntityRenameLocally(ctx, dbPath, oldName, newName); } catch {}
  }
  _dbNotifyCalendarEntryRenamed(dbPath, oldPath, newPath, oldName, newName);
  try {
    document.querySelectorAll(`tr[data-entity-name="${MeldexEscape.cssIdent(oldName)}"]`).forEach(row => {
      row.dataset.entityName = newName;
      row.querySelectorAll('.entity-name-label').forEach(label => { label.textContent = newName; });
      row.querySelectorAll('[data-entity-name]').forEach(el => { el.dataset.entityName = newName; });
    });
  } catch {}
}

function _dbApplyAutoTaskRenameResult(res) {
  if (res?.name_generation_warning && typeof showStatus === 'function') showStatus('値は保存しましたが、' + res.name_generation_warning, true);
  _dbApplyEntityRenameInfo(res?.auto_renamed_entry);
}

function applyDbAutoEntityRenameResponse(res) {
  _dbApplyEntityRenameInfo(res?.auto_renamed_entry);
  const entries = Array.isArray(res?.renamed_entries) ? res.renamed_entries : [];
  entries.forEach(info => _dbApplyEntityRenameInfo(info));
}

function _markDbAutoVersionDirty(dbPath) {
  if (typeof markAutoVersionDirty !== 'function') return;
  try { markAutoVersionDirty(dbPath, 'db'); } catch {}
}

// ツールバー再読み込みがセル保存中に /pivot を読み直すと、保存前の entry_revision が
// 画面へ戻り、次の保存が「他端末で更新」と誤判定される。値保存をシート単位で追跡し、
// 再読み込み側が保存完了まで待てるようにする。
const _dbPendingValueMutations = new Map();
const _dbEntryMutationChains = new Map();
const _dbEntryRevisionCache = new Map();
const _dbEntryRevisionIdentityCache = new Map();

function _dbTrackValueMutation(dbPath, promise) {
  const tracked = Promise.resolve(promise);
  // 30秒以上終わらない保存を自己記録へ残し、状態表示で知らせる（gb-log-export.js の watchSheetTask）。
  const pendingNotice = window.MeldexRuntimeAdapter?.isDropboxMode?.() ? 'Dropboxに保存中です' : '';
  try { window.MeldexDiagnostics?.watchSheetTask?.('value-save', dbPath, tracked, { pendingNotice }); } catch {}
  _dbPendingValueMutations.set(tracked, _dbNormalizePath(dbPath || ''));
  tracked.finally(() => { _dbPendingValueMutations.delete(tracked); }).catch(() => {});
  return tracked;
}

async function waitForPendingDbValueMutations(dbPath) {
  const target = _dbNormalizePath(dbPath || '');
  // 1つの保存完了直後にカスケード・双方向リレーション保存が続くため、
  // 空になった直後も1タスク待ってから再確認する。
  for (let pass = 0; pass < 50; pass += 1) {
    const pending = [..._dbPendingValueMutations.entries()]
      .filter(([, path]) => !target || path === target)
      .map(([promise]) => promise);
    if (pending.length) {
      await Promise.allSettled(pending);
      continue;
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    const hasMore = [..._dbPendingValueMutations.values()].some(path => !target || path === target);
    if (!hasMore) return true;
  }
  return false;
}

// セルの値変更は、保存の完了順ではなく確定の順で取り消せるよう、確定時に共通履歴の枠を先に取る。
// 枠の履歴スコープは、保存後に履歴を登録する _dbUndoValue と同じ求め方にそろえる。
function _dbReserveValueHistory(label, valueRef, dbPathFallback, options = {}) {
  if (typeof historyReserve !== 'function') return null;
  let dbPath = '';
  try {
    if (valueRef && typeof _dbResolveUndoDbPath === 'function') dbPath = _dbResolveUndoDbPath(valueRef, options);
  } catch {}
  dbPath = dbPath || dbPathFallback || '';
  const scope = typeof options.historyScope === 'function' ? options.historyScope()
    : typeof options.historyScope === 'string' ? options.historyScope
    : typeof _dbScope === 'function' ? _dbScope(dbPath)
    : (typeof _dbScopeForPath === 'function' ? _dbScopeForPath(dbPath) : '');
  if (!scope) return null;
  return historyReserve(label, scope);
}

function _dbLatestEntryRevision(entityPath, fallbackValue) {
  const normalizedEntityPath = _dbNormalizePath(entityPath);
  let cached = Number(_dbEntryRevisionCache.get(normalizedEntityPath));
  const revisions = [
    fallbackValue?.entry_revision,
    fallbackValue?.revision,
    fallbackValue?._revision,
  ];
  const dbPath = _dbPathFromEntityPath(normalizedEntityPath) || '';
  const entityName = _dbEntityNameFromPath(normalizedEntityPath);
  const considerPivot = (pivotData) => {
    const name = typeof _dbPivotEntityNameForPath === 'function' ? _dbPivotEntityNameForPath(normalizedEntityPath, pivotData) : entityName;
    const entity = pivotData?.entities?.[name];
    const id = String(entity?._id || entity?.entry_id || '');
    const cachedId = _dbEntryRevisionIdentityCache.get(normalizedEntityPath);
    if (id && cachedId && id !== cachedId) {
      _dbEntryRevisionCache.delete(normalizedEntityPath);
      cached = NaN;
    }
    const revision = Number(entity?._revision);
    if (Number.isInteger(revision) && revision >= 0) revisions.push(revision);
  };
  if (typeof _dbPaneContextsForPath === 'function') {
    _dbPaneContextsForPath(dbPath).forEach(ctx => considerPivot(ctx?.pivotData));
  }
  if (!dbPath || _dbNormalizePath(state.currentDbPath || '') === _dbNormalizePath(dbPath)) {
    considerPivot(state.pivotData);
  }
  const known = [cached, ...revisions]
    .map(value => Number(value))
    .filter(value => Number.isInteger(value) && value >= 0);
  return known.length ? Math.max(...known) : null;
}

function _dbQueueEntryMutation(entityPath, dbPath, mutationFactory, entryRef) {
  if (window.GbDbEntryIdentity) {
    return window.GbDbEntryIdentity.queueMutation(entryRef || {}, entityPath, dbPath, mutationFactory);
  }
  const key = _dbNormalizePath(entityPath) || `db:${_dbNormalizePath(dbPath)}`;
  const previous = _dbEntryMutationChains.get(key);
  const queued = Promise.resolve(previous)
    .catch(() => {})
    .then(() => mutationFactory());
  const tracked = _dbTrackValueMutation(dbPath, queued);
  _dbEntryMutationChains.set(key, tracked);
  tracked.finally(() => {
    if (_dbEntryMutationChains.get(key) === tracked) _dbEntryMutationChains.delete(key);
  }).catch(() => {});
  return tracked;
}

function _dbPropagateEntryRevision(entityPath, revision) {
  const nextRevision = Number(revision);
  if (!Number.isInteger(nextRevision) || nextRevision < 0 || !entityPath) return;
  const normalizedEntityPath = _dbNormalizePath(entityPath);
  _dbEntryRevisionCache.set(normalizedEntityPath, nextRevision);
  const dbPath = _dbPathFromEntityPath(normalizedEntityPath) || '';
  const entityName = normalizedEntityPath.replace(/\.md$/i, '').split('/').pop() || '';
  if (!entityName) return;
  const pivots = [];
  const addPivot = (pivotData) => {
    if (pivotData?.entities && !pivots.includes(pivotData)) pivots.push(pivotData);
  };
  if (typeof _dbPaneContextsForPath === 'function') {
    _dbPaneContextsForPath(dbPath).forEach(ctx => addPivot(ctx?.pivotData));
  }
  if (!dbPath || _dbNormalizePath(state.currentDbPath || '') === _dbNormalizePath(dbPath)) {
    addPivot(state.pivotData);
  }
  pivots.forEach(pivotData => {
    const name = typeof _dbPivotEntityNameForPath === 'function' ? _dbPivotEntityNameForPath(normalizedEntityPath, pivotData) : entityName;
    const entityData = pivotData.entities?.[name];
    if (!entityData) return;
    const id = String(entityData._id || entityData.entry_id || '');
    if (id) _dbEntryRevisionIdentityCache.set(normalizedEntityPath, id);
    entityData._revision = nextRevision;
    Object.values(entityData).forEach(values => {
      if (!Array.isArray(values)) return;
      values.forEach(value => {
        if (value && typeof value === 'object') value.entry_revision = nextRevision;
      });
    });
  });
}

function _dbCandidateIdentityFields(value) {
  return {
    ...(value?.candidate_id ? { candidate_id: value.candidate_id } : {}),
    ...(value?.entry_id ? { entry_id: value.entry_id } : {}),
  };
}

async function _apiPutValue(valObj, updates) {
  // 楽観描画された新規値を直後に編集しても、作成結果の候補番号を待って更新する。
  // 編集UIが保存前に複製した参照にも、同じ作成Promiseを引き継ぐ。
  if (valObj?._pendingCreate) {
    const created = await valObj._pendingCreate;
    if (valObj.candidate_index == null && created?.candidate_index != null) {
      valObj.candidate_index = created.candidate_index;
      valObj.file = created.path || created.file || valObj.file;
      valObj.entry_path = created.new_path || created.path || valObj.entry_path;
    }
    Object.assign(valObj, _dbCandidateIdentityFields(created));
    delete valObj._pendingCreate;
  }
  if (valObj?._topicCanonicalOnly && valObj?.topicRef) {
    const saved = await window.MeldexTopicPlacementUI.updateProjectedValue(valObj, updates);
    if (updates?._delete) valObj.value = '';
    else if (updates?.new_value !== undefined) valObj.value = updates.new_value;
    if (saved?.revision != null) valObj.entry_revision = Number(saved.revision);
    return saved;
  }
  // 保存先（候補値ファイル・トピックのパス）を持たない値は、更新先を特定できない。
  // 以前は「直前に開いていたトピック」へ黙って書き込もうとし、別の行への書き込みとして
  // 409で拒否されていた。別の行を書き換えないよう、ここで止めて呼出元へ伝える。
  if (valObj && !valObj.file && valObj.candidate_index == null
      && !valObj.entry_path && !valObj.entity_path && !valObj.folder_path
      && (valObj._topicValueMissing || valObj._topicDbPath)) {
    const error = new Error('保存先のトピックを特定できないため、値を保存しませんでした。シートを再読み込みしてからやり直してください');
    error.code = 'value_target_unknown';
    throw error;
  }
  const queuedEntityPath = _resolveEntityPathFromValObj(valObj);
  const mutationDbPath = _dbPathFromEntityPath(queuedEntityPath) || state.currentDbPath || '';
  return _dbQueueEntryMutation(queuedEntityPath, mutationDbPath, async (latestEntityPath) => {
    const writeEntityPath = latestEntityPath || _resolveEntityPathFromValObj(valObj);
    const body = { ...updates };
    delete body.__source;
    // 呼び出し側が保存先をいま読み直した版（__revisionFromRead）は、そのまま使う。覚えている版の方が大きいと、
    // 実際の版と食い違って必ず409になる（旧形式のファイルで、中断した列名の変更を戻せなかった。2026-11-25）。
    const revisionFromRead = body.__revisionFromRead === true;
    delete body.__revisionFromRead;
    const requestedRevision = Number(body.baseRevision);
    const latestRevision = revisionFromRead ? NaN : _dbLatestEntryRevision(writeEntityPath, valObj);
    const usableRevisions = [requestedRevision, latestRevision]
      .filter(value => Number.isInteger(value) && value >= 0);
    if (usableRevisions.length) body.baseRevision = Math.max(...usableRevisions);
    if (valObj.candidate_index != null) {
      body.property = valObj.property;
      body.candidate_index = valObj.candidate_index;
      if (valObj.candidate_id) body.candidate_id = valObj.candidate_id;
    }
    if (valObj.entry_id) body.expected_entry_id = valObj.entry_id;
    const cellProperty = body.property || valObj.property || '';
    if (!Array.isArray(body.cell_base) && cellProperty && !body.new_property && typeof _dbCellBaseForSave === 'function') {
      const cellBase = _dbCellBaseForSave(writeEntityPath || valObj.entry_path || valObj.file, cellProperty);
      if (cellBase) body.cell_base = cellBase;
    }
    const targetPath = (valObj.candidate_index != null || !valObj.file || writeEntityPath?.endsWith('.md'))
      ? (writeEntityPath || valObj.file)
      : (valObj.file || writeEntityPath);
    const url = '/value?path=' + encodeURIComponent(targetPath);
    let res;
    try { res = await apiPut(url, body); }
    catch (error) {
      const ambiguous = error?.name === 'AbortError' || error?.name === 'TypeError'
        || /timeout|network|failed to fetch/i.test(String(error?.message || ''));
      if (!body.operation_id || !ambiguous) throw error;
      res = await apiPut(url, body);
    }
    _dbApplyAutoTaskRenameResult(res);
    // 値だけの保存はフォルダツリーの構造を変えない。名前が変わった時だけツリーを読み直させる。
    const structuralSave = !!res?.auto_renamed_entry
      || (!!res?.new_path && _dbNormalizePath(res.new_path) !== _dbNormalizePath(targetPath));
    if (res?.new_path) valObj.file = _dbNormalizePath(res.new_path);
    if (res?.property) valObj.property = res.property;
    if (res?.candidate_index != null) valObj.candidate_index = res.candidate_index;
    if (res?.candidate_id) valObj.candidate_id = res.candidate_id;
    if (res?.revision != null) valObj.entry_revision = Number(res.revision);
    const entityPath = _resolveEntityPathFromValObj(valObj);
    if (res?.revision != null) _dbPropagateEntryRevision(entityPath, res.revision);
    const dbPath = _dbPathFromEntityPath(entityPath) || state.currentDbPath || '';
    const replacement = Array.isArray(res?.candidates) ? res.candidates : null;
    const nextValue = replacement ? (replacement.find(v => ['採用', '掲載済み'].includes(v.status)) || replacement[0])?.value || ''
      : updates._delete ? '' : (updates.new_value != null ? updates.new_value : valObj.value);
    try {
      const savedProp = res?.property || cellProperty;
      if (savedProp && !updates.new_property) {
        if (replacement) {
          _dbUpdateCellBaseAfterSave(entityPath, savedProp, replacement);
        } else {
          const live = _dbEntityDataForPath(entityPath)?.[savedProp];
          const snapshot = (Array.isArray(live) ? live : []).filter(item => !(updates._delete && item === valObj))
            .map(item => item === valObj ? { ...item, value: nextValue, status: updates.new_status || item.status } : item);
          if (!Array.isArray(live) || !live.includes(valObj)) {
            if (!updates._delete) snapshot.push({ value: nextValue, status: updates.new_status || valObj.status || '採用' });
          }
          _dbUpdateCellBaseAfterSave(entityPath, savedProp, snapshot);
        }
      }
    } catch (_) { /* 次の保存で行の版だけの判定に戻るだけ */ }
    _markDbAutoVersionDirty(dbPath);
    try {
      if (typeof clearRollupCache === 'function' && dbPath) clearRollupCache(dbPath);
    } catch {}
    try {
      if (window.GbDbCalendarSync && typeof window.GbDbCalendarSync.onValueSaved === 'function') {
        window.GbDbCalendarSync.onValueSaved({
          dbPath,
          entityPath,
          propName: valObj.property || '',
          newValue: nextValue,
          oldValue: valObj.value,
          status: updates.new_status || valObj.status,
          source: updates.__source || '',
        });
      }
    } catch {}
    // 画像の参照は削除・GCの入口で永続データから再確認する。
    // 値保存ごとの全保存先走査は、保存後の画面更新を妨げるため行わない。
    if (updates.new_rich_html !== undefined) {
      if (updates.new_rich_html) valObj.rich_html = updates.new_rich_html;
      else delete valObj.rich_html;
    } else if (updates.new_value != null) {
      delete valObj.rich_html;
    }
    if (updates.new_link !== undefined) {
      if (updates.new_link && typeof updates.new_link === 'object') valObj.link = { ...updates.new_link };
      else delete valObj.link;
    }
    window.GbTopicLiveBridge?.scheduleAfterSave?.(dbPath, {
      owner: typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null,
      structural: structuralSave,
    });
    return res;
  }, valObj);
}

// _apiPutValue は書き込みに使ったオブジェクト自身へ新しい entry_revision 等を書き戻す。
// セル編集UIの一部は「保存中に表示済みの値を書き換えない」ため saveRef = { ...val } のような
// コピーを作って書き込みに使うが、コピーへ返ってきたリビジョンを val 側へ反映し忘れると、
// 直後に登録される取り消し（Undo）クロージャが val の古いリビジョンで書き込みを行い、
// サーバー側のリビジョン競合チェックに409で弾かれる。コピーを使う呼び出し側は、保存成功後に
// 必ずこのヘルパーで saveRef → 取り消しクロージャが参照する側のオブジェクトへ同期すること。
function _syncValueRefAfterSave(saveRef, target) {
  if (!saveRef || !target || saveRef === target) return;
  if (saveRef.file !== undefined) target.file = saveRef.file;
  if (saveRef.entry_path !== undefined) target.entry_path = saveRef.entry_path;
  if (saveRef.entity_path !== undefined) target.entity_path = saveRef.entity_path;
  if (saveRef.folder_path !== undefined) target.folder_path = saveRef.folder_path;
  if (saveRef.property !== undefined) target.property = saveRef.property;
  if (saveRef.candidate_index !== undefined) target.candidate_index = saveRef.candidate_index;
  if (saveRef.candidate_id !== undefined) target.candidate_id = saveRef.candidate_id;
  if (saveRef.entry_id !== undefined) target.entry_id = saveRef.entry_id;
  if (saveRef.entry_revision !== undefined) target.entry_revision = saveRef.entry_revision;
  if (saveRef._topicCandidateOriginal !== undefined) {
    target._topicCandidateOriginal = JSON.parse(JSON.stringify(saveRef._topicCandidateOriginal));
  }
}

async function _apiPostValue(entityPath, propName, value, status, note, richHtml, extra) {
  const mutationDbPath = _dbPathFromEntityPath(entityPath) || state.currentDbPath || '';
  const entryRef = { entry_id: extra?.entry_id || '', entry_path: entityPath };
  return _dbQueueEntryMutation(entityPath, mutationDbPath, async (latestEntityPath) => {
    const writeEntityPath = latestEntityPath || entityPath;
    const key = writeEntityPath.endsWith('.md') ? 'entry_path' : 'folder_path';
    let body = { [key]: writeEntityPath, property: propName, value, status, note: note || '' };
    if (richHtml) body.rich_html = richHtml;
    if (extra && typeof extra === 'object') {
      if (extra.entry_id || extra.expected_entry_id) body.expected_entry_id = String(extra.expected_entry_id || extra.entry_id);
      if (extra.operation_id) body.operation_id = String(extra.operation_id);
      if (Array.isArray(extra.relations)) body.relations = extra.relations;
      if (Array.isArray(extra.published_in)) body.published_in = extra.published_in;
      if (extra.link && typeof extra.link === 'object') body.link = { ...extra.link };
      if (extra.created) body.created = extra.created;
      if (extra._return_entity === true) body._return_entity = true;
      if (extra._return_cell_history === true) body._return_cell_history = true;
      const baseRevision = Number(extra.baseRevision ?? extra.base_revision ?? extra.entryRevision ?? extra.revision);
      if (Number.isInteger(baseRevision) && baseRevision >= 0) body.baseRevision = baseRevision;
    }
    const latestRevision = _dbLatestEntryRevision(writeEntityPath);
    const requestedRevision = Number(body.baseRevision);
    const usableRevisions = [requestedRevision, latestRevision]
      .filter(revision => Number.isInteger(revision) && revision >= 0);
    if (usableRevisions.length) body.baseRevision = Math.max(...usableRevisions);
    let cellBase = typeof _dbCellBaseForSave === 'function' ? _dbCellBaseForSave(writeEntityPath, propName) : null;
    if (cellBase) body.cell_base = cellBase;
    const retry = extra?._candidateAddRetry;
    if (retry && typeof retry === 'object') {
      const intent = { ...body }; delete intent.baseRevision; delete intent.cell_base; delete intent._return_entity;
      const signature = JSON.stringify(intent);
      if (retry.body) {
        if (retry.signature !== signature) throw Object.assign(new Error('前の保存結果を確認できていません。先に同じ内容で再試行してください'), {status:409});
        body = JSON.parse(JSON.stringify(retry.body));
        cellBase = body.cell_base || null;
      } else {
        body.operation_id = body.operation_id || 'form-candidate-' + crypto.randomUUID();
        retry.body = JSON.parse(JSON.stringify(body)); retry.signature = signature; retry.ambiguous = false;
      }
    }
    let res;
    try {
      res = await apiPost('/value', body);
    } catch (error) {
      // These responses prove that the write was rejected before any mutation.
      // Network loss and conflicts retain the exact request, including its cell base.
      if (retry) {
        if (!retry.ambiguous && [400,403,422,423].includes(Number(error?.status))) {
          delete retry.body; delete retry.signature; delete retry.ambiguous;
        } else retry.ambiguous = true;
      }
      throw error;
    }
    if (retry) {delete retry.body; delete retry.signature; delete retry.ambiguous;}
    if (cellBase) {
      try {
        // 追加は保存先のセルの末尾へ1件足す。画面の一覧は追加中の印が付いたままのことがあるので使わず、
        // 「送る前の中身＋追加した値」をそのまま記録する（記録がずれると次の取り消しが拒否されていた）。
        const snapshot = res?.candidates || [...cellBase, { value: value == null ? '' : String(value), status: status || '採用' }];
        _dbUpdateCellBaseAfterSave(res?.new_path || writeEntityPath, propName, snapshot);
      } catch (_) {}
    }
    _dbApplyAutoTaskRenameResult(res);
    const savedEntityPath = res?.new_path || writeEntityPath;
    const structuralSave = !!res?.auto_renamed_entry
      || _dbNormalizePath(savedEntityPath) !== _dbNormalizePath(writeEntityPath);
    if (res?.revision != null) _dbPropagateEntryRevision(savedEntityPath, res.revision);
    const dbPath = _dbPathFromEntityPath(savedEntityPath) || state.currentDbPath || '';
    _markDbAutoVersionDirty(dbPath);
    try {
      if (typeof clearRollupCache === 'function' && dbPath) clearRollupCache(dbPath);
    } catch {}
    try {
      if (window.GbDbCalendarSync && typeof window.GbDbCalendarSync.onValueSaved === 'function') {
        window.GbDbCalendarSync.onValueSaved({
          dbPath,
          entityPath,
          propName,
          newValue: value,
          oldValue: '',
          status,
        });
      }
    } catch {}
    // 候補追加も、画像削除・GC側の永続データの参照確認を正本とする。
    window.GbTopicLiveBridge?.scheduleAfterSave?.(dbPath, {
      owner: typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null,
      structural: structuralSave,
    });
    return res;
  }, entryRef);
}

function _isEntityCreateNameConflict(error) {
  const raw = [
    String(error?.status || ''),
    error?.meldexCode || '',
    error?.message || '',
    error?.userMessage || '',
    JSON.stringify(error?.payload || error?.meldexDetail || {}),
  ].join('\n');
  return Number(error?.status || 0) === 409
    && /既に存在|同名|file_exists|already exists|HTTP\s+409/i.test(raw);
}

function _entityDefaultName(baseName, index) {
  const base = String(baseName || '無題').trim() || '無題';
  return index <= 1 ? base : base + index;
}

function _entityNextDefaultIndex(existingNames, baseName) {
  const base = String(baseName || '無題').trim() || '無題';
  let next = 1;
  for (const name of existingNames || []) {
    if (name === base) next = Math.max(next, 2);
    else if (String(name).startsWith(base)) {
      const suffix = String(name).slice(base.length);
      const number = /^[1-9]\d*$/.test(suffix) ? Number(suffix) : NaN;
      if (Number.isSafeInteger(number + 1)) next = Math.max(next, number + 1);
    }
  }
  return next;
}

const _dbPendingEntityCreates = new Map();

async function _dbResolveEntityPathForOpen(dbPath, entityName, fallbackPath) {
  const pending = _dbPendingEntityCreates.get(_dbPendingEntityCreateKey(dbPath, entityName));
  if (!pending) return fallbackPath;
  const created = await pending.promise;
  return created?.path || created?.response?.path || created?.response?.entry_path || fallbackPath;
}

async function waitForPendingDbEntityCreates(dbPath) {
  const target = _dbNormalizePath(dbPath || '');
  for (;;) {
    const pending = [..._dbPendingEntityCreates.entries()]
      .filter(([key, value]) => !value.settled && (!target || key.startsWith(target + '\n')))
      .map(([, value]) => value.promise);
    if (!pending.length) return true;
    await Promise.all(pending);
  }
}

function _dbPendingEntityCreateKey(dbPath, entityName) {
  return _dbNormalizePath(dbPath) + '\n' + String(entityName || '');
}

function _dbNextLocalEntityName(dbPath, existingNames, baseName) {
  const used = new Set((existingNames || []).map(name => String(name || '')).filter(Boolean));
  const dbKey = _dbNormalizePath(dbPath);
  _dbPendingEntityCreates.forEach((_value, key) => {
    // 新形式では改名確定後の内部保存名を表示採番へ持ち越さない。一方、作成直後の
    // 改名が通信中ならサーバー上では旧表示名がまだ占有中なので、完了までは予約する。
    if (_value?.settled && _value.result?.response?.separate_storage_names === true && !_value.renamePending) return;
    const splitAt = key.indexOf('\n');
    if (splitAt < 0 || key.slice(0, splitAt) !== dbKey) return;
    const name = key.slice(splitAt + 1);
    if (name) used.add(name);
  });
  let index = _entityNextDefaultIndex(used, baseName);
  let candidate = _entityDefaultName(baseName, index);
  while (used.has(candidate)) {
    index += 1;
    candidate = _entityDefaultName(baseName, index);
  }
  return candidate;
}

function _dbRegisterPendingEntityCreate(dbPath, entityName, createPromise) {
  const key = _dbPendingEntityCreateKey(dbPath, entityName);
  const tracked = Promise.resolve(createPromise)
    .then(result => {
      const settled = Promise.resolve(result);
      // 作成待ち中に改名が始まっていた場合、その予約状態を作成完了後の記録へ引き継ぐ。
      // ここで落とすと、改名APIが未完了なのに旧表示名を次の作成が再利用してしまう。
      const renamePending = _dbPendingEntityCreates.get(key)?.renamePending === true;
      _dbPendingEntityCreates.set(key, { promise: settled, result, settled: true, renamePending });
      setTimeout(() => {
        const current = _dbPendingEntityCreates.get(key);
        if (current?.result === result) _dbPendingEntityCreates.delete(key);
      }, 15000);
      return result;
    })
    .catch(error => {
      _dbPendingEntityCreates.delete(key);
      throw error;
    });
  _dbPendingEntityCreates.set(key, { promise: tracked, result: null, settled: false });
  try { window.MeldexDiagnostics?.watchSheetTask?.('topic-create', dbPath, tracked); } catch {}
  return tracked;
}

// 作成APIが未完了の楽観的エントリを /pivot 取得結果へ再マージする
// （取得時点でサーバーに存在しないエントリが、遅延再描画で一時的に消えるのを防ぐ）
function _dbMergePendingEntityCreates(dbPath, pivotData) {
  if (!pivotData || typeof pivotData !== 'object') return;
  if (!pivotData.entities || typeof pivotData.entities !== 'object') return;
  const dbKey = _dbNormalizePath(dbPath);
  _dbPendingEntityCreates.forEach((value, key) => {
    if (value?.settled) return;
    const splitAt = key.indexOf('\n');
    if (splitAt < 0 || key.slice(0, splitAt) !== dbKey) return;
    const name = key.slice(splitAt + 1);
    if (name && !(name in pivotData.entities)) pivotData.entities[name] = {};
  });
}

function _dbHoldEntityCreateNameReservation(dbPath, entityName) {
  const pending = _dbPendingEntityCreates.get(_dbPendingEntityCreateKey(dbPath, entityName));
  if (pending) pending.renamePending = true;
  return pending || null;
}

async function _dbResolveEntityPathForRename(dbPath, entityName) {
  const pending = _dbHoldEntityCreateNameReservation(dbPath, entityName);
  if (!pending) return _entityPath(dbPath, entityName);
  const created = await pending.promise;
  return created?.path || _entityPath(dbPath, created?.name || entityName);
}

function _dbReleaseEntityCreateNameReservation(dbPath, entityName) {
  const pending = _dbPendingEntityCreates.get(_dbPendingEntityCreateKey(dbPath, entityName));
  if (pending) pending.renamePending = false;
}

function _shouldRunFrontendAutoFillOnCreate(response) {
  if (!response || typeof response !== 'object') return true;
  return !(response.autofill_applied === true || response.backend_autofill === true || response.new_format === true);
}

async function _apiCreateEntityWithUniqueName(dbPath, existingNames, options = {}) {
  const used = new Set((existingNames || []).map(name => String(name || '')));
  // 進行中（未完了）の作成名も衝突候補へ含める。連続クリック時に再試行同士が
  // 同じ候補名へ収束し、409 が連鎖して「同名エントリが多数」に至るのを防ぐ。
  const dbKey = _dbNormalizePath(dbPath);
  _dbPendingEntityCreates.forEach((_value, key) => {
    if (_value?.settled && _value.result?.response?.separate_storage_names === true && !_value.renamePending) return;
    const splitAt = key.indexOf('\n');
    if (splitAt < 0 || key.slice(0, splitAt) !== dbKey) return;
    const name = key.slice(splitAt + 1);
    if (name) used.add(name);
  });
  const bodyExtra = options.body && typeof options.body === 'object' ? options.body : {};
  const baseName = String(options.baseName || options.name || '無題').trim() || '無題';
  let index = _entityNextDefaultIndex(used, baseName);
  let lastError = null;
  for (let attempt = 0; attempt < 50; attempt++) {
    let name = String(options.name || '').trim();
    if (!name || used.has(name) || attempt > 0) {
      do {
        name = _entityDefaultName(baseName, index);
        index += 1;
      } while (used.has(name));
    }
    used.add(name);
    try {
      const response = await apiPost(
        '/entity/create',
        { ...bodyExtra, parent_path: dbPath, name },
        // 大きなシートや Dropbox 上では作成時のシート全体スナップショット等で
        // 既定の 15 秒を超えることがある。ブラウザ側の打ち切りで実際は成功した作成が
        // 失敗扱いになり行が消えるのを防ぐため、作成には十分長い上限を与える。
        { silentError: true, timeoutMs: 120000 }
      );
      const path = (response && (response.path || response.entry_path)) || `${dbPath}/${name}.md`;
      return { response, name: response?.name || name, path };
    } catch (error) {
      lastError = error;
      if (_isEntityCreateNameConflict(error)) continue;
      if (!options.silentError && typeof showStatus === 'function') {
        const text = window.MeldexErrorMessages?.toStatusText?.(error, { path: '/entity/create' }) || error.message || String(error);
        showStatus('トピック作成に失敗: ' + text, true);
      }
      throw error;
    }
  }
  const error = lastError || new Error('同名トピックが多数存在するため作成できません');
  if (!options.silentError && typeof showStatus === 'function') {
    showStatus('トピック作成に失敗: 同名トピックが多数存在します', true);
  }
  throw error;
}

let _dbSelectedColumns = { dbPath: '', props: [], anchor: '' };

function _currentPivotTable(ctx) {
  const cur = ctx || (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const tableId = (cur && cur.tableId) || 'pivot-table';
  const scoped = typeof _paneEl === 'function' ? _paneEl(cur, '#' + tableId) : null;
  if (ctx || cur?.embedded) return scoped;
  return scoped || document.getElementById(tableId) || document.getElementById('pivot-table');
}

function _currentPivotRows(ctx) {
  const table = _currentPivotTable(ctx);
  return table ? Array.from(table.querySelectorAll('tbody tr:not(.new-entity-row):not(.new-entity-spacer-row):not(.db-virtual-spacer-row):not(.group-header-row)')) : [];
}

function _getSelectedColumns(dbPath) {
  return _dbSelectedColumns.dbPath === dbPath ? [..._dbSelectedColumns.props] : [];
}

function _setSelectedColumns(dbPath, props, anchor) {
  _dbSelectedColumns = {
    dbPath,
    props: [...new Set((props || []).filter(Boolean))],
    anchor: anchor || ((props || [])[0] || ''),
  };
}

function _dbFindPaneContextForPath(dbPath) {
  const target = _dbNormalizePath(dbPath);
  if (typeof getAllPanes === 'function') {
    try {
      const panes = getAllPanes() || {};
      for (const ctx of Object.values(panes)) {
        if (ctx && (!target || _dbNormalizePath(ctx.dbPath) === target)) return ctx;
      }
    } catch {}
  }
  // 制作管理の埋め込みシートは、アクティブペインを汚染しないため GBLayout の
  // ペインレジストリへ意図的に登録していない。DOM に紐付けた ctx も明示的な
  // dbPath が一致する場合だけ候補に含め、再描画後も列型情報を正しく参照する。
  if (typeof document !== 'undefined') {
    // 行・セルの描画から何度も呼ばれるため、画面全体の検索ではなくブラウザが保持する一覧を使う。
    const embeds = document.getElementsByClassName?.('gb-production-sheet-embed') || [];
    for (const embed of embeds) {
      const ctx = embed?._dbPaneContext;
      if (ctx && (!target || _dbNormalizePath(ctx.dbPath) === target)) return ctx;
    }
  }
  return null;
}

// dbPath を「アクティブタブ」として表示しているパネルがGBLayout上に存在するかを
// state.currentDbPath に頼らず直接確認する（v0.7.056、パネル取り違えバグ修正）。
// 取り消し・やり直し適用直後、対象タブへの切替（GBTabs.activateTab）はDOM上の
// コンテナ付け替えを同期的に終えるが、そのタブ自身の再読み込み
// （_ensureLegacyTabContent 内の非同期 selectDatabase 呼び出し）はマイクロタスクへ
// キューされるため、state.currentDbPath の更新は1テンポ遅れる。
// _refreshDbViewConfigAfterHistory() 等が state.currentDbPath だけを見て
// 「対象タブは表示中でない」と誤判定し、再描画を黙ってスキップするのを防ぐ。
function _dbFindActiveTabPaneForPath(dbPath) {
  const target = _dbNormalizePath(dbPath);
  if (!target || typeof GBLayout === 'undefined' || !GBLayout.root || typeof GBLayout.getAllPanes !== 'function') return null;
  const sheetTabTypes = new Set(['database', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form']);
  const panes = GBLayout.getAllPanes(GBLayout.root) || [];
  for (const pane of panes) {
    const tab = pane.tabs?.[pane.activeTabIndex];
    if (tab && sheetTabTypes.has(tab.type) && tab.path && _dbNormalizePath(tab.path) === target) return pane.id;
  }
  return null;
}

function _dbPaneContextsForPath(dbPath) {
  const contexts = [];
  const target = _dbNormalizePath(dbPath);
  const add = (ctx) => {
    if (!ctx || contexts.includes(ctx)) return;
    if (target && _dbNormalizePath(ctx.dbPath) !== target) return;
    contexts.push(ctx);
  };
  if (typeof getAllPanes === 'function') {
    try {
      Object.values(getAllPanes() || {}).forEach(add);
    } catch {}
  }
  if (typeof document !== 'undefined') {
    try {
      document.querySelectorAll('.gb-production-sheet-embed').forEach(embed => add(embed?._dbPaneContext));
    } catch {}
  }
  if (typeof _currentPaneState === 'function') add(_currentPaneState());
  return contexts;
}

function _dbPaneContextFromEvent(eventOrElement, options = {}) {
  const fallbackDbPath = typeof state !== 'undefined' ? state.currentDbPath : '';
  const dbPath = options.dbPath || fallbackDbPath || '';
  const target = eventOrElement?.currentTarget || eventOrElement?.target || eventOrElement;
  const editorCtx = target?.closest?.('[data-editor-host]')?._dbPaneContext;
  if (editorCtx && !editorCtx.destroyed) return editorCtx;
  const embeddedEl = target?.closest?.('.gb-production-sheet-embed');
  const embeddedCtx = embeddedEl?._dbPaneContext;
  if (embeddedCtx && !embeddedCtx.destroyed) return embeddedCtx;
  const renderedCtx = target?.closest?.('tbody')?._meldexCtx;
  if (renderedCtx && !renderedCtx.destroyed) return renderedCtx;
  const paneEl = target?.closest?.('.gb-pane[data-pane-id]') || target?.closest?.('.gb-pane');
  const paneId = paneEl?.dataset?.paneId || '';
  if (paneId && typeof getPaneContext === 'function') {
    const ctx = getPaneContext(paneId);
    if (ctx) return ctx;
  }
  const active = typeof _currentPaneState === 'function' ? _currentPaneState() : null;
  if (active && (!dbPath || active.dbPath === dbPath || !active.dbPath)) return active;
  return _dbFindPaneContextForPath(dbPath) || active || null;
}

function _dbCurrentViewModeForContext(ctx, dbPath) {
  const raw = dbPath && typeof getCurrentViewMode === 'function'
    ? getCurrentViewMode(dbPath, { ctx })
    : (ctx?.viewMode || (typeof state !== 'undefined' ? state.view : '') || 'pivot');
  return ['calendar', 'tasks', 'shifts'].includes(raw) ? 'timeline' : (raw || 'pivot');
}

function _renderCurrentDbView(ctx, dbPath) {
  const mode = _dbCurrentViewModeForContext(ctx, dbPath);
  if (mode === 'tree' && typeof renderDbTreeView === 'function') renderDbTreeView(ctx);
  else if (['gallery', 'blog'].includes(mode) && typeof renderGallery === 'function') renderGallery(ctx);
  else if (mode === 'kanban' && typeof renderKanban === 'function') renderKanban(ctx);
  else if (mode === 'timeline' && typeof renderTimeline === 'function') renderTimeline(ctx);
  else if (mode === 'chart' && typeof renderChart === 'function') renderChart(ctx);
  else if (mode === 'graph' && typeof renderGraph === 'function') renderGraph(ctx);
  else if (mode === 'form' && typeof renderDbFormView === 'function') renderDbFormView(ctx);
  else if (typeof renderPivot === 'function') renderPivot(ctx);
}

function _dbRenderEmptyStateWithCreate(container, icon, message, hint, ctx, options = {}) {
  if (!container) return;
  const dbPath = options.dbPath || ctx?.dbPath || (typeof state !== 'undefined' ? state.currentDbPath : '');
  if (typeof renderEmptyState === 'function') {
    renderEmptyState(container, icon, message, hint);
  } else {
    container.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'gb-empty-state';
    const msg = document.createElement('div');
    msg.className = 'gb-empty-message';
    msg.textContent = message || '';
    empty.appendChild(msg);
    if (hint) {
      const hintEl = document.createElement('div');
      hintEl.className = 'gb-empty-hint';
      hintEl.textContent = hint;
      empty.appendChild(hintEl);
    }
    container.appendChild(empty);
  }
  if (!dbPath) return;
  const emptyHost = container.querySelector('.gb-empty-state') || container;
  if (emptyHost.querySelector('.db-empty-create-entry-btn')) return;
  const actions = document.createElement('div');
  actions.className = 'gb-empty-actions';
  actions.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:8px;margin-top:14px;';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'gb-btn primary db-empty-create-entry-btn';
  btn.dataset.e2eId = options.e2eId || 'db-empty-create-entry';
  btn.style.cssText = 'display:inline-flex;align-items:center;gap:6px;padding:7px 12px;';
  btn.innerHTML = (typeof lucide === 'function' ? lucide('plus', 14) : '+') + '<span>トピックを追加</span>';
  btn.addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (btn.disabled) return;
    btn.disabled = true;
    const label = btn.querySelector('span');
    if (label) label.textContent = '作成中...';
    const renderCtx = ctx
      || (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null)
      || (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
    let created = null;
    let historyItems = null;
    try {
      if (typeof _dbCreateEntityOptimistic === 'function') {
        const viewBefore = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
        created = _dbCreateEntityOptimistic(renderCtx, dbPath, { baseName: options.baseName || '無題' });
        // 表の「新規トピック」行と同じく、追加の取り消し履歴を積む（取り消しは保存の完了を待つ）
        historyItems = typeof _dbTrackCreatedEntityForHistory === 'function'
          ? _dbTrackCreatedEntityForHistory(dbPath, created.renderCtx || renderCtx, created, viewBefore,
            typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null)
          : null;
        const saved = await created.promise;
        historyItems?.resolve([{ name: saved.name, path: saved.path, response: saved.response }]);
        if (saved.name !== created.name && typeof _dbRenameOptimisticEntityLocally === 'function') {
          _dbRenameOptimisticEntityLocally(created.renderCtx || renderCtx, dbPath, created.name, saved.name);
        }
        if (typeof _dbScheduleEntityCreatePostSync === 'function') {
          _dbScheduleEntityCreatePostSync(dbPath, [{ name: saved.name, path: saved.path, response: saved.response }], created.renderCtx || renderCtx);
        }
      } else if (typeof apiPost === 'function') {
        await apiPost('/entity/create', { parent_path: dbPath, name: options.baseName || '無題' });
        if (typeof selectDatabase === 'function') await selectDatabase(dbPath, renderCtx, { silent: true, skipRecent: true, skipNavPush: true });
      }
      if (typeof showStatus === 'function') showStatus('トピックを追加しました');
    } catch (e) {
      // タイムアウト等でも実際は作成済みのことがあるため、撤去前に確認する
      const recovered = created && typeof _dbRecoverEntityCreateAfterError === 'function'
        ? await _dbRecoverEntityCreateAfterError(created.renderCtx || renderCtx, dbPath, created)
        : null;
      historyItems?.resolve(recovered ? [{ name: recovered.name, path: recovered.path, response: null }] : []);
      if (recovered) {
        if (typeof showStatus === 'function') showStatus('トピックを追加しました');
      } else {
        // 楽観的に追加した未保存エントリを表示から取り除く
        if (created && typeof _dbRemoveCreatedEntitiesLocally === 'function') {
          _dbRemoveCreatedEntitiesLocally(created.renderCtx || renderCtx, dbPath, [created.name]);
        }
        if (typeof showStatus === 'function') showStatus('トピック作成に失敗: ' + (e?.message || e), true);
        if (label) label.textContent = 'トピックを追加';
        btn.disabled = false;
      }
    }
  });
  actions.appendChild(btn);
  emptyHost.appendChild(actions);
}
