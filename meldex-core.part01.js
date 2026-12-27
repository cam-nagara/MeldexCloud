/* meldex-core.part01.js */
/**
 * Meldex Core Library
 * 共通ユーティリティ・アイコン・テーマ・API通信
 * Meldex.html, calendar.html, canvas.html 等から共有利用
 *
 * 使い方: <script src="meldex-core.js"></script>
 * グローバルに関数・定数を公開（Meldex.htmlとの互換性のため）
 */

// ============================================================
// API通信
// ============================================================
const API_BASE = window.MeldexRuntimeAdapter?.getApiBaseUrl?.() || '/api';
const API_FETCH_BROWSE_CACHE_TTL_MS = 2500;
// Dropbox/NASを含む全画面で同じ通信契約を使う。通常読取・更新・長時間処理を
// 分け、サーバー側で継続中の処理を15秒で失敗扱いにしない。
const API_FETCH_TIMEOUT_MS = 60000;
const API_FETCH_MUTATION_TIMEOUT_MS = 120000;
const API_FETCH_MAX_TIMEOUT_MS = 330000;
// OSネイティブの選択ダイアログは利用者の操作を待つ。通常APIの読取上限で中断すると、
// 選択済みのパスを受け取れず再入力を要求するため、サーバー待機上限より長く保つ。
const API_FETCH_NATIVE_DIALOG_TIMEOUTS = new Map([
  ['/pick-folder', 135000],
  ['/add-outliner-root', 135000],
  ['/dropbox-link/pick-workspace-folder', 135000],
  ['/workspaces/pick-folder', 135000],
  ['/standalone/pick-folder', 135000],
  ['/save-file-dialog', 315000],
  ['/open-file-dialog', 315000],
  ['/settings-transfer/export', 315000],
]);
const API_FETCH_FILE_OPERATIONS = new Set([
  '/outliner/add', '/outliner/rename', '/outliner/move', '/outliner/move-batch', '/outliner/duplicate', '/outliner/save-as',
  '/outliner/delete', '/outliner/delete-batch', '/outliner/restore', '/outliner/restore-batch',
  '/trash/restore', '/trash/delete', '/trash/empty',
  '/import-csv', '/import-xlsx', '/import-xlsx-scriptnote', '/export-to-db', '/export/html-to-png',
  '/version/save', '/version/restore', '/version/save-db', '/version/restore-db',
  '/version/save-folder', '/version/restore-folder', '/version/save-sqlite-db', '/version/restore-sqlite-db',
  '/sheet-archive/archive', '/sheet-archive/restore', '/data-protection/db-backup', '/data-protection/export-backup',
]);
const API_FETCH_STORAGE_WRITES = [
  '/value', '/db-metadata', '/entity', '/annotations', '/cal', '/calendar-db',
  '/chat/save', '/quick-memo', '/global-tags', '/global-tag-groups', '/folder-links',
  '/personal-preferences', '/workspace-preferences', '/dropbox-link/settings-file',
];
const API_FETCH_MAINTENANCE_TIMEOUT_MS = 300000;
const API_FETCH_MAINTENANCE_SEGMENT_RE = /(?:^|[\/-])(?:rebuild|reindex|rescan|scan|repair|migrat(?:e|ion)|gc|import|export|backup|restore|archive|compress|extract|convert|generate|install|upgrade|recalculate|resolve|enrich|cleanup|purge|compact|batch|refresh|retry|apply|upload|download)(?:$|[\/-])/i;
const API_FETCH_MUTATING_SYNC_SEGMENT_RE = /(?:^|[\/-])sync(?:$|[\/-])/i;
function _apiFetchIsMaintenanceOperation(path, options = {}) {
  const rawPath = String(path || '');
  const pathname = rawPath.split('?')[0].replace(/^\/api(?=\/)/, '');
  const method = String(options.method || 'GET').toUpperCase();
  if (API_FETCH_MAINTENANCE_SEGMENT_RE.test(pathname)) return true;
  if (method !== 'GET' && API_FETCH_MUTATING_SYNC_SEGMENT_RE.test(pathname)) return true;
  try {
    const params = new URL(rawPath, 'http://meldex.local').searchParams;
    const enabled = key => ['1', 'true', 'yes'].includes(String(params.get(key) || '').toLowerCase());
    return method === 'GET' && (
      enabled('refresh') || enabled('full_scan') || enabled('rescan')
      || enabled('rebuild') || enabled('reindex')
    );
  } catch {
    return false;
  }
}
function _apiFetchDefaultTimeout(path, options = {}) {
  const pathname = String(path || '').split('?')[0].replace(/^\/api(?=\/)/, '');
  const nativeDialogTimeout = API_FETCH_NATIVE_DIALOG_TIMEOUTS.get(pathname);
  if (nativeDialogTimeout) return nativeDialogTimeout;
  // 本体と同じく、フォルダ移動後のDB・参照・タグ更新を待つ。
  if (API_FETCH_FILE_OPERATIONS.has(pathname)) return 300000;
  // 保管庫全体の再構築・走査・修復・移行・同期は、通常APIの15秒で中断しない。
  if (_apiFetchIsMaintenanceOperation(path, options)) return API_FETCH_MAINTENANCE_TIMEOUT_MS;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(options.method || 'GET').toUpperCase())
      && API_FETCH_STORAGE_WRITES.some(prefix => pathname === prefix || pathname.startsWith(prefix + '/'))) return 120000;
  // 文書・シート内の参照一覧は、Dropbox/NAS上の多数ファイルを確認する読取なので、
  // 通常読取ではなくフォルダ列挙と同じ上限で完了を待つ。
  if (['/browse', '/images-in-folder', '/check-type', '/outliner-roots', '/file'].includes(pathname)
      || pathname.startsWith('/contained-files')) return 300000;
  if (window.MeldexRuntimeAdapter?.getMode?.() === 'dropbox'
      && ['/pivot', '/db-metadata', '/value'].includes(pathname)) return 120000;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(options.method || 'GET').toUpperCase())) {
    return API_FETCH_MUTATION_TIMEOUT_MS;
  }
  return API_FETCH_TIMEOUT_MS;
}
const _apiFetchBrowseCache = new Map();
const _apiFetchBrowseInFlight = new Map();
let _apiFetchBrowseCacheGeneration = 0;

// シートのIME変換中キーは、後から登録されたメニュー／ショートカットの
// Escape・Enter処理より先に止める。既定動作はキャンセルせずIMEへ渡す。
function _meldexProtectSheetImeKeyEvent(event) {
  if (!(event?.isComposing || event?.keyCode === 229)) return;
  if (!event.target?.closest?.('td[data-prop-name]')) return;
  event.stopPropagation();
  event.stopImmediatePropagation?.();
}
window.addEventListener('keydown', _meldexProtectSheetImeKeyEvent, true);

function _apiFetchMethod(opts) {
  return String(opts?.method || 'GET').toUpperCase();
}

function _apiFetchClonePayload(payload) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(payload); } catch {}
  }
  try { return JSON.parse(JSON.stringify(payload)); } catch { return payload; }
}

function _apiFetchBrowseCacheKey(path, opts) {
  if (_apiFetchMethod(opts) !== 'GET' || opts?.body != null || opts?.skipBrowseCache === true || opts?.cache === 'reload' || opts?.signal) return '';
  try {
    const url = new URL(API_BASE.replace(/\/+$/, '') + path, window.location.origin || 'http://localhost');
    const apiBasePath = new URL(API_BASE, window.location.origin || 'http://localhost').pathname.replace(/\/+$/, '');
    if (url.pathname !== apiBasePath + '/browse') return '';
    const params = [...url.searchParams.entries()]
      .sort(([ak, av], [bk, bv]) => (ak + '=' + av).localeCompare(bk + '=' + bv));
    return url.pathname + '?' + params.map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value)).join('&');
  } catch {
    return '';
  }
}

function _apiFetchInvalidateBrowseCache() {
  _apiFetchBrowseCacheGeneration += 1;
  _apiFetchBrowseCache.clear();
  _apiFetchBrowseInFlight.clear();
}

async function apiFetch(path, opts) {
  const cacheKey = _apiFetchBrowseCacheKey(path, opts);
  const cacheGeneration = _apiFetchBrowseCacheGeneration;
  if (!cacheKey && _apiFetchMethod(opts) !== 'GET') _apiFetchInvalidateBrowseCache();
  if (cacheKey) {
    const cached = _apiFetchBrowseCache.get(cacheKey);
    if (cached && Date.now() - cached.at < API_FETCH_BROWSE_CACHE_TTL_MS) {
      return _apiFetchClonePayload(cached.payload);
    }
    _apiFetchBrowseCache.delete(cacheKey);
    const inFlight = _apiFetchBrowseInFlight.get(cacheKey);
    if (inFlight) return _apiFetchClonePayload(await inFlight);
  }
  let requestPromise = null;
  const controller = new AbortController();
  const externalSignal = opts?.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const requestedTimeout = Number(opts?.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(requestedTimeout, API_FETCH_MAX_TIMEOUT_MS)
    : _apiFetchDefaultTimeout(path, opts);
  let timedOut = false;
  const timeoutId = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    requestPromise = (async () => {
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const fetchOpts = opts ? { ...opts, signal: controller.signal } : { signal: controller.signal };
      delete fetchOpts.timeoutMs;
      const fullUrl = API_BASE.replace(/\/+$/, '') + path;
      const res = await fetch(fullUrl, fetchOpts);
      if (!res.ok) {
        let detail = '';
        let payload = null;
        try {
          const raw = await res.text();
          if (raw) {
            try {
              payload = JSON.parse(raw);
              const value = payload?.detail || payload?.error || payload?.message || raw;
              detail = value && typeof value === 'object' ? (value.message || value.code || raw) : value;
            } catch {
              detail = raw;
            }
          }
        } catch (error) { if (error?.name === 'AbortError') throw error; }
        detail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 500);
        const error = new Error(`HTTP ${res.status}: ${res.statusText}${detail ? ` — ${detail}` : ''}`);
        error.status = res.status;
        error.payload = payload;
        throw error;
      }
      const json = await res.json();
      return json;
    })();
    if (cacheKey) _apiFetchBrowseInFlight.set(cacheKey, requestPromise);
    const payload = await requestPromise;
    clearTimeout(timeoutId);
    if (cacheKey && cacheGeneration === _apiFetchBrowseCacheGeneration) {
      _apiFetchBrowseCache.set(cacheKey, { at: Date.now(), payload: _apiFetchClonePayload(payload) });
      while (_apiFetchBrowseCache.size > 80) {
        const firstKey = _apiFetchBrowseCache.keys().next().value;
        if (!firstKey) break;
        _apiFetchBrowseCache.delete(firstKey);
      }
    }
    window.MeldexSaveSafety?.reportApiSuccess?.(path, opts, payload);
    return _apiFetchClonePayload(payload);
  } catch (e) {
    // 注釈は専用の記録を持つ。共有タグの書込失敗だけを共通記録へ渡す。
    if (/^\/(?:api\/)?global-tags\/target(?:\/|\?|$)/.test(String(path)) && _apiFetchMethod(opts) !== 'GET') {
      try { window.MeldexDiagnostics?.noteRequestFailure?.(path, opts, e); } catch {}
    }
    if (e.name === 'AbortError' && timedOut) {
      // タイムアウト/中断はエラートースト表示せず、コンソールログのみに留める（呼び出し元は再試行等で処理する）
      try { console.warn('[apiFetch] timed out or aborted:', path); } catch {}
      const err = new Error(`リクエストがタイムアウトしました（${Math.round(timeoutMs / 1000)}秒）`);
      err.name = 'AbortError';
      err.isTimeout = true;
      throw err;
    }
    if (e.name !== 'AbortError' && !opts?.silentError && typeof showStatus === 'function') showStatus('エラー: ' + e.message, true);
    throw e;
  } finally {
    clearTimeout(timeoutId);
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (cacheKey && _apiFetchBrowseInFlight.get(cacheKey) === requestPromise) _apiFetchBrowseInFlight.delete(cacheKey);
  }
}

