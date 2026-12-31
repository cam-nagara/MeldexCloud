/* ==============================
   gb-tool-calendar-production.js: Scheduler production management panel
   ============================== */

(() => {
  if (typeof CalendarComponent === 'undefined') return;

  // 制作管理UX改善計画（2026-08-04）§6-1で導入した「管理操作」パネル（ACTIONS配列＋
  // グルーピング描画）は、df82a68f（2026-08-10、サイドバー5モード再編）でカレンダー
  // ツールバーの「管理操作」ボタンが MeldexProductionSidebar.showActions（allocationモード）
  // へ差し替えられたことで、到達経路を失った（スケジューラー複数アカウント修正計画
  // 2026-08-13 追加スコープで確認・削除）。現在の「割り当て」タブは gb-scheduler-ui.js の
  // renderAllocation が担う。
  const PRODUCTION_SHEET_TABS = [
    { key: 'tasks', id: 'production-task-list', label: 'タスクリスト', icon: 'listTodo' },
    { key: 'works', id: 'production-managed-works', label: 'プロジェクト', icon: 'folderKanban' },
  ];

  function _pmIcon(name, size = 14) {
    return typeof lucide === 'function' ? lucide(name, size) : '';
  }

  function _pmStatus(message, error) {
    if (typeof showStatus === 'function') showStatus(message, !!error);
    else console[error ? 'error' : 'log'](message);
  }

  function _pmOpenOptionPanel(select) {
    if (select === false) return;
    if (typeof _openDetailRightPanel === 'function') {
      _openDetailRightPanel();
      return;
    }
    if (typeof openRightPanelTab === 'function') openRightPanelTab('detail');
  }

  function _pmOptionBody(options = {}) {
    const helpers = window.MeldexCalendarOptionPanel || {};
    if (typeof helpers.container === 'function') {
      return helpers.container('スケジュール', {
        tabId: 'calendar-production',
        select: options.select !== false,
        openPanel: options.select !== false,
      });
    }
    _pmOpenOptionPanel(options.select !== false);
    const detailEl = typeof _resolveDetailEl === 'function' ? _resolveDetailEl() : document.getElementById('rp-detail');
    if (!detailEl) return null;
    detailEl.style.display = '';
    detailEl.replaceChildren();
    const header = document.createElement('div');
    header.className = 'cal-option-header';
    header.textContent = 'スケジュール';
    const body = document.createElement('div');
    body.className = 'cal-option-body';
    detailEl.append(header, body);
    return body;
  }

  // 制作管理UX改善計画（2026-08-04）§6-1: 未セットアップ時（/production-management/status の
  // ready===false）だけ表示する空状態カード。管理操作パネルとタスクリスト面の両方から
  // 再利用する（gb-tool-calendar-production-task-view.js）ため window 経由で公開する。
  function _pmEmptyStateCard(onStarted) {
    const card = document.createElement('div');
    card.className = 'gb-production-empty-state';
    card.dataset.e2eId = 'gb-production-empty-state';
    const iconEl = document.createElement('span');
    iconEl.className = 'gb-production-empty-state-icon';
    iconEl.innerHTML = _pmIcon('hammer', 22);
    const message = document.createElement('p');
    message.textContent = 'この保管場所には、まだ制作管理のデータがありません';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'gb-btn gb-btn-sm gb-btn-primary';
    button.dataset.e2eId = 'gb-production-empty-state-start';
    button.append(document.createTextNode('制作管理を始める'));
    window.MeldexProductionUiAvailability?.markWriteControl?.(button);
    button.addEventListener('click', async () => {
      if (window.MeldexProductionUiAvailability?.ensureWritable?.() === false) return;
      button.disabled = true;
      try {
        const result = await window.openProductionManagementStart?.();
        if (result) {
          window.MeldexProductionApi?.invalidateReady?.();
          document.dispatchEvent(new CustomEvent('meldex:production-management-started'));
          onStarted?.(result);
        }
      } catch (error) {
        _pmStatus(error?.message || String(error), true);
      } finally {
        button.disabled = false;
      }
    });
    card.append(iconEl, message, button);
    return card;
  }

  function _pmFindCalendarComponent() {
    if (typeof GBTabs !== 'undefined' && typeof getComponentInstance === 'function') {
      const paneId = typeof GBLayout !== 'undefined' ? GBLayout.activePane : null;
      const activeTab = typeof GBTabs.getActiveTab === 'function' ? GBTabs.getActiveTab(paneId) : null;
      if (activeTab?.type === 'calendar') {
        const active = getComponentInstance(activeTab.id);
        if (active instanceof CalendarComponent) return active;
      }
    }
    const rightPanelCalendar = document.getElementById('rp-calendar')?._calComponent;
    if (rightPanelCalendar instanceof CalendarComponent) return rightPanelCalendar;
    let fallback = null;
    if (typeof forEachComponent === 'function') {
      forEachComponent((instance) => {
        if (!fallback && instance instanceof CalendarComponent) fallback = instance;
      });
    }
    return fallback;
  }

  function _pmRunCalendarToolbarAction(component, action) {
    if (!component || typeof component._handleAction !== 'function') return false;
    const mobileMainButton = document.getElementById('cloud-mobile-main-button');
    // スマホ用メニューを選んだ直後は、下シートの開閉に伴う refresh の途中で
    // メニューボタンが一時的に hidden になることがある。DOM上に残る同ボタンを
    // 起点として保持し、モーダル終了後のフォーカスを非表示のPC用ボタンへ戻さない。
    const mobileEditingUi = document.body?.dataset?.cloudMobileEditingUi === '1';
    const anchor = (mobileEditingUi && mobileMainButton?.isConnected
      ? mobileMainButton
      : component.el?.querySelector?.(`[data-cal-action="${action}"]`))
      || null;
    component._handleAction(action, anchor);
    return true;
  }

  function importPaintTasks(component, exporting = false) {
    const generation = window.MeldexProductionApi.contextGeneration?.();
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.setAttribute('aria-label', 'Meld Paintの担当範囲を選択');
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        if (file.size > 8 * 1024 * 1024) throw new Error('担当範囲のJSONは8MBまでです');
        const source = JSON.parse(await file.text());
        if (source?.kind !== 'meldpaint.tasks' || source.schema_version !== 1 || !Array.isArray(source.tasks)) {
          throw new Error('Meld Paintの進行管理から書き出したJSONを選んでください');
        }
        if (exporting) {
          if (!Number.isSafeInteger(source.schedule_revision)) throw new Error('Paintの最新版の担当範囲を選択してください');
          const current_user = typeof getUsername === 'function' ? String(getUsername() || '').trim() : '';
          if (!await cfConfirm('「' + String(source.work_title || '').slice(0,64) + '」の担当範囲と照合し、予定をJSONに書き出しますか？ 担当者のアカウントIDが含まれます。')) return;
          const api = window.MeldexProductionApi;
          if (generation !== api.contextGeneration?.()) throw new Error('ワークスペースが変わりました');
          const result = await api.importPaintTasks({source, current_user, assign_local_to_self:true,
            export_schedule:true, prepare_dialog:MeldexExportSave.usesNativeSaveDialog?.() === true});
          if (generation !== api.contextGeneration?.()) throw new Error('ワークスペースが変わりました');
          await MeldexExportSave.saveText(JSON.stringify(result.schedule), {title:'Meldex予定-' + source.work_id,
            extension:'.json', dialogTitle:'Meld Paint用に予定を書き出す', paintTicket:result.paint_ticket});
          return;
        }
        const first = new Date();
        first.setHours(first.getHours() + 1, 0, 0, 0);
        const two = number => String(number).padStart(2, '0');
        const suggested = first.getFullYear() + '-' + two(first.getMonth() + 1) + '-' + two(first.getDate()) + ' ' + two(first.getHours()) + ':00';
        const start = await cfPrompt('担当範囲を並べる開始日時（YYYY-MM-DD HH:MM）', suggested);
        if (!start) return;
        const minutes = await cfPrompt('1件あたりの作業時間（分）', '60');
        if (!minutes) return;
        if (!/^\d{1,4}$/.test(minutes) || +minutes < 1 || +minutes > 1440) throw new Error('作業時間は1～1440分で指定してください');
        const current_user = typeof getUsername === 'function' ? String(getUsername() || '').trim() : '';
        const assign_local_to_self = !!current_user && source.tasks.some(task => !task?.account_id);
        const local = assign_local_to_self ? '単独利用時は、アカウントIDのない担当範囲を自分に割り当てます。' : '';
        if (!await cfConfirm('「' + String(source.work_title || '無題作品').slice(0, 64) + '」の担当範囲をこのワークスペースに取り込みますか？\n' +
          source.tasks.length + '件のうち、新しい担当範囲を ' + start + ' から各' + minutes + '分で並べます。共有時は担当者を照合できない項目を除きます。' + local)) return;
        if (generation !== window.MeldexProductionApi.contextGeneration?.()) throw new Error('ワークスペースが変わりました。取り込み先を確認してください');
        const result = await window.MeldexProductionApi.importPaintTasks({ source, start, minutes: +minutes, current_user, assign_local_to_self, date_history:true });
        rememberPaintDates(component, generation, current_user, result);
        if (result.created || result.updated) {
          window.MeldexProductionApi.invalidateReady();
          _pmRunCalendarToolbarAction(component, 'reload');
        }
        _pmStatus('担当範囲を' + result.created + '件追加しました。更新' + (result.updated || 0) + '件、登録済み' + result.existing + '件、担当者を確認できないため除外' + result.unmapped + '件', result.unmapped > 0);
      } catch (error) {
        _pmStatus(error instanceof SyntaxError ? '担当範囲のJSONを読み込めませんでした' : error?.message || '担当範囲を取り込めませんでした', true);
      }
    }, { once: true });
    input.click();
  }

  async function showPaintWorkspaceId() {
    const exchange = window.MeldPaintExchange;
    const generation = window.MeldexProductionApi.contextGeneration();
    try {
      const id = await exchange.workspaceId();
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Paintで使用できるワークスペースIDを確認できません');
      const message = 'Meld Paintの予定連携用ワークスペースID\n' + id
        + '\n\nPaintで対象作品を確認し、「連携フォルダーと同期…」でこのIDを入力してください。';
      if (!await cfConfirm(message, {okLabel:'IDをコピー',cancelLabel:'閉じる'})) return;
      if (id !== await exchange.workspaceId() || generation !== window.MeldexProductionApi.contextGeneration()
          || window.MeldexProductionUiAvailability?.current?.()?.blocked)
        throw new Error('ワークスペースが変わりました。もう一度確認してください');
      try { await navigator.clipboard.writeText(id); }
      catch { await cfPrompt('連携用ワークスペースIDを選択してコピーしてください', id); return; }
      _pmStatus('Meld Paintの予定連携用ワークスペースIDをコピーしました');
    } catch (error) { _pmStatus(error.message, true); }
  }

  async function syncPaintTasks(component) {
    const api = window.MeldexProductionApi;
    const generation = api.contextGeneration();
    const scope = window.MeldPaintExchange.scope();
    const valid = () => generation === api.contextGeneration() && scope === window.MeldPaintExchange.scope()
      && !window.MeldexProductionUiAvailability?.current?.()?.blocked;
    let saved = false, opened;
    try {
      const workspace = scope || await window.MeldPaintExchange.workspaceId();
      const channel = await window.MeldPaintExchange.connect('schedule', workspace, '', true);
      opened = channel;
      const source = channel.snapshot;
      await channel.review?.();
      const delta = Array.isArray(source.capabilities) && source.capabilities.includes('schedule-delta-v1');
      if (source.kind !== 'meldpaint.tasks' || !Array.isArray(source.tasks) || (!source.tasks.length && source.complete !== true)
          || !source.tasks.every(t => (delta && t?.timing === 'pending') || (t?.start && t?.end && Number.isInteger(t.order))))
        throw new Error('Paintで担当範囲と日程・順序を保存してください');
      if (!await cfConfirm('「' + source.work_title + '」（作品ID ' + source.work_id + '）の予定・担当範囲を同期しますか？\nワークスペースID　' + workspace + '\n'
        + ((delta ? source.schedule_scope === 'all' : source.complete === true) ? ' 一覧にない担当範囲の割り当てを解除します。' : '')
        + (delta ? ' 日時未定の担当に予定は作成しません。' : '')
        + ' 共有時はワークスペースのDropbox会員IDと役割も選択した連携フォルダへ書き出します。')) return;
      await channel.check();
      if (!valid()) throw new Error('同期先を確認してください');
      const current_user = typeof getUsername === 'function' ? getUsername() : '';
      const actuals = Array.isArray(source.capabilities) && source.capabilities.includes('task-actuals-v1')
        && window.MeldPaintExchange.capabilities?.includes('task-actuals-v1');
      const result = await api.importPaintTasks({source, current_user, exchange:true, date_history:true,
        ...(actuals ? {actuals_context:[workspace, source.work_id]} : {}),
        start:source.tasks[0]?.start?.slice(0,16).replace('T',' ') || '2000-01-01 00:00', minutes:60, assign_local_to_self:true});
      saved = true;
      if (!valid()) throw new Error('同期先が変わりました');
      rememberPaintDates(component, generation, current_user, result);
      if (result.created || result.updated) {
        api.invalidateReady();
        _pmRunCalendarToolbarAction(component, 'reload');
      }
      await channel.remember();
      const count = result.paint_actuals;
      const actualStatus = count ? ' 実績は終了済み' + count.finished + '件、開始のみ' + count.started + '件、終了のみ' + count.ended + '件。' : '';
      if (delta && !result.sync.tasks.length) {
        _pmStatus('担当範囲を確認しました。日時未定 ' + result.pending + '件。送信する予定はありません。' + actualStatus);
        return;
      }
      await channel.send('schedule',result.sync,valid);
      _pmStatus('予定を反映し、Paintに更新を依頼しました。担当者未確認 ' + result.unmapped + '件' + actualStatus, !!result.unmapped);
    } catch (error) {
      if (error.message?.includes('予定が両方で変更') && await cfConfirm(error.message + '\nPaintから最新版を再取得して比較しますか？')) {
        if (valid() && opened?.refresh) {
          try {
            const fresh = await opened.refresh();
            if (valid()) await cfConfirm('再取得した版 ' + fresh.revision + '（初回取得との比較）\n' +
              window.MeldPaintExchange.comparison('schedule', opened.snapshot, fresh) +
              '\n書き込みは中止しました。双方の内容を確認し、保存後に再同期してください。');
          } catch (readError) { _pmStatus(readError.message,true); }
          return;
        }
      }
      if (error.name !== 'AbortError' || saved) _pmStatus((saved ? 'Meldexには保存済みです。同期を再試行してください。' : '') + error.message,true);
    }
  }

  function rememberPaintDates(component, generation, current_user, result) {
    const api = window.MeldexProductionApi;
    if (!result.paint_history || generation !== api.contextGeneration?.() || typeof historyPush !== 'function') return;
    let ticket = result.paint_history;
    const restore = async () => {
      if (generation !== api.contextGeneration?.()) throw new Error('ワークスペースが変わりました');
      const restored = await api.importPaintTasks({paint_history:ticket, current_user});
      ticket = restored.paint_history;
      if (generation !== api.contextGeneration?.()) return;
      api.invalidateReady();
      _pmRunCalendarToolbarAction(component, 'reload');
    };
    historyPush('Meld Paintから反映した予定日時（Meldexのみ）', restore, restore, 'schedule:' + (component?.tabId || ''));
  }

  function _pmToolMenuItems() {
    const component = _pmFindCalendarComponent();
    if (!component) return [];
    const root = component.el;
    const rootStyle = root && typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
    if (!root?.isConnected || root.hidden || !root.getClientRects?.().length || rootStyle?.display === 'none' || rootStyle?.visibility === 'hidden') return [];
    const taskListSurface = component._surface === 'productionTasks';
    const writeAvailability = window.MeldexProductionUiAvailability?.current?.() || { blocked: false, reason: '' };
    const sheetDisplayReady = !!component._productionSheetDisplayReady?.();
    const activeKey = taskListSurface
      ? (component._productionActiveTabKey?.() || 'tasks')
      : 'calendar';
    const selectTab = key => {
      if (typeof component._selectProductionTab === 'function') return component._selectProductionTab(key);
      return component.setSurface?.(key === 'calendar' ? 'calendar' : 'productionTasks');
    };
    const items = taskListSurface ? [{
      id: 'production-calendar', label: 'カレンダーに戻る', icon: 'calendarDays',
      action: () => selectTab('calendar'),
    }] : [];
    PRODUCTION_SHEET_TABS.forEach(tab => {
      const active = activeKey === tab.key;
      items.push({
        id: tab.id,
        label: active ? `${tab.label}（表示中）` : tab.label,
        icon: tab.icon,
        active,
        disabled: active,
        action: () => selectTab(tab.key),
      });
    });
    // 取り込みAPIは本体のローカル保存先でのみ利用できる。
    if (!window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) items.push({
      id: 'production-import-meldpaint', label: 'Meld Paintの担当範囲を取り込む…', icon: 'download',
      disabled: !!writeAvailability.blocked,
      action: () => importPaintTasks(component),
    }, {
      id: 'production-export-meldpaint', label: 'Meld Paint用に予定を書き出す…', icon: 'upload',
      disabled: !!writeAvailability.blocked,
      action: () => importPaintTasks(component, true),
    }, {
      id: 'production-workspace-meldpaint', label: 'Meld Paintの連携用ワークスペースID…', icon: 'copy',
      disabled: !!writeAvailability.blocked || !window.MeldPaintExchange,
      action: showPaintWorkspaceId,
    }, {
      id: 'production-sync-meldpaint', label: 'Meld Paintと予定を同期…', icon: 'refreshCw',
      disabled: !!writeAvailability.blocked || !window.MeldPaintExchange,
      action: () => syncPaintTasks(component),
    });
    // 通常のカレンダー面ではシートと取り込みの入口だけに絞る。
    if (!taskListSurface) return items;
    items.push(
      {
        id: 'production-sheet-auto-fit', label: '列幅自動調整', icon: 'columns3',
        disabled: !sheetDisplayReady,
        action: () => _pmRunCalendarToolbarAction(component, 'sheetAutoFit'),
      },
      {
        id: 'production-sheet-column-display-order', label: '列の表示と順序', icon: 'listChecks',
        disabled: !sheetDisplayReady,
        action: () => _pmRunCalendarToolbarAction(component, 'sheetColumnDisplayOrder'),
      },
      {
        id: 'production-sheet-filter', label: 'フィルタ', icon: 'filter',
        disabled: !sheetDisplayReady,
        action: () => _pmRunCalendarToolbarAction(component, 'sheetFilter'),
      },
      {
        id: 'production-sheet-sort', label: '並び替え', icon: 'arrowUpDown',
        disabled: !sheetDisplayReady,
        action: () => _pmRunCalendarToolbarAction(component, 'sheetSort'),
      },
      {
        id: 'production-bulk-create', label: writeAvailability.blocked ? `タスクを一括作成（${writeAvailability.reason}）` : 'タスクを一括作成', icon: 'listPlus',
        disabled: writeAvailability.blocked,
        action: () => _pmRunCalendarToolbarAction(component, 'bulkCreateTasks'),
      },
      {
        // フル再計算エンジンはCloud（Dropboxモード）にも移植済み（production-management-ux-
        // improvement-plan-2026-08-04.md §4-1）。dropboxModeでも無効化しない。
        id: 'production-recalculate', label: '自動割り当て', icon: 'calculator',
        action: () => _pmRunCalendarToolbarAction(component, 'recalculate'),
      },
      {
        id: 'production-management', label: '制作設定', icon: 'settings2',
        action: () => _pmRunCalendarToolbarAction(component, 'productionManagement'),
      },
      {
        id: 'production-refresh', label: '再読み込み', icon: 'refreshCw',
        action: () => _pmRunCalendarToolbarAction(component, 'reload'),
      },
    );
    return items;
  }

  function _pmTaskPathFromEvent(ev) {
    const description = String(ev?.description || '');
    const match = description.match(/元シート:\s*([^\n\r]+)/);
    return match ? match[1].trim() : '';
  }

  // 通常操作から到達しないフォールバック実装だった gb-tool-calendar-production-panel.js
  // （MeldexProductionPanel）は削除済み（制作管理UX改善計画2026-08-04 §6-1）。実装は常に
  // gb-tool-calendar-production-sidebar.js（MeldexProductionSidebar）が担う。
  CalendarComponent.prototype._openProductionTaskEvent = function (ev) {
    const body = _pmOptionBody({ select: true });
    if (body && window.MeldexProductionSidebar?.openTaskEvent) {
      window.MeldexProductionSidebar.openTaskEvent(body, ev, this);
      return true;
    }
    const path = _pmTaskPathFromEvent(ev);
    if (path && typeof openPage === 'function') {
      openPage(ev?.title || '制作管理タスク', path);
      return true;
    }
    _pmStatus('制作管理タスクの元シートを開けませんでした', true);
    return false;
  };

  CalendarComponent.prototype._renderProductionManagementPanel = function (body, options = {}) {
    if (!body) return;
    if (window.MeldexProductionSidebar?.render) {
      window.MeldexProductionSidebar.render(body, { mode: options.mode || 'detail', component: this });
      return;
    }
    _pmStatus('制作管理パネルを初期化できませんでした', true);
  };

  CalendarComponent.prototype._showProductionManagementPanel = function (options = {}) {
    const body = _pmOptionBody({ select: options.select !== false });
    if (!body) {
      _pmStatus('制作管理パネルを表示できませんでした', true);
      return;
    }
    this._renderProductionManagementPanel(body, options);
  };

  window.openProductionTaskListSheet = async function () {
    if (!window.MeldexProductionApi?.summary || typeof selectDatabase !== 'function') {
      _pmStatus('タスクリストシートを開けませんでした', true);
      return;
    }
    try {
      const summary = await window.MeldexProductionApi.summary();
      const root = String(summary?.root || '').replace(/[\\/]+$/, '');
      if (!root) throw new Error('制作管理の場所を確認できませんでした');
      await selectDatabase(root + '/シート/タスクリスト', null, { fromExplorer: true });
    } catch (error) {
      _pmStatus(error?.message || 'タスクリストシートを開けませんでした', true);
    }
  };

  // 「メンバーを追加」（旧: openProductionStaffAddダイアログ）は正本『スタッフ管理シート』を
  // 開く導線へ変更した（制作管理UX改善計画2026-08-04 §6-1）。追加自体は開いたシート側の
  // 通常の行追加操作で行う。
  window.openProductionStaffRegistrySheet = async function () {
    if (!window.MeldexUserRegistry || typeof selectDatabase !== 'function') {
      _pmStatus('ユーザー管理シートを開けませんでした', true);
      return;
    }
    try {
      let config = await window.MeldexUserRegistry.getConfig();
      if (!config?.path && typeof window.MeldexUserRegistry.ensure === 'function') {
        const ensured = await window.MeldexUserRegistry.ensure();
        config = { path: ensured?.path || '' };
      }
      if (!config?.path) throw new Error('ユーザー管理シートの場所を確認できませんでした');
      await selectDatabase(config.path, null, { fromExplorer: true });
    } catch (error) {
      _pmStatus(error?.message || 'ユーザー管理シートを開けませんでした', true);
    }
  };

  document.addEventListener('meldex:detail-tab-switched', (event) => {
    if (event.detail?.tab !== 'calendar-production') return;
    if (window.__MeldexSuppressCalendarTabAutoRender) return;
    const component = _pmFindCalendarComponent();
    if (component && typeof component._showProductionManagementPanel === 'function') {
      // 復元時の遅延通知で、行を選んだ直後の詳細フォームを作り直さない。
      if (window.MeldexProductionSidebar?.hasSelectedTask?.(component)) return;
      component._showProductionManagementPanel({ select: false });
    }
  });

  window.MeldexProductionManagementActions = Object.freeze({
    toolMenuItems: _pmToolMenuItems,
    emptyStateCard: _pmEmptyStateCard,
  });
})();
