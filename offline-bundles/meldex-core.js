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

/* meldex-core.part02.js */
function closeColHeaderMenu() {
  document.querySelectorAll('.gb-context-menu').forEach(el => el.remove());
}

function _normalizeCoreAnnotationOpacity(value, fallback = 1) {
  const opacity = Number(value);
  if (!Number.isFinite(opacity)) return fallback;
  return Math.max(0, Math.min(1, opacity));
}

function _coreAnnotationDistanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  if (!dx && !dy) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function _coreAnnotationElementHit(el, x, y, tolerance = 10) {
  try {
    const point = new DOMPoint(x, y);
    if (typeof el.isPointInStroke === 'function' && el.isPointInStroke(point)) return true;
    if (typeof el.isPointInFill === 'function' && el.isPointInFill(point)) return true;
  } catch {}
  if (el?.tagName?.toLowerCase?.() === 'rect') {
    const rx = Number(el.getAttribute('x')) || 0;
    const ry = Number(el.getAttribute('y')) || 0;
    const rw = Number(el.getAttribute('width')) || 0;
    const rh = Number(el.getAttribute('height')) || 0;
    return x >= rx - tolerance && x <= rx + rw + tolerance && y >= ry - tolerance && y <= ry + rh + tolerance;
  }
  if (typeof el.getTotalLength === 'function' && typeof el.getPointAtLength === 'function') {
    try {
      const total = el.getTotalLength();
      const step = Math.max(4, total / 80);
      for (let pos = 0; pos <= total; pos += step) {
        const a = el.getPointAtLength(pos);
        const b = el.getPointAtLength(Math.min(total, pos + step));
        if (_coreAnnotationDistanceToSegment(x, y, a.x, a.y, b.x, b.y) <= tolerance) return true;
      }
    } catch {}
  }
  const points = (el.getAttribute('points') || '').trim().split(/\s+/)
    .map(pair => pair.split(',').map(Number))
    .filter(pair => Number.isFinite(pair[0]) && Number.isFinite(pair[1]));
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    if (b && _coreAnnotationDistanceToSegment(x, y, a[0], a[1], b[0], b[1]) <= tolerance) return true;
  }
  return false;
}

// ============================================================
// iframe内蔵メモエンジン
// ============================================================

/**
 * initIframeMarkup(): iframe内にメモオーバーレイを設置
 * 親からpostMessageでツール状態を受信し、描画結果を親に送信
 * 親側は ann-markup-sync / ann-markup-save で同期
 */
