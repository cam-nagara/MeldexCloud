/* X account post import settings */
(function () {
  'use strict';

  const ROOT_ID = 'x-account-posts-settings-container';
  const USERNAME_RE = /^[A-Za-z0-9_]{1,15}$/;
  const ACTIVE_JOB_STORAGE_KEY = 'meldex.x-account-posts.active-job.v1';
  const LEGACY_USERNAME_STORAGE_KEYS = ['meldex.x-account-posts.username.v1', 'x-account-posts-username'];
  let syncInFlight = false;
  let connected = false;
  let accounts = [];
  const pendingScheduleSaves = new Set();
  let accountRenderDeferred = false;
  let savedOriginalPath = '';

  function showSavedOriginals(path) {
    if (path) savedOriginalPath = path;
    const button = document.getElementById('x-account-posts-open-originals');
    if (button) button.hidden = !savedOriginalPath;
  }

  function icon(name, size) {
    if (typeof lucide === 'function') return lucide(name, size || 14);
    return '';
  }

  function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value || '');
  }

  function setStatus(message, isError) {
    const el = document.getElementById('x-account-posts-status');
    if (!el) return;
    el.textContent = String(message || '');
    el.style.color = isError ? 'var(--red)' : 'var(--fg2)';
  }

  function normalizeUsername(raw) {
    let text = String(raw || '').trim();
    if (/^https?:\/\//i.test(text)) {
      try {
        const url = new URL(text);
        if (!/(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(url.hostname)) return '';
        text = url.pathname.split('/').filter(Boolean)[0] || '';
      } catch (_) {
        return '';
      }
    }
    text = text.replace(/^@+/, '').trim();
    return USERNAME_RE.test(text) ? text : '';
  }

  function updateSavePreview() {
    const raw = document.getElementById('x-account-posts-username')?.value || '';
    const username = normalizeUsername(raw);
    setText('x-account-posts-save-preview', username
      ? `保存先: Xアカウント/@${username}`
      : '保存先: ユーザー名を入力すると表示されます');
    updateControls();
  }

  function updateControls() {
    const raw = document.getElementById('x-account-posts-username')?.value || '';
    const hasValidUsername = !!normalizeUsername(raw);
    const button = document.getElementById('x-account-posts-add');
    if (button) button.disabled = syncInFlight || !hasValidUsername;
    const input = document.getElementById('x-account-posts-username');
    if (input) input.disabled = syncInFlight;
  }

  function setBusy(active) {
    syncInFlight = !!active;
    updateControls();
    renderAccountList();
  }

  function readActiveJob() {
    try {
      const value = JSON.parse(localStorage.getItem(ACTIVE_JOB_STORAGE_KEY) || 'null');
      if (!value?.jobId || !normalizeUsername(value.username)) return null;
      return value;
    } catch (_) {
      return null;
    }
  }

  function rememberActiveJob(jobId, username, enrichmentOnly = false) {
    try {
      localStorage.setItem(ACTIVE_JOB_STORAGE_KEY, JSON.stringify({
        jobId: String(jobId || ''),
        username: normalizeUsername(username),
        enrichmentOnly,
        startedAt: Date.now(),
      }));
    } catch (_) {
      // 保存状況の復元が使えない環境でも、現在の画面では処理を継続できる。
    }
  }

  function forgetActiveJob(jobId) {
    const active = readActiveJob();
    if (jobId && active?.jobId && active.jobId !== jobId) return;
    try {
      localStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
    } catch (_) {
      // 追跡情報を消せない環境でも、確定済みの保存結果は変わらない。
    }
  }

  function applyConnectionStatus(data) {
    connected = data?.connected === true;
    const replies = document.getElementById('x-account-posts-include-replies');
    if (replies && data?.config) replies.checked = data.config.account_include_replies === true;
    const status = document.getElementById('x-account-posts-status');
    const connectionNotice = '「X接続」でXへ接続してください。';
    if (!connected || status?.textContent === connectionNotice) setStatus(connected ? '' : connectionNotice, false);
    updateControls();
    // Connection refresh must not rebuild rows or discard an uncommitted schedule edit.
    document.querySelectorAll('#x-account-posts-list [data-action="sync"]').forEach(button => {
      button.disabled = syncInFlight || !connected;
    });
  }

  async function loadConnectionStatus() {
    if (typeof apiFetch !== 'function') {
      applyConnectionStatus({ connected: false });
      setStatus('X接続状態を確認できません。設定を開き直してください。', true);
      return;
    }
    try {
      applyConnectionStatus(await apiFetch('/x-bookmarks/status', { silentError: true }));
    } catch (error) {
      applyConnectionStatus({ connected: false });
      setStatus('X接続状態を取得できませんでした。設定を開き直してください。', true);
    }
  }

  window.addEventListener('meldex:x-connection-changed', event => applyConnectionStatus(event.detail));

  function resultSummary(data) {
    let message = `@${data.username} のポストを保存しました。新規${data.created || 0}件、更新${data.updated || 0}件、取得${data.fetched || 0}件。`;
    if (data.skipped) message += ` 保存対象外${data.skipped}件。`;
    if (data.media_failed) message += ` メディア取得失敗${data.media_failed}件。`;
    if (data.translation_pending_existing || data.translation_pending_replies) message += ` 翻訳待ち${Number(data.translation_pending_existing || 0) + Number(data.translation_pending_replies || 0)}件。`;
    if (data.reply_unavailable) message += ` 返信取得失敗${data.reply_unavailable}件。`;
    if (data.enrichment_pending) message += ` 後処理待ち${data.enrichment_pending}件。「後処理を再開」で続行できます。返信は追加料金の確認後に「今すぐ取得」から再開してください。`;
    if (data.stop_reason === 'repeated_pagination_token') message += ' X APIから同じページ情報が返されたため、安全のため停止しました。もう一度実行してください。';
    if (data.api_limit_reached) message += ' X APIの仕様上、最新3,200件が上限です。';
    return message;
  }

  function retryAtText(value) {
    const epoch = Number(value);
    if (Number.isFinite(epoch) && epoch > 0) {
      return new Date(epoch * 1000).toLocaleString('ja-JP');
    }
    return String(value || 'しばらく後');
  }

  function jobProgressText(progress) {
    progress = progress || {};
    const fetched = Number(progress.processed) || 0;
    const saved = Number(progress.succeeded);
    const phase = String(progress.phase || '取得中');
    if (/原文|メディア|ノート|翻訳/.test(phase) && progress.message) return progress.message;
    if (fetched > 0 || (Number.isFinite(saved) && saved > 0)) {
      const savedText = Number.isFinite(saved) ? `${saved}件保存済み` : `${fetched}件取得済み`;
      const fetchedText = Number.isFinite(saved) && fetched !== saved ? `（${fetched}件取得）` : '';
      return `${phase}… ${savedText}${fetchedText}`;
    }
    return progress.message || formatJobProgress(progress, { unit: '件取得済み', defaultPhase: '取得中' });
  }

  function partialResultText(detail) {
    const partial = detail?.partial_result;
    if (!partial || typeof partial !== 'object') return '';
    const created = Number(partial.created) || 0;
    const updated = Number(partial.updated) || 0;
    const fetched = Number(partial.fetched) || 0;
    const saved = Number(partial.saved) || created + updated;
    if (saved <= 0 && fetched <= 0) return '';
    return ` この実行では${fetched}件を取得し、${saved}件を保存済みです（新規${created}件、更新${updated}件）。`;
  }

  async function runAccountPostsJob(username, resumeJobId, enrichmentOnly = false) {
    if (!resumeJobId) { savedOriginalPath = ''; showSavedOriginals(); }
    setBusy(true);
    setStatus(
      resumeJobId
        ? `@${username} の保存状況を再確認しています。`
        : enrichmentOnly ? `@${username} の保存済み原文から後処理を再開しています。`
          : `@${username} の原文を先に保存します。翻訳・メディア保存はその後に進みます。`,
      false
    );
    let activeJobId = String(resumeJobId || '');
    try {
      const data = await runBackgroundJob(
        enrichmentOnly ? '/x-bookmarks/account-posts/enrich' : '/x-bookmarks/account-posts/sync',
        { username, ack_cost_notice: true,
          include_replies: document.getElementById('x-account-posts-include-replies')?.checked === true,
          ack_reply_cost_notice: document.getElementById('x-account-posts-include-replies')?.checked === true,
          reply_budget_yen: Math.ceil(3200 * 93 * 0.015 * 150) },
        {
          resumeJobId: activeJobId || undefined,
          // 3,200件と画像を保存すると1時間を超えるため、時間だけを理由に失敗扱いにしない。
          maxPolls: Number.POSITIVE_INFINITY,
          onStarted: (jobId) => {
            activeJobId = String(jobId || '');
            rememberActiveJob(activeJobId, username, enrichmentOnly);
          },
          onProgress: (progress) => {
            setStatus(jobProgressText(progress), false);
            if (progress.current && ['原文を保存中', 'メディア・ノートを保存中', 'メディア参照を整理中'].includes(progress.phase)) {
              showSavedOriginals(progress.current);
            }
          },
          onLongRunning: () => {
            setStatus(`@${username} の保存を続けています。設定画面を閉じても処理は継続します。`, false);
          },
        }
      );
      forgetActiveJob(activeJobId);
      showSavedOriginals(data.save_dir);
      const successMessage = enrichmentOnly
        ? `@${username} の後処理を実行しました。完了${data.enriched || 0}件・後処理待ち${data.enrichment_pending || 0}件・翻訳待ち${Number(data.translation_pending_existing || 0) + Number(data.translation_pending_replies || 0)}件。`
        : resultSummary(data);
      let templateWarning = '';
      try {
        await window.MeldexImportSheetTemplates?.apply?.(
          'x-account-posts',
          data.save_dir || `Xアカウント/@${username}`
        );
      } catch (templateError) {
        console.warn('Xアカウント保存先へのテンプレート適用に失敗しました', templateError);
        templateWarning = ' シートテンプレートを適用できませんでした。設定から再試行してください。';
      }
      setStatus(successMessage + templateWarning, !!templateWarning);
      await refreshAccounts();
      if (typeof loadOutliner === 'function') {
        try {
          await loadOutliner();
        } catch (refreshError) {
          console.warn('Xアカウント保存後のフォルダ一覧更新に失敗しました', refreshError);
          setStatus(successMessage + ' フォルダ一覧を更新できなかったため、画面を再読み込みしてください。', true);
        }
      }
    } catch (error) {
      const detail = error?.errorDetail || error?.payload?.detail;
      const terminalStatus = String(error?.jobStatus?.status || '').toLowerCase();
      const resumedJobMissing = !!resumeJobId
        && /見つかりません|404/.test(String(error?.userMessage || error?.message || error));
      // 完了・失敗・中止が確定した時だけ追跡情報を消す。
      // 一時的な通信失敗ではサーバ側の保存が続いている可能性があるため、再表示時に追跡を再開する。
      if (['error', 'cancelled', 'canceled'].includes(terminalStatus) || resumedJobMissing) {
        forgetActiveJob(activeJobId);
      }
      if (detail && typeof detail === 'object' && (detail.message || detail.partial_result)) {
        if (detail.partial_result?.save_dir) showSavedOriginals(detail.partial_result.save_dir);
        const saved = partialResultText(detail);
        const retry = detail.retry_at ? ` 再実行目安: ${retryAtText(detail.retry_at)}` : '';
        setStatus(`${detail.message || 'X APIの取得上限に達しました'}${saved}${retry}`, true);
        if (detail.reason_code === 'x_authentication_required') {
          connected = false;
          await loadConnectionStatus();
        }
      } else if (resumedJobMissing) {
        setStatus('前回の処理状況を取得できませんでした。Meldexの再起動前に保存されたポストはフォルダに残っています。', true);
      } else {
        const suffix = activeJobId
          ? ' 設定画面を開き直すと保存状況の確認を再開します。'
          : '';
        setStatus('保存状況を確認できませんでした: ' + (error?.userMessage || error?.message || error) + suffix, true);
      }
    } finally {
      setBusy(false);
    }
  }

  async function confirmAccountPostsCost(username) {
    const withReplies = document.getElementById('x-account-posts-include-replies')?.checked === true;
    const replyCost = withReplies ? '\n元ポストと参照元（最大2件）のそれぞれに、最大30件の返信も取得します。投稿者情報を含む概算上限は約669,600円です（重複を割り引かず計算）。' : '\n参照元と投稿者情報も含む概算上限は約21,600円です（重複を割り引かず計算）。';
    const message = `@${username} のポストを最大3,200件まで保存します。\nポスト取得分は約2,400円（$16）の目安です。${replyCost}\n概算1ドル＝150円。フォルダ確認・税等は別で、実費は契約条件や料金変更によって変わります。料金と残高はX Developer Consoleで確認してください。\n\nこの件数と費用目安で取得を始めますか？`;
    if (typeof cfConfirm === 'function') {
      return !!await cfConfirm(message, { okLabel: '保存を開始', cancelLabel: 'キャンセル' });
    }
    return window.confirm(message);
  }

  async function syncAccountPosts(usernameOverride) {
    if (syncInFlight || typeof apiPost !== 'function' || typeof runBackgroundJob !== 'function') return;
    const raw = usernameOverride || document.getElementById('x-account-posts-username')?.value || '';
    const username = normalizeUsername(raw);
    if (!username) {
      setStatus('Xのユーザー名（@なし）またはプロフィールURLを入力してください。', true);
      document.getElementById('x-account-posts-username')?.focus();
      return;
    }
    if (!await confirmAccountPostsCost(username)) return;
    await runAccountPostsJob(username, '');
  }

  function accountUsername(entry) {
    return normalizeUsername(entry?.target_ref?.username || '');
  }

  async function confirmDelete(username) {
    const message = `@${username} を一覧から削除しますか？\n保存済みのポストは削除しません。`;
    if (typeof cfConfirm === 'function') return !!await cfConfirm(message, {danger: true, okLabel: '削除'});
    return window.confirm(message);
  }

  async function loadAccounts() {
    if (typeof apiFetch !== 'function') return [];
    try {
      const recovered = await apiPost('/x-bookmarks/account-posts/reconcile', {}, {silentError: true});
      if (recovered?.changed_sheets && typeof loadOutliner === 'function') await loadOutliner();
    } catch (error) {
      setStatus('保存済みアカウントの引き継ぎを完了できませんでした。設定画面を開き直すと再試行します: ' + (error?.userMessage || error?.message || error), true);
    }
    const data = await apiFetch('/import-schedules?category=x-account-posts', {silentError: true});
    const schedules = Array.isArray(data?.schedules) ? data.schedules : [];
    return schedules
      .filter((entry) => accountUsername(entry))
      .sort((a, b) => (Number(a.target_ref?.order) || 0) - (Number(b.target_ref?.order) || 0));
  }

  async function persistOrder() {
    for (let index = 0; index < accounts.length; index += 1) {
      const entry = accounts[index];
      await apiPost(`/import-schedules/${encodeURIComponent(entry.id)}`, {
        target_ref: {...entry.target_ref, username: accountUsername(entry), order: index + 1},
      }, {method: 'PATCH', silentError: true});
      entry.target_ref = {...entry.target_ref, order: index + 1};
    }
  }

  function accountStatus(entry) {
    const dispatch = entry.last_dispatch || {};
    const processed = Number(dispatch.processed) || 0;
    const total = Number(dispatch.total) || 0;
    const progress = total > 0 ? `${processed}/${total}件` : (processed > 0 ? `${processed}件` : '開始前');
    if (entry.auto_retry_blocked) {
      return `自動再開を停止中（同じ工程で3回進展なし） / 停止工程: ${dispatch.stage || '不明'} ${progress} / 「今すぐ取得して再開」で手動再開できます`;
    }
    if (['claimed', 'submitted', 'running', 'cancelling'].includes(dispatch.status)) {
      return `定期実行中 / ${dispatch.stage || '準備中'} ${progress}`;
    }
    if (dispatch.status === 'interrupted') {
      return `再開待ち / ${dispatch.stage || '準備中'} ${progress}${entry.next_run_display ? ` / 再開予定 ${entry.next_run_display}` : ''}`;
    }
    if (entry.enabled) return entry.next_run_display ? `定期実行ON / 次回 ${entry.next_run_display}` : '定期実行ON';
    return '定期実行OFF（手動のみ）';
  }

  async function restartBlockedSchedule(entry, username) {
    if (!await confirmAccountPostsCost(username)) return;
    await apiPost(`/import-schedules/${encodeURIComponent(entry.id)}/run`, {}, {silentError: true});
    setStatus(`@${username} の停止状態を解除し、保存を再開しました。進み具合は処理パネルで確認できます。`, false);
    await window.MeldexImportProgress?.poll?.();
    await refreshAccounts();
  }

  function actionButton(label, action, username, extraClass) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `gb-btn gb-btn-sm ${extraClass || ''}`.trim();
    const names = {sync:'download', enrich:'refreshCw', open:'externalLink', delete:'trash2'};
    button.innerHTML = icon(names[action] || 'settings', 16);
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.action = action;
    button.dataset.username = username;
    return button;
  }

  function renderAccountList() {
    if (pendingScheduleSaves.size) { accountRenderDeferred = true; return; }
    const list = document.getElementById('x-account-posts-list');
    if (!list) return;
    list.textContent = '';
    if (!accounts.length) {
      const empty = document.createElement('div');
      empty.className = 'gb-section-desc';
      empty.textContent = '保存するXアカウントはまだありません。追加後も定期実行はOFFです。';
      list.appendChild(empty);
      return;
    }
    ensureAccountRowStyle();
    accounts.forEach((entry) => {
      const username = accountUsername(entry);
      // 1件を1行に収める: つまみ・アイコン・名前・状態・定期実行・操作ボタン（定期実行の編集欄だけ次の行に開く）
      const row = document.createElement('div');
      row.className = 'x-account-posts-row';
      row.dataset.username = username;
      row.dataset.e2eId = `x-account-posts-row-${username.toLowerCase()}`;
      const displayName = String(entry.target_ref?.display_name || '').trim();
      const handle = window.MeldexListReorder?.createHandle?.({
        label: displayName ? `${displayName} @${username}` : `@${username}`,
        e2eId: `x-account-posts-handle-${username.toLowerCase()}`,
      });
      const avatar = document.createElement('span');
      avatar.className = 'x-account-posts-avatar';
      if (entry.target_ref?.icon && window.GBIconAssets) {
        avatar.innerHTML = GBIconAssets.render(entry.target_ref.icon, 20, {className: 'gb-file-custom-icon'});
      }
      const title = document.createElement('div');
      title.className = 'x-account-posts-name';
      title.textContent = displayName ? `${displayName} @${username}` : `@${username}`;
      title.title = title.textContent;
      const status = document.createElement('div');
      status.className = 'x-account-posts-state';
      status.textContent = accountStatus(entry);
      status.title = status.textContent;
      const actions = document.createElement('div');
      actions.className = 'x-account-posts-actions';
      actions.append(
        actionButton(entry.auto_retry_blocked ? '今すぐ取得して再開' : '今すぐ取得', 'sync', username),
        actionButton('後処理を再開', 'enrich', username),
        actionButton('ブラウザで開く', 'open', username),
        actionButton('削除', 'delete', username, 'gb-btn-danger'),
      );
      const scheduleHost = document.createElement('div');
      scheduleHost.className = 'x-account-posts-schedule';
      scheduleHost.dataset.e2eId = `x-account-posts-schedule-${username.toLowerCase()}`;
      row.append(...[handle, avatar, title, status, scheduleHost, actions].filter(Boolean));
      let scheduleSave = Promise.resolve();
      const widget = window.MeldexScheduler?.createWidget(scheduleHost, entry.period, cfg => {
        const save = async () => {
          let ack = false;
          if (cfg.type !== 'off' && !entry.enabled) {
            ack = await confirmAccountPostsCost(username);
            if (!ack) { widget.setCurrentConfig(entry.period); return; }
          }
          const result = await apiPost(`/import-schedules/${encodeURIComponent(entry.id)}`, {
            period: cfg, ack_cost_notice: ack,
          }, {method:'PATCH', silentError:true});
          Object.assign(entry, result.schedule);
          status.textContent = accountStatus(entry);
          status.title = status.textContent;
        };
        scheduleSave = scheduleSave.catch(() => {}).then(save);
        const pending = scheduleSave.finally(() => {
          pendingScheduleSaves.delete(pending);
          if (!pendingScheduleSaves.size && accountRenderDeferred) {
            accountRenderDeferred = false;
            renderAccountList();
          }
        });
        pendingScheduleSaves.add(pending);
        return pending;
      });
      const syncButton = actions.querySelector('[data-action="sync"]');
      if (syncButton) syncButton.disabled = syncInFlight || !connected;
      actions.querySelector('[data-action="enrich"]').disabled = syncInFlight;
      list.appendChild(row);
    });
  }

  // 行の見た目（1行のグリッド）。定期実行の部品は display:contents で行の列に入り、編集欄と状態だけ次の行へ回す
  function ensureAccountRowStyle() {
    if (document.getElementById('x-account-posts-row-style')) return;
    const style = document.createElement('style');
    style.id = 'x-account-posts-row-style';
    style.textContent = `
#x-account-posts-list { display:flex; flex-direction:column; gap:4px; margin-top:8px; }
.x-account-posts-row { display:grid; grid-template-columns:auto auto minmax(80px, max-content) minmax(0, 1fr) auto auto; align-items:center; column-gap:6px; row-gap:4px;
  min-height:var(--ui-h-md, 32px); padding:2px 6px 2px 2px; border:1px solid var(--border); border-radius:var(--ui-radius-sm, 4px); background:var(--bg2); box-sizing:border-box; }
.x-account-posts-avatar { display:inline-flex; align-items:center; justify-content:center; width:20px; height:20px; flex-shrink:0; }
.x-account-posts-name { min-width:0; max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; font-size:var(--ui-font-13, 13px); }
.x-account-posts-state { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--fg2); font-size:var(--ui-font-11, 11px); }
.x-account-posts-schedule, .x-account-posts-schedule > .gb-scheduler-widget { display:contents; }
.x-account-posts-schedule .gb-scheduler-widget > .gb-scheduler-row { display:flex; align-items:center; gap:4px; min-width:0; }
.x-account-posts-schedule .gb-scheduler-summary { max-width:160px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin:0; }
.x-account-posts-schedule .gb-scheduler-editor, .x-account-posts-schedule .gb-scheduler-status { grid-column:1 / -1; }
.x-account-posts-schedule .gb-scheduler-status:empty { display:none; }
.x-account-posts-actions { display:flex; align-items:center; gap:2px; }
.x-account-posts-actions .gb-btn { display:inline-flex; align-items:center; justify-content:center; min-width:28px; min-height:28px; padding:4px; }
/* 狭い画面では1行に入りきらないので、状態の文と定期実行の編集欄を次の行へ回す（横にはみ出さない） */
@media (max-width: 640px) {
  .x-account-posts-row { display:flex; flex-wrap:wrap; align-items:center; column-gap:6px; }
  .x-account-posts-name { flex:1 1 0; max-width:none; }
  .x-account-posts-state { order:10; flex:1 1 100%; white-space:normal; padding-left:24px; }
  .x-account-posts-schedule .gb-scheduler-editor, .x-account-posts-schedule .gb-scheduler-status { order:20; flex:1 1 100%; }
}
`;
    document.head.appendChild(style);
  }

  // つまみのドラッグ（↑↓キー）で並べ替える。並びを先に描き直し、保存は裏で順に送る
  let accountOrderSave = Promise.resolve();
  let accountOrderQueued = false;
  function bindAccountReorder(list) {
    // 設定画面を開き直すと一覧の要素も作り直されるので、要素ごとに1回だけ付ける
    if (!list || list.dataset.reorderBound === '1' || !window.MeldexListReorder?.bind) return;
    list.dataset.reorderBound = '1';
    window.MeldexListReorder.bind(list, {
      rowSelector: '.x-account-posts-row',
      handleSelector: '.meldex-list-reorder-handle',
      onReorder: (from, to, info) => {
        const moved = accountUsername(accounts[from]);
        accounts = window.MeldexListReorder.move(accounts, from, to);
        renderAccountList();
        if (info?.keyboard) document.querySelector(`[data-e2e-id="x-account-posts-handle-${moved.toLowerCase()}"]`)?.focus?.();
        // 続けて並べ替えた時は、保存中の分が終わってから最後の並びを1回だけ送る（件数×回数の送信にしない）
        if (accountOrderQueued) return;
        accountOrderQueued = true;
        accountOrderSave = accountOrderSave.catch(() => {}).then(() => {
          accountOrderQueued = false;
          return persistOrder();
        }).catch((error) => {
          setStatus('並び順を保存できませんでした: ' + (error?.userMessage || error?.message || error), true);
        });
      },
    });
  }

  async function refreshAccounts() {
    try {
      for (;;) {
        const loaded = await loadAccounts();
        if (pendingScheduleSaves.size) {
          await Promise.allSettled([...pendingScheduleSaves]);
          continue;
        }
        accounts = loaded;
        renderAccountList();
        break;
      }
    } catch (error) {
      setStatus('Xアカウント一覧を読み込めませんでした: ' + (error?.userMessage || error?.message || error), true);
    }
  }

  async function addAccount() {
    const input = document.getElementById('x-account-posts-username');
    const username = normalizeUsername(input?.value || '');
    if (!username) {
      setStatus('Xのユーザー名（@なし）またはプロフィールURLを入力してください。', true);
      input?.focus();
      return;
    }
    if (accounts.some((entry) => accountUsername(entry).toLowerCase() === username.toLowerCase())) {
      setStatus(`@${username} はすでに一覧にあります。`, true);
      return;
    }
    await apiPost('/import-schedules', {
      category: 'x-account-posts',
      target_ref: {username, order: accounts.length + 1},
      label: `@${username}`,
      period: {type: 'off'},
    }, {silentError: true});
    try { localStorage.setItem(LEGACY_USERNAME_STORAGE_KEYS[0], username); } catch (_) {}
    if (input) input.value = '';
    updateSavePreview();
    setStatus(`@${username} を追加しました。定期実行はOFFです。`, false);
    await refreshAccounts();
  }

  async function handleAccountAction(event) {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const index = accounts.findIndex((entry) => accountUsername(entry) === button.dataset.username);
    if (index < 0) return;
    // This list owns these action names; do not also run the document's data-action dispatcher.
    event.stopPropagation();
    const entry = accounts[index];
    const username = accountUsername(entry);
    button.disabled = true;
    try {
      if (button.dataset.action === 'sync') {
        if (entry.auto_retry_blocked) await restartBlockedSchedule(entry, username);
        else await syncAccountPosts(username);
      } else if (button.dataset.action === 'enrich') {
        if (!syncInFlight) await runAccountPostsJob(username, '', true);
      } else if (button.dataset.action === 'open') {
        window.open(`https://x.com/${encodeURIComponent(username)}`, '_blank', 'noopener,noreferrer');
      } else if (button.dataset.action === 'delete' && await confirmDelete(username)) {
        await apiFetch(`/import-schedules/${encodeURIComponent(entry.id)}`, {method: 'DELETE', silentError: true});
        accounts.splice(index, 1);
        await persistOrder();
        renderAccountList();
        setStatus(`@${username} を一覧から削除しました。`, false);
      }
    } catch (error) {
      setStatus('操作を完了できませんでした: ' + (error?.userMessage || error?.message || error), true);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  }

  async function resumeActiveJob() {
    const active = readActiveJob();
    if (!active || syncInFlight || typeof runBackgroundJob !== 'function') return;
    const input = document.getElementById('x-account-posts-username');
    if (input && !input.value) {
      input.value = `@${active.username}`;
      updateSavePreview();
    }
    await runAccountPostsJob(active.username, active.jobId, active.enrichmentOnly === true);
  }

  function renderXAccountPostsSettings(scope) {
    const container = (scope || document).querySelector?.('#' + ROOT_ID) || document.getElementById(ROOT_ID);
    if (!container) return;
    if (container.dataset.rendered === '1') {
      loadConnectionStatus();
      refreshAccounts();
      resumeActiveJob();
      return;
    }
    container.dataset.rendered = '1';
    container.innerHTML = `
      <label class="gb-field">
        <span class="gb-label">Xアカウントを追加 ${fieldHelp('最新3,200件まで保存できます。X APIの従量課金対象です。開始前に費用目安を確認します。接続設定は「X接続」で共通管理します。', { e2eId: 'x-account-posts-cost-help' })}</span>
        <input id="x-account-posts-username" class="gb-input" type="text" autocomplete="off" placeholder="例: XDevelopers または https://x.com/XDevelopers" data-e2e-id="x-account-posts-username">
      </label>
      <div id="x-account-posts-save-preview" class="gb-section-desc">保存先: ユーザー名を入力すると表示されます</div>
      <div class="gb-section gb-section--boxed" style="margin-top:8px;" data-import-sheet-template="x-account-posts"></div>
      <div class="gb-field-row" style="justify-content:flex-start;flex-wrap:wrap;margin-top:8px;">
        <button type="button" id="x-account-posts-add" class="gb-btn gb-btn-sm" data-e2e-id="x-account-posts-add">${icon('plus', 14)} 一覧に追加</button>
      </div>
      <div id="x-account-posts-list" data-e2e-id="x-account-posts-list"></div>
      <div class="gb-check-help-row">
        <label class="gb-check" style="min-height:var(--ui-h-touch,44px);font-size:inherit;color:var(--fg);"><input type="checkbox" id="x-account-posts-include-replies"><span>返信も取得（追加料金）</span></label>
        ${fieldHelp('手動取得で各ポスト・参照元ごとに返信を最大30件取得します。定期保存では返信を追加取得しません。原文・翻訳・画像は各トピックのノートに保存します。')}
      </div>
      <div id="x-account-posts-status" class="gb-section-desc" role="status" aria-live="polite"></div>
      <button type="button" id="x-account-posts-open-originals" class="gb-btn gb-btn-sm" hidden>保存済みの原文を開く</button>
    `;
    const input = container.querySelector('#x-account-posts-username');
    input?.addEventListener('input', updateSavePreview);
    input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') addAccount();
    });
    container.querySelector('#x-account-posts-add')?.addEventListener('click', addAccount);
    container.querySelector('#x-account-posts-list')?.addEventListener('click', handleAccountAction);
    bindAccountReorder(container.querySelector('#x-account-posts-list'));
    container.querySelector('#x-account-posts-open-originals')?.addEventListener('click', async () => {
      if (savedOriginalPath && typeof selectDatabase === 'function') {
        try { await selectDatabase(savedOriginalPath); }
        catch (error) { setStatus('保存済み原文を開けませんでした: ' + (error?.message || error), true); }
      }
    });
    container.querySelector('#x-account-posts-include-replies')?.addEventListener('change', () => window.MeldexXSettings?.save());
    updateControls();
    showSavedOriginals();
    loadConnectionStatus();
    refreshAccounts().then(async () => {
      if (accounts.length) return;
      const active = readActiveJob();
      let legacy = active?.username || '';
      if (!legacy) {
        try { legacy = LEGACY_USERNAME_STORAGE_KEYS.map((key) => localStorage.getItem(key)).find(Boolean) || ''; } catch (_) {}
      }
      legacy = normalizeUsername(legacy);
      if (legacy && input && !input.value) {
        input.value = `@${legacy}`;
        updateSavePreview();
      }
    });
    resumeActiveJob();
  }

  window.renderXAccountPostsSettings = renderXAccountPostsSettings;
})();
