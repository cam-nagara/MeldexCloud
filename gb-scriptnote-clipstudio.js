/* ==============================
   gb-scriptnote-clipstudio.js: Clip Studio / SEP 連携

   gb-scriptnote-editor.js から WebSocket 接続とコピー送信まわりを分離。
   ============================== */

let _sn2SepWs = null;
let _sn2SepConnected = false;
let _sn2SepConnecting = false;
let _sn2SepRefCount = 0;
let _sn2SepReconnectTimer = null;
let _sn2SepToken = '';
let _sn2SepTokenPromise = null;

function _sn2SepAcquire() {
  _sn2SepRefCount++;
  if (_sn2SepRefCount === 1) _sn2SepConnect();
}

function _sn2SepRelease() {
  _sn2SepRefCount = Math.max(0, _sn2SepRefCount - 1);
  if (_sn2SepRefCount === 0) {
    if (_sn2SepReconnectTimer) { clearTimeout(_sn2SepReconnectTimer); _sn2SepReconnectTimer = null; }
    try { _sn2SepWs?.close(); } catch {}
    _sn2SepWs = null;
    _sn2SepConnected = false;
    _sn2SepConnecting = false;
  }
}

async function _sn2FetchSepToken() {
  if (_sn2SepToken) return _sn2SepToken;
  if (_sn2SepTokenPromise) return _sn2SepTokenPromise;
  _sn2SepTokenPromise = fetch((typeof API_BASE !== 'undefined' ? API_BASE : '') + '/sep-token', { cache: 'no-store' })
    .then(async res => {
      if (!res.ok) throw new Error('SEP token unavailable');
      const data = await res.json();
      const token = String(data?.token || '').trim();
      if (!token) throw new Error('SEP token missing');
      _sn2SepToken = token;
      return token;
    })
    .finally(() => { _sn2SepTokenPromise = null; });
  return _sn2SepTokenPromise;
}

function _sn2SepUrl(token) {
  const wsPort = new URLSearchParams(location.search).get('port') || location.port || '8001';
  const host = location.hostname || 'localhost';
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return protocol + '//' + host + ':' + wsPort + '/ws/sep?token=' + encodeURIComponent(token);
}

// デスクトップの軽量外殻では、開いただけでは裏方（連携用の鍵の発行）を起こさない。
// CLIP STUDIO連携の接続は最初の操作（押す・打つ）の後に始める。
let _sn2SepUserActive = document.documentElement?.dataset?.standaloneNative !== '1';
let _sn2SepAwaitingInput = false;
function _sn2SepWaitForInput() {
  if (_sn2SepAwaitingInput) return;
  _sn2SepAwaitingInput = true;
  const resume = () => {
    if (_sn2SepUserActive) return;
    _sn2SepUserActive = true;
    _sn2SepConnect();
  };
  ['pointerdown', 'keydown'].forEach(type => document.addEventListener(type, resume, { capture: true, once: true }));
}

function _sn2SepMessage(e) {
  try {
    const msg = _sn2SepResultMessage(JSON.parse(e.data));
    const w = document.getElementById('sb-warn') || document.getElementById('sb-msg');
    const colorMap = { countdown: 'var(--orange)', progress: 'var(--accent2)', done: 'var(--orange)', status: 'var(--fg2)', error: 'var(--red)' };
    if (w) {
      if (msg.type === 'countdown') w.textContent = `CLIP STUDIO PAINTへ送信: ${msg.seconds}秒後にペースト開始...`;
      else w.textContent = msg.message || '';
      if (w.id === 'sb-warn') w.style.display = w.textContent ? '' : 'none';
      w.style.color = colorMap[msg.type] || '';
      // 接続済み/進行中/完了などの通常状態は失敗ではないため、
      // 「エラー: 」表示（#sb-warn[data-status-kind="error"] / #sb-msg[data-status-kind="error"]、
      // gb-accessibility.css）を誤って出さないよう、実際の失敗時のみ error 扱いにする。
      if (msg.type === 'error') {
        w.dataset.statusKind = 'error';
        if (w.id === 'sb-msg') w.setAttribute('aria-label', 'エラー: ' + w.textContent);
      } else {
        delete w.dataset.statusKind;
        if (w.id === 'sb-msg') w.removeAttribute('aria-label');
      }
      if (msg.type === 'done' && msg.applicationVerified === true) setTimeout(() => {
        w.textContent = '';
        w.style.color = '';
        delete w.dataset.statusKind;
        if (w.id === 'sb-msg') w.removeAttribute('aria-label');
        if (w.id === 'sb-warn') w.style.display = 'none';
      }, 3000);
    }
    _sn2UpdateRunningDialog(msg);
  } catch {}
}