function initIframeMarkup(scrollContainer, options = {}) {
  const _svgNS = 'http://www.w3.org/2000/svg';
  const _widthDefaults = { pen: 3, marker: 12, eraser: 14 };
  function _loadToolWidths() {
    try {
      const saved = JSON.parse(localStorage.getItem('meldex-ann-tool-widths') || '{}');
      return {
        pen: Math.max(1, Math.min(16, Number(saved.pen) || _widthDefaults.pen)),
        marker: Math.max(4, Math.min(40, Number(saved.marker) || _widthDefaults.marker)),
        eraser: Math.max(4, Math.min(48, Number(saved.eraser) || _widthDefaults.eraser)),
      };
    } catch { return { ..._widthDefaults }; }
  }
  let _ann = { active: false, tool: 'pen', color: '#c48080', opacity: 1, widths: _loadToolWidths(), drawing: false, path: [], pressures: [], targetPath: '', anchor: null };

  // オーバーレイSVG作成
  const host = scrollContainer || document.body;
  const boardWorld = (host?.id === 'bd-canvas' || host?.dataset?.bdRole === 'canvas')
    ? (host.querySelector('[data-bd-role="world"]') || host.querySelector('#bd-world'))
    : null;
  const wrapper = boardWorld || host;
  const boardMode = !!boardWorld || wrapper?.id === 'bd-world' || wrapper?.dataset?.bdRole === 'world';
  if (host._annBridge) { Object.assign(host._annBridge.options || {}, options); return host._annBridge; }
  if (wrapper._annBridge) {
    Object.assign(wrapper._annBridge.options || {}, options);
    if (host !== wrapper) host._annBridge = wrapper._annBridge;
    return wrapper._annBridge;
  }
  wrapper.style.position = wrapper.style.position || 'relative';
  const svg = document.createElementNS(_svgNS, 'svg');
  svg.id = 'iframe-ann-overlay';
  svg.style.touchAction = 'none';
  svg.setAttribute('style', 'position:absolute;left:0;top:0;width:100%;height:100%;z-index:9999;pointer-events:none;overflow:visible;touch-action:none;');
  const hitRect = document.createElementNS(_svgNS, 'rect');
  hitRect.setAttribute('width', '100%'); hitRect.setAttribute('height', '100%');
  hitRect.setAttribute('fill', 'transparent');
  svg.appendChild(hitRect);
  const layer = document.createElementNS(_svgNS, 'g');
  layer.id = 'iframe-ann-layer';
  svg.appendChild(layer);
  const notesLayer = document.createElement('div');
  notesLayer.className = 'ann-note-layer';
  notesLayer.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:visible;z-index:10000;';
  wrapper.appendChild(svg);
  wrapper.appendChild(notesLayer);

  // SVGサイズ更新
  let _surfaceBounds = { left: 0, top: 0, width: 1, height: 1 };
  function _computeSurfaceBounds() {
    if (!boardMode) {
      return {
        left: 0,
        top: 0,
        width: Math.max(wrapper.scrollWidth || 0, wrapper.clientWidth || 0, 1),
        height: Math.max(wrapper.scrollHeight || 0, wrapper.clientHeight || 0, 1),
      };
    }
    const viewportW = Math.max(host.clientWidth || 0, host.offsetWidth || 0, 1);
    const viewportH = Math.max(host.clientHeight || 0, host.offsetHeight || 0, 1);
    const zoom = (typeof bd !== 'undefined') ? Math.max(0.1, bd.zoom || 1) : 1;
    const panX = (typeof bd !== 'undefined') ? (Number(bd.panX) || 0) : 0;
    const panY = (typeof bd !== 'undefined') ? (Number(bd.panY) || 0) : 0;
    let visibleLeft = -panX / zoom;
    let visibleTop = -panY / zoom;
    let visibleRight = visibleLeft + viewportW / zoom;
    let visibleBottom = visibleTop + viewportH / zoom;
    if (typeof host.getBoundingClientRect === 'function') {
      try {
        const r = host.getBoundingClientRect();
        const pts = [
          _boardClientToWorld(r.left, r.top),
          _boardClientToWorld(r.right, r.top),
          _boardClientToWorld(r.right, r.bottom),
          _boardClientToWorld(r.left, r.bottom),
        ].filter(pt => Number.isFinite(pt?.x) && Number.isFinite(pt?.y));
        if (pts.length) {
          visibleLeft = Math.min(...pts.map(pt => pt.x));
          visibleTop = Math.min(...pts.map(pt => pt.y));
          visibleRight = Math.max(...pts.map(pt => pt.x));
          visibleBottom = Math.max(...pts.map(pt => pt.y));
        }
      } catch (_) {}
    }
    // 余白は画面上の大きさで一定にする。ボード上の長さで固定すると、拡大した時に画面の何倍もの面になる。
    const pad = 64 / zoom;
    // 面は見えている範囲だけを覆う。範囲の外の注釈は overflow:visible で描かれ、面は移動・拡大のたびに追従する。
    // ボードの広さ（scrollWidth 等）から決めてはいけない。この面自身がボードの広さに含まれるため、移動・拡大・
    // 回転の1コマごとに余白ぶん大きくなり続け、iPhoneでは二本指で触れただけでページごと落ちていた
    // （2026-12-16 利用者の報告）。
    const left = Math.floor(visibleLeft - pad);
    const top = Math.floor(visibleTop - pad);
    const right = Math.ceil(visibleRight + pad);
    const bottom = Math.ceil(visibleBottom + pad);
    return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
  }
  function _applyNotePosition(note, data) {
    if (!note || !data) return;
    note.style.left = ((Number(data.x) || 0) - _surfaceBounds.left) + 'px';
    note.style.top = ((Number(data.y) || 0) - _surfaceBounds.top) + 'px';
  }
  function _boardClientToWorld(clientX, clientY) {
    const targetCanvas = host || wrapper;
    if (!targetCanvas) return { x: clientX, y: clientY };
    const local = (typeof bdClientToCanvasLocal === 'function')
      ? bdClientToCanvasLocal(clientX, clientY, targetCanvas)
      : (() => {
          const r = targetCanvas.getBoundingClientRect();
          return { x: clientX - r.left, y: clientY - r.top };
        })();
    let lx = local.x;
    let ly = local.y;
    if (typeof bd !== 'undefined' && bd.rotation) {
      const cx = targetCanvas.clientWidth / 2;
      const cy = targetCanvas.clientHeight / 2;
      lx -= cx;
      ly -= cy;
      const rad = -bd.rotation * Math.PI / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rx = lx * cos - ly * sin;
      const ry = lx * sin + ly * cos;
      lx = rx + cx;
      ly = ry + cy;
    }
    const zoom = (typeof bd !== 'undefined') ? Math.max(0.1, bd.zoom || 1) : 1;
    const panX = (typeof bd !== 'undefined') ? (Number(bd.panX) || 0) : 0;
    const panY = (typeof bd !== 'undefined') ? (Number(bd.panY) || 0) : 0;
    return { x: (lx - panX) / zoom, y: (ly - panY) / zoom };
  }
  function _updateSize() {
    _surfaceBounds = _computeSurfaceBounds();
    svg.style.left = _surfaceBounds.left + 'px';
    svg.style.top = _surfaceBounds.top + 'px';
    // 面の実寸は、ボードの倍率に関係なく画面とほぼ同じ大きさに保つ（倍率ぶん小さく作り、逆の倍率で戻す）。
    // 10%表示で見えている範囲をボード上の長さのまま面にすると、画面の約10倍角の面になる。Safariはカードの
    // 濃淡アニメーション等で面を分けて描く時に、縮小前の大きさで画像メモリを確保するため、iPhoneでは
    // パンや拡大の直後にページごと落ちうる（2026-12-16 利用者の報告）。
    const surfaceScale = boardMode && typeof bd !== 'undefined' ? Math.max(0.1, bd.zoom || 1) : 1;
    svg.style.width = (_surfaceBounds.width * surfaceScale) + 'px';
    svg.style.height = (_surfaceBounds.height * surfaceScale) + 'px';
    svg.style.transformOrigin = '0 0';
    svg.style.transform = surfaceScale === 1 ? '' : `scale(${1 / surfaceScale})`;
    svg.setAttribute('viewBox', `${_surfaceBounds.left} ${_surfaceBounds.top} ${_surfaceBounds.width} ${_surfaceBounds.height}`);
    hitRect.setAttribute('x', _surfaceBounds.left);
    hitRect.setAttribute('y', _surfaceBounds.top);
    hitRect.setAttribute('width', _surfaceBounds.width);
    hitRect.setAttribute('height', _surfaceBounds.height);
    notesLayer.style.left = _surfaceBounds.left + 'px';
    notesLayer.style.top = _surfaceBounds.top + 'px';
    // ボードの付箋は左上からの位置だけで置くため、入れ物は大きさを持たせない。
    notesLayer.style.width = boardMode ? '1px' : svg.style.width;
    notesLayer.style.height = boardMode ? '1px' : svg.style.height;
    notesLayer.querySelectorAll('.ann-note-embedded').forEach(note => _applyNotePosition(note, note._annData));
  }
  function syncSurfaceScroll() {
    if (!options.scrollContainer || boardMode) return;
    const sc = options.scrollContainer;
    const transform = `translate(${-sc.scrollLeft}px, ${-sc.scrollTop}px)`;
    layer.style.transform = transform;
    notesLayer.style.transform = transform;
  }
  options.scrollContainer?.addEventListener('scroll', syncSurfaceScroll, { passive: true });
  svg.addEventListener('wheel', event => {
    const sc = options.scrollContainer;
    if (!sc || !_ann.active || event.ctrlKey) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? sc.clientHeight : 1;
    sc.scrollLeft += event.deltaX * unit; sc.scrollTop += event.deltaY * unit;
    event.preventDefault(); event.stopPropagation();
  }, { passive: false });
  syncSurfaceScroll();
  const _resizeObs = new ResizeObserver(_updateSize);
  _resizeObs.observe(wrapper);
  if (host !== wrapper) _resizeObs.observe(host);
  _updateSize();

  // 描画関数
  function _pathD(pts) {
    if (pts.length < 2) return '';
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length; i++) d += ` L ${pts[i][0]} ${pts[i][1]}`;
    return d;
  }

  function _rectData(pts) {
    const a = pts?.[0] || [0, 0], b = pts?.[pts.length - 1] || a;
    const x1 = Number(a[0]) || 0, y1 = Number(a[1]) || 0, x2 = Number(b[0]) || 0, y2 = Number(b[1]) || 0;
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
  }

  function _applyRectEl(el, data, color, opacity, preview) {
    const normalizedOpacity = _normalizeMarkupOpacity(opacity, 1);
    el.setAttribute('x', Number(data?.x) || 0);
    el.setAttribute('y', Number(data?.y) || 0);
    el.setAttribute('width', Math.max(1, Number(data?.width) || 0));
    el.setAttribute('height', Math.max(1, Number(data?.height) || 0));
    el.setAttribute('fill', color);
    el.setAttribute('fill-opacity', String(_annotationFillOpacity(data, normalizedOpacity, preview)));
    el.setAttribute('stroke', color);
    el.setAttribute('stroke-width', '1');
    el.setAttribute('stroke-opacity', String(normalizedOpacity));
    if (preview) el.setAttribute('stroke-dasharray', '4,4');
    else el.removeAttribute('stroke-dasharray');
    return el;
  }

  function _toLocalCoords(clientX, clientY) {
    if (boardMode) {
      return _boardClientToWorld(clientX, clientY);
    }
    const r = wrapper.getBoundingClientRect();
    const sc = options.scrollContainer || wrapper;
    const uiZoom = options.localSurface && typeof _annotationUiZoom === 'function' ? _annotationUiZoom() : 1;
    return { x: (clientX - r.left) / uiZoom + sc.scrollLeft, y: (clientY - r.top) / uiZoom + sc.scrollTop };
  }

  function _elementTransformOrigin(el) {
    const style = getComputedStyle(el);
    const parts = String(style.transformOrigin || '0 0').split(/\s+/);
    return {
      x: Number.parseFloat(parts[0]) || 0,
      y: Number.parseFloat(parts[1]) || 0,
      matrix: style.transform && style.transform !== 'none' ? new DOMMatrix(style.transform) : new DOMMatrix(),
    };
  }

  function _elementLocalToBoardWorld(el, point) {
    let x = Number(point?.[0]) || 0;
    let y = Number(point?.[1]) || 0;
    let current = el;
    let depth = 0;
    while (current && current !== wrapper && current.nodeType === 1 && depth < 64) {
      const transform = _elementTransformOrigin(current);
      const transformed = new DOMPoint(x - transform.x, y - transform.y).matrixTransform(transform.matrix);
      x = transformed.x + transform.x + (Number(current.offsetLeft) || 0);
      y = transformed.y + transform.y + (Number(current.offsetTop) || 0);
      current = current.offsetParent;
      depth += 1;
    }
    return [x, y];
  }

  function _boardWorldToElementLocal(el, point) {
    const chain = [];
    let current = el;
    let depth = 0;
    while (current && current !== wrapper && current.nodeType === 1 && depth < 64) {
      chain.push(current);
      current = current.offsetParent;
      depth += 1;
    }
    let x = Number(point?.[0]) || 0;
    let y = Number(point?.[1]) || 0;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const item = chain[i];
      x -= Number(item.offsetLeft) || 0;
      y -= Number(item.offsetTop) || 0;
      const transform = _elementTransformOrigin(item);
      let inverse;
      try { inverse = transform.matrix.inverse(); } catch { inverse = new DOMMatrix(); }
      const transformed = new DOMPoint(x - transform.x, y - transform.y).matrixTransform(inverse);
      x = transformed.x + transform.x;
      y = transformed.y + transform.y;
    }
    return [x, y];
  }

  function _boardAnnotationNode(anchor) {
    if (!boardMode || !anchor?.nodeId) return null;
    const el = document.getElementById('bdn-' + anchor.nodeId);
    if (!el || !el.isConnected) return null;
    return el;
  }

  function _annotationAnchorAt(clientX, clientY, worldPoint) {
    if (!boardMode) return null;
    const hit = document.elementsFromPoint(clientX, clientY)
      .find(el => el?.closest?.('.bd-node') && !el.closest?.('#iframe-ann-overlay,.ann-note-layer'));
    const nodeEl = hit?.closest?.('.bd-node');
    const nodeId = nodeEl?.dataset?.cardId || nodeEl?.id?.replace(/^bdn-/, '') || '';
    if (!nodeEl || !nodeId) return null;
    const width = Math.max(1, nodeEl.offsetWidth || 0);
    const height = Math.max(1, nodeEl.offsetHeight || 0);
    const local = _boardWorldToElementLocal(nodeEl, [worldPoint.x, worldPoint.y]);
    if (local[0] < 0 || local[1] < 0 || local[0] > width || local[1] > height) return null;
    const imageEl = nodeEl.querySelector?.('.bd-img');
    const imageRect = imageEl?.getBoundingClientRect?.();
    const insideImage = !!imageRect
      && clientX >= imageRect.left && clientX <= imageRect.right
      && clientY >= imageRect.top && clientY <= imageRect.bottom;
    return {
      data: {
        version: 1,
        kind: 'board-node',
        nodeId,
        subject: insideImage ? 'image' : 'card',
        baseWidth: width,
        baseHeight: height,
        geometrySpace: 'local',
      },
      nodeEl,
    };
  }

  function _annotationPointToLocal(anchor, point) {
    const nodeEl = _boardAnnotationNode(anchor);
    if (!nodeEl) return [Number(point?.[0]) || 0, Number(point?.[1]) || 0];
    const current = _boardWorldToElementLocal(nodeEl, point);
    const scaleX = Math.max(0.0001, (nodeEl.offsetWidth || anchor.baseWidth || 1) / Math.max(1, anchor.baseWidth || 1));
    const scaleY = Math.max(0.0001, (nodeEl.offsetHeight || anchor.baseHeight || 1) / Math.max(1, anchor.baseHeight || 1));
    return [current[0] / scaleX, current[1] / scaleY];
  }

  function _annotationPointToWorld(anchor, point) {
    const nodeEl = _boardAnnotationNode(anchor);
    if (!nodeEl) return [Number(point?.[0]) || 0, Number(point?.[1]) || 0];
    const scaleX = (nodeEl.offsetWidth || anchor.baseWidth || 1) / Math.max(1, anchor.baseWidth || 1);
    const scaleY = (nodeEl.offsetHeight || anchor.baseHeight || 1) / Math.max(1, anchor.baseHeight || 1);
    return _elementLocalToBoardWorld(nodeEl, [
      (Number(point?.[0]) || 0) * scaleX,
      (Number(point?.[1]) || 0) * scaleY,
    ]);
  }

  function _annotationAnchorScale(anchor) {
    const nodeEl = _boardAnnotationNode(anchor);
    if (!nodeEl) return 1;
    const scaleX = (nodeEl.offsetWidth || anchor.baseWidth || 1) / Math.max(1, anchor.baseWidth || 1);
    const scaleY = (nodeEl.offsetHeight || anchor.baseHeight || 1) / Math.max(1, anchor.baseHeight || 1);
    return Math.sqrt(Math.abs(scaleX * scaleY));
  }

  function _anchoredRectPoints(data) {
    const x = Number(data?.x) || 0;
    const y = Number(data?.y) || 0;
    const width = Number(data?.width) || 0;
    const height = Number(data?.height) || 0;
    return [[x, y], [x + width, y], [x + width, y + height], [x, y + height]];
  }

  function _anchoredWorldPoints(type, data) {
    const localPoints = type === 'rect' ? _anchoredRectPoints(data) : (Array.isArray(data?.points) ? data.points : []);
    return localPoints.map(point => _annotationPointToWorld(data.anchor, point));
  }

  function _parentMessageTargetOrigin() {
    try {
      const origin = window.location?.origin || '';
      return origin && origin !== 'null' ? origin : '*';
    } catch {
      return '*';
    }
  }

  function _postToParent(message) {
    if (typeof window !== 'undefined' && window.parent) window.parent.postMessage(message, _parentMessageTargetOrigin());
  }

  function _drawWidth(tool, pressures, width) {
    const normalized = tool === 'stroke' ? 'pen' : tool;
    const base = Math.max(1, Number(width) || _ann.widths?.[normalized] || _widthDefaults[normalized] || 3);
    if (normalized === 'pen' && Array.isArray(pressures) && pressures.length) {
      const avg = pressures.reduce((a, b) => a + (Number(b) || 0), 0) / pressures.length;
      return Math.max(1, base * (0.5 + Math.max(0, Math.min(1, avg))));
    }
    return base;
  }

  function _normalizeMarkupOpacity(value, fallback = 1) {
    return _normalizeCoreAnnotationOpacity(value, fallback);
  }

  let _annLastSaveFailureAt = 0;
  function _reportMarkupSaveFailure(error, message = 'アノテートの保存に失敗しました') {
    const now = Date.now();
    if (typeof showStatus === 'function' && now - _annLastSaveFailureAt > 1500) {
      showStatus(message, true);
      _annLastSaveFailureAt = now;
    }
    try { console.warn(message, error); } catch {}
  }

  function _markupElementHit(el, x, y, tolerance = 10) {
    return _coreAnnotationElementHit(el, x, y, tolerance);
  }

  function _safeAnnotationHtml(html) {
    if (typeof _sanitizeAnnotationHtml === 'function') return _sanitizeAnnotationHtml(html);
    const template = document.createElement('template');
    template.innerHTML = html || '';
    template.content.querySelectorAll('script,style,iframe,object,embed').forEach(el => el.remove());
    template.content.querySelectorAll('*').forEach(el => {
      [...el.attributes].forEach(attr => {
        if (/^on/i.test(attr.name) || attr.name === 'href' || attr.name === 'src') el.removeAttribute(attr.name);
      });
    });
    return template.innerHTML;
  }

  function _parseMarkupAnnotationData(item, message = '一部のアノテートデータを読み込めませんでした') {
    const raw = item?.data;
    if (raw == null || raw === '') return {};
    if (typeof raw !== 'string') return raw || {};
    try {
      return JSON.parse(raw) || {};
    } catch (error) {
      _reportMarkupSaveFailure(error, message);
      return null;
    }
  }

  function _annotationUser() {
    if (typeof getUsername === 'function') return getUsername();
    try { return JSON.parse(localStorage.getItem('meldex-user') || '{}').name || 'anonymous'; }
    catch { return 'anonymous'; }
  }

  const pendingWrites = new Set();
  const pendingNoteSaves = new Set();
  async function flushMarkupWrites() {
    while (pendingNoteSaves.size || pendingWrites.size) {
      for (const commit of [...pendingNoteSaves]) commit();
      if (pendingWrites.size) await Promise.allSettled([...pendingWrites]);
    }
  }
  function _saveBoardAnnotation(payload, onSaved, onError) {
    if ((!boardMode && !options.localSurface) || typeof apiPost !== 'function') return false;
    options.onMutation?.();
    const historyScope = options.historyScope?.();
    const saving = apiPost('/annotations', payload).then(async (res) => {
      if (res?.id && typeof _pushAnnotationCreateHistory === 'function') {
        const label = payload?.shape === 'sticky' || payload?.type === 'comment' ? 'アノテート: 付箋追加' : 'アノテート: 描画追加';
        await _pushAnnotationCreateHistory(res.id, label, payload?.target_path || _ann.targetPath, historyScope).catch(() => {});
      }
      options.onMutation?.();
      onSaved?.(res);
    }).catch((error) => {
      _reportMarkupSaveFailure(error);
      onError?.(error);
    }).finally(() => pendingWrites.delete(saving));
    pendingWrites.add(saving);
    return true;
  }

  function _updateBoardAnnotation(annId, payload, onSaved, onError) {
    if ((!boardMode && !options.localSurface) || !annId || typeof apiPut !== 'function') return false;
    options.onMutation?.();
    const handleSaved = (res) => { options.onMutation?.(); onSaved?.(res); };
    const handleError = (error) => {
      _reportMarkupSaveFailure(error);
      onError?.(error);
    };
    if (typeof _putAnnotationWithHistory === 'function') {
      const label = Object.prototype.hasOwnProperty.call(payload || {}, 'color') ? 'アノテート: 色変更' : 'アノテート: 付箋更新';
      const saving = Promise.resolve(_putAnnotationWithHistory(annId, payload, label, annId, options.historyScope?.())).then(handleSaved).catch(handleError).finally(() => pendingWrites.delete(saving));
      pendingWrites.add(saving);
    } else {
      const saving = apiPut('/annotations/' + encodeURIComponent(annId), payload).then(handleSaved).catch(handleError).finally(() => pendingWrites.delete(saving));
      pendingWrites.add(saving);
    }
    return true;
  }

  function _deleteBoardAnnotation(annId, onDeleted, onError) {
    if ((!boardMode && !options.localSurface) || !annId || typeof apiDelete !== 'function') return false;
    options.onMutation?.();
    const historyScope = options.historyScope?.();
    const saving = (async () => {
      const before = typeof _fetchAnnotationHistoryRow === 'function'
        ? await _fetchAnnotationHistoryRow(annId).catch(() => null)
        : null;
      await apiDelete('/annotations/' + encodeURIComponent(annId));
      if (typeof _pushAnnotationHistory === 'function') _pushAnnotationHistory('アノテート: 削除', before, null, annId, historyScope);
      options.onMutation?.();
      onDeleted?.();
    })().catch((error) => {
      _reportMarkupSaveFailure(error, 'アノテートを削除できませんでした');
      onError?.(error);
    }).finally(() => pendingWrites.delete(saving));
    pendingWrites.add(saving);
    return true;
  }

  function _noteText(editor) {
    return (editor?.innerText || '').replace(/\u00a0/g, ' ').trimEnd();
  }

  function _notePayload(data, editor, note) {
    return {
      ...data,
      text: _noteText(editor),
      html: _safeAnnotationHtml(editor?.innerHTML || ''),
      width: Math.max(120, Math.round(note.offsetWidth || data.width || 180)),
      height: Math.max(60, Math.round(note.offsetHeight || data.height || 100)),
    };
  }

  function _applyNoteColor(note, color) {
    const next = color || '#c48080';
    note.style.background = next;
    note.style.setProperty('--ann-note-color', next);
    note.style.setProperty('--ann-note-scroll-thumb', `color-mix(in srgb, ${next} 72%, var(--bg) 28%)`);
    note.style.setProperty('--ann-note-scroll-track', `color-mix(in srgb, ${next} 22%, transparent)`);
  }

  function _userIconHtml(username) {
    if (typeof getUserAvatarHtml === 'function') return getUserAvatarHtml(username || 'anonymous', 16);
    return typeof lucide === 'function' ? lucide('userRound', 12) : esc((username || '?').charAt(0).toUpperCase());
  }

  function _syncNoteInteractivity() {
    notesLayer.style.pointerEvents = 'none';
    notesLayer.querySelectorAll('.ann-note').forEach(note => {
      note.style.pointerEvents = _ann.active ? 'auto' : 'none';
    });
  }

  function _confirmEmbeddedNoteDelete(onOk) {
    if ((boardMode || options.localSurface) && typeof _putAnnotationWithHistory === 'function') {
      onOk?.();
      return;
    }
    const message = 'この付箋を削除しますか？';
    if (typeof showConfirmDialog === 'function') {
      showConfirmDialog(message, onOk);
      return;
    }
    if (typeof window.confirm !== 'function' || window.confirm(message)) onOk?.();
  }

  function _normalizeEmbeddedNoteIcon(button, size) {
    const svgIcon = button?.querySelector?.('svg');
    if (!svgIcon) return;
    svgIcon.setAttribute('width', String(size));
    svgIcon.setAttribute('height', String(size));
    svgIcon.style.width = size + 'px';
    svgIcon.style.height = size + 'px';
    svgIcon.style.display = 'block';
    svgIcon.style.flex = '0 0 ' + size + 'px';
  }

  function _createNoteEditor(data, scheduleSave, noteId) {
    const editor = document.createElement('div');
    editor.className = 'ann-note-editor';
    editor.contentEditable = 'true';
    if (noteId) editor.dataset.e2eId = `embedded-annotation-note-${noteId}-editor`;
    editor.setAttribute('role', 'textbox');
    editor.setAttribute('aria-multiline', 'true');
    if (data.html) editor.innerHTML = _safeAnnotationHtml(data.html);
    else editor.textContent = data.text || '';
    editor.addEventListener('input', scheduleSave);
    editor.addEventListener('blur', scheduleSave);
    editor.addEventListener('mouseup', () => _scheduleNoteSelectionPopup(editor, scheduleSave));
    editor.addEventListener('pointerup', () => _scheduleNoteSelectionPopup(editor, scheduleSave));
    editor.addEventListener('keyup', (event) => {
      if (event.shiftKey || ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'a', 'A'].includes(event.key)) {
        _scheduleNoteSelectionPopup(editor, scheduleSave);
      }
    });
    return editor;
  }

  let _noteSelectionPopupTimer = 0;

  function _scheduleNoteSelectionPopup(editor, scheduleSave) {
    clearTimeout(_noteSelectionPopupTimer);
    _noteSelectionPopupTimer = window.setTimeout(() => _showNoteSelectionPopup(editor, scheduleSave), 40);
  }

  function _noteSelectionRange(editor) {
    const selection = window.getSelection?.();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const root = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
    if (!root || !editor.contains(root)) return null;
    const rects = Array.from(range.getClientRects()).filter(rect => rect.width || rect.height);
    const rect = rects[0] || range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return null;
    return { range, rect };
  }

  function _restoreNoteSelection(range) {
    const selection = window.getSelection?.();
    if (!selection || !range) return;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function _noteSelectionValues(range) {
    let el = range?.startContainer || null;
    if (el && el.nodeType !== Node.ELEMENT_NODE) el = el.parentElement;
    const computed = el ? getComputedStyle(el) : null;
    const queryState = command => {
      try { return !!document.queryCommandState(command); } catch { return false; }
    };
    const queryValue = command => {
      try { return document.queryCommandValue(command) || ''; } catch { return ''; }
    };
    const fontWeight = computed?.fontWeight || '';
    return {
      textColor: queryValue('foreColor') || computed?.color || '',
      fontSize: parseInt(computed?.fontSize || '', 10) || '',
      fontFamily: computed?.fontFamily || '',
      fontWeight: queryState('bold') || fontWeight === 'bold' || Number(fontWeight) >= 600 ? 'bold' : '',
      fontStyle: queryState('italic') || computed?.fontStyle === 'italic' ? 'italic' : '',
      bgColor: computed && !/rgba?\(0,\s*0,\s*0,\s*0\)|transparent/i.test(computed.backgroundColor || '') ? computed.backgroundColor : '',
      leftAccent: /inset/i.test(computed?.boxShadow || ''),
      accentColor: computed?.textDecorationColor || '',
      underline: queryState('underline') || /underline/.test(computed?.textDecorationLine || computed?.textDecoration || ''),
      strike: queryState('strikeThrough') || /line-through/.test(computed?.textDecorationLine || computed?.textDecoration || ''),
    };
  }

  function _setNoteCommandState(command, enabled) {
    try {
      const current = !!document.queryCommandState(command);
      if (current !== !!enabled && typeof document.execCommand === 'function') document.execCommand(command, false, null);
    } catch {}
  }

  function _wrapNoteSelectionStyle(styles) {
    const selection = window.getSelection?.();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const entries = Object.entries(styles || {});
    const clearKeys = entries.filter(([, value]) => value === '').map(([key]) => key);
    if (clearKeys.length) _clearNoteSelectionStyles(range, clearKeys);
    const setEntries = entries.filter(([, value]) => value != null && value !== '');
    if (!setEntries.length) return;
    const span = document.createElement('span');
    setEntries.forEach(([key, value]) => { span.style[key] = value; });
    if (!span.getAttribute('style')) return;
    try {
      range.surroundContents(span);
    } catch {
      const fragment = range.extractContents();
      span.appendChild(fragment);
      range.insertNode(span);
    }
    const nextRange = document.createRange();
    nextRange.selectNodeContents(span);
    selection.removeAllRanges();
    selection.addRange(nextRange);
  }

  function _clearNoteSelectionStyles(range, styleKeys) {
    if (!range || !styleKeys?.length) return;
    const roots = new Set();
    const addElement = (node) => {
      const el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
      if (el) roots.add(el);
    };
    addElement(range.startContainer);
    addElement(range.endContainer);
    const common = range.commonAncestorContainer?.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer
      : range.commonAncestorContainer?.parentElement;
    if (common) {
      const walker = document.createTreeWalker(common, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.currentNode; el; el = walker.nextNode()) {
        try {
          if (range.intersectsNode(el)) roots.add(el);
        } catch {}
      }
    }
    roots.forEach(el => {
      styleKeys.forEach(key => {
        try { el.style[key] = ''; } catch {}
      });
      if (!el.getAttribute('style')) el.removeAttribute('style');
    });
  }

  function _applyNoteSelectionFormat(range, prop, value) {
    _restoreNoteSelection(range);
    if (prop === 'fontWeight') _setNoteCommandState('bold', value === 'bold');
    else if (prop === 'fontStyle') _setNoteCommandState('italic', value === 'italic');
    else if (prop === 'underline') _setNoteCommandState('underline', !!value);
    else if (prop === 'strike') _setNoteCommandState('strikeThrough', !!value);
    else if (prop === 'textColor') { try { document.execCommand('foreColor', false, value || '#333333'); } catch {} }
    else if (prop === 'bgColor') _wrapNoteSelectionStyle({ backgroundColor: value || '' });
    else if (prop === 'leftAccent') _wrapNoteSelectionStyle(value ? { boxShadow: 'inset 3px 0 0 currentColor', paddingLeft: '6px' } : { boxShadow: '', paddingLeft: '' });
    else if (prop === 'accentColor') _wrapNoteSelectionStyle({ textDecorationColor: value || '' });
    else if (prop === 'fontSize') {
      const size = Number(value);
      if (Number.isFinite(size) && size > 0) _wrapNoteSelectionStyle({ fontSize: Math.max(8, Math.min(96, size)) + 'px' });
    } else if (prop === 'fontFamily' && value) {
      _wrapNoteSelectionStyle({ fontFamily: value });
    }
  }

  function _showNoteSelectionPopup(editor, scheduleSave) {
    if (typeof openFormatPopup !== 'function') return;
    const info = _noteSelectionRange(editor);
    if (!info) return;
    const savedRange = info.range.cloneRange();
    const anchor = { getBoundingClientRect: () => info.rect };
    const values = _noteSelectionValues(info.range);
    // 文字色スウォッチのコントラスト背景に付箋本体の色 (--ann-note-color) を渡す。
    const noteEl = editor.closest?.('.ann-note');
    const noteColor = noteEl
      ? (noteEl.style.getPropertyValue('--ann-note-color')
         || noteEl.style.backgroundColor
         || getComputedStyle(noteEl).backgroundColor
         || '').trim()
      : '';
    if (noteColor) values.bgColor = noteColor;
    openFormatPopup(anchor, {
      positionAnchor: anchor,
      className: 'gb-fmt-popup--annotation-note',
      fields: ['textColor', 'fontSize', 'fontFamily', 'bold', 'italic', 'bgColor', 'leftAccent', 'accentColor', 'strike', 'underline'],
      values,
      onChange(prop, value) {
        _applyNoteSelectionFormat(savedRange, prop, value);
        scheduleSave();
      },
    });
  }

  function _installNoteResize(note, data, persist) {
    ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].forEach(dir => {
      const handle = document.createElement('span');
      handle.className = 'ann-note-resize-handle';
      handle.dataset.dir = dir;
      handle.addEventListener('pointerdown', (e) => {
        if (!_ann.active) return;
        e.preventDefault();
        e.stopPropagation();
        note.classList.add('ann-note-selected');
        const startPt = _toLocalCoords(e.clientX, e.clientY);
        const start = { x: startPt.x, y: startPt.y, left: note.offsetLeft, top: note.offsetTop, width: note.offsetWidth, height: note.offsetHeight };
        const minW = 120, minH = 60;
        const onMove = (ev) => {
          const pt = _toLocalCoords(ev.clientX, ev.clientY);
          const dx = pt.x - start.x;
          const dy = pt.y - start.y;
          let left = start.left, top = start.top, width = start.width, height = start.height;
          if (dir.includes('e')) width = start.width + dx;
          if (dir.includes('s')) height = start.height + dy;
          if (dir.includes('w')) { width = start.width - dx; left = start.left + dx; }
          if (dir.includes('n')) { height = start.height - dy; top = start.top + dy; }
          if (width < minW) { if (dir.includes('w')) left -= minW - width; width = minW; }
          if (height < minH) { if (dir.includes('n')) top -= minH - height; height = minH; }
          note.style.left = left + 'px';
          note.style.top = top + 'px';
          note.style.width = width + 'px';
          note.style.height = height + 'px';
          data.x = left + _surfaceBounds.left;
          data.y = top + _surfaceBounds.top;
          data.width = Math.max(minW, Math.round(width));
          data.height = Math.max(minH, Math.round(height));
        };
        const onUp = () => {
          document.removeEventListener('pointermove', onMove);
          document.removeEventListener('pointerup', onUp);
          data.width = Math.max(minW, Math.round(note.offsetWidth));
          data.height = Math.max(minH, Math.round(note.offsetHeight));
          persist();
        };
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
      });
      note.appendChild(handle);
    });
  }

  function _isEmbeddedStandaloneNoteItem(item, data) {
    if (!item || data?.deleted) return false;
    const type = String(item.type || '');
    const shape = String(item.shape || data?.shape || '');
    const hasPosition = data && (data.x != null || data.y != null || data.width != null || data.height != null);
    if (type === 'comment') {
      return shape === 'sticky' || data?.noteType === 'sticky' || hasPosition;
    }
    return type === 'note' || type === 'sticky';
  }

  function _renderNote(item, data) {
    if (!data) return null;
    const note = document.createElement('div');
    note.className = 'ann-note ann-note-embedded ' + (item.shape || 'sticky');
    note.dataset.annId = item.id || '';
    note._annData = data;
    _applyNotePosition(note, data);
    note.style.width = (data.width || 180) + 'px';
    note.style.height = (data.height || 100) + 'px';
    _applyNoteColor(note, item.color || '#c48080');
    note.style.opacity = item.opacity ?? 1;
    note.style.pointerEvents = _ann.active ? 'auto' : 'none';
    note.addEventListener('pointerdown', (e) => {
      // 右クリック/中クリックが bd-canvas の pointerdown ハンドラまで伝播すると
      // ボード側の右クリックメニュー (bdContextMenu) が付箋メニューと重なって
      // 出てしまうため、付箋内のポインター押下は親へ伝播させない。
      if (e.button !== 0) e.stopPropagation();
      notesLayer.querySelectorAll('.ann-note-selected').forEach(el => el.classList.remove('ann-note-selected'));
      note.classList.add('ann-note-selected');
    });

    const header = document.createElement('div');
    header.className = 'ann-note-header';
    const dateStr = item.created ? String(item.created).substring(0, 16).replace('T', ' ') : '';
    const displayUser = (item.user && item.user !== 'anonymous') ? item.user : (data.user || (typeof getUsername === 'function' ? getUsername() : item.user || 'anonymous'));
    const headerLabel = document.createElement('span');
    headerLabel.className = 'ann-note-user';
    const userIcon = document.createElement('span');
    userIcon.className = 'ann-user-icon';
    userIcon.innerHTML = _userIconHtml(displayUser);
    const userText = document.createElement('span');
    userText.className = 'ann-user-name';
    userText.textContent = `${displayUser || ''}${dateStr ? ' ' + dateStr : ''}`.trim();
    const actions = document.createElement('div');
    actions.className = 'ann-note-actions';
    headerLabel.appendChild(userIcon);
    headerLabel.appendChild(userText);
    header.appendChild(headerLabel);
    header.appendChild(actions);
    note.tabIndex = -1;
    note.setAttribute('aria-haspopup', 'menu');
    note.appendChild(header);

    let saveTimer = null;
    let editor = null;
    // Blur and a tail drag can flush the same draft. A rejected draft must remain retryable.
    let submitted = options.localSurface ? JSON.stringify(data) : null;
    let confirmed = submitted;
    let submissionId = 0, confirmedId = 0;
    const tailState = value => JSON.stringify([value.tail, value.tailX, value.tailY]);
    const persist = () => {
      const next = _notePayload(data, editor, note);
      Object.assign(data, next);
      if ((boardMode || options.localSurface) && String(item.id || '').startsWith('pending-note-')) {
        item._pendingData = next;
        return;
      }
      if (options.localSurface && item.id && typeof apiPut === 'function') {
        const snapshot = JSON.stringify(next);
        if (snapshot === submitted) return;
        submitted = snapshot;
        const id = ++submissionId;
        _updateBoardAnnotation(item.id, { data: next }, () => {
          if (id > confirmedId) { confirmedId = id; confirmed = snapshot; }
        }, () => {
          if (id !== submissionId) return;
          submitted = null;
          // Roll back only this gesture. Keep later edits, including a drag in progress,
          // and redraw without calling persist again or adding an undo entry.
          if (!note.isConnected || note._annTailCtx?.data !== data) return;
          const saved = JSON.parse(confirmed);
          const current = tailState(data);
          if (current === tailState(saved) || current !== tailState(JSON.parse(snapshot))) return;
          if (saved.tail) AnnotationStickyTail.setTail(note, saved.tail, () => {});
          else AnnotationStickyTail.removeTail(note, () => {});
          for (const key of ['tailX', 'tailY']) {
            if (Object.prototype.hasOwnProperty.call(saved, key)) data[key] = saved[key];
          }
        });
        return;
      }
      if (_updateBoardAnnotation(item.id, { data: next })) return;
      _postToParent({ type: 'ann-update-note', annId: item.id, data: next });
    };
    const flushNoteSave = () => {
      clearTimeout(saveTimer);
      saveTimer = null;
      pendingNoteSaves.delete(flushNoteSave);
      persist();
    };
    const scheduleSave = () => {
      clearTimeout(saveTimer);
      pendingNoteSaves.add(flushNoteSave);
      saveTimer = setTimeout(flushNoteSave, 400);
    };
    editor = _createNoteEditor(data, scheduleSave, item.id);
    note.appendChild(editor);

    let dragState = null;
    const onHeaderDragMove = (e) => {
      if (!dragState) return;
      e.preventDefault();
      const pt = _toLocalCoords(e.clientX, e.clientY);
      data.x = dragState.x + (pt.x - dragState.startX);
      data.y = dragState.y + (pt.y - dragState.startY);
      _applyNotePosition(note, data);
    };
    const onHeaderDragEnd = () => {
      if (!dragState) return;
      dragState = null;
      document.removeEventListener('pointermove', onHeaderDragMove);
      document.removeEventListener('pointerup', onHeaderDragEnd);
      document.removeEventListener('pointercancel', onHeaderDragEnd);
      persist();
    };
    header.addEventListener('pointerdown', (e) => {
      // メニュー (…) ボタン上ではドラッグ開始しない
      if (!_ann.active || e.target.closest('button,.ann-note-resize-handle,.gb-fmt-popup')) return;
      e.preventDefault();
      e.stopPropagation();
      const pt = _toLocalCoords(e.clientX, e.clientY);
      dragState = { startX: pt.x, startY: pt.y, x: data.x || 0, y: data.y || 0 };
      document.addEventListener('pointermove', onHeaderDragMove, { passive: false });
      document.addEventListener('pointerup', onHeaderDragEnd);
      document.addEventListener('pointercancel', onHeaderDragEnd);
    });
    _installNoteResize(note, data, persist);
    if (typeof AnnotationStickyTail !== 'undefined') {
      AnnotationStickyTail.install(note, { data, persist, getColor: () => item.color || '#c48080' });
      // Installation may normalize legacy tailX/tailY into a drawable tail.
      if (options.localSurface && data.tail) confirmed = JSON.stringify(data);
    }

    const _deleteEmbeddedNote = () => {
      const payload = _notePayload(data, editor, note);
      payload.deleted = true;
      payload.deletedAt = new Date().toISOString();
      if ((boardMode || options.localSurface) && String(item.id || '').startsWith('pending-note-')) {
        item._pendingData = payload;
        note.remove();
        return;
      }
      if (_updateBoardAnnotation(item.id, { data: payload }, () => note.remove())) return;
      note.remove();
      _postToParent({ type: 'ann-delete-note', annId: item.id, data: payload });
    };

    // 右クリックメニュー (色変更 / フキダシしっぽ / 削除)
    function _showEmbeddedNoteContextMenu(ev) {
      ev?.preventDefault?.();
      ev?.stopPropagation?.();
      document.querySelectorAll('._note-ctx-menu').forEach(m => m.remove());
      const restoreTarget = ev?.currentTarget instanceof HTMLElement ? ev.currentTarget : null;
      const fallbackRect = (restoreTarget || note).getBoundingClientRect();
      const clientX = Number.isFinite(ev?.clientX) ? ev.clientX : fallbackRect.left + Math.min(32, Math.max(8, fallbackRect.width / 2));
      const clientY = Number.isFinite(ev?.clientY) ? ev.clientY : fallbackRect.top + Math.min(32, Math.max(8, fallbackRect.height / 2));
      const menu = document.createElement('div');
      menu.className = 'gb-context-menu _note-ctx-menu embedded-annotation-note-context-menu annotation-note-context-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', 'アノテート付箋メニュー');
      menu.style.position = 'fixed';
      menu.style.zIndex = '210';
      const hasTail = !!note.querySelector('.ann-tail,.ann-tail-shape');
      let tailOpen = false;
      let tailTrig = null;
      let tailPanel = null;

      const removeMenus = () => document.querySelectorAll('._note-ctx-menu').forEach(m => m.remove());
      const menuItems = (root) => [...root.querySelectorAll('button.gb-context-menu-item:not(.disabled)')];
      const focusMenuItem = (items, index) => {
        if (!items.length) return;
        const next = ((index % items.length) + items.length) % items.length;
        items[next].focus();
      };
      const closeMenu = (restoreFocus = false) => {
        document.removeEventListener('pointerdown', onGlobalPointerDown, true);
        document.removeEventListener('keydown', onGlobalKeyDown, true);
        tailTrig?.setAttribute('aria-expanded', 'false');
        removeMenus();
        if (restoreFocus && restoreTarget?.isConnected) restoreTarget.focus?.();
      };
      const hideTailPanel = () => {
        tailOpen = false;
        tailTrig?.setAttribute('aria-expanded', 'false');
        if (tailPanel) {
          tailPanel.hidden = true;
          tailPanel.style.display = 'none';
        }
      };
      const showTailPanel = () => {
        if (!tailPanel) return;
        if (!tailPanel.isConnected) document.body.appendChild(tailPanel);
        tailOpen = true;
        tailTrig?.setAttribute('aria-expanded', 'true');
        tailPanel.hidden = false;
        tailPanel.style.display = 'block';
        if (typeof window.positionPopup === 'function') {
          const row = tailTrig.getBoundingClientRect();
          const root = menu.getBoundingClientRect();
          window.positionPopup(tailPanel, { left: root.left, right: root.right, top: row.top, bottom: row.bottom }, { prefer: 'right', gap: 2 });
        } else {
          const rect = tailTrig.getBoundingClientRect();
          tailPanel.style.left = rect.right + 2 + 'px';
          tailPanel.style.top = rect.top + 'px';
          if (typeof window.clampPopupToViewport === 'function') window.clampPopupToViewport(tailPanel);
        }
      };
      function onGlobalPointerDown(e2) {
        const inAny = menu.contains(e2.target) || !!tailPanel?.contains(e2.target);
        if (!inAny) closeMenu(false);
      }
      function onGlobalKeyDown(e2) {
        if (e2.key === 'Escape') {
          e2.preventDefault();
          e2.stopPropagation();
          closeMenu(true);
        }
      }
      const handleMenuKeydown = (e2, root, onArrowLeft = null) => {
        const items = menuItems(root);
        const currentIndex = items.indexOf(document.activeElement);
        if (e2.key === 'ArrowDown') {
          e2.preventDefault();
          focusMenuItem(items, currentIndex + 1);
        } else if (e2.key === 'ArrowUp') {
          e2.preventDefault();
          focusMenuItem(items, currentIndex - 1);
        } else if (e2.key === 'Home') {
          e2.preventDefault();
          focusMenuItem(items, 0);
        } else if (e2.key === 'End') {
          e2.preventDefault();
          focusMenuItem(items, items.length - 1);
        } else if (e2.key === 'ArrowLeft' && onArrowLeft) {
          e2.preventDefault();
          onArrowLeft();
        }
      };
      const createMenuButton = ({ label, icon, action, danger = false, role = 'menuitem', checked = null }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'gb-context-menu-item' + (danger ? ' danger' : '');
        button.dataset.action = action;
        button.setAttribute('role', role);
        if (checked != null) button.setAttribute('aria-checked', checked ? 'true' : 'false');
        const iconSlot = document.createElement('span');
        iconSlot.className = 'menu-icon';
        iconSlot.setAttribute('aria-hidden', 'true');
        iconSlot.innerHTML = typeof window.lucide === 'function' && icon ? window.lucide(icon, 16) : '';
        const labelSlot = document.createElement('span');
        labelSlot.textContent = label;
        button.appendChild(iconSlot);
        button.appendChild(labelSlot);
        return button;
      };
      const persistTailState = () => {
        if (options.localSurface) return persist();
        const payload = _notePayload(data, editor, note);
        if (item.id && !String(item.id).startsWith('pending-note-') && typeof apiPut === 'function') {
          if (!_updateBoardAnnotation(item.id, { data: payload })) {
            apiPut('/annotations/' + encodeURIComponent(item.id), { data: payload })
              .catch(error => _reportMarkupSaveFailure(error));
          }
        } else {
          item._pendingData = payload;
        }
      };
      const applyTailOperation = (isRemove) => {
        const hasTailMod = (typeof AnnotationStickyTail !== 'undefined');
        if (isRemove) {
          if (hasTailMod && note._annTailCtx) {
            delete note._annTailCtx.data.tail;
            delete note._annTailCtx.data.tailX;
            delete note._annTailCtx.data.tailY;
          }
          note.querySelectorAll(':scope > .ann-tail, :scope > .ann-tail-line, :scope > .ann-tail-shape, :scope > .ann-tail-handle').forEach(el => el.remove());
          delete data.tail;
          delete data.tailX;
          delete data.tailY;
        } else if (hasTailMod && !note.querySelector('.ann-tail,.ann-tail-shape')) {
          const w = note.offsetWidth || data.width || 180;
          const h = note.offsetHeight || data.height || 100;
          const newTail = {
            startX: w / 2,
            startY: h / 2,
            endX: w / 2,
            endY: h + 40,
            target: null,
          };
          data.tail = newTail;
          delete data.tailX;
          delete data.tailY;
          if (note._annTailCtx) {
            note._annTailCtx.data.tail = newTail;
            delete note._annTailCtx.data.tailX;
            delete note._annTailCtx.data.tailY;
          }
          // The menu persists its complete payload below. The tail renderer
          // otherwise falls back to persist(), racing a second Cloud write.
          AnnotationStickyTail.setTail(note, newTail, () => {});
        }
        persistTailState();
      };

      const colorItem = createMenuButton({ label: '色を変更', icon: 'palette', action: 'color' });
      colorItem.addEventListener('click', () => {
        closeMenu(false);
        if (typeof window.openColorPalette === 'function') {
          window.openColorPalette(note, item.color || '', (newColor) => {
            const previousColor = item.color;
            item.color = newColor || item.color;
            _applyNoteColor(note, item.color);
            if ((boardMode || options.localSurface) && String(item.id || '').startsWith('pending-note-')) return;
            if (_updateBoardAnnotation(item.id, { color: item.color }, null, () => {
              item.color = previousColor;
              _applyNoteColor(note, previousColor);
            })) return;
            _postToParent({ type: 'ann-update-note', annId: item.id, color: item.color });
          });
        }
      });
      menu.appendChild(colorItem);

      tailTrig = createMenuButton({ label: 'フキダシのしっぽ', icon: 'messageSquare', action: 'tail' });
      tailTrig.classList.add('has-submenu');
      tailTrig.setAttribute('aria-haspopup', 'menu');
      tailTrig.setAttribute('aria-expanded', 'false');
      tailPanel = document.createElement('div');
      tailPanel.className = 'gb-context-menu _note-ctx-menu embedded-annotation-note-tail-menu annotation-note-tail-menu';
      tailPanel.setAttribute('role', 'menu');
      tailPanel.setAttribute('aria-label', 'フキダシのしっぽ');
      tailPanel.hidden = true;
      tailPanel.style.position = 'fixed';
      tailPanel.style.zIndex = '211';
      tailPanel.style.display = 'none';
      [['追加する', false], ['削除する', true]].forEach(([label, isRemove]) => {
        const tailButton = createMenuButton({ label, action: isRemove ? 'tail-remove' : 'tail-add', role: 'menuitemradio', checked: hasTail !== isRemove });
        tailButton.addEventListener('click', () => {
          closeMenu(false);
          applyTailOperation(isRemove);
        });
        tailPanel.appendChild(tailButton);
      });
      attachHoverSubmenu(tailTrig, tailPanel, { onShow: showTailPanel, onHide: hideTailPanel });
      tailTrig.addEventListener('click', () => tailOpen ? hideTailPanel() : showTailPanel());
      tailTrig.addEventListener('keydown', (e2) => {
        if (e2.key === 'ArrowRight' || e2.key === 'Enter' || e2.key === ' ') {
          e2.preventDefault();
          showTailPanel();
          requestAnimationFrame(() => focusMenuItem(menuItems(tailPanel), 0));
        }
      });
      tailPanel.addEventListener('keydown', (e2) => handleMenuKeydown(e2, tailPanel, () => {
        hideTailPanel();
        tailTrig.focus();
      }));
      menu.appendChild(tailTrig);

      const deleteItem = createMenuButton({ label: '削除', icon: 'trash2', action: 'delete', danger: true });
      deleteItem.addEventListener('click', () => {
        closeMenu(false);
        _confirmEmbeddedNoteDelete(_deleteEmbeddedNote);
      });
      menu.appendChild(deleteItem);
      document.body.appendChild(menu);
      if (restoreTarget && restoreTarget.classList?.contains('note-more-btn') && typeof window.positionPopup === 'function') {
        window.positionPopup(menu, restoreTarget.getBoundingClientRect(), { prefer: 'below', gap: 2 });
      } else if (typeof window.positionPopup === 'function') {
        window.positionPopup(menu, { left: clientX, right: clientX, top: clientY, bottom: clientY }, { prefer: 'below', gap: 2 });
      } else {
        const z = (typeof window._getZoom === 'function') ? window._getZoom() : (parseFloat(document.documentElement.style.zoom) || 1);
        menu.style.left = (clientX / z) + 'px';
        menu.style.top = (clientY / z) + 'px';
        if (typeof window.clampPopupToViewport === 'function') window.clampPopupToViewport(menu);
      }
      menu.addEventListener('keydown', (e2) => handleMenuKeydown(e2, menu));
      setTimeout(() => {
        document.addEventListener('pointerdown', onGlobalPointerDown, true);
        document.addEventListener('keydown', onGlobalKeyDown, true);
        requestAnimationFrame(() => menuItems(menu)[0]?.focus());
      }, 0);
    }

    // ヘッダー右端の「…」ボタン: 右クリックと同じメニューを開く
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'note-more-btn';
    moreBtn.dataset.annMore = '1';
    moreBtn.dataset.e2eId = `embedded-annotation-note-${item.id || 'pending'}-menu`;
    moreBtn.setAttribute('aria-label', 'アノテートメニュー');
    moreBtn.title = 'メニュー';
    moreBtn.innerHTML = lucide('settings', 16);
    _normalizeEmbeddedNoteIcon(moreBtn, 16);
    moreBtn.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
    moreBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      _showEmbeddedNoteContextMenu(e);
    });
    actions.appendChild(moreBtn);

    note.addEventListener('contextmenu', _showEmbeddedNoteContextMenu);
    if (typeof window.addLongPressHandler === 'function') {
      window.addLongPressHandler(note, _showEmbeddedNoteContextMenu);
    }

    notesLayer.appendChild(note);
    return note;
  }

  // ポインターイベント
  svg.addEventListener('pointerdown', (e) => {
    if (!_ann.active) return;
    options.onPointer?.();
    if (boardMode && e.button !== 0) return;
    _updateSize();
    if (_ann.tool === 'sticky') {
      const pt = _toLocalCoords(e.clientX, e.clientY);
      const annClientId = 'pending-note-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
      const noteData = { x: pt.x, y: pt.y, width: 180, height: 100, text: '', html: '', user: _annotationUser() };
      let item = null;
      let note = null;
      if (_saveBoardAnnotation({
        target_path: _ann.targetPath,
        type: 'comment',
        shape: 'sticky',
        data: noteData,
        color: _ann.color,
        opacity: _ann.opacity,
        user: _annotationUser(),
      }, (res) => {
        if (!item || !note) return;
        item.id = res?.id || item.id;
        note.dataset.annId = item.id || '';
        if (item._pendingData && item.id) _updateBoardAnnotation(item.id, { data: item._pendingData });
      }, () => { note?.remove(); })) {
        item = {
          id: annClientId,
          type: 'comment',
          shape: 'sticky',
          color: _ann.color,
          opacity: _ann.opacity,
          user: _annotationUser(),
          created: new Date().toISOString(),
        };
        note = _renderNote(item, noteData);
        return;
      }
      _postToParent({ type: 'ann-create-note', x: pt.x, y: pt.y, color: _ann.color, targetPath: _ann.targetPath, annClientId });
      return;
    }
    if (_ann.tool === 'eraser') {
      const pt = _toLocalCoords(e.clientX, e.clientY);
      const x = pt.x;
      const y = pt.y;
      // ヒットテスト
      const els = Array.from(layer.querySelectorAll('path, polygon, rect, ellipse')).reverse();
      const tolerance = Math.max(8, _ann.widths?.eraser || _widthDefaults.eraser);
      for (const el of els) {
        if (_markupElementHit(el, x, y, tolerance)) {
          const annId = el.dataset.annId;
          if (annId) {
            if (_deleteBoardAnnotation(annId, () => el.remove())) return;
            el.remove();
            _postToParent({ type: 'ann-delete', annId });
            return;
          }
          el.remove();
          return;
        }
      }
      return;
    }
    _ann.drawing = true;
    const pt = _toLocalCoords(e.clientX, e.clientY);
    const anchorHit = _annotationAnchorAt(e.clientX, e.clientY, pt);
    _ann.anchor = ['rect-line', 'ellipse-line', 'ellipse-fill'].includes(_ann.tool) ? null : (anchorHit?.data || null);
    _ann.path = [_ann.anchor
      ? _annotationPointToLocal(_ann.anchor, [pt.x, pt.y])
      : [pt.x, pt.y]];
    _ann.pressures = [e.pressure || 0.5];
    try { svg.setPointerCapture?.(e.pointerId); } catch (_) {}
  });

  svg.addEventListener('pointermove', (e) => {
    if (!_ann.drawing) return;
    const pt = _toLocalCoords(e.clientX, e.clientY);
    _ann.path.push(_ann.anchor
      ? _annotationPointToLocal(_ann.anchor, [pt.x, pt.y])
      : [pt.x, pt.y]);
    _ann.pressures.push(e.pressure || 0.5);
    let preview = layer.querySelector('.ann-preview');
    const ellipseTool = _ann.tool === 'ellipse-line' || _ann.tool === 'ellipse-fill';
    const rectTool = _ann.tool === 'rect' || _ann.tool === 'rect-line';
    const previewTag = (_ann.tool === 'lasso' || (rectTool && _ann.anchor)) ? 'polygon' : (ellipseTool ? 'ellipse' : (rectTool ? 'rect' : 'path'));
    if (!preview || preview.tagName.toLowerCase() !== previewTag) {
      preview?.remove();
      preview = document.createElementNS(_svgNS, previewTag);
      preview.classList.add('ann-preview');
      layer.appendChild(preview);
    }
    if (_ann.anchor) {
      const previewType = _ann.tool === 'rect' ? 'rect' : (_ann.tool === 'lasso' ? 'lasso' : (_ann.tool === 'marker' ? 'marker' : 'stroke'));
      const previewData = previewType === 'rect'
        ? { ..._rectData(_ann.path), anchor: _ann.anchor, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL }
        : { points: _ann.path, pressures: _ann.pressures, width: _ann.widths?.[_ann.tool === 'marker' ? 'marker' : 'pen'], anchor: _ann.anchor, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL };
      _applyAnchoredShape(preview, previewType, previewData, _ann.color, _ann.opacity, true);
    } else if (['rect', 'rect-line', 'ellipse-line', 'ellipse-fill'].includes(_ann.tool)) {
      const data = _ann.tool.startsWith('ellipse') ? _ellipseData(_ann.path) : _rectData(_ann.path);
      data.lineWidth = _ann.widths?.pen;
      data.opacityModel = MELDEX_ANNOTATION_OPACITY_MODEL;
      _applyMarkupShapeEl(preview, _ann.tool, data, _ann.color, _ann.opacity, true);
    } else if (_ann.tool === 'lasso') {
      preview.setAttribute('points', _ann.path.map(p => p.join(',')).join(' '));
      preview.setAttribute('fill', _ann.color); preview.setAttribute('fill-opacity', String(_normalizeMarkupOpacity(_ann.opacity, 1)));
      preview.setAttribute('stroke', _ann.color); preview.setAttribute('stroke-dasharray', '4,4');
    } else {
      preview.setAttribute('d', _pathD(_ann.path));
      preview.setAttribute('fill', 'none'); preview.setAttribute('stroke', _ann.color);
      preview.setAttribute('stroke-width', _drawWidth(_ann.tool, _ann.pressures, _ann.widths?.[_ann.tool]));
      preview.setAttribute('stroke-opacity', _ann.tool === 'marker' ? String(_normalizeMarkupOpacity(_ann.opacity, 1) * 0.5) : String(_normalizeMarkupOpacity(_ann.opacity, 1)));
      preview.setAttribute('stroke-linecap', 'round'); preview.setAttribute('stroke-linejoin', 'round');
    }
  });

  svg.addEventListener('pointercancel', () => { _ann.drawing = false; _ann.path = []; _ann.pressures = []; layer.querySelector('.ann-preview')?.remove(); });

  svg.addEventListener('pointerup', (e) => {
    if (!_ann.drawing) return;
    _ann.drawing = false;
    layer.querySelector('.ann-preview')?.remove();
    if (_ann.path.length < 2) return;
    const shapeTypes = new Set(['rect', 'rect-line', 'ellipse-line', 'ellipse-fill']);
    const type = shapeTypes.has(_ann.tool) ? _ann.tool : (_ann.tool === 'lasso' ? 'lasso' : (_ann.tool === 'marker' ? 'marker' : (_ann.tool === 'polyline' ? 'polyline' : 'stroke')));
    const annClientId = 'ann-client-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const strokeData = type.startsWith('ellipse') ? _ellipseData(_ann.path) : (shapeTypes.has(type) ? _rectData(_ann.path) : { points: _ann.path, pressures: _ann.pressures });
    if (_ann.anchor) strokeData.anchor = { ..._ann.anchor };
    if (shapeTypes.has(type)) strokeData.lineWidth = _ann.widths?.pen;
    else if (type !== 'lasso') strokeData.width = _ann.widths?.[_ann.tool === 'marker' ? 'marker' : 'pen'];
    // 新しい塗りは色の不透明度だけで描く（半透明を強制しない）
    if (_MELDEX_ANNOTATION_FILL_TYPES.has(type)) strokeData.opacityModel = MELDEX_ANNOTATION_OPACITY_MODEL;
    const savedEl = shapeTypes.has(type)
      ? _renderMarkupShape(type, strokeData, _ann.color, _ann.opacity, null)
      : _renderStroke(type, _ann.path, _ann.pressures, _ann.color, _ann.opacity, null, strokeData.width, strokeData);
    savedEl.dataset.annClientId = annClientId;
    if (_saveBoardAnnotation({
      target_path: _ann.targetPath,
      type,
      data: strokeData,
      color: _ann.color,
      opacity: _ann.opacity,
      user: _annotationUser(),
    }, (res) => {
      if (res?.id) savedEl.dataset.annId = res.id;
    }, () => { savedEl.remove(); })) {
      _ann.path = []; _ann.pressures = []; _ann.anchor = null;
      return;
    }
    // 親に保存依頼
    _postToParent({
      type: 'ann-save-stroke',
      annType: type,
      data: strokeData,
      color: _ann.color, opacity: _ann.opacity, targetPath: _ann.targetPath,
      annClientId,
    });
    // 確定描画
    _ann.path = []; _ann.pressures = []; _ann.anchor = null;
  });

  function _applyAnchoredShape(el, type, data, color, opacity, preview) {
    const normalizedOpacity = _normalizeMarkupOpacity(opacity, 1);
    const points = _anchoredWorldPoints(type, data);
    if (type === 'stroke' || type === 'marker') {
      el.setAttribute('d', _pathD(points));
      el.setAttribute('fill', 'none');
      el.setAttribute('stroke', color);
      el.setAttribute('stroke-width', _drawWidth(type, data.pressures || [], data.width) * _annotationAnchorScale(data.anchor));
      el.setAttribute('stroke-opacity', type === 'marker' ? String(normalizedOpacity * 0.5) : String(normalizedOpacity));
      el.setAttribute('stroke-linecap', 'round');
      el.setAttribute('stroke-linejoin', 'round');
    } else {
      el.setAttribute('points', points.map(point => point.join(',')).join(' '));
      el.setAttribute('fill', color);
      el.setAttribute('fill-opacity', String(_annotationFillOpacity(data, normalizedOpacity, preview)));
      el.setAttribute('stroke', color);
      el.setAttribute('stroke-width', String(_annotationAnchorScale(data.anchor)));
      el.setAttribute('stroke-opacity', String(normalizedOpacity));
      if (preview) el.setAttribute('stroke-dasharray', '4,4');
      else el.removeAttribute('stroke-dasharray');
    }
    return el;
  }

  const _anchoredAnnotationEntries = new Set();
  let _anchoredRefreshHandle = 0;
  const _anchoredResizeObserver = new ResizeObserver(() => _scheduleAnchoredAnnotationRefresh());
  let _anchoredMutationObserver = null;

  function _ensureAnchoredMutationObserver() {
    if (_anchoredMutationObserver) return;
    _anchoredMutationObserver = new MutationObserver(() => _scheduleAnchoredAnnotationRefresh());
    _anchoredMutationObserver.observe(wrapper, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
  }

  function _releaseAnchoredMutationObserverIfIdle() {
    if (_anchoredAnnotationEntries.size || !_anchoredMutationObserver) return;
    _anchoredMutationObserver.disconnect();
    _anchoredMutationObserver = null;
  }

  function _trackAnchoredAnnotation(el, type, data, color, opacity) {
    if (!data?.anchor) return;
    const nodeEl = _boardAnnotationNode(data.anchor);
    _anchoredAnnotationEntries.add({
      el,
      type,
      data,
      color,
      opacity,
      detaching: false,
      lastWorldPoints: _anchoredWorldPoints(type, data),
      lastWorldWidth: (Number(data.width) || _widthDefaults[type === 'marker' ? 'marker' : 'pen']) * _annotationAnchorScale(data.anchor),
      observedNode: nodeEl,
    });
    _ensureAnchoredMutationObserver();
    if (nodeEl) _anchoredResizeObserver.observe(nodeEl);
    _scheduleAnchoredAnnotationRefresh();
  }

  function _boardStillHasNode(nodeId) {
    return typeof bd !== 'undefined' && Array.isArray(bd.nodes)
      ? bd.nodes.some(node => node?.id === nodeId)
      : !!document.getElementById('bdn-' + nodeId);
  }

  function _detachAnchoredAnnotation(entry) {
    if (entry.detaching || !entry.data?.anchor) return;
    entry.detaching = true;
    if (entry.observedNode) _anchoredResizeObserver.unobserve(entry.observedNode);
    const worldPoints = entry.lastWorldPoints || [];
    if (entry.type === 'rect') {
      entry.type = 'lasso';
      delete entry.data.x;
      delete entry.data.y;
      delete entry.data.height;
      entry.data.points = worldPoints;
    } else {
      entry.data.points = worldPoints;
      if (entry.type === 'stroke' || entry.type === 'marker') {
        entry.data.width = entry.lastWorldWidth;
      }
    }
    delete entry.data.anchor;
    const annId = entry.el?.dataset?.annId || '';
    const payload = { data: entry.data };
    if (entry.type === 'lasso' && entry.el?.tagName?.toLowerCase() === 'polygon') payload.type = 'lasso';
    const finish = () => { entry.detaching = false; };
    if (annId && _updateBoardAnnotation(annId, payload, finish, finish)) return;
    finish();
  }

  function _refreshAnchoredAnnotations() {
    _anchoredRefreshHandle = 0;
    _anchoredAnnotationEntries.forEach(entry => {
      if (!entry.el?.isConnected) {
        if (entry.observedNode) _anchoredResizeObserver.unobserve(entry.observedNode);
        _anchoredAnnotationEntries.delete(entry);
        return;
      }
      const anchor = entry.data?.anchor;
      if (!anchor) {
        if (entry.observedNode) _anchoredResizeObserver.unobserve(entry.observedNode);
        _anchoredAnnotationEntries.delete(entry);
        return;
      }
      const nodeEl = _boardAnnotationNode(anchor);
      if (!nodeEl) {
        if (!_boardStillHasNode(anchor.nodeId)) _detachAnchoredAnnotation(entry);
        return;
      }
      if (entry.observedNode !== nodeEl) {
        if (entry.observedNode) _anchoredResizeObserver.unobserve(entry.observedNode);
        entry.observedNode = nodeEl;
        _anchoredResizeObserver.observe(nodeEl);
      }
      entry.lastWorldPoints = _anchoredWorldPoints(entry.type, entry.data);
      entry.lastWorldWidth = (Number(entry.data.width) || _widthDefaults[entry.type === 'marker' ? 'marker' : 'pen'])
        * _annotationAnchorScale(anchor);
      _applyAnchoredShape(entry.el, entry.type, entry.data, entry.color, entry.opacity, false);
    });
    _releaseAnchoredMutationObserverIfIdle();
  }

  function _scheduleAnchoredAnnotationRefresh() {
    if (_anchoredRefreshHandle || !_anchoredAnnotationEntries.size) return;
    _anchoredRefreshHandle = requestAnimationFrame(_refreshAnchoredAnnotations);
  }

  function _renderStroke(type, points, pressures, color, opacity, annId, width, sourceData) {
    const normalizedOpacity = _normalizeMarkupOpacity(opacity, 1);
    const data = sourceData || { points, pressures, width };
    let el;
    if (data.anchor) {
      el = document.createElementNS(_svgNS, type === 'lasso' ? 'polygon' : 'path');
      _applyAnchoredShape(el, type, data, color, opacity, false);
    } else if (type === 'lasso') {
      el = document.createElementNS(_svgNS, 'polygon');
      el.setAttribute('points', points.map(p => p.join(',')).join(' '));
      el.setAttribute('fill', color); el.setAttribute('fill-opacity', _annotationFillOpacity(data, normalizedOpacity, false));
      el.setAttribute('stroke', color); el.setAttribute('stroke-width', '1');
    } else {
      el = document.createElementNS(_svgNS, 'path');
      el.setAttribute('d', _pathD(points));
      el.setAttribute('fill', 'none'); el.setAttribute('stroke', color);
      el.setAttribute('stroke-width', _drawWidth(type, pressures, width));
      el.setAttribute('stroke-opacity', type === 'marker' ? String(normalizedOpacity * 0.5) : String(normalizedOpacity));
      el.setAttribute('stroke-linecap', 'round'); el.setAttribute('stroke-linejoin', 'round');
    }
    if (annId) el.dataset.annId = annId;
    layer.appendChild(el);
    _trackAnchoredAnnotation(el, type, data, color, opacity);
    return el;
  }

  function _renderRect(data, color, opacity, annId) {
    const el = data?.anchor
      ? _applyAnchoredShape(document.createElementNS(_svgNS, 'polygon'), 'rect', data, color, opacity, false)
      : _applyRectEl(document.createElementNS(_svgNS, 'rect'), data, color, opacity, false);
    if (annId) el.dataset.annId = annId;
    layer.appendChild(el);
    _trackAnchoredAnnotation(el, 'rect', data, color, opacity);
    return el;
  }

  function _ellipseData(points) {
    const rect = _rectData(points);
    return { cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2, rx: rect.width / 2, ry: rect.height / 2 };
  }

  function _applyMarkupShapeEl(el, type, data, color, opacity, preview) {
    const outlined = type === 'rect-line' || type === 'ellipse-line';
    const normalizedOpacity = _normalizeMarkupOpacity(opacity, 1);
    if (type.startsWith('ellipse')) {
      el.setAttribute('cx', Number(data?.cx) || 0); el.setAttribute('cy', Number(data?.cy) || 0);
      el.setAttribute('rx', Math.max(1, Number(data?.rx) || 0)); el.setAttribute('ry', Math.max(1, Number(data?.ry) || 0));
    } else {
      el.setAttribute('x', Number(data?.x) || 0); el.setAttribute('y', Number(data?.y) || 0);
      el.setAttribute('width', Math.max(1, Number(data?.width) || 0)); el.setAttribute('height', Math.max(1, Number(data?.height) || 0));
    }
    el.setAttribute('fill', outlined ? 'none' : color);
    el.setAttribute('fill-opacity', outlined ? '0' : String(_annotationFillOpacity(data, normalizedOpacity, preview)));
    el.setAttribute('stroke', color); el.setAttribute('stroke-opacity', String(normalizedOpacity));
    el.setAttribute('stroke-width', String(Math.max(1, Number(data?.lineWidth) || _ann.widths?.pen || 3)));
    if (preview) el.setAttribute('stroke-dasharray', '4,4'); else el.removeAttribute('stroke-dasharray');
    return el;
  }

  function _renderMarkupShape(type, data, color, opacity, annId) {
    if (type === 'rect') return _renderRect(data, color, opacity, annId);
    const el = _applyMarkupShapeEl(document.createElementNS(_svgNS, type.startsWith('ellipse') ? 'ellipse' : 'rect'), type, data, color, opacity, false);
    if (annId) el.dataset.annId = annId;
    layer.appendChild(el);
    return el;
  }

  function _handleMessage(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'ann-set-state') {
      _ann.active = msg.active;
      _ann.tool = msg.tool || 'pen';
      _ann.color = msg.color || '#c48080';
      _ann.opacity = msg.opacity ?? 1;
      _ann.widths = { ..._ann.widths, ...(msg.widths || {}) };
      _ann.targetPath = msg.targetPath || '';
      const drawing = !!_ann.active;
      svg.style.pointerEvents = drawing ? 'auto' : 'none';
      svg.style.cursor = drawing ? (_ann.tool === 'eraser' ? 'not-allowed' : _ann.tool === 'sticky' ? 'cell' : 'crosshair') : '';
      if (_ann.active && !options.localSurface) svg.style.outline = '2px solid color-mix(in srgb, var(--ui-accent, var(--accent)) 30%, transparent)';
      else svg.style.outline = '';
      hitRect.setAttribute('pointer-events', drawing ? 'all' : 'none');
      _updateSize();
      _syncNoteInteractivity();
    }
    if (msg.type === 'ann-set-opacity') {
      const opacity = _normalizeMarkupOpacity(msg.opacity, _ann.opacity ?? 1);
      _ann.opacity = opacity;
      svg.style.opacity = opacity;
      notesLayer.style.opacity = opacity;
    }
    if (msg.type === 'ann-set-visibility') {
      svg.style.visibility = msg.visible ? '' : 'hidden';
      notesLayer.style.visibility = msg.visible ? '' : 'hidden';
    }
    if (msg.type === 'ann-add-note') {
      const item = msg.item || {};
      const data = _parseMarkupAnnotationData(item);
      if (!data) return;
      const annId = item.id || msg.annId || '';
      if (annId && [...notesLayer.querySelectorAll('.ann-note-embedded')].some(note => note.dataset.annId === annId)) return;
      _renderNote({ ...item, id: annId, shape: item.shape || 'sticky' }, data || {});
    }
    if (msg.type === 'ann-remove-note') {
      const annId = msg.annId || '';
      [...notesLayer.querySelectorAll('.ann-note-embedded')].forEach(note => {
        if (!annId || note.dataset.annId === annId) note.remove();
      });
    }
    if (msg.type === 'ann-load') {
      layer.innerHTML = '';
      notesLayer.innerHTML = '';
      (msg.items || []).forEach(item => {
        const data = _parseMarkupAnnotationData(item);
        if (!data) return;
        if (_isEmbeddedStandaloneNoteItem(item, data)) {
          _renderNote(item, data || {});
        } else if (item.type === 'comment' || item.type === 'note' || item.type === 'sticky') {
          return;
        } else if (['rect', 'rect-line', 'ellipse-line', 'ellipse-fill'].includes(item.type)) {
          _renderMarkupShape(item.type, data, item.color, item.opacity, item.id);
        } else if (data?.points) {
          _renderStroke(item.type, data.points, data.pressures || [], item.color, item.opacity, item.id, data.width, data);
        }
      });
      _syncNoteInteractivity();
      _updateSize();
    }
    if (msg.type === 'ann-stroke-saved') {
      // 親が保存したストロークにIDを付与
      let targetEl = null;
      if (msg.annClientId) {
        targetEl = Array.from(layer.querySelectorAll('path[data-ann-client-id], polygon[data-ann-client-id], rect[data-ann-client-id], ellipse[data-ann-client-id]'))
          .find(el => el.dataset.annClientId === msg.annClientId) || null;
      }
      const els = layer.querySelectorAll('path:not([data-ann-id]), polygon:not([data-ann-id]), rect:not([data-ann-id]), ellipse:not([data-ann-id])');
      if (!targetEl && els.length > 0) targetEl = els[els.length - 1];
      if (targetEl && msg.annId) {
        targetEl.dataset.annId = msg.annId;
        delete targetEl.dataset.annClientId;
      }
    }
    if (msg.type === 'ann-stroke-save-failed') {
      let targetEl = null;
      if (msg.annClientId) {
        targetEl = Array.from(layer.querySelectorAll('path[data-ann-client-id], polygon[data-ann-client-id], rect[data-ann-client-id], ellipse[data-ann-client-id]'))
          .find(el => el.dataset.annClientId === msg.annClientId) || null;
      }
      if (targetEl) targetEl.remove();
    }
  }

  function _isTrustedParentMessageEvent(ev) {
    if (!ev) return false;
    if (typeof window !== 'undefined' && window.parent && ev.source !== window.parent) return false;
    try {
      const origin = window.location?.origin || '';
      if (origin && origin !== 'null' && ev.origin !== origin) return false;
    } catch {
      return false;
    }
    return true;
  }

  // 親からのpostMessageで同期
  const onParentMessage = (ev) => {
    if (options.localSurface || !_isTrustedParentMessageEvent(ev)) return;
    const msg = ev.data;
    _handleMessage(msg);
  };
  if (!options.localSurface) window.addEventListener('message', onParentMessage);

  const bridge = {
    options,
    hasPendingWrites: () => pendingNoteSaves.size > 0 || pendingWrites.size > 0,
    flush: flushMarkupWrites,
    svg,
    layer,
    notesLayer,
    ann: _ann,
    handleMessage: _handleMessage,
    updateSize: _updateSize,
    dispose() {
      _resizeObs.disconnect();
      options.scrollContainer?.removeEventListener('scroll', syncSurfaceScroll);
      _anchoredResizeObserver.disconnect();
      _anchoredMutationObserver?.disconnect();
      if (_anchoredRefreshHandle) cancelAnimationFrame(_anchoredRefreshHandle);
      window.removeEventListener('message', onParentMessage);
      svg.remove(); notesLayer.remove();
      delete wrapper._annBridge;
      if (host !== wrapper) delete host._annBridge;
    },
    refreshAnchoredAnnotations: _refreshAnchoredAnnotations,
  };
  const e2eBridgeEnabled = (() => {
    if (typeof window === 'undefined') return false;
    if (window.GBE2EActions) return true;
    try {
      const params = new URLSearchParams(window.location?.search || '');
      return params.get('smoke') === '1' || params.get('e2e') === '1';
    } catch {
      return false;
    }
  })();
  if (e2eBridgeEnabled) {
    bridge.renderEmbeddedNoteForE2E = (options = {}) => {
      const item = {
        id: options.id || ('e2e-embedded-note-' + Date.now().toString(36)),
        type: 'comment',
        shape: 'sticky',
        color: options.color || _ann.color || '#c48080',
        opacity: options.opacity ?? _ann.opacity ?? 1,
        user: options.user || _annotationUser(),
        created: options.created || new Date().toISOString(),
      };
      const data = {
        x: Number(options.x) || 120,
        y: Number(options.y) || 120,
        width: Number(options.width) || 180,
        height: Number(options.height) || 100,
        text: options.text || '',
        html: options.html || '',
        user: item.user,
      };
      return _renderNote(item, data);
    };
  }
  wrapper._annBridge = bridge;
  if (host !== wrapper) host._annBridge = bridge;
  return bridge;
}

