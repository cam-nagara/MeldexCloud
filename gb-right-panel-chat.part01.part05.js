    refreshJobs.push(refreshOutliner());
  } else if (typeof loadOutliner === 'function') {
    refreshJobs.push(loadOutliner());
    if (typeof renderHomeFolderTree === 'function') refreshJobs.push(renderHomeFolderTree());
  }
  await Promise.allSettled(refreshJobs);
  if (typeof openFolder === 'function' && _folderPath) {
    await openFolder(_folderPath.split('/').pop() || _folderPath, _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}),
      skipShowView: true,
      skipSaveLastView: true,
      skipNavPush: true,
      skipHighlight: true,
      skipGlobalUi: true,
    });
  }
  const mutationPaths = Array.isArray(_chatPendingMutationPaths) ? _chatPendingMutationPaths.splice(0) : [];
  if (typeof window.reloadOpenFilesAfterExternalMutation === 'function') {
    await window.reloadOpenFilesAfterExternalMutation(mutationPaths);
  }
}

function _chatApplyAcknowledgedBoardTextPatch(result) {
  if (typeof bd === 'undefined' || !bd || bd.dirty || bd.editing
      || !Array.isArray(result.text_updates) || !result.revision || !result.previous_revision
      || typeof bdRefreshNodesPartial !== 'function' || typeof bdPushUndo !== 'function') return false;
  const normalize = path => String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalize(bd.path) !== normalize(result.path)) return false;
  if (bd.lastSavedEtag === result.revision && result.text_updates.every(update =>
    typeof update.after === 'string' && bd.nodes.some(node => node.id === update.id && node.text === update.after))) return true;
  if (bd.lastSavedEtag !== result.previous_revision) return false;
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const key = coordinator?.documentKeyForPath?.(bd.path);
  if (key && (coordinator.isSaving?.(key) || coordinator.getConflict?.(key))) return false;
  if (typeof GBLayout === 'undefined' || !GBLayout.getAllPanes) return false;
  const copies = GBLayout.getAllPanes(GBLayout.root).flatMap(pane => pane.tabs || [])
    .filter(tab => tab.type === 'board' && normalize(tab.path || tab.state?.boardPath) === normalize(bd.path));
  if (copies.length !== 1) return false;
  const changes = [];
  for (const update of result.text_updates) {
    const node = bd.nodes.find(item => item.id === update.id);
    if (!node || typeof update.before !== 'string' || typeof update.after !== 'string' || node.text !== update.before
        || node._topicCanonicalOnly || node._topicReadOnly
        || (node.topicRef && !['local-vault', 'source'].includes(node.topicRef.sourceId))) return false;
    changes.push({node, text:update.after});
  }
  if (changes.length) bdPushUndo('AIの変更');
  changes.forEach(({node,text}) => { node.text = text; });
  bd.lastSavedEtag = result.revision;
  bd.lastSavedTransportRevision = coordinator
    ? coordinator.normalizeTransportRevision(coordinator.currentTransportName(), result.revision) : result.revision;
  bd._topicSaveVersion = Number(bd._topicSaveVersion || 0) + 1;
  bdRefreshNodesPartial(changes.map(({node}) => node.id), 'acknowledged-ai-text', {detailPanel:true});
  if (typeof bdFlushBoardUpdates === 'function') bdFlushBoardUpdates();
  return true;
}

let _chatPendingMutationPaths = [];
function _handleChatToolWorkspaceEffect(name, result) {
  const toolName = String(name || '');
  const parsed = _parseChatToolResult(result);
  if (!CHAT_WORKSPACE_REFRESH_TOOLS.has(toolName) || !_chatToolResultSucceeded(parsed)) return;
  const mutationPaths = _chatToolMutationPaths(parsed);
  // Patching an existing board changes neither the source tree nor folder
  // membership. Refresh only its open views; a whole-workspace refresh delays
  // the acknowledged edit and needlessly reloads unrelated folder panels.
  if (toolName === 'board_mutate' && parsed.operation === 'board.patch'
      && typeof window.reloadOpenFilesAfterExternalMutation === 'function') {
    if (_chatApplyAcknowledgedBoardTextPatch(parsed)) return;
    return window.reloadOpenFilesAfterExternalMutation(mutationPaths).catch(error => {
      if (typeof showStatus === 'function') showStatus('AIの変更を画面に反映できませんでした: ' + (error?.message || error), true);
    });
  }
  _chatPendingMutationPaths.push(...mutationPaths);
  if (/rename/.test(toolName) && typeof renameAppPathReferences === 'function') {
    const changes = Array.isArray(parsed.changes) ? parsed.changes : [];
    for (const row of changes) {
      const oldPath = row?.old_path || row?.source;
      const newPath = row?.new_path || row?.destination;
      if (oldPath && newPath) renameAppPathReferences(oldPath, newPath, { label: String(newPath).split('/').pop() });
    }
    if (!changes.length && parsed.old_path && parsed.new_path) {
      renameAppPathReferences(parsed.old_path, parsed.new_path, { label: String(parsed.new_path).split('/').pop() });
    }
  }
  clearTimeout(_chatToolRefreshTimer);
  _chatToolRefreshTimer = setTimeout(() => {
    _chatToolRefreshTimer = null;
    _refreshWorkspaceAfterChatToolEffect().catch(() => {});
  }, 80);
}

