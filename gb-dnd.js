/* gb-dnd.js — D&Dユーティリティモジュール
 * D&Dの共通処理を集約: ペイロード解析、リンクHTML生成、ファイル種別判定
 */
const MeldexDnD = (() => {
  const OFFER_TTL_MS = 10000;
  const OFFER_MAX_ITEMS = 100;
  const OFFER_MAX_CHARS = 262144;
  const OFFER_MAX_CACHE_COUNT = 64;
  const OFFER_MAX_CACHE_CHARS = 1048576;
  const DND_QUERY_KEY = 'dnd';
  const KIND_MIME = Object.freeze({
    node: 'application/x-meldex-node',
    text: 'application/x-meldex-text',
    'board-nodes': 'application/x-meldex-board-nodes',
    topic: 'application/x-meldex-topic-transfer-id',
  });
  const KIND_MIME_ENTRIES = Object.entries(KIND_MIME);
  const receivedOffers = new Map();
  const sourceOffers = new Map();
  const acceptedOffers = new Map();
  const consumedOffers = new Map();
  const sourceClaims = new Map();
  const claimResults = new Map();
  const offerExpiryTimers = new Map();
  let bridgeTransport = null;
  let dropIndicator = null;
  let editableDropCaret = null;
  let dropIndicatorTarget = null;
  let dropHint = null;

  // M-027 段階2: dragover では判定だけを行い、画面へは前回から変わった所だけを書く。
  // 要素の矩形はドロップ先に入った時と、スクロール・寸法変更・文書の変化の後にだけ読み直す
  // （書いた直後に読むとレイアウトの強制計算になり、1回の dragover が数十 ms かかっていた）。
  let layoutEpoch = 0;
  let dragActive = false;
  let layoutObserver = null;
  const afterDragCallbacks = new Set();
  let afterDragFlushScheduled = false;
  const nativeFileGrants = new WeakMap();
  const nativeFileDropRequests = new Map();
  let nativeFileDropReady = false;
  let nativeFileExportReady = false;
  let nativeFileDrag = null;
  const feedbackClasses = /^(?:dragging|dragover|drag-over-.+|fv-manual-before|fv-manual-after|gb-tab-drop-before|gb-tab-drop-after|meldex-surface-dragging)$/;
  const rectCache = new WeakMap();
  const tabCache = new WeakMap();
  // 受け口への伝播前に必要な判定を登録順で実行し、ブラウザからの通知と形式一覧を共有する。
  const dragoverListeners = [];
  function onDragOverCapture(listener) {
    dragoverListeners.push(listener);
  }
  const nativeDragoverTypes = new WeakMap();
  const nativeDragoverRoutes = new WeakMap();
  const indicatorState = { epoch: -1, kind: '', label: '', blocked: '', compact: null, labelHidden: null, geometry: '' };
  const hintState = { text: '', blocked: '', operation: '', x: 0, y: 0, transform: '', frame: 0, event: null };
  // 共通の dragover（キャプチャ）が決めた既定の枠。個別の処理が同じ dragover で枠を出す・隠すと取り消され、
  // 取り消されなければ同じ dragover の最後（window の通知）か次のフレームで出す。
  // こうしないと、画像カードの上で「カード大の既定の枠」→「一覧全体の枠」を毎回書き直していた。
  let pendingDefault = null;
  let pendingDefaultFrame = 0;
  let currentDragEvent = null;
  const surfaceMemo = { element: null, kind: '', epoch: -1, result: null };

  function _isFeedbackNode(node) {
    return !!node && (node.classList?.contains?.('meldex-drop-ghost') || (dropIndicator && (node === dropIndicator || dropIndicator.contains(node)))
      || (dropHint && (node === dropHint || dropHint.contains(node))));
  }
  function isDragFeedbackMutation(record) {
    if (_isFeedbackNode(record.target)) return true;
    if (record.type === 'childList') {
      const nodes = [...record.addedNodes, ...record.removedNodes];
      return nodes.length > 0 && nodes.every(_isFeedbackNode);
    }
    if (record.attributeName !== 'class') return false;
    const layoutClasses = value => String(value || '').split(/\s+/).filter(name => name && !feedbackClasses.test(name)).join(' ');
    return layoutClasses(record.oldValue) === layoutClasses(record.target.getAttribute('class'));
  }

  function afterDrag(callback) {
    if (dragActive || afterDragFlushScheduled) afterDragCallbacks.add(callback);
    else queueMicrotask(callback);
  }

  function _scheduleAfterDragFlush() {
    if (!afterDragCallbacks.size || afterDragFlushScheduled) return;
    afterDragFlushScheduled = true;
    const flush = () => {
      afterDragFlushScheduled = false;
      if (dragActive) return;
      const callbacks = [...afterDragCallbacks];
      afterDragCallbacks.clear();
      for (const callback of callbacks) queueMicrotask(callback);
    };
    if (document.visibilityState === 'hidden' || typeof requestAnimationFrame !== 'function') {
      setTimeout(flush, 0);
      return;
    }
    // ドロップ先の反映を描画してから、一覧・ツールバーの付随更新を再開する。
    // フレーム待ちの途中でタブが非表示になっても、タイマーから再開する。
    let timeout = setTimeout(() => {
      timeout = 0;
      flush();
    }, 100);
    requestAnimationFrame(() => {
      if (!timeout) return;
      clearTimeout(timeout);
      timeout = 0;
      setTimeout(flush, 0);
    });
  }

  function deferDragMutations(callback) {
    let pending = [];
    const flush = () => {
      const records = pending;
      pending = [];
      if (records.length) callback(records);
    };
    return records => {
      if (!dragActive && !pending.length) { callback(records); return; }
      for (const record of records) {
        if (!isDragFeedbackMutation(record)) pending.push(record);
      }
      if (pending.length) afterDrag(flush);
    };
  }
  function invalidateDropRects() { layoutEpoch += 1; }
  function _observeLayoutDuringDrag() {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
    const root = document.body || document.documentElement;
    if (!root) return;
    if (!layoutObserver) {
      layoutObserver = new MutationObserver(records => {
        for (const record of records) {
          if (isDragFeedbackMutation(record)) continue;
          layoutEpoch += 1;
          return;
        }
      });
    }
    layoutObserver.observe(root, { subtree: true, childList: true, attributes: true,
      attributeOldValue: true, attributeFilter: ['class', 'style', 'hidden'] });
  }
  function _setDragActive(active) {
    if (active === dragActive) return;
    dragActive = active;
    if (active) document.documentElement.dataset.meldexDragging = '1';
    else delete document.documentElement.dataset.meldexDragging;
    layoutEpoch += 1;
    if (active) _observeLayoutDuringDrag();
    else {
      _stopRenewingSourceOffers();
      if (layoutObserver) layoutObserver.disconnect();
      surfaceMemo.element = null;
      surfaceMemo.result = null;
      if (dropIndicator) delete dropIndicator.dataset.settled;
      _scheduleAfterDragFlush();
    }
  }
  // ドラッグ中だけ矩形を使い回す。ドラッグ外は常に読み直す（変化を見張っていないため）。
  function cachedRect(element) {
    if (!element?.getBoundingClientRect) return null;
    if (!dragActive) return element.getBoundingClientRect();
    const hit = rectCache.get(element);
    if (hit && hit.epoch === layoutEpoch) return hit.rect;
    const rect = element.getBoundingClientRect();
    rectCache.set(element, { epoch: layoutEpoch, rect });
    return rect;
  }
  // 並びと中点を、矩形と同じ有効期間だけ保持する。新しい列では印を
  // 付ける前にまとめて読み、次のタブへ進むたびに再レイアウトしない。
  function tabDropPosition(strip, clientX) {
    let targets = dragActive && tabCache.get(strip);
    if (!targets || targets.epoch !== layoutEpoch || targets.children !== strip.childElementCount) {
      const tabs = Array.from(strip.querySelectorAll(':scope > .gb-tab'));
      const centers = tabs.map(tab => {
        const rect = cachedRect(tab);
        return rect.left + rect.width / 2;
      });
      targets = { tabs, centers, epoch: layoutEpoch, children: strip.childElementCount };
      if (dragActive) tabCache.set(strip, targets);
    }
    const { tabs, centers } = targets;
    const index = centers.findIndex(center => clientX < center);
    return { before: tabs[index] || null, last: tabs[tabs.length - 1] || null };
  }
  // 「今付けている印」だけを外して付け替える。dragover のたびに文書全体を探して外さない。
  function createDropMark() {
    let element = null;
    let classes = [];
    return {
      set(next, className) {
        if (!element && (!next || !className)) return false;
        if (next === element && classes.length === 1 && classes[0] === className
            && element.classList.contains(className)) return false;
        const nextClasses = next && className ? String(className).split(/\s+/).filter(Boolean) : [];
        // 他の処理が印を外していた時は付け直す（classList.contains は読み取りだけでレイアウトを起こさない）
        if (next === element && nextClasses.join(' ') === classes.join(' ')
            && (!element || classes.every(name => element.classList.contains(name)))) return false;
        if (next === element && classes.length === 1 && nextClasses.length === 1
            && element.classList.replace?.(classes[0], nextClasses[0])) {
          classes = nextClasses;
          return true;
        }
        if (element && classes.length) {
          const keep = next === element ? nextClasses : [];
          const drop = classes.filter(name => !keep.includes(name));
          if (drop.length) element.classList.remove(...drop);
        }
        const before = next === element ? classes : [];
        element = nextClasses.length ? next : null;
        classes = nextClasses;
        const add = classes.filter(name => !before.includes(name) || !element.classList.contains(name));
        if (element && add.length) element.classList.add(...add);
        return true;
      },
      clear() { return this.set(null, ''); },
      get element() { return element; },
      get className() { return classes.join(' '); },
    };
  }
  function _noteFeedback(targetChanged, event) {
    const recorder = typeof window !== 'undefined' ? window.MeldexUiResponsiveness : null;
    if (!recorder?.noteDropFeedback) return;
    try { recorder.noteDropFeedback({ targetChanged, eventTime: Number(event?.timeStamp) || 0 }); } catch {}
  }

  // ドロップ前に「実行する操作」を出す（M-024 段階2）。名前は計画書の表と同じ。修飾キーを変えるたびに
  // dragover で決め直して出し直す。実行できない時は理由を出し、別の操作へ黙って切り替えない。
  const DROP_OPERATION_LABELS = Object.freeze({
    move: 'ファイルを移動',
    copy: 'ファイルをコピー',
    link: 'リンクファイルを作成',
    reorder: '並べ替え',
    'sheet-reference': '元ファイルを参照するトピックを追加',
    'sheet-move': 'ファイルを移動して取り込み',
    'topic-link': '同じトピックを配置',
    'topic-move': 'トピックの配置を移動',
    import: '取り込み（元のファイルは残ります）',
  });
  function dropOperationLabel(operation) {
    return DROP_OPERATION_LABELS[operation] || '';
  }
  // 案内だけの変更で子を破棄すると、文書構造を監視するすべての処理が起きる。
  // 同じテキストノードを同期で更新し、読み上げと表示を同時に切り替える。
  function _writeFeedbackText(element, text) {
    const child = element.firstChild;
    if (child?.nodeType === 3 && !child.nextSibling) child.data = text;
    else element.textContent = text;
  }
  function _ensureDropHint() {
    if (dropHint?.isConnected) return dropHint;
    const hint = document.createElement('div');
    hint.id = 'meldex-drop-hint';
    hint.className = 'meldex-drop-hint';
    hint.hidden = true;
    hint.setAttribute('role', 'status');
    hint.setAttribute('aria-live', 'polite');
    (document.body || document.documentElement).appendChild(hint);
    dropHint = hint;
    hintState.transform = '';
    return hint;
  }
  // decision: { operation, label?, blocked?, reason? }。カーソルの右下に小さく出す。
  function showDropHint(event, decision) {
    if (!decision || typeof document === 'undefined') { hideDropHint(); return null; }
    const hint = _ensureDropHint();
    const text = decision.blocked ? (decision.reason || 'ここには置けません') : (decision.label || dropOperationLabel(decision.operation));
    if (!text) { hideDropHint(); return null; }
    // 文言・危険色・表示は同期で書く（読み上げと、dispatch 直後に読む既存の検査のため）。変わった時だけ。
    let changed = false;
    const blocked = decision.blocked ? '1' : '';
    const operation = decision.blocked ? 'blocked' : (decision.operation || '');
    if (!dragActive || hint.hidden || hintState.text !== text || hintState.blocked !== blocked || hintState.operation !== operation) {
      if (hint.textContent !== text) { _writeFeedbackText(hint, text); changed = true; }
      if ((hint.dataset.blocked || '') !== blocked) { hint.dataset.blocked = blocked; changed = true; }
      if ((hint.dataset.operation || '') !== operation) hint.dataset.operation = operation;
      hintState.text = text;
      hintState.blocked = blocked;
      hintState.operation = operation;
    }
    hintState.event = event || null;
    hintState.x = Number(event?.clientX) || 0;
    hintState.y = Number(event?.clientY) || 0;
    if (hint.hidden) {
      hint.hidden = false;
      changed = true;
      _writeHintTransform(hint);
    } else if (!hintState.frame && typeof requestAnimationFrame === 'function') {
      hintState.frame = requestAnimationFrame(_flushDropHint);
    } else if (typeof requestAnimationFrame !== 'function') _flushDropHint();
    if (changed) _noteFeedback(false, event);
    return text;
  }
  // % は表示自体の寸法。文言を変えた直後も offsetWidth/Height を読まず、
  // 同じ描画で右端・下端から 4px 内側に収める。
  function _cursorTransform(x, y) {
    return 'translate3d(clamp(4px, ' + Math.round(x) + 'px, 100vw - 100% - 4px), '
      + 'clamp(4px, ' + Math.round(y) + 'px, 100vh - 100% - 4px), 0)';
  }
  function _writeHintTransform(hint) {
    const transform = _cursorTransform(hintState.x + 14, hintState.y + 18);
    if (hintState.transform === transform) return;
    hintState.transform = transform;
    hint.style.transform = transform;
  }
  function _flushDropHint() {
    hintState.frame = 0;
    if (dropHint?.isConnected && !dropHint.hidden) _writeHintTransform(dropHint);
  }
  function hideDropHint() {
    if (dropHint && !dropHint.hidden) dropHint.hidden = true;
  }

  function _ensureDropIndicator() {
    if (dropIndicator?.isConnected) return dropIndicator;
    const indicator = document.createElement('div');
    indicator.id = 'meldex-drop-indicator';
    indicator.className = 'meldex-drop-indicator';
    indicator.hidden = true;
    indicator.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'meldex-drop-indicator-label';
    indicator.appendChild(label);
    (document.body || document.documentElement).appendChild(indicator);
    dropIndicator = indicator;
    indicatorState.geometry = '';
    indicatorState.compact = indicatorState.labelHidden = null;
    return indicator;
  }

  const DROP_INDICATOR_SURFACES = [
      '[data-meldex-drop-indicator-target]',
      '.tree-node-row', '.fv-item', '#folder-grid', '.gb-subpanel-folder-root',
      '.gb-form-input-row', '.gb-image-cell', '.gb-cell-dropzone', '.db-link-drop-target',
      '#page-content', '#entity-freetext', '.gb-subpanel-note-content', '[data-editor-local-id="page-content"]',
      '#bd-canvas', '.gb-board-root', '#db-view-container', '.gb-database-root',
      '#chat-messages', '#chat-rich-input', '#team-messages', '#team-input',
      '.gb-subpanel-titlebar', '.gb-tabbar', '.gb-pane-tabs', '.gb-subpanel', '.gb-pane',
  ].join(',');

  function _dropIndicatorSurface(element) {
    if (!element?.closest) return null;
    const specific = element.closest(DROP_INDICATOR_SURFACES);
    if (specific) return specific;
    const route = resolveTargetRoute(element);
    if (route.kind === 'node-link') {
      return element.closest('[contenteditable="true"],textarea[data-meldex-editable],input[data-meldex-editable]');
    }
    if (route.kind === 'panel') return element.closest('.gb-tabbar,.gb-subpanel-titlebar,.gb-rail,.gb-dockbar');
    if (route.kind === 'topic-placement') return element.closest('.tree-node,.gb-subpanel,.gb-pane');
    return null;
  }

  function showDropIndicator(element, options = {}) {
    // 個別の処理が同じ dragover で枠を出したので、共通の既定の枠は出さない。
    if (!options._default) pendingDefault = null;
    const target = options._resolvedNode ? element : (_dropIndicatorSurface(element) || element);
    if (!target?.getBoundingClientRect || !target.isConnected) return false;
    const kind = options.kind === 'external' ? 'external' : 'internal';
    const label = options.label || (kind === 'external' ? dropOperationLabel('import') : 'ここにドロップ');
    const blocked = options.blocked ? '1' : '';
    // 同じ面のカードを横切っても、枠の位置と案内が変わらなければ表示範囲を計算し直さない。
    // 矩形と同じ世代を使うので、スクロール・リサイズ・DOM変更時には読み直す。
    if (dragActive && dropIndicatorTarget === target && dropIndicator?.isConnected && !dropIndicator.hidden
        && indicatorState.epoch === layoutEpoch && indicatorState.kind === kind
        && indicatorState.label === label && indicatorState.blocked === blocked) return true;
    const rect = cachedRect(target);
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    if (right - left < 2 || bottom - top < 2) return false;
    const indicator = _ensureDropIndicator();
    const compact = right - left < 180 || bottom - top < 48;
    const labelHidden = right - left < 82 || bottom - top < 24;
    const geometry = `${left}|${top}|${right - left}|${bottom - top}`;
    const targetChanged = dropIndicatorTarget !== target || indicator.hidden;
    // 前回と同じ所は書かない（同じ値でも書くと再計算・描き直しの対象になる）
    if (indicatorState.kind !== kind || indicator.dataset.kind !== kind) { indicator.dataset.kind = kind; indicatorState.kind = kind; }
    if (indicatorState.compact !== compact) { indicator.classList.toggle('is-compact', compact); indicatorState.compact = compact; }
    if (indicatorState.labelHidden !== labelHidden) { indicator.classList.toggle('is-label-hidden', labelHidden); indicatorState.labelHidden = labelHidden; }
    const labelEl = indicator.firstElementChild;
    if (labelEl && labelEl.textContent !== label) _writeFeedbackText(labelEl, label);
    indicatorState.label = label;
    if ((indicator.dataset.blocked || '') !== blocked) indicator.dataset.blocked = blocked;
    indicatorState.blocked = blocked;
    if (indicatorState.geometry !== geometry) {
      // 枠は専用の層（CSS の will-change）にあり、寸法を変えるのはドロップ先が変わった時だけ
      // この要素のインライン指定は矩形だけ。四辺を一度の属性変更で反映する。
      indicator.style.cssText = `left:${left}px;top:${top}px;width:${right-left}px;height:${bottom-top}px`;
      indicatorState.geometry = geometry;
    }
    if (indicator.hidden) indicator.hidden = false;
    dropIndicatorTarget = target;
    indicatorState.epoch = layoutEpoch;
    if (targetChanged) _noteFeedback(true, options._event || currentDragEvent);
    return true;
  }

  function hideDropIndicator(target, options = {}) {
    if (target && dropIndicatorTarget && target !== dropIndicatorTarget && !dropIndicatorTarget.contains(target)) return;
    pendingDefault = null;
    if (dropIndicator && !dropIndicator.hidden) {
      dropIndicator.hidden = true;
      // ドラッグ中にもう一度出す時は、出現アニメーションを再生し直さない（ドラッグが終われば戻す）
      if (dragActive) dropIndicator.dataset.settled = '1';
    }
    dropIndicatorTarget = null;
    if (!options.keepHint) hideDropHint();
  }

  function _applyPendingDefault() {
    if (pendingDefaultFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pendingDefaultFrame);
    pendingDefaultFrame = 0;
    const pending = pendingDefault;
    pendingDefault = null;
    if (!pending) return;
    const { element, kind, event } = pending;
    // 個別の受け口が処理した時は、共通の枠のための祖先探索を行わない。
    if (surfaceMemo.element !== element || surfaceMemo.kind !== kind || surfaceMemo.epoch !== layoutEpoch) {
      surfaceMemo.element = element;
      surfaceMemo.kind = kind;
      surfaceMemo.epoch = layoutEpoch;
      surfaceMemo.result = _internalDropSurface(element, kind) || null;
    }
    if (surfaceMemo.result) {
      // 行からタブ列へ移る時は、案内を隠す書き込みより先に移動先の矩形を読む。
      showDropIndicator(surfaceMemo.result, { kind: 'internal', _default: true, _event: event, _resolvedNode: kind === 'node' });
      if (hintState.event !== event) hideDropHint();
      return;
    }
    // 既定では隠す。ただし同じ dragover で個別の処理が出した文字表示は残す（従来の順序と同じ結果）
    const keepHint = !!pending.event && hintState.event === pending.event;
    if (keepHint) {
      if (dropIndicator && !dropIndicator.hidden) {
        dropIndicator.hidden = true;
        if (dragActive) dropIndicator.dataset.settled = '1';
      }
      dropIndicatorTarget = null;
    } else hideDropIndicator();
  }

  function _transferTypes(eventOrTransfer) {
    const transfer = eventOrTransfer?.dataTransfer || eventOrTransfer;
    // A browser dragover has a protected store. Drop and scripted transfers
    // must see the current types, so only listeners for one dragover share them.
    if (eventOrTransfer?.isTrusted !== true || eventOrTransfer.type !== 'dragover' || !eventOrTransfer.dataTransfer)
      return transfer?.types || [];
    let types = nativeDragoverTypes.get(eventOrTransfer);
    if (!types) {
      types = transfer.types || [];
      nativeDragoverTypes.set(eventOrTransfer, types);
    }
    return types;
  }

  function _internalDropKind(eventOrTransfer) {
    const types = _transferTypes(eventOrTransfer);
    if (!types?.length) return '';
    const list = typeof types.includes === 'function' ? types : Array.from(types);
    for (let i = 0; i < KIND_MIME_ENTRIES.length; i++) {
      if (list.includes(KIND_MIME_ENTRIES[i][1])) return KIND_MIME_ENTRIES[i][0];
    }
    return '';
  }

  function _internalDropSurface(element, kind) {
    if (!element?.closest) return null;
    // フォルダツリーの行は、ツリー自身が「間＝一本線／フォルダ内＝枠」を出す（UI共通ルール19
    // フォルダツリー）。ここで行全体を囲む共通の枠を重ねると、間へのドロップでも行を囲む枠に
    // しか見えなかったため、ツリー内の項目移動では共通の枠を出さない。
    if (kind === 'node' && element.closest('.tree-node')) return null;
    if (kind === 'node') return _dropIndicatorSurface(element);
    if (kind === 'text') {
      return element.closest('[contenteditable="true"],textarea[data-meldex-editable],input[data-meldex-editable],#chat-rich-input,#team-input');
    }
    if (kind === 'board-nodes') return element.closest('#bd-canvas,.gb-board-root');
    if (kind === 'topic') return element.closest('.tree-node-row,.gb-subpanel,.gb-pane');
    return null;
  }

  function _installCommonDropIndicator() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    // ブラウザに共通画像を渡せた時は二重に描かない。OS・別窓からは
    // dragover 中に公開される種類と件数だけで内容を案内する。
    // 枠と同じ受け口を含める。ゴーストは内容の案内だけで、受入可否は各面が判定する。
    const ghostSurfaces = [
      DROP_INDICATOR_SURFACES, '#outliner-tree', '#body-home', '#folder-view', '.gb-folder-root',
      '#page-view', '.gb-note-root', '.gb-tool-editor',
      '[data-bd-role="canvas"]', '.gb-canvas-root', '.gb-tool-board',
      'input[type="file"]', '[data-e2e-id="entity-attachments-section"]', '.meldex-entity-attachments-section',
      '.gb-chat-sidebar', '#rp-chat', '#chat-input',
    ].join(',');
    let sourceDrag = null;
    let ghost = null;
    let ghostTarget = null;
    let ghostEpoch = -1;
    let ghostSupported = false;
    let ghostFrame = 0;
    let ghostX = 0, ghostY = 0;
    let ghostTransform = '';
    let fileCount = 0, itemCount = -1;

    function ghostLabel(event, kind) {
      const advertised = _transferTypes(event);
      const types = typeof advertised.includes === 'function' ? advertised : Array.from(advertised);
      if (types.includes('Files')) {
        const items = event.dataTransfer.items;
        // 同じ実ドラッグの項目は固定。複数形式の時もファイルだけを一度数える。
        if (items && (items.length !== itemCount || !event.isTrusted)) {
          itemCount = items.length;
          fileCount = types.length === 1 ? itemCount : 0;
          if (types.length > 1) {
            for (let i = 0; i < itemCount; i++) if (items[i].kind === 'file') fileCount++;
          }
        }
        return fileCount > 1 ? 'ファイル ' + fileCount + ' 件' : 'ファイル';
      }
      if (kind === 'topic' || kind === 'board-nodes' || types.includes(KIND_MIME.topic)) return 'トピック';
      if (kind === 'node') return '項目';
      if (types.includes('application/x-gb-tab') || types.includes('application/x-meldex-main-tab-reorder')
          || types.includes('application/x-meldex-subpanel-tab') || types.includes('application/x-meldex-topic-tab')) return 'タブ';
      if (types.includes('application/x-meldex-note-media')) return 'メディア';
      if (types.includes('application/x-meldex-note-blocks')) return 'ブロック';
      if (types.includes('text/uri-list') || types.includes('text/x-moz-url')) return 'リンク';
      if (kind === 'text' || types.includes('text/plain') || types.includes('text/html')) return 'テキスト';
      return '';
    }
    function moveGhost() {
      ghostFrame = 0;
      if (!ghost || ghost.hidden) return;
      // 操作案内・OSのドラッグ画像は右下に出る。内容はその上（上端では案内の下）へ。
      const transform = _cursorTransform(ghostX + 16, ghostY < 48 ? ghostY + 48 : ghostY - 44);
      if (transform === ghostTransform) return;
      ghostTransform = transform;
      ghost.style.transform = transform;
    }
    function hideGhost() {
      if (ghostFrame) cancelAnimationFrame(ghostFrame);
      ghostFrame = 0;
      if (ghost && !ghost.hidden) ghost.hidden = true;
    }
    function supportsGhost(target) {
      if (ghostTarget !== target || ghostEpoch !== layoutEpoch) {
        ghostTarget = target;
        ghostEpoch = layoutEpoch;
        ghostSupported = !!target?.closest?.(ghostSurfaces);
      }
      return ghostSupported;
    }
    function showGhost(event, kind) {
      if (sourceDrag?.meldexDragImage) return;
      const label = supportsGhost(event.target) && event.dataTransfer && ghostLabel(event, kind);
      if (!label) { hideGhost(); return; }
      ghostX = event.clientX;
      ghostY = event.clientY;
      if (!ghost) {
        ghost = document.createElement('div');
        ghost.className = 'meldex-drop-ghost';
        ghost.setAttribute('aria-hidden', 'true');
        ghost.hidden = true;
        (document.body || document.documentElement).appendChild(ghost);
      }
      if (ghost.textContent !== label) _writeFeedbackText(ghost, label);
      if (ghost.hidden) {
        ghost.hidden = false;
        moveGhost();
      } else if (!ghostFrame && typeof requestAnimationFrame === 'function') {
        ghostFrame = requestAnimationFrame(moveGhost);
      } else if (typeof requestAnimationFrame !== 'function') moveGhost();
    }
    const endDrag = () => {
      if (ghostFrame) cancelAnimationFrame(ghostFrame);
      ghostFrame = 0;
      sourceDrag = ghostTarget = null;
      hintState.event = null;
      fileCount = 0;
      itemCount = -1;
      ghostTransform = '';
      ghost?.remove();
      ghost = null;
      hideDropCaret();
      hideDropIndicator();
      _setDragActive(false);
      delete document.documentElement.dataset.meldexInternalDrag;
      currentDragEvent = null;
    };
    document.addEventListener('dragstart', event => {
      // 新しいドラッグ: 矩形の使い回しと「出現アニメーション済み」を捨てる
      if (dragActive) endDrag();
      sourceDrag = event;
      _setDragActive(true);
      // この画面から始まったドラッグの間だけ、サブパネルのビューア（埋め込みの別画面）を素通しにする（gb-subpanel.css）。
      // 埋め込みの中へ落とすと誰も受け取らず、「ここにドロップ」と出たのに何も起きなかった。OSからのファイルは対象外。
      document.documentElement.dataset.meldexInternalDrag = '1';
      queueMicrotask(() => { if (event.defaultPrevented) endDrag(); });
    }, true);
    // 共通の既定の枠は、ここでは決めるだけ。個別の処理が同じ dragover で枠を出す・隠すと取り消される。
    document.addEventListener('dragover', event => {
      if (!dragActive) _setDragActive(true);
      currentDragEvent = event;
      const kind = _internalDropKind(event);
      showGhost(event, kind);
      if (kind) {
        pendingDefault = { element: event.target, kind, event };
        if (!pendingDefaultFrame && typeof requestAnimationFrame === 'function') {
          pendingDefaultFrame = requestAnimationFrame(() => { pendingDefaultFrame = 0; _applyPendingDefault(); });
        }
      }
      const advertised = _transferTypes(event);
      const types = Array.isArray(advertised) ? advertised : Array.from(advertised);
      for (const listener of dragoverListeners) {
        try { listener(event, types); }
        catch (error) { window.reportError ? window.reportError(error) : console.error(error); }
      }
    }, true);
    document.addEventListener('scroll', invalidateDropRects, { capture: true, passive: true });
    document.addEventListener('load', invalidateDropRects, true);
    document.addEventListener('dragleave', event => {
      if (ghost && !supportsGhost(event.relatedTarget)) hideGhost();
      if (!event.relatedTarget && (event.clientX <= 0 || event.clientY <= 0
          || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight)) {
        endDrag();
      }
    }, true);
    document.addEventListener('drop', endDrag, true);
    document.addEventListener('drop', trackNativeFiles, true);
    document.addEventListener('dragend', endDrag, true);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') endDrag(); }, true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      // 同じ dragover の最後（取り消されなかった既定の枠）をここで出す
      window.addEventListener('dragover', () => _applyPendingDefault());
      window.addEventListener('resize', invalidateDropRects, { passive: true });
      window.addEventListener('blur', endDrag);
    }
  }

  _installCommonDropIndicator();

  // 単独アプリ・共有画面の起動側の受け口（standalone-native.js / meldex-surface の軽量シェル）は、
  // この部品より先に届いた準備完了の通知を window.__meldexOsDropReady に残す（M-035）。引き継いで復元する。
  {
    const early = globalThis.__meldexOsDropReady;
    if (early?.type === 'meldex:os-drop-ready') {
      nativeFileDropReady = true;
      nativeFileExportReady = early.export !== false;
    }
  }
  globalThis.chrome?.webview?.addEventListener?.('message', ({ data }) => {
    if (data?.type === 'meldex:os-drop-ready') {
      nativeFileDropReady = true;
      nativeFileExportReady = data.export !== false;
    }
    if (data?.type === 'meldex:os-drop') nativeFileDropRequests.get(data.id)?.(data.grants);
    if (data?.id && data.id === nativeFileDrag?.id) {
      if (data.type === 'meldex:os-drag-started') clearTimeout(nativeFileDrag.timer);
      if (data.type === 'meldex:os-drag-ended') nativeFileDrag.finish();
    }
  });

  function trackNativeFiles(event) {
    const bridge = globalThis.chrome?.webview;
    if (!nativeFileDropReady || !event.isTrusted || !bridge?.postMessageWithAdditionalObjects) return;
    if (_internalDropKind(event.dataTransfer)) return;
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length || files.length > 512 || Array.from(event.dataTransfer.items || [])
        .some(item => item.webkitGetAsEntry?.()?.isDirectory)) return;
    const id = crypto.randomUUID();
    const pending = new Promise(resolve => {
      const finish = value => { clearTimeout(timer); nativeFileDropRequests.delete(id); resolve(value); };
      const timer = setTimeout(() => finish(null), 600);
      nativeFileDropRequests.set(id, finish);
      try { bridge.postMessageWithAdditionalObjects(['console', '""', 'meldex-os-drop:' + id], files); }
      catch { finish(null); }
    });
    files.forEach((file, index) => nativeFileGrants.set(file, pending.then(grants => grants?.[index] || null)));
  }

  function _transport() {
    const candidate = globalThis.MeldexBroadcast || globalThis.GBBroadcast;
    if (!candidate?.send || !candidate?.on) return null;
    if (bridgeTransport === candidate) return candidate;
    bridgeTransport = candidate;
    candidate.on('dnd-offer', _receiveOffer);
    candidate.on('dnd-request', _receiveRequest);
    candidate.on('dnd-ack', _receiveAck);
    candidate.on('dnd-cancel', _receiveCancel);
    candidate.on('dnd-claim', _receiveClaim);
    candidate.on('dnd-claim-result', _receiveClaimResult);
    candidate.on('dnd-fail', _receiveFail);
    return candidate;
  }

  function _now() { return Date.now(); }

  function _validNonce(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(value);
  }

  function _validPayload(payload, kind) {
    if (!payload || typeof payload !== 'object') return false;
    try {
      const encoded = JSON.stringify(payload);
      if (!encoded || encoded.length > OFFER_MAX_CHARS) return false;
    } catch { return false; }
    const arrays = [payload.items, payload.nodes, payload.sources].filter(Array.isArray);
    if (!arrays.every(rows => rows.length <= OFFER_MAX_ITEMS)) return false;
    if (kind === 'node') {
      const rows = Array.isArray(payload.items) ? payload.items : [payload];
      return rows.length > 0 && rows.every(row => row && typeof row === 'object'
        && typeof row.path === 'string' && row.path.trim().length > 0);
    }
    if (kind === 'text') return typeof payload.text === 'string' && payload.text.length > 0;
    if (kind === 'board-nodes') {
      return Array.isArray(payload.nodes) && payload.nodes.length > 0
        && payload.nodes.every(node => node && typeof node === 'object');
    }
    if (kind === 'topic') {
      return Array.isArray(payload.sources) && payload.sources.length > 0
        && (payload.selectionCount == null
          || (Number.isSafeInteger(payload.selectionCount) && payload.selectionCount >= payload.sources.length))
        && payload.sources.every(source => source && typeof source === 'object'
          && typeof source.topicRef?.sourceId === 'string'
          && source.topicRef.sourceId.trim().length > 0
          && typeof source.topicRef?.topicId === 'string'
          && source.topicRef.topicId.trim().length > 0
          && typeof source.documentId === 'string'
          && source.documentId.trim().length > 0
          && typeof source.placementId === 'string'
          && source.placementId.trim().length > 0);
    }
    return true;
  }

  /**
   * Resolve the product meaning of a drop target before any receiver claims the
   * transfer.  More specific editing/link targets always win over placement
   * surfaces; callers may only stop propagation after this returns their route.
   */
  function resolveTargetRoute(eventOrElement) {
    const element = eventOrElement?.target || eventOrElement;
    if (eventOrElement?.isTrusted !== true || eventOrElement.type !== 'dragover') return _readTargetRoute(element);
    // 同じ入力を捕捉・受け口・親要素が判定する。別のイベントや実際のdropでは取り直す。
    const cached = nativeDragoverRoutes.get(eventOrElement);
    if (cached?.element === element) return cached.route;
    const route = _readTargetRoute(element);
    nativeDragoverRoutes.set(eventOrElement, { element, route });
    return route;
  }

  const placementRoute = Object.freeze({ kind: 'topic-placement', reason: 'placement-surface' });
  const unsupportedRoute = Object.freeze({ kind: 'unsupported', reason: 'unsupported-target' });
  const prioritySurfaces = '[data-meldex-drop-route],[contenteditable="true"],textarea[data-meldex-editable],input[data-meldex-editable],.gb-tabbar,.gb-tabbar-add,.gb-subpanel-titlebar,.gb-rail,.gb-dockbar';
  function _readTargetRoute(element) {
    if (!element?.closest) return Object.freeze({ kind: 'unsupported', reason: 'target-missing' });
    // 通常のカード・ツリーは優先する受け口がないことを一度で判定。
    // 入れ子なら従来通り、距離によらず明示リンク→編集面→タブの順を守る。
    if (element.nodeType !== 1 || element.closest(prioritySurfaces)) {
      const explicit = element.closest('[data-meldex-drop-route]')?.dataset?.meldexDropRoute;
      if (explicit === 'node-link') return Object.freeze({ kind: 'node-link', reason: 'explicit-link-target' });
      if (element.closest('[contenteditable="true"],textarea[data-meldex-editable],input[data-meldex-editable]')) {
        return Object.freeze({ kind: 'node-link', reason: 'editable-content' });
      }
      if (element.closest('.gb-tabbar,.gb-tabbar-add,.gb-subpanel-titlebar,.gb-rail,.gb-dockbar')) {
        return Object.freeze({ kind: 'panel', reason: 'panel-chrome' });
      }
    }
    return element.closest('.tree-node,.gb-pane,.gb-subpanel') ? placementRoute : unsupportedRoute;
  }

  function _validOffer(offer, senderWindowId) {
    if (!(!!offer
      && offer.schema === 1
      && _validNonce(offer.nonce)
      && Object.hasOwn(KIND_MIME, offer.kind)
      && offer.origin === location.origin
      && typeof offer.sourceWindowId === 'string'
      && (!senderWindowId || senderWindowId === offer.sourceWindowId)
      && Number.isFinite(offer.createdAt)
      && _now() - offer.createdAt >= -1000
      && _now() - offer.createdAt <= OFFER_TTL_MS
      && _validPayload(offer.payload, offer.kind))) return false;
    if (offer.payloads == null) return true;
    if (!offer.payloads || typeof offer.payloads !== 'object' || Array.isArray(offer.payloads)) return false;
    const entries = Object.entries(offer.payloads);
    return entries.length > 0 && entries.length <= Object.keys(KIND_MIME).length
      && entries.every(([kind, payload]) => Object.hasOwn(KIND_MIME, kind)
        && _validPayload(payload, kind));
  }

  function _offerPayload(offer, kind) {
    if (!_validOffer(offer) || !Object.hasOwn(KIND_MIME, kind)) return null;
    if (offer.payloads && Object.hasOwn(offer.payloads, kind)) return offer.payloads[kind];
    return offer.kind === kind ? offer.payload : null;
  }

  function _receiveOffer(message) {
    _purgeExpired();
    if (!_validOffer(message?.offer, message?.windowId)) return;
    if (consumedOffers.has(message.offer.nonce)) return;
    receivedOffers.set(message.offer.nonce, message.offer);
    _trimReceivedOffers();
    _scheduleExpiry(message.offer.nonce);
  }

  function _receiveRequest(message) {
    const nonce = message?.nonce;
    const offer = sourceOffers.get(nonce);
    if (!_validOffer(offer) || (message?.origin && message.origin !== location.origin)) return;
    (_transport()?.sendDndOffer || ((payload) => _transport()?.send('dnd-offer', payload)))({ offer });
  }

  function _receiveAck(message) {
    const nonce = message?.nonce;
    if (!_validNonce(nonce) || message?.origin !== location.origin) return;
    const offer = sourceOffers.get(nonce);
    const claim = sourceClaims.get(nonce);
    if (!offer || message?.targetWindowId !== offer.sourceWindowId
        || (claim && claim.windowId !== message?.windowId)) return;
    acceptedOffers.set(nonce, _now());
    sourceClaims.delete(nonce);
    sourceOffers.delete(nonce);
  }

  function _receiveClaim(message) {
    const nonce = message?.nonce;
    const offer = sourceOffers.get(nonce);
    if (!_validOffer(offer) || message?.origin !== location.origin
        || message?.claimantWindowId !== message?.windowId) return;
    let claim = sourceClaims.get(nonce);
    if (!claim) {
      claim = { windowId: message.windowId, claimedAt: _now() };
      sourceClaims.set(nonce, claim);
    }
    const transport = _transport();
    if (transport) {
      (transport.sendDndClaimResult || ((value) => transport.send('dnd-claim-result', value)))({
        nonce,
        origin: location.origin,
        sourceWindowId: offer.sourceWindowId,
        claimantWindowId: message.windowId,
        granted: claim.windowId === message.windowId,
      });
    }
  }

  function _receiveClaimResult(message) {
    const transport = _transport();
    if (!_validNonce(message?.nonce) || message?.origin !== location.origin || !transport
        || message?.claimantWindowId !== transport.windowId
        || message?.sourceWindowId !== message?.windowId) return;
    claimResults.set(message.nonce, {
      granted: message.granted === true,
      sourceWindowId: message.sourceWindowId,
      receivedAt: _now(),
    });
  }

  function _receiveFail(message) {
    const nonce = message?.nonce;
    const offer = sourceOffers.get(nonce);
    const claim = sourceClaims.get(nonce);
    if (!offer || !claim || message?.origin !== location.origin
        || message?.targetWindowId !== offer.sourceWindowId
        || message?.windowId !== claim.windowId) return;
    sourceClaims.delete(nonce);
    sourceOffers.delete(nonce);
  }

  function _receiveCancel(message) {
    if (!_validNonce(message?.nonce) || message?.origin !== location.origin) return;
    receivedOffers.delete(message.nonce);
  }

  function _purgeExpired() {
    const now = _now();
    for (const [nonce, offer] of receivedOffers) {
      if (now - offer.createdAt > OFFER_TTL_MS) receivedOffers.delete(nonce);
    }
    for (const [nonce, offer] of sourceOffers) {
      if (now - offer.createdAt > OFFER_TTL_MS) sourceOffers.delete(nonce);
    }
    for (const [nonce, acceptedAt] of acceptedOffers) {
      if (now - acceptedAt > OFFER_TTL_MS) acceptedOffers.delete(nonce);
    }
    for (const [nonce, consumedAt] of consumedOffers) {
      if (now - consumedAt > OFFER_TTL_MS) consumedOffers.delete(nonce);
    }
    for (const [nonce, claim] of sourceClaims) {
      if (now - claim.claimedAt > OFFER_TTL_MS) sourceClaims.delete(nonce);
    }
    for (const [nonce, result] of claimResults) {
      if (now - result.receivedAt > OFFER_TTL_MS) claimResults.delete(nonce);
    }
  }

  function _trimReceivedOffers() {
    const entries = [...receivedOffers.entries()];
    let totalChars = entries.reduce((sum, [, offer]) => sum + JSON.stringify(offer).length, 0);
    while (receivedOffers.size > OFFER_MAX_CACHE_COUNT || totalChars > OFFER_MAX_CACHE_CHARS) {
      const oldest = [...receivedOffers.entries()]
        .sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (!oldest) break;
      totalChars -= JSON.stringify(oldest[1]).length;
      receivedOffers.delete(oldest[0]);
    }
  }

  // ドラッグ情報の有効期限（10秒）は、終わったドラッグの使い回しを防ぐためのもの。この画面から始めたドラッグが
  // 続いている間は、期限を延ばし続ける。延ばさないと、10秒を超えて運んだ項目は落としても何も起きなかった
  // （長い一覧を自動スクロールで運ぶ時など）。ドラッグが終わると延長を止め、そこから10秒で失効する。
  const renewingNonces = new Set();
  let renewTimer = null;
  function _stopRenewingSourceOffers() {
    renewingNonces.clear();
    if (renewTimer) { clearInterval(renewTimer); renewTimer = null; }
  }
  function _renewSourceOffers() {
    if (!dragActive) { _stopRenewingSourceOffers(); return; }
    const transport = _transport();
    for (const nonce of renewingNonces) {
      const offer = sourceOffers.get(nonce);
      if (!offer) { renewingNonces.delete(nonce); continue; }
      const renewed = { ...offer, createdAt: _now() };
      sourceOffers.set(nonce, renewed);
      _scheduleExpiry(nonce);
      if (transport) (transport.sendDndOffer || ((value) => transport.send('dnd-offer', value)))({ offer: renewed });
    }
    if (!renewingNonces.size) _stopRenewingSourceOffers();
  }
  function _keepSourceOfferAlive(nonce) {
    renewingNonces.add(nonce);
    if (renewTimer || typeof setInterval !== 'function') return;
    renewTimer = setInterval(_renewSourceOffers, Math.floor(OFFER_TTL_MS / 3));
    renewTimer?.unref?.();
  }

  function _scheduleExpiry(nonce) {
    if (typeof setTimeout !== 'function') return;
    const previous = offerExpiryTimers.get(nonce);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      receivedOffers.delete(nonce);
      sourceOffers.delete(nonce);
      sourceClaims.delete(nonce);
      claimResults.delete(nonce);
      offerExpiryTimers.delete(nonce);
    }, OFFER_TTL_MS + 50);
    timer?.unref?.();
    offerExpiryTimers.set(nonce, timer);
  }

  function _uriWithNonce(dataTransfer, nonce) {
    let urls = [];
    try {
      urls = String(dataTransfer.getData('text/uri-list') || '')
        .split(/\r?\n/).map(value => value.trim()).filter(value => value && !value.startsWith('#'));
    } catch {}
    let url = null;
    for (const value of urls) {
      try {
        const candidate = new URL(value, location.href);
        if (candidate.origin === location.origin) { url = candidate; break; }
      } catch {}
    }
    if (!url) url = new URL(location.href);
    url.searchParams.set(DND_QUERY_KEY, nonce);
    dataTransfer.setData('text/uri-list', url.toString());
    return url.toString();
  }

  function _nonceFromTransfer(dataTransfer, advertisedTypes = null) {
    let raw = '';
    try { raw = String(dataTransfer?.getData?.('text/uri-list') || ''); } catch { return ''; }
    try {
      const hasCustom = (advertisedTypes || Array.from(dataTransfer?.types || [])).includes('application/x-meldex-dnd-nonce');
      if (hasCustom) { const custom = dataTransfer?.getData?.('application/x-meldex-dnd-nonce'); if (_validNonce(custom)) return custom; }
    } catch { /* URIリストのコメントからも復元できる */ }
    for (const line of raw.split(/\r?\n/)) {
      const value = line.trim().replace(/^#meldex-offer /, '');
      if (!value || value.startsWith('#')) continue;
      try {
        const url = new URL(value, location.href);
        const nonce = url.searchParams.get(DND_QUERY_KEY) || '';
        if (url.origin === location.origin && _validNonce(nonce)) return nonce;
      } catch {}
    }
    return '';
  }

  // Windows のテキスト形式には一時的なウィンドウ間 D&D 用 nonce を含めない。
  // Paint が保存した URL は別の保管庫や別のポートで解決しない。
  function paintWorkspaceKey(legacy = false) {
    const ws = globalThis.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    const root = String((typeof state !== 'undefined' && state.vaultPath) || ws.vaultNamespace || ws.path || '');
    const id = String(globalThis.MeldexWorkspaces?.getActiveId?.() || ws.workspaceId || ws.workspace_id || ws.id || '');
    if (!id && !root) return '';
    const key = 'meldex.paint.scope.' + JSON.stringify([id, root]);
    // ポートを含むlocalStorageだけに依存しない。元のURLも同一オリジンで引き続き解決する。
    if (!legacy && root && typeof _dbSha256Hex32 === 'function') {
      const hash = _dbSha256Hex32(key);
      return [hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20)].join('-');
    }
    if (legacy) return localStorage.getItem(key) || '';
    let scope = localStorage.getItem(key);
    if (!scope) {
      scope = crypto.randomUUID();
      localStorage.setItem(key, scope);
    }
    return scope;
  }

  function paintDragText(transfer, payload, nonce) {
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(location.origin)
        || typeof buildSingleTabWindowUrl !== 'function' || payload.items?.length !== 1) return;
    const item = payload.items[0];
    if (!item?.path || !/^(?:page|note|board|folder|directory|scriptnote|scenario|db|sheet|file)$/.test(item.type)) return;
    const scope = paintWorkspaceKey();
    if (!scope) return;
    const url = new URL(buildSingleTabWindowUrl(item), location.origin);
    if (url.origin !== location.origin || url.pathname !== '/Meldex.html' || !url.searchParams.get('open')) return;
    const plain = location.origin + '/Meldex.html?single=1&open=' + encodeURIComponent(url.searchParams.get('open'))
      + '&path=' + encodeURIComponent('~mp2~' + scope + '/' + item.path)
      + '&label=' + encodeURIComponent(item.name || '');
    if (plain.length > 4096) return;
    transfer.setData('text/plain', plain);
    // URIは1件。別ウィンドウ用の識別子は独自形式とURIリストのコメントに置く。
    transfer.setData('application/x-meldex-dnd-nonce', nonce);
    transfer.setData('text/uri-list', plain + '\r\n#meldex-offer ' + location.origin + '/?' + DND_QUERY_KEY + '=' + nonce);
  }

  function resolvePaintPath(path) {
    if (!path.startsWith('~mp2~')) return path;
    try {
      for (const scope of [paintWorkspaceKey(),paintWorkspaceKey(true)]) {
        const prefix = '~mp2~' + scope + '/';
        if (!scope || !path.startsWith(prefix)) continue;
        const item = path.slice(prefix.length);
        if (/[\x00-\x1f]/.test(item) || item.split(/[\\/]/).includes('..')) return '';
        return item;
      }
    } catch {}
    return '';
  }

  function beginCrossWindowDrag(dataTransfer, payload, kind) {
    if (!dataTransfer || !globalThis.location?.origin
        || !Object.hasOwn(KIND_MIME, kind) || !_validPayload(payload, kind)) return '';
    _purgeExpired();
    const transport = _transport();
    const copiedPayload = typeof structuredClone === 'function'
      ? structuredClone(payload) : JSON.parse(JSON.stringify(payload));
    const existingNonce = _nonceFromTransfer(dataTransfer);
    const existingOffer = sourceOffers.get(existingNonce);
    const canExtend = _validOffer(existingOffer)
      && existingOffer.origin === location.origin
      && existingOffer.sourceWindowId === (transport?.windowId || 'local-window');
    const nonce = canExtend ? existingNonce : (globalThis.crypto?.randomUUID?.()
      || `${_now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);
    const payloads = canExtend
      ? { ...(existingOffer.payloads || { [existingOffer.kind]: existingOffer.payload }) }
      : {};
    payloads[kind] = copiedPayload;
    const offer = canExtend ? {
      ...existingOffer,
      payload: existingOffer.kind === kind ? copiedPayload : existingOffer.payload,
      payloads,
    } : {
      schema: 1,
      nonce,
      kind,
      payload: copiedPayload,
      payloads,
      origin: location.origin,
      sourceWindowId: transport?.windowId || 'local-window',
      createdAt: _now(),
    };
    sourceOffers.set(nonce, offer);
    _scheduleExpiry(nonce);
    _keepSourceOfferAlive(nonce);
    const mime = KIND_MIME[kind];
    try {
      if (!Array.from(dataTransfer.types || []).includes(mime)) {
        dataTransfer.setData(mime, JSON.stringify(payload));
      }
    } catch {}
    _uriWithNonce(dataTransfer, nonce);
    if (kind === 'node') {
      try { paintDragText(dataTransfer, payload, nonce); } catch { /* OS形式を使えない時も内部D&Dを維持 */ }
    }
    if (transport) (transport.sendDndOffer || ((value) => transport.send('dnd-offer', value)))({ offer });
    return nonce;
  }

  function hasDropKind(eventOrTransfer, kind) {
    const transfer = eventOrTransfer?.dataTransfer || eventOrTransfer;
    const mime = KIND_MIME[kind];
    if (!transfer || !mime) return false;
    let types = null;
    try {
      const advertised = _transferTypes(eventOrTransfer);
      types = typeof advertised.includes === 'function' ? advertised : Array.from(advertised);
      if (types.includes(mime)) return true;
      if (eventOrTransfer?.isTrusted === true && eventOrTransfer.type === 'dragover' && !types.includes('text/uri-list') && !types.includes('application/x-meldex-dnd-nonce')) return false;
    } catch {}
    const nonce = _nonceFromTransfer(transfer, types);
    if (!nonce || consumedOffers.has(nonce)) return false;
    _purgeExpired();
    const knownOffer = receivedOffers.get(nonce) || sourceOffers.get(nonce);
    return knownOffer ? !!_offerPayload(knownOffer, kind) : true;
  }

  function _dataTransferList(values) {
    return Object.assign(Array.from(values || []), {
      item(index) { return this[index] || null; },
    });
  }

  // Native DataTransfer stores are protected again as soon as the drop callback
  // yields. Copy every value synchronously so async bridge claims and receivers do
  // not make Explorer/browser drops intermittent.
  function snapshotDataTransfer(eventOrTransfer) {
    const transfer = eventOrTransfer?.dataTransfer || eventOrTransfer;
    if (!transfer) return transfer;
    const types = Array.from(transfer.types || []);
    const stringTypes = new Set(types.filter(type => String(type).toLowerCase() !== 'files'));
    Object.values(KIND_MIME).forEach(type => stringTypes.add(type));
    ['text/plain', 'text/html', 'text/uri-list', 'text/x-moz-url', 'DownloadURL']
      .forEach(type => stringTypes.add(type));
    const strings = {};
    stringTypes.forEach(type => {
      try { strings[String(type).toLowerCase()] = transfer.getData(type) || ''; } catch {}
    });
    const files = _dataTransferList(transfer.files);
    const items = _dataTransferList(Array.from(transfer.items || []).map(item => {
      let file = null;
      let entry = null;
      try { if (item.kind === 'file') file = item.getAsFile?.() || null; } catch {}
      try { if (item.kind === 'file') entry = item.webkitGetAsEntry?.() || null; } catch {}
      return {
        kind: item.kind,
        type: item.type,
        getAsFile: () => file,
        webkitGetAsEntry: () => entry,
        getAsString: callback => callback(strings[String(item.type || '').toLowerCase()] || ''),
      };
    }));
    const snapshot = {
      types,
      files,
      items,
      effectAllowed: transfer.effectAllowed,
      getData(type) { return strings[String(type || '').toLowerCase()] || ''; },
      setData(type, value) {
        const key = String(type || '').toLowerCase();
        strings[key] = String(value ?? '');
        if (!this.types.includes(type)) this.types.push(type);
      },
      clearData(type) {
        if (type === undefined) Object.keys(strings).forEach(key => { strings[key] = ''; });
        else strings[String(type || '').toLowerCase()] = '';
      },
    };
    Object.defineProperty(snapshot, 'dropEffect', {
      get: () => transfer.dropEffect,
      set: value => { try { transfer.dropEffect = value; } catch {} },
    });
    return snapshot;
  }

  function _parsePayload(raw, kind) {
    try {
      const payload = JSON.parse(raw);
      return _validPayload(payload, kind) ? payload : null;
    } catch { return null; }
  }

  async function _claimOffer(nonce) {
    if (!nonce || consumedOffers.has(nonce)) return null;
    const localOffer = sourceOffers.get(nonce);
    const transport = _transport();
    if (localOffer && transport) {
      let claim = sourceClaims.get(nonce);
      if (!claim) {
        claim = { windowId: transport.windowId, claimedAt: _now() };
        sourceClaims.set(nonce, claim);
      }
      return claim.windowId === transport.windowId
        ? { granted: true, sourceWindowId: localOffer.sourceWindowId }
        : null;
    }
    if (!transport) return null;
    claimResults.delete(nonce);
    (transport.claimDndOffer || ((value) => transport.send('dnd-claim', value)))({
      nonce,
      origin: location.origin,
      claimantWindowId: transport.windowId,
    });
    const deadline = _now() + 120;
    while (_now() < deadline && !claimResults.has(nonce)) {
      await new Promise(resolve => setTimeout(resolve, 8));
    }
    const result = claimResults.get(nonce) || null;
    claimResults.delete(nonce);
    return result?.granted ? result : null;
  }

  async function resolveDropData(eventOrTransfer, kind) {
    const transfer = eventOrTransfer?.dataTransfer || eventOrTransfer;
    const mime = KIND_MIME[kind];
    if (!transfer || !mime) return null;
    const types = Array.from(transfer.types || []);
    const nonce = _nonceFromTransfer(transfer, types);
    // Chromium が native custom MIME を渡した場合は、bridge offer より必ず優先する。
    if (types.includes(mime)) {
      const payload = _parsePayload(transfer.getData(mime), kind);
      if (payload) {
        if (nonce && consumedOffers.has(nonce)) return null;
        const claim = nonce ? await _claimOffer(nonce) : { granted: true, sourceWindowId: '' };
        if (nonce && !claim) return null;
        if (nonce) {
          receivedOffers.delete(nonce);
          consumedOffers.set(nonce, _now());
        }
        return { kind, payload, nonce, source: 'native', sourceWindowId: claim?.sourceWindowId || '' };
      }
      // custom MIME が空/不正でも、有効なURI offerがあれば下のfallbackへ進む。
    }
    if (!nonce) return null;
    _purgeExpired();
    let offer = receivedOffers.get(nonce);
    if (!offer) {
      const transport = _transport();
      if (transport) (transport.requestDndOffer || ((value) => transport.send('dnd-request', value)))({ nonce, origin: location.origin });
      await new Promise(resolve => setTimeout(resolve, 80));
      offer = receivedOffers.get(nonce);
    }
    const bridgedPayload = _offerPayload(offer, kind);
    if (!bridgedPayload) return null;
    const claim = await _claimOffer(nonce);
    if (!claim) return null;
    receivedOffers.delete(nonce); // replay は同一ウィンドウでも一回だけ
    consumedOffers.set(nonce, _now());
    return { kind, payload: bridgedPayload, nonce, source: 'bridge', sourceWindowId: claim.sourceWindowId };
  }

  function completeDrop(resolved) {
    if (!resolved?.nonce) return false;
    const transport = _transport();
    if (!transport) return false;
    if (resolved.sourceWindowId === transport.windowId && sourceOffers.has(resolved.nonce)) {
      acceptedOffers.set(resolved.nonce, _now());
      sourceClaims.delete(resolved.nonce);
      sourceOffers.delete(resolved.nonce);
      return true;
    }
    (transport.sendDndAck || ((value) => transport.send('dnd-ack', value)))({
      nonce: resolved.nonce,
      origin: location.origin,
      targetWindowId: resolved.sourceWindowId || '',
    });
    return true;
  }

  function failDrop(resolved) {
    if (!resolved?.nonce) return false;
    const transport = _transport();
    if (!transport) return false;
    if (resolved.sourceWindowId === transport.windowId && sourceOffers.has(resolved.nonce)) {
      sourceClaims.delete(resolved.nonce);
      sourceOffers.delete(resolved.nonce);
      return true;
    }
    (transport.sendDndFail || ((value) => transport.send('dnd-fail', value)))({
      nonce: resolved.nonce,
      origin: location.origin,
      targetWindowId: resolved.sourceWindowId || '',
    });
    return true;
  }

  function dataTransferWithResolved(original, resolved) {
    if (!resolved?.payload || !KIND_MIME[resolved.kind]) return original;
    const mime = KIND_MIME[resolved.kind];
    return {
      types: Array.from(new Set([...(Array.from(original?.types || [])), mime])),
      files: original?.files || [],
      items: original?.items || [],
      getData(type) {
        if (type === mime) return JSON.stringify(resolved.payload);
        try { return original?.getData?.(type) || ''; } catch { return ''; }
      },
    };
  }

  function cancelCrossWindowDrag(nonce) {
    if (!_validNonce(nonce)) return;
    if (sourceClaims.has(nonce)) return; // processing中は最終ACK/失敗通知までofferを保持
    sourceOffers.delete(nonce);
    const transport = _transport();
    if (transport) (transport.sendDndCancel || ((value) => transport.send('dnd-cancel', value)))({ nonce, origin: location.origin });
  }

  async function waitForDropAck(nonce, waitMs) {
    const deadline = _now() + Math.max(0, Math.min(Number(waitMs) || 160, 500));
    while (_now() < deadline && !acceptedOffers.has(nonce)) {
      await new Promise(resolve => setTimeout(resolve, 16));
    }
    const accepted = acceptedOffers.has(nonce);
    if (accepted) acceptedOffers.delete(nonce);
    return accepted;
  }

  async function waitForDropDisposition(nonce, waitMs) {
    const deadline = _now() + Math.max(0, Math.min(Number(waitMs) || 180, 500));
    while (_now() < deadline && !acceptedOffers.has(nonce) && !sourceClaims.has(nonce)) {
      await new Promise(resolve => setTimeout(resolve, 8));
    }
    return acceptedOffers.has(nonce) || sourceClaims.has(nonce);
  }

  // gb-broadcast.js が後から読み込まれる構成でも listener を結線する。
  if (typeof setTimeout === 'function') setTimeout(() => _transport(), 0);
  // --- パネル操作系D&Dタイプ判定 ---
  function isPanelDnD(types, ctrlKey) {
    if (types.includes('application/meldex-tool') ||
        types.includes('application/x-gb-tab') ||
        types.includes('application/x-gb-pane') ||
        types.includes('application/x-gb-panelset-group') ||
        types.includes('application/x-gb-column')) return true;
    if (types.includes('application/x-meldex-node') && ctrlKey) return true;
    return false;
  }

  // --- ペイロード解析 ---
  function parseMeldexNode(e) {
    const raw = e.dataTransfer.getData('application/x-meldex-node');
    if (!raw) return null;
    try {
      const data = JSON.parse(raw);
      return {
        name: data.name || '',
        path: data.path || '',
        type: data.type || 'page',
        items: data.items || [data]
      };
    } catch { return null; }
  }

  function inferNodeType(path, explicitType) {
    const declared = String(explicitType || '').trim().toLowerCase();
    if (declared === 'media') return getMediaType((path || '').split('.').pop()) || 'file';
    if (declared) return declared;
    return getMediaType((path || '').split('.').pop()) || 'file';
  }

  function writeNodePayload(dataTransfer, item, surface) {
    const path = String(item?.path || '').trim();
    if (!dataTransfer || !path) return null;
    const name = String(item?.name || item?.label || path.split(/[\\/]/).pop() || path);
    const type = inferNodeType(path, item?.type || item?.toolType || item?.state?.mediaType);
    const normalized = { name, path, type, sourceSurface: surface || 'main' };
    const payload = { ...normalized, items: [normalized] };
    dataTransfer.setData('application/x-meldex-node', JSON.stringify(payload));
    // dragover では値が保護される。案内だけに使い、実処理は drop 時の payload で決める。
    if (surface === 'sheet-image') dataTransfer.setData('application/x-meldex-sheet-attachment', '1');
    dataTransfer.setData('text/plain', path);
    // 受け口は通常の移動／コピーに加えて、Altでリンクを作成できる。
    dataTransfer.effectAllowed = 'all';
    beginCrossWindowDrag(dataTransfer, payload, 'node');
    return payload;
  }

  // 右サブパネル/フロートの表示対象を、ツリーと同じ共通payloadで
  // メインパネルや他アプリへドラッグできるようにする。
  function installSurfaceDragSource(root, handle, currentItem, surface) {
    if (!root || !handle || typeof currentItem !== 'function') return;
    handle.draggable = true;
    handle.dataset.meldexDragSurface = surface || 'main';
    handle.addEventListener('dragstart', e => {
      const payload = writeNodePayload(e.dataTransfer, currentItem(), surface);
      if (!payload) {
        e.preventDefault();
        return;
      }
      e.stopPropagation();
      root.classList.add('meldex-surface-dragging');
    });
    handle.addEventListener('dragend', () => root.classList.remove('meldex-surface-dragging'));
  }

  function installSurfaceDropTarget(root, onNodeDrop) {
    if (!root || typeof onNodeDrop !== 'function') return;
    root.addEventListener('dragover', e => {
      if (!hasDropKind(e, 'node')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = e.altKey ? 'link' : 'copy';
      showDropIndicator(root, { kind: 'internal' });
    });
    root.addEventListener('dragleave', e => {
      if (!root.contains(e.relatedTarget)) hideDropIndicator(root);
    });
    root.addEventListener('drop', async e => {
      const resolved = await resolveDropData(e, 'node');
      const parsed = resolved?.payload || null;
      if (!parsed) return;
      e.preventDefault();
      e.stopPropagation();
      hideDropIndicator(root);
      const items = Array.isArray(parsed.items) && parsed.items.length ? parsed.items : [parsed];
      if (items.length !== 1 || !items[0]?.path) {
        failDrop(resolved);
        globalThis.showStatus?.('複数選択はこの表示先へ一括反映できないため、全件を変更しませんでした', true);
        return;
      }
      try {
        const outcome = await Promise.resolve(onNodeDrop(items[0], e));
        if (outcome !== false) completeDrop(resolved);
        else failDrop(resolved);
      } catch (error) {
        failDrop(resolved);
        console.error('[MeldexDnD] surface drop failed:', error);
      }
    });
  }

  async function _nodeImageFile(item) {
    const path = String(item?.path || '').trim();
    const type = inferNodeType(path, item?.type);
    if (!path || type !== 'image') return null;
    const base = typeof API_BASE === 'string' ? API_BASE : '';
    const response = await fetch(base + '/file-raw?path=' + encodeURIComponent(path));
    if (!response.ok) throw new Error(`画像を読み込めませんでした (${response.status})`);
    const blob = await response.blob();
    if (!String(blob.type || '').startsWith('image/') && getMediaType(path.split('.').pop()) !== 'image') {
      throw new Error('画像以外のファイルは画像欄へ貼り付けられません');
    }
    const name = String(item?.name || item?.label || path.split(/[\\/]/).pop() || 'image').trim() || 'image';
    return new File([blob], name, { type: blob.type || 'application/octet-stream' });
  }

  // Form image controls also accept Meldex node drags from the folder tree,
  // folder panel, main panel and subpanel title handles.
  function installFileInputDropTarget(input) {
    if (!input || input.type !== 'file' || input.dataset.meldexNodeDropBound === '1') return;
    input.dataset.meldexNodeDropBound = '1';
    const host = input.closest('.gb-form-input-row') || input;
    const setActive = active => {
      host.toggleAttribute('data-meldex-node-drop-active', active);
      if (active) showDropIndicator(host, { kind: 'internal' });
      else hideDropIndicator(host);
    };
    host.addEventListener('dragover', event => {
      if (!hasDropKind(event, 'node')) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
      setActive(true);
    });
    host.addEventListener('dragleave', event => {
      if (!host.contains(event.relatedTarget)) setActive(false);
    });
    host.addEventListener('drop', async event => {
      if (!hasDropKind(event, 'node')) return;
      const transfer = snapshotDataTransfer(event.dataTransfer);
      event.preventDefault();
      event.stopPropagation();
      setActive(false);
      const resolved = await resolveDropData(transfer, 'node');
      const payload = resolved?.payload;
      const items = Array.isArray(payload?.items) && payload.items.length ? payload.items : (payload ? [payload] : []);
      try {
        const files = (await Promise.all(items.map(_nodeImageFile))).filter(Boolean);
        if (!files.length) throw new Error('画像ファイルを画像欄へドロップしてください');
        const assigned = new DataTransfer();
        files.forEach(file => assigned.items.add(file));
        input.files = assigned.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        completeDrop(resolved);
      } catch (error) {
        failDrop(resolved);
        globalThis.showStatus?.(error?.message || '画像をフォームへ貼り付けられませんでした', true);
      }
    });
  }

  // --- ファイル種別判定 ---
  const IMAGE_EXTS = ['png','jpg','jpeg','jpe','jfif','apng','gif','bmp','webp','svg','ico','avif'];
  const VIDEO_EXTS = ['mp4','webm','ogv','mov','avi','mkv'];
  const AUDIO_EXTS = ['mp3','wav','ogg','flac','aac','m4a'];

  function getMediaType(ext) {
    ext = (ext || '').toLowerCase();
    if (IMAGE_EXTS.includes(ext)) return 'image';
    if (VIDEO_EXTS.includes(ext)) return 'video';
    if (AUDIO_EXTS.includes(ext)) return 'audio';
    return null;
  }

  async function preserveMediaItem(item) {
    const path = String(item?.path || '').trim();
    if (!path) return item;
    const type = inferNodeType(path, item?.type);
    if (type !== 'image' && type !== 'video') return item;
    if (typeof apiPost !== 'function') {
      throw new Error('貼り付けメディアの保存APIを利用できません');
    }
    const name = String(item?.name || item?.label || path.split(/[\\/]/).pop() || path);
    const result = await apiPost('/media/preserve', {
      source_path: path,
      filename: name,
    });
    if (!result?.path || !['image', 'video'].includes(result.kind)) {
      throw new Error('貼り付けメディアを保存できませんでした');
    }
    return {
      ...item,
      name,
      path: result.path,
      type: result.kind,
      preservedMedia: true,
      contentHash: result.content_hash || '',
    };
  }

  function resolveOpenType(type, ext) {
    const declared = String(type || '').trim().toLowerCase();
    const extension = String(ext || '').trim().toLowerCase().replace(/^\./, '');
    if (declared === 'image' || declared === 'video' || declared === 'audio' || declared === 'media') return 'media';
    if (declared === 'pdf' || extension === 'pdf') return 'media';
    if (declared === 'database') return 'pivot';
    if (declared === 'board') return 'board';
    if (declared === 'scriptnote') return 'scriptnote';
    return declared || 'page';
  }

  function _canonicalOpenTarget(target) {
    if (target?.type !== 'map' || typeof MeldexLocationData === 'undefined'
        || typeof MeldexLocationData.canonicalPath !== 'function') return target;
    const path = MeldexLocationData.canonicalPath(target.path, typeof state !== 'undefined' ? state.vaultPath : '');
    return { ...target, path, state: { ...(target.state || {}), mapPath: path } };
  }

  function normalizeOpenTarget(item) {
    const path = String(item?.path || '').trim();
    if (!path) return null;
    const ext = path.split('.').pop().toLowerCase();
    const declared = String(item?.type || item?.toolType || '').trim().toLowerCase();
    const label = String(item?.label || item?.name || path.split(/[\\/]/).pop() || path);
    if ((!declared || declared === 'file' || (declared === 'document' && ext !== 'pdf'))
        && typeof GBLinkRouter !== 'undefined' && typeof GBLinkRouter.resolve === 'function') {
      return _canonicalOpenTarget(GBLinkRouter.resolve({ path, label, type: declared === 'file' ? '' : declared }));
    }
    // Explicit types need the same document-specific state as menu/link opens.
    // Without mapPath/formPath/etc., the tab's component can open an empty app
    // and replace its path instead of loading the dropped document.
    const routed = ['map', 'form-app', 'scriptnote', 'board', 'calendar', 'scenario', 'sheet'].includes(declared)
      && typeof GBLinkRouter !== 'undefined' && typeof GBLinkRouter.resolve === 'function'
      ? GBLinkRouter.resolve({ path, label, type: declared }) : null;
    const type = routed?.type || resolveOpenType(declared, ext);
    const openState = { ...(routed?.state || {}), ...(item?.state || {}) };
    if (type === 'map') openState.mapPath = path;
    if (type === 'media') {
      openState.mediaType = declared === 'media'
        ? (openState.mediaType || item?.mediaType || getMediaType(ext) || (ext === 'pdf' ? 'pdf' : 'file'))
        : (declared === 'pdf' || ext === 'pdf'
          ? 'pdf'
          : declared);
    }
    // addTab は state、直後の navOpen と履歴再生は最上位の種別を読む。
    const target = { type, path, label, state: openState };
    if (type === 'media') target.mediaType = openState.mediaType;
    if (type === 'timeline' && openState.calendarFile) target.calendarFile = true;
    return _canonicalOpenTarget(target);
  }

  // チャット本文のリンクにはツリーの型メタデータがない。拡張子のない
  // シートなどは、ドロップ先で実体を照会してから表示先を決める。
  async function normalizeOpenTargetAsync(item) {
    const declared = String(item?.type || item?.toolType || '').trim().toLowerCase();
    if ((!declared || declared === 'file') && item?.path
        && typeof GBLinkRouter !== 'undefined' && typeof GBLinkRouter.resolveAsync === 'function') {
      return _canonicalOpenTarget(await GBLinkRouter.resolveAsync({ path: item.path, label: item.label || item.name }));
    }
    return normalizeOpenTarget(item);
  }

  function handleTextInputDrop(event) {
    const input = event.target;
    if (!input?.matches?.('textarea, input[type="text"], input:not([type]), input[type="search"], input[type="url"], input[type="email"], input[type="tel"]')
        || input.disabled || input.readOnly) return false;
    const dt = event.dataTransfer;
    if (!dt || dt.files?.length || dt.types.includes('application/x-meldex-node')
        || dt.types.includes('application/x-meldex-board-nodes')) return false;
    let text = dt.getData('text/plain');
    try { text = JSON.parse(dt.getData('application/x-meldex-text')).text ?? text; } catch {}
    if (typeof text !== 'string' || !text) return false;
    event.preventDefault();
    input.focus();
    // insertTextは入力欄のUndo履歴とinputイベントを保つ。
    if (!document.execCommand('insertText', false, text)) {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      input.value = input.value.slice(0, start) + text + input.value.slice(end);
      input.setSelectionRange?.(start + text.length, start + text.length);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  }

  // --- リンクHTML生成 ---
  function getIconForType(type) {
    switch (type) {
      case 'database': return 'database';
      case 'entity':   return 'fileSpreadsheet';
      case 'scenario': return 'scenario';
      case 'scriptnote': return 'bookOpenText';
      case 'board':    return 'layout';
      case 'image':    return 'image';
      case 'video':    return 'film';
      case 'audio':    return 'music';
      default:         return 'file';
    }
  }

  function createAutoLinkHtml(name, path, type) {
    const isMedia = type === 'image' || type === 'video' || type === 'audio';
    const ext = (path || '').split('.').pop().toLowerCase();
    const mediaType = isMedia ? type : getMediaType(ext);

    if (mediaType === 'image') {
      const imgUrl = '/api/file-raw?path=' + encodeURIComponent(path);
      return `<div class="embed-media" contenteditable="false" data-meldex-image-host data-path="${esc(path)}" data-name="${esc(name)}" data-image-size="256" data-image-fit="fixed" style="--note-image-size:256px"><img data-meldex-image-source="${imgUrl}" alt="${esc(name)}" data-meldex-content-image></div>`;
    }

    if (mediaType === 'video' || mediaType === 'audio') {
      const mediaUrl = '/api/file-raw?path=' + encodeURIComponent(path);
      const tag = mediaType;
      return `<div class="embed-media" contenteditable="false" data-path="${esc(path)}" data-name="${esc(name)}"><${tag} controls preload="metadata" src="${mediaUrl}"></${tag}></div>`;
    }

    const icon = isMedia ? 'paperclip' : getIconForType(type);
    return `<span class="auto-link" data-path="${esc(path)}" style="color:var(--accent);text-decoration:underline;cursor:pointer;">${lucide(icon,12)} ${esc(name)}</span> `;
  }

  function insertNodeAtEditableRange(editable, item, preferredRange) {
    if (!editable || !item?.path) return false;
    let range = preferredRange?.cloneRange?.() || null;
    const rangeNode = range?.commonAncestorContainer;
    const rangeElement = rangeNode?.nodeType === Node.ELEMENT_NODE ? rangeNode : rangeNode?.parentElement;
    if (!range || !rangeElement || !editable.contains(rangeElement)) {
      range = document.createRange();
      range.selectNodeContents(editable);
      range.collapse(false);
    }
    const html = createAutoLinkHtml(item.name || '', item.path, item.type || 'file');
    const fragment = range.createContextualFragment(html);
    const last = fragment.lastChild;
    range.deleteContents();
    range.insertNode(fragment);
    window.MeldexImageLoading?.trackAll?.(editable);
    if (last) {
      range.setStartAfter(last);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges?.();
      selection?.addRange?.(range);
    }
    editable.dispatchEvent(new Event('input', { bubbles: true }));
    // M-026: 埋め込んだ画像・動画・音声に元ファイルの参照の番号を足す（ノートの編集部品がある時だけ。分からなければパスだけ）
    if (html.startsWith('<div class="embed-media"') && typeof _noteFillInsertedMediaRefIds === 'function') {
      _noteFillInsertedMediaRefIds(editable, [item.path]);
    }
    return true;
  }

  // --- ドロップキャレット表示 ---
  function showDropCaret(editableEl, e, insertionRange) {
    const range = insertionRange === undefined
      ? document.caretRangeFromPoint?.(e.clientX, e.clientY) : insertionRange;
    if (!range) {
      hideDropCaret(editableEl);
      return;
    }
    const rect = range.getClientRects()[0] || range.getBoundingClientRect();
    const hasRect = rect && (rect.width || rect.height);
    const elRect = editableEl.getBoundingClientRect();
    const zoom = typeof _getZoom === 'function' ? _getZoom() : 1;
    const vertical = !!window.MeldexNoteWritingMode?.isVertical?.(editableEl);
    if (editableDropCaret && editableDropCaret.parentElement !== editableEl) hideDropCaret();
    hideDropIndicator();
    let caret = editableDropCaret;
    if (!caret) {
      caret = document.createElement('div');
      caret.className = 'drop-caret';
      caret.contentEditable = 'false';
      caret.setAttribute('aria-hidden', 'true');
      if (getComputedStyle(editableEl).position === 'static') editableEl.style.position = 'relative';
      editableEl.appendChild(caret);
      editableDropCaret = caret;
    }
    // 縦書きでは進行方向が右から左へ変わる。
    const offset = vertical
      ? (elRect.right - (hasRect ? rect.left : e.clientX)) / zoom - editableEl.scrollLeft
      : ((hasRect ? rect.bottom : e.clientY) - elRect.top) / zoom + editableEl.scrollTop;
    const position = offset + 'px';
    if (caret.style.insetBlockStart !== position) caret.style.insetBlockStart = position;
  }

  function hideDropCaret(editableEl) {
    if (!editableDropCaret || editableEl && editableDropCaret.parentElement !== editableEl) return;
    editableDropCaret.remove();
    editableDropCaret = null;
  }

  // --- キャレット位置にカーソルをセット ---
  function setCaretFromPoint(e) {
    const range = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
    if (range) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }

  function finishNodeDrag(nonce) {
    if (nonce) void waitForDropDisposition(nonce).finally(() => cancelCrossWindowDrag(nonce));
  }

  function setExternalFileTransfer(event, items) {
    const transfer = event.dataTransfer;
    if (event.isTrusted && nativeFileExportReady && window.MeldexOsFileIntake?.isSupported?.()
        && !nativeFileDrag && items?.length && items.length <= 512 && items.every(item => item.path)) {
      const custom = Object.fromEntries(Array.from(transfer.types).filter(type => type.startsWith('application/x-meldex-'))
        .map(type => [type, transfer.getData(type)]));
      const label = transfer.getData('text/plain');
      const id = crypto.randomUUID();
      const source = event.target;
      const finish = () => {
        if (nativeFileDrag?.id !== id) return;
        clearTimeout(nativeFileDrag.timer);
        nativeFileDrag = null;
        source.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
      };
      nativeFileDrag = { id, finish, timer: setTimeout(finish, 2500) };
      event.preventDefault();
      void apiPost('/os-drop/export', { paths: items.map(item => item.path) }, { silentError: true, timeoutMs: 2000 })
        .then(({ grant }) => {
          if (nativeFileDrag?.id !== id) return;
          globalThis.chrome.webview.postMessage(['console', JSON.stringify({ grant, custom, label }), 'meldex-os-drag:' + id]);
        }).catch(error => {
          window.showStatus?.(error?.userMessage || '書き出すファイルを確認できませんでした', true);
          finish();
        });
      return;
    }
    if (items?.length !== 1 || !items[0]?.path || items[0].type === 'folder' || items[0].kind === 'folder') return;
    const { path, name } = items[0];
    const filename = String(name || path.split(/[\\/]/).pop()).replace(/[:\r\n]/g, '_');
    const cloud = window.MeldexRuntimeAdapter?.isBrowserDataMode?.() || window.MeldexRuntimeAdapter?.isPwaMode?.();
    const url = cloud ? window.MeldexPwaFileUrl?.makeDownloadUrl?.(path)
      : window.MeldexResourceUrl?.fileRaw?.(path) || '/api/file-raw?path=' + encodeURIComponent(path);
    if (url) transfer.setData('DownloadURL', 'application/octet-stream:' + filename + ':' + new URL(url, location.href).href);
  }

  function browserDataUpload() {
    const cloudMode = String(document.body?.dataset?.cloudMode || '');
    return window.MeldexRuntimeAdapter?.isBrowserDataMode?.() || ['dropbox', 'browser'].includes(cloudMode)
      || window.BoardStandaloneFS?.isNativeMode?.() === false;
  }

  async function uploadBrowserFile(file, parentPath, options) {
    const response = await apiFetch('/upload-file?path=' + encodeURIComponent(parentPath || ''), {
      method: 'POST',
      silentError: options?.silentError === true,
      timeoutMs: 300000,
      body: {
        binary: file,
        filename: file.name || 'file',
        source: options?.source || 'file-drop',
        import_batch_id: options?.batchId || '',
      },
    });
    window.MeldexIntakeTrace?.noteServerResults?.([file], [response || {}], null, 0);
    return response?.ok && response.path
      ? { ...response, ok: true }
      : { ok: false, name: file.name || 'file', error: 'ファイルを保存できませんでした' };
  }

  // 取り込み元ごとの処理名（処理パネルと調査用の記録の見出し）
  const INTAKE_LABELS = {
    'note-drop': 'ノートへファイルを取り込み中', 'note-paste': 'ノートへ貼り付けたファイルを保存中',
    'note-standalone-drop': 'ノートへファイルを取り込み中', 'outliner-drop': 'フォルダツリーへファイルを取り込み中',
    'folder-drop': 'フォルダへファイルを取り込み中', 'chat-drop': 'チャットへファイルを取り込み中',
    'chat-attachment': 'チャットの添付を保存中', 'team-chat-attachment': 'チャットの添付を保存中',
  };

  // 取り込み（ノート・フォルダツリー・チャット等）を調査用の記録で包む。ボードやフォルダのように呼び出し側が
  // 記録を始めている時はそちらへ載るので、ここでは始めない。0.8秒以内に終われば処理パネルにも出さない。
  // 失敗した時・遅かった時・Dropboxに断られた時だけ、詳しい結果に記録を残す（2026-12-03）。
  async function uploadFiles(rawFiles, parentPath, options = {}) {
    const files = Array.from(rawFiles || []).filter(Boolean);
    if (!files.length) return [];
    const intake = window.MeldexIntakeTrace;
    if (!intake?.begin || intake.isActive?.()) return uploadFilesTraced(files, parentPath, options);
    const progress = window.MeldexImportProgress;
    const title = INTAKE_LABELS[String(options.source || '')] || 'ファイルを取り込み中';
    const token = progress?.beginOperation?.(title, files.length, { delayMs: 800, kind: 'external-file-intake' });
    const trace = intake.begin(title, {
      onStage: (name, stage) => progress?.updateOperation?.(0, `${title}（${name}: ${stage}）`, token),
    });
    let results = [];
    try {
      results = await uploadFilesTraced(files, parentPath, options);
      return results;
    } finally {
      const failures = files.map((file, index) => (results[index]?.ok ? null
        : { name: file.name || 'ファイル', error: String(results[index]?.error || '保存先の応答がありません') })).filter(Boolean);
      const traced = trace.finish();
      const keep = failures.length > 0 || traced.slow;
      progress?.updateOperation?.(files.length - failures.length, title, token);
      progress?.finishOperation?.(token, {
        failed: failures.length,
        summary: `${files.length - failures.length}件保存・${failures.length}件失敗`,
        details: keep ? [...failures, ...trace.details()] : failures,
        ...(keep && !failures.length ? { dismissMs: 120000 } : {}),
      });
    }
  }

  async function uploadFilesTraced(files, parentPath, options = {}) {
    const embeddedSources = new Set([
      'note-drop', 'note-paste', 'note-standalone-drop',
      'board-drop', 'board-background', 'board-image-link', 'callout-icon',
    ]);
    const uploadParentPath = embeddedSources.has(String(options.source || ''))
      ? 'Meldexファイル' : parentPath;
    // 遅延読込の前に届いたドロップは、起動側の受け口が許可を求めて __meldexOsDropGrants に残している。
    const earlyGrants = globalThis.__meldexOsDropGrants;
    if (earlyGrants instanceof Map) {
      files.forEach(file => { if (!nativeFileGrants.has(file) && earlyGrants.has(file)) nativeFileGrants.set(file, earlyGrants.get(file)); });
    }
    if (!window.BoardStandaloneFS?.isNativeMode?.() && files.every(file => nativeFileGrants.has(file))) {
      const grants = await Promise.all(files.map(file => nativeFileGrants.get(file)));
      files.forEach(file => { nativeFileGrants.delete(file); earlyGrants?.delete?.(file); });
      if (grants.every(Boolean)) {
        const response = await apiPost('/os-drop/import', { grants, path: uploadParentPath || '',
          source: options.source || 'file-drop', import_batch_id: options.batchId || '' },
        { silentError: options.silentError === true, timeoutMs: 300000 });
        window.MeldexIntakeTrace?.noteServerResults?.(files, response.files || [], null, 0);
        return response.files || [];
      }
    }
    const standaloneBinary = !browserDataUpload() && ((nativeFileDropReady && !nativeFileExportReady)
      || window.BoardStandaloneFS?.isNativeMode?.());
    if (standaloneBinary || browserDataUpload()) {
      const results = new Array(files.length);
      let next = 0;
      const worker = async () => {
        while (next < files.length) {
          const index = next++;
          const file = files[index];
          try {
            results[index] = standaloneBinary
              ? await apiFetch('/upload-binary?' + new URLSearchParams({ path: uploadParentPath || '', filename: file.name || 'file' }), {
                method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
              })
              : await uploadBrowserFile(file, uploadParentPath, options);
          }
          catch (error) {
            results[index] = { ok: false, name: file.name || 'file',
              error: error?.userMessage || error?.message || String(error) };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
      return results;
    }
    const body = new FormData();
    body.append('path', String(uploadParentPath || ''));
    body.append('source', String(options.source || 'file-drop'));
    body.append('import_batch_id', String(options.batchId || ''));
    files.forEach(file => body.append('files', file, file.name || 'file'));
    let response;
    const sentAt = performance.now();
    try {
      response = await apiFetch('/upload-files', {
        method: 'POST',
        body,
        silentError: options.silentError === true,
        timeoutMs: 300000,
      });
    } catch (error) {
      const message = error?.userMessage || error?.message || String(error);
      return files.map((file, index) => ({
        ok: false,
        index,
        name: file.name || 'file',
        error: message,
      }));
    }
    const results = Array.isArray(response?.files) ? response.files : [];
    window.MeldexIntakeTrace?.noteServerResults?.(files, results, response?.intake_server, performance.now() - sentAt);
    return files.map((file, index) => results[index] || {
      ok: false,
      index,
      name: file.name || 'file',
      error: 'ファイル保存の応答を確認できませんでした',
    });
  }

  return {
    afterDrag,
    finishNodeDrag,
    isDragFeedbackMutation,
    deferDragMutations,
    setExternalFileTransfer,
    isPanelDnD,
    beginCrossWindowDrag,
    resolvePaintPath,
    hasDropKind,
    onDragOverCapture,
    transferTypes: _transferTypes,
    snapshotDataTransfer,
    resolveDropData,
    resolveTargetRoute,
    completeDrop,
    failDrop,
    dataTransferWithResolved,
    cancelCrossWindowDrag,
    waitForDropAck,
    waitForDropDisposition,
    parseMeldexNode,
    inferNodeType,
    writeNodePayload,
    installSurfaceDragSource,
    installSurfaceDropTarget,
    installFileInputDropTarget,
    showDropIndicator,
    hideDropIndicator,
    // 伝播を止める受け口も、同じ入力の終了時に共通枠を確定できる。
    flushDropFeedback(event) {
      if (pendingDefault?.event === event) _applyPendingDefault();
    },
    cachedRect,
    tabDropPosition,
    invalidateDropRects,
    createDropMark,
    showDropHint,
    hideDropHint,
    dropOperationLabel,
    getMediaType,
    preserveMediaItem,
    resolveOpenType,
    normalizeOpenTarget,
    normalizeOpenTargetAsync,
    handleTextInputDrop,
    getIconForType,
    createAutoLinkHtml,
    insertNodeAtEditableRange,
    uploadFiles,
    showDropCaret,
    hideDropCaret,
    setCaretFromPoint
  };
})();
