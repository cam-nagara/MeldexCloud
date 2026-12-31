/* gb-right-panel-chat.js: right panel chat / team chat / history */
const _CHAT_SOURCE_FOLDER_STORAGE_KEY = 'chat-source-folder';
const _CHAT_WORKSPACE_STORAGE_KEY = 'chat-workspace-id';
const CHAT_ROOM_GENERATION_STORAGE_KEYS = [
  'chat-allow-web-search',
  'chat-auto-compress',
  'chat-allow-code-execution',
  'chat-reasoning-level',
  'chat-native-generation-settings',
  'chat-param-preset',
  'chat-temperature',
  'chat-max-tokens',
  'chat-top-p',
];
const _chatState = { messages: [], streaming: false, provider: 'gemini', model: '', pendingModel: '', sessionId: '', targetPath: '', currentTargetPath: '', currentTargetKind: '', lastImplicitTargetPath: '', sessionTitle: '', sourceFolder: String(localStorage.getItem(_CHAT_SOURCE_FOLDER_STORAGE_KEY) || ''), workspaceId: String(localStorage.getItem(_CHAT_WORKSPACE_STORAGE_KEY) || ''), modelsByProvider: {}, abortController: null, streamingTargetPath: '', queuedMessages: [], queuedScope: null, queuedSendRunning: false, interruptDraftId: '', activeExecution: null, stopSerial: 0 };
// AI応答の実行はチャットごとに独立して持つ（複数チャットの並行実行・閉じた後の継続）。
// _chatState.streaming などは「表示中のチャットで応答中か」を表す読み取り口として残す。
const _chatExecutions = new Map();
const _chatLegacyStreamState = { streaming: false, abortController: null, streamingProvider: '', streamingTargetPath: '', activeExecution: null };
const _chatLatestReplyVersions = new Map();

function _chatReplyVersionForMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index--) {
    const message = list[index];
    if (message?.role !== 'assistant') continue;
    return String(message.msg_id || message.id || [index, message.timestamp || '', JSON.stringify(message.content || '')].join(':'));
  }
  return '';
}

function _chatReplySeenKey(sessionId) {
  return 'meldex-chat-reply-seen:v1:' + encodeURIComponent(String(sessionId || ''));
}

function _chatRememberReplyVersion(sessionId, version) {
  const id = String(sessionId || '');
  const value = String(version || '');
  if (id && value) _chatLatestReplyVersions.set(id, value);
  return value;
}

function _chatMarkReplySeen(sessionId, version) {
  const id = String(sessionId || '');
  const value = String(version || _chatLatestReplyVersions.get(id) || '');
  if (!id || !value) return false;
  try { localStorage.setItem(_chatReplySeenKey(id), value); } catch {}
  document.querySelectorAll('[data-chat-session-id]').forEach(row => {
    if (String(row.dataset.chatSessionId || '') === id) row.dataset.chatUnread = '0';
  });
  return true;
}

function _chatSessionDisplayState(sessionId, suppliedVersion = '') {
  const id = String(sessionId || '');
  const execution = typeof _chatExecutionForSession === 'function' ? _chatExecutionForSession(id) : null;
  const version = _chatRememberReplyVersion(
    id,
    _chatLatestReplyVersions.get(id)
      || String(suppliedVersion || '')
      || (id === String(_chatState.sessionId || '') ? _chatReplyVersionForMessages(_chatState.messages) : '')
      || _chatReplyVersionForMessages(execution?.messages),
  );
  let seen = '';
  try { seen = localStorage.getItem(_chatReplySeenKey(id)) || ''; } catch {}
  return { working: !!execution, unread: !!version && seen !== version, version };
}

function _chatUpdateSessionStateRow(row) {
  if (!row) return;
  const sessionId = String(row.dataset.chatSessionId || '');
  const state = _chatSessionDisplayState(sessionId, row.dataset.chatReplyVersion || '');
  if (state.version) row.dataset.chatReplyVersion = state.version;
  row.dataset.chatUnread = state.unread ? '1' : '0';
  row.querySelector('.chat-session-state-indicator')?.remove();
  if (!state.working && !state.unread) return;
  const indicator = document.createElement('span');
  indicator.className = 'chat-session-state-indicator';
  indicator.dataset.chatState = state.working ? 'working' : 'unread';
  indicator.setAttribute('role', 'img');
  indicator.setAttribute('aria-label', state.working ? 'AI作業中' : '新着返信あり');
  indicator.title = state.working ? 'AI作業中' : '新着返信あり';
  indicator.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;margin-left:auto;flex:0 0 auto;';
  if (state.working) {
    const spinner = document.createElement('span');
    spinner.className = 'chat-spinner';
    spinner.style.cssText = 'width:11px;height:11px;border-width:1.5px;';
    indicator.appendChild(spinner);
  } else {
    const dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 1px color-mix(in srgb,var(--accent) 45%,transparent);';
    indicator.appendChild(dot);
  }
  const host = row.querySelector('[data-chat-state-host]') || row.firstElementChild || row;
  host.appendChild(indicator);
}

function _chatRefreshSessionStateUi() {
  document.querySelectorAll('[data-chat-session-id]').forEach(_chatUpdateSessionStateRow);
}

function _chatExecutionList() {
  return Array.from(_chatExecutions.values());
}

function _chatExecutionForMessages(messages) {
  if (!messages) return null;
  return _chatExecutionList().find(execution => execution.messages === messages) || null;
}

function _chatExecutionForSession(sessionId) {
  const wanted = String(sessionId || '');
  if (!wanted) return null;
  return _chatExecutionList().find(execution => String(execution.sessionId || '') === wanted) || null;
}

function _chatVisibleExecution() {
  return _chatExecutionForMessages(_chatState.messages);
}

function _chatExecutionIsActive(controller) {
  return !!controller && _chatExecutions.has(controller);
}

function _chatScopeIsStreaming(messages) {
  if (!messages || messages === _chatState.messages) return !!_chatState.streaming;
  return !!_chatExecutionForMessages(messages);
}

// 応答中のチャットを履歴から開き直した時は、実行中の会話へ再接続して表示を続ける。
function _chatAdoptRunningExecution() {
  const execution = _chatExecutionForSession(_chatState.sessionId);
  if (!execution || execution.messages === _chatState.messages) return false;
  _chatState.messages = execution.messages;
  return true;
}

// 表示中チャットが応答中なら、途中までの応答・作業表示・停止ボタンを描き直す。
function _chatResumeVisibleExecution() {
  try { _chatVisibleExecution()?.restore?.(); } catch {}
  if (typeof _chatSyncStreamingControls === 'function') _chatSyncStreamingControls();
  if (typeof _chatRefreshMessageDeleteButtons === 'function') _chatRefreshMessageDeleteButtons();
}

// 作業表示（思考内容・ツール実行の記録）は、常に最新のAI発言の直後に置く。
// 発言の吹き出しは作業表示より後から追加されるため、追加・更新のたびに位置を直す。
function _chatPlaceLiveActivity(container, wrapper, assistantEl) {
  if (!container || !wrapper) return;
  let row = assistantEl && assistantEl.isConnected ? assistantEl : null;
  while (row && row.parentElement !== container) row = row.parentElement;
  const alreadyPlaced = row
    ? wrapper.parentElement === container && wrapper.previousElementSibling === row
    : wrapper.parentElement === container;
  if (alreadyPlaced) return;
  // 移動すると内側のスクロール位置が戻るため、記録欄の位置を保って付け替える。
  const scrollers = Array.from(wrapper.querySelectorAll('*')).filter(el => el.scrollTop > 0)
    .map(el => [el, el.scrollTop]);
  const followSessionId = String(_chatState?.sessionId || '');
  const anchor = _chatFollowCaptureAnchor(followSessionId, container);
  if (row) row.insertAdjacentElement('afterend', wrapper);
  else container.appendChild(wrapper);
  _chatFollowRestoreAnchor(followSessionId, container, anchor);
  scrollers.forEach(([el, top]) => { el.scrollTop = top; });
}

function _chatExecutionTitle(execution) {
  const title = String(execution?.sessionTitle || '').trim();
  if (title) return title;
  // 無題のチャットは依頼文の冒頭で見分けられるようにする。
  const lastUser = (Array.isArray(execution?.messages) ? execution.messages : [])
    .filter(message => message?.role === 'user' && message.origin !== 'meldex-control').pop();
  const content = lastUser?.content;
  const text = (typeof content === 'string' ? content
    : (Array.isArray(content) ? content.map(part => part?.text || '').join(' ') : '')).replace(/\s+/g, ' ').trim();
  if (text) return text.length > 30 ? text.slice(0, 30) + '…' : text;
  const target = String(execution?.targetPath || '').split('/').pop() || '';
  return target ? target.replace(/\.[^.]+$/, '') + 'のチャット' : 'AIチャット';
}

async function _chatOpenExecution(execution) {
  if (!execution) return false;
  if (typeof openRightPanelTab === 'function') openRightPanelTab('chat');
  if (execution.messages === _chatState.messages) {
    if (typeof switchChatMode === 'function' && typeof _chatMode !== 'undefined' && _chatMode !== 'llm') switchChatMode('llm');
    return true;
  }
  const sessionId = String(execution.sessionId || '');
  if (!sessionId || typeof openSavedChat !== 'function' || typeof _chatSavedPathForSession !== 'function') return false;
  // 初回応答の完了前は履歴ファイルが無いため、実行中の内容を先に保存してから開く。
  // 終わった実行は完了時に保存済み。終了後に残った進捗行から開く時に保存すると、
  // その後の発言や削除を実行時点の古い会話で上書きしてしまうため、保存しない。
  if (typeof chatAutoSave === 'function' && _chatExecutionIsActive(execution.controller)) {
    await chatAutoSave({
      messages: execution.messages,
      sessionId,
      sessionTitle: execution.sessionTitle,
      targetPath: execution.targetPath,
      targets: execution.targets,
      sourceFolder: execution.sourceFolder,
      workspaceId: execution.workspaceId,
      provider: execution.provider,
      model: execution.model,
    }).catch(() => false);
  }
  return openSavedChat(_chatSavedPathForSession(sessionId));
}

function _chatExecutionProgressLinks(execution) {
  const links = [{
    label: 'チャットを開く',
    title: _chatExecutionTitle(execution) + ' を開く',
    open: () => _chatOpenExecution(execution),
  }];
  const targetPath = String(execution.targetPath || '');
  if (targetPath && typeof openLink === 'function') {
    const name = targetPath.split('/').pop() || targetPath;
    links.push({ label: name, title: targetPath + ' を開く', open: () => openLink(targetPath, name) });
  }
  return links;
}

