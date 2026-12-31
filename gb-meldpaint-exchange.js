/* Explicit desktop exchange. Paint owns paint.json. Meldex only creates requests.
 * The OS grants a directory handle, never a path supplied by the other app. */
(function () {
  'use strict';
  const limit = 16 * 1024 * 1024;
  const capabilities = Object.freeze(['scenario-scope-v1','scenario-cast-v1','scenario-cast-catalog-v1','schedule-delta-v1','receipt-v1','roster-v1','task-actuals-v1']);
  async function digest(bytes) {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
  }

  function scope() {
    const ws = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    return String(ws.workspaceId || ws.id || window.MeldexWorkspaces?.getActiveId?.() || ws.workspace_id || '');
  }

  async function workspaceId() {
    if (scope()) return scope();
    const ws = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    const root = ws.vaultNamespace || ws.path || (typeof state !== 'undefined' && state.vaultPath);
    return root ? digest(new TextEncoder().encode(String(root))) : '';
  }

  let handleDbPromise = null;
  const cachedHandles = new Map();

  function openHandleDb() {
    if (handleDbPromise) return handleDbPromise;
    handleDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('meldex-paint-handles', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('links');
      req.onsuccess = () => {
        req.result.onclose = () => { handleDbPromise = null; };
        resolve(req.result);
      };
      req.onerror = () => { handleDbPromise = null; reject(req.error); };
    });
    return handleDbPromise;
  }

  async function handleFor(key, value, alias) {
    if (!value && cachedHandles.has(key)) return cachedHandles.get(key);
    const db = await openHandleDb();
    const result = await new Promise((resolve, reject) => {
      const tx = db.transaction('links', value ? 'readwrite' : 'readonly');
      const store = tx.objectStore('links');
      const request = value ? store.put(value, key) : store.get(key);
      if (value && alias && alias !== key) store.put(value, alias);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
    if (value) {
      cachedHandles.set(key, value);
      if (alias && alias !== key) cachedHandles.set(alias, value);
    } else if (result) {
      cachedHandles.set(key, result);
    }
    return result;
  }

  async function readWithRaw(dir, name) {
    const fileHandle = await dir.getFileHandle(name);
    const file = await fileHandle.getFile();
    if (file.size > limit) throw new Error('連携ファイルが16MBを超えています');
    const raw = await file.text();
    return { raw, data: JSON.parse(raw), fileHandle };
  }

  async function read(dir, name) {
    return (await readWithRaw(dir, name)).data;
  }

  function supports(source, name) {
    const list = source?.capabilities;
    return Array.isArray(list) && list.every(c => typeof c === 'string' && c)
      && new Set(list).size === list.length && list.includes(name);
  }

  function comparison(kind, sent, now) {
    const cells = data => kind === 'scenario' ? (data.pages || []).flatMap(p => (p.lines || p.rows || []).map(r => [
      JSON.stringify([p.page_id || p.page_uid,r.file_layer_id || '',r.line_uid ?? r.rowId]),
      [r.speaker_name ?? r.type,r.character_id,r.character_name,r.dialogue_type_id,r.dialogue_type_name,r.body_utf8 ?? r.body,
        (r.rubies || []).map(v=>v.reading ?? v.rubyText).join('、')].join(' ')]))
      : (data.tasks || []).map(t => [t.page_uid + '/' + t.layer_id, [t.start,t.end,t.order].join(' ')]);
    const a = new Map(cells(sent)), b = new Map(cells(now));
    const lines = [];
    for (const id of new Set([...a.keys(),...b.keys()])) {
      if (a.get(id) === b.get(id)) continue;
      lines.push(String(id).slice(0,64) + '　Meldex ' + (a.get(id) ?? '対象外').slice(0,100)
        + ' ／ Paint ' + (b.get(id) ?? '対象外').slice(0,100));
      if (lines.length === 8) break;
    }
    return lines.join('\n') || '表示対象の本文・予定に差はありません。担当先と版も確認してください。';
  }

  async function reviewRequest(dir, snapshot, journal) {
    const raw = window.localStorage?.getItem(journal);
    if (!raw) return;
    const last = JSON.parse(raw);
    if (!/^[a-f0-9-]{36}$/i.test(last.id) || !['scenario','schedule'].includes(last.kind)
        || !Number.isSafeInteger(last.base) || last.base > snapshot.revision) throw new Error('前回の要求と版を確認してください');
    const sent = await read(dir,'meldex-' + last.id + '.json');
    if (sent.request_id !== last.id || sent.base_revision !== last.base || sent.kind !== last.kind
        || sent.workspace_id !== snapshot.workspace_id || sent.work_id !== snapshot.work_id)
      throw new Error('前回の送信先が一致しません');
    let state = 'unconfirmed';
    if (last.receipt && supports(snapshot,'receipt-v1')) {
      let reply;
      try { reply = await read(dir,'receipt-' + last.id + '.json'); }
      catch (e) { if (e.name !== 'NotFoundError') throw e; }
      if (!reply) throw new Error('Paintの受理通知を待っています。原稿を保存し、Paintで同期してください');
      if (reply.protocol_version !== 2 || reply.request_id !== last.id || reply.kind !== last.kind
          || reply.base_revision !== last.base || reply.work_id !== snapshot.work_id || reply.workspace_id !== snapshot.workspace_id
          || !['pending','accepted','conflict','rejected'].includes(reply.status))
        throw new Error('受理通知の対象または版が異なります');
      state = reply.status;
      if (state === 'pending' || (state === 'accepted' && (reply.saved !== true ||
          !Number.isSafeInteger(reply.revision) || reply.revision <= last.base || reply.revision > snapshot.revision)))
        throw new Error('Paintの保存と確定版の発行を待っています');
    }
    if (state === 'unconfirmed' && last.base === snapshot.revision)
      throw new Error('同じ版に送信済みです。Paintで反映・保存して再同期してください。受理は未確認です');
    if (state === 'accepted') {
      if (typeof showStatus === 'function') showStatus('Paintで前回の変更が保存されました');
    } else {
      const label = state === 'conflict' ? '前回の要求が競合しました' : state === 'rejected' ? '前回の要求は拒否されました' : '旧版のため前回の受理は未確認です';
      const message = label + '（基準版 ' + last.base + ' → 最新版 ' + snapshot.revision + '）\n'
        + comparison(last.kind,sent.data,snapshot) + '\n最新の内容で再照合しますか？ 競合する変更は上書きしません。';
      if (!await cfConfirm(message)) throw new DOMException('中止しました','AbortError');
    }
    if (window.localStorage.getItem(journal) === raw) window.localStorage.removeItem(journal);
  }

  // Paint marks a previously verified team unavailable before making the
  // snapshot read-only. Drop the matching local permission cache even then.
  async function checkRoster(data, workspace, work) {
    if (!supports(data,'roster-v1') || data.roster_status === 'verified') return;
    if (data.protocol_version === 2 && data.workspace_id === workspace && (!work || data.work_id === work)
        && typeof data.work_id === 'string' && /^[\w-]{1,128}$/.test(data.work_id)
        && Number.isSafeInteger(data.revision) && data.revision > 0 && await workspaceId() === workspace) {
      await window.MeldexProductionApi?.importPaintTasks?.({
        current_user:typeof getUsername === 'function' ? getUsername() : '',
        roster_unavailable:true, work_id:data.work_id, workspace_id:workspace, revision:data.revision
      });
    }
    throw new Error('Paintの名簿と共有フォルダの権限を再確認し、予定を同期してください');
  }

  async function connect(key, workspace, work, select = false, existingOnly = false) {
    if (!workspace || !window.showDirectoryPicker || window.MeldexRuntimeAdapter?.isBrowserDataMode?.())
      throw new Error('この環境では連携フォルダを使用できません。JSONの入出力をご利用ください');
    const slot = JSON.stringify([workspace, key]);
    let dir = !select && await handleFor(slot);
    if (!dir && existingOnly) return null;
    if (!dir || await dir.requestPermission({mode:'readwrite'}) !== 'granted')
      dir = await window.showDirectoryPicker({mode:'readwrite', id:'meldpaint-exchange'});
    let snapshot, snapshotRaw, paintHandle;
    try {
      const loaded = await readWithRaw(dir, 'paint.json');
      snapshot = loaded.data;
      snapshotRaw = loaded.raw;
      paintHandle = loaded.fileHandle;
    }
    catch (error) {
      if (error.name !== 'NotFoundError' || key !== 'schedule') throw error;
      throw new Error('先にPaintで連携用ワークスペースIDを指定し、予定を連携フォルダに保存してください');
    }
    await checkRoster(snapshot, workspace, work);
    if (snapshot?.protocol_version !== 2 || snapshot.workspace_id !== workspace
        || typeof snapshot.work_id !== 'string' || !/^[\w-]{1,128}$/.test(snapshot.work_id) || (work && snapshot.work_id !== work)
        || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1
        || snapshot.dirty !== false || snapshot.writable !== true)
      throw new Error('作品、ワークスペース、編集権限とPaintの保存状態を確認してください');
    const journal = 'meldex.paint.request.' + JSON.stringify([workspace,snapshot.work_id]);
    async function review() {
      await reviewRequest(dir,snapshot,journal);
      await check();
    }
    async function check() {
      const file = await paintHandle.getFile();
      if (file.size > limit) throw new Error('連携ファイルが16MBを超えています');
      const raw = await file.text();
      if (raw === snapshotRaw && (!supports(snapshot, 'roster-v1') || snapshot.roster_status === 'verified')) return;
      const latest = JSON.parse(raw);
      await checkRoster(latest, workspace, snapshot.work_id);
      if (raw !== snapshotRaw && JSON.stringify(latest) !== JSON.stringify(snapshot))
        throw new Error('Paintで変更がありました。再度同期してください');
    }
    async function remember() {
      await handleFor(slot, dir, JSON.stringify([workspace, 'work:' + snapshot.work_id]));
    }
    async function publish(kind, data, valid) {
      if (kind !== 'preview' && window.localStorage?.getItem(journal))
        throw new Error('送信済みの要求があります。Paintで保存後に再同期してください');
      const request_id = crypto.randomUUID();
      // 予定や画像の送受信では文書の属性を交渉しない。
      const scenario = kind === 'scenario' && snapshot.sourceDocumentId &&
        key === 'scenario:' + snapshot.sourceDocumentId && data.sourceDocumentId === snapshot.sourceDocumentId &&
        data.work_id === snapshot.work_id && data.workspace_id === workspace;
      const common = capabilities.filter(name => (!name.startsWith('scenario-cast-') || scenario) && supports(snapshot,name));
      if (kind === 'scenario') {
        const hasRows = data.pages?.some(p => p.rows?.some(r => ['character_id','character_name','dialogue_type_id','dialogue_type_name']
          .some(k => k in r)));
        if ((hasRows && !common.includes('scenario-cast-v1')) ||
            ('cast_catalog' in data && !common.includes('scenario-cast-catalog-v1')))
          throw new Error('キャラ・タイプの連携先と対応機能を再確認してください');
      }
      const body = JSON.stringify({protocol_version:2, kind, request_id, workspace_id:workspace,
        work_id:snapshot.work_id, base_revision:snapshot.revision, data,
        ...(kind !== 'preview' && common.length ? {capabilities:common} : {})});
      if (new Blob([body]).size > limit) throw new Error('連携データが16MBを超えています');
      await check();
      if (!valid()) throw new Error('同期先が変わりました');
      const file = await dir.getFileHandle('meldex-' + request_id + '.json', {create:true});
      const stream = await file.createWritable({mode:'exclusive'});
      try {
        if ((await file.getFile()).size) throw new Error('同期要求が重複しています');
        await stream.write(body);
        await check();
        if (!valid()) throw new Error('同期先が変わりました');
        await stream.close();
        if (kind !== 'preview') window.localStorage?.setItem(journal,JSON.stringify({id:request_id,kind,base:snapshot.revision,receipt:supports(snapshot,'receipt-v1')}));
      } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
      }
      return request_id;
    }
    function send(kind,data,valid) {
      return window.navigator?.locks ? window.navigator.locks.request(journal,()=>publish(kind,data,valid)) : publish(kind,data,valid);
    }
    async function refresh() {
      const fresh = await read(dir,'paint.json');
      await checkRoster(fresh, workspace, snapshot.work_id);
      if (fresh.work_id !== snapshot.work_id || fresh.workspace_id !== workspace || fresh.protocol_version !== 2
          || !Number.isSafeInteger(fresh.revision) || fresh.revision < snapshot.revision || fresh.dirty !== false || fresh.writable !== true)
        throw new Error('再取得した対象の作品と保存状態を確認してください');
      return fresh;
    }
    return {snapshot, check, remember, send, review, refresh, dir};
  }

  async function previewReply(dir, name, valid) {
    // Wake on the requested JSON only. Keep timed reads for unsupported file
    // systems, missed events and handles published before their data is closed.
    let observer, wake, signals = 0, rafId = 0, rafActive = true;
    const pumpStart = typeof performance !== 'undefined' ? performance.now() : 0;
    const pumpIdleFrames = () => {
      if (!rafActive || typeof window.requestAnimationFrame !== 'function') return;
      if (pumpStart && (performance.now() - pumpStart) > 1000) return;
      rafId = window.requestAnimationFrame(pumpIdleFrames);
    };
    pumpIdleFrames();
    try {
      if (typeof window.FileSystemObserver === 'function') {
        try {
          observer = new window.FileSystemObserver(records => {
            if (records.some(r => r.relativePathComponents?.[0] === name)) wake?.();
          });
          await observer.observe(dir, {recursive:false});
        } catch { observer?.disconnect(); observer = null; }
      }
      for (let remaining = 60000, delay = 16; remaining > 0 && valid();) {
        const wait = Math.min(observer ? 250 : (remaining > 58000 ? 64 : 500), observer ? 250 : delay, remaining);
        const early = await new Promise(resolve => {
          const timer = setTimeout(() => resolve(false), wait);
          wake = () => { clearTimeout(timer); resolve(true); };
        });
        wake = null;
        if (early) {
          // A new handle may first appear with zero bytes. Also accept the
          // close notification, but bound spurious wakeups before falling back.
          if (++signals >= 3) {
            observer.disconnect();
            observer = null;
          }
        } else {
          remaining -= wait;
          delay *= 2;
        }
        if (!valid()) break;
        try {
          const file = await (await dir.getFileHandle(name)).getFile();
          if (!file.size) continue;
          if (file.size > limit) throw new Error('連携ファイルが16MBを超えています');
          return JSON.parse(await file.text());
        } catch (e) { if (e.name !== 'NotFoundError') throw e; }
      }
    } finally {
      rafActive = false;
      if (rafId && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
      observer?.disconnect();
    }
    return null;
  }

  function validPngDimensions(bytes, expectedWidth, expectedHeight) {
    if (bytes.byteLength < 37) return false;
    const view = new DataView(bytes);
    if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return false;
    if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return false;
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (!width || !height || width * height > 64000000) return false;
    if (view.getUint32(bytes.byteLength - 8) !== 0x49454e44) return false;
    return width === expectedWidth && height === expectedHeight;
  }

  async function preview(link, percent, valid) {
    const query = new URL(link).searchParams;
    const work = query.get('work_id');
    const workspace = await workspaceId();
    if (!workspace || !window.indexedDB || !window.showDirectoryPicker) return null;
    const channel = await connect('work:' + work, workspace, work, false, true);
    if (!channel) return null;
    const target = {page_uid:query.get('page_id'), panel_uid:query.get('panel_id'),
      file_layer_id:query.get('file_layer_id'), preview_percent:Number(percent)};
    const request = await channel.send('preview', target, valid);
    window.MeldPaintExchange.launch(link + '&preview_percent=' + percent + '&request_id=' + request);
    const stem = 'preview-' + request;
    const reply = await previewReply(channel.dir, stem + '.json', valid);
    if (reply && valid()) {
      if (reply.status !== 'ok' || reply.request_id !== request || reply.workspace_id !== workspace
          || reply.work_id !== work || reply.composite !== 'parent-page'
          || Object.keys(target).some(k => reply[k] !== target[k]))
        throw new Error('依頼したページの統合画像を取得できませんでした');
      const file = await (await channel.dir.getFileHandle(stem + '.png')).getFile();
      if (!file.size || file.size > 32*1024*1024)
        throw new Error('画像の照合に失敗しました');
      const bytes = await file.arrayBuffer();
      if (await digest(bytes) !== reply.sha256)
        throw new Error('画像の照合に失敗しました');
      if (!validPngDimensions(bytes, reply.width, reply.height))
        throw new Error('統合画像の寸法または形式が一致しません');
      await channel.check();
      if (!valid()) throw new Error('画像の取得を中止しました。タスクを確認して再試行してください');
      return new File([bytes], stem + '.png', {type:'image/png'});
    }
    throw new Error('画像の取得を中止しました。タスクを確認して再試行してください');
  }
  function launch(uri) {
    if (!/^meldpaint:\/\/open\?protocol_v=2&/.test(uri)) throw new Error('担当原稿のリンクが不正です');
    window.location.assign(uri);
  }

  window.MeldPaintExchange = {connect, scope, workspaceId, preview, comparison, capabilities, launch};
})();
