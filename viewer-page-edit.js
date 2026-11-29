/* viewer-page-edit.js — ビューワーの目次でのPDFのページ編集（PDFだけが対象）。
 *
 * - Ctrl/Command+クリック・Shift+クリックで複数選択、右クリックで選んだページへ一括処理
 *   （入れ替え・前後への移動・回転 90/180/270度・左右／上下反転・削除・開始ページ）
 * - ドラッグで並べ替え。別のビューワーの目次からはコピー（Shift+ドラッグで移動）。
 *   エクスプローラー・ブラウザから画像ファイルを落とすと、その位置へページとして貼り付ける
 * - 保存は本体／単独版の /api/pdf-pages/edit（版を残してから原子的に書く）。取り消し・やり直しは
 *   編集前の版へ戻す。本体では共通の履歴、単独版ではビューワーの履歴へ積む
 * - 右クリックの「複製」で選んだページそれぞれの直後へ写しを置く（中身は共有、PDFの注釈は写さない）
 * - 「トリミング...」で本文の上に範囲の枠（共通部品 MeldexCropBox）を出し、ページの表示範囲（CropBox）を
 *   変える（中身は消さない。「トリミングを解除」で元に戻す）。選んだ全ページへ同じ割合で当てられる
 * - アノテートはページの番号と、ページの表示範囲の中の位置で保存している。通常版の複製はサーバー側の
 *   協調保存でページ番号とIDを同時に変換し、単独版では従来どおり位置ずれを防ぐため保護する
 * - トリミング（その取り消し・やり直し）は、該当するページにアノテートがある時は行わない
 * - 画像フォルダの目次では編集しない（説明だけ出す）
 */