// 待機カードの送信中・停止要求の印はチャットごとに持つ。全体で1つだと、別チャットの
// 送信中に待機カードが送られない・別チャットの停止で連続送信が止まる、といった巻き込みが起きる。
const _chatQueuedSendKeys = new Set();
const _chatStopSerials = new Map();
const _chatLegacyQueueState = { queuedSendRunning: false };

function _chatQueueControlKey(scope) {
  const sessionId = String(scope?.sessionId || '');
  if (sessionId) return 'session:' + sessionId;
  return 'scope:' + (typeof _chatQueueScopeKey === 'function' ? _chatQueueScopeKey(scope || {}) : '');
}

function _chatStopSerialFor(key) {
  return Number(_chatStopSerials.get(key) || 0);
}

function _chatMarkStopRequested(key) {
  _chatStopSerials.set(key, _chatStopSerialFor(key) + 1);
}

function _chatVisibleQueueControlKey() {
  const scope = typeof _chatCurrentQueueScope === 'function' ? _chatCurrentQueueScope() : { sessionId: _chatState.sessionId };
  return _chatQueueControlKey(scope);
}

function _chatRegisterExecution(execution) {
  const controller = execution?.controller;
  if (!controller) return null;
  _chatExecutions.set(controller, execution);
  const progressApi = window.MeldexOperationProgress;
  if (progressApi?.begin) {
    try {
      execution.progress = progressApi.begin({
        kind: 'ai-chat',
        label: _chatExecutionTitle(execution),
        phase: 'AIが作業中',
        mode: 'indeterminate',
        background: true,
        showInTray: true,
        priority: 30,
        cancellable: true,
        // 進捗表示の「中止」も停止ボタンと同じ扱いにし、待機カードの続き送信を止める。
        cancel: () => { _chatStopExecution(controller); },
        cancelCompletes: false,
        links: _chatExecutionProgressLinks(execution),
      });
    } catch (error) {
      console.warn('AIチャットの進捗表示を開始できませんでした', error);
    }
  }
  _chatRefreshSessionStateUi();
  return execution;
}

function _chatUpdateExecutionPhase(controller, phase) {
  const execution = _chatExecutions.get(controller);
  const label = String(phase || '').trim();
  if (!execution?.progress || !label || execution.lastPhase === label) return;
  execution.lastPhase = label;
  execution.progress.update({ phase: label });
}

function _chatUnregisterExecution(controller, outcome = {}) {
  const execution = _chatExecutions.get(controller);
  if (!execution) return false;
  const status = String(outcome.status || 'succeeded');
  if (status === 'succeeded') {
    const replyVersion = _chatRememberReplyVersion(execution.sessionId, _chatReplyVersionForMessages(execution.messages));
    if (String(execution.sessionId || '') === String(_chatState.sessionId || '')
        && document.visibilityState !== 'hidden') {
      _chatMarkReplySeen(execution.sessionId, replyVersion);
    }
  }
  _chatExecutions.delete(controller);
  const progress = execution.progress;
  if (progress) {
    if (status === 'failed') progress.fail({ error: outcome.message || 'AIの応答を完了できませんでした' });
    else if (status === 'cancelled') progress.cancelled({ summary: outcome.message || '中止しました' });
    else progress.succeed({ summary: outcome.message || '応答が完了しました' });
  }
  _chatRefreshSessionStateUi();
  return true;
}

function _chatStopExecution(controller) {
  if (!_chatExecutionIsActive(controller)) return false;
  _chatMarkStopRequested(_chatQueueControlKey(_chatExecutions.get(controller)));
  try { controller.abort(); } catch {}
  return true;
}

Object.defineProperties(_chatState, {
  streaming: {
    configurable: true,
    enumerable: true,
    get() { return !!_chatVisibleExecution() || !!_chatLegacyStreamState.streaming; },
    set(value) { _chatLegacyStreamState.streaming = !!value; },
  },
  abortController: {
    configurable: true,
    enumerable: true,
    get() { return _chatVisibleExecution()?.controller || _chatLegacyStreamState.abortController; },
    set(value) { _chatLegacyStreamState.abortController = value || null; },
  },
  streamingProvider: {
    configurable: true,
    enumerable: true,
    get() { return _chatVisibleExecution()?.provider || _chatLegacyStreamState.streamingProvider; },
    set(value) { _chatLegacyStreamState.streamingProvider = String(value || ''); },
  },
  streamingTargetPath: {
    configurable: true,
    enumerable: true,
    get() { return _chatVisibleExecution()?.targetPath || _chatLegacyStreamState.streamingTargetPath; },
    set(value) { _chatLegacyStreamState.streamingTargetPath = String(value || ''); },
  },
  activeExecution: {
    configurable: true,
    enumerable: true,
    get() { return _chatVisibleExecution() || _chatLegacyStreamState.activeExecution; },
    set(value) { _chatLegacyStreamState.activeExecution = value || null; },
  },
  // 表示中チャットの待機カードを送信中か（取消ボタンの無効化に使う）。
  queuedSendRunning: {
    configurable: true,
    enumerable: true,
    get() { return _chatQueuedSendKeys.has(_chatVisibleQueueControlKey()) || !!_chatLegacyQueueState.queuedSendRunning; },
    set(value) { _chatLegacyQueueState.queuedSendRunning = !!value; },
  },
});

window.MeldexChatExecutions = {
  list: _chatExecutionList,
  forSession: _chatExecutionForSession,
  open: _chatOpenExecution,
  stop: _chatStopExecution,
};

let _chatMode = localStorage.getItem('chat-mode') || 'team';
if (_chatMode === 'cli') _chatMode = 'history';
let _teamCurrentRoom = '';
let _teamPollTimer = null;
let _teamLastTimestamp = '';
let _teamRoomsCache = [];
let _teamPendingAttachments = [];
let _teamSessionGen = 0;
let _chatLastSubmitFingerprint = '';
let _chatLastSubmitAt = 0;
let _chatSourceFoldersCache = [];
let _chatVaultsCache = [];
let _chatWorkspacesCache = [];
let _chatVaultInfo = { path: '', name: '' };

function _chatIsLiveElement(el, options = {}) {
  if (!el) return false;
  if (el.isConnected === false) return false;
  if (el.closest('#legacy-views,.gb-legacy-snapshot-host,[data-gb-snapshot="true"],[aria-hidden="true"],[inert]')) return false;
  if (options.allowHidden) return true;
  return el.getClientRects().length > 0 || el.offsetParent !== null;
}

function _chatLiveElement(id, options = {}) {
  const first = document.getElementById(id);
  if (_chatIsLiveElement(first, options)) return first;
  return Array.from(document.querySelectorAll(`[id="${id}"]`)).find(el => _chatIsLiveElement(el, options)) || null;
}

function _chatLiveMessagesContainer() {
  return _chatLiveElement('chat-messages');
}

const CHAT_SCROLL_BOTTOM_THRESHOLD = 48;

function _chatIsScrolledNearBottom(container) {
  if (!container) return true;
  const gap = container.scrollHeight - container.scrollTop - container.clientHeight;
  return gap <= CHAT_SCROLL_BOTTOM_THRESHOLD;
}

function _chatScrollToBottom(container) {
  if (!container) return;
  container.scrollTop = container.scrollHeight;
}

// 通常AI/CLIで共通の、セッション単位の会話追従状態。
const _chatFollowStates = new Map();

function _chatFollowState(sessionId) {
  const key = String(sessionId || '__new__');
  if (!_chatFollowStates.has(key)) {
    _chatFollowStates.set(key, { key, mode: 'following', container: null, cleanup: null, userIntent: false, programmatic: false });
  }
  return _chatFollowStates.get(key);
}

function _chatBindFollowController(sessionId, container, options = {}) {
  if (!container) return _chatFollowState(sessionId);
  const state = _chatFollowState(sessionId);
  if (state.container !== container) {
    state.cleanup?.();
    state.container = container;
    // 上方向の操作は次の描画より先に追従を止める。移動開始時の小さな
    // scroll（末尾から48px以内）では再開せず、下へ戻る操作で再判定する。
    let movingDown = false;
    const markIntent = (up, down = false) => {
      movingDown = down;
      state.userIntent = !up;
      if (up && container.scrollHeight > container.clientHeight) {
        state.programmatic = false;
        state.mode = 'paused-by-user';
      }
    };
    const onWheel = event => {
      if (!event.defaultPrevented && !event.ctrlKey && event.deltaY) markIntent(event.deltaY < 0);
    };
    const onPointer = event => {
      if (event.pointerType !== 'touch') markIntent(false);
    };
    const editing = target => target?.isContentEditable ||
      target?.closest?.('input, textarea, select, [role="textbox"], [role="combobox"], [role="slider"]');
    let touch = null;
    const clearTouch = () => { touch = null; };
    const onTouchStart = event => {
      clearTouch();
      if (event.defaultPrevented || event.touches.length !== 1 || editing(event.target)) return;
      const point = event.touches[0];
      touch = { id: point.identifier, x: point.clientX, y: point.clientY };
    };
    const onTouchMove = event => {
      if (!touch) return;
      const point = event.touches[0];
      if (event.defaultPrevented || event.touches.length !== 1 || point.identifier !== touch.id) return clearTouch();
      const dx = Math.abs(point.clientX - touch.x);
      const dy = point.clientY - touch.y;
      if (Math.max(dx, Math.abs(dy)) < 10) return;
      if (dx >= Math.abs(dy)) return clearTouch();
      if (touch.up === undefined) {
        const pre = event.target.closest?.('pre');
        if (pre && pre.scrollHeight > pre.clientHeight) return clearTouch();
      }
      // 指を下へ動かすと、会話は前の発言に向かってスクロールする。
      if (touch.up !== (dy > 0)) {
        touch.up = dy > 0;
        markIntent(touch.up, !touch.up);
      }
      touch.x = point.clientX;
      touch.y = point.clientY;
    };
    const onKey = event => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
          editing(event.target) || (event.shiftKey && event.key !== ' ')) return;
      if (event.key === ' ' && event.target.closest?.('button, [role="button"]')) return;
      if (['PageUp', 'Home', 'ArrowUp'].includes(event.key) || (event.key === ' ' && event.shiftKey)) markIntent(true);
      else if (['PageDown', 'End', 'ArrowDown', ' '].includes(event.key)) markIntent(false, true);
    };
    const onScroll = () => {
      if (state.programmatic) return;
      if (state.userIntent) {
        state.mode = _chatIsScrolledNearBottom(container) ? 'following' : 'paused-by-user';
        // End や下方向の慣性スクロールは、途中フレームの後も末尾への到達を判定する。
        state.userIntent = movingDown && state.mode !== 'following' && 'onscrollend' in container;
      }
      // DOM追加・高さ変更だけではpausedを解除しない。following中は描画側が末尾へ戻す。
    };
    const onScrollEnd = () => { state.userIntent = false; };
    const listeners = {
      wheel: onWheel, pointerdown: onPointer, keydown: onKey, scroll: onScroll, scrollend: onScrollEnd,
      touchstart: onTouchStart, touchmove: onTouchMove, touchend: clearTouch, touchcancel: clearTouch,
    };
    for (const [type, handler] of Object.entries(listeners)) {
      container.addEventListener(type, handler, { passive: true });
    }
    state.cleanup = () => {
      for (const [type, handler] of Object.entries(listeners)) container.removeEventListener(type, handler);
    };
  }
  if (options.resume === true) state.mode = 'following';
  return state;
}