// ============================================================
// スタンドアロンメモ（viewer.html等で使用）
// ============================================================

function initStandaloneMarkup(container, getTargetPath) {
  const _svgNS = 'http://www.w3.org/2000/svg';
  const _ann = { active: false, tool: 'pen', color: PALETTE_COLORS[7] || '#c48080', opacity: 1, drawing: false, path: [], pressures: [] };
  let _loadAnnotationsSeq = 0;

  const svg = document.createElementNS(_svgNS, 'svg');
  svg.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;z-index:10;pointer-events:none;overflow:visible;';
  const hitRect = document.createElementNS(_svgNS, 'rect');
  hitRect.setAttribute('width', '100%'); hitRect.setAttribute('height', '100%');
  hitRect.setAttribute('fill', 'transparent'); hitRect.setAttribute('pointer-events', 'none');
  svg.appendChild(hitRect);
  const layer = document.createElementNS(_svgNS, 'g');
  svg.appendChild(layer);
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  container.appendChild(svg);

  function _pathD(pts) {
    if (pts.length < 2) return '';
    return 'M ' + pts[0][0] + ' ' + pts[0][1] + pts.slice(1).map(p => ' L ' + p[0] + ' ' + p[1]).join('');
  }
  function _toCoords(cx, cy) {
    const r = svg.getBoundingClientRect();
    return {
      x: cx - r.left + (container.scrollLeft || 0),
      y: cy - r.top + (container.scrollTop || 0),
    };
  }
  function _getUser() { try { return JSON.parse(localStorage.getItem('meldex-user') || '{}').name || 'anonymous'; } catch { return 'anonymous'; } }

  function _saNormalizeOpacity(value, fallback = 1) {
    return _normalizeCoreAnnotationOpacity(value, fallback);
  }

  let _saLastSaveFailureAt = 0;
  function _saReportSaveFailure(error, message = 'アノテートの保存に失敗しました') {
    const now = Date.now();
    if (typeof showStatus === 'function' && now - _saLastSaveFailureAt > 1500) {
      showStatus(message, true);
      _saLastSaveFailureAt = now;
    }
    try { console.warn(message, error); } catch {}
  }

  async function _saUpdateAnnotation(annId, payload) {
    if (!annId || typeof apiPut !== 'function') return null;
    return apiPut('/annotations/' + encodeURIComponent(annId), payload);
  }

  async function _saDeleteAnnotation(annId) {
    if (!annId || typeof apiDelete !== 'function') return null;
    return apiDelete('/annotations/' + encodeURIComponent(annId));
  }

  async function _saDeleteNoteElement(note) {
    const annId = note?.dataset?.annId || '';
    try {
      if (annId) await _saDeleteAnnotation(annId);
      note?.remove();
    } catch (error) {
      _saReportSaveFailure(error, '付箋を削除できませんでした');
    }
  }

  function _saElementHit(el, x, y, tolerance = 10) {
    return _coreAnnotationElementHit(el, x, y, tolerance);
  }

  function _renderStroke(type, points, pressures, color, opacity, annId) {
    const normalizedOpacity = _saNormalizeOpacity(opacity, 1);
    let el;
    if (type === 'lasso') {
      el = document.createElementNS(_svgNS, 'polygon');
      el.setAttribute('points', points.map(p => p.join(',')).join(' '));
      el.setAttribute('fill', color); el.setAttribute('fill-opacity', normalizedOpacity * 0.4);
      el.setAttribute('stroke', color); el.setAttribute('stroke-width', '1');
    } else {
      el = document.createElementNS(_svgNS, 'path');
      el.setAttribute('d', _pathD(points));
      el.setAttribute('fill', 'none'); el.setAttribute('stroke', color);
      const isPen = type === 'stroke';
      if (isPen && pressures.length > 0) {
/* meldex-core.part03.js */
        const avgP = pressures.reduce((a, b) => a + b, 0) / pressures.length;
        el.setAttribute('stroke-width', Math.max(1, avgP * 8));
      } else {
        el.setAttribute('stroke-width', isPen ? '3' : '12');
      }
      el.setAttribute('stroke-opacity', type === 'marker' ? String(normalizedOpacity * 0.5) : String(normalizedOpacity));
      el.setAttribute('stroke-linecap', 'round'); el.setAttribute('stroke-linejoin', 'round');
    }
    if (annId) el.dataset.annId = annId;
    layer.appendChild(el);
    return el;
  }
  function _saRectData(pts) {
    const a = pts?.[0] || [0, 0], b = pts?.[pts.length - 1] || a;
    const x1 = Number(a[0]) || 0, y1 = Number(a[1]) || 0, x2 = Number(b[0]) || 0, y2 = Number(b[1]) || 0;
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
  }
  function _saApplyRect(el, data, color, opacity, preview) {
    const normalizedOpacity = _saNormalizeOpacity(opacity, 1);
    el.setAttribute('x', Number(data?.x) || 0); el.setAttribute('y', Number(data?.y) || 0);
    el.setAttribute('width', Math.max(1, Number(data?.width) || 0)); el.setAttribute('height', Math.max(1, Number(data?.height) || 0));
    el.setAttribute('fill', color); el.setAttribute('fill-opacity', String(normalizedOpacity * (preview ? 0.2 : 0.4)));
    el.setAttribute('stroke', color); el.setAttribute('stroke-width', '1'); el.setAttribute('stroke-opacity', String(normalizedOpacity));
    if (preview) el.setAttribute('stroke-dasharray', '4,4'); else el.removeAttribute('stroke-dasharray');
    return el;
  }
  function _renderRect(data, color, opacity, annId) {
    const el = _saApplyRect(document.createElementNS(_svgNS, 'rect'), data, color, opacity, false);
    if (annId) el.dataset.annId = annId;
    layer.appendChild(el);
    return el;
  }

  function _saCurrentTargetPath() {
    return typeof getTargetPath === 'function' ? String(getTargetPath() || '') : '';
  }

  function _saParseAnnotationData(item, message = '一部のアノテートデータを読み込めませんでした') {
    const raw = item?.data;
    if (raw == null || raw === '') return {};
    if (typeof raw !== 'string') return raw || {};
    try {
      return JSON.parse(raw) || {};
    } catch (error) {
      _saReportSaveFailure(error, message);
      return null;
    }
  }

  function _syncStandaloneNoteInteractivity() {
    container.querySelectorAll('.sa-note').forEach(n => {
      n.style.pointerEvents = _ann.active ? 'auto' : 'none';
    });
  }

  function _saNotePayload(data, textarea, note) {
    const width = Math.max(
      120,
      Math.round(Math.max(note.offsetWidth || 0, (textarea.offsetWidth || 0) + 16, Number(data.width) || 180))
    );
    const height = Math.max(
      60,
      Math.round(Math.max(note.offsetHeight || 0, (textarea.offsetHeight || 0) + 16, Number(data.height) || 100))
    );
    return { ...data, text: textarea.value, width, height };
  }

  function _saClampNotePosition(x, y, width, height) {
    const scrollLeft = container.scrollLeft || 0;
    const scrollTop = container.scrollTop || 0;
    const viewportWidth = Math.max(0, container.clientWidth || 0);
    const viewportHeight = Math.max(0, container.clientHeight || 0);
    const maxX = scrollLeft + Math.max(0, viewportWidth - Math.max(0, width || 0));
    const maxY = scrollTop + Math.max(0, viewportHeight - Math.max(0, height || 0));
    return {
      x: Math.min(Math.max(Number(x) || 0, scrollLeft), maxX),
      y: Math.min(Math.max(Number(y) || 0, scrollTop), maxY),
    };
  }

  function _saFitNoteData(data) {
    const viewportWidth = Math.max(120, container.clientWidth || 180);
    const viewportHeight = Math.max(60, container.clientHeight || 100);
    data.width = Math.min(viewportWidth, Math.max(120, Number(data.width) || 180));
    data.height = Math.min(viewportHeight, Math.max(60, Number(data.height) || 100));
    Object.assign(data, _saClampNotePosition(data.x, data.y, data.width, data.height));
    return data;
  }

  function _applyStandaloneNoteSize(note, textarea, data) {
    _saFitNoteData(data);
    const width = data.width;
    const height = data.height;
    note.style.width = width + 'px';
    note.style.minHeight = height + 'px';
    textarea.style.height = Math.max(40, height - 16) + 'px';
  }

  svg.addEventListener('pointerdown', async (e) => {
    if (!_ann.active) return;
    const pt = _toCoords(e.clientX, e.clientY);
    if (_ann.tool === 'sticky') {
      const targetPath = _saCurrentTargetPath();
      if (!targetPath) {
        _saReportSaveFailure(new Error('missing target path'), 'アノテートの保存先を確認できませんでした');
        return;
      }
      const noteData = _saFitNoteData({ x: pt.x, y: pt.y, width: 180, height: 100, text: '' });
      try {
        const res = await apiPost('/annotations', { target_path: targetPath, type: 'comment', shape: 'sticky', data: noteData, color: _ann.color, opacity: _ann.opacity, user: _getUser() });
        if (_saCurrentTargetPath() !== targetPath) return;
        _renderNote(res.id, noteData, _ann.color);
      } catch (error) { _saReportSaveFailure(error, '付箋作成に失敗しました'); }
      return;
    }
    if (_ann.tool === 'eraser') {
      const els = Array.from(layer.querySelectorAll('path, polygon, rect')).reverse();
      for (const el of els) {
        if (el.classList.contains('ann-preview')) continue;
        if (_saElementHit(el, pt.x, pt.y, 10)) {
          try {
            if (el.dataset.annId) await _saDeleteAnnotation(el.dataset.annId);
            el.remove();
          } catch (error) {
            _saReportSaveFailure(error, 'アノテートを削除できませんでした');
          }
          break;
        }
      }
      for (const n of container.querySelectorAll('.sa-note')) {
        const r = n.getBoundingClientRect(); const cr = container.getBoundingClientRect();
        const nx = r.left - cr.left, ny = r.top - cr.top;
        if (pt.x >= nx - 5 && pt.x <= nx + r.width + 5 && pt.y >= ny - 5 && pt.y <= ny + r.height + 5) {
          await _saDeleteNoteElement(n);
          break;
        }
      }
      return;
    }
    const targetPath = _saCurrentTargetPath();
    if (!targetPath) {
      _saReportSaveFailure(new Error('missing target path'), 'アノテートの保存先を確認できませんでした');
      return;
    }
    _ann.drawing = true;
    _ann.targetPath = targetPath;
    _ann.path = [[pt.x, pt.y]]; _ann.pressures = [e.pressure || 0.5];
    svg.setPointerCapture(e.pointerId);
  });

  svg.addEventListener('pointermove', (e) => {
    if (!_ann.drawing) return;
    const pt = _toCoords(e.clientX, e.clientY);
    _ann.path.push([pt.x, pt.y]); _ann.pressures.push(e.pressure || 0.5);
    let preview = layer.querySelector('.ann-preview');
    const previewTag = _ann.tool === 'lasso' ? 'polygon' : (_ann.tool === 'rect' ? 'rect' : 'path');
    if (!preview || preview.tagName.toLowerCase() !== previewTag) { preview?.remove(); preview = document.createElementNS(_svgNS, previewTag); preview.classList.add('ann-preview'); layer.appendChild(preview); }
    if (_ann.tool === 'rect') {
      _saApplyRect(preview, _saRectData(_ann.path), _ann.color, _ann.opacity, true);
    } else if (_ann.tool === 'lasso') {
      preview.setAttribute('points', _ann.path.map(p => p.join(',')).join(' '));
      preview.setAttribute('fill', _ann.color); preview.setAttribute('fill-opacity', '0.2');
      preview.setAttribute('stroke', _ann.color); preview.setAttribute('stroke-width', '1'); preview.setAttribute('stroke-dasharray', '4,4');
    } else {
      preview.setAttribute('d', _pathD(_ann.path)); preview.setAttribute('fill', 'none'); preview.setAttribute('stroke', _ann.color);
      preview.setAttribute('stroke-width', _ann.tool === 'pen' ? '3' : '12');
      preview.setAttribute('stroke-opacity', _ann.tool === 'marker' ? String(_saNormalizeOpacity(_ann.opacity, 1) * 0.5) : String(_saNormalizeOpacity(_ann.opacity, 1))); preview.setAttribute('stroke-linecap', 'round');
    }
  });

  svg.addEventListener('pointerup', async () => {
    if (!_ann.drawing) return;
    _ann.drawing = false;
    layer.querySelector('.ann-preview')?.remove();
    if (_ann.path.length < 2) {
      _ann.path = []; _ann.pressures = []; _ann.targetPath = '';
      return;
    }
    const type = _ann.tool === 'rect' ? 'rect' : (_ann.tool === 'lasso' ? 'lasso' : (_ann.tool === 'marker' ? 'marker' : 'stroke'));
    const data = type === 'rect' ? _saRectData(_ann.path) : { points: _ann.path, pressures: _ann.pressures };
    const targetPath = _ann.targetPath || _saCurrentTargetPath();
    if (!targetPath || _saCurrentTargetPath() !== targetPath) {
      _ann.path = []; _ann.pressures = []; _ann.targetPath = '';
      return;
    }
    try {
      const res = await apiPost('/annotations', { target_path: targetPath, type, data, color: _ann.color, opacity: _ann.opacity, user: _getUser() });
      if (_saCurrentTargetPath() !== targetPath) return;
      if (type === 'rect') _renderRect(data, _ann.color, _ann.opacity, res.id);
      else _renderStroke(type, _ann.path, _ann.pressures, _ann.color, _ann.opacity, res.id);
    } catch (error) { _saReportSaveFailure(error); }
    finally { _ann.path = []; _ann.pressures = []; _ann.targetPath = ''; }
  });

  function _isStandaloneNoteAnnotation(item, data) {
    if (!item || data?.deleted) return false;
    const type = String(item.type || '');
    const shape = String(item.shape || data?.shape || '');
    const hasPosition = data && (data.x != null || data.y != null || data.width != null || data.height != null);
    if (type === 'comment') {
      return shape === 'sticky' || data?.noteType === 'sticky' || hasPosition;
    }
    return type === 'note' || type === 'sticky';
  }

  function _renderNote(annId, data, color) {
    const note = document.createElement('div');
    note.className = 'sa-note'; note.dataset.annId = annId;
    _saFitNoteData(data);
    note.style.cssText = `position:absolute;box-sizing:border-box;left:${data.x}px;top:${data.y}px;width:${data.width||180}px;min-height:${data.height||100}px;background:${color};color:#333;padding:8px;border-radius:4px;font-size:12px;cursor:move;z-index:12;border:1px solid rgba(0,0,0,0.15);`;
    const textarea = document.createElement('textarea');
    textarea.value = data.text || '';
    textarea.style.cssText = 'box-sizing:border-box;width:100%;height:80px;background:transparent;border:none;color:#333;font-size:12px;resize:both;outline:none;';
    note.style.pointerEvents = _ann.active ? 'auto' : 'none';
    _applyStandaloneNoteSize(note, textarea, data);
    textarea.onblur = async () => {
      const previousData = { ...data };
      const previousStyle = {
        width: note.style.width,
        minHeight: note.style.minHeight,
        textareaHeight: textarea.style.height,
      };
      Object.assign(data, _saNotePayload(data, textarea, note));
      try {
        await _saUpdateAnnotation(annId, { data: { ...data } });
      } catch (error) {
        Object.keys(data).forEach(key => { delete data[key]; });
        Object.assign(data, previousData);
        note.style.width = previousStyle.width;
        note.style.minHeight = previousStyle.minHeight;
        textarea.style.height = previousStyle.textareaHeight;
        textarea.value = previousData.text || '';
        _saReportSaveFailure(error);
      }
    };
    note.appendChild(textarea);
    let dx = 0, dy = 0;
    note.addEventListener('pointerdown', (e) => {
      if (_ann.active && _ann.tool === 'eraser') {
        e.preventDefault();
        e.stopPropagation();
        _saDeleteNoteElement(note);
        return;
      }
      if (e.target === textarea) return; e.preventDefault();
      const rect = note.getBoundingClientRect();
      dx = e.clientX - rect.left; dy = e.clientY - rect.top;
      const previous = {
        x: data.x || 0,
        y: data.y || 0,
        text: data.text || '',
        width: data.width,
        height: data.height,
        left: note.style.left,
        top: note.style.top,
        noteWidth: note.style.width,
        noteMinHeight: note.style.minHeight,
        textareaHeight: textarea.style.height,
      };
      const onMove = (e2) => {
        const pt = _toCoords(e2.clientX - dx, e2.clientY - dy);
        const fitted = _saClampNotePosition(pt.x, pt.y, note.offsetWidth, note.offsetHeight);
        note.style.left = fitted.x + 'px';
        note.style.top = fitted.y + 'px';
      };
      const onUp = async () => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        Object.assign(data, _saNotePayload(data, textarea, note), {
          x: parseFloat(note.style.left) || 0,
          y: parseFloat(note.style.top) || 0,
        });
        try {
          await _saUpdateAnnotation(annId, { data: { ...data } });
        } catch (error) {
          data.x = previous.x;
          data.y = previous.y;
          data.text = previous.text;
          data.width = previous.width;
          data.height = previous.height;
          note.style.left = previous.left;
          note.style.top = previous.top;
          note.style.width = previous.noteWidth;
          note.style.minHeight = previous.noteMinHeight;
          textarea.style.height = previous.textareaHeight;
          textarea.value = previous.text;
          _saReportSaveFailure(error);
        }
      };
      document.addEventListener('pointermove', onMove); document.addEventListener('pointerup', onUp);
    });
    container.appendChild(note);
  }

  async function loadAnnotations(targetPath) {
    const requestSeq = ++_loadAnnotationsSeq;
    const requestedTarget = String(targetPath || '');
    layer.innerHTML = ''; container.querySelectorAll('.sa-note').forEach(n => n.remove());
    if (!requestedTarget) return;
    try {
      const items = await apiFetch('/annotations?target=' + encodeURIComponent(requestedTarget));
      const activeTarget = typeof getTargetPath === 'function' ? String(getTargetPath() || '') : requestedTarget;
      if (requestSeq !== _loadAnnotationsSeq || activeTarget !== requestedTarget) return;
      items.forEach(item => {
        const data = _saParseAnnotationData(item);
        if (!data) return;
        if (_isStandaloneNoteAnnotation(item, data)) _renderNote(item.id, data, item.color);
        else if (item.type === 'comment' || item.type === 'note' || item.type === 'sticky') return;
        else if (item.type === 'rect' && data?.width != null && data?.height != null) _renderRect(data, item.color, item.opacity, item.id);
        else if (data.points) _renderStroke(item.type, data.points, data.pressures || [], item.color, item.opacity, item.id);
      });
      _syncStandaloneNoteInteractivity();
    } catch (error) {
      if (requestSeq === _loadAnnotationsSeq) _saReportSaveFailure(error, 'アノテートを読み込めませんでした');
    }
  }

  function toggle(active) {
    if (active === undefined) active = !_ann.active;
    _ann.active = active;
    svg.style.pointerEvents = active ? 'auto' : 'none';
    svg.style.cursor = active ? (_ann.tool === 'eraser' ? 'not-allowed' : _ann.tool === 'sticky' ? 'cell' : 'crosshair') : '';
    svg.style.outline = active ? '2px solid color-mix(in srgb, var(--ui-accent, var(--accent)) 30%, transparent)' : '';
    hitRect.setAttribute('pointer-events', active ? 'all' : 'none');
    _syncStandaloneNoteInteractivity();
  }
  function setTool(tool) { _ann.tool = tool; if (_ann.active) svg.style.cursor = tool === 'eraser' ? 'not-allowed' : tool === 'sticky' ? 'cell' : 'crosshair'; }
  function setColor(c) { _ann.color = c; }
  function setOpacity(o) {
    const opacity = _saNormalizeOpacity(o, 1);
    _ann.opacity = opacity;
    svg.style.opacity = opacity;
    container.querySelectorAll('.sa-note').forEach(n => { n.style.opacity = opacity; });
  }
  function destroy() { svg.remove(); container.querySelectorAll('.sa-note').forEach(n => n.remove()); }

  return { svg, layer, ann: _ann, toggle, loadAnnotations, setTool, setColor, setOpacity, destroy };
}