function chatStopStreaming() {
  const controller = _chatState.abortController;
  if (!controller) return;
  _chatState.stopSerial = Number(_chatState.stopSerial || 0) + 1;
  // 停止はこのチャットだけに効かせる（別チャットの待機カードの連続送信は止めない）。
  const stoppedExecution = typeof _chatVisibleExecution === 'function' ? _chatVisibleExecution() : null;
  if (typeof _chatMarkStopRequested === 'function') {
    _chatMarkStopRequested(stoppedExecution ? _chatQueueControlKey(stoppedExecution) : _chatVisibleQueueControlKey());
  }
  try { controller.abort(); } catch {}
  const sendBtn = document.getElementById('chat-send-btn');
  if (sendBtn) {
    sendBtn.textContent = '停止中...';
    sendBtn.title = '停止処理中';
    sendBtn.disabled = true;
  }
  if (typeof showStatus === 'function') showStatus('チャット応答を停止しています...');
  setTimeout(() => {
    if (_chatState.streaming && _chatState.abortController === controller && typeof _chatSyncStreamingControls === 'function') {
      _chatSyncStreamingControls();
    }
  }, 1500);
}

const CHAT_QUEUE_STORAGE_KEY = 'meldex-chat-waiting-drafts:v1';
const CHAT_QUEUE_MODE_KEY = 'chat-waiting-send-mode';
const CHAT_QUEUE_MODES = new Set(['one-by-one', 'combined', 'consecutive']);
let _chatDeletedDraftUndo = null;
let _chatEditingQueuedDraft = null;

function _chatQueueSendMode() {
  const value = String(localStorage.getItem(CHAT_QUEUE_MODE_KEY) || 'one-by-one');
  return CHAT_QUEUE_MODES.has(value) ? value : 'one-by-one';
}

function _chatSetQueueSendMode(value) {
  const next = CHAT_QUEUE_MODES.has(String(value || '')) ? String(value) : 'one-by-one';
  try {
    localStorage.setItem(CHAT_QUEUE_MODE_KEY, next);
  } catch {
    if (typeof showStatus === 'function') showStatus('待機カードの送信方法をこの端末に保存できません。前の設定のままです。', true);
    return _chatQueueSendMode();
  }
  return next;
}

function _chatSerializableQueueScope(scope) {
  const value = scope || {};
  return {
    sessionId: String(value.sessionId || ''),
    targetPath: String(value.targetPath || ''),
    targets: Array.isArray(value.targets) ? value.targets.map(item => ({ path: String(item.path || ''), kind: String(item.kind || '') })) : [],
    workspaceId: String(value.workspaceId || ''),
    sourceFolder: String(value.sourceFolder || ''),
    mode: String(value.mode || ''),
  };
}

function _chatQueueScopeKey(scope) {
  const value = _chatSerializableQueueScope(scope);
  return [value.mode, value.workspaceId, value.sourceFolder, value.sessionId, value.targetPath, JSON.stringify(value.targets)].join('\u001f');
}

function _chatDraftScope(message) {
  return message?.draftScope || _chatState.queuedScope || null;
}

