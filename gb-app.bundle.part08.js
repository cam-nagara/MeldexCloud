  const loading = showLoading(msg || 'ビューアを読み込み中...', { key });
  let done = false;
  let timer = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    iframe.removeEventListener('load', finish);
    iframe.removeEventListener('error', finish);
    if (_iframeLoadingTrackers.get(key) === finish) _iframeLoadingTrackers.delete(key);
    hideLoading(loading);
  };
  _iframeLoadingTrackers.set(key, finish);
  iframe.addEventListener('load', finish);
  iframe.addEventListener('error', finish);
  timer = setTimeout(finish, Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000);
}

// サーバーへの定期ハートビート（exe版: ブラウザ閉じたらサーバー自動終了用）
let _heartbeatTimer = null;
let _heartbeatInFlight = null;
let _webclipDirectoryRevision = null;

function _isHeartbeatCloudMode() {
  return window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
    || document.body?.dataset?.cloudMode === 'dropbox'
    || document.body?.dataset?.cloudMode === 'browser';
}

// クイックメモ・Xブックマーク・Xアカウントの保存先シートへ、選んだシートテンプレートを
// 適用する（保存の完了は本体の定期確認で受け取る）。適用済みのシートは記録で飛ばされる。
let _importSheetChangesRevision = null;
function _applyImportSheetChangeTemplates(state) {
  const revision = typeof state?.revision === 'string' ? state.revision : '';
  if (!revision || revision === _importSheetChangesRevision) return;
  const applyMany = window.MeldexImportSheetTemplates?.applyMany;
  if (typeof applyMany !== 'function') return;
  _importSheetChangesRevision = revision;
  const byImporter = new Map();
  (Array.isArray(state.items) ? state.items : []).forEach(item => {
    if (!item?.importer || !item?.path) return;
    if (!byImporter.has(item.importer)) byImporter.set(item.importer, []);
    byImporter.get(item.importer).push(item.path);
  });
  byImporter.forEach((paths, importer) => {
    Promise.resolve(applyMany(importer, paths)).catch(error => {
      console.warn('[Meldex] インポート先シートへテンプレートを適用できませんでした', importer, error);
    });
  });
}

function _sendHeartbeat() {
  if (_heartbeatInFlight) return _heartbeatInFlight;
  _heartbeatInFlight = fetch('/api/heartbeat', { method: 'POST' })
    .then(response => response.ok ? response.json() : null)
    .then(async data => {
      _applyImportSheetChangeTemplates(data?.import_sheet_changes);
      const revision = data?.webclip_directory_revision;
      if (typeof revision !== 'string') return;
      const changedSheetPaths = Array.isArray(data?.webclip_changed_sheet_paths)
        ? data.webclip_changed_sheet_paths : [];
      const applyChangedSheetTemplates = async () => {
        if (!changedSheetPaths.length) return true;
        const applyMany = window.MeldexImportSheetTemplates?.applyMany;
        if (typeof applyMany !== 'function') return false;
        await applyMany('web-clipper', changedSheetPaths);
        return true;
      };
      if (_webclipDirectoryRevision === null) {
        if (!(await applyChangedSheetTemplates())) return;
        _webclipDirectoryRevision = revision;
        return;
      }
      if (_webclipDirectoryRevision === revision) return;
      const isCurrent = () => {
        const active = typeof document === 'undefined' ? null : document.activeElement;
        const input = active?.closest?.('input, textarea, [contenteditable="true"]');
        const controls = ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'hidden', 'image'];
        return !(active?.isContentEditable || input && !controls.includes(input.type));
      };
      // Recheck after asynchronous tree refresh, too: editing can start meanwhile.
      if (!isCurrent()) return;
      let result;
      if (typeof window.refreshFolderAfterExternalChange === 'function') {
        result = await window.refreshFolderAfterExternalChange({ isCurrent });
      } else if (typeof refreshOutliner === 'function') {
        result = await refreshOutliner({ force: true, coalesce: true, reason: 'webclip-directory-change' });
      } else return;
      if (result === false || Array.isArray(result) && result.some(row => row?.status === 'rejected')) return;
      if (!(await applyChangedSheetTemplates())) return;
      _webclipDirectoryRevision = revision;
    })
    .catch(() => {})
    .finally(() => { _heartbeatInFlight = null; });
  return _heartbeatInFlight;
}

function _startHeartbeat() {
  _sendHeartbeat();
  if (_heartbeatTimer) return;
  _heartbeatTimer = setInterval(_sendHeartbeat, 10000);
}

function _stopHeartbeat() {
  if (!_heartbeatTimer) return;
  clearInterval(_heartbeatTimer);
  _heartbeatTimer = null;
}

function _syncHeartbeatForVisibility() {
  if (_isHeartbeatCloudMode()) {
    _stopHeartbeat();
    return;
  }
  _startHeartbeat();
}

document.addEventListener('visibilitychange', _syncHeartbeatForVisibility);
if (document.body && typeof MutationObserver !== 'undefined') {
  new MutationObserver(_syncHeartbeatForVisibility).observe(document.body, {
    attributes: true,
    attributeFilter: ['data-cloud-mode'],
  });
}
_syncHeartbeatForVisibility();
