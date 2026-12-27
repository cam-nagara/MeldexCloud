/* ==============================
   gb-dnd-autoscroll.js — ドラッグ中の自動スクロール共通基盤

   目的（2026-07-19 ユーザー指示）: Meldex内のあらゆるドラッグ（並べ替え・移動）で
   - スクロール可能領域の端に近づいたら自動スクロールする
   - ポインタが端を超えても（領域の外へ出ても）スクロールを止めない
   - ドラッグ中にマウスホイールでスクロールできる

   対応範囲:
   - HTML5 DnD（draggable属性ベース）: document の dragover を監視して自動追従。
     端接近・端超え継続は全ドラッグで自動的に有効。
     ※ HTML5 DnD はドラッグ中の wheel イベントがページへ届かない仕様のため、
       ホイール対応が必要な場面は pointer events 実装へ移行して本APIを使う
   - pointer events 自前実装のドラッグ: beginPointerSession / updatePointer /
     endPointerSession を呼ぶだけで同じ挙動（+ホイール）になる

   公開API: window.MeldexDragAutoScroll
   ============================== */
(function () {
  'use strict';

  const EDGE = 32;            // 端とみなす幅(px)
  const MAX_SPEED = 24;       // 最大スクロール速度(px/frame)
  const MIN_SPEED = 2;
  const HTML5_IDLE_MS = 1500; // dragoverが途切れたらHTML5セッション終了とみなす
                              // （実ドラッグ中は~350ms間隔で発火し続ける。rAFが間引かれる
                              //   非表示ウィンドウでも1フレームは処理できる余裕を持たせる）

  let _session = null; // { kind: 'html5'|'pointer', x, y, lastEventAt, container, raf }
  // 直近セッションのスクロール対象。HTML5ドラッグはポインタがウィンドウ外へ出ると
  // dragover が途切れて一度セッションが終わることがあるため、すぐ再開した場合は
  // 前回の対象を引き継いで端超えスクロールを継続する
  let _lastContainer = null;
  let _lastContainerAt = 0;
  const RESUME_CONTAINER_MS = 2500;

  function _scrollableY(el, style) {
    return (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
  }

  function _scrollableX(el, style) {
    return (style.overflowX === 'auto' || style.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1;
  }

  function _scrollableFrom(start) {
    let node = start instanceof Element ? start : null;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node);
      if (_scrollableY(node, style) || _scrollableX(node, style)) return node;
      node = node.parentElement;
    }
    return null;
  }

  // 端からの距離（はみ出し分を含む）に比例した速度。端を超えるほど速くなり上限で頭打ち
  function _speedFor(dist) {
    return Math.min(MAX_SPEED, MIN_SPEED + Math.abs(dist) * 0.35);
  }

  function _axisDelta(pos, start, end) {
    if (end - start <= EDGE * 2) return 0; // 小さすぎる領域では暴れさせない
    if (pos < start + EDGE) return -_speedFor(start + EDGE - pos);
    if (pos > end - EDGE) return _speedFor(pos - (end - EDGE));
    return 0;
  }

  function _applyScroll(container, x, y, measuredRect) {
    if (!container?.isConnected) return false;
    const rect = measuredRect || container.getBoundingClientRect();
    let dy = _axisDelta(y, rect.top, rect.bottom);
    let dx = _axisDelta(x, rect.left, rect.right);
    if (!dy && !dx) {
      if (_session) { _session.scrollStreakStart = 0; _session.lastScrollApplyAt = 0; }
      return false;
    }
    let scale = 1;
    if (_session) {
      const now = Date.now();
      const sign = Math.sign(dy) * 4 + Math.sign(dx);
      if (!_session.scrollStreakStart || _session.scrollSign !== sign || _session.scrollTarget !== container) {
        _session.scrollStreakStart = now;
        _session.scrollSign = sign;
        _session.scrollTarget = container;
      } else {
        const heldMs = now - _session.scrollStreakStart;
        if (heldMs > 800) scale *= Math.min(4, 1 + (heldMs - 800) / 1000);
      }
      if (_session.lastScrollApplyAt > 0) {
        const dt = now - _session.lastScrollApplyAt;
        if (dt > 18 && dt < 250) scale *= Math.min(3, dt / 16.67);
      }
      _session.lastScrollApplyAt = now;
    }
    dy *= scale;
    dx *= scale;
    const style = getComputedStyle(container);
    let moved = false;
    if (dy && _scrollableY(container, style)) {
      const before = container.scrollTop;
      container.scrollTop = before + dy;
      moved = container.scrollTop !== before;
    }
    if (dx && _scrollableX(container, style)) {
      const before = container.scrollLeft;
      container.scrollLeft = before + dx;
      moved = moved || container.scrollLeft !== before;
    }
    return moved;
  }

  function _pointInside(rect, x, y, margin = 0) {
    return x >= rect.left - margin && x <= rect.right + margin
      && y >= rect.top - margin && y <= rect.bottom + margin;
  }

  // ロック維持の余白: 端を超えて少し外へ出た程度ではスクロール対象を切り替えない
  const KEEP_LOCK_HALO = 140;

  // ポインタ直下のスクロール対象を基本としつつ、端を超えて領域の少し外へ出ている間は
  // 直近の対象（ロック）を保持してスクロールを継続する。ロックから大きく離れたら
  // 直下の対象へ切り替える（別のスクロール領域をまたぐドラッグ）
  function _evaluate(s) {
    let under = s.eventTarget?.isConnected ? s.eventTarget : null;
    s.eventTarget = null;
    if (!under) {
      const clampedX = Math.max(0, Math.min(window.innerWidth - 1, s.x));
      const clampedY = Math.max(0, Math.min(window.innerHeight - 1, s.y));
      try { under = document.elementFromPoint(clampedX, clampedY); } catch {}
    }
    // 直下の要素が前回と同じ間（300 ms まで）は、祖先のスクロール可否を調べ直さない
    let hovered;
    const memo = s.hoverMemo;
    if (memo && memo.under === under && Date.now() - memo.at < 300) hovered = memo.hovered;
    else {
      hovered = _scrollableFrom(under);
      s.hoverMemo = { under, hovered, at: Date.now() };
    }
    const prior = s.container?.isConnected ? s.container : null;
    const priorRect = prior?.getBoundingClientRect();
    let lock = prior;
    if (lock && !_pointInside(priorRect, s.x, s.y, KEEP_LOCK_HALO)) lock = null;
    if (!lock) lock = hovered;
    else if (hovered && _pointInside(priorRect, s.x, s.y)) lock = hovered; // ロック内では直下優先（入れ子スクロール対応）
    s.container = lock || null;
    if (!s.container) return false;
    _lastContainer = s.container;
    _lastContainerAt = Date.now();
    return _applyScroll(s.container, s.x, s.y, s.container === prior ? priorRect : null);
  }

  // HTML5のドラッグで、前の dragover から rAF が一度も動かず、この時間を過ぎていたら dragover の中でも1ステップ適用する
  // （フレームが長いだけの時は rAF が動くので dragover では適用しない）
  const HTML5_STEP_STALL_MS = 500;

  function _step() {
    const s = _session;
    if (!s) return;
    s.lastStepAt = Date.now();
    s.stepsSinceEvent = (s.stepsSinceEvent || 0) + 1;
    // 静止位置でスクロールしていない間、同じ点と矩形を描画ごとに取得しない。
    if (s.kind === 'pointer' || s.needsEvaluation || s.scrolling) {
      s.needsEvaluation = false;
      s.scrolling = _evaluate(s);
    }
    // アイドル判定は「適用の後」に行う。rAFが間引かれる環境（非表示ウィンドウ等）でも
    // イベント到着分のスクロールを最低1回は反映してから終了する
    if (s.kind === 'html5' && Date.now() - s.lastEventAt > HTML5_IDLE_MS) {
      _endSession('idle');
      return;
    }
    s.raf = requestAnimationFrame(_step);
  }

  function _ensureSession(kind, x, y, eventTarget = null) {
    if (_session && _session.kind !== kind) _endSession();
    if (_session) {
      _session.x = x;
      _session.y = y;
      _session.eventTarget = eventTarget;
      _session.lastEventAt = Date.now();
      // HTML5のドラッグでは、適用は rAF ループ（次のフレーム）に任せ、dragover の中では位置を覚えるだけにする
      // （M-027: dragover のたびに直下の要素・スクロール可否・矩形を調べると、他の処理の書き込みの後で
      // レイアウトの強制計算になっていた）。rAF が間引かれる非表示ウィンドウ等で止まっている時だけ、
      // 追従を保証するためにイベント到着時にも1ステップ適用する。pointer のセッションは従来どおり毎回適用する。
      const stalled = !_session.stepsSinceEvent && _session.lastEventAt - (_session.lastStepAt || 0) > HTML5_STEP_STALL_MS;
      _session.stepsSinceEvent = 0;
      _session.needsEvaluation = true;
      if (_session.kind !== 'html5' || stalled) {
        _session.lastStepAt = _session.lastEventAt;
        _session.needsEvaluation = false;
        _session.scrolling = _evaluate(_session);
      }
      return;
    }
    const resumed = (_lastContainer?.isConnected && Date.now() - _lastContainerAt <= RESUME_CONTAINER_MS)
      ? _lastContainer
      : null;
    _session = { kind, x, y, eventTarget, lastEventAt: Date.now(), lastStepAt: Date.now(), container: resumed,
      raf: 0, needsEvaluation: true, scrolling: false };
    // 初回も、表示中のHTML5ドラッグは次の描画で直下とスクロール範囲を調べる。
    if (kind !== 'html5' || document.visibilityState === 'hidden') {
      _session.needsEvaluation = false;
      _session.scrolling = _evaluate(_session);
    }
    _session.raf = requestAnimationFrame(_step);
  }

  function _endSession(reason) {
    if (!_session) return;
    if (_session.raf) cancelAnimationFrame(_session.raf);
    _session = null;
    // 明示的な終了（drop / dragend / pointer終了）では対象を引き継がない。
    // アイドル失効（イベント途切れ）だけを「継続中の中断」とみなして引き継ぐ
    if (reason !== 'idle') {
      _lastContainer = null;
      _lastContainerAt = 0;
    }
  }

  // ドラッグ中のホイール: ポインタ位置のスクロール対象（無ければ直近の対象）を送る。
  // HTML5 DnD 中は仕様上 wheel が届かないため、実質 pointer セッション用
  function _onWheel(e) {
    const s = _session;
    if (!s) return;
    const target = _scrollableFrom(e.target instanceof Element ? e.target : null)
      || (s.container?.isConnected ? s.container : null);
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    target.scrollTop += e.deltaY;
    target.scrollLeft += e.deltaX;
    s.lastEventAt = Date.now();
  }
  document.addEventListener('wheel', _onWheel, { capture: true, passive: false });

  // HTML5 DnD の自動追従
  const trackHtml5Drag = e => {
    if (typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
    const target = e.isTrusted && e.target instanceof Element ? e.target : null;
    _ensureSession('html5', e.clientX, e.clientY, target);
  };
  if (typeof MeldexDnD !== 'undefined' && MeldexDnD.onDragOverCapture) MeldexDnD.onDragOverCapture(trackHtml5Drag);
  else document.addEventListener('dragover', trackHtml5Drag, true);
  const _endHtml5 = () => { if (_session?.kind === 'html5') _endSession(); };
  document.addEventListener('drop', _endHtml5, true);
  document.addEventListener('dragend', _endHtml5, true);

  const invalidateHtml5Position = () => {
    if (_session?.kind === 'html5') {
      _session.eventTarget = null;
      _session.needsEvaluation = true;
    }
  };
  document.addEventListener('scroll', invalidateHtml5Position, { capture: true, passive: true });
  window.addEventListener?.('resize', invalidateHtml5Position);

  window.MeldexDragAutoScroll = {
    // pointer events 自前実装のドラッグから呼ぶ
    beginPointerSession(x, y) { _ensureSession('pointer', x, y); },
    updatePointer(x, y) { _ensureSession('pointer', x, y); },
    endPointerSession() { if (_session?.kind === 'pointer') _endSession(); },
    // 検証用（E2E/デバッグ）: 現在のセッション情報
    _debugSession() {
      return _session ? { kind: _session.kind, x: _session.x, y: _session.y, container: _session.container } : null;
    },
  };
})();