function _chatPersistQueuedMessages() {
  try {
    const saved = _chatQueuedMessages().map(message => {
      const copy = {
        ...message,
        draftScope: _chatSerializableQueueScope(_chatDraftScope(message)),
        // File / Promise / blob URL は再起動後に復元できず、巨大な data URL は
        // localStorage の上限を超えて待機キュー全体の保存を失敗させる。
        // 送信に必要なアップロード済みパスと表示情報だけを永続化する。
        attachments: (message.attachments || []).map(item => ({
          id: String(item?.id || ''),
          name: String(item?.name || ''),
          path: String(item?.path || ''),
          mime: String(item?.mime || item?.mimeType || ''),
          uploaded: item?.uploaded !== false,
          uploading: false,
          uploadError: '',
        })),
      };
      delete copy._messages;
      return copy;
    });
    if (saved.length) localStorage.setItem(CHAT_QUEUE_STORAGE_KEY, JSON.stringify(saved));
    else localStorage.removeItem(CHAT_QUEUE_STORAGE_KEY);
    return true;
  } catch {
    // 黙って失敗すると、画面を閉じた時に待機カードが前の状態へ戻る理由が分からない。
    if (typeof showStatus === 'function') showStatus('待機カードをこの端末に保存できません。画面を閉じる前に送信するか、本文を控えてください。', true);
    return false;
  }
}

function _chatRestoreQueuedMessages() {
  if (_chatState.queueRestored) return;
  _chatState.queueRestored = true;
  try {
    const saved = JSON.parse(localStorage.getItem(CHAT_QUEUE_STORAGE_KEY) || '[]');
    if (Array.isArray(saved)) _chatState.queuedMessages = saved.filter(item => item && item.role === 'user');
  } catch {
    localStorage.removeItem(CHAT_QUEUE_STORAGE_KEY);
  }
}

function _chatQueuedMessages() {
  _chatRestoreQueuedMessages();
  if (!Array.isArray(_chatState.queuedMessages)) _chatState.queuedMessages = [];
  return _chatState.queuedMessages;
}

function _chatCurrentQueueScope() {
  return {
    messages: _chatState.messages,
    sessionId: String(_chatState.sessionId || ''),
    targetPath: String(_chatState.streamingTargetPath || (typeof _chatEffectiveTargetPath === 'function' ? _chatEffectiveTargetPath() : (_chatState.targetPath || '')) || ''),
    targets: _chatState.activeExecution?.targets || (typeof _chatEffectiveTargets === 'function' ? _chatEffectiveTargets() : []),
    workspaceId: typeof _chatWorkspaceIdValue === 'function' ? String(_chatWorkspaceIdValue() || '') : String(_chatState.workspaceId || ''),
    sourceFolder: typeof _chatSourceFolderValue === 'function' ? String(_chatSourceFolderValue() || '') : String(_chatState.sourceFolder || ''),
    mode: typeof _chatMode === 'undefined' ? '' : String(_chatMode || ''),
  };
}

function _chatQueueScopesMatch(scope, current) {
  if (!scope || !current) return false;
  if (String(scope.mode || '') !== String(current.mode || '')) return false;
  if (String(scope.workspaceId || '') !== String(current.workspaceId || '')) return false;
  if (String(scope.sourceFolder || '') !== String(current.sourceFolder || '')) return false;
  if (String(scope.targetPath || '') !== String(current.targetPath || '')) return false;
  if (scope.targets?.length && current.targets?.length && JSON.stringify(scope.targets) !== JSON.stringify(current.targets)) return false;
  const scopeSession = String(scope.sessionId || '');
  const currentSession = String(current.sessionId || '');
  if (scopeSession || currentSession) return scopeSession === currentSession;
  const stableScope = String(scope.workspaceId || scope.sourceFolder || scope.targetPath || scope.mode || '');
  const stableCurrent = String(current.workspaceId || current.sourceFolder || current.targetPath || current.mode || '');
  if (stableScope || stableCurrent) return _chatQueueScopeKey(scope) === _chatQueueScopeKey(current);
  return !scope.messages || !current.messages || scope.messages === current.messages;
}

function _chatQueueScopeMatchesCurrent() {
  const queue = _chatQueuedMessages();
  if (!queue.length) return true;
  const current = _chatCurrentQueueScope();
  return queue.some(message => _chatQueueScopesMatch(_chatDraftScope(message), current));
}

function _chatQueuedMessagesForScope(scope) {
  return _chatQueuedMessages().filter(message => _chatQueueScopesMatch(_chatDraftScope(message), scope));
}

function _chatClearQueuedMessages() {
  const queue = _chatQueuedMessages();
  queue.splice(0, queue.length);
  _chatEditingQueuedDraft = null;
  _chatState.queuedScope = null;
  _chatPersistQueuedMessages();
}

