/*
 * memo-chat.js — メモチャット（自分ひとりが発言するチャット型メモ）。
 *
 * 画面はチャットパネルと同じ形（アバター・名前・日時つきのフキダシ）。発言は裏側の
 * /api/memo-chat/* が「メモチャット履歴」へ1件1ファイルで保存し、シート「メモチャット」へ
 * トピックを作る。表示は最新の10件だけを読み、上へスクロールすると古い発言を順に読む。
 *
 * 取り消し・やり直し（入力欄の外）は、発言の削除とタグの変更を対象にする。入力欄の中では
 * テキスト・手書きそれぞれの取り消しが働く。
 */
(function () {
  'use strict';

  const PAGE_SIZE = 10;
  const SEARCH_PAGE_SIZE = 30;
  const DRAFT_KEY = 'meldex-memo-chat-draft-v1';
  const ROOM_KEY = 'meldex-memo-chat-room-v1';
  const MAX_FILE_BYTES = 32 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
  const KIND_LABELS = { text: 'テキスト', pen: 'ペン', image: '画像', video: '動画', audio: '音声', file: 'ファイル' };
  const API_BASE = location.protocol === 'file:' ? 'http://127.0.0.1:8765' : '';

  const $ = id => document.getElementById(id);
  const els = {};
  [
    'mcMenuBtn', 'mcMenu', 'mcRoomSelect', 'mcRoomCreateBtn', 'mcUndoBtn', 'mcRedoBtn', 'mcSearchBtn',
    'mcSearchPanel', 'mcSearchFieldHost', 'mcSearchScope', 'mcSearchTag', 'mcSearchKind', 'mcSearchSort',
    'mcSearchSummary', 'mcSearchResults', 'mcTimeline', 'mcTopSentinel', 'mcBottomSentinel', 'mcLoadingOlder',
    'mcLoadingNewer', 'mcMessages', 'mcJumpLatestBtn', 'mcComposerTags', 'mcAttachments', 'mcPenTools',
    'mcColorSwatchBtn', 'mcColorPopover', 'mcColorInput', 'mcOpacityInput', 'mcOpacityValue', 'mcWidthInput',
    'mcPenBtn', 'mcFillBtn', 'mcEraserBtn', 'mcClearDrawingBtn', 'mcCanvas', 'mcVoice', 'mcVoiceStatus',
    'mcVoiceTimer', 'mcVoiceRecordBtn', 'mcVoiceStopBtn', 'mcModeTextBtn', 'mcModePenBtn', 'mcModeVoiceBtn',
    'mcAttachBtn', 'mcTagBtn', 'mcEditor', 'mcSendBtn', 'mcFileInput', 'mcStatus',
  ].forEach(id => { els[id] = $(id); });

  const state = {
    rooms: [],
    roomId: '',
    showArchived: false,
    messages: [],          // 表示中の発言（古い→新しい）
    hasBefore: false,
    hasAfter: false,
    loadingOlder: false,
    loadingNewer: false,
    loadSerial: 0,
    pinBottomUntil: 0,     // 表示直後は画像の読み込みで高さが伸びても最下部に留める
    mode: 'text',
    attachments: [],       // { id, name, mime, size, kind, data, previewUrl }
    composerTags: [],
    clientId: '',
    sending: false,
    draftSaveFailed: false,
    pendingMedia: 0,
    pendingWrites: 0,
    undo: [],
    redo: [],
    tagCatalog: [],
    search: { query: '', offset: 0, nextOffset: null, serial: 0, loading: false },
    recorder: null,
    recordChunks: [],
    recordStart: 0,
    recordTimer: 0,
  };

  // ------------------------------------------------------------------------------
  // 共通
  // ------------------------------------------------------------------------------

  function icon(name, size = 16) {
    return typeof window.lucide === 'function' ? window.lucide(name, size) : '';
  }

  function hydrateIcons(scope = document) {
    scope.querySelectorAll('[data-icon]').forEach(node => {
      if (node.dataset.iconDone === node.dataset.icon) return;
      const svg = icon(node.dataset.icon, node.classList.contains('mc-send') ? 18 : 16);
      if (!svg) return;
      node.insertAdjacentHTML('afterbegin', svg);
      node.dataset.iconDone = node.dataset.icon;
    });
  }

  function esc(value) {
    return window.MeldexEscape?.html ? window.MeldexEscape.html(value) : String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function setStatus(message, isError = false) {
    els.mcStatus.textContent = String(message || '');
    const toast = $('standalone-toast');
    if (!toast || !message) return;
    toast.textContent = String(message);
    toast.classList.toggle('error', !!isError);
    toast.classList.add('visible');
    clearTimeout(setStatus._timer);
    setStatus._timer = setTimeout(() => toast.classList.remove('visible'), isError ? 6000 : 2600);
  }

  // Cloud版・スマホ版はDropboxへ直接読み書きする（memo-chat-cloud.js）。要求の形はパソコン版と同じ。
  const cloud = window.MeldexMemoChatCloud?.isCloud?.() ? window.MeldexMemoChatCloud : null;

  async function api(path, options = {}) {
    if (cloud) {
      const run = cloud.request(path, options);
      if (!options.timeout) return run;
      let timer;
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('時間内に終わりませんでした。通信状態を確認してください')), options.timeout);
      });
      try { return await Promise.race([run, limit]); } finally { clearTimeout(timer); }
    }
    const init = { method: options.method || 'GET', headers: {} };
    if (options.body !== undefined) {
      init.method = options.method || 'POST';
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    if (options.timeout) init.signal = AbortSignal.timeout(options.timeout);
    // 開く要求の受け取りは起動時の読み取り。利用者による変更は応答の読み取りまで保護する。
    if (init.method === 'GET' || path === '/api/memo-chat/open-request/consume') return requestJson(path, init);
    state.pendingWrites++;
    try { return await requestJson(path, init); }
    finally { state.pendingWrites--; }
  }

  async function requestJson(path, init) {
    const response = await fetch(API_BASE + path, init);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || data.detail || response.statusText || '通信に失敗しました');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function query(params) {
    const search = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (Array.isArray(value)) value.forEach(item => item && search.append(key, item));
      else if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
    });
    return search.toString();
  }

  function fileUrl(roomId, rel) {
    if (cloud) return '';
    return `${API_BASE}/api/memo-chat/file?${query({ room: roomId, path: rel })}`;
  }

  // Cloud版の添付は読み込みに時間がかかるため、届いた順に表示へ当てはめる。
  function attachFile(node, prop, roomId, rel, item) {
    if (!cloud) return;
    node.dataset.mcLoading = '1';
    cloud.fileUrl(roomId, rel).then(url => {
      if (item) item.src = url;
      node[prop] = url;
      delete node.dataset.mcLoading;
    }).catch(() => {
      node.dataset.mcLoading = 'error';
      node.title = '添付を読み込めませんでした';
    });
  }

  function newClientId() {
    const bytes = new Uint8Array(10);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function parseTime(value) {
    const date = new Date(String(value || ''));
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function formatDateTime(value) {
    const date = parseTime(value);
    if (!date) return String(value || '');
    return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function formatDay(value) {
    const date = parseTime(value);
    if (!date) return '';
    const week = '日月火水木金土'[date.getDay()];
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日（${week}）`;
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function blobToDataUrl(blob) {
    state.pendingMedia++;
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('ファイルを読み込めませんでした'));
      reader.onabort = () => reject(new Error('読み込みが中断されました'));
      reader.readAsDataURL(blob);
    }).finally(() => { state.pendingMedia--; });
  }

  function currentRoom() {
    return state.rooms.find(room => room.id === state.roomId) || null;
  }

  // ------------------------------------------------------------------------------
  // ルーム
  // ------------------------------------------------------------------------------

  async function loadRooms(preferred) {
    const data = await api('/api/memo-chat/rooms');
    state.rooms = Array.isArray(data.rooms) ? data.rooms : [];
    const saved = preferred || state.roomId || localStorage.getItem(ROOM_KEY) || data.default_room_id;
    const visible = state.rooms.filter(room => state.showArchived || !room.archived || room.id === saved);
    const chosen = visible.find(room => room.id === saved) || visible[0] || state.rooms[0];
    renderRoomSelect(chosen?.id || '');
    return chosen?.id || '';
  }

  function renderRoomSelect(selectedId) {
    els.mcRoomSelect.replaceChildren();
    state.rooms
      .filter(room => state.showArchived || !room.archived || room.id === selectedId)
      .forEach(room => {
        const option = document.createElement('option');
        option.value = room.id;
        option.textContent = room.archived ? `${room.name}（しまったルーム）` : room.name;
        els.mcRoomSelect.appendChild(option);
      });
    els.mcRoomSelect.value = selectedId;
  }

  async function switchRoom(roomId, options = {}) {
    if (!roomId) return;
    // 選択の保存前に送信先を変えると、拒否時に別の会話を表示したままになる。
    try {
      localStorage.setItem(ROOM_KEY, roomId);
    } catch {
      const message = 'ルームの選択を保存できませんでした。空き容量と保存の許可を確認してください。';
      if (!state.roomId) throw new Error(message); // 初回は startLoading の再試行を使う。
      renderRoomSelect(state.roomId);
      updateRoomMenu();
      setStatus(message, true);
      return false;
    }
    state.roomId = roomId;
    renderRoomSelect(roomId);
    updateRoomMenu();
    await loadLatest(options);
    return true;
  }

  function showRoomNameDialog({ title, value = '', confirmLabel, save, afterSave }) {
    if (!window.GBUI?.createModal) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'mc-modal-input';
    input.value = value;
    input.setAttribute('aria-label', 'ルーム名');
    input.maxLength = 80;
    const error = document.createElement('p');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'gb-btn gb-btn-primary';
    ok.textContent = confirmLabel;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'gb-btn';
    cancel.textContent = 'キャンセル';
    let saving = false;
    const modal = window.GBUI.createModal({
      title, body: [input, error], footer: [cancel, ok], variant: 'standard',
      initialFocus: () => input,
      onBeforeClose: () => !saving,
    });
    const submit = async () => {
      if (saving) return;
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      saving = true;
      input.disabled = ok.disabled = cancel.disabled = true;
      error.hidden = true;
      let saved;
      try {
        saved = await save(name);
      } catch (err) {
        setStatus('ルームを保存できませんでした: ' + (err.userMessage || err.message), true);
      } finally {
        saving = false;
        input.disabled = ok.disabled = cancel.disabled = false;
      }
      if (!saved) {
        error.textContent = els.mcStatus.textContent;
        error.hidden = false;
        input.focus();
        return;
      }
      modal.close('ok');
      if (!afterSave) return;
      try { await afterSave(saved); }
      catch (err) { setStatus('ルームの保存後に一覧を表示できませんでした: ' + (err.userMessage || err.message), true); }
    };
    ok.addEventListener('click', submit);
    cancel.addEventListener('click', () => modal.close('cancel'));
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit(); }
    });
    modal.open();
    input.select();
  }

  function createRoom() {
    showRoomNameDialog({
      title: 'ルームを作成', confirmLabel: '作成',
      async save(name) {
        try { return (await api('/api/memo-chat/rooms', { body: { name } })).room; }
        catch (error) {
          setStatus('ルームを作成できませんでした: ' + error.message, true);
          return null;
        }
      },
      async afterSave(room) {
        await loadRooms(room.id);
        if (!await switchRoom(room.id)) {
          setStatus('ルーム「' + room.name + '」は作成済みですが、選択を保存できませんでした。もう一度選択してください。', true);
          return;
        }
        setStatus('ルーム「' + room.name + '」を作成しました');
        // 作成直後に入力欄から発言を書き始められるようにする。
        if (state.mode === 'text') els.mcEditor.focus();
      },
    });
  }

  function renameRoom() {
    const target = currentRoom();
    if (!target) return;
    showRoomNameDialog({
      title: 'ルーム名を変更', value: target.name, confirmLabel: '変更',
      save(name) {
        const room = state.rooms.find(item => item.id === target.id) || target;
        if (name === room.name) return true;
        return applyRoomUpdate(room, { name }, { name: room.name }, 'ルーム名を「' + name + '」にしました');
      },
    });
  }

  async function toggleArchiveRoom() {
    const room = currentRoom();
    if (!room) return;
    const next = !room.archived;
    const updated = await applyRoomUpdate(room, { archived: next }, { archived: !next },
      next ? 'ルーム「' + room.name + '」をしまいました' : 'ルーム「' + room.name + '」を戻しました');
    if (updated && next && !state.showArchived) {
      const fallback = state.rooms.find(item => !item.archived);
      if (fallback) await switchRoom(fallback.id);
    }
  }

  async function applyRoomUpdate(room, changes, inverse, message, { record = true } = {}) {
    try {
      const data = await api('/api/memo-chat/room-update', {
        body: { room_id: room.id, revision: room.revision, ...changes },
      });
      await loadRooms(state.roomId);
      updateRoomMenu();
      if (record) pushHistory({ type: 'room', roomId: room.id, forward: changes, backward: inverse, label: message });
      setStatus(message);
      return data.room;
    } catch (error) {
      setStatus('ルームを変更できませんでした: ' + error.message, true);
      if (error.status === 409) await loadRooms(state.roomId);
      return null;
    }
  }

  function updateRoomMenu() {
    const room = currentRoom();
    const archive = els.mcMenu.querySelector('[data-mc-action="room-archive"]');
    if (archive) {
      archive.lastChild.textContent = room?.archived ? 'このルームを戻す' : 'このルームをしまう';
      archive.disabled = !room || room.id === 'room_main';
    }
    const archived = els.mcMenu.querySelector('[data-mc-action="rooms-archived"]');
    if (archived) archived.lastChild.textContent = state.showArchived ? 'しまったルームを隠す' : 'しまったルームを表示';
  }

  // ------------------------------------------------------------------------------
  // 発言の表示（最新10件 → 上へスクロールで過去を順に読む）
  // ------------------------------------------------------------------------------

  // Only fixed startup stages are exposed to the native release probe.
  function startupStage(stage) {
    if (window.MeldexStandaloneNative && !window.__meldexNativeReady) {
      window.__meldexMemoStartup = stage;
    }
  }

  async function loadLatest({ around = '' } = {}) {
    startupStage('messages');
    const serial = ++state.loadSerial;
    els.mcMessages.replaceChildren();
    state.messages = [];
    state.hasBefore = false;
    state.hasAfter = false;
    showLoading(els.mcLoadingOlder, true);
    try {
      const data = await api('/api/memo-chat/messages?' + query({ room: state.roomId, limit: PAGE_SIZE, around }));
      if (serial !== state.loadSerial) return;
      if (!Array.isArray(data.messages)) throw new Error('発言一覧を取得できませんでした');
      startupStage('render');
      state.messages = data.messages;
      state.hasBefore = !!data.has_before;
      state.hasAfter = !!data.has_after;
      renderAll();
      if (around) {
        scrollToMessage(around, { highlight: true });
      } else {
        scrollToBottom();
      }
      updateJumpLatest();
      // Only the successful current-room render can release the native deferred layer.
      startupStage('paint');
      window.MeldexStandaloneNative?.markReady?.();
    } catch (error) {
      if (serial === state.loadSerial) renderLoadError(error);
    } finally {
      if (serial === state.loadSerial) showLoading(els.mcLoadingOlder, false);
    }
  }

  function renderLoadError(error, retryLoad = loadLatest) {
    const box = document.createElement('div');
    box.className = 'mc-empty';
    box.innerHTML = `<p>発言を読み込めませんでした: ${esc(error.message)}</p>`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'gb-btn';
    retry.textContent = '再試行';
    retry.addEventListener('click', () => retryLoad());
    box.appendChild(retry);
    els.mcMessages.replaceChildren(box);
  }

  function showLoading(node, visible) {
    node.hidden = !visible;
  }

  async function loadOlder() {
    if (state.loadingOlder || !state.hasBefore || !state.messages.length) return;
    state.loadingOlder = true;
    const serial = state.loadSerial;
    showLoading(els.mcLoadingOlder, true);
    const timeline = els.mcTimeline;
    try {
      const data = await api('/api/memo-chat/messages?' + query({
        room: state.roomId, limit: PAGE_SIZE, before: state.messages[0].id,
      }));
      if (serial !== state.loadSerial) return;
      const older = (data.messages || []).filter(message => !state.messages.some(item => item.id === message.id));
      state.hasBefore = !!data.has_before;
      if (!older.length) return;
      // 上へ足しても、見ている発言の位置が動かないようにする。
      const anchorHeight = timeline.scrollHeight - timeline.scrollTop;
      state.messages = older.concat(state.messages);
      renderAll();
      timeline.scrollTop = timeline.scrollHeight - anchorHeight;
    } catch (error) {
      setStatus('過去の発言を読み込めませんでした: ' + error.message, true);
    } finally {
      state.loadingOlder = false;
      showLoading(els.mcLoadingOlder, false);
    }
  }

  async function loadNewer() {
    if (state.loadingNewer || !state.hasAfter || !state.messages.length) return;
    state.loadingNewer = true;
    const serial = state.loadSerial;
    showLoading(els.mcLoadingNewer, true);
    try {
      const data = await api('/api/memo-chat/messages?' + query({
        room: state.roomId, limit: PAGE_SIZE, after: state.messages[state.messages.length - 1].id,
      }));
      if (serial !== state.loadSerial) return;
      const newer = (data.messages || []).filter(message => !state.messages.some(item => item.id === message.id));
      state.hasAfter = !!data.has_after;
      state.messages = state.messages.concat(newer);
      renderAll();
      updateJumpLatest();
    } catch (error) {
      setStatus('新しい発言を読み込めませんでした: ' + error.message, true);
    } finally {
      state.loadingNewer = false;
      showLoading(els.mcLoadingNewer, false);
    }
  }

  // すぐに最下部へ移す。1フレーム待つと、その間に上端の目印が見えて過去の発言を読み込んでしまう。
  function scrollToBottom() {
    const timeline = els.mcTimeline;
    timeline.scrollTop = timeline.scrollHeight;
    state.pinBottomUntil = Date.now() + 3000;
    requestAnimationFrame(() => { keepPinnedToBottom(); updateJumpLatest(); });
  }

  function keepPinnedToBottom() {
    if (Date.now() < state.pinBottomUntil) els.mcTimeline.scrollTop = els.mcTimeline.scrollHeight;
  }

  function scrollToMessage(messageId, { highlight = false } = {}) {
    // 直前の最下部への移動や、遅れて読み込まれた添付でリンク先から離れないようにする。
    state.pinBottomUntil = 0;
    const serial = state.loadSerial;
    requestAnimationFrame(() => {
      if (serial !== state.loadSerial) return;
      const row = els.mcMessages.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
      if (!row) return;
      row.scrollIntoView({ block: 'center' });
      if (highlight) {
        row.classList.add('is-highlighted');
        setTimeout(() => row.classList.remove('is-highlighted'), 2400);
      }
    });
  }

  function updateJumpLatest() {
    const timeline = els.mcTimeline;
    const nearBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 80;
    els.mcJumpLatestBtn.hidden = !(state.hasAfter || !nearBottom);
  }

  // 1件ずつの描画。全件を描き直すのは件数の追加・削除の時だけ（発言の更新は差し替え）。
  function renderAll() {
    const fragment = document.createDocumentFragment();
    if (!state.messages.length) {
      const empty = document.createElement('div');
      empty.className = 'mc-empty';
      empty.innerHTML = `<span class="mc-empty-icon">${icon('messagesSquare', 28)}</span><p>まだ発言はありません</p><p class="mc-empty-hint">下の入力欄にメモを書いて送信してください</p>`;
      fragment.appendChild(empty);
    }
    let lastDay = '';
    state.messages.forEach(message => {
      const day = formatDay(message.created);
      if (day && day !== lastDay) {
        const sep = document.createElement('div');
        sep.className = 'mc-day';
        sep.setAttribute('role', 'separator');
        sep.textContent = day;
        fragment.appendChild(sep);
        lastDay = day;
      }
      fragment.appendChild(buildMessageRow(message));
    });
    els.mcMessages.replaceChildren(fragment);
  }

  function replaceMessage(message) {
    const index = state.messages.findIndex(item => item.id === message.id);
    if (index < 0) return;
    state.messages[index] = message;
    const row = els.mcMessages.querySelector(`[data-message-id="${CSS.escape(message.id)}"]`);
    if (row) row.replaceWith(buildMessageRow(message));
  }

  function buildMessageRow(message) {
    const row = document.createElement('article');
    row.className = 'chat-message-row mc-message-row is-mine';
    row.dataset.messageId = message.id;
    row.setAttribute('aria-label', `${message.author || '自分'} ${formatDateTime(message.created)}`);

    const avatar = document.createElement('span');
    avatar.className = 'mc-avatar';
    const name = message.author || (typeof window.getUsername === 'function' ? window.getUsername() : '') || '自分';
    avatar.innerHTML = typeof window.getUserAvatarHtml === 'function'
      ? window.getUserAvatarHtml(name, 28) : `<span class="mc-avatar-fallback">${esc(name.slice(0, 1))}</span>`;
    row.appendChild(avatar);

    const column = document.createElement('div');
    column.className = 'mc-message-column';
    const meta = document.createElement('div');
    meta.className = 'mc-message-meta';
    meta.innerHTML = `<span class="mc-author">${esc(name)}</span><time datetime="${esc(message.created)}">${esc(formatDateTime(message.created))}</time>`;
    column.appendChild(meta);

    const bubble = document.createElement('div');
    bubble.className = 'chat-message-bubble mc-bubble';
    if (message.html) {
      const body = document.createElement('div');
      body.className = 'mc-bubble-text';
      body.innerHTML = message.html;
      body.querySelectorAll('a[href]').forEach(a => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
      bubble.appendChild(body);
    }
    const media = [];
    if (message.drawing) {
      media.push({ src: fileUrl(message.room_id, message.drawing), rel: message.drawing, kind: 'image', label: '手書き' });
    }
    (message.attachments || []).forEach(item => {
      if (item.kind === 'image' || item.kind === 'video') {
        media.push({ src: fileUrl(message.room_id, item.file), rel: item.file, kind: item.kind, label: item.name });
      }
    });
    if (media.length) {
      const grid = document.createElement('div');
      grid.className = 'mc-media-grid';
      media.forEach((item, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mc-media';
        button.title = item.label + 'を拡大';
        button.setAttribute('aria-label', item.label + 'を拡大');
        const node = document.createElement(item.kind === 'video' ? 'video' : 'img');
        if (item.src) node.src = item.src;
        else attachFile(node, 'src', message.room_id, item.rel, item);
        node.loading = 'lazy';
        if (item.kind === 'video') { node.muted = true; node.preload = 'metadata'; node.playsInline = true; }
        else node.alt = item.label;
        button.appendChild(node);
        button.addEventListener('click', () => {
          if (window.MeldexMediaLightbox?.open) {
            window.MeldexMediaLightbox.open({ items: media, index, returnFocus: button });
          }
        });
        grid.appendChild(button);
      });
      bubble.appendChild(grid);
    }
    (message.attachments || []).filter(item => item.kind === 'audio').forEach(item => {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';
      const audioUrl = fileUrl(message.room_id, item.file);
      if (audioUrl) audio.src = audioUrl;
      else attachFile(audio, 'src', message.room_id, item.file);
      audio.className = 'mc-audio';
      audio.setAttribute('aria-label', item.name);
      bubble.appendChild(audio);
    });
    (message.attachments || []).filter(item => item.kind === 'file').forEach(item => {
      const link = document.createElement('a');
      link.className = 'mc-file';
      const linkUrl = fileUrl(message.room_id, item.file);
      if (linkUrl) link.href = linkUrl;
      else attachFile(link, 'href', message.room_id, item.file);
      link.download = item.name;
      link.innerHTML = `${icon('fileText', 16)}<span class="mc-file-name">${esc(item.name)}</span><span class="mc-file-size">${esc(formatSize(item.size))}</span>`;
      bubble.appendChild(link);
    });
    column.appendChild(bubble);

    const footer = document.createElement('div');
    footer.className = 'mc-message-footer';
    const tags = document.createElement('div');
    tags.className = 'mc-tags';
    (message.tags || []).forEach(tag => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'mc-tag';
      chip.textContent = tag;
      chip.title = `タグ「${tag}」で絞り込む`;
      chip.addEventListener('click', () => openSearchWithTag(tag));
      tags.appendChild(chip);
    });
    const tagButton = document.createElement('button');
    tagButton.type = 'button';
    tagButton.className = 'mc-tag-add';
    tagButton.title = 'タグを編集';
    tagButton.setAttribute('aria-label', 'タグを編集');
    tagButton.innerHTML = icon('tag', 13) + (message.tags?.length ? '' : '<span>タグ</span>');
    tagButton.addEventListener('click', () => editMessageTags(message, tagButton));
    tags.appendChild(tagButton);
    footer.appendChild(tags);

    const actions = document.createElement('div');
    actions.className = 'mc-message-actions';
    const topicButton = document.createElement('button');
    topicButton.type = 'button';
    topicButton.className = 'mc-topic-link';
    if (message.topic?.status === 'created') {
      topicButton.innerHTML = icon('externalLink', 13) + '<span>トピックを開く</span>';
      topicButton.title = 'Meldex本体でトピックを開く（移動していても探して開きます）';
      topicButton.addEventListener('click', () => openTopic(message));
    } else {
      topicButton.innerHTML = icon('refreshCw', 13) + '<span>トピック未作成</span>';
      topicButton.title = 'シート「メモチャット」のトピックを作れませんでした。押すと作り直します';
      topicButton.classList.add('is-pending');
      topicButton.addEventListener('click', () => retryTopics());
    }
    actions.appendChild(topicButton);
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'mc-more';
    more.title = '発言の操作';
    more.setAttribute('aria-label', '発言の操作');
    more.setAttribute('aria-haspopup', 'menu');
    more.innerHTML = icon('ellipsis', 15);
    more.addEventListener('click', event => showMessageMenu(event, message, more));
    actions.appendChild(more);
    footer.appendChild(actions);
    column.appendChild(footer);
    row.appendChild(column);

    row.addEventListener('contextmenu', event => {
      if (event.target.closest('a, audio, video')) return;
      event.preventDefault();
      showMessageMenu(event, message, null);
    });
    return row;
  }

  // ------------------------------------------------------------------------------
  // 発言のメニュー・タグ・削除・トピック
  // ------------------------------------------------------------------------------

  let openMenu = null;

  function closeMenus() {
    if (openMenu) { openMenu.remove(); openMenu = null; }
    if (!els.mcMenu.hidden) {
      els.mcMenu.hidden = true;
      els.mcMenuBtn.setAttribute('aria-expanded', 'false');
    }
  }

  function placePopup(popup, anchor, event) {
    document.body.appendChild(popup);
    const rect = anchor ? anchor.getBoundingClientRect()
      : { left: event.clientX, right: event.clientX, top: event.clientY, bottom: event.clientY, width: 0, height: 0 };
    if (typeof window.positionPopup === 'function') {
      window.positionPopup(popup, rect, { placement: 'bottom-start' });
    } else {
      popup.style.left = Math.min(rect.left, innerWidth - popup.offsetWidth - 8) + 'px';
      popup.style.top = Math.min(rect.bottom + 4, innerHeight - popup.offsetHeight - 8) + 'px';
    }
  }

  function showMessageMenu(event, message, anchor) {
    closeMenus();
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu mc-popup-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '発言の操作');
    const add = (iconName, label, action, options = {}) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'gb-context-menu-item' + (options.danger ? ' is-danger' : '');
      item.setAttribute('role', 'menuitem');
      item.innerHTML = `${icon(iconName, 15)}<span>${esc(label)}</span>`;
      item.disabled = !!options.disabled;
      item.addEventListener('click', () => { closeMenus(); action(); });
      menu.appendChild(item);
    };
    add('copy', 'テキストをコピー', () => copyText(message.text || ''), { disabled: !message.text });
    add('tags', 'タグを編集', () => editMessageTags(message, anchor || els.mcMessages.querySelector(`[data-message-id="${CSS.escape(message.id)}"] .mc-tag-add`)));
    add('externalLink', 'トピックを開く', () => openTopic(message), { disabled: message.topic?.status !== 'created' });
    const sep = document.createElement('div');
    sep.className = 'gb-context-menu-sep';
    menu.appendChild(sep);
    add('trash2', '発言を削除', () => deleteMessage(message), { danger: true });
    openMenu = menu;
    placePopup(menu, anchor, event);
    menu.querySelector('button:not([disabled])')?.focus();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('テキストをコピーしました');
    } catch {
      setStatus('コピーできませんでした', true);
    }
  }

  async function loadTagCatalog() {
    const names = new Map();
    try {
      const data = await api('/api/memo-chat/tags');
      (data.tags || []).forEach(tag => names.set(tag.name, { name: tag.name, count: tag.count, source: 'memo' }));
    } catch {}
    try {
      const data = await api('/api/global-tags');
      (data.tags || []).forEach(tag => {
        const name = String(tag?.name || '').trim();
        if (name && !names.has(name)) names.set(name, { name, count: 0, source: 'common', color: tag.color || '' });
      });
    } catch {}
    state.tagCatalog = Array.from(names.values());
    renderSearchTagOptions();
    return state.tagCatalog;
  }

  function renderSearchTagOptions() {
    const current = els.mcSearchTag.value;
    els.mcSearchTag.replaceChildren(new Option('すべてのタグ', ''));
    state.tagCatalog.filter(tag => tag.source === 'memo').forEach(tag => {
      els.mcSearchTag.appendChild(new Option(`${tag.name}（${tag.count}）`, tag.name));
    });
    els.mcSearchTag.value = Array.from(els.mcSearchTag.options).some(o => o.value === current) ? current : '';
  }

  // タグの選択ポップアップ（候補を押して付け外し・入力で新しいタグ）。結果は配列で返す。
  function pickTags(anchor, initial, title) {
    return new Promise(resolve => {
      closeMenus();
      let selected = [...initial];
      const popup = document.createElement('div');
      popup.className = 'gb-context-menu mc-tag-popup';
      popup.setAttribute('role', 'dialog');
      popup.setAttribute('aria-label', title);
      const heading = document.createElement('div');
      heading.className = 'mc-tag-popup-title';
      heading.textContent = title;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'mc-tag-input';
      input.placeholder = 'タグを入力してEnter';
      input.setAttribute('aria-label', '新しいタグ');
      const chips = document.createElement('div');
      chips.className = 'mc-tag-popup-chips';
      const done = document.createElement('button');
      done.type = 'button';
      done.className = 'gb-btn gb-btn-primary mc-tag-done';
      done.textContent = '決定';
      popup.append(heading, input, chips, done);

      function render() {
        chips.replaceChildren();
        const filter = input.value.trim().toLowerCase();
        const names = Array.from(new Set([...selected, ...state.tagCatalog.map(tag => tag.name)]))
          .filter(name => !filter || name.toLowerCase().includes(filter)).slice(0, 60);
        names.forEach(name => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'mc-tag' + (selected.includes(name) ? ' is-selected' : '');
          chip.setAttribute('aria-pressed', selected.includes(name) ? 'true' : 'false');
          chip.textContent = name;
          chip.addEventListener('click', () => {
            selected = selected.includes(name) ? selected.filter(t => t !== name) : [...selected, name];
            render();
          });
          chips.appendChild(chip);
        });
        if (!names.length) {
          const hint = document.createElement('span');
          hint.className = 'mc-tag-popup-hint';
          hint.textContent = filter ? 'Enterで新しいタグとして追加します' : 'タグはまだありません';
          chips.appendChild(hint);
        }
      }

      let finished = false;
      function finish(value) {
        if (finished) return;
        finished = true;
        popup.remove();
        document.removeEventListener('pointerdown', outside, true);
        document.removeEventListener('keydown', onKey, true);
        if (openMenu === popup) openMenu = null;
        resolve(value);
        anchor?.focus?.();
      }
      function outside(event) { if (!popup.contains(event.target)) finish(selected); }
      function onKey(event) {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(null); }
      }
      input.addEventListener('input', render);
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          const name = input.value.trim().replace(/^#/, '');
          if (name && !selected.includes(name)) selected.push(name);
          if (name && !state.tagCatalog.some(tag => tag.name === name)) state.tagCatalog.push({ name, count: 0, source: 'memo' });
          input.value = '';
          render();
        }
      });
      done.addEventListener('click', () => finish(selected));
      render();
      openMenu = popup;
      placePopup(popup, anchor, null);
      setTimeout(() => {
        document.addEventListener('pointerdown', outside, true);
        document.addEventListener('keydown', onKey, true);
        input.focus();
      }, 0);
      loadTagCatalog().then(() => { if (!finished) render(); });
    });
  }

  async function editMessageTags(message, anchor) {
    const before = [...(message.tags || [])];
    const next = await pickTags(anchor, before, 'タグを編集');
    if (!next || JSON.stringify(next) === JSON.stringify(before)) return;
    const updated = await saveTags(message, next);
    if (updated) pushHistory({ type: 'tags', roomId: message.room_id, messageId: message.id, forward: next, backward: before, label: 'タグの変更' });
  }

  async function saveTags(message, tags) {
    const current = state.messages.find(item => item.id === message.id) || message;
    try {
      const data = await api('/api/memo-chat/message-tags', {
        body: { room_id: current.room_id, message_id: current.id, tags, revision: current.revision },
      });
      replaceMessage(data.message);
      setStatus('タグを保存しました');
      loadTagCatalog();
      return data.message;
    } catch (error) {
      setStatus('タグを保存できませんでした: ' + error.message, true);
      if (error.status === 409) await refreshMessage(current);
      return null;
    }
  }

  async function refreshMessage(message) {
    try {
      const data = await api('/api/memo-chat/message?' + query({ room: message.room_id, id: message.id }));
      if (data.message.deleted) {
        state.messages = state.messages.filter(item => item.id !== message.id);
        renderAll();
      } else {
        replaceMessage(data.message);
      }
      return data.message;
    } catch {
      return null;
    }
  }

  async function deleteMessage(message, { record = true } = {}) {
    const current = state.messages.find(item => item.id === message.id) || message;
    try {
      await api('/api/memo-chat/message-delete', {
        body: { room_id: current.room_id, message_id: current.id, deleted: true, revision: current.revision },
      });
      state.messages = state.messages.filter(item => item.id !== current.id);
      renderAll();
      if (record) pushHistory({ type: 'delete', roomId: current.room_id, messageId: current.id, label: '発言の削除' });
      setStatus(record ? '発言を削除しました（元に戻すで復元できます）' : '発言を削除しました');
      return true;
    } catch (error) {
      setStatus('発言を削除できませんでした: ' + error.message, true);
      if (error.status === 409) await refreshMessage(current);
      return false;
    }
  }

  async function restoreMessage(roomId, messageId) {
    try {
      const data = await api('/api/memo-chat/message-delete', {
        body: { room_id: roomId, message_id: messageId, deleted: false },
      });
      if (roomId === state.roomId) await loadLatest({ around: messageId });
      setStatus('発言を元に戻しました');
      return data.message;
    } catch (error) {
      setStatus('発言を元に戻せませんでした: ' + error.message, true);
      return null;
    }
  }

  async function openTopic(message) {
    setStatus('トピックを探しています...');
    try {
      const data = await api('/api/memo-chat/open-topic', {
        body: { room_id: message.room_id, message_id: message.id }, timeout: 120000,
      });
      const where = data.located?.kind === 'board' ? 'ボード' : 'シート';
      if (data.url) {
        // Cloud版は本体の画面を別のタブで開く（押した操作のうちに開かないとブロックされる端末がある）。
        const opened = window.open(data.url, '_blank');
        if (!opened) location.href = data.url;
        else { try { opened.opener = null; } catch {} }
      }
      setStatus(`Meldex本体で${where}のトピックを開きました`);
    } catch (error) {
      setStatus(error.message, true);
    }
  }

  async function retryTopics() {
    try {
      const data = await api('/api/memo-chat/topic-retry', { body: { room_id: state.roomId } });
      setStatus(data.pending ? `トピックを${data.created}件作り直しました（${data.pending}件は作れませんでした）`
        : `トピックを${data.created}件作り直しました`, !!data.pending);
      await reloadVisible();
    } catch (error) {
      setStatus('トピックを作り直せませんでした: ' + error.message, true);
    }
  }

  async function reloadVisible() {
    const anchor = state.messages[state.messages.length - 1]?.id;
    if (!anchor || !state.hasAfter) await loadLatest();
    else await loadLatest({ around: anchor });
  }

  // ------------------------------------------------------------------------------
  // 取り消し・やり直し（発言の削除・タグの変更・ルームの変更）
  // ------------------------------------------------------------------------------

  function pushHistory(entry) {
    state.undo.push(entry);
    if (state.undo.length > 100) state.undo.shift();
    state.redo = [];
    updateHistoryButtons();
  }

  function editorFocused() {
    const active = document.activeElement;
    return !!active && (els.mcEditor.contains(active) || active === els.mcCanvas
      || active.matches?.('input, textarea, select, [contenteditable="true"]'));
  }

  function composerController() {
    return state.mode === 'pen' ? drawing : editor;
  }

  function updateHistoryButtons() {
    const composer = composerController()?.state?.() || {};
    const inComposer = editorFocused() || state.mode === 'pen';
    els.mcUndoBtn.disabled = !(inComposer ? composer.canUndo : state.undo.length) && !state.undo.length;
    els.mcRedoBtn.disabled = !(inComposer ? composer.canRedo : state.redo.length) && !state.redo.length;
  }

  async function runHistory(direction) {
    // 入力欄に取り消せる編集がある時は入力欄を優先する（チャットパネルの入力欄と同じ感覚）。
    const composer = composerController();
    const composerState = composer?.state?.() || {};
    if ((editorFocused() || state.mode === 'pen') && (direction === 'undo' ? composerState.canUndo : composerState.canRedo)) {
      composer[direction]();
      updateHistoryButtons();
      return;
    }
    const stack = direction === 'undo' ? state.undo : state.redo;
    const entry = stack.pop();
    if (!entry) { updateHistoryButtons(); return; }
    let ok = false;
    if (entry.type === 'delete') {
      ok = direction === 'undo'
        ? !!(await restoreMessage(entry.roomId, entry.messageId))
        : await deleteMessage({ id: entry.messageId, room_id: entry.roomId }, { record: false });
    } else if (entry.type === 'tags') {
      const message = state.messages.find(item => item.id === entry.messageId)
        || (await api('/api/memo-chat/message?' + query({ room: entry.roomId, id: entry.messageId })).catch(() => null))?.message;
      if (message) ok = !!(await saveTags(message, direction === 'undo' ? entry.backward : entry.forward));
    } else if (entry.type === 'room') {
      const room = state.rooms.find(item => item.id === entry.roomId);
      if (room) ok = !!(await applyRoomUpdate(room, direction === 'undo' ? entry.backward : entry.forward, null,
        `${entry.label}を${direction === 'undo' ? '元に戻しました' : 'やり直しました'}`, { record: false }));
    }
    if (ok) (direction === 'undo' ? state.redo : state.undo).push(entry);
    else stack.push(entry);
    updateHistoryButtons();
  }

  // ------------------------------------------------------------------------------
  // 入力欄（テキスト・ペン・録音・添付・タグ）
  // ------------------------------------------------------------------------------

  let editor = null;
  let drawing = null;

  function setMode(mode) {
    if (state.recorder && mode !== 'voice') stopRecording();
    state.mode = mode;
    const map = { text: els.mcModeTextBtn, pen: els.mcModePenBtn, voice: els.mcModeVoiceBtn };
    Object.entries(map).forEach(([key, button]) => {
      button.classList.toggle('is-active', key === mode);
      button.setAttribute('aria-pressed', key === mode ? 'true' : 'false');
    });
    els.mcPenTools.hidden = mode !== 'pen';
    els.mcCanvas.hidden = mode !== 'pen';
    els.mcVoice.hidden = mode !== 'voice';
    editor?.setActive(mode !== 'pen');
    drawing?.setActive(mode === 'pen');
    if (mode === 'pen') requestAnimationFrame(() => drawing?.resize());
    if (mode === 'text') els.mcEditor.focus();
    updateHistoryButtons();
  }

  function renderComposerTags() {
    els.mcComposerTags.replaceChildren();
    state.composerTags.forEach(tag => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'mc-tag is-selected';
      chip.textContent = tag;
      chip.title = `タグ「${tag}」を外す`;
      chip.setAttribute('aria-label', `タグ「${tag}」を外す`);
      chip.addEventListener('click', () => {
        state.composerTags = state.composerTags.filter(item => item !== tag);
        renderComposerTags();
        saveDraft();
      });
      els.mcComposerTags.appendChild(chip);
    });
    els.mcComposerTags.hidden = !state.composerTags.length;
  }

  async function editComposerTags() {
    const next = await pickTags(els.mcTagBtn, state.composerTags, '次の発言のタグ');
    if (!next) return;
    state.composerTags = next;
    renderComposerTags();
    saveDraft();
  }

  function attachmentKind(mime) {
    if (/^image\/(png|jpeg|webp|gif|avif|heic|heif|bmp)$/.test(mime)) return 'image';
    if (/^video\//.test(mime)) return 'video';
    if (/^audio\//.test(mime)) return 'audio';
    return 'file';
  }

  async function addFiles(files, kindOverride = '') {
    const list = Array.from(files || []);
    if (!list.length) return;
    const total = state.attachments.reduce((sum, item) => sum + item.size, 0) + list.reduce((sum, file) => sum + file.size, 0);
    if (list.some(file => file.size > MAX_FILE_BYTES) || total > MAX_TOTAL_BYTES) {
      setStatus('添付は1件32MB、合計64MB以内にしてください', true);
      return;
    }
    if (state.attachments.length + list.length > 20) {
      setStatus('添付は20件までにしてください', true);
      return;
    }
    setStatus('ファイルを読み込み中...');
    for (const file of list) {
      try {
        const mime = String(file.type || 'application/octet-stream').toLowerCase();
        const data = await blobToDataUrl(file);
        state.attachments.push({
          id: newClientId(), name: file.name || (kindOverride === 'audio' ? '録音.webm' : 'ファイル'),
          mime, size: file.size, kind: kindOverride || attachmentKind(mime), data,
          previewUrl: URL.createObjectURL(file),
        });
      } catch (error) {
        setStatus('ファイルを読み込めませんでした: ' + error.message, true);
      }
    }
    renderAttachments();
    setStatus('');
  }

  function renderAttachments() {
    els.mcAttachments.replaceChildren();
    state.attachments.forEach(item => {
      const chip = document.createElement('div');
      chip.className = 'mc-attachment';
      if (item.kind === 'image') {
        const img = document.createElement('img');
        img.src = item.previewUrl;
        img.alt = item.name;
        chip.appendChild(img);
      } else {
        chip.insertAdjacentHTML('beforeend', icon(item.kind === 'audio' ? 'mic' : item.kind === 'video' ? 'video' : 'file', 16));
      }
      const label = document.createElement('span');
      label.className = 'mc-attachment-name';
      label.textContent = `${item.name}（${formatSize(item.size)}）`;
      chip.appendChild(label);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'mc-attachment-remove';
      remove.title = '添付を外す';
      remove.setAttribute('aria-label', `${item.name}の添付を外す`);
      remove.innerHTML = icon('x', 13);
      remove.addEventListener('click', () => {
        URL.revokeObjectURL(item.previewUrl);
        state.attachments = state.attachments.filter(other => other.id !== item.id);
        renderAttachments();
      });
      chip.appendChild(remove);
      els.mcAttachments.appendChild(chip);
    });
    els.mcAttachments.hidden = !state.attachments.length;
  }

  async function startRecording() {
    if (state.recorder) return;
    if (!(window.MediaRecorder && navigator.mediaDevices?.getUserMedia)) {
      els.mcVoiceStatus.textContent = 'この環境では録音を利用できません';
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      els.mcVoiceStatus.textContent = 'マイクを利用できません';
      return;
    }
    const recorder = new MediaRecorder(stream);
    state.recordChunks = [];
    recorder.ondataavailable = event => { if (event.data?.size) state.recordChunks.push(event.data); };
    recorder.onstop = () => {
      state.pendingMedia--;
      stream.getTracks().forEach(track => track.stop());
      const type = recorder.mimeType || 'audio/webm';
      const blob = new Blob(state.recordChunks, { type });
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      const stamp = new Date();
      const name = `録音_${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.${ext}`;
      if (blob.size) addFiles([new File([blob], name, { type: type.split(';')[0] })], 'audio');
      els.mcVoiceStatus.textContent = '録音を添付しました';
    };
    state.recorder = recorder;
    recorder.start(1000);
    state.pendingMedia++; // stop() の後も、onstop で添付に変わるまでは録音を保護する。
    state.recordStart = Date.now();
    clearInterval(state.recordTimer);
    state.recordTimer = setInterval(() => {
      const seconds = Math.floor((Date.now() - state.recordStart) / 1000);
      els.mcVoiceTimer.textContent = `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
    }, 500);
    els.mcVoiceStatus.textContent = '録音中...';
    els.mcVoiceRecordBtn.hidden = true;
    els.mcVoiceStopBtn.hidden = false;
  }

  function stopRecording() {
    clearInterval(state.recordTimer);
    const recorder = state.recorder;
    state.recorder = null;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    els.mcVoiceRecordBtn.hidden = false;
    els.mcVoiceStopBtn.hidden = true;
    els.mcVoiceTimer.textContent = '00:00';
  }

  function saveDraft() {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({
        html: els.mcEditor.innerHTML, tags: state.composerTags, clientId: state.clientId, roomId: state.roomId,
      }));
      state.draftSaveFailed = false;
    } catch { state.draftSaveFailed = true; }
  }

  // 本文とタグだけが下書きに残る。添付と手書きは送信か明示的な取り消しまで閉じない。
  function installCloseGuard() {
    const guard = window.MeldexStandaloneCloseGuard;
    if (cloud || !guard) return;
    let composing = false;
    let penPointer = null;
    els.mcEditor.addEventListener('compositionstart', () => { composing = true; });
    els.mcEditor.addEventListener('compositionend', () => { composing = false; saveDraft(); });
    els.mcCanvas.addEventListener('gotpointercapture', event => { penPointer = event.pointerId; });
    els.mcCanvas.addEventListener('lostpointercapture', event => {
      if (penPointer === event.pointerId) penPointer = null;
    });

    function closeReason() {
      if (state.sending || state.pendingWrites) return '保存が終わるまでお待ちください';
      if (composing) return '入力中の文字を確定してください';
      if (state.recorder) return '録音を停止してください';
      if (state.pendingMedia) return '添付の読み込みが終わるまでお待ちください';
      if (penPointer !== null || drawing.hasDrawing()) return '手書きを送信するか消してから閉じてください';
      if (state.attachments.length) return '添付を送信するか外してから閉じてください';
      if (state.draftSaveFailed) return '下書きを保存できませんでした。内容を控えてから再試行してください';
      return '';
    }
    guard.register({
      appId: 'memo-chat',
      getCloseState() {
        const message = closeReason();
        return { shouldWarn: !!message, message, failed: state.draftSaveFailed, hasFinalDestination: false };
      },
      prepareClose() {
        if (state.draftSaveFailed) saveDraft();
        const message = closeReason();
        if (message) setStatus(message, true);
        return !message;
      },
    });
  }

  function readDraft() {
    try {
      return JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function restoreDraft() {
    try {
      const draft = readDraft();
      if (draft.html) els.mcEditor.innerHTML = draft.html;
      if (Array.isArray(draft.tags)) state.composerTags = draft.tags.map(String);
      state.clientId = /^[a-f0-9]{20}$/.test(draft.clientId || '') ? draft.clientId : newClientId();
    } catch {
      state.clientId = newClientId();
    }
  }

  function composerHasContent() {
    return editor.hasContent() || drawing.hasDrawing() || state.attachments.length > 0;
  }

  async function send() {
    if (state.sending) return;
    if (state.recorder) { stopRecording(); await new Promise(resolve => setTimeout(resolve, 150)); }
    await editor.flush?.();
    await drawing.flush?.();
    if (!composerHasContent()) {
      setStatus('発言の内容がありません', true);
      return;
    }
    state.sending = true;
    els.mcSendBtn.disabled = true;
    const payload = {
      room_id: state.roomId,
      client_id: state.clientId,
      html: editor.getHtml(),
      text: els.mcEditor.innerText.trim(),
      drawing_png: drawing.hasDrawing() ? drawing.toDataURL() : '',
      attachments: state.attachments.map(item => ({ name: item.name, mime: item.mime, kind: item.kind, data: item.data })),
      tags: state.composerTags,
    };
    setStatus('送信中...');
    try {
      const data = await api('/api/memo-chat/messages', { body: payload, timeout: 180000 });
      // 送信できたら入力欄を空にする（同じ送信IDを使い回さない）。
      editor.reset('');
      drawing.reset('');
      state.attachments.forEach(item => URL.revokeObjectURL(item.previewUrl));
      state.attachments = [];
      renderAttachments();
      state.clientId = newClientId();
      saveDraft();
      if (state.hasAfter) {
        await loadLatest();
      } else if (!state.messages.some(item => item.id === data.message.id)) {
        state.messages.push(data.message);
        renderAll();
        scrollToBottom();
      }
      if (data.topic && data.topic.status !== 'created') {
        setStatus('発言を保存しました（シートのトピックは作れませんでした。あとで作り直せます）', true);
      } else {
        setStatus('発言を保存しました');
      }
      if (payload.tags.length) loadTagCatalog();
      if (state.mode === 'text') els.mcEditor.focus();
    } catch (error) {
      // 入力は消さずに残す。同じ送信IDで再送すると二重にならない。
      setStatus('送信できませんでした。入力は残してあります: ' + error.message, true);
    } finally {
      state.sending = false;
      els.mcSendBtn.disabled = false;
      updateHistoryButtons();
    }
  }

  // ------------------------------------------------------------------------------
  // 検索・絞り込み・並べ替え
  // ------------------------------------------------------------------------------

  let searchField = null;
  let searchTimer = 0;

  function toggleSearch(force) {
    const open = typeof force === 'boolean' ? force : els.mcSearchPanel.hidden;
    els.mcSearchPanel.hidden = !open;
    els.mcSearchBtn.setAttribute('aria-pressed', open ? 'true' : 'false');
    els.mcSearchBtn.classList.toggle('is-active', open);
    if (open) {
      loadTagCatalog();
      runSearch();
      searchField?.focus();
    }
  }

  function openSearchWithTag(tag) {
    toggleSearch(true);
    renderSearchTagOptions();
    if (!Array.from(els.mcSearchTag.options).some(option => option.value === tag)) {
      els.mcSearchTag.appendChild(new Option(tag, tag));
    }
    els.mcSearchTag.value = tag;
    runSearch();
  }

  function searchParams(offset) {
    return {
      q: searchField ? searchField.getValue() : '',
      room: els.mcSearchScope.value === 'room' ? state.roomId : '',
      tag: els.mcSearchTag.value ? [els.mcSearchTag.value] : [],
      kind: els.mcSearchKind.value ? [els.mcSearchKind.value] : [],
      sort: els.mcSearchSort.value,
      offset,
      limit: SEARCH_PAGE_SIZE,
    };
  }

  async function runSearch({ append = false } = {}) {
    const serial = append ? state.search.serial : ++state.search.serial;
    const offset = append ? state.search.nextOffset : 0;
    if (append && (offset === null || state.search.loading)) return;
    state.search.loading = true;
    if (!append) {
      els.mcSearchResults.replaceChildren();
      els.mcSearchSummary.textContent = '読み込み中...';
    }
    try {
      const data = await api('/api/memo-chat/search?' + query(searchParams(offset)));
      if (serial !== state.search.serial) return;
      state.search.nextOffset = data.next_offset;
      els.mcSearchSummary.textContent = data.total ? `${data.total}件` : '見つかりませんでした';
      (data.messages || []).forEach(message => els.mcSearchResults.appendChild(buildSearchResult(message)));
    } catch (error) {
      if (serial === state.search.serial) els.mcSearchSummary.textContent = '検索できませんでした: ' + error.message;
    } finally {
      if (serial === state.search.serial) state.search.loading = false;
    }
  }

  function buildSearchResult(message) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'mc-search-result';
    item.setAttribute('role', 'listitem');
    const kinds = (message.kinds || []).map(kind => KIND_LABELS[kind] || kind).join('・');
    const text = String(message.text || '').replace(/\s+/g, ' ').slice(0, 140)
      || (message.attachments || []).map(a => a.name).join('、') || kinds;
    item.innerHTML = `<span class="mc-search-result-meta">${esc(formatDateTime(message.created))}`
      + `${els.mcSearchScope.value === 'all' && message.room_name ? `<span class="mc-search-room">${esc(message.room_name)}</span>` : ''}`
      + `${kinds ? `<span class="mc-search-kinds">${esc(kinds)}</span>` : ''}</span>`
      + `<span class="mc-search-result-text">${esc(text)}</span>`
      + (message.tags?.length ? `<span class="mc-search-result-tags">${message.tags.map(t => `<span class="mc-tag">${esc(t)}</span>`).join('')}</span>` : '');
    item.addEventListener('click', async () => {
      if (message.room_id !== state.roomId) {
        await switchRoom(message.room_id, { around: message.id });
      } else {
        const loaded = state.messages.some(m => m.id === message.id);
        if (loaded) scrollToMessage(message.id, { highlight: true });
        else await loadLatest({ around: message.id });
      }
    });
    return item;
  }

  // ------------------------------------------------------------------------------
  // トピックのリンクから開く要求（本体 → メモチャット）
  // ------------------------------------------------------------------------------

  // Cloud版は本体のリンクから ?room=…&message=… 付きで開かれる。一度だけ受け取ってURLから消す。
  function takeUrlOpenRequest() {
    const params = new URLSearchParams(location.search);
    const room = params.get('room') || '';
    const message = params.get('message') || '';
    if (!/^[\w-]{1,64}$/.test(room) || !/^[\w-]{1,64}$/.test(message)) return null;
    params.delete('room');
    params.delete('message');
    const rest = params.toString();
    try { history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash); } catch {}
    return { room_id: room, message_id: message };
  }

  let consuming = false;
  async function consumeOpenRequest() {
    if (consuming) return;
    consuming = true;
    try {
      const data = cloud ? { request: takeUrlOpenRequest() } : await api('/api/memo-chat/open-request/consume', { body: {} });
      const request = data.request;
      if (!request) return;
      if (!state.rooms.some(room => room.id === request.room_id)) await loadRooms(request.room_id);
      if (request.room_id !== state.roomId) await switchRoom(request.room_id, { around: request.message_id });
      else await loadLatest({ around: request.message_id });
    } catch {
      // 要求が無い・読めない時は何もしない。
    } finally {
      consuming = false;
    }
  }

  // ------------------------------------------------------------------------------
  // 初期化
  // ------------------------------------------------------------------------------

  function touchFirst() {
    return window.matchMedia?.('(pointer: coarse)')?.matches === true && window.matchMedia?.('(hover: none)')?.matches === true;
  }

  function bindEvents() {
    els.mcRoomSelect.addEventListener('change', () => switchRoom(els.mcRoomSelect.value));
    els.mcRoomCreateBtn.addEventListener('click', createRoom);
    els.mcMenuBtn.addEventListener('click', event => {
      event.stopPropagation();
      const open = els.mcMenu.hidden;
      closeMenus();
      if (!open) return;
      updateRoomMenu();
      els.mcMenu.hidden = false;
      els.mcMenuBtn.setAttribute('aria-expanded', 'true');
      els.mcMenu.querySelector('button:not([disabled])')?.focus();
    });
    els.mcMenu.addEventListener('click', async event => {
      const button = event.target.closest('[data-mc-action]');
      if (!button) return;
      closeMenus();
      const action = button.dataset.mcAction;
      if (action === 'room-create') await createRoom();
      else if (action === 'room-rename') await renameRoom();
      else if (action === 'room-archive') await toggleArchiveRoom();
      else if (action === 'rooms-archived') {
        state.showArchived = !state.showArchived;
        renderRoomSelect(state.roomId);
        updateRoomMenu();
      } else if (action === 'topic-retry') await retryTopics();
      else if (action === 'reload') { await loadRooms(state.roomId); await loadLatest(); }
    });
    document.addEventListener('pointerdown', event => {
      if (openMenu && !openMenu.contains(event.target) && !openMenu.classList.contains('mc-tag-popup')) closeMenus();
      if (!els.mcMenu.hidden && !els.mcMenu.contains(event.target) && event.target !== els.mcMenuBtn
          && !els.mcMenuBtn.contains(event.target)) closeMenus();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && (openMenu || !els.mcMenu.hidden)) { closeMenus(); return; }
      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.altKey && (event.key === 'z' || event.key === 'Z') && !event.shiftKey) {
        if (editorFocused() && els.mcEditor.contains(document.activeElement)) return; // 入力欄は部品側の取り消し
        event.preventDefault();
        runHistory('undo');
      } else if (mod && !event.altKey && (event.key === 'y' || ((event.key === 'z' || event.key === 'Z') && event.shiftKey))) {
        if (editorFocused() && els.mcEditor.contains(document.activeElement)) return;
        event.preventDefault();
        runHistory('redo');
      } else if (mod && event.key === 'f') {
        event.preventDefault();
        toggleSearch(true);
      }
    });
    els.mcUndoBtn.addEventListener('click', () => runHistory('undo'));
    els.mcRedoBtn.addEventListener('click', () => runHistory('redo'));
    els.mcSearchBtn.addEventListener('click', () => toggleSearch());
    [els.mcSearchScope, els.mcSearchTag, els.mcSearchKind, els.mcSearchSort].forEach(node => node.addEventListener('change', () => runSearch()));
    els.mcSearchResults.addEventListener('scroll', () => {
      const box = els.mcSearchResults;
      if (box.scrollHeight - box.scrollTop - box.clientHeight < 60) runSearch({ append: true });
    });

    els.mcModeTextBtn.addEventListener('click', () => setMode('text'));
    els.mcModePenBtn.addEventListener('click', () => setMode('pen'));
    els.mcModeVoiceBtn.addEventListener('click', () => setMode('voice'));
    els.mcAttachBtn.addEventListener('click', () => els.mcFileInput.click());
    els.mcFileInput.addEventListener('change', () => {
      addFiles(els.mcFileInput.files);
      els.mcFileInput.value = '';
    });
    els.mcTagBtn.addEventListener('click', editComposerTags);
    els.mcVoiceRecordBtn.addEventListener('click', startRecording);
    els.mcVoiceStopBtn.addEventListener('click', stopRecording);
    els.mcSendBtn.addEventListener('click', send);
    els.mcEditor.addEventListener('keydown', event => {
      // スマホ・タブレット（指で操作する端末）はEnterで改行し、送信は送信ボタンで行う。
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !touchFirst()) {
        event.preventDefault();
        send();
      }
    });
    els.mcEditor.addEventListener('input', () => { saveDraft(); updateHistoryButtons(); });
    els.mcEditor.addEventListener('focus', updateHistoryButtons);
    els.mcEditor.addEventListener('blur', updateHistoryButtons);
    els.mcEditor.addEventListener('paste', event => {
      const files = Array.from(event.clipboardData?.files || []);
      if (files.length) {
        event.preventDefault();
        addFiles(files);
        return;
      }
      // 書式つき貼り付けは本文だけ（画像やスクリプトを持ち込まない）。
      const text = event.clipboardData?.getData('text/plain');
      if (text !== undefined && event.clipboardData?.types?.includes('text/html')) {
        event.preventDefault();
        document.execCommand('insertText', false, text);
      }
    });
    const composer = document.querySelector('.mc-composer');
    // メモチャットは単独ページでも動く。保護中のファイル名は読まず件数だけを表示する。
    let dropGhost, ghostFrame = 0, ghostX, ghostY;
    const moveGhost = () => {
      ghostFrame = 0;
      if (!dropGhost) return;
      const y = ghostY < 48 ? ghostY + 48 : ghostY - 44;
      dropGhost.style.transform = `translate3d(clamp(4px, ${ghostX + 16}px, 100vw - 100% - 4px), clamp(4px, ${y}px, 100vh - 100% - 4px), 0)`;
    };
    const endFileDrag = () => {
      if (ghostFrame) cancelAnimationFrame(ghostFrame);
      ghostFrame = 0;
      dropGhost?.remove();
      dropGhost = null;
      composer.classList.remove('is-drop-target');
    };
    composer.addEventListener('dragover', event => {
      if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
      event.preventDefault();
      ghostX = event.clientX;
      ghostY = event.clientY;
      if (dropGhost) {
        if (!ghostFrame) ghostFrame = requestAnimationFrame(moveGhost);
        return;
      }
      composer.classList.add('is-drop-target');
      const count = Array.from(event.dataTransfer.items || []).filter(item => item.kind === 'file').length;
      dropGhost = document.createElement('div');
      dropGhost.className = 'meldex-drop-ghost';
      dropGhost.setAttribute('aria-hidden', 'true');
      dropGhost.textContent = count > 1 ? 'ファイル ' + count + ' 件' : 'ファイル';
      document.body.appendChild(dropGhost);
      moveGhost();
    });
    composer.addEventListener('dragleave', event => {
      if (!composer.contains(event.relatedTarget)) endFileDrag();
    });
    window.addEventListener('blur', endFileDrag);
    window.addEventListener('dragend', endFileDrag);
    window.addEventListener('keydown', event => { if (event.key === 'Escape') endFileDrag(); });
    composer.addEventListener('drop', event => {
      endFileDrag();
      if (!event.dataTransfer?.files?.length) return;
      event.preventDefault();
      addFiles(event.dataTransfer.files);
    });

    // 画像・動画の読み込みで高さが伸びても、表示直後は最下部に留める（load は伝わらないので捕捉段階で受ける）。
    els.mcMessages.addEventListener('load', keepPinnedToBottom, true);
    els.mcMessages.addEventListener('loadedmetadata', keepPinnedToBottom, true);
    // 利用者が自分でスクロールし始めたら留めるのをやめる（先読みの読み込みでは解除しない）。
    const releasePin = () => { state.pinBottomUntil = 0; };
    ['wheel', 'touchmove', 'pointerdown', 'keydown'].forEach(type => els.mcTimeline.addEventListener(type, releasePin, { passive: true }));
    els.mcTimeline.addEventListener('scroll', () => {
      updateJumpLatest();
      if (els.mcTimeline.scrollTop < 120) loadOlder();
      const timeline = els.mcTimeline;
      if (state.hasAfter && timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 120) loadNewer();
    }, { passive: true });
    if (typeof IntersectionObserver === 'function') {
      const observer = new IntersectionObserver(entries => {
        entries.forEach(entry => {
          if (!entry.isIntersecting) return;
          if (entry.target === els.mcTopSentinel) loadOlder();
          else if (entry.target === els.mcBottomSentinel) loadNewer();
        });
      }, { root: els.mcTimeline, rootMargin: '200px 0px' });
      observer.observe(els.mcTopSentinel);
      observer.observe(els.mcBottomSentinel);
    }
    els.mcJumpLatestBtn.addEventListener('click', async () => {
      if (state.hasAfter) await loadLatest();
      else scrollToBottom();
    });

    // Cloud版の開く要求はURLに付いて来るので、起動時に一度だけ受け取る（startLoading）。
    if (cloud) return;
    window.addEventListener('focus', consumeOpenRequest);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') consumeOpenRequest();
    });
  }

  function createComposerParts() {
    editor = window.MeldexQuickMemoEditor.create({
      editor: els.mcEditor,
      onChanged: () => saveDraft(),
      onHistoryChange: () => updateHistoryButtons(),
    });
    drawing = window.MeldexQuickMemoDrawing.create({
      canvas: els.mcCanvas,
      colorInput: els.mcColorInput,
      opacityInput: els.mcOpacityInput,
      opacityValue: els.mcOpacityValue,
      widthInput: els.mcWidthInput,
      popover: els.mcColorPopover,
      swatch: els.mcColorSwatchBtn,
      penBtn: els.mcPenBtn,
      fillBtn: els.mcFillBtn,
      eraserBtn: els.mcEraserBtn,
      clearBtn: els.mcClearDrawingBtn,
      onChanged: () => updateHistoryButtons(),
      onHistoryChange: () => updateHistoryButtons(),
      onStatus: setStatus,
    });
  }

  async function init() {
    startupStage('init');
    hydrateIcons();
    restoreDraft();
    createComposerParts();
    installCloseGuard();
    renderComposerTags();
    function installSearchField() {
      if (searchField || !window.MeldexSearchField?.create) return;
      searchField = window.MeldexSearchField.create({
        placeholder: '発言を検索',
        e2eId: 'memo-chat-search',
        onInput: () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(), 250); },
        onEscape: () => toggleSearch(false),
      });
      els.mcSearchFieldHost.appendChild(searchField.element);
      if (!els.mcSearchPanel.hidden) searchField.focus();
    }
    installSearchField();
    if (!searchField && window.MeldexStandaloneNative) {
      window.addEventListener('meldex:standalone-native-deferred', installSearchField, { once: true });
    }
    bindEvents();
    setMode('text');
    try {
      window.MeldexAlwaysOnTop?.install({
        appId: 'memo-chat',
        host: document.querySelector('.mc-header-actions'),
        buttonClass: 'mc-icon',
      });
    } catch {}
    if (touchFirst()) els.mcEditor.dataset.placeholder = 'メモを入力';
    if (cloud && !(await cloudConnected())) {
      renderConnect();
      const onAuth = async () => {
        if (!(await cloudConnected())) return;
        ['meldex:standalone-cloud-ready', 'meldex:standalone-auth-changed'].forEach(type => window.removeEventListener(type, onAuth));
        startLoading();
      };
      ['meldex:standalone-cloud-ready', 'meldex:standalone-auth-changed'].forEach(type => window.addEventListener(type, onAuth));
      return;
    }
    startLoading();
  }

  async function startLoading() {
    startupStage('rooms');
    try {
      const draft = readDraft();
      const roomId = await loadRooms(localStorage.getItem(ROOM_KEY) || draft.roomId || '');
      if (!roomId) throw new Error('ルームを取得できませんでした');
      await switchRoom(roomId);
    } catch (error) {
      renderLoadError(error, startLoading);
      return;
    }
    consumeOpenRequest();
    loadTagCatalog();
  }

  // ------------------------------------------------------------------------------
  // Cloud版: Dropboxへの接続
  // ------------------------------------------------------------------------------

  async function cloudConnected() {
    const runtime = window.MeldexStandaloneCloud;
    try { await runtime?.ensureReady?.({ requireConnection: false }); } catch {}
    return runtime?.getStatus?.().connected === true;
  }

  function renderConnect() {
    const box = document.createElement('div');
    box.className = 'mc-empty mc-connect';
    box.dataset.e2eId = 'memo-chat-cloud-connect';
    box.innerHTML = '<p>メモチャットはDropboxに保存します。Dropboxに接続してください。</p>';
    const connect = document.createElement('button');
    connect.type = 'button';
    connect.className = 'gb-btn gb-btn-primary';
    connect.textContent = 'Dropboxに接続';
    const codeRow = document.createElement('div');
    codeRow.className = 'mc-connect-code';
    codeRow.hidden = true;
    const code = document.createElement('input');
    code.type = 'text';
    code.placeholder = '接続コード';
    code.setAttribute('aria-label', 'Dropboxの接続コード');
    code.autocomplete = 'off';
    code.spellcheck = false;
    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'gb-btn';
    submit.textContent = '接続';
    codeRow.append(code, submit);
    connect.addEventListener('click', async () => {
      const runtime = window.MeldexStandaloneCloud;
      const handoff = window.MeldexDropboxHomeHandoff?.isEnabled?.() && window.MeldexDropboxHomeHandoff?.installed?.()
        ? window.MeldexDropboxHomeHandoff
        : (window.MeldexDropboxSessionBroker?.isEnabled?.() && window.MeldexDropboxSessionBroker?.isInstalled?.()
          ? window.MeldexDropboxSessionBroker : null);
      if (handoff) {
        try { await handoff.prepareLaunch(); await runtime.init(); }
        catch { setStatus('接続の引継ぎを待っています', true); }
        return;
      }
      let popup = null;
      try { popup = window.open('about:blank', '_blank'); } catch {}
      try {
        const auth = await runtime.beginManualAuth();
        if (popup) {
          try { popup.opener = null; } catch {}
          popup.location.replace(auth.authorizationUrl);
        } else {
          setStatus('ポップアップがブロックされました。ブラウザの設定を確認してください', true);
        }
        codeRow.hidden = false;
        code.focus();
      } catch (error) {
        try { popup?.close(); } catch {}
        setStatus(error?.message || String(error), true);
      }
    });
    const exchange = async () => {
      const value = code.value.trim();
      if (!value) return;
      try {
        await window.MeldexStandaloneCloud.exchangeManualCode(value);
        code.value = '';
        setStatus('Dropboxに接続しました');
      } catch (error) {
        setStatus(error?.message || String(error), true);
      }
    };
    submit.addEventListener('click', exchange);
    code.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); exchange(); }
    });
    box.append(connect, codeRow);
    els.mcMessages.replaceChildren(box);
  }

  window.MeldexMemoChat = Object.freeze({
    state,
    reload: () => loadLatest(),
    loadOlder,
    send,
    switchRoom,
    runHistory,
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