function _chatFollowShouldScroll(sessionId, container) {
  return _chatBindFollowController(sessionId, container).mode === 'following';
}

function _chatFollowScrollToBottom(sessionId, container) {
  const state = _chatBindFollowController(sessionId, container);
  if (state.mode !== 'following') return false;
  state.programmatic = true;
  _chatScrollToBottom(container);
  requestAnimationFrame(() => { state.programmatic = false; });
  return true;
}

function _chatFollowCaptureAnchor(sessionId, container) {
  const state = _chatBindFollowController(sessionId, container);
  if (state.mode !== 'paused-by-user') return null;
  const top = container.getBoundingClientRect?.().top || 0;
  const child = Array.from(container.children || []).find(el => (el.getBoundingClientRect?.().bottom || 0) > top);
  return child ? { child, offset: (child.getBoundingClientRect?.().top || 0) - top, scrollTop: container.scrollTop } : { scrollTop: container.scrollTop };
}

function _chatFollowRestoreAnchor(sessionId, container, anchor) {
  if (!anchor || _chatFollowState(sessionId).mode !== 'paused-by-user') return;
  if (anchor.child?.isConnected) {
    const top = container.getBoundingClientRect?.().top || 0;
    const nextOffset = (anchor.child.getBoundingClientRect?.().top || 0) - top;
    container.scrollTop += nextOffset - anchor.offset;
  } else {
    container.scrollTop = anchor.scrollTop;
  }
}

function _chatShouldStickToBottom(container, force = false) {
  return !!force || _chatIsScrolledNearBottom(container);
}

function _chatScrollToBottomIf(container, shouldScroll) {
  if (shouldScroll) _chatScrollToBottom(container);
}

function _chatRevealLatest(mode = _chatMode) {
  const container = mode === 'team'
    ? _chatLiveElement('team-messages')
    : mode === 'llm' ? _chatLiveMessagesContainer() : null;
  if (!container) return false;
  const scroll = () => mode === 'llm'
    ? _chatFollowScrollToBottom(_chatState.sessionId, container)
    : _chatScrollToBottom(container);
  scroll();
  requestAnimationFrame(() => {
    scroll();
    requestAnimationFrame(scroll);
  });
  return true;
}

function _chatCopyIconHtml(size = 12) {
  return typeof lucide === 'function' ? lucide('copy', size) : 'Copy';
}

function _chatCopyTextFallback(text) {
  if (typeof document === 'undefined' || !document.body) return false;
  const activeElement = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = String(text || '');
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
  document.body.appendChild(textarea);
  const selection = typeof document.getSelection === 'function' ? document.getSelection() : null;
  const ranges = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) ranges.push(selection.getRangeAt(i).cloneRange());
  }
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  textarea.remove();
  if (activeElement?.isConnected && (!document.activeElement || document.activeElement === document.body)) {
    try { activeElement.focus({ preventScroll: true }); } catch {}
  }
  if (selection) {
    selection.removeAllRanges();
    ranges.forEach(range => selection.addRange(range));
  }
  return ok;
}

// AIの応答が終わった時にチャットの入力欄へキーボードを戻すのは、キーボードがどこにも無い時か、チャットの中にある時だけ。
// 表のセルやノートで入力中に戻すと、打った文字がチャットへ入り、入力中の値が消えていた（2026-11-21 探索）。
function _chatRefocusInputAfterStream(input) {
  if (!input?.isConnected) return false;
  const active = document.activeElement;
  const chatRoot = input.closest('.rp-content') || input.closest('#chat-composer') || input.parentElement;
  const idle = !active || active === document.body || active === document.documentElement;
  if (!idle && !(chatRoot && chatRoot.contains(active))) return false;
  if (window.GBChatFormatting?.focusInput?.()) return true;
  input.focus();
  return true;
}

// クリックやキー操作の最中に、copy イベントへ文字を渡して同期でクリップボードへ書く（v0.7.538）。
// 非同期のクリップボードの口は、デスクトップ版の画面部品で権限や焦点の状態によって書けないことがあるため、
// 操作の最中に確実に書けるこちらを先に試す。ほかの copy の処理（シート・ボード等）へは渡さない。
function _chatCopyTextViaCopyEvent(value) {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  let delivered = false;
  const handler = (event) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', value);
    event.preventDefault();
    event.stopImmediatePropagation();
    delivered = true;
  };
  window.addEventListener('copy', handler, true);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    window.removeEventListener('copy', handler, true);
  }
  return !!(ok && delivered);
}

async function _chatCopyText(text, okMessage = 'コピーしました') {
  const value = String(text ?? '');
  if (!value) {
    if (typeof showStatus === 'function') showStatus('コピーする内容がありません', true);
    return false;
  }
  if (_chatCopyTextViaCopyEvent(value)) {
    if (typeof showStatus === 'function') showStatus(okMessage);
    return true;
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else if (!_chatCopyTextFallback(value)) {
      throw new Error('clipboard unavailable');
    }
    if (typeof showStatus === 'function') showStatus(okMessage);
    return true;
  } catch (err) {
    if (_chatCopyTextFallback(value)) {
      if (typeof showStatus === 'function') showStatus(okMessage);
      return true;
    }
    if (typeof showStatus === 'function') showStatus('コピーに失敗: ' + (err?.message || err), true);
    return false;
  }
}

window.GBChatCopyText = _chatCopyText;

async function _chatWaitForLiveMessagesContainer() {
  for (let i = 0; i < 8; i++) {
    const container = _chatLiveMessagesContainer();
    if (container) return container;
    await new Promise(resolve => setTimeout(resolve, i === 0 ? 0 : 40));
  }
  return null;
}

// CLIチャットの「CLI既定（推奨）」を表す内部専用の値。表示ラベルはCHAT_CLI_MODEL_CATALOG側で持つ。
// サーバーへ送信する直前に空文字列へ変換される（gb-right-panel-chat-cli.js参照）。
// 先頭がアンダースコアのため、万一そのままサーバーへ送られてもCLI_CHAT_MODEL_VALUE_PATTERN
// （先頭は英数字必須）に一致せず注入されない＝安全側に倒れる値にしてある。
const CLI_CHAT_DEFAULT_MODEL_SENTINEL = '_cli_default_';

// CLIチャットのモデル選択肢カタログ（サーバ側 meldex_cli_chat_model_args.py の
// CLI_CHAT_PROVIDER_DEFAULTS と対）。モデル世代交代時はここを更新して新バージョンとして
// リリースする。id が CLI_CHAT_DEFAULT_MODEL_SENTINEL の項目は「--modelを注入せずCLI自身の
// 既定モデルに任せる」選択肢。
const CHAT_CLI_MODEL_CATALOG = {
  claude_code: [
    { id: CLI_CHAT_DEFAULT_MODEL_SENTINEL, name: 'CLI既定（推奨）' },
    { id: 'opus', name: 'Opus（最新版）' },
    { id: 'sonnet', name: 'Sonnet（最新版）' },
    { id: 'haiku', name: 'Haiku（最新版）' },
    { id: 'fable', name: 'Fable（最新版）' },
  ],
  // 下の一覧は取得できない時の控え。起動後は各CLIが示す最新の一覧（/api/cli-chat/models、
  // meldex_cli_chat_model_lineup.py）へ差し替わる。efforts はそのモデルで選べる思考の深さ。
  codex: [
    { id: CLI_CHAT_DEFAULT_MODEL_SENTINEL, name: 'CLI既定（推奨）' },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast', 'ultrafast'] },
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast'] },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast', 'ultrafast'] },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast'] },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast', 'ultrafast'] },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast', 'ultrafast'] },
    { id: 'gpt-6-sol', name: 'GPT-6 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast'] },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], speeds: ['fast'] },
    { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast'] },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: ['fast'] },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], speeds: ['fast'] },
  ],
  // Antigravity CLI が受け付けるモデル名は公式Headless Modeの `agy models` 例と対。
  // CLIのモデル名は末尾に思考の深さを含む（例: gemini-3.6-flash-high）が、ここでは系統名だけを
  // 並べる。実際に渡す名前は「系統名＋思考の深さ」へサーバ側で解決する
  // （meldex_cli_chat_model_args.py の _antigravity_model_with_effort）。
  antigravity_cli: [
    { id: CLI_CHAT_DEFAULT_MODEL_SENTINEL, name: 'CLI既定（推奨）' },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-argon', name: 'Gemini 4 Argon（終了予定）', efforts: ['low', 'medium', 'high'], leaving_soon: true },
    { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', efforts: [] },
    { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', efforts: [] },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash（終了予定）', efforts: ['low', 'medium', 'high'], leaving_soon: true },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-oss-120b', name: 'GPT-OSS 120B', efforts: ['medium'] },
  ],
};