async function _meldexCorePrepareFileWrite(path, body) {
  const payload = { ...(body || {}) };
  const endpoint = String(path || '').split('?', 1)[0].replace(/^\/api/, '');
  const isFullWrite = endpoint === '/file'
    && (Object.prototype.hasOwnProperty.call(payload, 'content')
      || Object.prototype.hasOwnProperty.call(payload, 'content_base64'));
  if (!isFullWrite || payload.force_overwrite || payload.forceOverwrite
    || payload.create_only || payload.createOnly) return payload;
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const supplied = payload.transport_revision || payload.transportRevision
    || payload.if_match_etag || payload.ifMatchEtag || '';
  if (supplied) {
    if (coordinator?.revisionTokenForWrite) payload.if_match_etag = coordinator.revisionTokenForWrite(supplied);
    return payload;
  }
  // 既存ファイルの最新revisionをここで拾って古い本文へ付け直すと、外部更新を
  // 未確認のまま上書きできてしまう。自動補完は新規作成時のcreate_onlyだけ。
  try {
    const separator = String(path).includes('?') ? '&' : '?';
    const metadata = await apiFetch(`${path}${separator}metadata_only=1`, { silentError: true });
    const error = new Error('既存ファイルの保存には、読込時のrevisionが必要です');
    error.status = 428;
    error.meldexCode = 'precondition_required';
    error.meldexDetail = {
      code: 'precondition_required',
      path: new URLSearchParams(String(path).split('?')[1] || '').get('path') || '',
      current_etag: metadata?.etag || '',
      current_transport_revision: metadata?.transport_revision || null,
    };
    throw error;
  } catch (error) {
    if (error?.status === 404 && !(payload.skip_if_missing || payload.skipIfMissing)) {
      payload.create_only = true;
      return payload;
    }
    if (error?.status === 404 && (payload.skip_if_missing || payload.skipIfMissing)) return payload;
    throw error;
  }
}

async function apiPut(path, body, options = {}) {
  const guardedBody = await _meldexCorePrepareFileWrite(path, body);
  if (options.backgroundFileWrite === true && String(path).split('?')[0] === '/file'
    && typeof window.runFileWriteJob === 'function') return window.runFileWriteJob(path, guardedBody, options);
  const result = await apiFetch(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(guardedBody),
    ...(options || {}),
  });
  _scheduleLinkDictionaryRefreshForMutation(path);
  return result;
}

function _scheduleLinkDictionaryRefreshForMutation(path) {
  const pathname = String(path || '').split('?')[0];
  if (![
    '/value', '/entity/create', '/entity/rename',
    '/outliner/delete', '/outliner/delete-batch', '/outliner/rename',
  ].includes(pathname)) return;
  if (typeof MeldexAutoLink !== 'undefined' && typeof MeldexAutoLink.scheduleReload === 'function') {
    MeldexAutoLink.scheduleReload(3000);
  }
}

async function apiPost(path, body, options = {}) {
  let stableCopyKey = '';
  if (['/outliner/duplicate', '/outliner/save-as'].includes(String(path || ''))
      && body && typeof body === 'object' && !body.operation_id) {
    const prepared = window.MeldexStableCopyOperationIds?.prepare?.(path, body)
      || { body: { ...body, operation_id: crypto.randomUUID() }, key: '' };
    body = prepared.body; stableCopyKey = prepared.key;
  }
  const result = await apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(options || {}),
  });
  window.MeldexStableCopyOperationIds?.complete(stableCopyKey);
  _scheduleLinkDictionaryRefreshForMutation(path);
  return result;
}

async function apiDelete(path, options = {}) {
  return apiFetch(path, { method: 'DELETE', ...(options || {}) });
}

// OSネイティブの「ファイルを開く」ダイアログを表示し、選択されたパスを返す（キャンセル時は空文字列）
async function openFileDialog(title, initialdir, filetypes) {
  const resp = await apiPost('/open-file-dialog', { title, initialdir, filetypes });
  return resp?.path || '';
}

// ============================================================
// ユーティリティ
// ============================================================
function esc(s) {
  return MeldexEscape.html(s);
}

// UI共通ルール: 外部から取り込む操作は download、外部へ出す操作は upload を使う。
const UI_TRANSFER_ICON_NAMES = Object.freeze({
  import: 'download',
  export: 'upload',
});
function uiTransferIconName(kind) {
  return UI_TRANSFER_ICON_NAMES[kind] || '';
}
function uiTransferIcon(kind, size) {
  const name = uiTransferIconName(kind);
  return name && typeof lucide === 'function' ? lucide(name, size || 14) : '';
}

// UI共通ルール: 基本UI（ダイアログ・オプションパネル・メインパネル等）には長い説明文を直接載せず、
// ラベル横の小さなヘルプアイコンに集約し、実際の説明文はツールチップで見せる。
// 使い方: `<label>時刻を入力できるようにする ${fieldHelp('オンにすると時分まで指定できます')}</label>`
// text が空なら何も出さない（説明が不要なフィールドではアイコンを付けない）。
function fieldHelp(text, opts) {
  const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const size = (opts && opts.size) || 13;
  const extra = (opts && opts.className) ? ' ' + opts.className : '';
  const e2eIdentity = (opts && opts.e2eId)
    ? ` data-e2e-id="${esc(String(opts.e2eId))}"`
    : '';
  const glyph = (typeof lucide === 'function') ? lucide('helpCircle', size) : '?';
  return `<span class="gb-field-help${extra}"${e2eIdentity} tabindex="0" role="img" data-gb-tooltip="${esc(t)}" aria-label="${esc(t)}">${glyph}</span>`;
}
if (typeof window !== 'undefined') window.fieldHelp = fieldHelp;

// DOM 要素の安全な値設定ヘルパー（要素が未レンダリング時に null 参照で落ちないように）
function _safeSetValue(id, value) {
  const el = document.getElementById(id);
  if (el) el.value = value;
  return el;
}
function _safeSetText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
  return el;
}
function _safeSetHTML(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
  return el;
}
function _safeSetDisplay(id, display) {
  const el = document.getElementById(id);
  if (el) el.style.display = display;
  return el;
}
function _safeSetSrc(id, src) {
  const el = document.getElementById(id);
  if (el) el.src = src;
  return el;
}

// ポップアップメニューをビューポート内に収める共通ユーティリティ
// CSS zoom 補正値を取得（zoom: 1.25 → 1.25）
function _getZoom() {
  return parseFloat(document.documentElement.style.zoom) || 1;
}

let _meldexViewportRefreshRaf = 0;
function _isMeldexDesktopRootZoomDisabled() {
  // 旧WebView回避用の互換フック。ChromeアプリモードではMeldex内UI倍率を許可する。
  return false;
}
function _clearMeldexRootZoomForDesktop(root) {
  // 互換フック。デスクトップ起動でもroot zoomは維持する。
}
function _setMeldexRootStyleProperty(root, name, value) {
  const next = String(value);
  if (root.style.getPropertyValue(name) !== next) {
    root.style.setProperty(name, next);
  }
}
// ルートに置く高さの変数（--meldex-window-inner-height / --cloud-visual-vh）は、値が変わるたびに
// 画面の全要素のスタイル再計算を起こす。これらを使う規則が有効になるのは、電話用の表示の印が付いている時か、
// 狭い幅（1024px 以下。電話用の画面へ切り替わり得る幅）・タッチ操作の時だけ。それ以外（広い幅のデスクトップ）でウィンドウの大きさを動かしている間は
// 書き込みを見送り、動きが止まってから1回だけ書く。最後に入る値は見送らない場合と同じ。
const MELDEX_ROOT_HEIGHT_VAR_SETTLE_MS = 160;
const _meldexDeferredRootHeightVars = new Map();
let _meldexDeferredRootHeightVarsTimer = 0;
let _meldexRootHeightVarsMedia = null;
function _meldexRootHeightVarsInUse() {
  const data = document.body?.dataset;
  if (data && (data.cloudMobile === '1' || data.cloudMobileEditingUi === '1' || data.mobileNotionUi === '1'
      || data.e2eCloudMobileForce === '1')) return true;
  if (typeof window.matchMedia !== 'function') return true;
  try {
    _meldexRootHeightVarsMedia ||= window.matchMedia('(pointer: coarse), (max-width: 1024px)');
    return !!_meldexRootHeightVarsMedia.matches;
  } catch (_) {
    return true;
  }
}
function flushMeldexRootHeightVars() {
  if (_meldexDeferredRootHeightVarsTimer) {
    clearTimeout(_meldexDeferredRootHeightVarsTimer);
    _meldexDeferredRootHeightVarsTimer = 0;
  }
  if (!_meldexDeferredRootHeightVars.size) return;
  const root = document.documentElement;
  if (root) _meldexDeferredRootHeightVars.forEach((value, name) => _setMeldexRootStyleProperty(root, name, value));
  _meldexDeferredRootHeightVars.clear();
}
function setMeldexRootHeightVar(name, value, options) {
  const root = document.documentElement;
  if (!root) return;
  const next = String(value);
  const current = root.style.getPropertyValue(name);
  if (current === next) {
    _meldexDeferredRootHeightVars.delete(name);
    return;
  }
  if (!options?.whileResizing || !current || _meldexRootHeightVarsInUse()) {
    _meldexDeferredRootHeightVars.delete(name);
    flushMeldexRootHeightVars();
    root.style.setProperty(name, next);
    return;
  }
  _meldexDeferredRootHeightVars.set(name, next);
  if (_meldexDeferredRootHeightVarsTimer) clearTimeout(_meldexDeferredRootHeightVarsTimer);
  _meldexDeferredRootHeightVarsTimer = setTimeout(flushMeldexRootHeightVars, MELDEX_ROOT_HEIGHT_VAR_SETTLE_MS);
}
function updateMeldexViewportSize(options) {
  const root = document.documentElement;
  if (!root) return;
  _clearMeldexRootZoomForDesktop(root);
  const zoom = Math.max(0.1, Number(_getZoom()) || 1);
  const innerHeight = Math.max(1, Math.round(
    window.innerHeight || document.documentElement?.clientHeight || 1
  ));
  _setMeldexRootStyleProperty(root, '--meldex-layout-zoom', String(zoom));
  _setMeldexRootStyleProperty(root, '--meldex-inverse-layout-zoom', String(1 / zoom));
  setMeldexRootHeightVar('--meldex-window-inner-height', innerHeight + 'px', options);
}
function scheduleMeldexViewportSizeUpdate() {
  if (_meldexViewportRefreshRaf) return;
  const requestFrame = window.requestAnimationFrame
    ? window.requestAnimationFrame.bind(window)
    : ((fn) => setTimeout(fn, 0));
  _meldexViewportRefreshRaf = requestFrame(() => {
    _meldexViewportRefreshRaf = 0;
    updateMeldexViewportSize({ whileResizing: true });
  });
}
updateMeldexViewportSize();
window.addEventListener('resize', scheduleMeldexViewportSizeUpdate, { passive: true });
window.addEventListener('orientationchange', scheduleMeldexViewportSizeUpdate, { passive: true });
window.visualViewport?.addEventListener('resize', scheduleMeldexViewportSizeUpdate, { passive: true });
document.addEventListener('DOMContentLoaded', scheduleMeldexViewportSizeUpdate, { once: true });
window.addEventListener('load', scheduleMeldexViewportSizeUpdate, { once: true });

function clampPopupToViewport(el) {
  window.MeldexMenuIcons?.decorate?.(el);
  if (!el.matches('.modal-overlay, .gb-modal-overlay, [aria-modal="true"]')) el.classList.add('gb-popup-surface');
  const z = _getZoom();
  const vw = window.innerWidth / z, vh = window.innerHeight / z;
  const MARGIN = 4;
  // ポップアップ自体がビューポートより大きければ先にサイズを制限（スクロール可能に）
  const raw0 = el.getBoundingClientRect();
  const w0 = raw0.width / z, h0 = raw0.height / z;
  if (h0 > vh - MARGIN * 2) {
    el.style.maxHeight = (vh - MARGIN * 2) + 'px';
    el.style.overflowY = 'auto';
  }
  if (w0 > vw - MARGIN * 2) {
    el.style.maxWidth = (vw - MARGIN * 2) + 'px';
    el.style.overflowX = 'auto';
  }
  // サイズ制限後の実測
  const raw = el.getBoundingClientRect();
  const r = { left: raw.left / z, right: raw.right / z, top: raw.top / z, bottom: raw.bottom / z, width: raw.width / z, height: raw.height / z };
  const usesRight = el.style.right && !el.style.left;
  if (r.right > vw - MARGIN) {
    if (usesRight) el.style.right = MARGIN + 'px';
    else el.style.left = Math.max(MARGIN, vw - r.width - MARGIN) + 'px';
  }
  if (r.bottom > vh - MARGIN) el.style.top = Math.max(MARGIN, vh - r.height - MARGIN) + 'px';
  if (r.left < MARGIN) {
    if (usesRight) el.style.right = Math.max(MARGIN, vw - r.width - MARGIN) + 'px';
    else el.style.left = MARGIN + 'px';
  }
  if (r.top < MARGIN) el.style.top = MARGIN + 'px';
  // 再計算して二段階クランプ（重要: 右端に寄せた後に左がはみ出るケース）
  const raw2 = el.getBoundingClientRect();
  const r2 = { left: raw2.left / z, right: raw2.right / z, top: raw2.top / z, bottom: raw2.bottom / z, width: raw2.width / z, height: raw2.height / z };
  if (r2.left < MARGIN && !usesRight) el.style.left = MARGIN + 'px';
  if (r2.top < MARGIN) el.style.top = MARGIN + 'px';
}

