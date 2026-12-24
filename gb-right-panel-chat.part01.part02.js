  _syncTeamRoomSelect(_teamRoomsCache);
  _restartTeamPolling();
}

let _teamMessagesLoadSerial = 0;
let _teamPollInFlight = false;
let _teamSending = false;
let _teamRenderedMessageKeys = new Set();

function _teamMessageKey(message) {
  const id = String(message?.id || message?.message_id || message?.msg_id || '').trim();
  if (id) return 'id:' + id;
  return [
    String(message?.timestamp || ''),
    String(message?.from || ''),
    String(message?.text || ''),
    String(message?.path || ''),
  ].join('\u001f');
}

function _teamMarkMessageRendered(message) {
  const key = _teamMessageKey(message);
  if (!key) return true;
  if (_teamRenderedMessageKeys.has(key)) return false;
  _teamRenderedMessageKeys.add(key);
  return true;
}

function _teamMarkdownImageAlt(name) {
  return String(name || 'image').replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
}

function _teamIsVisibleElement(el) {
  if (!el || !(el instanceof Element)) return false;
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
}

function _teamChatRoot() {
  const roots = [...document.querySelectorAll('[id="rp-chat"]')]
    .filter(root => !root.closest('[data-gb-snapshot="true"]'));
  return roots.find(_teamIsVisibleElement) || roots[0] || document.getElementById('rp-chat');
}

function _teamElementById(id) {
  const root = _teamChatRoot();
  const scoped = root?.querySelector?.(`[id="${id}"]`);
  return scoped || document.getElementById(id);
}

function _teamSendButton() {
  return _teamElementById('team-send-btn')
    || document.querySelector('[data-action="teamSend()"], [onclick="teamSend()"]');
}

function _syncTeamRoomSelect(rooms) {
  const select = _teamElementById('team-room-select');
  if (!select) return;
  const current = _teamCurrentRoom;
  const visibleRooms = (rooms || []).filter(room => !_isBuiltInGeneralRoom(room));
  select.innerHTML = '<option value="">ルームを選択</option>' + visibleRooms.map(room => {
    const baseLabel = room.type === 'dm' ? 'DM: ' + _roomDisplayName(room) : _roomDisplayName(room);
    const roomPath = String(room.path || '');
    const modifiedMs = Date.parse(room.last?.timestamp || room.modified || '') || 0;
    const readMs = Number(localStorage.getItem('meldex-team-room-read:' + encodeURIComponent(roomPath)) || 0);
    const working = !!roomPath && typeof _chatExecutionList === 'function' && _chatExecutionList().some(execution => String(execution.targetPath || '') === roomPath);
    const unread = modifiedMs > readMs && roomPath !== current;
    const label = `${baseLabel}${unread ? '  • 未読' : ''}${working ? '  ● 作業中' : ''}`;
    return `<option value="${esc(room.path)}" ${room.path===current?'selected':''}>${esc(label)}</option>`;
  }).join('');
  window.MeldexChatListbox?.enhance?.(select);
}

async function loadTeamRooms() {
  const list = document.getElementById('team-room-list');
  if (!_chatSourceFolderValue() && !_chatWorkspaceIdValue()) {
    _teamRoomsCache = [];
    _clearTeamRoomSelection();
    if (typeof _restartTeamPolling === 'function') _restartTeamPolling();
    _syncTeamRoomSelect([]);
    _renderTeamRoomTitle(null);
    if (list) {
      list.style.display = 'none';
      list.innerHTML = '';
    }
    return;
  }
  try {
    let rooms = await apiFetch(_chatApiPath('/collab/rooms'));
    const me = getUsername();
    rooms = rooms.filter(room => !_isBuiltInGeneralRoom(room) && _isRoomVisibleToUser(room, me));
    _teamRoomsCache = rooms;
    if (_teamCurrentRoom && !_teamRoomByPath(_teamCurrentRoom)) {
      _clearTeamRoomSelection();
    } else if (window.GBTeamChatDrafts?.reconcile?.(_teamCurrentRoom)) {
      _teamSessionGen++;
    }
    _syncTeamRoomSelect(rooms);
    _renderTeamRoomTitle(_teamRoomByPath(_teamCurrentRoom));
    if (!list) return;
    list.style.display = 'none';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'ワークスペースのルーム');
    list.innerHTML = rooms.map(r => {
      const active = r.path === _teamCurrentRoom;
      const lastBody = String(r.last?.text ?? '');
      const lastFrom = String(r.last?.from ?? '');
      const lastText = r.last ? esc((lastFrom ? lastFrom + ': ' : '') + lastBody.substring(0, 30)) : '';
      // Phase 8: 非公開ルーム(グループルーム)は鍵アイコンで通常ルームと区別する。
      const typeIcon = { general: lucide('messagesSquare',12), dm: lucide('user',12), group: lucide('lock',12), file: lucide('paperclip',12) }[r.type] || lucide('messagesSquare',12);
      const displayName = _roomDisplayName(r);
      return `<div role="option" aria-selected="${active ? 'true' : 'false'}" data-room-path="${esc(r.path)}" data-room-name="${esc(r.name)}" data-room-type="${esc(r.type || 'general')}" data-room-display="${esc(displayName)}" data-action="selectTeamRoom" data-args="${esc(JSON.stringify([r.path]))}" style="padding:6px 10px;cursor:pointer;border-bottom:1px solid var(--border);${active?'background:var(--bg4);':''}" title="${lastText}">` +
        `<div>${typeIcon} <span class="team-room-name">${esc(displayName)}</span></div>` +
        (lastText ? `<div style="font-size:10px;color:var(--fg2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${lastText}</div>` : '') +
        `</div>`;
    }).join('');
    // 右クリック/ダブルクリックでリネーム/削除
    list.querySelectorAll('[data-room-path]').forEach(row => {
      const room = { path: row.dataset.roomPath, name: row.dataset.roomName, type: row.dataset.roomType, displayName: row.dataset.roomDisplay };
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); showTeamRoomContextMenu(e, room); });
      if (typeof addLongPressHandler === 'function') {
        addLongPressHandler(row, (e) => showTeamRoomContextMenu(e, room));
      }
      row.addEventListener('dblclick', (e) => { if (room.type === 'dm') return; e.stopPropagation(); _doRenameTeamRoom(room); });
    });
  } catch(e) {
    if (list) {
      list.style.display = 'none';
      list.innerHTML = '';
    }
  }
}

function _teamRoomDeleteLabel(room) {
  return room?.type === 'dm' ? 'DMを閉じる' : 'ルームを削除';
}

function _renderTeamRoomTitle(room) {
  const title = document.getElementById('team-room-title');
  if (!title) return;
  title.innerHTML = '';
  title.style.display = 'flex';
  title.style.alignItems = 'center';
  title.style.gap = '6px';
  const nameEl = document.createElement('span');
  nameEl.dataset.e2eId = 'team-room-title-name';
  nameEl.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  if (!room) {
    nameEl.textContent = 'ルームを選択';
    nameEl.style.color = 'var(--fg2)';
    title.appendChild(nameEl);
    return;
  }

  nameEl.textContent = _roomDisplayName(room) || room.name || room.path || '';
  if (room.type !== 'dm') {
    nameEl.tabIndex = 0;
    nameEl.title = 'クリックしてルーム名を編集';
    nameEl.style.cursor = 'text';
    nameEl.addEventListener('click', () => _beginTeamRoomTitleEdit(room));
    nameEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault();
        _beginTeamRoomTitleEdit(room);
      }
    });
  }
  title.appendChild(nameEl);

  if (room.type === 'group') {
    const membersBtn = document.createElement('button');
    membersBtn.type = 'button';
    membersBtn.dataset.e2eId = 'team-room-members-button';
    membersBtn.title = '参加者を管理';
    membersBtn.setAttribute('aria-label', '参加者を管理');
    membersBtn.innerHTML = lucide('users', 13);
    membersBtn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;background:transparent;color:var(--fg2);border:1px solid transparent;border-radius:4px;cursor:pointer;padding:0;';
    membersBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      showGroupRoomMembersModal(room);
    });
    title.appendChild(membersBtn);
  }

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.dataset.e2eId = 'team-room-delete-button';
  deleteBtn.title = _teamRoomDeleteLabel(room);
  deleteBtn.setAttribute('aria-label', _teamRoomDeleteLabel(room));
  deleteBtn.innerHTML = lucide('trash2', 13);
  deleteBtn.style.cssText = 'margin-left:auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;background:transparent;color:var(--fg2);border:1px solid transparent;border-radius:4px;cursor:pointer;padding:0;';
  deleteBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    _deleteTeamRoom(room);
  });
  title.appendChild(deleteBtn);
}

function _beginTeamRoomTitleEdit(room) {
  if (!room || room.type === 'dm') return;
  const title = document.getElementById('team-room-title');
  if (!title) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'team-room-title-input';
  input.className = 'team-room-title-input';
  input.dataset.e2eId = 'team-room-title-input';
  input.setAttribute('aria-label', 'ルーム名');
  input.title = 'ルーム名';
  input.value = room.name || _roomDisplayName(room) || '';
  input.style.cssText = 'flex:1;min-width:0;font:inherit;font-weight:bold;background:var(--bg);color:var(--fg);border:1px solid var(--chat-border);border-radius:3px;padding:2px 6px;';
  title.innerHTML = '';
  title.appendChild(input);
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'team-room-title-cancel-btn';
  cancelBtn.dataset.e2eId = 'team-room-title-cancel-button';
  cancelBtn.title = '編集をキャンセル';
  cancelBtn.setAttribute('aria-label', '編集をキャンセル');
  cancelBtn.innerHTML = lucide('x', 13);
  cancelBtn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;background:transparent;color:var(--fg2);border:1px solid transparent;border-radius:4px;cursor:pointer;padding:0;';
  title.appendChild(cancelBtn);
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const nextName = input.value.trim();
    if (commit && nextName && nextName !== room.name) {
      const selection = [input.selectionStart, input.selectionEnd, input.selectionDirection];
      input.disabled = true;
      cancelBtn.disabled = true;
      const renamed = await _renameTeamRoom(room, nextName, { preserveEditor: true });
      if (!renamed && input.isConnected && _teamCurrentRoom === room.path) {
        done = false;
        input.disabled = false;
        cancelBtn.disabled = false;
        input.focus({ preventScroll: true });
        input.setSelectionRange(...selection);
      }
      return;
    }
    _renderTeamRoomTitle(_teamRoomByPath(_teamCurrentRoom) || room);
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
  cancelBtn.addEventListener('mousedown', (event) => event.preventDefault());
  cancelBtn.addEventListener('click', () => finish(false));
  input.focus();
  input.select();
}