// モデル世代交代時はここ（サーバ側 meldex_chat_models.py の RECOMMENDED_CHAT_MODEL_IDS と対）を
// 更新して新バージョンとしてリリースする。更新時は CHAT_MODELS_CACHE_VERSION も上げ、
// 端末に残る旧世代のキャッシュ済みモデル一覧を破棄させること。
const CHAT_DEFAULT_MODELS = {
  gemini: ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.6-flash'],
  anthropic: ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
  openai: ['gpt-6-luna', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.4-mini', 'gpt-5.5'],
  openrouter: ['openrouter/free'],
  groq: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
  muse: ['muse-spark-1.3', 'muse-wonder-1.0'],
  qwen: ['qwen4-35b-a3b', 'qwen4-max'],
  local_llm: ['llama3.1', 'qwen4:35b-a3b', 'qwen4-35b-a3b', 'qwen2.5', 'mistral', 'gemma3'],
  codex: CHAT_CLI_MODEL_CATALOG.codex.map(item => item.id),
  claude_code: CHAT_CLI_MODEL_CATALOG.claude_code.map(item => item.id),
  antigravity_cli: CHAT_CLI_MODEL_CATALOG.antigravity_cli.map(item => item.id),
};
const CHAT_PROVIDER_META = {
  gemini: { label: 'Gemini', iconColor: '#8ab4f8', iconBg: 'rgba(138,180,248,0.14)', iconBorder: 'rgba(138,180,248,0.48)' },
  anthropic: { label: 'Claude', iconColor: '#d97745', iconBg: 'rgba(217,119,69,0.14)', iconBorder: 'rgba(217,119,69,0.48)' },
  openai: { label: 'ChatGPT', iconColor: '#10a37f', iconBg: 'rgba(16,163,127,0.14)', iconBorder: 'rgba(16,163,127,0.48)' },
  openrouter: { label: 'OpenRouter（無料）' },
  groq: { label: 'Groq' },
  muse: { label: 'Meta Muse' },
  qwen: { label: 'Qwen' },
  local_llm: { label: 'ローカルLLM', iconColor: '#23c55e', iconBg: 'rgba(35,197,94,0.14)', iconBorder: 'rgba(35,197,94,0.48)' },
  codex: { label: 'Codex CLI', iconColor: '#10a37f', iconBg: 'rgba(16,163,127,0.14)', iconBorder: 'rgba(16,163,127,0.48)' },
  claude_code: { label: 'Claude Code', iconColor: '#d97745', iconBg: 'rgba(217,119,69,0.14)', iconBorder: 'rgba(217,119,69,0.48)' },
  antigravity_cli: { label: 'Antigravity CLI', iconColor: '#8ab4f8', iconBg: 'rgba(138,180,248,0.14)', iconBorder: 'rgba(138,180,248,0.48)' },
};
const CHAT_LOCAL_LLM_DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
const CHAT_CLI_PROVIDERS = {
  codex: { label: 'Codex CLI', command: 'codex' },
  claude_code: { label: 'Claude Code', command: 'claude' },
  antigravity_cli: { label: 'Antigravity CLI', command: 'agy' },
};
const CHAT_MODELS_CACHE_TTL = 24 * 60 * 60 * 1000;
const CHAT_MODELS_CACHE_VERSION = 11;
const CHAT_COST_TABLE_PER_MILLION = {
  groq: {
    'openai/gpt-oss-20b': { input: 0.17, output: 0.36, cache_read: 0.17, cache_write: 0.17 },
    'openai/gpt-oss-120b': { input: 0.33, output: 0.71, cache_read: 0.33, cache_write: 0.33 },
  },
  muse: {
    'muse-spark-1.3': { input: 1.25, output: 4.25, cache_read: 0.15, cache_write: 1.25 },
    'muse-wonder-1.0': { input: 4.00, output: 20.00, cache_read: 0.20, cache_write: 4.00 },
    default: { input: 4.00, output: 20.00 },
  },
  qwen: {
    'qwen4-max': { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.5 },
    'qwen4-35b-a3b': { input: 0.20, output: 1.00, cache_read: 0.05, cache_write: 0.20 },
    default: { input: 0.50, output: 2.00 },
  },
  gemini: {
    'gemini-4-neon': { input: 3, output: 15 },
    'gemini-helium': { input: 1.5, output: 7.5 },
    'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
    'gemini-4-carbon': { input: 4, output: 20 },
    'gemini-4-argon': { input: 4, output: 20 },
    // 未登録の同系統モデルは既定値で過小見積りしないよう、系統の通常料金で見積もる。
    'gemini-4': { input: 4, output: 20 },
    'gemini-3.8-flash': { input: 1.5, output: 7.5 },
    'gemini-3.7-flash': { input: 1.5, output: 7.5 },
    'gemini-3.6-flash': { input: 1.5, output: 7.5 },
    'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
    'gemini-3.1-flash-lite': { input: 0.5, output: 1.5 },
    default: { input: 0.30, output: 2.50 },
    'gemini-2.5-pro': { input: 1.25, output: 10.00 },
  },
  anthropic: {
    'claude-haiku-5-5': { input: 0.5, output: 2.5 },
    'claude-fable-5-2': { input: 8, output: 40 },
    'claude-fable-5-1': { input: 10, output: 50 },
    'claude-fable': { input: 10, output: 50 },
    'claude-opus-5-6': { input: 4, output: 20 },
    'claude-sonnet-5-6': { input: 2, output: 10 },
    'claude-opus-5-5': { input: 4, output: 20 },
    'claude-sonnet-5-5': { input: 2, output: 10 },
    default: { input: 3.00, output: 15.00 },
    'claude-haiku': { input: 1.00, output: 5.00 },
    'claude-opus': { input: 5.00, output: 25.00 },
  },
  openai: {
    'gpt-6.3-astra': { input: 8, output: 40 },
    'gpt-6.2-astra': { input: 8, output: 40 },
    'gpt-6.2-sol': { input: 2, output: 10 },
    'gpt-6-astra': { input: 10, output: 50 },
    'gpt-6.1-terra': { input: 1, output: 5 },
    'gpt-6.1-sol': { input: 2, output: 10 },
    'gpt-6-luna': { input: 0.1, output: 0.5 },
    'gpt-6': { input: 10, output: 50 },
    default: { input: 0.75, output: 4.50 },
    'gpt-5.5': { input: 5.00, output: 30.00 },
    'gpt-5.4-mini': { input: 0.75, output: 4.50 },
    'gpt-5.4-nano': { input: 0.15, output: 0.90 },
    'gpt-5.4': { input: 2.50, output: 15.00 },
  },
};

function _chatProviderKey(provider) {
  return String(provider || '').trim().toLowerCase() || 'gemini';
}

function _chatIsCliProvider(provider) {
  return Object.prototype.hasOwnProperty.call(CHAT_CLI_PROVIDERS, _chatProviderKey(provider));
}

function _chatIsLocalLlmProvider(provider) {
  return _chatProviderKey(provider) === 'local_llm';
}

function chatLocalLlmBaseUrl() {
  return String(localStorage.getItem('chat-local-llm-base-url') || CHAT_LOCAL_LLM_DEFAULT_BASE_URL).trim() || CHAT_LOCAL_LLM_DEFAULT_BASE_URL;
}

function chatLocalLlmKnownUrls() {
  try {
    const urls = JSON.parse(localStorage.getItem('chat-local-llm-known-urls') || '[]');
    return Array.isArray(urls) ? urls.filter(url => typeof url === 'string') : [];
  } catch {
    return [];
  }
}

function chatLocalLlmSettings() {
  const model = localStorage.getItem('chat-model:local_llm') || localStorage.getItem('chat-local-llm-model') || _chatDefaultModel('local_llm');
  return {
    base_url: chatLocalLlmBaseUrl(),
    model: String(model || _chatDefaultModel('local_llm')).trim() || _chatDefaultModel('local_llm'),
    mcp_enabled: localStorage.getItem('chat-local-llm-mcp-enabled') !== '0',
  };
}

function _chatDefaultModel(provider) {
  const list = CHAT_DEFAULT_MODELS[_chatProviderKey(provider)] || [];
  return list[0] || '';
}

function _chatModelCacheKey(provider) {
  const key = _chatProviderKey(provider);
  if (key === 'local_llm') return 'chat-models:local_llm:' + encodeURIComponent(chatLocalLlmBaseUrl());
  return 'chat-models:' + key;
}

function _chatRoomSettingsSourceFolder(sourceFolder) {
  if (sourceFolder != null) return String(sourceFolder || '').trim();
  if (typeof _chatWorkspaceIdValue === 'function' && _chatWorkspaceIdValue()) return 'workspace:' + _chatWorkspaceIdValue();
  if (typeof _chatSourceFolderValue === 'function') return String(_chatSourceFolderValue() || '').trim();
  return String(_chatState.sourceFolder || '').trim();
}

function _chatLegacyRoomSettingsKey(roomPath) {
  const path = String(roomPath || '').trim();
  return path ? 'chat-room-llm-settings:' + encodeURIComponent(path) : '';
}

function _chatRoomSettingsKey(roomPath, sourceFolder) {
  const path = String(roomPath || '').trim();
  if (!path) return '';
  const source = _chatRoomSettingsSourceFolder(sourceFolder);
  return 'chat-room-llm-settings:v2:' + encodeURIComponent(source) + ':' + encodeURIComponent(path);
}

function _chatReadRoomModelSettingsKey(key) {
  if (!key) return null;
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || 'null');
    if (parsed && typeof parsed === 'object') {
      const provider = _chatProviderKey(parsed.provider || '');
      const model = String(parsed.model || '').trim();
      const generation = parsed.generation && typeof parsed.generation === 'object' ? parsed.generation : null;
      return { provider, model, generation };
    }
  } catch {}
  return null;
}

function _chatLoadRoomModelSettings(roomPath) {
  const source = _chatRoomSettingsSourceFolder();
  const saved = _chatReadRoomModelSettingsKey(_chatRoomSettingsKey(roomPath, source));
  if (saved) return saved;
  return source ? null : _chatReadRoomModelSettingsKey(_chatLegacyRoomSettingsKey(roomPath));
}

function _chatGenerationStorageSnapshot() {
  const snapshot = {};
  CHAT_ROOM_GENERATION_STORAGE_KEYS.forEach(key => {
    const value = localStorage.getItem(key);
    if (value != null) snapshot[key] = value;
  });
  return snapshot;
}

function _chatApplyGenerationStorageSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  CHAT_ROOM_GENERATION_STORAGE_KEYS.forEach(key => {
    if (Object.prototype.hasOwnProperty.call(snapshot, key)) {
      localStorage.setItem(key, String(snapshot[key]));
    } else {
      localStorage.removeItem(key);
    }
  });
}

function _chatSaveCurrentRoomModelSettings() {
  if (typeof _chatMode === 'undefined' || _chatMode !== 'team' || !_teamCurrentRoom) return;
  const key = _chatRoomSettingsKey(_teamCurrentRoom);
  if (!key) return;
  localStorage.setItem(key, JSON.stringify({
    provider: _chatProviderKey(_chatState.provider),
    model: String(_chatState.model || '').trim(),
    generation: _chatGenerationStorageSnapshot(),
    savedAt: Date.now(),
  }));
}

function _chatApplyRoomModelSettings(roomPath) {
  const saved = _chatLoadRoomModelSettings(roomPath);
  const provider = _chatProviderKey(saved?.provider || localStorage.getItem('chat-provider') || _chatState.provider);
  const model = saved?.model || localStorage.getItem('chat-model:' + provider) || localStorage.getItem('chat-model') || _chatDefaultModel(provider);
  _chatState.provider = provider;
  _chatState.model = model;
  _chatState.pendingModel = model;
  if (saved?.generation) _chatApplyGenerationStorageSnapshot(saved.generation);
  else localStorage.removeItem('chat-native-generation-settings');
  _safeSetValue('chat-provider', provider);
  if (typeof updateChatModels === 'function') {
    updateChatModels({ preferredModel: model, suppressNotify: true, skipGlobalPersist: true, skipRoomPersist: true });
  }
}

function _chatUnavailableModelNoticeKey(provider, model) {
  return 'chat-model-unavailable-notice:' + _chatProviderKey(provider) + ':' + String(model || '');
}