const STANDALONE_MARKUP_TOOLBAR_CSS = `
.sa-markup-toolbar {
  position: fixed;
  z-index: 55;
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid var(--border, #333);
  border-radius: 8px;
  border-bottom: 1px solid var(--border, #333);
  background: var(--ui-popup-bg, var(--bg2, #252525));
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
  bottom: 60px;
  left: 50%;
  transform: translateX(-50%);
}
.sa-markup-toolbar .sa-tb-btn,
.sa-markup-toolbar .sa-markup-color-btn,
.sa-markup-toolbar .sa-markup-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  min-width: 28px;
  height: 28px;
  min-height: 28px;
  padding: 0;
  border: 1px solid var(--border, #333);
  border-radius: 4px;
  background: transparent;
  color: var(--fg, #d4d4d4);
  cursor: pointer;
}
.sa-markup-toolbar .sa-tb-btn:hover,
.sa-markup-toolbar .sa-markup-color-btn:hover,
.sa-markup-toolbar .sa-markup-close-btn:hover {
  background: var(--bg3, #2d2d2d);
  border-color: var(--accent, #569cd6);
}
.sa-markup-toolbar .sa-tb-btn.active,
.sa-markup-toolbar .sa-tb-btn[aria-pressed="true"] {
  background: var(--accent, #569cd6);
  border-color: var(--accent, #569cd6);
  color: var(--ui-accent-fg, var(--ui-selection-fg));
}
.sa-markup-toolbar .sa-tb-btn svg {
  width: 18px;
  height: 18px;
}
.sa-markup-toolbar .sa-markup-close-btn svg {
  width: 14px;
  height: 14px;
}
.sa-markup-color-swatch {
  width: 18px;
  height: 18px;
  border: 2px solid var(--border, #333);
  border-radius: 999px;
  pointer-events: none;
}
.sa-markup-palette {
  position: fixed;
  z-index: 56;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  width: 188px;
  padding: 6px;
  border: 1px solid var(--border, #333);
  border-radius: 6px;
  background: var(--ui-popup-bg, var(--bg2, #252525));
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
}
.sa-markup-color-dot {
  width: 24px;
  min-width: 24px;
  height: 24px;
  min-height: 24px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 999px;
  cursor: pointer;
}
@media (max-width: 640px) {
  .sa-markup-toolbar {
    left: 8px;
    right: 8px;
    bottom: calc(12px + env(safe-area-inset-bottom, 0px));
    transform: none;
    justify-content: center;
    flex-wrap: wrap;
    gap: 6px;
    max-width: calc(100vw - 16px);
    padding: 6px;
  }
  .sa-markup-toolbar .sa-tb-btn,
  .sa-markup-toolbar .sa-markup-color-btn,
  .sa-markup-toolbar .sa-markup-close-btn {
    width: 44px;
    min-width: 44px;
    height: 44px;
    min-height: 44px;
  }
  .sa-markup-toolbar .sa-tb-btn svg {
    width: 20px;
    height: 20px;
  }
  .sa-markup-toolbar .sa-markup-close-btn svg {
    width: 18px;
    height: 18px;
  }
  .sa-markup-palette {
    width: min(260px, calc(100vw - 16px));
    gap: 6px;
    padding: 8px;
  }
  .sa-markup-color-dot {
    width: 44px;
    min-width: 44px;
    height: 44px;
    min-height: 44px;
  }
}`;