async function _deleteTeamRoom(room) {
  if (!room?.path) return;
  if (!_chatRequireSourceFolder()) return;
  const ok = await cfConfirm(`ルーム「${_roomDisplayName(room) || room.name || room.path}」を本当に削除しますか？\n\n全メッセージが失われます。`);
  if (!ok) return;
  try {
    await apiFetch(_chatApiPath('/collab/rooms?path=' + encodeURIComponent(room.path)), { method: 'DELETE' });
    if (_teamCurrentRoom === room.path) _clearTeamRoomSelection();
    await loadTeamRooms();
    showStatus(room.type === 'dm' ? 'DMを閉じました' : 'ルームを削除しました');
  } catch (e) { showStatus('削除に失敗', true); }
}

async function _renameTeamRoom(room, newName, options = {}) {
  if (!room?.path || room.type === 'dm') return;
  if (!_chatRequireSourceFolder()) {
    _renderTeamRoomTitle(_teamRoomByPath(_teamCurrentRoom) || room);
    return;
  }
  const name = String(newName || '').trim();
  if (!name || name === room.name) {
    _renderTeamRoomTitle(_teamRoomByPath(_teamCurrentRoom) || room);
    return;
  }
  try {
    const res = await apiPost(_chatApiPath('/collab/rooms/rename'), _chatPostPayload({ path: room.path, new_name: name }));
    if (_teamCurrentRoom === room.path && res?.path) {
      window.GBTeamChatDrafts?.followRename?.(room.path, res.path);
      _teamCurrentRoom = res.path;
    }
    await loadTeamRooms();
    _renderTeamRoomTitle(_teamRoomByPath(_teamCurrentRoom) || { ...room, name, path: res?.path || room.path });
    showStatus('ルームをリネームしました');
    return true;
  } catch (e) {
    if (!options.preserveEditor) _renderTeamRoomTitle(_teamRoomByPath(_teamCurrentRoom) || room);
    showStatus('リネームに失敗', true);
    return false;
  }
}

function _chatContextMenuCanRestoreFocus(el) {
  if (!(el instanceof HTMLElement)) return false;
  if (el.tabIndex >= 0) return true;
  return /^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/i.test(el.tagName);
}

function _chatContextMenuTrigger(e) {
  const trigger = e?.currentTarget || e?.target || document.activeElement;
  return _chatContextMenuCanRestoreFocus(trigger) ? trigger : null;
}

function _chatAppendContextMenuItem(menu, { icon, label, danger, action }) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'gb-context-menu-item' + (danger ? ' danger' : '');
  item.setAttribute('role', 'menuitem');
  item.innerHTML = lucide(icon, 14) + ' ' + esc(label);
  item.addEventListener('click', async () => {
    const close = menu.__chatContextMenuClose;
    if (typeof close === 'function') close(true);
    else menu.remove();
    await action?.();
  });
  menu.appendChild(item);
  return item;
}

function _showChatContextMenu(e, ariaLabel, buildItems) {
  document.querySelectorAll('.gb-context-menu').forEach(m => m.remove());
  const menu = document.createElement('div');
  menu.className = 'gb-context-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', ariaLabel);
  buildItems(menu);
  document.body.appendChild(menu);
  const trigger = _chatContextMenuTrigger(e);
  const _z = (typeof _getZoom === 'function') ? _getZoom() : 1;
  menu.style.left = ((Number(e?.clientX) || 0) / _z) + 'px';
  menu.style.top = ((Number(e?.clientY) || 0) / _z) + 'px';
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);

  let closeMenu;
  const restoreFocus = () => {
    if (!trigger || !trigger.isConnected) return;
    try { trigger.focus({ preventScroll: true }); } catch {}
  };
  const pointerHandler = (ev) => {
    if (!menu.contains(ev.target)) closeMenu(true);
  };
  const keyHandler = (ev) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    closeMenu(true);
  };
  closeMenu = (restore = false) => {
    if (!menu.isConnected) return;
    menu.remove();
    document.removeEventListener('pointerdown', pointerHandler, true);
    document.removeEventListener('keydown', keyHandler, true);
    if (restore) restoreFocus();
  };
  menu.__chatContextMenuClose = closeMenu;
  document.addEventListener('keydown', keyHandler, true);
  setTimeout(() => {
    document.addEventListener('pointerdown', pointerHandler, true);
    menu.querySelector('.gb-context-menu-item:not(:disabled)')?.focus?.({ preventScroll: true });
  }, 0);
  return menu;
}

// ルーム右クリックメニュー
function showTeamRoomContextMenu(e, room) {
  // dataset由来のroomにはmembersが無いため、キャッシュから完全なroomを引き直す。
  const full = _teamRoomByPath(room?.path) || room;
  _showChatContextMenu(e, 'ルームメニュー', (menu) => {
    if (room.type !== 'dm') {
      _chatAppendContextMenuItem(menu, {
        icon: 'pencil',
        label: 'リネーム',
        action: () => _doRenameTeamRoom(room),
      });
    }
    if (room.type === 'group') {
      _chatAppendContextMenuItem(menu, {
        icon: 'users',
        label: '参加者を管理',
        action: () => showGroupRoomMembersModal(full),
      });
    }
    _chatAppendContextMenuItem(menu, {
      icon: 'trash2',
      label: room.type === 'dm' ? 'DMを閉じる' : 'ルームを削除',
      danger: true,
      action: () => _deleteTeamRoom(room),
    });
  });
}

async function _doRenameTeamRoom(room) {
  const newName = await cfPrompt('新しいルーム名:', room.name);
  if (!newName || newName === room.name) return;
  await _renameTeamRoom(room, newName);
}

async function selectTeamRoom(roomPath) {
  if (roomPath && !_chatRequireSourceFolder()) return;
  if (!roomPath) {
    _clearTeamRoomSelection();
    return;
  }
  const hiddenGeneral = _isBuiltInGeneralRoom({ path: roomPath, name: roomPath, type: 'general' });
  if (hiddenGeneral) {
    _clearTeamRoomSelection();
    await loadTeamRooms();
    return;
  }
  _chatSaveCurrentRoomModelSettings();
  window.GBTeamChatDrafts?.switchRoom?.(roomPath);
  _teamCurrentRoom = roomPath;
  window.MeldexExternalResponderUi?.renderRequestCards();
  _chatApplyRoomModelSettings(roomPath);
  _teamLastTimestamp = '';
  _teamSessionGen++;
  if (typeof _teamClearPendingAttachments === 'function') {
    _teamClearPendingAttachments({ cleanupUploads: true });
  } else {
    _teamPendingAttachments = [];
    if (typeof _renderTeamAttachments === 'function') _renderTeamAttachments();
  }
  const room = _teamRoomByPath(roomPath) || { path: roomPath, name: roomPath.split('/').pop(), type: roomPath.startsWith('dm/') ? 'dm' : 'general' };
  _renderTeamRoomTitle(room);
  await loadTeamRooms(); // ハイライト更新
  await loadTeamMessages();
  localStorage.setItem('meldex-team-room-read:' + encodeURIComponent(roomPath), String(Date.now()));
  _syncTeamRoomSelect(_teamRoomsCache);
  // ポーリング開始
  _restartTeamPolling();
}

async function showDirectMessageModal() {
  if (!_chatRequireSourceFolder()) return;
  const existing = document.querySelector('.modal-overlay[data-chat-dm-modal="1"]');
  if (existing?._chatDmModalApi?.isOpen?.()) {
    existing._chatDmModalApi.modal.focus?.({ preventScroll: true });
    return existing._chatDmModalApi;
  }
  const me = getUsername();
  let users = [];
  const seen = new Set([me]);
  const workspaceId = typeof _chatWorkspaceIdValue === 'function' ? _chatWorkspaceIdValue() : '';
  if (workspaceId) {
    try {
      const payload = await apiFetch('/workspaces/' + encodeURIComponent(workspaceId) + '/members');
      (payload?.members || []).forEach(member => {
        const name = String(member?.name || '').trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          users.push(name);
        }
      });
    } catch {}
  } else {
    // 候補ユーザー一覧は正本「スタッフ管理シート」から取得する（ユーザー
    // アカウント一元管理 計画書 Phase 5、旧 /team・/auth/users の個別マージ
    // 実装を置換）。ワークスペース内DMではワークスペースメンバーのみに絞る
    // 従来挙動は維持する。
    try {
      const staff = window.MeldexUserRegistry ? await window.MeldexUserRegistry.listStaff() : [];
      staff.forEach(row => {
        const name = String(row?.user || '').trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          users.push(name);
        }
      });
    } catch {}
  }
  users.sort((a, b) => a.localeCompare(b, 'ja'));
  if (!users.length) {
    showStatus('DMできるユーザーが見つかりません', true);
    return;
  }
  if (typeof window.GBUI?.createModal !== 'function') {
    throw new Error('ダイレクトメッセージを初期化できませんでした。');
  }
  const content = document.createElement('div');
  content.innerHTML = `
    <div class="field">
      <label>相手</label>
      <select id="team-dm-user" style="width:100%;padding:6px 8px;">
        ${users.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join('')}
      </select>
    </div>
    <div class="gb-dialog-inline-status" data-chat-dm-status role="status" aria-live="polite" hidden></div>`;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gb-btn gb-btn-sm';
  cancelBtn.dataset.e2eId = 'chat-dm-cancel';
  cancelBtn.textContent = 'キャンセル';
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'gb-btn gb-btn-sm gb-btn-primary primary';
  openBtn.id = 'team-dm-open';
  openBtn.dataset.e2eId = 'team-dm-open';
  openBtn.textContent = '開く';
  let busy = false;
  const modalApi = window.GBUI.createModal({
    id: 'team-dm-dialog',
    titleId: 'team-dm-title',
    title: 'ダイレクトメッセージ',
    body: [...content.childNodes],
    footer: [cancelBtn, openBtn],
    variant: 'standard',
    extraClass: 'chat-dm-modal',
    geometryKey: 'team-dm-dialog',
    minWidth: '0',
    initialFocus: '#team-dm-user',
    returnFocus: document.activeElement,
    closeLabel: 'ダイレクトメッセージを閉じる',
    closeOnEsc: true,
    closeOnOverlay: true,
    onBeforeClose: reason => !busy || ['opened', 'test-cleanup'].includes(reason),
  });
  const overlay = modalApi.overlay;
  overlay.classList.add('modal-overlay');
  overlay.dataset.chatDmModal = '1';
  overlay.dataset.e2eId = 'chat-dm-overlay';
  overlay._chatDmModalApi = modalApi;
  modalApi.modal.dataset.e2eId = 'chat-dm-dialog';
  const closeBtn = modalApi.header.querySelector('.gb-modal-close');
  if (closeBtn) closeBtn.dataset.e2eId = 'chat-dm-close';
  const setBusy = value => {
    busy = !!value;
    overlay.setAttribute('aria-busy', busy ? 'true' : 'false');
    cancelBtn.disabled = busy;
    openBtn.disabled = busy;
    if (closeBtn) closeBtn.disabled = busy;
    const select = modalApi.body.querySelector('#team-dm-user');
    if (select) select.disabled = busy;
  };
  cancelBtn.addEventListener('click', () => modalApi.close('cancel'));
  openBtn.addEventListener('click', async () => {
    const targetUser = modalApi.body.querySelector('#team-dm-user')?.value;
    if (!targetUser) return;
    if (busy) return;
    const status = modalApi.body.querySelector('[data-chat-dm-status]');
    status.hidden = true;
    status.textContent = '';
    setBusy(true);
    try {
      const roomName = _canonicalDmRoomName(me, targetUser);
      let room = _teamRoomsCache.find(item => item.type === 'dm' && item.name === roomName);
      if (!room) {
        const res = await apiPost(_chatApiPath('/collab/rooms'), _chatPostPayload({ name: roomName, type: 'dm' }));
        room = { name: roomName, path: res?.path || ('dm/' + roomName), type: 'dm' };
      }
      await loadTeamRooms();
      await selectTeamRoom(room.path);
      modalApi.close('opened');
    } catch (e) {
      status.hidden = false;
      status.textContent = 'DMを開けませんでした。内容を確認して再試行してください。';
      showStatus('DMを開けませんでした: ' + (e.message || ''), true);
    } finally {
      if (modalApi.isOpen()) setBusy(false);
    }
  });
  modalApi.open();
  return modalApi;
}