function _chatNotifyUnavailableModel(provider, previousModel, nextModel) {
  const prior = String(previousModel || '').trim();
  if (!prior) return;
  const key = _chatUnavailableModelNoticeKey(provider, prior);
  if (localStorage.getItem(key) === '1') return;
  localStorage.setItem(key, '1');
  const message = `選択していたモデル「${prior}」は現在のモデル一覧にありません。代わりに「${nextModel || '利用可能なモデル'}」を選択しました。`;
  if (typeof showStatus === 'function') showStatus(message);
}

function _chatNormalizeModels(models, provider) {
  const seen = new Set();
  const list = Array.isArray(models) ? models : [];
  const result = [];
  list.forEach(item => {
    const id = typeof item === 'string' ? item : String(item?.id || '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    result.push({ id, name: String((typeof item === 'string' ? item : item?.name) || id) });
  });
  if (result.length) return result;
  return (CHAT_DEFAULT_MODELS[_chatProviderKey(provider)] || []).map(id => ({ id, name: id }));
}

function getProviderIconHtml(provider, size = 16) {
  const meta = CHAT_PROVIDER_META[_chatProviderKey(provider)] || { label: 'LLM' };
  const box = Number(size) + 6;
  const bg = meta.iconBg || 'var(--bg3)';
  const color = meta.iconColor || 'var(--fg2)';
  const border = meta.iconBorder || 'var(--border)';
  return `<span class="chat-provider-icon" style="display:inline-flex;align-items:center;justify-content:center;width:${box}px;height:${box}px;border-radius:50%;background:${bg};color:${color};border:1px solid ${border};box-sizing:border-box;flex:0 0 auto;" title="${esc(meta.label)}" aria-label="${esc(meta.label)}">${lucide('bot', size)}</span>`;
}

// モデルの識別子（例: claude-opus-5-5[1m]）を利用者向けの名前（Opus 5.5）へ。識別子でなければそのまま返す。
function _chatFriendlyModelLabel(model) {
  const raw = String(model || '').trim();
  const m = raw.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?(?:-\d{8})?(?:\[[^\]]*\])?$/i);
  if (!m) return raw;
  const family = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  return family + ' ' + m[2] + (m[3] ? '.' + m[3] : '');
}

function getProviderLabel(provider, model, reasoningLevel = '') {
  const meta = CHAT_PROVIDER_META[_chatProviderKey(provider)];
  const base = _chatFriendlyModelLabel(model) || (meta ? meta.label : (provider || 'LLM'));
  if (!reasoningLevel || typeof _chatReasoningLevelLabel !== 'function') return base;
  const depth = _chatReasoningLevelLabel(_chatProviderKey(provider), model, reasoningLevel);
  return depth ? base + ' · 思考: ' + depth : base;
}

// 返信へ残す思考の深さ。指定できないプロバイダ・モデルでは記録しない（旧記録と同じくモデル名だけを出す）。
function _chatReasoningRecordLevel(provider, model, generation) {
  const key = _chatProviderKey(provider);
  if (typeof _chatGenerationReasoningSupported === 'function' && !_chatGenerationReasoningSupported(key)) return '';
  if (typeof _chatReasoningLevelOptions === 'function' && _chatReasoningLevelOptions(key, model).length <= 1) return '';
  const level = _chatNormalizeReasoningLevel(generation?.reasoning_level);
  return level || '';
}

function chatAllowWebSearch() {
  return localStorage.getItem('chat-allow-web-search') !== '0';
}

function chatAllowAutoCompress() {
  return localStorage.getItem('chat-auto-compress') === '1';
}

function chatAllowCodeExecution() {
  return localStorage.getItem('chat-allow-code-execution') === '1';
}

function _chatInstructionScopeKey(base) {
  const source = _chatSourceFolderValue();
  return source ? `${base}:${encodeURIComponent(source)}` : '';
}

function chatCustomInstructionSettings() {
  const sourceAboutKey = _chatInstructionScopeKey('chat-custom-about');
  const sourceInstructionsKey = _chatInstructionScopeKey('chat-custom-instructions');
  return {
    custom_about: localStorage.getItem('chat-custom-about') || '',
    custom_instructions: localStorage.getItem('chat-custom-instructions') || '',
    source_custom_about: sourceAboutKey ? (localStorage.getItem(sourceAboutKey) || '') : '',
    source_custom_instructions: sourceInstructionsKey ? (localStorage.getItem(sourceInstructionsKey) || '') : '',
  };
}

// 思考の深さの内部値。UltracodeはClaude Code、Ultraは対応Codexモデルで使う。
const CHAT_REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode', 'ultra'];

// 旧3段階UI（オフ/標準/最大）からの移行。standardはmediumとして扱う。
// gb-chat-generation-settings.js からも参照する（グローバル関数として定義）。
function _chatNormalizeReasoningLevel(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'standard') return 'medium';
  return CHAT_REASONING_LEVELS.includes(raw) ? raw : 'off';
}

function chatGenerationSettings(provider = _chatState.provider, model = _chatState.model) {
  const preset = localStorage.getItem('chat-param-preset') || 'standard';
  const presetTemperature = preset === 'creative' ? 1.2 : preset === 'strict' ? 0.2 : 0.7;
  const temperatureRaw = localStorage.getItem('chat-temperature');
  const maxTokensRaw = localStorage.getItem('chat-max-tokens');
  const topPRaw = localStorage.getItem('chat-top-p');
  const temperature = temperatureRaw !== null && temperatureRaw !== '' ? Number(temperatureRaw) : presetTemperature;
  const maxTokens = maxTokensRaw ? Number(maxTokensRaw) : 8192;
  const topP = topPRaw !== null && topPRaw !== '' ? Number(topPRaw) : null;
  return {
    ...(typeof _chatNativeGenerationSettings === 'function'
      ? _chatNativeGenerationSettings(provider, model)
      : { reasoning_level: _chatNormalizeReasoningLevel(localStorage.getItem('chat-reasoning-level')), speed_mode: 'default' }),
    temperature: Number.isFinite(temperature) ? Math.max(0, Math.min(2, temperature)) : presetTemperature,
    max_tokens: Number.isFinite(maxTokens) ? Math.max(1024, Math.min(32768, Math.floor(maxTokens))) : 8192,
    top_p: Number.isFinite(topP) ? Math.max(0, Math.min(1, topP)) : undefined,
  };
}

function _chatRenderThinking(el, text) {
  if (!el) return;
  el.querySelectorAll(':scope > .chat-thinking-process').forEach(details => details.remove());
  const value = String(text || '').trim();
  if (!value) return;
  const details = document.createElement('details');
  details.className = 'chat-thinking-process';
  details.style.cssText = 'margin-top:8px;border-top:1px solid var(--border);padding-top:6px;color:var(--fg2);font-size:12px;white-space:normal;';
  const summary = document.createElement('summary');
  summary.textContent = '思考内容';
  summary.style.cssText = 'cursor:pointer;user-select:none;font-weight:700;';
  const body = document.createElement('div');
  body.textContent = value;
  body.style.cssText = 'margin-top:6px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;line-height:1.55;';
  details.append(summary, body);
  el.appendChild(details);
}

function _chatUsageTokens(usage) {
  const u = (usage && typeof usage === 'object') ? usage : {};
  const input = Number(u.input_tokens ?? u.prompt_tokens ?? u.prompt_token_count ?? 0) || 0;
  const output = Number(u.output_tokens ?? u.completion_tokens ?? u.candidates_token_count ?? 0) || 0;
  const total = Number(u.total_tokens ?? u.total_token_count ?? (input + output)) || (input + output);
  return { input, output, total };
}

function _chatCostRate(provider, model) {
  const table = CHAT_COST_TABLE_PER_MILLION[_chatProviderKey(provider)] || {};
  const modelId = String(model || '').toLowerCase();
  for (const [prefix, rate] of Object.entries(table)) {
    if (prefix !== 'default' && modelId.startsWith(prefix)) return rate;
  }
  return table.default || { input: 0, output: 0 };
}

function _chatEstimateCost(usage, provider, model) {
  const tokens = _chatUsageTokens(usage);
  const rate = _chatCostRate(provider, model);
  const longContext = _chatProviderKey(provider) === 'openai' && String(model || '').toLowerCase().startsWith('gpt-6') && tokens.input > 272000;
  return (tokens.input * rate.input * (longContext ? 2 : 1) + tokens.output * rate.output * (longContext ? 1.5 : 1)) / 1000000;
}

// 2026-05-06時点の丸めた目安。請求額ではなく日本円感覚を掴むための表示用。
const CHAT_USD_JPY_APPROX_RATE = 156;

function _chatFormatApproxJpy(usd) {
  const amount = Number(usd || 0) * CHAT_USD_JPY_APPROX_RATE;
  if (!Number.isFinite(amount) || amount === 0) return '約0円';
  if (Math.abs(amount) < 1) {
    return '約' + amount.toFixed(2).replace(/\.?0+$/, '') + '円';
  }
  return '約' + Math.round(amount).toLocaleString('ja-JP') + '円';
}

function _chatFormatUsdWithJpy(usd, decimals) {
  const number = Number(usd || 0);
  const fixed = Number.isFinite(decimals) ? decimals : (Math.abs(number) >= 1 ? 2 : 4);
  return '$' + number.toFixed(fixed) + '（' + _chatFormatApproxJpy(number) + '）';
}

function _chatUsageLabel(usage, provider, model) {
  if (!usage || typeof usage !== 'object') return '';
  const tokens = _chatUsageTokens(usage);
  if (!tokens.input && !tokens.output && !tokens.total) return '';
  const cost = _chatEstimateCost(usage, provider, model);
  const tokenLabel = `${tokens.input} in / ${tokens.output} out tokens`;
  return cost > 0 ? `${tokenLabel} - ${_chatFormatUsdWithJpy(cost, 4)}` : tokenLabel;
}

function _chatBudgetTone(used, limit) {
  const budget = Number(limit || 0);
  if (!budget) return 'normal';
  const ratio = Number(used || 0) / budget;
  if (ratio >= 1) return 'danger';
  if (ratio >= 0.8) return 'warning';
  return 'normal';
}

async function chatRefreshUsageBanner() {
  // 使用量は設定ダイアログに集約し、チャット画面には表示しない。
  const banner = document.getElementById('chat-usage-banner');
  if (banner) banner.remove();
}

function _chatRenderUsage(el, usage, provider, model) {
  if (!el) return;
  el.querySelectorAll(':scope > .chat-usage').forEach(node => node.remove());
}