function _sn2StandaloneScenario() {
  return location.pathname.endsWith('/scenario-standalone.html');
}

// The standalone desktop server uses the existing session-checked POST boundary.
async function _sn2ScenarioRequest(payload, keepalive = false) {
  const response = await fetch('/api/scenario/clip-studio', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: payload, keepalive, mode: 'same-origin', redirect: 'error',
  });
  if (!response.ok) throw new Error('CLIP STUDIO連携への送信に失敗しました (' + response.status + ')');
  return response;
}

function _sn2ScenarioChannel() {
  let sending = false;
  const stop = () => _sn2ScenarioRequest(JSON.stringify({command:'stop'}), true);
  const close = () => {
    window.removeEventListener('pagehide', close);
    if (sending) stop().catch(() => {});
  };
  window.addEventListener('pagehide', close);
  const report = error => _sn2SepMessage({data:JSON.stringify({type:'error', message:error.message})});
  async function paste(payload) {
    sending = true;
    try {
      const response = await _sn2ScenarioRequest(payload);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = '', finished = false;
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        const lines = (rest + value).split('\n');
        rest = lines.pop();
        for (const data of lines) {
          const msg = JSON.parse(data);
          if (msg.type === 'done' || msg.type === 'error' ||
              (msg.type === 'status' && msg.message === '中断されました')) finished = true;
          _sn2SepMessage({data});
        }
      }
      if (!finished) throw new Error('送信結果を確認できませんでした。送信先の内容をご確認ください。');
    } catch (error) { report(error); }
    finally { sending = false; }
  }
  return { readyState: WebSocket.OPEN, close, send(payload) {
    if (JSON.parse(payload).command === 'stop') { stop().catch(report); return; }
    if (sending) throw new Error('送信中です');
    paste(payload);
  } };
}

function _sn2SepConnect() {
  if (_sn2StandaloneScenario()) return;
  if (!_sn2SepUserActive) { _sn2SepWaitForInput(); return; }
  if (_sn2SepWs && (_sn2SepWs.readyState === WebSocket.OPEN || _sn2SepWs.readyState === WebSocket.CONNECTING)) return;
  if (_sn2SepRefCount === 0) return;
  if (_sn2SepConnecting) return;
  _sn2SepConnecting = true;
  try {
    _sn2FetchSepToken().then(token => {
      if (_sn2SepRefCount === 0) { _sn2SepConnecting = false; return; }
      _sn2SepWs = new WebSocket(_sn2SepUrl(token));
      _sn2SepWs.onopen = () => { _sn2SepConnected = true; _sn2SepConnecting = false; };
      _sn2SepWs.onclose = () => {
        _sn2SepConnected = false;
        _sn2SepConnecting = false;
        if (_sn2SepRefCount > 0) {
          if (_sn2SepReconnectTimer) clearTimeout(_sn2SepReconnectTimer);
          _sn2SepReconnectTimer = setTimeout(() => { _sn2SepReconnectTimer = null; _sn2SepConnect(); }, 3000);
        }
      };
      _sn2SepWs.onerror = () => { _sn2SepConnected = false; _sn2SepConnecting = false; };
      _sn2SepWs.onmessage = _sn2SepMessage;
    }).catch(() => {
      _sn2SepConnected = false;
      _sn2SepConnecting = false;
    });
  } catch { _sn2SepConnected = false; _sn2SepConnecting = false; }
}