document.getElementById('team-room-select')?.addEventListener('change', function() {
  selectTeamRoom(this.value);
});

// チームメッセージDOM生成（共通ヘルパー）
function _buildTeamMessageRow(m, me) {
  m = {
    ...(m || {}),
    from: String(m?.from ?? ''),
    text: typeof m?.text === 'string' ? m.text : (m?.text == null ? '' : String(m.text)),
  };
  const isMine = m.from === me;
  // 行: アバター + フキダシ（行全体でalign-selfで左右配置）
  const row = document.createElement('div');
  row.className = 'chat-message-row chat-message-row-team chat-copy-message' + (isMine ? ' is-mine' : '');
  row.style.cssText = 'display:flex;gap:6px;max-width:85%;align-items:flex-start;' + (isMine ? 'align-self:flex-end;flex-direction:row-reverse;' : 'align-self:flex-start;flex-direction:row;');
  row.dataset.msgText = m.text;
  row.dataset.msgFrom = m.from;
  row.dataset.msgTime = m.timestamp || '';
  row.dataset.chatCopyAuthor = m.from || me || '';
  row.dataset.chatCopyTime = typeof _chatFormatMessageTimestamp === 'function'
    ? _chatFormatMessageTimestamp(m.timestamp || '')
    : String(m.timestamp || '');
  // アバター
  if (typeof _userAvatarSmall === 'function') {
    const avatar = document.createElement('span');
    avatar.style.cssText = 'flex-shrink:0;margin-top:2px;';
    avatar.innerHTML = _userAvatarSmall(m.from);
    // アバターを24pxに拡大
    avatar.querySelectorAll('img,span').forEach(el => { el.style.width = '24px'; el.style.height = '24px'; el.style.fontSize = '12px'; });
    row.appendChild(avatar);
  }
  // フキダシ
  const div = document.createElement('div');
  div.className = 'chat-message-bubble chat-message-bubble-team';
  div.style.cssText = (isMine
    ? 'background:var(--chat-user-bg, var(--accent));color:var(--chat-user-fg, var(--ui-accent-fg, var(--ui-fg-strong)));padding:6px 10px;border-radius:10px 2px 10px 10px;'
    : 'background:var(--bg3);color:var(--chat-message-fg, var(--fg));padding:6px 10px;border-radius:2px 10px 10px 10px;')
    + 'font-size:13px;user-select:text;cursor:text;';
  // 名前（自分以外）
  if (!isMine) {
    const nameEl = document.createElement('div');
    nameEl.style.cssText = 'font-size:10px;font-weight:bold;color:var(--accent);margin-bottom:2px;user-select:text;';
    nameEl.textContent = m.from;
    div.appendChild(nameEl);
  }
  // 本文
  const textEl = document.createElement('div');
  textEl.className = 'chat-message-text chat-copy-body';
  textEl.style.cssText = 'white-space:pre-wrap;word-break:break-word;user-select:text;';
  const _so = typeof isStampOnly === 'function' && isStampOnly(m.text);
  const _hasImage = /!\[[^\]]*\]\([^)]+\)/.test(m.text || '');
  if (_so) {
    div.style.background = 'transparent'; div.style.padding = '4px';
    textEl.innerHTML = typeof renderStampsLarge === 'function' ? renderStampsLarge(esc(m.text)) : esc(m.text);
  } else if (typeof renderStamps === 'function' && m.text.includes('::stamp:')) {
    if (typeof renderChatMarkdown === 'function') renderChatMarkdown(textEl, m.text, { role: isMine ? 'user' : 'assistant' });
    else textEl.innerHTML = renderStamps(esc(m.text));
  } else if (_hasImage && typeof renderChatMarkdown !== 'function') {
    _renderTeamMessageWithImages(textEl, m.text);
  } else {
    if (typeof renderChatMarkdown === 'function') renderChatMarkdown(textEl, m.text, { role: isMine ? 'user' : 'assistant' });
    else textEl.textContent = m.text;
  }
  div.appendChild(textEl);
  if (window.MeldexChatPolls && String(m.text || '').includes('```meldex-poll')) {
    renderChatMarkdown(textEl, m.text, { role: isMine ? 'user' : 'assistant', pollContext: { message: m, room: _teamCurrentRoom } });
  }
  // タイムスタンプ
  const timeEl = document.createElement('div');
  timeEl.style.cssText = 'font-size:9px;opacity:0.6;text-align:right;margin-top:2px;';
  timeEl.textContent = typeof _chatFormatMessageTimestamp === 'function'
    ? _chatFormatMessageTimestamp(m.timestamp || '').slice(-5)
    : String(m.timestamp || '').substring(11, 16);
  div.appendChild(timeEl);
  // 右クリックメニュー（コピー） ＋ 長押しで同メニュー（タッチ/ペン）
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    _showChatMessageMenu(e, m);
  });
  if (typeof addLongPressHandler === 'function') {
    addLongPressHandler(row, (e) => _showChatMessageMenu(e, m));
  }
  row.appendChild(div);
  return row;
}

// メッセージ右クリックメニュー
function _showChatMessageMenu(e, m) {
  const items = [
    { icon: 'copy', label: 'テキストをコピー', action: () => _chatCopyText(m.text, 'テキストをコピーしました') },
    { icon: 'copy', label: '名前+テキストをコピー', action: () => _chatCopyText(m.from + ': ' + m.text, '名前とテキストをコピーしました') },
  ];
  _showChatContextMenu(e, 'メッセージメニュー', (menu) => {
    items.forEach(it => _chatAppendContextMenuItem(menu, it));
  });
}

async function loadTeamMessages() {
  const roomPath = _teamCurrentRoom;
  if (!roomPath) return;
  if (!_chatSourceFolderValue() && !_chatWorkspaceIdValue()) return;
  const container = document.getElementById('team-messages');
  if (!container) return;
  const loadSerial = ++_teamMessagesLoadSerial;
  const sessionGen = _teamSessionGen;
  try {
    const msgs = await apiFetch(_chatApiPath('/collab/messages?room=' + encodeURIComponent(roomPath) + '&limit=100'));
    if (loadSerial !== _teamMessagesLoadSerial || sessionGen !== _teamSessionGen || roomPath !== _teamCurrentRoom) return;
    container.innerHTML = '';
    _teamRenderedMessageKeys = new Set();
    _teamLastTimestamp = '';
    const me = getUsername();
    (Array.isArray(msgs) ? msgs : []).forEach(m => {
      if (!_teamMarkMessageRendered(m)) return;
      container.appendChild(_buildTeamMessageRow(m, me));
      _teamLastTimestamp = m.timestamp || _teamLastTimestamp;
    });
    _chatRevealLatest('team');
  } catch(e) {}
}

async function pollTeamMessages(options = {}) {
  // v5.0: ペインシステムではright-panel.openクラスは使わない。
  // rp-chatがペインにマウントされているか（表示中か）を確認する。
  const rpChat = document.getElementById('rp-chat');
  const chatVisible = rpChat && rpChat.closest('.gb-pane-content') && rpChat.style.display !== 'none';
  if ((!_chatSourceFolderValue() && !_chatWorkspaceIdValue()) || !_teamCurrentRoom || _chatMode !== 'team' || !chatVisible) { clearInterval(_teamPollTimer); _teamPollTimer = null; return; }
  if (_teamPollInFlight) return;
  const roomPath = _teamCurrentRoom;
  const since = _teamLastTimestamp;
  const sessionGen = _teamSessionGen;
  _teamPollInFlight = true;
  try {
    const msgs = await apiFetch(_chatApiPath('/collab/messages?room=' + encodeURIComponent(roomPath) + '&since=' + encodeURIComponent(since)));
    if (sessionGen !== _teamSessionGen || roomPath !== _teamCurrentRoom) return;
    const list = Array.isArray(msgs) ? msgs : [];
    if (list.length === 0) return;
    const container = document.getElementById('team-messages');
    if (!container) return;
    const shouldStickToLatest = _chatShouldStickToBottom(container, options.forceLatest === true);
    const me = getUsername();
    list.forEach(m => {
      if (!_teamMarkMessageRendered(m)) return;
      container.appendChild(_buildTeamMessageRow(m, me));
      _teamLastTimestamp = m.timestamp || _teamLastTimestamp;
    });
    _chatScrollToBottomIf(container, shouldStickToLatest);
  } catch(e) {
  } finally {
    _teamPollInFlight = false;
  }
}