function _ensureStandaloneMarkupToolbarStyles() {
  if (document.getElementById('meldex-standalone-markup-toolbar-styles')) return;
  const style = document.createElement('style');
  style.id = 'meldex-standalone-markup-toolbar-styles';
  style.textContent = STANDALONE_MARKUP_TOOLBAR_CSS;
  document.head.appendChild(style);
}

function createMarkupToolbar(markup, parentEl) {
  _ensureStandaloneMarkupToolbarStyles();
  let tb = parentEl.querySelector('.sa-markup-toolbar');
  if (tb) return tb;
  tb = document.createElement('div');
  tb.className = 'sa-toolbar sa-markup-toolbar';
  tb.dataset.markupToolbar = '1';
  tb.setAttribute('role', 'toolbar');
  tb.setAttribute('aria-label', 'アノテートツールバー');
  let palette = null;
  let closePaletteTimer = null;
  let paletteOutsideHandler = null;
  let paletteKeyHandler = null;
  const closePalette = () => {
    if (closePaletteTimer) clearTimeout(closePaletteTimer);
    closePaletteTimer = null;
    if (paletteOutsideHandler) document.removeEventListener('pointerdown', paletteOutsideHandler, true);
    if (paletteKeyHandler) document.removeEventListener('keydown', paletteKeyHandler, true);
    paletteOutsideHandler = null;
    paletteKeyHandler = null;
    palette?.remove();
    palette = null;
    colorBtn?.setAttribute?.('aria-expanded', 'false');
  };
  const updateToolButtons = (selectedBtn) => {
    tb.querySelectorAll('.sa-tb-btn').forEach(b => {
      const active = b === selectedBtn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };
  [{ name:'pen',icon:'pencil',title:'ペン' },{ name:'lasso',icon:'lasso',title:'投げ縄' },{ name:'rect',icon:'square',title:'矩形塗り' },{ name:'eraser',icon:'eraser',title:'消しゴム' },{ name:'sticky',icon:'stickyNote',title:'付箋' }].forEach(t => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sa-tb-btn' + (t.name === 'pen' ? ' active' : '');
    btn.dataset.tool = t.name; btn.title = t.title; btn.setAttribute('aria-label', t.title); btn.setAttribute('aria-pressed', t.name === 'pen' ? 'true' : 'false'); btn.innerHTML = lucide(t.icon, 18);
    btn.onclick = () => { markup.setTool(t.name); updateToolButtons(btn); };
    tb.appendChild(btn);
  });
  const colorBtn = document.createElement('button');
  colorBtn.type = 'button';
  colorBtn.className = 'sa-markup-color-btn';
  colorBtn.title = '色';
  colorBtn.setAttribute('aria-label', 'アノテート色');
  colorBtn.setAttribute('aria-haspopup', 'dialog');
  colorBtn.setAttribute('aria-expanded', 'false');
  const colorSwatch = document.createElement('span');
  colorSwatch.className = 'sa-markup-color-swatch';
  colorSwatch.style.background = markup.ann.color || PALETTE_COLORS[0];
  colorBtn.appendChild(colorSwatch);
  colorBtn.onclick = () => {
    if (palette) { closePalette(); return; }
    palette = document.createElement('div');
    palette.className = 'sa-palette sa-markup-palette';
    palette.setAttribute('role', 'dialog');
    palette.setAttribute('aria-label', 'アノテート色');
    PALETTE_COLORS.forEach(c => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = 'sa-markup-color-dot';
      dot.title = c;
      dot.setAttribute('aria-label', `アノテート色 ${c}`);
      dot.style.background = c;
      dot.onclick = () => { markup.setColor(c); colorSwatch.style.background = c; closePalette(); };
      palette.appendChild(dot);
    });
    document.body.appendChild(palette);
    colorBtn.setAttribute('aria-expanded', 'true');
    positionPopup(palette, colorBtn.getBoundingClientRect(), { prefer: 'right', gap: 8, avoidRect: tb.getBoundingClientRect() });
    paletteKeyHandler = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      closePalette();
      const target = colorBtn.classList.contains('gb-tbo-hidden')
        ? tb.querySelector('.gb-toolbar-overflow-button') : colorBtn;
      target?.focus();
    };
    paletteOutsideHandler = (ev) => { if (!palette?.contains(ev.target) && !colorBtn.contains(ev.target)) closePalette(); };
    closePaletteTimer = setTimeout(() => {
      document.addEventListener('pointerdown', paletteOutsideHandler, true);
      document.addEventListener('keydown', paletteKeyHandler, true);
    }, 0);
  };
  tb.appendChild(colorBtn);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'sa-markup-close-btn';
  closeBtn.innerHTML = lucide('x', 14); closeBtn.title = '閉じる'; closeBtn.setAttribute('aria-label', '閉じる');
  closeBtn.onclick = () => { closePalette(); markup.toggle(false); tb.style.display = 'none'; const trigger = document.getElementById('btn-markup'); trigger?.classList.remove('active'); trigger?.setAttribute?.('aria-pressed', 'false'); };
  tb.appendChild(closeBtn);
  parentEl.appendChild(tb);
  return tb;
}