function _chatRenderToolAuditWarning(el, warning) {
  if (!el) return;
  el.querySelectorAll(':scope > .chat-tool-audit-warning').forEach(node => node.remove());
  const text = String(warning || '').replace(/\*\*/g, '').trim();
  if (!text) return;
  const box = document.createElement('div');
  box.className = 'chat-tool-audit-warning';
  box.style.cssText = 'margin:0 0 8px;padding:6px 8px;border-left:3px solid var(--red,#d9534f);background:color-mix(in srgb,var(--red) 12%,transparent);color:var(--red,#ff8a80);font-weight:600;white-space:pre-wrap;';
  box.textContent = text;
  el.insertBefore(box, el.firstChild || null);
}

function _chatSessionUsage() {
  const total = { input: 0, output: 0, total: 0, cost: 0 };
  (_chatState.messages || []).forEach(message => {
    if (!message?.usage) return;
    const tokens = _chatUsageTokens(message.usage);
    total.input += tokens.input;
    total.output += tokens.output;
    total.total += tokens.total || (tokens.input + tokens.output);
    total.cost += _chatEstimateCost(message.usage, message.provider || _chatState.provider, message.model || _chatState.model);
  });
  return total;
}

function _chatRenderSessionUsageSummary() {
  const container = _chatLiveMessagesContainer();
  if (!container) return;
  container.querySelectorAll('.chat-session-usage-summary').forEach(el => el.remove());
}

function _chatCodeExecBlockId(block) {
  if (!block.id) block.id = 'code_exec_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  return block.id;
}

function _chatCodeExecStatusLabel(block) {
  if (block.status === 'done') {
    const exit = Number.isFinite(Number(block.exit_code)) ? ` / exit ${Number(block.exit_code)}` : '';
    const duration = Number.isFinite(Number(block.duration_ms)) ? ` / ${(Number(block.duration_ms) / 1000).toFixed(1)}s` : '';
    return `完了${exit}${duration}`;
  }
  if (block.status === 'error') return 'エラー';
  return '実行中';
}

function _chatCodeExecOutput(block) {
  const out = [];
  if (block.stdout) out.push(String(block.stdout));
  if (block.stderr) out.push('[stderr]\n' + String(block.stderr));
  if (block.result) out.push(String(block.result));
  return out.join('\n').trim();
}

function _chatCodeExecArtifactUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  try {
    // URL parsing also normalizes embedded tabs/newlines in scheme names.
    const protocol = new URL(url, 'https://localhost/').protocol;
    if (['http:', 'https:', 'file:'].includes(protocol)) return url;
    if (protocol === 'data:' && /^data:(?:image\/(?:png|jpeg|webp|gif|avif|bmp)|text\/(?:plain|csv)|application\/(?:pdf|json|zip|octet-stream));base64,/i.test(url)) return url;
  } catch {}
  return '';
}

function _chatAttachPreCopyButton(pre, text, okMessage = 'コードをコピーしました') {
  if (!pre || !String(text || '')) return;
  if (!pre.style.position) pre.style.position = 'relative';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chat-code-copy-btn';
  btn.title = 'コピー';
  btn.setAttribute('aria-label', 'コピー');
  btn.innerHTML = _chatCopyIconHtml(12);
  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    _chatCopyText(text, okMessage);
  });
  pre.appendChild(btn);
}

function _chatRenderCodeExecBlock(block, parent) {
  const container = parent || _chatLiveMessagesContainer();
  if (!container || !block) return null;
  const id = _chatCodeExecBlockId(block);
  let el = Array.from(container.querySelectorAll('[data-code-exec-id]')).find(node => node.dataset.codeExecId === id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'chat-code-exec';
    el.dataset.codeExecId = id;
    el.style.cssText = parent
      ? 'margin-top:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg2);padding:8px;font-size:11px;color:var(--fg2);white-space:normal;'
      : 'align-self:flex-start;max-width:85%;border:1px solid var(--border);border-radius:6px;background:var(--bg2);padding:8px;font-size:11px;color:var(--fg2);white-space:normal;';
    container.appendChild(el);
  }
  const code = String(block.code || '').trim();
  const output = _chatCodeExecOutput(block);
  const artifacts = Array.isArray(block.artifacts) ? block.artifacts : [];
  el.innerHTML = `
    <div style="display:flex;align-items:center;gap:6px;font-weight:600;color:var(--fg);">${lucide('terminal', 13)} Python 実行 <span style="margin-left:auto;font-weight:400;color:var(--fg2);">${esc(_chatCodeExecStatusLabel(block))}</span></div>
    ${code ? `<details style="margin-top:6px;"><summary style="cursor:pointer;">コードを表示</summary><pre style="margin:6px 0 0;white-space:pre-wrap;font-family:var(--mono-font, monospace);font-size:11px;line-height:1.45;color:var(--fg);">${esc(code)}</pre></details>` : ''}
    ${output ? `<pre style="margin:6px 0 0;max-height:160px;overflow:auto;white-space:pre-wrap;font-family:var(--mono-font, monospace);font-size:11px;line-height:1.45;color:var(--fg);">${esc(output)}</pre>` : ''}
  `;
  const pres = Array.from(el.querySelectorAll('pre'));
  if (code && pres[0]) _chatAttachPreCopyButton(pres[0], code, 'コードをコピーしました');
  if (output && pres[pres.length - 1]) _chatAttachPreCopyButton(pres[pres.length - 1], output, '実行結果をコピーしました');
  if (artifacts.length) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;';
    artifacts.forEach(artifact => {
      const rawUrl = String(artifact?.url || artifact?.data_url || artifact?.path || '').trim();
      const url = _chatCodeExecArtifactUrl(rawUrl);
      const name = String(artifact?.name || artifact?.path || 'artifact').split(/[\\/]/).pop();
      if (!url) {
        if (rawUrl) {
          const unavailable = document.createElement('span');
          unavailable.textContent = name + '（このファイルを開けません）';
          row.appendChild(unavailable);
        }
        return;
      }
      if (/^data:image\//i.test(url) || /\.(png|jpe?g|webp|gif)$/i.test(name)) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = name;
        img.title = name;
        img.style.cssText = 'max-width:220px;max-height:160px;border:1px solid var(--border);border-radius:4px;background:var(--bg);cursor:pointer;';
        const managedPath = window.MeldexChatViewerAssets?.stablePath?.(artifact) || '';
        if (!window.MeldexChatViewerAssets?.bind?.(img, row, managedPath)) {
          img.addEventListener('click', () => window.open(url, '_blank', 'noopener'));
        }
        const imageHost = window.MeldexImageLoading?.createHost?.(img, { className: 'chat-artifact-image-host' });
        row.appendChild(imageHost || img);
        window.MeldexImageLoading?.track?.(img, { host: imageHost });
      } else {
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.target = '_blank';
        a.rel = 'noopener';
        a.style.cssText = 'display:inline-flex;align-items:center;gap:4px;color:var(--accent);';
        a.innerHTML = lucide('fileDown', 12) + esc(name);
        row.appendChild(a);
      }
    });
    el.appendChild(row);
  }
  return el;
}

function chatRenderCodeExecBlocks(parent, blocks) {
  if (!parent || !Array.isArray(blocks)) return;
  blocks.forEach(block => _chatRenderCodeExecBlock(block, parent));
}

function _chatEnsureCodeExecBlock(blocks, incoming = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  const id = incoming.id || list[list.length - 1]?.id;
  let block = id ? list.find(item => item.id === id) : null;
  if (!block || incoming.type === 'code_exec_start') {
    block = { id: incoming.id || undefined, language: incoming.language || 'python', code: '', stdout: '', stderr: '', artifacts: [], status: 'running' };
    _chatCodeExecBlockId(block);
    list.push(block);
  }
  return block;
}

function chatHandleCodeExecutionEvent(data, blocks, parent = null) {
  const block = _chatEnsureCodeExecBlock(blocks, data || {});
  if (data.type === 'code_exec_start') {
    block.language = data.language || 'python';
    if (data.code) block.code = String(data.code);
    block.status = 'running';
  } else if (data.type === 'code_exec_stdout') {
    block.stdout = (block.stdout || '') + String(data.content || '');
  } else if (data.type === 'code_exec_stderr') {
    block.stderr = (block.stderr || '') + String(data.content || '');
  } else if (data.type === 'code_exec_image') {
    block.artifacts = block.artifacts || [];
    block.artifacts.push({ type: 'image', name: data.name || 'image.png', url: data.url || data.data_url || data.path || '' });
  } else if (data.type === 'code_exec_file') {
    block.artifacts = block.artifacts || [];
    block.artifacts.push({ type: 'file', name: data.name || 'artifact', url: data.url || data.data_url || data.path || '' });
  } else if (data.type === 'code_exec_done') {
    block.status = 'done';
    block.duration_ms = data.duration_ms;
    block.exit_code = data.exit_code;
    if (data.result) block.result = String(data.result);
  }
  _chatRenderCodeExecBlock(block, parent);
  return block;
}

async function loadProviderModels(provider, options = {}) {
  const key = _chatProviderKey(provider);
  if (key === 'openrouter') return [{ id: CHAT_DEFAULT_MODELS.openrouter[0], name: '無料モデル（自動選択）' }];
  if (key === 'groq') return [
    { id: CHAT_DEFAULT_MODELS.groq[0], name: 'GPT-OSS 20B' },
    { id: CHAT_DEFAULT_MODELS.groq[1], name: 'GPT-OSS 120B' },
  ];
  if (key === 'muse') return [
    { id: CHAT_DEFAULT_MODELS.muse[0], name: 'Muse Spark 1.3' },
    { id: CHAT_DEFAULT_MODELS.muse[1], name: 'Muse Wonder 1.0' },
  ];
  if (key === 'qwen') return [
    { id: CHAT_DEFAULT_MODELS.qwen[0], name: 'Qwen4 35B A3B' },
    { id: CHAT_DEFAULT_MODELS.qwen[1], name: 'Qwen4-Max' },
  ];
  const force = !!options.force;
  if (_chatIsCliProvider(key)) {
    // gb-right-panel-chat-cli.js が読み込まれていれば、設定済みモデルの候補追加込みの
    // patched loadProviderModels に差し替えられる。ここはその前提が崩れた場合のフォールバックで、
    // コード内カタログ（CHAT_CLI_MODEL_CATALOG）をそのまま返す。
    const models = (CHAT_CLI_MODEL_CATALOG[key] || []).map(item => ({ ...item }));
    _chatState.modelsByProvider[key] = models;
    return models;
  }
  if (!force && _chatState.modelsByProvider[key]?.length) return _chatState.modelsByProvider[key];
  if (!force) {
    try {
      const cached = JSON.parse(localStorage.getItem(_chatModelCacheKey(key)) || 'null');
      if (cached?.version === CHAT_MODELS_CACHE_VERSION && cached?.time && Date.now() - cached.time < CHAT_MODELS_CACHE_TTL && Array.isArray(cached.models)) {
        _chatState.modelsByProvider[key] = _chatNormalizeModels(cached.models, key);
        return _chatState.modelsByProvider[key];
      }
    } catch {}
  }
  const localBaseUrl = key === 'local_llm' ? chatLocalLlmBaseUrl() : '';
  try {
    const localQuery = localBaseUrl ? '&local_base_url=' + encodeURIComponent(localBaseUrl) : '';
    // デスクトップ版はAPIキーを端末内に保存するため、送信時と同じく一覧取得にもその鍵を渡す。
    const desktop = !window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
    const clientKeys = desktop && key !== 'local_llm' && typeof _chatClientApiKeysForRequest === 'function'
      ? await _chatClientApiKeysForRequest().catch(() => ({})) : {};
    const data = desktop && Object.keys(clientKeys || {}).length
      ? await apiPost('/chat/models', { provider: key, refresh: force, client_api_keys: clientKeys })
      : await apiFetch('/chat/models?provider=' + encodeURIComponent(key) + '&refresh=' + (force ? 'true' : 'false') + localQuery);
    if (localBaseUrl && localBaseUrl !== chatLocalLlmBaseUrl()) {
      return loadProviderModels(key, options);
    }
    // 明示の更新で接続先から取得できなかった時は、既定の一覧へ差し替えず失敗として返す。
    if (force && data?.fallback && data?.error) throw new Error(String(data.error));
    const models = _chatNormalizeModels(data?.models, key);
    _chatState.modelsByProvider[key] = models;
    if (!data?.fallback) {
      localStorage.setItem(_chatModelCacheKey(key), JSON.stringify({ version: CHAT_MODELS_CACHE_VERSION, time: Date.now(), models }));
    }
    return models;
  } catch (error) {
    if (force) throw error;
    const existing = _chatState.modelsByProvider[key];
    if (Array.isArray(existing) && existing.length) return existing;
    const fallback = _chatNormalizeModels([], key);
    _chatState.modelsByProvider[key] = fallback;
    return fallback;
  }
}