function _chatCreateWaitingDraft(text, attachments, scope) {
  const message = {
    role: 'user',
    origin: 'user',
    content: _chatNormalizeUserContent(text, attachments),
    attachments: (attachments || []).map(item => ({ ...item })),
    timestamp: typeof _chatLocalTimestamp === 'function' ? _chatLocalTimestamp() : new Date().toISOString(),
    draftVersion: 1,
    draftScope: _chatSerializableQueueScope(scope),
    provider: String(_chatState.provider || ''),
    model: String(_chatState.model || ''),
    generation: typeof chatGenerationSettings === 'function' ? { ...chatGenerationSettings() } : {},
    _messages: scope?.messages || _chatState.messages,
  };
  _ensureChatMessageId(message);
  return message;
}

function _chatInsertWaitingDraft(message, index) {
  if (!message) return false;
  const queue = _chatQueuedMessages();
  const insertion = Number.isInteger(index) ? Math.max(0, Math.min(index, queue.length)) : queue.length;
  queue.splice(insertion, 0, message);
  _chatState.queuedScope = message.draftScope || _chatState.queuedScope || _chatCurrentQueueScope();
  const saved = _chatPersistQueuedMessages();
  if (typeof _chatRenderStoredMessages === 'function') _chatRenderStoredMessages();
  return saved;
}

function _chatEditedDraftInsertion(scope) {
  const edit = _chatEditingQueuedDraft;
  if (!edit) return null;
  if (!_chatQueueScopesMatch(_chatDraftScope(edit.message), scope)) return null;
  _chatEditingQueuedDraft = null;
  return edit;
}

function _chatHasEditedQueuedDraft() {
  return !!_chatEditingQueuedDraft;
}

function _chatBuildQueuedDraft(text, attachments, scope) {
  const edit = _chatEditedDraftInsertion(scope);
  const message = _chatCreateWaitingDraft(text, attachments, scope);
  if (edit?.message) {
    message.msg_id = edit.message.msg_id || message.msg_id;
    message.timestamp = edit.message.timestamp || message.timestamp;
    message.provider = edit.message.provider || message.provider;
    message.model = edit.message.model || message.model;
    message.generation = { ...(edit.message.generation || message.generation || {}) };
    message.draftScope = _chatSerializableQueueScope(_chatDraftScope(edit.message) || scope);
  }
  return { message, index: edit?.index };
}

function _chatEnqueueText(text, options = {}) {
  const value = String(text || '').trim();
  const attachments = Array.isArray(options.attachments) ? options.attachments.map(item => ({ ...item })) : [];
  if (!value && !attachments.length) return false;
  if (attachments.some(item => item?.uploading || item?.uploadError || !String(item?.path || '').trim())) return false;
  const scope = options.scope || _chatCurrentQueueScope();
  const message = _chatCreateWaitingDraft(value, attachments, scope);
  _chatInsertWaitingDraft(message, Number.isInteger(options.index) ? options.index : undefined);
  if (typeof showStatus === 'function') showStatus('待機カードへ追加しました');
  if (options.sendWhenIdle !== false && !_chatScopeIsStreaming(scope.messages)) {
    setTimeout(() => {
      if (typeof _chatSendQueuedMessagesAfterStream === 'function') {
        _chatSendQueuedMessagesAfterStream().catch(() => {});
      }
    }, 0);
  }
  return message;
}

function _chatRestoreWaitingDraftToComposer(message) {
  if (!message) return false;
  const input = document.getElementById('chat-input');
  if (!input) return false;
  const existingText = String(input.value || '').trim();
  const existingAttachments = Array.isArray(_chatState.pendingAttachments) ? _chatState.pendingAttachments.slice() : [];
  if (existingAttachments.some(item => item?.uploading || item?.uploadError || !String(item?.path || '').trim())) {
    if (typeof showStatus === 'function') showStatus('添付ファイルのアップロード完了後に待機カードを編集してください', true);
    return false;
  }
  if (existingText || existingAttachments.length) {
    _chatQueuedMessages().push(_chatCreateWaitingDraft(existingText, existingAttachments, _chatCurrentQueueScope()));
  }
  input.value = typeof _chatContentToText === 'function' ? _chatContentToText(message.content) : String(message.content || '');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  _chatState.pendingAttachments = (message.attachments || []).map(item => ({ ...item }));
  if (typeof _renderChatAttachments === 'function') _renderChatAttachments();
  if (message.provider) {
    _chatState.provider = message.provider;
    const providerSelect = document.getElementById('chat-provider');
    if (providerSelect) providerSelect.value = message.provider;
  }
  if (message.model) {
    _chatState.model = message.model;
    const modelSelect = document.getElementById('chat-model');
    if (modelSelect) modelSelect.value = message.model;
  }
  const generation = message.generation || {};
  if (typeof _chatStoreNativeGenerationSettings === 'function') _chatStoreNativeGenerationSettings(generation);
  const generationKeys = {
    reasoning_level: 'chat-reasoning-level',
    temperature: 'chat-temperature',
    max_tokens: 'chat-max-tokens',
    top_p: 'chat-top-p',
  };
  Object.entries(generationKeys).forEach(([field, key]) => {
    const value = generation[field];
    if (value == null || value === '') localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  });
  _chatPersistQueuedMessages();
  if (typeof _chatRenderStoredMessages === 'function') _chatRenderStoredMessages();
  window.GBChatFormatting?.syncInput?.();
  window.GBChatFormatting?.focusInput?.();
  return true;
}