// D&D 時のカーソル追従プレビュー（ドラッグ画像）を低不透明度にするヘルパー。
// 既定のドラッグ画像は半透明でドロップインジケータを隠しやすく、
// さらに OS カーソル（特に窓外ドロップ時の禁止マーク）と重なって見づらいため、
// 小さいゴースト（縮小画像またはアイコン・名前・件数）をラッパー div で包み、カーソル位置から padding ぶんオフセットして配置する。
// 以前はカード・行・タブを中身ごと複製していた。画像を含むカードの複製と画像化で dragstart の1フレームが
// 数百 ms になっていたため、必要な要素だけを作る（M-027 段階2）。不透明度とカーソルからの離隔は従来どおり。
function _dragGhostLabel(sourceEl) {
  const named = sourceEl.dataset?.name || sourceEl.getAttribute?.('data-label') || '';
  if (named) return named;
  const labelEl = sourceEl.querySelector?.('.fv-name,.fv-item-name,.tree-label,.tree-node-label,.gb-tab-label,[data-role="label"]');
  const text = (labelEl || sourceEl).textContent || sourceEl.getAttribute?.('title') || sourceEl.getAttribute?.('alt') || '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 80);
}
function _dragGhostCount(e) {
  const fromWindow = window._gbFolderViewDragPayload || window._gbOutlinerDragPayload || null;
  if (Array.isArray(fromWindow?.items)) return fromWindow.items.length;
  try {
    const raw = e.dataTransfer.getData('application/x-meldex-node') || '';
    const payload = raw ? JSON.parse(raw) : null;
    return Array.isArray(payload?.items) ? payload.items.length : 0;
  } catch { return 0; }
}
function _buildLightDragGhost(e, sourceEl) {
  const ghost = document.createElement('div');
  ghost.className = 'meldex-drag-ghost';
  const media = sourceEl.tagName === 'IMG' ? sourceEl : sourceEl.querySelector('img');
  const src = media && media.complete && media.naturalWidth ? (media.currentSrc || media.src || '') : '';
  if (src) {
    const thumb = document.createElement('img');
    thumb.className = 'meldex-drag-ghost-thumb';
    thumb.alt = '';
    thumb.decoding = 'sync';
    // 共通CSSが無い画面でも大きくならないよう、属性でも寸法を与える
    thumb.width = 48;
    thumb.height = 48;
    thumb.src = src;
    ghost.appendChild(thumb);
  } else {
    const icon = sourceEl.querySelector('svg');
    if (icon) {
      const copy = icon.cloneNode(true);
      copy.classList.add('meldex-drag-ghost-icon');
      ghost.appendChild(copy);
    }
  }
  const label = _dragGhostLabel(sourceEl);
  if (label) {
    const name = document.createElement('span');
    name.className = 'meldex-drag-ghost-name';
    name.textContent = label;
    ghost.appendChild(name);
  }
  const count = _dragGhostCount(e);
  if (count > 1) {
    const badge = document.createElement('span');
    badge.className = 'meldex-drag-ghost-count';
    badge.textContent = count + ' 件';
    ghost.appendChild(badge);
  }
  return ghost;
}
function setLowOpacityDragImage(e, sourceEl, opacity) {
  if (!e || !e.dataTransfer || typeof e.dataTransfer.setDragImage !== 'function') return;
  if (!sourceEl || !(sourceEl instanceof HTMLElement)) return;
  try {
    const pad = 18; // カーソルと可視プレビューの離隔（px）
    const ghost = _buildLightDragGhost(e, sourceEl);
    ghost.style.position = 'absolute';
    ghost.style.left = pad + 'px';
    ghost.style.top = pad + 'px';
    // ラッパーの opacity を効かせてゴースト側の background/color-mix に干渉されずに透過
    const wrap = document.createElement('div');
    wrap.setAttribute('aria-hidden', 'true');
    wrap.style.cssText = [
      'position:fixed',
      'top:-10000px',
      'left:-10000px',
      'width:' + (240 + pad) + 'px',
      'height:' + (64 + pad) + 'px',
      'opacity:' + (opacity != null ? opacity : 0.35) + ' !important',
      'pointer-events:none',
      'background:transparent',
      'overflow:visible',
    ].join(';');
    wrap.appendChild(ghost);
    document.body.appendChild(wrap);
    // カーソルホットポイントをラッパーの (0,0) に指定 → 可視部分は pad だけオフセット
    try {
      e.dataTransfer.setDragImage(wrap, 0, 0);
      e.meldexDragImage = true;
    } catch {
      wrap.remove();
      return;
    }
    // dragstart 完了後にラッパーを破棄（Chrome が snapshot を取った後に消す）
    setTimeout(() => { try { wrap.remove(); } catch {} }, 0);
  } catch {}
}
if (typeof window !== 'undefined') window.setLowOpacityDragImage = setLowOpacityDragImage;

// 窓外ドロップ判定ヘルパー: dragend 時の screenX/Y と現在のウィンドウ境界を比較し、
// 外側なら true を返す。ESC キャンセル時は screenX/Y が 0,0 になるので除外。
function isDragDroppedOutsideWindow(e) {
  if (!e) return false;
  if (e.dataTransfer && e.dataTransfer.dropEffect !== 'none') return false;
  if (e.screenX === 0 && e.screenY === 0) return false;
  const winLeft = window.screenX != null ? window.screenX : (window.screenLeft || 0);
  const winTop = window.screenY != null ? window.screenY : (window.screenTop || 0);
  const winRight = winLeft + (window.outerWidth || window.innerWidth || 0);
  const winBottom = winTop + (window.outerHeight || window.innerHeight || 0);
  return e.screenX < winLeft || e.screenX > winRight
      || e.screenY < winTop || e.screenY > winBottom;
}
if (typeof window !== 'undefined') window.isDragDroppedOutsideWindow = isDragDroppedOutsideWindow;

// 別の同一origin Meldex窓がdropをACKした場合は、従来の窓外popoutを抑止する。
// ACKが無い（OS/WebView境界、キャンセル、TTL切れ）場合だけ現行判定へ戻す。
async function shouldOpenDragPopout(e, nonce) {
  if (!isDragDroppedOutsideWindow(e)) return false;
  if (nonce && typeof MeldexDnD !== 'undefined' && MeldexDnD.waitForDropDisposition) {
    if (await MeldexDnD.waitForDropDisposition(nonce, 180)) return false;
  }
  return true;
}
if (typeof window !== 'undefined') window.shouldOpenDragPopout = shouldOpenDragPopout;

// 単一タブ窓として items を URL で開く共通ヘルパー（タブ/ツリー/folder-view 共用）。
// items: [{ name, path, type }] 形式。type はURL復元側が処理できる名称に正規化する。
// 単一窓モード（?single=1）で開くことで、新規窓ではサイドバー等が隠れ、
// その item の内容だけが表示される。
function _singleTabOpenTypeForItem(item) {
  const type = item?.type || '';
  if (typeof _normalizeOpenTypeForNav === 'function') return _normalizeOpenTypeForNav(type);
  if (type === 'database') return 'pivot';
  if (type === 'scenario') return 'scriptnote';
  return type || 'page';
}
function buildSingleTabWindowUrl(item) {
  if (!item || !item.path) return '';
  const openType = _singleTabOpenTypeForItem(item);
  if (window.MeldexResourceUrl?.appEntry) {
    return window.MeldexResourceUrl.appEntry({
      single: 1,
      open: openType,
      path: item.path,
      label: item.name || '',
    });
  }
  return '/Meldex.html?single=1&open=' + encodeURIComponent(openType)
    + '&path=' + encodeURIComponent(item.path)
    + '&label=' + encodeURIComponent(item.name || '');
}
function openItemsAsSingleTabWindows(items) {
  if (!Array.isArray(items)) return 0;
  let opened = 0;
  items.forEach((it) => {
    const url = buildSingleTabWindowUrl(it);
    if (!url) return;
    if (typeof _open_app_window_js === 'function') _open_app_window_js(url);
    else window.open(url, '_blank', 'width=1000,height=700,menubar=no,toolbar=no,location=no');
    opened += 1;
  });
  return opened;
}
if (typeof window !== 'undefined') {
  window.buildSingleTabWindowUrl = buildSingleTabWindowUrl;
  window.openItemsAsSingleTabWindows = openItemsAsSingleTabWindows;
}

// ホバー開閉サブメニューを独立ポップアップとして表示するヘルパー
// 親メニューの overflow/スクロールや zoom 環境でも見切れない
// panelEl は最初は hidden（display:none）で、class '.gb-context-menu' を付けておくこと
// （closeTreeContextMenu 等の一括削除対象になる）
const _hoverSubmenuOwners = new WeakMap();
const _hoverSubmenuGroups = new WeakMap();
function attachHoverSubmenu(triggerEl, panelEl, options = {}) {
  let hideTimer = null;
  let origin = null;
  let pendingSwitch = null;
  triggerEl.setAttribute('aria-haspopup', 'menu');
  triggerEl.setAttribute('aria-expanded', 'false');
  if (!triggerEl.hasAttribute('tabindex')) triggerEl.tabIndex = 0;
  panelEl.setAttribute('role', 'menu');
  const clearHide = (cancelSwitch = true) => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (cancelSwitch) pendingSwitch = null;
    document.removeEventListener('mousemove', travel);
  };
  const travel = event => {
    if (!panelEl.isConnected || !triggerEl.isConnected) { clearHide(); return; }
    if (!origin) return;
    const rect = panelEl.getBoundingClientRect();
    const edge = rect.left >= origin.x ? rect.left : rect.right;
    const fraction = (event.clientX - origin.x) / (edge - origin.x);
    const top = origin.y + (rect.top - 6 - origin.y) * fraction;
    const bottom = origin.y + (rect.bottom + 6 - origin.y) * fraction;
    if (fraction >= 0 && fraction <= 1 && event.clientY >= top && event.clientY <= bottom) hide();
  };
  const show = event => {
    const host = triggerEl.closest('.gb-context-menu, .ab-dropdown');
    const previous = host && _hoverSubmenuGroups.get(host);
    if (event?.type === 'mouseenter' && previous && previous !== owner && previous.visible()) {
      previous.switchTo(() => show());
      return;
    }
    if (previous && previous !== owner) previous.close();
    if (host) _hoverSubmenuGroups.set(host, owner);
    clearHide();
    keepAncestors();
    const wasVisible = panelEl.isConnected && panelEl.style.display !== 'none' && !panelEl.hidden;
    if (Number.isFinite(event?.clientX)) origin = { x: event.clientX, y: event.clientY };
    triggerEl.setAttribute('aria-expanded', 'true');
    if (panelEl.parentElement !== document.body) document.body.appendChild(panelEl);
    panelEl.style.position = 'fixed';
    // 共通レイヤー管理がある場合は初回昇格を委ねる。表示中の再入では
    // 固定値を再代入せず、既に確定した開順を保持する。
    if (!wasVisible && !window.GBModalShell?.raiseLayer) panelEl.style.zIndex = '10002';
    panelEl.style.left = ''; panelEl.style.right = ''; panelEl.style.top = '';
    panelEl.style.maxWidth = ''; panelEl.style.maxHeight = '';
    panelEl.style.overflowX = ''; panelEl.style.overflowY = '';
    panelEl.style.display = 'block';
    panelEl.hidden = false;
    // bodyへポータル化したサブメニューも、通常のpositionPopupと同じ共通レイヤー順へ入れる。
    // 固定z-indexだけを代入すると、後から開いたモーダルや別ポップアップに隠れる。
    window.GBModalShell?.raiseLayer?.(panelEl);
    const rect = triggerEl.getBoundingClientRect();
    const z = _getZoom();
    panelEl.style.left = (rect.right / z) + 'px';
    panelEl.style.top = (rect.top / z - 4) + 'px';
    // 右端で見切れる場合は trigger の左側に反転
    const pr = panelEl.getBoundingClientRect();
    const vw = window.innerWidth / z;
    if (pr.right / z > vw - 4) {
      panelEl.style.left = Math.max(4, (rect.left / z) - (pr.width / z)) + 'px';
    }
    clampPopupToViewport(panelEl);
    options.onShow?.();
  };
  const hide = () => {
    clearHide(false);
    hideTimer = setTimeout(() => {
      const next = pendingSwitch;
      hideNow();
      next?.();
    }, 200);
    document.addEventListener('mousemove', travel);
  };
  const keepAncestors = () => {
    const owner = _hoverSubmenuOwners.get(triggerEl.closest('.gb-context-menu'));
    owner?.keep();
  };
  const hideNow = () => {
    _hoverSubmenuGroups.get(panelEl)?.close();
    clearHide(); panelEl.style.display = 'none';
    window.GBModalShell?.releaseLayer?.(panelEl);
    triggerEl.setAttribute('aria-expanded', 'false');
    options.onHide?.();
  };
  const leaveAncestors = () => _hoverSubmenuOwners.get(triggerEl.closest('.gb-context-menu'))?.leave();
  const owner = {
    keep: () => { clearHide(); keepAncestors(); },
    leave: () => { hide(); leaveAncestors(); },
    visible: () => panelEl.isConnected && panelEl.style.display !== 'none',
    close: hideNow,
    switchTo: next => { pendingSwitch = next; hide(); },
  };
  _hoverSubmenuOwners.set(panelEl, owner);
  triggerEl.addEventListener('mouseenter', show);
  triggerEl.addEventListener('mouseleave', hide);
  triggerEl.addEventListener('mousemove', event => { origin = { x: event.clientX, y: event.clientY }; });
  panelEl.addEventListener('mouseenter', () => { clearHide(); keepAncestors(); });
  panelEl.addEventListener('mouseleave', () => { hide(); leaveAncestors(); });
  // 呼出元ごとの実装差に関わらず同じ左右キーで往復できる。
  triggerEl.addEventListener('keydown', event => {
    if (event.key !== 'ArrowRight') return;
    event.preventDefault(); event.stopImmediatePropagation();
    show();
    const first = panelEl.querySelector('.gb-context-menu-item:not(.disabled):not(:disabled), .ab-dropdown-item:not(.disabled)');
    if (first) { if (!first.hasAttribute('tabindex')) first.tabIndex = 0; first.focus({ preventScroll: true }); }
  }, true);
  panelEl.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft') return;
    // ポータル化された更に深い子のキーはその子自身が受け持つ。
    event.preventDefault(); event.stopImmediatePropagation();
    hideNow();
    triggerEl.focus({ preventScroll: true });
  }, true);
}

