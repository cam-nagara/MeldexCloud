(function () {
  const internals = window.__MeldexPwaDataAccessInternals;
  const handlers = window.__MeldexPwaDataAccessExtensions;
  if (!internals || !Array.isArray(handlers)) return;

  const {
    NOT_HANDLED,
    _normalizeFolderPath,
    _joinPath,
    _requirePwaProvider,
    _directoryHandle,
    _listDirectoryEntries,
    _readJsonSafe,
    _validateItemName,
    _pathExists,
    _removeEntry,
    _moveEntry,
  } = internals;

  const CHAT_DIR = '_chat';
  const RESERVED_TOP_ROOMS = new Set(['llm', 'dm', 'group', 'file']);
  const GROUP_MEMBERS_FILE = '_members.json';

  function _jsonString(value) {
    return JSON.stringify(String(value == null ? '' : value));
  }

  function _frontmatterValue(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      try { return JSON.parse(raw); } catch {}
      return raw.slice(1, -1);
    }
    return raw;
  }

  function _timestampText(value) {
    const text = String(value || '').trim();
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/.test(text)) return text.replace(/\s+/, 'T');
    return text;
  }

  function _timestampMillis(value) {
    const text = _timestampText(value);
    if (!text) return null;
    // 旧デスクトップ版はオフセット無しのローカル時刻を保存していた。
    // 実行端末のtimezoneへ委ねると、GitHub/海外端末では同じメッセージの
    // since判定が変わるため、旧形式だけMeldexの基準時刻(JST)として固定する。
    const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(text);
    const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text) && !hasOffset
      ? text + '+09:00'
      : text;
    const ms = new Date(normalized).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function _parseMessage(raw, fallbackId, fallbackRoom) {
    const text = String(raw || '').replace(/^\uFEFF/, '').trim();
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('不正なチャットメッセージ形式です');
    }
    return {
      id: fallbackId,
      from: parsed.from || 'anonymous',
      timestamp: _timestampText(parsed.timestamp),
      room: parsed.room || fallbackRoom || '',
      text: String(parsed.text ?? parsed.body ?? '').trim(),
    };
  }

  function _currentUser(url, body) {
    const candidate = body?.from || url?.searchParams?.get('_user') || (typeof getUsername === 'function' ? getUsername() : '');
    return String(candidate || 'anonymous').trim() || 'anonymous';
  }

  function _safeRoomSegment(value, fallback) {
    const raw = String(value || '').trim() || fallback || 'general';
    return _validateItemName(raw.replace(/[\\/:*?"<>|]/g, '_'), 'room name');
  }

  function _normalizeDmRoomName(name) {
    return String(name || '').split('__').map(part => part.trim()).filter(Boolean).sort((a, b) => a.localeCompare(b, 'ja')).join('__');
  }

  function _normalizeRoomPath(value, type) {
    const raw = _normalizeFolderPath(value || '');
    const parts = raw.split('/').filter(Boolean);
    if (!parts.length) return type === 'dm' ? '' : 'general';
    if (parts.some(part => part === '.' || part === '..' || part.startsWith('.'))) {
      throw new Error('不正なルームパスです');
    }
    if (parts[0] === CHAT_DIR) parts.shift();
    if (!parts.length) return type === 'dm' ? '' : 'general';
    return parts.join('/');
  }

  function _requestSourceFolder(url, body) {
    const raw = body?.source_folder || body?.sourceFolder || url?.searchParams?.get('source_folder') || '';
    const normalized = _normalizeFolderPath(raw);
    if (!normalized || normalized === '.') return '';
    if (normalized.split('/').filter(Boolean).some(part => part === '.' || part === '..')) throw new Error('source_folder が不正です');
    return normalized;
  }

  // ワークスペースを選んでいる時、画面はワークスペースの番号だけを送る。AIチャットの保存と同じく、
  // 番号からそのワークスペースのフォルダを引き、ルームと発言をワークスペースごとに分ける。
  // 引けない時は一番上へ落とさず失敗にする（別の場所へ書かない）。
  async function _requestScopeFolder(url, body) {
    const workspaceId = String(body?.workspace_id || body?.workspaceId || url?.searchParams?.get('workspace_id') || '').trim();
    if (!workspaceId) return _requestSourceFolder(url, body);
    const resolver = internals._resolveCloudWorkspaceFolder;
    if (typeof resolver !== 'function') throw new Error('ワークスペースを読み込めません');
    const normalized = _normalizeFolderPath(await resolver(workspaceId));
    if (!normalized || normalized === '.') throw new Error('ワークスペースのDropboxフォルダが設定されていません');
    if (normalized.split('/').filter(Boolean).some(part => part === '.' || part === '..')) throw new Error('workspace_folder が不正です');
    return normalized;
  }

  function _clientRoomPath(sourceFolder, path) {
    const base = _normalizeFolderPath(sourceFolder);
    const normalized = _normalizeFolderPath(path);
    if (base && normalized.startsWith(base + '/' + CHAT_DIR + '/')) {
      return normalized.slice(base.length + CHAT_DIR.length + 2);
    }
    return normalized;
  }

  function _requireRoomPath(value) {
    const raw = String(value || '').trim();
    if (!raw) throw new Error('room は必須です');
    return _normalizeRoomPath(raw);
  }

  function _roomPathFromCreateBody(body, user) {
    const type = String(body?.type || 'general');
    if (type === 'dm') {
      const roomName = _normalizeDmRoomName(body?.name || '');
      if (!roomName || !roomName.split('__').includes(user)) throw new Error('このDMには参加できません');
      return 'dm/' + _safeRoomSegment(roomName, 'dm');
    }
    if (type === 'group') return 'group/' + _safeRoomSegment(body?.name, 'group');
    if (type === 'file') return 'file/' + _normalizeRoomPath(body?.name || 'file', 'file');
    const general = _safeRoomSegment(body?.name, 'general');
    if (RESERVED_TOP_ROOMS.has(general)) throw new Error('予約済みのルーム名です');
    return general;
  }

  function _roomDir(roomPath, sourceFolder) {
    return _joinPath(sourceFolder, CHAT_DIR, _normalizeRoomPath(roomPath));
  }

  function _roomMeta(roomPath) {
    const normalized = _normalizeRoomPath(roomPath);
    const parts = normalized.split('/').filter(Boolean);
    const category = parts[0] || '';
    const name = parts.length > 1 ? parts.slice(1).join('/') : (parts[0] || 'general');
    const type = category === 'dm' || category === 'group' || category === 'file' ? category : 'general';
    return { name, path: normalized || 'general', type };
  }

  function _isHiddenRoomEntry(entry) {
    return String(entry?.name || '').startsWith('.');
  }

  function _assertMutableRoomPath(roomPath) {
    const parts = _normalizeRoomPath(roomPath).split('/').filter(Boolean);
    if (!parts.length) return;
    if (parts[0] === 'llm' || (parts.length === 1 && RESERVED_TOP_ROOMS.has(parts[0]))) {
      throw new Error('予約済みのチャット保存領域は変更できません');
    }
  }

  function _renamedRoomPath(meta, newName) {
    if (meta.type === 'general') return newName;
    if (meta.type === 'file') {
      const parts = meta.path.split('/').filter(Boolean);
      parts[parts.length - 1] = newName;
      return parts.join('/');
    }
    return meta.type + '/' + newName;
  }

  function _roomMembers(room) {
    return String(room || '').split('/').pop().split('__').map(part => part.trim()).filter(Boolean);
  }

  function _groupMembersPath(roomPath, sourceFolder) {
    return _joinPath(_roomDir(roomPath, sourceFolder), GROUP_MEMBERS_FILE);
  }

  async function _groupMembers(provider, roomPath, sourceFolder) {
    const data = await _readJsonSafe(provider, _groupMembersPath(roomPath, sourceFolder), {});
    const members = Array.isArray(data?.members) ? data.members : [];
    return members.map(member => String(member || '').trim()).filter(Boolean);
  }

  async function _canSeeRoom(provider, meta, user, sourceFolder) {
    if (meta.type === 'group') {
      const members = await _groupMembers(provider, meta.path, sourceFolder);
      return members.includes(user);
    }
    if (meta.type !== 'dm') return true;
    const members = _roomMembers(meta.path);
    return members.length === 2 && members.includes(user);
  }

  async function _assertRoomAccess(provider, roomPath, user, sourceFolder) {
    const meta = _roomMeta(roomPath);
    if (!await _canSeeRoom(provider, meta, user, sourceFolder)) {
      throw new Error(meta.type === 'group' ? 'このグループにはアクセスできません' : 'このDMにはアクセスできません');
    }
    return meta;
  }

  async function _listEntries(provider, path) {
    try {
      return await _listDirectoryEntries(provider, path);
    } catch {
      return [];
    }
  }

  async function _readMessage(provider, roomPath, entry) {
    const sourceFolder = arguments.length >= 4 ? arguments[3] : '';
    const filePath = _joinPath(_roomDir(roomPath, sourceFolder), entry.name);
    const raw = await provider.readText(filePath);
    return _parseMessage(raw, String(entry.name || '').replace(/\.mel-chat$/i, ''), roomPath);
  }

  async function _roomSummary(provider, roomPath, sourceFolder) {
    const meta = _roomMeta(roomPath);
    const entries = (await _listEntries(provider, _roomDir(meta.path, sourceFolder)))
      .filter(entry => entry?.handle?.kind === 'file' && /\.mel-chat$/i.test(entry.name || ''))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    let last = null;
    if (entries.length) {
      // アンケートは再送可能な固定IDをファイル名に使うため、日時で比較する。
      const candidates = entries.filter(entry => /^poll_/.test(entry.name));
      const ordinary = entries.filter(entry => !/^poll_/.test(entry.name)).pop();
      if (ordinary) candidates.push(ordinary);
      for (const entry of candidates) {
        try {
          const message = await _readMessage(provider, meta.path, entry, sourceFolder);
          if (!last || (_timestampMillis(message.timestamp) || 0) > (_timestampMillis(last.timestamp) || 0)) last = message;
        } catch {}
      }
    }
    const identity = typeof provider.getMetadata === 'function'
      ? String((await provider.getMetadata(_roomDir(meta.path, sourceFolder)))?.id || '') : '';
    const payload = { ...meta, id: identity, count: entries.length, last };
    if (meta.type === 'dm') payload.members = _roomMembers(meta.path);
    if (meta.type === 'group') payload.members = await _groupMembers(provider, meta.path, sourceFolder);
    return payload;
  }

  async function _fileRoomPaths(provider, sourceFolder) {
    const basePath = _joinPath(sourceFolder, CHAT_DIR, 'file');
    const paths = [];
    async function walk(path, rel) {
      const entries = await _listEntries(provider, path);
      const dirs = entries.filter(entry => entry?.handle?.kind === 'directory' && !_isHiddenRoomEntry(entry));
      const hasMessages = entries.some(entry => entry?.handle?.kind === 'file' && /\.mel-chat$/i.test(entry.name || ''));
      if (rel && (hasMessages || dirs.length === 0)) paths.push('file/' + rel);
      for (const dir of dirs) await walk(_joinPath(path, dir.name), rel ? rel + '/' + dir.name : dir.name);
    }
    await walk(basePath, '');
    return paths;
  }

  async function _listRooms(provider, user, sourceFolder) {
    const rootEntries = await _listEntries(provider, _joinPath(sourceFolder, CHAT_DIR));
    const rooms = [];
    for (const entry of rootEntries) {
      if (entry?.handle?.kind !== 'directory' || RESERVED_TOP_ROOMS.has(entry.name)) continue;
      try {
        const meta = await _roomSummary(provider, entry.name, sourceFolder);
        if (await _canSeeRoom(provider, meta, user, sourceFolder)) rooms.push(meta);
      } catch {}
    }
    for (const category of ['dm', 'group']) {
      const catEntries = await _listEntries(provider, _joinPath(sourceFolder, CHAT_DIR, category));
      for (const entry of catEntries) {
        if (entry?.handle?.kind !== 'directory' || _isHiddenRoomEntry(entry)) continue;
        try {
          const meta = await _roomSummary(provider, category + '/' + entry.name, sourceFolder);
          if (await _canSeeRoom(provider, meta, user, sourceFolder)) rooms.push(meta);
        } catch {}
      }
    }
    for (const roomPath of await _fileRoomPaths(provider, sourceFolder)) {
      const meta = await _roomSummary(provider, roomPath, sourceFolder);
      rooms.push(meta);
    }
    return rooms.sort((a, b) => String(a.path || '').localeCompare(String(b.path || ''), 'ja'));
  }

  async function _writeGroupMembers(provider, roomPath, sourceFolder, user, body, stagingDirectory = null) {
    const members = Array.isArray(body?.members) ? body.members : [];
    const clean = Array.from(new Set([user, ...members.map(member => String(member || '').trim()).filter(Boolean)]));
    if (typeof provider.uploadBytesConditional !== 'function') throw new Error('この保存先は部屋を安全に新規作成できません');
    await provider.uploadBytesConditional(stagingDirectory ? _joinPath(stagingDirectory, GROUP_MEMBERS_FILE) : _groupMembersPath(roomPath, sourceFolder),
      new TextEncoder().encode(JSON.stringify({ members: clean }, null, 2)), null);
  }

  function _newGroupCreationStage(sourceFolder) {
    if (typeof window.crypto?.getRandomValues !== 'function') throw new Error('安全な部屋作成IDを利用できません');
    const bytes = window.crypto.getRandomValues(new Uint8Array(16));
    const token = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    // The reserved llm container is excluded from collaboration room lists.
    return _joinPath(sourceFolder, CHAT_DIR, 'llm', '.room-create-' + token);
  }

  function _messageMarkdown(roomPath, from, text, timestamp) {
    return JSON.stringify({
      fileType: 'meldex-chat',
      schema_version: 1,
      type: 'chat-message',
      from: String(from == null ? '' : from),
      timestamp: String(timestamp == null ? '' : timestamp),
      room: String(roomPath == null ? '' : roomPath),
      text: String(text || ''),
    }, null, 2) + '\n';
  }

  function _messageFileName(date) {
    const pad = value => String(value).padStart(2, '0');
    const stamp = date.getFullYear()
      + pad(date.getMonth() + 1)
      + pad(date.getDate())
      + '_'
      + pad(date.getHours())
      + pad(date.getMinutes())
      + pad(date.getSeconds());
    const bytes = new Uint8Array(4);
    if (window.crypto?.getRandomValues) window.crypto.getRandomValues(bytes);
    else bytes.forEach((_, index) => { bytes[index] = Math.floor(Math.random() * 256); });
    const suffix = Array.from(bytes).map(byte => byte.toString(16).padStart(2, '0')).join('');
    return stamp + '_' + suffix + '.mel-chat';
  }

  handlers.push(async function _dropboxCollabHandler({ method, body, url, pathname }) {
    if (!/^\/collab(\/|$)/.test(pathname)) return NOT_HANDLED;
    const provider = await _requirePwaProvider(method === 'GET' ? 'read' : 'readwrite');
    const user = _currentUser(url, body);
    const sourceFolder = await _requestScopeFolder(url, body || {});

    if (pathname === '/collab/rooms' && method === 'GET') {
      return _listRooms(provider, user, sourceFolder);
    }
    if (pathname === '/collab/rooms' && method === 'POST') {
      const basePath = _roomPathFromCreateBody(body || {}, user);
      const group = _roomMeta(basePath).type === 'group';
      const autoName = group && body?.auto_name === true;
      let index = 1;
      let stagingDirectory = null;
      while (true) {
        const roomPath = index === 1 ? basePath : basePath + ' (' + index + ')';
        const target = _roomDir(roomPath, sourceFolder);
        const existed = await _pathExists(provider, target);
        if (existed && group) {
          if (autoName) { index = Math.max(2, index + 1); continue; }
          await _assertRoomAccess(provider, roomPath, user, sourceFolder);
          throw new Error('同名のルームが既に存在します');
        }
        if (!group) {
          await _directoryHandle(provider, target, true);
        } else {
          if (!stagingDirectory) {
            stagingDirectory = _newGroupCreationStage(sourceFolder);
            await _directoryHandle(provider, stagingDirectory, true);
            await _writeGroupMembers(provider, roomPath, sourceFolder, user, body || {}, stagingDirectory);
          }
          try {
            // Dropbox movePath publishes atomically with autorename:false.
            // Never delete a competing directory based on an old listing.
            await _moveEntry(provider, stagingDirectory, target);
          } catch (error) {
            if (autoName && /(?:to|path)\/conflict(?:\/|$)/i.test(String(error?.message || ''))) { index = Math.max(2, index + 1); continue; }
            // Retain the unpublished stage: Dropbox has no empty-directory CAS delete.
            throw error;
          }
        }
        return { ok: true, path: roomPath };
      }
    }

    if (pathname === '/collab/rooms/rename' && method === 'POST') {
      const oldPath = _requireRoomPath(body?.path || '');
      _assertMutableRoomPath(oldPath);
      const meta = await _assertRoomAccess(provider, oldPath, user, sourceFolder);
      if (meta.type === 'dm') throw new Error('DMはリネームできません');
      const newName = _safeRoomSegment(body?.new_name, 'general');
      if (meta.type === 'general' && RESERVED_TOP_ROOMS.has(newName)) throw new Error('予約済みのルーム名です');
      const newPath = _renamedRoomPath(meta, newName);
      if (await _pathExists(provider, _roomDir(newPath, sourceFolder))) throw new Error('同名のルームが既に存在します');
      await _moveEntry(provider, _roomDir(oldPath, sourceFolder), _roomDir(newPath, sourceFolder));
      return { ok: true, path: newPath, name: newName };
    }
    if (pathname === '/collab/rooms/members' && method === 'PUT') {
      // Phase 8: 自分だけのルーム(グループルーム)へ、あとから他メンバーを招待・除名する。
      // _assertRoomAccess が「既にそのルームのメンバーである」ことを先に確認するため、
      // 部外者はここへ到達できない。除名してもメッセージ本体には触れない(履歴は保全)。
      const roomPath = _requireRoomPath(body?.path || '');
      const meta = await _assertRoomAccess(provider, roomPath, user, sourceFolder);
      if (meta.type !== 'group') throw new Error('グループルームのみ参加者を変更できます');
      const rawMembers = body?.members;
      if (!Array.isArray(rawMembers)) throw new Error('members は配列で指定してください');
      const members = Array.from(new Set(rawMembers.map(member => String(member || '').trim()).filter(Boolean))).sort();
      if (!members.length) throw new Error('参加者を1人以上指定してください');
      await provider.writeText(_groupMembersPath(roomPath, sourceFolder), JSON.stringify({ members }, null, 2));
      return { ok: true, path: roomPath, members };
    }
    if (pathname === '/collab/rooms' && method === 'DELETE') {
      const roomPath = _requireRoomPath(url.searchParams.get('path') || body?.path || '');
      _assertMutableRoomPath(roomPath);
      await _assertRoomAccess(provider, roomPath, user, sourceFolder);
      await _removeEntry(provider, _roomDir(roomPath, sourceFolder));
      return { ok: true };
    }
    if (pathname === '/collab/poll' && ['GET', 'POST'].includes(method)) {
      const polls = window.MeldexChatPolls;
      if (!polls) throw new Error('アンケート機能を読み込めません');
      const roomPath = _requireRoomPath(body?.room || url.searchParams.get('room'));
      await _assertRoomAccess(provider, roomPath, user, sourceFolder);
      const messageId = String(body?.message_id || url.searchParams.get('message_id') || '');
      const voter = String(body?.voter || url.searchParams.get('voter') || '');
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(messageId) || (method === 'POST' || voter) && !polls.safeId.test(voter)) throw new Error('回答が不正です');
      const rawPollMessage = await provider.readText(_joinPath(_roomDir(roomPath, sourceFolder), messageId + '.mel-chat'));
      const parsedPollMessage = _parseMessage(rawPollMessage, messageId, roomPath);
      const poll = polls.extract(parsedPollMessage.text);
      const directory = _joinPath(_roomDir(roomPath, sourceFolder), '_polls', messageId);
      if (method === 'POST') {
        const choice = body?.choice;
        if (!Number.isInteger(choice) || choice < 0 || choice >= poll.options.length) throw new Error('回答が不正です');
        if (typeof provider.uploadBytesConditional !== 'function') throw new Error('この保存先は重複投票を安全に防げません');
        const filePath = _joinPath(directory, voter + '.mel-chat');
        if (typeof internals._requireUnlockedPath !== 'function') throw new Error('編集ロックを確認できません');
        await internals._requireUnlockedPath(provider, directory, { action: 'chat-poll-vote' });
        await internals._requireUnlockedPath(provider, filePath, { action: 'chat-poll-vote' });
        const ballot = { version: 1, choice };
        if (!poll.anonymous) ballot.from = user;
        try {
          await provider.uploadBytesConditional(filePath, new TextEncoder().encode(JSON.stringify(ballot)), null);
        } catch (error) {
          if (error?.status !== 409) throw error;
          const previous = JSON.parse(await provider.readText(filePath));
          polls.result(poll, [[voter, previous]], voter);
          if (previous.choice !== choice) throw new Error('すでに回答済みです');
        }
      }
      const ballots = [];
      if (await _pathExists(provider, directory)) {
        const entries = await _listDirectoryEntries(provider, directory);
        for (const entry of entries) {
          const token = String(entry.name || '').replace(/\.mel-chat$/, '');
          if (polls.safeId.test(token) && /\.mel-chat$/.test(entry.name)) ballots.push([token, JSON.parse(await provider.readText(_joinPath(directory, entry.name)))]);
        }
      }
      return polls.result(poll, ballots, voter);
    }
    if (pathname === '/collab/messages' && method === 'GET') {
      const roomPath = _requireRoomPath(url.searchParams.get('room') || 'general');
      await _assertRoomAccess(provider, roomPath, user, sourceFolder);
      const since = String(url.searchParams.get('since') || '');
      const sinceMs = _timestampMillis(since);
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 50) || 50));
      const entries = (await _listEntries(provider, _roomDir(roomPath, sourceFolder)))
        .filter(entry => entry?.handle?.kind === 'file' && /\.mel-chat$/i.test(entry.name || ''))
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
      const messages = [];
      for (const entry of entries) {
        try {
          const message = await _readMessage(provider, roomPath, entry, sourceFolder);
          const messageMs = _timestampMillis(message.timestamp);
          if (!since
            || (sinceMs != null && messageMs != null && messageMs > sinceMs)
            || (sinceMs == null && String(message.timestamp || '') > since)) messages.push(message);
        } catch {}
      }
      messages.sort((a, b) => (_timestampMillis(a.timestamp) || 0) - (_timestampMillis(b.timestamp) || 0));
      return messages.slice(-limit);
    }
    if (pathname === '/collab/send' && method === 'POST') {
      const roomPath = _requireRoomPath(body?.room || 'general');
      await _assertRoomAccess(provider, roomPath, user, sourceFolder);
      const text = String(body?.text || '');
      if (!text) throw new Error('text は必須');
      const roomDir = _roomDir(roomPath, sourceFolder);
      await _directoryHandle(provider, roomDir, true);
      const now = new Date();
      const timestamp = now.toISOString();
      const poll = text.includes('```meldex-poll') ? window.MeldexChatPolls.extract(text) : null;
      const fileName = poll ? 'poll_' + poll.id + '.mel-chat' : _messageFileName(now);
      const filePath = _joinPath(roomDir, fileName);
      if (poll) {
        if (typeof provider.uploadBytesConditional !== 'function') throw new Error('この保存先はアンケートを安全に保存できません');
        await internals._requireUnlockedPath(provider, filePath, { action: 'chat-poll-create' });
        try {
          await provider.uploadBytesConditional(filePath, new TextEncoder().encode(_messageMarkdown(roomPath, user, text, timestamp)), null);
        } catch (error) {
          if (error?.status !== 409) throw error;
          const previous = _parseMessage(await provider.readText(filePath), fileName.replace(/\.mel-chat$/, ''), roomPath);
          if (previous.from !== user || previous.text !== text.trim()) throw new Error('同じIDのアンケートがすでに存在します');
          return { ok: true, id: previous.id, timestamp: previous.timestamp };
        }
        return { ok: true, id: fileName.replace(/\.mel-chat$/, ''), timestamp };
      }
      await provider.writeText(filePath, _messageMarkdown(roomPath, user, text, timestamp));
      return { ok: true, id: fileName.replace(/\.mel-chat$/i, ''), timestamp };
    }

    return NOT_HANDLED;
  });

  window.MeldexDropboxCollabDataAccess = { CHAT_DIR };
})();
