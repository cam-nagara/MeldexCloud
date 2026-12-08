/* memo-chat-cloud.js — Cloud版・スマホ版メモチャットの保存処理（Dropboxへ直接読み書きする）。

   パソコン版（meldex_memo_chat_service.py）と同じ保存形式を使う:
     <ホーム>/メモチャット履歴/rooms/<room>/room.json
     <ホーム>/メモチャット履歴/rooms/<room>/messages/<日時>_<発言ID>.json   1発言=1ファイル
     <ホーム>/メモチャット履歴/rooms/<room>/files/<発言ID>/<ファイル>
     <ホーム>/メモチャット/*.md   シート「メモチャット」のトピック（物理ファイル）

   ・新しいファイルは「無い時だけ作る」で書き、既存の発言・ルームの変更は読んだ時の版を条件に書く。
     別の端末で先に変わっていたら上書きせずに止める。
   ・発言の本体を先に保存し、トピックは後から作る（失敗しても「作り直す」で再試行できる）。
   ・トピックの現在地はシート内の名前と、作った時のDropboxのファイルIDで探す。Dropbox全体は走査しない。
   ・画面（memo-chat.js）はパソコン版と同じ要求（/api/memo-chat/...）をこの request() に渡す。 */
(function () {
  'use strict';

  const STORE = 'メモチャット履歴';
  const SHEET = 'メモチャット';
  const HOME_DIR = 'MeldexHome';
  const SCHEMA = 1;
  const MARKER_KEY = 'meldex_registry';
  const MARKER = 'memo-chat-v1';
  const DEFAULT_ROOM_ID = 'room_main';
  const DEFAULT_ROOM_NAME = 'メモ';
  const DEFAULT_PAGE = 10;
  const MAX_PAGE = 100;
  const MAX_ATTACHMENTS = 20;
  const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
  const MAX_TEXT = 200000;
  const MAX_TAGS = 50;
  const MAX_ROOM_NAME = 80;
  const MAX_TOPIC_INLINE_IMAGE = 4 * 1024 * 1024;
  const KINDS = ['text', 'pen', 'image', 'video', 'audio', 'file'];
  const KIND_LABELS = { text: 'テキスト', pen: 'ペン', image: '画像', video: '動画', audio: '音声', file: 'ファイル' };
  const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const MESSAGE_FILE_RE = /^(\d{8}T\d{12})_(mcm_[A-Za-z0-9]{8,40})\.json$/;
  const LINK_RE = /^meldex-memo-chat:\/\/open\?room=([A-Za-z0-9_-]{1,64})&message=([A-Za-z0-9_-]{1,64})$/;
  const INLINE_IMAGE = /^image\/(?:png|jpeg|webp|gif|avif|heic|heif)$/;
  const MIME_KIND = [
    [/^image\/(?:png|jpeg|webp|gif|avif|heic|heif|bmp|svg\+xml)$/, 'image'],
    [/^video\/(?:mp4|webm|ogg|quicktime|3gpp)$/, 'video'],
    [/^audio\/(?:webm|mp4|mpeg|ogg|wav|x-wav|aac|x-m4a)$/, 'audio'],
  ];
  const MIME_EXT = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif',
    'image/heic': '.heic', 'image/heif': '.heif', 'image/bmp': '.bmp', 'image/svg+xml': '.svg',
    'video/mp4': '.mp4', 'video/webm': '.webm', 'video/ogg': '.ogv', 'video/quicktime': '.mov', 'video/3gpp': '.3gp',
    'audio/webm': '.weba', 'audio/mp4': '.m4a', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/wav': '.wav',
    'audio/x-wav': '.wav', 'audio/aac': '.aac', 'audio/x-m4a': '.m4a', 'application/pdf': '.pdf', 'text/plain': '.txt',
  };
  const EXT_MIME = Object.fromEntries(Object.entries(MIME_EXT).map(([mime, ext]) => [ext, mime]));
  // パソコン版（meldex_feature_sheet_views）がシート「メモチャット」に入れる管理ビュー。
  const SHEET_VIEWS = (() => {
    const cols = ['タグ', '追加日時', 'ルーム', '内容', '発言者', '種別'];
    const common = { sortConfig: { key: '追加日時', dir: 'desc' }, thumbnailSize: 'large', systemManaged: true };
    const card = { cardProps: ['追加日時'], cardImageThumbCount: 1, thumbnailSizePx: 256, showEntryName: false, showBodyExcerpt: true };
    return {
      savedViews: [
        { ...common, id: 'meldex-feature-list', name: '一覧', viewMode: 'gallery', colOrder: cols, typeSpecific: { gallery: { ...card } } },
        { ...common, id: 'meldex-feature-group', name: 'タグ', viewMode: 'kanban', colOrder: cols, typeSpecific: { kanban: { groupBy: 'タグ', ...card } } },
        { ...common, id: 'meldex-feature-all', name: 'すべて', viewMode: 'pivot', colOrder: cols },
      ],
      meldexFeatureViewsVersion: 1,
      currentViewIdx: 0,
      activeView: 'gallery',
    };
  })();
  const SHEET_PROPERTY_TYPES = {
    種別: { type: 'select', options: ['メモチャット'] },
    タグ: { type: 'multi-select', options: [] },
    追加日時: { type: 'date', withTime: true },
    ルーム: { type: 'select', options: [] },
    発言者: { type: 'text' },
    内容: { type: 'multi-select', options: ['テキスト', 'ペン', '画像', '動画', '音声', 'ファイル'] },
  };

  class MemoChatError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const fail = (status, message) => { throw new MemoChatError(status, message); };

  // ------------------------------------------------------------------------------------
  // Dropbox の接続と場所
  // ------------------------------------------------------------------------------------

  const cache = {
    scope: '',
    base: null,          // ホーム（'MeldexHome' か ''）
    records: new Map(),  // 発言ファイルのパス -> { revision, record }
    rooms: null,         // { at, rooms }
    blobs: new Map(),    // 添付のパス -> Promise<string>（blob: URL）
    storeReady: false,
  };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function isCloud() {
    return document.documentElement?.hasAttribute?.('data-standalone-cloud') === true;
  }

  async function provider(mode) {
    const cloud = window.MeldexStandaloneCloud;
    if (!cloud?.ensureReady) fail(503, 'Cloud版の接続部品を読み込めませんでした');
    await cloud.ensureReady({ requireConnection: true });
    const p = window.MeldexStorageAdapter?.getProvider?.();
    if (!p) fail(503, 'Dropbox保存モジュールが利用できません');
    if (!(await p.restoreWorkspace?.())) fail(401, 'Dropboxへ接続してください');
    if (typeof p.ensureWorkspacePermission === 'function') {
      const granted = await p.ensureWorkspacePermission(mode || 'read');
      if (!granted) fail(403, mode === 'readwrite' ? '閲覧専用のため書き込めません' : '保存先の読み取り権限がありません');
    }
    const scope = String(p.getVaultPath?.() || '');
    if (scope !== cache.scope) {
      cache.scope = scope;
      cache.base = null;
      cache.records.clear();
      cache.rooms = null;
      cache.storeReady = false;
    }
    return p;
  }

  const join = (...parts) => parts.filter(part => part !== '' && part != null).join('/');
  const basename = path => String(path || '').split('/').pop();

  function isMissing(error) {
    const status = Number(error?.status ?? error?.httpStatus ?? 0);
    return status === 404 || error?.name === 'NotFoundError'
      || /not_found|見つかりません/.test(String(error?.code || '') + ' ' + String(error?.message || ''));
  }
  function isConflict(error) {
    return Number(error?.status ?? error?.httpStatus ?? 0) === 409
      || /etag_conflict|conflict/.test(String(error?.code || error?.meldexCode || ''));
  }

  async function exists(p, path) {
    try { return !!(await p.statPath(path)); } catch (error) { if (isMissing(error)) return false; throw error; }
  }

  async function homeBase(p) {
    if (cache.base !== null) return cache.base;
    // パソコン版のホームは Dropbox の Meldex フォルダ内の MeldexHome。すでに発言がある方を使う。
    if (await exists(p, join(HOME_DIR, STORE))) cache.base = HOME_DIR;
    else if (await exists(p, STORE)) cache.base = '';
    else cache.base = (await exists(p, HOME_DIR)) ? HOME_DIR : '';
    return cache.base;
  }

  const storeDir = base => join(base, STORE);
  const roomsDir = base => join(base, STORE, 'rooms');
  const roomDir = (base, roomId) => join(roomsDir(base), safeId(roomId, 'ルームID'));
  const messagesDir = (base, roomId) => join(roomDir(base, roomId), 'messages');
  const sheetDir = base => join(base, SHEET);

  function safeId(value, label) {
    const text = String(value || '').trim();
    if (!ID_RE.test(text)) fail(400, `${label || 'ID'}の形式が正しくありません`);
    return text;
  }

  async function listNames(p, folder, test) {
    try {
      const entries = await p.listEntries(folder);
      return entries.filter(entry => test(entry));
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  async function readJsonSnapshot(p, path) {
    let snapshot;
    try { snapshot = await p.readBytesSnapshot(path); }
    catch (error) {
      if (isMissing(error)) fail(404, 'メモチャットの記録が見つかりません');
      throw error;
    }
    let data;
    try { data = JSON.parse(decoder.decode(snapshot.bytes).replace(/^﻿/, '')); }
    catch { fail(409, 'メモチャットの記録を読み取れません'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(409, 'メモチャットの記録を読み取れません');
    return { data, revision: String(snapshot.revision || '') };
  }

  function jsonBytes(data) {
    return encoder.encode(JSON.stringify(data, null, 1) + '\n');
  }

  async function upload(p, path, bytes, revision) {
    const lock = window.MeldexFileLockStore?.requireUnlocked;
    if (typeof lock === 'function') await lock(p, path, { action: 'memo-chat-save' });
    try {
      const meta = await p.uploadBytesConditional(path, bytes, revision == null ? null : String(revision));
      return { revision: String(meta?.rev || meta?.revision || ''), id: String(meta?.id || '') };
    } catch (error) {
      if (isConflict(error)) {
        fail(409, revision == null ? '同じ名前のファイルが既にあります' : '別の端末で変更されています。再読み込みしてください');
      }
      throw error;
    }
  }

  function nowIso() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function stampNow() {
    const d = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    // パソコン版の %Y%m%dT%H%M%S%f（マイクロ秒6桁）と同じ並びにする。
    const micro = pad(d.getMilliseconds(), 3) + pad(Math.floor(Math.random() * 1000), 3);
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${micro}`;
  }

  function randomHex(length) {
    const bytes = new Uint8Array(Math.ceil(length / 2));
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').slice(0, length);
  }

  // ------------------------------------------------------------------------------------
  // 保存フォルダとルーム
  // ------------------------------------------------------------------------------------

  async function createOnly(p, path, bytes) {
    try { return await upload(p, path, bytes, null); }
    catch (error) { if (error instanceof MemoChatError && error.status === 409) return null; throw error; }
  }

  async function ensureStore(p, base, { write = false } = {}) {
    if (cache.storeReady) return;
    const note = join(storeDir(base), `${STORE}.md`);
    const defaultRoom = join(roomsDir(base), DEFAULT_ROOM_ID, 'room.json');
    const [hasNote, hasRoom] = await Promise.all([exists(p, note), exists(p, defaultRoom)]);
    if (hasNote && hasRoom) { cache.storeReady = true; return; }
    if (!write) {
      // 読み込みだけの時は作らない（書き込める状態の確認は送信時に行う）。
      return;
    }
    if (!hasNote) {
      const body = `# ${STORE}\n\n`
        + 'メモチャットの発言の本体です。発言はメモチャットのアプリから追加・編集してください。\n'
        + 'ここにあるファイルを移動・改名すると、メモチャットから発言を開けなくなります。\n';
      await createOnly(p, note, encoder.encode(`---\ntype: "memo-chat-store"\nschema_version: ${SCHEMA}\n---\n\n${body}`));
    }
    if (!hasRoom) {
      const stamp = nowIso();
      await createOnly(p, defaultRoom, jsonBytes({
        schema_version: SCHEMA, type: 'memo-chat-room', id: DEFAULT_ROOM_ID, name: DEFAULT_ROOM_NAME,
        created: stamp, modified: stamp,
      }));
    }
    cache.storeReady = true;
    cache.rooms = null;
  }

  function publicRoom(data, revision) {
    return {
      id: String(data.id), name: String(data.name || DEFAULT_ROOM_NAME),
      created: String(data.created || ''), modified: String(data.modified || ''),
      archived: !!data.archived, revision: revision || '',
    };
  }

  async function readRoom(p, base, roomId) {
    try {
      const { data, revision } = await readJsonSnapshot(p, join(roomDir(base, roomId), 'room.json'));
      if (!ID_RE.test(String(data.id || '')) || data.id !== roomId) return null;
      return { data, revision };
    } catch (error) {
      if (error instanceof MemoChatError) return null;
      throw error;
    }
  }

  async function listRooms(p, base) {
    if (cache.rooms && Date.now() - cache.rooms.at < 15000) return cache.rooms.value;
    const dirs = await listNames(p, roomsDir(base), entry => entry.kind === 'directory' && ID_RE.test(entry.name));
    const loaded = await mapLimit(dirs, 4, async entry => {
      const room = await readRoom(p, base, entry.name);
      return room ? publicRoom(room.data, room.revision) : null;
    });
    const rooms = loaded.filter(Boolean);
    if (!rooms.some(room => room.id === DEFAULT_ROOM_ID)) {
      rooms.push(publicRoom({ id: DEFAULT_ROOM_ID, name: DEFAULT_ROOM_NAME, created: '', modified: '' }, ''));
    }
    rooms.sort((a, b) => (a.id !== DEFAULT_ROOM_ID) - (b.id !== DEFAULT_ROOM_ID)
      || a.created.localeCompare(b.created) || a.name.localeCompare(b.name));
    const value = { ok: true, rooms, default_room_id: DEFAULT_ROOM_ID };
    cache.rooms = { at: Date.now(), value };
    return value;
  }

  function cleanRoomName(value) {
    const name = String(value || '').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!name) fail(400, 'ルーム名を入力してください');
    return name.slice(0, MAX_ROOM_NAME);
  }

  async function createRoom(p, base, name) {
    await ensureStore(p, base, { write: true });
    const clean = cleanRoomName(name);
    const id = 'room_' + randomHex(16);
    const stamp = nowIso();
    const data = { schema_version: SCHEMA, type: 'memo-chat-room', id, name: clean, created: stamp, modified: stamp };
    const saved = await upload(p, join(roomsDir(base), id, 'room.json'), jsonBytes(data), null);
    cache.rooms = null;
    return { ok: true, room: publicRoom(data, saved.revision) };
  }

  async function updateRoom(p, base, body) {
    const roomId = safeId(body.room_id, 'ルームID');
    const path = join(roomDir(base, roomId), 'room.json');
    let current;
    try { current = await readJsonSnapshot(p, path); }
    catch (error) {
      if (error instanceof MemoChatError && error.status === 404 && roomId === DEFAULT_ROOM_ID) {
        await ensureStore(p, base, { write: true });
        current = await readJsonSnapshot(p, path);
      } else if (error instanceof MemoChatError && error.status === 404) fail(404, 'ルームが見つかりません');
      else throw error;
    }
    const expected = String(body.revision || '');
    if (expected && expected !== current.revision) fail(409, 'ルームが別の画面で変更されています。再読み込みしてください');
    const data = current.data;
    if ('name' in body) data.name = cleanRoomName(body.name);
    if ('archived' in body) {
      if (String(data.id) === DEFAULT_ROOM_ID && body.archived) fail(400, '最初のルームはしまえません');
      data.archived = !!body.archived;
    }
    data.modified = nowIso();
    const saved = await upload(p, path, jsonBytes(data), current.revision);
    cache.rooms = null;
    return { ok: true, room: publicRoom(data, saved.revision) };
  }

  async function roomName(p, base, roomId) {
    const rooms = (await listRooms(p, base)).rooms;
    return rooms.find(room => room.id === roomId)?.name || '';
  }

  // ------------------------------------------------------------------------------------
  // 発言の読み込み（一覧の版つきで、変わったファイルだけ読み直す）
  // ------------------------------------------------------------------------------------

  async function messageEntries(p, base, roomId) {
    const entries = await listNames(p, messagesDir(base, roomId), entry => entry.kind === 'file' && MESSAGE_FILE_RE.test(entry.name));
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return entries;
  }

  async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let next = 0;
    const run = async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index], index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return results;
  }

  async function loadRecords(p, base, roomId, entries) {
    const folder = messagesDir(base, roomId);
    const loaded = await mapLimit(entries, 6, async entry => {
      const path = join(folder, entry.name);
      const known = cache.records.get(path);
      if (known && entry.revision && known.revision === entry.revision) return { name: entry.name, ...known };
      try {
        const { data, revision } = await readJsonSnapshot(p, path);
        if (data.type !== 'memo-chat-message') return null;
        const value = { revision, record: data };
        cache.records.set(path, value);
        return { name: entry.name, ...value };
      } catch (error) {
        if (error instanceof MemoChatError) return null;
        throw error;
      }
    });
    return loaded.filter(Boolean);
  }

  function messageKinds(record) {
    const kinds = [];
    if (String(record.text || '').trim()) kinds.push('text');
    if (record.drawing) kinds.push('pen');
    (record.attachments || []).forEach(item => {
      const kind = String(item?.kind || 'file');
      if (KINDS.includes(kind) && !kinds.includes(kind)) kinds.push(kind);
    });
    return kinds;
  }

  function publicMessage(item, names) {
    const record = item.record;
    const roomId = String(record.room_id || '');
    const topic = record.topic && typeof record.topic === 'object' ? record.topic : {};
    return {
      id: String(record.id || ''),
      room_id: roomId,
      room_name: names?.[roomId] || '',
      author: String(record.author || ''),
      created: String(record.created || ''),
      modified: String(record.modified || ''),
      text: String(record.text || ''),
      html: String(record.html || ''),
      drawing: String(record.drawing || ''),
      attachments: (record.attachments || []).filter(a => a && typeof a === 'object').map(a => ({ ...a })),
      tags: (record.tags || []).map(String),
      kinds: messageKinds(record),
      deleted: !!record.deleted,
      topic: { entity_id: String(topic.entity_id || ''), path: String(topic.path || ''), status: String(topic.status || '') },
      file: item.name,
      revision: item.revision || '',
    };
  }

  async function requireRoom(p, base, roomId) {
    const rooms = (await listRooms(p, base)).rooms;
    if (!rooms.some(room => room.id === roomId)) {
      cache.rooms = null;
      if (!(await listRooms(p, base)).rooms.some(room => room.id === roomId)) fail(404, 'ルームが見つかりません');
    }
  }

  async function listMessages(p, base, params) {
    const roomId = safeId(params.get('room') || DEFAULT_ROOM_ID, 'ルームID');
    await requireRoom(p, base, roomId);
    const limit = Math.max(1, Math.min(MAX_PAGE, Number(params.get('limit')) || DEFAULT_PAGE));
    const entries = await messageEntries(p, base, roomId);
    const visible = async slice => (await loadRecords(p, base, roomId, slice)).filter(item => !item.record.deleted);
    const indexOf = id => {
      const suffix = `_${safeId(id, '発言ID')}.json`;
      const index = entries.findIndex(entry => entry.name.endsWith(suffix));
      if (index < 0) fail(404, '指定の発言が見つかりません');
      return index;
    };
    const anyVisible = async slice => {
      for (let end = slice.length; end > 0; end -= 20) {
        if ((await visible(slice.slice(Math.max(0, end - 20), end))).length) return true;
      }
      return false;
    };
    const backward = async end => {
      let picked = [];
      let cursor = end;
      while (cursor > 0 && picked.length < limit) {
        const start = Math.max(0, cursor - Math.max(limit * 2, 20));
        picked = (await visible(entries.slice(start, cursor))).concat(picked);
        cursor = start;
      }
      if (picked.length > limit) return [picked.slice(picked.length - limit), true];
      return [picked, cursor > 0 && await anyVisible(entries.slice(0, cursor))];
    };
    const forward = async begin => {
      let picked = [];
      let cursor = begin;
      while (cursor < entries.length && picked.length < limit) {
        const stop = Math.min(entries.length, cursor + Math.max(limit * 2, 20));
        picked = picked.concat(await visible(entries.slice(cursor, stop)));
        cursor = stop;
      }
      if (picked.length > limit) return [picked.slice(0, limit), true];
      return [picked, cursor < entries.length && await anyVisible(entries.slice(cursor))];
    };
    let picked;
    let hasBefore = false;
    let hasAfter = false;
    const around = params.get('around') || '';
    const after = params.get('after') || '';
    const before = params.get('before') || '';
    if (around) {
      const center = indexOf(around);
      let [older, olderMore] = await backward(center);
      const [newer, newerMore] = await forward(center);
      const half = Math.max(1, Math.floor(limit / 2));
      if (older.length > half) { older = older.slice(older.length - half); olderMore = true; }
      hasBefore = olderMore;
      hasAfter = newerMore;
      picked = older.concat(newer);
    } else if (after) {
      [picked, hasAfter] = await forward(indexOf(after) + 1);
      hasBefore = true;
    } else if (before) {
      [picked, hasBefore] = await backward(indexOf(before));
      hasAfter = true;
    } else {
      [picked, hasBefore] = await backward(entries.length);
    }
    const names = { [roomId]: await roomName(p, base, roomId) };
    return {
      ok: true, room_id: roomId, messages: picked.map(item => publicMessage(item, names)),
      has_before: !!hasBefore, has_after: !!hasAfter, total: entries.length,
    };
  }

  async function findMessage(p, base, roomId, messageId) {
    roomId = safeId(roomId, 'ルームID');
    const suffix = `_${safeId(messageId, '発言ID')}.json`;
    const entries = await messageEntries(p, base, roomId);
    const entry = [...entries].reverse().find(item => item.name.endsWith(suffix));
    if (!entry) fail(404, '指定の発言が見つかりません');
    const path = join(messagesDir(base, roomId), entry.name);
    const { data, revision } = await readJsonSnapshot(p, path);
    cache.records.set(path, { revision, record: data });
    return { path, name: entry.name, record: data, revision };
  }

  async function getMessage(p, base, params) {
    const found = await findMessage(p, base, params.get('room'), params.get('id'));
    const roomId = String(found.record.room_id || '');
    return { ok: true, message: publicMessage(found, { [roomId]: await roomName(p, base, roomId) }) };
  }

  // ------------------------------------------------------------------------------------
  // 検索・絞り込み・並べ替え
  // ------------------------------------------------------------------------------------

  function normalizeSearch(text) {
    return String(text || '').normalize('NFKC').toLowerCase()
      .replace(/[ぁ-ゖ]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60));
  }

  function searchText(record) {
    const parts = [String(record.text || ''), (record.tags || []).join(' ')];
    (record.attachments || []).forEach(item => parts.push(String(item?.name || '')));
    return normalizeSearch(parts.join(' '));
  }

  async function allRecords(p, base, roomIds) {
    const out = [];
    for (const roomId of roomIds) {
      const entries = await messageEntries(p, base, roomId);
      (await loadRecords(p, base, roomId, entries)).forEach(item => out.push({ roomId, ...item }));
    }
    return out;
  }

  async function searchMessages(p, base, params) {
    const offset = Math.max(0, Number(params.get('offset')) || 0);
    const limit = Math.max(1, Math.min(MAX_PAGE, Number(params.get('limit')) || 30));
    const wantedTags = params.getAll('tag').map(tag => tag.trim()).filter(Boolean);
    const wantedKinds = params.getAll('kind').filter(kind => KINDS.includes(kind));
    const terms = normalizeSearch(params.get('q') || '').split(/\s+/).filter(Boolean);
    const from = String(params.get('from') || '').slice(0, 10);
    const to = String(params.get('to') || '').slice(0, 10);
    const rooms = (await listRooms(p, base)).rooms;
    const room = params.get('room') || '';
    const roomIds = room ? [safeId(room, 'ルームID')] : rooms.map(item => item.id);
    const names = Object.fromEntries(rooms.map(item => [item.id, item.name]));
    const hits = (await allRecords(p, base, roomIds)).filter(({ record }) => {
      if (record.deleted) return false;
      const created = String(record.created || '').slice(0, 10);
      if (from && created < from) return false;
      if (to && created > to) return false;
      const tags = (record.tags || []).map(String);
      if (wantedTags.length && !wantedTags.every(tag => tags.includes(tag))) return false;
      if (wantedKinds.length && !messageKinds(record).some(kind => wantedKinds.includes(kind))) return false;
      if (terms.length) {
        const haystack = searchText(record);
        if (!terms.every(term => haystack.includes(term))) return false;
      }
      return true;
    });
    const reverse = params.get('sort') !== 'oldest';
    hits.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) * (reverse ? -1 : 1));
    const page = hits.slice(offset, offset + limit);
    return {
      ok: true, messages: page.map(item => publicMessage(item, names)), total: hits.length,
      next_offset: offset + page.length < hits.length ? offset + page.length : null,
    };
  }

  async function listTags(p, base) {
    const rooms = (await listRooms(p, base)).rooms;
    const counts = new Map();
    (await allRecords(p, base, rooms.map(room => room.id))).forEach(({ record }) => {
      if (record.deleted) return;
      (record.tags || []).forEach(tag => counts.set(String(tag), (counts.get(String(tag)) || 0) + 1));
    });
    const tags = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return { ok: true, tags: tags.map(([name, count]) => ({ name, count })) };
  }

  // ------------------------------------------------------------------------------------
  // 発言の追加
  // ------------------------------------------------------------------------------------

  function decodeDataUrl(value) {
    const match = String(value || '').match(/^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+)?(?:;[^,;]*)*;base64,([A-Za-z0-9+/=\s]*)$/);
    if (!match) fail(400, '添付ファイルのデータ形式が正しくありません');
    let binary;
    try { binary = atob(match[2].replace(/\s+/g, '')); } catch { fail(400, '添付ファイルのデータが壊れています'); }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return { mime: (match[1] || 'application/octet-stream').toLowerCase(), bytes };
  }

  function attachmentKind(mime, requested) {
    if (requested === 'audio' && mime.startsWith('audio/')) return 'audio';
    for (const [pattern, kind] of MIME_KIND) if (pattern.test(mime)) return kind;
    return 'file';
  }

  function safeFilename(value, fallback) {
    let text = String(value || fallback).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    text = text.replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '');
    return (text || fallback).slice(0, 96);
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' }[ch]));
  }

  const ALLOWED_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'BR', 'P', 'DIV', 'SPAN', 'UL', 'OL', 'LI',
    'BLOCKQUOTE', 'PRE', 'CODE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'A', 'HR', 'MARK', 'SUB', 'SUP']);

  // 発言の書式つきテキストを、許可した要素・リンクだけに絞る（パソコン版の sanitize_memo_html と同じ目的）。
  function sanitizeHtml(raw) {
    const template = document.createElement('template');
    template.innerHTML = String(raw || '');
    const walk = node => {
      [...node.childNodes].forEach(child => {
        if (child.nodeType === Node.COMMENT_NODE) { child.remove(); return; }
        if (child.nodeType !== Node.ELEMENT_NODE) return;
        if (!ALLOWED_TAGS.has(child.tagName)) {
          if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'IMG', 'VIDEO', 'AUDIO', 'SVG', 'MATH', 'TEMPLATE'].includes(child.tagName)) {
            child.remove();
            return;
          }
          walk(child);
          child.replaceWith(...child.childNodes);
          return;
        }
        [...child.attributes].forEach(attr => {
          const name = attr.name.toLowerCase();
          if (child.tagName === 'A' && name === 'href') {
            if (!/^(?:https?:|mailto:)/i.test(attr.value.trim())) child.removeAttribute(attr.name);
            return;
          }
          child.removeAttribute(attr.name);
        });
        walk(child);
      });
    };
    walk(template.content);
    return template.innerHTML.trim();
  }

  function plainFromHtml(fragment) {
    const div = document.createElement('div');
    div.innerHTML = String(fragment || '').replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr|blockquote|pre)>/gi, '\n');
    return div.textContent.replace(/\n{3,}/g, '\n\n').trim();
  }

  function cleanTags(value) {
    const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []);
    const seen = new Set();
    const out = [];
    list.forEach(item => {
      const tag = String(item || '').trim().replace(/^#+|#+$/g, '').slice(0, 60);
      const key = tag.toLowerCase();
      if (!tag || seen.has(key)) return;
      seen.add(key);
      out.push(tag);
    });
    return out.slice(0, MAX_TAGS);
  }

  function textAndHtml(payload) {
    let raw = String(payload.html || '').replace(/<(?:img|video)\b[^>]*>(?:\s*<\/video>)?/gi, '');
    const clean = raw.trim() ? sanitizeHtml(raw) : '';
    const text = String(payload.text || '').trim() || plainFromHtml(clean);
    if (text.length > MAX_TEXT || clean.length > MAX_TEXT * 4) fail(413, '発言が長すぎます');
    return { text, html: clean || (text ? escapeHtml(text).replace(/\n/g, '<br>') : '') };
  }

  async function author() {
    try {
      const account = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
      const name = account?.name?.display_name || account?.display_name || '';
      if (name) return String(name).slice(0, 80);
    } catch { /* 名前が取れなくても発言は保存する */ }
    return typeof window.getUsername === 'function' ? String(window.getUsername() || '').slice(0, 80) : '';
  }

  async function postMessage(p, base, payload) {
    if (!payload || typeof payload !== 'object') fail(400, '送信内容の形式が正しくありません');
    await ensureStore(p, base, { write: true });
    const roomId = safeId(payload.room_id || DEFAULT_ROOM_ID, 'ルームID');
    await requireRoom(p, base, roomId);
    const clientId = String(payload.client_id || '').trim();
    if (clientId && !ID_RE.test(clientId)) fail(400, '送信IDの形式が正しくありません');
    let messageId = 'mcm_' + (clientId ? clientId.replace(/[^A-Za-z0-9]/g, '').slice(0, 24) : randomHex(20));
    if (messageId.length < 12) messageId = 'mcm_' + randomHex(20);
    // 応答を受け取れずに送り直した時は、同じ発言として扱う。
    try {
      const existing = await findMessage(p, base, roomId, messageId);
      return { ok: true, duplicate: true, message: publicMessage(existing, { [roomId]: await roomName(p, base, roomId) }) };
    } catch (error) {
      if (!(error instanceof MemoChatError && error.status === 404)) throw error;
    }
    const { text, html } = textAndHtml(payload);
    const decoded = [];
    let total = 0;
    const drawing = String(payload.drawing_png || '').trim();
    if (drawing) {
      const { mime, bytes } = decodeDataUrl(drawing);
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) fail(400, '手書きの画像形式が正しくありません');
      total += bytes.length;
      decoded.push({ kind: 'drawing', name: '手書き.png', bytes, mime });
    }
    const raw = Array.isArray(payload.attachments) ? payload.attachments : [];
    if (raw.length > MAX_ATTACHMENTS) fail(400, `添付は${MAX_ATTACHMENTS}件までにしてください`);
    raw.forEach(item => {
      if (!item || typeof item !== 'object') fail(400, '添付ファイルの形式が正しくありません');
      let { mime, bytes } = decodeDataUrl(item.data);
      const declared = String(item.mime || '').trim().toLowerCase();
      if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(declared)) mime = declared;
      if (bytes.length > MAX_ATTACHMENT_BYTES) fail(413, '添付は1件32MB以内にしてください');
      total += bytes.length;
      const kind = attachmentKind(mime, String(item.kind || ''));
      const fallback = ({ image: '画像', video: '動画', audio: '録音' }[kind] || 'ファイル') + (MIME_EXT[mime] || '');
      decoded.push({ kind, name: safeFilename(item.name, fallback), bytes, mime });
    });
    if (total > MAX_TOTAL_BYTES) fail(413, '添付は合計64MB以内にしてください');
    if (!text && !decoded.length) fail(400, '発言の内容がありません');

    const created = nowIso();
    const filesDir = join(roomDir(base, roomId), 'files', messageId);
    const used = new Set();
    const attachments = [];
    const sources = [];
    let drawingRel = '';
    for (const item of decoded) {
      const dot = item.name.lastIndexOf('.');
      const stem = dot > 0 ? item.name.slice(0, dot) : item.name;
      const ext = dot > 0 ? item.name.slice(dot) : '';
      let candidate = item.name;
      for (let counter = 1; used.has(candidate.toLowerCase()); counter += 1) candidate = `${stem}_${counter}${ext}`;
      used.add(candidate.toLowerCase());
      await upload(p, join(filesDir, candidate), item.bytes, null);
      const rel = `files/${messageId}/${candidate}`;
      sources.push({ rel, mime: item.mime, bytes: item.bytes });
      if (item.kind === 'drawing') { drawingRel = rel; continue; }
      attachments.push({ kind: item.kind, name: candidate, mime: item.mime, size: item.bytes.length, file: rel });
    }
    const record = {
      schema_version: SCHEMA, type: 'memo-chat-message', id: messageId, room_id: roomId,
      author: await author(), created, modified: created, text, html, drawing: drawingRel,
      attachments, tags: cleanTags(payload.tags),
      topic: { entity_id: 'ent_' + randomHex(12), path: '', status: 'pending' },
    };
    const name = `${stampNow()}_${messageId}.json`;
    const path = join(messagesDir(base, roomId), name);
    const saved = await upload(p, path, jsonBytes(record), null);
    cache.records.set(path, { revision: saved.revision, record });
    const topic = await createTopic(p, base, { path, name, record, revision: saved.revision }, sources);
    const latest = cache.records.get(path) || { revision: saved.revision, record };
    return { ok: true, topic, message: publicMessage({ name, ...latest }, { [roomId]: await roomName(p, base, roomId) }) };
  }

  // ------------------------------------------------------------------------------------
  // 発言のタグ・削除・復元（取り消し・やり直しは画面側が逆向きに呼ぶ）
  // ------------------------------------------------------------------------------------

  async function rewriteMessage(p, base, body, mutate) {
    const found = await findMessage(p, base, body.room_id, body.message_id);
    const expected = String(body.revision || '');
    if (expected && expected !== found.revision) fail(409, '発言が別の画面で変更されています。再読み込みしてください');
    mutate(found.record);
    found.record.modified = nowIso();
    const saved = await upload(p, found.path, jsonBytes(found.record), found.revision);
    cache.records.set(found.path, { revision: saved.revision, record: found.record });
    const roomId = String(found.record.room_id || '');
    return publicMessage({ name: found.name, revision: saved.revision, record: found.record },
      { [roomId]: await roomName(p, base, roomId) });
  }

  async function updateTags(p, base, body) {
    const tags = cleanTags(body.tags || []);
    const message = await rewriteMessage(p, base, body, record => { record.tags = tags; });
    await syncTopicTags(p, base, message).catch(() => {});
    return { ok: true, message };
  }

  async function setDeleted(p, base, body) {
    const deleted = body.deleted !== false;
    const message = await rewriteMessage(p, base, body, record => {
      if (deleted) { record.deleted = true; record.deleted_at = nowIso(); }
      else { delete record.deleted; delete record.deleted_at; }
    });
    return { ok: true, message };
  }

  // ------------------------------------------------------------------------------------
  // シート「メモチャット」のトピック
  // ------------------------------------------------------------------------------------

  const frontmatterLite = () => window.MeldexCloudFrontmatterLite;

  async function ensureSheet(p, base) {
    const folder = sheetDir(base);
    const note = join(folder, `${SHEET}.md`);
    let snapshot = null;
    try { snapshot = await p.readBytesSnapshot(note); }
    catch (error) { if (!isMissing(error)) throw error; }
    if (snapshot) {
      const text = decoder.decode(snapshot.bytes);
      const match = text.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      const front = match ? (frontmatterLite()?.yamlLite?.(match[1]) || {}) : {};
      if (front.type && front.type !== 'settings-db') fail(409, 'ホームフォルダの「メモチャット」がシートではありません');
      // 既にあるシートの設定はパソコン版が整える。Cloud版は書き換えない（読めない書き方を壊さない）。
      return folder;
    }
    const front = {
      type: 'settings-db', schema_version: 1, property_types: SHEET_PROPERTY_TYPES,
      [MARKER_KEY]: MARKER, view_config: SHEET_VIEWS,
    };
    const body = `# ${SHEET}\n\nメモチャットの発言の写しです。トピックは別のシートやボードへ移動できます。\n`;
    await createOnly(p, note, encoder.encode(frontmatterText(front, body)));
    return folder;
  }

  // パソコン版の PyYAML がそのまま読める「1行1キー、値はJSON」の形で書く。
  function frontmatterText(front, body) {
    const lines = ['---'];
    Object.entries(front).forEach(([key, value]) => {
      if (key && !key.startsWith('_')) lines.push(`${key}: ${JSON.stringify(value == null ? '' : value)}`);
    });
    lines.push('---', '');
    return lines.join('\n') + String(body || '').replace(/\s+$/, '') + '\n';
  }

  function candidate(value) { return [{ value, status: '採用' }]; }
  const tagValue = list => list.map(String).filter(Boolean).join(', ');

  function topicTitle(record) {
    const first = String(record.text || '').trim().split(/\r?\n/)[0]?.trim() || '';
    if (first) return safeFilename(first.slice(0, 40), 'メモ');
    const kinds = messageKinds(record);
    return safeFilename(kinds.length ? KIND_LABELS[kinds[0]] : 'メモ', 'メモ');
  }

  const mdLabel = text => String(text || '').replace(/[\[\]\r\n]+/g, ' ').trim();

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  // sources: [{ rel, mime, bytes }]（埋め込める画像の中身。発言の files/ からの相対パスで引く）
  function topicBody(record, roomLabel, sources) {
    const parts = [];
    const text = String(record.text || '').trim();
    if (text) { text.split(/\r?\n/).forEach(line => parts.push(line.replace(/\s+$/, ''))); parts.push(''); }
    const inline = (bytes, mime, alt) => {
      if (!bytes || bytes.length > MAX_TOPIC_INLINE_IMAGE) return false;
      parts.push(`![${mdLabel(alt)}](data:${mime};base64,${bytesToBase64(bytes)})`, '');
      return true;
    };
    const bytesOf = rel => (sources || []).find(entry => entry.rel === rel)?.bytes || null;
    if (record.drawing) inline(bytesOf(record.drawing), 'image/png', '手書きメモ');
    const files = [];
    (record.attachments || []).forEach(item => {
      if (item.kind === 'image' && INLINE_IMAGE.test(item.mime) && inline(bytesOf(item.file), item.mime, item.name)) return;
      const label = { image: '画像', video: '動画', audio: '音声' }[item.kind] || 'ファイル';
      files.push(`- ${label}: ${item.name}（${Math.max(1, Math.round((item.size || 0) / 1024))} KB）`);
    });
    if (files.length) parts.push('添付（本体はメモチャットにあります）:', ...files, '');
    const label = roomLabel ? `メモチャットの発言を開く（${roomLabel}）` : 'メモチャットの発言を開く';
    parts.push(`[${mdLabel(label)}](${messageLink(record.room_id, record.id)})`);
    return parts.join('\n').trim() + '\n';
  }

  function messageLink(roomId, messageId) {
    return `meldex-memo-chat://open?room=${roomId}&message=${messageId}`;
  }

  function topicFrontmatter(record, roomLabel, entityId) {
    const now = nowIso();
    return {
      type: 'settings-entry',
      id: entityId,
      category: SHEET,
      memo_chat: true,
      memo_chat_message_id: String(record.id),
      memo_chat_room_id: String(record.room_id),
      memo_chat_link: messageLink(record.room_id, record.id),
      created: String(record.created || now),
      modified: now,
      properties: {
        種別: candidate('メモチャット'),
        タグ: candidate(tagValue(record.tags || [])),
        追加日時: candidate(String(record.created || '')),
        ルーム: candidate(roomLabel),
        発言者: candidate(String(record.author || '')),
        内容: candidate(tagValue(messageKinds(record).map(kind => KIND_LABELS[kind]))),
      },
      relations: [],
    };
  }

  async function attachmentBytes(p, base, record) {
    const out = [];
    const roomId = String(record.room_id || '');
    const wanted = [];
    if (record.drawing) wanted.push({ rel: record.drawing, mime: 'image/png' });
    (record.attachments || []).forEach(item => {
      if (item.kind === 'image' && INLINE_IMAGE.test(item.mime) && (item.size || 0) <= MAX_TOPIC_INLINE_IMAGE) {
        wanted.push({ rel: item.file, mime: item.mime });
      }
    });
    for (const item of wanted) {
      try {
        const snapshot = await p.readBytesSnapshot(join(roomDir(base, roomId), item.rel));
        out.push({ rel: item.rel, mime: item.mime, bytes: new Uint8Array(snapshot.bytes) });
      } catch { /* 読めない画像は名前だけ載せる */ }
    }
    return out;
  }

  async function createTopic(p, base, found, sources) {
    const record = found.record;
    const topic = { ...(record.topic || {}) };
    const entityId = String(topic.entity_id || 'ent_' + randomHex(12));
    if (topic.status === 'created') return { status: 'created', path: String(topic.path || '') };
    let status;
    try {
      const folder = await ensureSheet(p, base);
      const roomLabel = await roomName(p, base, String(record.room_id));
      const stamp = String(record.created || nowIso()).replace(/[:-]/g, '').replace('T', '_').slice(0, 15);
      const stem = safeFilename(`${stamp}_${topicTitle(record)}_${String(record.id).slice(4, 12)}`, 'メモ');
      const taken = new Set((await listNames(p, folder, entry => entry.kind === 'file')).map(entry => entry.name.toLowerCase()));
      let name = `${stem}.md`;
      for (let counter = 1; taken.has(name.toLowerCase()); counter += 1) name = `${stem}_${String(counter).padStart(2, '0')}.md`;
      const body = `# ${escapeHtml(topicTitle(record))}\n\n` + topicBody(record, roomLabel, sources || await attachmentBytes(p, base, record));
      const path = join(folder, name);
      const saved = await upload(p, path, encoder.encode(frontmatterText(topicFrontmatter(record, roomLabel, entityId), body)), null);
      status = { status: 'created', path, provider_id: saved.id };
    } catch (error) {
      status = { status: 'pending', path: '', error: String(error?.message || error).slice(0, 300) };
    }
    // 発言側へトピックの場所を書き戻す（読んだ時の版を条件に）。
    try {
      const latest = await readJsonSnapshot(p, found.path);
      latest.data.topic = { entity_id: entityId, path: status.path, status: status.status };
      if (status.provider_id) latest.data.topic.provider_id = status.provider_id;
      if (status.error) latest.data.topic.error = status.error;
      const saved = await upload(p, found.path, jsonBytes(latest.data), latest.revision);
      cache.records.set(found.path, { revision: saved.revision, record: latest.data });
    } catch { /* 書き戻せなくてもトピックの場所は名前とIDで探し直せる */ }
    return { status: status.status, path: status.path, ...(status.error ? { error: status.error } : {}) };
  }

  async function retryTopics(p, base, body) {
    const roomId = safeId(body.room_id || DEFAULT_ROOM_ID, 'ルームID');
    const entries = await messageEntries(p, base, roomId);
    let created = 0;
    let pending = 0;
    for (const item of await loadRecords(p, base, roomId, entries)) {
      const topic = item.record.topic && typeof item.record.topic === 'object' ? item.record.topic : {};
      if (item.record.deleted || topic.status === 'created') continue;
      const result = await createTopic(p, base, { ...item, path: join(messagesDir(base, roomId), item.name) }, null);
      if (result.status === 'created') created += 1; else pending += 1;
    }
    return { ok: true, created, pending };
  }

  // パソコン版が書いた場所（絶対パス）と、Cloud版が書いた場所（Dropbox内の相対パス）の両方を、
  // Dropbox内の相対パスとして扱えるようにする。
  function relativeTopicPath(base, raw) {
    const text = String(raw || '').replace(/\\/g, '/');
    if (!text) return '';
    if (!/^[A-Za-z]:\//.test(text) && !text.startsWith('/')) return text.replace(/^\/+/, '');
    const marker = `/${SHEET}/`;
    const at = text.lastIndexOf(marker);
    if (at >= 0 && !text.slice(at + marker.length).includes('/')) return join(sheetDir(base), text.slice(at + marker.length));
    return '';
  }

  async function readHead(p, path) {
    try {
      const snapshot = await p.readBytesSnapshot(path);
      return { text: decoder.decode(snapshot.bytes), revision: String(snapshot.revision || '') };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  function topicMatches(path, text, messageId, entityId) {
    if (!text) return false;
    if (/\.mel-board$/i.test(path)) return text.includes(messageId) || (!!entityId && text.includes(entityId));
    const head = text.slice(0, 8192);
    if (!head.includes(messageId) && !(entityId && head.includes(entityId))) return false;
    return new RegExp(`(?:^|\\n)memo_chat_message_id:\\s*["']?${messageId}["']?\\s*(?:\\n|$)`).test(head)
      || (!!entityId && new RegExp(`(?:^|\\n)id:\\s*["']?${entityId}["']?\\s*(?:\\n|$)`).test(head) && /(?:^|\n)memo_chat:\s*true/.test(head));
  }

  async function locateTopic(p, base, body) {
    const found = await findMessage(p, base, body.room_id, body.message_id);
    const topic = found.record.topic && typeof found.record.topic === 'object' ? found.record.topic : {};
    const messageId = String(found.record.id);
    const entityId = String(topic.entity_id || '');
    const kindOf = path => (/\.mel-board$/i.test(path) ? 'board' : 'sheet-topic');
    const check = async path => {
      if (!path) return null;
      const head = await readHead(p, path).catch(() => null);
      return head && topicMatches(path, head.text, messageId, entityId) ? { kind: kindOf(path), path } : null;
    };
    let located = await check(relativeTopicPath(base, topic.path));
    if (!located && /^id:[A-Za-z0-9_-]+$/.test(String(topic.provider_id || ''))) {
      // 別のフォルダ・ボードへ移した後でも、作った時のDropboxのファイルIDで今の場所が分かる。
      try {
        const current = await p.resolveFileIdentity(topic.provider_id, relativeTopicPath(base, topic.path) || sheetDir(base), { kind: 'file' });
        located = await check(current);
      } catch { /* IDから辿れない（削除済み・別の保存先）時は次の手がかりへ */ }
    }
    if (!located) {
      // シート「メモチャット」の中で、発言IDの一部を名前に持つトピックだけを読む。
      const fragment = messageId.slice(4, 12).toLowerCase();
      const names = await listNames(p, sheetDir(base), entry => entry.kind === 'file' && /\.md$/i.test(entry.name)
        && entry.name.toLowerCase().includes(fragment));
      for (const entry of names) {
        located = await check(join(sheetDir(base), entry.name));
        if (located) break;
      }
    }
    if (!located) return { ok: true, found: false, status: topic.status || 'missing' };
    if (located.path !== String(topic.path || '')) {
      try {
        const latest = await readJsonSnapshot(p, found.path);
        latest.data.topic = { ...(latest.data.topic || {}), path: located.path, status: 'created' };
        const saved = await upload(p, found.path, jsonBytes(latest.data), latest.revision);
        cache.records.set(found.path, { revision: saved.revision, record: latest.data });
      } catch { /* 次回も同じ手順で見つかる */ }
    }
    return { ok: true, found: true, ...located };
  }

  async function openTopic(p, base, body) {
    const located = await locateTopic(p, base, body);
    if (!located.found) fail(404, 'トピックが見つかりません。削除されたか、別の保存先へ移動された可能性があります');
    const type = located.kind === 'board' ? 'board' : 'page';
    const url = new URL('Meldex.html', document.baseURI);
    url.searchParams.set('single', '1');
    url.searchParams.set('open', type);
    url.searchParams.set('path', located.path);
    return { ok: true, located, url: url.href };
  }

  async function syncTopicTags(p, base, message) {
    const path = relativeTopicPath(base, message.topic?.path);
    if (!path || !path.startsWith(sheetDir(base) + '/') || path.slice(sheetDir(base).length + 1).includes('/')) return;
    const lite = frontmatterLite();
    if (!lite?.readFrontmatter) return;
    const parsed = await lite.readFrontmatter(p, path);
    if (!parsed.exists || parsed.frontmatter?.memo_chat_message_id !== message.id) return;
    if (lite.isLossy?.(parsed.frontmatter)) return;
    const front = { ...parsed.frontmatter };
    front.properties = { ...(front.properties || {}), タグ: candidate(tagValue(message.tags || [])) };
    front.modified = nowIso();
    await upload(p, path, encoder.encode(lite.frontmatterText(front, parsed.body, path)), parsed.revision);
  }

  // ------------------------------------------------------------------------------------
  // 添付の表示（Dropboxから読み、端末内のURLにする）
  // ------------------------------------------------------------------------------------

  function attachmentPath(base, roomId, rel) {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean.startsWith('files/') || clean.split('/').includes('..')) fail(400, 'ファイルの指定が正しくありません');
    return join(roomDir(base, roomId), clean);
  }

  async function fileUrl(roomId, rel) {
    const p = await provider('read');
    const base = await homeBase(p);
    const path = attachmentPath(base, roomId, rel);
    if (!cache.blobs.has(path)) {
      const pending = (async () => {
        const snapshot = await p.readBytesSnapshot(path);
        const ext = (path.match(/\.[^./]+$/) || [''])[0].toLowerCase();
        return URL.createObjectURL(new Blob([snapshot.bytes], { type: EXT_MIME[ext] || 'application/octet-stream' }));
      })();
      cache.blobs.set(path, pending);
      pending.catch(() => cache.blobs.delete(path));
    }
    return cache.blobs.get(path);
  }

  // ------------------------------------------------------------------------------------
  // 画面からの要求（パソコン版と同じ /api/memo-chat/... の形）
  // ------------------------------------------------------------------------------------

  async function request(rawPath, options = {}) {
    const url = new URL(String(rawPath || ''), 'https://memo-chat.invalid');
    const path = url.pathname.replace(/^\/api/, '');
    const method = String(options.method || (options.body !== undefined ? 'POST' : 'GET')).toUpperCase();
    const body = options.body && typeof options.body === 'object' ? options.body : {};
    if (path === '/global-tags') {
      try { return await window.apiFetch?.('/global-tags', { silentError: true }) || { tags: [] }; }
      catch { return { tags: [] }; }
    }
    if (path === '/memo-chat/open-request/consume') return { ok: true, request: null };
    const write = method !== 'GET';
    const p = await provider(write ? 'readwrite' : 'read');
    const base = await homeBase(p);
    await ensureStore(p, base, { write: false });
    const params = url.searchParams;
    if (method === 'GET') {
      if (path === '/memo-chat/rooms') return listRooms(p, base);
      if (path === '/memo-chat/messages') return listMessages(p, base, params);
      if (path === '/memo-chat/message') return getMessage(p, base, params);
      if (path === '/memo-chat/search') return searchMessages(p, base, params);
      if (path === '/memo-chat/tags') return listTags(p, base);
    } else {
      if (path === '/memo-chat/rooms') return createRoom(p, base, body.name);
      if (path === '/memo-chat/room-update') return updateRoom(p, base, body);
      if (path === '/memo-chat/messages') return postMessage(p, base, body);
      if (path === '/memo-chat/message-tags') return updateTags(p, base, body);
      if (path === '/memo-chat/message-delete') return setDeleted(p, base, body);
      if (path === '/memo-chat/topic-retry') return retryTopics(p, base, body);
      if (path === '/memo-chat/locate-topic') return locateTopic(p, base, body);
      if (path === '/memo-chat/open-topic') return openTopic(p, base, body);
    }
    fail(404, 'この操作はCloud版では利用できません');
    return null;
  }

  function parseLink(value) {
    const match = String(value || '').trim().match(LINK_RE);
    return match ? { room_id: match[1], message_id: match[2] } : null;
  }

  window.MeldexMemoChatCloud = Object.freeze({
    isCloud,
    request,
    fileUrl,
    parseLink,
    messageLink,
    // テスト用: 端末内の読み込み結果を捨てる（別の端末での変更を確かめる時など）。
    resetCache() {
      cache.base = null;
      cache.records.clear();
      cache.rooms = null;
      cache.storeReady = false;
      cache.blobs.forEach(pending => pending.then(url => URL.revokeObjectURL(url)).catch(() => {}));
      cache.blobs.clear();
    },
  });
})();