function _sn2GetActiveEditor() {
  // サブパネル・トピック内のエディタが操作対象なら、それを使う（以前はメインパネルのタブしか見ず、
  // サブパネルのシナリオでは書き出し・公開・印刷が「開かれていません」で止まっていた）。
  const host = window.GBEditorHost?.get?.();
  if (host?.kind === 'scriptnote') {
    const editor = host.component?._editor;
    if (editor?.doc) return editor;
  }
  if (typeof GBLayout !== 'undefined' && typeof getComponentInstance === 'function') {
    const paneId = GBLayout.activePane;
    if (paneId) {
      const pane = GBLayout.findNode(GBLayout.root, paneId);
      if (pane?.node) {
        const tab = pane.node.tabs?.[pane.node.activeTabIndex];
        if (tab) {
          const comp = getComponentInstance(tab.id);
          if (comp?._editor?.doc) return comp._editor;
        }
      }
    }
  }
  return null;
}

const _sn2Editors = {};

function _sn2EditorByScope(scope) {
  if (scope) {
    if (!scope.startsWith('scriptnote:')) return _sn2GetActiveEditor();
    const key = scope.slice('scriptnote:'.length);
    if (key && _sn2Editors[key]?.doc) return _sn2Editors[key];
    if (key) {
      const byScopeId = Object.values(_sn2Editors)
        .find(editor => editor?.doc && editor._historyScopeId === key);
      if (byScopeId) return byScopeId;
    }
    return null;
  }
  return _sn2GetActiveEditor();
}

function _captureScriptnoteState(scope) {
  const editor = _sn2EditorByScope(scope);
  if (!editor?.doc) return null;
  editor._syncAllFromDom();
  return editor._takeSnapshot();
}

function _restoreScriptnoteState(snapshot, scope) {
  if (!snapshot) return false;
  const editor = _sn2EditorByScope(scope);
  if (!editor?.doc) return false;
  return editor._applySnapshot(snapshot);
}

async function _sn2ConfirmIncludeAffix() {
  return await cfConfirm('テキストの前後設定（「」（）等）を含めますか？');
}

function _sn2RowsForClipStudio(editor) {
  const rows = Array.isArray(editor?.doc?.rows) ? editor.doc.rows : [];
  let selectedIds = null;
  if (typeof editor?._getVisibleSelectedIds === 'function') {
    selectedIds = editor._getVisibleSelectedIds();
  } else if (editor?._rowSelection instanceof Set) {
    selectedIds = editor._rowSelection;
  }
  if (selectedIds?.size) {
    const selectedRows = rows.filter(row => selectedIds.has(row.id));
    if (selectedRows.length) return selectedRows;
  }
  return rows;
}

