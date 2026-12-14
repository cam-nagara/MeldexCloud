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

  function deferWhileDragging(callback) {
    let deferred;
    return records => {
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
      const relevant = mutations.filter((mutation) => _matches(sub, mutation));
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
    subscribe,
    unsubscribe,
    getSubscriberCount: () => subscribers.size,
  };
})(window);