async function teamSend() {
  if (!_chatRequireSourceFolder()) return;
  if (!_teamCurrentRoom) { showStatus('ルームを選択してください', true); return; }
  if (_teamSending) return;
  const input = document.getElementById('team-input');
  if (!input) return;
  const roomPath = _teamCurrentRoom;
  const generation = _teamSessionGen;
  if (window.GBTeamChatDrafts?.matchesContext?.() === false) return false;
  const rawText = input.value;
  const text = rawText.trim();
  const draftSelection = { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection,
    top: input.scrollTop, left: input.scrollLeft };
  let atts = _teamPendingAttachments || [];
  if (!text && atts.length === 0) return;
  if (atts.length > 0) {
    const readyAttachments = await _teamWaitForPendingAttachmentUploads(atts);
    if (!readyAttachments) return false;
    atts = readyAttachments;
  }
  if (_teamSessionGen !== generation || _teamCurrentRoom !== roomPath || input.value !== rawText) return false;
  const draftKey = window.GBTeamChatDrafts?.beginSubmission?.();
  const sameComposer = () => _teamSessionGen === generation && _teamCurrentRoom === roomPath;
  const pendingBeforeSend = atts.slice();
  const sendBtn = _teamSendButton();
  const inputWasDisabled = !!input.disabled;
  const sendWasDisabled = !!sendBtn?.disabled;
  let restoreInputFocus = false;
  // 画像があれば末尾に Markdown 画像として付与
  let finalText = text;
  if (atts.length > 0) {
    const imgs = atts.map(a => `![${_teamMarkdownImageAlt(a.name)}](/api/file-raw?path=${encodeURIComponent(a.path)})`).join('\n');
    finalText = text ? (text + '\n' + imgs) : imgs;
  }
  _teamSending = true;
  input.disabled = true;
  if (sendBtn) sendBtn.disabled = true;
  if (typeof _chatWithDraftUploadCleanupPaused === 'function') {
    _chatWithDraftUploadCleanupPaused(() => { input.value = ''; });
  } else {
    input.value = '';
  }
  window.GBTeamChatDrafts?.syncInputHistory?.();
  _teamPendingAttachments = [];
  _autoGrowTextarea(input, 2, 8);
  if (typeof _renderTeamAttachments === 'function') _renderTeamAttachments();
  try {
    await apiPost(_chatApiPath('/collab/send'), _chatPostPayload({ room: roomPath, text: finalText, from: getUsername() }));
    if (draftKey) window.GBTeamChatDrafts?.clearSubmitted?.(draftKey);
    if (typeof _chatCommitDraftUploadsForText === 'function') _chatCommitDraftUploadsForText('team-input', text);
    if (sameComposer()) await pollTeamMessages({ forceLatest: true });
  } catch(e) {
    if (sameComposer()) {
      window.GBTeamChatDrafts?.restore?.();
      input.value = rawText;
      restoreInputFocus = true;
      _teamPendingAttachments = pendingBeforeSend;
      _autoGrowTextarea(input, 2, 8);
      if (typeof _renderTeamAttachments === 'function') _renderTeamAttachments();
      showStatus('送信に失敗', true);
    }
  } finally {
    _teamSending = false;
    if (input.isConnected) input.disabled = inputWasDisabled;
    if (sendBtn?.isConnected) sendBtn.disabled = sendWasDisabled;
    if (restoreInputFocus && input.isConnected && !input.disabled) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(draftSelection.start, draftSelection.end, draftSelection.direction);
      input.scrollTop = draftSelection.top;
      input.scrollLeft = draftSelection.left;
    }
  }
}

// ===== チーム/DM: 画像添付（マルチモーダル） =====
function teamAttachmentPick() {
  if (!_teamCurrentRoom) { showStatus('ルームを選択してください', true); return; }
  const fileInput = _teamElementById('team-attachment-file');
  if (!fileInput) return;
  fileInput.value = '';
  fileInput.onchange = async () => {
    const files = Array.from(fileInput.files || []);
    for (const f of files) {
      await _teamUploadAttachment(f);
    }
    fileInput.value = '';
  };
  fileInput.click();
}
window.teamAttachmentPick = teamAttachmentPick;

function _teamIsImageAttachmentFile(file) {
  return !!file && (
    file.type?.startsWith('image/') ||
    /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name || '')
  );
}

function _teamAttachmentFileName(file) {
  const raw = String(file?.name || '').trim();
  if (raw) return raw;
  const subtype = String(file?.type || '').split('/')[1] || 'png';
  const ext = subtype === 'jpeg' ? 'jpg' : subtype.replace(/[^a-z0-9]/gi, '') || 'png';
  return 'clipboard-image.' + ext;
}

async function _teamUploadAttachment(file) {
  const roomPath = _teamCurrentRoom;
  if (!roomPath) {
    showStatus('ルームを選択してください', true);
    return false;
  }
  if (!_teamIsImageAttachmentFile(file)) {
    showStatus('画像ファイルのみ添付できます', true);
    return false;
  }
  if (file.size > 32 * 1024 * 1024) {
    showStatus('添付ファイルは32MB以下にしてください', true);
    return false;
  }
  const gen = _teamSessionGen;
  const uploadDir = _teamChatUploadDir();
  const fileName = _teamAttachmentFileName(file);
  try {
    const previewUrl = URL.createObjectURL(file);
    if (gen !== _teamSessionGen || roomPath !== _teamCurrentRoom) {
      URL.revokeObjectURL(previewUrl);
      return false;
    }
    const att = {
      name: fileName,
      path: '',
      mime: file.type || 'image/png',
      dataUrl: previewUrl,
      previewUrl,
      file,
      uploaded: false,
      uploading: true,
      uploadError: '',
    };
    _teamPendingAttachments.push(att);
    _renderTeamAttachments();
    _teamStartAttachmentUpload(att, roomPath, uploadDir, gen);
    return att;
  } catch (e) {
    if (gen !== _teamSessionGen || roomPath !== _teamCurrentRoom) return false;
    showStatus('画像のアップロードに失敗しました', true);
    return false;
  }
}

function _teamStartAttachmentUpload(att, roomPath, uploadDir, gen) {
  att.uploadPromise = MeldexDnD.uploadFiles([att.file], uploadDir, { source: 'team-chat-attachment' }).then(results => {
    const res = results[0];
    if (!res?.ok) throw new Error(res?.error || 'upload failed');
    const uploadedPath = res.path || att.name;
    if (gen !== _teamSessionGen || roomPath !== _teamCurrentRoom || att.canceled) {
      if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
      if (uploadedPath && typeof _chatCleanupUploadedPath === 'function') _chatCleanupUploadedPath(uploadedPath);
      return false;
    }
    att.path = uploadedPath;
    if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
    att.previewUrl = '';
    att.dataUrl = (typeof API_BASE === 'string' ? API_BASE : '') + '/file-raw?path=' + encodeURIComponent(uploadedPath);
    delete att.file;
    att.uploaded = true;
    att.uploading = false;
    att.uploadError = '';
    _renderTeamAttachments();
    return true;
  }).catch(error => {
    if (gen !== _teamSessionGen || roomPath !== _teamCurrentRoom || att.canceled) return false;
    att.uploading = false;
    att.uploadError = error?.message || 'upload failed';
    _renderTeamAttachments();
    if (typeof showStatus === 'function') showStatus('画像のアップロードに失敗しました', true);
    return false;
  });
  return att.uploadPromise;
}

async function _teamWaitForPendingAttachmentUploads(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  const pending = list.filter(att => att?.uploading && att.uploadPromise);
  if (pending.length && typeof showStatus === 'function') showStatus('添付ファイルのアップロード完了を待っています...');
  for (const att of pending) {
    try { await att.uploadPromise; } catch {}
  }
  const failed = list.filter(att => att?.uploadError || att?.uploading || !String(att?.path || '').trim());
  if (failed.length) {
    if (typeof showStatus === 'function') showStatus('アップロード未完了の添付があります。削除して貼り直してください。', true);
    _renderTeamAttachments();
    return null;
  }
  return list;
}

function _teamClipboardAttachmentFiles(event) {
  const files = [];
  const seen = new Set();
  const addFile = (file) => {
    if (!file) return;
    const key = [file.name || '', file.type || '', file.size || 0, file.lastModified || 0].join('\n');
    if (seen.has(key)) return;
    seen.add(key);
    if (_teamIsImageAttachmentFile(file)) files.push(file);
  };
  Array.from(event?.clipboardData?.files || []).forEach(addFile);
  Array.from(event?.clipboardData?.items || []).forEach((item) => {
    if (item?.kind !== 'file') return;
    try { addFile(item.getAsFile()); } catch {}
  });
  return files;
}

async function _handleTeamClipboardAttachments(event, filesOverride) {
  if (typeof _teamUploadAttachment !== 'function') return false;
  const files = Array.isArray(filesOverride) ? filesOverride : _teamClipboardAttachmentFiles(event);
  if (!files.length) return false;
  event.preventDefault();
  event.stopPropagation();
  let uploaded = 0;
  for (const file of files) {
    if (await _teamUploadAttachment(file)) uploaded += 1;
  }
  if (uploaded > 0 && typeof showStatus === 'function') {
    showStatus(uploaded === 1 ? 'クリップボードから添付しました' : uploaded + '件を添付しました');
  }
  return uploaded > 0;
}

function _bindTeamClipboardPaste() {
  const input = document.getElementById('team-input');
  if (!input || input.dataset.teamClipboardPasteBound === '1') return;
  input.dataset.teamClipboardPasteBound = '1';
  input.addEventListener('paste', (event) => {
    const files = _teamClipboardAttachmentFiles(event);
    if (!files.length) return;
    _handleTeamClipboardAttachments(event, files).catch(() => {
      if (typeof showStatus === 'function') showStatus('添付ファイルのアップロードに失敗しました', true);
    });
  });
}

function _renderTeamAttachments() {
  const bar = document.getElementById('team-attachments-bar');
  if (!bar) return;
  const list = _teamPendingAttachments || [];
  bar.innerHTML = '';
  if (list.length === 0) {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  list.forEach((att, idx) => {
    const chip = document.createElement('div');
    const hasError = !!att.uploadError;
    chip.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:2px 6px;background:var(--bg);border:1px solid ' + (hasError ? 'var(--danger, #d9534f)' : 'var(--border)') + ';border-radius:3px;max-width:100%;';
    const img = document.createElement('img');
    img.src = att.dataUrl;
    img.alt = att.name;
    img.style.cssText = 'width:24px;height:24px;object-fit:cover;border-radius:2px;flex-shrink:0;';
    const label = document.createElement('span');
    const suffix = att.uploading ? '（アップロード中）' : (hasError ? '（失敗）' : '');
    label.textContent = att.name + suffix;
    label.title = att.name + suffix;
    label.style.cssText = 'max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    const close = document.createElement('button');
    close.textContent = '×';
    close.title = '削除';
    close.style.cssText = 'background:transparent;color:var(--fg2);border:none;cursor:pointer;padding:0 4px;font-size:14px;line-height:1;';
    close.addEventListener('click', () => {
      const removed = _teamPendingAttachments.splice(idx, 1);
      if (typeof _chatCleanupUploadedAttachments === 'function') _chatCleanupUploadedAttachments(removed);
      _renderTeamAttachments();
    });
    const imageHost = window.MeldexImageLoading?.createHost?.(img, { className: 'chat-attachment-image-host' });
    chip.appendChild(imageHost || img);
    chip.appendChild(label);
    chip.appendChild(close);
    bar.appendChild(chip);
    window.MeldexImageLoading?.track?.(img, { host: imageHost });
  });
}
window._renderTeamAttachments = _renderTeamAttachments;

// Markdown 画像を含むチームメッセージ本文をレンダリング（textContent + <img>）
// 安全な URL（/api/file-raw?... または相対 /file-raw?...）のみ画像化、他はテキスト
function _renderTeamMessageWithImages(container, text) {
  container.innerHTML = '';
  const re = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      const seg = document.createElement('div');
      seg.style.cssText = 'white-space:pre-wrap;word-break:break-word;user-select:text;';
      seg.textContent = text.substring(last, m.index);
      container.appendChild(seg);
    }
    const alt = m[1];
    const url = m[2];
    if (url.startsWith('/api/file-raw?') || url.startsWith('/file-raw?')) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = alt;
      img.loading = 'lazy';
      img.style.cssText = 'max-width:240px;max-height:240px;border-radius:4px;margin-top:4px;display:block;object-fit:contain;cursor:zoom-in;';
      const managedPath = window.MeldexChatViewerAssets?.stablePath?.(url) || '';
      if (!window.MeldexChatViewerAssets?.bind?.(img, container, managedPath)) {
        img.addEventListener('click', () => {
          if (typeof openImageViewer === 'function') openImageViewer(url, alt);
          else window.open(url, '_blank');
        });
      }
      const imageHost = window.MeldexImageLoading?.createHost?.(img, { className: 'chat-message-image-host' });
      container.appendChild(imageHost || img);
      window.MeldexImageLoading?.track?.(img, { host: imageHost });
    } else {
      const seg = document.createElement('span');
      seg.textContent = m[0];
      container.appendChild(seg);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    const seg = document.createElement('div');
    seg.style.cssText = 'white-space:pre-wrap;word-break:break-word;user-select:text;';
    seg.textContent = text.substring(last);
    container.appendChild(seg);
  }
}

