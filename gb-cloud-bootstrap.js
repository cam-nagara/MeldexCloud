(function () {
  function _runtime() {
    return window.MeldexRuntimeAdapter;
  }

  function _auth() {
    return window.MeldexDropboxAuth;
  }

  const CLOUD_UNSUPPORTED_CREATE_TYPES = new Set([]);
  const CLOUD_UNSUPPORTED_OPEN_TYPES = new Set([]);
  const CLOUD_UNSUPPORTED_RIGHT_TABS = new Set([]);
  const CLOUD_SPACE_WARNING_RATIO = 0.8;
  const CLOUD_SPACE_BLOCK_RATIO = 0.95;
  const CLOUD_HEALTH_INTERVAL_MS = 5 * 60 * 1000;
  // 競合コピーの検出はDropbox全体の逐次走査になるため、起動直後の
  // フォルダ表示と同じ時間帯に開始しない。ユーザーが競合解消を開いた
  // 場合は resolver が明示的に即時走査する契約を維持する。
  const CLOUD_CONFLICT_HEALTH_DELAY_MS = 30 * 1000;
  const CLOUD_CONFLICT_REPORT_KEY = 'meldex-cloud-conflict-report-signature';
  const AUTH_POPUP_KEY = 'meldex:dropbox:auth-popup:v1';
  const AUTH_POPUP_RESULT_KEY = 'meldex:dropbox:auth-popup-result:v1';
  let _authPopup = null;
  let _cloudHealthTimer = 0;
  let _cloudReadonlyObserver = null;
  let _cloudReadonlySyncPending = false;

  function _isDropboxMode() {
    return _runtime()?.isDropboxMode?.() || document.body?.dataset?.cloudMode === 'dropbox';
  }

  function _isBrowserMode() {
    return _runtime()?.isBrowserMode?.() || document.body?.dataset?.cloudMode === 'browser';
  }

  function _localDataModeForPage() {
    return _isHostedCloudPage() || _isBrowserMode() ? 'browser' : 'legacy';
  }

  function _isLocalConflictMonitorHost() {
    return !_isDropboxMode() && !_isBrowserMode() && _isLocalAppHost();
  }

  function _phase1FeatureLabel(type) {
    return {
      cli: 'ローカルCLI',
      mcp: 'ローカルMCP',
      os: 'OS連携',
      realtime: 'リアルタイム共同編集',
    }[String(type || '')] || 'この機能';
  }

  function _phase1FeaturePhase(type) {
    return {
      cli: 'ローカルCLI',
      mcp: 'ローカルMCP',
      os: 'OS連携',
      realtime: 'リアルタイム共同編集',
    }[String(type || '')] || 'ブラウザ外の機能';
  }

  function _phase1UnsupportedMessage(type) {
    const label = _phase1FeatureLabel(type);
    const category = _phase1FeaturePhase(type);
    const supported = (window.MeldexCloudBetaScope?.supported || ['フォルダ', 'ノート', 'シナリオ', 'シート', 'カレンダー']).join('、');
    return `${label}はブラウザ版から直接実行できません（理由: ${category}）。現在この画面で使える機能は ${supported} です。`;
  }

  function showPhase1Unsupported(type) {
    // 共通の「この版では使えない」お知らせへ寄せる（機能名と使える版だけを示す）。
    if (typeof window.showSurfaceUnavailable === 'function') {
      window.showSurfaceUnavailable(_phase1FeatureLabel(type), 'desktop');
      return false;
    }
    const message = _phase1UnsupportedMessage(type);
    if (typeof showStatus === 'function') showStatus(message, true);
    else _showBanner(message, true);
    return false;
  }

  function isPhase1UnsupportedType(type) {
    return _isDropboxMode() && CLOUD_UNSUPPORTED_OPEN_TYPES.has(String(type || ''));
  }

  function isPhase1UnsupportedCreateType(type) {
    return _isDropboxMode() && CLOUD_UNSUPPORTED_CREATE_TYPES.has(String(type || ''));
  }

  function filterPhase1CreateItems(items) {
    if (!_isDropboxMode()) return items || [];
    return (items || []).filter((item) => !isPhase1UnsupportedCreateType(Array.isArray(item) ? item[1] : item?.type));
  }

  function _esc(text) {
    return MeldexEscape.html(text);
  }

  // 上部のお知らせは画面の上に重ねず、表示中は画面全体をその高さだけ下げる（2026-12-03: 容量の警告が
  // タブとツールバーを覆い、閉じることもできず操作できなくなっていた）。外した時は :has で自動的に戻る。
  const BANNER_DISMISS_KEY = 'meldex-cloud-banner-dismissed-v1';
  const BANNER_DISMISS_MS = 7 * 24 * 60 * 60 * 1000;
  let _bannerResizeObserver = null;

  function _ensureBannerLayoutStyle() {
    if (document.getElementById('cloud-mode-banner-layout')) return;
    const style = document.createElement('style');
    style.id = 'cloud-mode-banner-layout';
    style.textContent = 'body:has(> #cloud-mode-banner){box-sizing:border-box;padding-top:var(--cloud-mode-banner-height,0px);}'
      // スマホの画面は上端を固定配置で並べ、上端の余白を --cloud-mobile-safe-top で揃えている。そこへお知らせの高さを足す。
      + 'body[data-mobile-notion-ui="1"]:has(> #cloud-mode-banner){padding-top:0;'
      + '--cloud-mobile-safe-top:calc(env(safe-area-inset-top, 0px) + var(--cloud-mode-banner-height, 0px));}'
      + 'body[data-mobile-notion-ui="1"] > #cloud-mode-banner{top:env(safe-area-inset-top, 0px)!important;}'
      + '#cloud-mode-banner .meldex-cloud-banner-close{background:transparent;border:0;color:inherit;cursor:pointer;'
      + 'font:inherit;font-size:16px;line-height:1;padding:4px 8px;min-width:32px;min-height:32px;border-radius:5px;}'
      + '@media (pointer: coarse){#cloud-mode-banner .meldex-cloud-banner-close{min-width:44px;min-height:44px;}}'
      + '#cloud-mode-banner .meldex-cloud-banner-close:hover,#cloud-mode-banner .meldex-cloud-banner-close:focus-visible{background:rgba(255,255,255,.14);}';
    document.head.appendChild(style);
  }

  function _syncBannerHeight(bar) {
    const height = bar?.isConnected ? Math.ceil(bar.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty('--cloud-mode-banner-height', height + 'px');
  }

  function _readBannerDismissals() {
    try {
      const saved = JSON.parse(localStorage.getItem(BANNER_DISMISS_KEY) || '{}');
      return saved && typeof saved === 'object' ? saved : {};
    } catch (_) { return {}; }
  }

  function _bannerDismissed(signature) {
    const at = Number(_readBannerDismissals()[signature] || 0);
    return at > 0 && Date.now() - at < BANNER_DISMISS_MS;
  }

  function _dismissBanner(bar, signature) {
    const saved = _readBannerDismissals();
    saved[signature] = Date.now();
    try { localStorage.setItem(BANNER_DISMISS_KEY, JSON.stringify(saved)); } catch (_) {}
    bar.remove();
    _syncBannerHeight(null);
  }

  function _showBanner(message, isError, options) {
    const opts = options || {};
    const level = isError === 'warning' ? 'warning' : (isError ? 'error' : 'ok');
    // 閉じ方は opts.dismiss で決める: 'remember' = 同じ種類・同じ重さのまま7日間は出し直さない（容量の注意）、
    // 関数 = 閉じた時の処理を任せる（競合の「後回し」と同じ扱い）、false = 閉じられない、未指定 = この画面の間だけ閉じる。
    // 書き込み停止などの「エラー」は閉じられない（ただし画面は覆わない）。
    const signature = `${opts.kind || 'status'}:${level}`;
    const rememberDismiss = level === 'warning' && opts.kind && opts.dismiss === 'remember';
    if (rememberDismiss && _bannerDismissed(signature)) {
      const current = document.getElementById('cloud-mode-banner');
      if (current && current.dataset.cloudBannerKind === opts.kind) { current.remove(); _syncBannerHeight(null); }
      return;
    }
    _ensureBannerLayoutStyle();
    let bar = document.getElementById('cloud-mode-banner');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'cloud-mode-banner';
      bar.setAttribute('role', 'status');
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:10050;padding:6px 14px;font-size:13px;font-family:system-ui,sans-serif;text-align:center;display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;box-sizing:border-box;';
      document.body.appendChild(bar);
    }
    if (typeof ResizeObserver === 'function') {
      _bannerResizeObserver ||= new ResizeObserver(() => _syncBannerHeight(document.getElementById('cloud-mode-banner')));
      _bannerResizeObserver.disconnect();
      _bannerResizeObserver.observe(bar);
    }
    bar.style.background = level === 'error' ? '#7a2f2f' : (level === 'warning' ? '#6b4d1f' : '#234d2f');
    bar.style.color = 'var(--ui-accent-fg)';
    bar.dataset.cloudPersistent = level === 'ok' ? '0' : '1';
    bar.dataset.cloudBannerKind = opts.kind || '';
    bar.textContent = '';
    const text = document.createElement('span');
    text.textContent = message;
    bar.appendChild(text);
    (opts.actions || []).forEach((action, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.e2eId = `cloud-banner-${opts.kind || 'status'}-action-${index + 1}`;
      button.className = action.primary
        ? 'meldex-cloud-banner-action meldex-cloud-banner-action-primary'
        : 'meldex-cloud-banner-action';
      button.textContent = action.label || '';
      button.classList.add('gb-btn');
      button.style.cssText = 'border-radius:5px;padding:4px 10px;min-height:32px;font:inherit;';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        action.onClick?.();
      });
      bar.appendChild(button);
    });
    if (level !== 'error' && opts.dismiss !== false) {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'meldex-cloud-banner-close';
      close.dataset.e2eId = `cloud-banner-${opts.kind || 'status'}-close`;
      close.setAttribute('aria-label', 'このお知らせを閉じる');
      close.title = rememberDismiss ? '閉じる（同じお知らせは7日間出しません）' : '閉じる';
      close.textContent = '×';
      close.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (typeof opts.dismiss === 'function') { bar.remove(); _syncBannerHeight(null); opts.dismiss(); }
        else if (rememberDismiss) _dismissBanner(bar, signature);
        else { bar.remove(); _syncBannerHeight(null); }
      });
      bar.appendChild(close);
    }
    _syncBannerHeight(bar);
  }

  function _hideHealthBanner(kind) {
    const bar = document.getElementById('cloud-mode-banner');
    if (!bar) return;
    const currentKind = bar.dataset.cloudBannerKind || '';
    if (kind ? currentKind === kind : currentKind.startsWith('health-')) bar.remove();
  }

  function _formatBytes(bytes) {
    const value = Number(bytes || 0);
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let current = value;
    let unitIndex = 0;
    while (current >= 1024 && unitIndex < units.length - 1) {
      current /= 1024;
      unitIndex += 1;
    }
    const digits = current >= 10 || unitIndex === 0 ? 0 : 1;
    return `${current.toFixed(digits)} ${units[unitIndex]}`;
  }

  function _spaceUsageRatio(spaceUsage) {
    const allocated = Number(spaceUsage?.allocated || 0);
    if (!Number.isFinite(allocated) || allocated <= 0) return 0;
    const used = Number(spaceUsage?.used || 0);
    return Math.max(0, used / allocated);
  }

  function _setQuotaBlocked(blocked) {
    if (blocked) document.body.dataset.cloudQuotaBlocked = '1';
    else delete document.body.dataset.cloudQuotaBlocked;
  }

  function _safeSessionGet(key) {
    try { return sessionStorage.getItem(key); } catch (_) { return null; }
  }

  function _safeSessionSet(key, value) {
    try { sessionStorage.setItem(key, value); } catch (_) {}
  }

  function _reportConflictHealth(conflicts) {
    const conflictCount = Number(conflicts?.count || 0);
    if (!conflictCount) return;
    const signature = [
      conflictCount,
      conflicts?.truncated ? 'truncated' : 'complete',
    ].join(':');
    if (_safeSessionGet(CLOUD_CONFLICT_REPORT_KEY) === signature) return;
    _safeSessionSet(CLOUD_CONFLICT_REPORT_KEY, signature);
    window.MeldexBetaFeedback?.recordLog?.('error', {
      message: `Dropbox競合コピーを${conflictCount}件検出しました`,
      reason: 'dropbox-conflict-copies-detected',
      conflictCount,
      conflictTruncated: !!conflicts?.truncated,
      runtimeMode: _isDropboxMode() ? 'dropbox' : 'local-conflict-monitor',
    });
  }

  // 計画書§2.6「非モーダル未解決表示は残す」・§5工程2-D項目8。「後回し」
  // （承認済み）後も、確認導線だけを持つ静かな常設表示は残す。warningではなく
  // okトーンにし、アクションは「確認する」のみ（新規の警告や自動再検出の
  // 通知を増やさない。同じDOM要素を使い回すだけで、呼ばれるたびに新しい
  // 通知が積み上がるわけではない）。
  function _showAcknowledgedConflictNotice(conflicts) {
    const conflictCount = Number(conflicts?.count || 0);
    _showBanner(`Dropbox 競合コピーが ${conflictCount} 件、確認待ちのままです`, false, {
      kind: 'health-conflict-ack',
      actions: [
        {
          label: '確認する',
          onClick: () => window.MeldexCloudConflictResolver?.open?.(conflicts),
        },
      ],
    });
  }

  function _applyCloudHealth(spaceUsage, conflicts) {
    const ratio = _spaceUsageRatio(spaceUsage);
    if (ratio >= CLOUD_SPACE_BLOCK_RATIO) {
      _setQuotaBlocked(true);
      _showBanner(`Dropbox 容量が95%を超えています（${_formatBytes(spaceUsage.used)} / ${_formatBytes(spaceUsage.allocated)}）。書き込みを停止しました。`, 'error', { kind: 'health-quota' });
      return;
    }
    if (spaceUsage?.allocated) _setQuotaBlocked(false);
    if (spaceUsage?.allocated) _hideHealthBanner('health-space-error');

    // 計画書§5工程2-D項目8: 「後回し」は一律の時間経過ではなく、対象となった
    // 競合集合そのもの（競合世代）が承認済みかどうかで判定する
    // （isAcknowledged(conflicts)）。承認済みの間はモーダル誘導の強いバナーを
    // 再生成しないが、§2.6「非モーダル未解決表示は残す」に従い、確認導線
    // だけを持つ静かな常設表示は維持する（同じDOM要素を使い回すだけで、
    // 新しい通知を生成し続けるわけではない）。
    const conflictCount = Number(conflicts?.count || 0);
    if (conflictCount > 0) {
      const acknowledged = !!window.MeldexCloudConflictResolver?.isAcknowledged?.(conflicts);
      if (!acknowledged) {
        _reportConflictHealth(conflicts);
        const first = conflicts?.items?.[0]?.path ? `: ${conflicts.items[0].path}` : '';
        _showBanner(`Dropbox 競合コピーを ${conflictCount} 件検出しました。内容を確認して手動で統合してください${first}`, 'warning', {
          kind: 'health-conflict',
          // ×は「後回し」と同じ（この競合だけを承認し、確認の入口は静かな表示で残す）
          dismiss: () => {
            window.MeldexCloudConflictResolver?.acknowledge?.(conflicts);
            _showAcknowledgedConflictNotice(conflicts);
          },
          actions: [
            {
              label: '競合を解消',
              primary: true,
              onClick: () => window.MeldexCloudConflictResolver?.open?.(conflicts),
            },
            {
              label: '後回し',
              onClick: () => {
                window.MeldexCloudConflictResolver?.acknowledge?.(conflicts);
                _showAcknowledgedConflictNotice(conflicts);
              },
            },
          ],
        });
        return;
      }
      _showAcknowledgedConflictNotice(conflicts);
      return;
    }
    if (conflicts) _hideHealthBanner('health-conflict');

    if (ratio >= CLOUD_SPACE_WARNING_RATIO) {
      _showBanner(`Dropbox 容量が80%を超えています（${_formatBytes(spaceUsage.used)} / ${_formatBytes(spaceUsage.allocated)}）。不要ファイルの整理を検討してください。`, 'warning', { kind: 'health-quota', dismiss: 'remember' });
    } else if (spaceUsage?.allocated) {
      _hideHealthBanner('health-quota');
    }
  }

  async function _refreshCloudHealthOnce(options = {}) {
    if (typeof document !== 'undefined' && document.hidden) return;
    const dropboxMode = _isDropboxMode();
    if (!dropboxMode && !_isLocalConflictMonitorHost()) return;
    const includeConflicts = options.includeConflicts !== false;
    const provider = dropboxMode ? window.MeldexStorageAdapter?.getProvider?.() : null;
    let spaceUsage = null;
    let conflicts = null;
    try {
      if (dropboxMode && provider?.refreshSharedSpaceUsage) spaceUsage = await provider.refreshSharedSpaceUsage();
    } catch (err) {
      _showBanner(`Dropbox 容量確認に失敗しました: ${err?.message || String(err)}`, 'warning', { kind: 'health-space-error' });
    }
    if (includeConflicts) {
      try {
        conflicts = await window.MeldexDataAccess?.requestJson?.('/cloud/conflicts?limit=20');
      } catch {}
    }
    if (dropboxMode && provider && Number(conflicts?.count || 0) > 0 && window.MeldexCloudConflictResolver?.hydrateAcknowledgement) {
      await window.MeldexCloudConflictResolver.hydrateAcknowledgement(provider).catch(() => {});
    }
    _applyCloudHealth(spaceUsage, conflicts);
  }

  const COMPATIBILITY_LOCK_MESSAGE = '旧バージョンのMeldexによる付随データを検出したため、共有ワークスペースを閲覧専用にしました。全員を最新版へ更新し、ワークスペースの所有者が再移行してください。';

  async function _sharedCompatibilityLock(provider) {
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!provider || !resolver?.resolveConnectionInfo) return { locked: false, shared: false };
    let info;
    try {
      info = await resolver.resolveConnectionInfo(provider);
    } catch (error) {
      // 接続先を共有と確定できない場合に互換性ロックを個人領域へ誤適用しない。
      // 書込み可否は保存先resolver側が別途fail-closeで拒否する。
      return { locked: false, shared: false, classificationUnavailable: true, detail: String(error?.message || error) };
    }
    if (info?.kind === 'unknown') {
      return {
        locked: true,
        shared: true,
        unavailable: true,
        classificationUnavailable: true,
        detail: 'Dropboxの接続先を個人領域か共有ワークスペースか判定できません',
      };
    }
    if (!info?.isSharedWorkspace) return { locked: false, shared: false };
    return { locked: false, shared: true };
  }

  function _applyCompatibilityReadonly(lock) {
    document.body.dataset.cloudReadonly = '1';
    document.body.dataset.cloudReadonlyReason = 'compatibility-lock';
    _applyPhase1UiGuards({ readonly: true });
    _showBanner(COMPATIBILITY_LOCK_MESSAGE, 'warning', { kind: 'compatibility-lock', dismiss: false });
  }

  function _runSystemStorageRetentionCleanupOnce() {
    const storage = window.MeldexSystemStorage;
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!storage || typeof storage.runRetentionCleanup !== 'function' || !resolver) return;
    setTimeout(() => {
      (async () => {
        const provider = window.MeldexStorageAdapter?.getProvider?.();
        if (!provider) return;
        const adapter = await resolver.resolveAdapterForProvider(provider).catch(() => null);
        if (!adapter) return;
        await storage.runRetentionCleanup(adapter).catch(() => {});
      })().catch(() => {});
    }, 3000);
  }

  function _startCloudHealthMonitor() {
    if (_cloudHealthTimer) clearInterval(_cloudHealthTimer);
    // 容量表示だけは早く更新する。競合コピーの全体走査は、初回の画面操作と
    // Dropboxの階層列挙を競合させないよう、起動完了後へ分離する。
    setTimeout(() => _refreshCloudHealthOnce({ includeConflicts: false }).catch(() => {}), 1200);
    setTimeout(() => _refreshCloudHealthOnce({ includeConflicts: true }).catch(() => {}), CLOUD_CONFLICT_HEALTH_DELAY_MS);
    _cloudHealthTimer = setInterval(() => {
      _refreshCloudHealthOnce({ includeConflicts: true }).catch(() => {});
    }, CLOUD_HEALTH_INTERVAL_MS);
  }

  function _hideSelectors(selectors) {
    (selectors || []).forEach((selector) => {
      document.querySelectorAll(selector).forEach((element) => {
        element.style.display = 'none';
      });
    });
  }

  function _ensurePhase1Style() {
    if (document.getElementById('cloud-phase1-style')) return;
    const style = document.createElement('style');
    style.id = 'cloud-phase1-style';
    style.textContent = `
      body[data-cloud-mode="dropbox"] [data-cloud-phase1-hidden="1"] {
        display: none !important;
      }
    `;
    document.head.appendChild(style);
  }

  function _hidePhase1UnsupportedUi() {
    _ensurePhase1Style();
  }

  function _guardGlobalFunction(name, shouldBlock, blockedValue) {
    const original = window[name];
    if (typeof original !== 'function' || original.__meldexCloudPhase1Guarded) return;
    const guarded = function () {
      if (_isDropboxMode() && shouldBlock.apply(this, arguments)) return blockedValue;
      return original.apply(this, arguments);
    };
    guarded.__meldexCloudPhase1Guarded = true;
    guarded.__meldexCloudPhase1Original = original;
    window[name] = guarded;
  }

  function _installPhase1FeatureGuards() {
    if (window.__MeldexCloudPhase1FeatureGuardsInstalled) return;
    window.__MeldexCloudPhase1FeatureGuardsInstalled = true;
    ['toggleRightPanelTab', 'switchRightTab', 'openRightPanelTab'].forEach((name) => {
      _guardGlobalFunction(name, (tabName) => {
        const blocked = CLOUD_UNSUPPORTED_RIGHT_TABS.has(String(tabName || ''));
        if (blocked) showPhase1Unsupported(tabName);
        return blocked;
      }, false);
    });
    _guardGlobalFunction('showToolMenu', (event, toolType) => {
      const blocked = isPhase1UnsupportedType(toolType);
      if (blocked) showPhase1Unsupported(toolType);
      return blocked;
    }, false);
  }

  function _disableSelectors(selectors) {
    (selectors || []).forEach((selector) => {
      document.querySelectorAll(selector).forEach((element) => {
        if ('disabled' in element) element.disabled = true;
        if ('readOnly' in element) element.readOnly = true;
        element.setAttribute('aria-disabled', 'true');
        element.setAttribute('data-cloud-disabled', '1');
        if (!element.hasAttribute('data-cloud-original-title')) {
          element.setAttribute('data-cloud-original-title', element.getAttribute('title') || '');
        }
        element.title = '閲覧専用モードでは利用できません';
      });
    });
  }

  function _lockContentEditable() {
    document.querySelectorAll('[contenteditable="true"]').forEach((element) => {
      element.setAttribute('contenteditable', 'false');
      element.setAttribute('data-cloud-disabled', '1');
    });
  }

  function _installReadonlyKeyGuard() {
    if (window.__MeldexCloudReadonlyKeyGuardInstalled) return;
    window.__MeldexCloudReadonlyKeyGuardInstalled = true;
    document.addEventListener('keydown', (event) => {
      if (document.body?.dataset?.cloudReadonly !== '1') return;
      const key = String(event.key || '').toLowerCase();
      const accel = event.ctrlKey || event.metaKey;
      if ((accel && ['s', 'n', 'z', 'y'].includes(key)) || key === 'delete') {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
  }

  const CLOUD_READONLY_SELECTORS = [
    '#file-search-bar #fsb-replace',
    '#file-search-bar [data-action^="doFileReplace"]',
    '#entity-props-grid button',
    '#entity-props-grid input',
    '#entity-props-grid textarea',
    '#entity-props-grid select',
    '#entity-create-note-btn button',
    '#entity-rt-toolbar button',
    '#entity-rt-toolbar input',
    '#entity-rt-toolbar textarea',
    '#entity-rt-toolbar select',
    '#page-title',
    '#page-rt-toolbar [data-action^="rtCmd"]',
    '#page-rt-toolbar [data-action^="insertCallout"]',
    '#page-rt-toolbar [data-action^="insertNoteTable"]',
    '#page-rt-toolbar select[data-onchange*="rtHeading"]',
    '#btn-tb-annotation',
    '#csv-add-row',
    '#csv-add-col',
    '#csv-to-db',
    '#csv-undo',
    '#csv-redo',
    '#csv-table-container input',
    '#csv-table-container textarea',
    '#csv-table-container select',
    '#csv-table-container button',
    '#folder-toolbar-add',
    '#folder-toolbar-add-folder',
    '#folder-toolbar-cut',
    '#folder-toolbar-paste',
    '#folder-toolbar-delete',
    '#folder-toolbar-undo',
    '#folder-toolbar-redo',
    '#sidebar .sidebar-section-btn[data-action*="_showHomeAddMenu"]',
    '#sidebar .sidebar-section-btn[data-action*="addOutlinerRootFromSettings"]',
    '#sidebar .sidebar-section-btn[data-action*="_openSourceFolderSettings"]',
  ];

  function _applyCloudReadonlyDomGuards() {
    _disableSelectors(CLOUD_READONLY_SELECTORS);
    _lockContentEditable();
  }

  function _scheduleCloudReadonlyDomGuards() {
    if (document.body?.dataset?.cloudReadonly !== '1') return;
    if (_cloudReadonlySyncPending) return;
    _cloudReadonlySyncPending = true;
    const run = () => {
      _cloudReadonlySyncPending = false;
      if (document.body?.dataset?.cloudReadonly === '1') _applyCloudReadonlyDomGuards();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function _installCloudReadonlyObserver() {
    if (_cloudReadonlyObserver || typeof MutationObserver !== 'function' || !document.body) return;
    _cloudReadonlyObserver = new MutationObserver(_scheduleCloudReadonlyDomGuards);
    _cloudReadonlyObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['contenteditable', 'disabled', 'readonly'],
    });
  }

  function _applyPhase1UiGuards(options) {
    const readonly = !!options?.readonly;
    document.body.dataset.cloudMode = 'dropbox';
    _hidePhase1UnsupportedUi();
    _installPhase1FeatureGuards();
    if (!readonly) return;
    _applyCloudReadonlyDomGuards();
    _installCloudReadonlyObserver();
    _installReadonlyKeyGuard();
  }

  function _hideStartupSplashForBlockingCloudUi() {
    try {
      if (typeof _hideStartupSplash === 'function') {
        _hideStartupSplash();
        return;
      }
    } catch {}
    try {
      const splash = document.getElementById('gb-splash');
      if (splash) {
        splash.style.pointerEvents = 'none';
        splash.remove();
      }
    } catch {}
  }

  function _showModeChooser() {
    _hideStartupSplashForBlockingCloudUi();
    const localMode = _localDataModeForPage();
    return new Promise((resolve) => {
      const body = document.createElement('div');
      body.className = 'meldex-cloud-mode-body';
      body.innerHTML = `<div class="gb-section-desc meldex-cloud-mode-description">現在のデータは自動で移動・削除されません。別の保存先へ切り替えた後も、元の保存先へ戻せます。</div>
        <div class="meldex-cloud-choice-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px;">
          <button id="choose-dropbox" data-e2e-id="cloud-mode-dropbox" type="button" class="meldex-cloud-choice meldex-cloud-choice--dropbox" style="box-sizing:border-box;width:100%;min-width:0;text-align:left;padding:16px;border-radius:10px;border:1px solid var(--border);background:var(--ui-bg-control,var(--bg3));color:var(--fg);cursor:pointer;white-space:normal;overflow-wrap:break-word;">
            <div style="font-size:17px;font-weight:700;margin-bottom:6px;">Dropboxで始める</div>
            <div style="font-size:12px;line-height:1.6;color:var(--fg2);">共有フォルダや別端末と同じソースフォルダを使います。次の画面でDropboxに接続します。</div>
          </button>
          <button id="choose-legacy" data-e2e-id="cloud-mode-local" type="button" class="meldex-cloud-choice meldex-cloud-choice--legacy" style="box-sizing:border-box;width:100%;min-width:0;text-align:left;padding:16px;border-radius:10px;border:1px solid var(--border);background:var(--ui-bg-control,var(--bg3));color:var(--fg);cursor:pointer;white-space:normal;overflow-wrap:break-word;">
            <div style="font-size:17px;font-weight:700;margin-bottom:6px;">この端末に保存</div>
            <div style="font-size:12px;line-height:1.6;color:var(--fg2);">アカウントなしで、この端末内だけに保存します。</div>
          </button>
        </div>
        <div class="meldex-cloud-mode-note" style="margin-top:14px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:var(--ui-bg-control,var(--bg3));font-size:12px;line-height:1.7;color:var(--fg2);">
          <div><strong>共同作業:</strong> メンバー、権限、スケジュールを同じワークスペースで使う場合はDropboxを選びます。NAS内のファイルは、デスクトップ版でソースフォルダとして参照できます。</div>
        </div>`;
      const cancelButton = document.createElement('button');
      cancelButton.id = 'choose-cancel';
      cancelButton.type = 'button';
      cancelButton.className = 'gb-btn gb-btn-quiet';
      cancelButton.dataset.e2eId = 'cloud-mode-cancel';
      cancelButton.textContent = 'キャンセル';
      let result = null;
      let settled = false;
      const dialogApi = window.GBUI.createModal({
        id: 'cloud-mode-chooser',
        title: '保存先を変更',
        body,
        footer: cancelButton,
        variant: 'standard',
        extraClass: 'meldex-cloud-mode-modal',
        geometryKey: 'cloud-storage-mode',
        initialFocus: '#choose-dropbox',
        onClose: () => {
          if (settled) return;
          settled = true;
          resolve(result);
        },
      });
      const overlay = dialogApi.overlay;
      overlay.classList.add('modal-overlay', 'meldex-cloud-mode-overlay');
      overlay.style.zIndex = '10020';
      dialogApi.header.querySelector('.gb-modal-close')?.setAttribute('data-e2e-id', 'cloud-mode-close');
      const choose = (mode) => {
        result = mode;
        _runtime().setMode(mode);
        dialogApi.close('select-' + mode);
      };
      body.querySelector('#choose-dropbox').addEventListener('click', () => choose('dropbox'));
      body.querySelector('#choose-legacy').addEventListener('click', () => choose(localMode));
      cancelButton.addEventListener('click', () => dialogApi.close('cancel'));
      dialogApi.open();
    });
  }

  function _showRetiredServerMigrationNotice() {
    _hideStartupSplashForBlockingCloudUi();
    const localMode = _localDataModeForPage();
    return new Promise((resolve) => {
      const body = document.createElement('div');
      body.className = 'meldex-retired-server-body';
      body.innerHTML = `<div class="gb-section-desc meldex-cloud-mode-description">Meldex共有サーバー機能は終了しました。共同ワークスペースはDropboxへ一本化されます。</div>
        <div style="margin-top:12px;padding:10px 12px;border:1px solid var(--orange);border-radius:8px;background:color-mix(in srgb,var(--orange) 15%,var(--bg2));color:var(--fg);font-size:12px;line-height:1.7;">
          管理者PCやNASにある既存ファイルは移動・削除されません。NAS内のファイルは、デスクトップ版のソースフォルダとして引き続き参照できます。
        </div>`;
      const localButton = document.createElement('button');
      localButton.type = 'button';
      localButton.className = 'gb-btn gb-btn-quiet';
      localButton.dataset.e2eId = 'retired-server-local';
      localButton.textContent = 'この端末に保存';
      const dropboxButton = document.createElement('button');
      dropboxButton.type = 'button';
      dropboxButton.className = 'gb-btn gb-btn-primary';
      dropboxButton.dataset.e2eId = 'retired-server-dropbox';
      dropboxButton.textContent = 'Dropboxを使う';
      let resultValue = { ok: false, cancelled: true };
      let settled = false;
      const dialogApi = window.GBUI.createModal({
        id: 'retired-server-migration',
        title: '保存先を選び直してください',
        body,
        footer: [localButton, dropboxButton],
        variant: 'standard',
        extraClass: 'meldex-cloud-setup-modal',
        geometryKey: 'cloud-retired-server-migration',
        initialFocus: '[data-e2e-id="retired-server-dropbox"]',
        onClose: () => {
          if (settled) return;
          settled = true;
          resolve(resultValue);
        },
      });
      dialogApi.modal.classList.add('meldex-retired-server-modal');
      dialogApi.overlay.classList.add('modal-overlay', 'meldex-cloud-setup-overlay');
      dialogApi.overlay.style.zIndex = '10030';
      dialogApi.header.querySelector('.gb-modal-close')?.setAttribute('data-e2e-id', 'retired-server-close');
      const choose = mode => {
        // 端末保存は追加設定なしで確定できる。一方、Dropbox は OAuth や
        // 保存先確認が完了するまで旧接続設定を残し、失敗・取消後の再案内に使う。
        if (mode === localMode) _runtime().completeRetiredServerMigration?.(mode);
        resultValue = { ok: true, mode, switchToLegacy: mode === localMode };
        dialogApi.close('select-' + mode);
      };
      localButton.addEventListener('click', () => choose(localMode));
      dropboxButton.addEventListener('click', () => choose('dropbox'));
      dialogApi.open();
    });
  }

  function _shouldUseSameTabDropboxAuth() {
    try {
      const userAgent = String(navigator.userAgent || '');
      if (/iPhone|iPad|iPod|Android|Mobile/i.test(userAgent)) return true;
      const isCoarsePointer = window.matchMedia?.('(pointer: coarse)')?.matches;
      const isNarrow = window.matchMedia?.('(max-width: 820px)')?.matches;
      return !!(isCoarsePointer && isNarrow);
    } catch {
      return false;
    }
  }

  function _prepareAuthWindow(options) {
    if (!options?.manual && _shouldUseSameTabDropboxAuth()) return null;
    if (_authPopup && !_authPopup.closed) {
      try { _authPopup.focus(); } catch {}
      throw new Error('Dropboxの認証画面が既に開いています。認証を完了するか、閉じてから再試行してください。');
    }
    // Open only our own blank document, synchronously within the user gesture.
    // noopener in windowFeatures returns null even for a successfully opened
    // window, so detach the opener before navigating to the external service.
    const popup = window.open('about:blank', '_blank', 'width=540,height=760');
    if (!popup) throw new Error('認証画面を開けませんでした。ポップアップを許可して、もう一度接続してください。');
    try {
      popup.opener = null;
      if (popup.opener !== null) throw new Error('認証画面を安全に開けませんでした。');
      const policy = popup.document.createElement('meta');
      policy.name = 'referrer';
      policy.content = 'no-referrer';
      popup.document.head.appendChild(policy);
      _authPopup = popup;
      return popup;
    } catch (error) {
      try { popup.close(); } catch {}
      throw error;
    }
  }

  function _openAuthWindow(url, options) {
    if (!options?.manual && _shouldUseSameTabDropboxAuth()) {
      window.location.href = url;
      return;
    }
    const popup = options?.popup || _prepareAuthWindow(options);
    if (!options?.manual) {
      if (!options?.state) throw new Error('Dropboxの接続確認を準備できませんでした。再試行してください。');
      popup.sessionStorage.setItem(AUTH_POPUP_KEY, JSON.stringify({ state: options.state, createdAt: Date.now() }));
    }
    const link = popup.document.createElement('a');
    link.href = url;
    link.target = '_self';
    link.rel = 'noreferrer';
    link.referrerPolicy = 'no-referrer';
    popup.document.body.appendChild(link);
    link.click();
    link.remove();
    try { popup.focus(); } catch {}
  }

  function _completeAuthPopup(callback) {
    let marker = null;
    try { marker = JSON.parse(sessionStorage.getItem(AUTH_POPUP_KEY) || 'null'); } catch {}
    const completed = marker?.completed === true;
    const age = Date.now() - Number(marker?.createdAt);
    if (typeof marker?.state !== 'string' || !marker.state || !Number.isFinite(age) || age < 0 || (!completed && age > 30 * 60 * 1000)) return false;
    if (!completed && !callback?.handled) return false;
    const result = { state: marker.state, ok: completed ? marker.ok === true : callback.ok === true, createdAt: Date.now() };
    if (!completed) {
      // Retain the terminal marker until this window is gone: a browser that
      // refuses close must not start a second app when the user reloads it.
      try { sessionStorage.setItem(AUTH_POPUP_KEY, JSON.stringify({ ...marker, completed: true, ok: result.ok })); } catch {}
      try { localStorage.setItem(AUTH_POPUP_RESULT_KEY, JSON.stringify(result)); } catch {}
    }
    // This owned auth window never initializes editors or draft recovery.
    // If automatic close is unavailable, show an explicit terminal screen.
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    status.dataset.e2eId = 'dropbox-auth-popup-complete';
    status.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:var(--bg,#1e1e1e);color:var(--fg,#ddd);padding:32px;display:flex;flex-direction:column;gap:16px;justify-content:center;align-items:center;text-align:center;';
    const message = document.createElement('p');
    message.textContent = result.ok ? 'Dropboxに接続しました。元のMeldex画面へ戻ってください。'
      : 'Dropbox接続を完了できませんでした。元のMeldex画面で再試行してください。';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'この認証ウィンドウを閉じる';
    close.className = 'gb-btn gb-btn-primary';
    close.addEventListener('click', () => { try { window.close(); } catch {} });
    status.append(message, close);
    document.body.appendChild(status);
    try { window.close(); } catch {}
    return true;
  }

  function _setupModalOptions() {
    return {
      defaultAppKey: _auth().getDefaultAppKey(),
      appMode: _auth().getAppMode(),
      customAppKey: _auth().getCustomAppKey(),
      vaultPath: _auth().getVaultPath(),
      redirectOverride: _auth().getRedirectOverride(),
    };
  }

  async function _showDropboxSetupModal(message) {
    _hideStartupSplashForBlockingCloudUi();
    const initial = _setupModalOptions();
    const session = await _auth().getSession();
    const pendingAuth = _auth().getPendingAuth?.();
    const showManualBox = !!pendingAuth?.manual;
    const localMode = _localDataModeForPage();
    const isLegacyMode = _runtime().getMode?.() === localMode;
    const canSwitchLegacy = true;
    const sessionLabel = _sessionConnected(session)
      ? `Dropbox接続済み${session?.account?.name?.display_name ? ` / ${_esc(session.account.name.display_name)}` : ''}`
      : '未接続';
    const sessionHelp = _sessionConnected(session)
      ? '接続できています。使うDropbox内フォルダを確認し、「この設定で開始」を押してください。'
      : 'まず「Dropboxに接続する」を押してください。接続後に共有フォルダや既存のソースフォルダを選べます。';
    return new Promise((resolve) => {
      const body = document.createElement('div');
      body.className = 'meldex-dropbox-setup-body';
      body.innerHTML = `<div class="meldex-cloud-setup-section" style="border:1px solid var(--border);border-radius:10px;padding:14px 16px;margin-bottom:14px;background:var(--ui-bg-surface,var(--bg2));">
          <div style="font-size:15px;font-weight:700;margin-bottom:8px;">同じデータを複数端末で使います</div>
          <div style="font-size:13px;color:var(--fg2);line-height:1.7;">
            Dropboxに接続し、Meldexで使うフォルダを選ぶと、スマホ、タブレット、PCから同じソースフォルダを開けます。
          </div>
          <div style="font-size:12px;color:var(--fg2);line-height:1.7;margin-top:8px;">この端末だけで使う場合は、下の「この端末に保存して使う」に切り替えられます。</div>
        </div>
        ${message ? `<div style="margin-bottom:14px;padding:10px 12px;border-radius:8px;background:color-mix(in srgb,var(--orange) 15%,var(--bg2));color:var(--fg);font-size:12px;line-height:1.6;">${_esc(message)}</div>` : ''}
        <div class="meldex-cloud-step-grid" style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:14px;font-size:12px;color:var(--fg2);">
          <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;background:var(--ui-bg-control,var(--bg3));">1. Dropboxに接続</div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;background:var(--ui-bg-control,var(--bg3));">2. フォルダを選ぶ</div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;background:var(--ui-bg-control,var(--bg3));">3. 開始する</div>
        </div>
        <section class="meldex-cloud-setup-section" style="border:1px solid var(--border);border-radius:10px;padding:14px 16px;margin-bottom:14px;">
          <div style="font-size:15px;font-weight:700;margin-bottom:10px;">1. Dropboxに接続する</div>
          <div id="cloud-session-status" style="font-size:13px;line-height:1.7;color:${_sessionConnected(session) ? '#9dd6a5' : 'var(--fg)'};">
            ${sessionLabel}
          </div>
          <div id="cloud-session-help" style="font-size:12px;color:var(--fg2);line-height:1.6;margin-top:6px;">${sessionHelp}</div>
          <div class="meldex-cloud-action-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">
            <button id="cloud-auth-redirect" type="button" class="gb-btn gb-btn-primary" style="padding:8px 14px;border-radius:6px;cursor:pointer;">Dropboxに接続する</button>
            <button id="cloud-auth-switch-account" type="button" class="gb-btn gb-btn-primary" style="padding:8px 14px;border-radius:6px;cursor:pointer;">別のアカウントで接続</button>
            <button id="cloud-auth-manual" type="button" class="gb-btn gb-btn-primary" style="padding:8px 14px;border-radius:6px;cursor:pointer;">コードで接続</button>
            <button id="cloud-clear-session" type="button" class="gb-btn gb-btn-quiet" style="padding:8px 14px;border-radius:6px;cursor:pointer;">接続を解除</button>
          </div>
          <div style="font-size:12px;color:var(--fg2);line-height:1.6;margin-top:8px;">DropboxのパスワードはMeldexには渡りません。</div>
          <div id="cloud-manual-box" style="display:${showManualBox ? '' : 'none'};margin-top:12px;">
            <div style="font-size:12px;color:var(--fg2);line-height:1.6;margin-bottom:6px;">Dropboxで表示されたコードを貼り付けてください。</div>
            <div class="meldex-cloud-input-row" style="display:flex;gap:8px;flex-wrap:wrap;">
              <input id="cloud-manual-code" class="gb-input" type="text" placeholder="Dropboxのコード" style="flex:1;min-width:220px;padding:8px 10px;border-radius:6px;">
              <button id="cloud-manual-submit" type="button" class="gb-btn gb-btn-primary" style="padding:8px 14px;border-radius:6px;cursor:pointer;">接続する</button>
            </div>
          </div>
        </section>
        <section class="meldex-cloud-setup-section" style="border:1px solid var(--border);border-radius:10px;padding:14px 16px;margin-bottom:14px;">
          <div style="font-size:15px;font-weight:700;margin-bottom:10px;">2. 使うフォルダを選ぶ</div>
          <label style="display:block;font-size:12px;color:var(--fg2);margin-bottom:4px;">Dropbox内の最初に使うフォルダ</label>
          <div class="meldex-cloud-input-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <input id="cloud-vault-path" class="gb-input" type="text" value="${_esc(initial.vaultPath)}" placeholder="/MeldexVault" style="flex:1;min-width:min(280px,100%);padding:8px 10px;border-radius:6px;">
            <button id="cloud-vault-pick" type="button" class="gb-btn gb-btn-quiet" style="padding:8px 14px;border-radius:6px;cursor:pointer;">Dropboxから選ぶ</button>
          </div>
          <div style="margin-top:8px;font-size:12px;color:var(--fg2);line-height:1.6;">デスクトップ版と同じDropbox内フォルダを使う場合は「Dropboxから選ぶ」で <code>/Share</code> などの共有フォルダまで開いて選択してください。</div>
        </section>
        <details id="cloud-advanced-dropbox-settings" class="meldex-cloud-setup-section"${initial.appMode === 'custom' || !initial.defaultAppKey ? ' open' : ''} style="border:1px solid var(--border);border-radius:10px;padding:12px 16px;margin-bottom:14px;">
          <summary style="font-size:15px;font-weight:700;cursor:pointer;">詳細設定（通常は変更不要）</summary>
          <label style="display:flex;gap:8px;align-items:flex-start;font-size:13px;margin-bottom:8px;">
            <input type="radio" name="cloud-app-mode" value="developer" ${initial.appMode !== 'custom' ? 'checked' : ''}>
            <span>Meldex標準のDropbox接続を使う${initial.defaultAppKey ? '（推奨）' : '（このビルドでは未設定）'}</span>
          </label>
          <label style="display:flex;gap:8px;align-items:flex-start;font-size:13px;">
            <input type="radio" name="cloud-app-mode" value="custom" ${initial.appMode === 'custom' ? 'checked' : ''}>
            <span>自分で登録したDropbox OAuthアプリを使う</span>
          </label>
          <div id="cloud-custom-dropbox-settings" style="display:${initial.appMode === 'custom' ? '' : 'none'};margin-top:12px;border-top:1px solid var(--border);padding-top:12px;">
            <label style="display:block;font-size:12px;color:var(--fg2);margin-bottom:4px;">Dropbox App key</label>
            <input id="cloud-custom-app-key" class="gb-input" type="text" value="${_esc(initial.customAppKey)}" placeholder="Dropbox App key" style="width:100%;padding:8px 10px;border-radius:6px;">
            <label style="display:block;font-size:12px;color:var(--fg2);margin:12px 0 4px;">redirect URI 上書き（任意）</label>
            <input id="cloud-redirect-override" class="gb-input" type="text" data-gb-path-input value="${_esc(initial.redirectOverride)}" placeholder="${_esc(_auth().buildRedirectUri())}" style="width:100%;padding:8px 10px;border-radius:6px;">
            <div style="margin-top:8px;font-size:12px;color:var(--fg2);line-height:1.6;">自分でDropbox OAuthアプリを作った場合だけ設定します。上書きできるのは現在のCloud URL、予備HTTPS URL、<code>http://localhost:8080/</code>、<code>http://localhost:8001/</code>、<code>http://localhost:8001/?desktop=1</code> だけです。Dropbox App Consoleにも同じURLをredirect URIとして登録してください。</div>
            <div style="margin-top:8px;font-size:12px;color:var(--fg2);line-height:1.6;">必要権限: <code>account_info.read files.metadata.read files.metadata.write files.content.read files.content.write sharing.read</code></div>
          </div>
        </details>
        <div id="cloud-setup-error" style="display:none;margin-bottom:12px;padding:10px 12px;border-radius:8px;background:color-mix(in srgb,var(--red) 15%,var(--bg2));color:var(--red);font-size:12px;line-height:1.6;"></div>
      `;
      const localButton = document.createElement('button');
      localButton.id = 'cloud-switch-legacy';
      localButton.type = 'button';
      localButton.className = 'gb-btn gb-btn-quiet';
      localButton.dataset.e2eId = 'dropbox-setup-local';
      localButton.textContent = isLegacyMode ? 'キャンセル' : 'この端末に保存して使う';
      const continueButton = document.createElement('button');
      continueButton.id = 'cloud-continue';
      continueButton.type = 'button';
      continueButton.className = 'gb-btn gb-btn-primary';
      continueButton.dataset.e2eId = 'dropbox-setup-continue';
      continueButton.textContent = 'この設定で開始';
      let resultValue = { ok: false, cancelled: true };
      let settled = false;
      let busy = false;
      let activeAuthState = '';
      let dialogApi = null;
      const setBusy = value => {
        busy = !!value;
        dialogApi?.overlay?.setAttribute('aria-busy', busy ? 'true' : 'false');
        body.querySelectorAll('input,button,summary').forEach(control => {
          if ('disabled' in control) control.disabled = busy;
          control.setAttribute('aria-disabled', busy ? 'true' : 'false');
        });
        [localButton, continueButton].forEach(button => { button.disabled = busy; });
      };
      dialogApi = window.GBUI.createModal({
        id: 'dropbox-setup',
        title: 'Dropboxに接続',
        body,
        footer: canSwitchLegacy ? [localButton, continueButton] : continueButton,
        variant: 'standard',
        extraClass: 'meldex-cloud-setup-modal',
        geometryKey: 'cloud-dropbox-setup',
        initialFocus: '#cloud-auth-redirect',
        onBeforeClose: () => !busy,
        onClose: () => {
          if (settled) return;
          settled = true;
          window.removeEventListener('storage', onAuthStorage);
          window.removeEventListener('focus', onAuthFocus);
          window.removeEventListener('meldex:dropbox-auth-session-changed', refreshSessionStatus);
          resolve(resultValue);
        },
      });
      dialogApi.modal.classList.add('meldex-dropbox-setup-modal');
      const overlay = dialogApi.overlay;
      overlay.classList.add('modal-overlay', 'meldex-cloud-setup-overlay');
      overlay.style.zIndex = '10030';
      dialogApi.header.querySelector('.gb-modal-close')?.setAttribute('data-e2e-id', 'dropbox-setup-close');
      window.MeldexCloudBootstrapInherit?.renderInheritSection?.(overlay);

      function setError(text) {
        const el = overlay.querySelector('#cloud-setup-error');
        if (!text) {
          el.style.display = 'none';
          el.textContent = '';
          return;
        }
        el.style.display = '';
        el.textContent = text;
      }

      async function runBusy(task) {
        setBusy(true);
        try {
          return await task();
        } catch (err) {
          setError(err?.message || String(err));
          return undefined;
        } finally {
          setBusy(false);
        }
      }

      function updateAdvancedSettings() {
        const mode = overlay.querySelector('input[name="cloud-app-mode"]:checked')?.value || 'developer';
        const advanced = overlay.querySelector('#cloud-custom-dropbox-settings');
        if (advanced) advanced.style.display = mode === 'custom' ? '' : 'none';
      }

      function saveInputs() {
        const mode = overlay.querySelector('input[name="cloud-app-mode"]:checked')?.value || 'developer';
        _auth().setAppMode(mode);
        _auth().setCustomAppKey(overlay.querySelector('#cloud-custom-app-key').value.trim());
        _auth().setVaultPath(overlay.querySelector('#cloud-vault-path').value.trim());
        overlay.querySelector('#cloud-vault-path').value = _auth().getVaultPath();
        if (mode === 'custom') {
          _auth().setRedirectOverride(overlay.querySelector('#cloud-redirect-override').value.trim());
        }
      }

      function updateSessionStatus(text, authenticated, helpText) {
        const status = overlay.querySelector('#cloud-session-status');
        const help = overlay.querySelector('#cloud-session-help');
        status.textContent = text;
        status.style.color = authenticated ? '#9dd6a5' : 'var(--fg)';
        if (help) {
          help.textContent = helpText || (authenticated
            ? '接続できています。使うDropbox内フォルダを確認し、「この設定で開始」を押してください。'
            : 'まず「Dropboxに接続する」を押してください。接続後に共有フォルダや既存のソースフォルダを選べます。');
        }
      }

      async function refreshSessionStatus() {
        const session = await _auth().getSession().catch(() => null);
        if (!settled) updateSessionStatus(_sessionConnected(session) ? 'Dropbox接続済み' : '未接続', !!_sessionConnected(session));
      }

      function acceptAuthResult(raw) {
        let result = null;
        try { result = JSON.parse(raw || 'null'); } catch {}
        if (!activeAuthState || result?.state !== activeAuthState) return false;
        activeAuthState = '';
        _authPopup = null;
        refreshSessionStatus();
        setError(result.ok === true ? '' : 'Dropbox接続を完了できませんでした。もう一度接続してください。');
        return true;
      }

      function onAuthStorage(event) {
        if (event.key === AUTH_POPUP_RESULT_KEY) acceptAuthResult(event.newValue);
      }

      function onAuthFocus() {
        let raw = null;
        try { raw = localStorage.getItem(AUTH_POPUP_RESULT_KEY); } catch {}
        if (!acceptAuthResult(raw)) {
          refreshSessionStatus();
          if (activeAuthState && _authPopup?.closed) {
            activeAuthState = '';
            _authPopup = null;
            setError('認証画面を閉じました。必要ならもう一度接続してください。');
          }
        }
      }
      window.addEventListener('storage', onAuthStorage);
      window.addEventListener('focus', onAuthFocus);
      window.addEventListener('meldex:dropbox-auth-session-changed', refreshSessionStatus);

      overlay.querySelectorAll('input[name="cloud-app-mode"]').forEach((input) => {
        input.addEventListener('change', updateAdvancedSettings);
      });
      updateAdvancedSettings();

      overlay.querySelector('#cloud-vault-pick')?.addEventListener('click', async () => {
        await runBusy(async () => {
          saveInputs();
          const currentSession = await _auth().getSession();
          if (!_sessionConnected(currentSession)) {
            setError('先にDropboxに接続してください。接続後にDropbox内フォルダを選べます。');
            return;
          }
          if (!window.MeldexDropboxFolderPicker?.pickFolder) {
            setError('Dropbox内フォルダの選択画面を初期化できませんでした。');
            return;
          }
          const input = overlay.querySelector('#cloud-vault-path');
          const selected = await window.MeldexDropboxFolderPicker.pickFolder({
            title: '初期ソースフォルダを選択',
            initialPath: input?.value || '/',
          });
          if (!selected?.path) return;
          input.value = selected.path;
          _auth().setVaultPath(selected.path);
          _auth().setVaultNamespaceKind?.(selected.namespaceKind);
          setError('');
        });
      });

      async function exchangeManualCodeIfPresent() {
        const manualBox = overlay.querySelector('#cloud-manual-box');
        const codeInput = overlay.querySelector('#cloud-manual-code');
        const code = codeInput?.value?.trim?.() || '';
        if (!code) return false;
        manualBox.style.display = '';
        await _auth().exchangeManualCode(code);
        if (_authPopup) {
          try { _authPopup.close(); } catch {}
          _authPopup = null;
        }
        codeInput.value = '';
        updateSessionStatus('Dropbox接続済み', true);
        setError('');
        return true;
      }

      async function beginDropboxConnection(options = {}) {
        saveInputs();
        const popup = _prepareAuthWindow(options);
        updateSessionStatus('認証画面を準備しています…', false, '認証画面が開くまでお待ちください。');
        try {
          if (!options.manual && _shouldUseSameTabDropboxAuth()) {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          }
          const auth = await _auth().beginAuth({
            manual: !!options.manual,
            forceReapprove: !!options.switchAccount,
            forceReauthentication: !!options.switchAccount,
          });
          activeAuthState = options.manual ? '' : String(auth.pending?.state || '');
          if (options.manual) overlay.querySelector('#cloud-manual-box').style.display = '';
          _openAuthWindow(auth.authorizationUrl, { manual: !!options.manual, popup, state: activeAuthState });
          updateSessionStatus('認証画面で接続を許可してください', false, '開いた認証画面で操作を続けてください。完了すると接続状態が更新されます。');
        } catch (error) {
          activeAuthState = '';
          if (popup) { try { popup.close(); } catch {} }
          if (_authPopup === popup) _authPopup = null;
          await refreshSessionStatus();
          throw error;
        }
      }

      overlay.querySelector('#cloud-auth-redirect').addEventListener('click', async () => {
        await runBusy(async () => {
          await beginDropboxConnection({ manual: false });
        });
      });

      overlay.querySelector('#cloud-auth-switch-account').addEventListener('click', async () => {
        await runBusy(async () => {
          await beginDropboxConnection({ manual: false, switchAccount: true });
        });
      });

      overlay.querySelector('#cloud-auth-manual').addEventListener('click', async () => {
        await runBusy(async () => {
          await beginDropboxConnection({ manual: true });
        });
      });

      overlay.querySelector('#cloud-manual-submit').addEventListener('click', async () => {
        await runBusy(async () => {
          saveInputs();
          if (!await exchangeManualCodeIfPresent()) throw new Error('Dropboxのコードを入力してください');
        });
      });

      overlay.querySelector('#cloud-clear-session').addEventListener('click', async () => {
        await runBusy(async () => {
          await _auth().clearSession();
          setError('');
          updateSessionStatus(
            '未接続',
            false,
            'この端末の接続情報を削除しました。もう一度使う場合は「Dropboxに接続する」を押してください。'
          );
        });
      });

      localButton.addEventListener('click', () => {
        if (isLegacyMode) {
          dialogApi.close('cancel');
          return;
        }
        resultValue = { ok: false, switchToLegacy: true };
        if (_runtime().hasRetiredServerConfig?.()) _runtime().completeRetiredServerMigration?.(localMode);
        else _runtime().setMode(localMode);
        dialogApi.close('switch-local');
      });

      continueButton.addEventListener('click', async () => {
        await runBusy(async () => {
          saveInputs();
          await exchangeManualCodeIfPresent();
          if (!_auth().getAppKey()) throw new Error('Dropbox App key を設定してください');
          if (!_auth().getVaultPath()) throw new Error('保存先フォルダを入力してください。通常は /MeldexVault のままで使えます。');
          _runtime().setMode('dropbox');
          resultValue = { ok: true };
        });
        if (resultValue.ok) dialogApi.close('complete');
      });
      dialogApi.open();
    });
  }

  async function _enterLegacyMode() {
    document.body.dataset.cloudMode = 'legacy';
    delete document.body.dataset.cloudReadonly;
    // 単独アプリは明示された機能入口が共有データを要求するまで、
    // 初回ワークスペース情報（home-folder）を読み込まない。
    // Cloud/通常起動では従来どおり認証済みワークスペースを準備する。
    const standaloneLocal = !!document.documentElement?.dataset?.standaloneApp
      && _isLocalAppHost();
    if (!standaloneLocal) {
      await window.MeldexStorageAdapter?.describeWorkspace?.().catch(() => null);
    }
    if (_isLocalConflictMonitorHost()) _startCloudHealthMonitor();
    return true;
  }

  async function _enterBrowserMode() {
    document.body.dataset.cloudMode = 'browser';
    delete document.body.dataset.cloudReadonly;
    delete document.body.dataset.cloudReadonlyReason;
    const preflight = await window.MeldexStorageAdapter?.preflight?.();
    if (!preflight?.ok) throw new Error(preflight?.message || 'この端末内の保存先を準備できませんでした');
    await window.MeldexOfflineShell?.prepareFirstRunChoice?.();
    return true;
  }

  function _enterLocalModeForPage() {
    return _localDataModeForPage() === 'browser' ? _enterBrowserMode() : _enterLegacyMode();
  }

  function _isLocalAppHost() {
    try {
      const host = String(window.location.hostname || '').toLowerCase();
      if (!host) return window.location.protocol === 'file:';
      return host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch {
      return false;
    }
  }

  function _isHostedCloudPage() {
    try {
      return window.location.protocol === 'https:' && !_isLocalAppHost();
    } catch {
      return false;
    }
  }

  function _isHostedCloudLaunch() {
    try {
      const params = new URLSearchParams(window.location.search);
      const requestedMode = params.get('dataAccessMode');
      if (['legacy', 'browser', 'dropbox'].includes(requestedMode) || params.get('safeMode') === '1' || params.get('desktop') === '1') return false;
    } catch {}
    return _isHostedCloudPage();
  }

  function _sessionConnected(session) {
    return _auth()?.hasConnection?.(session) ?? !!session?.refreshToken;
  }

  // 前回の起動で確かめた保存先か。アカウントと保存先が1つでも違えば false。
  // 共有された側（アシスタント等）も対象にする。権限は作業中にも外から変わり得るもので、その時の書き込みは Dropbox が
  // 拒否する。起動のたびに確認を待たせても防げる範囲は変わらない（2026-12-16 利用者の指摘）。
  // 前回の権限（編集可・閲覧専用）で画面を出し、裏の確認で変わっていれば切り替える。
  function _canLaunchWithKnownWorkspace(session) {
    const known = _runtime().getWorkspaceState?.();
    const accountId = String(session?.accountId || session?.account?.account_id || '');
    return !!(known && accountId && known.kind === 'dropbox' && ['editor', 'viewer'].includes(known.access)
      && ['personal', 'shared'].includes(known.connectionKind) && known.securityScopeId
      && known.accountId === accountId && known.path === _auth().getVaultPath()
      && known.vaultNamespace === (_auth().getVaultNamespaceKind?.() || ''));
  }

  // 最初の画面が出てから走らせる。起動直後の一覧の読み込みと通信を取り合わないため。
  function _afterFirstScreen(run, delayMs) {
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      run();
    };
    window.addEventListener('meldex-startup-ready', () => setTimeout(start, delayMs), { once: true });
    setTimeout(start, 20000);
  }

  function _applyViewerMode() {
    document.body.dataset.cloudReadonly = '1';
    document.body.dataset.cloudReadonlyReason = 'viewer';
    _applyPhase1UiGuards({ readonly: true });
    _showBanner('閲覧専用モードです。編集機能は無効化されます。', false);
  }

  async function _verifyKnownWorkspace(knownAccess) {
    let preflight;
    try {
      const provider = window.MeldexStorageAdapter.getProvider();
      const lock = await _sharedCompatibilityLock(provider);
      if (lock?.locked || lock?.unavailable) {
        _applyCompatibilityReadonly(lock);
        return;
      }
      preflight = await window.MeldexStorageAdapter.preflight({ keepCaches: true });
    } catch (error) {
      // 通信の一時的な失敗では作業を中断させない。つながった時に確かめ直す。
      const transient = navigator.onLine === false || error?.name === 'TypeError' || error?.name === 'AbortError'
        || Number(error?.status) === 429 || Number(error?.status) >= 500;
      if (transient) {
        let retried = false;
        const retry = () => {
          if (retried) return;
          retried = true;
          void _verifyKnownWorkspace(knownAccess);
        };
        window.addEventListener('online', retry, { once: true });
        setTimeout(retry, 60000);
        return;
      }
      preflight = { ok: false, message: error?.message || String(error) };
    }
    if (!preflight.ok) {
      const result = await _showDropboxSetupModal(preflight.message);
      if (result?.ok || result?.switchToLegacy) window.location.reload();
      return;
    }
    if (preflight.access === 'viewer') {
      if (knownAccess !== 'viewer') _applyViewerMode();
      return;
    }
    if (knownAccess === 'viewer') {
      // 閲覧専用で無効にした入力欄は開き直すと戻る。確かめた権限は保存済みなので、次は編集できる状態で開く。
      _showBanner('このフォルダを編集できるようになりました。Meldexを開き直すと編集できます。', false);
      return;
    }
    window.MeldexCreatedImageIdentityAftercare?.drainPrepared?.(window.MeldexStorageAdapter.getProvider())
      ?.catch(error => console.warn('[created-image-identity] startup drain failed', error));
    _runSystemStorageRetentionCleanupOnce();
    window.MeldexHomeFolderSharing?.checkCloudHomeFolderSharing?.(preflight)?.catch?.(() => {});
  }

  function _launchWithKnownWorkspace() {
    delete document.body.dataset.cloudReadonly;
    delete document.body.dataset.cloudReadonlyReason;
    const known = _runtime().getWorkspaceState();
    if (known.access === 'viewer') _applyViewerMode();
    else _applyPhase1UiGuards({ readonly: false });
    // 共有された側は権限が変わっている可能性があるので、画面が出たらすぐ確かめる
    const shared = known.shared || known.isOwner !== true;
    _afterFirstScreen(() => {
      void _verifyKnownWorkspace(known.access);
      _startCloudHealthMonitor();
    }, shared ? 500 : 4000);
    return true;
  }

  async function prepareLaunch() {
    if (_completeAuthPopup({ handled: false })) return false;
    // The reconnect tab uses the normal Dropbox redirect URI. Keep the launch
    // choice in this tab across the OAuth round trip, without changing PWA preferences.
    let reconnect = location.hash === '#dropbox-handoff-reconnect';
    const reconnectKey = 'meldex-dropbox-handoff-reconnect';
    function clearReconnect() {
      if (reconnect) try { sessionStorage.removeItem(reconnectKey); } catch {}
    }
    try {
      if (reconnect) {
        sessionStorage.setItem(reconnectKey, '1');
        history.replaceState(history.state, '', location.pathname + location.search);
      } else reconnect = sessionStorage.getItem(reconnectKey) === '1';
    } catch {}
    const callback = await _auth().handleRedirectCallback();
    if (_completeAuthPopup(callback)) return false;
    await window.MeldexDropboxHomeHandoff?.prepareLaunch?.({ onOpen: _hideStartupSplashForBlockingCloudUi });
    await window.MeldexDropboxSessionBroker?.prepareLaunch?.({ onOpen: _hideStartupSplashForBlockingCloudUi });
    let migrationMode = null;
    if (callback.handled && !callback.ok && !reconnect) {
      await _showDropboxSetupModal(callback.error || 'Dropboxへの接続に失敗しました');
    } else if (callback.handled && callback.ok) {
      if (_runtime().hasRetiredServerConfig?.()) migrationMode = 'dropbox';
      else _runtime().setMode('dropbox');
    }
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has('smoke') && !params.has('dataAccessMode')) {
        _runtime().setMode('legacy');
        return _enterLegacyMode();
      }
    } catch {}
    const cloudHomeReady = reconnect || await window.MeldexBetaRelease?.prepareCloudHomeLaunch?.();
    if (cloudHomeReady === false) return false;
    if (_runtime().hasRetiredServerConfig?.() && !migrationMode) {
      const migration = await _showRetiredServerMigrationNotice();
      if (!migration?.ok) return false;
      if (migration.switchToLegacy) return _enterLocalModeForPage();
      migrationMode = migration.mode;
    }
    let mode = migrationMode || (reconnect ? 'dropbox' : _runtime().getMode());
    let hasExplicitMode = false;
    try {
      const params = new URLSearchParams(window.location.search);
      hasExplicitMode = ['legacy', 'browser', 'dropbox'].includes(params.get('dataAccessMode')) || params.get('safeMode') === '1';
    } catch {}
    const hasStoredMode = _runtime().hasStoredMode?.();
    if (_isHostedCloudLaunch() && !hasExplicitMode) {
      if (mode === 'legacy') {
        _runtime().setMode('browser');
        mode = 'browser';
      }
    } else if (!reconnect && !migrationMode && !hasStoredMode && !hasExplicitMode) {
      const localMode = _localDataModeForPage();
      _runtime().setMode(localMode);
      mode = localMode;
    }
    if (mode === 'browser') {
      return _enterBrowserMode();
    }
    if (mode !== 'dropbox') {
      return _enterLegacyMode();
    }

    let confirmReconnectFolder = reconnect;
    while (true) {
      const session = await _auth().getSession();
      if (confirmReconnectFolder || !_auth().getAppKey() || !_auth().getVaultPath() || !_sessionConnected(session)) {
        confirmReconnectFolder = false;
        const setupMessage = callback.handled && callback.ok
          ? 'Dropboxへの接続が完了しました。使うフォルダを確認して「この設定で開始」を押してください。'
          : reconnect && callback.handled ? callback.error : '';
        const result = await _showDropboxSetupModal(setupMessage);
        if (!result?.ok || result.switchToLegacy) clearReconnect();
        if (result?.switchToLegacy) return _enterLocalModeForPage();
        if (!result?.ok) return false;
        continue;
      }

      // OAuth セッションと保存先が揃った時点を Dropbox 移行の確定点とする。
      // ここより前で失敗・取消した場合、旧共有サーバー設定は保持される。
      if (_runtime().hasRetiredServerConfig?.()) {
        _runtime().completeRetiredServerMigration?.('dropbox');
      }
      if (reconnect && _runtime().getMode() !== 'dropbox') _runtime().setMode('dropbox');
      clearReconnect();
      if (!reconnect && !callback.handled && _canLaunchWithKnownWorkspace(session)) return _launchWithKnownWorkspace();

      try {
        const provider = window.MeldexStorageAdapter?.getProvider?.();
        const startupLock = await _sharedCompatibilityLock(provider);
        if (startupLock?.locked || startupLock?.unavailable) {
          _applyCompatibilityReadonly(startupLock);
          _startCloudHealthMonitor();
          return true;
        }
        const preflight = await window.MeldexStorageAdapter.preflight();
        if (!preflight.ok) {
          const result = await _showDropboxSetupModal(preflight.message);
          if (result?.switchToLegacy) return _enterLocalModeForPage();
          if (!result?.ok) return false;
          continue;
        }
        const imageIdentityAftercare = window.MeldexCreatedImageIdentityAftercare;
        if (!imageIdentityAftercare?.drainPrepared) {
          throw new Error('Cloud画像identity再開サービスを読み込めません');
        }
        await imageIdentityAftercare.drainPrepared(provider)
          .catch(error => console.warn('[created-image-identity] startup drain failed', error));
        _applyPhase1UiGuards({ readonly: preflight.access === 'viewer' });
        if (preflight.access === 'viewer') {
          document.body.dataset.cloudReadonly = '1';
          document.body.dataset.cloudReadonlyReason = 'viewer';
          _showBanner('閲覧専用モードです。編集機能は無効化されます。', false);
        } else {
          delete document.body.dataset.cloudReadonly;
          delete document.body.dataset.cloudReadonlyReason;
          _showBanner(`Dropbox 接続済み: ${preflight.state?.name || 'vault'}`, false);
          setTimeout(() => {
            const bar = document.getElementById('cloud-mode-banner');
            if (bar && bar.dataset.cloudPersistent !== '1') bar.remove();
          }, 3000);
          _runSystemStorageRetentionCleanupOnce();
          if (typeof window.MeldexHomeFolderSharing?.checkCloudHomeFolderSharing === 'function') {
            window.MeldexHomeFolderSharing.checkCloudHomeFolderSharing(preflight).catch(() => {});
          }
        }
        _startCloudHealthMonitor();
        return true;
      } catch (err) {
        const result = await _showDropboxSetupModal(err?.message || String(err));
        if (result?.switchToLegacy) return _enterLocalModeForPage();
        if (!result?.ok) return false;
      }
    }
  }

  async function openSettingsFlow(message) {
    const beforeMode = _runtime().getMode();
    let result = null;
    if (beforeMode === 'dropbox') {
      result = await _showDropboxSetupModal(message || '');
    } else {
      const choice = await _showModeChooser();
      if (!choice || choice === beforeMode) result = { cancelled: true };
      else if (choice === 'dropbox') result = await _showDropboxSetupModal(message || '');
      else result = { switchToLegacy: true };
    }
    const afterMode = _runtime().getMode();
    if (result?.ok || result?.switchToLegacy || beforeMode !== afterMode) {
      window.location.reload();
    }
    return result;
  }

  window.MeldexCloudBootstrap = {
    prepareLaunch,
    openSettingsFlow,
    async connectDropbox(message) {
      const result = await _showDropboxSetupModal(message || '');
      if (result?.ok) window.location.reload();
      return result;
    },
    isPhase1UnsupportedType,
    isPhase1UnsupportedCreateType,
    filterPhase1CreateItems,
    showPhase1Unsupported,
    openSetupModal(message) {
      return _showDropboxSetupModal(message || '');
    },
    openRetiredServerMigrationNotice() {
      return _showRetiredServerMigrationNotice();
    },
  };
})();
