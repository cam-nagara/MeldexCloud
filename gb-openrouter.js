(function () {
  'use strict';

  const endpoint = 'https://openrouter.ai';
  const pendingKey = 'meldex:openrouter:authorization';
  const resultKey = 'meldex:openrouter:authorization-result';
  const credentialName = 'OPENROUTER_API_KEY';

  function available() {
    return Boolean(window.isSecureContext && window.MeldexRuntimeAdapter?.isBrowserDataMode?.());
  }

  function base64Url(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function randomValue() {
    return base64Url(crypto.getRandomValues(new Uint8Array(32)));
  }

  async function connect(button) {
    if (!available() || button?.disabled) return;
    if (button) button.disabled = true;
    try {
      const verifier = randomValue();
      const state = randomValue();
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      const callback = new URL('openrouter-callback.html', location.href);
      const authorization = new URL('/auth', endpoint);
      authorization.search = new URLSearchParams({
        callback_url: callback.href,
        code_challenge: base64Url(new Uint8Array(digest)),
        code_challenge_method: 'S256',
        state,
        key_label: 'Meldex',
      });
      sessionStorage.setItem(pendingKey, JSON.stringify({ verifier, state, returnUrl: location.href, issuedAt: Date.now() }));
      location.assign(authorization.href);
    } catch {
      if (button) button.disabled = false;
      showStatus('OpenRouterへの接続を開始できません。このブラウザーで端末内の保存を許可してからお試しください。', true);
    }
  }

  async function finish(status) {
    const query = new URLSearchParams(location.search);
    // Remove credentials from the URL before any request or navigation.
    history.replaceState(null, '', location.pathname);
    let pending;
    try {
      pending = JSON.parse(sessionStorage.getItem(pendingKey) || 'null');
      sessionStorage.removeItem(pendingKey);
    } catch {}
    const code = query.get('code');
    if (!pending || !code || !pending.verifier || query.get('state') !== pending.state
        || !Number.isFinite(pending.issuedAt) || pending.issuedAt > Date.now() || Date.now() - pending.issuedAt > 10 * 60 * 1000) {
      status.textContent = '接続を確認できませんでした。Meldexを開いたブラウザーの同じタブで、設定からもう一度接続してください。';
      return;
    }
    let destination;
    try {
      destination = new URL(pending.returnUrl);
      if (destination.origin !== location.origin || destination.pathname === location.pathname) throw new Error('Invalid return address');
      // 引き換え前の一度限りのコードだけを、同じタブの戻り先へ渡す。
      sessionStorage.setItem(resultKey, JSON.stringify({ code, verifier: pending.verifier, issuedAt: pending.issuedAt }));
    } catch {
      status.textContent = 'Meldexに戻れませんでした。設定画面からもう一度接続してください。';
      return;
    }
    location.replace(destination.href);
  }

  async function exchange(authorization) {
    const { code, verifier, issuedAt } = authorization;
    if (!code || !verifier || !Number.isFinite(issuedAt) || issuedAt > Date.now() || Date.now() - issuedAt > 10 * 60 * 1000) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(endpoint + '/api/v1/auth/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Exchange failed');
      const { key } = await response.json();
      if (typeof key !== 'string' || !key.trim()) throw new Error('Missing credential');
      await window.MeldexLlmKeys.setMany({ [credentialName]: key });
      showStatus('OpenRouterに接続しました。AIタブで「OpenRouter（無料）」を選んでください。');
      window.MeldexLlmKeys.refreshDeviceSettings().catch(() => {});
      window._chatRefreshApiKeyState?.().catch(() => {});
    } catch {
      showStatus('OpenRouterに接続できませんでした。設定からもう一度お試しください。', true);
    } finally {
      clearTimeout(timeout);
    }
  }

  function start() {
    const callback = document.getElementById('openrouter-callback-status');
    if (callback) {
      finish(callback).catch(() => { callback.textContent = '接続できませんでした。Meldexからやり直してください。'; });
      return;
    }
    let result;
    try {
      const raw = sessionStorage.getItem(resultKey);
      sessionStorage.removeItem(resultKey);
      result = JSON.parse(raw || 'null');
    } catch {}
    if (result && typeof result === 'object') exchange(result);
  }

  window.MeldexOpenRouter = Object.freeze({ available, connect });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    document.querySelectorAll('[data-openrouter-connect]').forEach(button => { button.disabled = false; });
    window.MeldexLlmKeys.refreshDeviceSettings();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