// 全てのポップアップ要素にclampPopupToViewportを自動適用する安全網
// body直下に追加された position:fixed/absolute の要素を監視し自動クランプ
(function _setupAutoClampObserver() {
  const POPUP_SELECTORS = [
    '.gb-context-menu', '.status-dropdown', '.ab-dropdown', '.cell-inline-dd',
    '.modal-overlay', '.tree-menu', '.dd-menu', '.color-picker-popup',
    '.stamp-picker', '.col-header-menu', '.cal-popover',
    '.gb-fmt-popup', '.gb-palette-popup', '.bd-style-manager-popup',
    '.db-picker-popup', '.gb-dock-popup', '.cmd-palette'
  ];
  const observed = new WeakSet();
  const pending = new WeakSet();
  const shouldAutoClamp = (el) => {
    if (!(el instanceof HTMLElement)) return false;
    // modal-overlayは全画面なのでクランプ不要
    if (el.classList.contains('modal-overlay')) return false;
    // クランプ対象クラスに一致するか
    try {
      if (el.matches(POPUP_SELECTORS.join(','))) {
        const cs = getComputedStyle(el);
        if (cs.position === 'fixed' || cs.position === 'absolute') return true;
      }
    } catch {}
    return false;
  };
  const scheduleClamp = (node) => {
    if (!(node instanceof HTMLElement) || pending.has(node)) return;
    pending.add(node);
    requestAnimationFrame(() => {
      pending.delete(node);
      if (!node.isConnected) {
        if (resizeObserver) resizeObserver.unobserve(node);
        return;
      }
      if (shouldAutoClamp(node)) clampPopupToViewport(node);
    });
  };
  const observePopup = (node) => {
    if (!shouldAutoClamp(node)) return;
    scheduleClamp(node);
    if (!resizeObserver || observed.has(node)) return;
    observed.add(node);
    resizeObserver.observe(node);
  };
  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries) => {
        entries.forEach(entry => scheduleClamp(entry.target));
      })
    : null;
  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of rec.addedNodes) {
        observePopup(node);
        if (node instanceof HTMLElement) {
          node.querySelectorAll?.(POPUP_SELECTORS.join(','))?.forEach(observePopup);
        }
      }
    }
  });
  const startObserver = () => observer.observe(document.body, { childList: true });
  if (document.body) startObserver();
  else document.addEventListener('DOMContentLoaded', startObserver);
})();

function formatFileSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

// applyMiddleEllipsis() 用の使い回しcanvasコンテキスト（毎回生成しない）
let _ellipsisMeasureCtx = null;
function _ellipsisMeasureWidth(text, font) {
  if (!_ellipsisMeasureCtx) _ellipsisMeasureCtx = document.createElement('canvas').getContext('2d');
  if (!_ellipsisMeasureCtx) return -1;
  _ellipsisMeasureCtx.font = font;
  return _ellipsisMeasureCtx.measureText(text).width;
}
// 長いパス/URLを要素の実効幅に収まるよう「先頭…末尾ファイル名」形式で中略表示する共通ヘルパー。
// ソースフォルダ一覧・フォルダピッカー・スタッフ保存場所・クラウド競合リゾルバ等、欄内に
// フルパスを一行表示する箇所で使う。GBPathUtils.ellipsizePath() に委譲し、収まる文字数を
// canvas measureTextで二分探索する。el.title には常にフルテキストを設定する（ホバーで確認可）。
function applyMiddleEllipsis(el, fullText) {
  if (!el) return;
  const text = String(fullText == null ? '' : fullText);
  el.title = text;
  const ellipsizeFn = window.GBPathUtils?.ellipsizePath;
  const width = el.clientWidth;
  // 未マウント・幅0（インライン要素等）・GBPathUtils未ロード時は文字数フォールバック（60文字）
  if (!width || !ellipsizeFn) {
    el.textContent = ellipsizeFn ? ellipsizeFn(text, 60) : text;
    return;
  }
  const style = getComputedStyle(el);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const paddingX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const available = Math.max(0, width - paddingX);
  if (text.length < 2 || _ellipsisMeasureWidth(text, font) <= available) {
    el.textContent = text;
    return;
  }
  // 収まる最大文字数(maxChars)を二分探索。1以下はellipsizePathが安全フォールバックする
  // （中略せず全文を返す）ため、探索の下限は2からにする。
  let lo = 2, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (_ellipsisMeasureWidth(ellipsizeFn(text, mid), font) <= available) lo = mid;
    else hi = mid - 1;
  }
  el.textContent = ellipsizeFn(text, lo);
}
if (typeof window !== 'undefined') window.applyMiddleEllipsis = applyMiddleEllipsis;

let _saveDialogQueue = [];
let _saveDialogActive = false;

function _isSaveSuccessStatusMessage(msg, isError, options) {
  if (isError || options?.skipSaveDialog || options?.passiveSave) return false;
  if (!options?.showSaveDialog) return false;
  const text = String(msg || '');
  if (!text.includes('保存')) return false;
  if (/失敗|キャンセル|中止|できません|未保存|保存する|保存先|保存ダイアログ/.test(text)) return false;
  if (/既に保存済み/.test(text)) return false;
  return /保存しました|保存完了/.test(text);
}

function _drainSaveDialogQueue() {
  if (_saveDialogActive) return;
  const item = _saveDialogQueue[0];
  if (!item) return;
  if (typeof cfAlert !== 'function') {
    item.retries = (item.retries || 0) + 1;
    if (item.retries <= 20) {
      setTimeout(_drainSaveDialogQueue, 50);
      return;
    }
    _saveDialogQueue.shift();
    if (typeof alert === 'function') {
      alert(item.message);
      item.resolve(true);
    } else {
      item.resolve(false);
    }
    _drainSaveDialogQueue();
    return;
  }
  _saveDialogActive = true;
  _saveDialogQueue.shift();
  Promise.resolve(cfAlert(item.message, { okLabel: item.options?.okLabel || 'OK' }))
    .catch(() => {})
    .finally(() => {
      _saveDialogActive = false;
      _drainSaveDialogQueue();
      item.resolve(true);
    });
}

function _queueSaveDialog(message, options = {}) {
  const text = String(message || '保存しました');
  return new Promise(resolve => {
    _saveDialogQueue.push({ message: text, options, resolve, retries: 0 });
    _drainSaveDialogQueue();
  });
}

function showSaveDialog(message, options = {}) {
  const text = String(message || '保存しました');
  if (options.status !== false) showStatus(text, false, { skipSaveDialog: true });
  return _queueSaveDialog(text, options);
}

let _mobileStatusToastTimer = 0;
let _mobileStatusToastFrame = 0;
let _mobileStatusToastPending = null;
function _isMobileStatusToastNeeded() {
  const status = document.getElementById('status-bar');
  if (!status) return false;
  // CSSと同じ幅条件を使う。全選択直後のclientWidth読取は大量カードの配置を同期確定させる。
  const mobile = typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 768px)').matches
    : window.innerWidth > 0 && window.innerWidth <= 768;
  if (mobile) return true;
  try {
    return getComputedStyle(status).display === 'none';
  } catch {
    return false;
  }
}

// 画面の下端に操作ボタンの行（ボード・入力・アノテート等）が出ている時は、その上へ置く。
// 重ねると、知らせが消えるまでボタンが見えず押せない（2026-12-17 利用者報告）。
function _placeMobileStatusToast(toast) {
  const viewport = window.innerHeight || 0;
  let top = viewport;
  document.querySelectorAll('.cloud-mobile-editbar, .cloud-mobile-boardbar, .cloud-mobile-inputbar, .cloud-mobile-annotationbar').forEach(bar => {
    const rect = bar.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && rect.top > viewport / 2) top = Math.min(top, rect.top);
  });
  const zoom = Number(getComputedStyle(toast).zoom) || 1;
  if (top < viewport) toast.style.setProperty('bottom', `${Math.round((viewport - top) / zoom + 8)}px`, 'important');
  else toast.style.removeProperty('bottom');
}

function _showMobileStatusToast(text, isError, atPaint = false) {
  if (!document.body) return;
  // デスクトップでは表示判定のスタイル読取を描画後の1回へまとめる。
  // 通知本文（ステータスバー）は呼出元ですでに更新済み。電話幅は即時表示する。
  const phoneWidth = typeof window !== 'undefined' && (typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 768px)').matches : window.innerWidth > 0 && window.innerWidth <= 768);
  if (text && !atPaint && !phoneWidth && typeof requestAnimationFrame === 'function') {
    _mobileStatusToastPending = { text, isError };
    if (!_mobileStatusToastFrame) {
      _mobileStatusToastFrame = requestAnimationFrame(() => {
        const frame = _mobileStatusToastFrame;
        setTimeout(() => {
          if (_mobileStatusToastFrame !== frame) return;
          _mobileStatusToastFrame = 0;
          const pending = _mobileStatusToastPending;
          _mobileStatusToastPending = null;
          if (pending) _showMobileStatusToast(pending.text, pending.isError, true);
        }, 0);
      });
    }
    return;
  }
  if (!atPaint && typeof _mobileStatusToastFrame !== 'undefined' && _mobileStatusToastFrame) {
    cancelAnimationFrame(_mobileStatusToastFrame);
    _mobileStatusToastFrame = 0;
    _mobileStatusToastPending = null;
  }
  let toast = document.getElementById('gb-mobile-status-toast');
  if (!text || !_isMobileStatusToastNeeded()) {
    clearTimeout(_mobileStatusToastTimer);
    toast?.classList.remove('is-visible');
    return;
  }
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'gb-mobile-status-toast';
    toast.setAttribute('aria-atomic', 'true');
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.dataset.statusKind = isError ? 'error' : 'success';
  toast.setAttribute('role', isError ? 'alert' : 'status');
  toast.setAttribute('aria-live', isError ? 'assertive' : 'polite');
  toast.classList.add('is-visible');
  _placeMobileStatusToast(toast);
  clearTimeout(_mobileStatusToastTimer);
  _mobileStatusToastTimer = setTimeout(() => {
    if (toast.textContent === text) toast.classList.remove('is-visible');
  }, isError ? 5000 : 3500);
}

