/* URL-only mobile intake. Page/media retrieval runs on the desktop, never here. */
(function (global) {
  'use strict';
  const PREFIX = 'meldex:webclip-inbox:draft:';
  const INBOX = 'Web Clipper/受信箱';
  let activeDraft = null;
  let draftId = '';
  let busy = false;
  let ui = null;

  function normalizeUrl(value) {
    const raw = String(value || '').trim();
    if (!raw || raw.length > 8192 || /[\s\x00-\x1f\x7f]/.test(raw)) throw new Error('ページのURLを入力してください');
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('HTTPまたはHTTPSのページURLを指定してください');
    parsed.hash = '';
    return parsed.href;
  }

  async function keyForUrl(value) {
    const bytes = new TextEncoder().encode(normalizeUrl(value));
    const digest = await global.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function isReceiver() {
    const params = new URLSearchParams(location.search);
    return params.get('webclip') === '1' || ['clip_url', 'clip_text', 'clip_title'].some(key => params.has(key));
  }

  function receiverUrl() {
    const cloud = document.documentElement.hasAttribute('data-standalone-cloud') || global.MeldexRuntimeAdapter?.getMode?.() === 'dropbox';
    const base = cloud ? document.baseURI : (global.MeldexCloudRuntimeConfig?.cloudPublicUrl || 'https://cam-nagara.github.io/MeldexCloud/');
    return new URL('apps/quick-memo/?webclip=1', new URL('./', base)).href;
  }

  function incoming(params) {
    const text = params.get('clip_text') || '';
    const raw = params.get('clip_url') || text.match(/https?:\/\/[^\s<>"']+/i)?.[0]
      || (params.get('clip_title') || '').match(/^https?:\/\/\S+$/i)?.[0] || '';
    return { url: raw, title: (params.get('clip_title') || '').slice(0, 300) };
  }

  function status(message, error = false) {
    if (!ui) return;
    ui.status.textContent = String(message);
    ui.status.dataset.error = error ? '1' : '0';
  }

  function persist() {
    try { localStorage.setItem(PREFIX + draftId, JSON.stringify(activeDraft)); return true; }
    catch { status('端末に保留できません。画面を閉じずに送信してください', true); return false; }
  }

  function textOf(value) { return String(typeof value === 'string' ? value : (value?.content || '')).replace(/^\uFEFF/, ''); }
  function missing(error) { return Number(error?.status || error?.status_code) === 404 || /(?:^|\b)(?:not[ _-]?found|missing)(?:\b|:)|見つかりません|存在しません/i.test(String(error?.code || '') + ' ' + String(error?.message || '')); }
  function cleanTitle(value) { return String(value || '').replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 300); }

  async function ensureFolder(cloud, parent, name) {
    const children = await cloud.browse(parent, { detail: false });
    const existing = children.find(item => String(item.name || item.path?.split('/').pop()) === name);
    if (existing) {
      if (existing.type !== 'folder' && existing.kind !== 'directory' && existing.kind !== 'folder' && existing.is_dir !== true) throw new Error(name + 'はフォルダではありません');
      return parent + '/' + name;
    }
    try { await cloud.createFolder(parent, name); }
    catch (error) {
      if (Number(error?.status || error?.status_code) !== 409) throw error;
      const latest = await cloud.browse(parent, { detail: false });
      if (!latest.some(item => String(item.name || item.path?.split('/').pop()) === name && ['folder', 'directory'].includes(item.type || item.kind))) throw error;
    }
    return parent + '/' + name;
  }

  async function submit(cloud, draft, rootId) {
    await cloud.ensureReady({ requireConnection: true });
    const root = cloud.getRoots().find(item => item.id === rootId);
    if (!root?.path) throw new Error('PC版にも登録したDropboxフォルダを選択してください');
    if (draft.root && draft.root !== root.path) throw new Error('保留中のURLは送信時に選んだフォルダへ再送してください');
    const url = normalizeUrl(draft.url);
    const key = await keyForUrl(url);
    const path = root.path.replace(/\/$/, '') + '/' + INBOX + '/web-' + key + '.url';
    draft.root = root.path;
    draft.url = url;
    if (draft === activeDraft) persist();
    let parent = await ensureFolder(cloud, root.path, 'Web Clipper');
    await ensureFolder(cloud, parent, '受信箱');
    const content = '[InternetShortcut]\nURL=' + url + '\nTitle=' + cleanTitle(draft.title) + '\n';
    try { await cloud.writeText(path, content, { create_only: true }); }
    catch (error) {
      if (Number(error?.status || error?.status_code) !== 409) throw error;
      const previous = textOf(await cloud.readText(path));
      if (!/^\[InternetShortcut\]\r?\n/i.test(previous) || previous.match(/^URL=(.*)$/m)?.[1]?.trim() !== url) throw error;
    }
    draft.path = path;
    draft.sent = true;
    return path;
  }

  async function refreshResult() {
    if (!activeDraft?.path) return;
    try {
      const cloud = global.MeldexStandaloneCloud;
      const root = cloud.getRoots().find(item => item.path === activeDraft.root);
      if (!root) throw new Error('送信時のDropboxフォルダへ接続してください');
      const path = activeDraft.path.replace(/\/web-([a-f0-9]{64})\.url$/, '/取得結果/web-$1.txt');
      const text = textOf(await cloud.readText(path));
      const state = text.match(/^status\s*=\s*(.+)$/m)?.[1]?.trim();
      const message = text.match(/^message\s*=\s*(.*)$/m)?.[1]?.trim();
      status(state === 'saved' ? 'PC版Meldexで取得済みです' : state === 'partial'
        ? message || '本文は保存済みですが、一部の画像・動画を取得できませんでした'
        : 'PC版Meldexで再試行待ちです。' + (message ? ' ' + message : ''));
    } catch (error) {
      status(missing(error) ? '受信箱に保存済みです。PC版Meldexの起動後に取得します' : error?.message || error, !missing(error));
    }
  }

  function refreshConnection() {
    if (!ui) return;
    const cloud = global.MeldexStandaloneCloud;
    const connected = cloud?.getStatus?.().connected === true;
    ui.auth.hidden = connected;
    const previous = ui.roots.value;
    ui.roots.replaceChildren();
    const roots = cloud?.getRoots?.() || [];
    for (const root of roots) {
      const option = document.createElement('option');
      option.value = root.id;
      option.textContent = root.name || root.label || root.path;
      option.selected = activeDraft?.root ? activeDraft.root === root.path : root.id === (previous || cloud.getActiveRoot()?.id);
      ui.roots.appendChild(option);
    }
    if (connected && !roots.length) {
      const option = document.createElement('option');
      option.textContent = 'Cloud版MeldexでDropboxフォルダを登録してください';
      option.value = '';
      ui.roots.appendChild(option);
    }
    ui.send.disabled = !connected || !roots.length || busy;
  }

  async function open() {
    const params = new URLSearchParams(location.search);
    draftId = /^[a-zA-Z0-9-]{8,80}$/.test(params.get('draft') || '') ? params.get('draft') : global.crypto.randomUUID();
    try { activeDraft = JSON.parse(localStorage.getItem(PREFIX + draftId) || 'null'); } catch { activeDraft = null; }
    activeDraft = activeDraft && typeof activeDraft === 'object' ? activeDraft : incoming(params);
    const host = document.getElementById('editorView');
    host.className = 'qm-shell webclip-inbox';
    document.querySelectorAll('.qm-create-wrap, #listView').forEach(node => { node.hidden = true; });
    host.replaceChildren();
    host.innerHTML = `<h1>Web受信箱</h1>
      <p>URLをDropboxへ送り、PC版Meldexの起動中に本文・画像・取得できる動画を保存します。PC停止中の分は次回起動時に取得します。</p>
      <label>ページURL<input id="clip-url" type="url" inputmode="url" autocomplete="url" placeholder="https://…"></label>
      <label>タイトル（任意）<input id="clip-title" type="text" maxlength="300"></label>
      <div id="clip-auth"><button id="clip-connect" type="button">Dropboxに接続</button>
        <label>接続コード<input id="clip-code" type="text" autocomplete="off" spellcheck="false"></label><button id="clip-exchange" type="button">コードで接続</button></div>
      <label>保存先<select id="clip-roots" aria-label="保存先のDropboxフォルダ"></select></label>
      <p>PC版Meldexにも登録してあるDropboxフォルダを選んでください。</p>
      <button id="clip-settings" type="button">Cloud版Meldexで保存先を設定</button>
      <button id="clip-send" type="button" disabled>Web受信箱へ送る</button>
      <button id="clip-result" type="button">取得結果を確認</button>
      <p id="clip-status" role="status" aria-live="polite"></p>
      <details><summary>iPhoneの共有メニューに追加する</summary><ol>
        <li>「ショートカット」で新規作成し、名前を「Meldexに保存」にします。「共有シートに表示」をONにして、入力の種類を「URL」にします。</li>
        <li>「URLエンコード」アクションで「ショートカットの入力」をエンコードします。</li>
        <li>「テキスト」に下の送信先URLを入れ、末尾にエンコードしたURLの変数を追加します。</li>
        <li>「URLを開く」に、その「テキスト」を指定します。Chromeの共有から「Meldexに保存」を選び、開いた画面で送信します。</li>
      </ol><label>ショートカットの送信先URL<input id="clip-shortcut" readonly></label><button id="clip-copy" type="button">送信先URLをコピー</button></details>
      <details><summary>Androidの共有メニューに追加する</summary><p>Cloud版MeldexをChromeのメニューからアプリとしてインストールしてください。ページの共有先でMeldexを選び、ここで送信します。</p></details>
      <p>ログインが必要なページや分割配信・DRM動画などは取得できない場合があります。</p>`;
    ui = Object.fromEntries(['url', 'title', 'auth', 'connect', 'code', 'exchange', 'roots', 'send', 'result', 'status', 'shortcut', 'copy', 'settings'].map(name => [name, document.getElementById('clip-' + name)]));
    const initialHashImported = consumeHashPayload();
    mergeQueryTextIntoDraft(params);
    const sheetUi = mountCloudSheetUi(host);
    document.title = 'Web Clipper — Meldex';
    syncInputsFromDraft(sheetUi);
    ui.shortcut.value = receiverUrl() + '&clip_url=';
    refreshHelperSnippets(sheetUi);
    if (persist()) history.replaceState(null, '', location.pathname + '?webclip=1&draft=' + draftId);
    setupOpenerHandshake(params, sheetUi);
    for (const input of [ui.url, ui.title]) input.addEventListener('input', () => {
      resetCompletedFlagsOnEdit();
      activeDraft.url = ui.url.value;
      activeDraft.title = ui.title.value;
      refreshActionVisibility(sheetUi);
      persist();
    });
    ui.roots.addEventListener('change', () => {
      populateSheetSelect(sheetUi);
      persist();
    });
    ui.send.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      refreshConnection();
      status('受信箱へ送信しています…');
      try {
        activeDraft.url = ui.url.value;
        activeDraft.title = ui.title.value;
        await submit(global.MeldexStandaloneCloud, activeDraft, ui.roots.value);
        persist();
        status('受信箱に保存しました。PC版Meldexの起動中に取得します');
      } catch (error) { status('送信できませんでした。画面を開き直して再送できます。' + (error?.message || error), true); }
      finally { busy = false; refreshConnection(); }
    });
    ui.result.addEventListener('click', () => {
      if (!activeDraft.sent) return status('送信してから取得結果を確認できます');
      refreshResult();
    });
    ui.connect.addEventListener('click', async () => {
      const popup = global.open('about:blank', '_blank');
      try {
        const auth = await global.MeldexStandaloneCloud.beginManualAuth();
        if (!popup) throw new Error('ポップアップを許可してから接続してください');
        popup.opener = null;
        popup.location.replace(auth.authorizationUrl);
      } catch (error) { popup?.close(); status(error?.message || error, true); }
    });
    ui.exchange.addEventListener('click', async () => {
      try { await global.MeldexStandaloneCloud.exchangeManualCode(ui.code.value.trim()); ui.code.value = ''; refreshConnection(); }
      catch (error) { status(error?.message || error, true); }
    });
    ui.copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(ui.shortcut.value); status('ショートカットの送信先URLをコピーしました'); }
      catch { ui.shortcut.select(); status('送信先URLを選択しました。コピーしてください'); }
    });
    ui.settings.addEventListener('click', () => global.open(new URL('../../Meldex.html', receiverUrl()).href, '_blank', 'noopener'));
    for (const name of ['meldex:standalone-cloud-ready', 'meldex:standalone-auth-changed', 'meldex:standalone-root-changed']) global.addEventListener(name, refreshConnection);
    try { await global.MeldexStandaloneCloud?.init?.(); refreshConnection(); }
    catch (error) { status(error?.message || error, true); }
    if (activeDraft.savedEntryPath) {
      status('保存済み: ' + (activeDraft.savedSheetLabel || 'Webクリップ') + ' / ' + (activeDraft.savedTitle || activeDraft.title || 'Webクリップ'));
    } else if (initialHashImported) {
      status('ページ内容を取り込みました。保存先シートを確認して「シートに保存」を押してください');
    } else if (activeDraft.sent) {
      status('受信箱に送信済みです。取得結果を確認できます');
    }
  }

  const RECENT_SHEETS_KEY = 'meldex:webclip-cloud:recent-sheets:v1';
  const DEFAULT_SHEET_VALUE = '__default__';
  const PICKED_SHEET_VALUE = '__picked__';
  const NEW_SHEET_VALUE = '__new__';
  const MAX_BODY_CHARS = 400_000;
  const WEBCLIP_KIND_LABELS = Object.freeze({
    article: 'Webクリップ',
    simplified: 'Webクリップ',
    full_page: 'Webクリップ',
    selection: '選択テキスト',
    bookmark: 'ブックマーク',
  });
  const WEBCLIP_COL_ORDER = Object.freeze([
    '画像', '種別', 'タグ', 'URL', 'タイトル', '追加日時', '保存形式', '画像URL', '画像幅', '画像高さ', 'HTML',
  ]);
  let extraUi = null;
  let sheetSaveFailed = false;
  const discoveredSheetsByRoot = new Map();

  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value == null) continue;
        if (key === 'className') node.className = String(value);
        else if (key === 'hidden') node.hidden = Boolean(value);
        else if (key === 'disabled') node.disabled = Boolean(value);
        else if (key === 'readOnly') node.readOnly = Boolean(value);
        else node.setAttribute(key, String(value));
      }
    }
    if (text != null) node.textContent = String(text);
    return node;
  }

  function sanitizeBodyText(value, maxLen = MAX_BODY_CHARS) {
    return String(value == null ? '' : value)
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .slice(0, maxLen);
  }

  function optionalHttpUrl(value, httpsOnly = false) {
    const raw = String(value || '').trim();
    if (!raw || raw.length > 8192 || /[\s\x00-\x1f\x7f]/.test(raw)) return '';
    try {
      const parsed = new URL(raw);
      if (parsed.username || parsed.password) return '';
      if (httpsOnly ? parsed.protocol !== 'https:' : !['http:', 'https:'].includes(parsed.protocol)) return '';
      const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (/^(?:localhost|.*\.localhost|.*\.local|.*\.internal|(?:0|127)\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1$|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(host)) {
        return '';
      }
      return parsed.href;
    } catch {
      return '';
    }
  }

  function normalizeTags(raw) {
    const source = Array.isArray(raw) ? raw : String(raw || '').split(/[,#、\n]/);
    const out = [];
    const seen = new Set();
    for (const item of source) {
      const clean = String(item || '').replace(/[\r\n\x00-\x1f]/g, ' ').trim().replace(/^#+/, '').trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean.slice(0, 60));
      if (out.length >= 30) break;
    }
    return out;
  }

  function sanitizeNameSegment(value, fallback = 'Webクリップ') {
    const clean = String(value || '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[._]+/, '')
      .replace(/\.+$/, '')
      .slice(0, 80)
      .trim();
    if (!clean || clean === '.' || clean === '..') return fallback;
    return clean;
  }

  function titleFromUrl(url) {
    try {
      const parsed = new URL(url);
      const last = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '').trim();
      return cleanTitle(last || parsed.hostname || 'Webクリップ');
    } catch {
      return 'Webクリップ';
    }
  }

  function mergeQueryTextIntoDraft(params) {
    if (!activeDraft || typeof activeDraft !== 'object') return;
    const sharedText = sanitizeBodyText(params.get('clip_text') || '', 100_000).trim();
    if (!sharedText || activeDraft.markdown) return;
    const stripped = sharedText.replace(/https?:\/\/[^\s<>"']+/gi, '').trim();
    if (stripped) {
      activeDraft.markdown = sharedText;
      if (!activeDraft.format) activeDraft.format = 'article';
    }
  }

  function applyImportedPayload(raw) {
    if (!raw || typeof raw !== 'object') return false;
    const url = optionalHttpUrl(raw.url || raw.page_url || '') || (
      (() => { try { return normalizeUrl(raw.url || raw.page_url || ''); } catch { return ''; } })()
    );
    const title = cleanTitle(raw.title || raw.page_title || '');
    const selection = sanitizeBodyText(raw.selection || '', 200_000).trim();
    const articleMarkdown = sanitizeBodyText(raw.articleMarkdown || raw.content_markdown || raw.markdown || '', MAX_BODY_CHARS).trim();
    const excerpt = sanitizeBodyText(raw.excerpt || '', 2_000).trim();
    const rawFormat = String(raw.format || raw.mode || '').trim();
    const format = ['article', 'selection', 'bookmark'].includes(rawFormat)
      ? rawFormat
      : (selection ? 'selection' : 'article');
    const images = [];
    const seenImages = new Set();
    for (const candidate of [raw.imageUrl, ...(Array.isArray(raw.images) ? raw.images : [])]) {
      const validHttps = optionalHttpUrl(candidate, true);
      if (validHttps && !seenImages.has(validHttps)) {
        seenImages.add(validHttps);
        images.push(validHttps);
        if (images.length >= 20) break;
      }
    }
    const primaryImage = optionalHttpUrl(raw.imageUrl || '') || images[0] || '';
    if (!url && !title && !selection && !articleMarkdown && !excerpt) return false;
    activeDraft = {
      ...(activeDraft && typeof activeDraft === 'object' ? activeDraft : {}),
      url: url || activeDraft?.url || '',
      title: title || activeDraft?.title || '',
      format,
      selection,
      articleMarkdown,
      excerpt,
      markdown: format === 'selection' && selection ? selection : (articleMarkdown || selection || excerpt || activeDraft?.markdown || ''),
      imageUrl: primaryImage || activeDraft?.imageUrl || '',
      images: images.length ? images : (Array.isArray(activeDraft?.images) ? activeDraft.images : []),
      clipId: global.crypto.randomUUID(),
      savedEntryPath: '',
      savedSheetPath: '',
      savedSheetLabel: '',
      savedTitle: '',
      sent: false,
    };
    return true;
  }

  function consumeHashPayload() {
    const rawHash = String(location.hash || '').replace(/^#/, '');
    if (!rawHash) return false;
    const hashParams = new URLSearchParams(rawHash);
    const encoded = hashParams.get('clip_data');
    if (!encoded || encoded.length > 512_000) return false;
    try {
      return applyImportedPayload(JSON.parse(encoded));
    } catch {
      return false;
    }
  }

  function setupOpenerHandshake(params, sheetUi) {
    const token = String(params.get('clip_opener') || '').trim();
    if (!/^[a-zA-Z0-9_-]{12,80}$/.test(token) || !global.opener) return;
    let settled = false;
    const onMessage = event => {
      if (settled || event.source !== global.opener) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.type !== 'meldex-webclip-payload' || data.token !== token) return;
      settled = true;
      global.removeEventListener('message', onMessage);
      if (applyImportedPayload(data.payload)) {
        syncInputsFromDraft(sheetUi);
        persist();
        status('ページ全文と画像情報を取り込みました。保存先シートを確認して「シートに保存」を押してください');
      }
    };
    global.addEventListener('message', onMessage);
    setTimeout(() => {
      if (!settled) {
        settled = true;
        global.removeEventListener('message', onMessage);
      }
    }, 15_000);
    try {
      global.opener.postMessage({ type: 'meldex-webclip-ready', token }, '*');
    } catch {
      settled = true;
      global.removeEventListener('message', onMessage);
    }
  }

  // Self-contained DOM extractor shared by Bookmarklet and iOS/iPadOS Safari Shortcut.
  // Must not reference outer closure bindings because .toString() embeds it into external scripts.
  function extractDocumentClip(doc, rawBaseUrl, rawSelection) {
    function clean(val, max) {
      return String(val == null ? '' : val)
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .slice(0, max || 200000);
    }
    function squish(val) {
      return clean(val, 200000).replace(/\s+/g, ' ').trim();
    }
    function absHttp(raw, base, httpsOnly) {
      const text = squish(raw);
      if (!text || text.length > 8192) return '';
      try {
        const u = new URL(text, base || undefined);
        if (u.username || u.password) return '';
        if (httpsOnly ? u.protocol !== 'https:' : (u.protocol !== 'http:' && u.protocol !== 'https:')) return '';
        const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (/^(?:localhost|.*\.localhost|.*\.local|.*\.internal|(?:0|127)\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1$|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(h)) return '';
        return u.href;
      } catch (_e) {
        return '';
      }
    }
    function escMd(val) {
      return clean(val, 1000).replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
    }
    const baseUrl = absHttp(rawBaseUrl || (doc && doc.location ? doc.location.href : ''), '', false);
    const selected = clean(rawSelection || '', 200000).replace(/\r\n?/g, '\n').trim();
    const metaContent = selector => {
      const node = doc && doc.querySelector ? doc.querySelector(selector) : null;
      return node ? squish(node.getAttribute('content') || '') : '';
    };
    const h1Text = doc && doc.querySelector ? squish((doc.querySelector('article h1, main h1, h1') || {}).textContent || '') : '';
    const pageTitle = (squish(doc && doc.title ? doc.title : '') || metaContent('meta[property="og:title"]') || metaContent('meta[name="twitter:title"]') || h1Text || 'Webクリップ').slice(0, 300);
    const metaExcerpt = (metaContent('meta[property="og:description"]') || metaContent('meta[name="description"]') || metaContent('meta[name="twitter:description"]')).slice(0, 1000);
    const images = [];
    const seenImg = new Set();
    function pushImg(candidate) {
      const url = absHttp(candidate, baseUrl, true);
      if (url && !seenImg.has(url) && images.length < 20) {
        seenImg.add(url);
        images.push(url);
      }
      return url;
    }
    const ogImg = pushImg(metaContent('meta[property="og:image"]') || metaContent('meta[name="twitter:image"]'));
    const sourceRoot = (doc && doc.querySelector && (
      doc.querySelector('article, [role="main"], main, .article-body, .post-content, .entry-content, .note-common-styles__textnote-body, #main')
      || doc.body
    )) || null;
    let articleMarkdown = '';
    if (sourceRoot && sourceRoot.cloneNode) {
      const clone = sourceRoot.cloneNode(true);
      const noise = clone.querySelectorAll('script, style, noscript, iframe, canvas, svg, form, button, input, textarea, select, template, nav, header, footer, aside, dialog, [role="navigation"], [role="banner"], [role="complementary"], [aria-hidden="true"], [hidden]');
      for (let i = 0; i < noise.length; i += 1) noise[i].remove();
      function walk(node) {
        if (!node) return '';
        if (node.nodeType === 3) return squish(node.nodeValue) ? squish(node.nodeValue) + ' ' : '';
        if (node.nodeType !== 1) return '';
        const tag = String(node.tagName || '').toLowerCase();
        if (tag === 'br') return '\n';
        if (/^h[1-6]$/.test(tag)) {
          const heading = squish(node.textContent);
          return heading ? '\n\n' + '#'.repeat(Number(tag.slice(1))) + ' ' + heading + '\n\n' : '';
        }
        if (tag === 'pre') {
          const code = clean(node.textContent || '', 100000).trim();
          return code ? '\n\n```\n' + code + '\n```\n\n' : '';
        }
        if (tag === 'code') {
          const inline = squish(node.textContent);
          return inline ? '`' + inline + '`' : '';
        }
        if (tag === 'img') {
          const w = Number(node.getAttribute('width') || 0);
          const h = Number(node.getAttribute('height') || 0);
          if ((w > 0 && w <= 2) || (h > 0 && h <= 2)) return '';
          const rawSrc = node.getAttribute('src') || node.getAttribute('data-src') || '';
          const httpsSrc = pushImg(rawSrc);
          const anySrc = httpsSrc || absHttp(rawSrc, baseUrl, false);
          return anySrc ? '\n\n![' + escMd(node.getAttribute('alt') || '画像') + '](' + anySrc + ')\n\n' : '';
        }
        if (tag === 'table') {
          const trs = Array.from(node.querySelectorAll('tr')).map(tr =>
            Array.from(tr.children || []).map(cell => squish(cell.textContent).replace(/\|/g, '\\|'))
          ).filter(row => row.length > 0);
          if (!trs.length) return '';
          const cols = Math.max.apply(null, trs.map(r => r.length));
          const padded = trs.map(r => r.concat(Array(Math.max(0, cols - r.length)).fill('')));
          const lines = ['| ' + padded[0].join(' | ') + ' |', '| ' + Array(cols).fill('---').join(' | ') + ' |'];
          for (let r = 1; r < padded.length; r += 1) lines.push('| ' + padded[r].join(' | ') + ' |');
          return '\n\n' + lines.join('\n') + '\n\n';
        }
        let inner = '';
        const children = node.childNodes || [];
        for (let c = 0; c < children.length; c += 1) inner += walk(children[c]);
        if (tag === 'p') return inner.trim() ? '\n\n' + inner.trim() + '\n\n' : '';
        if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : '';
        if (tag === 'em' || tag === 'i') return inner.trim() ? '*' + inner.trim() + '*' : '';
        if (tag === 'blockquote') {
          return inner.trim() ? '\n\n' + inner.trim().split('\n').map(l => '> ' + l).join('\n') + '\n\n' : '';
        }
        if (tag === 'a') {
          const label = inner.trim() || squish(node.textContent);
          const href = absHttp(node.getAttribute('href') || '', baseUrl, false);
          return href && label ? '[' + label + '](' + href + ')' : label;
        }
        if (tag === 'ul' || tag === 'ol') {
          const ordered = tag === 'ol';
          const items = Array.from(node.children || []).filter(ch => String(ch.tagName || '').toLowerCase() === 'li');
          return '\n' + items.map((li, idx) => {
            let liText = '';
            for (let k = 0; k < li.childNodes.length; k += 1) liText += walk(li.childNodes[k]);
            const body = liText.trim().replace(/\n{3,}/g, '\n\n').replace(/\n/g, '\n  ');
            return (ordered ? (idx + 1) + '. ' : '- ') + body + '\n';
          }).join('') + '\n';
        }
        if (['article', 'section', 'main', 'div', 'figure', 'figcaption'].includes(tag)) return '\n' + inner + '\n';
        return inner;
      }
      articleMarkdown = walk(clone)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 200000);
    }
    return {
      v: 1,
      url: baseUrl,
      title: pageTitle,
      mode: selected ? 'selection' : 'article',
      selection: selected,
      excerpt: metaExcerpt,
      articleMarkdown: articleMarkdown,
      markdown: selected || articleMarkdown || metaExcerpt,
      imageUrl: ogImg || images[0] || '',
      images: images,
    };
  }

  function buildBookmarkletCode(targetReceiverUrl) {
    const endpoint = String(targetReceiverUrl || receiverUrl());
    const origin = new URL(endpoint).origin;
    const extractorSource = extractDocumentClip.toString();
    const body = `(function(){`
      + `var R=${JSON.stringify(endpoint)},O=${JSON.stringify(origin)};`
      + `var extract=${extractorSource};`
      + `var full=extract(document,location.href,String(window.getSelection?window.getSelection():''));`
      + `function fit(limit){var copy=Object.assign({},full);var step=copy.markdown?copy.markdown.length:0;`
      + `while(step>400&&encodeURIComponent(JSON.stringify(copy)).length>limit){step=Math.floor(step*0.7);copy.markdown=(full.markdown||'').slice(0,step);copy.articleMarkdown=(full.articleMarkdown||'').slice(0,step);}return encodeURIComponent(JSON.stringify(copy));}`
      + `var hashData=fit(44000);`
      + `var tok=(window.crypto&&crypto.randomUUID?crypto.randomUUID():String(Math.random()).slice(2)+Date.now());`
      + `var sep=R.indexOf('?')>=0?'&':'?';`
      + `var w=window.open(R+sep+'clip_opener='+encodeURIComponent(tok)+'#clip_data='+hashData,'_blank');`
      + `if(!w){location.href=R+'#clip_data='+hashData;return;}`
      + `function onMsg(ev){if(ev.source!==w||!ev.data||ev.data.type!=='meldex-webclip-ready'||ev.data.token!==tok)return;`
      + `window.removeEventListener('message',onMsg);try{w.postMessage({type:'meldex-webclip-payload',token:tok,payload:full},O);}catch(_e){}}`
      + `window.addEventListener('message',onMsg);setTimeout(function(){window.removeEventListener('message',onMsg);},15000);`
      + `})();`;
    return 'javascript:' + body;
  }

  function buildIosShortcutScript(targetReceiverUrl) {
    const endpoint = String(targetReceiverUrl || receiverUrl());
    const extractorSource = extractDocumentClip.toString();
    return `(function(){\n`
      + `  const RECEIVER = ${JSON.stringify(endpoint)};\n`
      + `  const extract = ${extractorSource};\n`
      + `  const data = extract(document, location.href, String(window.getSelection ? window.getSelection() : ''));\n`
      + `  let copy = Object.assign({}, data);\n`
      + `  let len = (copy.markdown || '').length;\n`
      + `  while (len > 400 && encodeURIComponent(JSON.stringify(copy)).length > 56000) {\n`
      + `    len = Math.floor(len * 0.75);\n`
      + `    copy.markdown = (data.markdown || '').slice(0, len);\n`
      + `    copy.articleMarkdown = (data.articleMarkdown || '').slice(0, len);\n`
      + `  }\n`
      + `  const targetUrl = RECEIVER + '#clip_data=' + encodeURIComponent(JSON.stringify(copy));\n`
      + `  if (typeof completion === 'function') completion(targetUrl);\n`
      + `  else location.href = targetUrl;\n`
      + `})();`;
  }

  function parseFrontmatterDoc(rawText) {
    const source = textOf(rawText);
    const lite = global.MeldexCloudFrontmatterLite;
    if (lite?.yamlLite) {
      const match = source.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (!match) return { frontmatter: {}, body: source, lossy: false };
      const fm = lite.yamlLite(match[1]);
      return { frontmatter: fm || {}, body: source.slice(match[0].length), lossy: Boolean(lite.isLossy?.(fm)) };
    }
    const match = source.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) return { frontmatter: {}, body: source, lossy: false };
    const fm = {};
    for (const line of match[1].split(/\r?\n/)) {
      const m = line.match(/^([^:#][^:]*):\s*(.*)$/);
      if (!m) continue;
      const key = m[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      const rawVal = m[2].trim();
      try { fm[key] = rawVal ? JSON.parse(rawVal) : ''; }
      catch { fm[key] = rawVal === 'true' ? true : rawVal === 'false' ? false : rawVal.replace(/^['"]|['"]$/g, ''); }
    }
    return { frontmatter: fm, body: source.slice(match[0].length), lossy: false };
  }

  function serializeFrontmatterDoc(frontmatter, body) {
    const lite = global.MeldexCloudFrontmatterLite;
    if (lite?.frontmatterText) return lite.frontmatterText(frontmatter, body);
    const lines = ['---'];
    for (const [key, value] of Object.entries(frontmatter || {})) {
      if (!key || key.startsWith('_')) continue;
      lines.push(key + ': ' + JSON.stringify(value == null ? '' : value));
    }
    lines.push('---', '');
    return lines.join('\n') + String(body || '');
  }

  function buildWebClipPropertyTypes(existingTypes) {
    const merged = existingTypes && typeof existingTypes === 'object' && !Array.isArray(existingTypes)
      ? JSON.parse(JSON.stringify(existingTypes))
      : {};
    const kindLabels = [...new Set(Object.values(WEBCLIP_KIND_LABELS))];
    const defaults = {
      '種別': { type: 'select', options: kindLabels },
      'タグ': { type: 'multi-select', options: [] },
      'URL': { type: 'url' },
      'タイトル': { type: 'text' },
      '追加日時': { type: 'date', withTime: true },
      '保存形式': { type: 'select', options: Object.keys(WEBCLIP_KIND_LABELS) },
      '画像URL': { type: 'url' },
      '画像幅': { type: 'number' },
      '画像高さ': { type: 'number' },
      '画像': {
        type: 'image',
        options: {
          max_count: null,
          accept: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'mp4', 'webm', 'mov'],
          thumbnail_size: 256,
        },
      },
      'HTML': { type: 'text' },
    };
    for (const [key, spec] of Object.entries(defaults)) {
      const current = merged[key];
      if (key === '画像' && current && typeof current === 'object') {
        merged[key] = { ...current, type: 'image', options: { ...spec.options, ...(current.options || {}) } };
      } else if (!current || typeof current !== 'object') {
        merged[key] = { ...spec };
      } else if (!current.type) {
        merged[key] = { ...spec, ...current };
      } else {
        merged[key] = { ...current };
      }
      merged[key].source = 'import';
    }
    return merged;
  }

  function buildWebClipViewConfig(currentConfig) {
    const config = currentConfig && typeof currentConfig === 'object' && !Array.isArray(currentConfig)
      ? JSON.parse(JSON.stringify(currentConfig))
      : {};
    const existing = Array.isArray(config.savedViews) ? config.savedViews.filter(v => v && typeof v === 'object') : [];
    const selectedIndex = Number.isInteger(config.currentViewIdx) && config.currentViewIdx >= 0 && config.currentViewIdx < existing.length
      ? config.currentViewIdx : 0;
    const selectedRef = existing.length ? existing[selectedIndex] : null;
    const common = {
      sortConfig: { key: '追加日時', dir: 'desc' },
      thumbnailSize: 'large',
      systemManaged: true,
    };
    const managed = [
      {
        ...common,
        id: 'meldex-feature-list',
        name: '一覧',
        viewMode: 'gallery',
        colOrder: [...WEBCLIP_COL_ORDER],
        typeSpecific: { gallery: { cardProps: ['画像', '追加日時'], cardImageThumbCount: 1, thumbnailSizePx: 256, showEntryName: false, showBodyExcerpt: true } },
      },
      {
        ...common,
        id: 'meldex-feature-group',
        name: 'タグ',
        viewMode: 'kanban',
        colOrder: [...WEBCLIP_COL_ORDER],
        typeSpecific: { kanban: { groupBy: 'タグ', cardProps: ['画像', '追加日時'], cardImageThumbCount: 1, thumbnailSizePx: 256, showEntryName: false, showBodyExcerpt: true } },
      },
      {
        ...common,
        id: 'meldex-feature-all',
        name: 'すべて',
        viewMode: 'pivot',
        colOrder: [...WEBCLIP_COL_ORDER],
      },
    ];
    const views = [...existing];
    let prevManagedIndex = -1;
    for (const def of managed) {
      let idx = views.findIndex(v => String(v?.id || '') === def.id);
      if (idx < 0) {
        idx = prevManagedIndex + 1;
        views.splice(idx, 0, def);
      }
      prevManagedIndex = idx;
    }
    config.savedViews = views;
    config.meldexFeatureViewsVersion = Math.max(Number(config.meldexFeatureViewsVersion) || 0, 1);
    if (selectedRef) {
      config.currentViewIdx = views.indexOf(selectedRef);
    } else {
      if (config.currentViewIdx == null) config.currentViewIdx = 0;
      if (!config.activeView) config.activeView = 'gallery';
    }
    return config;
  }

  async function ensureWebClipSheetNote(cloud, sheetFolder, options = {}) {
    const normalizedFolder = String(sheetFolder || '').replace(/\/+$/, '');
    const sheetName = normalizedFolder.split('/').pop();
    if (!sheetName) throw new Error('保存先シートのパスが不正です');
    const notePath = normalizedFolder + '/' + sheetName + '.md';
    let existingRead = null;
    try {
      existingRead = await cloud.readText(notePath);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (existingRead) {
      const parsed = parseFrontmatterDoc(existingRead);
      if (parsed.frontmatter?.type !== 'settings-db') {
        throw new Error(options.requireExistingSheet
          ? '指定した保存先はシートではありません'
          : '保存先内の「' + sheetName + '」は通常フォルダです。別のシートを指定してください');
      }
      if (parsed.lossy) {
        return { sheetFolder: normalizedFolder, sheetName, notePath };
      }
      const before = JSON.stringify(parsed.frontmatter);
      const clean = {};
      for (const [k, v] of Object.entries(parsed.frontmatter)) {
        if (!String(k).startsWith('_')) clean[k] = v;
      }
      clean.type = 'settings-db';
      if (!clean.schema_version) clean.schema_version = 1;
      const existingTypes = clean.property_types && typeof clean.property_types === 'object' && !Array.isArray(clean.property_types)
        ? clean.property_types : {};
      const generatedTypes = buildWebClipPropertyTypes(existingTypes);
      clean.property_types = clean.webclip_sheet ? generatedTypes : { ...generatedTypes, ...existingTypes };
      if (clean.webclip_sheet) clean.view_config = buildWebClipViewConfig(clean.view_config);
      if (JSON.stringify(clean) !== before && existingRead?.etag) {
        const body = parsed.body || ('# ' + sheetName + '\n\n');
        await cloud.writeText(notePath, serializeFrontmatterDoc(clean, body), { if_match_etag: existingRead.etag });
      }
      return { sheetFolder: normalizedFolder, sheetName, notePath };
    }
    if (options.requireExistingSheet) throw new Error('指定した保存先のシートが見つかりません');
    const freshFm = {
      type: 'settings-db',
      schema_version: 1,
      storage: 'sqlite',
      cloud_storage: 'sheet-store-v1',
      webclip_sheet: true,
      property_types: buildWebClipPropertyTypes({}),
      view_config: buildWebClipViewConfig(null),
    };
    try {
      await cloud.writeText(notePath, serializeFrontmatterDoc(freshFm, '# ' + sheetName + '\n\n'), { create_only: true });
    } catch (error) {
      if (Number(error?.status || error?.status_code) !== 409) throw error;
      const raceRead = await cloud.readText(notePath);
      if (parseFrontmatterDoc(raceRead).frontmatter?.type !== 'settings-db') {
        throw new Error('保存先内の「' + sheetName + '」は通常フォルダです。別のシートを指定してください');
      }
    }
    return { sheetFolder: normalizedFolder, sheetName, notePath };
  }

  function assertInsideSelectedRoot(targetPath, rootPath) {
    const cleanRoot = String(rootPath || '').replace(/\/+$/, '');
    const cleanTarget = String(targetPath || '').replace(/\/+$/, '');
    if (!cleanRoot || !cleanTarget || (cleanTarget !== cleanRoot && !cleanTarget.startsWith(cleanRoot + '/'))) {
      throw new Error('選択中のDropboxフォルダ内の保存先を指定してください');
    }
    const rel = cleanTarget === cleanRoot ? '' : cleanTarget.slice(cleanRoot.length + 1);
    if (rel && rel.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.') || part.startsWith('_'))) {
      throw new Error('このフォルダは保存先に指定できません');
    }
    return cleanTarget;
  }

  async function ensureNestedFolderPath(cloud, rootPath, relativeParts) {
    let current = rootPath;
    for (const part of relativeParts) {
      current = await ensureFolder(cloud, current, part);
    }
    return current;
  }

  async function resolveTargetSheet(cloud, rootPath, draft) {
    const destMode = String(draft.destMode || 'default');
    if (destMode === 'sheet' && draft.sheetPath) {
      const target = assertInsideSelectedRoot(draft.sheetPath, rootPath);
      if (target === rootPath) throw new Error('保存先のシートを選択してください');
      return ensureWebClipSheetNote(cloud, target, { requireExistingSheet: true });
    }
    if (destMode === 'new') {
      const rawNewName = String(draft.newSheetName || '').trim();
      if (!rawNewName) throw new Error('新規作成するシート名を入力してください');
      if (/[\\/:*?"<>|\x00-\x1f]/.test(rawNewName) || /^[._]/.test(rawNewName)) {
        throw new Error('シート名に使用できない文字が含まれています');
      }
      const safeSheetName = sanitizeNameSegment(rawNewName, '');
      if (!safeSheetName) throw new Error('有効なシート名を入力してください');
      const baseParent = draft.pickedFolderPath && (draft.pickedFolderPath === rootPath || draft.pickedFolderPath.startsWith(rootPath + '/'))
        ? assertInsideSelectedRoot(draft.pickedFolderPath, rootPath)
        : await ensureFolder(cloud, rootPath, 'Web Clipper');
      const folder = await ensureFolder(cloud, baseParent, safeSheetName);
      return ensureWebClipSheetNote(cloud, folder, { requireExistingSheet: false });
    }
    if (destMode === 'picked' && draft.pickedFolderPath) {
      const picked = assertInsideSelectedRoot(draft.pickedFolderPath, rootPath);
      if (picked !== rootPath) {
        const pickedName = picked.split('/').pop();
        try {
          const maybeNote = await cloud.readText(picked + '/' + pickedName + '.md');
          if (parseFrontmatterDoc(maybeNote).frontmatter?.type === 'settings-db') {
            return ensureWebClipSheetNote(cloud, picked, { requireExistingSheet: true });
          }
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      const childSheet = await ensureFolder(cloud, picked, 'Webクリップ');
      return ensureWebClipSheetNote(cloud, childSheet, { requireExistingSheet: false });
    }
    const defaultFolder = await ensureNestedFolderPath(cloud, rootPath, ['Web Clipper', 'Webクリップ']);
    return ensureWebClipSheetNote(cloud, defaultFolder, { requireExistingSheet: false });
  }

  function propCandidate(value, createdIso) {
    return { value: String(value == null ? '' : value), status: '採用', note: '', created: createdIso };
  }

  async function shortClipDigest(clipId) {
    const bytes = new TextEncoder().encode(String(clipId));
    const digest = await global.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest).slice(0, 4), b => b.toString(16).padStart(2, '0')).join('');
  }

  async function collectUsedTitles(cloud, sheetFolder, baseTitle) {
    const used = new Map();
    if (typeof global.apiFetch === 'function') {
      try {
        const pivot = await global.apiFetch('/pivot?path=' + encodeURIComponent(sheetFolder));
        for (const [title, row] of Object.entries(pivot?.entities || {})) {
          if (title) used.set(title.toLowerCase(), String(row?._entry_path || ''));
        }
        return used;
      } catch {
        // Fall back to directory listing when full Cloud data-access is not mounted.
      }
    }
    try {
      const children = await cloud.browse(sheetFolder, { detail: false });
      const sheetNoteName = (sheetFolder.split('/').pop() + '.md').toLowerCase();
      const safePrefix = sanitizeNameSegment(baseTitle, 'clip').toLowerCase();
      for (const item of children || []) {
        const name = String(item?.name || item?.path?.split('/').pop() || '');
        if (!/\.md$/i.test(name) || name.toLowerCase() === sheetNoteName || /^[._]/.test(name)) continue;
        const fullPath = sheetFolder + '/' + name;
        const stem = name.replace(/\.md$/i, '');
        const stripped = stem.replace(/_[0-9a-f]{8}$/i, '');
        used.set(stem.toLowerCase(), fullPath);
        if (stripped.toLowerCase().startsWith(safePrefix)) {
          try {
            const parsed = parseFrontmatterDoc(await cloud.readText(fullPath));
            const title = String(parsed.frontmatter?.display_title || parsed.frontmatter?.title || stripped).trim();
            if (title) used.set(title.toLowerCase(), fullPath);
          } catch {
            used.set(stripped.toLowerCase(), fullPath);
          }
        }
      }
    } catch {
      // Ignore optional listing failures before the actual write check.
    }
    return used;
  }

  function pickUniqueDisplayTitle(baseTitle, entryPath, usedTitles) {
    if (!usedTitles.has(baseTitle.toLowerCase()) || usedTitles.get(baseTitle.toLowerCase()) === entryPath) {
      return baseTitle;
    }
    for (let index = 2; index < 1000; index += 1) {
      const candidate = baseTitle + '_' + index;
      const existingPath = usedTitles.get(candidate.toLowerCase());
      if (!existingPath || existingPath === entryPath) return candidate;
    }
    return baseTitle + '_' + Date.now();
  }

  function buildClipMarkdownBody(format, title, url, bodyText, note, excerpt, tags, primaryHttpsImage) {
    if (format === 'bookmark') {
      const lines = ['# ' + title, ''];
      if (url) lines.push('- URL: ' + url);
      if (tags.length) lines.push('- タグ: ' + tags.map(tag => '#' + tag).join(', '));
      if (excerpt || bodyText) lines.push('', '## 概要', (excerpt || bodyText).slice(0, 2000));
      if (note) lines.push('', '## メモ', note);
      return lines.join('\n');
    }
    const headerLines = [];
    if (url) headerLines.push('出典: ' + url);
    if (tags.length) headerLines.push('タグ: ' + tags.map(tag => '#' + tag).join(', '));
    if (note) {
      headerLines.push('メモ:');
      headerLines.push(note);
    }
    const header = headerLines.length ? headerLines.join('\n') + '\n\n---\n\n' : '';
    let content = bodyText || ('# ' + title);
    if (primaryHttpsImage && !content.includes(primaryHttpsImage)) {
      const safeAlt = title.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
      content = '![' + safeAlt + '](' + primaryHttpsImage + ')\n\n' + content;
    }
    return header + content;
  }

  function filenameFromImageUrl(url, index) {
    try {
      const raw = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
      const safe = sanitizeNameSegment(raw, '');
      if (safe && /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(safe)) return safe;
    } catch { /* ignore */ }
    return 'image_' + (index + 1) + '.jpg';
  }

  function readRecentSheets() {
    try {
      const parsed = JSON.parse(localStorage.getItem(RECENT_SHEETS_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter(row => row && typeof row.path === 'string') : [];
    } catch {
      return [];
    }
  }

  function rememberRecentSheet(rootPath, sheetFolder, label) {
    try {
      const current = readRecentSheets().filter(row => row.path !== sheetFolder);
      current.unshift({ rootPath, path: sheetFolder, label });
      localStorage.setItem(RECENT_SHEETS_KEY, JSON.stringify(current.slice(0, 12)));
    } catch { /* ignore storage quota */ }
  }

  function relativeSheetLabel(rootPath, sheetFolder) {
    const cleanRoot = String(rootPath || '').replace(/\/+$/, '');
    const cleanSheet = String(sheetFolder || '').replace(/\/+$/, '');
    return cleanSheet.startsWith(cleanRoot + '/') ? cleanSheet.slice(cleanRoot.length + 1) : cleanSheet;
  }

  async function saveToCloudSheet(cloud, draft, rootId) {
    await cloud.ensureReady({ requireConnection: true });
    const root = (cloud.getRoots?.() || []).find(item => item.id === rootId);
    if (!root?.path) throw new Error('保存先のDropboxフォルダを選択してください');
    const rootPath = root.path.replace(/\/+$/, '');
    const format = ['article', 'selection', 'bookmark'].includes(draft.format) ? draft.format : 'article';
    const rawUrl = String(draft.url || '').trim();
    const url = rawUrl ? normalizeUrl(rawUrl) : '';
    const bodyText = sanitizeBodyText(draft.markdown || '', MAX_BODY_CHARS).trim();
    const note = sanitizeBodyText(draft.note || '', 5_000).trim();
    const excerpt = sanitizeBodyText(draft.excerpt || '', 2_000).trim();
    if (format === 'bookmark' && !url) throw new Error('ブックマーク保存にはページのURLを入力してください');
    if (format !== 'bookmark' && !bodyText && !url) throw new Error('本文またはページのURLを入力してください');

    const rawFirstLine = (bodyText.split('\n').find(line => line.trim()) || '').replace(/^#+\s*/, '');
    const baseTitle = cleanTitle(draft.title || rawFirstLine || (url ? titleFromUrl(url) : '') || (format === 'bookmark' ? 'ブックマーク' : 'Webクリップ')) || 'Webクリップ';
    const tags = normalizeTags(draft.tags);
    const clipId = /^[a-zA-Z0-9-]{8,80}$/.test(draft.clipId || '') ? draft.clipId : global.crypto.randomUUID();
    draft.clipId = clipId;
    draft.root = rootPath;
    draft.url = url;
    if (draft === activeDraft) persist();

    const target = await resolveTargetSheet(cloud, rootPath, draft);
    const shortId = await shortClipDigest(clipId);
    const fileStem = sanitizeNameSegment(baseTitle, 'clip') + '_' + shortId;
    const entryPath = target.sheetFolder + '/' + fileStem + '.md';
    const usedTitles = await collectUsedTitles(cloud, target.sheetFolder, baseTitle);
    const displayTitle = pickUniqueDisplayTitle(baseTitle, entryPath, usedTitles);
    const clippedAt = draft.clippedAt || new Date().toISOString();
    draft.clippedAt = clippedAt;

    const rawPrimaryImg = String(draft.imageUrl || '').trim();
    if (rawPrimaryImg && !optionalHttpUrl(rawPrimaryImg, false)) {
      throw new Error('サムネイル画像URLはHTTPまたはHTTPSで指定してください');
    }
    const primaryImageUrl = optionalHttpUrl(rawPrimaryImg, false)
      || (Array.isArray(draft.images) ? draft.images.map(u => optionalHttpUrl(u, true)).find(Boolean) || '' : '');
    const httpsImages = [];
    const seenHttps = new Set();
    for (const candidate of [rawPrimaryImg, ...(Array.isArray(draft.images) ? draft.images : [])]) {
      const validHttps = optionalHttpUrl(candidate, true);
      if (validHttps && !seenHttps.has(validHttps)) {
        seenHttps.add(validHttps);
        httpsImages.push(validHttps);
        if (httpsImages.length >= 20) break;
      }
    }
    const imageItems = httpsImages.map((imgUrl, idx) => ({
      id: 'webclip_ext_' + shortId + '_' + (idx + 1),
      kind: 'image',
      url: imgUrl,
      thumb_url: imgUrl,
      source_url: imgUrl,
      filename: filenameFromImageUrl(imgUrl, idx),
    }));

    const properties = {
      '種別': [propCandidate(WEBCLIP_KIND_LABELS[format] || 'Webクリップ', clippedAt)],
      'タグ': [propCandidate(tags.join(', '), clippedAt)],
      'URL': [propCandidate(url, clippedAt)],
      'タイトル': [propCandidate(displayTitle, clippedAt)],
      '追加日時': [propCandidate(clippedAt, clippedAt)],
      '保存形式': [propCandidate(format, clippedAt)],
      '画像URL': [propCandidate(primaryImageUrl, clippedAt)],
      '画像幅': [propCandidate('', clippedAt)],
      '画像高さ': [propCandidate('', clippedAt)],
      '画像': [propCandidate(imageItems.length ? JSON.stringify(imageItems) : '', clippedAt)],
      'HTML': [propCandidate('', clippedAt)],
    };
    const frontmatter = {
      type: 'settings-entry',
      id: 'ent_' + shortId + clipId.replace(/[^a-f0-9]/gi, '').slice(0, 4),
      category: target.sheetName,
      title: displayTitle,
      display_title: displayTitle,
      clip_mode: format,
      source_url: url,
      clipped_at: clippedAt,
      created: clippedAt,
      modified: clippedAt,
      tags,
      properties,
      relations: [],
      webclip_cloud_id: clipId,
      ...(excerpt ? { excerpt: excerpt.slice(0, 500) } : {}),
    };
    const markdownBody = buildClipMarkdownBody(format, displayTitle, url, bodyText, note, excerpt, tags, httpsImages[0] || '');
    const documentText = serializeFrontmatterDoc(frontmatter, markdownBody);

    try {
      await cloud.writeText(entryPath, documentText, { create_only: true });
    } catch (error) {
      if (Number(error?.status || error?.status_code) !== 409) throw error;
      const previous = textOf(await cloud.readText(entryPath));
      if (parseFrontmatterDoc(previous).frontmatter?.webclip_cloud_id !== clipId) throw error;
    }

    if (typeof global.apiFetch === 'function') {
      await global.apiFetch('/pivot?path=' + encodeURIComponent(target.sheetFolder)).catch(() => null);
    }
    if (tags.length && typeof global.MeldexGlobalTags?.upsertTags === 'function') {
      await Promise.resolve(global.MeldexGlobalTags.upsertTags(tags)).catch(() => null);
    }

    const sheetLabel = relativeSheetLabel(rootPath, target.sheetFolder);
    rememberRecentSheet(rootPath, target.sheetFolder, sheetLabel);
    if (draft.destMode === 'new') {
      draft.destMode = 'sheet';
      draft.sheetPath = target.sheetFolder;
      draft.newSheetName = '';
    }
    draft.savedEntryPath = entryPath;
    draft.savedSheetPath = target.sheetFolder;
    draft.savedSheetLabel = sheetLabel;
    draft.savedTitle = displayTitle;
    return { ok: true, path: entryPath, sheetPath: target.sheetFolder, sheetLabel, title: displayTitle, tags };
  }

  function resetCompletedFlagsOnEdit() {
    if (!activeDraft || typeof activeDraft !== 'object') return;
    if (activeDraft.savedEntryPath || activeDraft.sent) {
      activeDraft.clipId = global.crypto.randomUUID();
      activeDraft.clippedAt = '';
      activeDraft.savedEntryPath = '';
      activeDraft.savedSheetPath = '';
      activeDraft.savedSheetLabel = '';
      activeDraft.savedTitle = '';
      activeDraft.sent = false;
      activeDraft.path = '';
    }
    sheetSaveFailed = false;
  }

  async function discoverSheetsInRoot(cloud, rootPath) {
    const cleanRoot = String(rootPath || '').replace(/\/+$/, '');
    const results = [];
    const seen = new Set();
    const pushSheet = (path, label) => {
      const clean = String(path || '').replace(/\/+$/, '');
      if (!clean || seen.has(clean)) return;
      if (clean !== cleanRoot && !clean.startsWith(cleanRoot + '/')) return;
      seen.add(clean);
      results.push({ path: clean, label: label || relativeSheetLabel(cleanRoot, clean) });
    };
    if (typeof global.apiFetch === 'function') {
      try {
        const payload = await global.apiFetch('/databases');
        const rows = Array.isArray(payload) ? payload : (Array.isArray(payload?.databases) ? payload.databases : []);
        for (const row of rows) {
          const path = String(row?.path || '');
          if (row?.kind && row.kind !== 'settings-db') continue;
          if (path && (path === cleanRoot || path.startsWith(cleanRoot + '/'))) {
            pushSheet(path, relativeSheetLabel(cleanRoot, path));
          }
        }
        if (results.length) return results;
      } catch { /* fall back to shallow folder inspection */ }
    }
    const inspectFolder = async folderPath => {
      const children = await cloud.browse(folderPath, { detail: false }).catch(() => []);
      for (const child of children || []) {
        const isDir = child?.type === 'folder' || child?.kind === 'directory' || child?.kind === 'folder' || child?.is_dir === true;
        const name = String(child?.name || child?.path?.split('/').pop() || '');
        if (!isDir || !name || /^[._]/.test(name)) continue;
        const sub = folderPath + '/' + name;
        try {
          const note = await cloud.readText(sub + '/' + name + '.md');
          if (parseFrontmatterDoc(note).frontmatter?.type === 'settings-db') pushSheet(sub);
        } catch { /* regular folder */ }
      }
    };
    await inspectFolder(cleanRoot);
    await inspectFolder(cleanRoot + '/Web Clipper');
    return results;
  }

  function populateSheetSelect(sheetUi) {
    if (!sheetUi) return;
    const cloud = global.MeldexStandaloneCloud;
    const root = (cloud?.getRoots?.() || []).find(item => item.id === ui.roots.value) || cloud?.getActiveRoot?.();
    const rootPath = String(root?.path || activeDraft?.root || '').replace(/\/+$/, '');
    const select = sheetUi.sheetSelect;
    select.replaceChildren();
    select.appendChild(el('option', { value: DEFAULT_SHEET_VALUE }, 'Web Clipper / Webクリップ（既定シート）'));

    const seenPaths = new Set();
    const candidates = [
      ...readRecentSheets().filter(item => !rootPath || item.rootPath === rootPath),
      ...(discoveredSheetsByRoot.get(rootPath) || []),
    ];
    if (activeDraft?.destMode === 'sheet' && activeDraft.sheetPath && (!rootPath || activeDraft.sheetPath.startsWith(rootPath + '/'))) {
      candidates.unshift({ path: activeDraft.sheetPath, label: relativeSheetLabel(rootPath, activeDraft.sheetPath) });
    }
    for (const item of candidates) {
      if (!item?.path || seenPaths.has(item.path)) continue;
      if (rootPath && item.path === rootPath + '/Web Clipper/Webクリップ') continue;
      seenPaths.add(item.path);
      select.appendChild(el('option', { value: 'sheet:' + item.path }, 'シート: ' + (item.label || relativeSheetLabel(rootPath, item.path))));
    }
    if (activeDraft?.pickedFolderPath && (!rootPath || activeDraft.pickedFolderPath === rootPath || activeDraft.pickedFolderPath.startsWith(rootPath + '/'))) {
      const rel = relativeSheetLabel(rootPath, activeDraft.pickedFolderPath) || (root?.name || 'ルート直下');
      select.appendChild(el('option', { value: PICKED_SHEET_VALUE }, '選択場所: ' + rel));
    }
    select.appendChild(el('option', { value: NEW_SHEET_VALUE }, '新規シートを作成...'));

    if (activeDraft?.destMode === 'new') select.value = NEW_SHEET_VALUE;
    else if (activeDraft?.destMode === 'picked' && activeDraft.pickedFolderPath) select.value = PICKED_SHEET_VALUE;
    else if (activeDraft?.destMode === 'sheet' && activeDraft.sheetPath && [...select.options].some(o => o.value === 'sheet:' + activeDraft.sheetPath)) {
      select.value = 'sheet:' + activeDraft.sheetPath;
    } else {
      select.value = DEFAULT_SHEET_VALUE;
    }
    sheetUi.newSheetWrap.hidden = select.value !== NEW_SHEET_VALUE;
    sheetUi.pickFolderBtn.hidden = typeof global.MeldexStandaloneWorkspaceTree?.pickFolder !== 'function';
  }

  function updateThumbPreview(sheetUi) {
    if (!sheetUi) return;
    const httpsImg = optionalHttpUrl(sheetUi.imageUrl.value, true)
      || (Array.isArray(activeDraft?.images) ? activeDraft.images.map(u => optionalHttpUrl(u, true)).find(Boolean) || '' : '');
    if (httpsImg) {
      sheetUi.imagePreview.src = httpsImg;
      sheetUi.imagePreview.hidden = false;
    } else {
      sheetUi.imagePreview.removeAttribute('src');
      sheetUi.imagePreview.hidden = true;
    }
  }

  function renderTagChipSelection(sheetUi) {
    if (!sheetUi) return;
    const current = new Set(normalizeTags(sheetUi.tags.value).map(t => t.toLowerCase()));
    for (const chip of sheetUi.tagChips.querySelectorAll('.webclip-tag-chip')) {
      const name = String(chip.dataset.tagName || '');
      chip.dataset.selected = current.has(name.toLowerCase()) ? '1' : '0';
    }
  }

  function renderTagCatalogChips(sheetUi, tagNames) {
    sheetUi.tagChips.replaceChildren();
    const unique = normalizeTags(tagNames);
    if (!unique.length) {
      sheetUi.tagChips.appendChild(el('span', { className: 'webclip-desc' }, '登録済みのタグはありません'));
      return;
    }
    for (const name of unique) {
      const chip = el('button', { type: 'button', className: 'webclip-tag-chip', 'data-tag-name': name }, '#' + name);
      chip.addEventListener('click', () => {
        resetCompletedFlagsOnEdit();
        const list = normalizeTags(sheetUi.tags.value);
        const idx = list.findIndex(item => item.toLowerCase() === name.toLowerCase());
        if (idx >= 0) list.splice(idx, 1);
        else list.push(name);
        sheetUi.tags.value = list.join(', ');
        activeDraft.tags = list;
        renderTagChipSelection(sheetUi);
        persist();
      });
      sheetUi.tagChips.appendChild(chip);
    }
    renderTagChipSelection(sheetUi);
  }

  function refreshActionVisibility(sheetUi) {
    if (!sheetUi) return;
    const connected = global.MeldexStandaloneCloud?.getStatus?.().connected === true;
    const hasRoots = (global.MeldexStandaloneCloud?.getRoots?.() || []).length > 0;
    const ready = connected && hasRoots && !busy;
    sheetUi.saveBtn.disabled = !ready;
    sheetUi.retryBtn.disabled = !ready;
    sheetUi.retryBtn.hidden = !sheetSaveFailed;
    sheetUi.reloadSheetsBtn.disabled = !ready;
    sheetUi.pickFolderBtn.disabled = !ready;
    sheetUi.loadTagsBtn.disabled = !connected || busy;
    sheetUi.openSheetBtn.hidden = !activeDraft?.savedSheetPath;
    sheetUi.backPageBtn.hidden = !optionalHttpUrl(ui?.url?.value || activeDraft?.url || '', false);
  }

  function refreshHelperSnippets(sheetUi) {
    if (!sheetUi) return;
    const target = receiverUrl();
    sheetUi.bookmarkletInput.value = buildBookmarkletCode(target);
    sheetUi.iosScriptInput.value = buildIosShortcutScript(target);
  }

  function syncInputsFromDraft(sheetUi) {
    if (!ui || !sheetUi || !activeDraft) return;
    ui.url.value = String(activeDraft.url || '');
    ui.title.value = String(activeDraft.title || '');
    sheetUi.format.value = ['article', 'selection', 'bookmark'].includes(activeDraft.format) ? activeDraft.format : 'article';
    sheetUi.body.value = String(activeDraft.markdown || '');
    sheetUi.imageUrl.value = String(activeDraft.imageUrl || '');
    sheetUi.tags.value = Array.isArray(activeDraft.tags) ? activeDraft.tags.join(', ') : String(activeDraft.tags || '');
    sheetUi.note.value = String(activeDraft.note || '');
    sheetUi.newSheetName.value = String(activeDraft.newSheetName || '');
    sheetUi.bodyLabelText.textContent = sheetUi.format.value === 'bookmark'
      ? '概要（任意）'
      : (sheetUi.format.value === 'selection' ? '選択テキスト（Markdown可）' : '記事本文（Markdown）');
    populateSheetSelect(sheetUi);
    updateThumbPreview(sheetUi);
    renderTagChipSelection(sheetUi);
    refreshActionVisibility(sheetUi);
  }

  function collectDraftFromInputs(sheetUi) {
    activeDraft.url = ui.url.value;
    activeDraft.title = ui.title.value;
    activeDraft.format = sheetUi.format.value;
    activeDraft.markdown = sheetUi.body.value;
    activeDraft.imageUrl = sheetUi.imageUrl.value.trim();
    activeDraft.tags = normalizeTags(sheetUi.tags.value);
    activeDraft.note = sheetUi.note.value;
    activeDraft.newSheetName = sheetUi.newSheetName.value.trim();
    const sel = sheetUi.sheetSelect.value;
    if (sel === NEW_SHEET_VALUE) {
      activeDraft.destMode = 'new';
    } else if (sel === PICKED_SHEET_VALUE) {
      activeDraft.destMode = 'picked';
    } else if (sel.startsWith('sheet:')) {
      activeDraft.destMode = 'sheet';
      activeDraft.sheetPath = sel.slice('sheet:'.length);
    } else {
      activeDraft.destMode = 'default';
      activeDraft.sheetPath = '';
    }
  }

  async function executeSheetSave(sheetUi) {
    if (busy) return;
    busy = true;
    sheetSaveFailed = false;
    refreshConnection();
    status('保存中...');
    try {
      collectDraftFromInputs(sheetUi);
      const saved = await saveToCloudSheet(global.MeldexStandaloneCloud, activeDraft, ui.roots.value);
      persist();
      populateSheetSelect(sheetUi);
      status('保存済み: ' + saved.sheetLabel + ' / ' + saved.title);
    } catch (error) {
      sheetSaveFailed = true;
      persist();
      status('シートに保存できませんでした。' + (error?.message || error), true);
    } finally {
      busy = false;
      refreshConnection();
    }
  }

  function mountCloudSheetUi(host) {
    const heading = host.querySelector('h1');
    if (heading) heading.textContent = 'Web Clipper（クラウド・Web受信箱）';
    const lead = host.querySelector('p');
    if (lead) {
      lead.textContent = 'スマホ・iPad・クラウド版だけでも、WebページをそのままMeldexのシートへ保存できます。PC版で動画・全画像を取得する「Web受信箱」も下から選べます。';
    }
    const rootHint = ui.roots?.closest('label')?.nextElementSibling;
    if (rootHint && rootHint.tagName === 'P') {
      rootHint.textContent = '保存先のDropboxフォルダ（ワークスペース）を選んでください。PC版のWeb受信箱を使う場合は、PC版にも登録してあるフォルダを選びます。';
    }

    const card = el('section', { className: 'webclip-card', 'aria-labelledby': 'clip-sheet-heading' });
    const cardTitle = el('h2', { id: 'clip-sheet-heading' }, 'Meldexのシートに保存（クラウド完結・PC不要）');
    const cardDesc = el('p', { className: 'webclip-desc' }, 'ブックマークレットやSafariショートカットから取り込んだ記事・選択テキスト・URLを、Dropbox上のシートへトピックとして直接保存します。');

    const formatLabel = el('label', null, '保存形式');
    const format = el('select', { id: 'clip-format', 'aria-label': '保存形式' });
    format.append(
      el('option', { value: 'article' }, '記事として保存'),
      el('option', { value: 'selection' }, '選択テキストを保存'),
      el('option', { value: 'bookmark' }, 'ブックマークを保存'),
    );
    formatLabel.appendChild(format);

    const sheetLabel = el('label', null, '保存先シート');
    const sheetSelect = el('select', { id: 'clip-sheet-select', 'aria-label': '保存先シート' });
    sheetLabel.appendChild(sheetSelect);

    const sheetActions = el('div', { className: 'webclip-actions' });
    const reloadSheetsBtn = el('button', { id: 'clip-reload-sheets', type: 'button', disabled: true }, 'シート一覧を読み込む');
    const pickFolderBtn = el('button', { id: 'clip-pick-folder', type: 'button', disabled: true, hidden: true }, 'フォルダ・シートを選ぶ');
    sheetActions.append(reloadSheetsBtn, pickFolderBtn);

    const newSheetWrap = el('label', { id: 'clip-new-sheet-wrap', hidden: true }, '新しいシート名');
    const newSheetName = el('input', { id: 'clip-new-sheet-name', type: 'text', maxlength: '80', placeholder: '例: 参考記事クリップ' });
    newSheetWrap.appendChild(newSheetName);

    const bodyLabel = el('label');
    const bodyLabelText = el('span', null, '記事本文（Markdown）');
    const body = el('textarea', { id: 'clip-body', rows: '7', placeholder: 'ブックマークレット・Safariショートカット実行時は自動で入ります。手動で貼り付け・編集もできます。' });
    bodyLabel.append(bodyLabelText, body);

    const bodyActions = el('div', { className: 'webclip-actions' });
    const pasteBodyBtn = el('button', { id: 'clip-paste-body', type: 'button' }, 'クリップボードから本文を貼り付け');
    bodyActions.appendChild(pasteBodyBtn);

    const imageUrlLabel = el('label', null, 'サムネイル画像URL（任意）');
    const imageUrl = el('input', { id: 'clip-image-url', type: 'url', inputmode: 'url', placeholder: 'https://…' });
    const imagePreview = el('img', { id: 'clip-image-preview', className: 'webclip-thumb-preview', alt: 'サムネイルのプレビュー', hidden: true });
    imagePreview.addEventListener('error', () => { imagePreview.hidden = true; });
    imageUrlLabel.append(imageUrl, imagePreview);

    const tagsLabel = el('label', null, 'タグ（カンマまたは # 区切り・任意）');
    const tags = el('input', { id: 'clip-tags', type: 'text', placeholder: '資料, 背景, #お気に入り' });
    tagsLabel.appendChild(tags);

    const tagActions = el('div', { className: 'webclip-actions' });
    const loadTagsBtn = el('button', { id: 'clip-load-tags', type: 'button', disabled: true }, '共通タグを読み込む');
    tagActions.appendChild(loadTagsBtn);
    const tagChips = el('div', { id: 'clip-tag-chips', className: 'webclip-tag-chips' });

    const noteLabel = el('label', null, 'メモ（任意）');
    const note = el('textarea', { id: 'clip-note', className: 'webclip-note-input', rows: '2', maxlength: '5000', placeholder: 'あとで見返すためのメモ' });
    noteLabel.appendChild(note);

    const saveActions = el('div', { className: 'webclip-actions' });
    const saveBtn = el('button', { id: 'clip-save-sheet', type: 'button', disabled: true }, 'シートに保存');
    const retryBtn = el('button', { id: 'clip-retry-sheet', type: 'button', hidden: true }, '再試行');
    const openSheetBtn = el('button', { id: 'clip-open-sheet', type: 'button', hidden: true }, '保存したシートを開く');
    const backPageBtn = el('button', { id: 'clip-back-page', type: 'button', hidden: true }, '元のページへ戻る');
    saveActions.append(saveBtn, retryBtn, openSheetBtn, backPageBtn);

    card.append(
      cardTitle, cardDesc, formatLabel, sheetLabel, sheetActions, newSheetWrap,
      bodyLabel, bodyActions, imageUrlLabel, tagsLabel, tagActions, tagChips, noteLabel, saveActions,
    );

    const pcHeading = el('h2', null, 'PC版のWeb受信箱へURLだけ送る（PC併用ユーザー向け）');
    host.insertBefore(card, ui.send);
    host.insertBefore(pcHeading, ui.send);
    host.insertBefore(ui.status, pcHeading);

    const safariDetails = el('details');
    safariDetails.appendChild(el('summary', null, 'iPhone・iPadでページ全文をシートに保存する（Safariショートカット・PC不要）'));
    const safariSteps = el('ol');
    safariSteps.append(
      el('li', null, '「ショートカット」アプリで新規ショートカットを作成し、名前を「Meldexシートに保存」にします。設定（ⓘ）で「共有シートに表示」をONにし、入力の種類で「SafariのWebページ」を選びます。'),
      el('li', null, 'アクション「WebページでJavaScriptを実行」を追加し、下の「Safariショートカット用スクリプトをコピー」でコピーした内容をそのまま貼り付けます。'),
      el('li', null, '次にアクション「URLを開く」を追加し、入力に「JavaScriptの結果」を指定します。Safariの共有メニューから選ぶと本文・画像付きでこの画面が開きます。初回はSafariの設定でショートカットのJavaScript実行を許可してください。'),
    );
    const iosScriptLabel = el('label', null, 'Safariショートカット用スクリプト');
    const iosScriptInput = el('textarea', { id: 'clip-ios-script', className: 'webclip-note-input', rows: '3', readOnly: true });
    iosScriptLabel.appendChild(iosScriptInput);
    const copyIosScriptBtn = el('button', { id: 'clip-copy-ios-script', type: 'button' }, 'Safariショートカット用スクリプトをコピー');
    safariDetails.append(safariSteps, iosScriptLabel, copyIosScriptBtn);

    const bmDetails = el('details');
    bmDetails.appendChild(el('summary', null, 'ブックマークレットでシートに保存する（Android・iPad・iPhone・PC共通）'));
    const bmSteps = el('ol');
    bmSteps.append(
      el('li', null, '下の「ブックマークレットをコピー」を押します。'),
      el('li', null, 'お使いのブラウザで適当なページをブックマーク登録し、ブックマーク編集画面で名前を「Meldexにクリップ」、URL欄をコピーした文字列（javascript:...）に書き換えて保存します。'),
      el('li', null, '保存したいWebページを開いた状態でブックマーク「Meldexにクリップ」を選ぶ（Android版Chromeはアドレスバーに「Meldexにクリップ」と入力して候補をタップする）と、本文・選択テキスト・画像を抽出してこの画面が開きます。'),
    );
    const bookmarkletLabel = el('label', null, 'ブックマークレットURL');
    const bookmarkletInput = el('input', { id: 'clip-bookmarklet', type: 'text', readOnly: true });
    bookmarkletLabel.appendChild(bookmarkletInput);
    const copyBookmarkletBtn = el('button', { id: 'clip-copy-bookmarklet', type: 'button' }, 'ブックマークレットをコピー');
    bmDetails.append(bmSteps, bookmarkletLabel, copyBookmarkletBtn);

    const firstLegacyDetails = host.querySelector('details');
    if (firstLegacyDetails) {
      const legacySummary = firstLegacyDetails.querySelector('summary');
      if (legacySummary) legacySummary.textContent = 'iPhoneからPC版のWeb受信箱へURLを送る（PC併用時）';
      host.insertBefore(safariDetails, firstLegacyDetails);
      host.insertBefore(bmDetails, firstLegacyDetails);
    } else {
      host.append(safariDetails, bmDetails);
    }

    const sheetUi = {
      card, format, sheetSelect, reloadSheetsBtn, pickFolderBtn, newSheetWrap, newSheetName,
      bodyLabelText, body, pasteBodyBtn, imageUrl, imagePreview, tags, loadTagsBtn, tagChips,
      note, saveBtn, retryBtn, openSheetBtn, backPageBtn, iosScriptInput, bookmarkletInput,
    };
    extraUi = sheetUi;

    format.addEventListener('change', () => {
      resetCompletedFlagsOnEdit();
      if (format.value === 'selection' && activeDraft.selection && (!body.value || body.value === activeDraft.articleMarkdown)) {
        body.value = activeDraft.selection;
      } else if (format.value === 'article' && activeDraft.articleMarkdown && (!body.value || body.value === activeDraft.selection)) {
        body.value = activeDraft.articleMarkdown;
      }
      bodyLabelText.textContent = format.value === 'bookmark'
        ? '概要（任意）'
        : (format.value === 'selection' ? '選択テキスト（Markdown可）' : '記事本文（Markdown）');
      collectDraftFromInputs(sheetUi);
      persist();
    });

    sheetSelect.addEventListener('change', () => {
      resetCompletedFlagsOnEdit();
      newSheetWrap.hidden = sheetSelect.value !== NEW_SHEET_VALUE;
      collectDraftFromInputs(sheetUi);
      persist();
    });

    for (const control of [body, imageUrl, tags, note, newSheetName]) {
      control.addEventListener('input', () => {
        resetCompletedFlagsOnEdit();
        collectDraftFromInputs(sheetUi);
        if (control === imageUrl) updateThumbPreview(sheetUi);
        if (control === tags) renderTagChipSelection(sheetUi);
        refreshActionVisibility(sheetUi);
        persist();
      });
    }

    reloadSheetsBtn.addEventListener('click', async () => {
      if (busy) return;
      const cloud = global.MeldexStandaloneCloud;
      const root = (cloud?.getRoots?.() || []).find(item => item.id === ui.roots.value);
      if (!root?.path) return status('保存先のDropboxフォルダを選択してください', true);
      busy = true;
      refreshConnection();
      status('シートを読み込み中...');
      try {
        await cloud.ensureReady({ requireConnection: true });
        const rootPath = root.path.replace(/\/+$/, '');
        const sheets = await discoverSheetsInRoot(cloud, rootPath);
        discoveredSheetsByRoot.set(rootPath, sheets);
        populateSheetSelect(sheetUi);
        status(sheets.length ? sheets.length + '件のシートを読み込みました' : '既存のシートはありません。既定シートまたは新規シートへ保存できます');
      } catch (error) {
        status('シート一覧を読み込めませんでした。' + (error?.message || error), true);
      } finally {
        busy = false;
        refreshConnection();
      }
    });

    pickFolderBtn.addEventListener('click', async () => {
      if (busy || typeof global.MeldexStandaloneWorkspaceTree?.pickFolder !== 'function') return;
      try {
        await global.MeldexStandaloneCloud.ensureReady({ requireConnection: true });
        const picked = await global.MeldexStandaloneWorkspaceTree.pickFolder({ title: '保存先のフォルダまたはシートを選択' });
        const pickedPath = String(picked?.path || picked || '').trim();
        if (!pickedPath) return;
        const roots = global.MeldexStandaloneCloud.getRoots?.() || [];
        const matchedRoot = roots.find(r => pickedPath === r.path || pickedPath.startsWith(r.path.replace(/\/+$/, '') + '/'));
        if (matchedRoot) ui.roots.value = matchedRoot.id;
        resetCompletedFlagsOnEdit();
        activeDraft.destMode = 'picked';
        activeDraft.pickedFolderPath = pickedPath;
        populateSheetSelect(sheetUi);
        persist();
        status('保存先を選択しました');
      } catch (error) {
        status('保存先を選択できませんでした。' + (error?.message || error), true);
      }
    });

    pasteBodyBtn.addEventListener('click', async () => {
      try {
        const clipText = await navigator.clipboard.readText();
        if (!String(clipText || '').trim()) {
          status('クリップボードにテキストがありません', true);
          return;
        }
        resetCompletedFlagsOnEdit();
        body.value = sanitizeBodyText(clipText, MAX_BODY_CHARS);
        collectDraftFromInputs(sheetUi);
        persist();
        status('クリップボードから本文を貼り付けました');
      } catch {
        body.focus();
        status('ブラウザの権限により直接読み取れませんでした。本文欄を長押しして貼り付けてください', true);
      }
    });

    loadTagsBtn.addEventListener('click', async () => {
      if (busy) return;
      status('タグを読み込み中...');
      try {
        let names = [];
        if (typeof global.MeldexGlobalTags?.loadCatalog === 'function') {
          const cat = await global.MeldexGlobalTags.loadCatalog();
          names = (cat?.tags || []).map(item => item?.name || item);
        } else if (typeof global.apiFetch === 'function') {
          const cat = await global.apiFetch('/tags/catalog').catch(() => null);
          names = (cat?.tags || []).map(item => item?.name || item);
        }
        renderTagCatalogChips(sheetUi, names);
        status(names.length ? 'タグを読み込みました' : '登録済みのタグはありません');
      } catch (error) {
        status('タグを読み込めませんでした。' + (error?.message || error), true);
      }
    });

    saveBtn.addEventListener('click', () => executeSheetSave(sheetUi));
    retryBtn.addEventListener('click', () => executeSheetSave(sheetUi));

    openSheetBtn.addEventListener('click', () => {
      if (!activeDraft?.savedSheetPath) return;
      const target = new URL('../../Meldex.html', receiverUrl());
      target.searchParams.set('single', '1');
      target.searchParams.set('open', 'database');
      target.searchParams.set('path', activeDraft.savedSheetPath);
      if (activeDraft.savedSheetLabel) target.searchParams.set('label', activeDraft.savedSheetLabel.split('/').pop());
      global.open(target.href, '_blank', 'noopener');
    });

    backPageBtn.addEventListener('click', () => {
      const pageUrl = optionalHttpUrl(ui.url.value || activeDraft?.url || '', false);
      if (global.history.length > 1) global.history.back();
      else if (pageUrl) global.location.assign(pageUrl);
    });

    copyIosScriptBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(iosScriptInput.value);
        status('Safariショートカット用スクリプトをコピーしました');
      } catch {
        iosScriptInput.select();
        status('スクリプトを選択しました。コピーしてください');
      }
    });

    copyBookmarkletBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(bookmarkletInput.value);
        status('ブックマークレットをコピーしました');
      } catch {
        bookmarkletInput.select();
        status('ブックマークレットを選択しました。コピーしてください');
      }
    });

    return sheetUi;
  }

  const baseRefreshConnection = refreshConnection;
  refreshConnection = function refreshAllConnections() {
    baseRefreshConnection();
    if (extraUi) {
      populateSheetSelect(extraUi);
      refreshActionVisibility(extraUi);
    }
  };

  global.MeldexWebClipInbox = Object.freeze({
    isReceiver,
    receiverUrl,
    normalizeUrl,
    keyForUrl,
    incoming,
    submit,
    saveToCloudSheet,
    extractDocumentClip,
    buildBookmarkletCode,
    buildIosShortcutScript,
    open,
  });
})(window);
