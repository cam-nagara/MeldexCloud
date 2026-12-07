/* オートアプリ（単独アプリ Meldex Auto）の起動入口と、記録中の本体操作の受け渡し。
 *
 * 2026-12-07 ユーザー指示: Meldex本体ウィンドウ内に出していたオートのフロートパネル
 * （旧 gb-auto-panel.js / gb-auto-panel.css）は撤去し、右レール・コマンドパレット・
 * スマホ用メニューの入口はすべて単独アプリの起動へ寄せた。アイコンは Lucide の
 * clapperboard に統一する。Cloud版（ブラウザ/PWA）は単独アプリを起動できないため、
 * 従来どおり入口を出さない。
 */
(function () {
  'use strict';

  const ICON = 'clapperboard';
  let recorderBridgeActive = false;
  let launching = null;

  function isCloudSurface() {
    if (window.MeldexImportScheduleSettings?.isCloudStaticScheduleSurface?.()) return true;
    if (window.MeldexRuntimeAdapter?.isPwaMode?.()) return true;
    return ['browser', 'dropbox', 'server'].includes(document.body?.dataset?.cloudMode || '');
  }

  function available() {
    return typeof apiPost === 'function' && !isCloudSurface();
  }

  async function launchStandaloneAutoApp() {
    try {
      const res = await apiPost('/auto-actions/open-standalone', {}, { silentError: true });
      return !!res?.launched;
    } catch (_) {
      return false;
    }
  }

  /** 入口から呼ぶ。連打しても起動要求は1回にまとめ、失敗だけを知らせる。 */
  function open() {
    if (!available()) return Promise.resolve(false);
    if (launching) return launching;
    launching = launchStandaloneAutoApp().then(ok => {
      if (!ok && typeof showStatus === 'function') showStatus('オートアプリを起動できませんでした。', true);
      return ok;
    }).finally(() => { launching = null; });
    return launching;
  }

  /* オートアプリで記録中に本体の操作を送り、再生時の本体操作を受け取る橋渡し。 */
  function setupMeldexRecorderBridge() {
    if (recorderBridgeActive || isCloudSurface()) return;
    recorderBridgeActive = true;
    document.addEventListener('click', ev => {
      const target = ev.target?.closest?.('button, [role="button"], [role="menuitem"], [data-e2e-id]');
      if (!target) return;
      const e2eId = target.getAttribute('data-e2e-id');
      const aria = target.getAttribute('aria-label') || target.getAttribute('title') || (target.textContent || '').trim().slice(0, 32);
      const selector = e2eId ? `[data-e2e-id="${e2eId}"]` : (target.id ? `#${target.id}` : '');
      if (!selector) return;
      // サーバー側で recording=False の時は副作用ゼロで無視されるが、不要な通信を避けるため記録フラグ時のみ送信
      if (!window.__meldexAutoRecordingActive) return;
      void apiPost('/auto-actions/recorder/meldex-event', {
        kind: 'meldex_ui_action',
        selector,
        action: 'click',
        label: aria ? `${aria} をクリック` : selector,
      }, { silentError: true }).catch(() => {});
    }, true);

    let polling = false;
    setInterval(async () => {
      if (polling) return;
      if (document.hidden || typeof apiFetch !== 'function') return;
      if (document.documentElement.dataset.desktopLaunch !== '1' && !window.__meldexAutoBridgeEnabled) return;
      polling = true;
      try {
        const pb = await apiPost('/auto-actions/bridge/poll', {}, { silentError: true });
        window.__meldexAutoRecordingActive = !!pb?.recording;
        for (const uiAct of (pb?.pending_ui_actions || [])) {
          let applied = false;
          try {
            const el = uiAct.selector && Date.now() < uiAct.expires_ms ? document.querySelector(uiAct.selector) : null;
            if (el?.getClientRects().length && !el.matches(':disabled, [aria-disabled="true"]')) {
              if (uiAct.action === 'fill') {
                if ('value' in el && !el.readOnly) {
                  el.value = uiAct.value || '';
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  applied = true;
                }
              } else if (typeof el.click === 'function') {
                el.click();
                applied = true;
              }
            }
          } finally {
            await apiPost('/auto-actions/bridge/ack', { id: uiAct.id, applied }, { silentError: true });
          }
        }
      } catch (_) {
        window.__meldexAutoRecordingActive = false;
      } finally {
        polling = false;
      }
    }, 1500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupMeldexRecorderBridge, { once: true });
  else setupMeldexRecorderBridge();

  window.MeldexAutoLauncher = Object.freeze({ available, open, launchStandaloneAutoApp, icon: ICON });
})();
