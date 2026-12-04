/* Local OCR menu and shared progress tray integration. */
(function () {
  'use strict';
  let capability = null;
  let engine = 'windows';
  let device = 'cpu';
  let sceneGeneration = 0;
  const scene = () => window.MeldexViewerScene;
  const text = () => window.MeldexViewerTextLayer;
  const local = () => !window.MeldexViewerCloudFileOpen?.isCloudViewer?.()
    && document.documentElement.dataset.standaloneCloud !== 'viewer'
    && !new URLSearchParams(location.search).has('localFiles')
    && !window.MeldexRuntimeAdapter?.isDropboxMode?.()
    && !window.MeldexRuntimeAdapter?.isBrowserDataMode?.();

  // Native startup deliberately defers the annotation service. OCR range
  // selection is read-only and must work before that optional service loads.
  let nativeRegion = null;
  let regionDrag = null;
  let regionOverlay = null;
  function clearNativeRegion() {
    regionOverlay?.remove(); regionOverlay = null; nativeRegion = null; regionDrag = null;
  }
  function selectedNativeRegion() {
    if (!nativeRegion || !nativeRegion.media.isConnected) return null;
    const target = currentTargets().find(t => t.media === nativeRegion.media);
    if (!target || target.item.path !== nativeRegion.path) return null;
    return { path: nativeRegion.path, page: nativeRegion.page, box: nativeRegion.box };
  }
  document.addEventListener('pointerdown', event => {
    if (!capability?.canRecognize || !local() || window.MeldexViewerAnnotationScene || !event.shiftKey || event.button !== 0) return;
    const target = currentTargets().find(t => t.media === event.target);
    if (!target) return;
    event.preventDefault(); event.stopImmediatePropagation(); clearNativeRegion();
    window.getSelection()?.removeAllRanges();
    regionDrag = { target, x: event.clientX, y: event.clientY, pointer: event.pointerId };
    target.media.setPointerCapture?.(event.pointerId);
  }, true);
  document.addEventListener('pointermove', event => {
    if (!regionDrag || event.pointerId !== regionDrag.pointer) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const { target, x, y } = regionDrag;
    const rect = target.media.getBoundingClientRect();
    if (!rect.width || !rect.height) { clearNativeRegion(); return; }
    const left = Math.max(rect.left, Math.min(x,event.clientX)), top = Math.max(rect.top, Math.min(y,event.clientY));
    const right = Math.min(rect.right, Math.max(x,event.clientX)), bottom = Math.min(rect.bottom, Math.max(y,event.clientY));
    if (!regionOverlay) {
      regionOverlay = document.createElement('div');
      regionOverlay.style.cssText = 'position:fixed;pointer-events:none;border:1px solid var(--accent);background:color-mix(in srgb,var(--accent) 20%,transparent);z-index:90';
      regionOverlay.setAttribute('aria-hidden','true'); document.body.append(regionOverlay);
    }
    Object.assign(regionOverlay.style,{left:left+'px',top:top+'px',width:(right-left)+'px',height:(bottom-top)+'px'});
    nativeRegion = { media:target.media, path:target.item.path, page:scene().isPdf()?target.item.pageNum:1,
      box:[(left-rect.left)/rect.width,(top-rect.top)/rect.height,(right-left)/rect.width,(bottom-top)/rect.height] };
  }, true);
  document.addEventListener('pointerup', event => {
    if (!regionDrag || event.pointerId !== regionDrag.pointer) return;
    event.preventDefault(); event.stopImmediatePropagation(); regionDrag = null;
  }, true);
  document.addEventListener('pointercancel', clearNativeRegion, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') clearNativeRegion(); }, true);

  function dialog(message, mode = 'message', options = {}) {
    // Shared modal component, including keyboard/focus and narrow-screen rules.
    return new Promise(resolve => {
      const paragraph = document.createElement('p'); paragraph.textContent = message; paragraph.style.whiteSpace = 'pre-line';
      const isInput = mode === 'search' || mode === 'input';
      const input = document.createElement('input'); input.className = 'gb-input'; input.setAttribute('aria-label', options.title || '検索する文字');
      input.value = options.value || '';
      const ok = document.createElement('button'); ok.className = 'gb-btn gb-btn-primary'; ok.textContent = mode === 'search' ? '検索' : '決定';
      const cancel = document.createElement('button'); cancel.className = 'gb-btn'; cancel.textContent = 'キャンセル';
      let result = isInput ? null : false;
      const modal = window.GBUI.createModal({ title: options.title || (mode === 'search' ? '文書内を検索' : 'OCR'),
        body: isInput ? [paragraph, input] : [paragraph],
        footer: mode === 'message' ? [ok] : [cancel, ok],
        initialFocus: () => isInput ? input : cancel,
        onClose: () => resolve(result), closeOnEsc: true, closeOnOverlay: true });
      ok.addEventListener('click', () => { result = isInput ? input.value : true; modal.close('submit'); });
      cancel.addEventListener('click', () => modal.close('cancel'));
      input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); ok.click(); } });
      modal.open();
    });
  }

  async function request(path, body, host = window) {
    const response = await host.fetch('/api/viewer-ocr' + path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(typeof value.detail === 'string' ? value.detail : 'OCRを利用できません');
    return value;
  }
  async function pdfRequest(path, body) {
    const response = await window.fetch('/api/pdf-pages' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const value = await response.json().catch(error => {
      if (response.ok) throw error;
      return {};
    });
    if (!response.ok) throw new Error(typeof value.detail === 'string' ? value.detail : 'PDFの校正を利用できません');
    return value;
  }
  async function scanWithProgress(path, statePath, ocrEngine = engine, ocrDevice = device) {
    const scanBody = { path, state_path: statePath, async: true, ocr_engine: ocrEngine };
    if (ocrEngine === 'book') scanBody.ocr_device = ocrDevice;
    const started = await pdfRequest('/ocr/scan', scanBody);
    if (!started?.job_id) return started;
    const methodLabel = ocrEngine === 'book' ? `書籍OCR・${ocrDevice === 'gpu' ? 'GPU' : 'CPU'}` : (ocrEngine === 'windows' ? '横書き（Windows）' : '縦書き・フキダシ');
    const statusText = document.createElement('p'); statusText.textContent = `${methodLabel}の走査を開始しています…`;
    const cancel = document.createElement('button'); cancel.className = 'gb-btn'; cancel.textContent = '停止';
    let stopRequested = false;
    let stopAccepted = false;
    let stopError = null;
    let modalClosed = false;
    const closeModal = result => { if (!modalClosed) { modalClosed = true; modal.close(result); } };
    const modal = window.GBUI.createModal({ title: 'OCR走査の進み具合', body: [statusText], footer: [cancel], initialFocus: () => cancel, closeOnEsc: false, closeOnOverlay: false });
    cancel.addEventListener('click', async () => {
      if (stopRequested || stopAccepted) return;
      stopRequested = true; cancel.disabled = true; statusText.textContent = '停止しています…';
      try {
        const response = await window.fetch('/api/jobs/' + encodeURIComponent(started.job_id) + '/cancel', { method: 'POST' });
        let value = null;
        try { value = await response.json(); } catch (_) { /* 本文なしでもHTTP状態を優先する */ }
        if (!response.ok) throw new Error(typeof value?.detail === 'string' ? value.detail : `停止要求に失敗しました（${response.status}）`);
        stopAccepted = true;
        statusText.textContent = '停止を受け付けました。保存済みのページから再開できます…';
      } catch (error) {
        stopRequested = false;
        stopError = error;
        cancel.disabled = false;
        statusText.textContent = error?.message || '停止要求に失敗しました。処理を続けています。';
      }
    });
    modal.open();
    try {
      const readProofState = async () => {
        const pages = [];
        const first = await pdfRequest('/ocr/state', { path, state_path: statePath, page_start: 0, page_end: 19, context_pages: 0 });
        const total = Number(first.total_pages || 0);
        pages.push(...(first.pages || []).filter(page => !page.is_context));
        for (let start = 20; start < total; start += 20) {
          const part = await pdfRequest('/ocr/state', { path, state_path: statePath, page_start: start,
            page_end: Math.min(total - 1, start + 19), context_pages: 0 });
          pages.push(...(part.pages || []).filter(page => !page.is_context));
        }
        return { ...first, pages, state_path: statePath };
      };
      while (true) {
        const response = await window.fetch('/api/jobs/' + encodeURIComponent(started.job_id));
        let jobState = null;
        try { jobState = await response.json(); } catch (_) { /* 下のHTTP状態で利用者へ伝える */ }
        if (!response.ok) throw new Error(typeof jobState?.detail === 'string' ? jobState.detail : `OCR走査の状態取得に失敗しました（${response.status}）`);
        const current = jobState.progress || {};
        statusText.textContent = `${methodLabel}を走査中：${Number(current.processed || 0)}/${current.total == null ? '?' : current.total}ページ${current.current ? `（${current.current}）` : ''}`;
        if (jobState.status === 'done') {
          closeModal('done');
          if (Array.isArray(jobState.result?.proof_state?.pages)) return jobState.result.proof_state;
          // 非同期ジョブは絶対パスを返さず件数だけを返す。完了済みの記録を
          // 本体のページ範囲取得入口から読み直す。
          return await readProofState();
        }
        if (jobState.status === 'error') throw new Error(jobState.error || 'OCR走査に失敗しました');
        if (jobState.status === 'cancelled') {
          closeModal('cancelled');
          return { cancelled: true, state_path: jobState.result?.state_path || statePath };
        }
        if (stopError) throw stopError;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    } finally { closeModal('finished'); }
  }
  function progress() {
    try { return window.parent.MeldexOperationProgress || window.MeldexOperationProgress; }
    catch (_) { return window.MeldexOperationProgress; }
  }
  async function job(body, label, { quiet = false } = {}) {
    if (body.action === 'ocr' && ['manga', 'book'].includes(body.engine)) {
      capability = await request('');
      if (!capability[body.engine]?.installed) return install(true);
    }
    return progress().runRemoteJob({ endpoint: '/api/viewer-ocr', body, label, quiet,
      fastInitialPoll: body.action === 'export',
      canPoll: quiet && body.action === 'read' ? () => !scene()?.isPdfBusy?.() : undefined,
      kind: body.action === 'install' ? 'download' : 'viewer-ocr',
      ownerFrame: window.frameElement, ownerDocument: document,
      onComplete: result => {
        if (['ocr', 'edit', 'undo', 'redo'].includes(body.action)) apply(result, body.path, true);
        if (body.action === 'install' || body.action === 'remove') capability = { ...capability, [body.engine === 'book' ? body.engine : 'manga']: result };
      },
    });
  }
  function currentTargets() {
    const s = scene();
    if (!s) return [];
    const media = [...document.querySelectorAll('#layer' + s.getActiveLayerId() + ' canvas.page-canvas, #layer' + s.getActiveLayerId() + ' img')];
    // The sibling list is filled later and may replace absolute paths with
    // workspace-relative paths without replacing the displayed image element.
    return s.currentDisplayOrder().map((index, position) => ({ media: media[position], item: media[position]?._viewerItem || s.getItems()[index] }))
      .filter(target => target.media && target.item?.path && !/^(?:blob:|zip:|https?:)/i.test(target.item.path)
        && /\.(?:pdf|png|apng|jpe?g|jpe|jfif|webp|bmp|gif|ico|tiff?|avif)$/i.test(target.item.path));
  }
  function apply(result, path, replace = false) {
    for (const target of currentTargets()) {
      if (target.item.path !== path) continue;
      const page = scene().isPdf() ? target.item.pageNum : 1;
      const recognized = result?.pages.find(item => item.page === page);
      if (recognized && (replace || recognized.preferred || !target.media.parentElement.querySelector('.viewer-text-layer')?.textContent.trim())) {
        text().ocr(target.media, recognized, path);
      }
    }
    text()?.updateIndicator();
  }
  async function onSceneChanged() {
    clearNativeRegion();
    const generation = ++sceneGeneration;
    if (!capability || !local()) return;
    if (scene()?.isPdf?.()) {
      // 保存後の本文を先に表示する。OCRの保存済み情報の読込は描画と競合させない。
      await scene()?.whenPdfIdle?.();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (generation !== sceneGeneration) return;
    }
    for (const target of currentTargets()) {
      const path = target.item.path;
      await target.media._viewerNativeTextReady;
      // フレームや文字を待つ間に、次の編集・描画が始まる場合もある。
      // 読込を始める直前にも本文の処理を待ち、置換済みの場面を捨てる。
      if (scene()?.isPdf?.()) await scene()?.whenPdfIdle?.();
      if (generation !== sceneGeneration) return;
      const result = await job({ action: 'read', path, page: scene().isPdf() ? target.item.pageNum : 1, engine }, '', { quiet: true });
      if (generation !== sceneGeneration) return;
      apply(result, path);
    }
  }
  async function run(scope, force = false) {
    const target = currentTargets()[0];
    if (!target) return;
    return job({ action: 'ocr', path: target.item.path, page: scene().isPdf() ? target.item.pageNum : 1,
      scope, force, engine, device }, 'OCR');
  }
  async function runPages() {
    const target = currentTargets()[0];
    if (!target) return;
    const value = await dialog('例：1-3, 8, 12。再開時は保存済みのページを再利用します。', 'input', { title: '認識するページ' });
    if (value == null) return;
    const pages = new Set();
    for (const part of value.split(',')) {
      const match = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      const first = Number(match?.[1]), last = Number(match?.[2] || match?.[1]);
      if (!match || first < 1 || last < first || last > (scene().getPdfDocument()?.numPages || 0)) throw new Error('ページ指定を確認してください');
      for (let page = first; page <= last; page++) { pages.add(page); if (pages.size > 10000) throw new Error('一度に指定できるのは10,000ページまでです'); }
    }
    return job({ action: 'ocr', path: target.item.path, scope: 'pages', pages: [...pages], engine, device }, '指定ページのOCR');
  }
  function runRegion(region, rotation) {
    if (!region) throw new Error('Shiftを押して範囲をドラッグするか、文字を選択してください');
    return job({ action: 'ocr', path: region.path, page: region.page, scope: 'region', region: region.box,
      regionSpace: 'fraction', rotation, engine, device, force: true }, '選択範囲のOCR');
  }
  async function currentResult() {
    const target = currentTargets()[0];
    if (!target) return null;
    const body = { path: target.item.path, page: scene().isPdf() ? target.item.pageNum : 1, engine };
    const result = await job({ ...body, action: 'read' }, '', { quiet: true });
    const page = result?.pages?.[0];
    if (!page) throw new Error('先に文字を認識してください');
    return { body, page };
  }
  async function correctHistory(action) {
    const current = await currentResult();
    if (current) return job({ ...current.body, action, expectedRevision: current.page.revision }, action === 'undo' ? 'OCR修正を元に戻す' : 'OCR修正をやり直す');
  }
  async function editText() {
    const current = await currentResult();
    if (!current) return;
    const { body, page } = current;
    const original = document.createElement('p');
    original.className = 'gb-section-desc';
    const doc = scene().getPdfDocument();
    original.textContent = doc ? '埋め込み文字（元のPDF）：' + (await (await doc.getPage(page.page)).getTextContent()).items.map(item => item.str || '').join('') : '元画像は変更しません。修正は管理領域に保存します。';
    const list = document.createElement('div');
    const previous = document.createElement('button'); previous.className = 'gb-btn'; previous.textContent = '前の100行';
    const next = document.createElement('button'); next.className = 'gb-btn'; next.textContent = '次の100行';
    const save = document.createElement('button'); save.className = 'gb-btn gb-btn-primary'; save.textContent = '保存';
    const cancel = document.createElement('button'); cancel.className = 'gb-btn'; cancel.textContent = 'キャンセル';
    const edits = new Map();
    let offset = 0;
    const render = () => {
      list.replaceChildren();
      previous.disabled = offset === 0; next.disabled = offset + 100 >= page.lines.length;
      page.lines.slice(offset, offset + 100).forEach((line, position) => {
        const index = offset + position;
        const label = document.createElement('label');
        label.style.display = 'block';
        label.textContent = `${index + 1}行目 ${line.warnings?.join('／') || ''}`;
        const input = document.createElement('input'); input.className = 'gb-input'; input.value = edits.get(index) ?? line.text;
        input.style.width = '100%';
        input.addEventListener('input', () => edits.set(index, input.value));
        label.append(input); list.append(label);
      });
    };
    previous.addEventListener('click', () => { offset -= 100; render(); });
    next.addEventListener('click', () => { offset += 100; render(); });
    const modal = window.GBUI.createModal({ title: 'OCRの比較・文字修正', body: [original, list],
      footer: [previous, next, cancel, save], initialFocus: () => cancel, closeOnEsc: true, closeOnOverlay: false });
    cancel.addEventListener('click', () => modal.close('cancel'));
    save.addEventListener('click', async () => {
      const patches = [...edits].filter(([index, value]) => value !== page.lines[index].text).map(([line, value]) => ({ line, text: value }));
      if (!patches.length) { modal.close('unchanged'); return; }
      save.disabled = true;
      try {
        const saved = await job({ ...body, action: 'edit', patches, expectedRevision: page.revision }, 'OCRの文字修正');
        if (saved) modal.close('saved');
        else save.disabled = false;
      } catch (error) { save.disabled = false; await dialog(error.message); }
    });
    render(); modal.open();
  }
  async function proofingEditor() {
    const target = currentTargets()[0];
    if (!target || !scene().isPdf()) return;
    const statePath = `${target.item.path}.ocr.json`;
    const scan = await scanWithProgress(target.item.path, statePath, engine, device);
    if (scan?.cancelled) {
      await dialog('OCR走査を停止しました。校正をもう一度開くと、保存済みのページから再開します。');
      return;
    }
    const state = scan && Array.isArray(scan.pages) ? scan : null;
    if (!state) throw new Error('OCR校正記録を読み込めません');
    state.pages = state.pages.map(page => {
      const history = page.history || {};
      const editHistory = Array.isArray(page.edit_history) ? page.edit_history : Array(Number(history.edit_count || 0)).fill(null);
      return { ...page, edit_history: editHistory, edit_cursor: page.edit_cursor ?? history.edit_cursor ?? 0 };
    });
    const proofStatePath = state.state_path || statePath;
    const pageMap = new Map(state.pages.map(page => [page.page, page]));
    let proofClosed = false;
    const summary = document.createElement('p');
    summary.className = 'gb-section-desc';
    summary.dataset.e2eId = 'ocr-proofing-progress';
    const list = document.createElement('div');
    list.className = 'gb-ocr-proofing-pages';
    const pageTitle = document.createElement('h3');
    const source = document.createElement('pre');
    const recognized = document.createElement('pre');
    const candidates = document.createElement('div');
    source.className = recognized.className = 'gb-ocr-proofing-text';
    const previous = document.createElement('button'); previous.className = 'gb-btn'; previous.textContent = '前のページ';
    const next = document.createElement('button'); next.className = 'gb-btn'; next.textContent = '次のページ';
    const undo = document.createElement('button'); undo.className = 'gb-btn'; undo.textContent = '取り消し';
    const redo = document.createElement('button'); redo.className = 'gb-btn'; redo.textContent = 'やり直し';
    const exportButton = document.createElement('button'); exportButton.className = 'gb-btn'; exportButton.textContent = '別PDFへ保存';
    const close = document.createElement('button'); close.className = 'gb-btn'; close.textContent = '閉じる';
    let selectedPage = state.pages.find(page => page.status === 'done') || state.pages[0];
    const pages = () => state.pages.filter(page => page.status === 'done');
    const updateSummary = () => {
      const done = pages().length;
      summary.textContent = `全ページの進み具合：${done}/${state.total_pages || state.pages.length}ページ`;
    };
    const updateDetail = () => {
      if (!selectedPage) return;
      const sourceKindLabel = { embedded_text: '既存の文字層', image: '画像から認識', scanned_image: '画像から認識', blank_page: '白紙' };
      pageTitle.textContent = `ページ ${Number(selectedPage.page) + 1}（${sourceKindLabel[selectedPage.source_kind] || 'OCR'}）`;
      source.textContent = `元の文字\n${(selectedPage.original_lines || []).map(line => line.text || '').join('\n') || '元の文字はありません'}`;
      recognized.textContent = `現在の認識結果\n${(selectedPage.lines || []).map(line => line.text || '').join('\n') || '認識結果はありません'}`;
      candidates.replaceChildren();
      const list = Array.isArray(selectedPage.candidates) ? selectedPage.candidates : [];
      if (!list.length) {
        candidates.textContent = '候補はありません。自動適用はしていません。';
      } else {
        list.forEach((candidate, index) => {
          const row = document.createElement('div'); row.className = 'gb-ocr-proofing-candidate';
          const label = document.createElement('span');
          label.textContent = `候補${index + 1}：${candidate.text || ''}（${candidate.status === 'pending' ? '確認待ち' : '採用可能'}）`;
          const evidence = document.createElement('small'); evidence.textContent = candidate.evidence ? ` 根拠：${candidate.evidence}` : '';
          const accept = document.createElement('button'); accept.className = 'gb-btn'; accept.textContent = 'この候補を採用';
          accept.disabled = candidate.status === 'pending' || typeof candidate.line !== 'number';
          accept.addEventListener('click', () => reportProofError(async () => {
            accept.disabled = true;
            try {
              const result = await pdfRequest('/ocr/correction', { path: target.item.path, state_path: proofStatePath, page: selectedPage.page,
                action: 'edit', revision: selectedPage.revision || '', patches: [{ line: candidate.line, text: String(candidate.text || '') }] });
              if (result?.page) { pageMap.set(result.page.page, result.page); selectedPage = result.page; state.pages = state.pages.map(page => page.page === selectedPage.page ? result.page : page); updateDetail(); }
            } finally { accept.disabled = false; }
          }));
          row.append(label, evidence, accept); candidates.append(row);
        });
      }
      undo.disabled = !selectedPage.edit_cursor;
      redo.disabled = !(selectedPage.edit_history && selectedPage.edit_cursor < selectedPage.edit_history.length);
    };
    pages().forEach(page => {
      const button = document.createElement('button'); button.className = 'gb-btn'; button.textContent = `p${Number(page.page) + 1}`;
      button.addEventListener('click', () => { selectedPage = pageMap.get(page.page) || page; updateDetail(); });
      list.append(button);
    });
    const changeHistory = async action => {
      if (!selectedPage) return;
      const result = await pdfRequest('/ocr/correction', { path: target.item.path, state_path: proofStatePath, page: selectedPage.page,
        action, revision: selectedPage.revision || '' });
      if (result?.page) { selectedPage = result.page; pageMap.set(result.page.page, result.page); state.pages = state.pages.map(page => page.page === selectedPage.page ? result.page : page); updateDetail(); }
    };
    previous.addEventListener('click', () => { const index = pages().findIndex(page => page.page === selectedPage?.page); if (index > 0) { selectedPage = pages()[index - 1]; updateDetail(); } });
    next.addEventListener('click', () => { const index = pages().findIndex(page => page.page === selectedPage?.page); if (index >= 0 && index + 1 < pages().length) { selectedPage = pages()[index + 1]; updateDetail(); } });
    const reportProofError = task => Promise.resolve().then(task).catch(error => {
      if (!proofClosed) return dialog(error?.message || '校正記録を保存できません');
    });
    undo.addEventListener('click', () => reportProofError(() => changeHistory('undo')));
    redo.addEventListener('click', () => reportProofError(() => changeHistory('redo')));
    exportButton.addEventListener('click', () => reportProofError(async () => {
      const destination = await dialog('校正結果を別PDFへ保存します。保存先を入力してください。', 'input',
        { title: 'OCR校正済みPDFの保存先', value: target.item.path.replace(/\.pdf$/i, '-OCR-proofed.pdf') });
      if (!destination) return;
      if (proofClosed) return;
      const result = await saveOutputWithHistory(target.item.path,
        history => history.write('/pdf-pages/ocr/export', { path: target.item.path, state_path: proofStatePath, destination },
          { silentError: true, requireRemoteCommit: true }));
      if (result?.path && !proofClosed) await dialog(`保存しました：${result.path}`);
    }));
    const modal = window.GBUI.createModal({ title: 'OCR全ページ校正', body: [summary, list, pageTitle, source, recognized, candidates],
      footer: [previous, next, undo, redo, exportButton, close], initialFocus: () => close, closeOnEsc: true, closeOnOverlay: false,
      onClose: () => { proofClosed = true; } });
    close.addEventListener('click', () => modal.close('close'));
    updateSummary(); updateDetail(); modal.open();
  }
  async function saveOutputWithHistory(sourcePath, save) {
    const history = window.MeldexViewerCreatedFiles.capture({ sourcePath, label: '検索可能なPDFを別名保存' });
    try {
      return await save(history);
    } finally { history.cancel(); }
  }
  async function exportPdf() {
    const target = currentTargets()[0];
    if (!target) return;
    const destination = await dialog('新しいPDFの保存先を入力してください。既存のファイルは上書きしません。', 'input',
      { title: '検索可能なPDFを別名保存', value: target.item.path.replace(/\.pdf$/i, '-OCR.pdf') });
    if (!destination) return;
    const result = await saveOutputWithHistory(target.item.path, history => history.writeJob({
      endpoint: '/api/viewer-ocr',
      body: { action: 'export', path: target.item.path, destination, engine },
      label: '検索可能なPDFを別名保存', kind: 'viewer-ocr', fastInitialPoll: true,
    }));
    if (!result) return;
    await dialog(`保存しました：${result.path}${result.omittedVisibleLines ? '\n元の可視文字と重なる認識結果は重複を避けて除外しました。' : ''}`);
  }
  async function install(missing = false) {
    const status = await request('');
    const modelEngine = engine === 'book' ? engine : 'manga';
    const bytes = status[modelEngine].bytes;
    const description = modelEngine === 'book'
      ? '書籍向け NDLOCR-Lite 2.0.0（CC BY 4.0／DINOv3追加条件、出典表示・利用条件の確認が必要）。モデルの文字一覧にない©・®・™は、端末に既にある書体と原画像の字形が十分に一致した場合だけ補助認識します。認識結果は原本と比較してください。'
      : '縦書き・フキダシ用 Comic Text Detector（GPL-3.0）／Manga OCR（Apache-2.0）';
    // The exact pinned byte count is shown before the first download request.
    const confirmed = await window.MeldexLocalModelUI.confirmInstall({ description: (missing ? 'このOCRモデルは未取得です。先にダウンロードしてください。\n' : '') + description, bytes, title: 'OCR' });
    if (!confirmed) return;
    await job({ action: 'install', engine: modelEngine }, 'OCRモデルの取得');
  }
  async function remove() {
    if (!await dialog('取得したOCRモデルを削除しますか？認識済みテキストは残ります。', 'confirm')) return;
    await job({ action: 'remove', engine: engine === 'book' ? engine : 'manga' }, 'OCRモデルの削除');
  }
  async function search() {
    const query = await dialog('検索する文字を入力してください', 'search');
    if (!query) return;
    const doc = scene()?.getPdfDocument();
    const path = currentTargets()[0]?.item.path;
    const operation = progress()?.begin({ label: 'テキストを検索', background: true });
    try {
      const matches = doc ? await text().search(doc, query) : [];
      if (capability && path) {
        const cached = await job({ action: 'read', path, scope: doc ? 'document' : 'page', engine }, '', { quiet: true });
        for (const page of cached?.pages || []) {
          if (page.preferred) {
            const index = matches.findIndex(match => match.page === page.page);
            if (index >= 0) matches.splice(index, 1);
          }
          const value = page.lines.map(line => line.text).join('');
          if (value.normalize('NFKC').toLocaleLowerCase().includes(query.normalize('NFKC').toLocaleLowerCase()) && !matches.some(match => match.page === page.page)) matches.push({ page: page.page, text: value });
        }
      }
      operation?.succeed();
      if (!matches.length) { await dialog('見つかりませんでした'); return; }
      matches.sort((a, b) => a.page - b.page);
      const current = (scene()?.getIndex() || 0) + 1;
      const match = matches.find(item => item.page > current) || matches[0];
      if (match.page !== current) await scene().goToIndex(match.page - 1);
      await Promise.all(currentTargets().map(target => target.media._viewerTextReady));
      await onSceneChanged();
      text().selectQuery(query);
    } catch (error) { operation?.fail(error); throw error; }
  }
  const safe = action => () => Promise.resolve().then(action).catch(error => dialog(error.message));
  function menuItems() {
    const items = [{ label: '文書内を検索…', icon: 'search', action: safe(search) },
      { label: '認識範囲を表示', icon: 'scan', action: () => text().toggleBoxes() }];
    const visualTarget = currentTargets()[0];
    if (capability && local() && visualTarget) {
      const selected = window.MeldexViewerHighlights?.getRegion?.() || selectedNativeRegion();
      items.push({ label: 'PDFの画像検索・説明…', icon: 'image', action: safe(() => window.MeldexPdfVisual.open({
        path: visualTarget.item.path, page: scene().isPdf() ? visualTarget.item.pageNum : 1, region: selected, isPdf: scene().isPdf(),
      })) });
    }
    if (!capability?.canRecognize || !local()) return items;
    const hasTarget = currentTargets().length > 0;
    const selectedRegion = window.MeldexViewerHighlights?.getRegion?.() || selectedNativeRegion();
    items.push({ label: 'OCR', icon: 'scanText', items: [
      ...(hasTarget ? [{ label: scene().isPdf() ? 'このページ' : 'この画像', action: safe(() => run('page')) }] : []),
      ...(hasTarget && scene().isPdf() ? [{ label: '文書全体', action: safe(() => run('document')) }] : []),
      ...(hasTarget && scene().isPdf() ? [{ label: 'ページを指定して認識／再開…', action: safe(runPages) }] : []),
      ...(hasTarget ? [{ label: '選択範囲を再認識', action: safe(() => runRegion(selectedRegion, 0)) },
        { label: '選択範囲を左に90度回して再認識', action: safe(() => runRegion(selectedRegion, 90)) },
        { label: '選択範囲を右に90度回して再認識', action: safe(() => runRegion(selectedRegion, 270)) }] : []),
      ...(hasTarget ? [{ label: '再認識', action: safe(() => run('page', true)) }] : []),
      ...(hasTarget && scene().isPdf() ? [{ label: '全体を再認識', action: safe(() => run('document', true)) }] : []),
      ...(hasTarget ? [{ label: '認識結果の比較・文字修正…', action: safe(editText) },
        { label: 'OCR修正を元に戻す', action: safe(() => correctHistory('undo')) },
        { label: 'OCR修正をやり直す', action: safe(() => correctHistory('redo')) }] : []),
      ...(hasTarget && scene().isPdf() && capability.canExport ? [{ label: '検索可能なPDFを別名保存…', action: safe(exportPdf) }] : []),
      ...(hasTarget && scene().isPdf() ? [{ label: 'OCR全ページ校正…', action: safe(proofingEditor) }] : []),
      { type: 'separator' },
      ...(capability.windows ? [{ label: `${engine === 'windows' ? '● ' : ''}横書き（Windows）`, action: () => { engine = 'windows'; onSceneChanged(); } }] : []),
      { label: `${engine === 'manga' ? '● ' : ''}縦書き・フキダシ`, action: () => { engine = 'manga'; onSceneChanged(); } },
      ...(capability.book ? [{ label: `${engine === 'book' ? '● ' : ''}書籍（NDLOCR-Lite v2）`, action: () => { engine = 'book'; onSceneChanged(); } },
        { label: `${device === 'cpu' ? '● ' : ''}書籍OCRをCPUで処理`, action: () => { device = 'cpu'; } },
        { label: `${device === 'gpu' ? '● ' : ''}書籍OCRをGPUで処理`, action: () => { device = 'gpu'; } }] : []),
      { type: 'separator' },
      ...(capability.canManageModels ? [{ label: 'OCRモデルを取得…', action: safe(install) }] : []),
      ...(capability.canManageModels && (capability[engine === 'book' ? engine : 'manga']?.installed || capability[engine === 'book' ? engine : 'manga']?.downloadedBytes) ? [{ label: 'OCRモデルを削除…', action: safe(remove) }] : []),
    ] });
    return items;
  }
  document.getElementById('btn-ocr')?.addEventListener('click', event => {
    const box = event.currentTarget.getBoundingClientRect();
    window.MeldexContextMenuUI?.openAt({ x: box.left, y: box.top, items: menuItems(), ariaLabel: 'OCR' });
  });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && !event.target.closest('input,textarea,[contenteditable="true"]')) {
      event.preventDefault(); safe(search)();
    }
  });
  window.MeldexViewerOcr = { menuItems, onSceneChanged, run, job, search };
  if (local()) {
    const initialButton = document.getElementById('btn-ocr');
    if (initialButton) { initialButton.hidden = false; initialButton.disabled = true; }
    request('').then(value => {
    capability = value;
    if (!value.windows) engine = 'manga';
    const button = document.getElementById('btn-ocr');
    if (button) { button.hidden = !value.canRecognize; button.disabled = false; }
    onSceneChanged();
    }).catch(() => { if (initialButton) initialButton.hidden = true; });
  }
})();
