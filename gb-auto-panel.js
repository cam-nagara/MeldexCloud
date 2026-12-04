/* オートの定期実行パネル。予定と履歴は既存の保存先を共有する。 */
(function () {
  'use strict';

  const labels = {
    'notion-sync': 'Notion同期',
    'x-bookmarks': 'Xブックマーク',
    'x-account-posts': 'Xアカウント保存',
    'external-import-set': '外部取り込み',
    'webclip-inbox': 'Web受信箱',
    'auto-workflow': '汎用オート',
  };
  let panel;
  let list;
  let request = 0;
  let saving = 0;
  let refreshButton;
  let workflowList;
  let actionList;
  let editor;
  let documentEditor;
  let recorderBridgeActive = false;

  async function launchStandaloneAutoApp() {
    try {
      const res = await apiPost('/auto-actions/open-standalone', {}, { silentError: true });
      return !!res?.launched;
    } catch (_) {
      return false;
    }
  }

  function renderAutoActionCard(action) {
    const card = element('section', '', 'gb-section gb-section--boxed');
    card.append(
      element('h3', action.name || action.id, 'gb-section-title'),
      element('p', (action.commands?.length || 0) + ' ステップ' + (action.trigger?.mode === 'schedule' ? ' / 定期実行オン' : ''), 'gb-section-desc')
    );
    const status = element('p', '', 'gb-section-desc');
    status.setAttribute('role', 'status');
    const trialBtn = button('試し実行', async () => {
      try {
        const res = await apiPost('/auto-actions/run', { action, dry_run: true, blocking: true }, { silentError: true });
        status.textContent = res?.ok ? ('試し実行完了: ' + (res.steps_executed || 0) + 'ステップ確認') : ('試し実行エラー: ' + (res?.error || ''));
      } catch (e) { status.textContent = '試し実行できませんでした。'; }
    });
    const runBtn = button('▶ 再生', async () => {
      runBtn.disabled = true;
      try {
        const res = await apiPost('/auto-actions/run', { action }, { silentError: true });
        status.textContent = res?.ok ? '再生を開始しました。' : ('再生エラー: ' + (res?.error || ''));
      } catch (e) { status.textContent = '再生できませんでした。'; }
      finally { runBtn.disabled = false; }
    });
    card.append(trialBtn, runBtn, status);
    return card;
  }

  function setupMeldexRecorderBridge() {
    if (recorderBridgeActive || window.MeldexImportScheduleSettings?.isCloudStaticScheduleSurface?.()) return;
    recorderBridgeActive = true;
    document.addEventListener('click', ev => {
      const target = ev.target?.closest?.('button, [role="button"], [role="menuitem"], [data-e2e-id]');
      if (!target || target.closest('#gb-auto-panel')) return;
      const e2eId = target.getAttribute('data-e2e-id');
      const aria = target.getAttribute('aria-label') || target.getAttribute('title') || (target.textContent || '').trim().slice(0, 32);
      const selector = e2eId ? `[data-e2e-id="${e2eId}"]` : (target.id ? `#${target.id}` : '');
      if (!selector) return;
      // サーバー側で recording=False の時は副作用ゼロで無視されるが、不要な通信を避けるため記録フラグ時のみ送信
      if (!window.__meldexAutoRecordingActive) return;
      void apiPost('/auto-actions/recorder/meldex-event', {
        kind: 'meldex_ui_action',
        selector,
        action: 'click',
        label: aria ? `${aria} をクリック` : selector,
      }, { silentError: true }).catch(() => {});
    }, true);

    let polling = false;
    setInterval(async () => {
      if (polling) return;
      if (document.hidden || typeof apiFetch !== 'function') return;
      if (document.documentElement.dataset.desktopLaunch !== '1' && !window.__meldexAutoBridgeEnabled) return;
      polling = true;
      try {
        const pb = await apiPost('/auto-actions/bridge/poll', {}, { silentError: true });
        window.__meldexAutoRecordingActive = !!pb?.recording;
        for (const uiAct of (pb?.pending_ui_actions || [])) {
          let applied = false;
          try {
            const el = uiAct.selector && Date.now() < uiAct.expires_ms ? document.querySelector(uiAct.selector) : null;
            if (el?.getClientRects().length && !el.matches(':disabled, [aria-disabled="true"]')) {
              if (uiAct.action === 'fill') {
                if ('value' in el && !el.readOnly) {
                  el.value = uiAct.value || '';
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  applied = true;
                }
              } else if (typeof el.click === 'function') {
                el.click();
                applied = true;
              }
            }
          } finally {
            await apiPost('/auto-actions/bridge/ack', { id: uiAct.id, applied }, { silentError: true });
          }
        }
      } catch (_) {
        window.__meldexAutoRecordingActive = false;
      } finally {
        polling = false;
      }
    }, 1500);
  }

  window.addEventListener('load', setupMeldexRecorderBridge, { once: true });

  function available() {
    return typeof window.GBFloatPanelBase?.create === 'function'
      && typeof window.MeldexScheduler?.createWidget === 'function'
      && !window.MeldexImportScheduleSettings?.isCloudStaticScheduleSurface();
  }

  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function button(label, action) {
    const el = element('button', label, 'gb-btn gb-btn-sm');
    el.type = 'button';
    el.onclick = action;
    return el;
  }

  function updateSummary(entry, target) {
    const last = entry.last_run;
    const details = [entry.enabled ? entry.period_summary : '定期実行オフ'];
    if (entry.next_run_display) details.push('次回 ' + entry.next_run_display);
    if (last?.status === 'done') details.push('前回成功');
    if (last?.status === 'error') details.push('前回失敗' + (last.error ? '（' + last.error + '）' : ''));
    if (entry.needs_reselect) details.push('取り込み元の再選択が必要');
    if (entry.auto_retry_blocked) details.push('自動再試行を停止中');
    target.textContent = details.filter(Boolean).join(' / ');
  }

  function renderActiveBookJobs(jobs) {
    const items = (Array.isArray(jobs) ? jobs : []).filter(job => job?.kind === 'book-pdf-auto').slice(0, 5);
    if (!items.length) return null;
    const host = element('section', '', 'gb-section gb-section--boxed');
    host.append(element('h3', '実行中の書籍OCR', 'gb-section-title'));
    items.forEach(job => {
      const progress = job.progress && typeof job.progress === 'object' ? job.progress : {};
      const phase = job.status === 'done' ? '完了' : (job.status === 'error' || job.status === 'cancelled' ? '失敗' : (progress.phase || (job.status === 'queued' ? '待機中' : '準備中')));
      const processed = Number.isFinite(Number(progress.processed)) ? Number(progress.processed) : 0;
      const total = progress.total == null ? '?' : progress.total;
      const current = progress.current ? '（' + progress.current + '）' : '';
      const row = element('p', phase + '：' + processed + '/' + total + 'ページ' + current, 'gb-auto-proof-progress');
      row.dataset.e2eId = 'auto-book-job-progress';
      host.append(row);
    });
    return host;
  }

  // 汎用ワークフローの設定が付いた予定は、カテゴリ名だけでなく
  // 「入力 → 起動条件 → 処理 → 保存先」を同じ順序で表示する。
  // 旧形式の定期実行には既存の取り込み経路を示し、設定を二重に作らない。
  function workflowSummary(entry) {
    const workflow = entry.target_ref?.workflow;
    const steps = workflow && typeof workflow === 'object'
      ? [workflow.input, workflow.trigger, workflow.processing, workflow.destination]
      : [];
    const configured = steps.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
    if (configured.length) return configured.join(' → ');
    const legacy = {
      'notion-sync': 'Notion → 差分取得 → 同期',
      'x-bookmarks': 'X → 差分取得 → 保存',
      'x-account-posts': 'Xアカウント → 差分取得 → 保存',
      'external-import-set': '外部取り込み → 取り込み → 保存',
      'webclip-inbox': 'Web受信箱 → 差分取得 → 保存',
    };
    return legacy[entry.category] || '登録済みの取り込み経路';
  }

  function renderSchedule(entry) {
    const name = entry.label || labels[entry.category];
    const endpoint = '/import-schedules/' + encodeURIComponent(entry.id);
    const isX = entry.category === 'x-bookmarks' || entry.category === 'x-account-posts';
    const card = element('section', '', 'gb-section gb-section--boxed');
    const summary = element('p', '', 'gb-section-desc');
    const status = element('p', '', 'gb-section-desc');
    status.setAttribute('role', 'status');
    card.append(element('h3', name, 'gb-section-title'), element('p', labels[entry.category], 'gb-section-desc'),
      element('p', workflowSummary(entry), 'gb-auto-workflow-summary'), summary);
    updateSummary(entry, summary);
    const proof = entry.last_run?.summary?.proof_progress;
    if (proof && typeof proof === 'object') {
      const pending = Array.isArray(proof.pending_pages) ? proof.pending_pages : [];
      const progress = element('p', '書籍OCR: ' + (proof.completed_pages ?? 0) + '/' + (proof.total_pages ?? '?') + 'ページ完了' +
        (pending.length ? ' / 確認待ち: p' + pending.join(', p') : ''), 'gb-auto-proof-progress');
      progress.dataset.e2eId = 'auto-book-proof-progress';
      card.append(progress);
    }
    for (const book of (entry.last_run?.summary?.book_results || []).slice(0, 20)) {
      const pending = (book.pending_pages || []).map(page => 'p' + page).join('、');
      const defects = (book.scan_failures || []).map(item => 'p' + item.page +
        (item.printed_page ? '（ノンブル ' + item.printed_page + '）' : '') +
        (item.rescan ? ' 差し替え' : ' 非表示')).join('、');
      const outcome = book.error || (book.output ? '整理済み・本棚に登録' : '取り込み待ち');
      card.append(element('p', book.source + ' — ' + [outcome, pending, defects].filter(Boolean).join(' / '), 'gb-section-desc'));
    }

    const scheduleHost = element('div');
    card.append(scheduleHost);
    window.MeldexScheduler.createWidget(scheduleHost, entry.period, async period => {
      if (isX && !entry.enabled && period.type !== 'off') {
        throw new Error('Xの定期実行を開始する前に、接続と費用をXの設定で確認してください。');
      }
      saving++;
      refreshButton.disabled = true;
      try {
        const result = await apiPost(endpoint, { period }, { method: 'PATCH', silentError: true });
        Object.assign(entry, result.schedule);
        updateSummary(entry, summary);
      } finally {
        saving--;
        if (refreshButton) {
          refreshButton.disabled = saving > 0;
          if (!saving && list && !list.hasChildNodes()) void refresh();
        }
      }
    });

    if (isX) {
      const openXSettings = button('Xの設定を開く', () => {
        showSettingsModal({ panel: labels[entry.category] });
      });
      card.append(openXSettings);
    } else {
      const preview = element('details');
      const label = entry.last_run?.status === 'error' ? '再試行の確認' : '手動実行の確認';
      preview.append(
        element('summary', label),
        element('p', '実行対象は「' + name + '」です。登録済みの取り込み条件と保存先を使用します。', 'gb-section-desc'),
      );
      const run = button(entry.last_run?.status === 'error' ? '再試行' : '実行する', async () => {
        run.disabled = true;
        saving++;
        refreshButton.disabled = true;
        try {
          await apiPost(endpoint + '/run', {}, { silentError: true });
          preview.open = false;
          status.textContent = '実行を受け付けました。進み具合は処理パネルに表示されます。';
          void window.MeldexImportProgress?.poll?.();
        } catch (error) {
          status.textContent = '実行できませんでした。' + (error?.userMessage || error?.message || '');
        } finally {
          saving--;
          run.disabled = false;
          if (refreshButton) {
            refreshButton.disabled = saving > 0;
            if (!saving && list && !list.hasChildNodes()) void refresh();
          }
        }
      });
      preview.append(run);
      card.append(preview);
    }
    card.append(status);
    return card;
  }

  function renderWorkflow(entry) {
    const card = element('section', '', 'gb-section gb-section--boxed');
    card.append(element('h3', entry.name || entry.id, 'gb-section-title'),
      element('p', (entry.input?.kind || 'email') + ' → ' + (entry.destination?.path || '保存先未設定'), 'gb-section-desc'));
    const status = element('p', '', 'gb-section-desc'); status.setAttribute('role', 'status');
    const trial = button('試し実行', async () => {
      try {
        const result = await apiPost('/auto-workflows/preview', { workflow: entry }, { silentError: true });
        status.textContent = result?.ok ? '試し実行の確認が完了しました。対象件数: ' + (result.matched || 0) + '件、予定書込み: ' + (result.planned_writes || 0) + '件' : '試し実行できませんでした。';
      } catch (error) { status.textContent = '試し実行できませんでした。' + (error?.userMessage || error?.message || ''); }
    });
    const run = button('実行', async () => {
      run.disabled = true;
      try {
        const confirmed = await window.GBMeldexLlmOperations?.handleClientToolRequest?.({
          name: 'auto_workflow_confirm', args: { workflow: entry },
        });
        if (confirmed?.approved !== true) {
          status.textContent = '実行を取り消しました。';
          return;
        }
        const approved = await apiPost('/auto-workflows/approve', { workflow: entry }, { silentError: true });
        if (!approved?.ok) throw new Error(approved?.error || '本人確認が必要です');
        // メール本文は画面へ返さず、承認済みの本体側で取得して保存まで一続きにする。
        const result = await apiPost('/auto-workflows/' + encodeURIComponent(entry.id) + '/run', { approved: true }, { silentError: true });
        status.textContent = result?.ok ? '実行して保存しました。登録: ' + (result.created || 0) + '件、更新: ' + (result.updated || 0) + '件' : '実行できませんでした。' + (result?.error || result?.code || '');
      } catch (error) { status.textContent = '実行できませんでした。' + (error?.userMessage || error?.message || ''); }
      finally { run.disabled = false; }
    });
    const enable = button('定期実行を有効化', async () => {
      enable.disabled = true;
      try {
        const confirmed = await window.GBMeldexLlmOperations?.handleClientToolRequest?.({
          name: 'auto_workflow_confirm', args: { workflow: entry },
        });
        if (confirmed?.approved !== true) {
          status.textContent = '定期実行の有効化を取り消しました。';
          return;
        }
        const approved = await apiPost('/auto-workflows/approve', { workflow: entry }, { silentError: true });
        if (!approved?.ok) throw new Error(approved?.error || '本人確認が必要です');
        const result = await apiPost('/auto-workflows/' + encodeURIComponent(entry.id) + '/schedule', { period: { type: 'interval', interval_minutes: 60 } }, { method: 'PATCH', silentError: true });
        status.textContent = result?.ok ? '定期実行を有効化しました（60分おき）。' : '定期実行を有効化できませんでした。';
      } catch (error) { status.textContent = '定期実行を有効化できませんでした。' + (error?.userMessage || error?.message || ''); }
      finally { enable.disabled = false; }
    });
    card.append(button('編集', () => openEditor(entry)), trial, run, enable, status);
    return card;
  }

  function openEditor(entry = {}) {
    if (!editor) return;
    editor.hidden = false;
    editor.dataset.id = entry.id || '';
    editor.querySelector('[data-auto-field="name"]').value = entry.name || '';
    editor.querySelector('[data-auto-field="input-kind"]').value = entry.input?.kind || 'email';
    editor.querySelector('[data-auto-field="labels"]').value = (entry.input?.labels || []).join(', ');
    editor.querySelector('[data-auto-field="destination"]').value = entry.destination?.path || '';
    editor.querySelector('[data-auto-field="match-key"]').value = entry.input?.match_key || 'external_id';
    editor.querySelector('[data-auto-field="fields"]').value = (entry.operations || []).find(operation => operation.kind === 'extract')?.fields?.map(field => field.name + '=' + field.pattern).join('\n') || '';
    editor.querySelector('[data-auto-field="columns"]').value = (entry.operations || []).filter(operation => operation.kind !== 'extract').map(operation => operation.kind).join(', ');
    editor.querySelector('[data-auto-field="confirmation"]').checked = entry.requires_confirmation !== false;
    editor.querySelector('[data-auto-field="status"]').textContent = '';
  }

  async function saveWorkflow() {
    if (!editor) return;
    const name = editor.querySelector('[data-auto-field="name"]').value.trim();
    const inputKind = editor.querySelector('[data-auto-field="input-kind"]').value || 'email';
    const labels = editor.querySelector('[data-auto-field="labels"]').value.split(',').map(value => value.trim()).filter(Boolean);
    const destination = editor.querySelector('[data-auto-field="destination"]').value.trim();
    const fields = editor.querySelector('[data-auto-field="fields"]').value.split('\n').map(value => value.trim()).filter(Boolean).map(line => {
      const index = line.indexOf('='); return index > 0 ? { name: line.slice(0, index).trim(), pattern: line.slice(index + 1).trim() } : null;
    }).filter(Boolean);
    const processKinds = editor.querySelector('[data-auto-field="columns"]').value.split(',').map(value => value.trim()).filter(Boolean);
    const operations = [{ kind: 'extract', fields }, ...processKinds.map(kind => ({ kind }))];
    const workflow = { name, input: { kind: inputKind, labels, match_key: editor.querySelector('[data-auto-field="match-key"]').value.trim() || 'external_id' }, destination: { kind: 'sheet', path: destination }, operations,
      requires_confirmation: editor.querySelector('[data-auto-field="confirmation"]').checked };
    const status = editor.querySelector('[data-auto-field="status"]');
    try {
      const checked = await apiPost('/auto-workflows/validate', workflow, { silentError: true });
      if (!checked?.ok) throw new Error((checked?.errors || []).join('、') || '設定を確認してください');
      await apiPost('/auto-workflows', { id: editor.dataset.id || undefined, workflow }, { silentError: true });
      status.textContent = '保存しました。';
      editor.hidden = true;
      await refresh();
    } catch (error) {
      status.textContent = '保存できませんでした。' + (error?.userMessage || error?.message || '');
    }
  }

  function documentPayload() {
    const value = name => documentEditor.querySelector('[data-doc-field="' + name + '"]').value.trim();
    const fields = value('fields').split('\n').map(line => {
      const index = line.indexOf('='); return index > 0 ? { name: line.slice(0, index).trim(), pattern: line.slice(index + 1).trim(), required: true } : null;
    }).filter(Boolean);
    const kind = value('kind') || 'document';
    if (kind === 'book-library') {
      return { source: value('source'), workflow: {
        name: value('name'), kind, destination_root: value('destination'),
        book_rescan_folder: value('book-rescan-folder'),
        book_cli_review: documentEditor.querySelector('[data-doc-field="book-cli-review"]').checked,
        ocr_engine: value('ocr-engine'), ocr_device: value('ocr-device'),
      } };
    }
    if (kind === 'meldex-commands') {
      let steps;
      try { steps = JSON.parse(value('command-steps')); } catch (_) { steps = null; }
      return { source: value('source'), workflow: { name: value('name'), kind, command_steps: steps } };
    }
    const bookOperations = (() => { try { return JSON.parse(documentEditor.dataset.bookOperations || '[]'); } catch (_) { return []; } })();
    return { source: value('source'), workflow: { name: value('name'), kind, destination_root: value('destination'), file_destination: value('file-destination'), output_folder: value('output-folder'), output_path: value('output-path'), rename_only: !!documentEditor.querySelector('[data-doc-field="rename-only"]')?.checked, rename_name: value('rename-name'), ocr_engine: value('ocr-engine'), ocr_device: value('ocr-device'), rules: [{ name: value('classification'), pattern: value('classification-pattern'), destination: value('destination'), fields }], book_operations: Array.isArray(bookOperations) ? bookOperations : [], book_plan_approved: !!documentEditor.querySelector('[data-doc-field="book-approved"]')?.checked, rescan_candidates: value('rescan-candidates').split('\n').filter(Boolean).map(path => ({ path })), rescan_page: Number(value('rescan-page') || 0) } };
  }

  function refreshDocumentKindFields() {
    if (!documentEditor) return;
    const kind = documentEditor.querySelector('[data-doc-field="kind"]')?.value || 'document';
    documentEditor.querySelectorAll('[data-doc-kind]').forEach(node => {
      node.hidden = !node.dataset.docKind.split(' ').includes(kind);
    });
    documentEditor.querySelector('[data-doc-action="document-run"]').hidden = ['book-library', 'meldex-commands'].includes(kind);
  }

  function changeDocumentKind() {
    const kind = documentEditor.querySelector('[data-doc-field="kind"]').value;
    if (kind === 'book-library' && !documentEditor.dataset.id) {
      const field = name => documentEditor.querySelector('[data-doc-field="' + name + '"]');
      if (field('name').value === '文書オート') field('name').value = '書籍整理';
      if (!field('source').value) field('source').value = '\\\\NAS-Book\\Scan\\書籍';
      if (!field('destination').value) field('destination').value = '本棚';
    }
    refreshDocumentKindFields();
  }

  function addBookOperation() {
    if (!documentEditor) return;
    const kind = documentEditor.querySelector('[data-doc-field="book-op-kind"]')?.value || 'duplicate';
    const page = Math.max(0, Number(documentEditor.querySelector('[data-doc-field="book-op-page"]')?.value || 0));
    const operations = (() => { try { return JSON.parse(documentEditor.dataset.bookOperations || '[]'); } catch (_) { return []; } })();
    if (kind === 'duplicate') operations.push({ op: 'duplicate', pages: [page] });
    if (kind === 'rotate') operations.push({ op: 'rotate', pages: [page], degrees: 90 });
    if (kind === 'hide') operations.push({ op: 'hide', pages: [page] });
    if (kind === 'crop') operations.push({ op: 'crop', pages: [page], box: [0, 0, 1, 1] });
    documentEditor.dataset.bookOperations = JSON.stringify(operations);
    const list = documentEditor.querySelector('[data-doc-field="book-operation-list"]');
    if (list) list.textContent = operations.map((item, index) => (index + 1) + ': ' + item.op + ' p' + ((item.pages?.[0] ?? 0) + 1)).join('、');
  }

  async function previewDocument() {
    const status = documentEditor.querySelector('[data-doc-field="status"]');
    try {
      const result = await apiPost('/document-workflows/plan', documentPayload(), { silentError: true });
      if (result?.ok && result.book_library_preview) {
        const plan = result.book_library_preview;
        status.textContent = '既存PDF ' + plan.existing_pdf_count + '冊。分類先: ' + plan.categories.join('、') +
          '。定期実行を初めて有効にした後に増えたPDFを処理します。';
        return;
      }
      if (result?.ok && result.command_plan) {
        status.textContent = '実行順: ' + result.command_plan.join(' → ');
        return;
      }
      status.textContent = result?.ok ? (result.rename_preview ? ('改名先: ' + result.rename_preview.target + (result.rename_preview.collision ? '（同名衝突）' : '（確認待ち）')) : (result.book_preview ? '書籍整理案を確認待ちで作成しました。未確定の変更はありません。' : '試し実行を確認しました。分類: ' + (result.classification?.classification || '確認待ち'))) : '試し実行できませんでした。' + (result?.error || result?.code || '');
    } catch (error) { status.textContent = '試し実行できませんでした。' + (error?.userMessage || error?.message || ''); }
  }

  async function saveDocument() {
    if (!documentEditor) return;
    const status = documentEditor.querySelector('[data-doc-field="status"]');
    const payload = documentPayload();
    try {
      if (payload.workflow.kind === 'book-pdf' && payload.workflow.book_operations.length && !payload.workflow.book_plan_approved) { status.textContent = '書籍整理案を確認してから実行してください。'; return; }
      const result = await apiPost('/document-workflows', { ...payload, id: documentEditor.dataset.id || undefined }, { silentError: true });
      if (!result?.ok) throw new Error(result?.error || result?.code || '保存できません');
      documentEditor.dataset.id = result.document_workflow?.id || documentEditor.dataset.id || '';
      status.textContent = '文書オート設定を保存しました。';
      return documentEditor.dataset.id;
    } catch (error) { status.textContent = '文書オート設定を保存できませんでした。' + (error?.userMessage || error?.message || ''); }
  }

  async function enableDocumentSchedule() {
    if (!documentEditor) return;
    const status = documentEditor.querySelector('[data-doc-field="status"]');
    const id = documentEditor.dataset.id || '';
    if (!id) { status.textContent = '先に文書オート設定を保存してください。'; return; }
    const schedulePayload = documentPayload();
    const isDesktopAutomation = ['book-library', 'meldex-commands'].includes(schedulePayload.workflow.kind);
    if (schedulePayload.workflow.kind === 'book-pdf' && schedulePayload.workflow.book_operations.length && !schedulePayload.workflow.book_plan_approved) {
      status.textContent = '書籍整理案を確認してから定期実行を有効化してください。'; return;
    }
    try {
      if (isDesktopAutomation) {
        const savedId = await saveDocument();
        if (!savedId) return;
      }
      const name = documentEditor.querySelector('[data-doc-field="name"]').value.trim();
      const confirmed = await window.GBMeldexLlmOperations?.handleClientToolRequest?.({ name: 'auto_workflow_confirm', args: { workflow: { id, name } } });
      if (confirmed?.approved !== true) { status.textContent = '定期実行の有効化を取り消しました。'; return; }
      const approved = await apiPost('/document-workflows/' + encodeURIComponent(id) + '/schedule-confirm', { purpose: 'schedule' }, { silentError: true });
      if (!approved?.ok) throw new Error(approved?.error || '本人確認が必要です');
      const result = await apiPost('/document-workflows/' + encodeURIComponent(id) + '/schedule', { period: { type: 'interval', interval_minutes: 60 } }, { method: 'PATCH', silentError: true });
      if (!result?.ok) throw new Error(result?.error || '定期実行を有効化できません');
      status.textContent = '文書オートの定期実行を有効化しました（60分おき）。';
      if (isDesktopAutomation) await refresh();
    } catch (error) { status.textContent = '定期実行を有効化できませんでした。' + (error?.userMessage || error?.message || ''); }
  }

  async function runDocument() {
    const status = documentEditor.querySelector('[data-doc-field="status"]');
    const payload = documentPayload();
    try {
      const preview = await apiPost('/document-workflows/plan', payload, { silentError: true });
      if (!preview?.ok) throw new Error(preview?.error || preview?.code || '分類できません');
      const confirmed = await window.GBMeldexLlmOperations?.handleClientToolRequest?.({ name: 'document_workflow_confirm', args: payload });
      if (confirmed?.approved !== true) { status.textContent = '文書処理を取り消しました。'; return; }
      if (payload.workflow.kind === 'book-pdf') { payload.workflow.book_plan_approved = true; documentEditor.querySelector('[data-doc-field="book-approved"]').checked = true; }
      await saveDocument();
      const approved = await apiPost('/document-workflows/approve', payload, { silentError: true });
      if (!approved?.ok) throw new Error(approved?.error || '本人確認が必要です');
      let result = await apiPost('/document-workflows/run', { ...payload, approved: true }, { silentError: true });
      if (result?.job_id) {
        let terminal = false;
        let missingStatusCount = 0;
        for (let attempt = 0; attempt < 360; attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, 500));
          const job = await apiFetch('/jobs/' + encodeURIComponent(result.job_id), { silentError: true });
          if (!job || !job.status) {
            missingStatusCount += 1;
            status.textContent = '処理状況を取得できません。完了確認ができるまで成功扱いにしません。';
            if (missingStatusCount >= 3) {
              result = { ok: false, code: 'job_status_unavailable', error: '処理状況を取得できないため、完了を確認できませんでした。' };
              terminal = true;
              break;
            }
            continue;
          }
          missingStatusCount = 0;
          const progress = job.progress && typeof job.progress === 'object' ? job.progress : {};
          const phase = progress.phase || (job.status === 'queued' ? '待機中' : '準備中');
          const processed = Number.isFinite(Number(progress.processed)) ? Number(progress.processed) : 0;
          const total = progress.total == null ? '?' : progress.total;
          status.textContent = phase + '：' + processed + '/' + total + 'ページ' + (progress.current ? '（' + progress.current + '）' : '');
          if (job.status === 'done') {
            result = job.result || { ok: false, error: 'ジョブ結果がありません' };
            terminal = true;
            break;
          }
          if (['error', 'cancelled'].includes(job.status)) {
            result = { ok: false, error: job.error || job.message || '書籍処理に失敗しました' };
            terminal = true;
            break;
          }
        }
        if (!terminal) result = { ok: false, code: 'job_timeout', error: '処理状況を確認できないまま制限時間を超えました。ジョブは継続中の可能性があります。更新で再確認してください。' };
      }
      if (result?.ok) {
        status.textContent = payload.workflow.kind === 'book-pdf'
          ? '別PDFに保存しました。原本は保持されています。'
          : '保存・原本移動・参照更新が完了しました。';
      } else status.textContent = '保存できませんでした。' + (result?.error || result?.code || '');
    } catch (error) { status.textContent = '文書処理に失敗しました。' + (error?.userMessage || error?.message || ''); }
  }

  function openDocumentEditor(preset = '', saved = null) {
    if (!documentEditor) return;
    documentEditor.hidden = false;
    const set = (field, value) => { documentEditor.querySelector('[data-doc-field="' + field + '"]').value = value; };
    const kind = saved?.workflow?.kind || preset;
    documentEditor.dataset.id = saved?.id || '';
    if (kind) {
      const workflow = saved?.workflow || {};
      set('kind', kind);
      set('name', workflow.name || ({'book-library': '書籍整理', 'meldex-commands': 'Meldexコマンド'}[kind] || '文書オート'));
      set('source', saved?.source || (kind === 'book-library' ? '\\\\NAS-Book\\Scan\\書籍' : ''));
      set('destination', workflow.destination_root || (kind === 'book-library' ? '本棚' : ''));
      set('book-rescan-folder', workflow.book_rescan_folder || '');
      set('ocr-engine', workflow.ocr_engine || '');
      set('ocr-device', workflow.ocr_device || 'cpu');
      set('command-steps', JSON.stringify(workflow.command_steps || [], null, 2));
      documentEditor.querySelector('[data-doc-field="book-cli-review"]').checked = workflow.book_cli_review === true;
      refreshDocumentKindFields();
    }
    documentEditor.querySelector('[data-doc-field="status"]').textContent = '';
  }

  async function loadCommandCatalog() {
    const select = documentEditor.querySelector('[data-doc-field="command-catalog"]');
    const hint = documentEditor.querySelector('[data-doc-field="command-hint"]');
    try {
      const data = await apiFetch('/document-workflows/command-catalog', { silentError: true });
      select.replaceChildren(...data.commands.map(command => {
        const option = element('option', command.name);
        option.value = command.name;
        option.dataset.details = command.description + ' 必須の引数: ' + (command.inputSchema.required || []).join('、');
        return option;
      }));
      hint.textContent = select.selectedOptions[0]?.dataset.details || '';
    } catch (error) {
      hint.textContent = 'コマンド一覧を取得できませんでした。';
    }
  }

  function addScheduledCommand() {
    const field = documentEditor.querySelector('[data-doc-field="command-steps"]');
    const command = documentEditor.querySelector('[data-doc-field="command-catalog"]').value;
    if (!command) return;
    try {
      const steps = JSON.parse(field.value || '[]');
      steps.push({ command, arguments: {} });
      field.value = JSON.stringify(steps, null, 2);
    } catch (_) {
      documentEditor.querySelector('[data-doc-field="command-hint"]').textContent = '実行順のJSONを確認してください。';
    }
  }

  async function refresh() {
    if (saving || !list) return;
    const target = list;
    const stamp = ++request;
    refreshButton.disabled = true;
    target.textContent = '読み込み中…';
    try {
      const data = await apiFetch('/import-schedules', { silentError: true });
      if (stamp !== request || target !== list) return;
      const entries = Array.isArray(data?.schedules)
        ? data.schedules.filter(entry => Object.hasOwn(labels, entry.category)) : [];
      target.replaceChildren(...(entries.length ? entries.map(renderSchedule)
        : [element('p', '取り込み設定に登録された定期実行はありません。', 'gb-section-desc')]));
      try {
        const jobs = await apiFetch('/jobs?category=document-save', { silentError: true });
        const active = renderActiveBookJobs(jobs?.jobs);
        if (active) target.prepend(active);
      } catch (_) {
        // 進行状況の取得失敗は実行結果を成功扱いにせず、既存の一覧表示は保つ。
      }
      if (workflowList) {
        try {
          const workflows = await apiFetch('/auto-workflows', { silentError: true });
          const items = Array.isArray(workflows?.workflows) ? workflows.workflows : [];
          workflowList.replaceChildren(...(items.length ? items.map(renderWorkflow)
            : [element('p', '新しいオートはまだありません。', 'gb-section-desc')]));
          const documents = await apiFetch('/document-workflows', { silentError: true });
          if (stamp !== request || target !== list) return;
          for (const saved of documents?.document_workflows || []) {
            if (['book-library', 'meldex-commands'].includes(saved.workflow?.kind)) {
              workflowList.append(button(saved.workflow.name, () => openDocumentEditor('', saved)));
            }
          }
          if (actionList) {
            try {
              const autoWs = await apiFetch('/auto-actions/workspace', { silentError: true });
              const actItems = Array.isArray(autoWs?.actions) ? autoWs.actions.filter(a => !a.linked_legacy) : [];
              actionList.replaceChildren(...(actItems.length ? actItems.map(renderAutoActionCard)
                : [element('p', '単独アプリ「Meldex Auto」で操作の記録・編集を行えます。', 'gb-section-desc')]));
            } catch (_) {}
          }
        } catch (_) {
          workflowList.textContent = 'オート設定を読み込めませんでした。';
        }
      }
    } catch (error) {
      if (stamp !== request || target !== list) return;
      target.textContent = '定期実行を読み込めませんでした。' + (error?.userMessage || error?.message || '');
    } finally {
      if (stamp === request && refreshButton) refreshButton.disabled = saving > 0;
    }
  }

  function open() {
    if (!available()) return false;
    setupMeldexRecorderBridge();
    panel ??= window.GBFloatPanelBase.create({
      id: 'gb-auto-panel',
      className: 'gb-auto-panel',
      ariaLabel: 'オート',
      defaultWidth: 520,
      defaultHeight: 550,
      mobileSheet: true,
      resizable: false,
      buildHeader(header, controller) {
        const title = element('strong', 'オート');
        refreshButton = button('更新', refresh);
        const launchStatus = element('span');
        launchStatus.setAttribute('role', 'status');
        const openAppBtn = button('オートアプリを起動', async () => {
          launchStatus.textContent = await launchStandaloneAutoApp() ? '' : 'オートアプリを起動できませんでした。';
        });
        openAppBtn.dataset.e2eId = 'auto-open-standalone-app';
        header.append(title, openAppBtn, refreshButton, button('新規オート', () => openEditor()),
          button('新規文書オート', () => openDocumentEditor('document')), button('閉じる', () => controller.close()), launchStatus);
      },
      buildBody(body) {
        list = element('div');
        list.dataset.e2eId = 'auto-schedule-list';
        actionList = element('div');
        actionList.dataset.e2eId = 'auto-action-list';
        workflowList = element('div');
        workflowList.dataset.e2eId = 'auto-workflow-list';
        editor = element('section', '', 'gb-section gb-section--boxed');
        editor.hidden = true;
        editor.innerHTML = '<h3 class="gb-section-title">オート設定</h3>' +
          '<label>名前<input class="gb-input" data-auto-field="name"></label>' +
          '<label>入力の種類<select class="gb-input" data-auto-field="input-kind"><option value="email">メール</option><option value="meal_history">確認済みの食事履歴</option></select></label>' +
          '<label>メールラベル<input class="gb-input" data-auto-field="labels" placeholder="注文, 医療"></label>' +
          '<label>保存先シート<input class="gb-input" data-auto-field="destination"></label>' +
          '<label>照合キー<input class="gb-input" data-auto-field="match-key" value="external_id"></label>' +
          '<label>抽出項目（1行1項目: 項目名=正規表現）<textarea class="gb-input" data-auto-field="fields" rows="3"></textarea></label>' +
          '<label>処理順（カンマ区切り: filter, upsert_sheet, notify, meal_recommend）<input class="gb-input" data-auto-field="columns"></label>' +
          '<label><input type="checkbox" data-auto-field="confirmation" checked> 実行前に確認する</label>' +
          '<p class="gb-section-desc" data-auto-field="status" role="status"></p>';
        editor.append(button('保存', saveWorkflow), button('キャンセル', () => { editor.hidden = true; }));
        documentEditor = element('section', '', 'gb-section gb-section--boxed');
        documentEditor.hidden = true;
        documentEditor.innerHTML = '<h3 class="gb-section-title">文書オート</h3>' +
          '<label>名前<input class="gb-input" data-doc-field="name" value="文書オート"></label>' +
          '<label>処理の種類<select class="gb-input" data-doc-field="kind"><option value="document">文書の分類・保存</option><option value="book-pdf">書籍PDFの整理</option><option value="book-library">新着書籍を整理・本棚へ登録</option><option value="meldex-commands">Meldexコマンドを実行</option></select></label>' +
          '<label>入力PDFまたは入力フォルダ<input class="gb-input" data-doc-field="source" placeholder="source:受信/請求書.pdf または source:受信"></label>' +
          '<label data-doc-kind="document">分類名<input class="gb-input" data-doc-field="classification" value="経理"></label>' +
          '<label data-doc-kind="document">分類条件（正規表現）<input class="gb-input" data-doc-field="classification-pattern" value="請求|領収"></label>' +
          '<label data-doc-kind="document book-library">保存先シート<input class="gb-input" data-doc-field="destination" placeholder="本棚"></label>' +
          '<label data-doc-kind="document">原本移動先フォルダ<input class="gb-input" data-doc-field="file-destination" placeholder="個人/経理原本"></label>' +
          '<label data-doc-kind="document"><input type="checkbox" data-doc-field="rename-only"> 改名だけ（保存先や原本移動は行わない）</label>' +
          '<label data-doc-kind="document" data-doc-rename-only>改名後の書名<input class="gb-input" data-doc-field="rename-name" placeholder="書名（.pdfは省略可）"></label>' +
          '<label data-doc-kind="book-pdf">書籍PDFの出力先フォルダ<input class="gb-input" data-doc-field="output-folder" placeholder="個人/整理済み"></label>' +
          '<label data-doc-kind="book-pdf">書籍PDFの出力先（1冊指定時のみ）<input class="gb-input" data-doc-field="output-path" placeholder="個人/整理済み/書名.pdf"></label>' +
          '<label data-doc-kind="book-pdf book-library">書籍OCR方式<select class="gb-input" data-doc-field="ocr-engine"><option value="">既定（ローカル）</option><option value="windows">Windows OCR</option><option value="book">書籍OCR（未取得時は確認待ち）</option></select></label>' +
          '<label data-doc-kind="book-pdf book-library">処理装置<select class="gb-input" data-doc-field="ocr-device"><option value="cpu">CPU</option><option value="gpu">GPU</option></select></label>' +
          '<label data-doc-kind="book-library">再スキャンPDFのフォルダ<input class="gb-input" data-doc-field="book-rescan-folder" placeholder="空欄の場合は入力フォルダ内の「再スキャン」"></label>' +
          '<label data-doc-kind="book-library"><input type="checkbox" data-doc-field="book-cli-review"> 要確認のOCR断片とページ画像を回答専用Codex CLIへ送る（1回の定期実行で最大4回）</label>' +
          '<div data-doc-kind="meldex-commands"><label>コマンド<select class="gb-input" data-doc-field="command-catalog"></select></label><button type="button" data-doc-action="command-list">一覧を取得</button><button type="button" data-doc-action="command-add">実行順に追加</button><p data-doc-field="command-hint" role="status"></p><label>実行順と引数（JSON）<textarea class="gb-input" data-doc-field="command-steps" rows="5">[]</textarea></label></div>' +
          '<label data-doc-kind="book-pdf">書籍操作<select class="gb-input" data-doc-field="book-op-kind"><option value="duplicate">ページを複製</option><option value="crop">トリミング案</option><option value="rotate">90度回転案</option><option value="hide">ページを非表示</option></select> ページ<input class="gb-input" data-doc-field="book-op-page" value="0" inputmode="numeric"><button type="button" data-doc-action="book-op-add">操作を追加</button><span data-doc-field="book-operation-list"></span></label>' +
          '<label data-doc-kind="book-pdf">再スキャン候補PDF（1行1パス、確認待ち）<textarea class="gb-input" data-doc-field="rescan-candidates" rows="2"></textarea></label>' +
          '<label data-doc-kind="book-pdf">再スキャン対象ページ<input class="gb-input" data-doc-field="rescan-page" value="0" inputmode="numeric"></label>' +
          '<label data-doc-kind="book-pdf"><input type="checkbox" data-doc-field="book-approved"> 書籍整理案を確認済み（別ファイルへ反映）</label>' +
          '<label data-doc-kind="document">抽出項目（1行1項目: 項目名=正規表現）<textarea class="gb-input" data-doc-field="fields" rows="3"></textarea></label>' +
          '<p class="gb-section-desc" data-doc-field="status" role="status"></p>';
        const runDocumentButton = button('確認して保存・移動', runDocument);
        runDocumentButton.dataset.docAction = 'document-run';
        documentEditor.append(button('設定を保存', saveDocument), button('定期実行を有効化', enableDocumentSchedule), button('試し実行', previewDocument), runDocumentButton, button('キャンセル', () => { documentEditor.hidden = true; }));
        documentEditor.querySelector('[data-doc-field="kind"]').addEventListener('change', changeDocumentKind);
        documentEditor.querySelector('[data-doc-action="command-list"]').addEventListener('click', loadCommandCatalog);
        documentEditor.querySelector('[data-doc-action="command-add"]').addEventListener('click', addScheduledCommand);
        documentEditor.querySelector('[data-doc-field="command-catalog"]').addEventListener('change', event => {
          documentEditor.querySelector('[data-doc-field="command-hint"]').textContent = event.target.selectedOptions[0]?.dataset.details || '';
        });
        documentEditor.querySelector('[data-doc-action="book-op-add"]').addEventListener('click', addBookOperation);
        refreshDocumentKindFields();
        body.append(element('h2', 'オートアクション', 'gb-section-title'), actionList,
          element('h2', '登録済みの定期実行', 'gb-section-title'), list,
          element('h2', '汎用オート', 'gb-section-title'), workflowList, editor, documentEditor);
      },
      onOpen: refresh,
      onClose() { ++request; list = null; actionList = null; workflowList = null; editor = null; documentEditor = null; refreshButton = null; },
    });
    panel.open();
    return true;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupMeldexRecorderBridge);
  else setupMeldexRecorderBridge();

  window.MeldexAutoPanel = Object.freeze({ available, open, launchStandaloneAutoApp });
})();