async function sn2CopyForClipStudio() {
  const editor = _sn2GetActiveEditor();
  if (!editor?.doc) {
    if (typeof showStatus === 'function') showStatus('シナリオが開かれていません', true);
    return;
  }
  if (typeof editor._syncAllFromDom === 'function') editor._syncAllFromDom();

  if (_sn2StandaloneScenario() && !_sn2SepWs && !window.MeldexStandaloneCloud?.isCloudMode?.()) {
    try {
      const reply = await _sn2ScenarioRequest(JSON.stringify({command:'ping'}));
      if ((await reply.json()).type === 'pong' && !_sn2SepWs && editor === _sn2GetActiveEditor()) {
        _sn2SepWs = _sn2ScenarioChannel();
        _sn2SepConnected = true;
      }
    } catch { /* Preserve clipboard export when Windows integration is unavailable. */ }
    if (editor !== _sn2GetActiveEditor()) return;
  }
  _sn2SepConnect();

  if (_sn2SepConnected && _sn2SepWs && _sn2SepWs.readyState === WebSocket.OPEN) {
    _sn2ShowSepDialog(editor);
    return;
  }

  _sn2ConfirmIncludeAffix().then((includeAffixCb) => {
    const doc = editor.doc;
    const calc = editor._calcPagePanel();
    const rows = _sn2RowsForClipStudio(editor);
    let out = '';
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const rowIndex = doc.rows.indexOf(r);
      const nextIndex = i < rows.length - 1 ? doc.rows.indexOf(rows[i + 1]) : -1;
      const effectiveRole = globalThis.GBScriptNoteRoleModel?.getEffectiveRole?.(doc, r);
      const charaR = effectiveRole?.type || effectiveRole?.style
        || (r.role ? doc.characters?.find(c => !c.isDefault && c.name === r.role) : null);
      if (charaR?.isBreak || charaR?.kind === 'break') { out += '←\r\n'; continue; }
      let plainText = _sn2StripRubyToPlain(r.text || '');
      if (includeAffixCb && plainText) {
        const affix = _sn2GetTextAffix(editor, r);
        plainText = (affix.before || '') + plainText + (affix.after || '');
      }
      if (plainText) out += plainText + '\r\n';
      if (nextIndex >= 0 && calc[rowIndex] && calc[nextIndex] && calc[nextIndex].page !== calc[rowIndex].page) {
        out += '\r\n';
      }
    }
    const onCopied = () => {
      if (typeof showStatus === 'function') showStatus('CLIP STUDIO PAINT用テキストをコピーしました');
    };
    const fallbackCopy = () => {
      const ta = document.createElement('textarea');
      ta.className = 'sn2-clipstudio-copy-buffer';
      ta.setAttribute('aria-hidden', 'true');
      ta.tabIndex = -1;
      ta.readOnly = true;
      ta.value = out;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch {}
      ta.remove();
      onCopied();
    };
    const clipboard = (typeof navigator !== 'undefined') ? navigator.clipboard : null;
    if (clipboard?.writeText) clipboard.writeText(out).then(onCopied).catch(fallbackCopy);
    else fallbackCopy();
  });
}

