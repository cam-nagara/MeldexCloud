/* 外部ワークスペース返答AI Phase 4B UI。署名検証済みread-model以外をready表示へ使わない。 */
(function () {
  'use strict';

  const POLICY = 'answer-only-v2';
  const ACTIVE = new Set(['delivery_unknown', 'queued', 'assigned', 'validating', 'running', 'posting', 'cancel_pending']);
  const RETRYABLE = new Set(['failed', 'cancelled', 'expired', 'rejected']);
  const STATUS_LABELS = {
    delivery_unknown: '受付を確認中', delivery_unconfirmed: '受付を確認できませんでした',
    queued: '待機中', assigned: '担当PCを割り当て済み', validating: '安全確認中',
    running: '返答を作成中', posting: '返答を投稿中', done: '完了', failed: '失敗',
    cancelled: '取り消し済み', expired: '期限切れ', rejected: '拒否',
    cancel_pending: '取消を受け付けました',
  };
  const STORAGE_KEY = 'meldex-external-responder-attempts-v2';
  const DEVICE_ID_KEY = 'meldex-external-responder-device-id-v1';
  const OS_NOTICE_KEY = 'meldex-external-responder-os-notices-v1';
  const DB_NAME = 'meldex-external-responder-keys-v1';
  let readiness = null;
  let readinessRequestId = 0;
  let pollTimer = null;
  let settingsTimer = null;
  let providerInitializationSettled = false;
  let requestPending = false;
  let pollingAttempts = false;
  let attemptPollOffset = 0;
  const requestCardsSignatures = new WeakMap();

  const text = (value) => String(value == null ? '' : value);
  const currentWorkspaceId = () => {
    try { return text(typeof _chatWorkspaceIdValue === 'function' ? _chatWorkspaceIdValue() : '').trim(); } catch { return ''; }
  };
  const currentRoom = () => {
    try { return text(typeof _teamCurrentRoom !== 'undefined' ? _teamCurrentRoom : window._teamCurrentRoom).trim(); } catch { return ''; }
  };
  const currentUser = () => {
    try { return text(typeof getUsername === 'function' ? getUsername() : '').trim(); } catch { return ''; }
  };
  const visibleAiPanels = () => [...document.querySelectorAll('[id="chat-llm-panel"]')]
    .filter(panel => !panel.closest('[data-gb-snapshot="true"]'));

  function selectedChatProvider(providerOverride) {
    const override = text(providerOverride).trim();
    if (override) return override;
    let stored = '';
    try { stored = text(localStorage.getItem('chat-provider')).trim(); } catch {}
    // DOMContentLoadedでは、このスクリプトのlistenerがチャット本体の復元処理より先に走る。
    // その間だけは、HTMLの既定値ではなく保存済みproviderを正とする。
    if (!providerInitializationSettled && stored) return stored;
    const selected = text(document.getElementById('chat-provider')?.value).trim();
    if (selected) return selected;
    const stateProvider = text(typeof _chatState !== 'undefined' ? _chatState.provider : '').trim();
    return stateProvider || stored;
  }

  function usesLocalCli(providerOverride) {
    const runtime = window.MeldexRuntimeAdapter;
    if (runtime?.isPwaMode?.() || runtime?.isDropboxMode?.() || runtime?.isServerMode?.()) return false;
    const provider = selectedChatProvider(providerOverride);
    return window.GBChatCli?.isCliChatProvider?.(provider) === true;
  }

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function deviceId() {
    try {
      let value = localStorage.getItem(DEVICE_ID_KEY);
      if (!value) {
        value = 'web-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36));
        localStorage.setItem(DEVICE_ID_KEY, value);
      }
      return value;
    } catch { return 'web-session-device'; }
  }

  function loadAttempts() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(value) ? value.filter(item => item && item.request_id && item.attempt_id).slice(-50) : [];
    } catch { return []; }
  }

  function saveAttempts(items) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(-50))); } catch {}
  }

  function upsertAttempt(next) {
    const items = loadAttempts();
    const index = items.findIndex(item => item.request_id === next.request_id && item.attempt_id === next.attempt_id);
    if (index >= 0) items[index] = { ...items[index], ...next };
    else items.push(next);
    saveAttempts(items);
    renderRequestCards();
  }

  function query(workspaceId, extra) {
    const params = new URLSearchParams({ workspace_id: workspaceId, ...(extra || {}) });
    return '?' + params.toString();
  }

  function verifiedReadyNode(snapshot) {
    if (!snapshot || snapshot.signature_verified !== true || !/^ed25519:[a-f0-9]{64}$/.test(text(snapshot.owner_key_id))) return null;
    return (Array.isArray(snapshot.nodes) ? snapshot.nodes : []).find(node => (
      node?.signature_verified === true && node?.online === true && node?.accepting === true
      && node?.responder_policy_version === POLICY && node?.capability_status === 'ready'
      && node?.provider_capability_status === 'ready'
    )) || null;
  }

  function readinessView(snapshot, error) {
    if (!currentWorkspaceId()) return { state: 'setup_required', label: '対象ワークスペースを選択', action: '選択後に再確認できます' };
    if (error) return { state: 'error', label: '返答用AIでエラー', action: text(error.message || error) };
    if (snapshot?.request_allowed === false) return {
      state: 'permission_required',
      label: '管理者の許可が必要',
      action: '所有者がユーザー別に許可した場合だけ管理者PCのCLIへ依頼できます',
    };
    if (snapshot?.owner_trust_required === true) return {
      state: 'owner_trust_required',
      label: '所有者公開鍵の確認が必要',
      action: 'ワークスペース所有者から別途受け取った公開鍵IDを入力してください',
    };
    const node = verifiedReadyNode(snapshot);
    if (node) {
      if (snapshot.device_approved === false) return {
        state: 'enrollment_required',
        label: '端末登録が必要',
        action: 'この端末を登録申請し、所有者の承認を受けると依頼できます',
      };
      const queue = Math.max(0, Number(node.queue_count || 0));
      return { state: queue ? 'busy' : 'ready', label: queue ? `返答を作成中・${queue}件待ち` : `準備完了・${node.assistant_label || 'CLI'}`, action: '', node };
    }
    if (snapshot?.signature_verified !== true) return { state: 'unsafe', label: '安全設定を確認できません', action: '署名済み状態を確認できないため依頼を開始しません' };
    const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
    if (nodes.some(node => node?.provider_capability_status === 'auth_required')) return { state: 'auth_required', label: 'CLIのログインが必要', action: '管理者PCでCLIへログインしてください' };
    if (nodes.some(node => node?.provider_capability_status === 'unsupported')) return { state: 'unsupported', label: 'このCLIは外部返答に未対応', action: '対応providerを管理者PCで選択してください' };
    if (nodes.some(node => node?.capability_status && node.capability_status !== 'ready')) return { state: 'unsafe', label: '安全設定を確認できません', action: '外部依頼の安全ゲートは停止中です' };
    return { state: 'offline', label: '管理者PCは停止中', action: '管理者PCの起動後に処理されます' };
  }

  function currentReadinessView() {
    const workspaceId = currentWorkspaceId();
    if (!workspaceId || readiness?.workspaceId !== workspaceId || readiness.user !== currentUser()) return readinessView(null, null);
    return readinessView(readiness.snapshot, readiness.error);
  }

  function currentRequestNode(view = currentReadinessView()) {
    const snapshot = readiness?.snapshot;
    if (snapshot?.request_allowed !== true || snapshot.device_approved !== true) return null;
    return view.node || null;
  }

  function ensureStatusUi(panel) {
    let root = panel.querySelector(':scope > .external-responder-status');
    if (root) return root;
    root = element('section', 'external-responder-status');
    root.dataset.e2eId = 'external-responder-status';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    const chip = element('button', 'external-responder-status-chip');
    chip.type = 'button';
    chip.dataset.e2eId = 'external-responder-status-details';
    chip.dataset.externalResponderDetails = '1';
    chip.setAttribute('aria-haspopup', 'dialog');
    chip.setAttribute('aria-label', '返答用AIの詳細を開く');
    chip.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault(); openDetails();
    });
    chip.addEventListener('pointerup', event => {
      if (event.pointerType !== 'touch') return;
      event.preventDefault(); openDetails();
    });
    chip.append(element('span', 'external-responder-status-title', '返答用AI'));
    chip.append(element('span', 'external-responder-status-value', '確認中'));
    root.append(chip);
    const firstRow = panel.firstElementChild;
    if (firstRow?.nextSibling) panel.insertBefore(root, firstRow.nextSibling);
    else panel.append(root);
    return root;
  }

  function renderReadiness() {
    const view = currentReadinessView();
    visibleAiPanels().forEach(panel => {
      const root = ensureStatusUi(panel);
      root.hidden = usesLocalCli();
      root.dataset.state = view.state;
      root.querySelector('.external-responder-status-value').textContent = view.label;
      root.querySelector('.external-responder-status-chip').title = view.action || 'ワークスペースチャットへ返答する管理者PCのAI';
    });
    const panel = teamPanel();
    const controls = panel?.querySelector('.team-composer-controls');
    if (!controls) return;
    let relay = controls.querySelector('.external-responder-composer');
    const requestNode = currentRequestNode(view);
    if (!relay && requestNode) {
      relay = element('div', 'external-responder-composer');
      const send = element('button', 'gb-btn gb-btn-sm external-responder-send', '管理者PCのCLIに依頼');
      send.type = 'button';
      send.dataset.externalResponderSend = '1';
      relay.append(send, element('span', 'external-responder-sharing-copy', '返答はこのルームに表示されます。依頼と返答はワークスペース内に保存されます。'));
      controls.append(relay);
    }
    if (relay) {
      relay.hidden = !requestNode;
      relay.querySelector('button').disabled = requestPending;
    }
  }

  async function refreshReadiness(providerOverride) {
    const requestId = ++readinessRequestId;
    const workspaceId = currentWorkspaceId();
    const user = currentUser();
    if (readiness?.workspaceId !== workspaceId || readiness.user !== user) renderReadiness();
    // このPCで直接実行するCLIと、別PCへ依頼する署名済み返答AIは別の経路。
    if (usesLocalCli(providerOverride) && !teamPanel()?.getClientRects().length) { readiness = { workspaceId, user, snapshot: null, error: null }; renderReadiness(); return readiness; }
    if (!workspaceId) { readiness = { workspaceId: '', snapshot: null, error: null }; renderReadiness(); return readiness; }
    try {
      const record = await keyRecord(workspaceId).catch(() => null);
      if (requestId !== readinessRequestId || workspaceId !== currentWorkspaceId() || user !== currentUser()) return readiness;
      const device = record && { device_id: record.device_id, device_key_id: record.key_id };
      const snapshot = await apiFetch('/workspace-cli/phase4a/presence' + query(workspaceId, device), { silentError: true });
      if (requestId !== readinessRequestId || workspaceId !== currentWorkspaceId() || user !== currentUser()) return readiness;
      readiness = { workspaceId, user, snapshot, error: null };
    } catch (error) {
      if (requestId !== readinessRequestId || workspaceId !== currentWorkspaceId() || user !== currentUser()) return readiness;
      readiness = { workspaceId, user, snapshot: null, error };
    }
    renderReadiness();
    return readiness;
  }

  function openDetails() {
    document.querySelector('[data-external-responder-dialog]')?.remove();
    const overlay = element('div', 'external-responder-dialog-overlay');
    overlay.dataset.externalResponderDialog = '1';
    const dialog = element('section', 'external-responder-dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'external-responder-dialog-title');
    const title = element('h2', '', '返答用AIの詳細'); title.id = 'external-responder-dialog-title';
    const view = currentReadinessView();
    const status = element('p', 'external-responder-detail-status', view.label);
    const explain = element('p', 'external-responder-detail-copy', view.action || 'ワークスペースチャットへ返答する管理者PCのAIです。');
    const nodes = element('div', 'external-responder-node-list');
    const snapshot = readiness?.workspaceId === currentWorkspaceId() && readiness.user === currentUser() ? readiness.snapshot : null;
    (snapshot?.nodes || []).forEach(item => {
      const row = element('div', 'external-responder-node-row');
      row.append(element('strong', '', item.node_name || item.node_id || '管理者PC'));
      row.append(element('span', '', `${item.assistant_label || 'CLI'} / policy ${item.responder_policy_version || '未確認'} / 最終確認 ${item.updated_at || '不明'} / ${Math.max(0, Number(item.queue_count || 0))}件待ち`));
      nodes.append(row);
    });
    if (!nodes.childElementCount) nodes.append(element('p', 'external-responder-detail-copy', '登録済み管理者PCの署名済み状態はありません。'));
    const actions = element('div', 'external-responder-dialog-actions');
    const recheck = element('button', 'gb-btn', '再確認'); recheck.type = 'button'; recheck.dataset.externalResponderRecheck = '1';
    const close = element('button', 'gb-btn', '閉じる'); close.type = 'button'; close.dataset.externalResponderClose = '1';
    if (snapshot?.owner_trust_required === true) {
      const workspaceId = currentWorkspaceId();
      const user = currentUser();
      const label = element('label', 'external-responder-trust-input', '所有者公開鍵ID');
      const field = element('input', 'gb-input');
      field.type = 'text';
      field.autocomplete = 'off';
      field.spellcheck = false;
      label.append(field);
      nodes.append(label);
      const trust = element('button', 'gb-btn', '公開鍵を確認');
      trust.type = 'button';
      trust.addEventListener('click', async () => {
        if (trust.disabled || !overlay.isConnected || workspaceId !== currentWorkspaceId() || user !== currentUser()) return;
        trust.disabled = true;
        try {
          await apiPost('/workspace-cli/phase4a/owner-trust', { workspace_id: workspaceId, owner_key_id: field.value.trim() });
          await refreshReadiness();
          if (overlay.isConnected) openDetails();
        } catch (error) { explain.textContent = text(error.message || error); }
        finally { trust.disabled = false; }
      });
      actions.append(trust);
    }
    if (snapshot?.signature_verified === true && snapshot.request_allowed === true && snapshot.device_approved !== true) {
      const enroll = element('button', 'gb-btn', 'この端末を登録申請');
      enroll.type = 'button';
      enroll.dataset.enrollThisDevice = '1';
      enroll.dataset.workspaceId = currentWorkspaceId();
      actions.append(enroll);
    }
    actions.append(recheck, close); dialog.append(title, status, explain, nodes, actions); overlay.append(dialog); document.body.append(overlay);
    close.addEventListener('click', () => { overlay.remove(); document.querySelector('[data-external-responder-details]')?.focus(); });
    recheck.addEventListener('click', async () => { await refreshReadiness(); if (overlay.isConnected) openDetails(); });
    overlay.addEventListener('click', event => { if (event.target === overlay) close.click(); });
    dialog.addEventListener('keydown', event => { if (event.key === 'Escape') close.click(); });
    close.focus();
  }

  function teamPanel() {
    return [...document.querySelectorAll('[id="chat-team-panel"]')].find(item => !item.closest('[data-gb-snapshot="true"]'));
  }

  function requestCardsHost() {
    const panel = teamPanel();
    if (!panel) return null;
    let host = panel.querySelector('.external-responder-request-cards');
    if (!host) {
      host = element('section', 'external-responder-request-cards');
      host.dataset.e2eId = 'external-responder-request-cards';
      host.setAttribute('aria-label', '自分の管理者AI依頼');
      let composer = panel.querySelector('#team-composer') || panel.lastElementChild;
      while (composer?.parentElement && composer.parentElement !== panel) composer = composer.parentElement;
      panel.insertBefore(host, composer || null);
    }
    return host;
  }

  function statusErrorCopy(item) {
    const code = text(item.rejection_code).toLowerCase();
    if (code.includes('auth')) return '認証: 管理者PCでCLIへログインしてください';
    if (code.includes('quota') || code.includes('limit')) return '利用上限: 時間をおいて再試行してください';
    if (code.includes('attachment')) return '添付: 対応形式とサイズを確認してください';
    if (code.includes('expired')) return '期限切れ: 必要なら新しいattemptで再試行してください';
    if (code.includes('unsafe') || code.includes('policy')) return '安全設定: 管理者へ設定確認を依頼してください';
    return item.status === 'failed' ? '接続: 管理者PCの状態を確認して再試行してください' : '';
  }

  function renderRequestCards() {
    const host = requestCardsHost();
    if (!host) return;
    const workspaceId = currentWorkspaceId();
    const room = currentRoom();
    const user = currentUser();
    const items = loadAttempts().filter(item => item.workspace_id === workspaceId && item.room === room
      && (!item.user_id || item.user_id === user)).slice(-5).reverse();
    const signature = JSON.stringify(items.map(item => [item.request_id, item.attempt_id, item.status, item.rejection_code]));
    if (requestCardsSignatures.get(host) === signature) return;
    requestCardsSignatures.set(host, signature);
    const focused = document.activeElement?.closest?.('.external-responder-request-card');
    const fragment = document.createDocumentFragment();
    let focusTarget = null;
    items.forEach(item => {
      const card = element('article', 'external-responder-request-card');
      card.dataset.state = item.status || 'queued';
      card.dataset.requestId = item.request_id;
      card.dataset.attemptId = item.attempt_id;
      const heading = element('div', 'external-responder-request-heading');
      heading.append(element('strong', '', '管理者AIへの依頼'));
      heading.append(element('span', 'external-responder-request-state', STATUS_LABELS[item.status] || item.status || '待機中'));
      card.append(heading);
      const error = statusErrorCopy(item); if (error) card.append(element('p', 'external-responder-request-error', error));
      const actions = element('div', 'external-responder-request-actions');
      if (ACTIVE.has(item.status) && !['cancel_pending', 'delivery_unknown'].includes(item.status)) {
        const cancel = element('button', 'gb-btn gb-btn-sm', '取り消す'); cancel.type = 'button'; cancel.dataset.requestCancel = '1'; actions.append(cancel);
      } else if (RETRYABLE.has(item.status)) {
        const retry = element('button', 'gb-btn gb-btn-sm', '再試行'); retry.type = 'button'; retry.dataset.requestRetry = '1'; actions.append(retry);
      }
      card.append(actions); fragment.append(card);
      if (focused?.dataset.requestId === item.request_id && focused.dataset.attemptId === item.attempt_id) {
        focusTarget = actions.querySelector('button');
      }
    });
    host.replaceChildren(fragment);
    host.hidden = !host.childElementCount;
    if (focusTarget) focusTarget.focus({ preventScroll: true });
  }

  function notifyCompleted(item) {
    const tab = document.getElementById('chat-tab-llm');
    if (tab && !tab.querySelector('.external-responder-unread')) {
      const badge = element('span', 'external-responder-unread', '1'); badge.setAttribute('aria-label', '返答用AIの未読通知1件'); tab.append(badge);
    }
    if (typeof showStatus === 'function') showStatus(item.status === 'done' ? '管理者AIの返答が完了しました' : `管理者AIの依頼は${STATUS_LABELS[item.status] || item.status}です`, item.status !== 'done');
    try {
      if (localStorage.getItem(OS_NOTICE_KEY) === '1' && Notification.permission === 'granted') new Notification('Meldex', { body: '管理者AIの依頼状態が更新されました' });
    } catch {}
  }

  async function pollAttempts() {
    if (pollingAttempts || document.hidden) return;
    pollingAttempts = true;
    try {
      const workspaceId = currentWorkspaceId();
      const user = currentUser();
      const active = loadAttempts().filter(item => item.workspace_id === workspaceId
        && ACTIVE.has(item.status) && (!item.user_id || item.user_id === user));
      const offset = active.length ? attemptPollOffset % active.length : 0;
      const batch = active.slice(offset).concat(active.slice(0, offset)).slice(0, 5);
      attemptPollOffset = offset + batch.length;
      for (const item of batch) {
        if (document.hidden || workspaceId !== currentWorkspaceId() || user !== currentUser()) break;
        try {
          const state = await apiFetch('/workspace-cli/phase4a/request-state' + query(item.workspace_id, { request_id: item.request_id, attempt_id: item.attempt_id }), { silentError: true });
          if (state?.signature_verified !== true || state.owner_key_id !== item.owner_key_id || state.status === item.status) continue;
          if (!Object.hasOwn(STATUS_LABELS, state.status) || (item.status === 'cancel_pending' && ACTIVE.has(state.status))) continue;
          const latest = loadAttempts().find(value => value.request_id === item.request_id && value.attempt_id === item.attempt_id);
          if (workspaceId !== currentWorkspaceId() || user !== currentUser() || latest?.status !== item.status) continue;
          if (latest.updated_at && Date.parse(state.updated_at) < Date.parse(latest.updated_at)) continue;
          const updated = { ...latest, status: state.status, rejection_code: state.rejection_code || '', updated_at: state.updated_at };
          upsertAttempt(updated);
          if (!ACTIVE.has(updated.status)) notifyCompleted(updated);
        } catch {
          if (item.status === 'delivery_unknown' && Date.parse(item.expires_at) <= Date.now()
            && workspaceId === currentWorkspaceId() && user === currentUser()) {
            upsertAttempt({ ...item, status: 'delivery_unconfirmed' });
          }
        }
      }
    } finally {
      pollingAttempts = false;
      renderRequestCards();
    }
  }

  function openKeyDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('keys');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function keyRecord(workspaceId) {
    const db = await openKeyDb();
    return new Promise((resolve, reject) => {
      const request = db.transaction('keys').objectStore('keys').get(workspaceId);
      request.onsuccess = () => { db.close(); resolve(request.result || null); };
      request.onerror = () => { db.close(); reject(request.error); };
    });
  }

  async function saveKeyRecord(workspaceId, record, overwrite = false) {
    const db = await openKeyDb();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('keys', 'readwrite');
      const store = transaction.objectStore('keys');
      if (overwrite) store.put(record, workspaceId);
      else store.add(record, workspaceId);
      transaction.oncomplete = () => { db.close(); resolve(record); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    });
  }

  async function enrollThisDevice() {
    const workspaceId = currentWorkspaceId();
    const user = currentUser();
    if (!workspaceId) throw new Error('対象ワークスペースを選択してください');
    const protocol = window.__MeldexWorkspaceCliSigningProtocol;
    if (!protocol) throw new Error('端末署名機能を利用できません');
    const currentDeviceId = deviceId();
    const createAndStoreRecord = async (overwrite) => {
      const pair = await protocol.generateSigningKey();
      return saveKeyRecord(workspaceId, { ...pair, device_id: currentDeviceId }, overwrite);
    };
    let record = await keyRecord(workspaceId);
    if (!record) {
      try { record = await createAndStoreRecord(false); }
      catch (error) {
        if (error?.name !== 'ConstraintError') throw error;
        record = await keyRecord(workspaceId);
        if (!record) throw error;
      }
    } else if (record.device_id !== currentDeviceId) {
      record = await createAndStoreRecord(true);
    }
    const submitForRecord = async (activeRecord) => {
      const now = new Date();
      const payload = {
        type: 'workspace-cli-enrollment-request', version: 1, workspace_id: workspaceId, kind: 'device',
        user_id: user, device_id: activeRecord.device_id, node_id: '', public_key: activeRecord.public_key,
        key_id: activeRecord.key_id, nonce: crypto.randomUUID(), issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
      };
      const signed = await protocol.signEnrollmentRequest(payload, activeRecord);
      if (workspaceId !== currentWorkspaceId() || user !== currentUser()) throw new Error('ワークスペースまたは利用者が切り替わりました');
      return apiPost('/workspace-cli/phase4a/enrollments', signed);
    };
    try {
      return await submitForRecord(record);
    } catch (error) {
      if (!/失効済み/.test(text(error?.message || error))) throw error;
      record = await createAndStoreRecord(true);
      return submitForRecord(record);
    }
  }

  async function sendSignedRequest() {
    const view = currentReadinessView();
    if (!view.node) { if (typeof showStatus === 'function') showStatus(`${view.label}: ${view.action}`, true); return false; }
    if (!currentRequestNode(view)) throw new Error('この端末の登録申請を行い、所有者の承認を受けてください');
    const workspaceId = currentWorkspaceId(); const room = currentRoom(); const user = currentUser();
    const ownerKeyId = readiness.snapshot.owner_key_id;
    const input = teamPanel()?.querySelector('#team-input');
    const rawText = text(input?.value);
    const requestText = rawText.trim();
    if (!room || !requestText) { if (typeof showStatus === 'function') showStatus('ルームと依頼内容を入力してください', true); return false; }
    const drafts = window.GBTeamChatDrafts;
    if (drafts?.matchesContext?.() === false) return false;
    if (typeof _teamPendingAttachments !== 'undefined' && _teamPendingAttachments?.length) {
      throw new Error('管理者PCのCLIにはテキストで依頼してください。添付は通常の送信で使えます');
    }
    const generation = typeof _teamSessionGen === 'undefined' ? null : _teamSessionGen;
    const sameComposer = () => input.isConnected && workspaceId === currentWorkspaceId()
      && room === currentRoom() && user === currentUser() && input.value === rawText
      && drafts?.matchesContext?.() !== false && (generation === null || generation === _teamSessionGen);
    const record = await keyRecord(workspaceId);
    if (!record) { if (typeof showStatus === 'function') showStatus('AIタブの返答用AIの詳細から、この端末を登録申請してください', true); return false; }
    if (!sameComposer()) return false;
    const requestDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(requestText));
    const textHash = Array.from(new Uint8Array(requestDigest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (!sameComposer()) return false;
    if (loadAttempts().some(item => item.workspace_id === workspaceId && item.room === room && item.user_id === user
      && item.text_hash === textHash && ACTIVE.has(item.status) && Date.parse(item.expires_at) > Date.now())) {
      throw new Error('同じ内容の依頼が受付確認中または処理中です。ルームの依頼状況を確認してください');
    }
    const prepared = await apiPost('/workspace-cli/phase4a/request-v2/prepare', {
      workspace_id: workspaceId, room, text: requestText, device_id: record.device_id,
      target_node_id: view.node.node_id, provider: view.node.assistant_provider,
      context_items: [], attachments: [],
    });
    const signed = await window.__MeldexWorkspaceCliSigningProtocol.signRequestV2(prepared.unsigned_request, record.privateKey, record.key_id);
    if (!sameComposer()) return false;
    const attempt = { request_id: signed.id, attempt_id: signed.attempt_id, workspace_id: workspaceId, room, user_id: user,
      target_node_id: view.node.node_id, device_id: record.device_id, owner_key_id: ownerKeyId, text_hash: textHash,
      expires_at: signed.expires_at, created_at: new Date().toISOString() };
    let accepted;
    try {
      accepted = await apiPost('/workspace-cli/phase4a/request-v2/accept', { signed_request: signed });
    } catch (error) {
      // 受付の応答だけが失われた場合は、同じIDの署名済み状態を照会する。
      const state = await apiFetch('/workspace-cli/phase4a/request-state' + query(workspaceId, {
        request_id: signed.id, attempt_id: signed.attempt_id,
      }), { silentError: true }).catch(() => null);
      if (state?.signature_verified !== true || state.owner_key_id !== ownerKeyId || !Object.hasOwn(STATUS_LABELS, state.status)) {
        const httpStatus = Number(error?.httpStatus ?? error?.status);
        if (!httpStatus || httpStatus >= 500) {
          upsertAttempt({ ...attempt, status: 'delivery_unknown' });
          throw new Error('通信が途切れたため、元の依頼の受付を確認しています');
        }
        throw error;
      }
      accepted = { ok: true, request_id: signed.id, attempt_id: signed.attempt_id, status: state.status, updated_at: state.updated_at };
    }
    if (accepted?.ok !== true || accepted.request_id !== signed.id || accepted.attempt_id !== signed.attempt_id) {
      throw new Error('依頼の受付を確認できません');
    }
    upsertAttempt({ ...attempt, status: accepted.status || 'queued', updated_at: accepted.updated_at });
    if (sameComposer()) {
      input.value = '';
      drafts?.syncInputHistory?.();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      drafts?.flush?.();
    }
    return true;
  }

  async function requestOwnerAction(action, targetId, endpoint, body, write = apiPost) {
    const workspaceId = currentWorkspaceId();
    const confirmation = await apiPost('/workspace-cli/phase4a/owner-confirmations', { workspace_id: workspaceId, action, target_id: targetId });
    if (workspaceId !== currentWorkspaceId()) throw new Error('ワークスペースが切り替わりました');
    return write(endpoint, { workspace_id: workspaceId, ...body, confirmation_token: confirmation.confirmation_token });
  }

  function base64Url(bytes) {
    let binary = ''; new Uint8Array(bytes).forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function signControlPayload(payload, record) {
    if (!record?.privateKey || record.privateKey.extractable) throw new Error('端末ローカルの非export鍵が必要です');
    const unsigned = { ...(payload || {}), key_id: record.key_id };
    delete unsigned.signature; delete unsigned.signature_scheme;
    const canonical = window.__MeldexWorkspaceCliSigningProtocol?.canonicalize;
    if (typeof canonical !== 'function') throw new Error('端末署名機能を利用できません');
    const signature = await crypto.subtle.sign({ name: 'Ed25519' }, record.privateKey, new TextEncoder().encode(canonical(unsigned)));
    return { ...unsigned, signature_scheme: 'ed25519-v1', signature: base64Url(signature) };
  }

  async function sendSignedControl(item, action) {
    const record = await keyRecord(item.workspace_id);
    if (!record || record.device_id !== item.device_id) throw new Error('この依頼を送った登録端末鍵がありません');
    const prepared = await apiPost('/workspace-cli/phase4a/control-v2/prepare', {
      workspace_id: item.workspace_id, request_id: item.request_id, attempt_id: item.attempt_id,
      action, device_id: record.device_id,
    });
    const signedControl = await signControlPayload(prepared.unsigned_control, record);
    const signedRetry = prepared.unsigned_retry_request
      ? await window.__MeldexWorkspaceCliSigningProtocol.signRequestV2(prepared.unsigned_retry_request, record.privateKey, record.key_id)
      : null;
    return apiPost('/workspace-cli/phase4a/control-v2/accept', {
      signed_control: signedControl, ...(signedRetry ? { signed_retry_request: signedRetry } : {}),
    });
  }

  async function renderSecuritySettings(container) {
    if (!container || container.querySelector('[data-external-responder-security]')) return;
    const section = element('section', 'external-responder-security-settings'); section.dataset.externalResponderSecurity = '1';
    section.append(element('h4', '', '返答用AIの安全設定'));
    container.append(section);
    const workspaceId = currentWorkspaceId();
    const user = currentUser();
    if (!workspaceId) { section.append(element('p', 'gb-section-desc', 'ワークスペースを選択すると端末と管理者PCの許可状態を確認できます。')); return; }
    let model;
    try { model = await apiFetch('/workspace-cli/phase4a/security-settings' + query(workspaceId), { silentError: true }); }
    catch { section.append(element('p', 'gb-section-desc', '所有者設定を確認できません。端末登録はAIタブの「返答用AIの詳細」から申請できます。')); return; }
    if (!section.isConnected || workspaceId !== currentWorkspaceId() || user !== currentUser()) { section.remove(); return; }
    function setupButton(label, action) {
      const button = element('button', 'gb-btn gb-btn-sm', label);
      button.type = 'button';
      button.addEventListener('click', async () => {
        if (button.disabled || workspaceId !== currentWorkspaceId() || user !== currentUser()) return;
        button.disabled = true;
        try {
          await action();
          section.remove();
          await renderSecuritySettings(container);
        } catch (error) {
          showStatus('返答用AIの設定に失敗しました: ' + text(error.message || error), true);
        } finally { button.disabled = false; }
      });
      section.append(button);
    }
    if (model?.setup_required === true) {
      section.append(element('p', 'gb-section-desc', '管理者PCで所有者鍵を登録し、返答に使うPCを承認してください。'));
      setupButton('所有者鍵を登録', () => requestOwnerAction('pin-owner', '', '/workspace-cli/phase4a/owner-pin', {}, apiPut));
      return;
    }
    if (model?.signature_verified !== true) { section.append(element('p', 'gb-section-desc', '署名済み端末台帳を確認できません。')); return; }
    section.append(element('p', 'gb-section-desc', `policy ${POLICY} / owner ${model.owner_key_id}`));
    const enroll = element('button', 'gb-btn gb-btn-sm', 'この端末を登録申請'); enroll.type = 'button'; enroll.dataset.enrollThisDevice = '1'; section.append(enroll);
    enroll.dataset.workspaceId = workspaceId;
    if (model.local_node_id && ![...(model.keys || []), ...(model.pending_enrollments || [])]
      .some(item => item.kind === 'node' && item.node_id === model.local_node_id && !item.revoked_at)) {
      setupButton('このPCを返答用に登録申請', () => apiPost('/workspace-cli/phase4a/enrollments/local-node', { workspace_id: workspaceId }));
    }
    const notice = element('label', 'external-responder-notice-setting');
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = localStorage.getItem(OS_NOTICE_KEY) === '1';
    notice.append(checkbox, document.createTextNode(' OS通知を許可する（ブラウザー許可後のみ）')); section.append(notice);
    checkbox.addEventListener('change', async () => {
      if (checkbox.checked && typeof Notification !== 'undefined' && Notification.permission !== 'granted') checkbox.checked = (await Notification.requestPermission()) === 'granted';
      try {
        localStorage.setItem(OS_NOTICE_KEY, checkbox.checked ? '1' : '0');
      } catch (error) {
        try { checkbox.checked = localStorage.getItem(OS_NOTICE_KEY) === '1'; } catch { checkbox.checked = false; }
        showStatus('OS通知設定を保存できませんでした: ' + text(error.message || error), true);
      }
    });
    (model.pending_enrollments || []).forEach(item => {
      const row = element('div', 'external-responder-setting-row');
      row.append(element('span', '', `承認待ち: ${item.kind} ${item.device_id || item.node_id || item.user_id}`));
      const replace = (model.keys || []).some(key => !key.revoked_at && key.kind === item.kind && ((item.kind === 'device' && key.device_id === item.device_id) || (item.kind === 'node' && key.node_id === item.node_id)) && key.key_id !== item.key_id);
      const approve = element('button', 'gb-btn gb-btn-sm', '承認'); approve.type = 'button'; approve.dataset.approveEnrollment = item.enrollment_id; approve.dataset.approvalAction = replace ? 'replace-enrollment' : 'approve-enrollment'; row.append(approve); section.append(row);
    });
    (model.keys || []).forEach(item => {
      const row = element('div', 'external-responder-setting-row');
      row.append(element('span', '', `${item.kind}: ${item.device_id || item.node_id || item.user_id}${item.revoked_at ? '（失効済み）' : ''}`));
      if (!item.revoked_at) { const revoke = element('button', 'gb-btn gb-btn-sm', '失効'); revoke.type = 'button'; revoke.dataset.revokeKey = item.key_id; row.append(revoke); }
      section.append(row);
    });
  }

  async function refreshSecuritySettingsSection(target) {
    const container = target?.closest?.('#settings-workspace-cli-relay-container');
    target?.closest?.('.external-responder-security-settings')?.remove();
    if (container && container.isConnected) await renderSecuritySettings(container);
  }

  async function handleClick(event) {
    const target = event.target?.closest?.('button, [data-external-responder-details]'); if (!target) return;
    if (target.dataset.externalResponderSend !== undefined) { await sendExternalResponderSignedRequest(event); return; }
    if (target.dataset.externalResponderDetails !== undefined) { event.preventDefault(); openDetails(); return; }
    if (target.dataset.enrollThisDevice !== undefined) {
      event.preventDefault();
      if (target.disabled || (target.dataset.workspaceId && target.dataset.workspaceId !== currentWorkspaceId())) return;
      target.disabled = true;
      try { await enrollThisDevice(); showStatus('端末登録を申請しました。所有者の承認後に利用できます'); await refreshSecuritySettingsSection(target); }
      catch (error) { showStatus('端末登録に失敗しました: ' + text(error.message || error), true); }
      finally { target.disabled = false; }
      return;
    }
    if (target.dataset.approveEnrollment) { event.preventDefault(); try { await requestOwnerAction(target.dataset.approvalAction, target.dataset.approveEnrollment, '/workspace-cli/phase4a/enrollments/approve', { enrollment_id: target.dataset.approveEnrollment }); showStatus('端末を承認しました'); await refreshSecuritySettingsSection(target); } catch (error) { showStatus('承認に失敗しました: ' + text(error.message || error), true); } return; }
    if (target.dataset.revokeKey) { event.preventDefault(); try { await requestOwnerAction('revoke-key', target.dataset.revokeKey, '/workspace-cli/phase4a/enrollments/revoke', { key_id: target.dataset.revokeKey }); showStatus('端末の許可を失効しました'); await refreshSecuritySettingsSection(target); } catch (error) { showStatus('失効に失敗しました: ' + text(error.message || error), true); } return; }
    const card = target.closest('.external-responder-request-card'); if (!card) return;
    const item = loadAttempts().find(value => value.request_id === card.dataset.requestId && value.attempt_id === card.dataset.attemptId); if (!item) return;
    if (target.dataset.requestCancel !== undefined) { event.preventDefault(); try { const result = await sendSignedControl(item, 'cancel'); upsertAttempt({ ...item, status: result.control_status === 'cancel_requested' ? 'cancel_pending' : (result.state || 'queued') }); } catch (error) { showStatus('取消に失敗しました: ' + text(error.message || error), true); } }
    if (target.dataset.requestRetry !== undefined) { event.preventDefault(); try { const result = await sendSignedControl(item, 'retry'); upsertAttempt({ ...item, ...result, status: result.status || 'queued' }); } catch (error) { showStatus('再試行に失敗しました: ' + text(error.message || error), true); } }
  }

  function clearUnreadOnAiTab(event) {
    if (event.target?.closest?.('#chat-tab-llm')) document.querySelectorAll('.external-responder-unread').forEach(node => node.remove());
  }

  function init() {
    visibleAiPanels().forEach(ensureStatusUi); renderReadiness(); renderRequestCards();
    document.querySelectorAll('#settings-workspace-cli-relay-container').forEach(renderSecuritySettings);
    document.addEventListener('click', handleClick, true); document.addEventListener('click', clearUnreadOnAiTab, true);
    document.addEventListener('change', event => {
      if (event.target?.matches?.('#chat-provider')) {
        providerInitializationSettled = true;
        refreshReadiness(event.target.value);
      }
    });
    const observer = new MutationObserver((records) => {
      const added = records.flatMap(record => [...record.addedNodes]).filter(node => node.nodeType === 1);
      const relayReplaced = records.some(record => record.target?.id === 'settings-workspace-cli-relay-container'
        && ![...record.addedNodes].some(node => node.nodeType === 1 && node.matches?.('[data-external-responder-security]')));
      if (!relayReplaced && !added.some(node => node.matches?.('#chat-llm-panel,#chat-team-panel,#settings-workspace-cli-relay-container')
        || node.querySelector?.('#chat-llm-panel,#chat-team-panel,#settings-workspace-cli-relay-container'))) return;
      visibleAiPanels().forEach(ensureStatusUi); renderReadiness(); renderRequestCards();
      clearTimeout(settingsTimer); settingsTimer = setTimeout(() => {
        document.querySelectorAll('#settings-workspace-cli-relay-container').forEach(renderSecuritySettings);
      }, 80);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    // チャット本体が保存済みproviderをselectへ復元してから初回状態を確定する。
    setTimeout(() => { providerInitializationSettled = true; refreshReadiness(); }, 0);
    pollAttempts();
    pollTimer = setInterval(() => {
      if (document.hidden) return;
      if (teamPanel()?.getClientRects().length || visibleAiPanels().some(panel => panel.getClientRects().length)) refreshReadiness();
      pollAttempts();
    }, 30000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
  async function sendExternalResponderSignedRequest(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (requestPending) return false;
    requestPending = true;
    renderReadiness();
    try { return await sendSignedRequest(); }
    catch (error) { if (typeof showStatus === 'function') showStatus('外部返答用AIへの依頼に失敗しました: ' + text(error.message || error), true); return false; }
    finally { requestPending = false; renderReadiness(); }
  }
  // 管理者AIの短い依頼ボタンは gb-workspace-cli-relay.js の経路を維持する。
  // 外部返答用AIは別概念として専用API名からのみ呼び出し、同名グローバルを上書きしない。
  window.sendExternalResponderSignedRequest = sendExternalResponderSignedRequest;
  window.MeldexExternalResponderUi = Object.freeze({
    refresh: refreshReadiness,
    renderRequestCards,
    enrollThisDevice,
    sendSignedRequest: sendExternalResponderSignedRequest,
  });
})();
