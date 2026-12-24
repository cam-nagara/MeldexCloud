(function () {
  'use strict';
  if (window.MeldexSaveSafety) return;

  let consecutiveSaveFailures = 0;
  let modalOpen = false;
  const trackedAftercare = new Set();
  const CONFLICT_PATHS_KEY = 'meldex-save-conflict-paths';
  const SAVE_MUTATION_ENDPOINTS = [
    '/annotations',
    '/cal/events',
    '/cal/tasks',
    '/calendar',
    '/calendar-db',
    '/database',
    '/data-protection',
    '/db-metadata',
    '/entity',
    '/file',
    '/file-content',
    '/import-csv',
    '/outliner',
    '/property-layout-templates',
    '/production-management/entries',
    '/quick-memo',
    '/upload-file',
    '/upload-files',
    '/upload-image',
    '/value',
  ];

  const CODE_LABELS = {
    no_space: '容量不足',
    permission_denied: '権限エラー',
    sqlite_locked: 'ロック中',
    sqlite_database_error: 'DBエラー',
    etag_conflict: '競合',
    conflict_backup_unavailable: '競合退避不可',
    file_exists: '同名あり',
    invalid_base64: '形式エラー',
    unknown_write_error: '不明',
  };

  function _method(opts) {
    return String(opts?.method || 'GET').toUpperCase();
  }

  function _apiPathname(path) {
    try {
      const url = new URL(String(path || ''), window.location.origin || 'http://localhost');
      return String(url.pathname || '').replace(/^\/api(?=\/)/, '').replace(/\/+$/, '') || '/';
    } catch {
      return String(path || '').split(/[?#]/, 1)[0].replace(/^\/api(?=\/)/, '').replace(/\/+$/, '') || '/';
    }
  }

  function _matchesSaveMutationEndpoint(pathname, endpoint) {
    return pathname === endpoint || pathname.startsWith(endpoint + '/');
  }

  function isSaveMutation(path, opts) {
    const method = _method(opts);
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
    const pathname = _apiPathname(path);
    return SAVE_MUTATION_ENDPOINTS.some(endpoint => _matchesSaveMutationEndpoint(pathname, endpoint));
  }

  function _message(error) {
    return error?.meldexMessage || error?.message || String(error || '保存に失敗しました');
  }

  function _code(error) {
    return error?.meldexCode || 'unknown_write_error';
  }

  function _isAlreadyExists(error) {
    const raw = [_code(error), _message(error), JSON.stringify(error?.meldexDetail || {})].join('\n');
    return /file_exists|既に存在|同名|already exists/i.test(raw);
  }

  function _isConflict(error) {
    if (_code(error) === 'etag_conflict') return true;
    if (_isAlreadyExists(error)) return false;
    const raw = [_message(error), JSON.stringify(error?.meldexDetail || {})].join('\n');
    return Number(error?.status || 0) === 409
      && /conflict|競合|if[_-]?match|他のタブ|別プロセス/i.test(raw);
  }

  function _normalizePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  }

  function _readConflictMap() {
    try {
      const data = JSON.parse(localStorage.getItem(CONFLICT_PATHS_KEY) || '{}');
      return data && typeof data === 'object' ? data : {};
    } catch (_) {
      return {};
    }
  }

  function _writeConflictMap(map) {
    try { localStorage.setItem(CONFLICT_PATHS_KEY, JSON.stringify(map || {})); } catch (_) {}
  }

  function _notifyConflictChange(path) {
    try {
      window.dispatchEvent(new CustomEvent('meldex-save-conflicts-change', { detail: { path: _normalizePath(path) } }));
    } catch (_) {}
  }

  function _extractMutationPath(path, opts) {
    try {
      const url = new URL(String(path || ''), window.location.origin);
      const queryPath = url.searchParams.get('path') || url.searchParams.get('old_path') || '';
      if (queryPath) return _normalizePath(queryPath);
    } catch (_) {}
    const body = opts?.body;
    if (typeof body === 'string') {
      try {
        const data = JSON.parse(body);
        return _normalizePath(data.path || data.old_path || data.new_path || data.conflict_path || '');
      } catch (_) {}
    } else if (body && typeof body === 'object') {
      return _normalizePath(body.path || body.old_path || body.new_path || body.conflict_path || '');
    }
    return '';
  }

  function markConflict(path, detail = {}) {
    const normalized = _normalizePath(path);
    if (!normalized) return false;
    const map = _readConflictMap();
    map[normalized] = {
      path: normalized,
      detail: detail || '',
      updated: new Date().toISOString(),
    };
    _writeConflictMap(map);
    _notifyConflictChange(normalized);
    return true;
  }

  function clearConflict(path) {
    const normalized = _normalizePath(path);
    if (!normalized) return false;
    const map = _readConflictMap();
    if (!Object.prototype.hasOwnProperty.call(map, normalized)) return false;
    delete map[normalized];
    _writeConflictMap(map);
    _notifyConflictChange(normalized);
    return true;
  }

  function getConflictPaths() {
    return Object.keys(_readConflictMap());
  }

  function isConflictPath(path) {
    return Object.prototype.hasOwnProperty.call(_readConflictMap(), _normalizePath(path));
  }

  // 計画書§5工程2-A項目3: 現行のpath-only競合記録（markConflict/clearConflict）を
  // 壊さず、文書ID・正規化パス・local revision・remote etag・競合世代・状態・
  // 保留日時を持つ記録へ拡張する。「本文は記録しない」ため、ローカル内容は
  // 非可逆な短い署名（_fnv1aHash）だけをlocalRevisionHashへ保存する。
  function _fnv1aHash(text) {
    let hash = 0x811c9dc5;
    const source = String(text || '');
    for (let i = 0; i < source.length; i += 1) {
      hash ^= source.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function recordConflictState(path, info = {}) {
    const normalized = _normalizePath(path);
    if (!normalized) return false;
    const map = _readConflictMap();
    const existing = map[normalized] || {};
    map[normalized] = Object.assign({}, existing, {
      path: normalized,
      normalizedPath: normalized,
      detail: info.detail != null ? info.detail : (existing.detail || ''),
      updated: new Date().toISOString(),
      documentId: info.documentId || existing.documentId || '',
      localRevisionHash: info.localMd != null ? _fnv1aHash(info.localMd) : (existing.localRevisionHash || ''),
      remoteEtag: info.remoteEtag != null ? info.remoteEtag : (existing.remoteEtag || ''),
      conflictGeneration: info.generation != null ? info.generation : (existing.conflictGeneration || 0),
      state: info.state || existing.state || 'conflict-pending',
      pendingSince: existing.pendingSince || info.pendingSince || Date.now(),
    });
    _writeConflictMap(map);
    _notifyConflictChange(normalized);
    return true;
  }

  function getConflictState(path) {
    const normalized = _normalizePath(path);
    const map = _readConflictMap();
    return Object.prototype.hasOwnProperty.call(map, normalized) ? map[normalized] : null;
  }

  function _showFailureModal(error) {
    if (modalOpen) return;
    modalOpen = true;
    const code = _code(error);
    const title = '保存に失敗しています';
    const body = document.createElement('div');
    body.className = 'gb-confirm-message';
    body.style.whiteSpace = 'pre-wrap';
    body.textContent = `保存失敗が続いています。\n原因: ${CODE_LABELS[code] || code}\n内容: ${_message(error)}\n\nこのまま編集を続けると、未保存の変更が増える可能性があります。`;

    if (window.GBUI?.createModal) {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'gb-btn gb-btn-sm';
      close.textContent = '確認しました';
      close.dataset.e2eId = 'save-failure-modal-confirm';
      const modal = GBUI.createModal({ title, body, footer: close, closeOnOverlay: false, onClose: () => { modalOpen = false; } });
      close.addEventListener('click', modal.close);
      document.body.appendChild(modal.overlay);
      return;
    }
    if (typeof cfAlert === 'function') {
      cfAlert(`${title}\n\n${body.textContent}`).finally(() => { modalOpen = false; });
      return;
    }
    alert(`${title}\n\n${body.textContent}`);
    modalOpen = false;
  }

  function _isMoveSameNameQuestion(path, opts, error) {
    if (Number(error?.status || 0) !== 409 || _apiPathname(path) !== '/outliner/move') return false;
    if (!/(?:同じ名前の項目があります|to\/conflict)/i.test(_message(error))) return false;
    try { return JSON.parse(typeof opts?.body === 'string' ? opts.body : '{}').conflict_policy === 'error'; } catch (_) { return false; }
  }

  function reportApiError(path, opts, error) {
    if (!isSaveMutation(path, opts)) return false;
    // These operations confirm the filesystem result after a transport timeout.
    // A missing response is not a confirmed document-save failure.
    if (error?.isTimeout && ['/outliner/rename', '/outliner/add'].includes(_apiPathname(path))) {
      return true;
    }
    // 応答の欠落だけでは、サーバー側の保存失敗は確定しない。
    // 未確認の要求を再送せず、連続保存失敗の件数にも加えない。
    if (error?.isTimeout || error?.name === 'AbortError') {
      if (typeof showStatus === 'function') {
        const message = error?.isTimeout ? '操作結果を確認できませんでした。' : '操作を中断しました。';
        showStatus(message + '反映済みの可能性があります。再実行する前に保存先の状態を確認してください。', true);
      }
      return true;
    }
    // 移動先に同じ名前がある時は、呼び出し側が「両方残す／スキップ」を利用者に尋ねる（conflict_policy: 'error' はその問い合わせ）。
    // 保存の失敗ではないので、失敗の表示も連続失敗の件数も増やさない。以前はスキップを3回選ぶと「保存に失敗しています」が出ていた。
    if (_isMoveSameNameQuestion(path, opts, error)) return true;
    if (_isConflict(error)) {
      consecutiveSaveFailures = 0;
      markConflict(_extractMutationPath(path, opts), _message(error));
      if (typeof showStatus === 'function') {
        showStatus('ほかの変更とぶつかりました。競合解消ダイアログで保存方法を選んでください。', true);
      }
      return true;
    }
    consecutiveSaveFailures += 1;
    const code = _code(error);
    const label = CODE_LABELS[code] || code;
    if (typeof showStatus === 'function') showStatus(`保存に失敗しました（${label}）: ${_message(error)}`, true);
    if (consecutiveSaveFailures >= 3) _showFailureModal(error);
    return true;
  }

  function _trackAftercare(jobId) {
    if (trackedAftercare.has(jobId) || !window.runBackgroundJob || !window.MeldexOperationProgress) return;
    trackedAftercare.add(jobId);
    const operation = window.MeldexOperationProgress.begin({
      kind: 'file-aftercare', label: '関連情報を更新中', persistentJobId: jobId, background: true,
    });
    // 開始APIを再送せず、返されたジョブの状態だけを既存ヘルパーで確認する。
    window.runBackgroundJob('', null, { resumeJobId: jobId, operationProgress: false })
      .then(result => {
        const relocate = result?.relocate || {};
        const details = ['backlink_error', 'cascade_error', 'sheet_attachment_error']
          .filter(key => relocate[key]).map(key => ({ stage: key, message: String(relocate[key]) }));
        if (relocate.clip_index?.ok === false) details.push({ stage: 'clip-index', message: relocate.clip_index.error || '画像索引を確認してください' });
        if (Number(relocate.failed_count) > 0 || relocate.failed_sources?.length) details.push({ stage: 'references', message: '更新できない参照があります' });
        if (result?.tag_tracking?.ok === false) {
          details.push({ stage: 'tags', message: result.tag_tracking.warning || 'タグ索引を確認してください' });
        }
        if (details.length) {
          operation.partial({ summary: '操作は完了しましたが、関連情報の更新に確認が必要です。', details });
        } else {
          operation.succeed({ summary: result?.skipped ? '対象の場所が変わったため、古い関連更新を中止しました' : '関連情報の更新が完了しました' });
        }
      }).catch(error => {
        if (error?.jobError || error?.jobStatus?.status === 'error') {
          operation.partial({ summary: '操作は完了しましたが、関連情報を更新できませんでした。',
            details: [{ message: error.message }] });
        } else {
          operation.unknown({ summary: '操作は完了しました。関連情報の更新結果を確認できませんでした。' });
        }
      }).finally(() => trackedAftercare.delete(jobId));
  }

  function reportApiSuccess(path, opts, result) {
    // 受付番号は保存の確定ではない。版・競合・連続失敗は完成結果で更新する。
    if (result?.job_id) return;
    if (isSaveMutation(path, opts)) {
      consecutiveSaveFailures = 0;
      clearConflict(_extractMutationPath(path, opts));
    }
    if (_method(opts) === 'GET' || opts?.silentError || result?.ok !== true || !Array.isArray(result.warnings) || !result.warnings.length) return;
    const details = result.warnings.map(warning => typeof warning === 'string'
      ? { message: warning } : { stage: warning?.stage || '', message: warning?.message || warning?.warning || String(warning || '') });
    const isAutoRetryingIndexNotice = item => !item.stage && (
      item.message === 'ファイル索引の更新が遅延しています'
      || item.message === '移動は完了しました。索引と関連情報をバックグラウンドで更新しています'
    );
    const actionableDetails = details.filter(item => !isAutoRetryingIndexNotice(item));
    try {
      if (result.aftercare_job_id) _trackAftercare(String(result.aftercare_job_id));
      if (!result.aftercare_job_id && actionableDetails.length && window.MeldexOperationProgress?.begin) {
        const operation = window.MeldexOperationProgress.begin({
          kind: 'mutation-warning', label: '関連情報の更新を確認', showImmediately: true,
        });
        operation.partial({ summary: '操作は完了しましたが、関連情報の更新に確認が必要です。', details: actionableDetails });
      }
      if (typeof showStatus === 'function') {
        showStatus(details.map(item => item.message).join(' / '), !result.aftercare_job_id && actionableDetails.length > 0);
      }
    } catch (error) {
      console.warn('操作後の警告を表示できませんでした', error);
    }
  }

  function enrichError(error, payload, status) {
    const detail = payload?.detail ?? payload?.error ?? null;
    if (detail && typeof detail === 'object') {
      error.meldexCode = detail.code || '';
      error.meldexMessage = detail.message || detail.technical_detail || '';
      error.meldexDetail = detail;
    } else if (typeof detail === 'string') {
      error.meldexMessage = detail;
    }
    error.status = status;
    return error;
  }

  window.MeldexSaveSafety = {
    clearConflict,
    enrichError,
    getConflictPaths,
    getConflictState,
    isSaveMutation,
    isConflictPath,
    markConflict,
    recordConflictState,
    reportApiError,
    reportApiSuccess,
  };
})();
