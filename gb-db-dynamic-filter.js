/* シート共有ビューの動的条件（閲覧者・相対日付）。共有設定には operator だけを保存する。 */
(function () {
  const DATE_OPERATORS = new Set(['dynamic_today', 'dynamic_this_week', 'dynamic_next_7_days', 'dynamic_overdue']);
  let _accountCache = '';
  let _accountResolved = false;
  let _accountRequestGeneration = 0;
  function text(value) { return value == null ? '' : String(typeof value === 'object' ? (value.value ?? value.name ?? value.displayName ?? '') : value).trim(); }
  function identity(value) { return value && typeof value === 'object' ? String(value.account_id || value.accountId || value.profile_id || value.profileId || value.user_id || value.userId || value.member_id || value.memberId || value.id || value.key || '').trim() : ''; }
  function parts(now, timeZone) {
    const date = now instanceof Date ? now : new Date(now); if (Number.isNaN(date.getTime())) return null;
    const zone = String(timeZone || '').trim() || (typeof getMeldexTimeZone === 'function' ? getMeldexTimeZone() : 'Asia/Tokyo');
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(date).reduce((o, i) => { o[i.type] = i.value; return o; }, {});
    const year = Number(p.year), month = Number(p.month), day = Number(p.day); if (![year, month, day].every(Number.isFinite)) return null;
    return { year, month, day, hour: Number(p.hour || 0) === 24 ? 0 : Number(p.hour || 0), minute: Number(p.minute || 0), second: Number(p.second || 0), dateKey: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, timeZone: zone };
  }
  function dateKey(raw) { const m = text(raw).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:T|\s|$)/); return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : ''; }
  function dateTime(raw, timeZone) {
    const value = text(raw);
    // 日付だけの値は一日の終わりまで期限切れにしない。時刻付きだけを日時比較へ渡す。
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(value)) return null;
    // parseLocalDate は実行環境の時刻帯を使うため、Cloud と本体で境界がずれる。
    // ここでは指定した時刻帯からUTCへ変換する下の処理だけを使う。
    const m = value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:T|\s)(\d{1,2}):(\d{2})(?::(\d{2}))?/); if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]), hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6] || 0);
    const desired = Date.UTC(y, mo - 1, day, hour, minute, second);
    let utc = desired;
    const zone = String(timeZone || 'Asia/Tokyo');
    for (let i = 0; i < 4; i++) {
      const actual = parts(new Date(utc), zone); if (!actual) return null;
      const actualWall = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
      const delta = desired - actualWall; if (!delta) break; utc += delta;
    }
    const result = new Date(utc); return Number.isNaN(result.getTime()) ? null : result;
  }
  function viewerId(context) {
    if (context?.viewerId != null && String(context.viewerId).trim()) return String(context.viewerId).trim();
    if (typeof context?.resolveViewer === 'function') { const v = context.resolveViewer(); if (v && typeof v.then !== 'function') return String(v.id || v.key || v.accountId || v || '').trim(); }
    return '';
  }
  function userMatches(value, context) {
    const id = viewerId(context); if (!id) return false; const valueId = identity(value); if (valueId) return valueId === id;
    const names = text(value).split(',').map(item => item.trim()).filter(Boolean);
    const candidates = Array.isArray(context?.userCandidates) ? context.userCandidates : [];
    return names.some(name => {
      const matches = candidates.filter(item => text(item) === name && identity(item));
      return matches.length === 1 && identity(matches[0]) === id;
    });
  }
  function _candidateRows() {
    const workspaces = window.MeldexWorkspaces;
    const active = workspaces?.getActiveWorkspace?.();
    const rows = Array.isArray(active?.members) ? active.members : [];
    return rows.map(row => ({ ...row, name: row.name || row.user || row.display || '', id: row.id || row.user_id || row.userId || row.accountId || row.account_id || '' }));
  }
  function getEvaluationContext(options = {}) {
    const link = window.MeldexProfileIdentity?.getLinkState?.() || {};
    const candidates = options.userCandidates || _candidateRows();
    const candidateIds = new Set(candidates.map(identity).filter(Boolean));
    // 認証応答と現在の所属名簿が揃うまで、前回の利用者やリンク情報を本人扱いしない。
    const authenticatedId = _accountResolved && candidateIds.has(_accountCache) ? _accountCache : '';
    const linkedId = String(link.key || '').trim();
    // CloudではDropboxの現在アカウント応答を正本とし、認証完了前のリンク情報を使わない。
    // Desktopの既存プロフィール連携だけは、所属名簿と一致するリンクIDを利用できる。
    const runtime = window.MeldexRuntimeAdapter;
    const pageMode = String(typeof document !== 'undefined' ? (document.body?.dataset?.cloudMode || '') : '').toLowerCase();
    const cloudAuthAvailable = runtime?.isDropboxMode?.() === true
      || runtime?.isBrowserMode?.() === true
      || runtime?.isServerMode?.() === true
      || ['dropbox', 'browser', 'server'].includes(pageMode);
    const linkedCandidate = !cloudAuthAvailable && candidateIds.has(linkedId) ? linkedId : '';
    const viewerId = String(options.viewerId || authenticatedId || linkedCandidate || '').trim();
    const viewerName = String((typeof getUsername === 'function' ? getUsername() : '') || '').trim();
    return {
      now: options.now || new Date(),
      timeZone: options.timeZone || (typeof getMeldexTimeZone === 'function' ? getMeldexTimeZone() : 'Asia/Tokyo'),
      viewerId,
      viewerName,
      viewerResolved: !!viewerId,
      userCandidates: candidates,
      workspaceId: String(window.MeldexWorkspaces?.getActiveId?.() || '').trim(),
    };
  }
  function dateMatches(raw, operator, context) {
    const today = parts(context?.now || new Date(), context?.timeZone), key = dateKey(raw); if (!today || !key) return false;
    if (operator === 'dynamic_today') return key === today.dateKey;
    const wallDate = (year, month, day) => new Date(Date.UTC(year, month - 1, day));
    const base = wallDate(today.year, today.month, today.day), value = wallDate(Number(key.slice(0, 4)), Number(key.slice(5, 7)), Number(key.slice(8, 10))); if (Number.isNaN(value.getTime())) return false;
    if (operator === 'dynamic_this_week') { const mondayOffset = (base.getUTCDay() + 6) % 7, monday = new Date(base); monday.setUTCDate(base.getUTCDate() - mondayOffset); const sunday = new Date(monday); sunday.setUTCDate(monday.getUTCDate() + 6); return value >= monday && value <= sunday; }
    if (operator === 'dynamic_next_7_days') { const end = new Date(base); end.setUTCDate(base.getUTCDate() + 6); return value >= base && value <= end; }
    if (operator === 'dynamic_overdue') { const withTime = dateTime(raw, context?.timeZone); return withTime ? withTime.getTime() < new Date(context?.now || Date.now()).getTime() : value < base; }
    return false;
  }
  function matches(value, filter, context = {}) { const op = String(filter?.operator || ''); if (op === 'dynamic_self') return userMatches(value, context); if (DATE_OPERATORS.has(op)) return dateMatches(value, op, context); return null; }
  function isDynamicOperator(op) { return op === 'dynamic_self' || DATE_OPERATORS.has(op); }
  function operatorsForType(type) { const t = String(type || '').toLowerCase(); if (t === 'user' || t === 'multi-user') return ['dynamic_self']; if (t === 'date' || t === 'datetime') return [...DATE_OPERATORS]; return []; }
  // チャットAIや外部操作入口が使う共通検査。AIから閲覧者ID・別ワークスペースを
  // 指定させず、画面と同じ共有ビューへだけ条件を渡す。
  function validateAiFilterRequest(request, context = {}) {
    const filter = request && typeof request === 'object' ? request : {};
    const op = String(filter.operator || '').trim();
    if (!isDynamicOperator(op)) return { ok: true, filter: { ...filter } };
    if (filter.viewerId || filter.viewer_id || filter.accountId || filter.account_id || filter.memberId || filter.member_id || filter.profileId || filter.profile_id) return { ok: false, reason: '閲覧者は自分として表示時に解決します' };
    if (filter.workspaceId && String(filter.workspaceId) !== String(context.workspaceId || '')) return { ok: false, reason: '現在のワークスペース以外は指定できません' };
    const { viewerId, viewer_id, accountId, account_id, memberId, member_id, profileId, profile_id, workspaceId, ...safe } = filter;
    return { ok: true, filter: { ...safe, value: '', reference: op === 'dynamic_self' ? 'viewer' : 'clock' } };
  }
  function buildAiDynamicFilter(property, operator, context = {}) {
    return validateAiFilterRequest({ property, operator }, context);
  }
  function refreshVisibleView(reason) {
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof window !== 'undefined') {
      clearTimeout(window.__meldexDynamicViewRefreshTimer);
      window.__meldexDynamicViewRefreshTimer = setTimeout(() => {
        try {
          const ctx = typeof _currentPaneState === 'function' ? _currentPaneState() : undefined;
          const filters = typeof getAdvancedFilters === 'function' && typeof state !== 'undefined' && state.currentDbPath
            ? getAdvancedFilters(state.currentDbPath, { ctx }) : [];
          if (filters.some(filter => isDynamicOperator(filter?.operator)) && typeof renderPivot === 'function' && typeof state !== 'undefined' && state.currentDbPath) renderPivot(ctx);
        } catch (error) { console.warn('[Meldex] 動的表示の復帰更新に失敗しました', reason || '', error); }
      }, 0);
    }
    return true;
  }
  if (typeof document !== 'undefined' && typeof window !== 'undefined' && !window.__meldexDynamicViewRefreshInstalled) {
    window.__meldexDynamicViewRefreshInstalled = true;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshVisibleView('visibilitychange'); });
    window.addEventListener('pageshow', () => refreshVisibleView('pageshow'));
    const hydrateAccount = async () => {
      const generation = ++_accountRequestGeneration;
      try {
        _accountResolved = false;
        _accountCache = '';
        const account = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
        if (generation !== _accountRequestGeneration) return;
        const next = String(account?.account_id || account?.accountId || '').trim();
        _accountCache = next;
        _accountResolved = !!next;
        refreshVisibleView('account-resolved');
      } catch (error) {
        if (generation === _accountRequestGeneration) console.warn('[Meldex] Cloud本人情報を判定できません', error);
      }
    };
    window.addEventListener('meldex:workspaces-changed', (event) => {
      const detail = event?.detail || {};
      const activeId = String(detail.activeId || '').trim();
      const currentId = String(window.MeldexWorkspaces?.getActiveId?.() || '').trim();
      // 通常の同一ワークスペース再読込では本人を未確定へ戻さない。
      // 選択変更、または初回・未確定時だけ認証を取り直す。
      if (detail.reason !== 'load' || !_accountResolved || (activeId && activeId !== currentId)) hydrateAccount();
      refreshVisibleView('workspace-changed');
    });
    window.addEventListener('meldex:dropbox-auth-session-changed', () => { hydrateAccount(); refreshVisibleView('account-session-changed'); });
    hydrateAccount();
    window.__meldexDynamicViewRefreshInterval = setInterval(() => refreshVisibleView('clock-boundary'), 60000);
  }
  window.MeldexDynamicViewValues = { matches, isDynamicOperator, operatorsForType, dateKey, getEvaluationContext, validateAiFilterRequest, buildAiDynamicFilter, refreshVisibleView };
})();