// === ポップアップ位置制御（共通ヘルパー） ===
// pywebview/WebView2環境ではwindow.innerWidth/Heightが不正確な場合があるため
// document.documentElement.clientWidth/Heightを使用する
function _popupCssRect(rect, z) {
  if (!rect) return null;
  const left = Number(rect.left);
  const right = Number(rect.right);
  const top = Number(rect.top);
  const bottom = Number(rect.bottom);
  if (![left, right, top, bottom].every(Number.isFinite)) return null;
  return { left: left / z, right: right / z, top: top / z, bottom: bottom / z };
}

function _popupClampValue(value, min, max) {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function _popupRectsOverlap(a, b, gap = 0) {
  if (!a || !b) return false;
  return !(
    a.right <= b.left - gap
    || a.left >= b.right + gap
    || a.bottom <= b.top - gap
    || a.top >= b.bottom + gap
  );
}

function _popupCandidateRect(left, top, width, height) {
  return { left, top, right: left + width, bottom: top + height };
}

function _fitPopupAroundAvoidRect(baseLeft, baseTop, pw, ph, vw, vh, gap, avoid) {
  if (!avoid) return { left: baseLeft, top: baseTop };
  const maxLeft = vw - pw - gap;
  const maxTop = vh - ph - gap;
  const xNearAnchor = _popupClampValue(baseLeft, gap, maxLeft);
  const yNearAnchor = _popupClampValue(baseTop, gap, maxTop);
  const candidates = [
    { left: xNearAnchor, top: avoid.bottom + gap, side: 'below', space: vh - avoid.bottom - gap },
    { left: xNearAnchor, top: avoid.top - ph - gap, side: 'above', space: avoid.top - gap },
    { left: avoid.right + gap, top: yNearAnchor, side: 'right', space: vw - avoid.right - gap },
    { left: avoid.left - pw - gap, top: yNearAnchor, side: 'left', space: avoid.left - gap },
  ];

  for (const candidate of candidates) {
    const left = _popupClampValue(candidate.left, gap, maxLeft);
    const top = _popupClampValue(candidate.top, gap, maxTop);
    const rect = _popupCandidateRect(left, top, pw, ph);
    const fitsViewport = left >= gap && top >= gap && rect.right <= vw - gap && rect.bottom <= vh - gap;
    if (fitsViewport && !_popupRectsOverlap(rect, avoid, 0)) return { left, top };
  }

  const vertical = candidates
    .filter(c => c.side === 'below' || c.side === 'above')
    .filter(c => c.space >= 72)
    .sort((a, b) => b.space - a.space)[0];
  if (vertical) {
    const left = _popupClampValue(vertical.left, gap, maxLeft);
    const top = vertical.side === 'above'
      ? Math.max(gap, avoid.top - Math.min(ph, vertical.space) - gap)
      : avoid.bottom + gap;
    return { left, top, maxHeight: Math.max(72, vertical.space) };
  }

  const horizontal = candidates
    .filter(c => c.side === 'right' || c.side === 'left')
    .filter(c => c.space >= 72)
    .sort((a, b) => b.space - a.space)[0];
  if (horizontal) {
    const left = horizontal.side === 'left'
      ? Math.max(gap, avoid.left - Math.min(pw, horizontal.space) - gap)
      : avoid.right + gap;
    const top = _popupClampValue(horizontal.top, gap, maxTop);
    return { left, top, maxWidth: Math.max(72, horizontal.space) };
  }

  return {
    left: _popupClampValue(baseLeft, gap, maxLeft),
    top: _popupClampValue(baseTop, gap, maxTop),
  };
}

function positionPopup(popup, anchorRect, options = {}) {
  window.MeldexMenuIcons?.decorate?.(popup);
  popup.classList.add('gb-popup-surface');
  const z = _getZoom();
  const gap = options.gap ?? 4;
  // 'below' | 'right' | 'left'
  // 'left' はノート縦書き用。縦書きでは本文の続きが下に伸びるため、下へ開くと
  // 直後の文章を隠してしまう。'right' の鏡映しとして左側へ寄せる。
  const preferDirection = options.prefer || 'below';
  // anchorRectはgetBoundingClientRect()由来（viewport pixels）なのでCSS座標に変換
  const ar = _popupCssRect(anchorRect, z);
  const avoid = _popupCssRect(options.avoidRect, z);
  if (!ar) return;
  // 非表示でDOMに追加して測定
  popup.style.maxHeight = '';
  popup.style.maxWidth = '';
  popup.style.overflowY = '';
  popup.style.overflowX = '';
  popup.style.visibility = 'hidden';
  if (!popup.parentNode) document.body.appendChild(popup);
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const pw = popup.offsetWidth;
  const ph = popup.offsetHeight;
  // 初期のスタイル変更と寸法読取をまとめ、層の確認で同じ配置を再計算しない。
  window.GBModalShell?.raiseLayer?.(popup);
  let left, top;
  if (preferDirection === 'right') {
    // 右に表示、収まらなければ左
    left = ar.right + gap;
    if (left + pw > vw) left = Math.max(gap, ar.left - pw - gap);
    if (left + pw > vw) left = Math.max(gap, vw - pw - gap);
    top = ar.top;
  } else if (preferDirection === 'left') {
    // 左に表示、収まらなければ右
    left = ar.left - pw - gap;
    if (left < gap) left = Math.min(vw - pw - gap, ar.right + gap);
    if (left < gap) left = gap;
    top = ar.top;
  } else {
    // 下に表示
    left = ar.left;
    top = ar.bottom + gap;
  }
  // 右端チェック
  if (left + pw > vw) left = Math.max(gap, vw - pw - gap);
  // 下端チェック
  const spaceBelow = vh - ar.bottom - gap;
  const spaceAbove = ar.top - gap;
  if (top + ph > vh) {
    if (ph <= spaceAbove) {
      top = ar.top - ph - gap;
    } else if (spaceBelow >= spaceAbove) {
      top = ar.bottom + gap;
      popup.style.maxHeight = Math.max(120, spaceBelow) + 'px';
      popup.style.overflowY = 'auto';
    } else {
      top = gap;
      popup.style.maxHeight = Math.max(120, spaceAbove) + 'px';
      popup.style.overflowY = 'auto';
    }
  }
  // 上端チェック
  if (top < gap) top = gap;
  if (avoid) {
    const fitted = _fitPopupAroundAvoidRect(left, top, pw, ph, vw, vh, gap, avoid);
    left = fitted.left;
    top = fitted.top;
    if (fitted.maxHeight != null) {
      popup.style.maxHeight = fitted.maxHeight + 'px';
      popup.style.overflowY = 'auto';
    }
    if (fitted.maxWidth != null) {
      popup.style.maxWidth = fitted.maxWidth + 'px';
      popup.style.overflowX = 'auto';
    }
  }
  popup.style.left = left + 'px';
  popup.style.top = top + 'px';
  popup.style.visibility = 'visible';
  // 最終安全策: clampPopupToViewportで確実にビューポート内に収める
  clampPopupToViewport(popup);
}

// ============================================================
// 長押し検知ヘルパー: iPad など contextmenu が安定しない環境向けに、
// タッチ/ペン入力の長押しで handler を発火させる。マウスは触らない
// （従来の contextmenu で右クリックメニューがそのまま使える）。
//
// 使い方:
//   addLongPressHandler(el, (ev) => { myMenuFn(ev, ...); });
//   ev は clientX/Y/target/currentTarget/preventDefault/stopPropagation を
//   持つ合成オブジェクト。既存の contextmenu ハンドラにそのまま渡せる。
// ============================================================
function addLongPressHandler(el, handler, opts = {}) {
  const DURATION = opts.duration ?? opts.delayMs ?? 500;
  const MOVE_THRESHOLD = opts.moveThreshold ?? opts.moveTolerance ?? 10;
  let timer = null;
  let startX = 0, startY = 0;
  let fired = false;
  let touchStartEv = null;

  const cancel = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };

  el.addEventListener('pointerdown', (e) => {
    // タッチと Apple Pencil 等のペン入力のみ対象。マウスは無視
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
    if (e.button !== 0 && e.button !== undefined && e.button !== -1) return;
    cancel();
    fired = false;
    startX = e.clientX;
    startY = e.clientY;
    touchStartEv = e;
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      const contextEvent = {
        meldexLongPress: true,
        clientX: startX,
        clientY: startY,
        target: touchStartEv?.target || el,
        currentTarget: el,
        pointerType: touchStartEv?.pointerType || 'touch',
        preventDefault: () => {},
        stopPropagation: () => {},
      };
      const decorateAnnotations = window.GBAnnotationHighlights?.prepareMenu?.(contextEvent);
      handler(contextEvent);
      if (decorateAnnotations) setTimeout(decorateAnnotations, 0);
    }, DURATION);
  });

  el.addEventListener('pointermove', (e) => {
    if (!timer) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (dx * dx + dy * dy > MOVE_THRESHOLD * MOVE_THRESHOLD) cancel();
  });

  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => {
    el.addEventListener(ev, cancel);
  });

  // 長押し発火後の click / contextmenu は同ノードの他リスナーも含めて抑止
  // （stopPropagation だと同ノードの bubble リスナーが走る可能性があるため
  //  stopImmediatePropagation を使う）
  el.addEventListener('click', (e) => {
    if (fired) { e.stopImmediatePropagation(); e.preventDefault(); fired = false; }
  }, true);
  el.addEventListener('contextmenu', (e) => {
    if (fired) { e.stopImmediatePropagation(); e.preventDefault(); fired = false; }
  }, true);
}

