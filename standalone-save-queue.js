/* standalone-save-queue.js: 単独アプリの書き込みAPIを直列追跡し、終了前に待機できるようにする。 */
(function (root) {
  'use strict';

  const pending = new Set();
  let lastError = '';

  function track(result, options = {}) {
    if (!result || typeof result.then !== 'function') return result;
    // 作成・改名の要求が終わるまでは待つ。拒否の結果は、それぞれの入力欄と操作から再試行する。
    // 本文やセル値の未保存エラーは別の作成・改名の結果で付けたり消したりしない。
    const affectsError = options.affectsError !== false;
    const promise = Promise.resolve(result)
      .then(value => {
        if (affectsError) lastError = '';
        return value;
      })
      .catch(error => {
        if (affectsError) lastError = String(error?.message || error || '保存に失敗しました');
        throw error;
      })
      .finally(() => pending.delete(promise));
    pending.add(promise);
    return promise;
  }

  function wrap(name) {
    const original = root[name];
    if (typeof original !== 'function' || original._meldexSaveQueue) return;
    const wrapped = function (...args) {
      // 起動要求には未保存の本文がない。失敗を保存失敗として残すと、
      // prepareClose が同じ「本体で開く」の再試行を止めてしまう。
      const path = String(args[0] || '').split('?')[0].replace(/^\/api(?=\/)/, '');
      // 行指定のPOSTは読込専用。失敗も成功も未保存のセルの状態を変えない。
      if (name === 'apiPost' && (path === '/standalone/open-target' || path === '/pivot/window')) {
        return original.apply(this, args);
      }
      if (name === 'apiPost' && (path === '/outliner/add' || path === '/outliner/rename')) {
        return track(original.apply(this, args), { affectsError: false });
      }
      return track(original.apply(this, args));
    };
    wrapped._meldexSaveQueue = true;
    wrapped._meldexOriginal = original;
    root[name] = wrapped;
  }

  async function flush() {
    while (pending.size) {
      const batch = Array.from(pending);
      const results = await Promise.allSettled(batch);
      if (results.some(result => result.status === 'rejected')) return false;
    }
    return !lastError;
  }

  function getCloseState() {
    return {
      appId: 'api-write-queue',
      state: lastError ? 'error' : pending.size ? 'saving' : 'clean',
      pendingLocal: pending.size > 0,
      saving: pending.size > 0,
      failed: !!lastError,
      unnamed: false,
      hasSnapshot: false,
      hasFinalDestination: true,
      shouldWarn: pending.size > 0 || !!lastError,
      message: lastError || (pending.size ? 'ファイルへの保存が完了していません' : ''),
    };
  }

  ['apiPut', 'apiPost', 'apiDelete'].forEach(wrap);
  root.addEventListener('meldex:standalone-boot-state', () => ['apiPut', 'apiPost', 'apiDelete'].forEach(wrap));
  root.MeldexStandaloneSaveQueue = Object.freeze({
    track,
    flush,
    clearError() { lastError = ''; },
    getCloseState,
    pendingCount: () => pending.size,
  });
  root.MeldexStandaloneCloseGuard?.register?.({
    appId: 'api-write-queue',
    getCloseState,
    flushLocal: flush,
    flushFinal: flush,
  });
})(typeof window !== 'undefined' ? window : globalThis);
