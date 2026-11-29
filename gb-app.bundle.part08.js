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