function _sn2ShowSepDialog(editor) {
  if (document.getElementById('sn2-sep-running-overlay')) return;
  const existing = document.querySelector('[data-e2e-id="scriptnote-clipstudio-send-dialog"]');
  if (existing) {
    existing.querySelector('input, button')?.focus?.();
    return;
  }
  const doc = editor.doc;
  const selectedRows = _sn2RowsForClipStudio(editor);
  const hasSelection = selectedRows.length > 0 && selectedRows.length < doc.rows.length;
  const allChecked = hasSelection ? '' : ' checked';
  const selectedOption = hasSelection
    ? `<label class="sn2-sep-choice"><input type="radio" name="sn2-sep-range" value="selected" data-e2e-id="scriptnote-clipstudio-range-selected" checked> 選択範囲（${selectedRows.length}行）</label>`
    : '';
  const owner = document.activeElement;
  const body = document.createElement('div');
  body.className = 'sn2-sep-modal-body';
  // 部品の安定ID（M-014 S31）: 補足・送信範囲の選択肢は項目ごとに別の値
  body.innerHTML = `<div class="sn2-sep-help">${fieldHelp('「送信」を押した後、カウントダウン中にCLIP STUDIO PAINTのストーリーエディタをクリックしてください', { e2eId: 'scriptnote-clipstudio-help' })}</div>
    <div class="field"><label>送信範囲</label><div class="sn2-sep-range-row">
      <label class="sn2-sep-choice"><input type="radio" name="sn2-sep-range" value="all" data-e2e-id="scriptnote-clipstudio-range-all"${allChecked}> 全行（${doc.rows.length}行）</label>${selectedOption}</div></div>
    <div class="field"><label class="sn2-sep-choice"><input type="checkbox" id="sn2-sep-include-affix"> テキストの前後設定（「」（）等）を含める</label></div>
    <div class="field"><label class="sn2-sep-choice"><input type="checkbox" id="sn2-sep-include-summary"> プロット行も出力する</label></div>
    <div class="field"><label class="sn2-sep-choice"><input type="checkbox" id="sn2-sep-include-break-text"> 区切り行のテキストも出力する</label></div>
    <div class="field"><label class="sn2-sep-choice"><input type="checkbox" id="sn2-sep-skip-blank"> 空白行を出力しない</label></div>
    <div id="sn2-sep-countdown-slot"></div>
    <div id="sn2-sep-break-wait-slot"></div>
    <div id="sn2-sep-status" class="sn2-sep-status" role="status" aria-live="polite"></div>`;
  const cancel = document.createElement('button');
  cancel.type = 'button'; cancel.className = 'gb-btn gb-btn-sm cancel-btn'; cancel.dataset.sn2Role = 'cancel'; cancel.textContent = 'キャンセル';
  const stop = document.createElement('button');
  stop.type = 'button'; stop.className = 'gb-btn gb-btn-sm sn2-sep-stop-btn'; stop.dataset.sn2Role = 'stop'; stop.textContent = '中断';
  const send = document.createElement('button');
  send.type = 'button'; send.className = 'gb-btn gb-btn-sm gb-btn-primary primary ok-btn'; send.dataset.sn2Role = 'send'; send.textContent = '送信';
  [cancel, stop, send].forEach(button => { button.dataset.e2eId = `scriptnote-clipstudio-${button.dataset.sn2Role}`; });
  const modalApi = window.GBUI.createModal({
    id: 'scriptnote-clipstudio-send', title: 'CLIP STUDIO PAINTへ送信', body, footer: [cancel, stop, send],
    variant: 'standard', geometryKey: 'scriptnote-clipstudio-send', minWidth: '0',
    initialFocus: 'input[name="sn2-sep-range"]:checked', returnFocus: owner,
    closeLabel: 'CLIP STUDIO PAINTへ送信を閉じる', closeOnEsc: true, closeOnOverlay: true,
  });
  const o = modalApi.overlay;
  o.dataset.sn2Dialog = 'clipstudio-send';
  o.dataset.e2eId = 'scriptnote-clipstudio-send-overlay';
  modalApi.modal.dataset.e2eId = 'scriptnote-clipstudio-send-dialog';
  modalApi.modal.classList.add('sn2-sep-modal');
  const slot = modalApi.modal.querySelector('#sn2-sep-countdown-slot');
  if (slot && window.GBUI && typeof window.GBUI.buildNumInput === 'function') {
    const control = window.GBUI.buildNumInput({
      label: 'カウントダウン',
      value: 5,
      unit: '秒',
      min: 1,
      max: 60,
      attrs: { id: 'sn2-sep-countdown' }
    });
    control?.classList?.add('sn2-sep-field');
    slot.replaceWith(control);
  } else if (slot) {
    slot.outerHTML = '<div class="field sn2-sep-field"><label for="sn2-sep-countdown">カウントダウン（秒）</label><input id="sn2-sep-countdown" class="sn2-sep-number" type="number" min="1" max="60" value="5"></div>';
  }
  const breakWaitSlot = modalApi.modal.querySelector('#sn2-sep-break-wait-slot');
  if (breakWaitSlot && window.GBUI && typeof window.GBUI.buildNumInput === 'function') {
    const control = window.GBUI.buildNumInput({
      label: 'ページ送り後の待機',
      value: 1.0,
      unit: '秒',
      min: 0,
      max: 10,
      step: 0.1,
      attrs: { id: 'sn2-sep-break-wait' }
    });
    control?.classList?.add('sn2-sep-field');
    breakWaitSlot.replaceWith(control);
  } else if (breakWaitSlot) {
    breakWaitSlot.outerHTML = '<div class="field sn2-sep-field"><label for="sn2-sep-break-wait">ページ送り後の待機（秒）</label><input id="sn2-sep-break-wait" class="sn2-sep-number" type="number" min="0" max="10" step="0.1" value="1.0"></div>';
  }
  const modalBody = modalApi.body;
  [modalApi.modal, modalBody].forEach(element => {
    element.style.setProperty('box-sizing', 'border-box');
    element.style.setProperty('min-width', '0');
    element.style.setProperty('max-width', '100%');
  });
  modalBody.style.setProperty('width', '100%');
  modalBody.style.setProperty('overflow-x', 'hidden', 'important');
  if (window.innerWidth <= 900) {
    modalApi.modal.querySelectorAll('.sn2-sep-field, .sn2-sep-range-row, .sn2-sep-choice').forEach(element => {
      element.style.setProperty('box-sizing', 'border-box');
      element.style.setProperty('min-width', '0');
      element.style.setProperty('max-width', '100%');
    });
    modalApi.modal.querySelectorAll('.sn2-sep-field').forEach(field => field.style.setProperty('width', '100%'));
    modalApi.modal.querySelectorAll('.sn2-sep-choice').forEach(choice => {
      choice.style.setProperty('white-space', 'normal');
      choice.style.setProperty('overflow-wrap', 'anywhere');
    });
  }
  o._sn2Editor = editor;
  o._sn2ModalApi = modalApi;
  globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(modalApi.modal);
  cancel.addEventListener('click', () => modalApi.close('cancel'));
  stop.addEventListener('click', () => { _sn2StopSep(); });
  send.addEventListener('click', () => { _sn2StartSep(); });
  modalApi.open();
}

