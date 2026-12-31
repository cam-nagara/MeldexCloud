(function () {
  'use strict';

  const TIME_ENTRY_TYPES = Object.freeze(['clock_in', 'clock_out', 'break_start', 'break_end']);

  function fail(message, status = 400, code = '') {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    throw error;
  }

  function strictDate(value) {
    const text = String(value || '');
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) return '';
    const normalized = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).toISOString().slice(0, 10);
    return normalized === text ? text : '';
  }

  function validTimestamp(value) {
    const text = String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(text)) return '';
    if (!strictDate(text.slice(0, 10))) return '';
    return Number.isNaN(Date.parse(text)) ? '' : text;
  }

  function dayOffset(day, offset) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
    if (!match) return '';
    return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + offset)).toISOString().slice(0, 10);
  }

  function sameScope(row, scope) {
    return String(row?.workspace_id || '') === String(scope?.workspace_id || '')
      && String(row?.member_id || '') === String(scope?.member_id || '');
  }

  function state(rows, user, timestamp, scope = null) {
    const day = String(timestamp || '').slice(0, 10);
    const previous = dayOffset(day, -1);
    const targetEpoch = Date.parse(timestamp);
    const latest = (Array.isArray(rows) ? rows : [])
      .filter(row => row.user === user && (!scope || sameScope(row, scope))
        && String(row.timestamp || '').slice(0, 10) >= previous
        && String(row.timestamp || '').slice(0, 10) <= day && TIME_ENTRY_TYPES.includes(row.type)
        && !Number.isNaN(Date.parse(row.timestamp)) && Date.parse(row.timestamp) <= targetEpoch)
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
        || String(a.id || '').localeCompare(String(b.id || ''))).at(-1);
    return ({ clock_in: 'working', break_start: 'away', break_end: 'working', clock_out: 'off' })[latest?.type] || 'initial';
  }

  function assertNormalAction(rows, user, type, timestamp, now = Date.now(), scope = null) {
    if (Math.abs(now - Date.parse(timestamp)) > 5 * 60 * 1000) {
      fail('打刻時刻が現在時刻から離れています。時刻設定を確認してください', 400, 'CLOCK_TIMESTAMP_OUT_OF_RANGE');
    }
    const allowed = { initial: ['clock_in'], working: ['clock_out', 'break_start'], away: ['break_end'], off: ['clock_in'] };
    if (!allowed[state(rows, user, timestamp, scope)].includes(type)) {
      fail('現在の勤務状態ではこの打刻はできません', 409, 'CLOCK_STATE_CONFLICT');
    }
  }

  function affectedTargets(...entries) {
    const targets = new Map();
    entries.filter(Boolean).forEach((entry) => {
      const user = String(entry.user || '');
      const workspace_id = String(entry.workspace_id || '');
      const member_id = String(entry.member_id || '');
      const day = String(entry.timestamp || '').slice(0, 10);
      if (!user || !strictDate(day)) return;
      [day, dayOffset(day, -1)].forEach((candidate) => {
        if (candidate) targets.set(`${workspace_id}\u0000${member_id}\u0000${user}\u0000${candidate}`,
          { user, day: candidate, workspace_id, member_id });
      });
    });
    return [...targets.values()];
  }

  const activeCalendarLeases = new WeakMap();
  const LEASE_PROVIDER_ORIGINAL = Symbol.for('meldex.lease.originalProvider');

  // 同じ画面の中の別々の更新（既定カレンダーの作成と表示の保存など）が同時に共有の更新ロックを取ると、
  // 互いのロックを奪い合って両方とも「更新ロックを失いました」で失敗していた（M-014 スケジュール網羅、Cloud版の初回起動で発見）。
  // 同じ保存先への更新は、この画面の中では順番に行う。入れ子の呼び出しで待ち続けないよう、待つのは最大30秒まで。
  const calendarLeaseQueues = new WeakMap();
  const pendingCalendarReleases = new WeakMap();
  const PAGE_LEASE_TOKEN = globalThis.crypto?.randomUUID ? 'calendar-page-' + globalThis.crypto.randomUUID() : `calendar-page-${Date.now()}-${Math.random()}`;

  function calendarReleaseScope() {
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    return JSON.stringify([state.accountId || state.account_id || '', state.securityScopeId || state.security_scope_id || '',
      state.path || state.folder || '', window.MeldexWorkspaces?.getActiveId?.() || '',
      window.MeldexRuntimeAdapter?.getMode?.() || '']);
  }

  function rememberCalendarRelease(provider, scope, lease, holderId) {
    const key = provider?.[LEASE_PROVIDER_ORIGINAL] || provider;
    let scopes = pendingCalendarReleases.get(key);
    if (!scopes) pendingCalendarReleases.set(key, scopes = new Map());
    const jobs = scopes.get(scope) || [];
    jobs.push({ provider, path: lease.path, token: PAGE_LEASE_TOKEN, holderId });
    scopes.set(scope, jobs);
  }

  async function releasePendingCalendarLeases(provider) {
    const key = provider?.[LEASE_PROVIDER_ORIGINAL] || provider;
    const scopes = key && pendingCalendarReleases.get(key), scope = calendarReleaseScope();
    const jobs = scopes?.get(scope);
    if (!jobs?.length) return;
    for (const job of [...jobs]) {
      try {
        // 同時に待つ呼出元も同じ解放を待つ。終了した操作の保持者だけを指定する。
        job.promise ||= Promise.resolve().then(() => window.MeldexActiveLockStore.release(job.provider, job.path, job.token, job.holderId));
        await job.promise;
        const index = jobs.indexOf(job);
        if (index >= 0) jobs.splice(index, 1);
      } finally { job.promise = null; }
    }
    if (!jobs.length) scopes.delete(scope);
  }

  async function waitForCalendarIdle(provider) {
    const key = (provider && provider[LEASE_PROVIDER_ORIGINAL]) || provider;
    let pending;
    do {
      pending = key && calendarLeaseQueues.get(key);
      if (pending) await pending;
    } while (pending !== (key && calendarLeaseQueues.get(key)));
    await releasePendingCalendarLeases(provider);
  }

  async function withCalendarLease(provider, operation, context = null) {
    const active = activeCalendarLeases.get(provider);
    if (context?.token && active?.token === context.token) return operation(active.context);
    const key = (provider && provider[LEASE_PROVIDER_ORIGINAL]) || provider;
    // ロックの中で渡された保存先（guardProvider の写し）からの呼び出しは、今のロックの中の入れ子なので待たない。
    if (active && key !== provider) return operation(active.context);
    const previous = (key && calendarLeaseQueues.get(key)) || Promise.resolve();
    let releaseTurn = () => {};
    const turn = new Promise(resolve => { releaseTurn = resolve; });
    if (key) calendarLeaseQueues.set(key, previous.then(() => turn, () => turn));
    let timer = null;
    const waited = await Promise.race([
      previous.then(() => 'turn', () => 'turn'),
      new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 30000); }),
    ]);
    clearTimeout(timer);
    if (waited === 'timeout') {
      releaseTurn();
      fail('カレンダーは別の更新の途中です。少し待ってから再試行してください', 409, 'calendar_lease_conflict');
    }
    try {
      await releasePendingCalendarLeases(provider);
      return await withCalendarLeaseNow(provider, operation, context);
    } finally {
      releaseTurn();
    }
  }

  async function withCalendarLeaseNow(provider, operation, context = null) {
    const releaseScope = calendarReleaseScope();
    const store = window.MeldexActiveLockStore;
    if (!store?.acquire || !store?.release || !store?.heartbeat) {
      fail('共有カレンダーの更新ロックを利用できません。再読み込みしてから再試行してください', 503, 'CALENDAR_LOCK_UNAVAILABLE');
    }
    const active = activeCalendarLeases.get(provider);
    if (context?.token && active?.token === context.token) return operation(active.context);
    const token = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `calendar-${Date.now()}-${Math.random()}`;
    const holderId = `calendar-mutation:${token}`;
    const lease = {
      // ロックの持ち主は、この画面で1つ（PAGE_LEASE_TOKEN）。更新ごとに新しい持ち主を作ると、Dropbox の持ち主ごとの
      // ロックの記録が解放後も残って増え続け、以後のロックの読み書きが全部の記録を読むため、1回の保存が数百回の通信になっていた
      // （M-014 スケジュール網羅の Cloud版で発見: 数分で43個・約4,400回の読み込み）。更新ごとの区別は holder_id で行う。
      path: 'カレンダー', token: PAGE_LEASE_TOKEN, holder_id: holderId, locked_by: 'カレンダー更新',
      device_label: 'カレンダー', kind: 'calendar-mutation', include_descendants: true, lease_seconds: 300,
    };
    await store.acquire(provider, lease);
    let leaseLost = null;
    let heartbeatPromise = null;
    const lostError = cause => {
      const error = new Error('共有カレンダーの更新ロックを失いました。変更を保存せず再読み込みしてください');
      error.status = 409;
      error.code = 'CALENDAR_LEASE_LOST';
      if (cause) error.cause = cause;
      return error;
    };
    const renew = async () => {
      if (leaseLost) throw leaseLost;
      if (!heartbeatPromise) {
        heartbeatPromise = Promise.resolve(store.heartbeat(provider, lease))
          .catch(error => { leaseLost = lostError(error); throw leaseLost; })
          .finally(() => { heartbeatPromise = null; });
      }
      return heartbeatPromise;
    };
    const assertOwned = async () => {
      if (leaseLost) throw leaseLost;
      await renew();
      if (leaseLost) throw leaseLost;
    };
    const guardedProviders = new WeakMap();
    const guardedAliases = new Set();
    let leaseState = null;
    const guardProvider = target => {
      if (!target || typeof target !== 'object') return target;
      if (guardedAliases.has(target)) return target;
      if (guardedProviders.has(target)) return guardedProviders.get(target);
      const guarded = new Proxy(target, {
        get(object, property) {
          if (property === LEASE_PROVIDER_ORIGINAL) return object[LEASE_PROVIDER_ORIGINAL] || object;
          const value = Reflect.get(object, property, object);
          if (typeof value !== 'function') return value;
          if (!/^(?:write|upload|put|create|copy|remove|delete|move|rename)/u.test(String(property))) return value.bind(object);
          return async (...args) => { await assertOwned(); return value.apply(object, args); };
        },
      });
      guardedProviders.set(target, guarded);
      guardedAliases.add(guarded);
      if (leaseState) activeCalendarLeases.set(guarded, leaseState);
      return guarded;
    };
    const publicContext = Object.freeze({ token, holderId, assertOwned, guardProvider });
    leaseState = { token, context: publicContext };
    activeCalendarLeases.set(provider, leaseState);
    const heartbeat = setInterval(() => {
      renew().catch(error => {
        console.warn('[Calendar] 共有更新ロックの延長に失敗しました', error);
      });
    }, 60000);
    try {
      const result = await operation(publicContext);
      await assertOwned();
      return result;
    } finally {
      clearInterval(heartbeat);
      if (activeCalendarLeases.get(provider)?.token === token) activeCalendarLeases.delete(provider);
      guardedAliases.forEach(alias => {
        if (activeCalendarLeases.get(alias)?.token === token) activeCalendarLeases.delete(alias);
      });
      try { await store.release(provider, lease.path, PAGE_LEASE_TOKEN, holderId); }
      catch (error) {
        rememberCalendarRelease(provider, releaseScope, lease, holderId);
        console.warn('[Calendar] 共有更新ロックの解放に失敗しました', error);
      }
    }
  }

  function csvCell(value) {
    let text = value == null ? '' : String(value);
    if (/^\s*[=+\-@\t\r\n]/.test(text)) text = "'" + text;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function csvText(rows) {
    return '\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
  }

  function sessions(entries, startDay, endDay) {
    const byUser = new Map();
    (Array.isArray(entries) ? entries : []).forEach((raw) => {
      const timestamp = validTimestamp(raw?.timestamp);
      if (!timestamp || !TIME_ENTRY_TYPES.includes(raw?.type)) return;
      const user = String(raw?.user || '');
      if (!byUser.has(user)) byUser.set(user, []);
      byUser.get(user).push({ ...raw, timestamp, epoch: Date.parse(timestamp) });
    });
    const result = [];
    for (const [user, records] of byUser) {
      records.sort((a, b) => a.epoch - b.epoch || String(a.id || '').localeCompare(String(b.id || '')));
      let active = null;
      let breakStart = null;
      for (const record of records) {
        if (record.type === 'clock_in') {
          if (active) continue;
          active = { user, day: record.timestamp.slice(0, 10), clockIn: record, clockOut: null,
            breaks: [], events: [record], notes: [String(record.note || '')] };
          breakStart = null;
        } else if (!active) {
          continue;
        } else if (record.type === 'break_start' && !breakStart) {
          active.events.push(record); active.notes.push(String(record.note || '')); breakStart = record;
        } else if (record.type === 'break_end' && breakStart && record.epoch >= breakStart.epoch) {
          active.events.push(record); active.notes.push(String(record.note || ''));
          active.breaks.push([breakStart, record]); breakStart = null;
        } else if (record.type === 'clock_out' && record.epoch >= active.clockIn.epoch) {
          active.events.push(record); active.notes.push(String(record.note || ''));
          if (breakStart && record.epoch >= breakStart.epoch) active.breaks.push([breakStart, record]);
          active.clockOut = record;
          if (active.day >= startDay && active.day <= endDay) result.push(active);
          active = null; breakStart = null;
        }
      }
      if (active && active.day >= startDay && active.day <= endDay) result.push(active);
    }
    return result.sort((a, b) => a.user.localeCompare(b.user) || a.clockIn.epoch - b.clockIn.epoch);
  }

  function dailyAttendance(attendanceSessions) {
    const daily = new Map();
    attendanceSessions.forEach((session) => {
      const key = `${session.user}\u0000${session.day}`;
      const info = daily.get(key) || { clockIns: [], clockOuts: [], breakStarts: [], breakEnds: [], breakMinutes: 0, workSeconds: 0, notes: [] };
      info.clockIns.push(session.clockIn.timestamp.slice(11, 16));
      if (session.clockOut) {
        info.clockOuts.push(session.clockOut.timestamp.slice(11, 16));
        const breakSeconds = session.breaks.reduce((total, pair) => total + (pair[1].epoch - pair[0].epoch) / 1000, 0);
        info.workSeconds += Math.max(0, (session.clockOut.epoch - session.clockIn.epoch) / 1000 - breakSeconds);
      }
      session.breaks.forEach(([begin, finish]) => {
        info.breakStarts.push(begin.timestamp.slice(11, 16)); info.breakEnds.push(finish.timestamp.slice(11, 16));
        info.breakMinutes += Math.max(0, Math.floor((finish.epoch - begin.epoch) / 60000));
      });
      info.notes.push(...session.notes.filter(Boolean));
      daily.set(key, info);
    });
    return daily;
  }

  function intervalMaps(entries) {
    const workMap = {};
    const breakMap = {};
    sessions(entries, '0001-01-01', '9999-12-31').forEach((session) => {
      workMap[session.user] = workMap[session.user] || [];
      workMap[session.user].push({
        start: session.clockIn.timestamp,
        end: session.clockOut ? session.clockOut.timestamp : null,
      });
      session.breaks.forEach(([begin, finish]) => {
        breakMap[session.user] = breakMap[session.user] || [];
        const interval = { start: begin.timestamp, end: finish.timestamp };
        if (finish.type === 'clock_out') {
          interval.incomplete = true;
          interval.quality_reason = '離席復帰打刻がありません';
        }
        breakMap[session.user].push(interval);
      });
    });
    const grouped = new Map();
    (Array.isArray(entries) ? entries : []).forEach((raw) => {
      const timestamp = validTimestamp(raw?.timestamp);
      if (!timestamp || !TIME_ENTRY_TYPES.includes(raw?.type)) return;
      const user = String(raw?.user || '');
      if (!grouped.has(user)) grouped.set(user, []);
      grouped.get(user).push({ ...raw, timestamp, epoch: Date.parse(timestamp) });
    });
    for (const [user, rows] of grouped.entries()) {
      let stateValue = 'off';
      const reasons = [];
      rows.sort((a, b) => a.epoch - b.epoch || String(a.id || '').localeCompare(String(b.id || ''))).forEach((row) => {
        if (row.type === 'clock_in' && stateValue === 'off') stateValue = 'working';
        else if (row.type === 'break_start' && stateValue === 'working') stateValue = 'away';
        else if (row.type === 'break_end' && stateValue === 'away') stateValue = 'working';
        else if (row.type === 'clock_out' && ['working', 'away'].includes(stateValue)) stateValue = 'off';
        else reasons.push(`打刻順序が競合しています: ${String(row.id || row.type)}`);
      });
      if (!reasons.length) continue;
      workMap[user] = workMap[user] || [{ start: null, end: null }];
      workMap[user].forEach((interval) => {
        interval.quality_status = 'conflict';
        interval.quality_reasons = [...new Set(reasons)];
      });
    }
    return { workMap, breakMap };
  }

  function validateCsvQuery(dateFrom, dateTo, format) {
    const startDay = strictDate(dateFrom);
    const endDay = strictDate(dateTo);
    if (!['generic', 'smaregi', 'moneyforward'].includes(format)) {
      fail('format は generic / smaregi / moneyforward のいずれかを指定してください', 400, 'INVALID_CSV_FORMAT');
    }
    if (!startDay || !endDay) fail('date_from と date_to は必須です', 400, 'INVALID_CSV_DATE');
    if (endDay < startDay) fail('date_to は date_from 以降を指定してください', 400, 'INVALID_CSV_RANGE');
    if ((Date.parse(endDay + 'T00:00:00Z') - Date.parse(startDay + 'T00:00:00Z')) / 86400000 + 1 > 366) {
      fail('出力期間は最大366日です', 400, 'CSV_RANGE_TOO_LARGE');
    }
    return { startDay, endDay };
  }

  function buildCsv(entries, shifts, startDay, endDay, format) {
    const attendanceSessions = sessions(entries, startDay, endDay);
    const rows = [];
    if (format === 'moneyforward') {
      rows.push(['従業員番号', '姓', '名', '打刻所属日', '打刻日', '打刻時刻', '打刻種別']);
      const labels = { clock_in: '出勤', clock_out: '退勤', break_start: '休憩開始', break_end: '休憩終了' };
      attendanceSessions.forEach((session) => {
        const names = session.user.trim().split(/\s+/, 2);
        session.events.forEach(event => rows.push([session.user, names[0] || '', names[1] || '', session.day.replace(/-/g, '/'),
          event.timestamp.slice(0, 10).replace(/-/g, '/'), event.timestamp.slice(11, 16), labels[event.type]]));
      });
    } else {
      rows.push(format === 'smaregi'
        ? ['従業員名', '日付', 'シフト区分', 'シフト開始', 'シフト終了', '出勤時刻', '退勤時刻', '離席時間(分)', '実労働時間(h)', '備考']
        : ['従業員名', '日付', 'シフト区分', 'シフト開始', 'シフト終了', '出勤時刻', '退勤時刻', '離席', '復帰', '離席時間(分)', '実労働時間(h)', '備考']);
      const daily = dailyAttendance(attendanceSessions);
      const shiftMap = new Map();
      shifts.forEach((shift) => {
        const key = `${String(shift.user || '')}\u0000${String(shift.date || '')}`;
        if (!shiftMap.has(key)) shiftMap.set(key, []);
        shiftMap.get(key).push(shift);
      });
      const keys = [...new Set([...daily.keys(), ...shiftMap.keys()])].sort();
      keys.forEach((key) => {
        const [user, day] = key.split('\u0000');
        const dayShifts = (shiftMap.get(key) || [{}]).sort((a, b) => String(a.start_time || '').localeCompare(String(b.start_time || '')));
        dayShifts.forEach((shift, index) => {
          const actual = index === 0 ? daily.get(key) : null;
          const common = [user, day, shift.type || '', shift.start_time || '', shift.end_time || '',
            (actual?.clockIns || []).join(','), (actual?.clockOuts || []).join(',')];
          const hours = actual ? (actual.workSeconds / 3600).toFixed(2) : '';
          const notes = (actual?.notes || []).join('; ');
          rows.push(format === 'smaregi'
            ? common.concat([actual?.breakMinutes ?? '', hours, notes])
            : common.concat([(actual?.breakStarts || []).join(','), (actual?.breakEnds || []).join(','), actual?.breakMinutes ?? '', hours, notes]));
        });
      });
    }
    return csvText(rows);
  }

  function createMutationService(deps) {
    const { readStore, writeStore, deriveEvent, randomId, nowIso } = deps;
    const scopeForUser = typeof deps.scopeForUser === 'function' ? deps.scopeForUser : (() => ({ workspace_id: '', member_id: '' }));
    const targetKey = target => [String(target.workspace_id || ''), String(target.member_id || ''), String(target.user || '')].join('\u0000');
    const eventId = target => {
      if (!target.workspace_id && !target.member_id) return `attendance:${target.user}:${target.day}`;
      return `attendance:${encodeURIComponent(target.workspace_id || '')}:${encodeURIComponent(target.member_id || target.user)}:${target.day}`;
    };

    async function ensureCalendars(targets) {
      const calendars = await readStore('calendars');
      let changed = false;
      const byUser = new Map();
      for (const target of targets) {
        const { user } = target;
        const key = targetKey(target);
        if (byUser.has(key)) continue;
        const scope = { ...(scopeForUser(user) || {}), ...target };
        let calendar = calendars.find(row => row.source === 'attendance' && row.user === user
          && String(row.workspace_id || '') === String(scope.workspace_id || '')
          && String(row.member_id || '') === String(scope.member_id || ''));
        if (!calendar) {
          const now = nowIso();
          calendar = { id: randomId('attendance-cal'), name: `実績: ${user}`, color: '#6a9955', user,
            source: 'attendance', visible: 1, sort_order: 0, folder: '実績カレンダー', edit_role: 'admin',
            workspace_id: String(scope.workspace_id || ''), member_id: String(scope.member_id || ''), created: now, modified: now };
          calendars.push(calendar);
          changed = true;
        }
        byUser.set(key, calendar.id);
      }
      if (changed) await writeStore('calendars', calendars);
      return byUser;
    }

    async function sync(timeRows, targets) {
      if (!targets.length) return;
      const events = await readStore('events');
      for (const target of targets) {
        const existing = events.find(row => row.id === eventId(target));
        if (existing && existing.calendar_source !== 'attendance') {
          fail('勤怠由来予定IDが通常予定と衝突しています', 409, 'ATTENDANCE_EVENT_COLLISION');
        }
      }
      const calendarIds = await ensureCalendars(targets);
      for (const target of targets) {
        const { user, day } = target;
        const id = eventId(target);
        const index = events.findIndex(row => row.id === id);
        const existing = index >= 0 ? events[index] : null;
        const scope = { ...(scopeForUser(user) || {}), ...target };
        const derived = deriveEvent(timeRows, user, day, existing, scope);
        if (derived) {
          derived.id = id;
          derived.calendar_id = calendarIds.get(targetKey(target)) || existing?.calendar_id || '';
          derived.color_override = null;
          derived.workspace_id = String(scope.workspace_id || existing?.workspace_id || '');
          derived.member_id = String(scope.member_id || existing?.member_id || '');
          if (index >= 0) events[index] = derived;
          else events.push(derived);
        } else if (index >= 0) {
          events.splice(index, 1);
        }
      }
      await writeStore('events', events);
    }

    async function snapshot(storeNames) {
      const result = {};
      for (const name of storeNames) result[name] = await readStore(name);
      return result;
    }

    async function restore(original, storeNames) {
      const writeErrors = [];
      for (const name of storeNames) {
        try {
          const current = await readStore(name);
          if (JSON.stringify(current) !== JSON.stringify(original[name])) await writeStore(name, original[name]);
        } catch (error) {
          writeErrors.push(`${name}: ${error?.message || error}`);
        }
      }
      const mismatches = [];
      for (const name of storeNames) {
        try {
          if (JSON.stringify(await readStore(name)) !== JSON.stringify(original[name])) mismatches.push(name);
        } catch (error) {
          mismatches.push(`${name}(確認失敗: ${error?.message || error})`);
        }
      }
      if (mismatches.length) {
        throw new Error(`復元後も不一致: ${mismatches.join(', ')}${writeErrors.length ? ` / 保存エラー: ${writeErrors.join('; ')}` : ''}`);
      }
    }

    async function runStores(storeNames, mutation, failureCode, failureLabel) {
      const original = await snapshot(storeNames);
      try {
        return await mutation(JSON.parse(JSON.stringify(original)));
      } catch (originalError) {
        try {
          await restore(original, storeNames);
        } catch (restoreError) {
          fail(
            `${failureLabel}に失敗し、原状復帰にも失敗しました（元のエラー: ${originalError?.message || originalError} / 復元エラー: ${restoreError?.message || restoreError}）`,
            500,
            failureCode,
          );
        }
        throw originalError;
      }
    }

    const run = mutation => runStores(
      ['calendars', 'events', 'time'], mutation, 'ATTENDANCE_ROLLBACK_FAILED', '勤怠保存',
    );
    const runShift = mutation => runStores(
      ['calendars', 'events', 'shifts'], mutation, 'SHIFT_ROLLBACK_FAILED', 'シフト保存',
    );
    return Object.freeze({ run, runShift, sync });
  }

  window.MeldexCloudCalendarAttendance = Object.freeze({
    TIME_ENTRY_TYPES, strictDate, validTimestamp, dayOffset, state, assertNormalAction, affectedTargets,
    validateCsvQuery, buildCsv, intervalMaps, createMutationService,
  });
  window.MeldexCloudCalendarLease = Object.freeze({ withLease: withCalendarLease, waitIdle: waitForCalendarIdle });
})();
/* Shared calendar history engine and browser-local active /cal/* adapter. */
(function () {
  'use strict';

  const internals = window.__MeldexPwaDataAccessInternals;
  const handlers = window.__MeldexPwaDataAccessExtensions;
  if (!internals || !Array.isArray(handlers)) return;

  const { NOT_HANDLED } = internals;
  const STORE_KEY = 'meldex-cloud-calendar-store-v1';
  const LEASE_KEY = 'meldex-cloud-calendar-lease-v1';
  const LEASE_DURATION_MS = 5000;
  const LEASE_HEARTBEAT_MS = 1000;
  const HISTORY_LIMIT = 30;
  const STORE_NAMES = Object.freeze({ event: 'events', todo: 'tasks', shift: 'shifts' });
  let localQueue = Promise.resolve();

  function httpError(status, message, code) {
    const error = new Error(message);
    error.status = status;
    error.code = code || `HTTP_${status}`;
    return error;
  }

  function stableJson(value) {
    if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
  }

  async function revision(value) {
    const bytes = new TextEncoder().encode(stableJson(value ?? null));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function createHistoryEngine(options) {
    const names = options.names || STORE_NAMES;
    const fail = (message, status, code) => { throw options.error(message, status, code); };
    const context = async (kind, itemId) => {
      const storeName = names[kind];
      if (!storeName) fail('履歴対象の種類が不正です', 400, 'CALENDAR_HISTORY_KIND_INVALID');
      const rows = await options.read(storeName);
      const current = rows.find(row => String(row?.id) === String(itemId)) || null;
      const allVersions = await options.read(options.historyStore);
      const versions = allVersions.filter(row => row?.itemKind === kind && String(row?.itemId) === String(itemId));
      const authorizationSnapshot = current || versions.find(row => row?.snapshot)?.snapshot || null;
      if (!authorizationSnapshot) fail('対象が見つかりません', 404, 'CALENDAR_HISTORY_TARGET_NOT_FOUND');
      if (!(await options.canAccess(kind, authorizationSnapshot))) {
        fail('この項目の履歴を操作する権限がありません', 403, 'CALENDAR_HISTORY_FORBIDDEN');
      }
      return { storeName, rows, current, allVersions, versions };
    };
    const verified = async (ctx, versionId) => {
      const saved = ctx.versions.find(row => String(row?.versionId) === String(versionId));
      if (!saved) fail('指定した版がありません', 404, 'CALENDAR_HISTORY_VERSION_NOT_FOUND');
      if (await revision(saved.snapshot ?? null) !== String(saved.sourceRevision || '')) {
        fail('保存版の整合性を確認できません', 409, 'CALENDAR_HISTORY_TAMPERED');
      }
      return saved;
    };
    const capture = async (kind, itemId, snapshot, label) => {
      const all = await options.read(options.historyStore);
      const sourceRevision = await revision(snapshot);
      const matching = all.filter(row => row?.itemKind === kind && String(row?.itemId) === String(itemId));
      if (matching[0]?.sourceRevision === sourceRevision) return matching[0].versionId;
      const record = {
        versionId: randomId('calv'), itemKind: kind, itemId: String(itemId), sourceRevision,
        snapshot: clone(snapshot), label: String(label || '変更前'), actor: options.actor(), createdAt: new Date().toISOString(),
      };
      const others = all.filter(row => row?.itemKind !== kind || String(row?.itemId) !== String(itemId));
      await options.write(options.historyStore, [record, ...matching.slice(0, options.limit - 1), ...others]);
      return record.versionId;
    };
    const compensated = async (storeNames, operation) => {
      const uniqueNames = [...new Set(storeNames)];
      const checkpoints = new Map();
      for (const name of uniqueNames) checkpoints.set(name, await options.read(name));
      try { return await operation(); }
      catch (error) {
        try {
          for (const name of uniqueNames) await options.write(name, checkpoints.get(name));
        } catch (rollbackError) {
          const result = options.error(
            `カレンダー更新の失敗後に復旧できません。元のエラー: ${error?.message || error}; 復元エラー: ${rollbackError?.message || rollbackError}`,
            503, 'CALENDAR_COMPENSATION_FAILED',
          );
          result.cause = rollbackError;
          throw result;
        }
        throw error;
      }
    };
    return Object.freeze({
      revision,
      capture,
      compensated,
      async list(kind, itemId) {
        const ctx = await context(kind, itemId);
        return {
          itemKind: kind, itemId: String(itemId), currentRevision: await revision(ctx.current), current: clone(ctx.current),
          versions: ctx.versions.map(({ snapshot, ...row }) => ({ ...row, deleted: snapshot == null })),
        };
      },
      async compare(kind, itemId, versionId) {
        const ctx = await context(kind, itemId); const saved = await verified(ctx, versionId);
        if (saved.snapshot && !(await options.canAccess(kind, saved.snapshot))) {
          fail('この保存版を表示する権限がありません', 403, 'CALENDAR_HISTORY_VERSION_FORBIDDEN');
        }
        const keys = [...new Set([...Object.keys(saved.snapshot || {}), ...Object.keys(ctx.current || {})])].sort();
        return {
          itemKind: kind, itemId: String(itemId), versionId: saved.versionId,
          currentRevision: await revision(ctx.current), version: clone(saved.snapshot), current: clone(ctx.current),
          changes: keys.filter(key => stableJson(saved.snapshot?.[key]) !== stableJson(ctx.current?.[key])).map(field => ({
            field, versionValue: saved.snapshot?.[field], currentValue: ctx.current?.[field],
          })),
        };
      },
      async restore(kind, itemId, versionId, expectedRevision, apply) {
        const ctx = await context(kind, itemId); const saved = await verified(ctx, versionId);
        if (saved.snapshot && !(await options.canAccess(kind, saved.snapshot))) {
          fail('この保存版を復元する権限がありません', 403, 'CALENDAR_HISTORY_VERSION_FORBIDDEN');
        }
        if (await revision(ctx.current) !== String(expectedRevision || '')) {
          fail('表示後に項目が変更されたため復元を中止しました', 409, 'CALENDAR_HISTORY_REVISION_CONFLICT');
        }
        const desired = clone(saved.snapshot);
        if (desired && String(desired.id || '') !== String(itemId)) {
          fail('保存版の対象IDが一致しません', 409, 'CALENDAR_HISTORY_ID_MISMATCH');
        }
        return compensated(options.compensationStores(kind, ctx.storeName), async () => {
          await capture(kind, itemId, ctx.current, '復元前');
          await apply({ ...ctx, desired });
          return { ok: true, itemKind: kind, itemId: String(itemId), item: desired,
            revision: await revision(desired), reload: { itemKind: kind, itemId: String(itemId) } };
        });
      },
    });
  }

  function emptyDocument() {
    return {
      schemaVersion: 1,
      stores: { calendars: [], events: [], tasks: [], time: [], shifts: [], 'schedule-templates': [] },
      versions: [],
      calendarVisibility: {},
    };
  }

  function readDocument() {
    let parsed;
    try {
      const raw = localStorage.getItem(STORE_KEY);
      parsed = raw ? JSON.parse(raw) : emptyDocument();
    } catch {
      throw httpError(409, '保存されているカレンダーの整合性を確認できません', 'CALENDAR_STORE_TAMPERED');
    }
    if (!parsed || parsed.schemaVersion !== 1 || !parsed.stores || !Array.isArray(parsed.versions)) {
      throw httpError(409, '保存されているカレンダーの形式が不正です', 'CALENDAR_STORE_INVALID');
    }
    for (const name of Object.keys(emptyDocument().stores)) {
      if (!Array.isArray(parsed.stores[name])) parsed.stores[name] = [];
    }
    if (!parsed.calendarVisibility || typeof parsed.calendarVisibility !== 'object' || Array.isArray(parsed.calendarVisibility)) {
      parsed.calendarVisibility = {};
    }
    let colorMigrated = false;
    parsed.stores.events = parsed.stores.events.map(row => {
      if (Object.prototype.hasOwnProperty.call(row || {}, 'color_override')) return row;
      colorMigrated = true;
      const normalized = normalizedEventColor(parsed, row);
      delete normalized.uses_calendar_color;
      return normalized;
    });
    if (colorMigrated) writeDocument(parsed);
    return parsed;
  }

  function calendarVisibilityKey(calendarId) {
    return [activeWorkspaceId(), actor(), String(calendarId || '')].map(encodeURIComponent).join('|');
  }

  function calendarWithVisibility(doc, row) {
    const result = clone(row);
    const saved = doc.calendarVisibility?.[calendarVisibilityKey(row?.id)];
    result.visible = saved == null ? 1 : (saved ? 1 : 0);
    return result;
  }

  function setCalendarVisibility(doc, calendarId, visible) {
    if (!doc.calendarVisibility || typeof doc.calendarVisibility !== 'object') doc.calendarVisibility = {};
    doc.calendarVisibility[calendarVisibilityKey(calendarId)] = visible ? 1 : 0;
  }

  function writeDocument(documentValue) {
    const serialized = JSON.stringify(documentValue);
    try {
      localStorage.setItem(STORE_KEY, serialized);
      if (localStorage.getItem(STORE_KEY) !== serialized) throw new Error('write verification failed');
    } catch {
      throw httpError(507, 'カレンダーを端末へ保存できません。空き容量とブラウザの保存許可を確認してください', 'CALENDAR_STORAGE_FAILED');
    }
  }

  function actor() {
    try {
      if (typeof getUsername === 'function') return String(getUsername() || 'anonymous').trim() || 'anonymous';
      return String(JSON.parse(localStorage.getItem('meldex-user') || '{}').name || 'anonymous').trim() || 'anonymous';
    } catch {
      return 'anonymous';
    }
  }

  function role() {
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    return { access: String(state.access || state.role || '').toLowerCase(), isOwner: state.isOwner === true };
  }

  function isAdmin() {
    const current = role();
    return current.isOwner || ['admin', 'owner'].includes(current.access);
  }

  function activeWorkspaceId() {
    return String(window.MeldexWorkspaces?.getActiveId?.() || 'cloud-local-workspace');
  }

  function activeMemberId(user, explicit = '') {
    if (String(explicit || '').trim()) return String(explicit).trim();
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    const members = state.members || state.workspace?.members || [];
    const member = Array.isArray(members)
      ? members.find(item => String(item?.name || item?.user || '') === String(user || '')) : null;
    return String(member?.id || member?.member_id || (activeWorkspaceId() && user ? `${activeWorkspaceId()}::${user}` : ''));
  }

  function rowInActiveWorkspace(row) {
    const value = String(row?.workspace_id || '');
    return !value || value === activeWorkspaceId();
  }

  function assertWritable() {
    if (role().access === 'viewer' || document.body?.dataset?.cloudReadonly === '1') {
      throw httpError(403, '閲覧専用モードではカレンダーを変更できません', 'CALENDAR_READ_ONLY');
    }
  }

  function randomId(prefix) {
    if (crypto.randomUUID) return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return `${prefix}_` + [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function canOwn(row, fields) {
    return isAdmin() || fields.some(field => String(row?.[field] || '') === actor());
  }

  function eventMembers(row) {
    let members = row?.members;
    try { if (typeof members === 'string') members = JSON.parse(members); } catch { members = []; }
    return Array.isArray(members) ? members.map(String) : [];
  }

  function canAccessCalendar(row) {
    return canOwn(row, ['user']) || eventMembers(row).includes(actor());
  }

  function canEditEvent(doc, row) {
    if (canOwn(row, ['user', 'creator']) || eventMembers(row).includes(actor())) return true;
    const calendar = doc.stores.calendars.find(item => String(item.id) === String(row?.calendar_id || ''));
    return !!calendar && (canOwn(calendar, ['user']) || (calendar.edit_role === 'editor' && role().access === 'editor'));
  }

  function calendarForEvent(doc, row) {
    return doc.stores.calendars.find(item => String(item.id) === String(row?.calendar_id || '')) || null;
  }

  function isGeneratedEvent(row) {
    return ['attendance', 'shift', 'shift-break', 'production-task'].includes(String(row?.calendar_source || ''))
      || String(row?.id || '').startsWith('shift:') || String(row?.id || '').startsWith('att:');
  }

  function normalizedEventColor(doc, value) {
    const row = clone(value || {});
    const calendar = calendarForEvent(doc, row);
    const legacyColor = String(row.color || '').trim();
    let override;
    if (Object.prototype.hasOwnProperty.call(row, 'color_override')) {
      override = String(row.color_override || '').trim();
    } else {
      const generated = ['attendance', 'shift', 'shift-break', 'production-task'].includes(String(row.calendar_source || ''));
      const calendarColor = String(calendar?.color || '').trim();
      override = !generated && legacyColor && (!calendarColor || legacyColor !== calendarColor) ? legacyColor : '';
    }
    row.color_override = override || null;
    row.uses_calendar_color = !override;
    row.color = override || String(calendar?.color || '').trim() || legacyColor || '#569cd6';
    return row;
  }

  function normalizeEventColorForWrite(doc, row, previous = null) {
    const output = row;
    const hasOverride = Object.prototype.hasOwnProperty.call(output, 'color_override');
    if (hasOverride) {
      const override = String(output.color_override || '').trim();
      output.color_override = override || null;
      return output;
    }
    if (!Object.prototype.hasOwnProperty.call(output, 'color')) {
      if (previous && Object.prototype.hasOwnProperty.call(previous, 'color_override')) {
        output.color_override = previous.color_override;
      } else if (!previous) {
        output.color_override = null;
      }
      return output;
    }
    const calendar = calendarForEvent(doc, { ...previous, ...output });
    const incoming = String(output.color || '').trim();
    const calendarColor = String(calendar?.color || '').trim();
    output.color_override = !incoming || (calendarColor && incoming === calendarColor) ? null : incoming;
    return output;
  }

  async function matchesExpectedRevision(doc, kind, row, expected) {
    if (!expected) return true;
    if (expected === await revision(row)) return true;
    return kind === 'event' && expected === await revision(normalizedEventColor(doc, row));
  }

  function canAccess(doc, kind, row) {
    if (!row) return false;
    if (!rowInActiveWorkspace(row)) return false;
    if (kind === 'event') return canEditEvent(doc, row);
    if (kind === 'todo') return canOwn(row, ['user', 'assignee']);
    if (kind === 'shift') return canOwn(row, ['user']);
    return false;
  }

  function assertOwner(body, fields, message, code) {
    if (!isAdmin() && fields.some(field => body?.[field] && String(body[field]) !== actor())) {
      throw httpError(403, message, code);
    }
  }

  function assertOwnerUnchanged(previous, body, fields, message, code) {
    if (!isAdmin() && fields.some(field => Object.prototype.hasOwnProperty.call(body || {}, field)
      && String(body[field] || '') !== String(previous?.[field] || ''))) {
      throw httpError(403, message, code);
    }
  }

  function historyId() {
    return randomId('calv');
  }

  async function captureVersion(doc, kind, itemId, snapshot, label) {
    const sourceRevision = await revision(snapshot);
    const matching = doc.versions.filter(row => row.itemKind === kind && String(row.itemId) === String(itemId));
    if (matching[0]?.sourceRevision === sourceRevision) return matching[0].versionId;
    const record = {
      versionId: historyId(), itemKind: kind, itemId: String(itemId), sourceRevision,
      snapshot: clone(snapshot), label: String(label || '変更前'), actor: actor(), createdAt: new Date().toISOString(),
    };
    const retained = matching.slice(0, HISTORY_LIMIT - 1);
    const others = doc.versions.filter(row => row.itemKind !== kind || String(row.itemId) !== String(itemId));
    doc.versions = [record, ...retained, ...others];
    return record.versionId;
  }

  async function verifiedVersion(doc, kind, itemId, versionId) {
    const saved = doc.versions.find(row => row.itemKind === kind
      && String(row.itemId) === String(itemId) && String(row.versionId) === String(versionId));
    if (!saved) throw httpError(404, '指定した版がありません', 'CALENDAR_HISTORY_VERSION_NOT_FOUND');
    if (await revision(saved.snapshot ?? null) !== String(saved.sourceRevision || '')) {
      throw httpError(409, '保存版の整合性を確認できません', 'CALENDAR_HISTORY_TAMPERED');
    }
    return saved;
  }

  function historyContext(doc, kind, itemId) {
    const storeName = STORE_NAMES[kind];
    if (!storeName) throw httpError(400, '履歴対象の種類が不正です', 'CALENDAR_HISTORY_KIND_INVALID');
    const current = doc.stores[storeName].find(row => String(row.id) === String(itemId)) || null;
    const versions = doc.versions.filter(row => row.itemKind === kind && String(row.itemId) === String(itemId));
    const authorizationSnapshot = current || versions.find(row => row.snapshot)?.snapshot || null;
    if (!authorizationSnapshot) throw httpError(404, '対象が見つかりません', 'CALENDAR_HISTORY_TARGET_NOT_FOUND');
    if (!canAccess(doc, kind, authorizationSnapshot)) {
      throw httpError(403, 'この項目の履歴を操作する権限がありません', 'CALENDAR_HISTORY_FORBIDDEN');
    }
    return { storeName, current, versions };
  }

  function syncShiftEvent(doc, shift, itemId = '') {
    const prefix = `shift:${shift?.id || itemId}`;
    doc.stores.events = doc.stores.events.filter(row => !(String(row.id) === prefix
      || String(row.id).startsWith(prefix + ':break:')));
    if (!shift) return;
    const workspaceId = String(shift.workspace_id || '');
    const memberId = String(shift.member_id || '');
    let calendar = doc.stores.calendars.find(row => row.source === 'shift'
      && String(row.user || '') === String(shift.user || '')
      && String(row.workspace_id || '') === workspaceId
      && String(row.member_id || '') === memberId);
    if (!calendar) {
      const now = new Date().toISOString();
      calendar = {
        id: randomId('shift-cal'), name: `シフト: ${shift.user || ''}`.trim(), color: '#99602d',
        user: shift.user || actor(), source: 'shift', visible: 1, sort_order: 0,
        folder: workspaceId || 'シフトカレンダー', edit_role: 'admin', workspace_id: workspaceId,
        member_id: memberId, created: now, modified: now,
      };
      doc.stores.calendars.push(calendar);
    }
    doc.stores.events.push({
      id: prefix, title: `勤務 ${shift.user || ''}`.trim(),
      start: `${shift.date}T${shift.start_time || '00:00'}:00`,
      end: `${shift.date}T${shift.end_time || shift.start_time || '00:00'}:00`,
      all_day: false, color: calendar.color, color_override: null, calendar_source: 'shift',
      user: shift.user || actor(), creator: shift.user || actor(), calendar_id: calendar.id,
      workspace_id: workspaceId, member_id: memberId, shift_id: shift.id,
      modified: shift.modified || new Date().toISOString(),
    });
  }

  function readStorageLease() {
    const raw = localStorage.getItem(LEASE_KEY);
    if (!raw) return null;
    try {
      const lease = JSON.parse(raw);
      if (!lease || typeof lease.token !== 'string' || !Number.isFinite(Number(lease.expiresAt))) {
        throw new Error('invalid lease');
      }
      return lease;
    } catch {
      throw httpError(409, 'カレンダー更新ロックの整合性を確認できません', 'CALENDAR_LEASE_TAMPERED');
    }
  }

  function verifyStorageLease(token, renew = false) {
    const now = Date.now();
    const current = readStorageLease();
    if (current?.token !== token || Number(current.expiresAt) <= now) {
      throw httpError(409, '別の画面がカレンダー更新ロックを引き継ぎました', 'CALENDAR_LEASE_LOST');
    }
    if (renew) {
      const renewed = { token, expiresAt: now + LEASE_DURATION_MS };
      try { localStorage.setItem(LEASE_KEY, JSON.stringify(renewed)); }
      catch {
        throw httpError(507, 'カレンダー更新ロックを保存できません', 'CALENDAR_LOCK_STORAGE_FAILED');
      }
      const verified = readStorageLease();
      if (verified?.token !== token || Number(verified.expiresAt) !== renewed.expiresAt) {
        throw httpError(409, '別の画面がカレンダー更新ロックを引き継ぎました', 'CALENDAR_LEASE_LOST');
      }
    }
  }

  async function withStorageLease(operation) {
    if (navigator?.locks?.request) {
      return navigator.locks.request('meldex-browser-calendar-write', { mode: 'exclusive' }, () => operation(null));
    }
    const token = randomId('lease');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const now = Date.now();
      const current = readStorageLease();
      if (!current || Number(current.expiresAt || 0) <= now) {
        // Give other contexts that observed the same expired lease a chance to
        // publish their claim. Only the final visible claimant may enter.
        await new Promise(resolve => setTimeout(resolve, 0));
        const latest = readStorageLease();
        if (latest && Number(latest.expiresAt || 0) > Date.now()) continue;
        try {
          localStorage.setItem(LEASE_KEY, JSON.stringify({ token, expiresAt: Date.now() + LEASE_DURATION_MS }));
        } catch {
          throw httpError(507, 'カレンダー更新ロックを保存できません', 'CALENDAR_LOCK_STORAGE_FAILED');
        }
        await new Promise(resolve => setTimeout(resolve, 0));
        if (readStorageLease()?.token === token) {
          let heartbeatError = null;
          const heartbeat = setInterval(() => {
            try { verifyStorageLease(token, true); }
            catch (error) { heartbeatError = error; clearInterval(heartbeat); }
          }, LEASE_HEARTBEAT_MS);
          const lease = {
            verify() {
              if (heartbeatError) throw heartbeatError;
              verifyStorageLease(token, false);
            },
            heartbeat() {
              if (heartbeatError) throw heartbeatError;
              verifyStorageLease(token, true);
            },
          };
          try { return await operation(lease); }
          finally {
            clearInterval(heartbeat);
            try {
              if (readStorageLease()?.token === token) localStorage.removeItem(LEASE_KEY);
            } catch {}
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw httpError(409, '別の画面がカレンダーを更新中です', 'CALENDAR_LEASE_CONFLICT');
  }

  async function mutate(operation) {
    const execute = async lease => {
      assertWritable();
      const doc = readDocument();
      const result = await operation(doc);
      // The document was read before asynchronous hashing/history work. A
      // successor lease must fence this stale snapshot out before full replace.
      if (lease) lease.heartbeat();
      writeDocument(doc);
      if (lease) lease.verify();
      return result;
    };
    const queued = localQueue.then(() => withStorageLease(execute), () => withStorageLease(execute));
    localQueue = queued.catch(() => undefined);
    return queued;
  }

  function filterRows(doc, name, url) {
    const rows = doc.stores[name];
    const requestedUser = url.searchParams.get('user') || '';
    if (!isAdmin() && requestedUser && requestedUser !== actor()) {
      throw httpError(403, '他のメンバーのカレンダーデータは参照できません', 'CALENDAR_READ_FORBIDDEN');
    }
    const start = url.searchParams.get('start') || url.searchParams.get('date_from') || '';
    const end = url.searchParams.get('end') || url.searchParams.get('date_to') || '';
    return rows.filter(row => {
      if (!rowInActiveWorkspace(row)) return false;
      if (!isAdmin()) {
        const accessible = name === 'events' ? canEditEvent(doc, row)
          : (name === 'calendars' ? canAccessCalendar(row) : canOwn(row, ['user', 'assignee']));
        if (!accessible) return false;
      } else if (requestedUser && requestedUser !== actor()) {
        const visible = name === 'events'
          ? [row.user, row.creator, ...eventMembers(row)].map(String).includes(requestedUser)
          : [row.user, row.assignee].map(String).includes(requestedUser);
        if (!visible) return false;
      }
      const value = String(row.start || row.date || row.due_date || row.timestamp || '');
      return (!start || value >= start) && (!end || value <= end);
    }).map(row => name === 'events' ? normalizedEventColor(doc, row)
      : (name === 'calendars' ? calendarWithVisibility(doc, row) : clone(row)));
  }

  async function createItem(doc, kind, body) {
    const storeName = STORE_NAMES[kind];
    const now = new Date().toISOString();
    const id = String(body?.id || randomId(kind));
    if (doc.stores[storeName].some(row => String(row.id) === id)) {
      throw httpError(409, '同じIDのデータが既に存在します', 'CALENDAR_ID_CONFLICT');
    }
    const row = { id, created: now, modified: now, ...clone(body || {}) };
    delete row.expectedRevision;
    if (kind === 'event') {
      if (isGeneratedEvent(row)) {
        throw httpError(409, '自動生成されたシフト予定は元データから変更してください', 'GENERATED_EVENT_READONLY');
      }
      row.title = row.title || '無題'; row.user = row.user || row.creator || actor(); row.creator = row.creator || row.user;
      const calendar = calendarForEvent(doc, row);
      row.workspace_id = String(calendar?.workspace_id || row.workspace_id || activeWorkspaceId());
      row.member_id = String(calendar?.member_id || row.member_id || '');
      assertOwner(row, ['user', 'creator'], '他のメンバー名義の予定は作成できません', 'EVENT_USER_MISMATCH');
      normalizeEventColorForWrite(doc, row);
    } else if (kind === 'todo') {
      row.title = row.title || '無題'; row.status = row.status || 'todo'; row.priority = row.priority || 'medium'; row.user = row.user || actor();
      assertOwner(row, ['user'], '他のメンバー名義のToDoは作成できません', 'TASK_USER_MISMATCH');
    } else {
      row.user = row.user || actor();
      row.workspace_id = String(row.workspace_id || activeWorkspaceId());
      row.member_id = activeMemberId(row.user, row.member_id);
      assertOwner(row, ['user'], '他のメンバー名義のシフトは作成できません', 'SHIFT_USER_MISMATCH');
    }
    await captureVersion(doc, kind, id, null, '作成前');
    doc.stores[storeName].push(row);
    if (kind === 'shift') syncShiftEvent(doc, row);
    return { ok: true, id, revision: await revision(row) };
  }

  async function updateItem(doc, kind, itemId, body) {
    const storeName = STORE_NAMES[kind];
    const index = doc.stores[storeName].findIndex(row => String(row.id) === String(itemId));
    if (index < 0) throw httpError(404, '対象が見つかりません', 'CALENDAR_ROW_NOT_FOUND');
    const previous = doc.stores[storeName][index];
    if (!canAccess(doc, kind, previous)) throw httpError(403, 'この項目を編集する権限がありません', 'CALENDAR_EDIT_FORBIDDEN');
    const expected = String(body?.expectedRevision || body?._calendar_expected_revision || '');
    if (!(await matchesExpectedRevision(doc, kind, previous, expected))) {
      throw httpError(409, '表示後に項目が変更されたため保存を中止しました', 'CALENDAR_REVISION_CONFLICT');
    }
    if (kind === 'event' && (isGeneratedEvent(previous) || isGeneratedEvent({ id: itemId, ...(body || {}) }))) {
      throw httpError(409, '自動生成されたシフト予定は元データから変更してください', 'GENERATED_EVENT_READONLY');
    }
    const patch = clone(body || {}); delete patch.expectedRevision; delete patch._calendar_expected_revision;
    if (kind === 'event') {
      assertOwnerUnchanged(previous, patch, ['user', 'creator'], '予定の所有者は変更できません', 'EVENT_USER_MISMATCH');
      normalizeEventColorForWrite(doc, patch, previous);
    }
    if (kind === 'todo') assertOwnerUnchanged(previous, patch, ['user'], 'ToDoの所有者は変更できません', 'TASK_USER_MISMATCH');
    if (kind === 'shift') assertOwnerUnchanged(previous, patch, ['user'], 'シフトの担当者は変更できません', 'SHIFT_USER_MISMATCH');
    await captureVersion(doc, kind, itemId, previous, '更新前');
    const next = { ...previous, ...patch, id: previous.id, modified: new Date().toISOString() };
    if (kind === 'event') {
      const calendar = calendarForEvent(doc, next);
      next.workspace_id = String(calendar?.workspace_id || next.workspace_id || activeWorkspaceId());
      next.member_id = String(calendar?.member_id || next.member_id || '');
    } else if (kind === 'shift') {
      next.workspace_id = String(next.workspace_id || activeWorkspaceId());
      next.member_id = activeMemberId(next.user, next.member_id);
    }
    doc.stores[storeName][index] = next;
    if (kind === 'shift') syncShiftEvent(doc, next);
    return { ok: true, revision: await revision(next) };
  }

  async function deleteItem(doc, kind, itemId, body) {
    const storeName = STORE_NAMES[kind];
    const index = doc.stores[storeName].findIndex(row => String(row.id) === String(itemId));
    if (index < 0) throw httpError(404, '対象が見つかりません', 'CALENDAR_ROW_NOT_FOUND');
    const previous = doc.stores[storeName][index];
    if (!canAccess(doc, kind, previous)) throw httpError(403, 'この項目を削除する権限がありません', 'CALENDAR_DELETE_FORBIDDEN');
    if (kind === 'event' && isGeneratedEvent(previous)) {
      throw httpError(409, '自動生成された予定は元データから変更してください', 'GENERATED_EVENT_READONLY');
    }
    const expected = String(body?.expectedRevision || body?._calendar_expected_revision || '');
    if (!(await matchesExpectedRevision(doc, kind, previous, expected))) {
      throw httpError(409, '表示後に項目が変更されたため削除を中止しました', 'CALENDAR_REVISION_CONFLICT');
    }
    await captureVersion(doc, kind, itemId, previous, '削除前');
    doc.stores[storeName].splice(index, 1);
    if (kind === 'shift') syncShiftEvent(doc, null, itemId);
    return { ok: true, revision: await revision(null) };
  }

  async function listHistory(doc, kind, itemId) {
    const context = historyContext(doc, kind, itemId);
    return {
      itemKind: kind, itemId: String(itemId), currentRevision: await revision(context.current), current: clone(context.current),
      versions: context.versions.map(({ snapshot, ...row }) => ({ ...row, deleted: snapshot == null })),
    };
  }

  async function compareHistory(doc, kind, itemId, versionId) {
    const context = historyContext(doc, kind, itemId);
    const saved = await verifiedVersion(doc, kind, itemId, versionId);
    if (saved.snapshot && !canAccess(doc, kind, saved.snapshot)) {
      throw httpError(403, 'この保存版を表示する権限がありません', 'CALENDAR_HISTORY_VERSION_FORBIDDEN');
    }
    const keys = [...new Set([...Object.keys(saved.snapshot || {}), ...Object.keys(context.current || {})])].sort();
    return {
      itemKind: kind, itemId: String(itemId), versionId: saved.versionId,
      currentRevision: await revision(context.current), version: clone(saved.snapshot), current: clone(context.current),
      changes: keys.filter(key => stableJson(saved.snapshot?.[key]) !== stableJson(context.current?.[key])).map(field => ({
        field, versionValue: saved.snapshot?.[field], currentValue: context.current?.[field],
      })),
    };
  }

  async function restoreHistory(doc, kind, itemId, versionId, expectedRevision) {
    const context = historyContext(doc, kind, itemId);
    const saved = await verifiedVersion(doc, kind, itemId, versionId);
    if (saved.snapshot && !canAccess(doc, kind, saved.snapshot)) {
      throw httpError(403, 'この保存版を復元する権限がありません', 'CALENDAR_HISTORY_VERSION_FORBIDDEN');
    }
    if (await revision(context.current) !== String(expectedRevision || '')) {
      throw httpError(409, '表示後に項目が変更されたため復元を中止しました', 'CALENDAR_HISTORY_REVISION_CONFLICT');
    }
    const desired = clone(saved.snapshot);
    if (desired && String(desired.id || '') !== String(itemId)) {
      throw httpError(409, '保存版の対象IDが一致しません', 'CALENDAR_HISTORY_ID_MISMATCH');
    }
    await captureVersion(doc, kind, itemId, context.current, '復元前');
    doc.stores[context.storeName] = doc.stores[context.storeName].filter(row => String(row.id) !== String(itemId));
    if (desired) {
      if (kind === 'event') normalizeEventColorForWrite(doc, desired);
      doc.stores[context.storeName].push(desired);
    }
    if (kind === 'shift') syncShiftEvent(doc, desired);
    return {
      ok: true, itemKind: kind, itemId: String(itemId), item: desired,
      revision: await revision(desired), reload: { itemKind: kind, itemId: String(itemId) },
    };
  }

  async function handle({ method, body, url, pathname }) {
    if (!window.MeldexRuntimeAdapter?.isBrowserMode?.()) return NOT_HANDLED;
    if (pathname === '/cal/sync/status' && method === 'GET') {
      return { enabled: true, configured: false, ical: false, google: false, microsoft: false, caldav: false };
    }
    if (pathname === '/cal/alerts' && method === 'GET') return [];
    const historyRoute = pathname.match(/^\/cal\/history\/(event|todo|shift)\/([^/]+)(?:\/([^/]+)(\/restore)?)?$/);
    if (historyRoute) {
      const kind = historyRoute[1]; const itemId = decodeURIComponent(historyRoute[2]);
      const versionId = historyRoute[3] ? decodeURIComponent(historyRoute[3]) : '';
      if (method === 'GET' && !versionId) return listHistory(readDocument(), kind, itemId);
      if (method === 'GET' && versionId && !historyRoute[4]) return compareHistory(readDocument(), kind, itemId, versionId);
      if (method === 'POST' && versionId && historyRoute[4]) {
        return mutate(doc => restoreHistory(doc, kind, itemId, versionId, String(body?.expectedRevision || '')));
      }
      return NOT_HANDLED;
    }
    const route = pathname.match(/^\/cal\/(calendars|events|tasks|time|shifts|schedule-templates)(?:\/([^/]+))?$/);
    if (!route) return NOT_HANDLED;
    const name = route[1]; const itemId = route[2] ? decodeURIComponent(route[2]) : '';
    const kind = Object.keys(STORE_NAMES).find(key => STORE_NAMES[key] === name);
    if (method === 'GET' && !itemId) return filterRows(readDocument(), name, url);
    if (method === 'GET' && itemId) {
      const doc = readDocument(); const row = doc.stores[name].find(item => String(item.id) === itemId);
      if (!row || (kind && !canAccess(doc, kind, row))) throw httpError(row ? 403 : 404, row ? 'この項目を参照する権限がありません' : '対象が見つかりません', row ? 'CALENDAR_READ_FORBIDDEN' : 'CALENDAR_ROW_NOT_FOUND');
      return name === 'events' ? normalizedEventColor(doc, row)
        : (name === 'calendars' ? calendarWithVisibility(doc, row) : clone(row));
    }
    if (name === 'calendars' && method === 'PUT' && itemId && Object.prototype.hasOwnProperty.call(body || {}, 'visible')) {
      return mutate(doc => {
        const row = doc.stores.calendars.find(item => String(item.id) === itemId);
        if (!row || !canAccessCalendar(row)) throw httpError(row ? 403 : 404, row ? 'このカレンダーを変更する権限がありません' : '対象が見つかりません', row ? 'CALENDAR_EDIT_FORBIDDEN' : 'CALENDAR_ROW_NOT_FOUND');
        setCalendarVisibility(doc, itemId, Number(body.visible) !== 0);
        return { ok: true };
      });
    }
    if (!kind) return NOT_HANDLED;
    if (method === 'POST' && !itemId) return mutate(doc => createItem(doc, kind, body));
    if (method === 'PUT' && itemId) return mutate(doc => updateItem(doc, kind, itemId, body));
    if (method === 'DELETE' && itemId) return mutate(doc => deleteItem(doc, kind, itemId, body));
    return NOT_HANDLED;
  }

  handle.__meldexBrowserCalendar = true;
  if (typeof window.MeldexRuntimeAdapter?.isBrowserMode === 'function') handlers.unshift(handle);
  window.MeldexCloudCalendarDataAccess = Object.freeze({ createHistoryEngine, revision, stableJson });
  window.MeldexBrowserCalendarStore = Object.freeze({ STORE_KEY, LEASE_KEY, HISTORY_LIMIT, revision });
})();
(function () {
  'use strict';

  const internals = window.__MeldexPwaDataAccessInternals;
  const handlers = window.__MeldexPwaDataAccessExtensions;
  if (!internals || !Array.isArray(handlers)) return;

  const {
    NOT_HANDLED,
    PWA_TRASH_DIR,
    _normalizeFolderPath,
    _joinPath,
    _dirname,
    _basename,
    _splitNameAndExt,
    _requirePwaProvider,
    _directoryHandle,
    _resolveEntryHandle,
    _listDirectoryEntries,
    _readJsonSafe,
    _fileStats,
    _validateItemName,
    _pathExists,
    _uniqueName,
    _moveConflictName,
    _moveEntry,
    _removeEntry,
    _classifyFileType,
    _iterateWorkspaceFiles,
    _forEachWorkspaceFile,
    _extractFrontmatterType,
    _isExcludedWorkspacePath,
    _requireUnlockedPath,
    _relocateReferences,
    _fnvFileId,
  } = internals;

  function _productionStructurePathParts(path) {
    return _normalizeFolderPath(path).split('/').filter(Boolean);
  }

  function _isProductionProtectedStructurePath(path) {
    const parts = _productionStructurePathParts(path);
    if (parts.length === 1 && parts[0] === '制作管理') return true;
    if (parts.length === 2 && parts[0] === '制作管理' && parts[1] === 'シート') return true;
    if (parts.length === 3 && parts[0] === '制作管理' && parts[1] === 'シート' && parts[2]) return true;
    return !!internals._isProductionSheetSchemaFilePath(path);
  }

  function _rejectProductionStructureMutation(path, action = '変更') {
    if (_isProductionProtectedStructurePath(path)) {
      throw new Error(`制作管理のシート構造・列定義は${action}できません`);
    }
  }

  internals._isProductionProtectedStructurePath = _isProductionProtectedStructurePath;
  internals._rejectProductionStructureMutation = _rejectProductionStructureMutation;

  const SECRET_FILE = '/MeldexSettings/secrets/v1/llm-api-keys.v1.json';
  const CALENDAR_STORE_DIR = '_calendar';
  const LEGACY_VERSION_FOLDER_DIR = '_meldex/versions/folders';
  const CALENDAR_DB_FIELDS = [
    'title', 'uid', 'ical_uid', 'start', 'end', 'all_day', 'color', 'color_override', 'location', 'url', 'description',
    'recurrence', 'alert_minutes', 'calendar_id', 'creator', 'members', 'workspace_id', 'member_id',
    'linkedEntryId', 'linkedEntryPath', 'linkedEntrySourceProperty', 'linkedAutoGenerated',
  ];
  const WORKSPACE_SCAN_EXCLUDES = ['_chat/', '_calendar/', '_meldex/', '_trash/', '_versions/', '_backup/', '_meldex_pwa/', 'node_modules/'];
  const SHEET_CLOUD_STORE_FILE = '_meldex_sheet.cloud.json';
  const SHEET_CLOUD_STORE_KIND = 'meldex-cloud-sheet-store-v1';
  // 大規模シート対策（Phase 3、恒久策）。設計・しきい値はPython側
  // （meldex_sheet_cloud_sync.py/meldex_sheet_sqlite_store.py）と対称。
  // app/docs/desktop-cloud-sheet-sync-phase3-plan-2026-08-08.md
  const SHEET_CLOUD_MANIFEST_FILE = '_meldex_sheet.cloud.manifest.json';
  const SHEET_CLOUD_MANIFEST_KIND = 'meldex-cloud-sheet-manifest-v1';
  const SHEET_CLOUD_SHARD_KIND = 'meldex-cloud-sheet-shard-v1';
  const SHEET_CLOUD_SHARD_FILE_PATTERN = /^_meldex_sheet\.cloud\.shard-\d+\.json$/i;
  const SHEET_CLOUD_SHARD_MAX_ROWS = 150;
  const SHEET_CLOUD_LARGE_ROW_THRESHOLD = 2000;
  const SHEET_CLOUD_LARGE_SIZE_BYTES_THRESHOLD = 3 * 1024 * 1024;
  const FOLDER_SETTINGS_FILE = '_meldex_folder.json';
  const SHEET_SCHEMA_FILE = '_meldex_sheet.json';
  const CALENDAR_SCHEMA_FILE = '_meldex_calendar.json';
  const FOLDER_SCHEMA_FILES = [SHEET_SCHEMA_FILE, CALENDAR_SCHEMA_FILE, FOLDER_SETTINGS_FILE];

  function _isFolderSchemaFileName(name) {
    const lower = String(name || '').toLowerCase();
    return lower === SHEET_SCHEMA_FILE || lower === CALENDAR_SCHEMA_FILE || lower === FOLDER_SETTINGS_FILE;
  }

  function _isFolderSchemaFilePath(path) {
    return _isFolderSchemaFileName(_basename(path));
  }

  async function _assetMutationWarnings(provider, event) {
    const tracker = window.MeldexDropboxAssetRecovery;
    if (typeof tracker?.handleMutation !== 'function') return [];
    try {
      await tracker.handleMutation(event, provider);
      return [];
    } catch (error) {
      return [{
        stage: 'asset-recovery',
        code: error?.code || '',
        message: error?.message || String(error),
      }];
    }
  }

  function _nowIso() {
    return new Date().toISOString();
  }

  function _randomId(prefix) {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    return `${prefix || 'id'}_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`;
  }

  function _safeFileStem(value, fallback) {
    const text = String(value || fallback || '無題')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
    return (text || fallback || '無題').slice(0, 100);
  }

  function _jsonValue(value) {
    return JSON.stringify(value == null ? '' : value);
  }

  function _truthy(value) {
    const text = String(value == null ? '' : value).trim().toLowerCase();
    return value === true || value === 1 || text === 'true' || text === '1' || text === 'yes';
  }

  function _parseFrontmatterValue(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (value === 'null') return null;
    if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
    if (/^[\[{"]/.test(value)) {
      try { return JSON.parse(value); } catch {}
    }
    return value.replace(/^['"]|['"]$/g, '');
  }

  function _parseFrontmatter(text, path) {
    const raw = String(text || '');
    if (path && /(?:^|[\\/])_meldex_(?:folder|sheet|calendar)\.json$/i.test(String(path))) {
      const trimmed = raw.replace(/^\uFEFF/, '').trim();
      if (!trimmed) return { frontmatter: {}, body: '' };
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw Object.assign(new Error('フォルダ・シート設定JSONの形式が不正です'), { status: 409 });
      }
      const frontmatter = { ...parsed };
      const body = typeof frontmatter.body === 'string' ? frontmatter.body : '';
      delete frontmatter.body;
      return { frontmatter, body };
    }
    const match = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) return { frontmatter: {}, body: raw };
    const frontmatter = _yamlLiteObject(match[1]);
    // Indentless YAML sequences belong to their preceding key. Reading them
    // again as top-level pairs creates invalid keys such as "- hash" on save.
    return { frontmatter, body: raw.slice(match[0].length) };
  }

  function _frontmatterText(frontmatter, body, path) {
    // 正確に読めなかった設定欄（読込時に印が付く）を書き戻して値を消さない。
    window.MeldexCloudFrontmatterLite?.assertWritable?.(frontmatter);
    if (path && /(?:^|[\\/])_meldex_(?:folder|sheet|calendar)\.json$/i.test(String(path))) {
      const fileName = String(path).replace(/\\/g, '/').split('/').pop().toLowerCase();
      const out = {};
      if (fileName === '_meldex_calendar.json' || frontmatter?.type === 'calendar-db') {
        out.fileType = 'meldex-calendar-schema';
        out.type = 'calendar-db';
      } else if (fileName === '_meldex_sheet.json' || frontmatter?.type === 'settings-db') {
        out.fileType = 'meldex-sheet-schema';
        out.type = 'settings-db';
      } else {
        out.fileType = 'meldex-folder';
        out.type = String(frontmatter?.type || 'folder') || 'folder';
      }
      out.schema_version = Number(frontmatter?.schema_version || 1) || 1;
      Object.entries(frontmatter || {}).forEach(([key, value]) => {
        if (!key || key.startsWith('_') || key === 'body' || key === 'fileType') return;
        if (key === 'type' || key === 'schema_version') { out[key] = value; return; }
        out[key] = value;
      });
      if (body) out.body = String(body);
      return JSON.stringify(out, null, 2) + '\n';
    }
    const lines = ['---'];
    Object.entries(frontmatter || {}).forEach(([key, value]) => {
      if (!key || key.startsWith('_')) return;
      lines.push(`${key}: ${_jsonValue(value)}`);
    });
    lines.push('---', '');
    return lines.join('\n') + String(body || '');
  }

  async function _readText(provider, path, fallback) {
    try { return await provider.readText(_normalizeFolderPath(path)); }
    catch { return fallback == null ? '' : fallback; }
  }

  const _parsedSheetTexts = new WeakMap();
  const _folderNoteFlights = new WeakMap();
  const _frontmatterReadRevision = Symbol('meldex-frontmatter-read-revision');
  const _jsonReadRevision = Symbol('meldex-json-read-revision');
  const _sheetReadRows = Symbol('meldex-sheet-read-rows');
  const _valueWriteIntent = Symbol('meldex-value-write-intent');

  async function _prepareValueWrite(body) {
    if (!body?.operation_id || body[_valueWriteIntent]) return body;
    const id = String(body.operation_id);
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(id)) throw Object.assign(new Error('保存操作IDが不正です'), { status: 400 });
    const identity = { ...body };
    delete identity._return_entity;
    const hash = await window.MeldexSystemStorage.computeRevision(identity);
    return { ...body, [_valueWriteIntent]: { id, hash } };
  }

  function _valueWriteReplay(frontmatter, body) {
    const intent = body?.[_valueWriteIntent], receipt = frontmatter.meldex_value_write;
    if (!intent || !receipt || receipt.id !== intent.id) return null;
    if (receipt.hash !== intent.hash) throw Object.assign(new Error('保存操作IDが別の内容で再利用されています'), { status: 409, code: 'operation_id_conflict' });
    return { ...receipt.result };
  }

  // 利用者が見ていたセルの中身（cell_base）が保存先の今のセルと同じか（デスクトップ版の cell_base_matches と同じ規則）。
  // 行の版が古くても、そのセル自体が変わっていなければ保存してよい（別の画面・AIが同じ行の別のセルを書き換えただけ）。
  function _cellBaseMatches(candidates, body) {
    if (!body || !Array.isArray(body.cell_base)) return false;
    const signature = list => (Array.isArray(list) ? list : []).map(item => (item && typeof item === 'object')
      ? [String(item.value ?? ''), String(item.status || '採用')] : [String(item), '採用']);
    return JSON.stringify(signature(candidates)) === JSON.stringify(signature(body.cell_base));
  }

  function _finishValueWrite(frontmatter, body, result, options = {}) {
    const current = Number(frontmatter.meldex_revision || 0);
    for (const key of ['baseRevision', 'base_revision', 'entryRevision', 'revision']) {
      if (body?.[key] == null || body[key] === '') continue;
      if (options.cellUnchanged) break;
      if (!Number.isInteger(Number(body[key])) || Number(body[key]) !== current) {
        throw Object.assign(new Error('トピックが別の画面または端末で更新されています'), { status: 409, code: 'entry_revision_conflict' });
      }
      break;
    }
    frontmatter.meldex_revision = current + 1;
    result.revision = current + 1;
    const intent = body?.[_valueWriteIntent];
    if (intent) frontmatter.meldex_value_write = { ...intent, result: { ...result } };
    return result;
  }

  async function _readVersionedJson(provider, path) {
    const read = provider.readBytesSnapshot || provider.readBytesFresh;
    if (typeof read !== 'function') return _readJsonSafe(provider, path, null);
    let snapshot;
    try { snapshot = await read.call(provider, path); }
    catch (error) {
      if (error?.status === 404 || error?.name === 'NotFoundError'
          || /not_found|ファイルが見つかりません/.test(String(error?.message || ''))) return null;
      throw error;
    }
    const value = JSON.parse(new TextDecoder().decode(snapshot.bytes));
    if (value && typeof value === 'object') {
      const basis = { provider, path, revision: snapshot.revision, content: JSON.stringify(value) };
      value[_jsonReadRevision] = basis;
      if (value.rows && typeof value.rows === 'object') value.rows[_jsonReadRevision] = basis;
    }
    return value;
  }

  async function _writeVersionedJson(provider, path, value, source = value) {
    if (typeof provider.uploadBytesConditional !== 'function') return provider.writeJson(path, value);
    const basis = source?.[_jsonReadRevision];
    if (basis && (basis.provider !== provider || basis.path !== path)) {
      throw Object.assign(new Error('管理データの読込元と保存先が一致しません'), { status: 409 });
    }
    return provider.uploadBytesConditional(path, new TextEncoder().encode(JSON.stringify(value, null, 2)), basis?.revision ?? null);
  }
  function _parsedSheetText(provider, path, text) {
    let cache = _parsedSheetTexts.get(provider);
    if (!cache) { cache = new Map(); _parsedSheetTexts.set(provider, cache); }
    const key = JSON.stringify([provider._mediaScope || '', provider._dropboxLocation?.(path) || path]);
    const previous = cache.get(key);
    const parsed = previous?.text === text ? previous.parsed : _parseFrontmatter(text, path);
    cache.delete(key);
    // Retain only small documents. Every hit still reads through the provider's
    // validated revision cache, and callers receive private mutable objects.
    if (text.length <= 65536) cache.set(key, { text, parsed });
    while (cache.size > 2048) cache.delete(cache.keys().next().value);
    return structuredClone(parsed);
  }

  async function _readFrontmatterFile(provider, path, { optionalFile = false, skipMissingGuard = false } = {}) {
    const read = provider.readBytesSnapshot || provider.readBytesFresh;
    if (typeof read !== 'function') return _parsedSheetText(provider, path, await _readText(provider, path, ''));
    let snapshot;
    try { snapshot = await read.call(provider, path, skipMissingGuard ? { skipMissingGuard: true } : undefined); }
    catch (error) {
      const message = String(error?.message || '');
      const missing = error?.status === 404 || error?.name === 'NotFoundError'
        || /not_found|ファイルが見つかりません/.test(message);
      const notFile = error?.httpStatus === 409 && /^path\/not_file(?:\/|$)/.test(message);
      if (optionalFile && (missing || notFile)) return null;
      if (!missing) throw error;
      snapshot = { bytes: new Uint8Array(), revision: null };
    }
    const parsed = _parsedSheetText(provider, path, new TextDecoder().decode(snapshot.bytes));
    // Symbols survive object spread but are absent from YAML/JSON. Keep the
    // revision with this private edit snapshot, never in a mutable path cache.
    parsed.frontmatter[_frontmatterReadRevision] = { provider, path: _normalizeFolderPath(path), revision: snapshot.revision };
    return parsed;
  }

  async function _writeFrontmatterFile(provider, path, frontmatter, body) {
    const normalized = _normalizeFolderPath(path);
    const content = _frontmatterText(frontmatter || {}, body || '', normalized);
    const snapshot = frontmatter?.[_frontmatterReadRevision];
    let saved = null;
    if (typeof provider.uploadBytesConditional === 'function') {
      if (snapshot && (snapshot.provider !== provider || snapshot.path !== normalized)) {
        throw Object.assign(new Error('読込元と保存先が一致しません'), { status: 409, code: 'snapshot_target_mismatch' });
      }
      saved = await provider.uploadBytesConditional(normalized, new TextEncoder().encode(content), snapshot?.revision ?? null);
    } else {
      if (snapshot) throw Object.assign(new Error('条件付き保存を利用できません'), { status: 503, code: 'strict_cas_unavailable' });
      await provider.writeText(normalized, content);
    }
    if (typeof internals !== 'undefined' && typeof internals?._recordSavedFileBrowseMeta === 'function') {
      internals._recordSavedFileBrowseMeta(provider, normalized, content, saved);
    }
    return saved;
  }

  async function _requireUnlocked(provider, path, options) {
    if (_isProductionManagementSheetMetadataPath(path) || _isProductionManagementSheetMetadataPath(_dirname(path))) {
      await window.MeldexProductionManagement?.releasePendingCloudLeases?.(provider);
    }
    if (typeof _requireUnlockedPath === 'function') return _requireUnlockedPath(provider, path, options || {});
    const checker = window.MeldexFileLockStore?.requireUnlocked;
    if (typeof checker === 'function') return checker(provider, path, options || {});
    return { ok: true, locked: false };
  }

  function _folderSchemaPathForType(folderPath, type) {
    const folder = _normalizeFolderPath(folderPath);
    const name = _basename(folder);
    if (!name) return '';
    if (type === 'calendar-db') return _joinPath(folder, CALENDAR_SCHEMA_FILE);
    if (type === 'settings-db') return _joinPath(folder, SHEET_SCHEMA_FILE);
    return _joinPath(folder, FOLDER_SETTINGS_FILE);
  }

  function _folderNoteCandidate(folderPath, preferredType = 'settings-db') {
    return _folderSchemaPathForType(folderPath, preferredType);
  }

  async function _folderNotePath(provider, folderPath) {
    const folder = _normalizeFolderPath(folderPath);
    if (!_basename(folder)) return '';
    for (const fileName of FOLDER_SCHEMA_FILES) {
      const candidate = _joinPath(folder, fileName);
      const entry = await _resolveEntryHandle(provider, candidate);
      if (entry?.kind === 'file') return candidate;
    }
    return '';
  }

  // 読み取った世代（_frontmatterReadRevision）は記号のキーなので structuredClone で落ちる。
  // 落ちると次の保存が「新しいファイルの作成」として送られ、既存のシート設定と必ず競合する（2026-11-21）。
  function _cloneFolderNote(note) {
    const copy = structuredClone(note);
    const revision = note?.frontmatter?.[_frontmatterReadRevision];
    if (revision && copy?.frontmatter && typeof copy.frontmatter === 'object') copy.frontmatter[_frontmatterReadRevision] = revision;
    return copy;
  }

  // 保存した後の世代で、同じ内容を書き戻せるようにした控え（列名変更の巻き戻しなどで使う）。
  function _frontmatterAtSavedRevision(frontmatter, saved) {
    const snapshot = frontmatter?.[_frontmatterReadRevision];
    const revision = String(saved?.revision || saved?.rev || '').trim();
    if (!snapshot || !revision) return frontmatter;
    return { ...frontmatter, [_frontmatterReadRevision]: { ...snapshot, revision } };
  }

  async function _folderFrontmatter(provider, folderPath, { forDisplay = false } = {}) {
    let flights = _folderNoteFlights.get(provider);
    if (!flights) { flights = new Map(); _folderNoteFlights.set(provider, flights); }
    const directDownload = forDisplay && typeof provider.readBytesSnapshot === 'function';
    const key = JSON.stringify([provider._mediaScope || '', provider._dropboxLocation?.(folderPath) || folderPath, directDownload]);
    if (flights.has(key)) return _cloneFolderNote(await flights.get(key));
    const pending = (async () => {
      // A Dropbox download verifies the file and returns its revision together
      // with the content. Display reads can try _meldex_sheet.json directly first.
      if (directDownload) {
        const sheetCandidate = _folderNoteCandidate(folderPath, 'settings-db');
        const directParsed = sheetCandidate
          ? await _readFrontmatterFile(provider, sheetCandidate, { optionalFile: true })
          : null;
        if (directParsed) return { path: sheetCandidate, ...directParsed };
      }
      const note = await _folderNotePath(provider, folderPath);
      const parsed = note ? await _readFrontmatterFile(provider, note, { optionalFile: true }) : null;
      return parsed ? { path: note, ...parsed } : { path: '', frontmatter: {}, body: '' };
    })();
    flights.set(key, pending);
    try { return _cloneFolderNote(await pending); }
    finally { if (flights.get(key) === pending) flights.delete(key); }
  }

  // 計算列（読み取り専用・コードが更新する列）: フォルダノートの computed_props 宣言を
  // 読み、Desktop側 _reject_computed_property_edit() と同じ拒否をCloud保存経路にも掛ける
  // （多層防御。内部の再計算フックはこの経路を通らずフロントマターを直接書くため対象外）。
  async function _computedPropsForSheet(provider, dbPath) {
    try {
      const note = await _folderFrontmatter(provider, dbPath);
      const raw = note?.frontmatter?.computed_props;
      if (!Array.isArray(raw)) return [];
      return raw.map(name => String(name || '').trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function _rejectComputedPropertyEdit(provider, dbPath, propNames) {
    const computed = await _computedPropsForSheet(provider, dbPath);
    if (!computed.length) return;
    const set = new Set(computed);
    const names = (Array.isArray(propNames) ? propNames : [propNames])
      .map(name => String(name || '').trim())
      .filter(Boolean);
    if (!names.some(name => set.has(name))) return;
    const error = new Error('この列は自動計算のため直接編集できません');
    error.status = 403;
    error.code = 'COMPUTED_PROPERTY_READONLY';
    throw error;
  }

  internals._rejectComputedPropertyEdit = _rejectComputedPropertyEdit;

  // 取得列（Xブックマーク・Web Clipper・エクスポート等の source 付き列）:
  // フォルダノートの property_types[列].source 宣言を読み、Desktop側
  // reject_import_locked_property_edit()（meldex_sheet_import_lock.py）と同じ
  // 拒否をCloud保存経路にも掛ける（インポート・機能生成ファイル保護計画
  // Phase 3。デスクトップだけ強制してクラウドが素通りする片側実装にしない）。
  async function _importLockedPropsForSheet(provider, dbPath) {
    try {
      const note = await _folderFrontmatter(provider, dbPath);
      const propTypes = note?.frontmatter?.property_types;
      if (!propTypes || typeof propTypes !== 'object') return [];
      return Object.keys(propTypes).filter(name => propTypes[name] && propTypes[name].source);
    } catch {
      return [];
    }
  }

  async function _rejectImportLockedPropertyEdit(provider, dbPath, propNames) {
    const locked = await _importLockedPropsForSheet(provider, dbPath);
    if (!locked.length) return;
    const set = new Set(locked);
    const names = (Array.isArray(propNames) ? propNames : [propNames])
      .map(name => String(name || '').trim())
      .filter(Boolean);
    if (!names.some(name => set.has(name))) return;
    const error = new Error('この列は自動取得のため直接編集できません');
    error.status = 403;
    error.code = 'IMPORT_PROPERTY_READONLY';
    throw error;
  }

  internals._rejectImportLockedPropertyEdit = _rejectImportLockedPropertyEdit;

  async function _ensureFolderNote(provider, folderPath, type, displayTitle, options = {}) {
    const folder = _normalizeFolderPath(folderPath);
    const name = _basename(folder);
    if (!name) throw new Error('フォルダパスが不正です');
    await _directoryHandle(provider, folder, true);
    const targetType = type || 'settings-db';
    const note = typeof _folderSchemaPathForType === 'function'
      ? _folderSchemaPathForType(folder, targetType)
      : _joinPath(folder, targetType === 'calendar-db' ? '_meldex_calendar.json' : targetType === 'settings-db' ? '_meldex_sheet.json' : '_meldex_folder.json');
    let existing = await _readFrontmatterFile(provider, note);
    let promotedFolderSettings = '';
    if (!Object.keys(existing.frontmatter || {}).length && !existing.body && targetType !== 'folder') {
      const folderSettingsPath = _joinPath(folder, typeof FOLDER_SETTINGS_FILE === 'string' ? FOLDER_SETTINGS_FILE : '_meldex_folder.json');
      const folderSettingsEntry = typeof _resolveEntryHandle === 'function'
        ? await _resolveEntryHandle(provider, folderSettingsPath).catch(() => null)
        : null;
      if (folderSettingsEntry?.kind === 'file') {
        const prev = await _readFrontmatterFile(provider, folderSettingsPath);
        const carried = { ...(prev.frontmatter || {}) };
        if (typeof _frontmatterReadRevision !== 'undefined') delete carried[_frontmatterReadRevision];
        delete carried.fileType;
        delete carried.type;
        existing = {
          frontmatter: typeof _frontmatterReadRevision !== 'undefined'
            ? { ...carried, [_frontmatterReadRevision]: existing.frontmatter?.[_frontmatterReadRevision] }
            : carried,
          body: prev.body || '',
        };
        promotedFolderSettings = folderSettingsPath;
      }
    }
    const frontmatter = { ...(existing.frontmatter || {}) };
    if (!frontmatter.type || frontmatter.type === 'folder') frontmatter.type = targetType;
    if (displayTitle) frontmatter.display_title = displayTitle;
    const productionSheet = _isProductionManagementSheetMetadataPath(folder) || frontmatter.meldex_registry === 'memo-chat-v1';
    if (frontmatter.type === 'settings-db') {
      if (!frontmatter.schema_version) frontmatter.schema_version = 1;
      if (!productionSheet) {
        if (!frontmatter.storage) frontmatter.storage = 'sqlite';
        if (!frontmatter.cloud_storage) frontmatter.cloud_storage = 'sheet-store-v1';
      }
    } else if (frontmatter.type === 'calendar-db') {
      if (!frontmatter.schema_version) frontmatter.schema_version = 1;
    }
    const body = existing.body || `# ${name}\n\n`;
    if (options.deferWrite) return { path: note, frontmatter, body };
    await _writeFrontmatterFile(provider, note, frontmatter, body);
    if (promotedFolderSettings) await provider.deletePath(promotedFolderSettings).catch(() => {});
    if (frontmatter.type === 'settings-db' && !productionSheet) await _ensureSheetStore(provider, folder);
    return note;
  }

  async function _databaseKind(provider, folderPath, knownNote) {
    if (knownNote) {
      const type = String(knownNote.frontmatter?.type || '');
      if (type === 'calendar-db' || type === 'settings-db') {
        if (typeof internals !== 'undefined' && typeof internals?._rememberFolderBrowseMeta === 'function') {
          const surfaceType = type === 'calendar-db' ? 'calendar' : 'database';
          internals._rememberFolderBrowseMeta(provider, folderPath, '', {
            folderType: surfaceType,
            title: typeof knownNote.frontmatter?.display_title === 'string' ? knownNote.frontmatter.display_title : '',
            displayIcon: typeof knownNote.frontmatter?.display_icon === 'string' ? knownNote.frontmatter.display_icon : '',
          });
        }
        return type;
      }
    }
    const normalized = _normalizeFolderPath(folderPath);
    const entries = await _listDirectoryEntries(provider, normalized).catch(() => null);
    if (!entries) {
      const note = knownNote || await _folderFrontmatter(provider, normalized);
      const type = String(note.frontmatter?.type || '');
      if (type === 'calendar-db' || type === 'settings-db') return type;
      const storeEntry = await _resolveEntryHandle(provider, _sheetStorePath(normalized)).catch(() => null);
      return storeEntry?.kind === 'file' ? 'settings-db' : '';
    }
    const files = entries.filter(entry => entry.handle?.kind === 'file');
    const markers = files.filter(entry => (
      entry.name === SHEET_SCHEMA_FILE
      || entry.name === CALENDAR_SCHEMA_FILE
      || entry.name === FOLDER_SETTINGS_FILE
      || entry.name === SHEET_CLOUD_STORE_FILE
      || entry.name === SHEET_CLOUD_MANIFEST_FILE
    ));
    const canCache = Boolean(provider && (provider._dropboxLocation || provider.kind)
      && markers.every(entry => entry.handle?.revision || !provider._dropboxLocation));
    const key = canCache
      ? JSON.stringify([provider._mediaScope || '', provider._dropboxLocation?.(normalized) || normalized])
      : '';
    const signature = canCache
      ? markers.map(entry => [entry.name, entry.handle?.providerId || '', entry.handle?.revision || ''].join('\u0000')).sort().join('\u0001')
      : '';
    if (canCache) {
      const remembered = _databaseKindByListing.get(key);
      if (remembered && remembered.signature === signature) return remembered.kind;
    }
    const hasSheet = files.some(entry => (
      entry.name === SHEET_SCHEMA_FILE
      || entry.name === SHEET_CLOUD_STORE_FILE
      || entry.name === SHEET_CLOUD_MANIFEST_FILE
    ));
    const hasCalendar = !hasSheet && files.some(entry => entry.name === CALENDAR_SCHEMA_FILE);
    const hasFolderSettings = files.some(entry => entry.name === FOLDER_SETTINGS_FILE);
    const kind = hasSheet ? 'settings-db' : (hasCalendar ? 'calendar-db' : '');
    if (canCache && key) {
      _databaseKindByListing.delete(key);
      _databaseKindByListing.set(key, { signature, kind });
      if (_databaseKindByListing.size > 5000) _databaseKindByListing.delete(_databaseKindByListing.keys().next().value);
    }
    if (typeof internals !== 'undefined' && typeof internals?._rememberFolderBrowseMeta === 'function') {
      const folderType = kind === 'calendar-db' ? 'calendar' : (kind === 'settings-db' ? 'database' : 'folder');
      if (knownNote?.frontmatter && typeof knownNote.frontmatter === 'object' && Object.keys(knownNote.frontmatter).length) {
        internals._rememberFolderBrowseMeta(provider, normalized, '', {
          folderType,
          title: typeof knownNote.frontmatter.display_title === 'string' ? knownNote.frontmatter.display_title : '',
          displayIcon: folderType === 'folder' ? '' : (typeof knownNote.frontmatter.display_icon === 'string' ? knownNote.frontmatter.display_icon : ''),
        });
      } else {
        internals._rememberFolderBrowseMeta(provider, normalized, '', {
          folderType,
          partialTypeOnly: Boolean(hasSheet || hasCalendar || hasFolderSettings),
        });
      }
    }
    return kind;
  }

  async function _isDatabaseFolder(provider, folderPath) {
    return !!(await _databaseKind(provider, folderPath));
  }

  // シートの中に置いてよい項目かの判定（デスクトップ版 meldex_api_outliner.
  // reject_non_entry_into_sheet と同じ規則をクラウド版へ配線するため、
  // fileopsハンドラ側（別IIFE）から internals 経由で呼べるように公開する。
  internals._databaseKind = _databaseKind;
  // 旧形式のシート（定義ファイルを持たず、フォルダと同じ名前のノートの type で種類を示す）の種類を読む。
  // ファイル操作側の「シートの中へ入れてよいか」の判定だけが使う（トピック以外を入れようとした時だけ読む）。
  internals._legacyFolderNoteType = async (provider, folderPath) => {
    const folder = _normalizeFolderPath(folderPath);
    const name = _basename(folder);
    if (!name) return '';
    const parsed = await _readFrontmatterFile(provider, _joinPath(folder, name + '.md'), { optionalFile: true });
    return String(parsed?.frontmatter?.type || '');
  };

  // A folder's kind found from the listing is kept with the revisions of its
  // own files, so the next lookup reads only folders whose files changed.
  const _databaseKindByListing = new Map();

  async function _databaseKindFromListedFiles(provider, folder, files) {
    const markers = files.filter(file => (
      file.name === SHEET_SCHEMA_FILE
      || file.name === CALENDAR_SCHEMA_FILE
      || file.name === FOLDER_SETTINGS_FILE
      || file.name === SHEET_CLOUD_STORE_FILE
      || file.name === SHEET_CLOUD_MANIFEST_FILE
    ));
    const canCache = markers.every(file => file.revision || !provider?._dropboxLocation);
    const signature = canCache ? markers.map(file => [file.name, file.providerId || '', file.revision || ''].join('\u0000')).sort().join('\u0001') : '';
    const key = JSON.stringify([provider._mediaScope || '', provider._dropboxLocation?.(folder) || folder]);
    const known = canCache && _databaseKindByListing.get(key);
    if (known && known.signature === signature) return known.kind;
    const hasSheet = files.some(file => (
      file.name === SHEET_SCHEMA_FILE
      || file.name === SHEET_CLOUD_STORE_FILE
      || file.name === SHEET_CLOUD_MANIFEST_FILE
    ));
    const hasCalendar = !hasSheet && files.some(file => file.name === CALENDAR_SCHEMA_FILE);
    const hasFolderSettings = files.some(file => file.name === FOLDER_SETTINGS_FILE);
    const kind = hasSheet ? 'settings-db' : (hasCalendar ? 'calendar-db' : '');
    if (canCache) {
      _databaseKindByListing.delete(key);
      _databaseKindByListing.set(key, { signature, kind });
      if (_databaseKindByListing.size > 5000) _databaseKindByListing.delete(_databaseKindByListing.keys().next().value);
    }
    if (typeof internals?._rememberFolderBrowseMeta === 'function') {
      const folderType = kind === 'calendar-db' ? 'calendar' : (kind === 'settings-db' ? 'database' : 'folder');
      internals._rememberFolderBrowseMeta(provider, folder, '', {
        folderType,
        partialTypeOnly: Boolean(hasSheet || hasCalendar || hasFolderSettings),
      });
    }
    return kind;
  }

  // Dropbox: one recursive listing of the root (M-031) instead of listing every
  // folder and checking it one by one. Same result as the folder walk: hidden
  // and underscore folders are skipped, at most maxDepth+1 levels below the
  // root, and the folders inside a sheet or calendar are not reported.
  async function _findDatabaseFoldersByListing(provider, rootPath, maxDepth, collect = null) {
    const root = _normalizeFolderPath(rootPath);
    const prefix = root ? root + '/' : '';
    const folders = new Map();
    const listed = await provider.listReferenceFiles(root);
    // 呼び出し元（リンク辞書）が、シートごとの変更の有無を同じ一覧から判断できるように渡す
    if (collect) collect.rows = listed;
    for (const row of listed) {
      const path = _normalizeFolderPath(row.path);
      if (prefix && !path.toLowerCase().startsWith(prefix.toLowerCase())) continue;
      const parts = path.slice(prefix.length).split('/');
      const dirParts = parts.slice(0, -1);
      if (!dirParts.length || dirParts.length > maxDepth + 1) continue;
      if (dirParts.some(part => !part || part.startsWith('.') || part.startsWith('_'))) continue;
      const folder = prefix + dirParts.join('/');
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder).push({ ...row, name: parts[parts.length - 1], path, revision: String(row.revision || '') });
    }
    const list = [...folders.keys()];
    const kinds = new Map();
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const folder = list[next++];
        kinds.set(folder, await _databaseKindFromListedFiles(provider, folder, folders.get(folder)));
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, list.length) }, worker));
    await internals?._flushBrowseMetaWrites?.();
    const collator = new Intl.Collator('ja', { sensitivity: 'base' });
    return list
      .filter(folder => kinds.get(folder))
      .filter(folder => {
        const parts = folder.slice(prefix.length).split('/');
        for (let i = 1; i < parts.length; i += 1) if (kinds.get(prefix + parts.slice(0, i).join('/'))) return false;
        return true;
      })
      .sort((a, b) => collator.compare(a, b))
      .map(path => ({ path, kind: kinds.get(path) }));
  }

  async function _findDatabaseFolders(provider, rootPath, maxDepth, collect = null) {
    if (typeof provider?.listReferenceFiles === 'function' && typeof provider.readBytesSnapshot === 'function') {
      return _findDatabaseFoldersByListing(provider, rootPath, maxDepth, collect);
    }
    const result = [];
    async function walk(current, depth) {
      if (depth > maxDepth) return;
      let entries = [];
      try { entries = await _listDirectoryEntries(provider, current); } catch { return; }
      for (const entry of entries) {
        if (entry.handle.kind !== 'directory' || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
        const path = _joinPath(current, entry.name);
        const kind = await _databaseKind(provider, path);
        if (kind) result.push({ path, kind });
        else await walk(path, depth + 1);
      }
    }
    await walk(_normalizeFolderPath(rootPath), 0);
    return result;
  }

  function _normalizeCandidates(raw) {
    if (Array.isArray(raw)) return raw.map((candidate) => {
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        const row = {
          ...candidate,
          value: candidate.value == null ? '' : String(candidate.value),
          status: String(candidate.status || '案'),
          note: String(candidate.note || ''),
          created: String(candidate.created || ''),
          relations: Array.isArray(candidate.relations) ? candidate.relations : undefined,
        };
        if (Object.prototype.hasOwnProperty.call(candidate, 'candidate_id') && typeof candidate.candidate_id === 'string' && candidate.candidate_id) row.candidate_id = candidate.candidate_id;
        if (candidate.rich_html != null) row.rich_html = String(candidate.rich_html || '');
        if (candidate.link && typeof candidate.link === 'object' && !Array.isArray(candidate.link)) row.link = { ...candidate.link };
        return row;
      }
      return { value: candidate == null ? '' : String(candidate), status: '案', note: '', created: '' };
    });
    if (raw && typeof raw === 'object') return [_normalizeCandidates([raw])[0]];
    if (raw == null) return [];
    return [{ value: String(raw), status: '案', note: '', created: '' }];
  }

  function _normalizeCreateProperties(rawProps) {
    const out = Object.create(null);
    Object.entries(rawProps || {}).forEach(([prop, value]) => {
      const rawList = Array.isArray(value) ? value : [value];
      out[String(prop)] = rawList.map((rawCandidate) => {
        const candidate = _normalizeCandidates([rawCandidate])[0] || { value: '', status: '採用', note: '', created: '' };
        const hasStatus = rawCandidate && typeof rawCandidate === 'object' && Object.prototype.hasOwnProperty.call(rawCandidate, 'status');
        const row = {
          value: candidate.value,
          status: hasStatus ? candidate.status : '採用',
          note: candidate.note || '',
          created: candidate.created || _nowIso(),
        };
        if (candidate.rich_html != null) row.rich_html = candidate.rich_html;
        if (candidate.link) row.link = { ...candidate.link };
        return row;
      });
    });
    return out;
  }

  function _sheetStorePath(dbPath) {
    return _joinPath(_normalizeFolderPath(dbPath), SHEET_CLOUD_STORE_FILE);
  }

  function _sheetManifestPath(dbPath) {
    return _joinPath(_normalizeFolderPath(dbPath), SHEET_CLOUD_MANIFEST_FILE);
  }

  function _sheetShardPath(dbPath, shardFileName) {
    return _joinPath(_normalizeFolderPath(dbPath), shardFileName);
  }

  // マニフェストが「そもそも存在しない」（未分割シート、単一JSON方式として
  // 扱ってよい）場合は null を返す。ファイルは存在するのに読めない・
  // 壊れている場合は null で握りつぶさず例外を投げる（独立レビューで指摘:
  // 読み側だけでなく書き込み側 `_writeSheetStore` もこの関数を通るため、
  // ここで一元的に安全側へ倒せば両方が守られる。統一前は
  // `_readSheetStoreMaybe` だけが独自にstatPathで確認していたため、
  // 書き込み側は未保護の非対称な状態だった）。正常系（大多数の呼び出し）は
  // `_readJsonSafe` だけで完結し追加のネットワーク往復は発生しない。
  // 失敗した時だけ確認のためstatPathを呼ぶ。
  async function _readSheetManifest(provider, dbPath) {
    const data = await _readVersionedJson(provider, _sheetManifestPath(dbPath));
    const valid = data && typeof data === 'object' && !Array.isArray(data)
      && data.kind === SHEET_CLOUD_MANIFEST_KIND
      && Array.isArray(data.shards) && data.row_shard && typeof data.row_shard === 'object';
    if (valid) return data;
    if (typeof provider?.statPath === 'function') {
      const stat = await provider.statPath(_sheetManifestPath(dbPath));
      if (stat) {
        throw new Error('シートの保管ファイル（マニフェスト）を読み取れませんでした。時間をおいてもう一度お試しください');
      }
    }
    return null;
  }

  function _validSheetShard(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.kind !== SHEET_CLOUD_SHARD_KIND) return null;
    if (!data.rows || typeof data.rows !== 'object' || Array.isArray(data.rows)) return null;
    return data;
  }

  async function _readSheetShard(provider, dbPath, shardFileName) {
    return _validSheetShard(await _readVersionedJson(provider, _sheetShardPath(dbPath, shardFileName)));
  }

  // 読んだシャードの中身を版（Dropboxのrev）つきで覚えておき、シート全体を読み直す時に
  // フォルダ一覧の版と一致するシャードはダウンロードしない（数万行のシートを開き直すたびに
  // 数百本・百MB超を取り直していた）。版が一致する＝中身が同一なので、覚えた文字列から
  // 毎回新しいオブジェクトを作る（呼び出し元が行を書き換えても覚えた内容は変わらない）。
  // 1行の保存など「いまの中身」が要る読み取りは _readSheetShard で必ず取り直す。
  const SHEET_SHARD_TEXT_CACHE_MAX_CHARS = 96 * 1024 * 1024;
  const _sheetShardTexts = new WeakMap();

  function _sheetShardTextCache(provider) {
    let cache = _sheetShardTexts.get(provider);
    if (!cache) { cache = { entries: new Map(), chars: 0 }; _sheetShardTexts.set(provider, cache); }
    return cache;
  }

  function _sheetShardTextKey(provider, path) {
    return JSON.stringify([provider._mediaScope || '', provider._dropboxLocation?.(path) || path]);
  }

  function _forgetSheetShardText(provider, path) {
    const cache = _sheetShardTexts.get(provider);
    const key = cache && _sheetShardTextKey(provider, path);
    const entry = key && cache.entries.get(key);
    if (!entry) return;
    cache.chars -= entry.content.length;
    cache.entries.delete(key);
  }

  // 裏の処理（リンク辞書作り）のためだけに読んだシャードを、使い終えたら手放す。表示のために
  // すでに覚えていた分は残す。以前は起動のたびに保存先の全シートの本体を覚え続け、何も開かなくても
  // 数百MBを使ってスマホではページごと強制終了していた（2026-12-16 利用者の報告）。
  function _holdSheetShardTexts(provider, prefix) {
    const before = new Set(_sheetShardTexts.get(provider)?.entries.keys() || []);
    return () => {
      const cache = _sheetShardTexts.get(provider);
      if (!cache) return;
      for (const [key, entry] of [...cache.entries]) {
        if (before.has(key) || !entry.path.startsWith(prefix)) continue;
        cache.chars -= entry.content.length;
        cache.entries.delete(key);
      }
    };
  }

  function _rememberSheetShardText(provider, path, revision, content) {
    _forgetSheetShardText(provider, path);
    if (!revision || typeof content !== 'string' || content.length > SHEET_SHARD_TEXT_CACHE_MAX_CHARS) return;
    const cache = _sheetShardTextCache(provider);
    cache.entries.set(_sheetShardTextKey(provider, path), { path, revision, content });
    cache.chars += content.length;
    while (cache.chars > SHEET_SHARD_TEXT_CACHE_MAX_CHARS && cache.entries.size) {
      const [oldestKey, oldest] = cache.entries.entries().next().value;
      cache.chars -= oldest.content.length;
      cache.entries.delete(oldestKey);
    }
  }

  // フォルダ一覧が示す各シャードの現在の版。覚えているシャードが1本も無く、端末内の保存も
  // 使えない時は一覧を取らない（初回の読み込みに通信を足さない）。端末内の保存が使える時の一覧は、
  // 直後の物理.mdの確認が同じ一覧を再利用するので通信は増えない。
  // 一覧が取れない・版が分からない時は null で、呼び出し元は従来どおり全シャードをダウンロードする。
  async function _listedSheetShardRevisions(provider, dbPath, names) {
    const cache = _sheetShardTexts.get(provider);
    if (typeof provider.readListedSheetShardSnapshot !== 'function'
        && (!cache || !names.some(name => cache.entries.has(_sheetShardTextKey(provider, _sheetShardPath(dbPath, name)))))) return null;
    let entries;
    try { entries = await _listDirectoryEntries(provider, _normalizeFolderPath(dbPath)); } catch { return null; }
    const revisions = new Map();
    for (const item of entries || []) {
      const revision = item?.handle?.kind === 'file' ? String(item.handle.revision || '') : '';
      if (revision) revisions.set(item.name, revision);
    }
    return revisions;
  }

  // 同じ版の同じシャードを同時に読もうとした時は、先の読込を待ってその結果（版つきの記憶）を使う。
  // 起動時のリンク辞書作りとシートを開く操作が重なると、同じシャードを二重にダウンロードしていた。
  const _sheetShardFlights = new WeakMap();
  async function _readSheetShardForFullRead(provider, dbPath, shardFileName, listedRevision) {
    if (!listedRevision || !provider || typeof provider !== 'object') return _readSheetShardForFullReadOnce(provider, dbPath, shardFileName, listedRevision);
    let flights = _sheetShardFlights.get(provider);
    if (!flights) { flights = new Map(); _sheetShardFlights.set(provider, flights); }
    const flightKey = _sheetShardPath(dbPath, shardFileName).toLowerCase() + '\0' + listedRevision;
    const running = flights.get(flightKey);
    if (running) {
      await running.catch(() => null);
      return _readSheetShardForFullReadOnce(provider, dbPath, shardFileName, listedRevision);
    }
    const flight = _readSheetShardForFullReadOnce(provider, dbPath, shardFileName, listedRevision);
    flights.set(flightKey, flight);
    try { return await flight; } finally { if (flights.get(flightKey) === flight) flights.delete(flightKey); }
  }

  async function _readSheetShardForFullReadOnce(provider, dbPath, shardFileName, listedRevision) {
    const path = _sheetShardPath(dbPath, shardFileName);
    const cache = _sheetShardTexts.get(provider);
    const key = cache && _sheetShardTextKey(provider, path);
    const remembered = key && cache.entries.get(key);
    if (remembered && listedRevision && remembered.revision === listedRevision) {
      cache.entries.delete(key);
      cache.entries.set(key, remembered);
      const value = JSON.parse(remembered.content);
      const basis = { provider, path, revision: remembered.revision, content: remembered.content };
      value[_jsonReadRevision] = basis;
      if (value.rows && typeof value.rows === 'object') value.rows[_jsonReadRevision] = basis;
      return _validSheetShard(value);
    }
    // ページを読み込み直した後は、端末内に保存した同じ版のシャードを使う。
    if (listedRevision && typeof provider.readListedSheetShardSnapshot === 'function') {
      const saved = await provider.readListedSheetShardSnapshot(path, listedRevision).catch(() => null);
      if (saved?.bytes && saved.revision === listedRevision) {
        let value = null;
        try { value = JSON.parse(new TextDecoder().decode(saved.bytes)); } catch { value = null; }
        if (_validSheetShard(value)) {
          const savedBasis = { provider, path, revision: listedRevision, content: JSON.stringify(value) };
          value[_jsonReadRevision] = savedBasis;
          value.rows[_jsonReadRevision] = savedBasis;
          _rememberSheetShardText(provider, path, listedRevision, savedBasis.content);
          return value;
        }
      }
    }
    const data = await _readSheetShard(provider, dbPath, shardFileName);
    const basis = data?.[_jsonReadRevision];
    if (basis?.revision) _rememberSheetShardText(provider, path, basis.revision, basis.content);
    else _forgetSheetShardText(provider, path);
    return data;
  }

  // シャードが読めなかった場合、genuinely absent（Dropbox伝播待ち・
  // tombstone整理後の未参照シャード等、正常に起こりうる）と「ファイルは
  // 存在するのに読めない」（壊れている等、異常）を区別する。後者を無言で
  // スキップして空扱いにすると、実在する行を欠落したまま一覧・取り込みが
  // 進んでしまう（独立レビューで指摘。マニフェスト自体の存在確認と同じ
  // 考え方をシャード1本ずつにも適用する）。失敗時だけ追加でstatPathを
  // 呼ぶため、正常系（大多数の読み込み）の負荷は増えない。
  async function _mapSheetReads(items, read, signal) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(3, items.length) }, async () => {
      while (next < items.length) {
        if (signal?.aborted) throw new DOMException('シートの読込が中断されました', 'AbortError');
        const index = next++;
        results[index] = await read(items[index]);
      }
    }));
    return results;
  }

  function _shardRowStamp(row) {
    const parsed = Date.parse(String(row?.deletedAt || row?.updated || ''));
    return Number.isFinite(parsed) ? parsed : -Infinity;
  }

  function _preferShardCopy(manifest, key, shardFileName, row, previous, previousShard) {
    const assigned = manifest?.row_shard?.[key];
    if (assigned && (assigned === shardFileName || assigned === previousShard)) return assigned === shardFileName;
    return _shardRowStamp(row) > _shardRowStamp(previous);
  }

  // 全シャードを読んだ時に分かる「各行がどのシャードに入っているか」と各シャードの行数。
  // 直後の保存（新しい行の置き場所決め）が、同じ全シャードをもう一度読み直さずに済むよう
  // 読んだストアに添える。保存側は、マニフェストのシャード一覧と一致する時だけ使う。
  const _sheetShardIndex = Symbol('meldex-sheet-shard-index');

  async function _readShardedRawStore(provider, dbPath, manifest, signal) {
    const rows = {};
    const sources = {};
    const shardIndex = { locations: {}, counts: {} };
    const names = [...new Set((manifest.shards || []).filter(name => typeof name === 'string'))];
    const listedRevisions = await _listedSheetShardRevisions(provider, dbPath, names);
    if (signal?.aborted) throw new DOMException('シートの読込が中断されました', 'AbortError');
    const shards = await _mapSheetReads(names,
      name => _readSheetShardForFullRead(provider, dbPath, name, listedRevisions?.get(name)), signal);
    for (let index = 0; index < names.length; index += 1) {
      const shardFileName = names[index];
      const shard = shards[index];
      if (!shard) {
        if (typeof provider?.statPath === 'function') {
          const stat = await provider.statPath(_sheetShardPath(dbPath, shardFileName));
          if (stat) {
            throw new Error(`シートの保管ファイル（シャード ${shardFileName}）を読み取れませんでした。時間をおいてもう一度お試しください`);
          }
        }
        shardIndex.counts[shardFileName] = 0;
        continue;
      }
      shardIndex.counts[shardFileName] = Object.keys(shard.rows || {}).length;
      Object.entries(shard.rows || {}).forEach(([key, row]) => {
        (shardIndex.locations[key] || (shardIndex.locations[key] = [])).push(shardFileName);
        if (!row || typeof row !== 'object' || Array.isArray(row)) return;
        // 同じ行が2本のシャードにある時は、マニフェストが指す方を、どちらも指さなければ新しい方を採る。
        if (rows[key] && !_preferShardCopy(manifest, key, shardFileName, row, rows[key], sources[key])) return;
        rows[key] = row;
        sources[key] = shardFileName;
      });
    }
    return {
      kind: SHEET_CLOUD_STORE_KIND,
      schema_version: Number(manifest.schema_version || 1) || 1,
      db_path: String(manifest.db_path || ''),
      created: String(manifest.created || ''),
      modified: String(manifest.modified || ''),
      rows,
      [_sheetReadRows]: JSON.parse(JSON.stringify(rows)),
      [_sheetShardIndex]: shardIndex,
    };
  }

  // シャード本体（_meldex_sheet.cloud.shard-NNN.json）は行の生JSONを持つが、
  // マニフェスト経由で既に統合済みの内容として扱われるため、ワークスペース
  // 横断検索・全ファイル走査の類ではこのファイル単体を独立した「ページ」
  // として拾ってはならない（独立レビューで発見: 拾うと生JSON片が壊れた
  // パスの検索結果として混入する）。
  function _isSheetCloudShardFileName(name) {
    return SHEET_CLOUD_SHARD_FILE_PATTERN.test(String(name || ''));
  }
  internals._isSheetCloudShardFileName = _isSheetCloudShardFileName;

  function _sheetStoreFileName(value) {
    const raw = _basename(String(value || '').replace(/\\/g, '/'));
    const stem = raw.replace(/\.md$/i, '');
    return _safeFileStem(stem, '無題') + '.md';
  }

  function _sheetStoreEntityName(value) {
    return _basename(String(value || '').replace(/\\/g, '/')).replace(/\.md$/i, '');
  }

  function _emptySheetStore(dbPath) {
    const now = _nowIso();
    return {
      kind: SHEET_CLOUD_STORE_KIND,
      schema_version: 1,
      db_path: _normalizeFolderPath(dbPath),
      created: now,
      modified: now,
      rows: {},
    };
  }

  function _normalizeSheetStore(raw, dbPath) {
    const store = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {
      ..._emptySheetStore(dbPath),
      ...(store || {}),
      kind: SHEET_CLOUD_STORE_KIND,
      schema_version: Number(store.schema_version || 1) || 1,
      db_path: _normalizeFolderPath(dbPath),
      rows: {},
    };
    const rawRows = store.rows && typeof store.rows === 'object' && !Array.isArray(store.rows) ? store.rows : {};
    Object.entries(rawRows).forEach(([key, row]) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const fileName = _sheetStoreFileName(row.file_name || row.path || key);
      const name = _sheetStoreEntityName(row.name || fileName);
      // tombstone行（deleted:true）はframtmatterを持たない。デスクトップ版との
      // 双方向同期（last-writer-wins）が updated/deleted/deletedAt を突き合わせる
      // ため、正規化のたびに読み捨てず必ず保持する
      // （app/docs/desktop-cloud-sheet-sync-plan-2026-08-07.md Phase 2）。
      if (row.deleted) {
        out.rows[fileName] = {
          file_name: fileName,
          deleted: true,
          deletedAt: String(row.deletedAt || row.updated || ''),
          updated: String(row.deletedAt || row.updated || ''),
        };
        return;
      }
      const fm = row.frontmatter && typeof row.frontmatter === 'object' && !Array.isArray(row.frontmatter) ? { ...row.frontmatter } : {};
      if (!fm.type) fm.type = 'settings-entry';
      if (!fm.properties || typeof fm.properties !== 'object' || Array.isArray(fm.properties)) fm.properties = {};
      out.rows[fileName] = {
        file_name: fileName,
        name,
        path: _joinPath(out.db_path, fileName),
        frontmatter: fm,
        body: String(row.body || ''),
        updated: String(row.updated || ''),
      };
    });
    const readRows = store[_sheetReadRows] || rawRows[_sheetReadRows]
      || (store[_jsonReadRevision] ? JSON.parse(store[_jsonReadRevision].content).rows : null);
    if (readRows) {
      out[_sheetReadRows] = readRows;
      out.rows[_sheetReadRows] = readRows;
    }
    const shardIndex = store[_sheetShardIndex] || rawRows[_sheetShardIndex];
    if (shardIndex) out.rows[_sheetShardIndex] = shardIndex;
    return out;
  }

  async function _readSheetStoreMaybe(provider, dbPath, signal, knownManifest) {
    // マニフェスト（分割方式）の存在確認・「存在するのに読めない」場合の
    // 安全策は _readSheetManifest 側に一元化済み（読み側・書き込み側
    // `_writeSheetStore` の両方がここを通るため）。ここを _readJsonSafe
    // だけで済ませて「読めなければ無い扱い」にすると、移行後に残る
    // 互換性ミラー（旧単一JSON、現在は全行スナップショットを保つが
    // マニフェストより古い可能性がある）へ静かにフォールスルーしてしまう
    // （物理.mdが覆い隠された既知の事故と同じ形）。
    const manifest = knownManifest === undefined ? await _readSheetManifest(provider, dbPath) : knownManifest;
    if (manifest) {
      return _normalizeSheetStore(await _readShardedRawStore(provider, dbPath, manifest, signal), dbPath);
    }
    const storePath = _sheetStorePath(dbPath);
    const raw = await _readVersionedJson(provider, storePath);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return _normalizeSheetStore(raw, dbPath);
    const unreadable = new Error('シートの保管ファイルを読み取れませんでした。時間をおいてもう一度お試しください');
    if (typeof provider?.statPath === 'function') {
      const stat = await provider.statPath(storePath);
      if (stat) throw unreadable;
      return null;
    }
    const entry = await _resolveEntryHandle(provider, storePath);
    if (entry && entry.kind === 'file') throw unreadable;
    return null;
  }

  // 「保管ファイルが本当に無い」ことを確かめる。_readSheetStoreMaybe() は
  // 「無い」と「読み取りに失敗した」を同じ null に潰すため、一時的な失敗の直後に
  // 空の保管ファイルを作ってしまうと、同じフォルダにある実データ（物理.md）を
  // 覆い隠してシートが0件表示になる（Xブックマーク等で実際に発生した）。
  // 存在確認ができない場合は作らずに投げ、呼び出し元の再試行へ委ねる。
  async function _assertSheetStoreMissing(provider, dbPath) {
    if (await _sheetStoreExistsFresh(provider, dbPath)) {
      throw new Error('シートの保管ファイルを読み取れませんでした。時間をおいてもう一度お試しください');
    }
  }

  // 新規作成の判断には、手元に残したフォルダ一覧の写し（再読込をまたいで残る）を使わない。写しが
  // 保管ファイルの作成より古いと「無い」と見えて新規作成し、既存のファイルと必ず競合した
  // （再読込直後にシートを開くと「ほかの変更とぶつかりました」: 2026-12-07 テーマ網羅検査）。
  async function _sheetStoreExistsFresh(provider, dbPath) {
    const storePath = _sheetStorePath(dbPath);
    if (typeof provider?.refreshMetadata === 'function') {
      return !!await provider.refreshMetadata(storePath, { skipMissingGuard: true });
    }
    if (typeof provider?.statPath !== 'function') return false;
    return !!await provider.statPath(storePath);
  }

  const _sheetStoreEnsureInFlight = new Map();

  async function _ensureSheetStore(provider, dbPath, knownManifest) {
    const key = _normalizeFolderPath(dbPath);
    // 同一フォルダに対する同時作成を1本にまとめる。まとめないと、同じ保管ファイルを
    // 二重に新規作成しようとして片方が必ず競合し、書き込み競合の退避ファイルが
    // 溜まり続ける（自動タグ辞書で5秒差の二重作成を実測）。
    const running = _sheetStoreEnsureInFlight.get(key);
    if (running) return running;
    const task = (async () => {
      const existing = await _readSheetStoreMaybe(provider, key, undefined, knownManifest);
      if (existing) return existing;
      // 写しでは無く見えても実在する時は、確かめ直した情報で読み直して使う。
      if (await _sheetStoreExistsFresh(provider, key)) {
        const reread = await _readSheetStoreMaybe(provider, key);
        if (reread) return reread;
        throw new Error('シートの保管ファイルを読み取れませんでした。時間をおいてもう一度お試しください');
      }
      const store = _emptySheetStore(key);
      await _directoryHandle(provider, key, true);
      await provider.writeJson(_sheetStorePath(key), store);
      return store;
    })();
    _sheetStoreEnsureInFlight.set(key, task);
    try {
      return await task;
    } finally {
      _sheetStoreEnsureInFlight.delete(key);
    }
  }

  async function _writeSheetShard(provider, dbPath, shardFileName, rows) {
    const path = _sheetShardPath(dbPath, shardFileName);
    // 書き込みの成否にかかわらず、覚えた中身は捨てる（次の全体読み込みで取り直す）。
    _forgetSheetShardText(provider, path);
    try {
      await _writeVersionedJson(provider, path, {
        kind: SHEET_CLOUD_SHARD_KIND,
        schema_version: 1,
        rows,
      }, rows);
    } finally {
      _forgetSheetShardText(provider, path);
    }
  }

  async function _writeSheetManifest(provider, dbPath, manifest) {
    const now = _nowIso();
    const next = {
      ...manifest,
      kind: SHEET_CLOUD_MANIFEST_KIND,
      schema_version: Number(manifest.schema_version || 1) || 1,
      db_path: manifest.db_path || _normalizeFolderPath(dbPath),
      created: manifest.created || now,
      modified: now,
    };
    const previous = manifest[_jsonReadRevision]?.content;
    if (previous) {
      const before = JSON.parse(previous), after = { ...next };
      delete before.modified; delete after.modified;
      if (JSON.stringify(before) === JSON.stringify(after)) return next;
    }
    await _writeVersionedJson(provider, _sheetManifestPath(dbPath), next);
    return next;
  }

  function _isLargeSheetRows(rows) {
    const count = Object.keys(rows || {}).length;
    if (count >= SHEET_CLOUD_LARGE_ROW_THRESHOLD) return true;
    try {
      return JSON.stringify(rows || {}).length >= SHEET_CLOUD_LARGE_SIZE_BYTES_THRESHOLD;
    } catch {
      return false;
    }
  }

  // 単一JSON方式で保持していた全行を、しきい値超過を機にマニフェスト+複数
  // シャードへ一度だけ分割する（初回のみ発生する移行。デスクトップ版の
  // meldex_sheet_cloud_sync._migrate_rows_to_sharded_store と対称）。
  async function _unusedSheetShardName(provider, dbPath, startIndex, reserved = []) {
    // Failed/unacknowledged migrations may leave unreferenced shards. Preserve
    // them and allocate another name; never overwrite one with a new snapshot.
    for (let index = startIndex; index < startIndex + 10000; index += 1) {
      const name = `_meldex_sheet.cloud.shard-${String(index).padStart(3, '0')}.json`;
      if (reserved.includes(name)) continue;
      const path = _sheetShardPath(dbPath, name);
      const exists = typeof provider.statPath === 'function'
        ? await provider.statPath(path) : await _resolveEntryHandle(provider, path);
      if (!exists) return name;
    }
    throw Object.assign(new Error('シートの新しい保管ファイル名を確保できません'), { status: 409 });
  }

  async function _migrateSheetRowsToShards(provider, dbPath, rows) {
    const now = _nowIso();
    const manifest = {
      kind: SHEET_CLOUD_MANIFEST_KIND,
      schema_version: 1,
      db_path: _normalizeFolderPath(dbPath),
      created: now,
      modified: now,
      shards: [],
      row_shard: {},
    };
    const entries = Object.entries(rows || {});
    if (!entries.length) {
      const shardFileName = await _unusedSheetShardName(provider, dbPath, 0);
      manifest.shards.push(shardFileName);
      await _writeSheetShard(provider, dbPath, shardFileName, {});
    } else {
      for (let index = 0; index < entries.length; index += SHEET_CLOUD_SHARD_MAX_ROWS) {
        const chunkEntries = entries.slice(index, index + SHEET_CLOUD_SHARD_MAX_ROWS);
        const shardFileName = await _unusedSheetShardName(provider, dbPath, manifest.shards.length, manifest.shards);
        manifest.shards.push(shardFileName);
        const chunkRows = {};
        chunkEntries.forEach(([fileName, row]) => {
          manifest.row_shard[fileName] = shardFileName;
          chunkRows[fileName] = row;
        });
        await _writeSheetShard(provider, dbPath, shardFileName, chunkRows);
      }
    }
    await _writeSheetManifest(provider, dbPath, manifest);
    return manifest;
  }

  // 変更のあった行だけを、それぞれの所属シャードへ書き込む。複数の行が同じ
  // シャードに属する場合はそのシャードを1回だけ読み書きする。
  // `rows[fileName]` が undefined の場合（rename等で古いキーが store.rows から
  // 消えた場合）は、tombstone化ではなく行自体をシャードから除去する。
  async function _writeChangedRowsToShards(provider, dbPath, manifest, changedFileNames, rows) {
    const rowShard = manifest.row_shard = manifest.row_shard || {};
    const shards = manifest.shards = manifest.shards || [];
    let counts = {};
    // 割り当ての記録が無くても既にシャードに入っている行は、その場所を使い、他の写しを消す
    // （新しいシャードへ足すと同じ行が2本に残り、読む順で古い方が勝つため）。
    let locations = {};
    // 全シャードの中身が要るのは「割り当ての記録が無い行を書く時」だけ。割り当て済みの行の
    // 更新・削除では読まない（数万行のシートで1行の保存ごとに全シャードを読み直していた）。
    const needsShardScan = changedFileNames.some((fileName) => {
      if ((rows ? rows[fileName] : undefined) === undefined) return false;
      const assigned = rowShard[fileName];
      return !(assigned && shards.includes(assigned));
    });
    const readIndex = rows?.[_sheetShardIndex];
    if (needsShardScan && readIndex && shards.length === Object.keys(readIndex.counts).length
        && shards.every(name => Object.hasOwn(readIndex.counts, name))) {
      // 呼び出し元がこの保存のために全シャードを読んだ直後なら、その結果を使う。
      counts = { ...readIndex.counts };
      locations = readIndex.locations;
    } else if (needsShardScan) {
      const scanned = await _mapSheetReads(shards, name => _readSheetShard(provider, dbPath, name));
      shards.forEach((shardFileName, index) => {
        const shardRows = scanned[index] ? Object.keys(scanned[index].rows || {}) : [];
        counts[shardFileName] = shardRows.length;
        shardRows.forEach((name) => { (locations[name] || (locations[name] = [])).push(shardFileName); });
      });
    }
    const upsertsByShard = {};
    const removalsByShard = {};
    for (const fileName of changedFileNames) {
      const row = rows ? rows[fileName] : undefined;
      const existingAssignment = rowShard[fileName];
      const hasAssignment = !!existingAssignment && shards.includes(existingAssignment);
      if (row === undefined) {
        if (hasAssignment) {
          (removalsByShard[existingAssignment] || (removalsByShard[existingAssignment] = [])).push(fileName);
          delete rowShard[fileName];
        }
        continue;
      }
      let shardFileName = hasAssignment ? existingAssignment : null;
      if (!shardFileName) {
        const existing = (locations[fileName] || []).filter(name => shards.includes(name));
        if (existing.length) {
          shardFileName = existing[0];
          rowShard[fileName] = shardFileName;
          existing.slice(1).forEach((other) => {
            (removalsByShard[other] || (removalsByShard[other] = [])).push(fileName);
          });
        }
      }
      if (!shardFileName) {
        shardFileName = shards.find(name => (counts[name] || 0) < SHEET_CLOUD_SHARD_MAX_ROWS) || null;
        if (!shardFileName) {
          // Names can have gaps after a recovered migration; length is not an
          // unused index. Check the provider as well as the manifest.
          shardFileName = await _unusedSheetShardName(provider, dbPath, shards.length, shards);
          shards.push(shardFileName);
          counts[shardFileName] = 0;
        }
        rowShard[fileName] = shardFileName;
        counts[shardFileName] = (counts[shardFileName] || 0) + 1;
      }
      (upsertsByShard[shardFileName] || (upsertsByShard[shardFileName] = {}))[fileName] = row;
    }
    const touchedShards = new Set([...Object.keys(upsertsByShard), ...Object.keys(removalsByShard)]);
    for (const shardFileName of touchedShards) {
      const shard = await _readSheetShard(provider, dbPath, shardFileName);
      const mergedRows = { ...(shard ? shard.rows : {}) };
      const beforeRows = rows?.[_sheetReadRows];
      if (beforeRows) {
        const affected = [...Object.keys(upsertsByShard[shardFileName] || {}), ...(removalsByShard[shardFileName] || [])];
        for (const fileName of affected) {
          if (JSON.stringify(beforeRows[fileName] || null) !== JSON.stringify(mergedRows[fileName] || null)) {
            throw Object.assign(new Error('シートの保存待ち中にトピックが更新されています'), { status: 409, code: 'entry_revision_conflict' });
          }
        }
      }
      (removalsByShard[shardFileName] || []).forEach((fileName) => { delete mergedRows[fileName]; });
      Object.assign(mergedRows, upsertsByShard[shardFileName] || {});
      await _writeSheetShard(provider, dbPath, shardFileName, mergedRows);
    }
    await _writeSheetManifest(provider, dbPath, manifest);
  }

  // options.changedFileNames を渡すと、その行が属するシャード（分割済みの
  // 場合）だけを書き直す。渡さない呼び出し元（従来どおりstore.rows全体が
  // 変更され得る前提）は、分割済みシートに対しては全体を作り直す
  // （bulk操作向けのフォールバック。1行単位の呼び出し元は必ずヒントを渡す
  // よう更新済み — _upsertSheetStoreEntry・削除・rename等）。
  async function _writeSheetStore(provider, dbPath, store, options) {
    const normalized = _normalizeSheetStore(store, dbPath);
    normalized.modified = _nowIso();
    await _directoryHandle(provider, _normalizeFolderPath(dbPath), true);
    const changedFileNames = options && Array.isArray(options.changedFileNames) ? options.changedFileNames : null;
    const manifest = await _readSheetManifest(provider, dbPath);
    if (manifest) {
      if (changedFileNames) {
        await _writeChangedRowsToShards(provider, dbPath, manifest, changedFileNames, normalized.rows);
      } else {
        const affected = [...new Set([...Object.keys(normalized.rows[_sheetReadRows] || {}), ...Object.keys(normalized.rows)])];
        await _writeChangedRowsToShards(provider, dbPath, manifest, affected, normalized.rows);
      }
      return normalized;
    }
    if (_isLargeSheetRows(normalized.rows)) {
      await _migrateSheetRowsToShards(provider, dbPath, normalized.rows);
      return normalized;
    }
    await _writeVersionedJson(provider, _sheetStorePath(dbPath), normalized);
    return normalized;
  }

  async function _sheetStoreMode(provider, dbPath, signal, options = {}) {
    const store = await _readSheetStoreMaybe(provider, dbPath, signal, options.manifest);
    // A canonical store already determines the storage format. Value-write
    // guards still read the current column settings separately before writing.
    if (options.existingStoreOnly && store) return { enabled: true, store };
    const note = options.folderNote || await _folderFrontmatter(provider, dbPath).catch(() => ({ frontmatter: {} }));
    const fm = note.frontmatter || {};
    return {
      enabled: !!store || fm.meldex_registry !== 'memo-chat-v1' && (String(fm.storage || fm.sheet_storage || fm.entry_storage || fm.storage_backend || '').toLowerCase() === 'sqlite'
        || String(fm.cloud_storage || '').toLowerCase() === 'sheet-store-v1'),
      store,
      frontmatter: fm,
    };
  }

  const _sheetMigrationCheckedByBase = new Map();
  const _sheetMigrationInflight = new Map();

  async function _migrateMarkdownEntriesToSheetStore(provider, dbPath, store, signal) {
    const base = _normalizeFolderPath(dbPath);
    const scopeKey = JSON.stringify([provider?._mediaScope || '', provider?._dropboxLocation?.(base) || base]);
    // 同じシートへの移行は、中断信号の有無に関わらず1本にまとめる。中断信号つきの読込（シートを開く時の
    // 一覧読込）を別々に走らせると、同じ保管ファイルを古い版のまま二重に書いて2本目が必ず競合し、
    // 開いただけで「ほかの変更とぶつかりました」と競合の退避ファイルが残った（2026-12-07 テーマ網羅検査）。
    // まとめた移行は呼び出し元の中断では止めず、各呼び出し元は自分の中断だけで待つのをやめる。
    const waitWithSignal = (promise) => {
      if (!signal) return promise;
      if (signal.aborted) return Promise.reject(new DOMException('シートの読込が中断されました', 'AbortError'));
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new DOMException('シートの読込が中断されました', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
      });
    };
    if (_sheetMigrationInflight.has(scopeKey)) {
      return waitWithSignal(_sheetMigrationInflight.get(scopeKey));
    }
    if (signal?.aborted) throw new DOMException('シートの読込が中断されました', 'AbortError');
    const run = (async () => {
      let next = store || await _ensureSheetStore(provider, base);
      const addedFileNames = [];
      const entries = await _listDirectoryEntries(provider, base).catch(() => []);
      const mdCandidates = entries.filter(item => (
        item.handle?.kind === 'file' && item.name.endsWith('.md') && !item.name.startsWith('_') && item.name !== _basename(base) + '.md'
      ));
      const sig = mdCandidates.map(item => `${item.name}\0${item.handle?.providerId || ''}\0${item.handle?.revision || ''}`).sort().join('\n');
      const prevChecked = _sheetMigrationCheckedByBase.get(scopeKey);
      if (prevChecked && prevChecked.sig === sig && mdCandidates.every(item => next.rows[item.name] || prevChecked.nonEntryNames.has(item.name))) {
        return next;
      }
      const nonEntryNames = new Set(prevChecked?.sig === sig ? prevChecked.nonEntryNames : []);
      let readFailed = false;
      const pending = mdCandidates.filter(item => !next.rows[item.name] && !nonEntryNames.has(item.name));
      // まとめた移行は呼び出し元の中断では止めない（各呼び出し元は waitWithSignal で自分の中断だけ待つのをやめる）。
      const loaded = await _mapSheetReads(pending, async item => {
        if (readFailed) return null;
        const filePath = _joinPath(base, item.name);
        try {
          const parsed = await _readFrontmatterFile(provider, filePath, { skipMissingGuard: true });
          return { item, filePath, parsed };
        } catch (error) {
          readFailed = true;
          throw error;
        }
      });
      // Keep migration order and leave the store untouched if any read fails.
      for (const { item, filePath, parsed } of loaded) {
        if (String(parsed.frontmatter?.type || '') !== 'settings-entry') {
          nonEntryNames.add(item.name);
          continue;
        }
        next.rows[item.name] = {
          file_name: item.name,
          name: item.name.replace(/\.md$/i, ''),
          path: filePath,
          frontmatter: { ...(parsed.frontmatter || {}) },
          body: String(parsed.body || ''),
          updated: _nowIso(),
        };
        addedFileNames.push(item.name);
      }
      if (addedFileNames.length) next = await _writeSheetStore(provider, base, next, { changedFileNames: addedFileNames });
      _sheetMigrationCheckedByBase.delete(scopeKey);
      _sheetMigrationCheckedByBase.set(scopeKey, { sig, nonEntryNames });
      while (_sheetMigrationCheckedByBase.size > 512) _sheetMigrationCheckedByBase.delete(_sheetMigrationCheckedByBase.keys().next().value);
      return next;
    })();
    _sheetMigrationInflight.set(scopeKey, run);
    run.then(() => {}, () => {}).finally(() => { if (_sheetMigrationInflight.get(scopeKey) === run) _sheetMigrationInflight.delete(scopeKey); });
    return waitWithSignal(run);
  }

  async function _sheetStoreForRead(provider, dbPath, knownMode, signal) {
    const mode = knownMode || await _sheetStoreMode(provider, dbPath, signal);
    if (!mode.enabled) return null;
    const store = mode.store || await _ensureSheetStore(provider, dbPath);
    return _migrateMarkdownEntriesToSheetStore(provider, dbPath, store, signal);
  }

  async function _readSheetStoreEntry(provider, rawPath, options = {}) {
    let path = _normalizeFolderPath(rawPath);
    if (!/\.md$/i.test(path)) path += '.md';
    const dbPath = _dirname(path);
    const fileName = _sheetStoreFileName(path);
    const manifest = await _readSheetManifest(provider, dbPath);
    let row;
    const shardFileName = manifest?.row_shard?.[fileName];
    if (typeof shardFileName === 'string' && manifest.shards.includes(shardFileName)) {
      const shard = await _readSheetShard(provider, dbPath, shardFileName);
      if (!shard && typeof provider?.statPath === 'function' && await provider.statPath(_sheetShardPath(dbPath, shardFileName))) {
        throw new Error(`シートの保管ファイル（シャード ${shardFileName}）を読み取れませんでした。時間をおいてもう一度お試しください`);
      }
      if (shard?.rows?.[fileName]) {
        row = _normalizeSheetStore({ rows: { [fileName]: shard.rows[fileName] } }, dbPath).rows[fileName];
      }
    }
    if (!row) {
      // Missing/stale index entries still require the full legacy-compatible
      // reader. Reuse only the manifest from this read, never across requests.
      const mode = await _sheetStoreMode(provider, dbPath, undefined, { existingStoreOnly: true, manifest });
      const store = mode.store?.rows?.[fileName] ? mode.store : await _sheetStoreForRead(provider, dbPath, mode);
      if (!store) return null;
      row = store.rows[fileName];
    }
    // tombstone行（deleted:true）はfrontmatterを持たないため「無い」として扱う。
    // ここを素通りさせると空のfrontmatterを持つ生存エントリとして読めてしまい、
    // 直リンク経由の閲覧・編集で削除済み項目を誤って復活させてしまう。
    if (row?.deleted && options.includeDeleted) return { deleted: true, dbPath, fileName, path: _joinPath(dbPath, fileName) };
    if (!row || row.deleted) return null;
    return {
      dbPath,
      fileName,
      path: _joinPath(dbPath, fileName),
      frontmatter: { ...(row.frontmatter || {}), [_frontmatterReadRevision]: {
        provider, path: _joinPath(dbPath, fileName), row: JSON.stringify([row.frontmatter || {}, String(row.body || '')]),
      } },
      body: String(row.body || ''),
    };
  }

  // 分割済みシートの既存行の更新は、マニフェストとその行のシャード1本だけを読み書きする。
  // 全シャードを読んで全体を組み立て直す経路（数万行で数百通信）を通さない。
  // 置き場所の記録が無い・古い時は false を返し、呼び出し元が従来の全体経路で処理する。
  async function _upsertSheetStoreEntryInAssignedShard(provider, dbPath, manifest, fileName, nextRow, basis, normalizedPath) {
    const shardFileName = manifest?.row_shard?.[fileName];
    if (typeof shardFileName !== 'string' || !manifest.shards.includes(shardFileName)) return false;
    const shard = await _readSheetShard(provider, dbPath, shardFileName);
    if (!shard?.rows?.[fileName]) return false;
    const current = _normalizeSheetStore({ rows: { [fileName]: shard.rows[fileName] } }, dbPath).rows[fileName];
    if (!current) return false;
    if (basis?.row != null && (current.deleted || basis.provider !== provider || basis.path !== normalizedPath
        || JSON.stringify([current.frontmatter || {}, String(current.body || '')]) !== basis.row)) {
      throw Object.assign(new Error('トピックが別の画面または端末で更新されています'), { status: 409, code: 'entry_revision_conflict' });
    }
    const row = _normalizeSheetStore({ rows: { [fileName]: nextRow } }, dbPath).rows[fileName];
    // shard.rows は読んだ版（rev）を持つ。同じシャードを他の端末が先に書き換えていれば、
    // 条件付き保存がここで競合として止める。
    const mergedRows = { ...shard.rows, [fileName]: row };
    await _writeSheetShard(provider, dbPath, shardFileName, mergedRows);
    return true;
  }

  async function _upsertSheetStoreEntry(provider, path, frontmatter, body) {
    const normalized = /\.md$/i.test(_normalizeFolderPath(path)) ? _normalizeFolderPath(path) : _normalizeFolderPath(path) + '.md';
    const dbPath = _dirname(normalized);
    const fileName = _sheetStoreFileName(normalized);
    const fm = { ...(frontmatter || {}) };
    const basis = fm[_frontmatterReadRevision];
    if (!fm.type) fm.type = 'settings-entry';
    const manifest = await _readSheetManifest(provider, dbPath);
    if (manifest && await _upsertSheetStoreEntryInAssignedShard(provider, dbPath, manifest, fileName, {
      file_name: fileName,
      name: _sheetStoreEntityName(fileName),
      path: _joinPath(dbPath, fileName),
      frontmatter: fm,
      body: String(body || ''),
      updated: _nowIso(),
    }, basis, normalized)) return;
    let store = await _ensureSheetStore(provider, dbPath, manifest);
    if (basis?.row != null) {
      const current = store.rows[fileName];
      if (!current || current.deleted || basis.provider !== provider || basis.path !== normalized
          || JSON.stringify([current.frontmatter || {}, String(current.body || '')]) !== basis.row) {
        throw Object.assign(new Error('トピックが別の画面または端末で更新されています'), { status: 409, code: 'entry_revision_conflict' });
      }
    }
    if (!fm.type) fm.type = 'settings-entry';
    store.rows[fileName] = {
      file_name: fileName,
      name: _sheetStoreEntityName(fileName),
      path: _joinPath(dbPath, fileName),
      frontmatter: fm,
      body: String(body || ''),
      updated: _nowIso(),
    };
    return _writeSheetStore(provider, dbPath, store, { changedFileNames: [fileName] });
  }

  // クラウド版の削除は /outliner/delete という全種別共通の経路（フォルダツリー・
  // ノート・ボード・シートすべてで共用）を通るため、シート専用の分岐をここに
  // 閉じ込める。デスクトップ版の delete_sheet_entry_if_needed()
  // （app/meldex_api_outliner.py）と対称の役割。呼び出し元
  // （_deleteOutlinerPathToTrash）は物理ファイルの移動より必ず先にこれを呼び、
  // tombstone（deleted:true）を書いてから物理を動かす。順序を逆にすると
  // 「物理は消えたがtombstoneが無い＝デスクトップへ削除が伝わらない」という
  // 既知の残作業（AGENT_INBOX.md 2026-08-08）と同じ状態を作ってしまう。
  // 対象がシート保管ファイルの行でない場合（通常のノート・ボード・フォルダ等、
  // または シート保管が未使用のフォルダ）は null を返し、呼び出し元は既存の
  // 挙動のまま物理ファイルの削除だけを行う。
  //
  // 対象パスが既に `.md` で終わっている場合だけ判定する（`.md`を持たない
  // フォルダ削除にまで拡張子を補って判定すると、たまたま同名のシート行
  // `<フォルダ名>.md` が同じ親フォルダに存在した時、無関係な行を誤って
  // tombstone化してしまう。フォルダにはそもそも拡張子が無いので、ここで
  // 補完はしない）。
  //
  // シート保管の読み取り（`_sheetStoreForRead`）が例外を投げた場合はcatchで
  // 握りつぶさず呼び出し元へ伝播させる。ここを握りつぶして null を返すと、
  // 一時的なDropbox障害時に「シート保管の状態が確認できないまま物理だけ
  // 消す」という、この関数が解消しようとしている元のバグをそのまま
  // 再現してしまう（デスクトップ版の delete_sheet_entry_if_needed が
  // strict=True で例外を上位へ投げるのと対称）。
  async function _deleteSheetStoreEntryIfNeeded(provider, rawPath, options = {}) {
    const path = _normalizeFolderPath(rawPath || '');
    if (!path || !/\.md$/i.test(path) || _basename(path).startsWith('_')) return null;
    const dbPath = _dirname(path);
    if (_isProductionManagementSheetMetadataPath(dbPath)) return null;
    const store = await _sheetStoreForRead(provider, dbPath);
    if (!store) return null;
    const fileName = _sheetStoreFileName(path);
    const existing = store.rows[fileName];
    if (!existing || existing.deleted) return null;
    const previousRow = { ...existing };
    const now = _nowIso();
    const tombstone = { file_name: fileName, deleted: true, deletedAt: now, updated: now };
    // A virtual row has no physical file to move. Persist its recovery copy
    // before the first destructive write, including an exact deletion version.
    await options.beforeDelete?.({ schema_version: 1, dbPath, fileName, previousRow, tombstone });
    store.rows[fileName] = tombstone;
    await _writeSheetStore(provider, dbPath, store, { changedFileNames: [fileName] });
    return { ok: true, deleted_id: fileName, dbPath, fileName, previousRow };
  }
  internals._deleteSheetStoreEntryIfNeeded = _deleteSheetStoreEntryIfNeeded;

  // 削除の確認（gb-cloud-delete-confirmation.js）で使う、シートの保管ファイルにだけある行の状態（2026-11-22）。
  // 行ごとのファイルが無い行は Dropbox の状態を引けず、行の削除も、追加した行の取り消しも
  // 「削除対象の状態を確認できません」で必ず止まっていた。行の識別と中身で確かめ、変わったら止める。
  async function _sheetStoreRowConfirmationMetadata(provider, rawPath) {
    const path = _normalizeFolderPath(rawPath || '');
    if (!path || !/\.md$/i.test(path) || _basename(path).startsWith('_')) return null;
    const dbPath = _dirname(path);
    if (_isProductionManagementSheetMetadataPath(dbPath)) return null;
    const store = await _sheetStoreForRead(provider, dbPath);
    const fileName = _sheetStoreFileName(path);
    const row = store?.rows?.[fileName];
    if (!row || row.deleted) return null;
    const body = String(row.body || '');
    return {
      kind: 'file',
      meta: {
        id: String(row.frontmatter?._id || row.frontmatter?.id || `sheet-row:${_joinPath(dbPath, fileName)}`),
        revision: JSON.stringify([row.frontmatter || {}, body, row.updated || '']),
      },
      size: body.length,
    };
  }
  internals._sheetStoreRowConfirmationMetadata = _sheetStoreRowConfirmationMetadata;

  // _deleteSheetStoreEntryIfNeeded が書いたtombstoneを、その直後の物理ファイル
  // 移動が失敗した時だけ元に戻す（デスクトップ側のロールバック
  // sync_sheet_entry_if_needed(strict=True) と対称）。これが無いと、移動失敗時に
  // 「シート上は削除済み表示・物理ファイルは元の場所に残ったまま」という
  // 中途半端な状態が残る。
  async function _restoreSheetStoreEntryAfterFailedDelete(provider, dbPath, fileName, previousRow) {
    if (!dbPath || !fileName || !previousRow) return;
    const store = await _ensureSheetStore(provider, dbPath).catch(() => null);
    if (!store) return;
    store.rows[fileName] = { ...previousRow, updated: _nowIso() };
    await _writeSheetStore(provider, dbPath, store, { changedFileNames: [fileName] }).catch(() => {});
  }
  internals._restoreSheetStoreEntryAfterFailedDelete = _restoreSheetStoreEntryAfterFailedDelete;

  async function _restoreTrashedSheetStoreEntry(provider, path, meta) {
    const backup = meta?.sheet_row_backup;
    const receipt = meta?.sheet_row_restored;
    if (!backup && !receipt) return false;
    if ((backup || receipt).schema_version !== 1) throw new Error('回答の復元情報の版に対応していません');
    const normalized = _normalizeFolderPath(path);
    const { dbPath, fileName, previousRow, tombstone } = backup || receipt;
    if (normalized !== _joinPath(dbPath, fileName) || (backup && (!previousRow?.frontmatter || !tombstone?.deleted))) {
      throw new Error('回答の復元情報が一致しません');
    }
    await _requireUnlocked(provider, dbPath, { action: 'restore' });
    await _requireUnlocked(provider, normalized, { action: 'restore' });
    if (await _pathExists(provider, normalized)) {
      throw Object.assign(new Error('回答の復元先に同名のファイルがあります'), { status: 409, code: 'RESTORE_CONFLICT' });
    }
    const store = await _sheetStoreForRead(provider, dbPath);
    if (!store) throw new Error('回答の復元先が見つかりません');
    const current = store.rows[fileName];
    const contents = row => JSON.stringify(row ? { ...row, updated: '' } : null);
    if (receipt) {
      const observed = await _sheetRowRecoveryReceipt(dbPath, fileName, current);
      if (observed.row_hash !== receipt.row_hash) throw Object.assign(new Error('回答の復元先は他の操作で変更されています'), { status: 409, code: 'RESTORE_CONFLICT' });
      return receipt;
    }
    // The response may have been lost after the successful write. Returning
    // success for the same contents makes retry safe without recreating its ID.
    const restoredReceipt = await _sheetRowRecoveryReceipt(dbPath, fileName, previousRow);
    if (contents(current) === contents(previousRow)) return restoredReceipt;
    if (JSON.stringify(current) !== JSON.stringify(tombstone)) {
      throw Object.assign(new Error('回答の復元先は他の操作で変更されています'), { status: 409, code: 'RESTORE_CONFLICT' });
    }
    store.rows[fileName] = { ...previousRow, updated: _nowIso() };
    await _writeSheetStore(provider, dbPath, store, { changedFileNames: [fileName] });
    return restoredReceipt;
  }
  internals._restoreTrashedSheetStoreEntry = _restoreTrashedSheetStoreEntry;
  async function _sheetRowRecoveryReceipt(dbPath, fileName, row) {
    const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    const bytes = new TextEncoder().encode(JSON.stringify(canonical(row ? { ...row, updated: '' } : null)));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return { schema_version: 1, dbPath, fileName, row_hash: [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('') };
  }
  async function _completeSheetRowTrashRestore(provider, metaPath, meta, receipt) {
    if (typeof provider.writeJsonMerged !== 'function') throw new Error('回答の復元結果を安全に記録できません');
    await provider.writeJsonMerged(metaPath, current => {
      const sameBackup = !!meta.sheet_row_backup && JSON.stringify(current?.sheet_row_backup) === JSON.stringify(meta.sheet_row_backup);
      const sameReceipt = !!current?.sheet_row_restored && JSON.stringify(current.sheet_row_restored) === JSON.stringify(receipt);
      if (!current || (!sameBackup && !sameReceipt)) {
        throw Object.assign(new Error('回答の復元情報は他の操作で変更されています'), { status: 409 });
      }
      // Preserve retry verification without retaining an invisible copy of the
      // answer's contents once the restored row is durable.
      const { sheet_row_backup, ...rest } = current;
      return { ...rest, sheet_row_restored: receipt };
    });
  }
  internals._completeSheetRowTrashRestore = _completeSheetRowTrashRestore;
  internals._sheetRowTrashText = row => ['---', ...Object.entries(row.frontmatter || {}).map(
    ([key, value]) => `${key}: ${_jsonValue(value)}`), '---', '', String(row.body || '')].join('\n');

  async function _uniqueSheetEntryStem(provider, dbPath, name) {
    const base = _safeFileStem(name, '無題');
    const physical = await _uniqueName(provider, dbPath, base, '.md');
    const store = await _sheetStoreForRead(provider, dbPath);
    const used = new Set(Object.keys(store?.rows || {}).map(key => key.toLowerCase()));
    if (!used.has((physical + '.md').toLowerCase())) return physical;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base} ${index}`;
      const fileName = candidate + '.md';
      if (!used.has(fileName.toLowerCase()) && !await _pathExists(provider, _joinPath(dbPath, fileName))) return candidate;
    }
    throw new Error('同名トピックが多すぎます');
  }

  async function _readSheetEntryAttachmentDocument(provider, path) {
    const stored = await _readSheetStoreEntry(provider, path);
    return stored ? { frontmatter: stored.frontmatter, body: stored.body } : null;
  }

  async function _patchSheetEntryAttachments(provider, path, frontmatter, expectedRevision) {
    const dbPath = _dirname(_normalizeFolderPath(path));
    const basis = frontmatter?.[_frontmatterReadRevision];
    const knownStoreRow = basis?.provider === provider && basis.path === _normalizeFolderPath(path);
    if (!knownStoreRow && !(await _sheetStoreMode(provider, dbPath)).enabled) return false;
    if (typeof provider.writeJsonMerged !== 'function') throw new Error('リンク情報を安全に保存できません');
    const fileName = _sheetStoreFileName(path);
    // Independent reads share network latency, but every guard must finish
    // successfully before opening the conditional write.
    const [, , manifest] = await Promise.all([
      _requireUnlocked(provider, dbPath, { action: 'entry-attachments' }),
      _requireUnlocked(provider, path, { action: 'entry-attachments' }),
      _readSheetManifest(provider, dbPath),
    ]);
    const shard = manifest?.row_shard?.[fileName];
    if (manifest && !shard) throw Object.assign(new Error('トピックが見つかりません'), { status: 404 });
    const storePath = shard ? _sheetShardPath(dbPath, shard) : _sheetStorePath(dbPath);
    await provider.writeJsonMerged(storePath, current => {
      const row = current?.rows?.[fileName];
      if (!row || row.deleted) throw Object.assign(new Error('トピックが見つかりません'), { status: 404 });
      if (frontmatter.id && String(row.frontmatter?.id || '') !== String(frontmatter.id)) {
        throw Object.assign(new Error('回答の識別子が変わっています'), { status: 409 });
      }
      if (Number(row.frontmatter?.meldex_revision || 0) !== Number(expectedRevision)) {
        throw Object.assign(new Error('このトピックは他の端末で更新されています'), { status: 409 });
      }
      const now = _nowIso();
      return { ...current, modified: now, rows: { ...current.rows, [fileName]: {
        ...row, updated: now, frontmatter: { ...row.frontmatter,
          entry_attachments: frontmatter.entry_attachments,
          meldex_revision: Number(expectedRevision) + 1,
        },
      } } };
    });
    return true;
  }

  internals.sheetEntryAttachmentDocument = {
    read: _readSheetEntryAttachmentDocument,
    patch: _patchSheetEntryAttachments,
  };

  function _entityPayloadFromParsed(path, parsed) {
    const properties = Object.create(null);
    Object.entries(parsed.frontmatter.properties || {}).forEach(([prop, rawList]) => {
      properties[prop] = _normalizeCandidates(rawList).map((candidate, index) => ({
        value: candidate.value || '',
        status: candidate.status || '案',
        note: candidate.note || '',
        file: path,
        body: '',
        relations: Array.isArray(candidate.relations) ? candidate.relations : (Array.isArray(parsed.frontmatter.relations) ? parsed.frontmatter.relations : []),
        created: candidate.created || '',
        rich_html: candidate.rich_html || '',
        ...(Object.prototype.hasOwnProperty.call(candidate, 'created_by') ? { created_by: candidate.created_by } : {}),
        ...(Array.isArray(candidate.published_in) ? { published_in: [...candidate.published_in] } : {}),
        ...(candidate.link ? { link: { ...candidate.link } } : {}),
        ...(typeof candidate.candidate_id === 'string' && candidate.candidate_id ? { candidate_id: candidate.candidate_id } : {}),
        ...(parsed.frontmatter.id ? { entry_id: String(parsed.frontmatter.id) } : {}),
        property: prop,
        candidate_index: index,
        entry_revision: Number(parsed.frontmatter.meldex_revision || 0),
      }));
    });
    return {
      entity: parsed.frontmatter.display_title || _sheetStoreEntityName(path),
      path,
      properties,
      // Match native entity reads: whitespace belongs to the saved Markdown
      // (indentation, hard breaks, and empty lines), including in save receipts.
      page_content: String(parsed.body || ''),
      quick_memo: parsed.frontmatter.quick_memo === true,
      quick_memo_legacy_title: parsed.frontmatter.quick_memo === true && !Object.hasOwn(parsed.frontmatter, 'quick_memo_title'),
      _quick_memo_title: parsed.frontmatter.quick_memo === true && !parsed.frontmatter.display_title
        ? String(parsed.frontmatter.quick_memo_title || '') : null,
      id: parsed.frontmatter.id || '',
      entry_attachments: Array.isArray(parsed.frontmatter.entry_attachments) ? parsed.frontmatter.entry_attachments : [],
      revision: Number(parsed.frontmatter.meldex_revision || 0),
      relations: Array.isArray(parsed.frontmatter.relations) ? parsed.frontmatter.relations : [],
    };
  }

  // The committed record is already in memory. Keep it out of durable write receipts.
  function _withValueEntitySnapshot(result, path, parsed, body) {
    return body?._return_entity === true
      ? { ...result, entity_snapshot: _entityPayloadFromParsed(path, parsed) } : result;
  }

  // ---- 先頭だけ先に表示するための「行の目次」 ----
  // 数万行のシートは、初めて開く端末で全シャード（数百本・百MB超）を読み終えるまで何も表示できなかった。
  // シャードごとの行の目次（行名・ID・列名）を派生ファイルへ置き、目次と先頭のシャードだけで表示を始める。
  // 目次は各シャードの版（Dropboxのrev）つきで、フォルダ一覧の版と一致するシャードの分だけを信用する。
  // 版が合わないシャードは本体を読んで補うので、旧版・デスクトップ版・別端末が目次を知らずに
  // シャードを書き換えても誤った行は出ない。目次は消しても作り直せる（正本はシャード）。
  const SHEET_CLOUD_INDEX_FILE = '_meldex_sheet.cloud.index.json';
  const SHEET_CLOUD_INDEX_KIND = 'meldex-cloud-sheet-index-v1';
  const SHEET_WINDOW_MIN_SHARDS = 4;
  const SHEET_WINDOW_MAX_STALE_SHARDS = 24;
  const SHEET_WINDOW_FIRST_SHARDS = 3;
  const _sheetWindowStates = new Map();
  const _sheetIndexWrites = new Map();

  function _sheetIndexPath(dbPath) {
    return _joinPath(_normalizeFolderPath(dbPath), SHEET_CLOUD_INDEX_FILE);
  }

  function _sheetScopeKey(provider, base) {
    return JSON.stringify([provider?._mediaScope || '', provider?._dropboxLocation?.(base) || base]);
  }

  // シャード1本の目次。シャードの中身だけで決まる（他のシャードやマニフェストに依存しない）。
  // 行: [シャード内のキー, ファイル名, 表示名, ID, 種別(0=行 1=削除印 2=行以外), 更新時刻, 表示名と違う時だけ元の行名]
  function _sheetShardIndexEntry(shard, revision) {
    const rows = [];
    const props = new Set();
    Object.entries(shard?.rows || {}).forEach(([key, row]) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const fileName = _sheetStoreFileName(row.file_name || row.path || key);
      const stamp = String(row.deletedAt || row.updated || '');
      if (row.deleted) { rows.push([key, fileName, '', '', 1, stamp, '']); return; }
      const fm = row.frontmatter && typeof row.frontmatter === 'object' && !Array.isArray(row.frontmatter) ? row.frontmatter : {};
      const isEntry = String(fm.type || 'settings-entry') === 'settings-entry';
      const name = typeof fm.display_title === 'string' && fm.display_title
        ? fm.display_title : _sheetStoreEntityName(row.name || fileName);
      if (isEntry && fm.properties && typeof fm.properties === 'object' && !Array.isArray(fm.properties)) {
        Object.entries(fm.properties).forEach(([prop, raw]) => {
          if (!prop.startsWith('_') && !props.has(prop) && _normalizeCandidates(raw).length) props.add(prop);
        });
      }
      const rawName = _sheetStoreEntityName(row.name || fileName);
      rows.push([key, fileName, name, fm.id ? String(fm.id) : '', isEntry ? 0 : 2, stamp, rawName === name ? '' : rawName]);
    });
    return { rev: String(revision || ''), rows, props: [...props] };
  }

  function _validSheetShardIndexEntry(entry) {
    return !!entry && typeof entry === 'object' && typeof entry.rev === 'string' && !!entry.rev
      && Array.isArray(entry.props) && Array.isArray(entry.rows)
      && entry.rows.every(row => Array.isArray(row) && row.length >= 7
        && typeof row[0] === 'string' && typeof row[1] === 'string' && typeof row[2] === 'string');
  }

  // リンク辞書作り用に、シャードを1本ずつ読んで名前・場所・読みの列だけを抜き、本体はすぐ手放す。
  // 全体を組み立てる読み方は、全行とその写しと本文を同時に持つため、大きいシートでは数百MBの山になる。
  // 行の選び方は _readShardedRawStore と同じ。取り込み前の物理ファイルがある・読めないシャードがある時は
  // null を返し、呼び出し元が従来どおり全体を読む。
  async function _readSheetRowsForLinkDict(provider, dbPath, manifest, wantedProps, context, parallel) {
    const names = [...new Set((manifest.shards || []).filter(name => typeof name === 'string'))];
    const entries = await _listDirectoryEntries(provider, dbPath);
    const physical = entries.filter(item => item.handle?.kind === 'file' && item.name.endsWith('.md')
      && !item.name.startsWith('_') && item.name !== _basename(dbPath) + '.md').map(item => item.name);
    if (physical.some(name => !manifest.row_shard?.[name])) return null;
    const revisions = await _listedSheetShardRevisions(provider, dbPath, names);
    const slim = new Array(names.length);
    let next = 0, unreadable = false;
    await Promise.all(Array.from({ length: Math.min(parallel, names.length) }, async () => {
      while (next < names.length && !unreadable) {
        const at = next++;
        const release = _holdSheetShardTexts(provider, _sheetShardPath(dbPath, names[at]));
        try {
          const shard = await _readSheetShardForFullRead(provider, dbPath, names[at], revisions?.get(names[at]));
          if (!shard) { unreadable = true; return; }
          const listed = context?.revisions?.get(names[at]);
          if (listed && shard[_jsonReadRevision]?.revision === listed) context.fresh.set(names[at], _sheetShardIndexEntry(shard, listed));
          slim[at] = Object.entries(shard.rows || {})
            .filter(([, row]) => row && typeof row === 'object' && !Array.isArray(row)).map(([key, row]) => {
              const all = row.frontmatter?.properties || {};
              const properties = {};
              for (const prop of wantedProps) if (Object.prototype.hasOwnProperty.call(all, prop)) properties[prop] = all[prop];
              return [key, { file_name: row.file_name, name: row.name, path: row.path, updated: row.updated,
                deleted: row.deleted, deletedAt: row.deletedAt, frontmatter: { properties } }];
            });
        } finally { release(); }
      }
    }));
    if (unreadable) return null;
    const rows = {}, sources = {};
    slim.forEach((list, index) => list.forEach(([key, row]) => {
      if (rows[key] && !_preferShardCopy(manifest, key, names[index], row, rows[key], sources[key])) return;
      rows[key] = row;
      sources[key] = names[index];
    }));
    const store = _normalizeSheetStore({ rows }, dbPath);
    return physical.every(name => store.rows[name]) ? store : null;
  }

  // 目次を裏で作り直す。表示は待たせない。書けない（閲覧専用・編集ロック・競合）時は何もしない。
  function _refreshSheetIndexInBackground(provider, base, context) {
    const scopeKey = _sheetScopeKey(provider, base);
    if (_sheetIndexWrites.has(scopeKey)) return _sheetIndexWrites.get(scopeKey);
    const run = (async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      const { names, revisions, index, fresh, listedIndexRevision } = context;
      const cache = _sheetShardTexts.get(provider);
      const shards = {};
      let changed = false, parsed = 0;
      for (const name of names) {
        const revision = revisions.get(name);
        const current = index?.shards?.[name];
        let entry = fresh?.get(name) || null;
        if (!entry && _validSheetShardIndexEntry(current) && current.rev === revision) entry = current;
        if (!entry && cache) {
          const remembered = cache.entries.get(_sheetShardTextKey(provider, _sheetShardPath(base, name)));
          if (remembered && remembered.revision === revision) {
            entry = _sheetShardIndexEntry(JSON.parse(remembered.content), revision);
            if (++parsed % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
          }
        }
        if (!entry || entry.rev !== revision) continue;
        shards[name] = entry;
        if (entry !== current) changed = true;
      }
      if (!changed || !Object.keys(shards).length) return false;
      if (provider?._mediaScope !== undefined && _sheetScopeKey(provider, base) !== scopeKey) return false;
      await _requirePwaProvider('readwrite');
      await _requireUnlocked(provider, _sheetIndexPath(base), { action: 'sheet-index' });
      const bytes = new TextEncoder().encode(JSON.stringify({ kind: SHEET_CLOUD_INDEX_KIND, schema_version: 1, shards }));
      await provider.uploadBytesConditional(_sheetIndexPath(base), bytes,
        index?.[_jsonReadRevision]?.revision ?? listedIndexRevision ?? null);
      return true;
    })().catch(() => false);
    _sheetIndexWrites.set(scopeKey, run);
    run.finally(() => { if (_sheetIndexWrites.get(scopeKey) === run) _sheetIndexWrites.delete(scopeKey); });
    return run;
  }

  function _pivotRowFromShardRow(base, key, row, expected) {
    const normalized = row && _normalizeSheetStore({ rows: { [key]: row } }, base).rows[expected.fileName];
    if (!normalized || normalized.deleted) return null;
    const fm = normalized.frontmatter || {};
    if (String(fm.type || '') !== 'settings-entry') return null;
    const name = typeof fm.display_title === 'string' && fm.display_title
      ? fm.display_title : _sheetStoreEntityName(normalized.name || expected.fileName);
    if (name !== expected.name) return null;
    return _entityRowFromEntry(_joinPath(base, expected.fileName), name, fm, null);
  }

  // 目次から「どの行がどのシャードにあるか」を組み立てる。全体を読む時と同じ規則で行を決める。
  // 使えない条件が1つでもあれば null か { fallback } を返し、呼び出し元が従来どおり全体を読む。
  async function _sheetIndexSnapshot(provider, base, signal, knownManifest) {
    const manifest = knownManifest === undefined ? await _readSheetManifest(provider, base) : knownManifest;
    if (!manifest) return null;
    const names = [...new Set((manifest.shards || []).filter(name => typeof name === 'string'))];
    if (names.length < SHEET_WINDOW_MIN_SHARDS) return null;
    let listed;
    try { listed = await _listDirectoryEntries(provider, base); } catch { return null; }
    const revisions = new Map();
    const mdCandidates = [];
    let listedIndexRevision = null;
    for (const item of listed || []) {
      if (item?.handle?.kind !== 'file') continue;
      const revision = String(item.handle.revision || '');
      if (item.name === SHEET_CLOUD_INDEX_FILE) listedIndexRevision = revision || null;
      else if (revision) revisions.set(item.name, revision);
      if (item.name.endsWith('.md') && !item.name.startsWith('_') && item.name !== _basename(base) + '.md') mdCandidates.push(item);
    }
    if (names.some(name => !revisions.get(name))) return null;
    const context = { names, revisions, index: null, fresh: new Map(), listedIndexRevision, manifest };
    let index = null;
    if (listedIndexRevision) {
      try { index = await _readVersionedJson(provider, _sheetIndexPath(base)); } catch { index = null; }
      if (!(index && index.kind === SHEET_CLOUD_INDEX_KIND && index.shards && typeof index.shards === 'object' && !Array.isArray(index.shards))) index = null;
    }
    context.index = index;
    if (signal?.aborted) throw new DOMException('シートの読込が中断されました', 'AbortError');
    const stale = names.filter(name => !(index && _validSheetShardIndexEntry(index.shards[name]) && index.shards[name].rev === revisions.get(name)));
    // 目次が無い・古すぎる時は全体を読む。読み終えた後に呼び出し元が目次を作り直す。
    if (!index || stale.length > SHEET_WINDOW_MAX_STALE_SHARDS) return { fallback: true, context };
    const loaded = new Map();
    const loadShards = async (shardNames) => {
      const wanted = shardNames.filter(name => !loaded.has(name));
      const shards = await _mapSheetReads(wanted, name => _readSheetShardForFullRead(provider, base, name, revisions.get(name)), signal);
      wanted.forEach((name, i) => loaded.set(name, shards[i]));
      return wanted.every(name => !!loaded.get(name));
    };
    if (!await loadShards(stale)) return { fallback: true, context };
    const entryOf = (name) => {
      if (!stale.includes(name)) return index.shards[name];
      if (!context.fresh.has(name)) {
        const shard = loaded.get(name);
        context.fresh.set(name, _sheetShardIndexEntry(shard, shard[_jsonReadRevision]?.revision || ''));
      }
      return context.fresh.get(name);
    };
    // 全体を読む時（_readShardedRawStore → _normalizeSheetStore → 一覧化）と同じ規則で行を決める。
    const winners = {};
    const properties = new Set();
    for (const shardName of names) {
      const entry = entryOf(shardName);
      entry.props.forEach(prop => { if (typeof prop === 'string' && !prop.startsWith('_')) properties.add(prop); });
      for (const row of entry.rows) {
        const key = row[0];
        const previous = winners[key];
        if (previous && !_preferShardCopy(manifest, key, shardName, { updated: row[5] }, { updated: previous.row[5] }, previous.shard)) continue;
        winners[key] = { shard: shardName, row };
      }
    }
    const byFileName = {};
    Object.entries(winners).forEach(([key, winner]) => { byFileName[winner.row[1]] = { key, ...winner }; });
    // 物理.mdの取り込みが要るかもしれない時は、取り込みを行う全体読込へ任せる。
    const checked = _sheetMigrationCheckedByBase.get(_sheetScopeKey(provider, base));
    const sig = mdCandidates.map(item => `${item.name}\0${item.handle?.providerId || ''}\0${item.handle?.revision || ''}`).sort().join('\n');
    if (!mdCandidates.every(item => byFileName[item.name] || (checked && checked.sig === sig && checked.nonEntryNames.has(item.name)))) {
      return { fallback: true, context };
    }
    return { manifest, names, revisions, stale, context, loaded, loadShards, entryOf, byFileName, properties };
  }

  // 目次と先頭のシャードだけでシートの一覧を返す（表示内容は全体を読んだ時と同じ順・同じ行になる）。
  async function _readPivotWindowFromSheetStore(provider, base, folderNote, limit, signal) {
    const snapshot = await _sheetIndexSnapshot(provider, base, signal);
    if (!snapshot || snapshot.fallback) return snapshot;
    const { stale, context, loaded, loadShards, byFileName, properties } = snapshot;
    const order = {};
    Object.values(byFileName).forEach((item) => {
      if (item.row[4] !== 0) return;
      order[item.row[2]] = { key: item.key, shard: item.shard, fileName: item.row[1], name: item.row[2], id: String(item.row[3] || '') };
    });
    const ordered = Object.values(order);
    // 先頭から、最初の数本のシャードに入っている行までを実データで返す（全体を読んだ時の並びの先頭と一致する）。
    const firstShards = [];
    let prefix = 0;
    for (; prefix < ordered.length; prefix += 1) {
      const shardName = ordered[prefix].shard;
      if (firstShards.includes(shardName)) continue;
      if (firstShards.length >= SHEET_WINDOW_FIRST_SHARDS || prefix >= limit) break;
      firstShards.push(shardName);
    }
    if (!await loadShards(firstShards)) return { fallback: true, context };
    if (signal?.aborted) throw new DOMException('シートの読込が中断されました', 'AbortError');
    const entities = {};
    for (let i = 0; i < prefix; i += 1) {
      const item = ordered[i];
      const pivotRow = _pivotRowFromShardRow(base, item.key, loaded.get(item.shard)?.rows?.[item.key], item);
      // 一覧の版が30秒古く、読んだシャードの方が新しいことがある。食い違ったら全体読込へ任せる。
      if (!pivotRow) return { fallback: true, context };
      entities[item.name] = pivotRow;
    }
    const stubs = [];
    for (let i = prefix; i < ordered.length; i += 1) {
      stubs.push([ordered[i].name, ordered[i].id, _joinPath(base, ordered[i].fileName)]);
    }
    const scopeKey = _sheetScopeKey(provider, base);
    _sheetWindowStates.delete(scopeKey);
    _sheetWindowStates.set(scopeKey, { order });
    while (_sheetWindowStates.size > 8) _sheetWindowStates.delete(_sheetWindowStates.keys().next().value);
    if (stale.length) void _refreshSheetIndexInBackground(provider, base, context);
    const result = {
      entities,
      entity_stubs: stubs,
      properties: [...properties].sort((a, b) => a.localeCompare(b, 'ja')),
      new_format: true,
      cloud_sheet_store: true,
      windowed: stubs.length > 0,
      total_entities: ordered.length,
      hydrated_count: prefix,
    };
    const attachmentFolder = await _attachmentFolderForSheet(provider, base, folderNote);
    if (attachmentFolder) result.attachment_folder = attachmentFolder;
    return result;
  }

  // リンク辞書の材料（行名と、読みに使う列の値）を目次から作る。読みに使う列を持たないシャードは読まない。
  // 以前は起動のたびに、保存先にある全シートの全シャードを読んでいた（数万行のシートで数百通信）。
  async function _sheetLinkDictRowsFromIndex(provider, base, neededProps, knownManifest) {
    const snapshot = await _sheetIndexSnapshot(provider, base, undefined, knownManifest);
    if (!snapshot) return null;
    if (snapshot.fallback) return snapshot;
    const { names, stale, context, loaded, loadShards, entryOf, byFileName } = snapshot;
    const needed = new Set(neededProps);
    const shardsWithReadings = names.filter(name => entryOf(name).props.some(prop => needed.has(prop)));
    if (!await loadShards(shardsWithReadings)) return { fallback: true, context };
    const withReadings = new Set(shardsWithReadings);
    const rows = [];
    for (const item of Object.values(byFileName)) {
      if (item.row[4] === 1) continue;
      let properties = {};
      if (withReadings.has(item.shard)) {
        const normalized = _normalizeSheetStore({ rows: { [item.key]: loaded.get(item.shard)?.rows?.[item.key] } }, base).rows[item.row[1]];
        if (!normalized || normalized.deleted) return { fallback: true, context };
        properties = normalized.frontmatter?.properties || {};
      }
      rows.push({ name: item.row[6] || item.row[2], path: _joinPath(base, item.row[1]), properties });
    }
    if (stale.length) void _refreshSheetIndexInBackground(provider, base, context);
    return { rows };
  }
  internals._sheetLinkDictRowsFromIndex = _sheetLinkDictRowsFromIndex;
  internals._refreshSheetIndexInBackground = _refreshSheetIndexInBackground;

  // 先に表示した一覧の続き（名前で指定された行）を、その行が入っているシャードだけ読んで返す。
  async function _readPivotWindowSlice(provider, body, signal) {
    const base = _normalizeFolderPath(body?.path || '');
    const wanted = [...new Set((Array.isArray(body?.entity_names) ? body.entity_names : []).map(name => String(name || '')).filter(Boolean))];
    const statusFilter = String(body?.status_filter || '');
    const entities = {};
    const properties = new Set();
    const add = (name, row) => {
      entities[name] = row;
      Object.keys(row).forEach((key) => { if (!key.startsWith('_')) properties.add(key); });
    };
    const scopeKey = _sheetScopeKey(provider, base);
    const state = statusFilter ? null : _sheetWindowStates.get(scopeKey);
    let missing = wanted;
    if (state) {
      const byShard = new Map();
      missing = [];
      wanted.forEach((name) => {
        const item = state.order[name];
        if (!item) { missing.push(name); return; }
        if (!byShard.has(item.shard)) byShard.set(item.shard, []);
        byShard.get(item.shard).push(item);
      });
      const shardNames = [...byShard.keys()];
      let revisions = null;
      try {
        revisions = new Map((await _listDirectoryEntries(provider, base))
          .filter(item => item?.handle?.kind === 'file' && item.handle.revision)
          .map(item => [item.name, String(item.handle.revision)]));
      } catch { revisions = null; }
      const shards = await _mapSheetReads(shardNames,
        name => _readSheetShardForFullRead(provider, base, name, revisions?.get(name)), signal);
      shardNames.forEach((shardName, i) => {
        byShard.get(shardName).forEach((item) => {
          const row = _pivotRowFromShardRow(base, item.key, shards[i]?.rows?.[item.key], item);
          if (row) add(item.name, row); else missing.push(item.name);
        });
      });
    }
    if (missing.length) {
      // 置き場所が分からない・先に表示した時から変わった行は、全体を読んで答える。
      _sheetWindowStates.delete(scopeKey);
      const full = await _readPivot(provider, base, statusFilter, signal);
      missing.forEach((name) => { if (full?.entities?.[name]) add(name, full.entities[name]); });
    }
    return {
      entities,
      properties: [...properties].sort((a, b) => a.localeCompare(b, 'ja')),
      new_format: true,
      windowed_slice: true,
    };
  }
  internals._readPivotWindowSlice = _readPivotWindowSlice;

  async function _readPivotFromSheetStore(provider, dbPath, filters, mode, signal, folderNote) {
    const base = _normalizeFolderPath(dbPath);
    const store = await _sheetStoreForRead(provider, base, mode, signal);
    const entities = {};
    const properties = new Set();
    Object.values(store?.rows || {}).forEach((row) => {
      const fm = row.frontmatter || {};
      if (String(fm.type || '') !== 'settings-entry') return;
      const fileName = _sheetStoreFileName(row.file_name || row.path || row.name);
      const filePath = _joinPath(base, fileName);
      const entityName = typeof fm.display_title === "string" && fm.display_title ? fm.display_title : _sheetStoreEntityName(row.name || fileName);
      const pivotRow = _entityRowFromEntry(filePath, entityName, fm, filters);
      Object.keys(pivotRow).filter(key => !key.startsWith('_')).forEach(key => properties.add(key));
      entities[entityName] = pivotRow;
    });
    const result = {
      entities,
      properties: [...properties].sort((a, b) => a.localeCompare(b, 'ja')),
      new_format: true,
      cloud_sheet_store: true,
    };
    const attachmentFolder = await _attachmentFolderForSheet(provider, base, folderNote);
    if (attachmentFolder) result.attachment_folder = attachmentFolder;
    return result;
  }

  function _entityRowFromEntry(entryPath, entityName, frontmatter, filters) {
    const entity = Object.assign(Object.create(null), { _entry_path: entryPath, _revision: Number(frontmatter.meldex_revision || 0) });
    if (frontmatter.created) entity._created = String(frontmatter.created);
    if (frontmatter.quick_memo === true && !frontmatter.display_title) entity._quick_memo_title = String(frontmatter.quick_memo_title || '');
    if (Array.isArray(frontmatter.entry_attachments)) entity._entry_attachments = frontmatter.entry_attachments;
    if (frontmatter.display_icon) entity._display_icon = String(frontmatter.display_icon);
    if (frontmatter.id) entity._id = frontmatter.id;
    if (frontmatter.modified) entity._modified = String(frontmatter.modified);
    if (frontmatter.modified_by) entity._modified_by = String(frontmatter.modified_by);
    const properties = frontmatter.properties && typeof frontmatter.properties === 'object' && !Array.isArray(frontmatter.properties)
      ? frontmatter.properties
      : {};
    const statusFilters = filters && filters.length ? new Set(filters) : null;
    Object.entries(properties).forEach(([propName, rawList]) => {
      const rows = _normalizeCandidates(rawList)
        .map((candidate, index) => ({ candidate, index }))
        .filter(({ candidate }) => !statusFilters || statusFilters.has(candidate.status))
        .map(({ candidate, index }) => ({
          value: candidate.value || '',
          status: candidate.status || '案',
          note: candidate.note || '',
          file: entryPath,
          body: '',
          relations: Array.isArray(candidate.relations) ? candidate.relations : (Array.isArray(frontmatter.relations) ? frontmatter.relations : []),
          created: candidate.created || '',
          rich_html: candidate.rich_html || '',
          ...(typeof candidate.candidate_id === 'string' && candidate.candidate_id ? { candidate_id: candidate.candidate_id } : {}),
          ...(frontmatter.id ? { entry_id: String(frontmatter.id) } : {}),
          ...(Object.prototype.hasOwnProperty.call(candidate, 'created_by') ? { created_by: candidate.created_by } : {}),
          ...(Array.isArray(candidate.published_in) ? { published_in: [...candidate.published_in] } : {}),
          ...(candidate.link ? { link: { ...candidate.link } } : {}),
          property: propName,
          candidate_index: index,
          entry_revision: Number(frontmatter.meldex_revision || 0),
        }));
      if (rows.length) entity[propName] = rows;
    });
    return entity;
  }

  // 添付フォルダはシートの行ではないが、フォルダツリーからは実フォルダとして開けるようにする
  // （デスクトップ版 registered_attachment_folder_name と同じく、記録がある名前だけを対象にする）。
  async function _attachmentFolderForSheet(provider, folderPath, knownNote) {
    const attachments = window.MeldexSheetAttachments;
    if (!attachments) return '';
    try {
      const note = knownNote || await _folderFrontmatter(provider, folderPath);
      const name = attachments.attachmentFolderNameFromFrontmatter(note?.frontmatter);
      if (!name) return '';
      const entry = await _resolveEntryHandle(provider, _joinPath(folderPath, name)).catch(() => null);
      return entry?.kind === 'directory' ? name : '';
    } catch (_) {
      return '';
    }
  }

  async function _readPivot(provider, dbPath, statusFilter, signal, options = {}) {
    const base = _normalizeFolderPath(dbPath);
    const directNote = typeof provider.readBytesSnapshot === 'function'
      ? await _folderFrontmatter(provider, base, { forDisplay: true }) : null;
    // A successful download of the definition inside the folder also proves
    // that its parent is a directory. Legacy folders can lack that file.
    if (!directNote?.path) {
      const entry = await _resolveEntryHandle(provider, base);
      if (!entry || entry.kind !== 'directory') throw new Error(`シートが見つかりません: ${base}`);
    }
    // Reuse this request's current definition for its read-only decisions.
    // Later requests still fetch it again; write guards keep their fresh reads.
    const folderNote = directNote || await _folderFrontmatter(provider, base);
    const kind = await _databaseKind(provider, base, folderNote);
    const filters = statusFilter ? String(statusFilter).split(',').map(v => v.trim()).filter(Boolean) : null;
    if (kind === 'settings-db') {
      // 画面が「先頭だけ先に」を求めていて絞り込みが無い時は、目次と先頭のシャードだけで返す。
      const windowLimit = !filters && Number(options.windowLimit) > 0 ? Math.max(60, Math.min(5000, Number(options.windowLimit))) : 0;
      const windowed = windowLimit ? await _readPivotWindowFromSheetStore(provider, base, folderNote, windowLimit, signal) : null;
      if (windowed && !windowed.fallback) return windowed;
      // 先頭表示を試した時に読んだマニフェストは、この読込の中でだけ使い回す（同じファイルを2回取らない）。
      const mode = await _sheetStoreMode(provider, base, signal, { folderNote, manifest: windowed?.context?.manifest });
      if (mode.enabled) {
        const full = await _readPivotFromSheetStore(provider, base, filters, mode, signal, folderNote);
        // 全体を読み終えたので、次に開く端末のために目次を裏で作り直す。
        if (windowed?.fallback) void _refreshSheetIndexInBackground(provider, base, windowed.context);
        return full;
      }
    }
    const entities = {};
    const properties = new Set();
    let entries = (await _listDirectoryEntries(provider, base)).filter(item =>
      item.handle.kind === 'file' && item.name.endsWith('.md') && !item.name.startsWith('_'));
    const prefetchResult = await provider.prefetchSheetTexts?.(base, signal);
    if (['zip-member', 'file-size', 'content-hash', 'listing-changed'].includes(prefetchResult)) {
      entries = (await _listDirectoryEntries(provider, base)).filter(item =>
        item.handle.kind === 'file' && item.name.endsWith('.md') && !item.name.startsWith('_'));
    }
    const loadedEntries = await _mapSheetReads(entries, async item => ({
      item,
      parsed: _parsedSheetText(provider, _joinPath(base, item.name), await provider.readText(_joinPath(base, item.name))),
    }), signal);
    for (const { item, parsed } of loadedEntries) {
      const filePath = _joinPath(base, item.name);
      const type = String(parsed.frontmatter?.type || '');
      if (type === 'settings-entry') {
        const row = _entityRowFromEntry(filePath, item.name.replace(/\.md$/i, ''), parsed.frontmatter, filters);
        Object.keys(row).filter(key => !key.startsWith('_')).forEach(key => properties.add(key));
        entities[parsed.frontmatter.display_title || item.name.replace(/\.md$/i, '')] = row;
      } else if (type === 'calendar-event') {
        const row = {};
        CALENDAR_DB_FIELDS.forEach((field) => {
          const value = parsed.frontmatter[field];
          if (value == null || value === '') return;
          properties.add(field);
          row[field] = [{
            value: field === 'members' && Array.isArray(value) ? JSON.stringify(value) : String(value),
            status: '採用',
            note: '',
            file: filePath,
            body: '',
            relations: [],
            created: parsed.frontmatter.created || '',
            property: field,
            candidate_index: 0,
          }];
        });
        entities[parsed.frontmatter.display_title || item.name.replace(/\.md$/i, '')] = row;
      }
    }
    const result = {
      entities,
      properties: [...properties].sort((a, b) => a.localeCompare(b, 'ja')),
      new_format: true,
      calendar_db: kind === 'calendar-db',
    };
    const attachmentFolder = await _attachmentFolderForSheet(provider, base, folderNote);
    if (attachmentFolder) result.attachment_folder = attachmentFolder;
    return result;
  }

  // Desktop と同じくホームフォルダを最優先にし、その後で登録済みソースフォルダを探す。
  // Dropbox provider の相対パス "" は Cloud のホームフォルダ（vault root）を表す。
  // ホーム（vault）内の標準クイックメモの候補。デスクトップ版のホームは vault/MeldexHome
  // （meldex_home_folder_sharing の HOME_FOLDER_DIR_NAME）なので、本体のシートはまず
  // MeldexHome/クイックメモ にある。vault 直下の クイックメモ は旧構成・テンプレート由来で、
  // 登録印が無いまま残っていることがある（2026-11-20、スマホから送信できなかった真因）。
  const _QUICK_MEMO_HOME_FOLDERS = ['MeldexHome/クイックメモ', 'クイックメモ'];

  async function _quickMemoRoots(provider) {
    const registry = window.MeldexSourceFolderRegistry;
    const roots = typeof registry.loadOutlinerRoots === 'function' ? await registry.loadOutlinerRoots()
      : (await registry.loadRegistry({ writeIfMissing: false })).roots.map(root => registry.toOutlinerRoot(root));
    const sources = roots.filter(root => root && root.visible !== false && /^__dropbox_root__\/[^/]+$/.test(root.path));
    return [{
      id: '__meldex_home__', path: '', name: 'ホームフォルダ',
      dropboxPath: provider?.getVaultPath?.() || window.MeldexDropboxAuth?.getVaultPath?.() || '',
      home: true,
    }, ...sources];
  }

  function _quickMemoPathInsideRoot(path, root, allowRoot = true) {
    const target = String(path || ''), base = String(root?.path || '');
    if (!base) {
      // 仮想ソースパスは登録済みsource rootとの一致が必要。空rootで全Dropboxへ
      // 書ける扱いにせず、ホームの標準クイックメモ配下だけを許可する。ホーム外へ
      // 移動した保存先は、従来どおり登録済みsource rootとの一致を必須にする。
      // デスクトップ版のホームは vault/MeldexHome なので、その標準クイックメモも許可する。
      return _QUICK_MEMO_HOME_FOLDERS.some(homeMemo => target === homeMemo || target.startsWith(homeMemo + '/'));
    }
    return (allowRoot && target === base) || target.startsWith(base + '/');
  }

  function _quickMemoRootForPath(path, roots, allowRoot = true) {
    return roots.find(root => root?.path && _quickMemoPathInsideRoot(path, root, allowRoot))
      || roots.find(root => !root?.path && _quickMemoPathInsideRoot(path, root, allowRoot));
  }

  function _quickMemoDisplayPath(path, root) {
    const suffix = String(path || '').slice(String(root?.path || '').length).replace(/^\/+/, '');
    return (root?.name || 'Dropbox') + (suffix ? '/' + suffix : '');
  }

  function _quickMemoFolderName(folder, roots) {
    const root = roots.find(item => item.path === folder);
    return root?.dropboxPath ? _basename(root.dropboxPath) : _basename(folder);
  }

  async function _quickMemoScope(provider) {
    const account = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
    return JSON.stringify([account?.account_id || '', provider.getVaultPath?.() || '']);
  }

  const _QUICK_MEMO_TARGET_CACHE_PREFIX = 'meldex-quick-memo-target:v3:';
  const _quickMemoTargetMemory = new Map();
  const _quickMemoTargetInflight = new Map();
  let _quickMemoTargetCacheGeneration = 0;

  function _quickMemoTargetCacheKey(scope) {
    let hash = 2166136261;
    for (const ch of String(scope || '')) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
    return _QUICK_MEMO_TARGET_CACHE_PREFIX + (hash >>> 0).toString(16);
  }

  // クイックメモ用シートの定義を読む。本体は今の形式ではシート定義（_meldex_sheet.json）に目印を書くので
  // そちらを先に見る。旧い形式（「シート名.md」の先頭の設定欄）の保存先も引き続き読む。
  // 一覧（entries）は呼び出し側が既に取ったものを使い、定義ファイル1つだけを読む（無ければ null）。
  async function _quickMemoSheetDefinition(provider, folder, noteName, entries) {
    const has = name => entries.some(entry => entry.kind === 'file' && entry.name === name);
    let schemaFm = null;
    if (has(SHEET_SCHEMA_FILE)) {
      const path = _joinPath(folder, SHEET_SCHEMA_FILE);
      schemaFm = _parseFrontmatter(await provider.readText(path), path).frontmatter || null;
      if (schemaFm?.meldex_registry === 'quick-memo-v1' || (schemaFm?.type && schemaFm.type !== 'settings-db')) {
        return schemaFm;
      }
    }
    const candidates = noteName === 'クイックメモ.md' ? [noteName] : [noteName, 'クイックメモ.md'];
    for (const candidate of candidates) {
      if (!has(candidate)) continue;
      const legacyFm = _parseFrontmatter(await provider.readText(_joinPath(folder, candidate))).frontmatter || null;
      if (legacyFm?.type === 'settings-db' && legacyFm.meldex_registry === 'quick-memo-v1') {
        return schemaFm
          ? { ...legacyFm, ...schemaFm, type: 'settings-db', meldex_registry: 'quick-memo-v1' }
          : legacyFm;
      }
      if (!schemaFm && legacyFm) return legacyFm;
    }
    return schemaFm;
  }

  async function _validateQuickMemoTarget(provider, roots, cached) {
    const path = String(cached?.quick_memo_folder || '');
    const root = _quickMemoRootForPath(path, roots);
    if (!path || !root) return null;
    try {
      const noteName = _quickMemoFolderName(path, roots) + '.md';
      const entries = await provider.listEntries(path);
      const fm = await _quickMemoSheetDefinition(provider, path, noteName, entries);
      if (!fm || fm.type !== 'settings-db' || fm.meldex_registry !== 'quick-memo-v1') return null;
      return { quick_memo_folder: path, display_path: _quickMemoDisplayPath(path, root) };
    } catch (error) {
      // "Missing" is the only reason to try a different sheet. Permissions,
      // connectivity and namespace failures must keep their original evidence
      // and must never silently redirect a pending memo to another root.
      if (error?.status === 404 || error?.name === 'NotFoundError'
          || /^(?:not_found|path\/not_found)(?:\/|$)/.test(String(error?.code || error?.message || ''))) return null;
      throw error;
    }
  }

  async function _preferredQuickMemoTarget(provider, roots) {
    const found = [];
    for (const root of roots) {
      if (root.home) {
        // デスクトップ版と同じ契約: ホームの標準クイックメモ（MeldexHome/クイックメモ を優先）が
        // 本体の保存先なら、ソースフォルダを全走査せずに採用する。
        for (const homeMemo of _QUICK_MEMO_HOME_FOLDERS) {
          const homeTarget = await _validateQuickMemoTarget(provider, roots, { quick_memo_folder: homeMemo });
          if (homeTarget) return homeTarget;
        }
        continue;
      }
      // 通常構成は登録ルート直下の「クイックメモ」。ここが正本なら、
      // 大量の兄弟フォルダーを列挙せずに保存先を確定できる。
      const child = await _validateQuickMemoTarget(provider, roots, {
        quick_memo_folder: _joinPath(root.path, 'クイックメモ'),
      });
      if (child) {
        // デスクトップ版と同じ契約: 既定のホーム/クイックメモが存在する場合は
        // ソースフォルダを全走査せず、必ず本体の保存先として採用する。
        if (root.home) return child;
        found.push(child);
        continue;
      }
      // クイックメモシート自体をDropboxフォルダーとして登録した構成も許可する。
      const rootSheet = await _validateQuickMemoTarget(provider, roots, {
        quick_memo_folder: root.path,
      });
      if (rootSheet) found.push(rootSheet);
    }
    if (found.length > 1) throw _error(409, 'クイックメモの保存先が複数見つかりました。Meldexファイルの登録を確認してください。');
    return found[0] || null;
  }

  async function _discoverQuickMemoTarget(provider, roots) {
    const marked = [], legacy = [], visited = new Set();
    const queue = roots.map(root => root.path);
    while (queue.length) {
      const folder = queue.shift();
      if (visited.has(folder)) continue;
      visited.add(folder);
      if (visited.size > 10000) throw new Error('クイックメモの保存先を特定できません。Meldexファイルで本体のシートがあるフォルダを登録してください');
      // 読取失敗を「存在しない」に置き換えると、別の保存先を選んでしまう。
      const entries = await provider.listEntries(folder);
      const noteName = _quickMemoFolderName(folder, roots) + '.md';
      let isSheet = false;
      const fm = await _quickMemoSheetDefinition(provider, folder, noteName, entries);
      if (fm) {
        isSheet = fm.type === 'settings-db';
        if (isSheet && fm.meldex_registry === 'quick-memo-v1') marked.push(folder);
        else if (isSheet && _quickMemoFolderName(folder, roots) === 'クイックメモ') legacy.push(folder);
      }
      if (!isSheet) {
        const directories = entries.filter(entry => entry.kind === 'directory' && !/^[._]/.test(entry.name));
        const preferred = directories.filter(entry => entry.name === 'クイックメモ');
        const remaining = directories.filter(entry => entry.name !== 'クイックメモ');
        // 既定シートを先に確認し、巨大なDropbox配下の全走査でCloud版がタイムアウトするのを避ける。
        queue.unshift(...preferred.map(entry => _joinPath(folder, entry.name)));
        queue.push(...remaining.map(entry => _joinPath(folder, entry.name)));
      }
    }
    const registry = window.MeldexSourceFolderRegistry, unique = new Map();
    for (const path of marked.length ? marked : legacy) {
      const location = registry.resolveDropboxLocation?.(path);
      unique.set(location ? JSON.stringify([location.namespaceKind, location.path.toLowerCase()]) : path, path);
    }
    const candidates = [...unique.values()];
    if (candidates.length !== 1) {
      throw new Error(candidates.length
        ? 'クイックメモのシートが複数あります。Meldexファイルで本体の保存先フォルダだけを表示して再試行してください'
        : 'Meldex本体のクイックメモシートが見つかりません。Meldexファイルで本体と同じDropboxフォルダを登録してください。メモは送信待ちに保持します');
    }
    const path = candidates[0], root = _quickMemoRootForPath(path, roots);
    return { quick_memo_folder: path, display_path: _quickMemoDisplayPath(path, root) };
  }

  async function _quickMemoTarget(provider) {
    const scope = await _quickMemoScope(provider);
    const memory = _quickMemoTargetMemory.get(scope);
    if (memory) return { ...memory };
    if (_quickMemoTargetInflight.has(scope)) return _quickMemoTargetInflight.get(scope);
    const generation = _quickMemoTargetCacheGeneration;
    let active = true;
    let timer;
    const read = (async () => {
      const roots = await _quickMemoRoots(provider);
      const key = _quickMemoTargetCacheKey(scope);
      let cached = null;
      try { cached = JSON.parse(window.localStorage?.getItem(key) || 'null'); } catch {}
      const validated = await _validateQuickMemoTarget(provider, roots, cached);
      const target = validated
        || await _preferredQuickMemoTarget(provider, roots)
        || await _discoverQuickMemoTarget(provider, roots);
      if (active && generation === _quickMemoTargetCacheGeneration) {
        _quickMemoTargetMemory.set(scope, target);
        try { window.localStorage?.setItem(key, JSON.stringify(target)); } catch {}
      }
      return { ...target };
    })();
    const task = Promise.race([read, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('保存先の確認に時間がかかっています。今すぐ再送してください')), 12000);
    })]).finally(() => {
      active = false;
      clearTimeout(timer);
      // A timed-out/invalidated read must not erase a newer retry's task.
      if (_quickMemoTargetInflight.get(scope) === task) _quickMemoTargetInflight.delete(scope);
    });
    _quickMemoTargetInflight.set(scope, task);
    return task;
  }

  function _invalidateQuickMemoTargetCache() {
    _quickMemoTargetCacheGeneration += 1;
    _quickMemoTargetMemory.clear();
    _quickMemoTargetInflight.clear();
  }
  if (typeof window.addEventListener === 'function') {
    ['meldex:batch-paths-renamed', 'meldex:file-path-renamed', 'meldex:dropbox-auth-session-changed', 'meldex:workspaces-changed']
      .forEach(type => window.addEventListener(type, _invalidateQuickMemoTargetCache));
  }

  async function _quickMemoFolder(provider, rawPath, file) {
    const path = _normalizeFolderPath(rawPath);
    const roots = await _quickMemoRoots(provider);
    if (String(rawPath).replace(/\\/g, '/').split('/').some(part => part === '..' || part === '.')
      || !roots.some(root => _quickMemoPathInsideRoot(path, root, !file))) {
      throw Object.assign(new Error('登録済みDropboxフォルダ内の保存先を指定してください'), { status: 403 });
    }
    const folder = file ? _dirname(path) : path;
    const name = _quickMemoFolderName(folder, roots);
    if (file && (!/\.md$/i.test(path) || _basename(path) === name + '.md' || /^[._]/.test(_basename(path)))) {
      throw Object.assign(new Error('クイックメモの保存先が不正です'), { status: 400 });
    }
    // 今の形式のシート定義を先に読み、無い時・目印が欠けている時だけ旧い「シート名.md」や「クイックメモ.md」を読む（「無い」以外の失敗はそのまま返す）。
    const isNotFound = error => error?.status === 404 || error?.name === 'NotFoundError'
      || /^(?:not_found|path\/not_found)(?:\/|$)/.test(String(error?.code || error?.message || ''));
    const schemaPath = _joinPath(folder, SHEET_SCHEMA_FILE);
    let fm = null;
    try { fm = _parseFrontmatter(await provider.readText(schemaPath), schemaPath).frontmatter; }
    catch (error) {
      if (!isNotFound(error)) throw error;
    }
    if (!fm || (fm.type === 'settings-db' && fm.meldex_registry !== 'quick-memo-v1')) {
      const candidates = name === 'クイックメモ' ? [name + '.md'] : [name + '.md', 'クイックメモ.md'];
      for (const candidate of candidates) {
        let legacyFm = null;
        try { legacyFm = _parseFrontmatter(await provider.readText(_joinPath(folder, candidate))).frontmatter; }
        catch (error) {
          if (!isNotFound(error)) throw error;
          continue;
        }
        if (legacyFm?.type === 'settings-db' && legacyFm.meldex_registry === 'quick-memo-v1') {
          fm = fm ? { ...legacyFm, ...fm, type: 'settings-db', meldex_registry: 'quick-memo-v1' } : legacyFm;
          break;
        }
        if (!fm && legacyFm) fm = legacyFm;
      }
    }
    if (!fm || fm.type !== 'settings-db') throw new Error('保存先のシートを確認できません');
    return { path, folder, name, frontmatter: fm };
  }

  async function _quickMemoRecord(provider, path, store) {
    const row = store?.rows?.[_basename(path)];
    if (row?.deleted) throw Object.assign(new Error('このメモは削除されています。入力を保持しています'), { status: 409 });
    let content = row ? _frontmatterText(row.frontmatter, row.body) : '', legacyEtag = '';
    if (!row) {
      const stat = await provider.statPath(path);
      if (!stat) return null;
      content = await provider.readText(path);
      legacyEtag = String(stat.meta?.rev || (await provider.getMetadata?.(path))?.rev || '');
    }
    const parsed = _parseFrontmatter(content);
    if (parsed.frontmatter.quick_memo !== true || !parsed.frontmatter.quick_memo_id) {
      throw Object.assign(new Error('保存先は別のメモです。入力を保持しています'), { status: 409 });
    }
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
    const etag = 'quick-memo:' + [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
    return { path, content, etag, parsed, legacy_etag: legacyEtag };
  }

  // 1件のメモの書き込み内容を確かめる（版の一致・識別情報・読み取り専用の列）。1件ずつの保存と
  // まとめた保存で同じ判定を使う。
  function _quickMemoPlannedWrite(current, body, sheet) {
    if ((body.create_only && current) || (current && body.if_match_etag !== current.etag)
      || (!current && !body.create_only)) {
      throw Object.assign(new Error('クイックメモが別の画面で変更されています。入力を保持して再読み込みしてください'), { status: 409 });
    }
    const parsed = _parseFrontmatter(String(body.content || ''));
    const fm = parsed.frontmatter;
    if (fm.type !== 'settings-entry' || fm.quick_memo !== true || !fm.quick_memo_id
      || (current && current.parsed.frontmatter.quick_memo_id !== fm.quick_memo_id)) {
      throw Object.assign(new Error('クイックメモの識別情報が一致しません'), { status: 409 });
    }
    const previousProperties = current?.parsed.frontmatter.properties || {};
    const changedProperties = [...new Set([...Object.keys(previousProperties), ...Object.keys(fm.properties || {})])].filter(key =>
      JSON.stringify(fm.properties[key]) !== JSON.stringify(previousProperties[key]));
    if (changedProperties.some(key => Array.isArray(sheet.computed_props) && sheet.computed_props.includes(key))) {
      throw Object.assign(new Error('この列は自動計算のため直接編集できません'), { status: 403, code: 'COMPUTED_PROPERTY_READONLY' });
    }
    if (changedProperties.some(key => sheet.property_types?.[key]?.source)) {
      throw Object.assign(new Error('この列は自動取得のため直接編集できません'), { status: 403, code: 'IMPORT_PROPERTY_READONLY' });
    }
    return { parsed, fm };
  }

  // 送信待ちのクイックメモをまとめて扱う（2026-11-26）。1件ずつ送ると、保存先の確認・
  // ロックの取得と解除・シートの保管ファイルの読み書きを件数ぶん繰り返し、スマホでは
  // 1件数十秒〜1分かかっていた。まとめた保存は、保管ファイルを1回読んで1回で書く。
  // 編集ロックの確認はメモごとに行い、変更履歴もメモごとに残す。書き込めないメモ
  // （版の不一致など）はそのメモだけ失敗として返し、他のメモは保存する。
  // 保管ファイルへの書き込み自体が失敗した時は、どのメモも保存しない（全部が送信待ちに残る）。
  function _quickMemoBatchPaths(folder, rawPaths) {
    const paths = (Array.isArray(rawPaths) ? rawPaths : []).map(path => _normalizeFolderPath(path));
    if (!paths.length || paths.length > 50 || new Set(paths).size !== paths.length
      || paths.some(path => !path || _dirname(path) !== folder)) {
      throw Object.assign(new Error('まとめて送るクイックメモの保存先が不正です'), { status: 400 });
    }
    return paths;
  }

  // 同じフォルダの2件目以降は、保存先の確認（登録済みの場所・シートの印）を1件目と共有し、
  // 名前の規則だけを確かめる（_quickMemoFolder と同じ規則）。
  function _quickMemoBatchAssertNames(paths, sheetName) {
    for (const path of paths) {
      const base = _basename(path);
      if (!/\.md$/i.test(path) || base === sheetName + '.md' || /^[._]/.test(base)
        || String(path).split('/').some(part => part === '..' || part === '.')) {
        throw Object.assign(new Error('クイックメモの保存先が不正です'), { status: 400 });
      }
    }
  }

  async function _quickMemoBatchRead(provider, rawFolder, rawPaths) {
    let requested = [];
    try { requested = JSON.parse(String(rawPaths || '[]')); } catch {}
    const folderPath = _normalizeFolderPath(rawFolder);
    const paths = _quickMemoBatchPaths(folderPath, requested);
    const { folder, name } = await _quickMemoFolder(provider, paths[0], true);
    _quickMemoBatchAssertNames(paths, name);
    const store = await _readSheetStoreMaybe(provider, folder);
    const items = [];
    for (const path of paths) {
      try {
        const current = await _quickMemoRecord(provider, path, store);
        items.push(current ? { path, content: current.content, etag: current.etag, legacy_etag: current.legacy_etag } : { path, missing: true });
      } catch (error) {
        items.push({ path, error: String(error?.message || error), status: Number(error?.status || 0) || 409 });
      }
    }
    return { ok: true, folder, items };
  }

  async function _quickMemoBatchWrite(provider, rawFolder, body) {
    const scope = await _quickMemoScope(provider);
    const requested = Array.isArray(body?.items) ? body.items : [];
    const folderPath = _normalizeFolderPath(rawFolder);
    const paths = _quickMemoBatchPaths(folderPath, requested.map(item => item?.path));
    const { folder, name, frontmatter: sheet } = await _quickMemoFolder(provider, paths[0], true);
    _quickMemoBatchAssertNames(paths, name);
    await _requireUnlocked(provider, folder, { action: 'quick-memo-save' });
    for (const path of paths) await _requireUnlocked(provider, path, { action: 'quick-memo-save' });
    const store = await _readSheetStoreMaybe(provider, folder);
    const next = store || _emptySheetStore(folder);
    if (!store) await _assertSheetStoreMissing(provider, folder);
    const results = [], accepted = [];
    for (const [index, path] of paths.entries()) {
      const item = requested[index] || {};
      try {
        const current = await _quickMemoRecord(provider, path, store);
        accepted.push({ path, current, ..._quickMemoPlannedWrite(current, item, sheet) });
      } catch (error) {
        results.push({ path, ok: false, status: Number(error?.status || 0) || 409, code: String(error?.code || ''), error: String(error?.message || error) });
      }
    }
    if (!accepted.length) return { ok: true, results };
    const history = _sharedEditHistory();
    const prepared = [];
    try {
      for (const entry of accepted) {
        if (history?.prepare) {
          prepared.push(await history.prepare(provider, entry.path,
            entry.current ? _sharedHistoryContent(history, entry.current.parsed) : '',
            { frontmatter: entry.fm, body: entry.parsed.body }, history.actor?.(null, body) || {}, '', !!entry.current,
            { snapshotPath: folder, snapshotKind: 'folder', fileKind: 'settings-entry' }));
        }
        next.rows[_basename(entry.path)] = {
          file_name: _basename(entry.path), name: _sheetStoreEntityName(entry.path), path: entry.path,
          frontmatter: entry.fm, body: entry.parsed.body, updated: _nowIso(),
        };
      }
      if (await _quickMemoScope(provider) !== scope) throw new Error('Dropboxアカウントが変わったため保存を中止しました。入力を保持しています');
      await _writeSheetStore(provider, folder, next, { changedFileNames: accepted.map(entry => _basename(entry.path)) });
    } catch (error) {
      for (const entry of prepared) await history?.abort?.(entry)?.catch?.(() => {});
      throw error;
    }
    for (const entry of prepared) history?.commit?.(entry, '');
    for (const entry of accepted) {
      const saved = await _quickMemoRecord(provider, entry.path, next);
      results.push({ path: entry.path, ok: true, etag: saved.etag });
    }
    return { ok: true, results };
  }

  async function _quickMemoFile(provider, rawPath, method, body) {
    const scope = await _quickMemoScope(provider);
    const { path, folder, frontmatter: sheet } = await _quickMemoFolder(provider, rawPath, true);
    if (method !== 'GET') {
      await _requireUnlocked(provider, folder, { action: 'quick-memo-save' });
      await _requireUnlocked(provider, path, { action: 'quick-memo-save' });
    }
    const store = await _readSheetStoreMaybe(provider, folder);
    const current = await _quickMemoRecord(provider, path, store);
    if (method === 'GET') {
      if (!current) throw Object.assign(new Error('not_found'), { status: 404 });
      return { path, content: current.content, etag: current.etag, legacy_etag: current.legacy_etag };
    }
    const { parsed, fm } = _quickMemoPlannedWrite(current, body, sheet);
    // 物理.mdを別途作らず、本体が読む既存シート保管ファイルへ同じ行として保存する。
    const next = store || _emptySheetStore(folder);
    if (!store) await _assertSheetStoreMissing(provider, folder);
    next.rows[_basename(path)] = {
      file_name: _basename(path), name: _sheetStoreEntityName(path), path,
      frontmatter: fm, body: parsed.body, updated: _nowIso(),
    };
    const history = _sharedEditHistory();
    await _trackSharedEdit(history, provider, {
      path, currentContent: current ? _sharedHistoryContent(history, current.parsed) : '',
      nextContent: { frontmatter: fm, body: parsed.body },
      actor: history?.actor?.(null, body) || null, exists: !!current,
      snapshotPath: folder, snapshotKind: 'folder', fileKind: 'settings-entry',
    }, async () => {
      if (await _quickMemoScope(provider) !== scope) throw new Error('Dropboxアカウントが変わったため保存を中止しました。入力を保持しています');
      return _writeSheetStore(provider, folder, next, { changedFileNames: [_basename(path)] });
    });
    const saved = await _quickMemoRecord(provider, path, next);
    return { ok: true, path, etag: saved.etag };
  }

  async function _quickMemoFiles(provider, rawPath) {
    const { folder, name } = await _quickMemoFolder(provider, rawPath, false);
    const store = await _readSheetStoreMaybe(provider, folder);
    const paths = new Set(Object.values(store?.rows || {}).filter(row => !row.deleted
      && row.frontmatter?.quick_memo === true).map(row => _joinPath(folder, row.file_name)));
    const entries = await provider.listEntries(folder);
    for (const entry of entries) {
      if (entry.kind === 'file' && /\.md$/i.test(entry.name) && !/^[._]/.test(entry.name)
        && entry.name !== name + '.md' && !store?.rows?.[entry.name]) {
        const path = _joinPath(folder, entry.name);
        if (_parseFrontmatter(await provider.readText(path)).frontmatter.quick_memo === true) paths.add(path);
      }
    }
    return [...paths].map(path => ({ path, name: _basename(path), kind: 'file' }));
  }

  async function _listDatabases(provider) {
    const folders = await _findDatabaseFolders(provider, '', 6);
    return folders.map(({ path, kind }) => ({
      path,
      name: _basename(path),
      relPath: path,
      rootName: 'vault',
      type: kind === 'calendar-db' ? 'calendar' : 'database',
    })).sort((a, b) => a.path.localeCompare(b.path, 'ja'));
  }

  async function _readEntity(provider, rawPath) {
    let path = _normalizeFolderPath(rawPath);
    const storeEntry = await _readSheetStoreEntry(provider, path, { includeDeleted: true });
    if (storeEntry?.deleted) throw Object.assign(new Error(`トピックが見つかりません: ${rawPath}`), { status: 404 });
    if (storeEntry) {
      return _entityPayloadFromParsed(storeEntry.path, {
        frontmatter: storeEntry.frontmatter,
        body: storeEntry.body,
      });
    }
    let entry = await _resolveEntryHandle(provider, path);
    if (!entry && !/\.md$/i.test(path)) {
      path += '.md';
      entry = await _resolveEntryHandle(provider, path);
    }
    if (!entry || entry.kind !== 'file') throw new Error(`トピックが見つかりません: ${rawPath}`);
    const parsed = await _readFrontmatterFile(provider, path);
    if (parsed.frontmatter.type !== 'settings-entry') throw new Error('settings-entry ではありません');
    return _entityPayloadFromParsed(path, parsed);
  }

  async function _writeEntity(provider, path, frontmatter, body) {
    frontmatter.modified = _nowIso();
    await _writeFrontmatterFile(provider, path, frontmatter, body || '');
    const dbPath = _dirname(_normalizeFolderPath(path));
    const mode = await _sheetStoreMode(provider, dbPath).catch(() => ({ enabled: false }));
    if (mode.enabled && String(frontmatter.type || '') === 'settings-entry') {
      await _upsertSheetStoreEntry(provider, path, frontmatter, body || '');
    }
  }

  async function _writeSheetStoreEntryOnly(provider, path, frontmatter, body) {
    const fm = { ...(frontmatter || {}), modified: _nowIso() };
    await _upsertSheetStoreEntry(provider, path, fm, body || '');
  }

  function _editCloudCellCandidates(list, body) {
    const conflict = () => Object.assign(new Error('別の画面または端末でセルが変更されています'), { status: 409, code: 'cell_history_conflict' });
    if (Object.hasOwn(body, '_restore_cell_candidates')) {
      const desired = body._restore_cell_candidates;
      if (!Array.isArray(desired) || !Array.isArray(body.expected_cell_candidates)
          || desired.some(candidate => !candidate || typeof candidate.value !== 'string')) {
        throw Object.assign(new Error('セル履歴の形式が不正です'), { status: 400 });
      }
      if (JSON.stringify(list) !== JSON.stringify(body.expected_cell_candidates)) throw conflict();
      return _normalizeCandidates(desired);
    }
    const refs = body._clear_cell_candidates;
    if (!Array.isArray(refs) || !refs.length) {
      throw Object.assign(new Error('消去する候補が指定されていません'), { status: 400 });
    }
    const indexes = new Set();
    for (const ref of refs) {
      const index = ref?.candidate_index;
      const candidate = Number.isInteger(index) ? list[index] : null;
      if (!candidate || indexes.has(index) || String(candidate.candidate_id || '') !== String(ref.candidate_id || '')
          || candidate.value !== ref.value || candidate.status !== ref.status) throw conflict();
      indexes.add(index);
    }
    return list.filter((_, index) => !indexes.has(index));
  }

  function _applySettingsEntryValueUpdate(parsed, path, body) {
    if (body?.expected_entry_id && String(parsed.frontmatter.id || '') !== String(body.expected_entry_id)) {
      throw Object.assign(new Error('回答トピックが置き換わっています。入力を保持しています'), { status: 409, code: 'entry_identity_conflict' });
    }
    const replay = _valueWriteReplay(parsed.frontmatter, body);
    if (replay) return { body: parsed.body || '', result: replay, replay: true };
    if (body && Object.prototype.hasOwnProperty.call(body, 'new_body')) {
      return { body: body.new_body || '', result: _finishValueWrite(parsed.frontmatter, body, { ok: true }) };
    }
    if (String(parsed.frontmatter.type || '') !== 'settings-entry') throw new Error('値更新対象が settings-entry ではありません');
    const prop = String(body?.property || '');
    if (!prop) throw new Error('property は必須です');
    const newProp = String(body?.new_property || prop).trim() || prop;
    _rejectProductionReservedLegacyProperties(_dirname(path), [prop, newProp]);
    if (newProp !== prop && _isProductionManagementSheetMetadataPath(_dirname(path))) {
      throw new Error('制作管理に必要な列の名前は変更できません');
    }
    const props = parsed.frontmatter.properties && typeof parsed.frontmatter.properties === 'object' ? parsed.frontmatter.properties : {};
    const rawCandidates = Object.prototype.hasOwnProperty.call(props, prop) ? props[prop] : undefined;
    const cellUnchanged = _cellBaseMatches(rawCandidates, body);
    const list = _normalizeCandidates(rawCandidates);
    if (Object.hasOwn(body, '_clear_cell_candidates') || Object.hasOwn(body, '_restore_cell_candidates')) {
      if (!body.expected_entry_id || newProp !== prop) {
        throw Object.assign(new Error('セル履歴の対象が不正です'), { status: 400 });
      }
      const candidates = _editCloudCellCandidates(list, body);
      if (Object.hasOwn(body, '_restore_cell_candidates')) {
        const ids = new Set(Object.entries(props).filter(([name]) => name !== prop)
          .flatMap(([, values]) => _normalizeCandidates(values).map(candidate => candidate.candidate_id)).filter(Boolean));
        for (const candidate of candidates) {
          if (!candidate.candidate_id) continue;
          if (ids.has(candidate.candidate_id)) {
            throw Object.assign(new Error('候補IDが重複するため復元を中止しました'), { status: 409, code: 'candidate_identity_conflict' });
          }
          ids.add(candidate.candidate_id);
        }
      }
      const result = _finishValueWrite(parsed.frontmatter, body, {
        ok: true, path, property: prop, previous_candidates: list, candidates,
      }, { cellUnchanged: Object.hasOwn(body, '_restore_cell_candidates') || cellUnchanged });
      const updated = { ...props };
      if (candidates.length) Object.defineProperty(updated, prop, { value: candidates, enumerable: true, writable: true, configurable: true });
      else delete updated[prop];
      parsed.frontmatter.properties = updated;
      return { body: parsed.body || '', result };
    }
    const previous = body._return_cell_history === true ? _normalizeCandidates(list) : null;
    let index = Number.isInteger(body?.candidate_index) ? body.candidate_index : Number(body?.candidate_index);
    if (body?.candidate_id) {
      const matches = list.flatMap((candidate, position) => candidate.candidate_id === String(body.candidate_id) ? [position] : []);
      if (matches.length !== 1) throw Object.assign(new Error('候補の識別情報を確認できません。入力を保持しています'), { status: 409, code: 'candidate_identity_conflict' });
      index = matches[0];
    }
    if (!Number.isInteger(index) || index < 0 || index >= list.length) {
      if (body?._delete) return { body: parsed.body || '', result: { ok: true, skipped: true } };
      index = list.length;
      list.push({ value: '', status: '案', note: '', created: _nowIso() });
    }
    if (body?._delete) {
      list.splice(index, 1);
    } else {
      const candidate = list[index] || { value: '', status: '案', note: '', created: _nowIso() };
      if (Object.prototype.hasOwnProperty.call(body, 'new_value')) candidate.value = String(body.new_value ?? '');
      if (Object.prototype.hasOwnProperty.call(body, 'new_status')) candidate.status = String(body.new_status || '案');
      if (Object.prototype.hasOwnProperty.call(body, 'new_note')) candidate.note = String(body.new_note || '');
      if (Object.prototype.hasOwnProperty.call(body, 'new_rich_html')) {
        const richHtml = String(body.new_rich_html || '');
        if (richHtml) candidate.rich_html = richHtml;
        else delete candidate.rich_html;
      } else if (Object.prototype.hasOwnProperty.call(body, 'new_value')) {
        delete candidate.rich_html;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'new_link')) {
        if (body.new_link && typeof body.new_link === 'object') candidate.link = { ...body.new_link };
        else delete candidate.link;
      }
      list[index] = candidate;
    }
    let resultIndex = index;
    if (!body?._delete && newProp !== prop) {
      const [candidate] = list.splice(index, 1);
      const targetList = _normalizeCandidates(Object.prototype.hasOwnProperty.call(props, newProp) ? props[newProp] : undefined);
      resultIndex = targetList.length;
      targetList.push(candidate);
      Object.defineProperty(props, newProp, { value: targetList, enumerable: true, writable: true, configurable: true });
    }
    if (list.length) Object.defineProperty(props, prop, { value: list, enumerable: true, writable: true, configurable: true });
    else delete props[prop];
    parsed.frontmatter.properties = props;
    return {
      body: parsed.body || '',
      result: _finishValueWrite(parsed.frontmatter, body, { ok: true, path, property: body?._delete ? prop : newProp, candidate_index: resultIndex,
        ...(previous && newProp === prop ? { previous_candidates: previous, candidates: list } : {}),
      }, { cellUnchanged }),
    };
  }

  // 制作管理UX改善計画（2026-08-04）Stage 4: window.MeldexProductionManagement.
  // applyTaskNameAutoRenameOnValueUpdate が返す rename_info を /value レスポンスへ合流させる。
  // Desktop meldex_api_database.part01.py の attach_auto_task_rename_result と同じ契約
  // （path/file/new_path/auto_renamed_entry）を返す。gb-db-core.js の _apiPutValue /
  // _apiPostValue は既にこの契約を汎用的に消費するため（_dbApplyAutoTaskRenameResult /
  // res.new_path でのvalObj.file更新）、フロント側の追加対応は不要。
  function _attachAutoTaskRenameResult(result, renameInfo) {
    if (!result || typeof result !== 'object' || !renameInfo || !renameInfo.auto_generated) return result;
    result.auto_renamed_entry = renameInfo;
    const newPath = String(renameInfo.new_path || '');
    if (newPath) {
      result.path = newPath;
      result.file = newPath;
      result.new_path = newPath;
    }
    return result;
  }

  // 制作管理UX改善計画（2026-08-04）コミット前レビュー指摘 #1: セル保存の4関数（本ファイル）が
  // await している制作管理フック（目標作業時間の再計算・タスク名自動リネーム）は、あくまで
  // 保存後の追従処理であり、フックが例外を投げてもセル本体の保存は必ず成功させる
  // （Desktop meldex_production_sheet_sync_hooks.sync_after_sheet_value_edit が全体を
  // try/except で包み「保存を守る」意味論と同じにする）。フック失敗はconsole.warnに記録する
  // だけで、呼び出し元へは伝播させない。
  async function _pmSafeApplyDurationRecalcHook(provider, path, frontmatter, changedProperty) {
    try {
      await window.MeldexProductionManagement?.applyTaskDurationRecalcOnValueUpdate?.(
        provider, path, frontmatter, changedProperty,
      );
    } catch (err) {
      console.warn('制作管理: 目標作業時間の再計算フックが失敗しました（セル保存は続行します）:', err);
    }
  }

  async function _pmSafeApplyTaskNameAutoRenameHook(provider, path, frontmatter) {
    try {
      return await window.MeldexProductionManagement?.applyTaskNameAutoRenameOnValueUpdate?.(
        provider, path, frontmatter,
      );
    } catch (err) {
      console.warn('制作管理: タスク名自動リネームフックが失敗しました（セル保存は続行します）:', err);
      return null;
    }
  }

  async function _updateSheetStoreValue(provider, path, body, initialStored) {
    let stored = initialStored || null;
    try {
      stored ||= await _readSheetStoreEntry(provider, path);
    } catch (err) {
      if (body?.skip_if_missing || body?.skipIfMissing) return { ok: true, skipped: true, missing: true };
      throw err;
    }
    if (!stored) {
      if (body?.skip_if_missing || body?.skipIfMissing) return { ok: true, skipped: true, missing: true };
      throw new Error(`トピックが見つかりません: ${path}`);
    }
    await Promise.all([
      _requireUnlocked(provider, stored.dbPath, { action: 'update-value' }),
      _rejectComputedPropertyEdit(provider, stored.dbPath, [body?.property, body?.new_property]),
      _rejectImportLockedPropertyEdit(provider, stored.dbPath, [body?.property, body?.new_property]),
    ]);
    const history = _sharedEditHistory();
    const actor = history?.actor?.(null, body || {}) || null;
    const historyBefore = _sharedHistoryContent(history, {
      frontmatter: stored.frontmatter,
      body: stored.body || '',
    });
    const parsed = { frontmatter: { ...stored.frontmatter }, body: stored.body || '' };
    const applied = _applySettingsEntryValueUpdate(parsed, stored.path, body || {});
    if (applied.replay) return _withValueEntitySnapshot(applied.result, stored.path, parsed, body);
    await _pmSafeApplyDurationRecalcHook(
      provider, stored.path, parsed.frontmatter, String(body?.property || ''),
    );
    const saved = await _trackSharedEdit(history, provider, {
      path: stored.path,
      currentContent: historyBefore,
      nextContent: { frontmatter: parsed.frontmatter, body: applied.body },
      actor,
      sourceRevision: String(stored.frontmatter?.meldex_revision || ''),
      snapshotPath: stored.dbPath,
      snapshotKind: 'folder',
      fileKind: 'settings-entry',
      propertyName: String(body?.property || ''),
    }, async () => {
      await _writeSheetStoreEntryOnly(provider, stored.path, parsed.frontmatter, applied.body);
      return applied.result;
    });
    const renameInfo = await _pmSafeApplyTaskNameAutoRenameHook(
      provider, stored.path, parsed.frontmatter,
    );
    return _withValueEntitySnapshot(_attachAutoTaskRenameResult(saved, renameInfo), stored.path, { frontmatter: parsed.frontmatter, body: applied.body }, body);
  }

  async function _addSheetStoreValue(provider, body, initialStored, candidateIntent = null) {
    const entryPath = _normalizeFolderPath(body?.entry_path || body?.folder_path || '');
    const stored = initialStored || await _readSheetStoreEntry(provider, entryPath);
    if (!stored) throw new Error('settings-entry ではありません');
    if (body?.expected_entry_id && String(stored.frontmatter.id || '') !== String(body.expected_entry_id)) {
      throw Object.assign(new Error('回答トピックが置き換わっています。入力を保持しています'), { status: 409, code: 'entry_identity_conflict' });
    }

    const prop = String(body?.property || '');
    if (!prop) throw new Error('property は必須です');
    _rejectProductionReservedLegacyProperties(stored.dbPath, prop);
    if (!candidateIntent) {
      await Promise.all([
        _rejectComputedPropertyEdit(provider, stored.dbPath, [prop]),
        _rejectImportLockedPropertyEdit(provider, stored.dbPath, [prop]),
      ]);
      await _requireUnlocked(provider, stored.dbPath, { action: 'add-value' });
    }
    const history = _sharedEditHistory();
    const actor = history?.actor?.(null, body || {}) || null;
    const historyBefore = _sharedHistoryContent(history, {
      frontmatter: stored.frontmatter,
      body: stored.body || '',
    });
    const props = stored.frontmatter.properties && typeof stored.frontmatter.properties === 'object' ? stored.frontmatter.properties : {};
    const list = _normalizeCandidates(Object.prototype.hasOwnProperty.call(props, prop) ? props[prop] : undefined);
    const cellUnchanged = _cellBaseMatches(list, body);
    const sourceRevision = String(stored.frontmatter?.meldex_revision || '');
    const candidate = {
      value: String(body?.value ?? ''),
      status: String(body?.status || '案'),
      note: String(body?.note || ''),
      created: _nowIso(),
    };
    if (candidateIntent) candidate.candidate_id = candidateIntent.candidate_id;
    if (body?.rich_html != null) candidate.rich_html = String(body.rich_html || '');
    if (body?.link && typeof body.link === 'object') candidate.link = { ...body.link };
    const previous = body._return_cell_history === true ? list.slice() : null;
    list.push(candidate);
    const savedResult = _finishValueWrite(stored.frontmatter, body, { ok: true, path: stored.path, property: prop, candidate_index: list.length - 1, ...(previous ? { previous_candidates: previous, candidates: list } : {}), ...(candidateIntent ? {candidate_id:candidateIntent.candidate_id,entry_id:stored.frontmatter.id} : {}) }, { cellUnchanged });
    Object.defineProperty(props, prop, { value: list, enumerable: true, writable: true, configurable: true });
    stored.frontmatter.properties = props;
    await _pmSafeApplyDurationRecalcHook(
      provider, stored.path, stored.frontmatter, prop,
    );
    const saved = await _trackSharedEdit(history, provider, {
      path: stored.path,
      currentContent: historyBefore,
      nextContent: { frontmatter: stored.frontmatter, body: stored.body || '' },
      actor,
      sourceRevision,
      snapshotPath: stored.dbPath,
      snapshotKind: 'folder',
      fileKind: 'settings-entry',
      propertyName: prop,
    }, async () => {
      await _writeSheetStoreEntryOnly(provider, stored.path, stored.frontmatter, stored.body || '');
      return savedResult;
    });
    const renameInfo = await _pmSafeApplyTaskNameAutoRenameHook(
      provider, stored.path, stored.frontmatter,
    );
    return _withValueEntitySnapshot(_attachAutoTaskRenameResult(saved, renameInfo), stored.path, stored, body);
  }

  async function _bulkUpdateSheetValues(provider, rawDbPath, body) {
    const dbPath = _normalizeFolderPath(rawDbPath || '');
    const prop = String(body?.property || '').trim();
    if (!dbPath || !prop) throw Object.assign(new Error('dbPath と property は必須です'), { status: 400 });
    _rejectProductionReservedLegacyProperties(dbPath, prop);
    await Promise.all([
      _requireUnlocked(provider, dbPath, { action: 'update-value' }),
      _rejectComputedPropertyEdit(provider, dbPath, [prop]),
      _rejectImportLockedPropertyEdit(provider, dbPath, [prop]),
    ]);
    const entries = Array.isArray(body?.bulk_entries) ? body.bulk_entries : [];
    const manifest = await _readSheetManifest(provider, dbPath);
    const mode = await _sheetStoreMode(provider, dbPath, undefined, { existingStoreOnly: true, manifest });
    let store = mode.store || null;
    if (mode.enabled && !store) {
      store = await _sheetStoreForRead(provider, dbPath, mode);
    } else if (store) {
      const hasMissing = entries.some((entry) => {
        const rawPath = entry?.path || (entry?.name ? _joinPath(dbPath, /\.md$/i.test(entry.name) ? entry.name : entry.name + '.md') : '');
        const fn = rawPath ? _sheetStoreFileName(_normalizeFolderPath(rawPath)) : '';
        return fn && !store.rows[fn];
      });
      if (hasMissing) store = await _sheetStoreForRead(provider, dbPath, mode);
    }
    const updated = [];
    const failedNames = [];
    const revisions = {};
    let firstError = null;
    if (!store) {
      for (const entry of entries) {
        const entryName = String(entry?.name || '');
        const ops = Array.isArray(entry?.ops) ? entry.ops : [];
        try {
          let lastRes = null;
          for (const op of ops) {
            const opBody = { ...(op?.body || {}) };
            const opProp = String(opBody.property || prop).trim();
            if (opProp !== prop || (opBody.new_property && String(opBody.new_property).trim() !== prop)) {
              throw Object.assign(new Error('一括更新の対象列が一致しません'), { status: 400 });
            }
            opBody.property = prop;
            if (String(op?.method || 'PUT').toUpperCase() === 'POST') {
              lastRes = await _addValue(provider, opBody);
            } else {
              lastRes = await _updateValue(provider, opBody.file || opBody.entry_path || entry?.path || '', opBody);
            }
          }
          if (entryName) updated.push(entryName);
          if (lastRes?.revision != null && entryName) revisions[entryName] = Number(lastRes.revision);
        } catch (err) {
          if (!firstError) firstError = err;
          if (entryName) failedNames.push(entryName);
        }
      }
      if (updated.length === 0 && firstError) throw firstError;
      return { ok: true, updated, failed_names: failedNames, revisions };
    }

    const history = _sharedEditHistory();
    const actor = history?.actor?.(null, body || {}) || null;
    const beforeRows = {};
    const afterRows = {};
    const changedFileNames = [];
    const hasDurationHook = typeof window.MeldexProductionManagement?.applyTaskDurationRecalcOnValueUpdate === 'function';
    const nowIso = _nowIso();
    for (const entry of entries) {
      const entryName = String(entry?.name || '');
      const rawPath = entry?.path || (entryName ? _joinPath(dbPath, /\.md$/i.test(entryName) ? entryName : entryName + '.md') : '');
      let targetPath = _normalizeFolderPath(rawPath);
      if (targetPath && !/\.md$/i.test(targetPath)) targetPath += '.md';
      const fileName = _sheetStoreFileName(targetPath);
      const row = store.rows[fileName];
      if (!row || row.deleted) {
        if (entryName) failedNames.push(entryName);
        continue;
      }
      const ops = Array.isArray(entry?.ops) ? entry.ops : [];
      if (!ops.length) {
        if (entryName) updated.push(entryName);
        continue;
      }
      const parsed = { frontmatter: structuredClone(row.frontmatter || {}), body: row.body || '' };
      try {
        for (const op of ops) {
          const opBody = { ...(op?.body || {}) };
          const opProp = String(opBody.property || prop).trim();
          if (opProp !== prop || (opBody.new_property && String(opBody.new_property).trim() !== prop)) {
            throw Object.assign(new Error('一括更新の対象列が一致しません'), { status: 400 });
          }
          opBody.property = prop;
          const method = String(op?.method || 'PUT').toUpperCase();
          if (method === 'POST') {
            if (opBody.expected_entry_id && String(parsed.frontmatter.id || '') !== String(opBody.expected_entry_id)) {
              throw Object.assign(new Error('回答トピックが置き換わっています。入力を保持しています'), { status: 409, code: 'entry_identity_conflict' });
            }
            const props = parsed.frontmatter.properties && typeof parsed.frontmatter.properties === 'object' ? parsed.frontmatter.properties : {};
            const list = _normalizeCandidates(Object.prototype.hasOwnProperty.call(props, prop) ? props[prop] : undefined);
            const cellUnchanged = _cellBaseMatches(list, opBody);
            const candidate = {
              value: String(opBody.value ?? ''),
              status: String(opBody.status || '案'),
              note: String(opBody.note || ''),
              created: nowIso,
            };
            if (opBody.rich_html != null) candidate.rich_html = String(opBody.rich_html || '');
            if (opBody.link && typeof opBody.link === 'object') candidate.link = { ...opBody.link };
            list.push(candidate);
            _finishValueWrite(parsed.frontmatter, opBody, { ok: true, path: targetPath, property: prop, candidate_index: list.length - 1 }, { cellUnchanged });
            Object.defineProperty(props, prop, { value: list, enumerable: true, writable: true, configurable: true });
            parsed.frontmatter.properties = props;
          } else {
            const applied = _applySettingsEntryValueUpdate(parsed, targetPath, opBody);
            parsed.body = applied.body;
          }
        }
        if (hasDurationHook) {
          await _pmSafeApplyDurationRecalcHook(provider, targetPath, parsed.frontmatter, prop);
        }
        beforeRows[fileName] = { frontmatter: row.frontmatter, body: row.body || '' };
        parsed.frontmatter.modified = nowIso;
        row.frontmatter = parsed.frontmatter;
        row.body = parsed.body;
        row.updated = nowIso;
        afterRows[fileName] = { frontmatter: parsed.frontmatter, body: parsed.body };
        changedFileNames.push(fileName);
        if (entryName) {
          updated.push(entryName);
          if (parsed.frontmatter.meldex_revision != null) revisions[entryName] = Number(parsed.frontmatter.meldex_revision);
        }
      } catch (err) {
        if (!firstError) firstError = err;
        if (entryName) failedNames.push(entryName);
      }
    }
    if (!changedFileNames.length) {
      if (updated.length === 0 && firstError) throw firstError;
      return { ok: true, updated, failed_names: failedNames, revisions };
    }
    const uniqueChanged = [...new Set(changedFileNames)];
    const beforeSummary = _sharedHistoryContent(history, beforeRows);
    return _trackSharedEdit(history, provider, {
      path: dbPath,
      currentContent: beforeSummary,
      nextContent: afterRows,
      actor,
      snapshotPath: dbPath,
      snapshotKind: 'folder',
      fileKind: 'settings-db',
      propertyName: prop,
    }, async () => {
      const normalized = _normalizeSheetStore(store, dbPath);
      normalized.modified = _nowIso();
      if (!manifest && !_isLargeSheetRows(normalized.rows)) {
        await _directoryHandle(provider, dbPath, true);
        await _writeVersionedJson(provider, _sheetStorePath(dbPath), normalized);
      } else {
        await _writeSheetStore(provider, dbPath, store, { changedFileNames: uniqueChanged });
      }
      return { ok: true, updated, failed_names: failedNames, revisions };
    });
  }

  async function _updateValue(provider, path, body) {
    if (Array.isArray(body?.bulk_entries)) return _bulkUpdateSheetValues(provider, path, body);
    body = await _prepareValueWrite(body);
    const normalized = _normalizeFolderPath(path);
    // Entity reads already prefer the canonical sheet store. Writes must use
    // that same source even when a compatibility Markdown mirror still exists.
    // Otherwise a successful mirror write can leave the visible row unchanged.
    const stored = await _readSheetStoreEntry(provider, normalized);
    if (stored) {
      return _updateSheetStoreValue(provider, normalized, body || {}, stored);
    }
    const entry = await _resolveEntryHandle(provider, normalized);
    if (!entry || entry.kind !== 'file') {
      return _updateSheetStoreValue(provider, normalized, body || {});
    }
    await _requireUnlocked(provider, normalized, { action: 'update-value' });
    const parsed = await _readFrontmatterFile(provider, normalized);
    if (body?.expected_entry_id && String(parsed.frontmatter.id || '') !== String(body.expected_entry_id)) {
      throw Object.assign(new Error('回答トピックが置き換わっています。入力を保持しています'), { status: 409, code: 'entry_identity_conflict' });
    }
    const replay = _valueWriteReplay(parsed.frontmatter, body);
    if (replay) return _withValueEntitySnapshot(replay, normalized, parsed, body);
    const type = String(parsed.frontmatter.type || '');
    const history = _sharedEditHistory();
    const actor = history?.actor?.(null, body || {}) || null;
    const historyBefore = _sharedHistoryContent(history, { frontmatter: parsed.frontmatter, body: parsed.body || '' });
    if (body && Object.prototype.hasOwnProperty.call(body, 'new_body')) {
      const savedResult = _finishValueWrite(parsed.frontmatter, body, { ok: true });
      return _trackSharedEdit(history, provider, {
        path: normalized,
        currentContent: historyBefore,
        nextContent: { frontmatter: parsed.frontmatter, body: body.new_body || '' },
        actor,
        snapshotPath: _dirname(normalized),
        snapshotKind: 'folder',
        fileKind: type || 'settings-entry',
        propertyName: '_body',
      }, async () => {
        await _writeEntity(provider, normalized, parsed.frontmatter, body.new_body || '');
        return savedResult;
      });
    }
    if (type === 'calendar-event') {
      CALENDAR_DB_FIELDS.forEach((field) => {
        const key = 'new_' + field;
        if (body && Object.prototype.hasOwnProperty.call(body, key)) parsed.frontmatter[field] = body[key];
      });
      const savedResult = _finishValueWrite(parsed.frontmatter, body, { ok: true });
      return _trackSharedEdit(history, provider, {
        path: normalized,
        currentContent: historyBefore,
        nextContent: { frontmatter: parsed.frontmatter, body: parsed.body || '' },
        actor,
        snapshotPath: _dirname(normalized),
        snapshotKind: 'folder',
        fileKind: 'calendar-event',
      }, async () => {
        await _writeEntity(provider, normalized, parsed.frontmatter, parsed.body || '');
        return savedResult;
      });
    }
    await Promise.all([
      _rejectComputedPropertyEdit(provider, _dirname(normalized), [body?.property, body?.new_property]),
      _rejectImportLockedPropertyEdit(provider, _dirname(normalized), [body?.property, body?.new_property]),
    ]);
    const applied = _applySettingsEntryValueUpdate(parsed, normalized, body || {});
    await _pmSafeApplyDurationRecalcHook(
      provider, normalized, parsed.frontmatter, String(body?.property || ''),
    );
    const saved = await _trackSharedEdit(history, provider, {
      path: normalized,
      currentContent: historyBefore,
      nextContent: { frontmatter: parsed.frontmatter, body: applied.body },
      actor,
      snapshotPath: _dirname(normalized),
      snapshotKind: 'folder',
      fileKind: type || 'settings-entry',
      propertyName: String(body?.property || ''),
    }, async () => {
      await _writeEntity(provider, normalized, parsed.frontmatter, applied.body);
      return applied.result;
    });
    const renameInfo = await _pmSafeApplyTaskNameAutoRenameHook(
      provider, normalized, parsed.frontmatter,
    );
    return _withValueEntitySnapshot(_attachAutoTaskRenameResult(saved, renameInfo), normalized, { frontmatter: parsed.frontmatter, body: applied.body }, body);
  }

  async function _addValue(provider, body, candidateIntent = null) {
    if (body?.operation_id && !candidateIntent) return _addFormCandidate(provider, body);
    const entryPath = _normalizeFolderPath(body?.entry_path || body?.folder_path || '');
    if (!entryPath) throw new Error('entry_path は必須です');
    const prop = String(body?.property || '');
    if (!prop) throw new Error('property は必須です');
    _rejectProductionReservedLegacyProperties(_dirname(entryPath), prop);
    const stored = candidateIntent ? candidateIntent.stored : await _readSheetStoreEntry(provider, entryPath);
    if (stored) return _addSheetStoreValue(provider, body || {}, stored, candidateIntent);
    const entry = await _resolveEntryHandle(provider, entryPath).catch(() => null);
    if (!entry || entry.kind !== 'file') return _addSheetStoreValue(provider, body || {});
    // The canonical store validates its own column guards; file writes do so here.
    if (!candidateIntent) {
      await Promise.all([
        _rejectComputedPropertyEdit(provider, _dirname(entryPath), [prop]),
        _rejectImportLockedPropertyEdit(provider, _dirname(entryPath), [prop]),
      ]);
      await _requireUnlocked(provider, entryPath, { action: 'add-value' });
    }
    const parsed = candidateIntent ? candidateIntent.parsed : await _readFrontmatterFile(provider, entryPath);
    if (parsed.frontmatter.type !== 'settings-entry') throw new Error('settings-entry ではありません');
    if (body?.expected_entry_id && String(parsed.frontmatter.id || '') !== String(body.expected_entry_id)) {
      throw Object.assign(new Error('回答トピックが置き換わっています。入力を保持しています'), { status: 409, code: 'entry_identity_conflict' });
    }

    const history = _sharedEditHistory();
    const actor = history?.actor?.(null, body || {}) || null;
    const historyBefore = _sharedHistoryContent(history, { frontmatter: parsed.frontmatter, body: parsed.body || '' });
    const props = parsed.frontmatter.properties && typeof parsed.frontmatter.properties === 'object' ? parsed.frontmatter.properties : {};
    const list = _normalizeCandidates(Object.prototype.hasOwnProperty.call(props, prop) ? props[prop] : undefined);
    const cellUnchanged = _cellBaseMatches(list, body);
    const candidate = {
      value: String(body?.value ?? ''),
      status: String(body?.status || '案'),
      note: String(body?.note || ''),
      created: _nowIso(),
    };
    if (candidateIntent) candidate.candidate_id = candidateIntent.candidate_id;
    if (body?.rich_html != null) candidate.rich_html = String(body.rich_html || '');
    const previous = body._return_cell_history === true ? list.slice() : null;
    list.push(candidate);
    const savedResult = _finishValueWrite(parsed.frontmatter, body, { ok: true, path: entryPath, property: prop, candidate_index: list.length - 1, ...(previous ? { previous_candidates: previous, candidates: list } : {}), ...(candidateIntent ? {candidate_id:candidateIntent.candidate_id,entry_id:parsed.frontmatter.id} : {}) }, { cellUnchanged });
    Object.defineProperty(props, prop, { value: list, enumerable: true, writable: true, configurable: true });
    parsed.frontmatter.properties = props;
    await _pmSafeApplyDurationRecalcHook(
      provider, entryPath, parsed.frontmatter, prop,
    );
    const saved = await _trackSharedEdit(history, provider, {
      path: entryPath,
      currentContent: historyBefore,
      nextContent: { frontmatter: parsed.frontmatter, body: parsed.body || '' },
      actor,
      snapshotPath: _dirname(entryPath),
      snapshotKind: 'folder',
      fileKind: 'settings-entry',
      propertyName: prop,
    }, async () => {
      await _writeEntity(provider, entryPath, parsed.frontmatter, parsed.body || '');
      return savedResult;
    });
    const renameInfo = await _pmSafeApplyTaskNameAutoRenameHook(
      provider, entryPath, parsed.frontmatter,
    );
    return _withValueEntitySnapshot(_attachAutoTaskRenameResult(saved, renameInfo), entryPath, parsed, body);
  }

  // Only identities and hashes enter the private receipt; answer values stay in the row.
  async function _addFormCandidate(provider, body) {
    const id = String(body.operation_id || ''), path = _normalizeFolderPath(body.entry_path || body.folder_path || '');
    const prop = String(body.property || '');
    const conflict = message => Object.assign(new Error(message), {status:409});
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(id) || !/\.md$/i.test(path) || !prop || !body.value)
      throw Object.assign(new Error('保存操作ID、回答トピック、項目、値を指定してください'), {status:400});
    _rejectProductionReservedLegacyProperties(_dirname(path), prop);
    await Promise.all([
      _rejectComputedPropertyEdit(provider, _dirname(path), [prop]),
      _rejectImportLockedPropertyEdit(provider, _dirname(path), [prop]),
      _requireUnlocked(provider, path, {action:'add-value'}),
    ]);
    const payload = {...body}; delete payload.operation_id; delete payload._return_entity;
    const hash = await window.MeldexSystemStorage.computeRevision({operation:'form-candidate-add',payload});
    const history = _sharedEditHistory(), actor = history?.actor?.(null, body || {}) || null;
    const key = await window.MeldexSystemStorage.computeRevision({operation:'form-candidate-id',id,path,actor});
    const receiptPath = _joinPath(_dirname(path),'_form-candidate-'+key+'.json');
    const flightKey = JSON.stringify([provider._mediaScope || '',path,id,actor]);
    const flightsByProvider = _addFormCandidate.flights || (_addFormCandidate.flights = new WeakMap());
    let flights = flightsByProvider.get(provider);
    if (!flights) {flights = new Map(); flightsByProvider.set(provider,flights);}
    if (flights.has(flightKey)) {
      const previous = flights.get(flightKey);
      if (previous.hash !== hash) throw conflict('保存操作IDが別の内容で再利用されています');
      return previous.promise;
    }
    const read = async () => {
      const stored = await _readSheetStoreEntry(provider,path,{includeDeleted:true});
      if (stored?.deleted) throw conflict('保存先の回答は削除されています。入力を保持しています');
      const parsed = stored || await _readFrontmatterFile(provider,path);
      if (parsed?.frontmatter?.type !== 'settings-entry' || !parsed.frontmatter.id)
        throw conflict('回答トピックの識別情報を確認できません。入力を保持しています');
      return {stored,parsed};
    };
    const validate = value => {
      if (!value || value.fileType !== 'meldex-form-candidate-receipt' || value.schema_version !== 1
        || value.hash !== hash || !/^ent_[A-Za-z0-9_-]+$/.test(value.entry_id)
        || !/^cand_[a-f0-9]{32}$/.test(value.candidate_id) || !['prepared','writing','completed'].includes(value.state))
        throw conflict('候補の保存記録が一致しません。入力を保持しています');
      return value;
    };
    const promise = (async () => {
      if (typeof provider.writeJsonMerged !== 'function') throw new Error('候補の保存記録を安全に保存できません');
      const current = await read(), fm = current.parsed.frontmatter;
      if (body.expected_entry_id && String(body.expected_entry_id) !== String(fm.id))
        throw conflict('回答トピックが置き換わっています。入力を保持しています');
      const proposed = {fileType:'meldex-form-candidate-receipt',schema_version:1,hash,
        entry_id:fm.id,candidate_id:'cand_'+crypto.randomUUID().replace(/-/g,''),
        source_revision:Number(fm.meldex_revision || 0),state:'writing'};
      let receipt, receiptRevision = "";
      // writeJsonMerged creates its parent and atomically reads/compares the receipt.
      // Persist the write intent directly; a second prepared->writing save is redundant.
      const preparedWrite = await provider.writeJsonMerged(receiptPath,(value,metadata) => {
        if (value) {receipt = validate(value); receiptRevision = String(metadata?.rev || ""); return false;}
        if (metadata?.rev) throw conflict('候補の保存記録を読み取れません');
        receipt = proposed;
        return proposed;
      },{fallbackValue:null});
      if (preparedWrite?.meta?.rev) receiptRevision = String(preparedWrite.meta.rev);
      validate(receipt);
      if (fm.id !== receipt.entry_id) throw conflict('回答トピックが置き換わっています。入力を保持しています');
      const matches = [];
      for (const [name,values] of Object.entries(fm.properties || {})) {
        (Array.isArray(values) ? values : [values]).forEach((value,index) => {
          if (value?.candidate_id === receipt.candidate_id) matches.push({name,index});
        });
      }
      let result;
      if (matches.length) {
        if (matches.length !== 1 || matches[0].name !== prop) throw conflict('以前の候補が別の列へ移っています。入力を保持しています');
        result = _withValueEntitySnapshot({ok:true,replayed:true,path,property:prop,entry_id:fm.id,
          candidate_id:receipt.candidate_id,candidate_index:matches[0].index,
          revision:Number(fm.meldex_revision || 0),modified_updated:true},path,current.parsed,body);
      } else {
        const unchangedBeforeWrite = Number.isInteger(receipt.source_revision)
          && Number(fm.meldex_revision || 0) === receipt.source_revision;
        if (receipt.state === 'completed' || (receipt.state !== 'prepared' && !unchangedBeforeWrite))
          throw conflict('以前の候補の保存先を確認できません。入力を保持しています');
        if (receipt.state === 'prepared') {
          const writing = await provider.writeJsonMerged(receiptPath,value => ({...validate(value),state:'writing'}));
          receiptRevision = String(writing?.meta?.rev || '');
          receipt = {...receipt,state:'writing'};
        }
        result = await _addValue(provider,{...body,expected_entry_id:receipt.entry_id},
          {...current,candidate_id:receipt.candidate_id});
        if (Number.isInteger(receipt.source_revision) && !(Number(result?.revision) > receipt.source_revision))
          throw conflict('候補の保存後の更新番号を確認できません。入力を保持しています');
      }
      // Keep completion durable outside the candidate: restoring an older row may
      // also restore its revision, and must never make a saved operation writable again.
      if (receipt.state !== 'completed') {
        const completeMerged = () => provider.writeJsonMerged(receiptPath,value => {
          const checked = validate(value);
          return checked.state === 'completed' ? false : {...checked,state:'completed'};
        });
        if (receiptRevision && typeof provider.uploadBytesConditional === 'function') {
          try {
            // The preparation returned this exact receipt revision. Complete with CAS
            // directly; if another client changed it, reread and validate before merging.
            await provider.uploadBytesConditional(receiptPath,
              new TextEncoder().encode(JSON.stringify({...receipt,state:'completed'},null,2)),receiptRevision);
          } catch (error) {
            if (Number(error?.status) !== 409) throw error;
            await completeMerged();
          }
        } else await completeMerged();
      }
      return result;
    })();
    flights.set(flightKey,{hash,promise});
    try {return await promise;} finally {if(flights.get(flightKey)?.promise===promise)flights.delete(flightKey);}
  }

  async function _resolvePublishedSheet(provider, sheet) {
    let path = _normalizeFolderPath(sheet?.path || '');
    if (sheet?.cloud_id) {
      const current = await provider.getMetadata(path);
      if (current?.id !== sheet.cloud_id) path = await provider.resolveFileIdentity(sheet.cloud_id, path);
    }
    const metadata = (await _folderFrontmatter(provider, path)).frontmatter;
    if (metadata?.type !== 'settings-db') throw new Error('回答用シートが見つかりません');
    return path;
  }

  const _formCreateFlights = new WeakMap();
  async function _createFormEntity(provider, body) {
    const id = String(body.operation_id || '');
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(id)) throw Object.assign(new Error('保存操作IDが不正です'), {status:400});
    const parent = _normalizeFolderPath(body.parent_path || '');
    if (!parent) throw new Error('parent_path は必須です');
    await _requireUnlocked(provider, parent, {action:'create-form-answer'});
    const payload = {...body}; delete payload.operation_id;
    const hash = await window.MeldexSystemStorage.computeRevision({operation:'form-create',payload});
    const key = await window.MeldexSystemStorage.computeRevision({operation:'form-create-id',payload:{id}});
    const stem = 'フォーム回答-' + key.slice(0,32), path = _joinPath(parent,stem+'.md');
    const folder = _joinPath(parent,'_form-create-receipts'), receiptPath = _joinPath(folder,key+'.json');
    let flights = _formCreateFlights.get(provider);
    if (!flights) {flights=new Map();_formCreateFlights.set(provider,flights);}
    const flightKey = JSON.stringify([provider._mediaScope || '',parent,id]);
    if (flights.has(flightKey)) {
      const previous = flights.get(flightKey);
      if (previous.hash !== hash) throw Object.assign(new Error('保存操作IDが別の内容で再利用されています'), {status:409});
      return previous.promise;
    }
    const validate = value => {
      if (!value || value.fileType!=='meldex-form-create-receipt' || value.schema_version!==1
        || value.id!==id || value.hash!==hash || value.path!==path || !/^ent_[a-zA-Z0-9_-]+$/.test(value.entry_id)
        || !['prepared','writing','completed'].includes(value.state))
        throw Object.assign(new Error('回答の保存記録が一致しません'), {status:409});
      return value;
    };
    const promise = (async()=>{
      if (typeof provider.writeJsonMerged!=='function') throw new Error('回答の保存記録を安全に保存できません');
      let receipt = await _readVersionedJson(provider,receiptPath);
      if (!receipt) {
        const existing = await _readSheetStoreEntry(provider,path);
        const marker = existing?.frontmatter?.meldex_form_create;
        if (existing && (marker?.id!==id || marker?.hash!==hash))
          throw Object.assign(new Error('回答の保存先が別のトピックに変わっています'), {status:409});
        const proposed = {fileType:'meldex-form-create-receipt',schema_version:1,id,hash,path,
          entry_id:existing?.frontmatter?.id || 'ent_'+crypto.randomUUID().replace(/-/g,''),state:'prepared'};
        await _directoryHandle(provider,folder,true);
        await provider.writeJsonMerged(receiptPath,(current,metadata)=>{
          if (current) return validate(current);
          if (metadata?.rev) throw Object.assign(new Error('回答の保存記録を読み取れません'), {status:409});
          return proposed;
        },{fallbackValue:null});
        receipt = await _readVersionedJson(provider,receiptPath);
      }
      validate(receipt);
      const store = await _sheetStoreForRead(provider,parent), row = store?.rows[stem+'.md'];
      if (row?.deleted) throw Object.assign(new Error('保存済みの回答は削除されています'), {status:409});
      const existing = row || (await _pathExists(provider,path) ? await _readFrontmatterFile(provider,path) : null);
      let result;
      if (existing) {
        const fm=existing.frontmatter || {}, marker=fm.meldex_form_create;
        if (fm.id!==receipt.entry_id || marker?.id!==id || marker?.hash!==hash)
          throw Object.assign(new Error('保存済み回答が別のトピックに変わっています'), {status:409});
        result={ok:true,replayed:true,path,name:fm.display_title || body.name,entry_id:fm.id,revision:Number(fm.meldex_revision || 0)};
      } else {
        if (receipt.state==='completed' || receipt.state==='writing') throw Object.assign(new Error('以前の回答の保存先を確認できません。入力を保持しています'), {status:409});
        // A physical legacy row has no durable tombstone. An interrupted
        // acknowledgement must never recreate a row removed by another client.
        if (!store) await provider.writeJsonMerged(receiptPath,current=>({...validate(current),state:'writing'}));
        result=await _createEntity(provider,body,'',{stem,entry_id:receipt.entry_id,marker:{id,hash}});
      }
      await provider.writeJsonMerged(receiptPath,current=>({...validate(current),state:'completed'}));
      return result;
    })();
    flights.set(flightKey,{hash,promise});
    try {return await promise;} finally {if(flights.get(flightKey)?.promise===promise)flights.delete(flightKey);}
  }

  async function _createEntity(provider, body, publicSubmissionId = '', formCreation = null) {
    if (!publicSubmissionId && !formCreation && body?.source==='form' && body?.operation_id) return _createFormEntity(provider,body);
    const parent = _normalizeFolderPath(body?.parent_path || '');
    const rawTitle = window.GBPathUtils?.displayTitle?.validate(body?.name || '無題') || String(body?.name || '無題');
    const name = window.GBPathUtils?.displayTitle?.storageName(rawTitle) || _safeFileStem(rawTitle, '無題');
    if (!parent || !name) throw new Error('parent_path, name は必須です');
    _rejectProductionReservedLegacyPropertyObject(parent, body?.properties);
    await _requireUnlocked(provider, parent, { action: 'create-entity-parent' });
    await _ensureFolderNote(provider, parent, 'settings-db');
    // 汚染済みの制作管理シートは、この時点で修復してから保存方式を判定する
    // （storeが消え useStore が偽＝物理.md書き込みになる。非制作管理シートは即no-op）。
    await _repairProductionSheetStoreIfNeeded(provider, parent);
    const sheetMetadata = (await _folderFrontmatter(provider, parent)).frontmatter || {};
    const template = sheetMetadata.note_template;
    if (template != null && (template.schemaVersion !== 1 || typeof template.content !== 'string')) throw new Error('未対応または不正なノートテンプレートです');
    const noteContent = template?.content || '';
    const useStore = (await _sheetStoreMode(provider, parent)).enabled;
    if (rawTitle !== name && (await _readPivot(provider,parent)).entities?.[rawTitle]) {
      const error=new Error("同じ名前のトピックが既にあります"); error.status=409; throw error;
    }
    const targetName = formCreation?.stem || (publicSubmissionId ? name : useStore ? await _uniqueSheetEntryStem(provider, parent, name) : await _uniqueName(provider, parent, name, '.md'));
    const path = _joinPath(parent, targetName + '.md');
    await _requireUnlocked(provider, path, { action: 'create-entity' });
    if (publicSubmissionId) {
      const stored = await _readSheetStoreEntry(provider, path);
      const existing = stored || (await _pathExists(provider, path) ? await _readFrontmatterFile(provider, path) : null);
      if (existing) {
        if (existing.frontmatter?.public_form_submission_id !== publicSubmissionId)
          throw Object.assign(new Error('回答先が別のトピックに変わっています'), { status: 409 });
        return { ok: true, replayed: true, path };
      }
    }
    const now = _nowIso();
    const frontmatter = {
      type: 'settings-entry',
      id: formCreation?.entry_id || 'ent_' + _randomId('').replace(/[^a-z0-9]/gi, '').slice(0, 12),
      ...(formCreation || rawTitle !== name ? {display_title:rawTitle} : {}),
      ...(formCreation ? {meldex_form_create:formCreation.marker} : {}),
      category: String(body?.category || _basename(parent)),
      created: now,
      created_by: String(body?.user || 'anonymous'),
      properties: _normalizeCreateProperties(body?.properties || {}),
      relations: [],
      source: body?.source || '',
      reviewed: body?.reviewed === true,
      ...(publicSubmissionId ? { public_form_submission_id: publicSubmissionId } : {}),
    };
    await window.MeldexProductionManagement?.applyWorkOrderDefaultOnEntityCreate?.(provider, path, frontmatter);
    const history = _sharedEditHistory();
    const actor = history?.actor?.(null, body || {}) || null;
    return _trackSharedEdit(history, provider, {
      path,
      currentContent: '',
      nextContent: { frontmatter, body: noteContent },
      actor,
      exists: false,
      snapshotPath: parent,
      snapshotKind: 'folder',
      fileKind: 'settings-entry',
    }, async () => {
      if (useStore && formCreation) {
        const store=await _ensureSheetStore(provider,parent),fileName=targetName+'.md';
        if (store.rows[fileName]) throw Object.assign(new Error('回答の保存先が別の操作で変更されています'), {status:409});
        store.rows[fileName]={file_name:fileName,name:targetName,path,frontmatter,body:noteContent,updated:_nowIso()};
        await _writeSheetStore(provider,parent,store,{changedFileNames:[fileName]});
      }
      else if (useStore) await _writeSheetStoreEntryOnly(provider, path, frontmatter, noteContent);
      else await _writeFrontmatterFile(provider, path, frontmatter, noteContent);
      return {
        ok: true,
        path,
        entry_id: frontmatter.id,
        ...(formCreation ? {name:rawTitle} : {}),
        revision: Number(frontmatter.meldex_revision || 0),
      };
    });
  }

  async function _renameEntity(provider, body) {
    const path = _normalizeFolderPath(body?.path || '');
    const newName = window.GBPathUtils?.displayTitle?.validate(body?.new_name || '') || _safeFileStem(body?.new_name || '', '');
    const expectedEntryId = String(body?.expected_entry_id || '');
    const operationId = String(body?.operation_id || '');
    if (!path || !newName) throw new Error('path, new_name は必須です');
    _rejectProductionStructureMutation(path, '名前変更');
    const titleHelperAvailable = window.GBPathUtils?.displayTitle;
    const previousTitleEntry = titleHelperAvailable ? await _readSheetStoreEntry(provider,path) : null;
    const previousTitleParsed = previousTitleEntry || (titleHelperAvailable ? await _readFrontmatterFile(provider,path) : null);
    if (window.GBPathUtils?.isDisplayTitleRename('/entity/rename',body) || typeof previousTitleParsed?.frontmatter?.display_title === 'string') {
      const storedTitleEntry = previousTitleEntry;
      const parsed = previousTitleParsed || await _readFrontmatterFile(provider,path);
      const fm = {...parsed.frontmatter};
      if (fm.type !== 'settings-entry') throw new Error('settings-entry ではありません');
      if (expectedEntryId && fm.id && expectedEntryId !== fm.id) {
        const error=new Error('別のエントリへ変更されています'); error.status=409; error.code='ENTRY_ID_CONFLICT'; throw error;
      }
      const pivot = await _readPivot(provider,_dirname(path));
      const other = pivot.entities?.[newName];
      if (other && other._entry_path !== path) { const error=new Error('同じ名前のトピックが既にあります'); error.status=409; throw error; }
      await _requireUnlocked(provider,path,{action:'rename-entity-title'});
      fm.display_title=newName;
      const history=_sharedEditHistory();
      return _trackSharedEdit(history,provider,{
        path,currentContent:{frontmatter:parsed.frontmatter,body:parsed.body||''},nextContent:{frontmatter:fm,body:parsed.body||''},
        actor:history?.actor?.(null,body||{})||null,exists:true,snapshotPath:_dirname(path),snapshotKind:'folder',fileKind:'settings-entry',
      },async () => {
        if (storedTitleEntry) await _writeSheetStoreEntryOnly(provider,path,fm,parsed.body||'');
        else await _writeEntity(provider,path,fm,parsed.body||'');
        return {ok:true,new_path:path,new_name:newName,title_only:true,entry_id:fm.id||expectedEntryId,operation_id:operationId};
      });
    }
    const requestedDest = _joinPath(
      _dirname(path),
      newName + (_basename(path).toLowerCase().endsWith('.md') ? '.md' : '')
    );
    const stored = await _readSheetStoreEntry(provider, path);
    if (stored) {
      const entryId = String(stored.frontmatter?.id || '');
      if (expectedEntryId && entryId && entryId !== expectedEntryId) {
        const error = new Error('別のエントリへ変更されています');
        error.status = 409;
        error.code = 'ENTRY_ID_CONFLICT';
        throw error;
      }
      const destName = _sheetStoreFileName(newName);
      const dest = _joinPath(stored.dbPath, destName);
      if (dest !== stored.path && await _pathExists(provider, dest)) throw new Error(`既に存在: ${newName}`);
      const store = await _ensureSheetStore(provider, stored.dbPath);
      if (store.rows[destName] && destName !== stored.fileName) throw new Error(`既に存在: ${newName}`);
      const renamedFrom = stored.fileName;
      delete store.rows[renamedFrom];
      store.rows[destName] = {
        file_name: destName,
        name: _sheetStoreEntityName(destName),
        path: dest,
        frontmatter: { ...(stored.frontmatter || {}), modified: _nowIso() },
        body: stored.body || '',
        updated: _nowIso(),
      };
      // renamedFrom は store.rows から削除済みなので undefined として渡り、
      // シャード方式では tombstone 化ではなく行そのものを除去する
      // （_writeChangedRowsToShards）。
      await _writeSheetStore(provider, stored.dbPath, store, { changedFileNames: [renamedFrom, destName] });
      const physical = await _resolveEntryHandle(provider, stored.path).catch(() => null);
      if (physical?.kind === 'file') {
        await _requireUnlocked(provider, stored.path, { action: 'rename-entity-source' });
        const warnings = [];
        try {
          await _moveEntry(provider, stored.path, dest);
        } catch (error) {
          warnings.push({
            stage: 'sheet-entry-mirror',
            code: error?.code || '',
            message: 'シート本体の名前変更は完了しましたが、旧Markdownミラーの移動に失敗しました: '
              + (error?.message || error),
          });
        }
        warnings.push(...await _assetMutationWarnings(provider, {
          action: 'rename', oldPath: stored.path, newPath: dest, isFolder: false,
        }));
        return {
          ok: true, new_path: dest, file_id: _fnvFileId(dest),
          entry_id: entryId || expectedEntryId,
          revision: Number(stored.frontmatter?.meldex_revision || 0),
          operation_id: operationId,
          ...(warnings.length ? { warnings } : {}),
        };
      }
      return {
        ok: true, new_path: dest, file_id: _fnvFileId(dest),
        entry_id: entryId || expectedEntryId,
        revision: Number(stored.frontmatter?.meldex_revision || 0),
        operation_id: operationId,
      };
    }
    const destinationStored = expectedEntryId
      ? await _readSheetStoreEntry(provider, requestedDest)
      : null;
    const destinationStoredId = String(destinationStored?.frontmatter?.id || '');
    if (destinationStored && destinationStoredId === expectedEntryId) {
      return {
        ok: true,
        reconciled: true,
        new_path: requestedDest,
        file_id: _fnvFileId(requestedDest),
        entry_id: destinationStoredId,
        revision: Number(destinationStored.frontmatter?.meldex_revision || 0),
        operation_id: operationId,
      };
    }
    const entry = await _resolveEntryHandle(provider, path);
    if (!entry) {
      const reconciledStored = await _readSheetStoreEntry(provider, requestedDest);
      const reconciledHandle = reconciledStored
        ? null
        : await _resolveEntryHandle(provider, requestedDest).catch(() => null);
      const reconciledFm = reconciledStored?.frontmatter
        || (reconciledHandle?.kind === 'file'
          ? (await _readFrontmatterFile(provider, requestedDest)).frontmatter
          : {});
      const reconciledId = String(reconciledFm?.id || '');
      if ((reconciledStored || reconciledHandle)
        && expectedEntryId && reconciledId === expectedEntryId) {
        return {
          ok: true,
          reconciled: true,
          new_path: requestedDest,
          file_id: _fnvFileId(requestedDest),
          entry_id: reconciledId,
          revision: Number(reconciledFm?.meldex_revision || 0),
          operation_id: operationId,
        };
      }
      throw new Error(`トピックが見つかりません: ${path}`);
    }
    const sourceFm = entry.kind === 'file'
      ? (await _readFrontmatterFile(provider, path)).frontmatter
      : {};
    const sourceEntryId = String(sourceFm?.id || '');
    if (expectedEntryId && sourceEntryId && sourceEntryId !== expectedEntryId) {
      const error = new Error('別のエントリへ変更されています');
      error.status = 409;
      error.code = 'ENTRY_ID_CONFLICT';
      throw error;
    }
    await _requireUnlocked(provider, path, { action: 'rename-entity-source', includeDescendants: entry.kind === 'directory' });
    const dest = entry.kind === 'file'
      ? _joinPath(_dirname(path), newName + _splitNameAndExt(_basename(path)).ext)
      : _joinPath(_dirname(path), newName);
    if (dest !== path && await _pathExists(provider, dest)) throw new Error(`既に存在: ${newName}`);
    if (dest !== path) await _requireUnlocked(provider, dest, { action: 'rename-entity-destination', includeDescendants: entry.kind === 'directory' });
    if (dest !== path) await _moveEntry(provider, path, dest);
    const result = {
      ok: true,
      new_path: dest,
      file_id: _fnvFileId(dest),
      entry_id: sourceEntryId || expectedEntryId,
      revision: Number(sourceFm?.meldex_revision || 0),
      operation_id: operationId,
    };
    if (dest !== path) {
      try {
        result.relocate = await _relocateWorkspaceReferences(provider, path, dest);
      } catch (error) {
        result.relocate = {
          rewritten_count: 0,
          failed_count: 0,
          rewritten_paths: [],
          error: error?.message || String(error),
        };
      }
      const warnings = await _assetMutationWarnings(provider, {
        action: 'rename', oldPath: path, newPath: dest,
        isFolder: entry.kind === 'directory',
      });
      if (warnings.length) result.warnings = warnings;
    }
    return result;
  }

  // Which form belongs to which sheet (M-030). Opening a topic used to list
  // every folder of the vault, one Dropbox request per folder, to find the
  // sheet's form (60 s on a 300-row X account sheet). The catalog now comes
  // from one search of `.mel-form` files per account and vault, reads only
  // the forms whose revision changed, and remembers "no form" as well. A
  // form write, move, rename, copy, or delete made on this page updates it
  // at once (Dropbox's search index can lag behind such writes); other
  // devices' changes arrive when the catalog expires.
  const SHEET_FORM_CATALOG_TTL_MS = 5 * 60 * 1000;
  const _sheetFormCatalog = {
    scope: '', at: 0, flight: null, generation: 0,
    forms: new Map(), // form path -> { revision, sheet } (sheet '' = not a sheet form)
    local: new Map(), // form path -> true (written here, read directly) / false (removed here)
  };

  function _sheetFormPathsIn(value, out = new Set(), depth = 0) {
    if (depth > 4 || value == null) return out;
    if (typeof value === 'string') {
      if (/\.(?:mel-form|mfrm)$/i.test(value)) out.add(_normalizeFolderPath(value));
    } else if (Array.isArray(value)) {
      value.slice(0, 500).forEach(item => _sheetFormPathsIn(item, out, depth + 1));
    } else if (typeof value === 'object') {
      Object.values(value).slice(0, 100).forEach(item => _sheetFormPathsIn(item, out, depth + 1));
    }
    return out;
  }

  function _invalidateSheetFormCatalog() {
    _sheetFormCatalog.at = 0;
    _sheetFormCatalog.generation += 1;
  }

  function _remapSheetFormCatalog(oldPath, newPath) {
    const from = _normalizeFolderPath(oldPath), to = _normalizeFolderPath(newPath);
    if (!from) return;
    const remap = value => value === from ? to : value.startsWith(from + '/') ? to + value.slice(from.length) : value;
    for (const map of [_sheetFormCatalog.forms, _sheetFormCatalog.local]) {
      for (const [key, value] of [...map]) {
        const nextKey = remap(key);
        const nextValue = map === _sheetFormCatalog.forms && value?.sheet ? { ...value, sheet: remap(value.sheet) } : value;
        if (nextKey !== key) map.delete(key);
        if (nextKey !== key || nextValue !== value) map.set(nextKey, nextValue);
      }
    }
  }

  const _pathMutationHooks = window.__MeldexPwaPathMutationHooks = window.__MeldexPwaPathMutationHooks || [];
  _pathMutationHooks.push(event => {
    const oldPath = _normalizeFolderPath(event?.oldPath || event?.path || '');
    const newPath = _normalizeFolderPath(event?.newPath || '');
    const touchesForm = /\.(?:mel-form|mfrm)$/i.test(oldPath) || /\.(?:mel-form|mfrm)$/i.test(newPath);
    if (!touchesForm && event?.isFolder !== true) return;
    if (event?.action === 'delete' || !newPath) {
      if (touchesForm) _sheetFormCatalog.local.set(oldPath, false);
      _sheetFormCatalog.forms.delete(oldPath);
    } else {
      // A moved folder can hold forms or the sheets they point to.
      _remapSheetFormCatalog(oldPath, newPath);
      if (touchesForm) { _sheetFormCatalog.local.set(oldPath, false); _sheetFormCatalog.local.set(newPath, true); }
    }
    _invalidateSheetFormCatalog();
  });
  const _requestCompletedHooks = window.__MeldexPwaRequestCompletedHooks = window.__MeldexPwaRequestCompletedHooks || [];
  _requestCompletedHooks.push(({ pathname, url, body, result }) => {
    const paths = _sheetFormPathsIn([url?.searchParams?.get?.('path') || '', body, result]);
    const createsForm = pathname === '/outliner/add' && String(body?.type || '') === 'form-app';
    if (!paths.size && !createsForm) return;
    // A path deleted by this request is read once more and found missing.
    paths.forEach(path => _sheetFormCatalog.local.set(path, true));
    _invalidateSheetFormCatalog();
  });

  // フォームが指すシート（パスと、M-026 のシートの番号 sheet.cloud_id）。
  async function _readFormBody(provider, path) {
    return window.MeldexDocumentPackage?.readText(provider, path) ?? provider.readText(path);
  }

  async function _sheetFormDocSheet(provider, candidate) {
    try {
      const doc = JSON.parse(await _readFormBody(provider, candidate));
      if (doc.meldex?.topic_attachment === true) return { sheet: '', cloudId: '' };
      if (doc.fileType !== 'meldex-form' || doc.schema_version !== 1) return { sheet: '', cloudId: '' };
      const cloudId = window.MeldexReferenceIds?.isDropboxId?.(doc.sheet?.cloud_id) ? doc.sheet.cloud_id : '';
      return { sheet: _normalizeFolderPath(doc.sheet?.path), cloudId };
    } catch {
      return { sheet: '', cloudId: '' };
    }
  }

  async function _sheetFormCatalogFor(provider) {
    const scope = await provider._folderSnapshotScope?.().catch(() => '') || String(provider.getVaultPath?.() || '');
    const catalog = _sheetFormCatalog;
    if (catalog.scope !== scope) {
      catalog.scope = scope; catalog.at = 0; catalog.flight = null;
      catalog.forms = new Map(); catalog.local = new Map(); catalog.generation += 1;
    }
    if (catalog.at && Date.now() - catalog.at < SHEET_FORM_CATALOG_TTL_MS) return catalog.forms;
    if (catalog.flight) return catalog.flight;
    const generation = catalog.generation;
    const flight = (async () => {
      const searched = await provider.searchFilesByExtension('', ['mel-form', 'mfrm']);
      const found = new Map();
      for (const file of searched.files || []) {
        const path = _normalizeFolderPath(file.path);
        if (!path || path.split('/').some(part => !part || part.startsWith('.')) || _isExcludedWorkspacePath(path)) continue;
        found.set(path, String(file.revision || ''));
      }
      for (const [path, present] of catalog.local) {
        if (present) found.set(path, found.get(path) || '');
        else found.delete(path);
      }
      const next = new Map();
      const pending = [...found];
      const worker = async () => {
        while (pending.length) {
          const [path, revision] = pending.shift();
          const known = catalog.forms.get(path);
          const binding = known && revision && known.revision === revision && !catalog.local.get(path)
            ? { sheet: known.sheet, cloudId: known.cloudId || '' } : await _sheetFormDocSheet(provider, path);
          next.set(path, { revision, ...binding });
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
      if (catalog.scope !== scope) return next;
      catalog.forms = next;
      // Writes made while this search ran are read again next time.
      if (catalog.generation === generation) {
        catalog.at = searched.complete === false ? 0 : Date.now();
        catalog.local = new Map([...catalog.local].filter(([, present]) => !present));
      }
      return next;
    })();
    catalog.flight = flight;
    try {
      return await flight;
    } finally {
      if (catalog.flight === flight) catalog.flight = null;
    }
  }

  async function _resolveSheetDefaultForm(provider, path, preferred, preferredId) {
    const sheet = _normalizeFolderPath(path);
    let malformedPreferred = null, found = null;
    // 既定フォームの番号で今の場所が分かればそれを使う（分からなければ書かれたパス）。
    const preferredById = preferred ? await _resolveById(provider, preferredId, preferred, 'file', { lookup: true }).catch(() => null) : null;
    if (preferredById) preferred = preferredById;
    const boundSheet = async (doc, lookup) => {
      const byId = await _resolveById(provider, doc.sheet?.cloud_id, doc.sheet?.path, 'directory', { lookup }).catch(() => null);
      return byId != null ? byId : _normalizeFolderPath(doc.sheet?.path);
    };
    const matches = async (candidate, automatic = false) => {
      try {
        const doc = JSON.parse(await _readFormBody(provider, candidate));
        if (automatic && doc.meldex?.topic_attachment === true) return false;
        return doc.fileType === 'meldex-form' && doc.schema_version === 1
          && await boundSheet(doc, candidate === preferred) === sheet;
      } catch (error) {
        if (candidate === preferred && error instanceof SyntaxError) malformedPreferred = preferred;
        return false;
      }
    };
    if (preferred && await matches(preferred)) return preferred;
    if (typeof provider.searchFilesByExtension === 'function') {
      // Dropbox: never list the vault folder by folder (M-030 / M-031).
      const forms = await _sheetFormCatalogFor(provider);
      const formSheet = form => (form.cloudId ? _knownPathById(provider, form.cloudId) : null) ?? form.sheet;
      const candidates = [...forms].filter(([, form]) => formSheet(form) === sheet).map(([candidate]) => candidate)
        .sort((a, b) => a.localeCompare(b, 'ja', { sensitivity: 'base' }));
      return candidates[0] || malformedPreferred;
    }
    // A local folder opened in the browser has no search index; listing it
    // stays on this device.
    await _iterateWorkspaceFiles(provider, async candidate => {
      if (!found && /\.(?:mel-form|mfrm)$/i.test(candidate) && await matches(candidate, true)) found = candidate;
    }, '');
    return found || malformedPreferred;
  }

  // M-026: 参照の番号。既定フォームは default_form_id、フォームのシートは sheet.cloud_id を先に引く。
  // 一覧・照会で覚えた番号は通信0回。照会（1回）は利用者が指定した既定フォームの分だけにする。
  function _knownPathById(provider, id) {
    const ids = window.MeldexReferenceIds;
    if (!ids?.isDropboxId?.(id)) return null;
    const path = ids.knownPathForId?.(provider, id);
    return typeof path === 'string' ? _normalizeFolderPath(path) : null;
  }

  async function _resolveById(provider, id, path, kind, { lookup = false } = {}) {
    const ids = window.MeldexReferenceIds;
    if (!ids?.isDropboxId?.(id)) return null;
    const known = _knownPathById(provider, id);
    if (known != null || !lookup || !path || typeof ids.resolveReferencePath !== 'function') return known;
    const resolved = await ids.resolveReferencePath(provider, { id, path: _normalizeFolderPath(path) }, { kind });
    return resolved && (resolved.via === 'id' || resolved.via === 'cache') && resolved.path
      ? _normalizeFolderPath(resolved.path) : null;
  }

  function _defaultFormIdForUpdate(provider, current, body) {
    const ids = window.MeldexReferenceIds;
    const has = key => !!body && Object.prototype.hasOwnProperty.call(body, key);
    const path = has('default_form_path') ? body.default_form_path : current?.default_form_path;
    const idFor = value => (typeof value === 'string' && value && ids?.knownIdForPath?.(provider, _normalizeFolderPath(value))) || '';
    if (has('default_form_id')) {
      return { changed: true, value: ids?.isDropboxId?.(body.default_form_id) && path ? body.default_form_id : '' };
    }
    if (has('default_form_path') && path !== current?.default_form_path) return { changed: true, value: idFor(path) };
    if (path && !ids?.isDropboxId?.(current?.default_form_id)) {
      const value = idFor(path);
      if (value) return { changed: true, value };
    }
    return { changed: false, value: '' };
  }

  async function _dbMetadata(provider, path, includeForm = false) {
    const target = _normalizeFolderPath(path);
    const note = await _folderFrontmatter(provider, target, { forDisplay: true });
    const fm = note.frontmatter || {};
    return {
      type: fm.type || '',
      category: fm.category || '',
      roles: Array.isArray(fm.roles) ? fm.roles : [],
      display_title: typeof fm.display_title === 'string' ? fm.display_title : '',
      schema_version: fm.schema_version || 0,
      actions: Array.isArray(fm.actions) ? fm.actions : [],
      backlinks: Array.isArray(fm.backlinks) ? fm.backlinks : [],
      style: fm.style || null,
      theme: fm.theme || null,
      property_types: fm.property_types && typeof fm.property_types === 'object' ? fm.property_types : {},
      property_ids: fm.property_ids && typeof fm.property_ids === 'object' ? fm.property_ids : {},
      schema_revision: Number(fm.schema_revision || 0),
      schema_operations: fm.schema_operations && typeof fm.schema_operations === 'object' ? fm.schema_operations : {},
      note_template: fm.note_template || null,
      // M-026: 既定フォームは番号（default_form_id）を先に引く（一覧で覚えた番号は通信0回）。
      default_form_path: includeForm
        ? await _resolveSheetDefaultForm(provider, path, fm.default_form_path, fm.default_form_id)
        : (fm.default_form_path ? _knownPathById(provider, fm.default_form_id) || fm.default_form_path : null),
      ...(window.MeldexReferenceIds?.isDropboxId?.(fm.default_form_id) ? { default_form_id: fm.default_form_id } : {}),
      property_layout: fm.property_layout || null,
      property_layout_templates: Array.isArray(fm.property_layout_templates) ? fm.property_layout_templates : [],
      publish: fm.publish || null,
      calendar_mapping: fm.calendar_mapping || null,
      view_config: fm.view_config && typeof fm.view_config === 'object' && !Array.isArray(fm.view_config) ? fm.view_config : null,
      validation: fm.validation || null,
      validation_rules: Array.isArray(fm.validation_rules) ? fm.validation_rules : [],
      storage: fm.storage || '',
      cloud_storage: fm.cloud_storage || '',
      // 計算列（読み取り専用・コードが更新する列）宣言。追加のみの後方互換キー
      // （旧版はこのキーを無視して読める。制作管理UX改善計画§5-1）。
      computed_props: Array.isArray(fm.computed_props) ? fm.computed_props : [],
    };
  }

  // Scheduler folder restore must resolve targets from the same provider-bound
  // database registry used by the production Cloud routes.  Raw request paths
  // are deliberately not accepted by the restore adapter.
  window.MeldexCalendarDatabaseRegistryCloud = Object.freeze({
    list: provider => _listDatabases(provider),
    metadata: (provider, path) => _dbMetadata(provider, path),
  });

  async function _renameDbProperty(provider, body) {
    const service = window.MeldexDropboxSchemaMutation;
    if (typeof service?.renameProperty !== 'function') {
      throw new Error('Dropboxシートの列変更機能を読み込めませんでした');
    }
    return service.renameProperty({
      normalize: _normalizeFolderPath,
      joinPath: _joinPath,
      basename: _basename,
      makePropertyId: () => _randomId('prop_'),
      folderFrontmatter: path => _folderFrontmatter(provider, path),
      readFrontmatter: path => _readFrontmatterFile(provider, path),
      writeFrontmatter: (path, frontmatter, text) => _writeFrontmatterFile(provider, path, frontmatter, text),
      atSavedRevision: (frontmatter, saved) => _frontmatterAtSavedRevision(frontmatter, saved),
      listDirectoryEntries: path => _listDirectoryEntries(provider, path),
      listDatabases: () => _listDatabases(provider),
      // M-026: 覚えている番号だけを返す（通信しない）。他のシートの列の参照先を番号で照合するのに使う。
      knownIdForPath: path => window.MeldexReferenceIds?.knownIdForPath?.(provider, _normalizeFolderPath(path)) || '',
      sheetStoreMode: path => _sheetStoreMode(provider, path),
      ensureSheetStore: path => _ensureSheetStore(provider, path),
      writeSheetStore: (path, store) => _writeSheetStore(provider, path, store),
    }, body);
  }

  // 承認済みバックログ完了計画 Track A-3: 制作管理シートの判定は3種類（メタデータパス・
  // シート名・フォルダノート）に分かれ、深さの扱いも表記ゆれ耐性もバラバラだった。
  // Desktop の meldex_production_management_support.normalized_path_segments と同じ
  // 正規化（区切り記号の混在・`.`／`..`／連続スラッシュ・NFD分解・英字の大文字小文字）を
  // ここへ一本化し、3種類すべてがこの結果だけを見るようにする。判定が外れると予約済み
  // 旧列名の再作成拒否・取得列ロック・「物理.md＝正」の維持がまとめてすり抜けるため、
  // 新しい判定を別に作らずこの関数へ寄せること。
  function _normalizedPathSegments(path) {
    const segments = [];
    String(path || '').replace(/\\/g, '/').split('/').forEach((raw) => {
      const part = String(raw || '').trim().normalize('NFC');
      if (!part || part === '.') return;
      if (part === '..') {
        segments.pop();
        return;
      }
      segments.push(part);
    });
    return segments;
  }

  function _pathSegmentMatches(actual, expected) {
    return String(actual || '').normalize('NFC').toLowerCase()
      === String(expected || '').normalize('NFC').toLowerCase();
  }

  // `…/制作管理/シート/<シート名>` なら正規化済みの要素列、そうでなければ null。
  function _productionSheetSegments(path) {
    const segments = _normalizedPathSegments(path);
    if (segments.length < 3) return null;
    if (!_pathSegmentMatches(segments[segments.length - 3], '制作管理')) return null;
    if (!_pathSegmentMatches(segments[segments.length - 2], 'シート')) return null;
    return segments[segments.length - 1] ? segments : null;
  }

  function _isProductionManagementSheetMetadataPath(path) {
    return !!_productionSheetSegments(path);
  }

  // 制作管理シートの暗黙sheet-store化（ストア汚染）の修復
  // （production-sheet-store-contamination-fix-plan-2026-08-05.md Phase 2）。
  // v0.6.120〜v0.7.146 の /entity/create・CSV取込・/db-metadata が制作管理シートを
  // sheet-store化してしまった場合に、(1) store行の物理.md化 (2) storeファイル削除
  // (3) フォルダノートの storage系キー除去 を行い「物理.md＝正」の不変条件へ戻す。冪等。
  // 修復ルール: 物理.mdが無い行→storeの内容で物理化 / 物理があり id 一致（または判定
  // 不能）→物理を正としてstore行を破棄（セル編集は _writeEntity が物理とstoreの両方へ
  // 書くため物理は常にstore以上に新しい）/ 物理があり id 不一致（同一パス衝突）→
  // store行は別エントリのユーザーデータなので一意名で物理化して退避（破棄しない）。
  const PRODUCTION_SQLITE_STORAGE_KEYS = ['storage', 'sheet_storage', 'entry_storage', 'storage_backend'];

  function _scrubProductionStorageKeys(frontmatter) {
    let changed = false;
    PRODUCTION_SQLITE_STORAGE_KEYS.forEach((key) => {
      if (String(frontmatter[key] || '').toLowerCase() === 'sqlite') {
        delete frontmatter[key];
        changed = true;
      }
    });
    if (String(frontmatter.cloud_storage || '').toLowerCase() === 'sheet-store-v1') {
      delete frontmatter.cloud_storage;
      changed = true;
    }
    return changed;
  }

  async function _repairProductionSheetStoreIfNeeded(provider, dbPath) {
    const base = _normalizeFolderPath(dbPath);
    if (!_isProductionManagementSheetMetadataPath(base)) return { repaired: false };
    const storePath = _sheetStorePath(base);
    const storeEntry = await _resolveEntryHandle(provider, storePath).catch(() => null);
    let materialized = 0;
    if (storeEntry?.kind === 'file') {
      const store = _normalizeSheetStore(await _readJsonSafe(provider, storePath, null), base);
      for (const row of Object.values(store.rows || {})) {
        const fileName = _sheetStoreFileName(row?.file_name || row?.path || row?.name || '');
        if (!fileName || fileName.startsWith('_')) continue;
        const rowFrontmatter = { ...(row?.frontmatter || {}) };
        if (String(rowFrontmatter.type || '') !== 'settings-entry') continue;
        const filePath = _joinPath(base, fileName);
        const physical = await _resolveEntryHandle(provider, filePath).catch(() => null);
        if (!physical || physical.kind !== 'file') {
          await _writeFrontmatterFile(provider, filePath, rowFrontmatter, String(row?.body || ''));
          materialized += 1;
          continue;
        }
        const parsed = await _readFrontmatterFile(provider, filePath);
        const physicalId = String(parsed.frontmatter?.id || '');
        const rowId = String(rowFrontmatter.id || '');
        if (physicalId && rowId && physicalId !== rowId) {
          const stem = await _uniqueName(provider, base, fileName.replace(/\.md$/i, ''), '.md');
          await _writeFrontmatterFile(provider, _joinPath(base, stem + '.md'), rowFrontmatter, String(row?.body || ''));
          materialized += 1;
        }
      }
      await provider.deletePath(storePath);
    }
    const notePath = _joinPath(base, SHEET_SCHEMA_FILE);
    const note = await _readFrontmatterFile(provider, notePath);
    const noteFrontmatter = { ...(note.frontmatter || {}) };
    if (Object.keys(noteFrontmatter).length && _scrubProductionStorageKeys(noteFrontmatter)) {
      await _writeFrontmatterFile(provider, notePath, noteFrontmatter, note.body || `# ${_basename(base)}\n\n`);
    }
    return { repaired: storeEntry?.kind === 'file', materialized };
  }

  internals._repairProductionSheetStoreIfNeeded = _repairProductionSheetStoreIfNeeded;

  const PRODUCTION_RESERVED_LEGACY_PROPERTIES = Object.freeze({
    '作品リスト': Object.freeze(['作品タイトル_話数', '作品タイトル']),
    '作業対象リスト': Object.freeze(['作業対象']),
    '作業内容リスト': Object.freeze(['作業内容']),
    '作業規模リスト': Object.freeze(['作業規模']),
    'スタッフリスト': Object.freeze(['スタッフ名']),
  });

  function _productionManagementSheetName(path) {
    const segments = _productionSheetSegments(path);
    return segments ? segments[segments.length - 1] : '';
  }

  function _productionReservedLegacyPropertiesForSheet(sheet) {
    const name = String(sheet || '');
    if (name === 'タスクリスト' || name === 'タスクリスト アーカイブ' || name.startsWith('タスクリスト_')) {
      return ['タスク名'];
    }
    return PRODUCTION_RESERVED_LEGACY_PROPERTIES[name] || [];
  }

  function _isProductionManagementFolderNotePath(path) {
    const segments = _normalizedPathSegments(path);
    if (segments.length < 4) return false;
    const sheet = _productionManagementSheetName(segments.slice(0, -1).join('/'));
    return !!sheet && (_pathSegmentMatches(segments[segments.length - 1], SHEET_SCHEMA_FILE)
      || _pathSegmentMatches(segments[segments.length - 1], `${sheet}.md`));
  }

  function _rejectProductionReservedLegacyProperties(path, propertyNames) {
    const sheet = _productionManagementSheetName(path);
    const reserved = _productionReservedLegacyPropertiesForSheet(sheet);
    const names = Array.isArray(propertyNames) ? propertyNames : [propertyNames];
    const matched = names.map(name => String(name || '').trim()).find(name => reserved.includes(name));
    if (matched) {
      throw new Error(`「${matched}」列はトピック名へ統合済みのため、${sheet}へ再作成できません`);
    }
  }

  function _rejectProductionReservedLegacyPropertyObject(path, properties) {
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return;
    _rejectProductionReservedLegacyProperties(path, Object.keys(properties));
  }

  function _dbMetadataDeletedProps(viewConfig) {
    if (!viewConfig || typeof viewConfig !== 'object' || Array.isArray(viewConfig)) return new Set();
    const raw = Array.isArray(viewConfig.deletedProps) ? viewConfig.deletedProps : [];
    return new Set(raw.map(name => String(name || '').trim()).filter(Boolean));
  }

  function _rejectNewProductionDeletedProps(target, currentFrontmatter, body) {
    if (!_isProductionManagementSheetMetadataPath(target)
      || !body
      || !Object.prototype.hasOwnProperty.call(body, 'view_config')) return;
    const incoming = _dbMetadataDeletedProps(body.view_config);
    const current = _dbMetadataDeletedProps(currentFrontmatter?.view_config);
    const added = [...incoming].some(name => !current.has(name));
    if (added) throw new Error('制作管理に必要な列は削除できません。非表示を利用してください');
  }

  function _rejectProductionPropertyTypeChanges(target, currentFrontmatter, body) {
    if (!_isProductionManagementSheetMetadataPath(target)
      || !body
      || !Object.prototype.hasOwnProperty.call(body, 'property_types')) return;
    _rejectProductionReservedLegacyPropertyObject(target, body.property_types);
    const current = currentFrontmatter?.property_types && typeof currentFrontmatter.property_types === 'object'
      ? currentFrontmatter.property_types
      : {};
    const incoming = body.property_types;
    const changed = !incoming || typeof incoming !== 'object' || Array.isArray(incoming)
      || Object.entries(current).some(([name, spec]) => !Object.prototype.hasOwnProperty.call(incoming, name)
        || JSON.stringify(incoming[name] || {}) !== JSON.stringify(spec || {}));
    if (changed) throw new Error('制作管理に必要な列の名前・種類・設定は変更できません');
  }

  function _sameProductionMetadataValue(left, right) {
    const normalizedLeft = left === undefined ? null : left;
    const normalizedRight = right === undefined ? null : right;
    if (normalizedLeft === normalizedRight) return true;
    if (Array.isArray(normalizedLeft) || Array.isArray(normalizedRight)) {
      return Array.isArray(normalizedLeft)
        && Array.isArray(normalizedRight)
        && normalizedLeft.length === normalizedRight.length
        && normalizedLeft.every((value, index) => _sameProductionMetadataValue(value, normalizedRight[index]));
    }
    if (!normalizedLeft || !normalizedRight
      || typeof normalizedLeft !== 'object' || typeof normalizedRight !== 'object') return false;
    const leftKeys = Object.keys(normalizedLeft).sort();
    const rightKeys = Object.keys(normalizedRight).sort();
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index]
        && _sameProductionMetadataValue(normalizedLeft[key], normalizedRight[key]));
  }

  function _rejectProductionStructuralMetadataChanges(target, currentFrontmatter, body) {
    if (!_isProductionManagementSheetMetadataPath(target) || !body) return;
    const fixedFields = ['type', 'category', 'storage', 'cloud_storage', 'calendar_mapping'];
    const changed = fixedFields.some(field => Object.prototype.hasOwnProperty.call(body, field)
      && !_sameProductionMetadataValue(body[field], currentFrontmatter?.[field]));
    if (changed) throw new Error('制作管理の列定義（シート種別・分類・保存方式・カレンダー連携）は変更できません');
  }

  async function _putDbMetadata(provider, path, body) {
    const target = _normalizeFolderPath(path);
    if (body?.note_template != null && (body.note_template.schemaVersion !== 1 || typeof body.note_template.content !== 'string' || typeof body.note_template.name !== 'string' || !body.note_template.name.trim())) throw new Error('未対応または不正なノートテンプレートです');
    _rejectProductionReservedLegacyPropertyObject(target, body?.property_types);
    const preflightNote = _isProductionManagementSheetMetadataPath(target)
      ? await _readFrontmatterFile(provider, _joinPath(target, SHEET_SCHEMA_FILE))
      : null;
    if (preflightNote) {
      _rejectNewProductionDeletedProps(target, preflightNote.frontmatter, body);
      _rejectProductionPropertyTypeChanges(target, preflightNote.frontmatter, body);
      _rejectProductionStructuralMetadataChanges(target, preflightNote.frontmatter, body);
    }
    await _requireUnlocked(provider, target, { action: 'db-metadata' });
    const prepared = _isProductionManagementSheetMetadataPath(target) ? null
      : await _ensureFolderNote(provider, target, 'settings-db', undefined, { deferWrite: true });
    if (!prepared) await _ensureFolderNote(provider, target, 'settings-db');
    // 汚染済みの制作管理シートは列設定保存でも自己修復する（ノート浄化後に読み直す）
    await _repairProductionSheetStoreIfNeeded(provider, target);
    const notePath = prepared?.path || await _folderNotePath(provider, target);
    const parsed = prepared || await _readFrontmatterFile(provider, notePath);
    const fm = { ...(parsed.frontmatter || {}) };
    const expectedSchemaRevision = body?.expected_schema_revision;
    const currentSchemaRevision = Number(fm.schema_revision || 0);
    const operationId = String(body?.operation_id || '');
    const schemaOperations = fm.schema_operations && typeof fm.schema_operations === 'object'
      ? { ...fm.schema_operations }
      : {};
    if (operationId && schemaOperations[operationId]) {
      // 控えには全列の property_ids を持たない。再送の応答はシートの今の値で補う。
      const receipt = { ...schemaOperations[operationId] };
      if (!('property_ids' in receipt)) receipt.property_ids = { ...(fm.property_ids || {}) };
      return receipt;
    }
    if (expectedSchemaRevision != null && Number(expectedSchemaRevision) !== currentSchemaRevision) {
      const error = new Error('列設定が別の画面または端末で更新されています');
      error.status = 409;
      error.code = 'SCHEMA_REVISION_CONFLICT';
      error.current_schema_revision = currentSchemaRevision;
      throw error;
    }
    _rejectNewProductionDeletedProps(target, fm, body);
    _rejectProductionPropertyTypeChanges(target, fm, body);
    _rejectProductionStructuralMetadataChanges(target, fm, body);
    // M-026: 既定フォームの番号（default_form_id）。デスクトップ版の meldex_sheet_reference_ids と同じ規則。
    const defaultFormId = _defaultFormIdForUpdate(provider, fm, body);
    // 既定フォームを指定し直していない保存では、番号で分かっている今の場所が書かれたパスと違えば今のパスへ書き直す
    // （番号は残す。覚えた番号だけを使い、通信しない）。
    const has = key => !!body && Object.prototype.hasOwnProperty.call(body, key);
    const movedFormPath = !has('default_form_path') && !has('default_form_id') && fm.default_form_path
      ? _knownPathById(provider, fm.default_form_id) : null;
    if (movedFormPath && movedFormPath !== _normalizeFolderPath(fm.default_form_path)) fm.default_form_path = movedFormPath;
    [
      'type', 'category', 'roles', 'property_types', 'property_ids', 'property_layout',
      'property_layout_templates', 'publish', 'actions', 'backlinks',
      'style', 'theme', 'calendar_mapping', 'view_config', 'validation',
      'validation_rules', 'storage', 'cloud_storage', 'computed_props', 'attachment_folder', 'note_template', 'default_form_path',
    ].forEach((key) => {
      if (body && Object.prototype.hasOwnProperty.call(body, key)) fm[key] = body[key];
    });
    if (defaultFormId.changed) {
      if (defaultFormId.value) fm.default_form_id = defaultFormId.value;
      else delete fm.default_form_id;
    }
    if (!fm.type) fm.type = 'settings-db';
    // 制作管理シートはsheet-store化しない（_ensureFolderNote と同じ不変条件。
    // 保存方式の明示変更自体は _rejectProductionStructuralMetadataChanges が既に拒否する）。
    if (fm.type === 'settings-db' && !_isProductionManagementSheetMetadataPath(target)) {
      if (!fm.storage) fm.storage = 'sqlite';
      if (!fm.cloud_storage) fm.cloud_storage = 'sheet-store-v1';
      await _ensureSheetStore(provider, target);
    }
    const result = { ok: true };
    if (expectedSchemaRevision != null || Object.prototype.hasOwnProperty.call(body || {}, 'property_ids')) {
      fm.schema_revision = currentSchemaRevision + 1;
      result.schema_revision = fm.schema_revision;
      result.property_ids = fm.property_ids || {};
      result.operation_id = operationId;
      if (operationId) {
        Object.keys(schemaOperations).forEach((key) => {
          const stored = schemaOperations[key];
          if (stored && typeof stored === 'object' && 'property_ids' in stored) {
            const { property_ids: _omitted, ...compact } = stored;
            schemaOperations[key] = compact;
          }
        });
        const { property_ids: _resultIds, ...receipt } = result;
        schemaOperations[operationId] = receipt;
        while (Object.keys(schemaOperations).length > 50) delete schemaOperations[Object.keys(schemaOperations)[0]];
        fm.schema_operations = schemaOperations;
      }
    }
    await _writeFrontmatterFile(provider, notePath, fm, parsed.body || '');
    return result;
  }

  async function _sheetSearch(provider, url) {
    const q = String(url.searchParams.get('q') || '').toLowerCase();
    const scope = _normalizeFolderPath(url.searchParams.get('scope') || '');
    const dbs = scope ? [{ path: scope }] : await _findDatabaseFolders(provider, '', 6);
    const matched = [];
    let totalEntities = 0;
    for (const db of dbs) {
      const dbPath = db.path || db;
      const pivot = await _readPivot(provider, dbPath, '');
      Object.entries(pivot.entities || {}).forEach(([entityName, props]) => {
        totalEntities += 1;
        if (q) {
          const haystack = [entityName];
          Object.values(props || {}).forEach((vals) => {
            if (Array.isArray(vals)) vals.forEach(v => haystack.push(v.value || ''));
          });
          if (!haystack.some(text => String(text).toLowerCase().includes(q))) return;
        }
        matched.push({
          name: entityName,
          path: _joinPath(dbPath, entityName + '.md'),
          db_path: dbPath,
          db_name: _basename(dbPath),
          root_name: 'vault',
          matched_props: props,
          created: '',
          modified: props._modified || '',
        });
      });
    }
    return {
      entities: matched,
      filter_properties: [],
      total_dbs_scanned: dbs.length,
      total_entities_scanned: totalEntities,
    };
  }

  // Kinds read from a file's contents (a note can be a board or a chat) are
  // kept per revision, so the next index reads only the files that changed.
  const _globalIndexKinds = new Map();

  async function _globalIndex(provider) {
    const listed = [];
    // One recursive Dropbox listing, not one request per folder (M-031).
    await _forEachWorkspaceFile(provider, async (path, meta) => {
      const normalized = _normalizeFolderPath(path);
      if (_isWorkspaceScanExcluded(normalized)) return;
      listed.push({ path: normalized, meta: meta || {} });
    }, ['']);
    const files = new Array(listed.length);
    let next = 0;
    const worker = async () => {
      while (next < listed.length) {
        const index = next++;
        const { path: normalized, meta } = listed[index];
        const stats = meta.handle
          ? await _fileStats(meta.handle).catch(() => ({ size: 0, modified: '' }))
          : { size: Number(meta.size || 0), modified: meta.modified || '' };
        const kindKey = meta.providerId && meta.revision ? JSON.stringify([normalized, meta.providerId, meta.revision]) : '';
        let type = kindKey ? _globalIndexKinds.get(kindKey) : undefined;
        if (type === undefined) {
          const readText = meta.readText ? () => meta.readText().catch(() => '') : undefined;
          type = await _classifyFileType(provider, normalized, { allFiles: true, readText }).catch(() => 'unknown');
          if (kindKey) {
            _globalIndexKinds.set(kindKey, type);
            if (_globalIndexKinds.size > 20000) _globalIndexKinds.delete(_globalIndexKinds.keys().next().value);
          }
        }
        const ext = _splitNameAndExt(_basename(normalized)).ext.toLowerCase();
        files[index] = {
          name: _basename(normalized),
          category: type || 'other',
          root_name: 'vault',
          root_type: 'vault',
          ext,
          path: normalized,
          abs_path: normalized,
          size: stats.size || 0,
          modified: stats.modified || '',
          backlink_file_count: 0,
          backlink_board_count: 0,
          backlink_scriptnote_count: 0,
          backlink_page_count: 0,
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, listed.length) }, worker));
    files.sort((a, b) => String(b.modified || '').localeCompare(String(a.modified || '')));
    return { files, source_roots: [{ name: 'vault', type: 'vault' }], total: files.length };
  }

  function _calendarStorePath(name) {
    return _joinPath(CALENDAR_STORE_DIR, name + '.json');
  }

  async function _readStore(provider, name) {
    const data = await _readJsonSafe(provider, _calendarStorePath(name), []);
    return Array.isArray(data) ? data : [];
  }

  async function _writeStore(provider, name, rows) {
    await _directoryHandle(provider, CALENDAR_STORE_DIR, true);
    await provider.writeJson(_calendarStorePath(name), Array.isArray(rows) ? rows : []);
  }

  async function _calendarCompensated(provider, storeNames, operation) {
    return _calendarHistoryEngine(provider).compensated(storeNames, operation);
  }

  const CLOUD_CALENDAR_HISTORY_STORE = 'item-versions';
  const CLOUD_CALENDAR_HISTORY_LIMIT = 30;
  const CLOUD_CALENDAR_HISTORY_NAMES = Object.freeze({ event: 'events', todo: 'tasks', shift: 'shifts' });

  function _calendarHistoryEngine(provider) {
    const shared = window.MeldexCloudCalendarDataAccess;
    if (!shared?.createHistoryEngine) {
      throw _calendarError('カレンダー履歴エンジンが読み込まれていません', 503, 'CALENDAR_HISTORY_ENGINE_UNAVAILABLE');
    }
    return shared.createHistoryEngine({
      names: CLOUD_CALENDAR_HISTORY_NAMES,
      historyStore: CLOUD_CALENDAR_HISTORY_STORE,
      limit: CLOUD_CALENDAR_HISTORY_LIMIT,
      actor: _calendarActor,
      error: (message, status, code) => _calendarError(message, status, code),
      read: name => _readStore(provider, name),
      write: (name, rows) => _writeStore(provider, name, rows),
      canAccess: (kind, snapshot) => _calendarCanAccessHistorySnapshot(provider, kind, snapshot),
      compensationStores: (kind, storeName) => kind === 'shift'
        ? [CLOUD_CALENDAR_HISTORY_STORE, storeName, 'events']
        : [CLOUD_CALENDAR_HISTORY_STORE, storeName],
    });
  }

  function _calendarItemRevision(value) {
    return window.MeldexCloudCalendarDataAccess.revision(value);
  }

  function _calendarCaptureVersion(provider, kind, itemId, snapshot, label) {
    return _calendarHistoryEngine(provider).capture(kind, itemId, snapshot, label);
  }

  async function _calendarCanAccessHistorySnapshot(provider, kind, snapshot) {
    if (!snapshot) return true;
    if (kind === 'event') return _calendarCanEditEvent(provider, snapshot);
    if (kind === 'todo') return _calendarCanOwnRecord(snapshot, ['user', 'assignee']);
    if (kind === 'shift') return _calendarRoleIsAdmin() || String(snapshot.user || '') === _calendarActor();
    return false;
  }

  async function _calendarHistoryList(provider, kind, itemId) {
    return _calendarHistoryEngine(provider).list(kind, itemId);
  }

  async function _calendarHistoryCompare(provider, kind, itemId, versionId) {
    return _calendarHistoryEngine(provider).compare(kind, itemId, versionId);
  }

  async function _calendarHistoryRestore(provider, kind, itemId, versionId, expectedRevision) {
    _assertCalendarWritable();
    return _calendarHistoryEngine(provider).restore(kind, itemId, versionId, expectedRevision, async context => {
      const nextRows = context.rows.filter(row => String(row?.id) !== String(itemId));
      if (context.desired) nextRows.push(context.desired);
      await _writeStore(provider, context.storeName, nextRows);
      if (kind === 'shift') {
        if (context.desired) await window.MeldexCloudShiftSync?.sync?.(provider, context.desired);
        else await window.MeldexCloudShiftSync?.remove?.(provider, itemId);
      }
    });
  }

  function _sharedEditHistory() {
    const history = window.MeldexSharedEditHistory;
    if (history?.track && history?.stableContent) return history;
    const bodyCloudMode = typeof document !== 'undefined'
      ? document.body?.dataset?.cloudMode
      : '';
    if (window.MeldexRuntimeAdapter?.isDropboxMode?.()
      || bodyCloudMode === 'dropbox') {
      throw new Error('共有編集履歴が読み込まれていません');
    }
    return null;
  }

  function _sharedHistoryContent(history, value) {
    if (history?.stableContent) return history.stableContent(value);
    return JSON.stringify(value ?? null);
  }

  async function _trackSharedEdit(history, provider, options, mutation) {
    if (history?.track) return history.track(provider, options, mutation);
    return mutation();
  }

  const CLOUD_ATTENDANCE = window.MeldexCloudCalendarAttendance;
  const CLOUD_TIME_ENTRY_TYPES = CLOUD_ATTENDANCE?.TIME_ENTRY_TYPES || Object.freeze(['clock_in', 'clock_out', 'break_start', 'break_end']);

  function _calendarError(message, status = 400, code = '') {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    return error;
  }

  function _calendarActor() {
    try {
      if (typeof getUsername === 'function') return String(getUsername() || 'anonymous');
      const stored = JSON.parse(localStorage.getItem('meldex-user') || '{}');
      return String(stored.name || 'anonymous');
    } catch {
      return 'anonymous';
    }
  }

  function _calendarRoleIsAdmin() {
    const role = _cloudRole();
    return role.isOwner || role.access === 'owner' || role.access === 'admin';
  }

  function _assertCalendarWritable() {
    const role = _cloudRole();
    if (role.access === 'viewer' || document.body?.dataset?.cloudReadonly === '1') {
      throw _calendarError('閲覧専用メンバーはカレンダーを変更できません', 403, 'CALENDAR_READONLY');
    }
  }

  function _isGeneratedCalendarEvent(rowOrId) {
    const row = rowOrId && typeof rowOrId === 'object' ? rowOrId : null;
    const id = String(row?.id || rowOrId || '');
    const source = String(row?.calendar_source || '');
    return source === 'attendance' || source === 'shift' || source === 'shift-break' || source === 'production-task'
      || id.startsWith('attendance:') || id.startsWith('shift:') || id.startsWith('production-task:');
  }

  function _calendarCanUpdateCalendar(row, deleting = false) {
    if (_calendarRoleIsAdmin() || String(row?.user || '') === _calendarActor()) return true;
    return !deleting && String(row?.edit_role || 'owner') === 'editor' && _cloudRole().access === 'editor';
  }

  function _calendarCanOwnRecord(row, fields) {
    if (_calendarRoleIsAdmin()) return true;
    const actor = _calendarActor();
    return fields.some(field => String(row?.[field] || '') === actor);
  }

  async function _calendarCanEditEvent(provider, row) {
    if (_calendarCanOwnRecord(row, ['user', 'creator'])) return true;
    let members = row?.members;
    try { if (typeof members === 'string') members = JSON.parse(members); } catch { members = []; }
    if (Array.isArray(members) && members.map(String).includes(_calendarActor())) return true;
    if (!row?.calendar_id) return false;
    const calendars = await _readStore(provider, 'calendars');
    const calendar = calendars.find(item => String(item.id) === String(row.calendar_id));
    return !!calendar && _calendarCanUpdateCalendar(calendar);
  }

  async function _calendarCanUseCalendar(provider, calendarId) {
    if (!calendarId) return true;
    const calendars = await _readStore(provider, 'calendars');
    const calendar = calendars.find(item => String(item.id) === String(calendarId));
    return !!calendar && _calendarCanUpdateCalendar(calendar);
  }

  function _assertRequestedOwner(row, fields, message, code) {
    if (_calendarRoleIsAdmin()) return;
    const actor = _calendarActor();
    if (fields.some(field => row?.[field] && String(row[field]) !== actor)) {
      throw _calendarError(message, 403, code);
    }
  }

  function _assertOwnerFieldsUnchanged(previous, body, fields, message, code) {
    if (_calendarRoleIsAdmin()) return;
    if (fields.some(field => Object.prototype.hasOwnProperty.call(body || {}, field)
      && String(body[field] || '') !== String(previous?.[field] || ''))) {
      throw _calendarError(message, 403, code);
    }
  }

  async function _assertShiftDerivedOwnership(provider, shiftId, eventRows = null) {
    const prefix = `shift:${shiftId}`;
    const events = eventRows || await _readStore(provider, 'events');
    const collided = events.find(row => (row.id === prefix || String(row.id || '').startsWith(prefix + ':break:'))
      && !['shift', 'shift-break'].includes(row.calendar_source));
    if (collided) throw _calendarError('シフト由来予定IDが通常予定と衝突しています', 409, 'SHIFT_EVENT_COLLISION');
  }

  async function _cloudAttendanceCsv(provider, url) {
    if (!_calendarRoleIsAdmin()) throw _calendarError('勤怠CSVは管理者のみ出力できます', 403, 'ATTENDANCE_ADMIN_REQUIRED');
    const format = String(url.searchParams.get('format') || 'generic');
    const { startDay, endDay } = CLOUD_ATTENDANCE.validateCsvQuery(
      url.searchParams.get('date_from'), url.searchParams.get('date_to'), format,
    );
    const selectedUser = String(url.searchParams.get('user') || '');
    const allEntries = await _readStore(provider, 'time');
    const allShifts = await _readStore(provider, 'shifts');
    const entryEndDay = CLOUD_ATTENDANCE.dayOffset(endDay, 2);
    const entries = allEntries.filter(row => (!selectedUser || row.user === selectedUser)
      && String(row.timestamp || '').slice(0, 10) >= startDay && String(row.timestamp || '').slice(0, 10) < entryEndDay);
    const shifts = allShifts.filter(row => (!selectedUser || row.user === selectedUser) && row.date >= startDay && row.date <= endDay);
    if (entries.length > 100000 || shifts.length > 100000) {
      throw _calendarError('出力件数が上限を超えました。期間または対象者を絞ってください', 413, 'CSV_ROW_LIMIT');
    }
    return { ok: true, mime: 'text/csv;charset=utf-8', filename: `attendance_${format}_${startDay}_${endDay}.csv`,
      content: CLOUD_ATTENDANCE.buildCsv(entries, shifts, startDay, endDay, format) };
  }

  function _deriveCloudAttendanceEvent(rows, user, day, existing, scope = {}) {
    const parts = String(day || '').split('-').map(Number);
    const next = parts.length === 3 ? new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1)) : new Date(NaN);
    const nextDay = Number.isNaN(next.getTime()) ? day : next.toISOString().slice(0, 10);
    const records = (Array.isArray(rows) ? rows : []).filter(row => row.user === user
      && String(row.workspace_id || '') === String(scope.workspace_id || '')
      && String(row.member_id || '') === String(scope.member_id || '')
      && String(row.timestamp || '') >= day && String(row.timestamp || '') <= `${nextDay}T23:59:59`)
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
        || String(a.id || '').localeCompare(String(b.id || '')));
    const start = records.findIndex(row => row.type === 'clock_in' && String(row.timestamp || '').slice(0, 10) === day);
    if (start < 0) return null;
    const scoped = [];
    let inSession = false;
    for (const row of records.slice(start)) {
      if (row.type === 'clock_in') {
        if (String(row.timestamp || '').slice(0, 10) !== day) break;
        if (inSession) continue;
        inSession = true; scoped.push(row); continue;
      }
      if (!inSession) continue;
      scoped.push(row);
      if (row.type === 'clock_out') inSession = false;
    }
    const first = scoped[0];
    const lastOut = [...scoped].reverse().find(row => row.type === 'clock_out');
    const labels = { clock_in: '出勤', clock_out: '退勤', break_start: '離席', break_end: '復帰' };
    return {
      ...(existing || {}), title: `実績 ${user}`,
      start: first.timestamp, end: lastOut?.timestamp || scoped.at(-1)?.timestamp || first.timestamp,
      all_day: 0, color: '#6a9955',
      description: scoped.filter(row => row.timestamp).map(row => `${String(row.timestamp).slice(11, 16)} ${labels[row.type] || row.type || ''}`).join('\n'),
      calendar_source: 'attendance', external_id: '', user, creator: user, modified: new Date().toISOString(),
    };
  }

  window.MeldexCloudAttendanceSync = Object.freeze({ deriveEvent: _deriveCloudAttendanceEvent });

  function _cloudCalendarMutationService(provider) {
    return CLOUD_ATTENDANCE.createMutationService({
      readStore: name => _readStore(provider, name),
      writeStore: (name, rows) => _writeStore(provider, name, rows),
      deriveEvent: _deriveCloudAttendanceEvent,
      randomId: _randomId,
      nowIso: _nowIso,
      scopeForUser: user => {
        const workspace_id = _calendarWorkspaceId();
        return { workspace_id, member_id: _calendarMemberId(user) };
      },
    });
  }

  async function _withCloudCalendarLease(provider, operation, token = '') {
    const lease = window.MeldexCloudCalendarLease;
    if (lease?.withLease) {
      return lease.withLease(provider, context => operation(context?.guardProvider?.(provider) || provider), token ? { token } : null);
    }
    if (window.MeldexRuntimeAdapter?.getWorkspaceState) {
      throw _calendarError('共有カレンダーの更新ロックを利用できません', 503, 'CALENDAR_LOCK_UNAVAILABLE');
    }
    return operation(provider);
  }

  function _filterRows(rows, url, fields) {
    return rows.filter((row) => fields.every((field) => {
      const value = url.searchParams.get(field);
      return !value || String(row[field] || '') === value || (field === 'month' && String(row.date || '').startsWith(value));
    }));
  }

  function _dateInRange(value, start, end) {
    const text = String(value || '');
    if (start && text < start) return false;
    if (end && text > end) return false;
    return true;
  }

  function _calendarCanViewCalendar(row) {
    if (_calendarRoleIsAdmin() || String(row?.user || '') === _calendarActor()) return true;
    let members = row?.members;
    try { if (typeof members === 'string') members = JSON.parse(members); } catch { members = []; }
    return Array.isArray(members) && members.map(String).includes(_calendarActor());
  }

  function _calendarWorkspaceId() {
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    return String(window.MeldexWorkspaces?.getActiveId?.() || state.workspaceId || state.workspace_id || '');
  }

  function _calendarMemberId(user, explicit = '') {
    if (String(explicit || '').trim()) return String(explicit).trim();
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    const members = state.members || state.workspace?.members || [];
    const member = Array.isArray(members)
      ? members.find(item => String(item?.name || item?.user || '') === String(user || '')) : null;
    const stable = String(member?.id || member?.member_id || '').trim();
    const workspace = _calendarWorkspaceId();
    return stable || (workspace && user ? `${workspace}::${user}` : '');
  }

  function _calendarRowInWorkspace(row) {
    const rowWorkspace = String(row?.workspace_id || '');
    const active = _calendarWorkspaceId();
    return !rowWorkspace || !active || rowWorkspace === active;
  }

  function _effectiveDropboxEventColor(row, calendars) {
    const result = { ...(row || {}) };
    const calendar = (calendars || []).find(item => String(item.id) === String(result.calendar_id || ''));
    const legacy = String(result.color || '').trim();
    let override = Object.prototype.hasOwnProperty.call(result, 'color_override')
      ? String(result.color_override || '').trim() : '';
    if (!Object.prototype.hasOwnProperty.call(result, 'color_override')) {
      const generated = ['attendance', 'shift', 'shift-break', 'production-task'].includes(String(result.calendar_source || ''));
      const calendarColor = String(calendar?.color || '').trim();
      override = !generated && legacy && (!calendarColor || legacy !== calendarColor) ? legacy : '';
    }
    result.color_override = override || null;
    result.uses_calendar_color = !override;
    result.color = override || String(calendar?.color || '').trim() || legacy || '#569cd6';
    result.workspace_id = String(calendar?.workspace_id || result.workspace_id || '');
    result.member_id = String(calendar?.member_id || result.member_id || '');
    return result;
  }

  async function _normalizeDropboxEventForWrite(provider, row, previous = null) {
    const calendars = await _readStore(provider, 'calendars');
    const calendar = calendars.find(item => String(item.id) === String(row?.calendar_id ?? previous?.calendar_id ?? ''));
    const result = row;
    result.workspace_id = String(calendar?.workspace_id || result.workspace_id || previous?.workspace_id || _calendarWorkspaceId());
    result.member_id = String(calendar?.member_id || result.member_id || previous?.member_id || '');
    if (Object.prototype.hasOwnProperty.call(result, 'color_override')) {
      result.color_override = String(result.color_override || '').trim() || null;
    } else if (Object.prototype.hasOwnProperty.call(result, 'color')) {
      const incoming = String(result.color || '').trim();
      const calendarColor = String(calendar?.color || '').trim();
      result.color_override = !incoming || (calendarColor && incoming === calendarColor) ? null : incoming;
    } else if (previous && Object.prototype.hasOwnProperty.call(previous, 'color_override')) {
      result.color_override = previous.color_override;
    } else if (!previous) {
      result.color_override = null;
    }
    return result;
  }

  async function _readMigratedDropboxEvents(provider, leaseToken = '') {
    // 現行形式の通常読取では更新ロックを作らない。移行時だけ取得後に読み直す。
    const rows = await _readStore(provider, 'events');
    if (!rows.some(row => !Object.prototype.hasOwnProperty.call(row || {}, 'color_override'))) return rows;
    const operation = async guardedProvider => {
      const current = await _readStore(guardedProvider, 'events');
      if (!current.some(row => !Object.prototype.hasOwnProperty.call(row || {}, 'color_override'))) {
        return current;
      }
      const calendars = await _readStore(guardedProvider, 'calendars');
      const migrated = current.map(row => {
        const normalized = _effectiveDropboxEventColor(row, calendars);
        delete normalized.uses_calendar_color;
        return normalized;
      });
      await _writeStore(guardedProvider, 'events', migrated);
      return migrated;
    };
    const lease = window.MeldexCloudCalendarLease;
    if (!lease?.withLease) return operation(provider);
    return lease.withLease(provider, context => operation(context?.guardProvider?.(provider) || provider), leaseToken ? { token: leaseToken } : null);
  }

  async function _calendarVisibilityRows(provider) {
    return _readStore(provider, 'calendar-visibility');
  }

  function _calendarVisibilityKey(row) {
    return String(row?.workspace_id || '') === _calendarWorkspaceId()
      && String(row?.user || '') === _calendarActor();
  }

  async function _calendarRowsWithVisibility(provider, rows) {
    const preferences = await _calendarVisibilityRows(provider);
    return rows.map(row => {
      const saved = preferences.find(item => _calendarVisibilityKey(item)
        && String(item.calendar_id || '') === String(row.id || ''));
      return { ...row, visible: saved == null ? 1 : (Number(saved.visible) ? 1 : 0) };
    });
  }

  async function _setDropboxCalendarVisibility(provider, calendarId, visible) {
    const rows = await _calendarVisibilityRows(provider);
    const index = rows.findIndex(item => _calendarVisibilityKey(item)
      && String(item.calendar_id || '') === String(calendarId || ''));
    const preference = {
      id: `${_calendarWorkspaceId()}::${_calendarActor()}::${calendarId}`,
      workspace_id: _calendarWorkspaceId(), user: _calendarActor(),
      calendar_id: String(calendarId || ''), visible: visible ? 1 : 0, modified: _nowIso(),
    };
    if (index >= 0) rows[index] = { ...rows[index], ...preference };
    else rows.push(preference);
    await _writeStore(provider, 'calendar-visibility', rows);
  }

  async function _calendarList(provider, name, url, leaseToken = '') {
    const rows = name === 'events' ? await _readMigratedDropboxEvents(provider, leaseToken) : await _readStore(provider, name);
    const requestedUser = url.searchParams.get('user') || '';
    if (name !== 'time' && !_calendarRoleIsAdmin() && requestedUser && requestedUser !== _calendarActor()) {
      throw _calendarError('他のメンバーのカレンダーデータは参照できません', 403, 'CALENDAR_READ_FORBIDDEN');
    }
    if (name === 'events') {
      const calendars = await _readStore(provider, 'calendars');
      const start = url.searchParams.get('start') || '';
      const end = url.searchParams.get('end') || '';
      const user = url.searchParams.get('user') || '';
      const inRange = async row => {
        const colored = _effectiveDropboxEventColor(row, calendars);
        if (!start && !end) return [colored];
        if (row.recurrence) {
          colored._calendar_revision = await _calendarItemRevision(row);
          return _expandCalendarRecurrence(colored, start, end);
        }
        return _dateInRange(row.start || row.due_date, start, end) ? [colored] : [];
      };
      if (_calendarRoleIsAdmin()) {
        const filterUser = user && user !== _calendarActor() ? user : '';
        return (await Promise.all(rows.filter(row => _calendarRowInWorkspace(row)
          && (!filterUser || row.user === filterUser || row.creator === filterUser))
          .map(inRange))).flat();
      }
      const actor = _calendarActor();
      return (await Promise.all(rows.filter(row => {
        let members = row?.members;
        try { if (typeof members === 'string') members = JSON.parse(members); } catch { members = []; }
        const visible = row.user === actor || row.creator === actor || (Array.isArray(members) && members.map(String).includes(actor));
        return _calendarRowInWorkspace(row) && visible;
      }).map(inRange))).flat();
    }
    if (name === 'time') {
      const user = url.searchParams.get('user') || '';
      if (!_calendarRoleIsAdmin()) {
        const actor = _calendarActor();
        if (!user || user !== actor) {
          throw _calendarError('自分以外の実績は参照できません', 403, 'ATTENDANCE_READ_FORBIDDEN');
        }
      }
      const from = url.searchParams.get('date_from') || '';
      const to = url.searchParams.get('date_to') || '';
      const taskId = url.searchParams.get('task_id') || '';
      return rows.filter(row => _calendarRowInWorkspace(row) && (!user || row.user === user)
        && (!taskId || row.task_id === taskId) && _dateInRange(row.timestamp, from, to));
    }
    if (name === 'shifts') {
      if (_calendarRoleIsAdmin()) {
        const filterUrl = new URL(url.toString());
        if (filterUrl.searchParams.get('user') === _calendarActor()) filterUrl.searchParams.delete('user');
        return _filterRows(rows, filterUrl, ['user', 'month']).filter(_calendarRowInWorkspace);
      }
      const actor = _calendarActor();
      const month = url.searchParams.get('month') || '';
      return rows.filter(row => _calendarRowInWorkspace(row) && row.user === actor && (!month || String(row.date || '').startsWith(month)));
    }
    const filtered = _filterRows(rows, url, ['user', 'status', 'assignee', 'parent_id']);
    if (name === 'calendars') {
      const accessible = _calendarRoleIsAdmin()
        ? filtered.filter(_calendarRowInWorkspace)
        : filtered.filter(row => _calendarRowInWorkspace(row) && _calendarCanViewCalendar(row));
      return _calendarRowsWithVisibility(provider, accessible);
    }
    if (_calendarRoleIsAdmin()) return filtered.filter(_calendarRowInWorkspace);
    const actor = _calendarActor();
    if (name === 'tasks') return filtered.filter(row => row.user === actor);
    if (name === 'schedule-templates') return filtered.filter(row => row.user === actor);
    return filtered.filter(row => !row.user || row.user === actor);
  }

  async function _recalculateProductionActualsAfterAttendance(provider, users, reason) {
    try {
      const recalculate = window.MeldexProductionManagement?.recalculateTaskActualsForAttendance;
      if (typeof recalculate !== 'function') {
        throw new Error('制作タスク実績時間の再計算機能を利用できません');
      }
      return await recalculate(provider, [...new Set((users || []).filter(Boolean))], reason);
    } catch (error) {
      console.error('制作タスクの実績作業時間を再計算できませんでした:', error);
      return { ok: false, error: 'production_actual_recalculation_failed', message: error?.message || String(error) };
    }
  }

  async function _calendarCreate(provider, name, body) {
    _assertCalendarWritable();
    const now = _nowIso();
    const id = String(body?.id || _randomId(name));
    if (name === 'time') {
      const admin = _calendarRoleIsAdmin();
      const correction = body?.correction === true;
      if (correction && !admin) throw _calendarError('実績を修正できるのは管理者のみです', 403, 'ATTENDANCE_ADMIN_REQUIRED');
      const actor = _calendarActor();
      const user = String(body?.user || actor);
      const type = String(body?.type || '');
      const operationId = String(body?.operation_id || body?.idempotency_key || '').trim();
      if (!CLOUD_TIME_ENTRY_TYPES.includes(type)) throw _calendarError('打刻種別が不正です', 400, 'INVALID_CLOCK_TYPE');
      if (!correction && user !== actor) {
        throw _calendarError('他のメンバーとして打刻することはできません', 403, 'CLOCK_USER_MISMATCH');
      }
      const mutations = _cloudCalendarMutationService(provider);
      const result = await mutations.run(async (snapshot) => {
        const wallClock = Date.now();
        const latestCurrent = snapshot.time.reduce((latest, row) => {
          const epoch = Date.parse(row?.timestamp);
          return Number.isFinite(epoch) && epoch <= wallClock + 1000 ? Math.max(latest, epoch) : latest;
        }, -Infinity);
        const operationNow = new Date(Number.isFinite(latestCurrent) && latestCurrent >= wallClock ? latestCurrent + 1 : wallClock).toISOString();
        const timestamp = CLOUD_ATTENDANCE.validTimestamp(correction ? (body?.timestamp || operationNow) : operationNow);
        if (!timestamp) throw _calendarError('打刻日時が不正です', 400, 'INVALID_CLOCK_TIMESTAMP');
        const workspace_id = String(body?.workspace_id || _calendarWorkspaceId());
        const member_id = _calendarMemberId(user, body?.member_id);
        const entry = { id, type, user, timestamp, note: String(body?.note || ''), task_id: String(body?.task_id || ''),
          workspace_id, member_id, operation_id: operationId, created: operationNow, modified: operationNow };
        if (operationId) {
          const replay = snapshot.time.find(row => String(row.operation_id || '') === operationId);
          if (replay) {
            const comparedFields = correction ? ['type', 'user', 'timestamp', 'note', 'task_id'] : ['type', 'user', 'note', 'task_id'];
            const same = comparedFields
              .every(field => String(replay[field] || '') === String(entry[field] || ''));
            if (!same) throw _calendarError('同じ操作IDが異なる打刻内容に使われています', 409, 'CLOCK_OPERATION_CONFLICT');
            return { ok: true, id: replay.id, replayed: true };
          }
        }
        if (snapshot.time.some(row => String(row.id) === id)) {
          throw _calendarError('同じIDの打刻が既に存在します', 409, 'CLOCK_ID_CONFLICT');
        }
        if (!correction) {
          CLOUD_ATTENDANCE.assertNormalAction(snapshot.time, actor, type, timestamp, Date.now(), entry);
        }
        const nextRows = snapshot.time.concat(entry);
        await mutations.sync(nextRows, CLOUD_ATTENDANCE.affectedTargets(entry));
        await _writeStore(provider, name, nextRows);
        return { ok: true, id };
      });
      const actualRecalculation = await _recalculateProductionActualsAfterAttendance(
        provider,
        [user],
        result.replayed ? (correction ? '打刻補正（再送）' : '打刻（再送）') : (correction ? '打刻補正' : '打刻'),
      );
      return { ...result, actual_recalculation: actualRecalculation };
    }
    if (name === 'shifts') {
      const actor = _calendarActor();
      const shift = { id, created: now, modified: now, ...(body || {}) };
      shift.user = shift.user || actor;
      shift.workspace_id = String(shift.workspace_id || _calendarWorkspaceId());
      shift.member_id = _calendarMemberId(shift.user, shift.member_id);
      shift.type = shift.type || 'work';
      shift.date = shift.date || '';
      if (!_calendarRoleIsAdmin() && shift.user !== actor) {
        throw _calendarError('他のメンバーのシフトは作成できません', 403, 'SHIFT_USER_MISMATCH');
      }
      const mutations = _cloudCalendarMutationService(provider);
      return mutations.runShift(async (snapshot) => _calendarCompensated(provider, [CLOUD_CALENDAR_HISTORY_STORE, 'shifts', 'events'], async () => {
        await _assertShiftDerivedOwnership(provider, id, snapshot.events);
        const existingIdx = snapshot.shifts.findIndex(item => String(item.id) === String(id));
        if (existingIdx >= 0 && !_calendarRoleIsAdmin() && snapshot.shifts[existingIdx].user !== actor) {
          throw _calendarError('他のメンバーのシフトは変更できません', 403, 'SHIFT_OWNER_REQUIRED');
        }
        await _calendarCaptureVersion(provider, 'shift', id, existingIdx >= 0 ? snapshot.shifts[existingIdx] : null, existingIdx >= 0 ? '更新前' : '作成前');
        if (existingIdx >= 0) snapshot.shifts[existingIdx] = { ...snapshot.shifts[existingIdx], ...shift,
          id: snapshot.shifts[existingIdx].id, modified: now };
        else snapshot.shifts.push(shift);
        await _writeStore(provider, name, snapshot.shifts);
        await window.MeldexCloudShiftSync?.sync?.(provider, existingIdx >= 0 ? snapshot.shifts[existingIdx] : shift);
        return { ok: true, id };
      }));
    }
    const rows = await _readStore(provider, name);
    const row = { id, created: now, modified: now, ...(body || {}) };
    if (rows.some(item => String(item.id) === id)) {
      throw _calendarError('同じIDのデータが既に存在します', 409, 'CALENDAR_ID_CONFLICT');
    }
    if (name === 'events' && _isGeneratedCalendarEvent(row)) {
      throw _calendarError('自動生成された実績・シフト予定は元データから変更してください', 409, 'GENERATED_EVENT_READONLY');
    }
    if (name === 'calendars') {
      row.name = row.name || 'マイカレンダー';
      row.color = row.color || '#569cd6';
      row.user = row.user || _calendarActor();
      row.workspace_id = String(row.workspace_id || _calendarWorkspaceId());
      row.member_id = _calendarMemberId(row.user, row.member_id);
      delete row.visible;
      _assertRequestedOwner(row, ['user'], '他のメンバー名義のカレンダーは作成できません', 'CALENDAR_USER_MISMATCH');
    }
    if (name === 'events') {
      row.title = row.title || '無題';
      row.user = row.user || row.creator || _calendarActor();
      row.creator = row.creator || row.user;
      _assertRequestedOwner(row, ['user', 'creator'], '他のメンバー名義の予定は作成できません', 'EVENT_USER_MISMATCH');
      if (!(await _calendarCanUseCalendar(provider, row.calendar_id))) {
        throw _calendarError('指定されたカレンダーへ予定を作成する権限がありません', 403, 'EVENT_CALENDAR_FORBIDDEN');
      }
      await _normalizeDropboxEventForWrite(provider, row);
    }
    if (name === 'tasks') {
      row.title = row.title || '無題';
      row.status = row.status || 'todo';
      row.priority = row.priority || 'medium';
      row.user = row.user || _calendarActor();
      _assertRequestedOwner(row, ['user'], '他のメンバー名義のToDoは作成できません', 'TASK_USER_MISMATCH');
    }
    if (name === 'schedule-templates') {
      row.user = row.user || _calendarActor();
      _assertRequestedOwner(row, ['user'], '他のメンバー名義の勤務テンプレートは作成できません', 'TEMPLATE_USER_MISMATCH');
    }
    if (name === 'events' || name === 'tasks') {
      const kind = name === 'events' ? 'event' : 'todo';
      return _calendarCompensated(provider, [CLOUD_CALENDAR_HISTORY_STORE, name], async () => {
        if (name === 'tasks') {
          rows.push(row);
          // 別ファイルへの保存は重ねる。片方が失敗しても、もう片方の完了前に復旧を始めない。
          const results = await Promise.allSettled([
            _calendarCaptureVersion(provider, kind, id, null, '作成前'),
            _writeStore(provider, name, rows),
          ]);
          const failed = results.find(result => result.status === 'rejected');
          if (failed) throw failed.reason;
        } else {
          await _calendarCaptureVersion(provider, kind, id, null, '作成前');
          rows.push(row);
          await _writeStore(provider, name, rows);
        }
        return { ok: true, id };
      });
    }
    rows.push(row);
    await _writeStore(provider, name, rows);
    return { ok: true, id };
  }

  async function _calendarUpdate(provider, name, id, body) {
    _assertCalendarWritable();
    if (name === 'time') {
      if (!_calendarRoleIsAdmin()) throw _calendarError('実績を修正できるのは管理者のみです', 403, 'ATTENDANCE_ADMIN_REQUIRED');
      const mutations = _cloudCalendarMutationService(provider);
      let affectedUsers = [];
      const result = await mutations.run(async (snapshot) => {
        const timeIdx = snapshot.time.findIndex(row => String(row.id) === String(id));
        if (timeIdx < 0) throw _calendarError('対象が見つかりません', 404, 'CALENDAR_ROW_NOT_FOUND');
        const oldEntry = snapshot.time[timeIdx];
        affectedUsers = [String(oldEntry.user || '')];
        const type = String(body?.type ?? oldEntry.type ?? '');
        const timestamp = CLOUD_ATTENDANCE.validTimestamp(body?.timestamp ?? oldEntry.timestamp);
        const user = String(body?.user ?? oldEntry.user ?? '');
        affectedUsers.push(user);
        if (!CLOUD_TIME_ENTRY_TYPES.includes(type)) throw _calendarError('打刻種別が不正です', 400, 'INVALID_CLOCK_TYPE');
        if (!timestamp || !user) throw _calendarError('打刻日時または対象メンバーが不正です', 400, 'INVALID_CLOCK_ENTRY');
        const nextEntry = { ...oldEntry, type, timestamp, user,
          note: String(body?.note ?? oldEntry.note ?? ''), task_id: String(body?.task_id ?? oldEntry.task_id ?? ''),
          id: oldEntry.id, created: oldEntry.created || _nowIso(), modified: _nowIso() };
        if (['type', 'timestamp', 'user', 'note', 'task_id'].every(
          field => String(oldEntry[field] || '') === String(nextEntry[field] || ''),
        )) return { ok: true, replayed: true };
        snapshot.time[timeIdx] = nextEntry;
        await mutations.sync(snapshot.time, CLOUD_ATTENDANCE.affectedTargets(oldEntry, snapshot.time[timeIdx]));
        await _writeStore(provider, name, snapshot.time);
        return { ok: true };
      });
      const actualRecalculation = await _recalculateProductionActualsAfterAttendance(
        provider, affectedUsers, result.replayed ? '打刻修正（再送）' : '打刻修正',
      );
      return { ...result, actual_recalculation: actualRecalculation };
    }
    if (name === 'shifts') {
      const actor = _calendarActor();
      const mutations = _cloudCalendarMutationService(provider);
      return mutations.runShift(async (snapshot) => _calendarCompensated(provider, [CLOUD_CALENDAR_HISTORY_STORE, 'shifts', 'events'], async () => {
        const shiftIdx = snapshot.shifts.findIndex(row => String(row.id) === String(id));
        if (shiftIdx < 0) throw _calendarError('対象が見つかりません', 404, 'CALENDAR_ROW_NOT_FOUND');
        const previous = snapshot.shifts[shiftIdx];
        if (!_calendarRoleIsAdmin() && previous.user !== actor) {
          throw _calendarError('他のメンバーのシフトは変更できません', 403, 'SHIFT_OWNER_REQUIRED');
        }
        const nextUser = String(body?.user ?? previous.user ?? actor);
        if (!_calendarRoleIsAdmin() && nextUser !== actor) {
          throw _calendarError('シフトの担当者を他のメンバーへ変更できません', 403, 'SHIFT_USER_MISMATCH');
        }
        await _assertShiftDerivedOwnership(provider, id, snapshot.events);
        await _calendarCaptureVersion(provider, 'shift', id, previous, '更新前');
        snapshot.shifts[shiftIdx] = { ...previous, ...(body || {}), id: previous.id, modified: _nowIso() };
        snapshot.shifts[shiftIdx].workspace_id = String(snapshot.shifts[shiftIdx].workspace_id || _calendarWorkspaceId());
        snapshot.shifts[shiftIdx].member_id = _calendarMemberId(
          snapshot.shifts[shiftIdx].user, snapshot.shifts[shiftIdx].member_id,
        );
        await _writeStore(provider, name, snapshot.shifts);
        await window.MeldexCloudShiftSync?.sync?.(provider, snapshot.shifts[shiftIdx]);
        return { ok: true };
      }));
    }
    const rows = await _readStore(provider, name);
    const idx = rows.findIndex(row => String(row.id) === String(id));
    if (idx < 0) throw new Error('対象が見つかりません');
    const previous = { ...rows[idx] };
    if (name === 'events' && (_isGeneratedCalendarEvent(previous) || _isGeneratedCalendarEvent({ id, ...(body || {}) }))) {
      throw _calendarError('自動生成された実績・シフト予定は元データから変更してください', 409, 'GENERATED_EVENT_READONLY');
    }
    if (name === 'calendars') {
      const visibilityRequested = Object.prototype.hasOwnProperty.call(body || {}, 'visible');
      const sharedKeys = Object.keys(body || {}).filter(key => !['visible', 'expectedRevision', '_calendar_expected_revision'].includes(key));
      if (visibilityRequested && sharedKeys.length === 0) {
        if (!_calendarCanViewCalendar(previous)) throw _calendarError('このカレンダーを表示する権限がありません', 403, 'CALENDAR_READ_FORBIDDEN');
        await _setDropboxCalendarVisibility(provider, id, Number(body.visible) !== 0);
        return { ok: true };
      }
      if (!_calendarCanUpdateCalendar(previous)) throw _calendarError('このカレンダーを編集する権限がありません', 403, 'CALENDAR_EDIT_FORBIDDEN');
      if (!_calendarRoleIsAdmin() && Object.prototype.hasOwnProperty.call(body || {}, 'edit_role')) {
        throw _calendarError('カレンダー編集権限は管理者のみ変更できます', 403, 'CALENDAR_ROLE_ADMIN_REQUIRED');
      }
      _assertOwnerFieldsUnchanged(previous, body, ['user'], 'カレンダーの所有者は変更できません', 'CALENDAR_USER_MISMATCH');
    }
    if (name === 'events') {
      if (!(await _calendarCanEditEvent(provider, previous))) throw _calendarError('この予定を編集する権限がありません', 403, 'EVENT_EDIT_FORBIDDEN');
      const expected = String(body?.expectedRevision || body?._calendar_expected_revision || body?.expected_revision || '');
      if (expected && expected !== await _calendarItemRevision(previous)) {
        throw _calendarError('表示後に予定が変更されたため保存を中止しました。最新の内容を確認してください', 409, 'CALENDAR_REVISION_CONFLICT');
      }
      body = { ...(body || {}) };
      delete body.expectedRevision;
      delete body._calendar_expected_revision;
      delete body.expected_revision;
      _assertOwnerFieldsUnchanged(previous, body, ['user', 'creator'], '予定の所有者は他のメンバーへ変更できません', 'EVENT_USER_MISMATCH');
      const nextCalendarId = body?.calendar_id ?? previous.calendar_id;
      if (!(await _calendarCanUseCalendar(provider, nextCalendarId))) {
        throw _calendarError('指定されたカレンダーへ予定を移動する権限がありません', 403, 'EVENT_CALENDAR_FORBIDDEN');
      }
      await _normalizeDropboxEventForWrite(provider, body, previous);
    }
    if (name === 'tasks' && !_calendarCanOwnRecord(previous, ['user', 'assignee'])) {
      throw _calendarError('このToDoを編集する権限がありません', 403, 'TASK_EDIT_FORBIDDEN');
    }
    if (name === 'tasks') _assertOwnerFieldsUnchanged(previous, body, ['user'], 'ToDoの所有者は変更できません', 'TASK_USER_MISMATCH');
    if (name === 'schedule-templates' && !_calendarCanOwnRecord(previous, ['user'])) {
      throw _calendarError('この勤務テンプレートを編集する権限がありません', 403, 'TEMPLATE_EDIT_FORBIDDEN');
    }
    if (name === 'schedule-templates') {
      _assertOwnerFieldsUnchanged(previous, body, ['user'], '勤務テンプレートの所有者は変更できません', 'TEMPLATE_USER_MISMATCH');
    }
    if (name === 'events' || name === 'tasks') {
      const kind = name === 'events' ? 'event' : 'todo';
      return _calendarCompensated(provider, [CLOUD_CALENDAR_HISTORY_STORE, name], async () => {
        await _calendarCaptureVersion(provider, kind, id, previous, '更新前');
        rows[idx] = { ...rows[idx], ...(body || {}), id: rows[idx].id, modified: _nowIso() };
        await _writeStore(provider, name, rows);
        return { ok: true, revision: await _calendarItemRevision(rows[idx]) };
      });
    }
    const patch = { ...(body || {}) };
    if (name === 'calendars') delete patch.visible;
    rows[idx] = { ...rows[idx], ...patch, id: rows[idx].id, modified: _nowIso() };
    await _writeStore(provider, name, rows);
    if (name === 'calendars' && Object.prototype.hasOwnProperty.call(body || {}, 'visible')) {
      await _setDropboxCalendarVisibility(provider, id, Number(body.visible) !== 0);
    }
    return { ok: true };
  }

  async function _calendarDelete(provider, name, id) {
    _assertCalendarWritable();
    if (name === 'time') {
      if (!_calendarRoleIsAdmin()) {
        throw _calendarError('実績を修正できるのは管理者のみです', 403, 'ATTENDANCE_ADMIN_REQUIRED');
      }
      const mutations = _cloudCalendarMutationService(provider);
      let affectedUser = '';
      const result = await mutations.run(async (snapshot) => {
        const oldEntry = snapshot.time.find(row => String(row.id) === String(id));
        if (!oldEntry) throw _calendarError('対象が見つかりません', 404, 'CALENDAR_ROW_NOT_FOUND');
        affectedUser = String(oldEntry.user || '');
        const timeRows = snapshot.time.filter(row => String(row.id) !== String(id));
        await mutations.sync(timeRows, CLOUD_ATTENDANCE.affectedTargets(oldEntry));
        await _writeStore(provider, name, timeRows);
        return { ok: true };
      });
      const actualRecalculation = await _recalculateProductionActualsAfterAttendance(
        provider, [affectedUser], '打刻削除',
      );
      return { ...result, actual_recalculation: actualRecalculation };
    }
    if (name === 'shifts') {
      const mutations = _cloudCalendarMutationService(provider);
      return mutations.runShift(async (snapshot) => _calendarCompensated(provider, [CLOUD_CALENDAR_HISTORY_STORE, 'shifts', 'events'], async () => {
        const previous = snapshot.shifts.find(row => String(row.id) === String(id));
        if (!previous) throw _calendarError('対象が見つかりません', 404, 'CALENDAR_ROW_NOT_FOUND');
        if (!_calendarRoleIsAdmin() && previous.user !== _calendarActor()) {
          throw _calendarError('他のメンバーのシフトは削除できません', 403, 'SHIFT_OWNER_REQUIRED');
        }
        await _assertShiftDerivedOwnership(provider, id, snapshot.events);
        await _calendarCaptureVersion(provider, 'shift', id, previous, '削除前');
        const nextRows = snapshot.shifts.filter(row => String(row.id) !== String(id));
        await _writeStore(provider, name, nextRows);
        await window.MeldexCloudShiftSync?.remove?.(provider, id);
        return { ok: true };
      }));
    }
    const rows = await _readStore(provider, name);
    const previous = rows.find(row => String(row.id) === String(id));
    if (!previous) throw _calendarError('対象が見つかりません', 404, 'CALENDAR_ROW_NOT_FOUND');
    if (name === 'events' && _isGeneratedCalendarEvent(previous)) {
      throw _calendarError('自動生成された実績・シフト予定は元データから変更してください', 409, 'GENERATED_EVENT_READONLY');
    }
    if (name === 'calendars' && !_calendarCanUpdateCalendar(previous, true)) {
      throw _calendarError('このカレンダーを削除する権限がありません', 403, 'CALENDAR_DELETE_FORBIDDEN');
    }
    if (name === 'events' && !(await _calendarCanEditEvent(provider, previous))) {
      throw _calendarError('この予定を削除する権限がありません', 403, 'EVENT_DELETE_FORBIDDEN');
    }
    if (name === 'tasks' && !_calendarCanOwnRecord(previous, ['user', 'assignee'])) {
      throw _calendarError('このToDoを削除する権限がありません', 403, 'TASK_DELETE_FORBIDDEN');
    }
    if (name === 'schedule-templates' && !_calendarCanOwnRecord(previous, ['user'])) {
      throw _calendarError('この勤務テンプレートを削除する権限がありません', 403, 'TEMPLATE_DELETE_FORBIDDEN');
    }
    if (name === 'events' || name === 'tasks') {
      const kind = name === 'events' ? 'event' : 'todo';
      return _calendarCompensated(provider, [CLOUD_CALENDAR_HISTORY_STORE, name], async () => {
        await _calendarCaptureVersion(provider, kind, id, previous, '削除前');
        const compensatedRows = rows.filter(row => String(row.id) !== String(id));
        await _writeStore(provider, name, compensatedRows);
        return { ok: true };
      });
    }
    const nextRows = rows.filter(row => String(row.id) !== String(id));
    await _writeStore(provider, name, nextRows);
    return { ok: true };
  }

  async function _calendarDbEvents(provider, dbPath) {
    const base = _normalizeFolderPath(dbPath);
    const rows = [];
    const entries = await _listDirectoryEntries(provider, base);
    for (const entry of entries) {
      if (entry.handle.kind !== 'file' || !entry.name.endsWith('.md') || entry.name.startsWith('_')) continue;
      const filePath = _joinPath(base, entry.name);
      const parsed = await _readFrontmatterFile(provider, filePath);
      if (parsed.frontmatter.type !== 'calendar-event') continue;
      rows.push({
        ...parsed.frontmatter,
        id: entry.name.replace(/\.md$/i, ''),
        name: entry.name.replace(/\.md$/i, ''),
        path: filePath,
        body: String(parsed.body || '').trim(),
        members: Array.isArray(parsed.frontmatter.members) ? parsed.frontmatter.members : [],
      });
    }
    return rows.sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')));
  }

  async function _calendarDbCreate(provider, body) {
    const dbPath = _normalizeFolderPath(body?.db_path || '');
    if (!dbPath) throw new Error('db_path は必須です');
    await _requireUnlocked(provider, dbPath, { action: 'calendar-db-create-parent' });
    await _ensureFolderNote(provider, dbPath, 'calendar-db');
    const title = _safeFileStem(body?.title || '無題', '無題');
    const stem = await _uniqueName(provider, dbPath, title, '.md');
    const path = _joinPath(dbPath, stem + '.md');
    await _requireUnlocked(provider, path, { action: 'calendar-db-create' });
    const now = _nowIso();
    await _writeFrontmatterFile(provider, path, {
      type: 'calendar-event',
      title: body?.title || title,
      uid: body?.uid || '',
      ical_uid: body?.ical_uid || body?.uid || '',
      start: body?.start || '',
      end: body?.end || '',
      all_day: _truthy(body?.all_day),
      color: body?.color || '#569cd6',
      location: body?.location || '',
      url: body?.url || '',
      description: body?.description || '',
      recurrence: body?.recurrence || '',
      alert_minutes: body?.alert_minutes ?? -1,
      calendar_id: body?.calendar_id || 'default',
      creator: body?.creator || body?.user || '',
      members: Array.isArray(body?.members) ? body.members : [],
      linkedEntryId: body?.linkedEntryId || '',
      linkedEntryPath: body?.linkedEntryPath || '',
      linkedEntrySourceProperty: body?.linkedEntrySourceProperty || '',
      linkedAutoGenerated: _truthy(body?.linkedAutoGenerated),
      created: now,
      modified: now,
    }, '');
    return { ok: true, id: stem, name: stem, path };
  }

  async function _calendarDbUpdate(provider, eventName, body) {
    const dbPath = _normalizeFolderPath(body?.db_path || '');
    const safeName = _safeFileStem(eventName, '');
    const path = _joinPath(dbPath, safeName + '.md');
    const parsed = await _readFrontmatterFile(provider, path);
    if (parsed.frontmatter.type !== 'calendar-event') throw new Error('イベントが見つかりません');
    await _requireUnlocked(provider, path, { action: 'calendar-db-update' });
    CALENDAR_DB_FIELDS.forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(body || {}, key)) parsed.frontmatter[key] = body[key];
    });
    parsed.frontmatter.modified = _nowIso();
    let nextPath = path;
    const nextTitle = body?.title ? _safeFileStem(body.title, '') : '';
    if (nextTitle && nextTitle !== safeName) {
      nextPath = _joinPath(dbPath, nextTitle + '.md');
      if (await _pathExists(provider, nextPath)) throw new Error('同名のイベントが既に存在します');
      await _requireUnlocked(provider, nextPath, { action: 'calendar-db-rename-destination' });
    }
    await _writeFrontmatterFile(provider, path, parsed.frontmatter, parsed.body || '');
    let warnings = [];
    if (nextPath !== path) {
      await _moveEntry(provider, path, nextPath);
      warnings = await _assetMutationWarnings(provider, {
        action: 'rename', oldPath: path, newPath: nextPath, isFolder: false,
      });
    }
    const nextStem = _basename(nextPath).replace(/\.md$/i, '');
    return {
      ok: true, id: nextStem, name: nextStem, path: nextPath,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async function _calendarDbDelete(provider, eventName, dbPath) {
    const path = _joinPath(_normalizeFolderPath(dbPath), _safeFileStem(eventName, '') + '.md');
    const entry = await _resolveEntryHandle(provider, path);
    if (!entry) return { ok: true };
    await _requireUnlocked(provider, path, { action: 'calendar-db-delete' });
    await _directoryHandle(provider, PWA_TRASH_DIR, true);
    const dest = await _moveConflictName(provider, PWA_TRASH_DIR, _basename(path), true);
    await _moveEntry(provider, path, dest.path);
    const warnings = await _assetMutationWarnings(provider, {
      action: 'delete', path, trashPath: dest.path, isFolder: false,
    });
    return { ok: true, trash_path: dest.path, ...(warnings.length ? { warnings } : {}) };
  }

  function _icalDate(value, dateOnly) {
    const text = String(value || '');
    if (dateOnly || /^\d{4}-\d{2}-\d{2}$/.test(text)) return text.slice(0, 10).replace(/-/g, '');
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
    const parsed = zoned ? new Date(text) : null;
    const pad = value => String(value).padStart(2, '0');
    if (parsed && !Number.isNaN(parsed.getTime())) {
      return parsed.getUTCFullYear()
        + pad(parsed.getUTCMonth() + 1)
        + pad(parsed.getUTCDate())
        + 'T'
        + pad(parsed.getUTCHours())
        + pad(parsed.getUTCMinutes())
        + pad(parsed.getUTCSeconds())
        + 'Z';
    }
    const local = text.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:[T\s](\d{2}):?(\d{2})(?::?(\d{2}))?)?/);
    if (local) {
      const [, y, mo, d, h = '00', mi = '00', s = '00'] = local;
      return `${y}${mo}${d}T${h}${mi}${s}`;
    }
    return text.replace(/[-:]/g, '').replace(/\.\d+/, '').replace(/[+-]\d{2}:?\d{2}$/i, '');
  }

  function _icalText(value) {
    return String(value || '')
      .replace(/\\/g, '\\\\')
      .replace(/\r?\n/g, '\\n')
      .replace(/,/g, '\\,')
      .replace(/;/g, '\\;');
  }

  function _icalDayOffset(value, delta) {
    const text = String(value || ''), date = _parseCalendarDate(text);
    if (!date) return text;
    const shifted = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() + delta));
    return shifted.toISOString().slice(0, 10);
  }

  function _icalExport(events) {
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Meldex Cloud BETA//JA'];
    const records = events.flatMap(event => {
      const records = [event], rule = _recurrenceObject(event.recurrence);
      Object.entries(rule?.overrides || {}).forEach(([original, patch]) => {
        if (!patch || typeof patch !== 'object') return;
        const rows = _expandCalendarRecurrence(event, patch.start || original, patch.end || patch.start || original);
        const changed = rows.find(row => Date.parse(row.original_start) === Date.parse(original));
        if (changed) records.push({...changed, recurrence:'', _recurrence_id:original, _recurrence_all_day:event.all_day});
      });
      return records;
    });
    records.forEach((event) => {
      lines.push('BEGIN:VEVENT');
      lines.push('UID:' + _icalText(event.ical_uid || event.uid || event.id || event.name || _randomId('ev')));
      if (event._recurrence_id) {
        const dateOnly = _truthy(event._recurrence_all_day);
        lines.push((dateOnly ? 'RECURRENCE-ID;VALUE=DATE:' : 'RECURRENCE-ID:') + _icalDate(event._recurrence_id, dateOnly));
      }
      lines.push('SUMMARY:' + _icalText(event.title || event.name || '無題'));
      const dateOnly = _truthy(event.all_day) || /^\d{4}-\d{2}-\d{2}$/.test(String(event.start || ''));
      if (event.start) lines.push((dateOnly ? 'DTSTART;VALUE=DATE:' : 'DTSTART:') + _icalDate(dateOnly ? _icalDayOffset(event.start, 0) : event.start, dateOnly));
      if (event.end) lines.push((dateOnly ? 'DTEND;VALUE=DATE:' : 'DTEND:') + _icalDate(dateOnly ? _icalDayOffset(event.end, 1) : event.end, dateOnly));
      if (event.location) lines.push('LOCATION:' + _icalText(event.location));
      if (event.url) lines.push('URL:' + _icalText(event.url));
      if (event.description) lines.push('DESCRIPTION:' + _icalText(event.description));
      const rrule = _recurrenceToRrule(event.recurrence || '');
      if (rrule) lines.push('RRULE:' + rrule);
      const alertMinutes = Number(event.alert_minutes);
      if (Number.isFinite(alertMinutes) && alertMinutes >= 0) {
        lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'TRIGGER:-PT' + Math.floor(alertMinutes) + 'M', 'END:VALARM');
      }
      lines.push('END:VEVENT');
    });
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
  }

  function _icalUnescape(value) {
    return String(value || '')
      .replace(/\\n/gi, '\n')
      .replace(/\\,/g, ',')
      .replace(/\\;/g, ';')
      .replace(/\\\\/g, '\\');
  }

  function _icalDateValue(value, dateOnly) {
    const raw = String(value || '').trim();
    let match = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (match) return `${match[1]}-${match[2]}-${match[3]}`;
    if (dateOnly) return raw;
    match = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
    if (!match) return raw;
    const [, y, mo, d, h, mi, s, z] = match;
    if (z) return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s || 0))).toISOString();
    return `${y}-${mo}-${d}T${h}:${mi}:${s || '00'}`;
  }

  function _parseIcalEvents(text) {
    const lines = [];
    String(text || '').split(/\r?\n/).forEach((line) => {
      if (/^[ \t]/.test(line) && lines.length) lines[lines.length - 1] += line.slice(1);
      else lines.push(line);
    });
    const events = [];
    let current = null;
    lines.forEach((line) => {
      const idx = line.indexOf(':');
      const prop = idx >= 0 ? line.slice(0, idx) : line;
      const name = prop.split(';')[0].toUpperCase();
      const isDateOnly = /;VALUE=DATE/i.test(prop);
      const value = idx >= 0 ? line.slice(idx + 1) : '';
      if (name === 'BEGIN' && value.toUpperCase() === 'VEVENT') {
        current = {};
        return;
      }
      if (name === 'END' && value.toUpperCase() === 'VEVENT') {
        if (current) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(String(current.start || '')) && current.end) current.end = _icalDayOffset(current.end, -1);
          events.push(current);
        }
        current = null;
        return;
      }
      if (!current) return;
      if (name === 'UID') {
        current.uid = _icalUnescape(value);
        current.ical_uid = current.uid;
      }
      if (name === 'SUMMARY') current.title = _icalUnescape(value);
      if (name === 'DESCRIPTION') current.description = _icalUnescape(value);
      if (name === 'DTSTART') {
        current.start = _icalDateValue(value, isDateOnly);
        current.all_day = isDateOnly || /^\d{4}-\d{2}-\d{2}$/.test(String(current.start));
      }
      if (name === 'DTEND') current.end = _icalDateValue(value, isDateOnly);
      if (name === 'RECURRENCE-ID') current.recurrence_id = _icalDateValue(value, isDateOnly);
      if (name === 'LOCATION') current.location = _icalUnescape(value);
      if (name === 'URL') current.url = _icalUnescape(value);
      if (name === 'RRULE') current.recurrence = _rruleToRecurrenceJson(value);
      if (name === 'TRIGGER') {
        const match = String(value || '').match(/-?PT(\d+)([MH])/i);
        if (match) current.alert_minutes = Number(match[1]) * (match[2].toUpperCase() === 'H' ? 60 : 1);
      }
    });
    const valid = events.filter(event => event.start || event.title || event.uid);
    const masters = new Map(valid.filter(event => event.uid && !event.recurrence_id).map(event => [event.uid, event]));
    const merged = valid.filter(event => !event.recurrence_id);
    valid.filter(event => event.recurrence_id).forEach(event => {
      const master = masters.get(event.uid), rule = _recurrenceObject(master?.recurrence);
      if (master && rule?.type) {
        const patch = {};
        ['title','start','end','description','location','url','alert_minutes'].forEach(key => {
          if (Object.hasOwn(event, key)) patch[key] = event[key];
        });
        patch.all_day = /^\d{4}-\d{2}-\d{2}$/.test(String(event.start || ''));
        const originalAt = _parseCalendarDate(event.recurrence_id);
        const pad = number => String(number).padStart(2, '0');
        const key = originalAt ? _icalDayOffset(event.recurrence_id, 0)+'T'+pad(originalAt.getHours())+':'+pad(originalAt.getMinutes())
          : event.recurrence_id.slice(0, 16);
        rule.overrides = {...(rule.overrides || {}), [key]:patch};
        master.recurrence = JSON.stringify(rule);
      } else {
        const uid = (event.uid || '') + '#' + event.recurrence_id;
        merged.push({...event, uid, ical_uid:uid});
      }
    });
    return merged;
  }

  async function _importCalendarStoreIcs(provider, body) {
    _assertCalendarWritable();
    const events = _parseIcalEvents(body?.ics || body?.content || '');
    const rows = await _readStore(provider, 'events');
    let imported = 0;
    let updated = 0;
    const actor = _calendarActor();
    const requestedUser = String(body?.user || body?.creator || '').trim();
    if (!_calendarRoleIsAdmin() && requestedUser && requestedUser !== actor) {
      throw _calendarError('他のメンバー名義でiCal予定を取り込むことはできません', 403, 'ICAL_USER_MISMATCH');
    }
    const user = _calendarRoleIsAdmin() ? (requestedUser || actor) : actor;
    for (const event of events) {
      const uid = String(event.uid || '').trim();
      const idx = uid ? rows.findIndex(row => row.ical_uid === uid || row.uid === uid || row.id === uid) : -1;
      if (_isGeneratedCalendarEvent(uid) || (idx >= 0 && _isGeneratedCalendarEvent(rows[idx]))) {
        throw _calendarError('自動生成された予定の予約IDはiCal取込に使用できません', 409, 'ICAL_RESERVED_EVENT_ID');
      }
      const previous = idx >= 0 ? rows[idx] : null;
      if (previous && !(await _calendarCanEditEvent(provider, previous))) {
        throw _calendarError('同じUIDの予定を更新する権限がありません', 403, 'ICAL_EVENT_EDIT_FORBIDDEN');
      }
      const requestedCalendar = String(body?.calendar_id || '').trim();
      if (requestedCalendar && !(await _calendarCanUseCalendar(provider, requestedCalendar))) {
        throw _calendarError('指定されたカレンダーへ取り込む権限がありません', 403, 'ICAL_CALENDAR_FORBIDDEN');
      }
      const row = {
        id: previous ? previous.id : (uid || _randomId('events')),
        uid,
        ical_uid: event.ical_uid || uid,
        title: event.title || '無題',
        start: event.start || '',
        end: event.end || event.start || '',
        all_day: /^\d{4}-\d{2}-\d{2}$/.test(String(event.start || '')),
        description: event.description || '',
        location: event.location || '',
        url: event.url || '',
        recurrence: event.recurrence || '',
        alert_minutes: Number.isFinite(Number(event.alert_minutes)) ? Number(event.alert_minutes) : -1,
        calendar_id: requestedCalendar || previous?.calendar_id || 'default',
        user: previous?.user || user,
        creator: previous?.creator || previous?.user || user,
        modified: _nowIso(),
      };
      if (idx >= 0) {
        rows[idx] = { ...previous, ...row };
        updated += 1;
      } else {
        rows.push({ created: _nowIso(), ...row });
        imported += 1;
      }
    }
    await _writeStore(provider, 'events', rows);
    return { ok: true, imported, updated };
  }

  async function _importCalendarDbIcs(provider, body) {
    const dbPath = _normalizeFolderPath(body?.db_path || body?.path || '');
    if (!dbPath) throw new Error('db_path は必須です');
    await _ensureFolderNote(provider, dbPath, 'calendar-db');
    const events = _parseIcalEvents(body?.ics || body?.content || '');
    const existing = await _calendarDbEvents(provider, dbPath).catch(() => []);
    let imported = 0;
    let updated = 0;
    for (const event of events) {
      const uid = String(event.uid || '').trim();
      const found = uid ? existing.find(row => row.ical_uid === uid || row.uid === uid) : null;
      const payload = {
        db_path: dbPath,
        title: event.title || '無題',
        uid,
        ical_uid: event.ical_uid || uid,
        start: event.start || '',
        end: event.end || event.start || '',
        all_day: /^\d{4}-\d{2}-\d{2}$/.test(String(event.start || '')),
        color: body?.color || '#569cd6',
        location: event.location || '',
        url: event.url || '',
        description: event.description || '',
        recurrence: event.recurrence || '',
        alert_minutes: Number.isFinite(Number(event.alert_minutes)) ? Number(event.alert_minutes) : -1,
        calendar_id: body?.calendar_id || 'default',
        creator: body?.creator || body?.user || '',
        members: [],
      };
      if (found) {
        const next = await _calendarDbUpdate(provider, found.name, payload);
        Object.assign(found, payload, { name: next.name, path: next.path });
        updated += 1;
      } else {
        const created = await _calendarDbCreate(provider, payload);
        existing.push({ ...payload, name: created.name, path: created.path });
        imported += 1;
      }
    }
    return { ok: true, imported, updated };
  }

  function _sheetImportCellText(value) {
    if (value == null) return '';
    const num = Number(value);
    if (typeof value === 'number' && Number.isInteger(num)) return String(num);
    return String(value).trim();
  }

  function _sheetImportPropertyName(value) {
    return _sheetImportCellText(value).replace(/\s+/g, ' ').trim();
  }

  function _sheetImportHeaders(rawHeaders) {
    const headers = [];
    const seen = new Map();
    (rawHeaders || []).forEach((raw, index) => {
      const base = _sheetImportPropertyName(raw) || (index === 0 ? 'Name' : '列' + (index + 1));
      const count = seen.get(base) || 0;
      seen.set(base, count + 1);
      headers.push(count ? base + '_' + (count + 1) : base);
    });
    return headers;
  }

  function _sheetImportDateSpec(header, values) {
    const headerText = _sheetImportCellText(header).toLowerCase();
    const texts = (values || []).map(_sheetImportCellText).filter(Boolean);
    if (!texts.length) return null;
    const dateLike = texts.filter(text => (
      /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text)
      || /^\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text)
    ));
    const headerSuggestsDate = /date|time|start|end|due|期限|日付|日時|開始|終了|時刻/.test(headerText);
    if (!dateLike.length || (!headerSuggestsDate && dateLike.length < texts.length)) return null;
    return {
      type: 'date',
      withTime: dateLike.some(text => /\d{1,2}:\d{2}/.test(text)),
      range: texts.some(text => /(?:\s+-\s+|〜|~)/.test(text)),
    };
  }

  function _sheetImportPropertySpecs(rawHeaders, headers, rows) {
    const specs = {};
    headers.slice(1).forEach((propName, offset) => {
      const index = offset + 1;
      const spec = _sheetImportDateSpec(rawHeaders?.[index], (rows || []).map(row => row?.[index]));
      if (spec) specs[propName] = spec;
    });
    return specs;
  }

  async function _mergeSheetImportPropertyTypes(provider, dbPath, specs) {
    if (!specs || !Object.keys(specs).length) return;
    const notePath = await _folderNotePath(provider, dbPath);
    if (!notePath) return;
    await _requireUnlocked(provider, notePath, { action: 'import-csv-metadata' });
    const parsed = await _readFrontmatterFile(provider, notePath);
    const frontmatter = { ...(parsed.frontmatter || {}) };
    const propertyTypes = frontmatter.property_types && typeof frontmatter.property_types === 'object' ? { ...frontmatter.property_types } : {};
    const productionSheet = _isProductionManagementSheetMetadataPath(dbPath);
    let changed = false;
    Object.entries(specs).forEach(([propName, spec]) => {
      const current = propertyTypes[propName] && typeof propertyTypes[propName] === 'object' ? { ...propertyTypes[propName] } : null;
      if (!current) {
        propertyTypes[propName] = { ...spec };
        changed = true;
        return;
      }
      // 制作管理の既存列はCSVの推測型で上書き・拡張しない。新規カスタム列だけ追加できる。
      if (productionSheet) return;
      if (current.type !== 'date') return;
      ['withTime', 'range'].forEach(key => {
        if (spec[key] && !current[key]) {
          current[key] = true;
          changed = true;
        }
      });
      propertyTypes[propName] = current;
    });
    if (!changed) return;
    frontmatter.property_types = propertyTypes;
    await _writeFrontmatterFile(provider, notePath, frontmatter, parsed.body || '');
  }

  function _parseImportCsv(text) {
    if (window.MeldexCsv) return window.MeldexCsv.parse(text).rows;
    const normalized = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let cell = '';
    let inQuote = false;
    let sawCell = false;
    for (let i = 0; i < normalized.length; i += 1) {
      const ch = normalized[i];
      if (inQuote) {
        if (ch === '"' && normalized[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else if (ch === '"') {
          inQuote = false;
        } else {
          cell += ch;
        }
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        sawCell = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
        sawCell = true;
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && normalized[i + 1] === '\n') i += 1;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        sawCell = false;
      } else {
        cell += ch;
        sawCell = true;
      }
    }
    if (sawCell || cell || row.length) {
      row.push(cell);
      rows.push(row);
    }
    return rows;
  }

  async function _readImportCsvText(provider, path) {
    if (typeof provider.downloadAsFile === 'function') {
      const file = await provider.downloadAsFile(path);
      const bytes = await file.arrayBuffer();
      const view = new Uint8Array(bytes);
      const bom = view.length >= 3 && view[0] === 0xEF && view[1] === 0xBB && view[2] === 0xBF;
      try {
        return {
          text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
          encoding: bom ? 'utf-8-bom' : 'utf-8',
          bom,
        };
      } catch {
        return {
          text: new TextDecoder('shift_jis', { fatal: true }).decode(bytes),
          encoding: 'cp932',
          bom: false,
        };
      }
    }
    const text = await provider.readText(path);
    return { text, encoding: 'utf-8', bom: String(text || '').charCodeAt(0) === 0xFEFF };
  }

  function _csvImportSpecs(body, rows) {
    const hasHeader = body?.has_header !== false && body?.hasHeader !== false;
    const columnCount = rows.reduce((max, row) => Math.max(max, row?.length || 0), 0);
    if (!columnCount) throw new Error('CSVに列がありません');
    const baseHeaders = hasHeader ? rows[0] || [] : [];
    const headers = window.MeldexCsv
      ? window.MeldexCsv.uniqueHeaders(Array.from({ length: columnCount }, (_, index) => baseHeaders[index] || `列${index + 1}`))
      : _sheetImportHeaders(baseHeaders);
    let renamedHeaders = headers.reduce((count, name, index) => (
      name !== String(baseHeaders[index] ?? '').trim() ? count + 1 : count
    ), 0);
    const start = hasHeader ? 1 : 0;
    const supplied = Array.isArray(body?.columns) ? body.columns : [];
    const columns = headers.map((header, index) => {
      const inferred = window.MeldexCsv
        ? window.MeldexCsv.inferColumn(rows.slice(start).map(row => row?.[index] ?? ''))
        : { type: 'text', formula: '', warning: '' };
      const configured = supplied[index] && typeof supplied[index] === 'object' ? supplied[index] : {};
      const type = String(configured.type || inferred.type || 'text');
      const formula = String(configured.formula || inferred.formula || '');
      const name = String(configured.name || header).trim() || header;
      if (!['text', 'number', 'formula'].includes(type)) throw new Error(`未対応の列タイプです: ${type}`);
      if (type === 'formula' && (!window.MeldexCsv || !window.MeldexCsv.isMeldexFormula(formula))) {
        throw new Error(`列「${name}」のMeldex数式が正しくありません`);
      }
      if (type === 'number' && window.MeldexCsv) {
        const invalid = rows.slice(start).find(row => String(row?.[index] ?? '').trim() && !window.MeldexCsv.isSafeNumber(row?.[index]));
        if (invalid) throw new Error(`列「${name}」に数値でない値があります`);
      }
      return { name, type, formula, warning: String(configured.warning || inferred.warning || '') };
    });
    const uniqueNames = window.MeldexCsv
      ? window.MeldexCsv.uniqueHeaders(columns.map(column => column.name))
      : _sheetImportHeaders(columns.map(column => column.name));
    columns.forEach((column, index) => {
      if (column.name !== uniqueNames[index]) renamedHeaders += 1;
      column.name = uniqueNames[index];
    });
    const itemColumn = Number(body?.item_name_column ?? body?.itemNameColumn ?? 0);
    if (!Number.isInteger(itemColumn) || itemColumn < 0 || itemColumn >= columns.length) {
      throw new Error('項目名に使う列が範囲外です');
    }
    const records = [];
    const names = new Set();
    let completed = 0;
    let renamed = 0;
    rows.slice(start).forEach((row, offset) => {
      const rawName = String(row?.[itemColumn] ?? '').trim();
      const baseName = rawName || `行 ${offset + 1}`;
      if (!rawName) completed += 1;
      let name = baseName;
      let suffix = 2;
      while (names.has(name)) {
        name = `${baseName} ${suffix}`;
        suffix += 1;
      }
      if (name !== baseName) renamed += 1;
      names.add(name);
      const properties = {};
      columns.forEach((column, index) => {
        if (index === itemColumn || column.type === 'formula') return;
        const value = String(row?.[index] ?? '');
        if (!value) return;
        properties[column.name] = [{ value, status: '採用', note: '', created: _nowIso() }];
      });
      records.push({ name, properties });
    });
    return {
      columns,
      records,
      itemColumn,
      completed,
      renamed,
      renamedHeaders,
      warnings: columns.map(column => column.warning).filter(Boolean),
    };
  }

  async function _setCsvImportPropertyTypes(provider, dbPath, specs, append) {
    const notePath = await _folderNotePath(provider, dbPath);
    if (!notePath) throw new Error('シート定義を作成できませんでした');
    const parsed = await _readFrontmatterFile(provider, notePath);
    const frontmatter = { ...(parsed.frontmatter || {}) };
    const current = frontmatter.property_types && typeof frontmatter.property_types === 'object'
      ? { ...frontmatter.property_types }
      : {};
    const incoming = {};
    specs.columns.forEach((column, index) => {
      if (index === specs.itemColumn) return;
      incoming[column.name] = column.type === 'formula'
        ? { type: 'formula', formula: column.formula }
        : { type: column.type };
    });
    if (append) {
      const conflicts = Object.entries(incoming).filter(([name, spec]) => {
        const existing = current[name];
        return existing && (String(existing.type || 'text') !== spec.type
          || (spec.type === 'formula' && String(existing.formula || '') !== spec.formula));
      });
      if (conflicts.length) throw new Error(`列タイプが一致しません: ${conflicts.map(([name]) => name).join('、')}`);
    }
    frontmatter.property_types = { ...current, ...incoming };
    await _writeFrontmatterFile(provider, notePath, frontmatter, parsed.body || '');
  }

  async function _importCsvToDb(provider, body) {
    const csvPath = _normalizeFolderPath(body?.csv_path || body?.csvPath || '');
    let content = body?.content;
    let encoding = String(body?.encoding || '');
    let bom = body?.bom;
    if (content == null) {
      if (!csvPath) throw new Error('csv_path または content が必要です');
      const csvEntry = await _resolveEntryHandle(provider, csvPath);
      if (!csvEntry || csvEntry.kind !== 'file') throw new Error('CSV not found');
      const expectedEtag = String(body?.if_match_etag || body?.ifMatchEtag || '').trim();
      if (expectedEtag) {
        const currentEtag = await _fileEtag(provider, csvPath, csvEntry);
        if (!currentEtag || currentEtag !== expectedEtag) _throwEtagConflict(csvPath, expectedEtag, currentEtag);
      }
      const read = await _readImportCsvText(provider, csvPath);
      content = read.text;
      encoding = encoding || read.encoding;
      if (bom == null) bom = read.bom;
    }
    if (typeof content !== 'string') throw new Error('content must be text');
    const parsed = window.MeldexCsv
      ? window.MeldexCsv.parse(content, { delimiter: body?.delimiter || '', encoding, bom })
      : { rows: _parseImportCsv(content), dialect: { delimiter: ',', newline: '\n', encoding } };
    if (!parsed.rows.length) throw new Error('CSVに行がありません');
    const specs = _csvImportSpecs(body || {}, parsed.rows);
    const explicit = ['mode', 'has_header', 'hasHeader', 'item_name_column', 'itemNameColumn', 'columns', 'sheet_name']
      .some(key => Object.prototype.hasOwnProperty.call(body || {}, key));
    const mode = String(body?.mode || (explicit ? 'create' : 'append')).toLowerCase();
    if (!['create', 'append'].includes(mode)) throw new Error('mode は create または append を指定してください');
    let dbPath = _normalizeFolderPath(body?.db_path || body?.dbPath || '');
    if (!dbPath) {
      const parent = _normalizeFolderPath(body?.destination_parent || '');
      const stem = String(body?.filename || 'CSV').replace(/\.[^.]+$/, '') || 'CSV';
      dbPath = _joinPath(parent, _safeFileStem(stem, 'CSV'));
    }
    if (!dbPath) throw new Error('保存先が必要です');
    let targetPath = dbPath;
    const targetExists = await _pathExists(provider, targetPath);
    const legacyCreate = !explicit && mode === 'append' && !targetExists;
    if (mode === 'append' && !targetExists && !legacyCreate) throw new Error('追加先シートが見つかりません');
    if (mode === 'create' && targetExists) {
      const unique = await _uniqueName(provider, _dirname(targetPath), _basename(targetPath), '');
      targetPath = _joinPath(_dirname(targetPath), unique);
    }
    await _requireUnlocked(provider, targetPath, { action: 'import-csv' });

    const importedPropertyNames = specs.columns
      .filter((_column, index) => index !== specs.itemColumn)
      .map(column => column.name);
    _rejectProductionReservedLegacyProperties(targetPath, importedPropertyNames);
    // インポート・機能生成ファイル保護計画 Phase 3 / 承認済みバックログ完了計画 Track A-1:
    // 取得列（Xブックマーク・Web Clipper・エクスポート等の source 付き列）へのCSV上書きは
    // Cloud側でも拒否する（Desktop の meldex_api_file_content.py と同じ契約）。
    // 取込先が未作成なら取得列そのものが存在しないため素通りする。
    await _rejectImportLockedPropertyEdit(provider, targetPath, importedPropertyNames);
    const legacyDateSpecs = explicit
      ? null
      : _sheetImportPropertySpecs(parsed.rows[0] || [], _sheetImportHeaders(parsed.rows[0] || []), parsed.rows.slice(1));

    const importInto = async (path, category) => {
      await _ensureFolderNote(provider, path, 'settings-db');
      if (legacyDateSpecs) await _mergeSheetImportPropertyTypes(provider, path, legacyDateSpecs);
      else await _setCsvImportPropertyTypes(provider, path, specs, mode === 'append');
      for (const record of specs.records) {
        await _createEntity(provider, {
          parent_path: path,
          category,
          name: record.name,
          properties: record.properties,
          source: 'csv-import',
          user: body?.user || 'anonymous',
        });
      }
    };

    // 取込先が存在しない場合（append指定の暗黙作成 legacyCreate を含む）は、既存フォルダの
    // コピー・バックアップを前提とする追記経路を使えないため、新規作成経路で取り込む。
    if (mode === 'create' || !targetExists) {
      const tempPath = _joinPath(_dirname(targetPath), `.${_basename(targetPath)}.meldex-import-${_randomId('')}`);
      try {
        await importInto(tempPath, _basename(targetPath));
        await provider.movePath(tempPath, targetPath);
      } catch (error) {
        await provider.deletePath(tempPath).catch(() => {});
        throw error;
      }
    } else {
      const tempPath = _joinPath(_dirname(targetPath), `.${_basename(targetPath)}.meldex-import-${_randomId('')}`);
      const backupPath = _joinPath(_dirname(targetPath), `.${_basename(targetPath)}.meldex-backup-${_randomId('')}`);
      let originalMoved = false;
      try {
        await provider.copyPath(targetPath, tempPath);
        await importInto(tempPath, _basename(targetPath));
        await provider.movePath(targetPath, backupPath);
        originalMoved = true;
        try {
          await provider.movePath(tempPath, targetPath);
        } catch (error) {
          await provider.movePath(backupPath, targetPath);
          originalMoved = false;
          throw error;
        }
        await provider.deletePath(backupPath).catch(() => {});
        originalMoved = false;
      } catch (error) {
        await provider.deletePath(tempPath).catch(() => {});
        if (originalMoved) {
          await provider.deletePath(targetPath).catch(() => {});
          await provider.movePath(backupPath, targetPath).catch(() => {});
        }
        throw error;
      }
    }
    return {
      ok: true,
      path: targetPath,
      count: specs.records.length,
      imported_count: specs.records.length,
      completed_name_count: specs.completed,
      renamed_count: specs.renamed + specs.renamedHeaders,
      warnings: specs.warnings,
      columns: specs.columns,
      encoding: parsed.dialect?.encoding || encoding || 'utf-8',
      delimiter: parsed.dialect?.delimiter || ',',
      newline: parsed.dialect?.newline || '\n',
    };
  }

  function _yamlFlowSplit(text) {
    const parts = [];
    let buf = '';
    let quote = '';
    let depth = 0;
    String(text || '').split('').forEach((ch) => {
      if (quote) {
        buf += ch;
        if (ch === quote && !buf.endsWith('\\' + ch)) quote = '';
        return;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
        return;
      }
      if (ch === '{' || ch === '[') depth += 1;
      if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        parts.push(buf.trim());
        buf = '';
      } else {
        buf += ch;
      }
    });
    if (buf.trim()) parts.push(buf.trim());
    return parts;
  }

  function _yamlPairIndex(text) {
    let quote = '';
    let depth = 0;
    for (let i = 0; i < String(text || '').length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === quote && text[i - 1] !== '\\') quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
      else if (ch === ':' && depth === 0) return i;
    }
    return -1;
  }

  function _yamlLiteScalar(raw, anchors) {
    const value = String(raw == null ? '' : raw).trim();
    if (!value) return '';
    if (/^\*[A-Za-z0-9_-]+$/.test(value)) {
      const name = value.slice(1);
      if (!anchors?.has(name)) throw new Error('未解決のYAML参照があるため保存できません');
      return JSON.parse(JSON.stringify(anchors.get(name)));
    }
    if (/^[&*!]/.test(value)) throw new Error('未対応のYAML参照があるため保存できません');
    if (value === '{}') return {};
    if (value === '[]') return [];
    if (value.startsWith('{') && value.endsWith('}')) {
      const obj = {};
      _yamlFlowSplit(value.slice(1, -1)).forEach((part) => {
        const idx = _yamlPairIndex(part);
        if (idx <= 0) return;
        const key = part.slice(0, idx).trim().replace(/^['"]|['"]$/g, '');
        obj[key] = _yamlLiteScalar(part.slice(idx + 1), anchors);
      });
      return obj;
    }
    if (value.startsWith('[') && value.endsWith(']')) return _yamlFlowSplit(value.slice(1, -1)).map(part => _yamlLiteScalar(part, anchors));
    return _parseFrontmatterValue(value);
  }

  function _yamlLiteIsOpenQuotedScalar(text) {
    const value = String(text || '').trim();
    const quote = value[0];
    return (quote === "'" || quote === '"') && !(value.length > 1 && value.endsWith(quote));
  }

  function _yamlLiteMergeQuotedLines(rawLines) {
    const merged = [];
    let pending = null;
    let quote = '';
    rawLines.forEach((raw) => {
      const line = String(raw || '');
      if (pending) {
        pending += '\n' + line.trim();
        if (pending.trim().endsWith(quote)) {
          merged.push(pending);
          pending = null;
          quote = '';
        }
        return;
      }
      const idx = _yamlPairIndex(line.trim());
      const value = idx >= 0 ? line.trim().slice(idx + 1).trim() : '';
      if (_yamlLiteIsOpenQuotedScalar(value)) {
        pending = line;
        quote = value[0];
        return;
      }
      merged.push(line);
    });
    if (pending) merged.push(pending);
    return merged;
  }

  // デスクトップ版（PyYAML）と同じ値として読む共通読込へ委ねる。旧読込は、折り返された
  // 引用符つきの値の継ぎ目を改行に変え（実データ151件で値が変わる）、リスト項目内の
  // リストを読めなかった。共通読込が無い画面（単独のクイックメモ等）だけ旧読込を使う。
  function _yamlLiteObject(text) {
    const shared = window.MeldexCloudFrontmatterLite;
    if (shared && typeof shared.yamlLite === 'function' && typeof shared.assertWritable === 'function') {
      return shared.yamlLite(text);
    }
    return _yamlLiteObjectLegacy(text);
  }

  function _yamlLiteObjectLegacy(text) {
    const anchors = new Map();
    const lines = _yamlLiteMergeQuotedLines(String(text || '').replace(/\t/g, '  ').split(/\r?\n/))
      .map((raw) => ({ raw, indent: (String(raw || '').match(/^ */) || [''])[0].length, text: String(raw || '').trim() }))
      .filter(line => line.text && !line.text.startsWith('#'));

    function readBlockScalar(index, baseIndent, folded) {
      const chunks = [];
      while (index < lines.length && lines[index].indent > baseIndent) {
        chunks.push(String(lines[index].raw || '').slice(Math.min(lines[index].raw.length, baseIndent + 2)));
        index += 1;
      }
      const value = folded ? chunks.join(' ').replace(/\s+/g, ' ').trim() : chunks.join('\n').replace(/\n+$/g, '');
      return { value, index };
    }

    function parseBlock(index) {
      if (index >= lines.length) return { value: '', index };
      return lines[index].text.startsWith('- ') ? parseArray(index, lines[index].indent) : parseObject(index, lines[index].indent);
    }

    function parseObject(index, baseIndent) {
      const obj = {};
      while (index < lines.length) {
        const line = lines[index];
        if (line.indent < baseIndent || line.text.startsWith('- ')) break;
        if (line.indent > baseIndent) {
          index += 1;
          continue;
        }
        const idx = _yamlPairIndex(line.text);
        if (idx <= 0) {
          index += 1;
          continue;
        }
        const key = line.text.slice(0, idx).trim();
        let rawValue = line.text.slice(idx + 1).trim();
        const anchor = rawValue.match(/^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/);
        if (anchor) rawValue = anchor[2] || '';
        if (/^[>|][+-]?$/.test(rawValue)) {
          const scalar = readBlockScalar(index + 1, line.indent, rawValue[0] === '>');
          obj[key] = scalar.value;
          index = scalar.index;
          continue;
        }
        if (rawValue) {
          obj[key] = _yamlLiteScalar(rawValue, anchors);
          if (anchor) anchors.set(anchor[1], obj[key]);
          index += 1;
          continue;
        }
        const next = lines[index + 1];
        const hasChild = next && (next.indent > line.indent || (next.indent === line.indent && next.text.startsWith('- ')));
        if (hasChild) {
          const child = parseBlock(index + 1);
          obj[key] = child.value;
          if (anchor) anchors.set(anchor[1], obj[key]);
          index = child.index;
        } else {
          obj[key] = '';
          index += 1;
        }
      }
      return { value: obj, index };
    }

    function parseArray(index, baseIndent) {
      const arr = [];
      while (index < lines.length) {
        const line = lines[index];
        if (line.indent < baseIndent || line.indent !== baseIndent || !line.text.startsWith('- ')) break;
        const rawValue = line.text.slice(2).trim();
        if (!rawValue) {
          const child = lines[index + 1] && lines[index + 1].indent > baseIndent ? parseBlock(index + 1) : { value: '', index: index + 1 };
          arr.push(child.value);
          index = child.index;
          continue;
        }
        const idx = _yamlPairIndex(rawValue);
        let item = idx > 0 ? { [rawValue.slice(0, idx).trim()]: _yamlLiteScalar(rawValue.slice(idx + 1), anchors) } : _yamlLiteScalar(rawValue, anchors);
        index += 1;
        while (index < lines.length && lines[index].indent > baseIndent) {
          const childLine = lines[index];
          const childIdx = _yamlPairIndex(childLine.text);
          if (childIdx <= 0 || !item || typeof item !== 'object' || Array.isArray(item)) break;
          const key = childLine.text.slice(0, childIdx).trim();
          const rawChild = childLine.text.slice(childIdx + 1).trim();
          if (/^[>|][+-]?$/.test(rawChild)) {
            const scalar = readBlockScalar(index + 1, childLine.indent, rawChild[0] === '>');
            item[key] = scalar.value;
            index = scalar.index;
            continue;
          }
          if (rawChild) {
            item[key] = _yamlLiteScalar(rawChild, anchors);
            index += 1;
            continue;
          }
          const next = lines[index + 1];
          const hasChild = next && (next.indent > childLine.indent || (next.indent === childLine.indent && next.text.startsWith('- ')));
          if (hasChild) {
            const parsed = parseBlock(index + 1);
            item[key] = parsed.value;
            index = parsed.index;
          } else {
            item[key] = '';
            index += 1;
          }
        }
        arr.push(item);
      }
      return { value: arr, index };
    }

    const parsed = parseBlock(0);
    if (parsed.index !== lines.length) throw new Error('シートmetadataの構造が不正なため保存できません');
    return parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : {};
  }

  function _isWorkspaceScanExcluded(path) {
    const normalized = _normalizeFolderPath(path);
    const parsedSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(normalized);
    const relative = _normalizeFolderPath(parsedSource?.relativePath ?? normalized);
    const parts = relative.split('/').filter(Boolean);
    if (parts.some(part => part.startsWith('.'))) return true;
    return WORKSPACE_SCAN_EXCLUDES.some(prefix => relative === prefix.replace(/\/$/, '') || relative.startsWith(prefix));
  }

  function _safeVersionName(value) {
    const name = decodeURIComponent(String(value || '')).trim();
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('version が不正です');
    return name;
  }

  function _isSheetCloudStoreFileName(name) {
    const value = String(name || '');
    return value === SHEET_CLOUD_STORE_FILE || value === SHEET_CLOUD_MANIFEST_FILE || _isSheetCloudShardFileName(value);
  }

  function _dbSnapshotStoreError(message) {
    return Object.assign(new Error(message), { status: 409, code: 'sheet_store_snapshot_invalid' });
  }

  function _sheetStoreFromSnapshotFiles(fileTexts, dbPath) {
    const parse = (fileName, label) => {
      try { return JSON.parse(String(fileTexts.get(fileName))); }
      catch { throw _dbSnapshotStoreError(`シート履歴の保管ファイル（${label}）を読み取れませんでした`); }
    };
    const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
    if (fileTexts.has(SHEET_CLOUD_MANIFEST_FILE)) {
      const manifest = parse(SHEET_CLOUD_MANIFEST_FILE, 'マニフェスト');
      const valid = isObject(manifest) && manifest.kind === SHEET_CLOUD_MANIFEST_KIND
        && Array.isArray(manifest.shards)
        && manifest.shards.every(name => typeof name === 'string' && _isSheetCloudShardFileName(name))
        && isObject(manifest.row_shard);
      if (!valid) throw _dbSnapshotStoreError('シート履歴の保管ファイル（マニフェスト）の形式が不正です');
      const rows = {};
      const seen = new Set();
      for (const shardFileName of manifest.shards) {
        if (seen.has(shardFileName)) continue;
        seen.add(shardFileName);
        if (!fileTexts.has(shardFileName)) throw _dbSnapshotStoreError(`シート履歴にシャード ${shardFileName} が含まれていません`);
        const shard = parse(shardFileName, `シャード ${shardFileName}`);
        if (!isObject(shard) || shard.kind !== SHEET_CLOUD_SHARD_KIND || !isObject(shard.rows)) {
          throw _dbSnapshotStoreError(`シート履歴の保管ファイル（シャード ${shardFileName}）の形式が不正です`);
        }
        Object.entries(shard.rows).forEach(([key, row]) => { if (isObject(row)) rows[key] = row; });
      }
      return _normalizeSheetStore({ kind: SHEET_CLOUD_STORE_KIND, schema_version: manifest.schema_version,
        db_path: manifest.db_path, created: manifest.created, modified: manifest.modified, rows }, dbPath);
    }
    if (fileTexts.has(SHEET_CLOUD_STORE_FILE)) {
      const raw = parse(SHEET_CLOUD_STORE_FILE, '保管ファイル');
      if (!isObject(raw)) throw _dbSnapshotStoreError('シート履歴の保管ファイルの形式が不正です');
      return _normalizeSheetStore(raw, dbPath);
    }
    return null;
  }

  function _overlaySheetStoreRows(markdownFiles, store) {
    const files = new Map(markdownFiles);
    Object.values(store?.rows || {}).forEach((row) => {
      const fileName = _sheetStoreFileName(row.file_name || row.path || row.name);
      if (row.deleted) files.delete(fileName);
      else files.set(fileName, _frontmatterText(row.frontmatter || {}, row.body || ''));
    });
    return files;
  }

  function _dbSnapshotFileList(files) {
    return [...files.keys()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
      .map(name => ({ path: name, text: String(files.get(name)) }));
  }

  async function _readCurrentDbSnapshot(provider, path) {
    const base = _normalizeFolderPath(path);
    const entry = await _resolveEntryHandle(provider, base);
    if (!entry || entry.kind !== 'directory') throw Object.assign(new Error(`シートが見つかりません: ${base}`), { status: 404 });
    const dbType = await _databaseKind(provider, base);
    if (!dbType) throw Object.assign(new Error('新形式DBではありません'), { status: 400 });
    const markdownFiles = new Map();
    for (const item of await _listDirectoryEntries(provider, base)) {
      if (item.handle.kind !== 'file' || item.name.startsWith('.') || (!/\.md$/i.test(item.name) && !_isFolderSchemaFileName(item.name))) continue;
      markdownFiles.set(item.name, await provider.readText(_joinPath(base, item.name)));
    }
    const store = await _readSheetStoreMaybe(provider, base);
    return { format: 'new-format-v1', db_type: dbType,
      files: _dbSnapshotFileList(_overlaySheetStoreRows(markdownFiles, store)), timestamp: _nowIso(),
      annotation_snapshot: await window.MeldexFileVersionProviderOps.captureAnnotations(provider, base) };
  }

  async function _readDbVersionSnapshot(provider, path, version) {
    const normalized = _normalizeFolderPath(path);
    const safeVersion = _safeVersionName(version);
    const storage = window.MeldexSystemStorage;
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!storage?.SystemStorageKind?.VERSIONS || typeof resolver?.resolveTypedAdapterForProvider !== 'function') {
      throw new Error('シート履歴の管理領域を利用できません');
    }
    // 版の持ち主はフォルダの版と同じ決め方で引く（識別番号で照合。場所だけで引くと、シートを移動した先で読めず、
    // 元の場所に出来た別のシートから前のシートの版が読めてしまう）。
    const found = await window.MeldexFolderVersionProviderOps.find(provider, normalized, safeVersion);
    let meta = found.record?.payload;
    const ownerUnverified = !!found.ownerUnverified;
    let legacyVersionDir = '';
    if (!meta) {
      legacyVersionDir = _joinPath(
        LEGACY_VERSION_FOLDER_DIR,
        _fnvFileId(normalized || '.'),
        safeVersion,
      );
      meta = await _readJsonSafe(provider, _joinPath(legacyVersionDir, '_meta.json'), null);
    }
    if (!meta || typeof meta !== 'object') throw new Error('シート履歴が見つかりません');
    const markdownFiles = new Map();
    const storeFiles = new Map();
    for (const file of (Array.isArray(meta.files) ? meta.files : [])) {
      if (file?.entry_type === 'directory') continue;
      const rel = _normalizeFolderPath(file?.rel_path || '');
      if (!rel || rel.includes('/') || rel.startsWith('.')) continue;
      const isMarkdown = /\.md$/i.test(rel) || _isFolderSchemaFileName(rel);
      const isStore = _isSheetCloudStoreFileName(rel);
      if (!isMarkdown && !isStore) continue;
      let text;
      if (file.content_base64) {
        const binary = atob(file.content_base64);
        const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
        text = new TextDecoder().decode(bytes);
      } else if (legacyVersionDir) {
        text = await provider.readText(_joinPath(legacyVersionDir, 'files', rel));
      } else {
        throw new Error(`シート履歴内のファイルが見つかりません: ${rel}`);
      }
      (isMarkdown ? markdownFiles : storeFiles).set(rel, text);
    }
    const files = _dbSnapshotFileList(_overlaySheetStoreRows(
      markdownFiles,
      _sheetStoreFromSnapshotFiles(storeFiles, normalized),
    ));
    const note = files.find(file => _isFolderSchemaFileName(file.path))
      || files.find(file => /(?:^|-)db$/i.test(String(_parseFrontmatter(file.text, file.path).frontmatter?.type || '')));
    const dbType = note ? String(_parseFrontmatter(note.text, note.path).frontmatter?.type || '') : '';
    const currentAnnotations = meta.annotation_snapshot == null ? null : await window.MeldexFileVersionProviderOps.captureAnnotations(provider, normalized);
    return { format: 'new-format-v1', db_type: dbType, files, timestamp: meta.created_at || meta.created || '',
      annotation_snapshot: meta.annotation_snapshot, current_annotation_snapshot: currentAnnotations,
      restore_revision: meta.annotation_snapshot ? await window.MeldexFolderVersionProviderOps.restoreRevision(provider, normalized, meta.files || []) : '',
      // 持ち主を確かめられない版は、復元の確認に添える「今の内容との違い」も返す（その版を開いた時だけ読む）
      ...(ownerUnverified ? { owner_unverified: true,
        restore_preview: (await window.MeldexFolderVersionProviderOps.readForRestore(provider, normalized, safeVersion)).restore_preview || [] } : {}),
      annotation_revision: currentAnnotations ? 'fnv64:'+_fnvFileId(JSON.stringify(currentAnnotations)) : '' };
  }

  function _recurrenceObject(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    try { return JSON.parse(String(value)); } catch { return null; }
  }

  function _recurrenceToRrule(value) {
    const rec = _recurrenceObject(value);
    if (!rec || !rec.type) return '';
    const parts = ['FREQ=' + String(rec.type).toUpperCase()];
    const interval = Number(rec.interval || 1);
    if (interval > 1) parts.push('INTERVAL=' + Math.floor(interval));
    if (rec.endDate) parts.push('UNTIL=' + _icalDate(rec.endDate, /^\d{4}-\d{2}-\d{2}$/.test(String(rec.endDate))));
    if (rec.count) parts.push('COUNT=' + Math.max(1, Math.floor(Number(rec.count) || 1)));
    if (Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length) {
      const dayMap = { 0: 'SU', 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA' };
      const days = rec.daysOfWeek.map(day => dayMap[Number(day)]).filter(Boolean).join(',');
      if (days) parts.push('BYDAY=' + days);
    }
    return parts.join(';');
  }

  function _rruleToRecurrenceJson(rrule) {
    const parts = {};
    String(rrule || '').split(';').forEach((part) => {
      const idx = part.indexOf('=');
      if (idx > 0) parts[part.slice(0, idx).toUpperCase()] = part.slice(idx + 1);
    });
    const type = String(parts.FREQ || '').toLowerCase();
    if (!type) return '';
    const rec = { type, interval: Math.max(1, Number(parts.INTERVAL || 1) || 1) };
    if (parts.UNTIL) rec.endDate = _icalDateValue(parts.UNTIL);
    if (parts.COUNT) rec.count = Math.max(1, Number(parts.COUNT) || 1);
    if (parts.BYDAY) {
      const dayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
      rec.daysOfWeek = parts.BYDAY.split(',').map(day => dayMap[day.trim().slice(-2).toUpperCase()]).filter(day => day != null);
    }
    return JSON.stringify(rec);
  }

  function _parseCalendarDate(value) {
    const text = String(value || '');
    if (!text) return null;
    const parsed = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? text + 'T00:00:00' : text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  function _parseCalendarRangeEndDate(value) {
    const text = String(value || '');
    const parsed = _parseCalendarDate(text);
    if (parsed && /^\d{4}-\d{2}-\d{2}$/.test(text)) parsed.setHours(23, 59, 59, 999);
    return parsed;
  }

  function _addCalendarMonths(date, interval) {
    const next = new Date(date.getTime());
    const day = next.getDate();
    next.setDate(1);
    next.setMonth(next.getMonth() + interval);
    const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(day, lastDay));
    return next;
  }

  function _addCalendarYears(date, interval) {
    const next = new Date(date.getTime());
    const month = next.getMonth();
    const day = next.getDate();
    next.setDate(1);
    next.setFullYear(next.getFullYear() + interval);
    next.setMonth(month);
    const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(day, lastDay));
    return next;
  }

  function _expandCalendarRecurrence(event, startDate, endDate) {
    const rec = _recurrenceObject(event.recurrence);
    const baseStart = _parseCalendarDate(event.start);
    if (!rec || !rec.type || !baseStart) return [event];
    const rangeStart = _parseCalendarDate(startDate) || baseStart;
    const rangeEnd = _parseCalendarRangeEndDate(endDate) || new Date(rangeStart.getTime() + 90 * 86400000);
    const baseEnd = _parseCalendarDate(event.end) || new Date(baseStart.getTime() + 3600000);
    const duration = Math.max(0, baseEnd.getTime() - baseStart.getTime());
    const interval = Math.max(1, Number(rec.interval || 1) || 1);
    const countLimit = Math.max(0, Number(rec.count || 0) || 0);
    const recurrenceEnd = rec.endDate ? (_parseCalendarRangeEndDate(rec.endDate) || rangeEnd) : new Date(rangeStart.getTime() + 365 * 86400000);
    const results = [];
    const occurrenceKey = date => {
      const pad = n => String(n).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    };
    const overrides = new Map();
    const allowed = new Set(['title', 'start', 'end', 'all_day', 'color', 'color_override', 'description', 'location', 'url', 'alert_minutes']);
    if (rec.overrides && typeof rec.overrides === 'object' && !Array.isArray(rec.overrides)) {
      for (const [original, patch] of Object.entries(rec.overrides)) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
        const originalAt = _parseCalendarDate(original);
        if (!originalAt) continue;
        const changedStart = patch.start ? _parseCalendarDate(patch.start) : originalAt;
        const changedEnd = patch.end ? (event.all_day ? _parseCalendarRangeEndDate(patch.end) : _parseCalendarDate(patch.end)) : (changedStart && new Date(changedStart.getTime() + duration));
        if (!changedStart || !changedEnd || changedEnd <= changedStart) continue;
        const changed = { ...event };
        Object.entries(patch).forEach(([key, value]) => { if (allowed.has(key)) changed[key] = value; });
        overrides.set(occurrenceKey(originalAt), { ...changed, start: changedStart.toISOString(), end: changedEnd.toISOString(),
          original_start: originalAt.toISOString(), _recurrence_instance: true });
      }
    }
    let current = new Date(baseStart.getTime());
    let generated = 0;
    for (let guard = 0; guard < 2000 && current <= rangeEnd && current <= recurrenceEnd; guard += 1) {
      const weeklyDays = Array.isArray(rec.daysOfWeek) ? rec.daysOfWeek.map(Number) : [];
      const jsDay = current.getDay();
      const weekNo = Math.floor((current.getTime() - baseStart.getTime()) / (7 * 86400000));
      const weeklyOk = rec.type !== 'weekly' || ((weekNo % interval) === 0 && (!weeklyDays.length || weeklyDays.includes(jsDay)));
      if (weeklyOk) {
        generated += 1;
        if (!countLimit || generated <= countLimit) {
          if (!overrides.has(occurrenceKey(current)) && current <= rangeEnd && new Date(current.getTime() + duration) >= rangeStart) {
            const occurrence = { ...event, start: current.toISOString(), end: new Date(current.getTime() + duration).toISOString(),
              original_start: current.toISOString(), _recurrence_instance: true };
            results.push(occurrence);
          }
        }
        if (countLimit && generated >= countLimit) break;
      }
      if (rec.type === 'minutely') current = new Date(current.getTime() + interval * 60000);
      else if (rec.type === 'hourly') current = new Date(current.getTime() + interval * 3600000);
      else if (rec.type === 'daily') current = new Date(current.getTime() + interval * 86400000);
      else if (rec.type === 'weekly') current = new Date(current.getTime() + 86400000);
      else if (rec.type === 'monthly') current = _addCalendarMonths(current, interval);
      else if (rec.type === 'yearly') current = _addCalendarYears(current, interval);
      else break;
    }
    for (const changed of overrides.values()) {
      if (_parseCalendarDate(changed.start) <= rangeEnd && _parseCalendarDate(changed.end) >= rangeStart) results.push(changed);
    }
    if (overrides.size) results.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    return results;
  }

  async function _calendarAlerts(provider, url) {
    const minutes = Math.max(0, Number(url.searchParams.get('minutes_ahead') || 30) || 30);
    const lookback = Math.max(0, Number(url.searchParams.get('lookback_minutes') || 0) || 0);
    const user = String(url.searchParams.get('user') || '');
    const now = new Date();
    const windowStart = new Date(now.getTime() - lookback * 60000);
    const windowEnd = new Date(now.getTime() + minutes * 60000);
    const rows = (await _calendarList(provider, 'events', url)).filter(event => Number(event.alert_minutes) >= 0);
    const alerts = [];
    rows.forEach((event) => {
      if (user && event.user && event.user !== user && event.creator !== user) return;
      const offset = Math.max(0, Number(event.alert_minutes || 0) || 0);
      const eventWindowEnd = new Date(windowEnd.getTime() + offset * 60000);
      const candidates = event.recurrence ? _expandCalendarRecurrence(event, windowStart.toISOString(), eventWindowEnd.toISOString()) : [event];
      candidates.forEach((candidate) => {
        const start = _parseCalendarDate(candidate.start);
        if (!start) return;
        const alertTime = new Date(start.getTime() - offset * 60000);
        if (alertTime >= windowStart && alertTime <= windowEnd) alerts.push({ ...candidate, _alert_time: alertTime.toISOString() });
      });
    });
    return alerts;
  }

  const RELOCATE_TEXT_EXTS = new Set(['.md', '.json', '.mel-board', '.mel-sheet', '.scriptnote.json', '.board.md', '.html', '.css', '.js', '.txt', '.csv']);

  function _relocateText(text, oldPath, newPath) {
    const oldNorm = _normalizeFolderPath(oldPath);
    const newNorm = _normalizeFolderPath(newPath);
    if (!oldNorm || oldNorm === newNorm) return text;
    const encodedOld = encodeURI(oldNorm);
    const encodedNew = encodeURI(newNorm);
    return String(text || '').split(oldNorm).join(newNorm).split(encodedOld).join(encodedNew);
  }

  async function _relocateWorkspaceReferences(provider, oldPath, newPath) {
    // The shared reference index rewrites only the files that refer to the
    // moved path. There is no folder-by-folder fallback (M-031).
    if (typeof _relocateReferences !== 'function') throw new Error('参照の書き換え機能を読み込めませんでした');
    return _relocateReferences(provider, oldPath, newPath, false);
  }


  const SEARCH_TEXT_EXTS = new Set(['.md', '.json', '.mel-scenario', '.scriptnote.json', '.board.md', '.txt', '.csv']);

  function _isPackagedNotePath(path) {
    return /\.mnot$/i.test(String(path || '')) && !!window.MeldexDocumentPackage?.formatForPath?.(path);
  }

  function _searchReplaceByteFormat(bytes, path) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    const startsWith = signature => signature.every((value, index) => view[index] === value);
    if (startsWith([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00])) return 'sqlite';
    if (startsWith([0x50, 0x4b, 0x03, 0x04]) || startsWith([0x50, 0x4b, 0x05, 0x06]) || startsWith([0x50, 0x4b, 0x07, 0x08])) return 'portable-zip';
    const lower = String(path || '').toLowerCase();
    if (lower.endsWith('.mel-form') || lower.endsWith('.mel-board') || lower.endsWith('.mel-sheet') || lower.endsWith('.mel-timer')) return 'unsupported-structured';
    return 'text';
  }

  async function _readVerifiedSearchReplaceText(provider, path, readBytes) {
    let bytes;
    let revision = '';
    if (typeof readBytes === 'function') {
      // A file just seen in the recursive listing (M-031): no parent check.
      const read = await readBytes();
      bytes = read?.bytes;
      revision = String(read?.revision || read?.rev || '').trim();
    } else if (typeof provider?.readBytesFresh === 'function') {
      const read = await provider.readBytesFresh(path);
      bytes = read?.bytes;
      revision = String(read?.revision || read?.rev || '').trim();
    } else if (typeof provider?.downloadAsFile === 'function') {
      bytes = new Uint8Array(await (await provider.downloadAsFile(path)).arrayBuffer());
    } else {
      throw new Error('安全な形式判定に必要なbyte読込へ対応していません');
    }
    if (_isPackagedNotePath(path)) {
      // 標準の形式のノート（.mnot）は中の本文を検索・置換する。添付は書き戻しの時にそのまま返す。
      const document = await window.MeldexDocumentPackage.decode(path, bytes, { hydrateImages: false });
      return {
        text: String(document.content ?? '').replace(/^\uFEFF/, ''), revision,
        bytes: bytes.slice(), attachments: document.attachments,
      };
    }
    const format = _searchReplaceByteFormat(bytes, path);
    if (format !== 'text') throw new Error(`${format}形式は通常の検索置換に対応していません`);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('未対応のbinary形式は通常の検索置換に対応していません');
    }
    if (text.includes('\u0000')) throw new Error('未対応のbinary形式は通常の検索置換に対応していません');
    const originalBytes = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes || []);
    return { text: text.replace(/^\uFEFF/, ''), revision, bytes: originalBytes };
  }

  function _scenarioSearchReplaceDocument(text, path) {
    let document;
    try { document = JSON.parse(String(text || '')); } catch { throw new Error(`不正なシナリオ形式です: ${_basename(path)}`); }
    if (!document || typeof document !== 'object' || Array.isArray(document) || !Array.isArray(document.rows)
      || document.rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || typeof (row.text ?? '') !== 'string')) {
      throw new Error(`不正なシナリオ形式です: ${_basename(path)}`);
    }
    return document;
  }

  function _scenarioDisplayFields(document) {
    const fields = [];
    if (typeof document?.title === 'string') fields.push({ owner: document, key: 'title', field: 'title' });
    (document?.rows || []).forEach((row, index) => fields.push({ owner: row, key: 'text', field: `row:${index}` }));
    return fields;
  }

  function _searchPattern(q, caseSensitive, useRegex) {
    if (!q) return null;
    const flags = caseSensitive ? 'g' : 'gi';
    try {
      return useRegex ? new RegExp(q, flags) : new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    } catch {
      return null;
    }
  }

  function _collectTextMatches(text, pattern, field) {
    const matches = [];
    String(text || '').split(/\r?\n/).forEach((line, index) => {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(line)) && matches.length < 50) {
        matches.push({ line: index + 1, field: field || '', text: line.slice(0, 200).trim(), col: match.index });
        if (!match[0]) pattern.lastIndex += 1;
      }
    });
    return matches;
  }

  function _sheetStoreSearchText(row) {
    const parts = [row.name || '', row.body || ''];
    const fm = row.frontmatter || {};
    const props = fm.properties && typeof fm.properties === 'object' ? fm.properties : {};
    Object.entries(props).forEach(([prop, values]) => {
      parts.push(prop);
      _normalizeCandidates(values).forEach((candidate) => {
        parts.push(candidate.value || '', candidate.status || '', candidate.note || '', candidate.rich_html || '');
      });
    });
    return parts.filter(Boolean).join('\n');
  }

  function _searchSheetStoreRows(store, pattern, results) {
    Object.values(store?.rows || {}).forEach((row) => {
      const fileName = _sheetStoreFileName(row.file_name || row.path || row.name);
      const path = _joinPath(store.db_path || '', fileName);
      const matches = _collectTextMatches(_sheetStoreSearchText(row), pattern, 'sheet');
      if (matches.length) {
        results.push({ path, name: _sheetStoreEntityName(row.name || fileName), type: 'database', matches });
      }
    });
  }

  async function _cloudSearch(provider, url) {
    const q = String(url.searchParams.get('q') || '');
    if (!q) return { results: [], total: 0 };
    const caseSensitive = _truthy(url.searchParams.get('case'));
    const useRegex = _truthy(url.searchParams.get('regex'));
    const pattern = _searchPattern(q, caseSensitive, useRegex);
    if (!pattern) return { results: [], total: 0, error: '無効な正規表現' };
    const root = _normalizeFolderPath(url.searchParams.get('path') || '');
    const results = [];
    const searchedSheetStores = new Set();
    function searchSheetStoreOnce(dbPath, store, out) {
      const normalizedDbPath = _normalizeFolderPath(dbPath);
      if (searchedSheetStores.has(normalizedDbPath)) return;
      searchedSheetStores.add(normalizedDbPath);
      _searchSheetStoreRows(store, pattern, out);
    }
    // One recursive Dropbox listing of the search root, not one request per folder (M-031).
    const listed = [];
    await _forEachWorkspaceFile(provider, async (path, meta) => { listed.push({ path, meta: meta || {} }); }, [root]);
    // A folder's sheet record is read once, not once per note in it.
    // A folder with neither a sheet record nor a folder note is never a sheet,
    // so the listing alone settles it without reading the folder again.
    const listedNames = new Map();
    for (const { path } of listed) {
      const dir = _normalizeFolderPath(_dirname(path));
      if (!listedNames.has(dir)) listedNames.set(dir, new Set());
      listedNames.get(dir).add(_basename(path));
    }
    const sheetStores = new Map();
    const sheetStoreFor = dbPath => {
      const key = _normalizeFolderPath(dbPath);
      const names = listedNames.get(key);
      if (names && !names.has(SHEET_CLOUD_STORE_FILE) && !names.has(SHEET_CLOUD_MANIFEST_FILE)
          && !names.has(SHEET_SCHEMA_FILE)) return null;
      if (!sheetStores.has(key)) sheetStores.set(key, _sheetStoreForRead(provider, key).catch(() => null));
      return sheetStores.get(key);
    };
    const found = listed.map(() => []);
    const visit = async (path, meta, out) => {
      const normalized = _normalizeFolderPath(path);
      if (_isWorkspaceScanExcluded(normalized)) return;
      const baseName = _basename(normalized);
      // 大規模シート対策（Phase 3）で単一JSON→マニフェスト+複数シャードへ
      // 分割されたシートは、しきい値超過を境に SHEET_CLOUD_STORE_FILE
      // （_meldex_sheet.cloud.json）が行を持たないスタブへ置き換わる。
      // ここを従来どおり素通しで検索すると分割済みシートが検索から
      // 消え、代わりに下のシャード本体が生JSONの「ページ」として
      // 誤ってヒットする（独立レビューで発見）。マニフェスト・スタブの
      // どちらを踏んでも _readSheetStoreMaybe が透過的に統合済みの行を
      // 返すので、対象dbPathにつき1回だけシート検索へ回す。シャード本体
      // ファイルはここでは何もしない（マニフェスト経由で既に検索済みに
      // なる。生JSONとして個別にヒットさせない）。
      if (baseName === SHEET_CLOUD_STORE_FILE || baseName === SHEET_CLOUD_MANIFEST_FILE) {
        // 分割済みシートは単一JSON（互換性ミラー）とマニフェストの両方が
        // 同じフォルダに存在するため、先に読んでしまうとどちらを先に踏むかで
        // 毎回2回分（全シャード分）読むことになる。dedup判定を読み込みより
        // 先に行い、既に検索済みのdbPathなら読まずに抜ける（独立レビューで
        // 指摘・性能上の指摘であり正しさには影響しないが、Phase 3が対象と
        // する大規模シートでの無駄な二重読み込みを避ける）。
        if (searchedSheetStores.has(_normalizeFolderPath(_dirname(normalized)))) return;
        const store = await _readSheetStoreMaybe(provider, _dirname(normalized)).catch(() => null);
        if (store) searchSheetStoreOnce(_dirname(normalized), store, out);
        return;
      }
      if (_isSheetCloudShardFileName(baseName) || _isFolderSchemaFileName(baseName)) return;
      // 行の目次（派生ファイル）も同じく、検索結果の「ページ」として拾わない。
      if (baseName === SHEET_CLOUD_INDEX_FILE) return;
      const lower = normalized.toLowerCase();
      if (![...SEARCH_TEXT_EXTS].some(ext => lower.endsWith(ext)) && !_isPackagedNotePath(normalized)) return;
      if (lower.endsWith('.md')) {
        const store = await sheetStoreFor(_dirname(normalized));
        if (store?.rows?.[_sheetStoreFileName(normalized)]) {
          searchSheetStoreOnce(_dirname(normalized), store, out);
          return;
        }
      }
      try {
        const { text: content, revision } = await _readVerifiedSearchReplaceText(provider, normalized, meta.readBytes);
        let matches;
        if (lower.endsWith('.mel-scenario')) {
          const document = _scenarioSearchReplaceDocument(content, normalized);
          matches = _scenarioDisplayFields(document).flatMap(({ owner, key, field }) => _collectTextMatches(owner[key], pattern, field));
        } else {
          matches = _collectTextMatches(content, pattern, '');
        }
        if (matches.length) {
          const type = await _classifyFileType(provider, normalized, { allFiles: true, readText: async () => content }).catch(() => 'page');
          out.push({ path: normalized, name: _basename(normalized).replace(/\.[^.]+$/, ''), type: type || 'page', matches, etag: revision });
        }
      } catch {}
    };
    let next = 0;
    const worker = async () => {
      while (next < listed.length) {
        const index = next++;
        await visit(listed[index].path, listed[index].meta, found[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, listed.length) }, worker));
    for (const rows of found) results.push(...rows);
    return { results, total: results.reduce((sum, item) => sum + (item.matches?.length || 0), 0) };
  }

  const CLOUD_UNIFIED_SEARCH_SCOPES = new Set(['name', 'content', 'clip', 'tags', 'memo']);

  function _cloudUnifiedSearchType(path, fallback) {
    if (fallback) return fallback;
    const lower = String(path || '').toLowerCase();
    if (/\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/.test(lower)) return 'image';
    if (/\.(?:mel-scenario|scriptnote\.json|scenario\.json)$/.test(lower)) return 'scriptnote';
    if (lower.endsWith('.mel-form')) return 'form-app';
    if (/\.(?:mel-board|board\.md)$/.test(lower)) return 'board';
    return 'page';
  }

  function _cloudUnifiedPathMatches(path, root) {
    const normalized = _normalizeFolderPath(path).toLowerCase();
    const prefix = _normalizeFolderPath(root).toLowerCase();
    return !prefix || normalized === prefix || normalized.startsWith(prefix + '/');
  }

  function _cloudUnifiedAdd(merged, sourceCounts, row, source) {
    const path = _normalizeFolderPath(row?.path || '');
    if (!path) return;
    const key = path.toLowerCase();
    let current = merged.get(key);
    if (!current) {
      current = {
        path,
        name: String(row?.name || _basename(path)),
        type: _cloudUnifiedSearchType(path, row?.type),
        asset_id: String(row?.asset_id || ''),
        portable_uid: String(row?.portable_uid || ''),
        score: Number.isFinite(Number(row?.score)) ? Number(row.score) : null,
        matches: [],
        source,
        sources: [],
      };
      merged.set(key, current);
    }
    if (!current.sources.includes(source)) current.sources.push(source);
    if (Array.isArray(row?.matches)) current.matches.push(...row.matches);
    if (Number.isFinite(Number(row?.score))) {
      current.score = current.score == null ? Number(row.score) : Math.max(current.score, Number(row.score));
    }
    sourceCounts[source] = (sourceCounts[source] || 0) + 1;
  }

  // タグ選択フロートパネル向け: 複数タグ・厳密照合・すべて/どれか判定の結果を
  // path(正規化・小文字) -> item のMapで返す。デスクトップ版の
  // search_targets(tags=...) と同じ意味（1件も無ければ空）。
  async function _cloudTagCondition(tagIds, tagMode, root) {
    const payload = await window.MeldexDataAccess.requestJson(
      '/global-tags/search?tags=' + encodeURIComponent(tagIds.join(',')) + '&match_mode=' + encodeURIComponent(tagMode),
      { method: 'GET' },
    );
    const rows = new Map();
    (payload?.results || []).forEach((row) => {
      if (!_cloudUnifiedPathMatches(row?.path, root)) return;
      const key = _normalizeFolderPath(row?.path || '').toLowerCase();
      if (key) rows.set(key, row);
    });
    return rows;
  }

  async function _cloudUnifiedSearch(provider, url) {
    const query = String(url.searchParams.get('q') || '').trim();
    const requested = String(url.searchParams.get('scopes') || '')
      .split(',').map(value => value.trim().toLowerCase()).filter(value => CLOUD_UNIFIED_SEARCH_SCOPES.has(value));
    const scopes = requested.length ? [...new Set(requested)] : ['name', 'content'];
    const root = _normalizeFolderPath(url.searchParams.get('path') || '');
    const parsedLimit = Number(url.searchParams.get('limit') || 50);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(100, Math.floor(parsedLimit))) : 50;
    const tagIds = String(url.searchParams.get('tag_ids') || '').split(',').map(value => value.trim()).filter(Boolean);
    const tagMode = String(url.searchParams.get('tag_mode') || 'all').trim().toLowerCase() === 'any' ? 'any' : 'all';

    let tagCondition = null; // null=条件なし。Map=条件を満たすpath(正規化小文字)集合
    if (tagIds.length) tagCondition = await _cloudTagCondition(tagIds, tagMode, root);

    // 文字列が空でもタグ条件だけなら結果を返す（両方空の時だけ打ち切る）。
    if (!query && !tagCondition) return { results: [], total: 0, limit, scopes, source_counts: {}, unavailable: [], partial: false };

    const needle = query.toLowerCase();
    const merged = new Map();
    const sourceCounts = {};
    const unavailable = [];

    if (!query && tagCondition) {
      tagCondition.forEach((row) => {
        const text = (row.tags || []).map(tag => tag?.name || tag?.label || '').filter(Boolean).join(', ');
        _cloudUnifiedAdd(merged, sourceCounts, {
          ...row,
          matches: [{ line: 1, field: 'タグ', text: text || '', col: 0 }],
        }, 'tags');
      });
    }

    for (const source of query ? scopes : []) {
      try {
        if (source === 'clip') {
          // 画像の内容検索のテキスト埋め込み生成にはデスクトップ側のローカルの
          // 画像認識モデルが必要。Cloud静的版で見せかけの文字列検索へ落とさず、
          // 部分結果として明示する（内部用語は出さない）。
          unavailable.push({ source, message: '画像の内容検索はデスクトップ版で利用できます' });
          sourceCounts[source] = 0;
          continue;
        }
        if (source === 'name') {
          const index = await _globalIndex(provider);
          (index.files || []).forEach((item) => {
            const name = String(item?.name || _basename(item?.path || ''));
            if (!name.toLowerCase().includes(needle) || !_cloudUnifiedPathMatches(item?.path, root)) return;
            _cloudUnifiedAdd(merged, sourceCounts, {
              ...item,
              matches: [{ line: 1, field: '名前', text: name, col: Math.max(0, name.toLowerCase().indexOf(needle)) }],
            }, source);
          });
          continue;
        }
        if (source === 'content') {
          const searchUrl = new URL(url.toString());
          searchUrl.pathname = '/search';
          searchUrl.search = '';
          searchUrl.searchParams.set('q', query);
          if (root) searchUrl.searchParams.set('path', root);
          const payload = await _cloudSearch(provider, searchUrl);
          (payload.results || []).forEach(row => _cloudUnifiedAdd(merged, sourceCounts, row, source));
          continue;
        }
        if (source === 'tags') {
          const payload = await window.MeldexDataAccess.requestJson(
            '/global-tags/search?tag=' + encodeURIComponent(query),
            { method: 'GET' },
          );
          (payload?.results || []).forEach((row) => {
            if (!_cloudUnifiedPathMatches(row?.path, root)) return;
            const text = (row.tags || []).map(tag => tag?.name || tag?.label || '').filter(Boolean).join(', ');
            _cloudUnifiedAdd(merged, sourceCounts, {
              ...row,
              matches: [{ line: 1, field: 'タグ', text: text || query, col: 0 }],
            }, source);
          });
          continue;
        }
        const rows = await window.MeldexDataAccess.requestJson('/annotations?limit=0', { method: 'GET' });
        (Array.isArray(rows) ? rows : []).forEach((row) => {
          const path = _normalizeFolderPath(row?.target_path || '');
          if (!path || !_cloudUnifiedPathMatches(path, root)) return;
          const text = [row?.body, row?.text, row?.data].filter(Boolean).join('\n');
          const col = text.toLowerCase().indexOf(needle);
          if (col < 0) return;
          _cloudUnifiedAdd(merged, sourceCounts, {
            path,
            name: _basename(path),
            matches: [{ line: 1, field: 'メモ', text: text.slice(0, 200), col }],
          }, source);
        });
      } catch (error) {
        sourceCounts[source] = sourceCounts[source] || 0;
        unavailable.push({ source, message: String(error?.userMessage || error?.message || error) });
      }
    }

    let results = [...merged.values()];
    if (query && tagCondition) {
      // 文字列とタグ条件の両方がある場合は、両方を満たすものだけに絞る。
      results = results.filter(row => tagCondition.has(_normalizeFolderPath(row.path || '').toLowerCase()));
    }
    results.sort((a, b) => (Number(b.score ?? -1) - Number(a.score ?? -1))
      || String(a.name || '').localeCompare(String(b.name || ''), 'ja'));
    return {
      results: results.slice(0, limit), total: results.length, limit, scopes,
      source_counts: sourceCounts, unavailable, partial: unavailable.length > 0,
    };
  }

  function _replaceStringValue(value, pattern, replacement, state) {
    if (state.remaining === 0) return value;
    const text = String(value || '');
    pattern.lastIndex = 0;
    const matches = [...text.matchAll(pattern)];
    if (!matches.length) return value;
    const count = state.replaceAll ? matches.length : 1;
    state.count += count;
    if (!state.replaceAll) state.remaining = 0;
    if (state.replaceAll) return text.replace(pattern, replacement);
    const once = new RegExp(pattern.source, pattern.flags.replace(/g/g, ''));
    return text.replace(once, replacement);
  }

  function _replaceSheetPropertyDisplayValues(value, pattern, replacement, state) {
    if (typeof value === 'string') return _replaceStringValue(value, pattern, replacement, state);
    if (Array.isArray(value)) return value.map(item => _replaceSheetPropertyDisplayValues(item, pattern, replacement, state));
    if (!value || typeof value !== 'object') return value;
    const out = { ...value };
    ['value', 'note', 'rich_html'].forEach((key) => {
      if (typeof out[key] === 'string') out[key] = _replaceStringValue(out[key], pattern, replacement, state);
    });
    return out;
  }

  function _replaceSheetDisplayFrontmatter(frontmatter, pattern, replacement, state) {
    const next = { ...(frontmatter || {}) };
    ['title', 'name', 'display_name'].forEach((key) => {
      if (typeof next[key] === 'string') next[key] = _replaceStringValue(next[key], pattern, replacement, state);
    });
    if (next.properties && typeof next.properties === 'object' && !Array.isArray(next.properties)) {
      next.properties = Object.fromEntries(Object.entries(next.properties).map(([name, value]) => [
        name,
        _replaceSheetPropertyDisplayValues(value, pattern, replacement, state),
      ]));
    }
    return next;
  }

  async function _replaceInSheetStoreEntry(provider, path, body, pattern) {
    const stored = await _readSheetStoreEntry(provider, path);
    if (!stored) return null;
    throw new Error('シート構造ストアは通常の検索置換に対応していません');
  }

  async function _cloudReplace(provider, body, options = {}) {
    const path = _normalizeFolderPath(body?.path || '');
    const q = String(body?.search || '');
    if (!path || !q) throw new Error('path, search は必須です');
    if (_isProductionManagementFolderNotePath(path)) {
      throw new Error('制作管理の列定義ファイルは一括置換から変更できません');
    }
    const pattern = _searchPattern(q, _truthy(body?.case), _truthy(body?.regex));
    if (!pattern) throw new Error('無効な正規表現');
    const storeResult = await _replaceInSheetStoreEntry(provider, path, body || {}, pattern);
    if (storeResult) return storeResult;
    const entry = await _resolveEntryHandle(provider, path);
    if (!entry || entry.kind !== 'file') throw new Error('ファイルが見つかりません');
    const lower = path.toLowerCase();
    if (lower.endsWith('.mel-form') || lower.endsWith('.mel-board') || lower.endsWith('.mel-sheet') || lower.endsWith('.mel-timer')) {
      await _readVerifiedSearchReplaceText(provider, path);
    }
    if (![...SEARCH_TEXT_EXTS].some(ext => lower.endsWith(ext)) && !_isPackagedNotePath(path)) throw new Error('この形式は通常の検索置換に対応していません');
    await _requireUnlocked(provider, path, { action: 'replace' });
    const { text: content, revision, bytes: originalBytes, attachments: packagedAttachments } = await _readVerifiedSearchReplaceText(provider, path);
    if (!revision || typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('厳密な競合検出に対応していないため検索置換を中止しました');
      error.status = 503;
      error.code = 'strict_cas_unavailable';
      throw error;
    }
    const expectedRevision = String(body?.etag || '').trim();
    if (expectedRevision && revision !== expectedRevision) {
      const error = new Error('確認後に置換対象が更新されたため、一括置換を中止しました');
      error.status = 409;
      error.code = 'replace_target_changed';
      error.path = path;
      throw error;
    }
    const state = { count: 0, replaceAll: _truthy(body?.all), remaining: _truthy(body?.all) ? Number.POSITIVE_INFINITY : 1 };
    let next;
    if (lower.endsWith('.mel-scenario')) {
      const document = _scenarioSearchReplaceDocument(content, path);
      const replacement = String(body?.replace ?? '');
      _scenarioDisplayFields(document).some(({ owner, key }) => {
        owner[key] = _replaceStringValue(owner[key], pattern, replacement, state);
        return state.remaining === 0;
      });
      next = JSON.stringify(document, null, 2);
    } else {
      next = _replaceStringValue(content, pattern, String(body?.replace ?? ''), state);
    }
    const nextBytes = packagedAttachments
      ? (state.count > 0 ? await window.MeldexDocumentPackage.encode(path, next, packagedAttachments) : originalBytes)
      : new TextEncoder().encode(next);
    if (state.count > 0) {
      _rejectProductionReservedLegacyPropertyObject(_dirname(path), _parseFrontmatter(next).frontmatter?.properties);
    }
    if (options.prepareOnly) {
      return { path, count: state.count, revision, originalBytes, nextBytes };
    }
    if (state.count > 0) {
      await provider.uploadBytesConditional(path, nextBytes, revision);
    }
    return { ok: true, count: state.count };
  }

  async function _cloudReplaceBatch(provider, body) {
    const targets = body?.targets;
    if (!Array.isArray(targets) || !targets.length) throw Object.assign(new Error('targets は1件以上必要です'), { status: 400 });
    if (targets.length > 500) throw Object.assign(new Error('一度に置換できるファイルは500件までです'), { status: 413 });
    const search = String(body?.search || '');
    if (!search) throw Object.assign(new Error('search は必須です'), { status: 400 });

    const common = {
      search,
      replace: String(body?.replace ?? ''),
      case: _truthy(body?.case),
      regex: _truthy(body?.regex),
      all: _truthy(body?.all),
    };
    const plans = [];
    const seen = new Set();
    for (const item of targets) {
      const path = _normalizeFolderPath(item?.path || '');
      const etag = String(item?.etag || '').trim();
      const key = path.toLowerCase();
      if (!path || !etag) throw Object.assign(new Error('各置換対象には検索時のetagが必要です'), { status: 428 });
      if (seen.has(key)) throw Object.assign(new Error(`置換対象が重複しています: ${path}`), { status: 400 });
      seen.add(key);
      plans.push(await _cloudReplace(provider, { ...common, path, etag }, { prepareOnly: true }));
    }

    const changed = plans.filter(plan => plan.count > 0);
    if (!changed.length) return { ok: true, count: 0, file_count: 0, reverted: false };
    const committed = [];
    try {
      for (const plan of changed) {
        const saved = await provider.uploadBytesConditional(plan.path, plan.nextBytes, plan.revision);
        const committedRevision = String(saved?.revision || saved?.rev || '').trim();
        if (!committedRevision) throw Object.assign(new Error('置換後の世代を確認できません'), { status: 503, code: 'strict_cas_unavailable' });
        committed.push({ plan, committedRevision });
      }
    } catch (error) {
      const compensationFailures = [];
      for (const entry of [...committed].reverse()) {
        try {
          await provider.uploadBytesConditional(entry.plan.path, entry.plan.originalBytes, entry.committedRevision);
        } catch (rollbackError) {
          compensationFailures.push({ path: entry.plan.path, error: String(rollbackError?.message || rollbackError) });
        }
      }
      if (compensationFailures.length) {
        const failed = new Error('一括置換の補償復旧に失敗しました。対象ファイルを再読込してください');
        failed.status = 500;
        failed.code = 'replace_batch_compensation_failed';
        failed.failures = compensationFailures;
        throw failed;
      }
      const reverted = new Error('一括置換は完了できなかったため、変更済みファイルを元に戻しました');
      reverted.status = Number(error?.status || 500);
      reverted.code = 'replace_batch_reverted';
      throw reverted;
    }
    const restoreId = _cloudStashReplaceBatchRestore(committed.map(entry => ({
      path: entry.plan.path, before: entry.plan.originalBytes, after: entry.plan.nextBytes, revision: entry.committedRevision,
    })));
    return {
      ok: true,
      count: changed.reduce((sum, plan) => sum + plan.count, 0),
      file_count: changed.length,
      reverted: false,
      // 取り消し・やり直し用。控えが大きすぎて持てない時は空。
      restore_id: restoreId,
      files: committed.map(entry => ({ path: entry.plan.path })),
    };
  }

  // 一括置換の取り消し・やり直し用の控え（置換前後の内容と、書いた直後の世代）。画面の履歴と同じく
  // この画面を開いている間だけ持つ。件数と合計サイズに上限を置き、古いものから捨てる。
  const _cloudReplaceBatchRestoreStash = new Map();
  function _cloudStashReplaceBatchRestore(files) {
    const sizeOf = bytes => Number(bytes?.byteLength ?? bytes?.length ?? 0);
    const size = files.reduce((sum, item) => sum + sizeOf(item.before) + sizeOf(item.after), 0);
    if (!files.length || size > 64 * 1024 * 1024) return '';
    const id = (globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random().toString(16).slice(2)).replace(/-/g, '');
    _cloudReplaceBatchRestoreStash.set(id, { files, state: 'applied', size });
    let total = 0;
    _cloudReplaceBatchRestoreStash.forEach(entry => { total += entry.size; });
    while (_cloudReplaceBatchRestoreStash.size > 8 || total > 64 * 1024 * 1024) {
      const oldest = _cloudReplaceBatchRestoreStash.keys().next().value;
      total -= _cloudReplaceBatchRestoreStash.get(oldest).size;
      _cloudReplaceBatchRestoreStash.delete(oldest);
    }
    return id;
  }

  // 置換が書いた直後の世代のままのファイルだけを条件付きで書き戻す。他で更新されていれば、その書き込みは
  // 断られるので、書き戻した分を元へ戻して全体を失敗にする（一部だけ戻した状態を成功として返さない）。
  async function _cloudReplaceBatchRestore(provider, body) {
    const restoreId = String(body?.restore_id || '').trim();
    const direction = String(body?.direction || 'undo').trim();
    if (direction !== 'undo' && direction !== 'redo') throw Object.assign(new Error('direction は undo か redo です'), { status: 400 });
    const entry = _cloudReplaceBatchRestoreStash.get(restoreId);
    if (!entry) {
      throw Object.assign(new Error('一括置換の取り消し用の控えが残っていません。各ファイルの版の履歴から戻してください'),
        { status: 410, code: 'replace_batch_restore_expired' });
    }
    if (entry.state !== (direction === 'undo' ? 'applied' : 'undone')) {
      throw Object.assign(new Error('一括置換は既に' + (direction === 'undo' ? '取り消し済みです' : 'やり直し済みです')), { status: 409 });
    }
    const sourceKey = direction === 'undo' ? 'after' : 'before';
    const targetKey = direction === 'undo' ? 'before' : 'after';
    const committed = [];
    try {
      for (const item of entry.files) {
        const saved = await provider.uploadBytesConditional(item.path, item[targetKey], item.revision);
        const revision = String(saved?.revision || saved?.rev || '').trim();
        if (!revision) throw Object.assign(new Error('書き戻し後の世代を確認できません'), { status: 503, code: 'strict_cas_unavailable' });
        committed.push({ item, revision });
      }
    } catch (error) {
      const compensationFailures = [];
      for (const done of [...committed].reverse()) {
        try {
          const back = await provider.uploadBytesConditional(done.item.path, done.item[sourceKey], done.revision);
          const backRevision = String(back?.revision || back?.rev || '').trim();
          if (!backRevision) throw new Error('元へ戻した後の世代を確認できません');
          done.item.revision = backRevision;
        } catch (rollbackError) {
          compensationFailures.push({ path: done.item.path, error: String(rollbackError?.message || rollbackError) });
        }
      }
      if (compensationFailures.length) {
        _cloudReplaceBatchRestoreStash.delete(restoreId);
        const failed = new Error('一括置換の書き戻しを元へ戻せませんでした。対象ファイルを再読込してください');
        failed.status = 500;
        failed.code = 'replace_batch_compensation_failed';
        failed.failures = compensationFailures;
        throw failed;
      }
      const conflict = Number(error?.status || 0) === 409 || Number(error?.status || 0) === 412;
      const reverted = new Error(conflict
        ? '置換の後に更新されたファイルがあるため、一括では戻せません（変更は元に戻しました）'
        : '一括置換の書き戻しは完了できなかったため、変更済みファイルを元に戻しました');
      reverted.status = Number(error?.status || 500);
      reverted.code = conflict ? 'replace_batch_restore_conflict' : 'replace_batch_reverted';
      throw reverted;
    }
    committed.forEach(done => { done.item.revision = done.revision; });
    entry.state = direction === 'undo' ? 'undone' : 'applied';
    return { ok: true, file_count: entry.files.length, direction, files: entry.files.map(item => ({ path: item.path })) };
  }

  // ふりがな列の対象。rubyBaseProp があれば、その列の値の読み（無ければトピック名の読み）。
  function _cloudRubyBaseOf(name, spec) {
    const base = String(spec?.rubyBaseProp || '').trim();
    return base && base !== name ? base : '';
  }

  function _cloudLinkDictFuriganaSpec(note) {
    const propertyTypes = note?.frontmatter?.property_types;
    if (!propertyTypes || typeof propertyTypes !== 'object' || Array.isArray(propertyTypes)) return { keys: [], pairs: [] };
    const furigana = Object.entries(propertyTypes)
      .filter(([, spec]) => spec && typeof spec === 'object' && spec.type === 'furigana');
    return {
      keys: furigana.filter(([name, spec]) => !_cloudRubyBaseOf(name, spec)).map(([name]) => name),
      pairs: furigana.filter(([name, spec]) => _cloudRubyBaseOf(name, spec))
        .map(([name, spec]) => [name, _cloudRubyBaseOf(name, spec)]),
    };
  }

  function _cloudAdoptedValue(props, key) {
    const values = (Array.isArray(props?.[key]) ? props[key] : []).filter(item => String(item?.value || '').trim());
    const adopted = values.find(item => ['採用', '掲載済み'].includes(String(item?.status || '').trim())) || values[0];
    return adopted ? String(adopted.value).trim() : '';
  }

  function _cloudLinkDictReadings(props, rubyKeys) {
    const readings = [];
    const seen = new Set();
    for (const key of rubyKeys) {
      const values = Array.isArray(props?.[key]) ? props[key] : [];
      for (const item of values) {
        const value = String(item?.value || '').trim();
        if (!value) continue;
        const status = String(item?.status || '(未設定)').trim() || '(未設定)';
        const dedupeKey = `${value}\u0000${status}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        readings.push({ value, status });
      }
    }
    return readings;
  }

  // 辞書作りで使う読みの列（_cloudLinkDict が参照する列と同じ）。
  function _cloudLinkDictReadingProps(folderNote) {
    const furigana = _cloudLinkDictFuriganaSpec(folderNote);
    return [...new Set([...furigana.keys, ...furigana.pairs.flat(), 'ふりがな', 'ルビ', 'フリガナ', 'ruby'])];
  }

  // 覚えておくのは名前・場所・読みの列だけにする。行の全データを持ち続けない。
  function _slimCloudLinkDictRows(rows, folderNote) {
    const wanted = _cloudLinkDictReadingProps(folderNote);
    return rows.map(row => {
      const properties = {};
      for (const key of wanted) {
        if (Object.prototype.hasOwnProperty.call(row.properties || {}, key)) properties[key] = row.properties[key];
      }
      return { name: row.name, path: row.path, properties };
    });
  }

  // スマホ・タブレットはページが使えるメモリが小さいので、大きいシートを同時に組み立てない。
  function _cloudLinkDictParallelReads() {
    try { return window.matchMedia?.('(pointer: coarse)')?.matches ? 1 : 4; } catch { return 4; }
  }

  async function _cloudLinkDictRows(provider, dbPath, folderNote, status = null) {
    const release = _holdSheetShardTexts(provider, _joinPath(_normalizeFolderPath(dbPath), '_meldex_sheet.cloud.shard-'));
    const background = { done: null };
    try {
      return _slimCloudLinkDictRows(await _cloudLinkDictFullRows(provider, dbPath, folderNote, status, background), folderNote);
    } finally {
      // 目次の作り直しは読んだシャードを使うので、終わってから手放す。
      if (background.done) void background.done.finally(release);
      else release();
    }
  }

  async function _cloudLinkDictFullRows(provider, dbPath, folderNote, status, background) {
    const base = _normalizeFolderPath(dbPath);
    // 分割保管の大きいシートは、行の目次から材料を作る（読みに使う列があるシャードだけ読む）。
    // マニフェストはここで1回だけ読み、目次の確認と保管ファイルの読込の両方で使う（小さいシートの通信を増やさない）。
    const manifest = await _readSheetManifest(provider, base).catch(() => undefined);
    const indexed = manifest ? await _sheetLinkDictRowsFromIndex(provider, base,
      _cloudLinkDictReadingProps(folderNote), manifest).catch(() => null) : null;
    if (indexed?.rows) return indexed.rows;
    const light = manifest ? await _readSheetRowsForLinkDict(provider, base, manifest,
      _cloudLinkDictReadingProps(folderNote), indexed?.context, _cloudLinkDictParallelReads()).catch(() => null) : null;
    const store = light || await (async () => {
      const mode = folderNote ? await _sheetStoreMode(provider, base, undefined, { folderNote, manifest }) : undefined;
      return _sheetStoreForRead(provider, base, mode);
    })().catch(() => { if (status) status.failed = true; return null; });
    // 全体を読み終えたので、次からは目次で済むよう裏で目次を作り直す。
    if (store && indexed?.fallback) background.done = _refreshSheetIndexInBackground(provider, base, indexed.context);
    if (store) {
      // tombstone行（deleted:true）は削除済みのため、リンク辞書候補から除く。
      return Object.values(store.rows || {}).filter(row => !row?.deleted).map(row => ({
        name: _sheetStoreEntityName(row?.name || row?.file_name || row?.path),
        path: row?.path || _joinPath(base, _sheetStoreFileName(row?.name || row?.file_name)),
        properties: row?.frontmatter?.properties || {},
      }));
    }
    const rows = [];
    const items = await _listDirectoryEntries(provider, base);
    for (const item of items) {
      if (item.handle.kind !== 'file' || !item.name.endsWith('.md')
          || item.name.startsWith('_')) continue;
      const path = _joinPath(base, item.name);
      const parsed = await _readFrontmatterFile(provider, path);
      if (String(parsed.frontmatter?.type || '') !== 'settings-entry') continue;
      rows.push({
        name: item.name.replace(/\.md$/i, ''),
        path,
        properties: parsed.frontmatter?.properties || {},
      });
    }
    return rows;
  }

  function _cloudLinkDictMergeReadings(target, additions) {
    const identities = new Set((target.readings || []).map(item => `${item.value}\u0000${item.status}`));
    for (const item of additions || []) {
      const identity = `${item.value}\u0000${item.status}`;
      if (!item.value || identities.has(identity)) continue;
      identities.add(identity);
      target.readings.push({ value: item.value, status: item.status });
    }
    target.ruby = target.readings.find(item => item.status === '採用')?.value || '';
  }

  // リンク辞書の材料（シートごとのフォルダノートと行）は、そのシートの中のファイルの版が変わった時だけ読み直す。
  // 版は辞書を作る時に取る保存先の一覧（続きだけを読む）から分かるので、確認のための通信は増えない。
  // 以前は辞書を作るたびに全シートを1つずつ順に読み直しており、シートを開く・保存する・移動するたびに
  // 数十回のダウンロードが走って、移動などの通信を待たせていた（2026-12-05 利用者の報告）。
  const _cloudLinkDictSources = new WeakMap();
  const CLOUD_LINK_DICT_SOURCE_LIMIT = 500;

  function _cloudLinkDictSignatures(rows, dbPaths) {
    const owners = new Map(dbPaths.map(path => [_normalizeFolderPath(path).toLowerCase(), path]));
    const parts = new Map(dbPaths.map(path => [path, []]));
    const untrusted = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const lower = _normalizeFolderPath(row?.path || '').toLowerCase();
      for (let cut = lower.lastIndexOf('/'); cut > 0; cut = lower.lastIndexOf('/', cut - 1)) {
        const owner = owners.get(lower.slice(0, cut));
        if (!owner) continue;
        if (!row.revision) untrusted.add(owner);
        else parts.get(owner).push(lower + '\u0000' + row.revision);
      }
    }
    const signatures = new Map();
    if (!Array.isArray(rows)) return signatures;
    for (const [path, list] of parts) {
      if (!untrusted.has(path)) signatures.set(path, list.sort().join('\u0001'));
    }
    return signatures;
  }

  async function _cloudLinkDictSource(provider, db, signature, scope) {
    let cache = _cloudLinkDictSources.get(provider);
    if (!cache) { cache = new Map(); _cloudLinkDictSources.set(provider, cache); }
    const key = scope && signature !== undefined ? JSON.stringify([scope, _normalizeFolderPath(db.path).toLowerCase()]) : '';
    const known = key ? cache.get(key) : null;
    if (known && known.signature === signature) return known;
    const status = { failed: false };
    const folderNote = await _folderFrontmatter(provider, db.path, { forDisplay: true })
      .catch(() => { status.failed = true; return null; });
    const rows = await _cloudLinkDictRows(provider, db.path, folderNote, status)
      .catch(() => { status.failed = true; return []; });
    const source = { signature, folderNote, rows };
    // 読めなかった時は覚えない（次の辞書作りでもう一度読む）
    if (key && !status.failed) {
      cache.delete(key);
      cache.set(key, source);
      if (cache.size > CLOUD_LINK_DICT_SOURCE_LIMIT) cache.delete(cache.keys().next().value);
    }
    return source;
  }

  async function _cloudLinkDict(provider, url) {
    const work = _normalizeFolderPath(url.searchParams.get('work') || '');
    const dbs = [];
    const baseKind = work ? await _databaseKind(provider, work).catch(() => '') : '';
    if (baseKind === 'settings-db') dbs.push({ path: work, kind: baseKind });
    const listing = {};
    dbs.push(...await _findDatabaseFolders(provider, work, 6, listing));
    const sheets = dbs.filter(db => !db.kind || db.kind === 'settings-db');
    const signatures = _cloudLinkDictSignatures(listing.rows, sheets.map(db => db.path));
    const scope = Array.isArray(listing.rows) ? String(listing.rows.find(row => row?.cacheScope)?.cacheScope || '') : '';
    // 読み直しが要るシートは少数ずつ並行に読む（順に読むと件数ぶん待たされる）。辞書への反映はシートの順のまま。
    const sources = new Array(sheets.length);
    let nextSheet = 0;
    await Promise.all(Array.from({ length: Math.min(_cloudLinkDictParallelReads(), sheets.length) }, async () => {
      while (nextSheet < sheets.length) {
        const index = nextSheet++;
        sources[index] = await _cloudLinkDictSource(provider, sheets[index], signatures.get(sheets[index].path), scope);
      }
    }));
    const entries = [];
    const byText = new Map();
    const baseEntries = [];
    for (const [index, db] of sheets.entries()) {
      const { folderNote, rows } = sources[index];
      const furigana = _cloudLinkDictFuriganaSpec(folderNote);
      const based = new Set(furigana.pairs.map(([name]) => name));
      const rubyKeys = [...new Set([...furigana.keys, 'ふりがな', 'ルビ', 'フリガナ', 'ruby'])].filter(name => !based.has(name));
      rows.forEach(row => {
        furigana.pairs.forEach(([furiganaProp, baseProp]) => {
          const text = _cloudAdoptedValue(row.properties, baseProp);
          const readings = _cloudLinkDictReadings(row.properties, [furiganaProp]);
          if (text.length < 2 || !readings.length) return;
          baseEntries.push({
            text, type: 'entity', path: row.path || _joinPath(db.path, _sheetStoreFileName(row.name)),
            entity: String(row.name || '').trim(), ruby: '', readings,
          });
        });
      });
      rows.forEach(row => {
        const text = String(row.name || '').trim();
        if (text.length < 2) return;
        const readings = _cloudLinkDictReadings(row.properties, rubyKeys);
        const current = byText.get(text);
        if (current) {
          _cloudLinkDictMergeReadings(current, readings);
          return;
        }
        const entry = {
          text,
          type: 'entity',
          path: row.path || _joinPath(db.path, _sheetStoreFileName(text)),
          entity: text,
          ruby: '',
          readings: [],
        };
        _cloudLinkDictMergeReadings(entry, readings);
        byText.set(text, entry);
        entries.push(entry);
      });
    }
    // 列の値に付く読みは、同じ文字列のトピック名より後に加える（デスクトップ版と同じ）
    baseEntries.forEach(item => {
      const current = byText.get(item.text);
      if (current) { _cloudLinkDictMergeReadings(current, item.readings); return; }
      const entry = { ...item, readings: [] };
      _cloudLinkDictMergeReadings(entry, item.readings);
      byText.set(item.text, entry);
      entries.push(entry);
    });
    entries.sort((a, b) => b.text.length - a.text.length);
    return { entries };
  }

  async function _cloudRubyReading(provider, url) {
    const query = String(url.searchParams.get('text') || '').trim();
    if (!query) return { ruby: null, candidates: [] };
    const work = url.searchParams.get('work') || '';
    const dictUrl = new URL('http://x/link-dict');
    if (work) dictUrl.searchParams.set('work', work);
    const dict = await _cloudLinkDict(provider, dictUrl).catch(() => ({ entries: [] }));
    const folded = query.toLowerCase();
    const exact = [];
    const loose = [];
    (dict.entries || []).forEach((entry) => {
      const text = String(entry.text || '').trim();
      const ruby = String(entry.ruby || '').trim();
      if (!text || !ruby) return;
      const candidate = { text, ruby, path: entry.path || '' };
      if (text === query) exact.push(candidate);
      else if (text.toLowerCase() === folded) loose.push(candidate);
    });
    const candidates = exact.concat(loose);
    return { ruby: candidates.length ? candidates[0].ruby : null, candidates };
  }

  // ルビ設定ポップアップの「シートに登録」（デスクトップ版 /api/ruby-sheets と同じ形）。
  // フォルダノートだけを読み、ふりがな型（または旧名 ふりがな/ルビ/フリガナ/ruby）の列を持つ
  // シートを作品フォルダ → ソースフォルダの順に返す。フォルダノートの読み取りは並列にする。
  const _CLOUD_RUBY_SHEET_LEGACY = ['ふりがな', 'ルビ', 'フリガナ', 'ruby'];
  async function _cloudRubySheetColumns(provider, dbPath) {
    try {
      const note = await _folderFrontmatter(provider, dbPath);
      const types = note?.frontmatter?.property_types;
      if (!types || typeof types !== 'object' || Array.isArray(types)) return [];
      const based = new Set(Object.entries(types).filter(([name, spec]) => _cloudRubyBaseOf(name, spec)).map(([name]) => name));
      const furigana = Object.entries(types)
        .filter(([name, spec]) => spec && typeof spec === 'object' && spec.type === 'furigana' && !based.has(name))
        .map(([name]) => name);
      const legacy = Object.keys(types).filter(name => _CLOUD_RUBY_SHEET_LEGACY.includes(name) && !furigana.includes(name) && !based.has(name));
      return furigana.concat(legacy);
    } catch {
      return [];
    }
  }

  async function _cloudRubySheets(provider, url) {
    const work = _normalizeFolderPath(url.searchParams.get('work') || '');
    const roots = [];
    if (work) roots.push({ kind: 'work', label: '作品フォルダ', root: work, depth: 6 });
    roots.push({ kind: 'source', label: 'ソースフォルダ', root: '', depth: 4 });
    const seen = new Set();
    const groups = [];
    for (const group of roots) {
      const dbs = [];
      const baseKind = group.root ? await _databaseKind(provider, group.root).catch(() => '') : '';
      if (baseKind === 'settings-db') dbs.push({ path: group.root, kind: baseKind });
      dbs.push(...await _findDatabaseFolders(provider, group.root, group.depth).catch(() => []));
      const targets = dbs.filter(db => db.kind === 'settings-db' && !seen.has(db.path));
      targets.forEach(db => seen.add(db.path));
      const columns = await Promise.all(targets.map(db => _cloudRubySheetColumns(provider, db.path)));
      const sheets = [];
      targets.forEach((db, index) => {
        if (!columns[index].length) return;
        const rel = group.root && db.path.startsWith(group.root + '/') ? db.path.slice(group.root.length + 1) : db.path;
        sheets.push({ path: db.path, name: _basename(db.path), relPath: rel || _basename(db.path), furiganaProps: columns[index] });
      });
      sheets.sort((a, b) => a.relPath.localeCompare(b.relPath, 'ja'));
      groups.push({ kind: group.kind, label: group.label, rootName: _basename(group.root) || '', sheets });
    }
    return { groups, truncated: false };
  }

  async function _cloudRubySheetEntry(provider, url) {
    const sheet = _normalizeFolderPath(url.searchParams.get('sheet') || '');
    const name = String(url.searchParams.get('name') || '').trim();
    if (!sheet || !name) {
      const error = new Error('sheet, name は必須です');
      error.status = 400;
      throw error;
    }
    const columns = await _cloudRubySheetColumns(provider, sheet);
    const rows = await _cloudLinkDictRows(provider, sheet).catch(() => []);
    const row = rows.find(item => String(item.name || '').trim() === name);
    if (!row) return { exists: false, furiganaProps: columns, readings: [], path: '' };
    return {
      exists: true,
      furiganaProps: columns,
      readings: _cloudLinkDictReadings(row.properties, columns),
      path: row.path || _joinPath(sheet, _sheetStoreFileName(name)),
    };
  }

  async function _handleCalendar(provider, method, body, url, pathname) {
    const historyRoute = pathname.match(/^\/cal\/history\/(event|todo|shift)\/([^/]+)(?:\/([^/]+)(\/restore)?)?$/);
    if (historyRoute) {
      const kind = historyRoute[1];
      const itemId = decodeURIComponent(historyRoute[2]);
      const versionId = historyRoute[3] ? decodeURIComponent(historyRoute[3]) : '';
      if (method === 'GET' && !versionId) return _calendarHistoryList(provider, kind, itemId);
      if (method === 'GET' && versionId && !historyRoute[4]) return _calendarHistoryCompare(provider, kind, itemId, versionId);
      if (method === 'POST' && versionId && historyRoute[4]) {
        const leaseToken = String(body?._calendar_lease_token || '').trim();
        return _withCloudCalendarLease(provider, leasedProvider => _calendarHistoryRestore(
          leasedProvider, kind, itemId, versionId, String(body?.expectedRevision || ''),
        ), leaseToken);
      }
      return NOT_HANDLED;
    }
    if (pathname === '/cal/sync/status' && method === 'GET') {
      return { enabled: true, configured: false, ical: true, google: false, microsoft: false, caldav: false };
    }
    if (pathname === '/cal/sync/ical/export' && method === 'GET') {
      return { ok: true, mime: 'text/calendar;charset=utf-8', filename: 'meldex-calendar.ics', content: _icalExport(await _calendarList(provider, 'events', url)) };
    }
    if (pathname === '/cal/sync/ical/import' && method === 'POST') {
      return _withCloudCalendarLease(provider, leasedProvider => _importCalendarStoreIcs(leasedProvider, body || {}));
    }
    if (/^\/cal\/sync\//.test(pathname)) return { ok: false, unsupported: true, error: 'Cloud BETAでは外部カレンダー同期リレー未設定のため無効です' };
    if (pathname === '/cal/alerts' && method === 'GET') {
      return _calendarAlerts(provider, url);
    }
    if (pathname === '/cal/export/attendance-csv' && method === 'GET') {
      return _cloudAttendanceCsv(provider, url);
    }
    const route = pathname.match(/^\/cal\/(calendars|events|tasks|time|shifts|schedule-templates)(?:\/([^/]+))?$/);
    if (!route) return NOT_HANDLED;
    const name = route[1] === 'schedule-templates' ? 'schedule-templates' : route[1];
    const id = route[2] ? decodeURIComponent(route[2]) : '';
    const leaseToken = String(body?._calendar_lease_token || '').trim();
    const routeBody = { ...(body || {}) };
    delete routeBody._calendar_lease_token;
    if (method === 'GET' && !id) return _calendarList(provider, name, url, leaseToken);
    if (method === 'GET' && id && ['events', 'tasks', 'shifts'].includes(name)) {
      const visibleRows = await _calendarList(provider, name, url, leaseToken);
      const row = visibleRows.find(item => String(item?.id) === String(id));
      if (!row) throw _calendarError('対象が見つからないか、参照権限がありません', 404, 'CALENDAR_ROW_NOT_FOUND');
      return row;
    }
    if (method === 'POST' && !id) return _withCloudCalendarLease(provider, leasedProvider => _calendarCreate(leasedProvider, name, routeBody), leaseToken);
    if (method === 'PUT' && id) return _withCloudCalendarLease(provider, leasedProvider => _calendarUpdate(leasedProvider, name, id, routeBody), leaseToken);
    if (method === 'DELETE' && id) return _withCloudCalendarLease(provider, leasedProvider => _calendarDelete(leasedProvider, name, id), leaseToken);
    return NOT_HANDLED;
  }

  function _fallbackModels(provider) {
    const key = String(provider || '').toLowerCase();
    // Desktopの推奨一覧と同じ候補を返す。Cloudでは常にこの経路を使う。
    const catalog = {
      gemini: ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.6-flash'],
      anthropic: ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
      openai: ['gpt-6-luna', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.4-mini', 'gpt-5.5'],
      local_llm: ['llama3.1', 'qwen4:35b-a3b', 'qwen4-35b-a3b', 'qwen2.5', 'mistral', 'gemma3'],
    };
    return (catalog[key] || catalog.gemini).map(id => ({ id, name: id }));
  }

  function _cloudRole() {
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    return {
      access: String(state.access || state.role || '').toLowerCase(),
      isOwner: state.isOwner === true,
    };
  }

  async function assertOwnerWrite(provider, path) {
    const role = _cloudRole();
    if (role.access === 'viewer' || document.body?.dataset?.cloudReadonly === '1') {
      throw new Error('閲覧専用モードではCloud保存APIキーを更新できません');
    }
    if (typeof provider?.assertOwnerWrite === 'function') {
      return provider.assertOwnerWrite(path);
    }
    if (!role.isOwner) {
      throw new Error('Cloud保存APIキーの作成・更新・削除は管理者のみ可能です');
    }
    return { ok: true, path: _normalizeFolderPath(path) };
  }

  async function _requireCloudSecretWritable(provider) {
    const ledger = window.MeldexWorkspaceLedgerIO;
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!ledger || typeof ledger.listJoinedWorkspaces !== 'function' || !resolver) {
      throw new Error('個人Dropbox領域か判定できないため、Cloud保存APIキーを書き込めません');
    }
    try {
      const joined = ledger.listJoinedWorkspaces();
      if (!Array.isArray(joined)) throw new Error('workspace-ledger-unavailable');
    } catch {
      throw new Error('個人Dropbox領域か判定できないため、Cloud保存APIキーを書き込めません');
    }
    const info = await resolver.resolveConnectionInfo(provider);
    if (info.isSharedWorkspace) {
      throw new Error('Cloud保存APIキーは共有ワークスペースへ保存できません');
    }
  }

  function _secretAuth() {
    const auth = window.MeldexDropboxAuth;
    if (!auth || typeof auth.apiRpc !== 'function' || typeof auth.apiContent !== 'function') {
      throw new Error('Dropboxへ接続してください');
    }
    return auth;
  }

  async function _readCloudSecretEnvelope() {
    try {
      const response = await _secretAuth().apiContent(
        'files/download',
        { path: SECRET_FILE },
        undefined,
        { namespaceKind: 'home', checkMissing: true },
      );
      return JSON.parse(await response.text());
    } catch (error) {
      if (/not_found|path_lookup|path\/not_found/i.test(String(error?.message || error))) return null;
      throw error;
    }
  }

  async function _writeCloudSecretEnvelope(envelope) {
    const bytes = new TextEncoder().encode(JSON.stringify(envelope));
    await _secretAuth().apiContent(
      'files/upload',
      { path: SECRET_FILE, mode: 'overwrite', autorename: false, mute: false },
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes },
      { namespaceKind: 'home' },
    );
  }

  async function _deleteCloudSecretEnvelope() {
    try {
      await _secretAuth().apiRpc(
        'files/delete_v2',
        { path: SECRET_FILE },
        { namespaceKind: 'home' },
      );
      return true;
    } catch (error) {
      if (/not_found|path_lookup|path\/not_found/i.test(String(error?.message || error))) return false;
      throw error;
    }
  }

  handlers.push(async function _dropboxExpandedFeatureHandler({ method, body, url, pathname, signal, headers }) {
    if (pathname === '/file-path' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return { path: await provider.resolveFileIdentity(url.searchParams.get('id'), url.searchParams.get('hint') || '') };
    }
    if (pathname === '/form-publication/prepare' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const path = _normalizeFolderPath(body?.path || '');
      await _requireUnlocked(provider, path, { action: 'form-publication' });
      const doc = window.MeldexFormDocument.parse(await _readFormBody(provider, path));
      const sheetPath = await _resolvePublishedSheet(provider, doc.sheet);
      await _requireUnlocked(provider, sheetPath, { action: 'form-publication' });
      const [source, sheet] = await Promise.all([provider.getMetadata(path), provider.getMetadata(sheetPath)]);
      if (!source?.id || !sheet?.id) throw new Error('フォームとシートの識別番号を確認できません');
      return { form_source_id: doc.publish?.form_source_id || source.id, sheet_cloud_id: sheet.id,
        sheet_id: doc.sheet.id || '', sheet_path: sheetPath,
        receipt_store_path: doc.publish?.receipt_store?.path || _joinPath(_dirname(path), '_meldex-form-receipts/' + crypto.randomUUID().replace(/-/g, '')) };
    }
    if (pathname === '/form-publication/import' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const source = _normalizeFolderPath(body?.source_path || '');
      await _requireUnlocked(provider, source, { action: 'form-response-import' });
      const doc = window.MeldexFormDocument.parse(await _readFormBody(provider, source));
      const cfg = doc.publish || {};
      if (!cfg.form_submit_enabled || cfg.form_submit_token !== body?.token || cfg.form_source_id !== body?.form_source_id)
        throw Object.assign(new Error('フォームの受付が停止・変更されています'), { status: 403 });
      const id = String(body?.submission_id || '');
      if (!/^[a-f0-9]{32}$/.test(id) || !body.fields || Array.isArray(body.fields) || typeof body.fields !== 'object')
        throw new Error('回答の形式が不正です');
      const parent = await _resolvePublishedSheet(provider, doc.sheet);
      const metadata = (await _folderFrontmatter(provider, parent)).frontmatter || {};
      const invalid = window.MeldexDbFormModel.validatePublicFields(doc, body.fields, metadata.property_types || {});
      if (invalid) throw Object.assign(new Error(invalid), { status: 400 });
      // The durable private receipt also survives deleting an imported row and
      // losing browser storage; an old packet must never resurrect that row.
      await _requireUnlocked(provider, parent, { action: 'form-response-import' });
      const result = await window.MeldexCloudFormRelay.withReceipt(cfg, id, body.fields, {
        read: async path => {
          const meta = await provider.refreshMetadata(path);
          return meta ? { content: await provider.readText(path), etag: meta.rev } : null;
        },
        write: async (path, content, etag) => {
          await _requireUnlocked(provider, path, { action: 'form-response-receipt' });
          return provider.uploadBytesConditional(path, new TextEncoder().encode(content), etag);
        },
      }, async () => {
        const properties = await window.MeldexCloudFormRelay.normalizeImages(body.fields, metadata.property_types || {}, async (bytes, ext, hash) => {
          const attachments = window.MeldexSheetAttachments;
          const folder = attachments.attachmentFolderNameFromFrontmatter(metadata) || attachments.ATTACHMENT_FOLDER_NAME;
          const dir = _joinPath(parent, folder), path = _joinPath(dir, hash + '.' + ext);
          await _requireUnlocked(provider, dir, { action: 'form-response-image' });
          if (!metadata.attachment_folder) {
            await _directoryHandle(provider, dir, true);
            await _putDbMetadata(provider, parent, { attachment_folder: folder });
            metadata.attachment_folder = folder;
          }
          if (!await _pathExists(provider, path)) {
            const aftercare = window.MeldexCreatedImageIdentityAftercare;
            const prepared = await aftercare.prepare(provider, path, bytes, { source: 'public-form', filename: hash + '.' + ext });
            try { if (prepared.mode === 'not-image' || prepared.publish_required) await provider.uploadBytesConditional(path, bytes, null); }
            catch (error) { await aftercare.cancel(provider, prepared, error?.message).catch(console.warn); throw error; }
            await aftercare.record(provider, path, bytes, { source: 'public-form', prepared });
          }
          return path;
        });
        return _createEntity(provider, { parent_path: parent, name: 'フォーム回答-' + id,
          properties, source: 'public-form', reviewed: false }, id);
      });
      return { ok: true, submission_id: id, replayed: !!result.replayed };
    }
    if (pathname === '/outliner/add' && method === 'POST' && ['database', 'calendar'].includes(String(body?.type || ''))) {
      const provider = await _requirePwaProvider('readwrite');
      const parent = _normalizeFolderPath(body?.parent || '');
      const rawTitle = window.GBPathUtils?.displayTitle?.validate(body?.label || '無題') || String(body?.label || '無題');
      const label = window.GBPathUtils?.displayTitle?.storageName(rawTitle) || _validateItemName(rawTitle,'label');
      const type = String(body?.type || '');
      await _requireUnlocked(provider, parent, { action: 'outliner-add-parent' });
      if (type === 'database') {
        const name = await _uniqueName(provider, parent, label, '');
        const path = _joinPath(parent, name);
        await _requireUnlocked(provider, path, { action: 'outliner-add-database' });
        await _ensureFolderNote(provider, path, 'settings-db',rawTitle !== label ? rawTitle : '');
        return { ok: true, node: { type: 'database', label: rawTitle !== label ? rawTitle : name, path } };
      }
      if (type === 'calendar') {
        const name = await _uniqueName(provider, parent, label, '');
        const path = _joinPath(parent, name);
        await _requireUnlocked(provider, path, { action: 'outliner-add-calendar' });
        await _ensureFolderNote(provider, path, 'calendar-db',rawTitle !== label ? rawTitle : '');
        return { ok: true, node: { type: 'calendar', label: rawTitle !== label ? rawTitle : name, path } };
      }
      throw new Error(`不正なタイプ: ${type}`);
    }

    if (pathname === '/quick-memo/config' && method === 'GET') return _quickMemoTarget(await _requirePwaProvider('read'));
    if (pathname === '/quick-memo/files' && method === 'GET') return _quickMemoFiles(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    if (pathname === '/quick-memo/batch' && method === 'GET') return _quickMemoBatchRead(
      await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('paths') || '[]',
    );
    if (pathname === '/quick-memo/batch' && method === 'POST') return _quickMemoBatchWrite(
      await _requirePwaProvider('readwrite'), url.searchParams.get('path') || '', body || {},
    );
    if (pathname === '/quick-memo/file' && ['GET', 'POST', 'PUT'].includes(method)) return _quickMemoFile(
      await _requirePwaProvider(method === 'GET' ? 'read' : 'readwrite'), url.searchParams.get('path') || '', method, body || {},
    );
    if (pathname === '/databases' && method === 'GET') return _listDatabases(await _requirePwaProvider('read'));
    if (pathname === '/pivot' && method === 'GET') return _readPivot(await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('status_filter') || '', signal,
      { windowLimit: Number(url.searchParams.get('window_limit') || 0) });
    if (pathname === '/pivot/window' && method === 'POST') return _readPivotWindowSlice(await _requirePwaProvider('read'), body || {}, signal);
    if (pathname === '/entity' && method === 'GET') return _readEntity(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    if (pathname === '/value' && method === 'PUT') return _updateValue(
      await _requirePwaProvider('readwrite'), url.searchParams.get('path') || '', body || {},
    );
    if (pathname === '/value' && method === 'POST') return _addValue(
      await _requirePwaProvider('readwrite'), body || {},
    );
    if (pathname === '/entity/create' && method === 'POST') return _createEntity(
      await _requirePwaProvider('readwrite'), body || {},
    );
    if (pathname === '/entity/rename' && method === 'POST') {
      const production = window.MeldexProductionManagement;
      if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(body?.path)
        && typeof production?.renameCloudManagedEntry === 'function') {
        return production.renameCloudManagedEntry(body || {});
      }
      return _renameEntity(await _requirePwaProvider('readwrite'), body || {});
    }
    if (pathname === '/import-csv' && method === 'POST') return _importCsvToDb(await _requirePwaProvider('readwrite'), body || {});
    // 画像列を編集するたびに呼ばれる後始末（画像の参照一覧の作り直し）。クラウド版では
    // 保存先全体を走査する処理を行わない（Dropbox越しの全走査は現実的な時間で終わらない）。
    // 参照一覧はデスクトップ版の不要画像の掃除だけが使うため、ここで何もしなくても
    // データは壊れない。**ただし空の参照一覧を書き戻してはならない**（掃除が
    // 「どこからも参照されていない」と誤判定して実データを消しうる）。
    // 未配線のままだと画像セルを触るたびに「操作を完了できませんでした」が出る。
    if (pathname === '/media/rebuild-refs' && method === 'POST') {
      return { ok: true, refs: {}, hash_count: 0, skipped: true, reason: 'cloud-no-index-rebuild' };
    }
    if (pathname === '/db-metadata' && method === 'GET') return _dbMetadata(await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('include_form') === 'true');
    if (pathname === '/db-metadata' && method === 'PUT') return _putDbMetadata(await _requirePwaProvider('readwrite'), url.searchParams.get('path') || '', body || {});
    if (pathname === '/db-property/rename' && method === 'PUT') return _renameDbProperty(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/sheet-search' && method === 'GET') return _sheetSearch(await _requirePwaProvider('read'), url);
    if (pathname === '/global-index' && method === 'GET') return _globalIndex(await _requirePwaProvider('read'));
    if (pathname === '/search-unified' && method === 'GET') return _cloudUnifiedSearch(await _requirePwaProvider('read'), url);
    if (pathname === '/search' && method === 'GET') return _cloudSearch(await _requirePwaProvider('read'), url);
    if (pathname === '/replace' && method === 'PUT') return _cloudReplace(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/replace-batch' && method === 'PUT') return _cloudReplaceBatch(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/replace-batch/restore' && method === 'PUT') return _cloudReplaceBatchRestore(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/link-dict' && method === 'GET') return _cloudLinkDict(await _requirePwaProvider('read'), url);
    // ルビの読み取得。デスクトップ版の /api/ruby と同じく、リンク辞書が集めた
    // 「ふりがな」系プロパティから引く（外部の日本語解析は使わない）。
    if (pathname === '/ruby' && method === 'GET') return _cloudRubyReading(await _requirePwaProvider('read'), url);
    if (pathname === '/ruby-sheets' && method === 'GET') return _cloudRubySheets(await _requirePwaProvider('read'), url);
    if (pathname === '/ruby-sheets/entry' && method === 'GET') return _cloudRubySheetEntry(await _requirePwaProvider('read'), url);

    if (pathname === '/version/current-db-snapshot' && method === 'GET') {
      return _readCurrentDbSnapshot(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read-db' && method === 'GET') {
      return _readDbVersionSnapshot(await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('version') || '');
    }
    if (/^\/version\/(list-db|save-db|restore-db|delete-db|undelete-db)/.test(pathname)) {
      const route = pathname.replace('-db', '-folder');
      return window.MeldexDataAccess.requestJson(route + (url.search || ''), { method, body: { ...body, include_annotations: true }, headers });
    }

    if (pathname === '/calendar-db/events' && method === 'GET') return _calendarDbEvents(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    if (pathname === '/calendar-db/events' && method === 'POST') return _calendarDbCreate(await _requirePwaProvider('readwrite'), body || {});
    if (/^\/calendar-db\/events\/[^/]+$/.test(pathname) && method === 'PUT') {
      return _calendarDbUpdate(await _requirePwaProvider('readwrite'), decodeURIComponent(pathname.split('/').pop()), body || {});
    }
    if (/^\/calendar-db\/events\/[^/]+$/.test(pathname) && method === 'DELETE') {
      return _calendarDbDelete(await _requirePwaProvider('readwrite'), decodeURIComponent(pathname.split('/').pop()), url.searchParams.get('db_path') || body?.db_path || '');
    }
    if (pathname === '/calendar-db/ical/export' && method === 'GET') {
      const events = await _calendarDbEvents(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
      return { ok: true, mime: 'text/calendar;charset=utf-8', filename: 'meldex-calendar-db.ics', content: _icalExport(events) };
    }
    if (pathname === '/calendar-db/ical/import' && method === 'POST') return _importCalendarDbIcs(await _requirePwaProvider('readwrite'), body || {});
    if (/^\/calendar-db\/(sync|caldav)\//.test(pathname)) return { ok: false, unsupported: true, error: 'Cloud BETAでは外部カレンダー同期リレー未設定のため無効です' };
    if (/^\/cal(\/|$)/.test(pathname)) return _handleCalendar(await _requirePwaProvider(method === 'GET' ? 'read' : 'readwrite'), method, body || {}, url, pathname);

    if (pathname === '/chat/budget' && method === 'GET') {
      if (window.MeldexLlmClient?.clientBudgetStatus) return window.MeldexLlmClient.clientBudgetStatus(url.searchParams.get('session_id') || '');
      return { settings: { daily_budget_usd: 0, monthly_budget_usd: 0 }, totals: { day: { cost_usd: 0 }, month: { cost_usd: 0 } }, cloud: true };
    }
    if (pathname === '/chat/budget' && method === 'PUT') {
      try { localStorage.setItem('meldex-cloud-chat-budget', JSON.stringify(body || {})); }
      catch { throw new Error('このブラウザーにAI予算を保存できません。保存領域を確認して再試行してください。'); }
      return { ok: true, cloud: true };
    }
    if (pathname === '/chat/usage/reset' && method === 'POST') {
      if (window.MeldexLlmClient?.resetClientUsage) return window.MeldexLlmClient.resetClientUsage();
      return { ok: true, cloud: true };
    }
    if (pathname === '/chat/models' && method === 'GET') return { provider: url.searchParams.get('provider') || 'gemini', models: _fallbackModels(url.searchParams.get('provider')), fallback: true };
    if (pathname === '/chat/client-tool-result' && method === 'POST') return { ok: false, unsupported: true, error: 'Cloud BETAではローカルOS/CLIツール結果の送信は無効です' };

    if (pathname === '/llm-keys/cloud' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      await _requireCloudSecretWritable(provider);
      const envelope = await _readCloudSecretEnvelope();
      return envelope ? { exists: true, envelope } : { exists: false, envelope: null };
    }
    if (pathname === '/llm-keys/cloud' && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      await _requireCloudSecretWritable(provider);
      await _writeCloudSecretEnvelope({ ...(body || {}), updated_at: _nowIso() });
      return { ok: true, path: SECRET_FILE };
    }
    if (pathname === '/llm-keys/cloud' && method === 'DELETE') {
      const provider = await _requirePwaProvider('readwrite');
      await _requireCloudSecretWritable(provider);
      const removed = await _deleteCloudSecretEnvelope();
      return removed ? { ok: true } : { ok: true, missing: true };
    }

    return NOT_HANDLED;
  });
})();
