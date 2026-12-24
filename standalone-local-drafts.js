/* Durable local snapshots and raw records for editable standalone apps. */
(function () {
  'use strict';

  const DB_NAME = 'meldex-standalone-local-v1';
  const DB_VERSION = 1;
  const SNAPSHOTS = 'snapshots';
  const RAW = 'raw';
  let dbPromise = null;
  const instances = new Set();
  const NATIVE_STORAGE_KEY = 'meldex-native-draft-storage-v1';

  function nativeStorageIsNew() {
    if (!window.MeldexStandaloneNative) return false;
    try { return localStorage.getItem(NATIVE_STORAGE_KEY) !== '1'; }
    catch { return false; } // If the marker cannot be read, attempt recovery.
  }

  function openDb() {
    if (dbPromise) return dbPromise;
    // The native profile is new to this runtime. Mark it before the first DB
    // operation so a crash can never hide an existing recovery database.
    if (window.MeldexStandaloneNative) {
      try { localStorage.setItem(NATIVE_STORAGE_KEY, '1'); } catch { /* attempt DB anyway */ }
    }
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('この端末では端末内保存を利用できません'));
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SNAPSHOTS)) {
          const store = db.createObjectStore(SNAPSHOTS, { keyPath: 'id' });
          store.createIndex('appUpdated', ['appId', 'updatedAt']);
        }
        if (!db.objectStoreNames.contains(RAW)) db.createObjectStore(RAW, { keyPath: 'key' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('端末内保存を開けませんでした'));
    });
    return dbPromise;
  }

  async function transaction(storeName, mode, action) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;
      try { result = action(store); }
      catch (error) { reject(error); return; }
      tx.oncomplete = () => resolve(result?.result);
      tx.onerror = () => reject(tx.error || result?.error || new Error('端末内保存に失敗しました'));
      tx.onabort = () => reject(tx.error || new Error('端末内保存を中断しました'));
    });
  }

  function contextKey() {
    if (window.MeldexStandaloneNative) return 'native|' + String(window.MeldexStandaloneFS?.rootPathLabel?.() || '').replace(/\\/g, '/').toLowerCase();
    const status = window.MeldexStandaloneCloud?.getStatus?.() || {};
    const root = window.MeldexStandaloneCloud?.getActiveRoot?.() || {};
    return [status.provider || '', status.accountId || status.account_id || '', root.id || root.path || '']
      .map(value => String(value || '')).join('|');
  }

  function newId(prefix) {
    const value = crypto.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2));
    return `${prefix}_${value}`;
  }

  async function putRaw(key, value) {
    await transaction(RAW, 'readwrite', store => store.put({
      key: String(key), value: structuredClone(value), updatedAt: new Date().toISOString(),
    }));
    return true;
  }

  async function getRaw(key, fallback) {
    const row = await transaction(RAW, 'readonly', store => store.get(String(key)));
    return row ? structuredClone(row.value) : fallback;
  }

  async function putSnapshot(record) {
    await transaction(SNAPSHOTS, 'readwrite', store => store.put(structuredClone(record)));
    return record;
  }

  async function getSnapshot(id) {
    return transaction(SNAPSHOTS, 'readonly', store => store.get(String(id)));
  }

  async function deleteSnapshot(id) {
    await transaction(SNAPSHOTS, 'readwrite', store => store.delete(String(id)));
  }

  async function listApp(appId) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SNAPSHOTS, 'readonly');
      const request = tx.objectStore(SNAPSHOTS).getAll();
      request.onsuccess = () => resolve((request.result || [])
        .filter(row => row.appId === appId)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))));
      request.onerror = () => reject(request.error);
    });
  }

  function create(options) {
    const opts = options || {};
    if (!opts.appId || typeof opts.capture !== 'function') {
      throw new Error('端末内保存の初期化情報が不足しています');
    }
    // The editor generation and pending-draft contract is shared by all
    // standalone boards, regardless of the filesystem adapter.
    const board = opts.appId === 'board';
    const nativeBoard = board && typeof opts.getContext === 'function';
    const scopedBoard = board && !nativeBoard && typeof opts.getBoardContext === 'function';
    const makeState = () => ({
      // Capture the owner at open, not at the later auth-change or pagehide.
      boardContext: scopedBoard ? context() : '',
      unnamedBoard: scopedBoard && !path(),
      timer: 0,
      saving: false,
      syncing: false,
      localId: '',
      started: false,
      dirtyVersion: 0,
      localVersion: 0,
      finalVersion: 0,
      hasSnapshot: false,
      lastState: 'clean',
      lastError: '',
      savePromise: null,
      syncPromise: null,
      snapshotId: '',
      draftRevision: '',
      restoring: false,
      failedRestore: '',
    });
    let state = makeState();

    function startDocument() {
      if (!board) return;
      clearTimeout(state.timer);
      // The same root, name and revision can be reopened while old I/O is pending.
      state = { ...makeState(), started: state.started };
    }

    // Only the controller that verified the first explicit Save As can bind
    // an unnamed draft to a new destination. Retain its local row for migration.
    function adoptDestination() {
      if (!scopedBoard || !state.unnamedBoard || !path() || state.restoring) return false;
      const next = makeState();
      if (!next.boardContext) return false;
      clearTimeout(state.timer);
      state = {
        ...next, started: state.started, localId: state.localId, snapshotId: state.snapshotId,
        draftRevision: state.draftRevision, hasSnapshot: state.hasSnapshot,
        dirtyVersion: state.dirtyVersion, localVersion: state.localVersion,
      };
      return true;
    }

    function path() {
      return String(opts.getPath?.() || '').replace(/\\/g, '/');
    }

    function context(remote = path()) {
      if (nativeBoard) return 'native|' + String(opts.getContext() || '');
      if (scopedBoard) {
        const identity = opts.getBoardContext(remote);
        return typeof identity === 'string' && identity.trim() ? identity : '';
      }
      return contextKey();
    }

    function boundToBoard(remote, root) {
      return !scopedBoard || (!!root && root === state.boardContext && !remote === state.unnamedBoard);
    }

    // Bind before the first await. A temporary path is used only while opening
    // the synthetic document for recovery of a never-named board.
    function destination(temporaryPath = '', recovering = false) {
      if (opts.appId !== 'board') return () => true;
      const doc = state;
      const remote = path();
      const root = context(remote);
      return () => state === doc && (recovering || !doc.restoring) && !opts.isSwitching?.()
        && boundToBoard(remote, root) && (!remote || root !== 'native|') && root === context(remote)
        && (remote === path() || (!remote && temporaryPath === path()));
    }

    function recordId() {
      if (nativeBoard && path()) return opts.appId + ':' + context() + ':path:' + path();
      // Old path-only rows do not prove which folder or Cloud file they belong
      // to. Leave them intact and use a separate key for verified destinations.
      if (scopedBoard && path()) return 'board:destination:' + JSON.stringify([context(), path()]);
      if (window.MeldexStandaloneNative && path()) return `${opts.appId}:${contextKey()}:path:${path().toLowerCase()}`;
      if (path()) return `${opts.appId}:path:${path()}`;
      if (!state.localId) state.localId = newId(`${opts.appId}_local`);
      return `${opts.appId}:local:${state.localId}`;
    }

    function status(value, detail) {
      state.lastState = value;
      state.lastError = value === 'error' ? String(detail || '') : '';
      opts.onStatus?.(value, detail || '');
      window.dispatchEvent(new CustomEvent('meldex:standalone-local-status', {
        detail: { appId: opts.appId, status: value, message: detail || '' },
      }));
    }

    function belongs(record) {
      if (!board) return true;
      if (record.appId !== opts.appId) return false;
      // An adapter lacking owner information may finish its own writes only.
      if (!nativeBoard && !scopedBoard && record.pending && !ownsDraft(record)) return false;
      if (record.remotePath) {
        return record.remotePath === path() && record.contextKey === context()
          && context() !== 'native|' && record.id === recordId();
      }
      if (!nativeBoard) {
        return !path() && record.contextKey === context('') && !!record.localDocumentId
          && record.id === opts.appId + ':local:' + record.localDocumentId;
      }
      // Legacy unnamed drafts never targeted a file. They can be recovered
      // without a root and acquire one only on the first explicit Save As.
      return !record.contextKey || record.contextKey === 'native|' || record.contextKey === '||'
        || record.contextKey === context();
    }

    function canSaveCurrent() {
      return !board || (!state.restoring && boundToBoard(path(), context())
        && (!state.failedRestore || state.failedRestore !== recordId()));
    }

    function ownsDraft(record) {
      return record.id === state.snapshotId && (record.draftRevision || '') === state.draftRevision;
    }

    async function updateSnapshot(targetId, current, prepare) {
      const previousId = state.snapshotId && state.snapshotId !== targetId && path() ? state.snapshotId : '';
      if (!board) {
        let existing = await getSnapshot(targetId).catch(() => null);
        let migrate = false;
        if (!existing && previousId) {
          const previous = await getSnapshot(previousId).catch(() => null);
          if (previous && !previous.remotePath) {
            existing = previous;
            migrate = true;
          }
        }
        const record = prepare(existing, migrate);
        if (!record) return record;
        await putSnapshot(record);
        if (migrate) await deleteSnapshot(previousId);
        return record;
      }

      // Check ownership and replace the row in one transaction. A matching
      // filename or even matching text is not proof we recovered this draft.
      let written;
      await transaction(SNAPSHOTS, 'readwrite', store => {
        if (!current()) return;
        const target = store.get(targetId);
        const previous = previousId && store.get(previousId);
        // IndexedDB runs requests within this transaction in issuance order.
        (previous || target).onsuccess = () => {
          if (!current()) return;
          let existing = target.result;
          if (existing && !belongs(existing)) return;
          const migrate = !existing && previous?.result && !previous.result.remotePath
            && previous.result.localDocumentId === state.localId;
          if (migrate) existing = previous.result;
          if (existing?.pending && !ownsDraft(existing)) {
            state.failedRestore = targetId;
            status('error', '別の未送信の下書きがあるため保存を中止しました。もう一度開いてください');
            return;
          }
          const record = prepare(existing, migrate);
          if (!record || !current()) return;
          record.draftRevision = newId('draft');
          store.put(record);
          if (migrate) store.delete(previousId);
          written = record;
        };
      });
      if (!written || !current()) return false;
      state.draftRevision = written.draftRevision;
      return written;
    }

    async function saveNow() {
      const current = destination();
      if (!current()) return false;
      if (state.savePromise) {
        if (!board) return state.savePromise;
        const ok = await state.savePromise;
        if (!current() || (!ok && state.lastState === 'error')) return false;
        // A Save As or another edit may have overtaken the pending capture.
        if (!ok || state.snapshotId !== recordId() || state.dirtyVersion > state.localVersion) return saveNow();
        return true;
      }
      // Merely opening/closing a new board or native note must not manufacture an
      // unnamed draft and force a Save As dialog without any user edit.
      if ((board || window.MeldexStandaloneNative) && !state.dirtyVersion && !state.hasSnapshot) return true;
      const doc = state;
      const target = board && recordId();
      // Visibility changes and pagehide can arrive after an explicit save.
      // Acknowledged edits must not become pending again on the next launch.
      if (board && state.snapshotId === target && state.lastState === 'synced'
          && state.dirtyVersion <= state.finalVersion) return true;
      const remote = board && path();
      const scope = board && (nativeBoard && !remote ? 'native|' : context(remote));
      if (board && state.failedRestore === target) return false;
      const revision = board && opts.getRevision?.();
      const canSave = () => current() && (!board || revision === opts.getRevision?.());
      const captureVersion = state.dirtyVersion;
      state.saving = true;
      status('local-saving', '端末へ保存中…');
      doc.savePromise = (async () => {
        try {
          const snapshot = await opts.capture();
          if (!canSave()) return false;
          const targetId = target || recordId();
          const record = await updateSnapshot(targetId, canSave, existing => {
            const now = new Date().toISOString();
            return {
              id: targetId,
              appId: opts.appId,
              formatVersion: 1,
              localDocumentId: existing?.localDocumentId || state.localId || newId(`${opts.appId}_doc`),
              remotePath: board ? remote : path(),
              baseRevision: String(opts.getRevision?.() || existing?.baseRevision || ''),
              contextKey: board ? scope : existing?.contextKey || contextKey(),
              snapshot: structuredClone(snapshot),
              pending: true,
              state: 'local-saved',
              operationId: existing?.operationId || newId(`${opts.appId}_save`),
              createdAt: existing?.createdAt || now,
              updatedAt: now,
              retryCount: Number(existing?.retryCount || 0),
              lastError: '',
            };
          });
          if (!record || !current()) return false;
          state.snapshotId = targetId;
          state.localVersion = Math.max(state.localVersion, captureVersion);
          state.hasSnapshot = true;
          status(record.remotePath ? 'pending' : 'local-saved',
            record.remotePath ? '端末に保存済み・ファイル保存待ち' : '端末に保存済み・ファイル未作成');
          return true;
        } catch (error) {
          if (current()) status('error', '端末への保存に失敗: ' + (error?.message || error));
          return false;
        }
      })();
      try { return await doc.savePromise && current(); }
      finally {
        doc.saving = false;
        doc.savePromise = null;
      }
    }

    function schedule(event) {
      // 単独ボードの読込元パスやプロフィールの入力は文書の変更ではない。
      // 既に予約された本文の保存と、明示的な schedule() はそのまま通す。
      if (board && event?.target?.closest?.('[data-e2e-id="cf-prompt-overlay"], .sa-profile-popover')) return;
      const current = destination();
      if (!current()) return;
      clearTimeout(state.timer);
      state.dirtyVersion += 1;
      status('waiting', '自動保存待ち');
      state.timer = setTimeout(async () => {
        if (current() && await saveNow() && current()) await flush();
      }, Number(opts.debounceMs || 450));
    }

    async function markSynced(revision, savedSnapshot) {
      const current = destination();
      if (!current()) return false;
      const targetId = recordId();
      if (board && state.failedRestore === targetId) return false;
      const savedRevision = board && opts.getRevision?.();
      const version = state.dirtyVersion;
      const canMark = () => current() && (!board || (savedRevision === opts.getRevision?.()
        && version === state.dirtyVersion));
      const written = await updateSnapshot(targetId, canMark, (record, migrate) => {
        if (!record) return board ? false : undefined;
        if (migrate) {
          record.id = targetId;
          record.remotePath = path();
          if (board) record.contextKey = context();
        }
        if (opts.isSnapshotCurrent && (!opts.isSnapshotCurrent(record.snapshot)
            || (savedSnapshot && !opts.isSnapshotCurrent(savedSnapshot)))) return false;
        record.pending = false;
        record.state = 'synced';
        record.baseRevision = String(revision || opts.getRevision?.() || record.baseRevision || '');
        record.lastError = '';
        record.syncedAt = new Date().toISOString();
        return record;
      });
      if (!written) return written;
      if (!canMark()) return false;
      state.snapshotId = targetId;
      if (board) state.localVersion = Math.max(state.localVersion, version);
      state.finalVersion = Math.max(state.finalVersion, state.localVersion);
      status('synced', 'ファイルへ保存済み・同期済み');
      return true;
    }

    async function restoreLatest() {
      if (!board) return restoreCurrent();
      const doc = state;
      if (doc.restoring) return false;
      doc.restoring = true;
      try { return await restoreCurrent(); }
      finally { doc.restoring = false; }
    }

    async function restoreCurrent() {
      const current = destination('', true);
      const version = state.dirtyVersion;
      const revision = board && opts.getRevision?.();
      const canRestore = () => current() && (!board
        || (version === state.dirtyVersion && revision === opts.getRevision?.()));
      if (!current() || typeof opts.restore !== 'function') return false;
      if (nativeStorageIsNew() && typeof indexedDB.databases === 'function') {
        // The marker is a hint, not evidence that recovery data is absent.
        // Enumerate metadata without creating a database on a fresh profile.
        try {
          const databases = await indexedDB.databases();
          if (!databases.some(database => database.name === DB_NAME)) return false;
        } catch { /* Fall back to the normal recovery path. */ }
      }
      if (!canRestore()) return false;
      let rows;
      try {
        rows = board && path() ? [await getSnapshot(recordId())] : await listApp(opts.appId);
      } catch (error) {
        if (board && canRestore()) {
          if (path()) state.failedRestore = recordId();
          status('error', '下書きの読込に失敗: ' + (error?.message || error));
        }
        return false;
      }
      if (!canRestore()) return false;
      const currentPath = path();
      const record = rows.find(row => row?.pending && (
        currentPath ? row.remotePath === currentPath : !row.remotePath
      ) && (board ? belongs(row) : !window.MeldexStandaloneNative || row.contextKey === contextKey()));
      if (!record) return false;
      if (board) {
        state.failedRestore = record.id;
        const opening = destination(record.remotePath || `__local__/${record.localDocumentId || 'draft'}.mel-board`, true);
        try {
          const ok = await opts.restore(structuredClone(record.snapshot), record, opening);
          if (ok === false || !current()) return false;
        } catch (error) {
          if (current()) status('error', '下書きの復元に失敗: ' + (error?.message || error));
          return false;
        }
        state.failedRestore = '';
        state.draftRevision = record.draftRevision || '';
      }
      if (!currentPath && record.localDocumentId) state.localId = record.localDocumentId;
      if (!board) await opts.restore(structuredClone(record.snapshot), record);
      state.snapshotId = record.id;
      state.hasSnapshot = true;
      state.localVersion = Math.max(state.localVersion, 1);
      state.dirtyVersion = Math.max(state.dirtyVersion, 1);
      status(record.remotePath ? 'pending' : 'local-saved',
        record.remotePath ? '端末の未送信内容を復元しました' : '端末内の下書きを復元しました');
      return true;
    }

    async function discardCurrent() {
      const current = destination();
      if (!current()) return false;
      clearTimeout(state.timer);
      if (state.savePromise) await state.savePromise.catch(() => false);
      if (!current()) return false;
      if (state.syncPromise) await state.syncPromise.catch(() => false);
      if (!current()) return false;
      clearTimeout(state.timer);
      const currentId = recordId();
      if (board) {
        if (state.snapshotId && state.snapshotId !== currentId) return false;
        if (state.snapshotId) {
          let discarded = false;
          await transaction(SNAPSHOTS, 'readwrite', store => {
            const request = store.get(currentId);
            request.onsuccess = () => {
              if (!current() || (request.result && (!belongs(request.result) || !ownsDraft(request.result)))) return;
              store.delete(currentId);
              discarded = true;
            };
          });
          if (!discarded) return false;
        }
        if (!current()) return false;
        startDocument();
      } else {
        await deleteSnapshot(currentId).catch(() => {});
        if (state.snapshotId && state.snapshotId !== currentId) {
          await deleteSnapshot(state.snapshotId).catch(() => {});
        }
      }
      state.localId = newId('local');
      state.snapshotId = '';
      state.hasSnapshot = false;
      state.dirtyVersion = 0;
      state.localVersion = 0;
      state.finalVersion = 0;
      status('discarded', '');
    }

    async function flush() {
      const current = destination();
      if (!current()) return false;
      clearTimeout(state.timer);
      if (!state.dirtyVersion && !state.hasSnapshot && (board || nativeStorageIsNew())) return true;
      if (state.dirtyVersion > state.localVersion && !await saveNow()) return false;
      if (!current()) return false;
      if (state.syncPromise) return await state.syncPromise && current();
      if (typeof opts.sync !== 'function') return true;
      const targetId = recordId();
      if (board && (state.failedRestore === targetId || state.snapshotId !== targetId)) return false;
      const doc = state;
      const revision = board && opts.getRevision?.();
      const version = state.dirtyVersion;
      const canSync = () => current() && (!board || (version === state.dirtyVersion
        && version <= state.localVersion && revision === opts.getRevision?.()));
      const record = await getSnapshot(targetId).catch(() => null);
      if (!canSync() || (record && !belongs(record))) return false;
      if (board && (!record || !ownsDraft(record))) return false;
      if (!record?.pending || !record.remotePath) return true;
      if (board && opts.isSnapshotCurrent && !opts.isSnapshotCurrent(record.snapshot)) return false;
      if (board && state.syncPromise) return await state.syncPromise && current();
      const currentContext = context();
      if (record.contextKey && currentContext && record.contextKey !== currentContext) {
        record.state = 'destination-check';
        record.lastError = '保存先またはアカウントが変わっています';
        await putSnapshot(record);
        status('destination-check', '保存先を確認してください');
        return false;
      }
      state.syncing = true;
      status('final-saving', 'ファイルへ保存中…');
      doc.syncPromise = (async () => {
        try {
          if (!canSync()) return false;
          const snapshot = structuredClone(record.snapshot);
          const synced = board ? await opts.sync(snapshot, record, current) : await opts.sync(snapshot, record);
          // 保存待ちの間に編集された場合、古い内容の完了で新しい下書きを同期済みにしない。
          if (synced === false && nativeBoard && canSync()) {
            status('pending', '端末に保存済み・ファイル保存待ち');
          }
          if (synced === false || !current() || (board && state.dirtyVersion !== version)) return false;
          return (await markSynced(undefined, record.snapshot)) !== false && current();
        } catch (error) {
          if (!canSync()) return false;
          const message = String(error?.userMessage || error?.message || error);
          record.retryCount += 1;
          record.lastError = message.slice(0, 500);
          record.state = /conflict|競合|etag|revision|更新情報/i.test(message) ? 'conflict' : 'pending';
          if (board) {
            const written = await updateSnapshot(targetId, canSync, latest =>
              latest?.pending && latest.draftRevision === record.draftRevision ? record : false);
            if (!written || !canSync()) return false;
          } else {
            await putSnapshot(record);
          }
          status(record.state, record.state === 'conflict' ? '競合を確認してください' : '端末に保存済み・同期待ち');
          return false;
        }
      })();
      try { return await doc.syncPromise && current(); }
      finally {
        doc.syncing = false;
        doc.syncPromise = null;
      }
    }

    function hasPendingChanges() {
      return state.saving || state.dirtyVersion > state.localVersion || state.lastState === 'error';
    }

    function hasFinalDestination() {
      return !!path();
    }

    function getCloseState() {
      const pendingLocal = state.saving || state.dirtyVersion > state.localVersion;
      const failed = state.lastState === 'error';
      const unnamed = !hasFinalDestination() && state.hasSnapshot;
      return {
        appId: opts.appId,
        state: state.lastState,
        pendingLocal,
        saving: state.saving || state.syncing,
        failed,
        unnamed,
        hasSnapshot: state.hasSnapshot,
        hasFinalDestination: hasFinalDestination(),
        shouldWarn: pendingLocal || failed || unnamed,
        message: failed
          ? state.lastError
          : unnamed ? 'ファイル未作成です。保存場所と名前を決めてください'
            : pendingLocal ? '端末への保存が完了していません' : '',
      };
    }

    async function flushLocal() {
      clearTimeout(state.timer);
      return saveNow();
    }

    async function flushFinal() {
      const current = destination();
      if (!current() || !await flushLocal() || !current()) return false;
      if (!hasFinalDestination()) return false;
      return flush();
    }

    function start() {
      if (state.started) return;
      state.started = true;
      window.addEventListener('input', schedule, true);
      window.addEventListener('change', schedule, true);
      window.addEventListener('online', flush);
      window.addEventListener('meldex:standalone-auth-changed', flush);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          clearTimeout(state.timer);
          saveNow();
        }
      });
      window.addEventListener('pagehide', () => {
        clearTimeout(state.timer);
        saveNow();
      });
    }

    const api = {
      appId: opts.appId,
      start,
      startDocument,
      adoptDestination,
      destination,
      schedule,
      saveNow,
      saveNowLocal: saveNow,
      restoreLatest,
      flush,
      flushLocal,
      flushFinal,
      markSynced,
      discardCurrent,
      recordId,
      canSaveCurrent,
      hasPendingChanges,
      hasFinalDestination,
      getCloseState,
    };
    instances.add(api);
    window.dispatchEvent(new CustomEvent('meldex:standalone-save-contract', { detail: { appId: opts.appId } }));
    return api;
  }

  // M-035: a warm host loads the page before it knows which file to open.
  // Opening the database then keeps its 50-90 ms out of the time after the
  // window shows. Only when the marker says this profile already has it, so a
  // fresh profile still never creates an empty recovery database.
  if (window.MeldexStandaloneNative && !nativeStorageIsNew()) {
    const early = openDb();
    early.catch(() => { if (dbPromise === early) dbPromise = null; });
  }

  window.MeldexStandaloneLocalDrafts = {
    create,
    putRaw,
    getRaw,
    putSnapshot,
    getSnapshot,
    listApp,
    getInstances: () => Array.from(instances),
  };
})();
