/* Meldex共通の操作進捗状態。
   表示場所に依存せず、前景操作・バックグラウンドジョブ・同時処理を一意なハンドルで管理する。 */
(function () {
  'use strict';

  const TERMINAL = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'unknown']);
  const DEFAULT_DELAY_MS = 250;
  const DEFAULT_SUCCESS_DISMISS_MS = 1800;
  const records = new Map();
  const subscribers = new Set();
  let nextId = 1;

  function _number(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function _id(prefix) {
    const safePrefix = String(prefix || 'operation').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'operation';
    return safePrefix + '-' + Date.now().toString(36) + '-' + (nextId++).toString(36);
  }

  function _details(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 50).map(function (item) {
      if (item && typeof item === 'object') {
        return {
          stage: String(item.stage || ''),
          path: String(item.path || item.name || ''),
          message: String(item.message || item.error || ''),
        };
      }
      return { stage: '', path: '', message: String(item || '') };
    });
  }

  // 進捗から開ける作業対象（チャット、ファイル等）。open は呼出し元が渡す関数。
  function _links(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 4).filter(function (item) {
      return item && typeof item.open === 'function' && String(item.label || '').trim();
    }).map(function (item) {
      return { label: String(item.label), title: String(item.title || item.label), open: item.open };
    });
  }

  function _snapshot(record) {
    if (!record) return null;
    const state = record.state;
    return {
      id: state.id,
      kind: state.kind,
      settingsPanel: state.settingsPanel,
      label: state.label,
      phase: state.phase,
      currentItem: state.currentItem,
      target: state.target,
      targetTitle: state.targetTitle,
      status: state.status,
      mode: state.mode,
      processed: state.processed,
      total: state.total,
      percent: state.percent,
      rate: state.rate,
      eta: state.eta,
      message: state.message,
      error: state.error,
      summary: state.summary,
      details: state.details.map(function (item) { return Object.assign({}, item); }),
      links: state.links.map(function (item) { return Object.assign({}, item); }),
      detailCount: state.detailCount,
      startedAt: state.startedAt,
      updatedAt: state.updatedAt,
      completedAt: state.completedAt,
      visible: state.visible,
      background: state.background,
      showInTray: state.showInTray,
      origin: state.origin,
      originPlacement: state.originPlacement,
      cancellable: state.cancellable,
      retryable: state.retryable,
      persistentJobId: state.persistentJobId,
      priority: state.priority,
      attentionKey: state.attentionKey,
      retryLabel: state.retryLabel,
      notices: state.notices.slice(),
    };
  }

  function _emit(record, reason) {
    const detail = { reason: reason || 'update', operation: _snapshot(record), operations: list() };
    subscribers.forEach(function (listener) {
      try { listener(detail); } catch (error) { console.error('進捗表示の更新に失敗しました', error); }
    });
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('meldex-operation-progress', { detail: detail }));
    }
  }

  function _computePercent(state) {
    if (state.mode !== 'determinate' || !(state.total > 0)) return null;
    return Math.max(0, Math.min(100, Math.round((state.processed / state.total) * 100)));
  }

  function _clearTimer(record, name) {
    if (!record || !record[name]) return;
    clearTimeout(record[name]);
    record[name] = null;
  }

  function _show(record) {
    if (!record || TERMINAL.has(record.state.status) && record.state.status === 'succeeded') return;
    _clearTimer(record, 'showTimer');
    if (record.state.visible) return;
    record.state.visible = true;
    record.state.updatedAt = Date.now();
    _emit(record, 'show');
  }

  function _scheduleShow(record, delayMs) {
    const delay = Math.max(0, _number(delayMs, DEFAULT_DELAY_MS));
    if (delay === 0) {
      _show(record);
      return;
    }
    record.showTimer = setTimeout(function () { _show(record); }, delay);
  }

  function _disposeRecord(record, reason) {
    if (!record || !records.has(record.state.id)) return false;
    _clearTimer(record, 'showTimer');
    _clearTimer(record, 'dismissTimer');
    records.delete(record.state.id);
    if (record.onDispose) {
      const callback = record.onDispose;
      record.onDispose = null;
      try { callback(_snapshot(record), reason || 'dispose'); } catch (error) { console.error('進捗の後処理に失敗しました', error); }
    }
    _emit(record, reason || 'dispose');
    return true;
  }

  function _patch(record, values, reason) {
    if (!record || !records.has(record.state.id) || TERMINAL.has(record.state.status)) return _snapshot(record);
    const next = values || {};
    if (next.phase !== undefined && String(next.phase || '') !== record.state.phase) {
      record.state.message = '';
      record.state.currentItem = '';
      record.state.rate = null;
      record.state.eta = null;
    }
    if (next.label !== undefined) record.state.label = String(next.label || '処理中');
    if (next.phase !== undefined) record.state.phase = String(next.phase || '');
    if (next.currentItem !== undefined) record.state.currentItem = String(next.currentItem || '');
    // 処理中の対象（ファイル移動では「移動元 → 移動先」）。全文はツールチップに使う。
    if (next.target !== undefined) record.state.target = String(next.target || '');
    if (next.targetTitle !== undefined) record.state.targetTitle = String(next.targetTitle || '');
    if (next.message !== undefined) record.state.message = String(next.message || '');
    if (next.details !== undefined) record.state.details = _details(next.details);
    if (next.links !== undefined) record.state.links = _links(next.links);
    if (next.detailCount !== undefined) record.state.detailCount = Math.max(record.state.details.length, _number(next.detailCount, 0));
    if (next.status && !TERMINAL.has(next.status)) record.state.status = String(next.status);
    if (next.total !== undefined) {
      const total = _number(next.total, null);
      record.state.total = total != null && total > 0 ? total : null;
      record.state.mode = record.state.total ? 'determinate' : 'indeterminate';
    }
    if (next.processed !== undefined) record.state.processed = Math.max(0, _number(next.processed, 0));
    if (next.mode === 'determinate' || next.mode === 'indeterminate') record.state.mode = next.mode;
    if (record.state.mode === 'determinate' && !(record.state.total > 0)) record.state.mode = 'indeterminate';
    record.state.percent = _computePercent(record.state);
    if (next.rate !== undefined) record.state.rate = _number(next.rate, null);
    if (next.eta !== undefined) record.state.eta = _number(next.eta, null);
    if (next.persistentJobId !== undefined) record.state.persistentJobId = String(next.persistentJobId || '');
    if (next.cancellable !== undefined) record.state.cancellable = !!next.cancellable;
    if (next.retryable !== undefined) record.state.retryable = !!next.retryable;
    if (typeof next.retry === 'function') {
      record.retry = next.retry;
      record.state.retryable = true;
    }
    record.state.updatedAt = Date.now();
    _emit(record, reason || 'update');
    return _snapshot(record);
  }

  // 実行中の見出し（「〜しています」「〜中」）を、成功後は結果の言い方（「〜しました」）へ直す。
  // 呼び出し側が succeed({ label }) で完了後の見出しを渡した場合はそれを使う。
  function completedLabel(label) {
    const text = String(label || '').replace(/(?:\.{3}|…|・・・)\s*$/, '').trim();
    if (!text) return text;
    let match = text.match(/^(.*)(?:して|し)(?:います|いる|おります)$/);
    if (match && match[1]) return match[1] + 'しました';
    match = text.match(/^(.*)て(?:います|いる|おります)$/);
    if (match && match[1]) return match[1] + 'ました';
    match = text.match(/^(.*[一-鿿゠-ヿA-Za-z0-9])中$/);
    if (match && match[1].length >= 2) return match[1] + 'しました';
    match = text.match(/^(.*[ぁ-ん])中$/);
    if (match && match[1].length >= 2) return match[1] + 'ました';
    return text;
  }

  function endedLabel(label) {
    const text = String(label || '').replace(/(?:\.{3}|…|・・・)\s*$/, '').trim();
    const match = text.match(/^(.*[一-鿿゠-ヿA-Za-z0-9ぁ-ん])中$/);
    if (match && match[1].length >= 2) return match[1];
    return text;
  }

  function _finish(record, status, values) {
    if (!record || !records.has(record.state.id) || TERMINAL.has(record.state.status)) return _snapshot(record);
    const next = values || {};
    _clearTimer(record, 'showTimer');
    if (status === 'succeeded') {
      record.state.label = next.label !== undefined && String(next.label || '').trim()
        ? String(next.label)
        : completedLabel(record.state.label);
    } else if (next.label !== undefined && String(next.label || '').trim()) {
      record.state.label = String(next.label);
    } else {
      // 終わった処理に「〜中」「〜しています」を残さない（「ファイルを移動中 一部失敗」は、まだ動いているのか
      // 止まったのか分からず不安にさせていた: 2026-11-24 利用者の報告）。
      record.state.label = endedLabel(record.state.label);
    }
    record.state.status = status;
    record.state.cancellable = false;
    record.state.completedAt = Date.now();
    record.state.updatedAt = record.state.completedAt;
    if (next.summary !== undefined) record.state.summary = String(next.summary || '');
    if (next.message !== undefined) record.state.message = String(next.message || '');
    if (next.error !== undefined) record.state.error = String(next.error?.message || next.error || '');
    if (typeof next.retry === 'function') {
      record.retry = next.retry;
      record.state.retryable = true;
    }
    if (next.details !== undefined) record.state.details = _details(next.details);
    if (next.attentionKey !== undefined) record.state.attentionKey = String(next.attentionKey || '');
    if (next.retryLabel !== undefined) record.state.retryLabel = String(next.retryLabel || '');
    if (Array.isArray(next.notices)) record.state.notices = next.notices.map(function (item) { return String(item || ''); }).filter(Boolean);
    if (next.detailCount !== undefined) record.state.detailCount = Math.max(record.state.details.length, _number(next.detailCount, 0));
    if (status === 'succeeded' && record.state.mode === 'determinate' && record.state.total > 0) {
      record.state.processed = record.state.total;
      record.state.percent = 100;
    }
    const needsAttention = status === 'failed' || status === 'partial' || status === 'unknown';
    if (status === 'unknown') record.state.retryable = false;
    if (needsAttention && !record.state.visible) record.state.visible = true;
    _emit(record, status);
    const configuredDismiss = next.dismissMs !== undefined ? next.dismissMs : record.dismissMs;
    const dismissMs = configuredDismiss !== undefined
      ? Math.max(0, _number(configuredDismiss, 0))
      : (status === 'succeeded' || status === 'cancelled' ? DEFAULT_SUCCESS_DISMISS_MS : null);
    if (!record.state.visible && !needsAttention) {
      _disposeRecord(record, 'fast-complete');
    } else if (dismissMs != null) {
      record.dismissTimer = setTimeout(function () { _disposeRecord(record, 'auto-dismiss'); }, dismissMs);
    }
    return _snapshot(record);
  }

  function _handle(record) {
    return {
      id: record.state.id,
      update: function (values) { return _patch(record, values, 'update'); },
      showNow: function () { _show(record); return _snapshot(record); },
      setPersistentJobId: function (jobId) { return _patch(record, { persistentJobId: jobId }, 'job-id'); },
      succeed: function (values) { return _finish(record, 'succeeded', values); },
      partial: function (values) { return _finish(record, 'partial', values); },
      unknown: function (values) { return _finish(record, 'unknown', values); },
      fail: function (values) {
        const payload = values instanceof Error ? { error: values } : values;
        return _finish(record, 'failed', payload);
      },
      cancelled: function (values) { return _finish(record, 'cancelled', values); },
      requestCancel: function () { return requestCancel(record.state.id); },
      retry: function () { return retry(record.state.id); },
      dispose: function () { return _disposeRecord(record, 'dispose'); },
      getState: function () { return _snapshot(record); },
    };
  }

  function begin(options) {
    const opts = options || {};
    const requestedId = String(opts.id || '').trim();
    if (requestedId && records.has(requestedId)) {
      const existing = records.get(requestedId);
      _patch(existing, opts, 'adopt');
      return existing.handle;
    }
    if (opts.persistentJobId) {
      const existing = findByPersistentJobId(opts.persistentJobId);
      if (existing) {
        existing.update(opts);
        return existing;
      }
    }
    const mode = opts.mode === 'determinate' && _number(opts.total, 0) > 0 ? 'determinate' : 'indeterminate';
    const id = requestedId || _id(opts.kind);
    const record = {
      state: {
        id: id,
        kind: String(opts.kind || 'operation'),
        settingsPanel: String(opts.settingsPanel || ''),
        label: String(opts.label || '処理中'),
        phase: String(opts.phase || ''),
        currentItem: String(opts.currentItem || ''),
        target: String(opts.target || ''),
        targetTitle: String(opts.targetTitle || opts.target || ''),
        status: String(opts.status || 'running'),
        mode: mode,
        processed: Math.max(0, _number(opts.processed, 0)),
        total: mode === 'determinate' ? Math.max(1, _number(opts.total, 1)) : null,
        percent: null,
        rate: _number(opts.rate, null),
        eta: _number(opts.eta, null),
        message: String(opts.message || ''),
        error: '',
        summary: '',
        details: _details(opts.details),
        links: _links(opts.links),
        detailCount: Math.max(_details(opts.details).length, _number(opts.detailCount, 0)),
        startedAt: Date.now(),
        updatedAt: Date.now(),
        completedAt: null,
        visible: !!opts.showImmediately,
        background: !!opts.background,
        showInTray: opts.showInTray !== false,
        origin: opts.origin || null,
        originPlacement: String(opts.originPlacement || 'after'),
        cancellable: !!opts.cancellable && typeof opts.cancel === 'function',
        retryable: typeof opts.retry === 'function',
        persistentJobId: String(opts.persistentJobId || ''),
        priority: _number(opts.priority, 0),
        // 閉じた時に「同じ内容を二度と出さない」と記録するための鍵（サーバーが決める）。
        attentionKey: '',
        retryLabel: '',
        notices: [],
      },
      cancel: typeof opts.cancel === 'function' ? opts.cancel : null,
      retry: typeof opts.retry === 'function' ? opts.retry : null,
      onDispose: typeof opts.onDispose === 'function' ? opts.onDispose : null,
      dismissMs: opts.dismissMs,
      cancelCompletes: opts.cancelCompletes !== false,
      showTimer: null,
      dismissTimer: null,
      handle: null,
    };
    record.state.percent = _computePercent(record.state);
    record.handle = _handle(record);
    records.set(id, record);
    _emit(record, 'begin');
    if (!record.state.visible) _scheduleShow(record, opts.delayMs);
    return record.handle;
  }

  function get(id) {
    const record = records.get(String(id || ''));
    return record ? record.handle : null;
  }

  function findByPersistentJobId(jobId) {
    const wanted = String(jobId || '');
    if (!wanted) return null;
    for (const record of records.values()) {
      if (record.state.persistentJobId === wanted) return record.handle;
    }
    return null;
  }

  function list(options) {
    const opts = options || {};
    return Array.from(records.values())
      .map(_snapshot)
      .filter(function (state) { return opts.includeHidden || state.visible; })
      .sort(function (a, b) {
        if (a.priority !== b.priority) return b.priority - a.priority;
        return a.startedAt - b.startedAt;
      });
  }

  async function requestCancel(id) {
    const record = records.get(String(id || ''));
    if (!record || !record.cancel || !record.state.cancellable || TERMINAL.has(record.state.status)) return false;
    const previousStatus = record.state.status;
    record.state.status = 'cancelling';
    record.state.updatedAt = Date.now();
    _show(record);
    _emit(record, 'cancelling');
    try {
      await record.cancel(record.handle);
      if (record.cancelCompletes && !TERMINAL.has(record.state.status)) _finish(record, 'cancelled', {});
      return true;
    } catch (error) {
      _patch(record, { status: previousStatus, message: '中止要求を送信できませんでした。処理は続いている可能性があります。' }, 'cancel-error');
      return false;
    }
  }

  async function retry(id) {
    const record = records.get(String(id || ''));
    if (!record || !record.retry) return false;
    try {
      await record.retry(record.handle);
      return true;
    } catch (error) {
      console.error('処理を再試行できませんでした', error);
      return false;
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return function () {};
    subscribers.add(listener);
    try { listener({ reason: 'subscribe', operation: null, operations: list() }); } catch (_) {}
    return function () { subscribers.delete(listener); };
  }

  // Poll in the progress owner's realm. A subpanel can be destroyed while a
  // background job continues; its timers and Promise reactions cannot own this.
  async function runRemoteJob(options) {
    const endpoint = String(options.endpoint || '').replace(/\/+$/, '');
    if (!/^\/api\/[a-z0-9/-]+$/i.test(endpoint)) throw new Error('処理の接続先が正しくありません');
    const bodyText = JSON.stringify(options.body || {});
    const label = String(options.label || '処理中');
    const kind = String(options.kind || 'operation');
    const quiet = !!options.quiet;
    const fastInitialPoll = options.fastInitialPoll === true;
    const retryIds = Array.isArray(options.retryIds) ? options.retryIds.slice() : [];
    let complete = options.onComplete;
    let canPoll = typeof options.canPoll === 'function' ? options.canPoll : null;
    let ownerFrame = options.ownerFrame, ownerDocument = options.ownerDocument;
    options = null;
    let jobId = '', cancelRequested = false;
    const send = async (suffix, body) => {
      const response = await window.fetch(endpoint + suffix, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      });
      const value = await response.json();
      if (!response.ok) throw new Error(typeof value.detail === 'string' ? value.detail : '処理を確認できません');
      return value;
    };
    const discardClosedOwner = () => {
      if (ownerFrame && (!ownerFrame.isConnected || ownerFrame.contentDocument !== ownerDocument)) {
        complete = null; canPoll = null; ownerFrame = null; ownerDocument = null;
      }
    };
    const operation = quiet ? null : begin({ label, kind, background: true, cancellable: true, cancelCompletes: false,
      cancel: () => { cancelRequested = true; return jobId ? send('/jobs/' + encodeURIComponent(jobId), '{}') : Promise.resolve(); },
      retry: () => {
        discardClosedOwner();
        return runRemoteJob({ endpoint, body: JSON.parse(bodyText), label, kind, quiet,
          fastInitialPoll,
          retryIds: [...retryIds, operation.id],
          onComplete: complete, canPoll, ownerFrame, ownerDocument });
      },
    });
    try {
      let current = await send('/jobs', bodyText);
      jobId = String(current.id || '');
      if (!jobId) throw new Error('処理の番号を取得できませんでした');
      operation?.setPersistentJobId(jobId);
      if (cancelRequested) await send('/jobs/' + encodeURIComponent(jobId), '{}');
      let pollAttempt = 0;
      while (current.status === 'queued' || current.status === 'running') {
        discardClosedOwner();
        operation?.update({ mode: current.total ? 'determinate' : 'indeterminate', processed: current.processed, total: current.total });
        await new Promise(resolve => window.setTimeout(resolve, fastInitialPoll && pollAttempt++ < 3 ? 50 : 250));
        discardClosedOwner();
        if (canPoll && !canPoll()) continue;
        current = await send('/jobs/' + encodeURIComponent(jobId));
      }
      if (current.status === 'cancelled') { operation?.cancelled(); return null; }
      if (current.status !== 'succeeded') throw new Error(current.error || '処理に失敗しました');
      discardClosedOwner();
      complete?.(current.result);
      operation?.succeed();
      // Retain the historical failed status, but resolve its visible warning
      // only after the retry is confirmed saved. Failed/cancelled retries keep
      // every earlier warning and never dismiss an unrelated operation.
      retryIds.forEach(id => _disposeRecord(records.get(id), 'retry-resolved'));
      return current.result;
    } catch (error) {
      operation?.fail(window.describeJobFailure
        ? window.describeJobFailure(error, {label})
        : {error: label + 'を完了できませんでした。' + error.message,
          details: [{stage: '原因と対処', message: error.message + '。接続先や保存先を確認してください。'}]});
      if (!quiet) throw error;
      return null;
    }
  }

  window.MeldexOperationProgress = {
    runRemoteJob,
    begin: begin,
    get: get,
    findByPersistentJobId: findByPersistentJobId,
    list: list,
    subscribe: subscribe,
    requestCancel: requestCancel,
    retry: retry,
    isTerminalStatus: function (status) { return TERMINAL.has(String(status || '')); },
    completedLabel: completedLabel,
  };
})();

