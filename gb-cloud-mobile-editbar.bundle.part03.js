      _saveSelection();
      _scheduleRefresh();
      setTimeout(_scheduleRefresh, 180);
      setTimeout(_scheduleRefresh, 420);
    });
    document.addEventListener('focusout', () => { if (_isEnabled()) setTimeout(_scheduleRefresh, 80); });
    document.addEventListener('input', (event) => {
      if (!_isEnabled()) return;
      if (_editableFromNode(event.target)) _saveSelection();
      if (_chatInputFromNode(event.target)) _activeChatInput = event.target;
      if (_plainInputFromNode(event.target)) _activePlainInput = event.target;
    }, true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        _closeMenuSheet();
        _closeOverflowSheet();
      }
    });
    const mainViews = document.getElementById('main-views');
    // ツールバーのあふれ判定は測り直しのたびに隠しクラスを外して付け直す。
    // その出し入れだけでは更新しない（拾うとあふれ判定と互いに起こし合って止まらない）。
    // またPCデスクトップ表示（!_isEnabled()）では#main-views配下の毎フレームstyle/class監視を停止する（M-040）。
    const mainViewsObserver = mainViews ? new MutationObserver((records) => {
      if (_isEnabled() && records.some(record => !_isToolbarOverflowClassToggle(record))) _scheduleRefresh();
    }) : null;
    const annToolbar = document.getElementById('ann-toolbar');
    if (annToolbar) {
      annToolbar.addEventListener('click', () => { if (_isEnabled()) setTimeout(_scheduleRefresh, 0); }, true);
    }
    const annToolbarObserver = annToolbar ? new MutationObserver((records) => {
      if (_isEnabled() && records.some(record => !_isToolbarOverflowClassToggle(record))) _scheduleRefresh();
    }) : null;
    let subtreeObserversConnected = false;
    function _syncSubtreeObservers() {
      const shouldConnect = _isEnabled();
      if (shouldConnect === subtreeObserversConnected) return;
      subtreeObserversConnected = shouldConnect;
      if (shouldConnect) {
        mainViewsObserver?.observe(mainViews, {
          attributes: true,
          attributeFilter: ['style', 'class'],
          attributeOldValue: true,
          subtree: true,
        });
        annToolbarObserver?.observe(annToolbar, {
          attributes: true,
          attributeFilter: ['class', 'style'],
          attributeOldValue: true,
          subtree: true,
        });
      } else {
        mainViewsObserver?.disconnect();
        annToolbarObserver?.disconnect();
      }
    }
    new MutationObserver(() => {
      _syncSubtreeObservers();
      _scheduleRefresh();
    }).observe(document.body, {
      attributes: true,
      attributeFilter: ['data-cloud-mode', 'data-cloud-mobile', 'data-cloud-mobile-keyboard', 'data-cloud-mobile-editing-ui'],
      childList: true,
    });
    window.addEventListener('resize', _syncSubtreeObservers, { passive: true });
    _syncSubtreeObservers();
    document.getElementById('btn-overlay-toggle')?.addEventListener('click', () => { if (_isEnabled()) setTimeout(_scheduleRefresh, 0); }, true);
    _scheduleRefresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _bind, { once: true });
  else _bind();

  window.MeldexCloudMobileEditBar = {
    refresh: _refresh,
    openMenu: _openMenuSheet,
    openToolMenu: _openToolMenuSheet,
    closeMenu: _closeMenuSheet,
    closeOverflow: _closeOverflowSheet,
  };
})();