function _chatBindImeCompositionGuard(inputId) {
  const input = document.getElementById(inputId);
  if (!input || input.dataset.chatImeGuardBound === '1') return;
  input.dataset.chatImeGuardBound = '1';
  input.addEventListener('focus', updateChatShortcutHints);
  input.addEventListener('compositionstart', () => {
    input.dataset.chatImeComposing = '1';
    input.dataset.chatImePendingEnter = '0';
  });
  input.addEventListener('compositionend', () => {
    input.dataset.chatImeComposing = '0';
    input.dataset.chatImePendingEnter = '1';
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229 || input.dataset.chatImeComposing === '1')) {
      input.dataset.chatImeEnterDown = '1';
    } else if (event.key !== 'Enter' && !event.isComposing && input.dataset.chatImeComposing !== '1') {
      input.dataset.chatImePendingEnter = '0';
    }
  }, true);
  input.addEventListener('keyup', event => {
    if (event.key === 'Enter') input.dataset.chatImeEnterDown = '0';
    if (!event.isComposing && input.dataset.chatImeComposing !== '1') input.dataset.chatImePendingEnter = '0';
  });
  input.addEventListener('pointerup', () => {
    if (input.dataset.chatImeComposing !== '1') input.dataset.chatImePendingEnter = '0';
  });
  input.addEventListener('blur', () => {
    input.dataset.chatImeComposing = '0';
    input.dataset.chatImeEnterDown = '0';
    input.dataset.chatImePendingEnter = '0';
  });
}

function _chatIsImeEnterEvent(event) {
  const target = event?.currentTarget?.dataset?.chatImeGuardBound === '1'
    ? event.currentTarget : event?.target?.closest?.('[data-chat-ime-guard-bound="1"]') || event?.target;
  return !!(
    event?.isComposing ||
    event?.keyCode === 229 ||
    event?.which === 229 ||
    target?.dataset?.chatImeComposing === '1' ||
    target?.dataset?.chatImeEnterDown === '1' ||
    (event?.key === 'Enter' && target?.dataset?.chatImePendingEnter === '1') ||
    event?.repeat
  );
}

function _chatSendKeyMatches(event) {
  return window.MeldexShortcutRegistry
    ? window.MeldexShortcutRegistry.matchEvent(event, ['chat']) === 'chat.send'
    : event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
}

function _chatListEnterEdit(text, start, end) {
  const lineStart = start > 0 ? text.lastIndexOf('\n', start - 1) + 1 : 0;
  const newline = text.indexOf('\n', start);
  const lineEnd = newline < 0 ? text.length : newline;
  const line = text.slice(lineStart, lineEnd);
  const item = line.match(/^([ \t]*)([・●○◦▪■‣])([ \t]*)(.*)$/)
    || line.match(/^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/);
  if (!item || start < lineStart + item[1].length + item[2].length) return null;
  if (start !== end) return { start, end, text: '\n' };
  if (!item[4].trim()) return { start: lineStart, end: lineEnd, text: '' };
  const number = item[2].match(/^(\d+)([.)])$/);
  const marker = number ? String(Number(number[1]) + 1) + number[2] : item[2];
  return { start, end, text: '\n' + item[1] + marker + item[3] };
}

function _chatComposerKeyAction(event, text, start, end) {
  const send = _chatSendKeyMatches(event);
  if (event.key !== 'Enter' && !send) return null;
  if (_chatIsImeEnterEvent(event)) return { kind: 'ime' };
  const plainEnter = event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  const listEdit = plainEnter ? _chatListEnterEdit(text, start, end) : null;
  if (listEdit) return { kind: 'newline', edit: listEdit };
  if (send) return { kind: 'send' };
  if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    return { kind: 'newline', edit: { start, end, text: '\n' } };
  }
  return null;
}

function _chatConsumeComposerKey(event, action) {
  if (!action) return;
  event.stopPropagation();
  // Let the IME commit its own text, but suppress post-commit/repeated Enter.
  const input = event.currentTarget;
  if (action.kind !== 'ime' || (!event.isComposing && event.keyCode !== 229 && event.which !== 229
      && input?.dataset?.chatImeComposing !== '1')) event.preventDefault();
}