// ── 進捗は処理パネル（共通の進捗表示 MeldexOperationProgress）に出し、ステータスバーには出さない ──
// （2026-11-21 ユーザー指示・UI共通ルール §10）。「〜中...」「〜しています…」のような進行中の知らせは
// 処理パネルの1件として出し、次の結果・エラーの知らせ（ステータスバーに出す）でその1件を終える。
const _STATUS_PROGRESS_ELLIPSIS_RE = /(?:\.{3}|…|・・・)\s*$/;
const _STATUS_PROGRESS_IDLE_MS = 120000;
let _statusProgressHandle = null;
let _statusProgressIdleTimer = 0;

function _isStatusProgressMessage(text, isError, options) {
  if (options?.progress === true) return true;
  if (options?.progress === false || isError || !text) return false;
  // 「12 件選択中」などの状態の知らせは処理ではない（選択しただけで処理パネルに出ていた、2026-12-03）
  if (/選択中$/.test(text.trim())) return false;
  const core = text.replace(_STATUS_PROGRESS_ELLIPSIS_RE, '');
  if (core !== text) return /中|して(?:い|お)|ています|ており|準備/.test(core);
  return /中(?:です)?$/.test(text);
}

function _statusProgressApi() {
  const api = typeof window !== 'undefined' ? window.MeldexOperationProgress : null;
  return api && typeof api.begin === 'function' ? api : null;
}

function _statusProgressLabel(text) {
  return String(text || '').replace(_STATUS_PROGRESS_ELLIPSIS_RE, '').trim() || '処理中';
}

function _beginStatusProgress(api, text) {
  const label = _statusProgressLabel(text);
  const current = _statusProgressHandle;
  const state = current?.getState?.();
  if (current && state && !api.isTerminalStatus?.(state.status)) current.update({ label });
  else _statusProgressHandle = api.begin({ kind: 'status-progress', label, delayMs: 250 });
  clearTimeout(_statusProgressIdleTimer);
  // 終わりの知らせが来ない処理（保存のダイアログを閉じた等）でも、処理パネルに残り続けない。
  _statusProgressIdleTimer = setTimeout(() => _endStatusProgress('', false), _STATUS_PROGRESS_IDLE_MS);
}

function _endStatusProgress(text, isError) {
  const handle = _statusProgressHandle;
  if (!handle) return;
  _statusProgressHandle = null;
  clearTimeout(_statusProgressIdleTimer);
  if (isError) handle.fail({ error: text || '失敗しました' });
  else handle.succeed(text ? { summary: text } : {});
}

// 長い処理（HTMLの作成など）を処理パネルに出しながら実行する。開始直後から表示し、終わったら閉じる。
async function runWithProgress(label, task, options = {}) {
  const api = _statusProgressApi();
  const handle = api ? api.begin({ kind: options.kind || 'operation', label: label || '処理中', showImmediately: options.showImmediately !== false, delayMs: options.delayMs }) : null;
  if (!handle && typeof showStatus === 'function') showStatus((label || '処理中') + '...', false, { progress: false });
  try {
    const result = await task(handle);
    const state = handle?.getState?.();
    if (handle && state && !api.isTerminalStatus?.(state.status)) {
      if (result === false) handle.cancelled?.({});
      else handle.succeed(options.summary ? { summary: options.summary } : {});
    }
    return result;
  } catch (error) {
    handle?.fail?.(error instanceof Error ? error : { error: String(error?.message || error || '失敗しました') });
    throw error;
  }
}
if (typeof window !== 'undefined') window.runWithProgress = runWithProgress;

function showStatus(msg, isError, options) {
  const el = document.getElementById('sb-msg');
  const text = String(msg || '');
  if (_isStatusProgressMessage(text, isError, options)) {
    const api = _statusProgressApi();
    if (api) { _beginStatusProgress(api, text); return; }
  } else if ((text || isError) && options?.keepProgress !== true) {
    // 選択件数などの状態の知らせ（keepProgress）は、進行中の処理の表示を終わらせない（M-027）。
    _endStatusProgress(text, isError);
  }
  if (!el) {
    const toast = document.getElementById('standalone-toast');
    if (toast && text) {
      toast.textContent = text;
      toast.classList.toggle('error', !!isError);
      toast.classList.add('visible');
      clearTimeout(toast._statusTimer);
      toast._statusTimer = setTimeout(() => toast.classList.remove('visible'), isError ? 6000 : 2600);
    }
    console.log((isError ? 'ERROR: ' : '') + text);
    if (_isSaveSuccessStatusMessage(text, isError, options)) _queueSaveDialog(text);
    return;
  }
  const messageToken = {};
  el._statusMessageToken = messageToken;
  el.textContent = text;
  el.style.color = isError ? 'var(--red)' : 'var(--fg2)';
  if (text) {
    el.dataset.statusKind = isError ? 'error' : 'success';
    el.setAttribute('aria-label', (isError ? 'エラー: ' : '状態: ') + text);
  } else {
    delete el.dataset.statusKind;
    el.removeAttribute('aria-label');
  }
  _showMobileStatusToast(text, !!isError);
  if (isError) {
    setTimeout(() => {
      if (el._statusMessageToken === messageToken && el.textContent === text) {
        el.textContent = '';
        delete el.dataset.statusKind;
        el.removeAttribute('aria-label');
      }
    }, 5000);
  } else if (_isSaveSuccessStatusMessage(text, isError, options)) {
    _queueSaveDialog(text);
  }
}
window.showStatus = showStatus;

function getCssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

function rgbToHex(rgb) {
  if (!rgb || rgb.startsWith('#')) return rgb || '#000000';
  const m = rgb.match(/(\d+)/g);
  if (!m || m.length < 3) return '#000000';
  return '#' + m.slice(0,3).map(n => parseInt(n).toString(16).padStart(2,'0')).join('');
}

// ============================================================
// 定数
// ============================================================
const FILE_TYPE_LABELS = {
  folder: 'フォルダ', database: 'シート', pivot: 'シート', page: 'ノート', scenario: '旧シナリオ', scriptnote: 'シナリオ', board: 'ボード', calendar: 'カレンダー',
  entity: 'ページ', chat: 'チャット',
  image: '画像', video: '動画', audio: '音声', html: 'HTML', csv: 'CSV',
  psd: 'Photoshop', clip: 'CLIP STUDIO', '3d': '3D', document: '文書',
  'form-app': 'フォーム', archive: 'アーカイブ', app: 'アプリ', unknown: 'ファイル',
};

const NATIVE_TYPES = new Set(['form-app','page','board','calendar','image','video','audio','html','csv','database','entity','folder','scriptnote','scenario','chat']);

const PALETTE_COLORS = [
  '#ffffff','#d4d4d4','#ababab','#808080','#545454','#2b2b2b','#000000',
  '#cf9b9b','#cfc39b','#b4cf9b','#9bcfaa','#9bcccf','#9ba4cf','#b89bcf','#cf9bbd',
  '#9e4f4f','#9e8c4f','#759e4f','#4f9e65','#4f9a9e','#4f5e9e','#7c4f9e','#9e4f84',
  '#4f2828','#4f4628','#3b4f28','#284f33','#284d4f','#282f4f','#3e284f','#4f2842',
];

const PALETTE_BG_COLORS = [
  '#544040','#544940','#545040','#445440','#40544c','#404c54','#434054','#504054',
  '#493232','#493d32','#494632','#394932','#32493f','#323d49','#393249','#463249',
  '#3d2c2c','#3d342c','#3d3a2c','#313d2c','#2c3d35','#2c343d','#312c3d','#3a2c3d',
];

