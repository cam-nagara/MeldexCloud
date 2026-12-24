/* gb-mutation-bus.js: shared body MutationObserver bus */
(function (global) {
  const subscribers = new Map();
  let observer = null;
  let observerKey = '';
  let startPending = false;

  function _computeObserverSpec() {
    let needAttributes = false;
    let needAttributeOldValue = false;
    let needCharacterData = false;
    let allAttributes = false;
    const filterSet = new Set();
    subscribers.forEach((sub) => {
      if (sub.characterData) needCharacterData = true;
      if (sub.attributes || (Array.isArray(sub.attributeFilter) && sub.attributeFilter.length)) {
        needAttributes = true;
        if (sub.attributeOldValue) needAttributeOldValue = true;
        if (Array.isArray(sub.attributeFilter) && sub.attributeFilter.length) {
          sub.attributeFilter.forEach((attr) => filterSet.add(String(attr)));
        } else {
          allAttributes = true;
        }
      }
    });
    const spec = { childList: true, subtree: true };
    if (needCharacterData) spec.characterData = true;
    if (needAttributes) {
      spec.attributes = true;
      if (needAttributeOldValue) spec.attributeOldValue = true;
      if (!allAttributes && filterSet.size) spec.attributeFilter = Array.from(filterSet).sort();
    }
    return spec;
  }

  function _specSignature(spec) {
    return JSON.stringify([
      !!spec.attributes,
      !!spec.attributeOldValue,
      !!spec.characterData,
      spec.attributeFilter || null,
    ]);
  }

  // 行のように「中身を作り終えてから画面へ付け、その後は丸ごと付け替えるだけ」の要素を、
  // 作る側が完成した根として申告する。申告された根の中身が後で変わる時は、変わった子要素自身が
  // 追加の通知に載るので、根を付け替えただけの通知で中身を調べ直す必要はない。
  const settledRoots = new WeakSet();

  function markSettledRoot(node) {
    if (node && node.nodeType === 1) settledRoots.add(node);
  }

  // 受け手ごとに「画面につながった状態で一度渡した根」を覚え、それを付け替えただけの通知を除く。
  // 初めて付いた時、画面から外れた時、申告のない要素が混じる通知はそのまま渡す。
  // 付け替えられただけの要素に何もしなくてよい受け手だけが使う（要素の順序を見る受け手は使わない）。
  function createSettledRootFilter() {
    const delivered = new WeakSet();
    const isMoveOnly = record => {
      if (record.type !== 'childList') return false;
      const added = record.addedNodes, removed = record.removedNodes;
      if (!added.length && !removed.length) return false;
      for (let i = 0; i < added.length; i += 1) {
        if (!delivered.has(added[i]) || !added[i].isConnected) return false;
      }
      for (let i = 0; i < removed.length; i += 1) {
        if (!delivered.has(removed[i]) || !removed[i].isConnected) return false;
      }
      return true;
    };
    return records => {
      let kept = null;
      for (let r = 0; r < records.length; r += 1) {
        const skip = isMoveOnly(records[r]);
        if (skip && !kept) kept = records.slice(0, r);
        else if (!skip && kept) kept.push(records[r]);
      }
      const out = kept || records;
      // この通知で初めて渡す根を覚え、画面から外れた根は忘れる（次に付いた時は調べ直す）。
      for (let r = 0; r < out.length; r += 1) {
        const record = out[r];
        if (record.type !== 'childList') continue;
        const added = record.addedNodes, removed = record.removedNodes;
        for (let i = 0; i < removed.length; i += 1) {
          if (!removed[i].isConnected) delivered.delete(removed[i]);
        }
        for (let i = 0; i < added.length; i += 1) {
          const node = added[i];
          if (node.isConnected && settledRoots.has(node)) delivered.add(node);
        }
      }
      return out;
    };
  }

  function deferWhileDragging(callback, options) {
    let deferred;
    const filter = options?.skipSettledRootMoves === true ? createSettledRootFilter() : null;
    return records => {
      if (filter) {
        records = filter(records);
        if (!records.length) return;
      }
      if (typeof MeldexDnD === 'undefined') { callback(records); return; }
      deferred ||= MeldexDnD.deferDragMutations(callback);
      deferred(records);
    };
  }

  function _canObserve() {
    return typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && !!document.body;
  }

  function _requestStart() {
    if (startPending) return;
    if (_canObserve()) {
      _start();
      return;
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      startPending = true;
      document.addEventListener('DOMContentLoaded', () => {
        startPending = false;
        _start();
      }, { once: true });
    }
  }

  function _start() {
    if (!_canObserve()) return;
    if (!subscribers.size) {
      _stopIfIdle();
      return;
    }
    const spec = _computeObserverSpec();
    const nextKey = _specSignature(spec);
    if (observer && observerKey === nextKey) return;
    if (observer) observer.disconnect();
    observer = new MutationObserver(deferWhileDragging(_dispatch));
    observerKey = nextKey;
    observer.observe(document.body, spec);
  }

  function _stopIfIdle() {
    if (subscribers.size || !observer) return;
    observer.disconnect();
    observer = null;
    observerKey = '';
  }

  function _matches(sub, mutation) {
    if (typeof sub.filter !== 'function') return true;
    try { return !!sub.filter(mutation); } catch { return true; }
  }

  function _run(sub, mutations) {
    try { sub.callback(mutations); } catch (error) {
      try { console.warn('[GBMutationBus] subscriber failed:', sub.id, error); } catch {}
    }
  }

  function _dispatch(mutations) {
    if (!subscribers.size) return;
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    subscribers.forEach((sub) => {
      if (typeof sub.callback !== 'function') return;
      // 一度でも対象があれば全体を更新する購読者だけ、最初の一致で探索を止める。
      const relevant = sub.firstMatchOnly
        ? [mutations.find(mutation => _matches(sub, mutation))].filter(Boolean)
        : mutations.filter(mutation => _matches(sub, mutation));
      if (!relevant.length) return;
      const throttle = Math.max(0, Number(sub.throttle) || 0);
      if (!throttle) {
        _run(sub, relevant);
        return;
      }
      sub.pending = (sub.pending || []).concat(relevant);
      const elapsed = now - (sub.lastRun || 0);
      if (elapsed >= throttle && !sub.timer) {
        const pending = sub.pending.splice(0);
        sub.lastRun = now;
        _run(sub, pending);
        return;
      }
      if (sub.timer) return;
      sub.timer = setTimeout(() => {
        sub.timer = 0;
        sub.lastRun = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        const pending = sub.pending.splice(0);
        if (pending.length && subscribers.get(sub.id) === sub) _run(sub, pending);
      }, Math.max(1, throttle - elapsed));
    });
  }

  function subscribe(id, options) {
    const key = id || ('sub-' + Math.random().toString(36).slice(2));
    unsubscribe(key);
    const sub = {
      id: key,
      filter: options?.filter || null,
      firstMatchOnly: options?.firstMatchOnly === true,
      callback: options?.callback,
      throttle: options?.throttle || 0,
      attributes: !!options?.attributes,
      attributeOldValue: !!options?.attributeOldValue,
      attributeFilter: Array.isArray(options?.attributeFilter) ? options.attributeFilter : null,
      characterData: !!options?.characterData,
      lastRun: 0,
      timer: 0,
      pending: [],
    };
    subscribers.set(key, sub);
    _requestStart();
    return { id: key, disconnect: () => unsubscribe(key) };
  }

  function unsubscribe(id) {
    const sub = subscribers.get(id);
    if (sub?.timer) clearTimeout(sub.timer);
    subscribers.delete(id);
    if (subscribers.size) _start();
    else _stopIfIdle();
  }

  global.GBMutationBus = {
    deferWhileDragging,
    markSettledRoot,
    isSettledRoot: node => settledRoots.has(node),
    createSettledRootFilter,
    subscribe,
    unsubscribe,
    getSubscriberCount: () => subscribers.size,
  };
})(window);
