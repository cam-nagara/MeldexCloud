/* インポート/同期系のバックグラウンドジョブ進捗ヘルパー（共通）。

   長時間処理を「開始APIでジョブID取得 → /api/jobs/{id} を定期ポーリング →
   進捗コールバックで表示更新 → 完了で結果を返す/失敗で例外」に統一する。
   アプリ内通信の待ち時間上限（最長5分）に依存せずに済ませるための共通部品。

   使い方:
     const result = await runBackgroundJob('/x-bookmarks/account-posts/sync',
       { username },
       { onProgress: (p) => setStatus(formatJobProgress(p, { unit: '件保存済み' }), false) });

   バックエンドが job_id を返さない（未ジョブ化）場合は、開始APIの返り値を
   そのまま最終結果として返すため、移行前後どちらでも呼び出せる。
*/
(function () {
  'use strict';

  const JOB_POLL_INTERVAL_MS = 1200;
  const LOCAL_SEARCH_INITIAL_DELAYS = [80, 240, 400];
  // Worker completion, not elapsed time, determines when observation ends.
  // A caller may still request an explicit diagnostic polling limit.
  const JOB_MAX_POLLS = Infinity;
  const JOB_LONG_RUNNING_NOTICE_MS = 5 * 60 * 1000;

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function _runBackgroundJobImpl(startPath, body, options) {
    options = options || {};
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const onStarted = typeof options.onStarted === 'function' ? options.onStarted : null;
    const onLongRunning = typeof options.onLongRunning === 'function' ? options.onLongRunning : null;
    const signal = options.signal || null;
    const pollIntervalMs = options.pollIntervalMs !== undefined
      && Number.isFinite(Number(options.pollIntervalMs))
      ? Math.max(0, Number(options.pollIntervalMs))
      : JOB_POLL_INTERVAL_MS;
    const requestedMaxPolls = Number(options.maxPolls);
    const maxPolls = options.maxPolls === undefined
      || Number.isNaN(requestedMaxPolls)
      || requestedMaxPolls <= 0
      ? JOB_MAX_POLLS
      : requestedMaxPolls;
    const hasPollLimit = Number.isFinite(maxPolls);
    const longRunningAfterMs = options.longRunningAfterMs !== undefined
      && Number.isFinite(Number(options.longRunningAfterMs))
      ? Math.max(0, Number(options.longRunningAfterMs))
      : JOB_LONG_RUNNING_NOTICE_MS;
    if (typeof apiPost !== 'function' || typeof apiFetch !== 'function') {
      throw new Error('APIを利用できません');
    }

    let started = null;
    let jobId = String(options.resumeJobId || '').trim();
    if (!jobId) {
      // 開始APIはジョブIDを即返すが、大きいファイルのアップロード（ENEX/PureRef等）は
      // 本文受信自体に時間がかかるため、必要なら開始POSTの待ち時間を延ばせるようにする。
      const startOpts = { silentError: true };
      if (options.startTimeoutMs) startOpts.timeoutMs = options.startTimeoutMs;
      started = options.startMethod === 'GET'
        ? await apiFetch(startPath, { ...(options.startOptions || {}), ...startOpts })
        : options.startMethod === 'PUT'
        ? await apiPut(startPath, body || {}, { ...(options.startOptions || {}), ...startOpts })
        : await apiPost(startPath, body || {}, startOpts);
      jobId = String(started?.job_id || '');
    }
    if (!jobId) {
      // 未ジョブ化エンドポイントとの後方互換: 返り値をそのまま最終結果として扱う
      return started;
    }
    if (onStarted) onStarted(jobId, started || { job_id: jobId, status: 'running', resumed: true });

    let cancelRequested = false;
    async function cancelIfRequested() {
      if (!signal?.aborted || cancelRequested) return false;
      try {
        await apiPost('/jobs/' + encodeURIComponent(jobId) + '/cancel', {}, { silentError: true });
        cancelRequested = true;
      } catch (cause) {
        const error = new Error(
          '中止要求を送信できませんでした。処理は裏側で続いている可能性があります。'
        );
        error.name = 'CancelRequestError';
        error.jobId = jobId;
        error.cause = cause;
        throw error;
      }
      return true;
    }

    let missCount = 0;
    let longRunningNotified = false;
    const pollStartedAt = Date.now();
    for (let i = 0; !hasPollLimit || i < maxPolls; i += 1) {
      await cancelIfRequested();
      let job;
      try {
        // 最初の確認だけ、完了を本体側で短く待って受け取る（短い処理を次の確認の間隔まで待たせない）。
        // 待ち時間を解釈しない旧バックエンドは即時に状態を返し、以後は通常の間隔で確認する。
        const waitMs = i === 0 ? Math.min(Math.max(Number(options.initialStatusWaitMs) || 0, 0), 1000) : 0;
        job = await apiFetch('/jobs/' + encodeURIComponent(jobId) + (waitMs ? '?wait_ms=' + waitMs : ''),
          { silentError: true });
      } catch (err) {
        // 一時的な通信タイムアウトはポーリングを継続する（処理はサーバ側で継続中）
        const status = Number(err?.status || err?.statusCode || 0);
        if (err?.isTimeout || err?.name === 'TypeError' || status === 429 || status >= 500) {
          await delay(Math.max(pollIntervalMs, 1000)); continue;
        }
        // ジョブが見つからない（サーバ再起動等）場合は数回まで許容してから諦める
        if (err && /404/.test(String(err.message || '')) && missCount < 3) {
          missCount += 1;
          await delay(pollIntervalMs);
          continue;
        }
        throw err;
      }
      missCount = 0;
      if (onProgress) {
        try { onProgress(job.progress || {}, job); } catch (_) { /* 表示更新失敗は無視 */ }
      }
      if (!longRunningNotified && onLongRunning && Date.now() - pollStartedAt >= longRunningAfterMs) {
        longRunningNotified = true;
        try { onLongRunning(job, jobId); } catch (_) { /* 表示更新失敗は無視 */ }
      }
      if (job.status === 'done') return job.result || {};
      if (job.status === 'cancelled' || job.status === 'canceled') {
        const error = new Error('処理を中止しました');
        error.name = 'AbortError';
        error.jobId = jobId;
        error.jobStatus = job;
        throw error;
      }
      if (job.status === 'error') {
        const error = new Error(job.error || '処理に失敗しました');
        error.jobError = job;
        error.jobStatus = job;
        error.errorDetail = job.error_detail || null;
        error.errorStatus = job.error_status || null;
        throw error;
      }
      // ローカル全文検索では、すぐ終わる検索も最初の進捗取得で実行中だと
      // 次の確認まで丸1.2秒待っていた。先頭だけ早く確認し、長い処理は通常の間隔へ戻す。
      const fastSearch = options.startMethod === 'GET' && String(startPath).startsWith('/search?')
        && options.pollIntervalMs === undefined && !hasPollLimit;
      // 被リンクの再構築では、150ms直後に完了した場合も短い間隔で再確認。
      // 指定の回数を過ぎた処理、待機中の処理、再試行には通常の間隔を使う。
      const initial = options.initialRunningPollMs?.[i];
      const interval = job.status === 'running' && Number.isFinite(initial) && initial > 0
        ? Math.min(initial, pollIntervalMs) : pollIntervalMs;
      await delay(fastSearch ? (LOCAL_SEARCH_INITIAL_DELAYS[i] ?? pollIntervalMs) : interval);
    }
    const error = new Error('処理が長時間続いています。保存処理は裏側で続いている可能性があります。');
    error.name = 'LongRunningJobError';
    error.jobId = jobId;
    throw error;
  }

  async function runFileWriteJob(path, body, options = {}) {
    const requestOptions = { ...options, method: 'PUT', body: JSON.stringify(body) };
    try {
      const result = await runBackgroundJob(path + (path.includes('?') ? '&' : '?') + 'background=true', body, {
        startMethod: 'PUT', startOptions: { ...options, backgroundFileWrite: false },
        operationProgress: false, cancellable: false, pollIntervalMs: 50,
      });
      window.MeldexSaveSafety?.reportApiSuccess?.(path, requestOptions, result);
      return result;
    } catch (error) {
      if (error?.errorStatus) {
        if (window.MeldexSaveSafety?.enrichError) {
          window.MeldexSaveSafety.enrichError(error, { detail: error.errorDetail || error.message }, Number(error.errorStatus));
        } else {
          error.status = Number(error.errorStatus);
          error.meldexCode = error.errorDetail?.code || '';
          error.meldexDetail = error.errorDetail;
        }
      }
      if (!options.silentError) window.MeldexSaveSafety?.reportApiError?.(path, requestOptions, error);
      throw error;
    }
  }

  function _operationLabel(startPath, options) {
    if (options?.operationLabel || options?.label) return String(options.operationLabel || options.label);
    const path = String(startPath || '').toLowerCase();
    if (path.includes('duplicate-resolve')) return '重複ファイルを整理しています';
    if (path.includes('duplicate')) return '重複を確認しています';
    if (path.includes('tag')) return 'タグを処理しています';
    if (path.includes('import') || path.includes('sync')) return 'データを取り込んでいます';
    if (path.includes('rebuild') || path.includes('index')) return '索引を更新しています';
    return '処理しています';
  }

  // 取り込み結果を「確認が必要」か「中立の情報」かに分ける（2026-11-22）。
  // 翻訳待ち（原文は保存済み）・画像の再取得待ち・X側で消えた画像は失敗ではないので赤く出さない。
  // Xの取り込みはサーバーが利用者の直せる確認だけを attention で返す（閉じた内容は返さない）。
  function _importNotices(result) {
    const notices = [];
    if (result.membership_complete === false) notices.push('フォルダ全件確認は未完了（Xから続きの確認情報なし・空欄の所属は不明）');
    if (result.dry_run_count != null) notices.push('フォルダ修復: 書き込み前' + Number(result.dry_run_count) + '件 / 反映' + Number(result.folder_updates || 0) + '件（設定から取り消し可能）');
    const pending = Number(result.translation_pending_existing || 0) + Number(result.translation_pending_replies || 0);
    if (pending > 0) notices.push('翻訳待ち' + pending + '件（原文は保存済み）');
    const media = Number(result.media_failed || 0);
    const icons = Number(result.author_icon_failed || 0);
    if (media > 0 || icons > 0) {
      notices.push([media > 0 ? '画像' + media + '件' : '', icons > 0 ? 'アイコン' + icons + '件' : ''].filter(Boolean).join('・')
        + 'は次回以降に自動で取り直します');
    }
    if (Number(result.media_gone || 0) > 0) notices.push('X側で削除済みの画像' + Number(result.media_gone) + '件は取得できません');
    if (result.folder_error && !result.attention) notices.push('フォルダの所属は次回に取り直します');
    if (Number(result.reply_unavailable) > 0 || Number(result.reference_unavailable) > 0) {
      notices.push('削除済み・非公開の返信や参照ポストは取得できませんでした');
    }
    return notices;
  }

  function describeImportResult(result) {
    result = result || {};
    const notices = _importNotices(result);
    const samples = result.failure_samples || result.failures;
    const details = Array.isArray(samples) ? [...samples] : [];
    if (Object.prototype.hasOwnProperty.call(result, 'attention')) {
      const attention = result.attention && typeof result.attention === 'object' ? result.attention : null;
      const summary = attention
        ? String(attention.message || '確認が必要です')
        : [result.summary || '取り込みが終了しました', notices.join('。')].filter(Boolean).join('。');
      return {
        partial: !!attention, summary, details, notices,
        attentionKey: attention ? String(attention.key || '') : '',
        attentionAction: attention ? String(attention.action || '') : '',
        attentionTarget: attention ? String(attention.target_key || '') : '',
        retryLabel: attention ? String(attention.action_label || '再試行') : '',
      };
    }
    const labels = {
      failed: '保存失敗', errors: 'エラー', failed_assets: '添付取得失敗', conflicts: '競合',
      blocked: '処理不可', unsupported: '未対応', unprocessed: '未処理',
    };
    const issues = Object.entries(labels).filter(([key]) => Number(result[key]) > 0)
      .map(([key, label]) => label + Number(result[key]) + '件');
    (Array.isArray(result.warnings) ? result.warnings : []).forEach(message => {
      issues.push(String(message));
    });
    const summary = [result.summary || '取り込みが終了しました', issues.join(' / '), notices.join('。')].filter(Boolean).join('。');
    return { partial: issues.length > 0, summary, details, notices, attentionKey: '', attentionAction: '', attentionTarget: '', retryLabel: '' };
  }

  // 確認の操作ボタン（1つだけ）を、押せば直る処理へつなぐ。
  function importAttentionValues(values, settingsPanel) {
    const out = Object.assign({}, values);
    if (values.attentionAction === 'retry' && values.attentionTarget) {
      out.retry = async (handle) => {
        await apiPost('/import-schedules/' + encodeURIComponent(values.attentionTarget) + '/run', {});
        handle?.dispose(); // 取り直しは新しい進捗として出る。
      };
    } else if (values.attentionAction === 'relogin' && settingsPanel && typeof showSettingsModal === 'function') {
      out.retry = () => showSettingsModal({ panel: settingsPanel });
    }
    return out;
  }

  // 復元されたジョブも手動実行も、処理名・原因・対処を同じ形で示す。
  function describeJobFailure(error, options) {
    const opts = options || {};
    const raw = String(error?.message || error || '').trim();
    let reason;
    if (/permission|access.*denied|権限|アクセス.*拒否/i.test(raw)) reason = '保存先を読み書きする権限がありません。保存先の権限を確認してください。';
    else if (/no space|disk.*full|容量|空き領域/i.test(raw)) reason = '保存先の空き容量が足りません。空き容量を増やして再試行してください。';
    else if (/locked|busy|lease|使用中|順番待ち/i.test(raw)) reason = 'ほかの処理が保存先を使用しています。少し待ってから再試行してください。';
    else if (/not found|no such file|見つかりません|存在しません/i.test(raw)) reason = '対象のファイルや保存先が見つかりません。保存先を確認してください。';
    else if (/network|timeout|timed out|fetch|接続|通信/i.test(raw)) reason = '接続先から応答を受け取れませんでした。接続を確認して再試行してください。';
    else if (/[ぁ-んァ-ヶ一-龠]/.test(raw)) reason = raw;
    else reason = raw ? '処理中に予期しない問題が起きました。詳しい記録を確認してください。'
      : '原因を示す記録が残っていません。詳しい記録を確認して再試行してください。';
    const details = [...(Array.isArray(opts.details) ? opts.details : [])];
    details.push({stage: '原因と対処', message: reason + (raw && raw !== reason ? '\n記録: ' + raw : '')});
    const label = String(opts.label || 'バックグラウンド処理');
    const failure = /しています$/.test(label) ? label.replace(/しています$/, 'できませんでした') : label + 'を完了できませんでした';
    return {error: `${failure}。${reason}`,
      summary: '', details, detailCount: details.length, retry: opts.retry,
      attentionKey: opts.attentionKey || '', retryLabel: opts.retryLabel || '再試行'};
  }

  // 通信/ジョブ処理は従来実装を保ち、表示だけを共通操作状態へ接続する。
  async function runBackgroundJob(startPath, body, options) {
    const opts = options || {};
    const progressApi = window.MeldexOperationProgress;
    const cancellationEnabled = opts.cancellable !== false;
    const normalizedStartPath = String(startPath || '');
    const settingsPanel = normalizedStartPath.startsWith('/x-bookmarks/account-posts/')
      ? 'Xアカウント保存'
      : (normalizedStartPath.startsWith('/x-bookmarks/') ? 'Xブックマーク' : '');
    let cancelJobId = '';
    let operation = opts.operationProgress === false || !progressApi
      ? null
      : progressApi.begin({
          kind: String(opts.operationKind || 'background-job'),
          settingsPanel,
          label: _operationLabel(startPath, opts),
          mode: 'indeterminate',
          background: true,
          delayMs: opts.operationDelayMs,
          showInTray: opts.showInTray !== false,
          priority: Number(opts.operationPriority) || 20,
          cancellable: false,
          cancelCompletes: false,
          cancel: async () => {
            if (!cancellationEnabled) return;
            if (cancelJobId) await apiPost('/jobs/' + encodeURIComponent(cancelJobId) + '/cancel', {}, { silentError: true });
          },
        });
    const userOnStarted = typeof opts.onStarted === 'function' ? opts.onStarted : null;
    const userOnProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const wrapped = Object.assign({}, opts, {
      onStarted: function (jobId, started) {
        cancelJobId = jobId;
        const existing = progressApi?.findByPersistentJobId(jobId);
        if (operation && existing && existing.id !== operation.id) {
          operation.dispose();
          operation = existing;
        }
        operation?.setPersistentJobId(jobId);
        operation?.update({
          status: started?.status || 'running',
          phase: started?.status === 'queued' ? '待機中' : '準備中',
          cancellable: cancellationEnabled,
        });
        if (userOnStarted) userOnStarted(jobId, started);
      },
      onProgress: function (progress, job) {
        const total = Number(progress?.total);
        // Terminal states are finalized below with their result/exception.
        // Marking "cancelled" here would bypass completion and auto-dismiss.
        const activeStatus = ['queued', 'running', 'cancelling'].includes(job?.status) ? job.status : operation?.getState()?.status || 'running';
        operation?.update({
          status: job?.cancel_requested || (activeStatus === 'running' && operation?.getState()?.status === 'cancelling') ? 'cancelling' : activeStatus,
          mode: total > 0 ? 'determinate' : 'indeterminate',
          processed: Number(progress?.processed) || 0,
          total: total > 0 ? total : null,
          phase: progress?.phase || '',
          message: progress?.message || '',
          currentItem: progress?.current_item || progress?.current || '',
          rate: progress?.rate,
          eta: progress?.eta_seconds ?? progress?.eta,
        });
        if (userOnProgress) userOnProgress(progress, job);
      },
    });
    try {
      const result = await _runBackgroundJobImpl(startPath, body, wrapped);
      if (result?.ok === false) {
        operation?.fail(describeJobFailure(result.error || result.message, {
          label: operation?.getState()?.label || _operationLabel(startPath, opts), details: result.failure_samples,
        }));
      } else {
        const outcome = describeImportResult(result);
        if (outcome.partial) operation?.partial(importAttentionValues(outcome, settingsPanel));
        else operation?.succeed({ ...outcome, summary: opts.successMessage || outcome.summary });
      }
      return result;
    } catch (error) {
      if (error?.name === 'AbortError') {
        const partial = error.jobStatus?.result;
        const cleanupSummary = String(startPath || '').includes('duplicate-resolve') && partial
          ? `重複ファイルの整理を中止しました。整理済み${(partial.results || []).filter(item => item.status === 'replaced').length}件 / 未処理${Number(partial.unprocessed) || 0}件`
          : '';
        operation?.cancelled({ summary: cleanupSummary || (partial?.unprocessed !== undefined
          ? `${error.message}。新規${partial.created || 0} / 更新${partial.updated || 0} / 未処理${partial.unprocessed}` : error.message) });
      }
      else if (error?.jobError || error?.jobStatus?.status === 'error' || !operation?.getState()?.persistentJobId) operation?.fail(describeJobFailure(error, {
        label: operation?.getState()?.label || _operationLabel(startPath, opts),
        details: error?.jobStatus?.result?.failure_samples || error?.errorDetail?.failure_samples,
      }));
      else if (error?.name === 'LongRunningJobError' || [400, 401, 403, 404].includes(Number(error?.status)) || /HTTP 404/.test(error?.message || '')) operation?.unknown({ summary: '進捗を確認できないため、処理の結果は未確認です。取り込みの前回結果を確認してください。' });
      else operation?.update({ message: error?.name === 'LongRunningJobError' ? error.message : '進捗を確認できません。処理が終了したかは未確認です。' });
      throw error;
    }
  }

  // 進捗オブジェクトを表示テキストへ整形する既定フォーマッタ。
  //   options.unit    件数の後ろに付ける語（既定: '件'。例: '件保存済み'）
  //   options.defaultPhase フェーズ未設定時の見出し（既定: '処理中'）
  function formatJobProgress(progress, options) {
    progress = progress || {};
    options = options || {};
    const unit = options.unit || '件';
    const defaultPhase = options.defaultPhase || '処理中';
    const phase = progress.phase || defaultPhase;
    const processed = Number(progress.processed) || 0;
    const total = Number(progress.total);
    const count = Number.isFinite(total) && total > 0
      ? processed + '/' + total + unit
      : processed + unit;
    return phase + '… ' + count + (progress.message ? ' · ' + String(progress.message) : '');
  }

  // 残り時間の見込みを短い日本語にする。ジョブ進捗を出す画面で共有する。
  function formatJobEta(seconds) {
    const value = Math.max(0, Number(seconds) || 0);
    if (value < 60) return Math.ceil(value) + '秒';
    if (value < 3600) return Math.ceil(value / 60) + '分';
    if (value < 86400) return (value / 3600).toFixed(value < 36000 ? 1 : 0) + '時間';
    return (value / 86400).toFixed(1) + '日';
  }

  async function runBackgroundQuery(path, options) {
    const opts = options || {};
    if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) return apiFetch(path, opts.startOptions);
    const startPath = String(path) + (String(path).includes('?') ? '&' : '?') + 'background=true';
    return runBackgroundJob(startPath, null, { ...opts, startMethod: 'GET' });
  }

  window.runBackgroundQuery = runBackgroundQuery;
  window.describeImportResult = describeImportResult;
  window.describeJobFailure = describeJobFailure;
  window.importAttentionValues = importAttentionValues;
  window.runBackgroundJob = runBackgroundJob;
  window.runFileWriteJob = runFileWriteJob;
  window.formatJobProgress = formatJobProgress;
  window.formatJobEta = formatJobEta;
})();