function _isNativeContextMenuSurface(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return !!target.closest('#html-view, #html-iframe');
}

// Meldex 全域でブラウザ標準右クリックメニューを抑止（input / textarea / HTMLビューワー は除外）。
// 旧 gb-editor.part04.js のルビハンドラ冒頭にあった同処理をここへ移管（capture phase）。
document.addEventListener('contextmenu', (e) => {
  if (_isNativeContextMenuSurface(e.target)) return;
  if (!e.target.matches('input, textarea')) e.preventDefault();
}, true);

// ============================================================
// 確認ダイアログ（モーダル）
// ============================================================
let _showConfirmDialogSeq = 0;
function showConfirmDialog(message, onOk, onCancel) {
  const focusReturnTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialogId = 'show-confirm-dialog-' + (++_showConfirmDialogSeq);
  if (typeof window.GBUI?.createModal !== 'function') {
    throw new Error('確認ダイアログを初期化できませんでした。');
  }

  const body = document.createElement('div');
  body.id = dialogId + '-body';
  body.className = 'modal-body show-confirm-dialog-body';
  body.dataset.e2eId = 'show-confirm-dialog-body';
  body.textContent = String(message ?? '');

  const buttonRow = document.createElement('div');
  buttonRow.className = 'btn-row show-confirm-dialog-actions';
  buttonRow.dataset.e2eId = 'show-confirm-dialog-actions';

  // 2026-08-13: 133ダイアログ統一で外枠が旧 .modal から共通の .gb-modal へ変わり、
  // .modal button 側にしか無かった見た目（パディング・枠線・サイズ）が当たらなくなって
  // いた。cancel-btn/ok-btn/primary は既存のE2E・呼び出し側が参照するクラス名なので残し、
  // 見た目は他の共通ダイアログ（例: db-template-editor-ui の cancel/save ボタン）と揃える
  // 共通ボタンクラスを追加する。
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gb-btn gb-btn-sm cancel-btn';
  cancelBtn.dataset.e2eId = 'show-confirm-dialog-cancel';
  cancelBtn.textContent = 'キャンセル';

  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'gb-btn gb-btn-sm gb-btn-primary primary ok-btn';
  okBtn.dataset.e2eId = 'show-confirm-dialog-ok';
  okBtn.textContent = 'OK';

  buttonRow.append(cancelBtn, okBtn);
  let confirmed = false;
  const modalApi = window.GBUI.createModal({
    id: dialogId,
    title: '確認',
    body,
    footer: buttonRow,
    variant: 'standard',
    extraClass: 'show-confirm-dialog',
    geometryKey: 'show-confirm-dialog',
    initialFocus: okBtn,
    returnFocus: focusReturnTarget || undefined,
    closeLabel: '確認を閉じる',
    closeOnEsc: true,
    closeOnOverlay: true,
    onClose: () => {
      if (confirmed) onOk?.();
      else onCancel?.();
    },
  });
  const { overlay, modal } = modalApi;
  overlay.classList.add('modal-overlay');
  overlay.dataset.e2eId = 'show-confirm-dialog-overlay';
  overlay.dataset.confirmDialog = '1';
  overlay._showConfirmDialogApi = modalApi;
  modal.dataset.e2eId = 'show-confirm-dialog';
  modal.setAttribute('role', 'alertdialog');
  modal.setAttribute('aria-label', '確認');
  modal.setAttribute('aria-describedby', dialogId + '-body');
  okBtn.addEventListener('click', () => {
    confirmed = true;
    modalApi.close('submit');
  });
  cancelBtn.addEventListener('click', () => modalApi.close('cancel'));
  modalApi.open();
  return overlay;
}

