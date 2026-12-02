/* gb-ui-responsiveness-recorder.js — 操作の重さの記録（M-027 段階0）
 *
 * ドラッグ中・連続操作中に画面がカーソルへ追従しない時、どこで詰まったかを利用者の実環境で採るための共通部品。
 * - Long Animation Frames（50 ms 超のフレーム）: 開始時刻、長さ、入力を止めた時間、描画・スタイル計算の開始、
 *   処理ごとの内訳（読込元ファイル名・関数名・呼出元の種類・強制レイアウトの時間）
 * - Event Timing（16 ms 以上の入力）: 種類、長さ、処理時間、処理開始までの待ち、次の描画までの時間
 * - アプリ側の目印（mark）: dragstart から最初の枠表示まで、ドロップ先が変わってから枠が移るまで、
 *   dragover 1回の処理時間（分布）、ドロップから次の描画まで
 * 記録するのは時刻・長さ・コード上の位置・操作の種類だけ。ファイル名（利用者のファイル）・パス・本文・URLの
 * 問い合わせ部分・要素のIDは入れない。端末内（このページのメモリ）だけに置き、件数の上限を超えた古いものから捨てる。
 * 外部へは送らない。書き出しは利用者が設定から行う標準のダウンロードだけ。対応しないブラウザでは何もしない。
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.MeldexUiResponsiveness) return;

  const SCHEMA = 1;
  const LIMITS = Object.freeze({ frames: 300, events: 600, marks: 600 });
  const LOAF_MIN_MS = 50;
  const EVENT_MIN_MS = 16;
  const MARK_KEEP_MIN_MS = 4; // 分布は全件、個別の記録はこれ以上の時だけ残す
  const EVENT_TYPES = new Set(['dragstart', 'dragenter', 'dragover', 'dragleave', 'drop', 'dragend',
    'pointermove', 'pointerdown', 'pointerup', 'keydown', 'click', 'input']);
  const BUCKETS = Object.freeze([1, 2, 4, 8, 16, 33, 50, 100, 250]);
  const CHANNEL = 'meldex-ui-responsiveness';

  const frames = [];
  const events = [];
  const marks = [];
  const histograms = Object.create(null);
  const dropped = { frames: 0, events: 0, marks: 0 };
  const startedAt = new Date().toISOString();
  const supported = { loaf: false, event: false };
  const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

  function round(value) { return Math.round(Number(value || 0) * 10) / 10; }
  function push(list, entry, key) {
    list.push(entry);
    const over = list.length - LIMITS[key];
    if (over > 0) { list.splice(0, over); dropped[key] += over; }
  }

  // 読込元はアプリのファイル名（gb-dnd.js 等）だけにする。それ以外（外部・blob・data・利用者のファイル）は種類だけ。
  function sourceFile(url) {
    const text = String(url || '');
    if (!text) return '';
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
    if (scheme && !/^https?$/i.test(scheme[1])) return scheme[1].toLowerCase();
    let last = '';
    try { last = new URL(text, location.href).pathname.split('/').filter(Boolean).pop() || ''; } catch { return '(other)'; }
    return /^[A-Za-z0-9_.-]{1,80}\.(?:m?js|html?)$/.test(last) ? last : '(other)';
  }
  // 関数名は識別子だけ。
  function functionName(value) {
    const text = String(value || '');
    return /^[A-Za-z_$][\w$.]{0,79}$/.test(text) ? text : (text ? '(other)' : '');
  }
  // 呼出元（例: "DIV.ondragover" / "Window.requestAnimationFrame"）。要素のID・属性は落とす。
  function invokerName(entry) {
    const type = String(entry?.invokerType || '');
    if (type === 'classic-script' || type === 'module-script') return sourceFile(entry?.invoker);
    const text = String(entry?.invoker || '').replace(/#[^.\s]*/g, '').replace(/\[[^\]]*\]/g, '');
    return /^[A-Za-z0-9_$.:\- ]{0,80}$/.test(text) ? text : '(other)';
  }

  function bucketIndex(ms) {
    for (let i = 0; i < BUCKETS.length; i += 1) if (ms < BUCKETS[i]) return i;
    return BUCKETS.length;
  }
  function addHistogram(kind, ms) {
    const row = histograms[kind] || (histograms[kind] = { count: 0, totalMs: 0, maxMs: 0, buckets: new Array(BUCKETS.length + 1).fill(0) });
    row.count += 1;
    row.totalMs += ms;
    if (ms > row.maxMs) row.maxMs = ms;
    row.buckets[bucketIndex(ms)] += 1;
  }

  const KIND_RE = /^[a-z0-9][a-z0-9:-]{0,63}$/;
  const DETAIL_TEXT_RE = /^[a-z0-9-]{0,40}$/;
  // アプリ側の目印。kind は英小文字の固定名、detail は数値・真偽値・固定名だけ（パスや本文は受け付けない）。
  function mark(kind, durationMs, detail) {
    const name = String(kind || '');
    const ms = Number(durationMs);
    if (!KIND_RE.test(name) || !Number.isFinite(ms) || ms < 0) return false;
    addHistogram(name, ms);
    if (ms < MARK_KEEP_MIN_MS && !(detail && detail.keep)) return true;
    const entry = { t: round(now()), kind: name, d: round(ms) };
    if (detail && typeof detail === 'object') {
      for (const [key, value] of Object.entries(detail)) {
        if (key === 'keep' || !/^[a-z][a-zA-Z0-9]{0,23}$/.test(key)) continue;
        if (typeof value === 'number' && Number.isFinite(value)) entry[key] = round(value);
        else if (typeof value === 'boolean') entry[key] = value;
        else if (typeof value === 'string' && DETAIL_TEXT_RE.test(value)) entry[key] = value;
      }
    }
    push(marks, entry, 'marks');
    return true;
  }

  function onFrames(list) {
    for (const entry of list.getEntries()) {
      if (entry.duration < LOAF_MIN_MS) continue;
      const scripts = Array.from(entry.scripts || [])
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 6)
        .map(script => ({
          d: round(script.duration),
          forced: round(script.forcedStyleAndLayoutDuration),
          pause: round(script.pauseDuration),
          type: String(script.invokerType || '').slice(0, 24),
          invoker: invokerName(script),
          file: sourceFile(script.sourceURL),
          fn: functionName(script.sourceFunctionName),
          pos: Number.isFinite(script.sourceCharPosition) ? script.sourceCharPosition : -1,
          at: round(script.startTime - entry.startTime),
        }));
      push(frames, {
        t: round(entry.startTime),
        d: round(entry.duration),
        block: round(entry.blockingDuration),
        render: entry.renderStart ? round(entry.renderStart - entry.startTime) : -1,
        style: entry.styleAndLayoutStart ? round(entry.styleAndLayoutStart - entry.startTime) : -1,
        firstInput: entry.firstUIEventTimestamp ? round(entry.firstUIEventTimestamp - entry.startTime) : -1,
        forced: round(scripts.reduce((sum, s) => sum + s.forced, 0)),
        scripts,
      }, 'frames');
    }
  }

  function onEvents(list) {
    for (const entry of list.getEntries()) {
      if (!EVENT_TYPES.has(entry.name) || entry.duration < EVENT_MIN_MS) continue;
      const proc = entry.processingEnd - entry.processingStart;
      push(events, {
        t: round(entry.startTime),
        type: entry.name,
        d: round(entry.duration),
        proc: round(proc),
        wait: round(entry.processingStart - entry.startTime),
        toPaint: round(entry.startTime + entry.duration - entry.processingEnd),
      }, 'events');
    }
  }

  function observe(type, callback, options) {
    try {
      const types = (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes) || [];
      if (!types.includes(type)) return false;
      new PerformanceObserver(callback).observe({ type, buffered: true, ...(options || {}) });
      return true;
    } catch { return false; }
  }

  supported.loaf = observe('long-animation-frame', onFrames);
  supported.event = observe('event', onEvents, { durationThreshold: EVENT_MIN_MS });
  const active = supported.loaf || supported.event;

  // 次の描画の後（描画を待つ requestAnimationFrame の次のタスク）で呼ぶ。
  function afterNextPaint(callback) {
    if (typeof requestAnimationFrame !== 'function') { setTimeout(callback, 0); return; }
    requestAnimationFrame(() => {
      if (typeof MessageChannel === 'function') {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => { channel.port1.close(); callback(); };
        channel.port2.postMessage(0);
      } else setTimeout(callback, 0);
    });
  }

  // ドラッグの区間。dragstart から最初の枠表示まで、ドロップから次の描画までを測る。
  const drag = { startedAt: 0, firstFeedbackPending: false };
  if (active && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('dragstart', () => { drag.startedAt = now(); drag.firstFeedbackPending = true; }, true);
    document.addEventListener('drop', () => {
      const start = now();
      afterNextPaint(() => mark('drop-next-frame', now() - start, { keep: true }));
    }, true);
    document.addEventListener('dragend', () => { drag.firstFeedbackPending = false; }, true);
  }

  // MeldexDnD が枠・文字表示を画面へ書いた時に呼ぶ。eventTime はその表示を決めた dragover の event.timeStamp。
  function noteDropFeedback(info) {
    if (!active) return;
    const t = now();
    if (drag.firstFeedbackPending && drag.startedAt) {
      drag.firstFeedbackPending = false;
      mark('drag-first-feedback', t - drag.startedAt, { keep: true });
    }
    if (info && info.targetChanged && Number.isFinite(info.eventTime) && info.eventTime > 0) {
      mark('drop-target-feedback', t - info.eventTime);
    }
  }

  // dragover 等の処理1回の時間。kind は 'dragover:folder-card' のような固定名。
  function handlerTime(kind, startMs) {
    if (!active || !Number.isFinite(startMs)) return;
    mark(kind, now() - startMs);
  }

  function snapshot() {
    const hist = {};
    for (const [kind, row] of Object.entries(histograms)) {
      hist[kind] = { count: row.count, avgMs: round(row.totalMs / Math.max(1, row.count)), maxMs: round(row.maxMs), buckets: row.buckets.slice() };
    }
    let runtime = 'other';
    try { runtime = window.MeldexRuntimeAdapter?.isDropboxMode?.() ? 'cloud' : (window.pywebview || /[?&]desktop=1/.test(location.search) ? 'desktop' : 'web'); } catch {}
    return {
      schema: SCHEMA,
      kind: 'meldex-ui-responsiveness',
      page: sourceFile(location.href) || '(other)',
      frame: window === window.top ? 'top' : 'frame',
      runtime,
      startedAt,
      uptimeMs: Math.round(now()),
      supported: { ...supported },
      environment: {
        devicePixelRatio: Number(window.devicePixelRatio || 1),
        viewport: [Math.round(window.innerWidth || 0), Math.round(window.innerHeight || 0)],
        hardwareConcurrency: Number(navigator.hardwareConcurrency || 0),
        userAgent: String(navigator.userAgent || '').slice(0, 300),
      },
      limits: { ...LIMITS },
      dropped: { ...dropped },
      histogramBucketsMs: BUCKETS.slice(),
      frames: frames.map(item => ({ ...item, scripts: item.scripts.map(script => ({ ...script })) })),
      events: events.map(item => ({ ...item })),
      marks: marks.map(item => ({ ...item })),
      histograms: hist,
    };
  }

  function clear() {
    frames.length = 0; events.length = 0; marks.length = 0;
    for (const key of Object.keys(histograms)) delete histograms[key];
    dropped.frames = 0; dropped.events = 0; dropped.marks = 0;
  }

  // 同じオリジンの他の画面（iframe・別ウィンドウ・単独アプリ）の記録も集める。端末の外へは出ない。
  const instanceId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  let channel = null;
  try {
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = event => {
        const message = event?.data || {};
        if (message.type === 'request' && message.id && message.from !== instanceId) {
          try { channel.postMessage({ type: 'reply', id: message.id, from: instanceId, snapshot: snapshot() }); } catch {}
        }
      };
    }
  } catch { channel = null; }

  function frameSnapshots() {
    const out = [];
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try {
        const api = frame.contentWindow?.MeldexUiResponsiveness;
        if (api && api !== window.MeldexUiResponsiveness && typeof api.snapshot === 'function') out.push(api.snapshot());
      } catch { /* 別オリジンは読まない */ }
    }
    return out;
  }

  async function collect(options = {}) {
    const waitMs = Number.isFinite(options.waitMs) ? options.waitMs : 400;
    const own = snapshot();
    const others = frameSnapshots();
    if (channel && waitMs > 0) {
      const id = instanceId + '-' + Date.now().toString(36);
      const replies = [];
      const listener = event => {
        const message = event?.data || {};
        if (message.type === 'reply' && message.id === id && message.snapshot?.kind === 'meldex-ui-responsiveness') replies.push(message.snapshot);
      };
      const listen = new BroadcastChannel(CHANNEL);
      listen.onmessage = listener;
      try {
        channel.postMessage({ type: 'request', id, from: instanceId });
        await new Promise(resolve => setTimeout(resolve, waitMs));
      } finally { listen.close(); }
      others.push(...replies);
    }
    return { schema: SCHEMA, kind: 'meldex-ui-responsiveness-export', exportedAt: new Date().toISOString(), pages: [own, ...others] };
  }

  function fileName() {
    return 'meldex-ui-responsiveness-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + '.json';
  }

  // 標準のダウンロードで書き出す。検査では download を呼ばず collect()/snapshot() で中身を直接読む。
  async function download() {
    const data = await collect();
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName();
    a.rel = 'noopener';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { ok: true, filename: a.download, pages: data.pages.length };
  }

  window.MeldexUiResponsiveness = Object.freeze({
    supported: () => active,
    mark,
    handlerTime,
    noteDropFeedback,
    snapshot,
    collect,
    download,
    clear,
    fileName,
  });
})();