function _sn2GetTextAffix(editor, roleOrRow) {
  const role = typeof roleOrRow === 'object' ? String(roleOrRow?.role || '') : String(roleOrRow || '');
  const chara = globalThis.GBScriptNoteRoleModel?.getEffectiveStyle?.(editor.doc, roleOrRow)
    || (role
      ? editor.doc.characters?.find(c => !c.isDefault && c.name === role)
      : editor.doc.characters?.find(c => c.isDefault));
  const ts = chara?.textStyle || {};
  const before = ts.textBefore ?? chara?.textBefore ?? '';
  const after = ts.textAfter ?? chara?.textAfter ?? '';
  return { before, after };
}

function _sn2StartSep() {
  const overlay = document.querySelector('[data-e2e-id="scriptnote-clipstudio-send-overlay"]');
  const dialog = overlay?.querySelector('[data-e2e-id="scriptnote-clipstudio-send-dialog"]');
  const editor = overlay?._sn2Editor || _sn2GetActiveEditor();
  if (!overlay || !dialog || !editor?.doc || overlay.dataset.sn2Sending === '1') return;
  if (typeof editor._syncAllFromDom === 'function') editor._syncAllFromDom();
  const countdown = parseInt(dialog.querySelector('#sn2-sep-countdown')?.value) || 5;
  const breakWaitRaw = parseFloat(dialog.querySelector('#sn2-sep-break-wait')?.value);
  const breakWait = Number.isFinite(breakWaitRaw) ? Math.max(0, Math.min(10, Math.round(breakWaitRaw * 10) / 10)) : 1.0;
  const includeAffix = !!dialog.querySelector('#sn2-sep-include-affix')?.checked;
  const includeSummary = !!dialog.querySelector('#sn2-sep-include-summary')?.checked;
  const includeBreakText = !!dialog.querySelector('#sn2-sep-include-break-text')?.checked;
  const skipBlank = !!dialog.querySelector('#sn2-sep-skip-blank')?.checked;
  const doc = editor.doc;
  const range = dialog.querySelector('input[name="sn2-sep-range"]:checked')?.value || 'all';
  const sourceRows = range === 'selected' ? _sn2RowsForClipStudio(editor) : doc.rows;
  // 「見開き」ONの区切り行が連続したとき、偶数回目はページ送りをスルーしてコマ送り扱いにする。
  // 連続は「区切り行だけを抽出した並び」で数え、他の行を挟んでも継続する。
  // 見開きOFFの区切り行が現れたら連続カウントをリセット。
  let spreadRun = 0;
  const rows = [];
  for (const r of sourceRows) {
    const role = r.role || '';
    const effectiveRole = globalThis.GBScriptNoteRoleModel?.getEffectiveRole?.(doc, r);
    const roleType = effectiveRole?.type || effectiveRole?.style || null;
    const isBreak = !!role && !!(roleType?.isBreak || roleType?.kind === 'break');
    const isSummary = !!role && !!(roleType?.isSummary || roleType?.kind === 'summary');
    const isSpread = !!role && !!roleType?.isSpread;
    if (isSummary && !includeSummary) continue;
    let plainText = _sn2StripRubyToPlain(r.text || '');
    if (includeAffix && plainText) {
      const affix = _sn2GetTextAffix(editor, r);
      plainText = (affix.before || '') + plainText + (affix.after || '');
    }
    // 「空白行を出力しない」: 区切り/プロットではなく、キャラ名も本文も空の行を除外
    if (skipBlank && !isBreak && !isSummary && !role && !plainText) continue;
    let kind = 'normal';
    if (isBreak) {
      if (isSpread) {
        spreadRun++;
        // 連続2,4,6…回目（偶数回目）はページ送りをスルーしてコマ送りへ。
        // 「区切り行のテキストも出力する」ON かつ本文ありならテキストも出力する
        if (spreadRun % 2 === 0) {
          const breakText = (includeBreakText && plainText) ? plainText : '';
          rows.push({ kind: 'normal', character: '', text: breakText });
          continue;
        }
      } else {
        spreadRun = 0;
      }
      kind = 'pageBreak';
    } else if (isSummary) {
      kind = 'summary';
    }
    // 区切り行のテキストは「区切り行のテキストも出力する」ON のときだけ送信
    const outText = isBreak ? (includeBreakText ? plainText : '') : plainText;
    rows.push({
      kind,
      character: isBreak ? '' : role,
      text: outText,
    });
  }
  // 全ページ出力（range==='all'）のとき、先頭ページの区切り行ではページ送りしない
  if (range === 'all') {
    if (rows[0]?.kind === 'pageBreak') {
      const first = rows[0];
      if (includeBreakText && first.text) {
        // テキストがあれば通常行扱いで先頭ページ先頭にペースト
        first.kind = 'normal';
        first.character = '';
      } else {
        // テキストがない or オプションOFF → 先頭の区切り行ごと除去
        rows.shift();
      }
    }
  }
  if (!rows.length) {
    if (typeof showStatus === 'function') {
      showStatus('送信できる行がありません。範囲と「空白行を出力しない」の設定を確認してください', true);
    }
    return;
  }
  if (!_sn2SepWs || _sn2SepWs.readyState !== WebSocket.OPEN) {
    if (typeof showStatus === 'function') showStatus('CLIP STUDIO PAINT連携が切断されています。再接続してから送信してください', true);
    _sn2SepConnect();
    return;
  }
  try {
    overlay.dataset.sn2Sending = '1';
    _sn2SepWs.send(JSON.stringify({ command: 'paste', rows, countdown, breakWait }));
    _sn2EnterRunningMode(overlay);
  } catch {
    delete overlay.dataset.sn2Sending;
    if (typeof showStatus === 'function') showStatus('CLIP STUDIO PAINT連携への送信に失敗しました', true);
  }
}