function _currentChatModelSelection(provider, models, options = {}) {
  const storedModel = localStorage.getItem('chat-model:' + _chatProviderKey(provider)) || localStorage.getItem('chat-model') || '';
  let current = options.preferredModel || _chatState.pendingModel || _chatState.model || storedModel || _chatDefaultModel(provider);
  const requested = current;
  if (_chatIsCliProvider(provider)) {
    const legacyLabel = (models || []).find(item => item.name === current);
    if (legacyLabel) current = legacyLabel.id;
    else if (current === (CHAT_PROVIDER_META[provider]?.label || provider) + '（CLI既定）') current = CLI_CHAT_DEFAULT_MODEL_SENTINEL;
  }
  const modelIds = new Set((models || []).map(item => item.id));
  const selected = modelIds.has(current) ? current : ((models || [])[0]?.id || _chatDefaultModel(provider));
  if (current && selected && current !== selected && modelIds.size && !options.suppressNotify) _chatNotifyUnavailableModel(provider, current, selected);
  if (selected === _chatState.pendingModel || (selected === current && requested === _chatState.pendingModel)) _chatState.pendingModel = '';
  return { value: selected, model: selected };
}

let _chatPreferenceSaveFailed = false;
function _chatPersistPreferences(values) {
  const before = new Map(), written = [];
  try {
    for (const key of Object.keys(values)) before.set(key, localStorage.getItem(key));
    for (const [key, value] of Object.entries(values)) {
      const next = value == null ? null : String(value);
      if (before.get(key) === next) continue;
      if (next == null) localStorage.removeItem(key);
      else localStorage.setItem(key, next);
      written.push(key);
    }
    if (_chatPreferenceSaveFailed && typeof showStatus === 'function') showStatus('チャット設定を保存しました');
    _chatPreferenceSaveFailed = false;
    return true;
  } catch (_) {
    _chatPreferenceSaveFailed = true;
    let restored = true;
    for (const key of written.reverse()) {
      try {
        const current = localStorage.getItem(key);
        if (current === before.get(key)) continue;
        const ownValue = values[key] == null ? null : String(values[key]);
        if (current !== ownValue) { restored = false; continue; }
        if (before.get(key) == null) localStorage.removeItem(key);
        else localStorage.setItem(key, before.get(key));
      } catch (_) { restored = false; }
    }
    if (typeof showStatus === 'function') showStatus(restored
      ? 'チャット設定を保存できません。変更前の選択を保持しています'
      : 'チャット設定を保存できません。送信前に選択を確認してください', true);
    window.MeldexDiagnostics?.recordSheetIncident?.('save-failed', {
      op: 'chat.preferences.save', endpoint: 'localStorage', method: 'SET', errorType: 'Error',
      rollbackRestored: restored,
    });
    return false;
  }
}

function _renderChatModelOptions(models, options = {}) {
  const provider = _chatProviderKey(_chatState.provider);
  _chatSyncModelRefreshButtons();
  const sel = document.getElementById('chat-model');
  if (!sel) return;
  const previousModel = _chatState.model, previousPending = _chatState.pendingModel;
  const normalized = _chatNormalizeModels(models, provider);
  const selection = _currentChatModelSelection(provider, normalized, options);
  sel.innerHTML = '';
  normalized.forEach(model => {
    const o = document.createElement('option');
    o.value = model.id;
    o.textContent = model.name || model.id;
    sel.appendChild(o);
  });
  sel.value = selection.value;
  const nextModel = sel.value || selection.model || _chatDefaultModel(provider);
  if (!options.skipGlobalPersist && !_chatPersistPreferences({
    'chat-model': nextModel, ['chat-model:' + provider]: nextModel,
  })) {
    if (previousModel && ![...sel.options].some(option => option.value === previousModel)) {
      const option = document.createElement('option');
      option.value = previousModel;
      option.textContent = previousModel;
      sel.appendChild(option);
    }
    sel.value = previousModel;
    _chatState.pendingModel = previousPending;
    if (typeof _chatRefreshReasoningControl === 'function') _chatRefreshReasoningControl();
    return;
  }
  _chatState.model = nextModel;
  if (previousModel !== _chatState.model && typeof _closeChatGenerationSettingsMenu === 'function') _closeChatGenerationSettingsMenu();
  if (!options.skipRoomPersist) _chatSaveCurrentRoomModelSettings();
  if (typeof _chatRefreshReasoningControl === 'function') _chatRefreshReasoningControl();
}

// プロバイダ変更時にモデル一覧を更新
(function _bindChatProviderChange() {
  const el = document.getElementById('chat-provider');
  if (!el) return;
  const refreshAvailability = () => _chatRefreshProviderAvailability().catch(() => {});
  el.addEventListener('focus', refreshAvailability);
  el.addEventListener('pointerdown', refreshAvailability);
  el.onchange = function() {
    if (typeof _closeChatGenerationSettingsMenu === 'function') _closeChatGenerationSettingsMenu();
    const provider = _chatProviderKey(this.value);
    const nextModel = localStorage.getItem('chat-model:' + provider) || _chatDefaultModel(provider);
    if (!_chatPersistPreferences({ 'chat-provider': this.value,
      'chat-model': nextModel, ['chat-model:' + provider]: nextModel })) {
      this.value = _chatState.provider;
      return;
    }
    _chatState.provider = this.value;
    _chatState.model = nextModel;
    _chatState.pendingModel = _chatState.model;
    updateChatModels();
    _chatRefreshApiKeyState().catch(() => {});
  };
})();
function updateChatModels(options = {}) {
  window.MeldexCliUsageUi?.syncChatControls?.();
  const provider = _chatProviderKey(_chatState.provider);
  _renderChatModelOptions(_chatState.modelsByProvider[provider] || _chatNormalizeModels([], provider), {
    ...options,
    suppressNotify: true,
    skipGlobalPersist: true,
    skipRoomPersist: true,
  });
  _chatRefreshApiKeyState().catch(() => {});
  loadProviderModels(provider).then(models => {
    if (_chatProviderKey(_chatState.provider) === provider) _renderChatModelOptions(models, options);
  }).catch(() => {});
}
(function _bindChatModelChange() {
  const el = document.getElementById('chat-model');
  if (!el) return;
  el.onchange = function() {
    if (typeof _closeChatGenerationSettingsMenu === 'function') _closeChatGenerationSettingsMenu();
    const provider = _chatProviderKey(_chatState.provider);
    const nextModel = this.value || _chatDefaultModel(provider);
    if (!_chatPersistPreferences({ 'chat-model': nextModel, ['chat-model:' + provider]: nextModel })) {
      this.value = _chatState.model;
      return;
    }
    _chatState.model = nextModel;
    _chatState.pendingModel = '';
    _chatSaveCurrentRoomModelSettings();
    if (typeof _chatRefreshReasoningControl === 'function') _chatRefreshReasoningControl();
  };
})();

// Cloudではモデル一覧を接続先から取り直せないため、押しても変わらない更新ボタンは出さない。
function _chatSyncModelRefreshButtons() {
  const cloud = !!window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
  const fixedCatalog = window.MeldexLlmKeys?.isDeviceOnlyProvider?.(_chatProviderKey(_chatState.provider));
  const hidden = cloud || fixedCatalog;
  // ボタンには表示方法が直接書かれているため、hidden属性だけでは隠れない。表示指定ごと切り替える。
  document.querySelectorAll('button[data-action="chatRefreshModels()"]').forEach(button => {
    button.hidden = !!hidden;
    if (hidden) button.style.setProperty('display', 'none', 'important');
    else button.style.setProperty('display', 'flex');
  });
}

function chatRefreshModels() {
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) {
    // Cloudは主要モデルの既定一覧を使う。最新一覧の取得はデスクトップ版だけ。
    if (typeof showStatus === 'function') showStatus('Cloudでは主要モデルの一覧を使います。最新の一覧はデスクトップ版で取得できます');
    return false;
  }
  const provider = _chatProviderKey(_chatState.provider);
  loadProviderModels(provider, { force: true }).then(models => {
    if (_chatProviderKey(_chatState.provider) === provider) _renderChatModelOptions(models);
    if (typeof showStatus === 'function') showStatus('モデル一覧を更新しました');
  }).catch(error => {
    if (typeof showStatus === 'function') showStatus('モデル一覧の更新に失敗: ' + (error?.message || error), true);
  });
}

