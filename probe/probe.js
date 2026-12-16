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
    const W = '[data-bd-role="world"]', N = '[data-bd-role="nodes"]', C = '[data-bd-role="canvas"]';
    const why = e => { const q = getComputedStyle(e), r = []; if (/CANVAS|VIDEO|IFRAME/.test(e.tagName)) r.push(e.tagName);
      if (/auto|scroll/.test(q.overflowX + q.overflowY)) r.push('scroll'); if (/fixed|sticky/.test(q.position)) r.push(q.position); if (q.willChange !== 'auto') r.push('wc ' + q.willChange);
      if (/3d/.test(q.transform)) r.push('3d'); const f = q.backdropFilter || q.webkitBackdropFilter; if (f && f !== 'none') r.push('backdrop'); if (q.animationName !== 'none') r.push('anim ' + q.animationName);
      if (q.backfaceVisibility === 'hidden') r.push('backface'); return r; };
    const box = document.getElementById('bd-canvas').getBoundingClientRect(), list = {};
    for (const e of document.querySelectorAll('*')) { const r = e.getBoundingClientRect(); if (!r.width || r.right < box.left || r.left > box.right || r.bottom < box.top || r.top > box.bottom) continue;
      const w = why(e); if (w.length) { const k = (e.closest(W) ? 'IN ' : '') + (e.id || e.getAttribute('class') || e.tagName).slice(0, 60) + ' ' + w + ' ' + [r.left, r.top, r.width, r.height].map(Math.round); list[k] = (list[k] || 0) + 1; } }
    for (const part of Object.entries(list)) await log('reason', { part });
    await log('coarse', { coarse: matchMedia('(pointer: coarse)').matches, animations: document.getAnimations().map(x => (x.effect?.target?.id || x.effect?.target?.className) + ' ' + (x.animationName || x.transitionProperty)).slice(0, 20) });
    const style = document.head.appendChild(document.createElement('style'));
    const tries = [['none', ''], ['nodes-hidden', N + '{display:none!important}'], ['only-nodes', W + '>:not(' + N + '){display:none!important}'], ['one-node', '.bd-node:not(:first-child){display:none!important}'],
      ['node-empty', '.bd-node>*{display:none!important}'], ['no-buttons', '.bd-node button,.bd-node [class*=hud]{display:none!important}'], ['no-text', '.bd-node .bd-text{display:none!important}'],
      ['none-again', ''], ['touch-auto', C + ',' + C + ' *{touch-action:auto!important}'], ['node-static', '.bd-node,.bd-node *{z-index:auto!important;overflow:visible!important}'],
      ['world-isolate', W + '{isolation:isolate}'], ['canvas-isolate', C + '{isolation:isolate}'], ['canvas-layer', C + '{will-change:transform}'], ['canvas-clip-path', C + '{contain:strict;clip-path:inset(0)}'],
      ['others-no-scroll', '*{-webkit-overflow-scrolling:auto!important}body *:not(' + C + ' *){will-change:auto!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important}'],
      ['no-sibling-ui', '.gb-canvas-root>:not(' + C + '){display:none!important}'], ['nodes-flat', '.bd-node{position:absolute!important;opacity:1!important;filter:none!important;border-radius:0!important}']];
    let k = 10;
    for (const [name, text] of tries) { style.textContent = text; await nap(4000); await sync(k++ + '-' + name); }
    style.textContent = W + '{zoom:var(--probe-zoom);}'; 
    const w = document.querySelector(W); style.textContent = ''; const t = w.style.transform; w.style.zoom = String(bd.zoom); w.style.transform = 'translate(' + bd.panX / bd.zoom + 'px,' + bd.panY / bd.zoom + 'px)'; await nap(4000); await sync(k++ + '-css-zoom');
    w.style.zoom = ''; w.style.transform = t; await nap(4000); await sync(k++ + '-none-end');
    await log('done', info());
  })().catch(e => log('done', { failed: String(e).slice(0, 300) }));
})();