// ============================================================
// Lucide Icons (ISC License)
// ============================================================
const LUCIDE = {
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  moreHorizontal: '<circle cx="12" cy="12" r="1" fill="currentColor"/><circle cx="19" cy="12" r="1" fill="currentColor"/><circle cx="5" cy="12" r="1" fill="currentColor"/>',
  moreVertical: '<circle cx="12" cy="12" r="1" fill="currentColor"/><circle cx="12" cy="5" r="1" fill="currentColor"/><circle cx="12" cy="19" r="1" fill="currentColor"/>',
  folderPen: '<path d="M8.4 10.6a2 2 0 0 1 3 3L6 19l-4 1 1-4Z"/><path d="M2 11.5V5a2 2 0 0 1 2-2h3.9a2 2 0 0 0 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9.5"/>',
  folderTree: '<path d="M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M3 5a2 2 0 0 0 2 2h3"/><path d="M3 3v13a2 2 0 0 0 2 2h3"/>',
  home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  page: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  db: '<path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  scenario: '<path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4"/><path d="M2 6h4"/><path d="M2 10h4"/><path d="M2 14h4"/><path d="M2 18h4"/><path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z"/>',
  sync: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  calendarSync: '<path d="M11 10v4h4"/><path d="m11 14 1.535-1.605a5 5 0 0 1 8 1.5"/><path d="M16 2v4"/><path d="m21 18-1.535 1.605a5 5 0 0 1-8-1.5"/><path d="M21 22v-4h-4"/><path d="M21 8.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4.3"/><path d="M3 10h4"/><path d="M8 2v4"/>',
  arrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  arrowRight: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  filePlus: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M9 15h6"/><path d="M12 18v-6"/>',
  menu: '<path d="M4 5h16"/><path d="M4 12h16"/><path d="M4 19h16"/>',
  mousePointer: '<path d="M12.586 12.586 19 19"/><path d="M3.688 3.037a.497.497 0 0 0-.651.651l6.5 15.999a.501.501 0 0 0 .947-.062l1.569-6.083a2 2 0 0 1 1.448-1.479l6.124-1.579a.5.5 0 0 0 .063-.947z"/>',
  creditCard: '<rect width="20" height="14" x="2" y="5" rx="2"/><line x1="2" x2="22" y1="10" y2="10"/>',
  spline: '<circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><path d="M5 17A12 12 0 0 1 17 5"/>',
  // アノテートフロートパレット改修計画2026-08-13 §1-3・§3-a: 折れ線ツールのアイコンを
  // spline（曲線）から activity（角のはっきりした折れ線）へ差し替えるために追加。
  // パス値は vendor/lucide-icons.js の LUCIDE_FULL['activity'] と同一。
  activity: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
  funnel: '<path d="M10 20a1 1 0 0 0 .553.895l2 1A1 1 0 0 0 14 21v-7a2 2 0 0 1 .517-1.341L21.74 4.67A1 1 0 0 0 21 3H3a1 1 0 0 0-.742 1.67l7.225 7.989A2 2 0 0 1 10 14z"/>',
  panelLeft: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
  panelRight: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>',
  // ビューワー残課題修正計画 2026-08-04: 反転2種・回転を共通アイコン置換表へ登録
  // （既存のビューワー固有直接描画回避を撤去するため。パス値はvendor/lucide-icons.jsの
  // flipHorizontal2 / flipVertical2 / rotateCw と同一）。
  flipHorizontal2: '<path d="m3 7 5 5-5 5V7"/><path d="m21 7-5 5 5 5V7"/><path d="M12 20v2"/><path d="M12 14v2"/><path d="M12 8v2"/><path d="M12 2v2"/>',
  flipVertical2: '<path d="m17 3-5 5-5-5h10"/><path d="m17 21-5-5-5 5h10"/><path d="M4 12H2"/><path d="M10 12H8"/><path d="M16 12h-2"/><path d="M22 12h-2"/>',
  rotateCw: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  palette: '<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',
  type: '<path d="M12 4v16"/><path d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2"/><path d="M9 20h6"/>',
  typeOutline: '<path d="M14 16.5a.5.5 0 0 0 .5.5h.5a2 2 0 0 1 0 4H9a2 2 0 0 1 0-4h.5a.5.5 0 0 0 .5-.5v-9a.5.5 0 0 0-.5-.5h-3a.5.5 0 0 0-.5.5V8a2 2 0 0 1-4 0V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v3a2 2 0 0 1-4 0v-.5a.5.5 0 0 0-.5-.5h-3a.5.5 0 0 0-.5.5Z"/>',
  trash2: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  command: '<path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0 0-6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  entry: '<rect x="2" y="6" width="20" height="12" rx="2"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
  video: '<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  audio: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  table: '<path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  book: '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/><path d="M8 7h6"/>',
  board: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M12 8v4"/><path d="M8 16l4-4"/><path d="M16 16l-4-4"/>',
  brush: '<path d="m9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08"/><path d="M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z"/>',
  paintBucket: '<path d="m19 11-8-8-8.6 8.6a2 2 0 0 0 0 2.8l5.2 5.2a2 2 0 0 0 2.8 0Z"/><path d="m5 2 5 5"/><path d="M2 13h15"/><path d="M22 17a5 5 0 0 1-10 0c0-2 5-7 5-7s5 5 5 7Z"/>',
  penTool: '<path d="M15.707 21.293a1 1 0 0 1-1.414 0l-1.586-1.586a1 1 0 0 1 0-1.414l5.586-5.586a1 1 0 0 1 1.414 0l1.586 1.586a1 1 0 0 1 0 1.414z"/><path d="m18 13-1.375-6.874a1 1 0 0 0-.746-.776L3.235 2.028a1 1 0 0 0-1.207 1.207L5.35 15.879a1 1 0 0 0 .776.746L13 18"/><path d="m2.3 2.3 7.286 7.286"/><circle cx="11" cy="11" r="2"/>',
  box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
  fileText: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  disc: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="2"/>',
  fileQuestion: '<path d="M12 17h.01"/><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z"/><path d="M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3"/>',
  layoutGrid: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
  layoutList: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/><path d="M14 4h7"/><path d="M14 9h7"/><path d="M14 15h7"/><path d="M14 20h7"/>',
  externalLink: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
  columns: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/>',
  // フォルダパネルの表示形式「高さ揃え」「幅揃え」（同系統: □の上下に横線／□の左右に縦線。2026-12-02）
  layoutMatchHeight: '<rect width="12" height="10" x="6" y="7" rx="1.5"/><path d="M3 3h18"/><path d="M3 21h18"/>',
  layoutMatchWidth: '<rect width="10" height="12" x="7" y="6" rx="1.5"/><path d="M3 3v18"/><path d="M21 3v18"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  refreshCw: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  rotateCcw: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  minus: '<path d="M5 12h14"/>',
  arrowLeftS: '<path d="m15 18-6-6 6-6"/>',
  arrowRightS: '<path d="m9 18 6-6-6-6"/>',
  hash: '<line x1="4" x2="20" y1="9" y2="9"/><line x1="4" x2="20" y1="15" y2="15"/><line x1="10" x2="8" y1="3" y2="21"/><line x1="16" x2="14" y1="3" y2="21"/>',
  checkSquare: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="m9 12 2 2 4-4"/>',
  tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>',
  tags: '<path d="m15 5 6.3 6.3a2.4 2.4 0 0 1 0 3.4L17 19"/><path d="M9.586 5.586A2 2 0 0 0 8.172 5H3a1 1 0 0 0-1 1v5.172a2 2 0 0 0 .586 1.414L8.29 18.29a2.426 2.426 0 0 0 3.42 0l3.58-3.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="6.5" cy="9.5" r=".5" fill="currentColor"/>',
  link2: '<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>',
  // 自動ルビの切り替え（親文字の上にルビの線）
  furigana: '<path d="M8 3h8"/><path d="M6 9h12"/><path d="M12 9v12"/><path d="M9 21h6"/>',
  alignLeft: '<line x1="21" x2="3" y1="6" y2="6"/><line x1="15" x2="3" y1="12" y2="12"/><line x1="17" x2="3" y1="18" y2="18"/>',
  calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>',
  sigma: '<path d="M18 6H7.5l4.244 6L7.5 18H18"/>',
  messageSquare: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>',
  highlighter: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  eraser: '<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
  lasso: '<path d="M7 22a5 5 0 0 1-2-4"/><path d="M7 16.93c.96.43 1.96.74 2.99.91"/><path d="M3.34 14A6.8 6.8 0 0 1 2 10c0-4.42 4.48-8 10-8s10 3.58 10 8-4.48 8-10 8a12 12 0 0 1-3.34-.46"/>',
  stickyNote: '<path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z"/><path d="M15 3v4a2 2 0 0 0 2 2h4"/>',
  squarePen: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>',
  clipboardList: '<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
  crosshair: '<circle cx="12" cy="12" r="10"/><line x1="22" x2="18" y1="12" y2="12"/><line x1="6" x2="2" y1="12" y2="12"/><line x1="12" x2="12" y1="6" y2="2"/><line x1="12" x2="12" y1="22" y2="18"/>',
  save: '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/>',
  folderOpen: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  paperclip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  gitBranch: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  // Phase 1: テンプレート/チャート用アイコン
  barChart2: '<line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/>',
  layoutTemplate: '<rect width="18" height="7" x="3" y="3" rx="1"/><rect width="9" height="7" x="3" y="14" rx="1"/><rect width="5" height="7" x="16" y="14" rx="1"/>',
  lightbulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
  mapPin: '<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>',
  bookOpen: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  package: '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 7.703 4.734a2 2 0 0 0 1.994 0L20.7 7"/><path d="m7.5 4.27 9 5.15"/>',
  skull: '<circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><path d="M8 20v2h8v-2"/><path d="m12.5 17-.5-1-.5 1h1z"/><path d="M16 20a2 2 0 0 0 1.56-3.25 8 8 0 1 0-11.12 0A2 2 0 0 0 8 20"/>',
  alertTriangle: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  rows3: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  layoutDashboard: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
  databaseSearch: '<ellipse cx="12" cy="5.5" rx="9" ry="3.5"/><path d="M3 12a9 3.5 0 0 0 5.16 3.18"/><path d="M3 5.5v13c0 1.93 4.03 3.5 9 3.5"/><path d="M21 5.5v4"/><circle cx="17.5" cy="16.5" r="3.5"/><path d="m21 20-1.5-1.5"/>',
  presentation: '<path d="M2 3h20"/><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3"/><path d="m7 21 5-5 5 5"/>',
  messagesSquare: '<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4c0-1.1.9-2 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>',
  galleryThumbnails: '<rect width="18" height="14" x="3" y="3" rx="2"/><path d="M4 21h1"/><path d="M9 21h1"/><path d="M14 21h1"/><path d="M19 21h1"/>',
  clapperboard: '<path d="M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z"/><path d="m6.2 5.3 3.1 3.9"/><path d="m12.4 3.4 3.1 4"/><path d="M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  // v5.23: アイコン統一で追加
  settings2: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  slidersHorizontal: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  messageCircle: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M8 12h.01"/><path d="M12 12h.01"/><path d="M16 12h.01"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  circleAlert: '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  circleX: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronUp: '<path d="m18 15-6-6-6 6"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  starOff: '<path d="M8.34 8.34 2 9.27l5 4.87L5.82 21 12 17.77 18.18 21l-.59-3.43"/><path d="M18.42 12.76 22 9.27l-6.91-1L12 2l-1.44 2.91"/><line x1="2" x2="22" y1="2" y2="22"/>',
  gripVertical: '<circle cx="9" cy="12" r="1"/><circle cx="9" cy="5" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="15" cy="19" r="1"/>',
  maximize2: '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>',
  minimize2: '<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" x2="21" y1="10" y2="3"/><line x1="3" x2="10" y1="21" y2="14"/>',
  square: '<rect width="18" height="18" x="3" y="3" rx="2"/>',
  circle: '<circle cx="12" cy="12" r="10"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>',
  helpCircle: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" x2="12.01" y1="17" y2="17"/>',
  circleDot: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="1"/>',
  circlePlus: '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>',
  monitor: '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
  ellipsis: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  arrowUpDown: '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  tvMinimal: '<rect width="18" height="14" x="3" y="3" rx="2"/><path d="M4 21h1"/><path d="M9 21h1"/><path d="M14 21h1"/><path d="M19 21h1"/>',
  lockOpen: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  // アイコン整備 v0.5.130（icon-implementation-plan §1）
  bookOpenText: '<path d="M12 7v14"/><path d="M16 12h2"/><path d="M16 8h2"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/><path d="M6 12h2"/><path d="M6 8h2"/>',
  folderDot: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/><circle cx="12" cy="13" r="1"/>',
  folderOpenDot: '<path d="m6 14 1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5c0-1.1.9-2 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2"/><circle cx="14" cy="15" r="1"/>',
  alignHorizontalJustifyStart: '<rect width="6" height="14" x="6" y="5" rx="2"/><rect width="6" height="10" x="16" y="7" rx="2"/><path d="M2 2v20"/>',
  alignHorizontalJustifyCenter: '<rect width="6" height="14" x="2" y="5" rx="2"/><rect width="6" height="10" x="16" y="7" rx="2"/><path d="M12 2v20"/>',
  alignHorizontalJustifyEnd: '<rect width="6" height="14" x="2" y="5" rx="2"/><rect width="6" height="10" x="12" y="7" rx="2"/><path d="M22 2v20"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  arrowUp: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  arrowDown: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
  folderPlus: '<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  // ツールバー統一 v0.5.131 (toolbar-unification-plan §4-2)
  bold: '<path d="M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8"/>',
  italic: '<line x1="19" x2="10" y1="4" y2="4"/><line x1="14" x2="5" y1="20" y2="20"/><line x1="15" x2="9" y1="4" y2="20"/>',
  underline: '<path d="M6 4v6a6 6 0 0 0 12 0V4"/><line x1="4" x2="20" y1="20" y2="20"/>',
  strikethrough: '<path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" x2="20" y1="12" y2="12"/>',
  list: '<line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/>',
  // フォルダパネルの表示形式「リスト・小」（行の詰まったリスト）
  listCompact: '<line x1="8" x2="21" y1="5" y2="5"/><line x1="8" x2="21" y1="9.67" y2="9.67"/><line x1="8" x2="21" y1="14.33" y2="14.33"/><line x1="8" x2="21" y1="19" y2="19"/><line x1="3" x2="3.01" y1="5" y2="5"/><line x1="3" x2="3.01" y1="9.67" y2="9.67"/><line x1="3" x2="3.01" y1="14.33" y2="14.33"/><line x1="3" x2="3.01" y1="19" y2="19"/>',
  listOrdered: '<line x1="10" x2="21" y1="6" y2="6"/><line x1="10" x2="21" y1="12" y2="12"/><line x1="10" x2="21" y1="18" y2="18"/><path d="M4 6h1v4"/><path d="M4 10h2"/><path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/>',
  quote: '<path d="M16 3a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-2v-4a2 2 0 0 1 2-2V5a4 4 0 0 0-4 4v6a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2z"/><path d="M8 3a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6v-4a2 2 0 0 1 2-2V5a4 4 0 0 0-4 4v6a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2z"/>',
  heading: '<path d="M6 12h12"/><path d="M6 20V4"/><path d="M18 20V4"/>',
  wrapText: '<line x1="3" y1="6" x2="21" y2="6"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><polyline points="16 16 14 18 16 20"/><line x1="3" y1="18" x2="10" y2="18"/>',
  calendarPlus: '<path d="M8 2v4"/><path d="M16 2v4"/><path d="M21 13V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8"/><path d="M3 10h18"/><path d="M16 19h6"/><path d="M19 16v6"/>',
  listChecks: '<path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>',
  zoomIn: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>',
  zoomOut: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/>',
  maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
  timer: '<line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/>',
  calendarDays: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="M8 14h.01"/><path d="M12 14h.01"/><path d="M16 14h.01"/><path d="M8 18h.01"/><path d="M12 18h.01"/><path d="M16 18h.01"/>',
  calendarRange: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M3 10h18"/><path d="M8 2v4"/><path d="M17 14h-6"/><path d="M13 18H7"/><path d="M7 14h.01"/><path d="M17 18h.01"/>',
  bookmarkPlus: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/><line x1="12" x2="12" y1="7" y2="13"/><line x1="15" x2="9" y1="10" y2="10"/>',
  clipboardCheck: '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>',
  // 書式系追加 v0.5.147（書字方向・インデント・引用の専用アイコン）
  textAlignStart: '<path d="M15 12H3"/><path d="M17 18H3"/><path d="M21 6H3"/>',
  kanban: '<path d="M6 5v11"/><path d="M12 5v6"/><path d="M18 5v14"/>',
  indentIncrease: '<polyline points="3 8 7 12 3 16"/><line x1="21" x2="11" y1="12" y2="12"/><line x1="21" x2="11" y1="6" y2="6"/><line x1="21" x2="11" y1="18" y2="18"/>',
  textQuote: '<path d="M17 6H3"/><path d="M21 12H8"/><path d="M21 18H8"/><path d="M3 12v6"/>',
  pipette: '<path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"/>',
  // 取り消し・やり直しボタン展開 v0.6.196（undo-redo-toolbar-plan フェーズ1-3）
  undo2: '<path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />',
  redo2: '<path d="m15 14 5-5-5-5" /><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13" />',
  ganttChart: '<path d="M10 6h8" /><path d="M12 16h6" /><path d="M3 3v16a2 2 0 0 0 2 2h16" /><path d="M8 11h7" />',
  workflow: '<rect width="8" height="8" x="3" y="3" rx="2" /><path d="M7 11v4a2 2 0 0 0 2 2h4" /><rect width="8" height="8" x="13" y="13" rx="2" />',
};
// gb-icon-assets.js (hasLucideName) が独自アイコン (page / db / scenario 等) を
// 解決できるよう、curated LUCIDE を window に公開する。これが無いと
// GBIconAssets.render() がテキストフォールバックに落ちてボタンアイコンが壊れる。
if (typeof window !== 'undefined') window.LUCIDE = LUCIDE;