function _chatShowDraftUndo(message, index) {
  if (_chatDeletedDraftUndo?.timer) clearTimeout(_chatDeletedDraftUndo.timer);
  const undo = { message, index, timer: null };
  _chatDeletedDraftUndo = undo;
  const host = typeof _chatLiveMessagesContainer === 'function' ? _chatLiveMessagesContainer() : document.getElementById('chat-messages');
  const toast = document.createElement('div');
  toast.className = 'chat-waiting-undo-toast';
  toast.setAttribute('role', 'status');
  toast.innerHTML = '<span>待機カードを削除しました</span><button type="button">元に戻す</button>';
  toast.querySelector('button')?.addEventListener('click', () => {
    if (_chatDeletedDraftUndo !== undo) return;
    _chatQueuedMessages().splice(Math.min(index, _chatQueuedMessages().length), 0, message);
    _chatDeletedDraftUndo = null;
    clearTimeout(undo.timer);
    toast.remove();
    _chatPersistQueuedMessages();
    _chatRenderStoredMessages();
  });
  host?.appendChild(toast);
  undo.timer = setTimeout(() => {
    if (_chatDeletedDraftUndo === undo) _chatDeletedDraftUndo = null;
    toast.remove();
  }, 6000);
}

function _chatEditQueuedMessage(msgId) {
  const queue = _chatQueuedMessages();
  const index = queue.findIndex(item => String(item?.msg_id || '') === String(msgId || ''));
  if (index < 0) return false;
  const [message] = queue.splice(index, 1);
  if (!_chatRestoreWaitingDraftToComposer(message)) {
    queue.splice(index, 0, message);
    _chatPersistQueuedMessages();
    if (typeof _chatRenderStoredMessages === 'function') _chatRenderStoredMessages();
    return false;
  }
  _chatEditingQueuedDraft = { message, index };
  return true;
}

function _chatInterruptWithQueuedMessage(msgId) {
  const message = _chatQueuedMessages().find(item => String(item?.msg_id || '') === String(msgId || ''));
  const execution = typeof _chatVisibleExecution === 'function' ? _chatVisibleExecution() : null;
  const controller = execution?.controller || _chatState.abortController;
  if (!message) return false;
  if (!controller) {
    if (typeof _chatSendQueuedMessagesAfterStream !== 'function') return false;
    _chatSendQueuedMessagesAfterStream({ queuedMessageId: String(message.msg_id || '') }).catch(() => {});
    if (typeof showStatus === 'function') showStatus('待機カードを送信します');
    return true;
  }
  _chatState.interruptDraftId = String(message.msg_id || '');
  if (execution) {
    execution.interruptRequested = true;
    execution.interruptDraftId = String(message.msg_id || '');
  }
  try { controller.abort(); } catch {}
  if (typeof showStatus === 'function') showStatus('現在の応答を中断して待機カードを送信します');
  return true;
}

window._chatEditQueuedMessage = _chatEditQueuedMessage;
window._chatInterruptWithQueuedMessage = _chatInterruptWithQueuedMessage;
window.MeldexChatWaitingDrafts = {
  mode: _chatQueueSendMode,
  setMode: _chatSetQueueSendMode,
  scopeKey: _chatQueueScopeKey,
  persist: _chatPersistQueuedMessages,
  enqueue: _chatEnqueueText,
  edit: _chatEditQueuedMessage,
  interrupt: _chatInterruptWithQueuedMessage,
};

