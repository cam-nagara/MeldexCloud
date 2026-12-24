/**
 * gb-file-lock-badge.js — ツールバータイトル直前の編集ロックバッジ
 *
 * 手動編集ロック（isItemLocked / gb-outliner.part01.part01.js）中のファイルを
 * 開いているあいだ、各ツールのタイトル欄（ノート/シート/CSV/ボード/シナリオ/
 * フォルダパネル）の直前に鍵アイコンのバッジを表示する。
 *
 * 公開API（window.MeldexFileLockBadge）:
 *   apply(titleEl, path) : titleEl の直前にバッジを挿入/更新/除去する。冪等。
 *                          path が空ならバッジと紐付けを除去する。
 *   refreshAll()         : apply 済みの全タイトルのバッジを再評価する
 *                          （編集ロックの切替・解除・ポーリング後に呼ぶ）。
 */
(function () {
  if (typeof window === 'undefined') return;

  function _normalizePath(path) {
    return String(path || '').trim();
  }

  function _lockIconMarkup() {
    if (typeof lucide === 'function') return lucide('lock', 13);
    return '<span aria-hidden="true">🔒</span>';
  }

  function _removeBadgeFor(titleEl) {
    const badge = titleEl._fileLockBadgeEl;
    if (badge && badge.parentNode) badge.remove();
    titleEl._fileLockBadgeEl = null;
  }

  function _syncBadge(titleEl, path) {
    const locked = typeof isItemLocked === 'function' ? !!isItemLocked(path) : false;
    if (!locked) { _removeBadgeFor(titleEl); return; }
    let badge = titleEl._fileLockBadgeEl;
    if (badge && (badge.parentNode !== titleEl.parentNode || badge.nextElementSibling !== titleEl)) {
      badge.remove();
      badge = null;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'tb-lock-badge';
      try { titleEl.insertAdjacentElement('beforebegin', badge); }
      catch (_) { return; }
      titleEl._fileLockBadgeEl = badge;
    }
    const reason = typeof getItemLockReason === 'function' ? String(getItemLockReason(path) || '').trim() : '';
    const label = (typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(path))
      || '編集ロック中' + (reason ? ': ' + reason : '');
    badge.innerHTML = _lockIconMarkup();
    badge.title = label;
    badge.setAttribute('aria-label', label);
  }

  function apply(titleEl, path) {
    if (!titleEl) return;
    const normalized = _normalizePath(path);
    if (!normalized) {
      delete titleEl.dataset.lockBadgePath;
      _removeBadgeFor(titleEl);
      return;
    }
    titleEl.dataset.lockBadgePath = normalized;
    try { _syncBadge(titleEl, normalized); } catch (_) {}
    // ロックキャッシュが未ロードの場合、ロード完了後に全バッジを再評価する。
    if (typeof _ensureLocksLoaded === 'function') {
      // Dropbox の起動時は同じ保存先の検証中・検証済みの読取を先読みと共有する。
      const reuseVerified = window.MeldexRuntimeAdapter?.isDropboxMode?.() === true;
      Promise.resolve(_ensureLocksLoaded({ reuseVerified })).then(refreshAll).catch(() => {});
    }
  }

  function refreshAll() {
    document.querySelectorAll('[data-lock-badge-path]').forEach(titleEl => {
      const path = titleEl.dataset.lockBadgePath || '';
      if (!path) return;
      try { _syncBadge(titleEl, path); } catch (_) {}
    });
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('meldex:file-locks-updated'));
    }
  }

  // 保存先の変更は検証済み台帳だけでなく、表示用の一覧にも反映する。
  // 同じターンの通知をまとめ、台帳側の無効化が済んでから現在の保存先を読む。
  let pendingWorkspaceRefresh = false;
  function refreshWorkspace() {
    if (!pendingWorkspaceRefresh || document.hidden) return;
    pendingWorkspaceRefresh = false;
    const reuseVerified = window.MeldexRuntimeAdapter?.isDropboxMode?.() === true;
    _ensureLocksLoaded({ force: true, reuseVerified }).then(() => {
      window.refreshVisibleOutlinerLockState?.();
      window.refreshVisibleFolderLockState?.();
      refreshAll();
    }).catch(() => {});
  }

  for (const name of ['meldex:workspaces-changed', 'meldex:mode-changed', 'meldex:dropbox-auth-session-changed']) {
    window.addEventListener?.(name, () => {
      if (!window._meldexStartupReady || typeof _ensureLocksLoaded !== 'function' || pendingWorkspaceRefresh) return;
      if (typeof _fileLockLoaded === 'undefined' || (!_fileLockLoaded && !_fileLockLoadPromise)) return;
      pendingWorkspaceRefresh = true;
      queueMicrotask(refreshWorkspace);
    });
  }
  document.addEventListener?.('visibilitychange', refreshWorkspace);

  window.MeldexFileLockBadge = { apply, refreshAll };
})();