function _chatHandlePlainComposerKey(event, send) {
  const input = event.currentTarget;
  const action = _chatComposerKeyAction(event, input.value, input.selectionStart, input.selectionEnd);
  if (!action) return;
  _chatConsumeComposerKey(event, action);
  if (action.kind === 'send') send();
  else if (action.kind === 'newline') {
    input.setRangeText(action.edit.text, action.edit.start, action.edit.end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function _chatSendShortcutTitle() {
  const registry = window.MeldexShortcutRegistry;
  const key = registry ? registry.keyFor('chat.send') : 'enter';
  return key ? '送信 (' + (registry?.formatKey(key) || 'Enter') + ')' : '送信（ボタンのみ）';
}

function updateChatShortcutHints() {
  const title = _chatSendShortcutTitle();
  const registry = window.MeldexShortcutRegistry;
  const newlineHint = registry?.normalizeKeyDef(registry.keyFor('chat.send')) === 'shift+enter'
    ? 'Enterで改行' : 'Shift+Enterで改行';
  for (const id of ['chat-input', 'team-input']) {
    const input = document.getElementById(id);
    if (input) input.placeholder = 'メッセージを入力... (' + title + '、' + newlineHint + ')';
  }
  const rich = document.getElementById('chat-rich-input');
  if (rich) rich.dataset.placeholder = document.getElementById('chat-input')?.placeholder || '';
  for (const id of ['chat-send-btn', 'team-send-btn']) {
    const button = document.getElementById(id);
    if (button && !button.disabled && button.textContent.trim() === '送信') button.title = title;
  }
}

_chatBindImeCompositionGuard('team-input');
_bindTeamClipboardPaste();
document.getElementById('team-input')?.addEventListener('keydown', (e) => {
  _chatHandlePlainComposerKey(e, teamSend);
});

// textarea auto-grow（入力内容に合わせて高さを調整）
function _autoGrowTextarea(ta, minRows, maxRows) {
  if (!ta) return;
  const fontSize = parseFloat(getComputedStyle(ta).fontSize) || 13;
  const lineHeight = fontSize * 1.4;
  const padding = 16; // 上下padding合計
  const minH = (minRows || 2) * lineHeight + padding;
  const maxH = (maxRows || 8) * lineHeight + padding;
  if (ta.dataset.chatManualHeight === '1') {
    const manualMaxH = Number(ta.dataset.chatManualMaxHeight || 0);
    const effectiveMaxH = Math.max(maxH, Number.isFinite(manualMaxH) ? manualMaxH : 0);
    const currentH = parseFloat(ta.style.height) || ta.getBoundingClientRect().height || minH;
    const newH = Math.min(Math.max(currentH, ta.scrollHeight, minH), effectiveMaxH);
    ta.style.height = newH + 'px';
    ta.style.overflowY = ta.scrollHeight > newH + 1 ? 'auto' : 'hidden';
    return;
  }
  ta.style.height = 'auto';
  const newH = Math.min(Math.max(ta.scrollHeight, minH), maxH);
  ta.style.height = newH + 'px';
  ta.style.overflowY = ta.scrollHeight > maxH ? 'auto' : 'hidden';
}
document.getElementById('team-input')?.addEventListener('input', function() { _autoGrowTextarea(this, 2, 8); });
_chatBindImeCompositionGuard('chat-input');
updateChatShortcutHints();
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', updateChatShortcutHints, { once: true });
document.getElementById('chat-input')?.addEventListener('input', function() { _autoGrowTextarea(this, 2, 10); });
// 送信後のリセットにも対応するため、teamSend/chatSend内で呼ぶよう修正

// 未送信文は会話・保存ルートごとに退避する。入力中だけタイマーを持ち、
// 1.2秒のデバウンスと5秒の上限で同期保存するため、アイドル時の負荷は発生しない。
const _CHAT_DRAFT_STORAGE_PREFIX = 'meldex-chat-composer-draft:v1:';
const _CHAT_DRAFT_DEBOUNCE_MS = 1200;
const _CHAT_DRAFT_MAX_WAIT_MS = 5000;
const _CHAT_DRAFT_MAX_CHARS = 512 * 1024;

function _chatComposerDraftScope() {
  return {
    user: typeof getUsername === 'function' ? String(getUsername() || '') : '',
    workspaceId: typeof _chatWorkspaceIdValue === 'function'
      ? String(_chatWorkspaceIdValue() || '') : String(_chatState.workspaceId || ''),
    sourceFolder: typeof _chatSourceFolderValue === 'function'
      ? String(_chatSourceFolderValue() || '') : String(_chatState.sourceFolder || ''),
    sessionId: String(_chatState.sessionId || 'new'),
  };
}

function _chatDraftStorageKey(scope = _chatComposerDraftScope()) {
  return _CHAT_DRAFT_STORAGE_PREFIX + encodeURIComponent(JSON.stringify(scope));
}

function _createChatDraftManager(options) {
  const storageKey = options.storageKey;
  let dirtyKey = '';
  let debounceTimer = 0;
  let maxTimer = 0;
  let restoring = false;
  let submissionKey = '';
  const pendingDrafts = new Map();
  const failedKeys = new Map();
  let activeRetryButton = null;
  let activeFailureRow = null;
  let activeFailureMessage = null;
  let activeFailureKey = '';

  const input = options.input;
  const cancelTimers = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (maxTimer) clearTimeout(maxTimer);
    debounceTimer = 0;
    maxTimer = 0;
  };
  const renderFailure = () => {
    const key = storageKey(), composer = options.composer();
    const hasFailure = failedKeys.has(key) && pendingDrafts.has(key);
    const text = (failedKeys.get(key) === 'limit'
      ? '下書きの保存上限を超えています。本文を短くしてください。'
      : '下書きをこの端末に保存できません。')
      + '内容はこの画面で保持しています。画面を閉じる前に再試行してください。';
    if (hasFailure && composer && activeFailureKey === key && activeFailureRow?.isConnected
        && activeFailureRow.parentElement === composer) {
      if (activeFailureMessage.textContent !== text) activeFailureMessage.textContent = text;
      return;
    }
    document.querySelectorAll?.(options.team ? '[data-team-draft-save-failure]' : '[data-chat-draft-save-failure]').forEach(row => row.remove());
    activeFailureRow = activeFailureMessage = activeRetryButton = null;
    activeFailureKey = '';
    if (!hasFailure || !composer) return;
    const row = document.createElement('div');
    if (options.team) row.dataset.teamDraftSaveFailure = '';
    else row.dataset.chatDraftSaveFailure = '';
    row.setAttribute('role', 'alert');
    row.style.cssText = 'color:var(--fg2);font-size:11px;padding:4px;';
    const message = document.createElement('span');
    message.textContent = text;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'gb-btn gb-btn-sm';
    if (options.team) { retry.dataset.teamDraftSaveRetry = ''; retry.dataset.e2eId = 'team-draft-save-retry'; }
    else { retry.dataset.chatDraftSaveRetry = ''; retry.dataset.e2eId = 'chat-draft-save-retry'; }
    retry.textContent = '下書きの保存を再試行';
    retry.addEventListener('click', () => {
      if (storageKey() !== key) { renderFailure(); return; }
      dirtyKey = key;
      if (flush()) {
        if (options.team || !window.GBChatFormatting?.focusInput?.()) input()?.focus?.();
      } else activeRetryButton?.focus?.();
    });
    row.append(message, retry);
    composer.prepend(row);
    activeFailureKey = key;
    activeFailureRow = row;
    activeFailureMessage = message;
    activeRetryButton = retry;
  };
  const reportFailure = (key, error) => {
    if (!failedKeys.has(key)) {
      console.warn('チャット下書きを保存できませんでした。内容は画面内に保持しています');
      if (typeof showStatus === 'function') showStatus('チャットの下書きを保存できません。内容はこの画面に保持しています', true);
      window.MeldexDiagnostics?.recordSheetIncident?.('save-failed', {
        op: options.team ? 'chat.team.draft.save' : 'chat.draft.save', endpoint: 'localStorage', method: 'SET', errorType: 'Error',
      });
    }
    failedKeys.set(key, error instanceof RangeError ? 'limit' : 'storage');
    renderFailure();
  };
  const persist = (key, value) => {
    if (!key) return false;
    pendingDrafts.set(key, value);
    try {
      if (value) {
        if (value.length > _CHAT_DRAFT_MAX_CHARS) {
          throw new RangeError('チャット下書きが保存上限を超えています');
        }
        localStorage.setItem(key, JSON.stringify({ value, savedAt: new Date().toISOString() }));
      } else {
        localStorage.removeItem(key);
      }
      pendingDrafts.delete(key);
      failedKeys.delete(key);
      renderFailure();
      return true;
    } catch (error) {
      reportFailure(key, error);
      return false;
    }
  };
  const flush = () => {
    cancelTimers();
    const field = input();
    if (!field || !dirtyKey) return false;
    // 送信処理が入力欄を空にしても、履歴保存または待機カード保存が成功するまでは
    // 直前の下書きを消さない。
    if (submissionKey === dirtyKey && !field.value) return true;
    const saved = persist(dirtyKey, String(field.value || ''));
    if (saved) dirtyKey = '';
    return saved;
  };
  const schedule = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flush, _CHAT_DRAFT_DEBOUNCE_MS);
    if (!maxTimer) maxTimer = setTimeout(flush, _CHAT_DRAFT_MAX_WAIT_MS);
  };
  const onInput = () => {
    if (restoring) return;
    const field = input();
    if (!field) return;
    // 失敗後に本文が戻された場合は、その時点から通常の下書き保存へ戻る。
    if (submissionKey && field.value) submissionKey = '';
    if (submissionKey && !field.value) return;
    dirtyKey = storageKey();
    pendingDrafts.set(dirtyKey, String(field.value || ''));
    schedule();
  };
  const beginSubmission = () => {
    const field = input();
    if (!field) return '';
    dirtyKey = storageKey();
    flush();
    submissionKey = dirtyKey || storageKey();
    return submissionKey;
  };
  const clearSubmitted = (key = submissionKey) => {
    if (!key) return false;
    if (submissionKey === key) submissionKey = '';
    if (dirtyKey === key) { dirtyKey = ''; cancelTimers(); }
    return persist(key, '');
  };
  const restore = (initial = false) => {
    flush();
    submissionKey = '';
    dirtyKey = '';
    cancelTimers();
    const field = input();
    if (!field) return false;
    const key = storageKey();
    let value = '';
    if (pendingDrafts.has(key)) {
      value = pendingDrafts.get(key);
      dirtyKey = key;
    } else {
      try {
        const stored = JSON.parse(localStorage.getItem(key) || 'null');
        value = typeof stored?.value === 'string' ? stored.value : '';
      } catch (error) {
        console.warn('チャット下書きを復元できませんでした', error);
      }
    }
    // 初回に既に空の個人欄へ空文字を復元する場合だけ、合成 input と
    // 高さの再計測を省く。下書き・再表示・セッション交代は通常の復元を行う。
    if (initial === true && !options.team && !dirtyKey && !value && field.value === '') {
      renderFailure();
      return false;
    }
    restoring = true;
    field.value = value;
    options.onRestore?.(field);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    restoring = false;
    if (!options.team) window.GBChatFormatting?.syncInput?.();
    if (typeof _autoGrowTextarea === 'function') _autoGrowTextarea(field, 2, options.team ? 8 : 10);
    if (dirtyKey) schedule();
    renderFailure();
    return !!value;
  };
  input()?.addEventListener('input', onInput);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
  return { flush, restore, beginSubmission, clearSubmitted, storageKey, capture: onInput };
}

const _chatDraftManager = _createChatDraftManager({
  input: () => document.getElementById('chat-input'),
  composer: () => document.getElementById('chat-composer'),
  storageKey: _chatDraftStorageKey,
});

const _TEAM_DRAFT_STORAGE_PREFIX = 'meldex-team-composer-draft:v1:';
function _teamComposerDraftScope(roomPath = (typeof _teamCurrentRoom === 'undefined' ? '' : _teamCurrentRoom)) {
  const scope = _chatComposerDraftScope();
  delete scope.sessionId;
  const room = typeof _teamRoomByPath === 'function' ? _teamRoomByPath(roomPath) : null;
  return { ...scope, roomId: roomPath ? String(room?.id || 'path:' + roomPath) : '' };
}
const _teamDraftManager = (() => {
  let roomPath = typeof _teamCurrentRoom === 'undefined' ? '' : _teamCurrentRoom;
  let scope = _teamComposerDraftScope(roomPath);
  const keyFor = value => _TEAM_DRAFT_STORAGE_PREFIX + encodeURIComponent(JSON.stringify(value));
  const sameBase = (a, b) => ['user', 'workspaceId', 'sourceFolder'].every(key => a[key] === b[key]);
  // ブラウザのtextarea履歴は部屋切替の代入を区切りにしないため、部屋別に保持する。
  const histories = new Map();
  const field = document.getElementById('team-input');
  const history = () => {
    const key = keyFor(scope);
    if (!histories.has(key)) histories.set(key, { undo: [], redo: [], current: snapshot(), pending: null });
    return histories.get(key);
  };
  const snapshot = () => ({ value: field.value, start: field.selectionStart, end: field.selectionEnd });
  const applyHistory = (redo, event) => {
    event.preventDefault();
    event.stopPropagation();
    const state = history(), from = redo ? state.redo : state.undo, to = redo ? state.undo : state.redo;
    if (!from.length) return;
    to.push(snapshot());
    const next = from.pop();
    field.value = next.value;
    field.setSelectionRange(next.start, next.end);
    state.current = snapshot();
    state.pending = null;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  field?.addEventListener('beforeinput', event => {
    if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
      applyHistory(event.inputType === 'historyRedo', event);
      return;
    }
    history().pending = snapshot();
  });
  field?.addEventListener('input', () => {
    const state = history(), next = snapshot();
    // Shift+Enterや添付などアプリが挿入する変更にもinputは発生する。
    if (next.value !== state.current.value) {
      state.undo.push(state.pending || state.current);
      if (state.undo.length > 100) state.undo.shift();
      state.redo.length = 0;
    }
    state.current = next;
    state.pending = null;
  });
  field?.addEventListener('keydown', event => {
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.isComposing && (key === 'z' || key === 'y')) {
      applyHistory(key === 'y' || event.shiftKey, event);
      return;
    }
    history().current = snapshot();
  }, true);
  const syncHistory = () => {
    const state = history();
    state.current = snapshot();
    state.pending = null;
  };
  const manager = _createChatDraftManager({
    team: true,
    input: () => typeof _teamElementById === 'function' ? _teamElementById('team-input') : document.getElementById('team-input'),
    composer: () => typeof _teamElementById === 'function' ? _teamElementById('team-composer') : document.getElementById('team-composer'),
    storageKey: () => keyFor(scope),
    onRestore: syncHistory,
  });
  const switchRoom = nextPath => {
    manager.flush();
    roomPath = String(nextPath || '');
    scope = _teamComposerDraftScope(roomPath);
    return manager.restore();
  };
  const preserveIdentity = next => {
    const previous = keyFor(scope);
    manager.flush();
    scope = next;
    if (histories.has(previous)) {
      histories.set(keyFor(scope), histories.get(previous));
      histories.delete(previous);
    }
    manager.capture();
    if (manager.flush()) manager.clearSubmitted(previous);
  };
  const reconcile = nextPath => {
    const next = _teamComposerDraftScope(nextPath);
    if (keyFor(next) === keyFor(scope)) { roomPath = String(nextPath || ''); return false; }
    const resolvedSameRoom = sameBase(scope, next) && roomPath === nextPath
      && scope.roomId.startsWith('path:') && !next.roomId.startsWith('path:');
    if (resolvedSameRoom) preserveIdentity(next);
    else switchRoom(nextPath);
    return !resolvedSameRoom;
  };
  const followRename = (oldPath, newPath) => {
    if (roomPath !== oldPath || !sameBase(scope, _teamComposerDraftScope(oldPath))) return;
    roomPath = newPath;
    if (scope.roomId.startsWith('path:')) preserveIdentity({ ...scope, roomId: 'path:' + newPath });
  };
  return { ...manager, switchRoom, reconcile, followRename, syncInputHistory: syncHistory,
    matchesContext: () => sameBase(scope, _teamComposerDraftScope(roomPath)) };
})();
window.GBTeamChatDrafts = _teamDraftManager;

window.GBChatDrafts = _chatDraftManager;
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => _chatDraftManager.restore(true), { once: true });
} else {
  setTimeout(() => _chatDraftManager.restore(true), 0);
}

let _teamRoomCreationPending = false;