function _chatInstallQueueModeControl() {
  const controls = document.querySelector('#chat-composer .chat-composer-controls');
  if (!controls || document.getElementById('chat-waiting-send-mode')) return;
  const select = document.createElement('select');
  select.id = 'chat-waiting-send-mode';
  select.title = '待機カードの送信方法';
  select.setAttribute('aria-label', '待機カードの送信方法');
  select.innerHTML = '<option value="one-by-one">1件ずつ</option><option value="combined">まとめて</option><option value="consecutive">連続送信</option>';
  select.value = _chatQueueSendMode();
  select.style.cssText = 'min-width:92px;max-width:118px;padding:3px 5px;background:var(--bg3);color:var(--fg2);border:1px solid var(--border);border-radius:4px;font-size:11px;';
  // 保存できなかった時は、保存されている設定の表示へ戻す。
  select.addEventListener('change', () => { const saved = _chatSetQueueSendMode(select.value); if (select.value !== saved) select.value = saved; });
  controls.appendChild(select);
}

function _chatEnhanceSelectAsListbox(select) {
  if (!select) return;
  let host = select.nextElementSibling;
  if (!host?.classList?.contains('meldex-chat-listbox')) {
    host = document.createElement('div');
    host.className = 'meldex-chat-listbox';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'meldex-chat-listbox-trigger';
    button.setAttribute('aria-haspopup', 'listbox');
    const popup = document.createElement('div');
    popup.className = 'meldex-chat-listbox-popup';
    popup.setAttribute('role', 'listbox');
    popup.hidden = true;
    button.addEventListener('click', () => {
      popup.hidden = !popup.hidden;
      button.setAttribute('aria-expanded', popup.hidden ? 'false' : 'true');
    });
    host.append(button, popup);
    select.insertAdjacentElement('afterend', host);
    select.style.display = 'none';
  }
  const trigger = host.querySelector('.meldex-chat-listbox-trigger');
  const popup = host.querySelector('.meldex-chat-listbox-popup');
  if (select.id) trigger.dataset.e2eId = select.dataset.e2eId || `${select.id}-trigger`;
  const selected = select.options[select.selectedIndex] || select.options[0];
  trigger.textContent = selected?.textContent || '選択';
  trigger.setAttribute('aria-expanded', popup.hidden ? 'false' : 'true');
  popup.innerHTML = '';
  Array.from(select.options).forEach(option => {
    const row = document.createElement('button');
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', option.value === select.value ? 'true' : 'false');
    row.disabled = option.disabled;
    row.textContent = option.textContent;
    row.addEventListener('click', () => {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      popup.hidden = true;
      trigger.textContent = option.textContent;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.focus();
    });
    popup.appendChild(row);
  });
}

function _chatDecorateHistoryList(list = document.getElementById('chat-history-list')) {
  if (!list) return;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'AIチャット履歴');
  const rows = [...list.querySelectorAll('[data-chat-session-id]')];
  const entry = rows.find(row => row === document.activeElement)
    || rows.find(row => row.dataset.chatSessionId === _chatState.sessionId) || rows[0];
  rows.forEach(row => {
    row.setAttribute('role', 'option');
    row.tabIndex = row === entry ? 0 : -1;
    row.setAttribute('aria-selected', String(row.dataset.chatSessionId === _chatState.sessionId));
    row.onfocus = () => rows.forEach(item => { item.tabIndex = item === row ? 0 : -1; });
    row.onkeydown = event => {
      if (event.target !== row) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const index = rows.indexOf(row);
      const next = event.key === 'ArrowDown' ? Math.min(rows.length - 1, index + 1)
        : event.key === 'ArrowUp' ? Math.max(0, index - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : -1;
      if (next < 0 && event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      if (next >= 0) {
        rows[next].focus();
        rows[next].scrollIntoView({ block: 'nearest' });
      } else row.click();
    };
    if (typeof _chatUpdateSessionStateRow === 'function') _chatUpdateSessionStateRow(row);
  });
}

_chatRestoreQueuedMessages();
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _chatInstallQueueModeControl, { once: true });
else _chatInstallQueueModeControl();
window.MeldexChatListbox = { enhance: _chatEnhanceSelectAsListbox, decorateHistory: _chatDecorateHistoryList };

function _chatNormalizeUserContent(text, attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length === 0) return String(text || '');
  return [
    { type: 'text', text: String(text || '') },
    ...list.map(att => {
      const mime = String(att?.mime || '').toLowerCase();
      const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(att?.name || att?.path || '');
      return { type: isPdf ? 'document' : 'image', name: att?.name, path: att?.path, mimeType: isPdf ? 'application/pdf' : att?.mime };
    }),
  ];
}

function _chatQueuedMessagesText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list.map(message => {