// 送信中は元のダイアログを閉じ、画面全体を覆う警告オーバーレイに切り替える
function _sn2EnterRunningMode(dialogOverlay) {
  try {
    if (dialogOverlay?._sn2ModalApi) dialogOverlay._sn2ModalApi.close('submit');
    else dialogOverlay?.remove();
  } catch {}
  // 既に警告オーバーレイが出ていれば再利用
  let ov = document.getElementById('sn2-sep-running-overlay');
  if (ov) return ov;
  ov = document.createElement('div');
  ov.id = 'sn2-sep-running-overlay';
  ov.className = 'sn2-sep-running-overlay';
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-modal', 'true');
  ov.setAttribute('aria-labelledby', 'sn2-sep-running-title');
  const box = document.createElement('div');
  box.className = 'sn2-sep-running-box';
  const title = document.createElement('div');
  title.id = 'sn2-sep-running-title';
  title.className = 'sn2-sep-running-title';
  title.textContent = 'CLIP STUDIO PAINTへ送信中';
  box.appendChild(title);
  const warn = document.createElement('div');
  warn.className = 'sn2-sep-running-warning';
  warn.textContent = 'ペーストが完了するまで、マウス・キーボード・他ウィンドウ等、一切の操作をしないでください。';
  box.appendChild(warn);
  const status = document.createElement('div');
  status.id = 'sn2-sep-running-status';
  status.className = 'sn2-sep-running-status';
  status.textContent = '送信準備中...';
  box.appendChild(status);
  const btnRow = document.createElement('div');
  btnRow.className = 'sn2-sep-running-actions';
  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'sn2-sep-running-stop';
  stopBtn.textContent = '中断';
  stopBtn.onclick = () => { _sn2StopSep(); };
  btnRow.appendChild(stopBtn);
  box.appendChild(btnRow);
  ov.appendChild(box);
  document.body.appendChild(ov);
  globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(box);
  return ov;
}