async function showCreateRoomModal() {
  if (!_chatRequireSourceFolder() || _teamRoomCreationPending) return;
  // メインパネルのファイル名と日付を、作成時点で初期タイトルにする。
  const baseName = _chatNewRoomBaseName();
  _teamRoomCreationPending = true;
  try {
    const existing = await apiFetch(_chatApiPath('/collab/rooms'));
    const name = _chatUniqueNewRoomName(baseName, existing);
    const res = await apiPost(_chatApiPath('/collab/rooms'), _chatPostPayload({ name, type: 'general' }));
    await loadTeamRooms();
    const roomName = name;
    const roomPath = res?.path || roomName;
    showStatus('ルーム「' + roomName + '」を作成しました');
    await selectTeamRoom(roomPath);
    // 作成直後にリネームモードに入る
    setTimeout(() => {
      _beginTeamRoomTitleEdit(_teamRoomByPath(roomPath) || { path: roomPath, name: roomName, type: 'general' });
    }, 50);
  } catch (e) {
    showStatus('ルーム作成に失敗: ' + (e.message || ''), true);
  } finally {
    _teamRoomCreationPending = false;
  }
}

// Phase 8 (管理者AIの稼働表示とワークスペースチャットの整理 計画): 自分だけのルーム。
// 「追加時にダイアログを出さない」原則に従い、押した瞬間に参加者=自分だけのグループ
// ルームを作成する。実体はグループルーム(参加者名簿を持つ既存の仕組み)で、後から
// 参加者を追加すればワークスペース全員が見えるルームへ育てられる。
async function createSoloTeamRoom() {
  if (!_chatRequireSourceFolder() || _teamRoomCreationPending) return;
  const baseName = _chatNewRoomBaseName();
  _teamRoomCreationPending = true;
  try {
    const existing = await apiFetch(_chatApiPath('/collab/rooms'));
    const name = _chatUniqueNewRoomName(baseName, (existing || []).filter(r => r.type === 'group'));
    const res = await apiPost(_chatApiPath('/collab/rooms'), _chatPostPayload({ name, type: 'group', members: [], auto_name: true }));
    await loadTeamRooms();
    const roomPath = res?.path || ('group/' + name);
    const roomName = _teamRoomByPath(roomPath)?.name || roomPath.split('/').pop() || name;
    showStatus('「' + roomName + '」を作成しました。管理者AIに依頼すると1対1で相談できます');
    await selectTeamRoom(roomPath);
    // 作成直後にリネームモードに入る（通常ルーム作成と同じ挙動）
    setTimeout(() => {
      _beginTeamRoomTitleEdit(_teamRoomByPath(roomPath) || { path: roomPath, name: roomName, type: 'group' });
    }, 50);
  } catch (e) {
    showStatus('ルーム作成に失敗: ' + (e.message || ''), true);
  } finally {
    _teamRoomCreationPending = false;
  }
}

// DM・グループルーム招待の候補ユーザー一覧（正本「スタッフ管理シート」/ ワークスペース
// メンバー一覧から取得。showDirectMessageModal と同じ取得元・同じ絞り込みに揃える）。
async function _chatCandidateUsernames(excludeNames) {
  const seen = new Set((excludeNames || []).filter(Boolean));
  const users = [];
  const workspaceId = typeof _chatWorkspaceIdValue === 'function' ? _chatWorkspaceIdValue() : '';
  if (workspaceId) {
    try {
      const payload = await apiFetch('/workspaces/' + encodeURIComponent(workspaceId) + '/members');
      (payload?.members || []).forEach(member => {
        const name = String(member?.name || '').trim();
        if (name && !seen.has(name)) { seen.add(name); users.push(name); }
      });
    } catch {}
  } else {
    try {
      const staff = window.MeldexUserRegistry ? await window.MeldexUserRegistry.listStaff() : [];
      staff.forEach(row => {
        const name = String(row?.user || '').trim();
        if (name && !seen.has(name)) { seen.add(name); users.push(name); }
      });
    } catch {}
  }
  users.sort((a, b) => a.localeCompare(b, 'ja'));
  return users;
}

// Phase 8: 非公開ルーム(グループルーム)の参加者を、あとから追加・除名する。
// 除名された人は以降そのルームを開けなくなるが、過去の発言は消えない(サーバー側は
// _members.json だけを書き換え、メッセージファイルには一切触れない)。
async function showGroupRoomMembersModal(room) {
  if (!room?.path || room.type !== 'group') return;
  if (!_chatRequireSourceFolder()) return;
  if (typeof window.GBUI?.createModal !== 'function') {
    throw new Error('参加者の管理を初期化できませんでした。');
  }
  const me = getUsername();
  const currentMembers = Array.isArray(room.members) && room.members.length ? room.members : [me];
  const others = await _chatCandidateUsernames([me]);
  const content = document.createElement('div');
  const rowsHtml = [me, ...others].map(name => {
    const isSelf = name === me;
    const checked = currentMembers.includes(name) ? 'checked' : '';
    return `<label class="gb-check" style="display:flex;align-items:center;gap:6px;padding:2px 0;">
      <input type="checkbox" data-group-member="${esc(name)}" ${checked}>
      <span>${esc(name)}${isSelf ? '（自分）' : ''}</span>
    </label>`;
  }).join('');
  content.innerHTML = `
    <div class="gb-section-desc" style="margin-bottom:8px;">チェックした人だけがこのルームを読み書きできます。外した人の過去の発言は消えません。</div>
    <div style="max-height:260px;overflow:auto;">${rowsHtml || '<div class="gb-section-desc">招待できるメンバーが見つかりません</div>'}</div>
    <div class="gb-dialog-inline-status" data-group-members-status role="status" aria-live="polite" hidden></div>`;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gb-btn gb-btn-sm';
  cancelBtn.dataset.e2eId = 'chat-group-members-cancel';
  cancelBtn.textContent = 'キャンセル';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'gb-btn gb-btn-sm gb-btn-primary primary';
  saveBtn.dataset.e2eId = 'chat-group-members-save';
  saveBtn.textContent = '保存';
  let busy = false;
  const modalApi = window.GBUI.createModal({
    id: 'team-group-members-dialog',
    titleId: 'team-group-members-title',
    title: '参加者を管理',
    body: [...content.childNodes],
    footer: [cancelBtn, saveBtn],
    variant: 'standard',
    geometryKey: 'team-group-members-dialog',
    minWidth: '0',
    returnFocus: document.activeElement,
    closeLabel: '参加者の管理を閉じる',
    closeOnEsc: true,
    closeOnOverlay: true,
    onBeforeClose: reason => !busy || ['saved', 'test-cleanup'].includes(reason),
  });
  const overlay = modalApi.overlay;
  overlay.classList.add('modal-overlay');
  overlay.dataset.e2eId = 'chat-group-members-overlay';
  const setBusy = value => {
    busy = !!value;
    overlay.setAttribute('aria-busy', busy ? 'true' : 'false');
    cancelBtn.disabled = busy;
    saveBtn.disabled = busy;
  };
  cancelBtn.addEventListener('click', () => modalApi.close('cancel'));
  saveBtn.addEventListener('click', async () => {
    if (busy) return;
    const members = [...modalApi.body.querySelectorAll('[data-group-member]:checked')].map(el => el.dataset.groupMember);
    const status = modalApi.body.querySelector('[data-group-members-status]');
    if (!members.length) {
      status.hidden = false;
      status.textContent = '参加者を1人以上選んでください';
      return;
    }
    status.hidden = true;
    setBusy(true);
    try {
      await apiPut(_chatApiPath('/collab/rooms/members'), _chatPostPayload({ path: room.path, members }));
      await loadTeamRooms();
      showStatus('参加者を更新しました');
      modalApi.close('saved');
    } catch (e) {
      status.hidden = false;
      status.textContent = '参加者の更新に失敗しました: ' + (e.message || '');
    } finally {
      if (modalApi.isOpen()) setBusy(false);
    }
  });
  modalApi.open();
  return modalApi;
}

function openChat() {
  toggleRightPanelTab('chat');
}

function _chatNormalizeStoredPath(pathOrUrl) {
  const raw = String(pathOrUrl || '').trim();
  if (!raw) return '';
  if (!/^https?:/i.test(raw) && !raw.startsWith('/api/')) return raw;
  try {
    const parsed = new URL(raw, location.origin);
    const nextPath = parsed.searchParams.get('path');
    return nextPath || raw;
  } catch {
    const match = raw.match(/[?&]path=([^&]+)/);
    return match ? decodeURIComponent(match[1]) : raw;
  }
}

function _chatGuessMimeType(pathOrName) {
  const lower = String(pathOrName || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.ico')) return 'image/x-icon';
  return 'image/png';
}

function _chatIsImagePath(pathOrName) {
  return /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(String(pathOrName || ''));
}

function _chatContentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content || '');
  return content.map(part => {
    if (!part || typeof part !== 'object') return '';
    if (part.type === 'text') return String(part.text || '');
    if (part.type === 'image') return `[画像: ${part.name || part.path || 'image'}]`;
    if (part.type === 'document') return `[PDF: ${part.name || part.path || 'document'}]`;
    return '';
  }).filter(Boolean).join('\n');
}

function _chatBuildImageContent(name, pathOrUrl) {
  const storedPath = _chatNormalizeStoredPath(pathOrUrl);
  const nextName = String(name || storedPath.split('/').pop() || 'image').trim() || 'image';
  return [
    { type: 'text', text: `画像を添付しました: ${nextName}` },
    { type: 'image', name: nextName, path: storedPath, mimeType: _chatGuessMimeType(storedPath || nextName) },
  ];
}