// ============================================================
// contentEditable外クリック時の即時blur（2回クリック問題の回避）
// ============================================================
// WebView2/Chromiumでは、contentEditable要素にフォーカスがある状態で
// その外をクリックすると、最初のクリックがフォーカス解除に消費され、
// ターゲットのクリックハンドラが動作しない。
// capture phaseでblurを先に実行することで、1回のクリックで操作可能にする。
function _focusedContentEditableHost(active = document.activeElement) {
  if (!active || active === document.body || active === document.documentElement) return null;
  if (active.contentEditable === 'true' || active.contentEditable === 'plaintext-only' || active.isContentEditable) {
    return active.closest?.('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable]:not([contenteditable="false"])') || active;
  }
  return null;
}

document.addEventListener('pointerdown', (e) => {
  const focused = _focusedContentEditableHost();
  // スマホのボード本文では、書式の選択中に編集を確定しない。
  if (focused && window.MeldexCloudMobileEditBar?.isBoardFormatTarget?.(focused, e.target)) return;
  if (focused && !focused.contains(e.target)) focused.blur();
}, true);

// Export for ES module usage (optional)
if (typeof window !== 'undefined') {
  window.CF = {
    API_BASE, apiFetch, apiPost, apiPut,
    esc, formatFileSize, showStatus, getCssVar, rgbToHex,
    LUCIDE, lucide, fileTypeIcon, replaceIcons,
    FILE_TYPE_LABELS, NATIVE_TYPES, PALETTE_COLORS, PALETTE_BG_COLORS,
    inheritParentTheme, loadThemeFromServer,
    positionPopup,
    initIframeMarkup, initStandaloneMarkup, createMarkupToolbar,
  };
}

function enableCheckboxDragToggle(container, scopeSelector) {
  if (!container || container._cbDragToggleInstalled) return;
  container._cbDragToggleInstalled = true;
  container.addEventListener('pointerdown', (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb || cb.disabled) return;
    if (scopeSelector && !cb.closest(scopeSelector)) return;
    const newState = !cb.checked;
    cb.checked = newState;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    container._cbDragState = { checked: newState };
    e.preventDefault();
    // pointerdown で手動トグル済みのため、同じチェックボックスへ届く後続の
    // ネイティブ click（既定のトグル動作）を1回だけ打ち消す。
    // これが無いと「pointerdownでON→clickでOFF」と往復し、クリックで切り替わらなくなる
    const suppressClick = (clickEv) => {
      // チェックボックス本体だけでなく、包んでいる label 経由の activation も打ち消す
      // （チェックボックスで押してラベル上で離した場合の二重トグル防止）
      const label = cb.closest('label');
      if (clickEv.target !== cb && !(label && label.contains(clickEv.target))) return;
      clickEv.preventDefault();
      clickEv.stopImmediatePropagation();
    };
    document.addEventListener('click', suppressClick, true);
    const onUp = () => {
      delete container._cbDragState;
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      // click は pointerup の後・同一タスク内で配送されるため、打ち消しは次のタスクで解除する
      setTimeout(() => document.removeEventListener('click', suppressClick, true), 0);
    };
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
  container.addEventListener('pointerover', (e) => {
    if (!container._cbDragState) return;
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb || cb.disabled) return;
    if (scopeSelector && !cb.closest(scopeSelector)) return;
    if (cb.checked === container._cbDragState.checked) return;
    cb.checked = container._cbDragState.checked;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
document.addEventListener('DOMContentLoaded', () => {
  enableCheckboxDragToggle(document.body, '.modal-overlay');
}, { once: true });

// ================================================================
// メニュー項目の共通アイコン対応表（2026-11-24）
// メインメニュー・右クリックメニューで、同じ操作には同じアイコンを出すための単一正本。
// 項目側でアイコンを指定していない時だけ、表示名（末尾の「...」「（N件）」等を除いた形）で引く。
// 表にない名前（ファイル名・タグ名など利用者のデータ）には何も足さない。
// ICONLESS は「意図してアイコンを付けない」項目（状態の選択肢・空の印）。
// 対応表は app/tests/test_meldex_menu_icons.py が全メニュー定義と突き合わせる。
// ================================================================
(function () {
  const ICONS = Object.freeze({
    '新規作成': 'plus',
    '検索・置換': 'replace',
    '検索': 'search',
    '開く': 'folderOpen',
    '現在のフォルダを開く': 'folderOpen',
    'Markdownファイルを開く': 'fileText',
    'スライドショー': 'image',
    '表示設定': 'eye',
    'オプションを表示': 'slidersHorizontal',
    'フォルダツリーで表示': 'folderTree',
    'バージョン管理': 'gitBranch',
    'バージョンを保存': 'save',
    'パスをコピー': 'copy',
    'リンクをコピー': 'link',
    'URLをコピー': 'link',
    '移動…': 'folderInput',
    'リンクファイルを作成…': 'link',
    '独立コピーを作成…': 'copyPlus',
    '元ファイルを表示': 'fileSearch',
    'このリンクファイルを外す': 'unlink',
    'リンクファイルとして貼り付け': 'clipboardPaste',
    'Markdownをコピー': 'copy',
    '最近使ったファイル': 'clock',
    '閉じる': 'x',
    '別名で保存': 'save',
    '名前を付けて保存': 'save',
    'ファイルを複製': 'copyPlus',
    'ファイルを削除': 'trash2',
    '印刷': 'printer',
    'CSVからインポート': 'import',
    'Excelからインポート': 'import',
    '旧シナリオからインポート': 'import',
    'シフト表を取り込む': 'import',
    'Excelからシナリオを作成': 'fileSpreadsheet',
    'CSVとして保存': 'download',
    'Excelとして保存': 'download',
    'HTMLとして保存': 'download',
    'Markdownとして保存': 'download',
    'Wordとして保存': 'download',
    'シナリオ形式として保存': 'download',
    '勤怠CSVとして保存': 'download',
    '辞書ファイルを出力': 'download',
    'シフト、実績、作業予定を書き出す': 'download',
    'PNG画像として保存': 'image',
    '画像（PNG）として保存': 'image',
    'SVG画像として保存': 'image',
    'B-MANGAへ送信': 'send',
    'CLIP STUDIO PAINTへ送信': 'send',
    'アーカイブ管理': 'archive',
    'シートに変換': 'db',
    'シートから一括読込': 'db',
    'テンプレート': 'layoutTemplate',
    'シートテンプレート': 'layoutTemplate',
    'ノートテンプレート': 'layoutTemplate',
    '新規トピックのノートテンプレート': 'layoutTemplate',
    'テンプレートに登録': 'bookmarkPlus',
    '現在のノートからテンプレートを作成': 'layoutTemplate',
    '現在のシナリオからテンプレートを作成': 'layoutTemplate',
    '現在のシートからテンプレートを作成': 'layoutTemplate',
    '現在のボードからテンプレートを作成': 'layoutTemplate',
    'シート横断検索': 'databaseSearch',
    '整合性検証': 'shieldCheck',
    '検証ルール管理': 'listChecks',
    '列の表示と順序': 'columns',
    '列を追加': 'columns',
    '行を追加': 'rows3',
    '公開設定': 'globe',
    '公開を更新': 'refreshCw',
    '新規イベント': 'calendarPlus',
    '同期設定': 'calendarSync',
    '新規リンクトピック: ノート': 'link2',
    '新規リンクトピック: シート': 'link2',
    '新規リンクトピック: ボード': 'link2',
    '既存ファイルへのリンクトピック': 'link2',
    'ツール': 'wrench',
    '重複ファイルを検出': 'scanSearch',
    'このフォルダで重複検出': 'scanSearch',
    '画像インデックスを作成': 'fileSearch',
    'このフォルダのインデックス作成': 'fileSearch',
    'この階層を閉じる': 'chevronsDownUp',
    'リネーム': 'pencil',
    'パスを変更': 'folderPen',
    'ワークスペースの管理': 'settings',
    'システム保護': 'shield',
    'プロパティ': 'info',
    'チャットを開く': 'messageSquare',
    '比較': 'columns',
  });
  // 色見本が先頭に付く行（色設定）は色見本をアイコンとして扱う。読み込み中の一時表示は付けない。
  const ICONLESS = Object.freeze(new Set(['(なし)', '（なし）', '設定する', '解除する', 'OS メニュー 読み込み中']));

  function normalizeLabel(label) {
    let text = String(label ?? '').replace(/\s+/g, ' ').trim();
    text = text.replace(/^[✓✔]\s*/, '');
    text = text.replace(/(?:\.\.\.|…)$/, '').trim();
    text = text.replace(/\s*[（(][^（）()]*(?:件|枚)[）)]$/, '').trim();
    return text;
  }

  function resolve(label) {
    const key = normalizeLabel(label);
    if (!key || ICONLESS.has(key)) return '';
    return ICONS[key] || '';
  }

  // 既に描画済みのメニューで、アイコンの無い項目へ対応表のアイコンを足す。
  // 位置合わせの共通処理（positionPopup / clampPopupToViewport）から呼ばれる。何度呼んでもよい。
  function decorate(menu) {
    if (!menu?.querySelectorAll || typeof lucide !== 'function') return;
    if (!menu.matches?.('.gb-context-menu, .ab-dropdown') && !menu.querySelector?.('.gb-context-menu-item')) return;
    menu.querySelectorAll('.gb-context-menu-item, .ab-dropdown-item').forEach((row) => {
      if (row.dataset.menuIconResolved === '1') return;
      row.dataset.menuIconResolved = '1';
      if (row.querySelector('svg, img, .menu-icon, [data-icon], .gb-color-swatch')) return;
      const labelEl = row.querySelector('.menu-label');
      const name = resolve(labelEl ? labelEl.textContent : row.textContent);
      if (!name) return;
      const icon = document.createElement('span');
      icon.className = 'menu-icon';
      icon.dataset.menuIconSource = 'shared';
      icon.innerHTML = lucide(name, 14);
      row.insertBefore(icon, row.firstChild);
    });
  }

  if (typeof window !== 'undefined') {
    window.MeldexMenuIcons = Object.freeze({ icons: ICONS, iconless: ICONLESS, normalizeLabel, resolve, decorate });
  }
})();

// アノテートの塗りの透け具合（2026-11-27）。以前の塗り（投げ縄・矩形塗り・円形塗り）は、保存した
// 不透明度に0.4（描画中は0.2）を掛けて必ず半透明で描いていた。新しい塗りは data.opacityModel に
// 'color-alpha-v1' を持ち、色そのものの不透明度（共通カラーパレットで選ぶ）だけで描く。
// 印のない既存の塗りは、以前と同じ見た目のまま描く（読む時に解釈し、保存し直さない）。
const MELDEX_ANNOTATION_OPACITY_MODEL = 'color-alpha-v1';
const _MELDEX_ANNOTATION_FILL_TYPES = new Set(['lasso', 'rect', 'ellipse-fill']);
function _annotationUsesColorAlpha(data) {
  return !!data && typeof data === 'object' && data.opacityModel === MELDEX_ANNOTATION_OPACITY_MODEL;
}
function _annotationFillOpacity(data, opacity, preview) {
  const value = _normalizeCoreAnnotationOpacity(opacity, 1);
  return _annotationUsesColorAlpha(data) ? value : value * (preview ? 0.2 : 0.4);
}
function _annotationColorAlpha(color) {
  if (typeof parseColorToHexAlpha === 'function') return parseColorToHexAlpha(color).alpha;
  const match = /^#(?:[0-9a-f]{6})([0-9a-f]{2})$/i.exec(String(color || '').trim());
  return match ? parseInt(match[1], 16) / 255 : 1;
}
function _annotationColorWithAlpha(color, alpha) {
  const value = Math.max(0, Math.min(1, Number(alpha)));
  if (typeof parseColorToHexAlpha === 'function' && typeof hexAlphaToRgba === 'function') {
    const parsed = parseColorToHexAlpha(color);
    if (/^#[0-9a-f]{6}$/i.test(parsed.hex)) return hexAlphaToRgba(parsed.hex.toLowerCase(), Math.round(value * 1000) / 1000);
  }
  return color;
}
function _parseCoreAnnotationData(row) {
  const raw = row?.data;
  if (raw && typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw || '{}'); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}
// 描いた後の色の変更（右クリックの「色...」）で、パレットに最初に出す色。今の見た目の透け具合を色に含める。
function _annotationRecolorInitialColor(row) {
  const data = _parseCoreAnnotationData(row);
  const opacity = _normalizeCoreAnnotationOpacity(row?.opacity, 1);
  const color = row?.color || '#c48080';
  if (row?.type === 'marker') return _annotationColorWithAlpha(color, _annotationColorAlpha(color) * opacity * 0.5);
  // 以前の文字のハイライトは色を42%に薄めて描いていた
  if (row?.type === 'highlight' && !_annotationUsesColorAlpha(data)) return _annotationColorWithAlpha(color, _annotationColorAlpha(color) * 0.42);
  if (_MELDEX_ANNOTATION_FILL_TYPES.has(row?.type) && !_annotationUsesColorAlpha(data)) {
    return _annotationColorWithAlpha(color, _annotationColorAlpha(color) * opacity * 0.4);
  }
  return color;
}
// 色の変更で保存する差分。以前のマーカーは通常の線（stroke）へ、以前の塗りは色の不透明度で描く形へ移す
// （保存し直すのは利用者が色を変えたこの時だけ）。どちらも見た目の透け具合は色に引き継ぐ。
function _annotationRecolorUpdate(row, color) {
  const data = _parseCoreAnnotationData(row);
  if (row?.type === 'marker') return { type: 'stroke', color, opacity: 1, data: { ...data, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL } };
  if (row?.type === 'highlight' && !_annotationUsesColorAlpha(data)) {
    return { color, opacity: 1, data: { ...data, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL } };
  }
  if (_MELDEX_ANNOTATION_FILL_TYPES.has(row?.type) && !_annotationUsesColorAlpha(data)) {
    return { color, opacity: 1, data: { ...data, opacityModel: MELDEX_ANNOTATION_OPACITY_MODEL } };
  }
  return { color };
}
// 色を選んでいる間の見た目（保存は閉じた時）。row は色を変えた後の行。
function _paintAnnotationRecolorPreview(el, row) {
  if (!el || !row) return;
  const data = _parseCoreAnnotationData(row);
  const opacity = _normalizeCoreAnnotationOpacity(row.opacity, 1);
  const parts = el.matches?.('path,polygon,rect,ellipse') ? [el] : [...(el.querySelectorAll?.('path,polygon,rect,ellipse') || [])];
  parts.forEach(part => {
    part.setAttribute('stroke', row.color);
    part.setAttribute('stroke-opacity', String(row.type === 'marker' ? opacity * 0.5 : opacity));
    const fill = part.getAttribute('fill');
    if (fill && fill !== 'none') {
      part.setAttribute('fill', row.color);
      part.setAttribute('fill-opacity', String(_annotationFillOpacity(data, opacity, false)));
    }
  });
}
if (typeof window !== 'undefined') {
  Object.assign(window, { MELDEX_ANNOTATION_OPACITY_MODEL, _annotationUsesColorAlpha, _annotationFillOpacity,
    _annotationColorWithAlpha, _annotationRecolorInitialColor, _annotationRecolorUpdate, _paintAnnotationRecolorPreview });
}