// 外部からの取り込みの調査用の記録（2026-12-03: Cloud版でブラウザ等からのドロップが失敗し続けた原因を、
// 利用者の環境で1回試すだけで切り分けられるようにする）。取り込み1回ごとに、ファイルごとの段階の時間と、
// その間のDropboxとの通信（種類ごとの回数・待ち・エラーの応答）を集め、処理パネルの詳しい結果に載せる。
// ファイルの中身・接続の鍵は記録しない。通信は画面の読み込み計測（PerformanceObserver）から受け身で数えるだけで、
// 通信そのものには手を加えない。同じ時間に裏で動いた通信も含む。
(function () {
  'use strict';
  const active = new Set();
  let observer = null;

  function now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  function seconds(ms) {
    return (Math.max(0, Number(ms) || 0) / 1000).toFixed(1) + '秒';
  }

  function dropboxRoute(url) {
    const match = String(url || '').match(/dropboxapi\.com\/2\/([^?#]+)/);
    return match ? match[1] : '';
  }

  function deliver(entries) {
    if (!active.size) return;
    entries.forEach(function (entry) {
      const route = dropboxRoute(entry.name);
      if (!route) return;
      // 応答の番号を出さないブラウザ（Safari等）では null にして、異常として数えない
      const status = typeof entry.responseStatus === 'number' ? entry.responseStatus : null;
      active.forEach(function (trace) { trace.call(route, status, entry.duration, entry.startTime); });
    });
  }

  function ensureObserver() {
    if (observer || typeof PerformanceObserver !== 'function') return;
    try {
      observer = new PerformanceObserver(function (list) { deliver(list.getEntries()); });
      observer.observe({ type: 'resource' });
    } catch (_) {
      observer = null;
    }
  }

  // options.onStage(ファイル名, 段階名): 段階が進むたびに呼ぶ（処理パネルへ今の段階を出すため。
  // 0%のまま何分も何も表示されなかった、2026-12-03）。
  function begin(label, options) {
    ensureObserver();
    const onStage = options && typeof options.onStage === 'function' ? options.onStage : null;
    const startedAt = now();
    const files = [];
    const routes = new Map();
    const statuses = new Map();
    let callCount = 0;
    let callMs = 0;
    let slowest = null;
    let finished = null;
    let lastFileEnd = 0;
    const failures = [];
    const listings = new Map();
    const notes = [];
    const waits = new Map();
    const requests = [];
    let current = null;
    let ticker = null;
    const trace = {
      label: String(label || '取り込み'),
      startedAt: startedAt,
      call: function (route, status, duration, start) {
        if (finished || Number(start) < startedAt) return;
        const ms = Math.max(0, Number(duration) || 0);
        callCount += 1;
        callMs += ms;
        const row = routes.get(route) || { count: 0, ms: 0 };
        row.count += 1;
        row.ms += ms;
        routes.set(route, row);
        if (status !== null && status !== 200) {
          const key = status ? String(status) : '応答なし（通信の失敗・中断）';
          statuses.set(key, (statuses.get(key) || 0) + 1);
        }
        if (!slowest || ms > slowest.ms) slowest = { route: route, ms: ms, status: status };
      },
      // 断られた通信の行き先（どの場所への書き込みが拒否されたか）。「まだ無い」は通常の応答なので除く。
      failure: function (route, path, status, detail) {
        if (finished || failures.length >= 12) return;
        failures.push({ route: String(route || ''), path: String(path || ''), status: status, detail: String(detail || '').slice(0, 160) });
      },
      // 通信1回ごとの行き先と呼び出し元（多い順に記録へ載せる。経過時間つきの一覧は lastRequests() で読める）
      request: function (route, path, caller) {
        if (finished || requests.length >= 400) return;
        requests.push({ at: Math.round(now() - startedAt), route: String(route || ''), path: String(path || ''), caller: String(caller || '') });
      },
      note: function (line) { if (!finished && notes.length < 12) notes.push(String(line || '')); },
      // デスクトップ版の本体が返した段階の時間を、そのファイルの行として足す
      serverFile: function (name, stages) {
        if (finished) return;
        const row = trace.file(name);
        row.stages = stages.slice(0, 20).map(function (stage) {
          return { name: String(stage?.name || ''), ms: Math.max(0, Number(stage?.ms) || 0), note: String(stage?.note || '').slice(0, 160) };
        });
        row.done = true;
      },
      listing: function (path, recursive, entries, caller) {
        if (finished) return;
        const key = path + (recursive ? '（全階層）' : '');
        const row = listings.get(key) || { pages: 0, entries: 0, callers: new Map() };
        row.pages += 1;
        row.entries += Math.max(0, Number(entries) || 0);
        if (caller) row.callers.set(caller, (row.callers.get(caller) || 0) + 1);
        listings.set(key, row);
      },
      file: function (name) {
        // 最初の段階には、保存の処理へ届くまでの時間（保存前の確認など）も含める
        const row = { name: String(name || 'ファイル'), stages: [], last: lastFileEnd || startedAt, done: false };
        files.push(row);
        return row;
      },
      finish: function () {
        if (finished) return finished;
        if (ticker) clearInterval(ticker);
        if (observer && typeof observer.takeRecords === 'function') deliver(observer.takeRecords());
        active.delete(trace);
        const total = now() - startedAt;
        const lines = [];
        lines.push(`合計 ${seconds(total)}・Dropboxとの通信 ${callCount}回（待ちの合計 ${seconds(callMs)}・裏の処理の通信を含む）`);
        files.forEach(function (row) {
          const parts = row.stages.map(function (stage) {
            return `${stage.name} ${seconds(stage.ms)}${stage.note ? `（${stage.note}）` : ''}`;
          });
          // 保存の処理が終わらないまま記録を閉じた時（時間切れ・失敗）は、どこで止まったかを残す
          if (!row.done) parts.push(`ここから先へ進まないまま ${seconds(now() - row.last)}`);
          lines.push(`${row.name}: ${parts.join(' → ')}`);
        });
        notes.forEach(function (line) { lines.push(line); });
        waits.forEach(function (row, key) {
          lines.push(`待たされた・やり直した通信: ${key} ${row.count}回（最長の待ち ${seconds(row.maxMs)}）${row.detail ? ` ${row.detail}` : ''}`);
        });
        const byTime = Array.from(routes.entries()).sort(function (a, b) { return b[1].ms - a[1].ms; }).slice(0, 8);
        if (byTime.length) {
          lines.push('通信の内訳: ' + byTime.map(function (pair) { return `${pair[0]} ${pair[1].count}回 ${seconds(pair[1].ms)}`; }).join('、'));
        }
        if (statuses.size) {
          lines.push('200以外の応答（409の多くは「まだ無い」等の通常の応答）: '
            + Array.from(statuses.entries()).map(function (pair) { return `${pair[0]}×${pair[1]}`; }).join('、'));
        }
        Array.from(listings.entries()).sort(function (a, b) { return b[1].pages - a[1].pages; }).slice(0, 6).forEach(function (pair) {
          const callers = Array.from(pair[1].callers.entries()).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 2)
            .map(function (item) { return `${item[0]}（${item[1]}回）`; }).join('、');
          lines.push(`一覧を読んだフォルダ: ${pair[0]} ${pair[1].pages}ページ・${pair[1].entries}件${callers ? `・呼び出し元 ${callers}` : ''}`);
        });
        failures.forEach(function (item) {
          lines.push(`断られた通信: ${item.route} ${item.path || '（場所なし）'}（${item.status || '応答なし'} ${item.detail}）`);
        });
        const repeated = new Map();
        requests.forEach(function (item) {
          const key = `${item.route} ${item.path.split('/').slice(-2).join('/')}`;
          const row = repeated.get(key) || { count: 0, caller: item.caller };
          row.count += 1;
          repeated.set(key, row);
        });
        Array.from(repeated.entries()).filter(function (pair) { return pair[1].count >= 2; })
          .sort(function (a, b) { return b[1].count - a[1].count; }).slice(0, 5).forEach(function (pair) {
            lines.push(`同じ通信を繰り返した: ${pair[0]} ${pair[1].count}回${pair[1].caller ? `・呼び出し元 ${pair[1].caller}` : ''}`);
          });
        lastRequests = requests.slice();
        if (slowest) {
          const answer = slowest.status === null ? '' : `（応答 ${slowest.status || 'なし'}）`;
          lines.push(`一番長い通信: ${slowest.route} ${seconds(slowest.ms)}${answer}`);
        }
        // 記録を残すのは、遅かった時と、書き込みなどを断られた時（「まだ無い」等の通常の409は数えない）。
        // 取り込み自体は成功しても、画像の記録が断られると後片付けが溜まり続けるので残す（2026-12-03）。
        // Dropboxを使わない取り込みは対象外。
        finished = { totalMs: total, callCount: callCount,
          // Dropboxと通信しないデスクトップ版は3秒で「遅い」とする（通常は0.3秒以内で終わる）
          slow: (total >= (callCount > 0 ? 8000 : 3000) && (files.length > 0 || callCount > 0)) || failures.length > 0 || waits.size > 0, lines: lines };
        return finished;
      },
      fileDone: function () { lastFileEnd = now(); },
      stage: function (name, stageName, extra) {
        if (finished) return;
        if (!extra) current = { name: String(name || ''), stage: String(stageName || ''), at: now() };
        if (!onStage) return;
        try { onStage(String(name || ''), String(stageName || '') + (extra ? `・${extra}` : '')); } catch (_) {}
      },
      // Dropboxに待たされた・やり直した通信（種類ごとの回数と最長の待ち）
      wait: function (route, status, waitMs, detail) {
        if (finished) return;
        const key = `${route} ${status}`;
        const row = waits.get(key) || { count: 0, maxMs: 0, detail: '' };
        row.count += 1;
        row.maxMs = Math.max(row.maxMs, waitMs);
        if (detail && !row.detail) row.detail = String(detail).slice(0, 120);
        waits.set(key, row);
        if (current) {
          const reason = status === 429 ? `Dropboxの指示で${seconds(waitMs)}待機中`
            : status === 'timeout' ? 'Dropboxの応答がないためやり直し中' : `Dropboxの応答 ${status} のためやり直し中`;
          trace.stage(current.name, current.stage, reason);
        }
      },
      // 処理中に出す短い状況（経過秒数・通信の回数・Dropboxの順番待ち・一番多く読んでいるフォルダ）
      liveHint: function () {
        const parts = [`${Math.round((now() - startedAt) / 1000)}秒`, `通信${callCount}回`];
        const queue = window.MeldexDropboxAuth?.queueStats?.();
        if (queue && queue.queued > 0) parts.push(`Dropboxの順番待ち${queue.queued}件`);
        let top = null;
        listings.forEach(function (row, key) { if (!top || row.pages > top.pages) top = { key: key, pages: row.pages }; });
        if (top && top.pages >= 3) parts.push(`一覧を読んでいるフォルダ ${String(top.key).split('/').slice(-2).join('/')} ${top.pages}ページ`);
        return parts.join('・');
      },
      details: function () {
        // 見出しは最初の行だけに付ける（コピーした時に同じ見出しが並ばないように）
        return trace.finish().lines.map(function (line, index) { return { stage: index ? '' : '調査用の記録', message: line }; });
      },
    };
    active.add(trace);
    // 同じ段階が10秒を超えたら、経過秒数を5秒ごとに出す（止まっていないかが分かるように）
    const onLive = options && typeof options.onLive === 'function' ? options.onLive : null;
    if (onStage || onLive) {
      ticker = setInterval(function () {
        // 段階の印が無い処理（移動など）は、10秒を過ぎたら通信の状況を5秒ごとに出す
        if (!finished && onLive && now() - startedAt >= 10000) {
          try { onLive(trace.liveHint()); } catch (_) {}
        }
        if (finished || !current || !onStage) return;
        const elapsed = now() - current.at;
        if (elapsed >= 10000) {
          try { onStage(current.name, `${current.stage}・${Math.round(elapsed / 1000)}秒`); } catch (_) {}
        }
      }, 5000);
    }
    return trace;
  }

  // 保存の処理が付ける段階の印（終わった段階）から、次に進む段階の表示名を引く。
  const NEXT_STAGE = {
    '受け付けと保存前の確認': '前の取り込みの後片付け',
    '前の取り込みの後片付け': '保存先と名前の確認',
    '保存先と名前の確認': 'ファイルの書き込みの準備',
    '画像の記録の準備': 'ファイルの書き込み',
    'ファイルの書き込み': '画像の記録',
  };

  // Cloud版の保存処理が呼ぶ。取り込み中の記録（同時に複数あればすべて）へ、ファイルごとの段階の時間を足す。
  function fileStages(name) {
    const traces = Array.from(active);
    const rows = traces.map(function (trace) { return trace.file(name); });
    return {
      mark: function (stage, note) {
        const at = now();
        rows.forEach(function (row) {
          row.stages.push({ name: String(stage || ''), ms: at - row.last, note: String(note || '') });
          row.last = at;
        });
        // 終わった段階の次を知らせる（印は段階の終わりに付くので、次に進む段階を表示する）
        const next = NEXT_STAGE[String(stage || '')];
        if (next) traces.forEach(function (trace) { trace.stage(name, next); });
      },
      done: function () { rows.forEach(function (row) { row.done = true; }); active.forEach(function (trace) { trace.fileDone(); }); },
    };
  }

  // 呼び出し元を、接続部品・記録部品の外の関数名3つまでで表す（ファイルの場所や中身は含めない）。
  const OWN_FRAMES = /gb-dropbox-auth|gb-operation-progress|MeldexIntakeTrace|noteListing|noteRequest|_noteFolderListing|apiRpc|apiContent|_rpc\b|_content\b|Promise|new Promise/;
  function callerOf(stack) {
    const names = [];
    String(stack || '').split(/\r?\n/).slice(1).forEach(function (line) {
      if (names.length >= 5 || OWN_FRAMES.test(line)) return;
      const match = line.match(/at (?:async )?([^\s(]+) \(/);
      if (!match) return;
      const name = match[1].replace(/^Object\./, '');
      if (name && name.charAt(0) !== '<' && names[names.length - 1] !== name) names.push(name);
    });
    return names.join(' ← ');
  }

  let lastRequests = [];
  // Dropboxへ通信するたびに接続部品が呼ぶ（記録中だけ。呼び出し元を残す）。
  function noteRequest(route, path) {
    if (!active.size) return;
    const caller = callerOf(new Error().stack);
    active.forEach(function (trace) { trace.request(route, path, caller); });
  }

  // Dropboxの一覧（続きを含む）を読むたびに接続部品が呼ぶ（取り込み中だけ記録する）。
  function noteListing(path, recursive, entries) {
    if (!active.size) return;
    const caller = callerOf(new Error().stack);
    active.forEach(function (trace) { trace.listing(String(path || '/'), !!recursive, entries, caller); });
  }

  // Dropboxに待たされた・やり直した時に接続部品が呼ぶ（取り込み中だけ記録する）。
  function noteWait(route, status, waitMs, detail) {
    if (!active.size) return;
    active.forEach(function (trace) { trace.wait(route, status, waitMs, detail); });
  }

  // Dropboxとの通信が断られた時に接続部品が呼ぶ（取り込み中だけ記録する）。
  function noteFailure(route, path, status, detail) {
    if (!active.size || /^(?:path(?:_lookup)?\/)?not_found(?:\/|$)/i.test(String(detail || ''))) return;
    active.forEach(function (trace) { trace.failure(route, path, status, detail); });
  }

  // デスクトップ版の取り込みの応答（ファイルごとの段階・本体側の合計）を、取り込み中の記録へ足す。
  function noteServerResults(files, results, server, roundTripMs) {
    if (!active.size || !Array.isArray(results)) return;
    active.forEach(function (trace) {
      results.forEach(function (item, index) {
        if (Array.isArray(item?.intake_stages)) trace.serverFile(files[index]?.name || item?.name || 'ファイル', item.intake_stages);
      });
      if (server && typeof server.total_ms === 'number') {
        const waited = Math.max(0, (Number(roundTripMs) || 0) - server.total_ms);
        trace.note(`本体側の処理 ${seconds(server.total_ms)}（取り込みの通知 ${seconds(server.notify_ms)}）・送信と順番待ち ${seconds(waited)}`);
      }
    });
  }

  window.MeldexIntakeTrace = { begin: begin, fileStages: fileStages, noteFailure: noteFailure, noteListing: noteListing, noteServerResults: noteServerResults, noteWait: noteWait,
    noteRequest: noteRequest, lastRequests: function () { return lastRequests.slice(); },
    isActive: function () { return active.size > 0; } };
})();