function lucide(name, size) {
  size = size || 14;
  let paths = LUCIDE[name];
  if (paths == null && typeof window !== 'undefined' && window.LUCIDE_FULL) {
    paths = window.LUCIDE_FULL[name];
  }
  paths = paths || '';
  // アイコン名は保存データ（ビュー設定等）から来ることがあるため、属性へは安全な文字だけを書く。
  const safeName = String(name ?? '').replace(/[^A-Za-z0-9_-]/g, '');
  size = String(size).replace(/[^0-9A-Za-z.%]/g, '') || 14;
  return `<svg data-icon="${safeName}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;">${paths}</svg>`;
}

// メニュー選択状態アイコン
function radioMark(selected) {
  return selected ? '<span style="color:var(--accent);">' + lucide('check', 12) + '</span> ' : '　';
}

// サブメニュー展開矢印（▸の代替）
function submenuArrow() {
  return '<span style="float:right;opacity:0.5;margin-left:8px;line-height:1;">' + lucide('chevronRight', 10) + '</span>';
}

const UI_TYPE_ICONS = {
  folder: 'folder',
  database: 'db',
  entity: 'entry',
  page: 'page',
  scenario: 'scenario',
  scriptnote: 'bookOpenText',
  board: 'presentation',
  calendar: 'calendar',
  preview: 'tvMinimal',
  subpanel: 'panelRightDashed',
  detail: 'slidersHorizontal',
  info: 'info',
  information: 'info',
  backlinks: 'fileSymlink',
  'file-theme': 'palette',
  chat: 'messagesSquare',
  tags: 'tag',
  annotation: 'squarePen',
  sticky: 'clipboardList', 'form-app': 'clipboardList',
  map: 'map',
  history: 'history',
  media: 'galleryThumbnails',
  html: 'globe',
  csv: 'table',
  pivot: 'db',
  gallery: 'db',
  kanban: 'db',
  timeline: 'db',
  chart: 'db',
  graph: 'db',
  compare: 'columns',
  outliner: 'folderTree',
  welcome: 'folder',
};

function uiTypeIconName(type) {
  return UI_TYPE_ICONS[type] || '';
}

// 主要アプリツールバー左端のアプリアイコン＝メインメニューボタン（UI共通ルール19「ツールバー」）。
// どのアプリを開いているかを一目で見分けるため、タブ・フォルダツリーと同じ種別アイコンを
// uiTypeIconName() から引き、ツールバーの他のアイコンより大きく出す。押すと、そのアプリの
// メインメニュー（旧☰メニューと同じ項目）を開く。☰ボタンと「フォルダツリーで表示」ボタンは置かない。
const UI_TOOLBAR_APP_ICON_LABELS = {
  database: 'シート',
  page: 'ノート',
  scriptnote: 'シナリオ',
  board: 'ボード',
  calendar: 'スケジュール',
  'form-app': 'フォーム',
  map: 'マップ',
  csv: 'CSV',
  folder: 'フォルダ',
  media: 'ビューワー',
  'quick-memo': 'クイックメモ',
};
const UI_TOOLBAR_APP_ICON_EXTRA = { 'quick-memo': 'notebookPen' };
const UI_TOOLBAR_APP_ICON_SIZE = 24;
// メインメニューボタンは通常サイズのハンバーガーアイコン（2026-12-05 利用者判断。アクセント色の大きなアプリアイコンは履歴値）。
const UI_TOOLBAR_MAIN_MENU_ICON = 'menu';
const UI_TOOLBAR_MAIN_MENU_ICON_SIZE = 16;
const UI_TOOLBAR_MAIN_MENU_TITLE = 'メインメニュー';

function toolbarAppIconName(type) {
  return uiTypeIconName(type) || UI_TOOLBAR_APP_ICON_EXTRA[type] || '';
}

// メインメニューボタンには印（右下の下向き矢印）を付けない（2026-11-24 利用者判断で撤去。不要とのこと）。

function toolbarMainMenuLabel(type) {
  const label = UI_TOOLBAR_APP_ICON_LABELS[String(type ?? '')] || '';
  return label ? `${label}のメインメニュー` : UI_TOOLBAR_MAIN_MENU_TITLE;
}

// options.menu: 旧☰と同じ showToolMenu(event, toolType) を開く種別。省略時は toolType=type。
// options.menu === false の時だけ、操作を持たない目印（role="img"）を返す（現役の呼び出しはない）。
function toolbarAppIconHtml(type, options) {
  const key = String(type ?? '').replace(/[^A-Za-z0-9_-]/g, '');
  const name = toolbarAppIconName(key);
  const svg = name ? lucide(name, UI_TOOLBAR_APP_ICON_SIZE) : '';
  if (options?.menu === false) {
    const label = UI_TOOLBAR_APP_ICON_LABELS[key] || '';
    return `<span class="tb-app-icon" data-app-icon="${key}" role="img" aria-label="${label}">${svg}</span>`;
  }
  const menuType = String(options?.menu || key).replace(/[^A-Za-z0-9_-]/g, '');
  const menuSvg = lucide(UI_TOOLBAR_MAIN_MENU_ICON, UI_TOOLBAR_MAIN_MENU_ICON_SIZE);
  const action = options?.action === false ? '' : ` data-action="showToolMenu(event,'${menuType}')"`;
  return `<button type="button" class="tb-app-icon tb-main-menu-btn tool-menu-btn" data-app-icon="${key}" data-main-menu="${menuType}" data-gb-tooltip-key="toolbar.mainMenu"`
    + ` title="${UI_TOOLBAR_MAIN_MENU_TITLE}" aria-label="${toolbarMainMenuLabel(key)}" aria-haspopup="menu" aria-expanded="false"${action}>${menuSvg}</button>`;
}

// JSで組むツールバー用。onClick を渡すとその処理で開く（マップ・フォームのように部品を渡す場合）。
function toolbarAppIconElement(type, options) {
  const template = document.createElement('template');
  const onClick = typeof options?.onClick === 'function' ? options.onClick : null;
  template.innerHTML = toolbarAppIconHtml(type, onClick ? { ...options, action: false } : options);
  const el = template.content.firstElementChild;
  if (el && onClick) el.addEventListener('click', onClick);
  return el;
}

// 静的HTMLに置いた空の .tb-app-icon を埋める。メインメニューボタン（button）の名前・状態も揃える。
function hydrateToolbarAppIcons(root) {
  const scope = root?.querySelectorAll ? root : document;
  const nodes = [];
  if (scope.matches?.('.tb-app-icon[data-app-icon]')) nodes.push(scope);
  scope.querySelectorAll('.tb-app-icon[data-app-icon]').forEach(el => nodes.push(el));
  nodes.forEach(el => {
    const key = el.getAttribute('data-app-icon') || '';
    if (el.tagName === 'BUTTON') {
      // メインメニューボタンはハンバーガー。旧版のアプリアイコンが入っていれば描き直す（同じ絵なら書かない）。
      if (el.querySelector('svg')?.getAttribute('data-icon') !== UI_TOOLBAR_MAIN_MENU_ICON) {
        el.innerHTML = lucide(UI_TOOLBAR_MAIN_MENU_ICON, UI_TOOLBAR_MAIN_MENU_ICON_SIZE);
      }
    } else if (!el.querySelector('svg')) {
      const name = toolbarAppIconName(key);
      if (name) el.innerHTML = lucide(name, UI_TOOLBAR_APP_ICON_SIZE);
    }
    if (el.tagName === 'BUTTON') {
      // 同じ値でも書くと変更通知が積まれる（あふれ判定等の監視と押し合う）ため、足りない時だけ書く。
      if (!el.classList.contains('tb-main-menu-btn')) el.classList.add('tb-main-menu-btn');
      // 旧版で付けた印が残っていれば取り除く（無ければ何も書かない）。
      el.querySelector('.tb-main-menu-caret')?.remove();
      if (!el.dataset.gbTooltipKey) el.dataset.gbTooltipKey = 'toolbar.mainMenu';
      if (!el.getAttribute('title')) el.setAttribute('title', UI_TOOLBAR_MAIN_MENU_TITLE);
      if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', toolbarMainMenuLabel(key));
      if (!el.hasAttribute('aria-haspopup')) el.setAttribute('aria-haspopup', 'menu');
      if (!el.hasAttribute('aria-expanded')) el.setAttribute('aria-expanded', 'false');
      return;
    }
    if (!el.hasAttribute('role')) el.setAttribute('role', 'img');
    if (!el.getAttribute('aria-label') && UI_TOOLBAR_APP_ICON_LABELS[key]) el.setAttribute('aria-label', UI_TOOLBAR_APP_ICON_LABELS[key]);
  });
}
if (typeof window !== 'undefined') {
  window.toolbarAppIconHtml = toolbarAppIconHtml;
  window.toolbarAppIconElement = toolbarAppIconElement;
  window.toolbarMainMenuLabel = toolbarMainMenuLabel;
  window.hydrateToolbarAppIcons = hydrateToolbarAppIcons;
}

function fileTypeIcon(type, size) {
  const map = {
    image: 'image', video: 'video', audio: 'audio',
    psd: 'brush', clip: 'penTool', '3d': 'box', document: 'fileText',
    archive: 'archive', app: 'settings', unknown: 'fileQuestion',
  };
  return lucide(uiTypeIconName(type) || map[type] || 'fileQuestion', size || 36);
}

