/* 単独ビューワーの履歴。注釈の部品を後から読んでもPDF保存の履歴を保持する。 */
(function () {
  'use strict';
  const localHistory = [], localRedo = [];
  let localHistoryBusy = false;
  let localReservations = 0, localHistoryGeneration = 0, localCaptureReservation = null, localReservationWave = null;
  function appendLocalHistory(entry) {
    if (localCaptureReservation) {
      const index = localHistory.indexOf(localCaptureReservation.entry);
      if (index < 0) return false;
      localHistory[index] = entry;
      localCaptureReservation.finish();
    } else localHistory.push(entry);
    localHistoryGeneration++; localRedo.length = 0;
    return true;
  }
  function reserveLocalHistory(label) {
    if (window.parent !== window || localHistoryBusy) return null;
    if (!localReservations) localReservationWave = { redo: localRedo.slice(), generation: localHistoryGeneration };
    const entry = { label }, wave = localReservationWave;
    localHistory.push(entry); localRedo.length = 0; localReservations++;
    let finished = false;
    const reservation = {
      entry,
      finish() { if (!finished) { finished = true; localReservations--; } },
      capture(register) {
        if (finished) return false;
        const previous = localCaptureReservation;
        localCaptureReservation = reservation;
        try { return register(); }
        finally { localCaptureReservation = previous; reservation.cancel(); }
      },
      cancel() {
        if (finished) return;
        const index = localHistory.indexOf(entry);
        if (index >= 0) localHistory.splice(index, 1);
        reservation.finish();
        if (!localReservations && localHistoryGeneration === wave.generation) {
          localRedo.splice(0, localRedo.length, ...wave.redo);
        }
      },
    };
    return reservation;
  }
  async function replayLocalHistory(redo) {
    if (localHistoryBusy || localReservations || window.parent !== window) return false;
    const from = redo ? localRedo : localHistory, to = redo ? localHistory : localRedo;
    const entry = from.at(-1);
    if (!entry) return false;
    if (entry.undo && window.MeldexEmbeddedMetadata?.hasPendingMemos?.()) {
      window.MeldexViewerScene?.flashStatus?.('メモの保存が終わってから履歴を操作してください', 5000);
      return false;
    }
    localHistoryBusy = true;
    try {
      await (redo ? entry.redo : entry.undo)();
      from.pop(); to.push(entry);
      return true;
    } catch (error) {
      if (entry.onError) entry.onError(error);
      else window.MeldexViewerScene?.flashStatus?.('履歴を適用できませんでした: ' + (error?.message || error), 5000);
      return false;
    }
    finally { localHistoryBusy = false; }
  }
  document.addEventListener('keydown', event => {
    if (window.parent !== window || !(event.ctrlKey || event.metaKey) || event.altKey
      || event.target.closest?.('input,textarea,[contenteditable=true]')) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault(); event.stopImmediatePropagation();
    void replayLocalHistory(key === 'y' || event.shiftKey);
  }, true);
  // 単独版では共通の本体履歴がない。評価・メモも注釈と同じ順序で戻す。
  window.MeldexViewerHistory = Object.freeze({
    reserve: reserveLocalHistory,
    replay: replayLocalHistory,
    canUndo: () => !localHistoryBusy && !localReservations && localHistory.length > 0,
    canRedo: () => !localHistoryBusy && !localReservations && localRedo.length > 0,
    pushEntry(entry) {
      if (window.parent !== window || localHistoryBusy || typeof entry?.undo !== 'function' || typeof entry?.redo !== 'function') return false;
      return appendLocalHistory(entry);
    },
    push(label, undo, redo) {
      if (window.parent !== window || localHistoryBusy || typeof undo !== 'function' || typeof redo !== 'function') return false;
      return appendLocalHistory({ label, undo, redo });
    },
  });
})();
