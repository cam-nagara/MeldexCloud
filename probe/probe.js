(() => {
  const nap = ms => new Promise(r => setTimeout(r, ms));
  const real = window.fetch.bind(window);
  const params = new URLSearchParams(location.search);
  const variant = params.get('variant') || 'base';
  const log = (stage, data) => real('/__log', { method: 'POST', body: JSON.stringify({ variant, stage, ...data }) }).catch(() => {});
  const sync = point => real('/__sync', { method: 'POST', body: JSON.stringify({ variant, point }) }).catch(() => {});
  if (location.pathname === '/__seed') {
    const account = { account_id: 'dbid:synthetic', email: 'probe@example.test', name: { display_name: 'Probe' }, root_info: { '.tag': 'user', home_namespace_id: '1', root_namespace_id: '1' } };
    const q = indexedDB.open('meldex-dropbox-auth', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('session');
    q.onsuccess = () => {
      const tx = q.result.transaction('session', 'readwrite');
      tx.objectStore('session').put({ accessToken: 'synthetic', refreshToken: 'synthetic', accountId: account.account_id, expiresAt: Date.now() + 864e5, appKey: 'synthetic', account }, 'oauth-session');
      tx.oncomplete = () => {
        q.result.close();
        localStorage.setItem('meldex-dropbox-vault-path', '/MeldexVault');
        localStorage.setItem('meldex-dropbox-vault-namespace', 'home');
        localStorage.setItem('meldex-data-access-mode', 'dropbox');
        localStorage.setItem('meldex-beta-consent-v1', JSON.stringify({ schema: 2, betaNoticeAccepted: true, acceptedAt: new Date().toISOString() }));
        location.replace('/Meldex.html?pwa=0&e2e=1&variant=' + variant);
      };
    };
    return;
  }
  try { navigator.serviceWorker.register = async () => {}; } catch {}
  window.fetch = async (input, init) => {
    const url = String(input?.url || input);
    const m = url.match(/^https:\/\/(?:api|content|notify)\.dropboxapi\.com\/2\/(.+)$/);
    if (m) {
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : {}));
      let body = init?.body;
      if (body === undefined && input instanceof Request) body = await input.arrayBuffer();
      return real('/__dbx/' + m[1], { method: 'POST', headers, body });
    }
    if (/^https?:/.test(url) && !url.startsWith(location.origin)) throw new TypeError('offline');
    return real(input, init);
  };
  window.addEventListener('error', e => log('pageerror', { message: String(e.message).slice(0, 200) }));
  const css = {
    fix: '@media (pointer: coarse) { [data-bd-role="canvas"] { isolation: isolate; } }',
    nosib: '.gb-canvas-root>:not([data-bd-role="canvas"]){display:none!important}',
    noann: 'svg[data-annotation-surface]{display:none!important}',
    nowc: '.center-area,#center-area{will-change:auto!important}',
    noworld: '[data-bd-role="world"]{display:none!important}',
    noimg: '.bd-img{display:none!important}', nosvg: '[data-bd-role="svg"]{display:none!important}',
    nofilter: '[data-bd-role="world"] *{filter:none!important;box-shadow:none!important}',
    nohud: '[data-bd-role="world"] [class*="hud"]{display:none!important}',
  }[variant];
  const info = () => {
    const c = document.getElementById('bd-canvas'), r = c.getBoundingClientRect();
    return { zoom: bd.zoom, pan: [bd.panX, bd.panY], rotation: bd.rotation || 0, canvas: [r.width, r.height], dpr: devicePixelRatio,
      nodes: document.querySelectorAll('[id^="bdn-"]').length, loaded: [...document.querySelectorAll('.bd-img')].filter(i => i.naturalWidth).length,
      imagePixels: [...document.images].reduce((s, i) => s + i.naturalWidth * i.naturalHeight, 0),
      canvasPixels: [...document.querySelectorAll('canvas')].reduce((s, i) => s + i.width * i.height, 0) };
  };
  async function gesture(kind, frames, amount, tag) {
    const c = document.getElementById('bd-canvas'), r = c.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let free = [cx, cy];
    if (kind === 'pan') find: for (let y = r.top + 120; y < r.bottom - 120; y += 12) for (let x = r.left + 60; x < r.right - 60; x += 12) if (!document.elementFromPoint(x, y)?.closest('[id^="bdn-"]')) { free = [x, y]; break find; }
    const send = (t, id, [x, y]) => { const el = (t === 'pointerdown' && document.elementFromPoint(x, y)) || c;
      el.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, composed: true, pointerId: id, pointerType: 'touch', isPrimary: id === 11, clientX: x, clientY: y, button: t === 'pointermove' ? -1 : 0, buttons: t === 'pointerup' ? 0 : 1 })); };
    const at = f => kind === 'pan' ? [[free[0] - f * amount, free[1] - f * amount * .7]]
      : kind === 'pinch' ? [[cx - 40 - f * amount, cy], [cx + 40 + f * amount, cy]]
      : [[cx - Math.cos(f * amount) * 90, cy - Math.sin(f * amount) * 90], [cx + Math.cos(f * amount) * 90, cy + Math.sin(f * amount) * 90]];
    at(0).forEach((p, i) => send('pointerdown', 11 + i, p));
    for (let n = 1; n <= frames; n++) { at(n / frames).forEach((p, i) => send('pointermove', 11 + i, p)); await new Promise(requestAnimationFrame); if (n === frames >> 1) { await nap(60); await sync(tag + '-mid'); } }
    at(1).forEach((p, i) => send('pointerup', 11 + i, p));
    await nap(80); await sync(tag + '-up'); await nap(1500); await sync(tag + '-settled');
  }
  const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (fn()) return true; } catch {} await nap(250); } return false; };
  (async () => {
    await log('boot', { ua: navigator.userAgent });
    const start = Date.now();
    const ok = await until(() => {
      [...document.querySelectorAll('.meldex-cloud-setup-modal button')].find(b => b.textContent.includes('この設定で開始'))?.click();
      return _startupSplashHidden && typeof openBoard === 'function';
    }, 180000);
    await log('ready', { ok, ms: Date.now() - start }); if (!ok) return log('done', { failed: 'startup', text: document.body.innerText.slice(0, 400) });
    await nap(3000);
    if (css) document.head.appendChild(Object.assign(document.createElement('style'), { textContent: css }));
    await sync('0-home');
    if (variant === 'home') return log('done', {});
    await openBoard('probe', 'MeldexHome/probe.mbrd', { silent: true, fromExplorer: true, skipAutoAppLayout: true });
    const images = await until(() => document.querySelectorAll('[id^="bdn-"]').length >= 33 && [...document.querySelectorAll('.bd-img')].filter(i => i.naturalWidth).length >= 33, 90000);
    await nap(5000); await log('opened', { images, ...info() }); await sync('1-opened');
    const applied = getComputedStyle(document.getElementById('bd-canvas')).isolation, siblings = [...document.querySelectorAll('.gb-canvas-root>:not([data-bd-role="canvas"])')].filter(e => getComputedStyle(e).display !== 'none').length;
    await log('applied', { applied, siblings });
    if ((variant === 'fix') !== (applied === 'isolate') || (variant === 'nosib') !== (siblings === 0)) return log('done', { failed: 'variant not applied' });
    let n = 2;
    for (const [kind, frames, amount] of [['pan', 40, 120], ['pinch', 60, 60], ['pan', 40, 150], ['rotate', 60, 1.2], ['pinch', 60, 100], ['rotate', 60, -2], ['pan', 40, -150]]) {
      await gesture(kind, frames, amount, n++ + '-' + kind); await log('end-' + kind, info());
    }
    await log('done', info());
  })().catch(e => log('done', { failed: String(e).slice(0, 300) }));
})();