(function () {
  'use strict';
  const Scene = window.MeldexViewerScene;
  const DRAG_TYPE = 'application/x-meldex-pdf-pages';
  const PDF_ONLY_NOTE = 'ページの編集（並べ替え・複製・トリミング・回転・反転・削除・貼り付け）はPDFだけが対象です';
  const windowId = Math.random().toString(36).slice(2);
  // 送信待ち（オフラインの送り直し）に入れず、本体が書き終えた応答を待つ。届かない時は失敗として知らせる
  // （送信待ちは「成功したこと」にして返すため、PDFの編集では保存できたかを確かめられない）。
  const REMOTE = { requireRemoteCommit: true, silentError: true };
  let selected = new Set();
  let anchor = -1;
  let etag = '';
  let etagPath = '';
  let etagGeneration = 0;
  let etagRead = null;
  let annotationGuardSupported = false;
  let busy = false;
  let pdfReloadTail = Promise.resolve();
  let dropTarget = null;
  let cropped = new Set();   // Meldexでトリミングしたページ（「トリミングを解除」の出し分け）
  let cropSession = null;

  const isCloud = () => !!window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
  const isStandalone = () => document.documentElement?.dataset?.standaloneNative === '1';
  const unavailableNote = () => isCloud() ? 'Cloud版ではPDFのページ編集は利用できません' : PDF_ONLY_NOTE;
  const isPdf = () => !isCloud() && !!Scene?.isPdf?.() && !!Scene.getPdfPath?.();
  const pdfPath = () => String(Scene?.getPdfPath?.() || '');
  const rowsHost = () => document.getElementById('viewer-pages-rows');
  const cellOf = node => node?.closest?.('.viewer-page-item');
  const indexOf = cell => Number(cell?.dataset?.index);
  const pageCount = () => (Scene?.getItems?.() || []).length;

  function status(message, ms = 5000) { Scene?.flashStatus?.(message, ms); }
  function errorText(error) {
    const statusCode = Number(error?.status || error?.response?.status || 0);
    const rawMessage = String(error?.message || error || '');
    if (statusCode >= 500 || /failed to fetch|network error|load failed/i.test(rawMessage)) {
      return '処理に失敗しました。元ファイルは変更されていません。もう一度お試しください';
    }
    const detail = error?.detail ?? error?.body?.detail ?? error?.data?.detail;
    if (detail && typeof detail === 'object') return detail.message || JSON.stringify(detail);
    return String(detail || error?.message || error || '');
  }

  function queuePdfReload(index, options) {
    // reloadPdfDocument emits viewer-page-state after the body and page
    // metadata are ready. The page-list listener redraws from that event, so
    // a second explicit redraw would duplicate thumbnail work and release
    // priority too early in lightweight hosts.
    const run = () => Promise.resolve(Scene.reloadPdfDocument(index, options));
    const next = pdfReloadTail.catch(() => {}).then(run);
    pdfReloadTail = next.catch(() => {});
    return next;
  }

  // PDF全体を書き直す処理はHTTP要求から切り離し、共通進捗へ預ける。
  // 通信断後もジョブの終端を確認してから成功/失敗を表示する。
  function progressHost() {
    try {
      if (window.parent && window.parent !== window
          && typeof window.parent.MeldexOperationProgress?.begin === 'function') {
        return window.parent.MeldexOperationProgress;
      }
    } catch (_) {}
    return window.MeldexOperationProgress;
  }
  async function runPdfEditJob(body, label, endpoint = '/pdf-pages/edit', kind = 'pdf-page-edit') {
    const progress = progressHost();
    const operation = progress?.begin?.({
      kind, label: label || 'PDFページを処理中', mode: 'indeterminate',
      background: false, showImmediately: true, cancellable: false,
    });
    let jobStarted = false;
    let jobId = '';
    try {
      const started = await window.apiPost(endpoint, { ...body, async: true }, REMOTE);
      jobId = String(started?.job_id || '');
      // 旧単独版・軽量なテストアダプターは完了結果を直接返すため互換を保つ。
      if (!jobId && (started?.etag || started?.destination || started?.before_version)) {
        operation?.succeed({ summary: (label || 'PDF編集') + 'が完了しました' });
        return started;
      }
      if (!jobId) throw new Error('PDF編集の処理番号を取得できませんでした');
      jobStarted = true;
      operation?.setPersistentJobId?.(jobId);
      let state = null;
      let transientFailures = 0;
      const deadline = Date.now() + 30 * 60 * 1000;
      const jobStatusCode = error => Number(error?.status || error?.response?.status || error?.errorStatus || 0);
      while (Date.now() < deadline) {
        try {
          state = await window.apiFetch('/jobs/' + encodeURIComponent(jobId), { silentError: true, requireRemoteCommit: true });
          transientFailures = 0;
        } catch (error) {
          transientFailures += 1;
          if (jobStatusCode(error) === 404) {
            error.pdfJobMayContinue = true;
            error.jobLost = true;
            throw error;
          }
          operation?.update({
            phase: '通信回復待ち',
            currentItem: jobId,
            message: '状態を再確認中…',
            details: [{ stage: '通信', message: 'PDF編集ジョブの状態を再取得しています' }],
          });
          await new Promise(resolve => setTimeout(resolve, Math.min(2000, transientFailures * 250)));
          continue;
        }
        const progress = state?.progress || {};
        operation?.update({ mode: progress.total ? 'determinate' : 'indeterminate', processed: progress.processed || 0,
          total: progress.total || undefined, phase: progress.phase || '', message: progress.message || '' });
        if (!['running', 'queued', 'cancelling'].includes(String(state?.status || ''))) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!state || ['running', 'queued', 'cancelling'].includes(String(state.status || ''))) {
        const error = new Error('PDF編集の完了確認がタイムアウトしました。処理履歴から状態を確認してください');
        error.pdfJobMayContinue = true;
        throw error;
      }
      if (state.status === 'cancelled') { operation?.cancelled(); return false; }
      if (state.status !== 'done') {
        const detail = state.error_detail ?? state.detail;
        const message = typeof detail === 'string'
          ? detail
          : state.error || state.message || 'PDF編集に失敗しました';
        const error = new Error(String(message));
        // Keep the terminal job payload available to the common progress card.
        // API callers use these fields to distinguish a conflict from a
        // storage failure without scraping the localized message.
        error.jobStatus = state;
        error.errorStatus = state.error_status;
        error.errorDetail = detail;
        throw error;
      }
      operation?.succeed({ summary: label + 'が完了しました' });
      return state.result || {};
    } catch (error) {
      error.pdfJobStarted = jobStarted;
      if (jobId) error.jobId = jobId;
      if (error?.pdfJobMayContinue) {
        // The server accepted the job, but its terminal state is unknown.
        // Keep the persistent job ID on the operation and surface an
        // attention state instead of claiming that the source was untouched.
        operation?.unknown({
          summary: '保存結果を確認できませんでした',
          message: '処理番号を使って完了・失敗を確認してください',
          error: 'PDF編集の完了状態を確認できませんでした',
          details: [{ stage: '処理番号', message: String(error.jobId || operation?.getState?.()?.persistentJobId || '') }],
        });
      } else {
        const failure = { error: errorText(error) };
        if (error?.errorStatus != null || error?.errorDetail != null) {
          const detail = typeof error.errorDetail === 'string'
            ? error.errorDetail
            : JSON.stringify(error.errorDetail || {});
          failure.details = [{ stage: error.errorStatus != null ? 'HTTP ' + error.errorStatus : '保存結果', message: detail }];
        }
        operation?.fail(failure);
      }
      throw error;
    }
  }
  // 本体と単独ホストのどちらも、ジョブ状態APIと共通進捗があれば追跡可能な
  // 非同期経路を使う。旧単独ホストは apiFetch/進捗を提供しないため従来の
  // 同期経路へ残り、古いアダプターが直接結果を返す場合は上の互換分岐で完了する。
  const canUseAsyncPdfEdit = () => typeof window.apiFetch === 'function'
    && typeof progressHost()?.begin === 'function';

  async function ensureEtag(force = false) {
    const path = pdfPath();
    if (!force && etag && etagPath === path) return etag;
    const generation = etagGeneration;
    if (etagRead?.path === path && etagRead.generation === generation) return etagRead.promise;
    const read = { path, generation, promise: null };
    read.promise = window.apiFetch('/pdf-pages/state?path=' + encodeURIComponent(path), { silentError: true, requireRemoteCommit: true })
      .then(state => {
        if (generation !== etagGeneration || path !== pdfPath()) return ensureEtag(true);
        etag = String(state?.etag || ''); etagPath = path;
        rememberCropped(state);
        return etag;
      }).finally(() => { if (etagRead === read) etagRead = null; });
    etagRead = read;
    return read.promise;
  }
  function rememberCropped(result) {
    if (typeof result?.annotation_guard === 'boolean') annotationGuardSupported = result.annotation_guard;
    if (Array.isArray(result?.cropped_pages)) cropped = new Set(result.cropped_pages.map(Number));
  }

  // ---------- アノテートの保護 ----------
  // アノテートはページの番号（#page=N）と、表示範囲の中の位置で保存している。ページの番号がずれる複製と、
  // 表示範囲が変わるトリミングは、該当するページにアノテートがあれば行わない（アノテートを別のページ・位置へ
  // ずらさない）。確かめられない時も行わない。
  async function annotatedPages(path, pages) {
    if (document.documentElement.dataset.viewerAnnotationCapability === 'disabled') return [];
    const query = new URLSearchParams({ target: path, pages: '1', limit: '10000' });
    if (pages?.length) query.set('page_numbers', pages.map(i => i + 1).join(','));
    const rows = await window.apiFetch('/annotations?' + query, { silentError: true });
    if (!Array.isArray(rows) || rows.length >= 10000) throw new Error('アノテートを最後まで確認できませんでした');
    const found = new Set();
    for (const row of rows) {
      const match = /#page=(\d+)$/i.exec(String(row?.target_path || ''));
      let index = match ? Number(match[1]) - 1 : NaN;
      if (!Number.isInteger(index)) {
        let data = row?.data;
        if (typeof data === 'string') { try { data = JSON.parse(data); } catch (_) { data = null; } }
        if (data?.pageIndex != null) index = Number(data.pageIndex);
      }
      if (Number.isInteger(index) && index >= 0) found.add(index);
    }
    return [...found].sort((a, b) => a - b);
  }
  const pageList = pages => pages.slice(0, 5).map(p => p + 1).join('・') + (pages.length > 5 ? ' ほか' : '');
  // 戻り値: 止める理由（行ってよければ空文字）
  async function annotationBlock(path, affected, verb, pages) {
    let annotated;
    try { annotated = await annotatedPages(path, pages); }
    catch (_) { return 'アノテートの有無を確かめられないため、' + verb + 'しませんでした（ファイルは変更していません）。もう一度操作してください'; }
    const hit = annotated.filter(affected);
    return hit.length ? 'ページ ' + pageList(hit) + ' のアノテートの位置がずれるため、' + verb + 'しませんでした（ファイルは変更していません）' : '';
  }
  function guardFor(path, verb, undoAffected, redoAffected, pages) {
    const check = async (affected, what) => {
      const reason = await annotationBlock(path, affected, what, pages);
      if (reason) { status(reason, 8000); throw new Error(reason); }
    };
    return { undo: () => check(undoAffected, verb + 'の取り消しを'), redo: () => check(redoAffected, verb + 'のやり直しを') };
  }

  let prefetching = '';
  function prefetchEtag() {
    const path = pdfPath();
    if (!path || prefetching === path) return;
    prefetching = path;
    ensureEtag().catch(() => {}).finally(() => { if (prefetching === path) prefetching = ''; });
  }

  function paint() {
    rowsHost()?.querySelectorAll('.viewer-page-item').forEach(cell => {
      const on = selected.has(indexOf(cell));
      cell.classList.toggle('viewer-page-selected', on);
      cell.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function decorateCell(button, index, info) {
    if (!info?.pdf || info.extra || !isPdf()) {
      // 画像フォルダ等では編集しない。理由は説明（ツールチップ）で分かるようにする。
      button.title = (button.title ? button.title + '\n' : '') + unavailableNote();
      button.dataset.pageEditNote = unavailableNote();
      delete button.dataset.pageEdit;
      button.removeAttribute('draggable');
      return;
    }
    button.draggable = true;
    button.dataset.pageEdit = 'pdf';
    // 別の画面へドラッグした時に移動元を照合できるよう、版の印を先に受け取っておく
    if (!etag || etagPath !== pdfPath()) prefetchEtag();
    button.title = (button.title ? button.title + '\n' : '') + '右クリックでページの編集・ドラッグで並べ替え（Ctrl・Shift＋クリックで複数選択）';
    const on = selected.has(index);
    button.classList.toggle('viewer-page-selected', on);
    button.setAttribute('aria-selected', on ? 'true' : 'false');
  }

  function selection() { return [...selected].filter(i => i >= 0 && i < pageCount()).sort((a, b) => a - b); }

  // ---------- 保存と履歴 ----------
  function pushHistory(label, beforeVersion, guard, resetPdfVisibility, annotationRevision = '', pdfVisibilityOperations = null) {
    const path = pdfPath();
    let undoVersion = beforeVersion;
    let redoVersion = '';
    let expectedAnnotationRevision = String(annotationRevision || '');
    const restore = async (version, nextIndex, pdfVisibilityDirection = 'backward') => {
      await pdfReloadTail;
      const current = await ensureEtag(true);
      const body = { path, version, if_match_etag: current };
      if (expectedAnnotationRevision) body.annotation_revision = expectedAnnotationRevision;
      const result = await runPdfEditJob(body, 'PDFページを復元中', '/pdf-pages/restore', 'pdf-page-restore');
      etagGeneration++;
      etag = String(result?.etag || ''); etagPath = path;
      expectedAnnotationRevision = String(result?.annotation_revision || '');
      rememberCropped(result);
      // 書き込みが終わった時点で履歴の操作は完了にする（続けて取り消し・やり直しを押しても受け付ける）。
      // 表示の読み直しはその後で進める。
      void queuePdfReload(Math.min(nextIndex ?? Scene.getIndex(), Math.max(0, (result?.page_count || 1) - 1)), {
        preserveEditRevision: true,
        resetPdfVisibility,
        pdfVisibilityOperations,
        pdfVisibilityDirection,
      })
        .catch(error => status('復元は保存済みですが、表示を更新できませんでした: ' + errorText(error), 8000));
      return result;
    };
    // 複製・トリミングは、戻す前にアノテートがずれないかを確かめる（ずれる時は戻さず、理由を知らせる）
    const undo = async () => { await pdfReloadTail; await guard?.undo?.(); const r = await restore(undoVersion); redoVersion = String(r?.before_version || ''); };
    const redo = async () => { await pdfReloadTail; await guard?.redo?.(); const r = await restore(redoVersion, undefined, 'forward'); undoVersion = String(r?.before_version || ''); };
    const parentHistory = window.parent !== window ? window.parent.historyPush : null;
    if (typeof parentHistory === 'function') {
      // 本体では、この画面の取り消し（Ctrl+Z）が向かう文書単位の履歴へ積む（ページを移っても取り消せる）
      let scope;
      try {
        const surfaces = window.parent.GBAnnotationSurfaces;
        const surface = surfaces?.forElement?.(window.frameElement);
        scope = surface ? surfaces.documentHistoryScope?.(surface) || undefined : undefined;
      } catch (_) { scope = undefined; }
      return parentHistory.call(window.parent, label, undo, redo, scope);
    }
    return window.MeldexViewerHistory?.push?.(label, undo, redo);
  }

  async function edit(label, operations, { sources, images, moveFrom, focusIndex, select, guard, done, beforeWrite, annotationGuard = false } = {}) {
    if (!isPdf()) { status(unavailableNote()); return false; }
    if (busy) { status('ページの編集を処理中です。終わってからもう一度操作してください'); return false; }
    busy = true;
    const path = pdfPath();
    const finishPdfWork = Scene.beginPdfWork?.();
    let repaint = null;
    try {
      // 新しい版の応答が保護への対応も知らせる。未対応なら従来の事前確認を行う。
      // それ以外の独立した版と保護の読込は重ね、どちらかの失敗・拒否では書き込まない。
      const revision = ensureEtag();
      const check = annotationGuard ? revision.then(() => annotationGuardSupported ? null : beforeWrite?.()) : beforeWrite?.();
      const [current, blocked] = await Promise.all([revision, check]);
      if (path !== pdfPath()) { status('対象のPDFが変わったため、編集しませんでした', 5000); return false; }
      if (blocked) { status(blocked, 8000); return false; }
      const body = { path, if_match_etag: current, operations, include_pdf_content: true };
      if (annotationGuard) body.protect_annotations = true;
      if (sources) body.sources = sources;
      if (images) body.images = images;
      if (moveFrom) body.move_from = moveFrom;
      const result = typeof canUseAsyncPdfEdit === 'function' && canUseAsyncPdfEdit()
        ? await runPdfEditJob(body, label)
        : await window.apiPost('/pdf-pages/edit', body, REMOTE);
      etagGeneration++;
      etag = String(result?.etag || ''); etagPath = path;
      rememberCropped(result);
      const canRemapPdfVisibility = operations.every(({ op }) => ['crop', 'uncrop', 'rotate', 'flip', 'duplicate'].includes(op))
        && operations.some(({ op }) => op === 'duplicate');
      const pdfVisibilityOperations = canRemapPdfVisibility
        ? operations.filter(({ op }) => op === 'duplicate')
        : null;
      const resetPdfVisibility = operations.some(({ op }) => !['crop', 'uncrop', 'rotate', 'flip', 'duplicate'].includes(op))
        || (!canRemapPdfVisibility && operations.some(({ op }) => op === 'duplicate'));
      pushHistory(label, String(result?.before_version || ''), guard, resetPdfVisibility,
        String(result?.annotation_revision || ''), pdfVisibilityOperations);
      selected = new Set(select || []);
      // 書き込みが終わったら次の操作を受け付ける。表示の読み直しは後から進める（新しい読み直しが古いものを置き換える）
      const reload = typeof queuePdfReload === 'function'
        ? queuePdfReload(focusIndex ?? Scene.getIndex(), {
        preserveEditRevision: true,
        resetPdfVisibility,
        pdfVisibilityOperations,
        pdfVisibilityDirection: 'forward',
        committedPdf: result?.pdf_content?.path === path && result.pdf_content.etag === result.etag ? result.pdf_content : undefined,
      })
        : Promise.resolve(Scene.reloadPdfDocument(focusIndex ?? Scene.getIndex(), {
          preserveEditRevision: true,
          resetPdfVisibility,
          pdfVisibilityOperations,
          pdfVisibilityDirection: 'forward',
          committedPdf: result?.pdf_content?.path === path && result.pdf_content.etag === result.etag ? result.pdf_content : undefined,
        }));
      // Keep thumbnail rendering paused until the saved PDF body has been
      // reloaded and painted. The edit itself is already committed, so the
      // caller can continue while the display-priority token remains held.
      repaint = reload;
      if (result?.move_source_error) status(result.move_source_error, 8000);
      else status(done || label + 'しました', 2500);
      window.dispatchEvent(new CustomEvent('meldex-viewer-pdf-pages-edited', { detail: { path, operations, result } }));
      return result;
    } catch (error) {
      // 競合・ロック・保存の失敗。ファイルは変わっていない（版の印を取り直して、同じ操作で再試行できる）。
      etag = '';
      etagGeneration++;
      const message = error?.pdfJobMayContinue
        ? '保存処理はサーバーで継続中の可能性があります。処理履歴で完了を確認してください: '
        : 'ページを編集できませんでした（ファイルは変更していません）: ';
      status(message + errorText(error), 8000);
      if (path === pdfPath()) prefetchEtag();
      return false;
    } finally {
      busy = false;
      if (repaint) {
        void repaint.catch(error => status('編集は保存済みですが、表示を更新できませんでした: ' + errorText(error), 8000))
          .finally(() => finishPdfWork?.());
      } else finishPdfWork?.();
    }
  }

  // ---------- 複製 ----------
  async function duplicate(pages) {
    if (!isPdf()) { status(unavailableNote()); return false; }
    if (busy) { status('ページの編集を処理中です。終わってからもう一度操作してください'); return false; }
    const path = pdfPath();
    const first = pages[0];
    // 写しを最初のページの直後へ入れるので、それより後ろのページの番号がずれる
    const copies = pages.map((p, k) => p + k + 1);
    return edit('ページの複製', [{ op: 'duplicate', pages }], {
      // 通常版は /pdf-pages/edit がPDFとMeldexアノテートを協調保存する。
      // 単独版にはその保存経路がないため、既存の安全ガードを維持する。
      beforeWrite: isStandalone() ? () => annotationBlock(path, i => i > first, '複製') : undefined,
      focusIndex: copies[0], select: copies, done: 'ページを複製しました',
      // 取り消すと写しが消えて、最初の写しから後ろの番号が戻る。やり直しは複製と同じ
      guard: isStandalone() ? guardFor(path, '複製', i => i >= first + 1, i => i > first) : null,
    });
  }

  // ---------- トリミング ----------
  function pageCanvas(index) {
    const layer = document.getElementById('layer' + Scene.getActiveLayerId?.());
    return [...(layer || document).querySelectorAll('canvas.page-canvas')].find(canvas => canvas._viewerPageNum === index + 1 && canvas.width > 0) || null;
  }
  async function waitForCanvas(index, timeout = 8000) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      const canvas = pageCanvas(index);
      if (canvas && canvas.getBoundingClientRect().width > 0) return canvas;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return null;
  }
  function closeCrop() { cropSession?.box?.close?.(); cropSession = null; }

  async function startCrop(pages, index) {
    if (!isPdf()) { status(unavailableNote()); return false; }
    if (!window.MeldexCropBox) { status('トリミングの枠を読み込めませんでした。画面を開き直してください', 6000); return false; }
    if (busy) { status('ページの編集を処理中です。終わってからもう一度操作してください'); return false; }
    if (Number(Scene.getRotateDeg?.() || 0) % 360 || Scene.getFlipH?.() || Scene.getFlipV?.()) {
      status('表示の回転・反転を元に戻してからトリミングしてください（ページの回転・反転はそのままで使えます）', 6000);
      return false;
    }
    closeCrop();
    const path = pdfPath();
    const pdf = Scene.getPdfDocument();
    const session = { path, index, pages };
    cropSession = session;
    const isCurrent = () => cropSession === session && pdfPath() === path && Scene.getPdfDocument() === pdf;
    const blocked = await annotationBlock(path, i => pages.includes(i), 'トリミング', pages);
    if (!isCurrent()) { if (cropSession === session) closeCrop(); return false; }
    if (blocked) { closeCrop(); status(blocked, 8000); return false; }
    // 本文にそのページを出す（スマホ幅では目次を閉じて、ページの上で枠を動かせるようにする）
    Scene.pause?.();
    if (!Scene.getGroup?.(Scene.getIndex())?.includes(index)) Scene.goToIndex(index);
    if (window.MeldexViewerPageList?.isVisible?.() && matchMedia('(max-width: 820px)').matches && document.documentElement.dataset.toolbarDensity !== 'desktop') {
      document.getElementById('viewer-pages-close')?.click();
    }
    const canvas = await waitForCanvas(index);
    if (!isCurrent()) { if (cropSession === session) closeCrop(); return false; }
    if (!canvas) { closeCrop(); status('ページを表示できないため、トリミングを始められませんでした。もう一度操作してください', 6000); return false; }
    let all = null;
    let extra = null;
    if (pages.length > 1) {
      extra = document.createElement('label');
      all = document.createElement('input');
      all.type = 'checkbox'; all.className = 'gb-check'; all.checked = true;
      all.dataset.cropAll = 'true';
      extra.append(all, document.createTextNode('選んだ ' + pages.length + ' ページすべてに当てる'));
      extra.title = '同じ割合の範囲を、選んだページすべてに当てます';
    }
    session.box = window.MeldexCropBox.open({
      target: () => pageCanvas(index)?.getBoundingClientRect() || null,
      box: [0, 0, 1, 1],
      label: 'ページ ' + (index + 1) + ' のトリミングの範囲',
      title: 'ページ ' + (index + 1) + ' をトリミング',
      extra,
      actions: [
        { id: 'apply', label: 'トリミング', primary: true },
        { id: 'cancel', label: 'キャンセル', cancel: true },
      ],
      onAction: async (id, box) => {
        if (id !== 'apply') return true;
        if (!isCurrent()) return true;
        if (box[0] <= 0 && box[1] <= 0 && box[2] >= 1 && box[3] >= 1) {
          status('範囲がページ全体です。枠の辺や四隅をドラッグして範囲を狭めてください', 5000);
          return false;
        }
        const targets = all?.checked ? pages : [index];
        // 失敗した時は枠を開いたままにして、同じ範囲で再試行できるようにする
        const result = await edit('ページのトリミング', [{ op: 'crop', pages: targets, box }], {
          annotationGuard: true,
          beforeWrite: () => annotationBlock(path, i => targets.includes(i), 'トリミング', targets),
          focusIndex: index, select: targets, done: 'ページをトリミングしました',
          guard: guardFor(path, 'トリミング', i => targets.includes(i), i => targets.includes(i), targets),
        });
        return result ? true : false;
      },
      onClose: () => { if (cropSession === session) cropSession = null; },
    });
    return true;
  }

  async function uncrop(pages) {
    if (!isPdf()) { status(unavailableNote()); return false; }
    if (busy) { status('ページの編集を処理中です。終わってからもう一度操作してください'); return false; }
    const targets = pages.filter(p => cropped.has(p));
    if (!targets.length) { status('トリミングしたページがありません'); return false; }
    const path = pdfPath();
    return edit('トリミングの解除', [{ op: 'uncrop', pages: targets }], {
      annotationGuard: true,
      beforeWrite: () => annotationBlock(path, i => targets.includes(i), 'トリミングの解除', targets),
      focusIndex: targets[0], select: pages, done: 'トリミングを解除しました',
      guard: guardFor(path, 'トリミングの解除', i => targets.includes(i), i => targets.includes(i), targets),
    });
  }

  // ---------- 編集案の確認と別ファイル保存 ----------
  function outputPathDefault(path) {
    const normalized = String(path || '').replace(/\\/g, '/');
    const slash = normalized.lastIndexOf('/');
    const dir = slash >= 0 ? normalized.slice(0, slash + 1) : '';
    const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    const stem = name.replace(/\.pdf$/i, '') || '編集見本';
    return dir + stem + '-編集済み.pdf';
  }
  function outputProposalText(proposal) {
    const preview = proposal?.preview || {};
    const source = Number(proposal?.source_page_count || 0);
    const result = Number(preview.page_count || 0);
    return `元のページ数: ${source} / 保存後のページ数: ${result}`;
  }
  function openOutputDialog(pages) {
    if (!isPdf()) { status(unavailableNote()); return; }
    if (!pages?.length) { status('先に目次で対象ページを選択してください'); return; }
    const path = pdfPath();
    const dialog = document.createElement('dialog');
    dialog.className = 'viewer-pdf-output-dialog';
    dialog.dataset.e2eId = 'viewer-pdf-output-dialog';
    dialog.innerHTML = `<form method="dialog" class="viewer-pdf-output-form">
      <header><strong>編集案を別ファイルへ保存</strong><button type="button" data-action="close" aria-label="閉じる">×</button></header>
      <div data-field="scroll-body">
      <p class="viewer-pdf-output-source"></p>
      <label>編集内容<select data-field="operation">
        <option value="duplicate">選択ページを複製</option>
        <option value="rotate">選択ページを90度回転</option>
        <option value="hide">選択ページを非表示（PDF本体は保持）</option>
        <option value="labels">表示ラベルを指定</option>
        <option value="deskew">微小な傾きを補正</option>
        <option value="arrangement">装丁順・遊び紙を指定</option>
        <option value="cover-slices">元カバーを複製して区間を切り出す</option>
        <option value="rescan-candidate">再スキャン候補を照合して差し替え</option>
      </select></label>
      <p data-field="selection"></p>
      <label data-field="label-field" hidden>表示ラベルの接頭辞<input data-field="label-prefix" value="p" spellcheck="false"></label>
      <section data-field="deskew-field" hidden aria-label="微小な傾き補正">
        <label>補正角度（-8〜8度、0付近は不可）<input data-field="deskew-degrees" type="number" min="-8" max="8" step="0.1" placeholder="実測値を入力" required></label>
        <label>補正の根拠<input data-field="deskew-reason" placeholder="実測した根拠を入力" spellcheck="false" required></label>
        <p class="viewer-pdf-output-note">実測した角度と根拠を入力してください。90度回転や意図的な見開き図には適用しません。</p>
      </section>
      <section data-field="arrangement-field" hidden aria-label="装丁順の指定">
        <p class="viewer-pdf-output-note">ページごとの役割を指定します。未指定のページは元の順を保ちます。</p>
        <div data-field="role-list"></div>
        <label><input type="checkbox" data-field="include-original-cover" checked> 元のカバーを含める</label>
        <label><input type="checkbox" data-field="hide-flyleaf"> 遊び紙を非表示にする（PDF本体は保持）</label>
        <label>元カバーのページ番号<input data-field="cover-page" type="number" min="1" value="1"></label>
        <label>切り出し区間（役割:左,上,右,下）<textarea data-field="cover-segments" rows="3">cover:0,0,0.5,1\nfront_flap:0.5,0,1,1</textarea></label>
        <button type="button" data-action="refresh-cover-analysis">区間を再解析</button>
      </section>
      <section data-field="rescan-field" hidden aria-label="再スキャン候補">
        <label>候補PDFの場所<input data-field="rescan-path" spellcheck="false" placeholder="候補PDFの場所"></label>
        <label>候補ページ番号<input data-field="rescan-page" type="number" min="1" value="1"></label>
        <button type="button" data-action="rescan-check">候補を照合</button>
        <div data-field="rescan-result" role="status" aria-live="polite">候補は確認待ちです。明示的に採用するまで保存しません。</div>
      </section>
      <section data-field="book-analysis" class="viewer-pdf-book-analysis" aria-label="書籍PDFの候補"></section>
      <p class="viewer-pdf-output-note">候補は確認待ちとして表示します。保存を押すまで元PDFには反映しません。</p>
      <div data-field="proposal" role="status" aria-live="polite">編集案を確認しています...</div>
      <section data-field="visual-preview" hidden aria-label="対象ページの前後比較">
        <strong>対象ページの前後比較（低解像度）</strong>
        <div data-field="visual-preview-list"></div>
        <p class="viewer-pdf-output-note">選択したページだけを表示しています。原本は変更されません。</p>
      </section>
      <label>保存先（PDF）<input data-field="destination" required spellcheck="false"></label>
      <p data-field="status" role="alert"></p>
      </div>
      <footer><button type="button" data-action="cancel">キャンセル</button><button type="button" data-action="save" disabled>確認して保存</button></footer>
    </form>`;
    document.body.append(dialog);
    const operation = dialog.querySelector('[data-field="operation"]');
    const destination = dialog.querySelector('[data-field="destination"]');
    const proposalEl = dialog.querySelector('[data-field="proposal"]');
    const visualPreview = dialog.querySelector('[data-field="visual-preview"]');
    const visualPreviewList = dialog.querySelector('[data-field="visual-preview-list"]');
    const statusEl = dialog.querySelector('[data-field="status"]');
    const save = dialog.querySelector('[data-action="save"]');
    const selectedText = dialog.querySelector('[data-field="selection"]');
    const analysisEl = dialog.querySelector('[data-field="book-analysis"]');
    const labelField = dialog.querySelector('[data-field="label-field"]');
    const deskewField = dialog.querySelector('[data-field="deskew-field"]');
    const deskewDegrees = dialog.querySelector('[data-field="deskew-degrees"]');
    const deskewReason = dialog.querySelector('[data-field="deskew-reason"]');
    const labelPrefix = dialog.querySelector('[data-field="label-prefix"]');
    const arrangementField = dialog.querySelector('[data-field="arrangement-field"]');
    const rescanField = dialog.querySelector('[data-field="rescan-field"]');
    const rescanPath = dialog.querySelector('[data-field="rescan-path"]');
    const rescanPage = dialog.querySelector('[data-field="rescan-page"]');
    const rescanCheck = dialog.querySelector('[data-action="rescan-check"]');
    const rescanResultEl = dialog.querySelector('[data-field="rescan-result"]');
    const roleList = dialog.querySelector('[data-field="role-list"]');
    const includeOriginalCover = dialog.querySelector('[data-field="include-original-cover"]');
    const hideFlyleaf = dialog.querySelector('[data-field="hide-flyleaf"]');
    const coverPage = dialog.querySelector('[data-field="cover-page"]');
    const coverSegments = dialog.querySelector('[data-field="cover-segments"]');
    const refreshCoverAnalysis = dialog.querySelector('[data-action="refresh-cover-analysis"]');
    const standalone = isStandalone();
    if (standalone) {
      dialog.querySelectorAll('option[value="deskew"], option[value="arrangement"], option[value="cover-slices"], option[value="rescan-candidate"]')
        .forEach(option => option.remove());
      analysisEl.hidden = true;
    }
    dialog.querySelector('.viewer-pdf-output-source').textContent = '元ファイル: ' + path;
    selectedText.textContent = '対象ページ: ' + pages.map(i => 'p' + (i + 1)).join(', ');
    destination.value = outputPathDefault(path);
    let currentProposal = null;
    let proposalEtag = '';
    let saving = false;
    let coverSliceOperations = [];
    let previewGeneration = 0;
    let coverAnalysisTimer = 0;
    let coverAnalysisGeneration = 0;
    let coverAnalysisPending = false;
    let rescanSelection = null;
    const close = () => { dialog.close(); dialog.remove(); };
    const roleOrder = ['cover', 'front_flap', 'title_page', 'flyleaf', 'body', 'back_flap', 'back_cover', 'original_cover'];
    const roleNames = { cover: '表紙', front_flap: '折り返し（前）', title_page: '扉', flyleaf: '遊び紙', body: '本文', back_flap: '折り返し（後）', back_cover: '裏表紙', original_cover: '元のカバー' };
    for (let index = 0; index < pageCount(); index++) {
      const row = document.createElement('label'); row.className = 'viewer-pdf-arrangement-role';
      const select = document.createElement('select'); select.dataset.page = String(index);
      select.innerHTML = '<option value="">未指定</option>' + roleOrder.map(role => `<option value="${role}">${roleNames[role]}</option>`).join('');
      row.append(`p${index + 1}`, select); roleList.append(row);
    }
    const deskewReady = () => {
      if (operation.value !== 'deskew') return true;
      const degrees = Number(deskewDegrees.value);
      return Number.isFinite(degrees) && Math.abs(degrees) >= 0.1 && Math.abs(degrees) <= 8 && deskewReason.value.trim().length > 0;
    };
    const updateSave = () => {
      save.disabled = saving || !currentProposal || !proposalEtag || !destination.value.trim() || !deskewReady()
        || (operation.value === 'cover-slices' && coverAnalysisPending)
        || (operation.value === 'rescan-candidate' && !rescanSelection);
    };
    const makeOperations = () => operation.value === 'arrangement'
      ? (() => {
        const roles = [...roleList.querySelectorAll('select')].map(select => ({ page: Number(select.dataset.page), role: select.value }));
        const order = roles.slice().sort((a, b) => {
          const ar = roleOrder.indexOf(a.role), br = roleOrder.indexOf(b.role);
          return (ar < 0 ? roleOrder.length : ar) - (br < 0 ? roleOrder.length : br) || a.page - b.page;
        }).map(item => item.page);
        const position = new Map(order.map((page, index) => [page, index]));
        const hidden = roles.filter(item => (item.role === 'original_cover' && !includeOriginalCover.checked) || (item.role === 'flyleaf' && hideFlyleaf.checked)).map(item => position.get(item.page)).filter(Number.isInteger);
        return [{ op: 'reorder', pages: order }, ...(hidden.length ? [{ op: 'hide', pages: hidden }] : [])];
      })()
      : operation.value === 'cover-slices' ? buildCoverSliceOperations()
      : operation.value === 'deskew' ? (deskewReady() ? [{ op: 'deskew', pages, degrees: Number(deskewDegrees.value), reason: deskewReason.value.trim() }] : (() => { throw new Error('補正角度と実測した根拠を入力してください'); })())
      : operation.value === 'rescan-candidate' && rescanSelection ? [{ op: 'replace_pages', pages: [pages[0]], source: 'rescan', source_pages: [rescanSelection.page] }]
      : operation.value === 'rotate'
      ? [{ op: 'rotate', pages, degrees: 90 }]
      : operation.value === 'hide' ? [{ op: 'hide', pages }]
        : operation.value === 'labels' ? [{ op: 'set_labels', labels: Array.from({ length: pageCount() }, (_, i) => (labelPrefix.value.trim() || 'p') + (i + 1)) }]
          : [{ op: 'duplicate', pages }];
    const makeSources = () => operation.value === 'rescan-candidate' && rescanSelection
      ? [{ key: 'rescan', path: rescanSelection.path, etag: rescanSelection.etag }]
      : [];
    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    const showAnalysis = result => {
      if (Array.isArray(result?.cover_slice?.operations)) coverSliceOperations = result.cover_slice.operations;
      const titles = Array.isArray(result?.title_candidates) ? result.title_candidates : [];
      const detected = result?.detected || {};
      const pending = [
        ...(result?.orientation?.pending || []).map(item => `方向/傾き p${Number(item.page ?? 0) + 1}: ${item.reason || '確認待ち'}`),
        ...(result?.cover_plan?.pending || []).map(item => `装丁順 p${Number(item.page ?? 0) + 1}: ${item.reason || '確認待ち'}`),
      ];
      const numbering = result?.numbering || {};
      if (numbering.gaps?.length) pending.push('ノンブル欠番: ' + numbering.gaps.join(', '));
      if (numbering.duplicates?.length) pending.push('ノンブル重複: ' + numbering.duplicates.join(', '));
      if (numbering.reverse_order_candidate) pending.push('ノンブル逆順候補: 確認待ち');
      const numberEvidence = result?.number_evidence || detected.number_evidence || [];
      const reviewCandidates = [
        ...(result?.cover_candidates || detected.cover_candidates || []).map(item => `装丁候補 p${Number(item.page ?? 0) + 1}: ${item.reason || '確認待ち'}`),
        ...(result?.orientation_review || detected.orientation_review || []).map(item => `横長・方向候補 p${Number(item.page ?? 0) + 1}: ${item.reason || '確認待ち'}`),
        ...(result?.image_orientation || detected.image_orientation || []).map(item => `傾き候補 p${Number(item.page ?? 0) + 1}: ${item.reason || '確認待ち'}`),
      ];
      const evidenceHtml = numberEvidence.length
        ? '<p>印刷番号の候補（自動確定しません）</p><ul>' + numberEvidence.slice(0, 40).map(item => `<li>p${Number(item.page ?? 0) + 1}: ${item.number == null ? '未確定' : esc(item.number)}・${esc(item.reason || '根拠を確認してください')}・信頼度 ${Number(item.confidence || 0).toFixed(2)}</li>`).join('') + '</ul>'
        : '<p>印刷番号の候補はありません</p>';
      analysisEl.innerHTML = '<strong>書籍候補（自動適用しません）</strong>'
        + (titles.length ? '<ul>' + titles.slice(0, 12).map((item, i) => `<li><label><input type="checkbox" class="candidate-choice" data-candidate-index="${i}"> <span>${esc(item.text)}</span></label> <small>p${esc(item.page)}・${esc(item.reason)}・確認待ち</small> <button type="button" class="candidate-evidence" data-page="${Number(item.page || 1) - 1}">根拠ページへ</button></li>`).join('') + '</ul>' : '<p>書名候補は見つかりませんでした</p>')
        + evidenceHtml
        + (reviewCandidates.length ? '<p>装丁・方向の候補（自動適用しません）</p><ul>' + reviewCandidates.slice(0, 40).map(esc).map(item => `<li>${item}</li>`).join('') + '</ul>' : '')
        + (pending.length ? '<p class="viewer-pdf-book-pending">保留: ' + pending.map(esc).join(' / ') + '</p>' : '<p>方向・ノンブル・装丁順に保留はありません</p>');
      analysisEl.querySelectorAll('.candidate-evidence').forEach(button => button.addEventListener('click', () => {
        const index = Number(button.dataset.page);
        if (Number.isInteger(index)) Scene.goToIndex?.(index);
      }));
      analysisEl.querySelectorAll('.candidate-choice').forEach(button => button.addEventListener('change', () => {
        button.closest('li')?.classList.toggle('is-confirmed', button.checked);
      }));
    };
    const parseCoverSegments = () => coverSegments.value.split(/\r?\n/).map(line => {
      const [role, ...values] = line.split(':');
      const box = values.join(':').split(',').map(Number);
      return { role: role?.trim(), box };
    }).filter(item => item.role && item.box.length === 4 && item.box.every(Number.isFinite));
    const buildCoverSliceOperations = () => {
      const original = Math.max(0, Number(coverPage.value || 1) - 1);
      const segments = parseCoverSegments();
      return [
        ...segments.map(() => ({ op: 'duplicate', pages: [original] })),
        ...segments.slice().reverse().map((segment, offset) => ({ op: 'crop', pages: [original + offset + 1], box: segment.box })),
      ];
    };
    const loadBookAnalysis = () => {
      clearTimeout(coverAnalysisTimer); coverAnalysisTimer = 0;
      const generation = ++coverAnalysisGeneration;
      previewGeneration++; currentProposal = null; proposalEtag = '';
      coverAnalysisPending = true;
      save.disabled = true;
      return window.apiPost('/pdf-pages/book-preview', { path, roles: [], orientation: [], numbers: [], include_original_cover: includeOriginalCover.checked,
        cover_page: Math.max(0, Number(coverPage.value || 1) - 1), cover_segments: parseCoverSegments() }, { silentError: true }).then(result => {
        if (generation === coverAnalysisGeneration) showAnalysis(result);
        return result;
      }).finally(() => {
        if (generation !== coverAnalysisGeneration) return;
        coverAnalysisPending = false;
        if (operation.value === 'cover-slices') void preview();
        else void preview();
      });
    };
    const preview = async () => {
      if (coverAnalysisPending && operation.value === 'cover-slices') return;
      const generation = ++previewGeneration;
      save.disabled = true; currentProposal = null; proposalEtag = '';
      proposalEl.textContent = '編集案を確認しています...'; statusEl.textContent = '';
      visualPreview.hidden = true; visualPreviewList.replaceChildren();
      try {
        const current = await ensureEtag(true);
        const previewPages = ['deskew', 'cover-slices', 'rescan-candidate'].includes(operation.value) ? pages.slice(0, 2) : [];
        const result = await window.apiPost('/pdf-pages/preview', { path, if_match_etag: current, operations: makeOperations(), sources: makeSources(),
          ...(previewPages.length ? { render_preview: { enabled: true, pages: previewPages } } : {}) }, { silentError: true, requireRemoteCommit: true });
        if (generation !== previewGeneration) return;
        currentProposal = result?.proposal || null;
        if (!currentProposal) throw new Error('編集案を取得できませんでした');
        proposalEtag = current;
        proposalEl.textContent = outputProposalText(currentProposal) + ' / 元ファイルは変更されません';
        visualPreviewList.replaceChildren();
        const previews = Array.isArray(result?.preview_images) ? result.preview_images : [];
        visualPreview.hidden = !previews.length;
        previews.forEach(item => {
          const group = document.createElement('div'); group.className = 'viewer-pdf-visual-preview-item';
          const title = document.createElement('strong'); title.textContent = `p${Number(item.page) + 1}`;
          const images = document.createElement('div'); images.className = 'viewer-pdf-visual-preview-images';
          for (const [label, source] of [['原画像', item.before], ['仕上がり', item.after]]) {
            const figure = document.createElement('figure');
            const caption = document.createElement('figcaption'); caption.textContent = label;
            const image = document.createElement('img'); image.alt = `${title.textContent} ${label}`; image.src = source;
            figure.append(caption, image); images.append(figure);
          }
          group.append(title, images); visualPreviewList.append(group);
        });
        updateSave();
      } catch (error) {
        if (generation !== previewGeneration) return;
        proposalEl.textContent = '編集案を確認できませんでした';
        statusEl.textContent = errorText(error);
      }
    };
    if (standalone) void preview();
    else loadBookAnalysis().catch(error => { analysisEl.textContent = '書籍候補を確認できませんでした: ' + errorText(error); });
    operation.addEventListener('change', () => { labelField.hidden = operation.value !== 'labels'; deskewField.hidden = operation.value !== 'deskew'; arrangementField.hidden = !['arrangement', 'cover-slices'].includes(operation.value); rescanField.hidden = operation.value !== 'rescan-candidate'; rescanSelection = null; rescanResultEl.textContent = '候補は確認待ちです。明示的に採用するまで保存しません。'; if (standalone) void preview(); else void loadBookAnalysis(); });
    labelPrefix.addEventListener('input', () => { if (operation.value === 'labels') void preview(); });
    deskewDegrees.addEventListener('input', () => { if (operation.value === 'deskew') void preview(); });
    deskewReason.addEventListener('input', () => { if (operation.value === 'deskew') void preview(); });
    roleList.addEventListener('change', () => { if (operation.value === 'arrangement') void preview(); });
    includeOriginalCover.addEventListener('change', () => { if (operation.value === 'arrangement') void preview(); });
    hideFlyleaf.addEventListener('change', () => { if (operation.value === 'arrangement') void preview(); });
    const scheduleCoverAnalysis = () => {
      if (operation.value !== 'cover-slices') return;
      clearTimeout(coverAnalysisTimer);
      coverAnalysisPending = true; save.disabled = true; previewGeneration++;
      coverAnalysisGeneration++; currentProposal = null; proposalEtag = '';
      coverAnalysisTimer = setTimeout(() => { void loadBookAnalysis(); }, 250);
    };
    coverPage.addEventListener('input', scheduleCoverAnalysis);
    coverSegments.addEventListener('input', scheduleCoverAnalysis);
    coverPage.addEventListener('change', scheduleCoverAnalysis);
    coverSegments.addEventListener('change', scheduleCoverAnalysis);
    refreshCoverAnalysis.addEventListener('click', scheduleCoverAnalysis);
    rescanCheck.addEventListener('click', async () => {
      const candidatePath = rescanPath.value.trim();
      if (!candidatePath) { rescanResultEl.textContent = '候補PDFの場所を入力してください'; return; }
      rescanCheck.disabled = true; save.disabled = true; rescanResultEl.textContent = '候補を照合しています...';
      try {
        const state = await window.apiFetch('/pdf-pages/state?path=' + encodeURIComponent(candidatePath), { silentError: true });
        const etag = String(state?.etag || '');
        if (!etag) throw new Error('候補PDFの版を確認できません');
        const result = await window.apiPost('/pdf-pages/rescan-preview', { path, page: pages[0], threshold: .90,
          candidates: [{ id: candidatePath, path: candidatePath, page: Math.max(0, Number(rescanPage.value || 1) - 1), etag }] }, { silentError: true });
        if (result?.status !== 'accepted' || !result.selected) {
          rescanSelection = null; rescanResultEl.textContent = '候補は確認待ちです：' + String(result?.reason || '一意に採用できません'); return;
        }
        rescanSelection = { path: candidatePath, page: Number(result.selected.page), etag, similarity: result.selected.similarity };
        rescanResultEl.textContent = `採用候補：一致度 ${Number(result.selected.similarity || 0).toFixed(3)}。保存前にもう一度版を確認します。`;
        void preview();
      } catch (error) { rescanSelection = null; rescanResultEl.textContent = '照合できませんでした：' + errorText(error); }
      finally { rescanCheck.disabled = false; }
    });
    destination.addEventListener('input', updateSave);
    dialog.querySelector('[data-action="close"]').addEventListener('click', close);
    dialog.querySelector('[data-action="cancel"]').addEventListener('click', close);
    save.addEventListener('click', async () => {
      if (saving || !currentProposal || !destination.value.trim()) return;
      let creationHistory = null;
      saving = true;
      save.disabled = true; statusEl.textContent = '保存処理を開始しています...';
      try {
        creationHistory = window.MeldexViewerCreatedFiles.capture({ sourcePath: path });
        const current = proposalEtag;
        if (!current) throw new Error('編集案をもう一度確認してください');
        const sources = makeSources();
        const operations = makeOperations();
        const confirmedDestination = destination.value.trim();
        if (sources.length) {
          const latest = await window.apiFetch('/pdf-pages/state?path=' + encodeURIComponent(sources[0].path), { silentError: true });
          if (String(latest?.etag || '') !== sources[0].etag) throw new Error('候補PDFが変更されています。もう一度照合してください');
        }
        const outputBody = {
          path, destination: confirmedDestination, if_match_etag: current, operations, sources,
        };
        const hasProgress = typeof progressHost === 'function' && typeof progressHost()?.begin === 'function';
        const result = hasProgress
          ? await runPdfEditJob(outputBody, '編集案を別PDFへ保存', '/pdf-pages/edit-output')
          : await creationHistory.write('/pdf-pages/edit-output', outputBody, { silentError: true, requireRemoteCommit: true });
        if (!result?.ok) throw new Error('別ファイルへ保存できませんでした');
        if (hasProgress) creationHistory?.commit(result);
        if (!dialog.isConnected) return;
        statusEl.textContent = '保存しました。保存先を開いています...';
        const label = String(result.destination || confirmedDestination).split('/').pop();
        const open = window.parent !== window && typeof window.parent.openMedia === 'function'
          ? window.parent.openMedia.bind(window.parent) : (typeof window.openMedia === 'function' ? window.openMedia : null);
        close();
        if (open) open(label, result.destination, 'pdf');
        else await Scene.reopenWithUrl('viewer.html?pdf=' + encodeURIComponent(result.destination)
          + (new URL(location.href).searchParams.get('native') === '1' ? '&native=1' : ''));
      } catch (error) {
        statusEl.textContent = error?.pdfJobMayContinue
          ? '保存処理はサーバーで継続中の可能性があります。処理履歴で完了を確認してください: ' + errorText(error)
          : '保存できませんでした。元ファイルは変更していません: ' + errorText(error);
        save.disabled = false;
      }
      finally { creationHistory?.cancel(); saving = false; if (dialog.isConnected) updateSave(); }
    });
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    dialog.showModal();
    void preview();
  }

  // ---------- 右クリックメニュー ----------
  function openMenu(event, index) {
    if (!selected.has(index)) { selected = new Set([index]); anchor = index; paint(); }
    const pages = selection();
    const count = pages.length;
    const n = pageCount();
    const label = count > 1 ? count + 'ページ' : 'ページ ' + (pages[0] + 1);
    const side = Scene.getFirstSide?.();
    const spread = Scene.getMode?.() !== 'single';
    const anyCropped = pages.some(p => cropped.has(p));
    const anyHidden = pages.some(i => Scene.isPdfPageHidden(i));
    const anyVisible = pages.some(i => !Scene.isPdfPageHidden(i));
    const items = [
      { label: label + 'を複製', icon: 'copy', title: '選んだページそれぞれの直後へ写しを置きます',
        action: () => duplicate(pages) },
      { label: 'トリミング...', icon: 'crop', disabled: anyHidden,
        title: anyHidden ? '非表示のページを再表示してからトリミングできます' : 'ページの上に範囲の枠を出して、表示する範囲を決めます（中身は消えず、解除で元に戻せます）',
        action: () => startCrop(pages, index) },
      { label: 'トリミングを解除', icon: 'maximize2', disabled: !anyCropped,
        title: anyCropped ? 'トリミングする前の範囲に戻します' : 'トリミングしたページを選ぶと使えます',
        action: () => uncrop(pages) },
      { type: 'separator' },
      { label: '選んだ2ページを入れ替え', icon: 'arrowLeftRight', disabled: count !== 2,
        action: () => edit('ページの入れ替え', [{ op: 'swap', pages }], { focusIndex: pages[0], select: pages }) },
      { label: '前へ移動', icon: 'arrowUp', disabled: pages[0] <= 0,
        action: () => edit('ページの移動', [{ op: 'move', pages, to: pages[0] - 1 }], { focusIndex: pages[0] - 1, select: pages.map((_, i) => pages[0] - 1 + i) }) },
      { label: '後ろへ移動', icon: 'arrowDown', disabled: pages[count - 1] >= n - 1,
        action: () => {
          const to = Math.min(n, pages[count - 1] + 2);
          const start = to - count - pages.filter(p => p >= to).length;
          edit('ページの移動', [{ op: 'move', pages, to }], { focusIndex: start, select: pages.map((_, i) => start + i) });
        } },
      { type: 'separator' },
      { label: '回転', icon: 'rotateCw', items: [90, 180, 270].map(degrees => ({
        label: degrees + '度', action: () => edit('ページの回転', [{ op: 'rotate', pages, degrees }], { select: pages }),
      })) },
      { label: '反転', icon: 'flipHorizontal', items: [
        { label: '左右反転', icon: 'flipHorizontal', action: () => edit('ページの左右反転', [{ op: 'flip', pages, axis: 'h' }], { select: pages }) },
        { label: '上下反転', icon: 'flipVertical', action: () => edit('ページの上下反転', [{ op: 'flip', pages, axis: 'v' }], { select: pages }) },
      ] },
      { label: '開始ページ', icon: 'bookOpen', disabled: !spread, items: [
        { label: (side === 'left' ? '● ' : '') + '左', action: () => Scene.setFirstSide('left') },
        { label: (side === 'right' ? '● ' : '') + '右', action: () => Scene.setFirstSide('right') },
      ] },
      { type: 'separator' },
      ...(anyVisible ? [{ label: label + 'を非表示', icon: 'eyeOff', title: 'PDFは変更せず、閲覧時にこのページを飛ばします',
        action: () => Scene.setPdfPagesHidden(pages, true) }] : []),
      ...(anyHidden ? [{ label: label + 'を再表示', icon: 'eye',
        action: () => Scene.setPdfPagesHidden(pages, false) }] : []),
      { label: label + 'を削除', icon: 'trash2', danger: true, disabled: count >= n,
        title: 'PDF本体からページを取り除きます',
        action: () => edit('ページの削除', [{ op: 'delete', pages }], { focusIndex: Math.min(pages[0], n - count - 1), select: [] }) },
    ];
    window.MeldexContextMenuUI?.openAt({ x: event.clientX, y: event.clientY, ariaLabel: 'ページの編集', items });
  }

  // ---------- 選択 ----------
  function onClick(event) {
    const cell = cellOf(event.target);
    if (!cell || cell.dataset.pageEdit !== 'pdf') return;
    const index = indexOf(cell);
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault(); event.stopPropagation();
      if (selected.has(index)) selected.delete(index); else selected.add(index);
      anchor = index; paint();
      return;
    }
    if (event.shiftKey) {
      event.preventDefault(); event.stopPropagation();
      const from = anchor >= 0 ? anchor : index;
      selected = new Set();
      for (let i = Math.min(from, index); i <= Math.max(from, index); i++) selected.add(i);
      paint();
      return;
    }
    selected = new Set([index]); anchor = index; paint();
  }

  // ---------- ドラッグ・ドロップ ----------
  function clearDrop() {
    rowsHost()?.querySelectorAll('.viewer-page-drop-before, .viewer-page-drop-after').forEach(cell => {
      cell.classList.remove('viewer-page-drop-before', 'viewer-page-drop-after', 'viewer-page-drop-horizontal', 'viewer-page-drop-vertical');
    });
    dropTarget = null;
  }
  function dropPosition(event) {
    const cell = cellOf(event.target);
    if (!cell || cell.dataset.pageEdit !== 'pdf') return null;
    const rect = cell.getBoundingClientRect();
    const row = cell.closest('.viewer-page-row');
    const sideBySide = !!row && row.querySelectorAll('.viewer-page-item').length > 1;
    const before = sideBySide ? event.clientX < rect.left + rect.width / 2 : event.clientY < rect.top + rect.height / 2;
    const index = indexOf(cell);
    // 見開き_左へ では右側のページが先。画面の左側は「後ろ」にあたる
    const reversed = sideBySide && Scene.getMode?.() === 'manga';
    const insertBefore = reversed ? !before : before;
    return { cell, at: insertBefore ? index : index + 1, visualBefore: before, sideBySide };
  }
  function acceptable(event) {
    const types = Array.from(event.dataTransfer?.types || []);
    return isPdf() && (types.includes(DRAG_TYPE) || types.includes('Files'));
  }
  function onDragStart(event) {
    const cell = cellOf(event.target);
    if (!cell || cell.dataset.pageEdit !== 'pdf') return;
    const index = indexOf(cell);
    if (!selected.has(index)) { selected = new Set([index]); anchor = index; paint(); }
    const pages = selection();
    const payload = { path: pdfPath(), pages, etag, windowId, origin: location.origin };
    event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(payload));
    event.dataTransfer.setData('text/plain', pdfPath() + ' のページ ' + pages.map(p => p + 1).join(', '));
    event.dataTransfer.effectAllowed = 'copyMove';
    // 版の印を先に取っておく（別の画面へ落とした時に移動元を照合する）
    ensureEtag().catch(() => {});
  }
  function onDragOver(event) {
    if (!acceptable(event)) return;
    const position = dropPosition(event);
    if (!position) return;
    event.preventDefault();
    const types = Array.from(event.dataTransfer.types || []);
    event.dataTransfer.dropEffect = types.includes('Files') ? 'copy' : (event.shiftKey ? 'move' : 'copy');
    if (dropTarget && dropTarget.cell === position.cell && dropTarget.visualBefore === position.visualBefore) return;
    clearDrop();
    dropTarget = position;
    position.cell.classList.add(position.visualBefore ? 'viewer-page-drop-before' : 'viewer-page-drop-after',
      position.sideBySide ? 'viewer-page-drop-vertical' : 'viewer-page-drop-horizontal');
  }
  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
      reader.onerror = () => reject(reader.error || new Error('画像を読み込めません'));
      reader.readAsDataURL(file);
    });
  }
  async function onDrop(event) {
    if (!acceptable(event)) return;
    const position = dropPosition(event) || dropTarget;
    clearDrop();
    if (!position) return;
    event.preventDefault();
    event.stopPropagation();
    const files = Array.from(event.dataTransfer.files || []);
    if (files.length) {
      const imagesOnly = files.filter(file => /^image\//i.test(file.type) || /\.(?:png|jpe?g|gif|bmp|webp|tiff?)$/i.test(file.name));
      if (!imagesOnly.length) { status('貼り付けられるのは画像ファイルだけです'); return; }
      try {
        const images = await Promise.all(imagesOnly.map(async (file, i) => ({ key: 'img' + i, data: await readFileAsBase64(file) })));
        await edit('画像の貼り付け', [{ op: 'insert_images', at: position.at, images: images.map(item => item.key) }],
          { images, focusIndex: position.at, select: images.map((_, i) => position.at + i) });
      } catch (error) { status('画像を貼り付けられませんでした: ' + errorText(error), 8000); }
      if (files.length > imagesOnly.length) status('画像ではないファイルは貼り付けていません', 6000);
      return;
    }
    let payload = null;
    try { payload = JSON.parse(event.dataTransfer.getData(DRAG_TYPE) || 'null'); } catch (_) { payload = null; }
    if (!payload?.path || !Array.isArray(payload.pages) || !payload.pages.length) return;
    const pages = payload.pages;
    if (payload.path === pdfPath()) {
      // 同じPDFの中での並べ替え（選んだページを、その順のまま落とした位置へ）
      const start = position.at - pages.filter(p => p < position.at).length;
      if (pages.every((p, i) => p === start + i)) return;
      await edit('ページの並べ替え', [{ op: 'move', pages, to: position.at }],
        { focusIndex: start, select: pages.map((_, i) => start + i) });
      return;
    }
    if (payload.origin && payload.origin !== location.origin) {
      status('別のアプリの画面のPDFからは、この画面へコピーできません（同じMeldexの画面どうしで操作してください）', 8000);
      return;
    }
    const moving = !!event.shiftKey;
    let sourceEtag = String(payload.etag || '');
    if (moving && !sourceEtag) {
      // ドラッグを始めた時点で移動元の版の印をまだ受け取っていなかった（開いた直後など）。落とした時点の印で照合する。
      try {
        const state = await window.apiFetch('/pdf-pages/state?path=' + encodeURIComponent(payload.path), { silentError: true, requireRemoteCommit: true });
        sourceEtag = String(state?.etag || '');
      } catch (error) { status('移動元のPDFを確かめられないため、移動しませんでした: ' + errorText(error), 8000); return; }
    }
    await edit(moving ? 'ページの移動' : 'ページのコピー', [{ op: 'insert_pages', at: position.at, source: 'src', pages }], {
      sources: [{ key: 'src', path: payload.path }],
      moveFrom: moving ? { path: payload.path, pages, if_match_etag: sourceEtag } : null,
      focusIndex: position.at, select: pages.map((_, i) => position.at + i),
    });
  }

  function install() {
    const host = rowsHost();
    if (!host) return;
    host.addEventListener('click', onClick, true);
    host.addEventListener('contextmenu', event => {
      const cell = cellOf(event.target);
      if (!cell || cell.dataset.pageEdit !== 'pdf' || !isPdf()) return;
      event.preventDefault(); event.stopPropagation();
      openMenu(event, indexOf(cell));
    });
    host.addEventListener('dragstart', onDragStart);
    host.addEventListener('dragover', onDragOver);
    host.addEventListener('dragleave', event => { if (!host.contains(event.relatedTarget)) clearDrop(); });
    host.addEventListener('drop', event => { void onDrop(event); });
    document.addEventListener('dragend', clearDrop);
    host.addEventListener('keydown', event => {
      const cell = cellOf(event.target);
      if (!cell || cell.dataset.pageEdit !== 'pdf' || !(event.key === 'Delete' || event.key === 'Backspace')) return;
      event.preventDefault(); event.stopPropagation();
      if (!selected.has(indexOf(cell))) selected = new Set([indexOf(cell)]);
      const pages = selection();
      if (pages.length >= pageCount()) { status('すべてのページは削除できません'); return; }
      void edit('ページの削除', [{ op: 'delete', pages }], { focusIndex: Math.min(pages[0], pageCount() - pages.length - 1), select: [] });
    });
    // 別のファイルを開いたら選択と版の印を捨てる
    window.addEventListener('viewer-pdf-document-reloaded', event => {
      if (event.detail?.path === pdfPath()) { etagGeneration++; etag = ''; etagPath = ''; }
    });
    window.addEventListener('viewer-page-state', () => {
      if (etagPath && etagPath !== pdfPath()) { etagGeneration++; etag = ''; etagPath = ''; selected = new Set(); anchor = -1; cropped = new Set(); }
      // 別のファイルへ移ったら、トリミングの枠を閉じる（前のファイルのページへ当てない）
      if (cropSession && cropSession.path !== pdfPath()) closeCrop();
    });
  }

  window.MeldexViewerPageEdit = Object.freeze({
    decorateCell, edit, selection, PDF_ONLY_NOTE, DRAG_TYPE,
    duplicate, startCrop, uncrop,
    croppedPages: () => [...cropped].sort((a, b) => a - b),
    isCropping: () => !!cropSession?.box?.isOpen?.(),
    isBusy: () => busy,
    setSelection(pages) { selected = new Set(pages); paint(); },
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
  else install();
})();
