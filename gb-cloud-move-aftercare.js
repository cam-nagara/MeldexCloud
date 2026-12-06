/* Cloud move startup recovery.  The route owns identity verification and
   side-effect ordering.  This module only drains durable intents. */
(function initMeldexCloudMoveAftercare(root) {
  'use strict';
  const OPERATION = 'cloud-file-move';
  const LIMIT = 12;
  const CONTINUE_DELAY = 15000;
  let drainFlight = null;
  let nextTimer = 0;
  let afterOperationId = '';
  let generation = 0;
  let pendingHint = false;
  let blockedInPass = false;
  let retryAvailable = true;

  function scheduleDrain(delay) {
    if (nextTimer || root.document?.hidden || root.navigator?.onLine === false) return;
    const started = generation;
    nextTimer = root.setTimeout(() => {
      nextTimer = 0;
      void Promise.resolve(drainFlight).catch(root.console?.warn).then(() => {
        if (started === generation && (pendingHint || afterOperationId)) return drainConnected();
      }).catch(root.console?.warn);
    }, delay);
  }

  function isDropboxFastMoveActive() {
    const provider = root.MeldexStorageAdapter?.getProvider?.();
    return Boolean(provider && typeof provider._dropboxLocation === 'function');
  }

  function enqueue() {
    // M-036: Automatic background drain from enqueue() is disabled for Dropbox
    // fast-move providers so stale prepared records never trigger 200+ downloads.
    if (isDropboxFastMoveActive()) return;
    pendingHint = true;
    retryAvailable = true;
    scheduleDrain(250);
  }

  function retryBlocked() {
    pendingHint = true;
    if (!retryAvailable) return;
    retryAvailable = false;
    scheduleDrain(CONTINUE_DELAY);
  }

  async function drain(providerValue = null) {
    if (drainFlight) return drainFlight;
    const started = generation;
    const run = async () => {
      const provider = providerValue || root.MeldexStorageAdapter?.getProvider?.();
      const journal = root.MeldexCloudCopyOperationJournal;
      if (!provider || !journal?.listPrepared || !root.MeldexDataAccess?.requestJson) {
        return { scanned: 0, completed: 0, blocked: 0 };
      }
      pendingHint = false;
      const pending = await journal.listPrepared(provider, OPERATION, LIMIT, afterOperationId);
      const requestedBatches = new Set();
      const completedIds = new Set();
      let completed = 0;
      let blocked = 0;
      // A scope change stops this pass. Report it, so callers do not take the
      // remaining records as finished; restart() drains them again in this tab.
      const interrupted = () => ({ scanned: pending.length, completed, blocked, interrupted: true,
        remaining: Math.max(0, pending.length - completed - blocked) });
      for (const [index, record] of pending.entries()) {
        if (started !== generation) return interrupted();
        if (completedIds.has(record.operation_id)) { completed += 1; continue; }
        const group = record.intent?.reference_batch_id;
        if (group && requestedBatches.has(group)) { blocked += 1; continue; }
        if (group) requestedBatches.add(group);
        try {
          const request = ids => root.MeldexDataAccess.requestJson('/outliner/move-aftercare', {
            method: 'POST', body: { operation_id: record.operation_id, ...(ids.length ? { related_operation_ids: ids } : {}) },
          });
          const eligible = row => row.intent?.aftercare_deferred === true
            && row.intent?.reference_rewrite_pending === true && !row.intent?.reference_batch_id;
          const related = eligible(record) ? pending.slice(index + 1)
            .filter(row => eligible(row) && !completedIds.has(row.operation_id))
            .slice(0, 5).map(row => row.operation_id) : [];
          let result;
          try {
            result = await request(related);
          } catch (error) {
            if (!related.length || started !== generation) throw error;
            // A changed location or a failed write must not block other moves.
            result = await request([]);
          }
          if (Array.isArray(result?.completed_operation_ids)) {
            for (const id of result.completed_operation_ids) completedIds.add(id);
          }
          if (result?.ok === true) completed += 1;
          else blocked += 1;
        } catch (error) {
          blocked += 1;
          root.console?.warn?.('[cloud-move-aftercare] pending move blocked', error);
        }
      }
      if (started !== generation) return interrupted();
      afterOperationId = pending.length === LIMIT ? pending.at(-1).operation_id : '';
      if (!providerValue) {
        blockedInPass ||= blocked > 0;
        if (afterOperationId) scheduleDrain(CONTINUE_DELAY);
        else {
          if (blockedInPass) retryBlocked();
          else retryAvailable = true;
          blockedInPass = false;
        }
      }
      return { scanned: pending.length, completed, blocked };
    };
    drainFlight = root.navigator?.locks?.request
      ? root.navigator.locks.request('meldex:cloud-file-move-aftercare', { ifAvailable: true }, lock => lock ? run() : ({ scanned: 0, completed: 0, blocked: 0, locked: true }))
      : run();
    try { return await drainFlight; }
    finally { drainFlight = null; }
  }

  async function drainConnected() {
    if (isDropboxFastMoveActive()) {
      return { scanned: 0, completed: 0, blocked: 0 };
    }
    if (!root.MeldexRuntimeAdapter?.isDropboxMode?.() || root.document?.hidden || root.navigator?.onLine === false) {
      return { scanned: 0, completed: 0, blocked: 0 };
    }
    const started = generation;
    const result = await drain();
    if (started === generation && result.locked) retryBlocked();
    return result;
  }

  // Only a different account or workspace changes the journal scope. A token
  // refresh or a reload of the same workspace list must not stop a pass.
  let knownAccountId = '';
  let knownWorkspaceId = null;
  function restartOnSessionChange(event) {
    const detail = event?.detail || {};
    const accountId = String(detail.accountId || '');
    if (detail.connected === true && accountId && accountId === knownAccountId) return;
    knownAccountId = detail.connected === true ? accountId : '';
    restart();
  }
  function restartOnWorkspaceChange(event) {
    const detail = event?.detail || {};
    const activeId = detail.activeId === undefined ? undefined : String(detail.activeId || '');
    if (detail.reason === 'load' && activeId !== undefined && activeId === knownWorkspaceId) return;
    if (activeId !== undefined) knownWorkspaceId = activeId;
    restart();
  }

  function restart() {
    generation += 1;
    afterOperationId = '';
    blockedInPass = false;
    retryAvailable = true;
    root.clearTimeout(nextTimer);
    nextTimer = 0;
    if (isDropboxFastMoveActive()) return;
    const started = generation;
    void Promise.resolve(drainFlight).catch(root.console?.warn).then(() => {
      if (started === generation) return drainConnected();
    }).catch(root.console?.warn);
  }

  root.MeldexCloudMoveAftercare = Object.freeze({ drain, drainConnected, enqueue });
  root.addEventListener?.('load', () => {
    if (!isDropboxFastMoveActive()) void drainConnected().catch(root.console?.warn);
  }, { once: true });
  root.addEventListener?.('online', () => {
    if (!isDropboxFastMoveActive()) void drainConnected().catch(root.console?.warn);
  });
  root.addEventListener?.('meldex:dropbox-auth-session-changed', restartOnSessionChange);
  root.addEventListener?.('meldex:workspaces-changed', restartOnWorkspaceChange);
  root.document?.addEventListener('visibilitychange', () => {
    if (!isDropboxFastMoveActive() && !root.document.hidden && (afterOperationId || pendingHint)) {
      void drainConnected().catch(root.console?.warn);
    }
  });
})(window);