function _sn2SepResultMessage(msg) {
  // OSへの入力送信だけでは受信アプリ内の反映を証明できない。
  if (msg?.type !== 'done') return msg;
  return { ...msg, applicationVerified: false,
    message: '入力送信終了。CLIP STUDIO PAINTへの反映は未確認です。ストーリーエディタで内容を確認してください。' };
}

function _sn2UpdateRunningDialog(msg) {
  msg = _sn2SepResultMessage(msg);
  const ov = document.getElementById('sn2-sep-running-overlay');
  if (!ov) return;
  const statusEl = ov.querySelector('#sn2-sep-running-status');
  if (statusEl && msg) {
    if (msg.type === 'countdown') statusEl.textContent = `${msg.seconds}秒後にペースト開始...`;
    else if (msg.type === 'progress') statusEl.textContent = msg.message || `ペースト中... ${msg.current}/${msg.total}`;
    else if (msg.type === 'status') statusEl.textContent = msg.message || '';
    else if (msg.type === 'done') statusEl.textContent = msg.message || 'ペースト完了';
    else if (msg.type === 'error') statusEl.textContent = `エラー: ${msg.message || ''}`;
  }
  const isAborted = msg && msg.type === 'status' && typeof msg.message === 'string' && /中断されました/.test(msg.message);
  if (msg?.type === 'done') {
    ov.dataset.sn2Finished = '1';
    ov.querySelector('#sn2-sep-running-title').textContent = 'CLIP STUDIO PAINTへの反映を確認';
    ov.querySelector('.sn2-sep-running-warning').textContent = '送信先の内容を確認してから閉じてください。';
    const close = ov.querySelector('.sn2-sep-running-stop');
    close.textContent = '閉じる';
    close.onclick = () => ov.remove();
    close.focus();
    return;
  }
  if (msg && (msg.type === 'done' || msg.type === 'error' || isAborted)) {
    setTimeout(() => { ov.remove(); }, 1500);
  }
}

function _sn2StopSep() {
  if (document.getElementById('sn2-sep-running-overlay')?.dataset.sn2Finished === '1') return;
  if (_sn2SepWs && _sn2SepWs.readyState === WebSocket.OPEN) {
    _sn2SepWs.send(JSON.stringify({ command: 'stop' }));
  }
  const running = document.getElementById('sn2-sep-running-overlay');
  if (running) {
    const statusEl = running.querySelector('#sn2-sep-running-status');
    if (statusEl) statusEl.textContent = '中断要求を送信しました...';
    return;
  }
  // 送信前のキャンセル: 送信ダイアログを閉じる
  const dialogOverlay = document.querySelector('[data-e2e-id="scriptnote-clipstudio-send-overlay"]');
  if (dialogOverlay?._sn2ModalApi) dialogOverlay._sn2ModalApi.close('stop');
  else dialogOverlay?.remove();
}
