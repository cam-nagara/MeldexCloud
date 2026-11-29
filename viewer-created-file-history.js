/* 別名で作ったPDFの履歴。原本を編集し直さず、出力だけをゴミ箱へ移して戻す。 */
(function () {
  'use strict';
  const normalize = value => String(value || '').replace(/\\/g, '/');
  function capture(options) {
    const { sourcePath, label = '別PDFを保存' } = options;
    const owner = window.parent !== window ? window.parent : window;
    const main = typeof owner.pushCreatedOutlinerItemHistory === 'function';
    if (main && owner !== window && owner.MeldexViewerCreatedFiles) {
      return owner.MeldexViewerCreatedFiles.capture({ ...options, viewerWindow: window });
    }
    const view = options.viewerWindow || window;
    const viewAlive = () => !main || view === window || !!view.frameElement?.isConnected;
    const native = !main && new URL(window.location.href).searchParams.get('native') === '1';
    const context = () => JSON.stringify({
      mode: owner.MeldexRuntimeAdapter?.getMode?.(),
      workspace: owner.MeldexRuntimeAdapter?.getWorkspaceState?.(),
      scope: owner.MeldexFileIcons?.scope?.(),
      actor: owner.MeldexProfileIdentity?.getStableActorId?.(),
      root: main ? null : window.MeldexViewerScene?.currentRootPath?.(),
    });
    const snapshot = context(), provider = owner.MeldexStorageAdapter?.getProvider?.();
    const current = () => context() === snapshot && owner.MeldexStorageAdapter?.getProvider?.() === provider;
    const assertContext = () => { if (!current()) throw new Error('作業先が変わったため履歴を適用できません'); };
    const reservation = main
      ? owner.historyReserve(label, '', '', { preserveRedoOnCancel: true })
      : window.MeldexViewerHistory?.reserve?.(label);
    if (!reservation) throw new Error('履歴の操作が終わってから保存してください');
    let committed = false, released = false;
    const transport = main ? owner : window;
    const navigate = async (from, to) => {
      if (!viewAlive()) return;
      const scene = view.MeldexViewerScene;
      if (!current() || !scene || normalize(scene.getPdfPath?.()) !== normalize(from)) return;
      if (main && typeof owner.openMedia === 'function') {
        await owner.openMedia(normalize(to).split('/').pop(), to, 'pdf');
      } else {
        const url = new URL(window.location.href);
        url.searchParams.delete('file'); url.searchParams.delete('folder'); url.searchParams.set('pdf', to);
        await scene.reopenWithUrl(url.href);
      }
    };
    const ticket = {
      cancel() { if (!released) { released = true; reservation.cancel(); } },
      async write(endpoint, body, requestOptions) {
        try {
          assertContext();
          const request = JSON.parse(JSON.stringify(body));
          if (request.sources?.length) {
            const source = request.sources[0];
            const latest = await transport.apiFetch('/pdf-pages/state?path=' + encodeURIComponent(source.path), { silentError: true });
            if (String(latest?.etag || '') !== source.etag) throw new Error('候補PDFが変更されています。もう一度照合してください');
          }
          assertContext();
          const result = await transport.apiPost(endpoint, request, requestOptions);
          if (!result || result.ok === false) throw new Error('別ファイルへ保存できませんでした');
          return ticket.commit(result) ? result : null;
        } finally { ticket.cancel(); }
      },
      async exportOcrJob(body, label) {
        try {
          assertContext();
          const result = await transport.MeldexOperationProgress.runRemoteJob({
            endpoint: '/api/viewer-ocr', body, label, kind: 'viewer-ocr', fastInitialPoll: true,
            ownerFrame: main && viewAlive() ? view.frameElement : null,
            ownerDocument: main && viewAlive() ? view.document : null,
          });
          return result && ticket.commit(result) ? result : null;
        } finally { ticket.cancel(); }
      },
      commit(result) {
        if (committed) return true;
        if (!current()) { ticket.cancel(); return false; }
        const output = String(result?.destination || result?.path || ''), etag = String(result?.etag || '');
        if (!output || !etag || normalize(output) === normalize(sourcePath)) {
          throw new Error('保存先の履歴に必要な情報を確認できません');
        }
        const item = { path: output, type: 'pdf' };
        let outputWasOpen = false;
        const rememberOutput = value => { outputWasOpen = viewAlive() && normalize(view.MeldexViewerScene?.getPdfPath?.()) === normalize(value.path); };
        const beforeUndo = async value => {
          assertContext();
          rememberOutput(value);
          const metadata = await owner.apiFetch('/file?path=' + encodeURIComponent(value.path) + '&metadata_only=1', { silentError: true });
          assertContext();
          if (String(metadata?.etag || '') !== etag) throw new Error('保存後にPDFが変更されたため取り消しを中止しました');
        };
        const register = () => {
          if (main) return owner.pushCreatedOutlinerItemHistory(item, label, {
            scope: '', beforeUndo, beforeRedo: assertContext,
            onUndo: value => navigate(value.path, sourcePath),
            onRedo: value => outputWasOpen ? navigate(sourcePath, value.path) : undefined,
          });
          let trashRef = null;
          const nativeReceipt = result.created_file_history;
          if (native && !nativeReceipt?.token) throw new Error('単独版の作成履歴を確認できません');
          const show = async (from, to) => {
            try { await navigate(from, to); }
            catch { window.MeldexViewerScene?.flashStatus?.('ファイルの履歴は適用しました。表示するファイルを開き直してください', 5000); }
          };
          return window.MeldexViewerHistory.push(label, async () => {
            if (native) {
              assertContext();
              rememberOutput(item);
              await window.apiPost('/pdf-pages/output-history', { token: nativeReceipt.token, action: 'undo' }, { silentError: true });
            } else {
              await beforeUndo(item);
              const warning = window.MeldexDeleteImpactWarning;
              const confirmation = await warning.authorizeReversibleDelete([{ path: item.path, kind: 'file' }]);
              if (!confirmation) throw new Error('参照を確認できません');
              assertContext();
              const deleted = await window.apiPost('/outliner/delete-batch', {
                items: [{ path: item.path, kind: 'file' }], ...warning.confirmationPayload(confirmation),
              }, { silentError: true });
              const row = deleted?.results?.[0];
              if (!row?.ok || !row.value?.trash_name) throw new Error(row?.error || '作ったPDFをゴミ箱へ移せません');
              trashRef = row.value;
            }
            await show(item.path, sourcePath);
          }, async () => {
            assertContext();
            const restored = native
              ? await window.apiPost('/pdf-pages/output-history', { token: nativeReceipt.token, action: 'redo' }, { silentError: true })
              : await window.apiPost('/outliner/restore', { trash_name: trashRef.trash_name, trash_root: trashRef.trash_root || '' }, { silentError: true });
            item.path = restored?.restored_to || restored?.restored_path || item.path;
            trashRef = null;
            if (outputWasOpen) await show(sourcePath, item.path);
          });
        };
        const entry = reservation.capture(register);
        if (!entry) throw new Error('作成したPDFの履歴を登録できません');
        committed = true;
        return true;
      },
    };
    return ticket;
  }
  window.MeldexViewerCreatedFiles = Object.freeze({ capture });
})();