function replaceIcons(root) {
  const scope = root?.querySelectorAll ? root : document;
  hydrateToolbarAppIcons(scope);
  scope.querySelectorAll('.ico').forEach(el => {
    const cls = el.className;
    let name = '';
    if (cls.includes('ico-folderTree')) name = 'folderTree';
    else if (cls.includes('ico-folderPen')) name = 'folderPen';
    else if (cls.includes('ico-folderOpen')) name = 'folderOpen';
    else if (cls.includes('ico-folder')) name = 'folder';
    else if (cls.includes('ico-page')) name = 'page';
    else if (cls.includes('ico-db')) name = 'db';
    else if (cls.includes('ico-scenario')) name = 'scenario';
    else if (cls.includes('ico-databaseSearch')) name = 'databaseSearch';
    else if (cls.includes('ico-command')) name = 'command';
    else if (cls.includes('ico-search')) name = 'search';
    else if (cls.includes('ico-bookOpenText')) name = 'bookOpenText';
    else if (cls.includes('ico-book')) name = 'book';
    else if (cls.includes('ico-download')) name = 'download';
    else if (cls.includes('ico-globe')) name = 'globe';
    else if (cls.includes('ico-upload')) name = 'upload';
    else if (cls.includes('ico-board')) name = 'presentation';
    else if (cls.includes('ico-preview') || cls.includes('ico-tvMinimal')) name = 'tvMinimal';
    else if (cls.includes('ico-detail')) name = 'slidersHorizontal';
    else if (cls.includes('ico-info')) name = 'info';
    else if (cls.includes('ico-settings2') || cls.includes('ico-slidersHorizontal')) name = 'slidersHorizontal';
    else if (cls.includes('ico-gear') || cls.includes('ico-settings')) name = 'settings';
    else if (cls.includes('ico-sync')) name = 'sync';
    else if (cls.includes('ico-panelRight')) name = 'panelRight';
    else if (cls.includes('ico-panelLeft')) name = 'panelLeft';
    else if (cls.includes('ico-listCollapse')) name = 'listCollapse';
    // ビューワー残課題修正計画 2026-08-04: 反転2種・回転（ビューワーの左右反転/上下反転/回転ボタン）
    else if (cls.includes('ico-flipHorizontal2')) name = 'flipHorizontal2';
    else if (cls.includes('ico-flipVertical2')) name = 'flipVertical2';
    else if (cls.includes('ico-rotateCw')) name = 'rotateCw';
    else if (cls.includes('ico-layoutGrid')) name = 'layoutDashboard';
    else if (cls.includes('ico-layoutList')) name = 'layoutList';
    else if (cls.includes('ico-externalLink')) name = 'externalLink';
    else if (cls.includes('ico-filter')) name = 'filter';
    else if (cls.includes('ico-copy')) name = 'copy';
    else if (cls.includes('ico-arrowUpDown')) name = 'arrowUpDown';
    else if (cls.includes('ico-arrowUp')) name = 'arrowUp';
    else if (cls.includes('ico-arrowDown')) name = 'arrowDown';
    else if (cls.includes('ico-play')) name = 'play';
    else if (cls.includes('ico-refreshCw')) name = 'refreshCw';
    else if (cls.includes('ico-minus')) name = 'minus';
    else if (cls.includes('ico-columns3') || cls.includes('ico-columns')) name = 'columns';
    else if (cls.includes('ico-clock')) name = 'clock';
    else if (cls.includes('ico-arrowLeftS')) name = 'arrowLeftS';
    else if (cls.includes('ico-arrowRightS')) name = 'arrowRightS';
    else if (cls.includes('ico-pencil')) name = 'pencil';
    else if (cls.includes('ico-highlighter')) name = 'highlighter';
    else if (cls.includes('ico-lasso')) name = 'lasso';
    // ico-squarePen を先に見る（ico-square が前方一致で拾い、アノテートのボタンが四角になっていた。2026-11-27）
    else if (cls.includes('ico-squarePen')) name = 'squarePen';
    else if (cls.includes('ico-square')) name = 'square';
    else if (cls.includes('ico-eraser')) name = 'eraser';
    else if (cls.includes('ico-stickyNote')) name = 'stickyNote';
    else if (cls.includes('ico-clipboardList')) name = 'clipboardList';
    else if (cls.includes('ico-trash2')) name = 'trash2';
    else if (cls.includes('ico-crosshair')) name = 'crosshair';
    else if (cls.includes('ico-save')) name = 'save';
    else if (cls.includes('ico-bot')) name = 'bot';
    else if (cls.includes('ico-users')) name = 'users';
    else if (cls.includes('ico-user')) name = 'user';
    else if (cls.includes('ico-messagesSquare') || cls.includes('ico-messageSquare')) name = 'messagesSquare';
    else if (cls.includes('ico-paperclip')) name = 'paperclip';
    else if (cls.includes('ico-mic')) name = 'mic';
    else if (cls.includes('ico-fileText')) name = 'fileText';
    else if (cls.includes('ico-calendarPlus')) name = 'calendarPlus';
    else if (cls.includes('ico-calendarDays')) name = 'calendarDays';
    else if (cls.includes('ico-calendarRange')) name = 'calendarRange';
    else if (cls.includes('ico-calendarSync')) name = 'calendarSync';
    else if (cls.includes('ico-calendar')) name = 'calendar';
    else if (cls.includes('ico-arrowRight')) name = 'arrowRight';
    else if (cls.includes('ico-arrowLeft')) name = 'arrowLeft';
    else if (cls.includes('ico-filePlus')) name = 'filePlus';
    else if (cls.includes('ico-plus')) name = 'plus';
    else if (cls.includes('ico-eyeOff')) name = 'eyeOff';
    else if (cls.includes('ico-eye')) name = 'eye';
    else if (cls.includes('ico-camera')) name = 'camera';
    else if (cls.includes('ico-gitBranch')) name = 'gitBranch';
    else if (cls.includes('ico-history')) name = 'history';
    else if (cls.includes('ico-x')) name = 'x';
    else if (cls.includes('ico-chevronDown')) name = 'chevronDown';
    else if (cls.includes('ico-chevronRight')) name = 'chevronRight';
    else if (cls.includes('ico-chevronLeft')) name = 'chevronLeft';
    else if (cls.includes('ico-lightbulb')) name = 'lightbulb';
    else if (cls.includes('ico-menu')) name = 'menu';
    else if (cls.includes('ico-checkSquare')) name = 'checkSquare';
    else if (cls.includes('ico-unlock')) name = 'unlock';
    else if (cls.includes('ico-lock')) name = 'lock';
    else if (cls.includes('ico-alignLeft')) name = 'alignLeft';
    else if (cls.includes('ico-helpCircle')) name = 'helpCircle';
    // ツールバー統一 v0.5.131 (toolbar-unification-plan §4-2)
    else if (cls.includes('ico-bold')) name = 'bold';
    else if (cls.includes('ico-italic')) name = 'italic';
    else if (cls.includes('ico-underline')) name = 'underline';
    else if (cls.includes('ico-strikethrough')) name = 'strikethrough';
    else if (cls.includes('ico-listOrdered')) name = 'listOrdered';
    else if (cls.includes('ico-list')) name = 'list';
    else if (cls.includes('ico-quote')) name = 'quote';
    else if (cls.includes('ico-heading')) name = 'heading';
    else if (cls.includes('ico-wrapText')) name = 'wrapText';
    else if (cls.includes('ico-listChecks')) name = 'listChecks';
    else if (cls.includes('ico-zoomIn')) name = 'zoomIn';
    else if (cls.includes('ico-zoomOut')) name = 'zoomOut';
    // ico-maximize2 は ico-maximize の部分文字列一致で全画面アイコンに化けるため、先に判定する
    // （ビューワーのフィットボタン初期表示バグ修正 2026-08-04）
    else if (cls.includes('ico-maximize2')) name = 'maximize2';
    else if (cls.includes('ico-maximize')) name = 'maximize';
    else if (cls.includes('ico-fileCog')) name = 'fileCog';
    else if (cls.includes('ico-timer')) name = 'timer';
    else if (cls.includes('ico-layoutTemplate')) name = 'layoutTemplate';
    else if (cls.includes('ico-rows3')) name = 'rows3';
    else if (cls.includes('ico-bookmarkPlus')) name = 'bookmarkPlus';
    else if (cls.includes('ico-bookmark')) name = 'bookmark';
    else if (cls.includes('ico-clipboardCheck')) name = 'clipboardCheck';
    else if (cls.includes('ico-disc')) name = 'disc';
    else if (cls.includes('ico-funnel')) name = 'funnel';
    else if (cls.includes('ico-scanText')) name = 'scanText';
    else if (cls.includes('ico-textCursorInput')) name = 'textCursorInput';
    else if (cls.includes('ico-type')) name = 'type';
    else if (cls.includes('ico-table')) name = 'table';
    // 右レール タグパネル等のタグアイコン（ico-tags は ico-tag より前に置く）
    else if (cls.includes('ico-tags')) name = 'tags';
    else if (cls.includes('ico-tag')) name = 'tag';
    // v0.5.147 書字方向・インデント・引用
    else if (cls.includes('ico-textAlignStart')) name = 'textAlignStart';
    else if (cls.includes('ico-kanban')) name = 'kanban';
    else if (cls.includes('ico-indentIncrease')) name = 'indentIncrease';
    else if (cls.includes('ico-textQuote')) name = 'textQuote';
    // 取り消し・やり直しボタン展開 v0.6.196
    else if (cls.includes('ico-undo2')) name = 'undo2';
    else if (cls.includes('ico-redo2')) name = 'redo2';
    // 単独アプリパリティ v0.6.200（シナリオ/ボードのエクスポートメニュー用アイコン）
    else if (cls.includes('ico-image')) name = 'image';
    // クイックメモの作成メニュー「動画」(ico-video)が未登録で空アイコンになっていたため追加。
    else if (cls.includes('ico-video')) name = 'video';
    else if (cls.includes('ico-fileCode')) name = 'fileCode';
    else if (cls.includes('ico-clipboardCopy')) name = 'clipboardCopy';
    // 管理者AIの稼働表示とワークスペースチャットの整理 計画 Phase 4: 「管理者AIに依頼」
    // ボタン(ico-terminal)が未登録で常に空アイコンになっていたため追加。
    else if (cls.includes('ico-terminal')) name = 'terminal';
    // ツールバーの自動ルビの切り替え（2026-11-21）
    else if (cls.includes('ico-furigana')) name = 'furigana';
    // 登録漏れで空のままだった3つ（2026-12-18。登録漏れは tests/test_meldex_icon_placeholder_registry.py が検出する）。
    // 短い名前は他の名前の先頭と重なるので、最後に・語の区切りで判定する。
    else if (/(^|\s)ico-gripVertical(\s|$)/.test(cls)) name = 'gripVertical';
    else if (/(^|\s)ico-circleDot(\s|$)/.test(cls)) name = 'circleDot';
    else if (/(^|\s)ico-check(\s|$)/.test(cls)) name = 'check';
    if (name) {
      // ツールバー内のアイコンは 16px に統一 (toolbar-unification-plan §2-2)
      const inToolbar = el.closest('.gb-toolbar, .tb-icon-btn, .tb-text-btn');
      const iconSize = inToolbar ? 16 : 18;
      const html = lucide(name, iconSize);
      // 同じ絵がすでに描かれていれば描き直さない。描き直すと押している最中のボタンの中身が差し替わり、
      // クリックが届かなくなる（オプションの描き直しなどページ全体を対象にした呼び出しで起きていた）。
      if (el._gbIcoHtml === html && el._gbIcoNode && el.firstElementChild === el._gbIcoNode && el.childNodes.length === 1) return;
      el.innerHTML = html;
      el._gbIcoHtml = html;
      el._gbIcoNode = el.firstElementChild;
      // ツールバー外の旧互換アイコンだけインラインサイズを補完する
      if (!inToolbar) {
        el.style.width = '18px';
        el.style.height = '18px';
        el.style.display = 'inline-block';
      }
    }
  });
}

// ============================================================
// テーマ
// ============================================================

// 親ウィンドウ（Meldex）からテーマを継承
function inheritParentTheme() {
  // 親の画面が無い（単独アプリ・本体そのもの）時は受け継ぐものが無い。自分の見た目を全部計算させて
  // 自分へ書き戻すだけになり、単独ビューワーの起動で最初の画像を約20ms遅らせていた（2026-11-27 計測）。
  if (window.parent === window) return;
  try {
    const parentComputed = window.parent.getComputedStyle(window.parent.document.documentElement);
    // --theme-native-os-accent / --ui-accent: 「OSアクセント」の色は本体だけがOSから読むため、ここで渡さないと
    // 埋め込みの画面が AccentColor（ブラウザ既定の明るい青）へ落ちる（2026-11-24）。
    const themeVars = ['--theme-native-os-accent', '--ui-accent', '--ui-accent-fg', '--bg', '--bg2', '--bg3', '--bg4', '--fg', '--fg2', '--accent', '--accent2', '--border', '--red', '--green', '--orange', '--blue', '--selection', '--link-fg', '--page-link-fg', '--ui-header-fg', '--ui-header-bg', '--ui-header-font', '--ui-toolbar-fg', '--ui-toolbar-bg', '--ui-toolbar-font', '--ui-muted-font', '--ui-hover-fg', '--ui-hover-bg', '--ui-fg-strong', '--ui-selection-fg', '--ui-selection-bg', '--ui-range-fill-bg', '--ui-range-track-bg', '--db-th-font', '--db-entity-font', '--db-cell-font'];
    themeVars.forEach(v => {
      const val = parentComputed.getPropertyValue(v).trim();
      if (val) document.documentElement.style.setProperty(v, val);
    });
  } catch(e) { /* cross-origin or same window */ }
}

// テーマをAPI経由で取得（iframe以外の単独起動用）
// テーマは editor-theme-name で管理されているため、meldex-theme-vars は不要
async function loadThemeFromServer() {
  try {
    const manager = window.MeldexThemeManager;
    if (!manager?.applyDefaultTheme) return;
    const themeId = typeof manager.getDefaultThemeId === 'function'
      ? manager.getDefaultThemeId()
      : (localStorage.getItem('meldex-default-theme-id') || localStorage.getItem('editor-theme-name') || '');
    manager.applyDefaultTheme(themeId, { silent: true, preserveStoredThemeUi: true, skipHistory: true });
  } catch (error) {
    try { console.warn('テーマを復元できませんでした', error); } catch {}
  }
}

// 既定テーマと保存値の復元は gb-theme-manager が DOMContentLoaded で
// 一度だけ行う。ここで同じテーマを重ねると全パネルの配色・配置が二度走る。
document.addEventListener('DOMContentLoaded', () => {
  if (window.parent !== window) inheritParentTheme();
  // アイコン置換
  replaceIcons();
});