function _chatRenderStructuredMessage(div, content, isUser) {
  div.innerHTML = '';
  content.forEach(part => {
    if (!part || typeof part !== 'object') return;
    if (part.type === 'text') {
      const text = String(part.text || '').trim();
      if (!text) return;
      const textDiv = document.createElement('div');
      textDiv.style.cssText = 'white-space:pre-wrap;word-break:break-word;';
      textDiv.textContent = text;
      div.appendChild(textDiv);
      return;
    }
    if (part.type === 'image') {
      const storedPath = _chatNormalizeStoredPath(part.path || part.url || '');
      const imgUrl = storedPath ? (API_BASE + '/file-raw?path=' + encodeURIComponent(storedPath)) : String(part.url || '');
      const imgWrap = document.createElement('div');
      imgWrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;margin-top:4px;';
      if (part.name) {
        const caption = document.createElement('div');
        caption.style.cssText = `font-size:12px;display:flex;align-items:center;gap:4px;${isUser ? 'color:inherit;' : 'color:var(--fg2);'}`;
        caption.innerHTML = `${lucide('image', 14)} <span>${esc(String(part.name))}</span>`;
        imgWrap.appendChild(caption);
      }
      if (imgUrl) {
        const img = document.createElement('img');
        img.src = imgUrl;
        img.alt = String(part.name || storedPath || 'image');
        img.style.cssText = 'max-width:min(320px, 100%);max-height:220px;border-radius:8px;display:block;cursor:pointer;border:1px solid var(--border);background:var(--ui-bg-control,var(--bg3));';
        if (!window.MeldexChatViewerAssets?.bind?.(img, imgWrap, storedPath)) {
          img.addEventListener('click', () => {
            if (typeof openViewer === 'function') openViewer(imgUrl);
          });
        }
        img.onerror = () => { img.style.display = 'none'; };
        const imageHost = window.MeldexImageLoading?.createHost?.(img, { className: 'chat-message-image-host' });
        imgWrap.appendChild(imageHost || img);
        window.MeldexImageLoading?.track?.(img, { host: imageHost, errorMode: 'silent' });
      }
      div.appendChild(imgWrap);
      return;
    }
    if (part.type === 'document') {
      const storedPath = _chatNormalizeStoredPath(part.path || part.url || '');
      const row = document.createElement('div');
      row.style.cssText = `display:flex;align-items:center;gap:6px;margin-top:4px;font-size:12px;${isUser ? 'color:inherit;' : 'color:var(--fg2);'}`;
      row.innerHTML = `${lucide('fileText', 14)} <span style="text-decoration:underline;cursor:pointer;">${esc(String(part.name || storedPath || 'PDF'))}</span>`;
      row.querySelector('span')?.addEventListener('click', () => {
        if (storedPath && !window.MeldexChatViewerAssets?.open?.(storedPath) && typeof openViewer === 'function') {
          openViewer('/viewer?pdf=' + encodeURIComponent(storedPath));
        }
      });
      div.appendChild(row);
    }
  });
  if (!div.childNodes.length) {
    div.textContent = _chatContentToText(content);
  }
}

function _chatNormalizePath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function _chatSourceFolderValue() {
  return String(_chatState.sourceFolder || '');
}

function _chatWorkspaceIdValue() {
  return String(_chatState.workspaceId || '');
}

function _chatRequireSourceFolder(message = 'フォルダツリーで対象フォルダまたはファイルを選択してください') {
  const sourceFolder = _chatSourceFolderValue();
  const workspaceId = _chatWorkspaceIdValue();
  if (workspaceId) return workspaceId;
  if (sourceFolder) return sourceFolder;
  if (typeof showStatus === 'function') showStatus(message, true);
  const targetBar = document.getElementById('chat-current-target-bar');
  if (targetBar) {
    try { targetBar.scrollIntoView({ block: 'nearest' }); } catch {}
  }
  return '';
}

function _chatSourceQuery() {
  const workspaceId = _chatWorkspaceIdValue();
  if (workspaceId) return 'workspace_id=' + encodeURIComponent(workspaceId);
  const sourceFolder = _chatSourceFolderValue();
  return sourceFolder ? 'source_folder=' + encodeURIComponent(sourceFolder) : '';
}

function _chatApiPath(path) {
  const sourceQuery = _chatSourceQuery();
  if (!sourceQuery) return path;
  return path + (path.includes('?') ? '&' : '?') + sourceQuery;
}

function _chatPostPayload(body = {}) {
  const workspaceId = _chatWorkspaceIdValue();
  if (workspaceId) {
    const hasWorkspace = Object.prototype.hasOwnProperty.call(body || {}, 'workspace_id');
    return { ...body, workspace_id: hasWorkspace ? body.workspace_id : workspaceId };
  }
  const hasSourceFolder = Object.prototype.hasOwnProperty.call(body || {}, 'source_folder');
  return { ...body, source_folder: hasSourceFolder ? body.source_folder : _chatSourceFolderValue() };
}

async function _chatClientApiKeysForRequest() {
  if (!window.MeldexLlmKeys?.getAll) return {};
  return await window.MeldexLlmKeys.getAll();
}

async function _chatKnowledgeAutomationForSave() {
  const manager = window.MeldexKnowledgeAutomationSettings;
  if (!manager?.load || !manager?.hasSaved?.()) return null;
  const settings = manager.load();
  return {
    ...settings,
    api_keys: typeof _chatClientApiKeysForRequest === 'function' ? await _chatClientApiKeysForRequest() : {},
  };
}

async function _chatProviderHasConfiguredKey(provider) {
  const status = await _chatProviderReadyStatus(provider);
  return !!status.configured;
}

function _chatProviderStatusConfigured(status) {
  return !!(status && (status.configured || status.ok));
}

function _chatProviderUnavailableSuffix(provider, status) {
  if (_chatProviderStatusConfigured(status)) return '';
  const message = String(status?.message || '');
  if (provider === 'openrouter') return '（未接続）';
  if (_chatIsCliProvider(provider)) {
    if (message.includes('コマンド')) return '（未検出）';
    if (message.includes('無効')) return '（無効）';
    if (message.includes('読み込め') || message.includes('確認')) return '（確認不可）';
    return '（未設定）';
  }
  if (_chatIsLocalLlmProvider(provider)) {
    if (message.includes('接続先')) return '（接続先確認）';
    if (message.includes('確認')) return '（確認不可）';
    return '（未設定）';
  }
  if (message.includes('確認')) return '（確認不可）';
  return '（APIキー未設定）';
}

function _chatApplyProviderOptionStatus(option, status) {
  if (!option) return;
  const provider = _chatProviderKey(option.value);
  if (!option.dataset.baseLabel) option.dataset.baseLabel = option.textContent.replace(/（(?:APIキー未設定|未設定|未接続|無効|未検出|確認不可|接続先確認)）$/, '');
  const configured = _chatProviderStatusConfigured(status);
  // 一時的な取得失敗で選択まで塞ぐと、選び直して再確認できなくなる。
  // 送信可否は別途 _chatRefreshApiKeyState / 送信前確認で判定する。
  option.disabled = !configured && status?.availabilityUnknown !== true;
  option.setAttribute('aria-disabled', option.disabled ? 'true' : 'false');
  option.title = configured ? '' : (status?.message || '送信設定を確認してください。');
  option.textContent = option.dataset.baseLabel + _chatProviderUnavailableSuffix(provider, status);
}

async function _chatRefreshProviderAvailability(seedStatuses = {}) {
  const select = document.getElementById('chat-provider');
  if (!select) return;
  const refreshToken = Number(_chatState.providerAvailabilityRefreshToken || 0) + 1;
  _chatState.providerAvailabilityRefreshToken = refreshToken;
  const options = Array.from(select.options || []).filter(option => option.value);
  const statuses = {};
  await Promise.all(options.map(async option => {
    const provider = _chatProviderKey(option.value);
    statuses[provider] = seedStatuses[provider] || await _chatProviderReadyStatus(provider);
  }));
  if (refreshToken !== _chatState.providerAvailabilityRefreshToken) return;
  options.forEach(option => _chatApplyProviderOptionStatus(option, statuses[_chatProviderKey(option.value)]));
  const currentStatus = statuses[_chatProviderKey(select.value)];
  select.title = _chatProviderStatusConfigured(currentStatus) ? '' : (currentStatus?.message || '送信設定を確認してください。');
}

async function _chatProviderReadyStatus(provider) {
  const key = _chatProviderKey(provider);
  if (window.MeldexLlmKeys?.isDeviceOnlyProvider?.(key)) {
    try {
      const configured = await window.MeldexLlmKeys.hasProvider(key);
      const action = key === 'openrouter' && window.MeldexOpenRouter?.available()
        ? '「OpenRouterで接続」を選ぶか、OpenRouter APIキーを登録してください。'
        : `${CHAT_PROVIDER_META[key].label}のAPIキーを登録してください。`;
      return { configured, message: configured ? '' : '設定 → AI → AIキーで' + action };
    } catch {
      return { configured: false, message: 'この端末に保存したAPIキーを確認できません。' };
    }
  }
  if (_chatIsCliProvider(key)) return _chatCliProviderReadyStatus(key);
  if (_chatIsLocalLlmProvider(key)) return _chatLocalLlmReadyStatus();
  try {
    if (await window.MeldexLlmKeys?.hasProvider?.(key)) return { configured: true, message: '' };
  } catch {}
  try {
    const cfg = await apiFetch('/chat/config');
    const configured = !!cfg?.providers?.[key]?.configured;
    return {
      configured,
      message: configured ? '' : 'APIキーが未設定です。設定ダイアログのLLMタブで、この端末用のAPIキーを保存してください。',
    };
  } catch {
    return {
      configured: false,
      availabilityUnknown: true,
      message: 'APIキー設定を確認できませんでした。Meldexを再起動してからもう一度試してください。',
    };
  }
}

async function _chatLocalLlmReadyStatus() {
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) {
    return { configured: false, message: 'ローカルLLMはデスクトップ版Meldexから接続できます。' };
  }
  const baseUrl = typeof chatLocalLlmBaseUrl === 'function' ? chatLocalLlmBaseUrl() : '';
  try {
    const parsed = new URL(baseUrl);
    const host = String(parsed.hostname || '').toLowerCase();
    const localHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return {
        configured: false,
        message: 'ローカルLLMの接続先URLを確認してください。',
      };
    }
    if (!localHosts.has(host)) {
      return await apiFetch('/chat/local-llm/connection?base_url=' + encodeURIComponent(baseUrl), { silentError: true });
    }
    return { configured: true, message: '' };
  } catch {
    return {
      configured: false,
      message: 'ローカルLLMの接続先URLを確認してください。',
    };
  }
}

async function _chatCliProviderReadyStatus(provider, config) {
  const key = _chatProviderKey(provider);
  const meta = CHAT_CLI_PROVIDERS[key] || { label: key || 'CLI', command: key || 'CLI' };
  try {
    const cfg = config || await apiFetch('/cli-chat/config', { silentError: true });
    if (cfg?.enabled === false) {
      return { configured: false, message: 'CLIチャット機能が無効です。設定 > LLM > CLIチャットで有効にしてください。' };
    }
    const item = cfg?.providers?.[key];
    if (!item) {
      return { configured: false, message: `${meta.label} のCLIチャット設定が見つかりません。設定 > LLM > CLIチャットで確認してください。` };
    }
    if (item.enabled === false) {
      return { configured: false, message: `${item.label || meta.label} はCLIチャット設定で無効です。` };
    }
    if (item.available === false) {
      const command = item.command || meta.command || key;
      return { configured: false, message: `${item.label || meta.label} のコマンドが見つかりません。${command} をインストールし、Meldexを起動した環境のPATHから実行できるようにしてください。` };
    }
    return { configured: true, message: '' };
  } catch {
    return { configured: false, availabilityUnknown: true, message: 'CLIチャット設定を読み込めませんでした。プロバイダを選び直して再確認してください。' };
  }
}

async function _chatRefreshApiKeyState() {
  const sendBtn = document.getElementById('chat-send-btn');
  const provider = _chatProviderKey(_chatState.provider);
  const refreshToken = Number(_chatState.apiKeyRefreshToken || 0) + 1;
  _chatState.apiKeyRefreshToken = refreshToken;