(function _initChatProviderAndModels() {
  const run = () => {
    const storedProvider = _chatProviderKey(localStorage.getItem('chat-provider') || _chatState.provider);
    _chatState.provider = storedProvider;
    _chatState.model = localStorage.getItem('chat-model:' + storedProvider) || localStorage.getItem('chat-model') || _chatDefaultModel(storedProvider);
    _chatState.pendingModel = _chatState.model;
    const providerEl = document.getElementById('chat-provider');
    if (providerEl) {
      for (const provider of ['openrouter', 'groq', 'muse', 'qwen']) {
        if (!Array.from(providerEl.options).some(option => option.value === provider)) {
          providerEl.add(new Option(CHAT_PROVIDER_META[provider].label, provider));
        }
      }
      providerEl.value = storedProvider;
    }
    updateChatModels();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();

function _chatFallbackTitle(sessionId, targetPath) {
  const resolvedTargetPath = targetPath != null ? targetPath : _chatState.targetPath;
  const resolvedSessionId = sessionId != null ? sessionId : _chatState.sessionId;
  if (resolvedTargetPath) return resolvedTargetPath.split('/').pop();
  if (resolvedSessionId) return resolvedSessionId;
  return '新しいチャット';
}

function _chatListTitle(item) {
  const customTitle = String(item?.title || '').trim();
  if (customTitle) return customTitle;
  if (item?.targetPath) return item.targetPath.split('/').pop();
  return item?.name || '';
}

function _syncChatSessionTitleInput() {
  const input = document.getElementById('chat-session-title');
  if (!input) return;
  input.value = _chatState.sessionTitle || '';
  const fallbackTitle = _chatFallbackTitle('', _chatState.targetPath);
  input.placeholder = _chatState.targetPath
    ? `チャット名（自動: ${fallbackTitle}）`
    : 'チャット名（最初の依頼から自動）';
}

function _setChatSessionTitle(title) {
  _chatState.sessionTitle = String(title || '').trim();
  _syncChatSessionTitleInput();
}

function _chatAutomaticTitleFromText(text, attachments = []) {
  let title = String(text || '').replace(/\s+/g, ' ').trim();
  title = title.replace(/^(?:[#>*+\-]|\d+[.)])\s*/, '').trim();
  if (!title && Array.isArray(attachments)) {
    title = String(attachments.find(item => item?.name || item?.path)?.name
      || attachments.find(item => item?.path)?.path?.split(/[\\/]/).pop()
      || '').trim();
  }
  if (!title) {
    const target = typeof _chatEffectiveTargetPath === 'function' ? _chatEffectiveTargetPath() : (_chatState.targetPath || '');
    const leaf = String(target || '').split(/[\\/]/).filter(Boolean).pop() || '';
    title = leaf ? leaf + 'のチャット' : '新しいチャット';
  }
  return title.length > 48 ? title.slice(0, 47).trimEnd() + '…' : title;
}

function _chatEnsureAutomaticSessionTitle(text, attachments = []) {
  if (String(_chatState.sessionTitle || '').trim()) return _chatState.sessionTitle;
  const title = _chatAutomaticTitleFromText(text, attachments);
  _setChatSessionTitle(title);
  return title;
}

function _captureChatSessionTitleFromInput() {
  const input = document.getElementById('chat-session-title');
  if (!input) return _chatState.sessionTitle;
  _chatState.sessionTitle = input.value.trim();
  return _chatState.sessionTitle;
}

async function chatCommitSessionTitle(showSavedStatus = true) {
  const input = document.getElementById('chat-session-title');
  if (!input) return;
  const nextTitle = input.value.trim();
  const previousTitle = _chatState.sessionTitle || '';
  const changed = nextTitle !== previousTitle;
  const operationScope = typeof _chatSessionScopeSnapshot === 'function' ? _chatSessionScopeSnapshot() : null;
  _chatState.sessionTitle = nextTitle;
  if (!changed) return;
  renderChatHistory();
  if (_chatState.messages.length === 0) return;
  try {
    const saved = await chatAutoSave({ silent: false });
    if (!saved) throw new Error('チャット名を保存できませんでした');
    if (typeof historyPush === 'function') {
      const scope = _chatHistoryScope();
      if (typeof historySetScope === 'function') historySetScope(scope);
      historyPush('チャット: 名前変更',
        () => _chatApplySessionTitle(previousTitle, operationScope),
        () => _chatApplySessionTitle(nextTitle, operationScope), scope, nextTitle);
    }
    renderChatHistory();
    if (saved && showSavedStatus) showStatus('チャット名を保存しました');
  } catch (error) {
    _chatState.sessionTitle = previousTitle;
    _syncChatSessionTitleInput();
    renderChatHistory();
    if (typeof showStatus === 'function') showStatus('チャット名の保存に失敗: ' + (error?.message || error), true);
  }
}

async function _chatApplySessionTitle(title, scope) {
  if (scope && !_chatSessionScopeMatches(scope)) {
    if (typeof showStatus === 'function') showStatus('別チャットの履歴操作は適用できません', true);
    return false;
  }
  const before = _chatState.sessionTitle;
  _setChatSessionTitle(title);
  try {
    if (!await chatAutoSave({ silent: false })) throw new Error('チャット名を保存できませんでした');
    renderChatHistory();
    return true;
  } catch (error) {
    _setChatSessionTitle(before);
    throw error;
  }
}

(function _bindChatSessionTitleInput() {
  const el = document.getElementById('chat-session-title');
  if (!el) return;
  el.setAttribute('autocomplete', 'off');
  el.setAttribute('aria-autocomplete', 'none');
  el.setAttribute('data-lpignore', 'true');
  el.setAttribute('data-1p-ignore', 'true');
  el.setAttribute('data-form-type', 'other');
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      chatCommitSessionTitle();
    }
  });
  el.addEventListener('blur', () => { chatCommitSessionTitle(false); });
})();

// チャットモード切替
function switchChatMode(mode, options = {}) {
  const requestedMode = mode;
  const preferences = { 'chat-mode': mode === 'cli' ? 'history' : mode };
  if (mode === 'cli') preferences['chat-history-view'] = 'cli';
  if (!options.skipModePersist && !_chatPersistPreferences(preferences)) return false;
  if (_chatMode !== mode && typeof GBPaneBridge !== 'undefined') GBPaneBridge.rememberChatViewport?.();
  if (mode === 'cli') {
    mode = 'history';
  }
  _chatMode = mode;
  clearInterval(_teamPollTimer); // タイマー蓄積防止
  _teamPollTimer = null;
  if (typeof _chatSearchClose === 'function') _chatSearchClose(); // 検索バーを閉じる
  const llmPanel = _chatLiveElement('chat-llm-panel', { allowHidden: true });
  const teamPanel = _chatLiveElement('chat-team-panel', { allowHidden: true });
  const historyPanel = _chatLiveElement('chat-history-panel', { allowHidden: true });
  if (llmPanel) llmPanel.style.display = mode === 'llm' ? 'flex' : 'none';
  if (teamPanel) teamPanel.style.display = mode === 'team' ? 'flex' : 'none';
  if (historyPanel) historyPanel.style.display = mode === 'history' ? 'flex' : 'none';
  document.querySelectorAll('.chat-mode-tab').forEach(t => {
    const active = t.id === 'chat-tab-' + mode;
    t.classList.toggle('active', active);
    t.style.borderBottomColor = active ? 'var(--accent)' : 'transparent';
    t.style.color = active ? 'var(--accent)' : 'var(--fg2)';
    t.style.fontWeight = active ? 'bold' : 'normal';
  });
  if (typeof _syncChatWorkspaceTabs === 'function') _syncChatWorkspaceTabs();
  if (mode === 'team' || mode === 'llm') window.MeldexExternalResponderUi?.refresh();
  if (mode === 'team') {
    loadTeamRooms().then(() => {
      if (_chatMode !== 'team' || !_teamCurrentRoom) return;
      loadTeamMessages();
      _restartTeamPolling();
    }).catch(() => {});
  }
  if (mode === 'llm') {
    _syncChatSessionTitleInput();
    if (typeof _chatSyncStreamingControls === 'function') _chatSyncStreamingControls();
    if (typeof GBPaneBridge !== 'undefined') GBPaneBridge.restoreChatViewport?.();
    _chatRevealLatest('llm');
  }
  if (mode === 'history') {
    const historyView = requestedMode === 'cli'
      ? 'cli'
      : (localStorage.getItem('chat-history-view') || 'saved');
    if (typeof switchChatHistoryView === 'function') switchChatHistoryView(historyView);
    else renderChatHistory();
  }
}

// チームチャット
function _teamChatUploadDir() {
  const roomPath = String(_teamCurrentRoom || '').replace(/^\/+/, '');
  const rel = roomPath ? '_chat/' + roomPath : '_chat';
  const workspaceId = typeof _chatWorkspaceIdValue === 'function' ? _chatWorkspaceIdValue() : '';
  if (workspaceId && Array.isArray(_chatWorkspacesCache)) {
    const workspace = _chatWorkspacesCache.find(item => item?.id === workspaceId);
    if (workspace?.folder) return workspace.folder.replace(/[\\/]+$/, '') + '/' + rel;
  }
  const sourceFolder = _chatSourceFolderValue();
  return sourceFolder ? (sourceFolder.replace(/[\\/]+$/, '') + '/' + rel) : rel;
}

function _restartTeamPolling() {
  clearInterval(_teamPollTimer);
  _teamPollTimer = null;
  if (_teamCurrentRoom && _chatMode === 'team') _teamPollTimer = setInterval(pollTeamMessages, 3000);
}

function _canonicalDmRoomName(a, b) {
  return [String(a || '').trim(), String(b || '').trim()].filter(Boolean).sort((x, y) => x.localeCompare(y, 'ja')).join('__');
}

function _isRoomVisibleToUser(room, username) {
  if (!room) return false;
  if (room.type !== 'dm') return true;
  const parts = Array.isArray(room.members) && room.members.length
    ? room.members
    : String(room.name || '').split('__').filter(Boolean);
  return parts.length < 2 || parts.includes(username);
}

function _roomDisplayName(room) {
  if (!room) return '';
  if (room.type !== 'dm') return room.name;
  const me = getUsername();
  const parts = Array.isArray(room.members) && room.members.length
    ? room.members
    : String(room.name || '').split('__').filter(Boolean);
  return parts.find(name => name !== me) || room.name;
}

function _isBuiltInGeneralRoom(room) {
  if (!room) return false;
  const type = String(room.type || 'general');
  return type === 'general' && (String(room.path || '') === 'general' || String(room.name || '') === 'general');
}

function _teamRoomByPath(roomPath) {
  const path = String(roomPath || '');
  if (!path) return null;
  return (_teamRoomsCache || []).find(item => item && item.path === path) || null;
}

function _clearTeamRoomSelection() {
  _chatSaveCurrentRoomModelSettings();
  window.GBTeamChatDrafts?.switchRoom?.('');
  _teamCurrentRoom = '';
  window.MeldexExternalResponderUi?.renderRequestCards();
  _teamLastTimestamp = '';
  _teamSessionGen++;
  _teamPendingAttachments = [];
  _safeSetHTML('team-messages', '');
  if (typeof _renderTeamAttachments === 'function') _renderTeamAttachments();
  _renderTeamRoomTitle(null);
