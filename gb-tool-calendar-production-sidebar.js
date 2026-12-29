/* gb-tool-calendar-production-sidebar.js: production task detail/template/unique-management-action sidebar */
(function() {
  'use strict';

  function openTopicResource(resource, entryPath) {
    const path = String(resource?.href || resource?.path || resource?.url || '').trim();
    const isChat = String(resource?.resourceType || '').includes('chat');
    if (isChat && resource?.homeHistoryPath !== undefined) {
      const historyPath = String(resource.homeHistoryPath || '').replace(/\\/g, '/');
      if (!/^_chat\/llm\/[^/]+\/[^/]+\.mel-chat$/.test(historyPath)
          || historyPath.split('/').some(part => part === '.' || part === '..')
          || typeof window.openSavedChat !== 'function') {
        if (typeof showStatus === 'function') showStatus('このチャットのホーム内の保存先を確認できません', true);
        return false;
      }
      const targetSessionId = historyPath.split('/').pop().slice(0, -9);
      const rightPanel = typeof document !== 'undefined' ? document.getElementById('right-panel') : null;
      const chatPane = typeof document !== 'undefined' ? document.getElementById('rp-chat') : null;
      const chatMessages = typeof document !== 'undefined' ? document.getElementById('chat-messages') : null;
      if (typeof _chatState !== 'undefined' && _chatState?.mode === 'llm' && _chatState?.sessionId === targetSessionId
          && !(typeof _chatStreaming !== 'undefined' && _chatStreaming)
          && rightPanel?.classList?.contains('open') && chatPane?.classList?.contains('active')
          && chatMessages?.isConnected) {
        return true;
      }
      return window.openSavedChat(historyPath);
    }
    if (isChat && /^_chat\/llm\//.test(path.replace(/\\/g, '/'))) {
      const sourceFolder = typeof _detectSourceFolderFromPath === 'function' ? _detectSourceFolderFromPath(entryPath) : '';
      if (!sourceFolder || typeof window.openSavedChat !== 'function') {
        if (typeof showStatus === 'function') showStatus('このチャットを保存したソースフォルダを確認できません', true);
        return false;
      }
      return window.openSavedChat(path, '', sourceFolder);
    }
    return window.MeldexSheetEntryAttachments?.openAttachment?.({
      path, name: path.split('/').pop(), kind: isChat ? 'chat' : 'note',
    }, entryPath);
  }

  const STATE = new WeakMap();
  const EVENT_REQUESTS = new WeakMap();
  let LAST_BODY = null;
  let SIDEBAR_ID_SEQ = 0;
  const MODES = [
    ['detail', '詳細', 'fileText'],
  ];
  // production-tasklist-redesign-plan-2026-07-15 3.2章: 大分類=作品そのものになったため、
  // レベル列は新規タスクリストシートの 中分類/小分類/詳細分類（旧: 単位レベル1/2/3）を指す。
  // バックエンド meldex_production_task_sheets.resolve_level_prop_names と同じ優先順位
  // （作品の階層ラベル > 新名 > 旧名）で、行が実際に持つキーを解決する。
  const NEW_LEVEL_NAMES = ['中分類', '小分類', '詳細分類'];
  const LEGACY_LEVEL_NAMES = ['単位レベル1', '単位レベル2', '単位レベル3'];
  // 作業対象/作業内容/作業規模は管理リストからのドロップダウンにする
  // （production-tasklist-redesign-plan-2026-07-15 5.2/6.2章）。キーは
  // gb-tool-calendar-production-task-view.js の MANAGED_LISTS のkeyと揃えている。
  // staff（担当者）は Phase 1〜3 では制作管理ローカルの旧スタッフリストを
  // 直接一覧表示していたが、制作管理フル統合（アカウント一元管理計画書
  // Phase 4、§5.9手順7-8）で正本『スタッフ管理シート」参照へ切り替えたため、
  // このテーブルからは外し、populateStaffManagedSelect() で個別に扱う。
  const MANAGED_SELECT_SHEETS = {
    targets: { sheet: '作業対象リスト' },
    contents: { sheet: '作業内容リスト' },
    scales: { sheet: '作業規模リスト' },
  };

  function api() {
    if (!window.MeldexProductionApi) throw new Error('制作管理APIを初期化できませんでした');
    return window.MeldexProductionApi;
  }

  function icon(name, size = 14) {
    const span = document.createElement('span');
    span.className = 'gb-production-sidebar-icon';
    if (typeof lucide === 'function') span.innerHTML = lucide(name, size);
    return span;
  }

  function status(message, error) {
    if (typeof showStatus === 'function') showStatus(message, !!error);
  }

  function prop(row, name) {
    return row?.properties?.[name] ?? '';
  }

  function workTitle(row) {
    return prop(row, '作品タイトル') || row?.name || prop(row, '作品タイトル_話数');
  }

  function componentFor(options = {}) {
    return options.component || window.MeldexCalendarOptionPanel?.findCalendarComponent?.() || null;
  }

  function optionBody(select = true) {
    return window.MeldexCalendarOptionPanel?.container?.('スケジュール', {
      tabId: 'calendar-production',
      select,
    }) || null;
  }

  function existingOptionBody() {
    if (LAST_BODY && LAST_BODY.isConnected !== false) return LAST_BODY;
    if (typeof document.getElementById !== 'function') return null;
    return document.getElementById('detail-tab-calendar-production')
      ?.querySelector?.('.cal-option-body') || null;
  }

  function openMobileProductionDrawer(body, title) {
    const drawer = window.MeldexCloudMobileSideDrawer;
    if (!body?.parentNode || !drawer?.isEnabled?.() || typeof drawer.openElement !== 'function') return false;
    return !!drawer.openElement(title || 'スケジュール', body, { kind: 'scheduler' });
  }

  function closeProductionOptionPanelIfOpen() {
    const productionTab = document.getElementById('detail-tab-calendar-production');
    if (!productionTab || productionTab.hidden) return;
    if (typeof GBTabs !== 'undefined' && typeof GBTabs.findPaneWithTab === 'function' && typeof GBTabs.closeTab === 'function') {
      const detailTab = GBTabs.findPaneWithTab('detail', '');
      if (detailTab) {
        if (typeof GBLayout !== 'undefined' && GBLayout.isFixedRailPane?.(detailTab.paneId)) {
          window.GBDockPopup?.close?.();
          return;
        }
        GBTabs.closeTab(detailTab.paneId, detailTab.tabId);
        return;
      }
    }
    const rightPanel = document.getElementById('right-panel');
    const activeRightTab = document.querySelector('.rp-tab.active')?.dataset?.rpTab;
    if (!rightPanel?.classList.contains('open') || activeRightTab !== 'detail') return;
    if (typeof toggleOptionPanel === 'function') toggleOptionPanel();
  }

  function emitUpdated(row, reason = 'task') {
    document.dispatchEvent(new CustomEvent('meldex:production-task-updated', { detail: { row, reason } }));
  }

  function rowIdentity(row) {
    return String(row?.path || row?.id || '').trim();
  }

  function isCurrentDetail(options, row) {
    const current = STATE.get(options.body);
    return !!current
      && current.revision === options.revision
      && rowIdentity(current.row) === rowIdentity(row);
  }

  function setDetailDirty(options, component, key, dirty, onClean) {
    const current = STATE.get(options.body);
    if (!current || current.revision !== options.revision) return;
    current[key] = !!dirty;
    current.detailDirty = !!(current.taskDetailDirty || current.classificationDirty);
    if (current.detailDirty) return;
    if (current.pendingRow) {
      const pendingRow = current.pendingRow;
      current.pendingRow = null;
      queueMicrotask(() => syncTask(pendingRow, component));
    } else if (typeof onClean === 'function') {
      onClean();
    }
  }

  function confirmDiscardUnsavedDetail(body, sameTarget, onConfirmed) {
    if (sameTarget) return true;
    const current = STATE.get(body);
    if (!current?.detailDirty) return true;
    // While a save request is in flight the edits are already being persisted, so
    // navigating away loses nothing; the save continuation guards with isCurrentDetail.
    if (current.saveInFlight) return true;
    const message = '編集中の変更があります。破棄して移動しますか？';
    if (typeof showConfirmDialog === 'function') {
      showConfirmDialog(message, () => onConfirmed?.());
      return false;
    }
    return typeof window.confirm === 'function' && window.confirm(message);
  }

  function runAfterDiscardConfirmation(body, sameTarget, action) {
    if (confirmDiscardUnsavedDetail(body, sameTarget, action)) action();
  }

  async function refreshProductionEvents(component) {
    if (!component || component._destroyed || typeof component._loadEvents !== 'function') return { ok: true, skipped: true };
    const result = await component._loadEvents();
    if (result?.ok === false) return result;
    if (component._surface === 'calendar' && typeof component._render === 'function') component._render();
    return result || { ok: true };
  }

  function nextEventRequest(body) {
    const next = (EVENT_REQUESTS.get(body) || 0) + 1;
    EVENT_REQUESTS.set(body, next);
    return next;
  }

  function button(label, iconName, handler, primary = false, writeAction = false) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'gb-production-sidebar-button' + (primary ? ' primary' : '');
    element.append(icon(iconName), document.createTextNode(label));
    element.addEventListener('click', handler);
    if (writeAction) window.MeldexProductionUiAvailability?.markWriteControl?.(element);
    return element;
  }

  function dateInputValue(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    return text.substring(0, 16);
  }

  function field(name, labelText, type, rawValue, helpText) {
    if (type === 'checkbox') {
      // 保護トグル（再計算ロック/担当者固定/シフト固定）は他の設定行と別レイアウト
      // （チェック+ラベルの横並び）にする（gb-check-help-row と同じ見た目にそろえる）。
      const row = document.createElement('div');
      row.className = 'gb-check-help-row gb-production-check-help-row';
      const label = document.createElement('label');
      label.className = 'gb-check gb-production-check';
      const control = document.createElement('input');
      control.type = 'checkbox';
      control.checked = String(rawValue || '').trim().toLowerCase() === 'true';
      control.dataset.propName = name;
      control.dataset.e2eId = 'gb-production-field-' + encodeURIComponent(name);
      const caption = document.createElement('span');
      caption.textContent = labelText;
      label.append(control, caption);
      row.appendChild(label);
      if (helpText) row.insertAdjacentHTML('beforeend', fieldHelp(helpText, {
        e2eId: 'gb-production-field-help-' + encodeURIComponent(name),
      }));
      return { label: row, value: () => (control.checked ? 'true' : 'false'), controls: [control] };
    }
    const label = document.createElement('label');
    label.className = 'gb-production-sidebar-field';
    const caption = document.createElement('span');
    caption.textContent = labelText;
    label.appendChild(caption);
    if (type === 'range') {
      const wrap = document.createElement('div');
      wrap.className = 'gb-production-sidebar-date-range';
      const parts = String(rawValue || '').split('|');
      const start = document.createElement('input');
      start.type = 'datetime-local';
      start.dataset.e2eId = 'gb-production-field-' + encodeURIComponent(name) + '-start';
      start.value = dateInputValue(parts[0]);
      start.setAttribute('aria-label', `${labelText} 開始`);
      const end = document.createElement('input');
      end.type = 'datetime-local';
      end.dataset.e2eId = 'gb-production-field-' + encodeURIComponent(name) + '-end';
      end.value = dateInputValue(parts[1]);
      end.setAttribute('aria-label', `${labelText} 終了`);
      wrap.append(start, end);
      label.appendChild(wrap);
      return {
        label,
        value: () => start.value && end.value ? `${start.value}|${end.value}` : (start.value || end.value),
        controls: [start, end],
      };
    }
    let control;
    if (type === 'textarea') control = document.createElement('textarea');
    else if (type === 'status') {
      control = document.createElement('select');
      ['未着手', '着手中', '確認待ち', '完了', '保留'].forEach(value => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value;
        control.appendChild(option);
      });
      if (rawValue && !Array.from(control.options).some(option => option.value === rawValue)) {
        const option = document.createElement('option');
        option.value = rawValue;
        option.textContent = rawValue;
        control.appendChild(option);
      }
    } else if (type === 'priority') {
      control = document.createElement('select');
      ['', '低', '通常', '高', '最優先'].forEach(priority => {
        const option = document.createElement('option');
        option.value = priority;
        option.textContent = priority || '未設定';
        control.appendChild(option);
      });
      if (rawValue && !Array.from(control.options).some(option => option.value === rawValue)) {
        const option = document.createElement('option');
        option.value = rawValue;
        option.textContent = rawValue;
        control.appendChild(option);
      }
    } else if (type === 'managed-select') {
      // 管理リスト（作業対象/作業内容/作業規模/スタッフ）からのドロップダウン。
      // 開いた時点でリストを非同期取得して選択肢を追加する（populateManagedSelect参照）。
      // 現在値は取得前でも選択肢として持たせておき、常に空選択もできるようにする。
      control = document.createElement('select');
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = '未設定';
      control.appendChild(blank);
      if (rawValue) {
        const option = document.createElement('option');
        option.value = rawValue;
        option.textContent = rawValue;
        control.appendChild(option);
      }
    } else {
      control = document.createElement('input');
      control.type = type;
      if (type === 'number') {
        const isHoursField = /時間/.test(name);
        control.step = isHoursField ? '0.25' : '1';
        if (name === '目標作業時間_値') control.min = '0.25';
        if (name === '対象数') control.min = '1';
      }
    }
    if (control.tagName === 'SELECT') control.className = 'gb-select ' + (type === 'status' || type === 'priority' ? 'gb-select-medium' : 'gb-select-column');
    control.value = type === 'datetime-local' ? dateInputValue(rawValue) : (rawValue || (type === 'color' ? '#569cd6' : ''));
    control.dataset.propName = name;
    control.dataset.e2eId = 'gb-production-field-' + encodeURIComponent(name);
    label.appendChild(control);
    return { label, value: () => control.value, controls: [control], selectEl: type === 'managed-select' ? control : null };
  }

  // 制作タスク実績時間・日次履歴計画（2026-08-15）Phase 1:
  // 予定作業時間・割当作業時間・実績作業時間の共通フォーマッター（MeldexProductionTimeFormatter）
  // を使用してユーザーの表示設定（時間・分 / 分 / 小数時間）を反映する。
  function formatScheduleHoursDisplay(raw) {
    if (window.MeldexProductionTimeFormatter?.formatDuration) {
      const sec = window.MeldexProductionTimeFormatter.parseToSeconds(raw);
      if (sec !== null && sec > 0) {
        return window.MeldexProductionTimeFormatter.formatDuration(sec);
      }
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return '';
    const rounded = Math.round(num * 10) / 10;
    return `${rounded}h`;
  }

  function formatScheduleRangeDisplay(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const [startRaw, endRaw] = text.split('|');
    const start = dateInputValue(startRaw).replace('T', ' ');
    const end = dateInputValue(endRaw).replace('T', ' ');
    if (!start && !end) return '';
    if (start && end) {
      const sameDay = start.slice(0, 10) === end.slice(0, 10);
      return sameDay ? `${start}〜${end.slice(11)}` : `${start}〜${end}`;
    }
    return start || end;
  }

  function readOnlyField(labelText, displayText, options = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'gb-production-sidebar-field gb-production-sidebar-readonly';
    wrap.dataset.e2eId = options.e2eId || '';
    const caption = document.createElement('span');
    caption.textContent = labelText;
    wrap.appendChild(caption);
    const value = document.createElement('div');
    value.className = 'gb-production-sidebar-readonly-value';
    value.textContent = displayText || '未設定';
    if (options.warning) {
      const warn = document.createElement('span');
      warn.className = 'gb-production-sidebar-readonly-warning';
      warn.textContent = '⚠';
      warn.title = options.warning;
      warn.setAttribute('aria-label', options.warning);
      value.appendChild(document.createTextNode(' '));
      value.appendChild(warn);
    }
    wrap.appendChild(value);
    return wrap;
  }

  // 選択肢が非同期で届く間もフィールドの識別子(DOM要素)は差し替えない。
  // 取得できたら既存のselect要素へoptionを追加するだけに留め、進行中の入力・
  // ダーティ判定・イベント登録済みの要素参照を壊さない。
  async function populateManagedSelect(selectEl, managedKey, options, row) {
    if (managedKey === 'staff') return populateStaffManagedSelect(selectEl, options, row);
    const info = MANAGED_SELECT_SHEETS[managedKey];
    if (!info || !selectEl) return;
    let rows;
    try {
      const data = await api().list(info.sheet, { limit: 1000 });
      rows = data?.rows || [];
    } catch (error) {
      console.warn('選択肢を読み込めませんでした: ' + info.sheet, error);
      return; // 現行のselect(現在値のみ)を維持する。呼び出し元でのテキスト入力化は行わない。
    }
    if (!isCurrentDetail(options, row) || !selectEl.isConnected) return; // 古い応答は破棄
    const existingByValue = new Map(Array.from(selectEl.options).map(option => [option.value, option]));
    rows.forEach(item => {
      const value = info.nameProp ? prop(item, info.nameProp) : (item.name || '');
      if (!value) return;
      const displayText = info.displayProp ? (prop(item, info.displayProp) || item.name || value) : value;
      const existing = existingByValue.get(value);
      if (existing) { existing.textContent = displayText; return; }
      const option = document.createElement('option');
      option.value = value;
      option.textContent = displayText;
      selectEl.appendChild(option);
      existingByValue.set(value, option);
    });
  }

  // 「担当者」は正本『スタッフ管理シート』（window.MeldexUserRegistry）から
  // 候補を取得する（アカウント一元管理計画書 Phase 4 §5.9手順7-8）。
  async function populateStaffManagedSelect(selectEl, options, row) {
    if (!selectEl) return;
    let staff;
    try {
      staff = await window.MeldexUserRegistry?.listStaff?.() || [];
    } catch (error) {
      console.warn('スタッフ候補を読み込めませんでした', error);
      return;
    }
    if (!isCurrentDetail(options, row) || !selectEl.isConnected) return; // 古い応答は破棄
    const existingByValue = new Map(Array.from(selectEl.options).map(option => [option.value, option]));
    staff.forEach(item => {
      const value = String(item?.user || '').trim();
      if (!value) return;
      const displayText = item.display || value;
      const existing = existingByValue.get(value);
      if (existing) { existing.textContent = displayText; return; }
      const option = document.createElement('option');
      option.value = value;
      option.textContent = displayText;
      selectEl.appendChild(option);
      existingByValue.set(value, option);
    });
  }

  function splitLevelLabels(text) {
    return String(text || '').split(/[,、]+/).map(part => part.trim()).filter(Boolean);
  }

  // 表示用ラベル(3段、新名で既定)。既存の呼び出し規約(作品ごとのworkMeta優先、無ければ
  // 行の階層ラベル、それも無ければ既定名)は変更しない。
  function classificationLabels(row, component) {
    const title = workTitle(row);
    const meta = component?._productionTaskState?.workMeta?.[title];
    const source = meta?.classification_labels || prop(row, '階層ラベル') || NEW_LEVEL_NAMES.join(',');
    const labels = Array.isArray(source) ? source : splitLevelLabels(source);
    return NEW_LEVEL_NAMES.map((fallback, index) => String(labels[index] || fallback).trim() || fallback);
  }

  // キー解決用の生ラベル配列（既定名で埋めない。3.2章のresolve_level_prop_namesと同じ
  // 優先順位で使うため、「作品が実際にカスタムラベルを設定しているか」を区別する必要がある）。
  function rawClassificationLabels(row, component) {
    const title = workTitle(row);
    const meta = component?._productionTaskState?.workMeta?.[title];
    if (Array.isArray(meta?.classification_labels) && meta.classification_labels.length) return meta.classification_labels;
    return splitLevelLabels(prop(row, '階層ラベル'));
  }

  function levelPropCandidates(customLabels, index) {
    const candidates = [];
    const custom = String(customLabels?.[index] || '').trim();
    if (custom) candidates.push(custom);
    if (NEW_LEVEL_NAMES[index]) candidates.push(NEW_LEVEL_NAMES[index]);
    if (LEGACY_LEVEL_NAMES[index]) candidates.push(LEGACY_LEVEL_NAMES[index]);
    return [...new Set(candidates)];
  }

  // 行が実際に持つキーを優先順位どおりに探す（表示にも保存先にも使う）。
  //
  // 行に既存データがあればそのキーをそのまま使う（新旧混在データへの後方互換）。無ければ
  // resolve_level_prop_names と同じ優先順位（作品固有の階層ラベル > 中分類/小分類/詳細分類 >
  // 単位レベルN）の先頭候補を使う。PATCH /production-management/entries は対象エントリが
  // 実際に属するシートの現行スキーマ（meldex_production_task_sheets.task_sheet_entry_schema。
  // 改名後の実プロパティ名を含む）に対して検証するため、ここで新名を書き込み先に選んでも
  // 「存在しない項目です」の400にはならない（2026-07-15 フェーズD1で解消。旧: 常に旧名
  // 単位レベルNへ固定して書き込む回避策だった）。
  function resolveLevelPropName(row, customLabels, index) {
    const candidates = levelPropCandidates(customLabels, index);
    const props = row?.properties || {};
    const existing = candidates.find(name => Object.prototype.hasOwnProperty.call(props, name));
    return existing || candidates[0] || '';
  }

  function classificationEditor(row, component, options) {
    const section = document.createElement('section');
    section.className = 'gb-production-classification-editor';
    const heading = document.createElement('div');
    heading.className = 'gb-production-sidebar-section-title';
    const title = document.createElement('strong');
    title.textContent = '分類名';
    const help = document.createElement('span');
    help.textContent = 'この作品だけに適用';
    heading.appendChild(title);
    // ここでの変更は表示ラベル(階層ラベル)のみで、シート自体の列名は変わらない
    // （production-tasklist-redesign-plan-2026-07-15 6章: 現状の制約として、埋め込みシート
    // 単体では「開いている作品のシート」を安全に特定できないため列名の実改名は行わない）。
    heading.insertAdjacentHTML('beforeend', ' ' + fieldHelp('ここで変更できるのは、この作品で使う分類の表示ラベルだけです。制作管理に必要な列の名前や種類は変更できません。'));
    heading.appendChild(help);
    const fieldControls = [];
    const controls = classificationLabels(row, component).map((value, index) => {
      const item = field(`level-label-${index + 1}`, `${index + 1}段目`, 'text', value);
      section.appendChild(item.label);
      fieldControls.push(...(item.controls || []));
      return item;
    });
    fieldControls.forEach(control => window.MeldexProductionUiAvailability?.markWriteControl?.(control));
    let initialValues = controls.map(item => String(item.value() ?? ''));
    const updateDirtyState = () => {
      const dirty = controls.some((item, index) => String(item.value() ?? '') !== initialValues[index]);
      setDetailDirty(options, component, 'classificationDirty', dirty);
    };
    section.addEventListener('input', updateDirtyState);
    section.addEventListener('change', updateDirtyState);
    const save = button('分類名を保存', 'save', async event => {
      const work = workTitle(row);
      if (!work) {
        status('作品が設定されていないため分類名を保存できません', true);
        return;
      }
      const control = event.currentTarget;
      control.disabled = true;
      fieldControls.forEach(item => { item.disabled = true; });
      const savingState = STATE.get(options.body);
      if (savingState) savingState.saveInFlight = true;
      try {
        const data = await api().list('作品リスト', { q: work, limit: 100 });
        const workRow = (data.rows || []).find(item => item.name === work || prop(item, '作品タイトル_話数') === work);
        if (!workRow) throw new Error('作品リストに対象の作品が見つかりません');
        const labels = controls.map(item => item.value().trim()).map((value, index) => value || NEW_LEVEL_NAMES[index]);
        await api().patchEntryWithHistory({
          sheet: '作品リスト', path: workRow.path, id: workRow.id,
          entry_revision: workRow.entry_revision,
          transport_revision: workRow.transport_revision,
          properties: { '階層数': '3', '階層ラベル': labels.join(',') },
        }, workRow, {
          label: '分類名を編集', scope: 'schedule:' + (component?.tabId || ''),
          onRestore: updated => {
            const restoredLabels = String(updated.properties?.['階層ラベル'] || '').split(',');
            if (component?._productionTaskState?.workMeta?.[work]) {
              component._productionTaskState.workMeta[work].classification_labels = restoredLabels;
            }
            emitUpdated(row, 'classification-labels'); syncTask(row, component);
          },
          onRefreshError: () => status('変更は保存しましたが、表示を更新できませんでした', true),
        });
        if (component?._productionTaskState?.workMeta?.[work]) {
          component._productionTaskState.workMeta[work].classification_labels = labels;
          component._productionTaskState.workMeta[work].classification_count = 3;
        }
        status('この作品の分類名を保存しました');
        initialValues = labels.slice();
        setDetailDirty(options, component, 'classificationDirty', false);
        emitUpdated(row, 'classification-labels');
      } catch (error) {
        status(error?.message || '分類名を保存できませんでした', true);
      } finally {
        control.disabled = false;
        fieldControls.forEach(item => { item.disabled = false; });
        if (savingState) savingState.saveInFlight = false;
      }
    }, false, true);
    save.dataset.e2eId = 'gb-production-classification-label-save';
    section.prepend(heading);
    section.appendChild(save);
    return section;
  }

  // 関連リソースのリンク解除。失敗したら原因つきで知らせ、一覧はそのまま残す。
  async function detachTopicResource(topicPath, topic, resources, index) {
    const next = (resources || []).filter((_value, resourceIndex) => resourceIndex !== index);
    try {
      const result = await apiFetch(topicPath, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, silentError: true, body: JSON.stringify({
        mutationId: 'production-resource-detach-' + Date.now() + '-' + index,
        baseRevision: topic?.revision,
        changes: { resources: next },
      }) });
      if (result && result.ok === false) throw new Error(result.message || result.error || '');
      return true;
    } catch (error) {
      const detail = String(error?.userMessage || error?.message || '').trim();
      if (typeof showStatus === 'function') {
        showStatus(detail ? 'リンクを解除できませんでした: ' + detail : 'リンクを解除できませんでした', true);
      }
      return false;
    }
  }

  // 画像本体をグローバルの履歴に積み続けない。現在のチャットの直近の添付だけを保持する。
  let paintDraft = null;
  function rememberPaintDraft(attachment, file, generation, scope) {
    if (typeof historyPush !== 'function' || !attachment?.uploaded || typeof _chatSessionGen === 'undefined') return;
    const id = attachment.id;
    const session = _chatSessionGen;
    const chat = _chatState.sessionId;
    paintDraft = { id, file, attachment };
    let expired = false;
    const unavailable = () => {
      expired = true;
      if (paintDraft?.id === id) paintDraft = null;
      return {historyWarning:'チャットの下書きが変更されたため、画像の履歴をスキップしました'};
    };
    const current = () => !expired && paintDraft?.id === id && session === _chatSessionGen && chat === _chatState.sessionId
      && generation === window.MeldexProductionApi?.contextGeneration?.()
      && !window.MeldexProductionUiAvailability?.current?.()?.blocked;
    const undo = () => {
      const index = current() ? _chatState.pendingAttachments?.indexOf(paintDraft.attachment) : -1;
      if (!(index >= 0)) return unavailable();
      _chatCleanupUploadedAttachments(_chatState.pendingAttachments.splice(index, 1));
      _renderChatAttachments();
    };
    const redo = async () => {
      if (!current() || !paintDraft.attachment.canceled) return unavailable();
      const next = await _chatUploadAttachment(paintDraft.file);
      if (!next || !await next.uploadPromise || !current()) {
        const index = _chatState.pendingAttachments?.indexOf(next);
        if (index >= 0) {
          _chatCleanupUploadedAttachments(_chatState.pendingAttachments.splice(index, 1));
          _renderChatAttachments();
        }
        throw new Error('下書きに画像を戻せませんでした');
      }
      paintDraft.attachment = next;
    };
    historyPush('Meld Paintの統合縮小画像を下書きに添付', undo, redo, scope);
  }

  // タスクシートの値は編集可能。許可した形式の原稿IDだけをアプリに渡す。
  function paintTaskButton(row, preview, resources = [], entryPath = '') {
    const link = String(row?.properties?.['Meld Paintリンク'] || '');
    if (!/^meldpaint:\/\/open\?protocol_v=2&work_id=[A-Za-z0-9_-]{1,128}&page_id=[A-Za-z0-9_-]{1,128}&panel_id=[A-Za-z0-9_-]{0,128}&file_layer_id=[A-Za-z0-9_-]{0,128}$/.test(link)) return null;
    const fileId = link.split('file_layer_id=')[1];
    if (fileId && !(/^[1-9]\d{0,9}$/.test(fileId) && +fileId <= 4294967295 || /^part-[\w-]{1,123}$/.test(fileId))) return null;
    const key = row.properties['作成キー'];
    const page = link.split('&page_id=')[1].split('&')[0];
    const fixed = row.properties['Meld Paint固定ページID'];
    const prefix = 'meldpaint:' + link.split('&work_id=')[1].split('&')[0] + ':';
    if (key && (!key.startsWith(prefix) || (fixed ? page !== 'id-' + fixed : !key.startsWith(prefix + page + ':')))) return null;
    const generation = window.MeldexProductionApi?.contextGeneration?.();
    const valid = () => generation === window.MeldexProductionApi?.contextGeneration?.()
      && control.isConnected !== false && !window.MeldexProductionUiAvailability?.current?.()?.blocked;
    const scope = 'schedule:' + (componentFor()?.tabId || '');
    const control = button(preview ? '統合縮小画像を取得' : '担当ファイルを開く', preview ? 'image' : 'externalLink', async () => {
      if (control.disabled || !valid()) return;
      try {
        if (!preview) {
          if (window.MeldPaintExchange?.launch) window.MeldPaintExchange.launch(link);
          else window.location.assign(link);
          return;
        }
        const originalSession = typeof _chatSessionGen === 'undefined' ? null : _chatSessionGen;
        const sameTask = () => valid() && link === row.properties['Meld Paintリンク']
          && key === row.properties['作成キー'] && (originalSession === null || originalSession === _chatSessionGen);
        control.disabled = true;
        const scale = await cfPrompt('ページの統合画像の縮小率（％）', '12.5');
        if (!scale) return;
        if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(scale) || +scale < 0.1 || +scale > 100) {
          status('縮小率は0.1～100％の範囲で指定してください', true);
          return;
        }
        if (!sameTask()) throw new Error('タスクと編集権限を確認してください');
        const image = await window.MeldPaintExchange?.preview(link,scale,sameTask);
        if (!sameTask()) return;
        if (image) {
          const chats = resources.filter(r => String(r?.resourceType || '').includes('chat'));
          if (!chats.length) throw new Error('先に関連チャットを作成してください');
          const choice = chats.length === 1 ? '1' : await cfPrompt('添付するチャットの番号を指定してください。\n'
            + chats.map((r,i) => (i+1) + ' ' + (r.label || r.title || 'チャット')).join('\n'), '1');
          if (!choice || !sameTask()) return;
          const chat = chats[Number(choice)-1];
          if (!chat) throw new Error('チャットの番号を確認してください');
          const path = String(chat.homeHistoryPath ?? chat.href ?? chat.path ?? '').replace(/\\/g,'/');
          if (!/^_chat\/llm\/[^/]+\/[^/]+\.mel-chat$/.test(path) || path.split('/').includes('..')
              || !await openTopicResource(chat,entryPath) || generation !== window.MeldexProductionApi?.contextGeneration?.()
              || window.MeldexProductionUiAvailability?.current?.()?.blocked
              || typeof _chatState === 'undefined' || _chatState.sessionId !== path.split('/').pop().slice(0,-9)
              || typeof _chatUploadAttachment !== 'function'
              || (_chatState.pendingAttachments || []).some(a => (a.file?.name || a.name) === image.name))
            throw new Error('関連チャットを確認できないため添付を中止しました');
          const attachment = await _chatUploadAttachment(image);
          if (!attachment) throw new Error('画像を添付できませんでした');
          if (attachment.uploadPromise && !await attachment.uploadPromise) return;
          if (attachment.uploaded && !_chatState.pendingAttachments?.includes(attachment)) return;
          rememberPaintDraft(attachment, image, generation, scope);
          status('統合画像をチャットの下書きに添付しました。内容を確認してください。');
          return;
        }
        const url = link + '&preview_percent=' + scale;
        if (window.MeldPaintExchange?.launch) window.MeldPaintExchange.launch(url);
        else window.location.assign(url);
        status('Meld Paintで画像のコピーを承認してから、チャットに貼り付けてください。');
      } catch (error) {
        status(error.message || 'Meld Paintでリンクを開けません。アプリの起動と連携設定を確認してください。', true);
      } finally { control.disabled = false; }
    });
    control.dataset.e2eId = preview ? 'gb-production-paint-preview' : 'gb-production-paint-open';
    control.dataset.gbTooltip = preview ? 'Meld Paintで原稿を確認して統合縮小画像をコピーします。自動送信は行いません。' : 'Meld Paintでこの担当範囲の原稿を開きます。';
    return control;
  }

  function taskTopicResources(row) {
    const host = document.createElement('section');
    host.className = 'gb-production-task-topic-resources';
    host.dataset.e2eId = 'gb-production-task-topic-resources';
    host.dataset.state = 'loading';
    host.setAttribute('aria-busy', 'true');
    host.setAttribute('aria-label', 'タスクのノートとチャット');
    const state = document.createElement('p');
    state.className = 'gb-production-sidebar-readonly-value';
    state.setAttribute('role', 'status');
    state.textContent = 'リンク済みノートとチャットを読み込み中…';
    host.appendChild(state);
    const entryPath = String(row?.path || '').trim();
    let loadSeq = 0;
    const pendingCreation = new Map();
    const retryButton = (failed = false) => {
      const retry = document.createElement('button');
      retry.type = 'button'; retry.className = 'gb-btn gb-btn-sm'; retry.textContent = failed ? '再試行' : '再読み込み';
      retry.dataset.e2eId = 'gb-production-topic-retry';
      retry.addEventListener('click', async () => { retry.disabled = true; await render(); });
      return retry;
    };
    const render = async () => {
      const seq = ++loadSeq;
      host.dataset.state = 'loading';
      host.setAttribute('aria-busy', 'true');
      if (!entryPath || typeof apiFetch !== 'function') {
        host.dataset.state = 'error';
        host.setAttribute('aria-busy', 'false');
        state.textContent = 'このタスクの関連リソースを読み込めませんでした';
        return;
      }
      try {
        const data = await apiFetch('/entity?path=' + encodeURIComponent(entryPath), { silentError: true });
        if (seq !== loadSeq || !host.isConnected) return;
        const topicRef = data?.topicRef || data?.frontmatter?.topicRef || row?.topicRef || null;
        if (!topicRef?.sourceId || !topicRef?.topicId) throw new Error('タスクのTopicRefを確認できませんでした');
        host.dataset.topicSourceId = String(topicRef.sourceId);
        host.dataset.topicId = String(topicRef.topicId);
        const topicPath = '/topic-stores/' + encodeURIComponent(topicRef.sourceId)
          + '/topics/' + encodeURIComponent(topicRef.topicId);
        const topicData = await apiFetch(topicPath, { silentError: true });
        const topic = topicData?.topic || topicData?.record;
        if (!topic) throw new Error('関連リソースの正本を読み込めませんでした');
        const availability = window.MeldexProductionUiAvailability?.current?.() || {};
        const resources = Array.isArray(topic.resources) ? topic.resources : [];
        host.dataset.state = resources.length ? 'ready' : 'empty';
        host.setAttribute('aria-busy', 'false');
        const heading = document.createElement('strong');
        heading.textContent = '関連ノート・チャット';
        const list = document.createElement('ul');
        list.className = 'gb-production-topic-resource-list';
        if (!resources.length) {
          const empty = document.createElement('li');
          empty.className = 'gb-production-topic-resource-empty';
          empty.textContent = '関連リソースはまだありません';
          list.appendChild(empty);
        }
        resources.forEach((resource, index) => {
          const item = document.createElement('li');
          const link = document.createElement('button');
          link.type = 'button'; link.className = 'gb-production-topic-resource-open';
          const href = String(resource?.href || resource?.path || resource?.url || '').trim();
          link.textContent = String(resource?.label || resource?.title || href || '関連リソース');
          link.dataset.e2eId = 'gb-production-topic-resource-open';
          link.dataset.resourcePath = href;
          link.addEventListener('click', () => openTopicResource(resource, entryPath));
          const detach = document.createElement('button');
          detach.type = 'button'; detach.textContent = 'リンク解除'; detach.disabled = !!availability.blocked;
          detach.dataset.e2eId = 'gb-production-topic-resource-detach';
          detach.dataset.resourcePath = href;
          detach.addEventListener('click', async () => {
            detach.disabled = true;
            const detached = await detachTopicResource(topicPath, topic, resources, index);
            if (detached) render();
            else if (detach.isConnected) detach.disabled = !!availability.blocked;
          });
          item.append(link, detach); list.appendChild(item);
        });
        const actions = document.createElement('div');
        actions.className = 'gb-production-topic-resource-actions';
        // 追加の時にダイアログを出さない（OSの入力ダイアログは使わない）。既定の名前で作り、名前は開いた先で変える。
        const createResource = async (kind, defaultLabel) => {
          const label = defaultLabel;
          const key = kind + '\0' + String(label);
          const mutationId = pendingCreation.get(key)
            || `production-resource-create-${kind}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
          pendingCreation.set(key, mutationId);
          await apiFetch('/production-management/topic-resources/create', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, silentError: true,
            body: JSON.stringify({ topicRef, type: kind, label: String(label).trim() || defaultLabel, mutation_id: mutationId }),
          });
          pendingCreation.delete(key);
          await render();
        };
        [['note', '新規ノート'], ['chat', '新規チャット']].forEach(([kind, label]) => {
          const button = document.createElement('button');
          button.type = 'button'; button.textContent = label; button.disabled = !!availability.blocked;
          button.dataset.e2eId = `gb-production-topic-create-${kind}`;
          button.addEventListener('click', () => createResource(kind, label).catch(error => {
            if (typeof showStatus === 'function') showStatus(error?.message || `${label}を作成できませんでした`, true);
          }));
          actions.appendChild(button);
        });
        const preview = paintTaskButton(row, true, resources, entryPath);
        if (preview) actions.appendChild(preview);
        actions.appendChild(retryButton());
        host.replaceChildren(heading, list, actions);
      } catch (error) {
        if (seq !== loadSeq || !host.isConnected) return;
        host.dataset.state = 'error';
        host.setAttribute('aria-busy', 'false');
        host.replaceChildren(state, retryButton(true));
        state.textContent = '関連ノート・チャットを読み込めませんでした。再試行してください。';
        state.title = error?.message || '';
      }
    };
    queueMicrotask(render);
    return host;
  }

  function taskDetail(content, row, options) {
    content.replaceChildren();
    if (!row) {
      const empty = document.createElement('div');
      empty.className = 'gb-production-sidebar-empty';
      empty.append(icon('mousePointerClick', 22));
      const title = document.createElement('strong');
      title.textContent = 'タスクを選択してください';
      const description = document.createElement('p');
      description.textContent = 'カレンダー上の制作予定を選ぶと詳細を編集できます。';
      empty.append(title, description);
      content.appendChild(empty);
      return;
    }
    const component = componentFor(options);
    const header = document.createElement('div');
    header.className = 'gb-production-sidebar-detail-header';
    const heading = document.createElement('strong');
    heading.textContent = row.name || '制作タスク';
    const work = document.createElement('span');
    work.textContent = workTitle(row) || '作品未設定';
    header.append(heading, work);
    const form = document.createElement('form');
    form.className = 'gb-production-sidebar-form';
    form.dataset.e2eId = 'gb-production-task-detail-form';
    const controls = new Map();
    const fieldControls = [];
    const managedSelectQueue = []; // { item, managedKey } — 開いた後に非同期で選択肢を補う
    const buildField = (name, label, type, managedKey, rawValueOverride, helpText) => {
      const rawValue = rawValueOverride !== undefined ? rawValueOverride : prop(row, name);
      const item = field(name, label, type, rawValue, helpText);
      controls.set(name, item);
      form.appendChild(item.label);
      fieldControls.push(...(item.controls || []));
      if (managedKey && item.selectEl) managedSelectQueue.push({ item, managedKey });
      return item;
    };
    if (prop(row, 'Meld Paint順序')) form.appendChild(readOnlyField('Meld Paint順序', prop(row, 'Meld Paint順序')));
    buildField('状況', '状況', 'status');
    buildField('担当者', '担当者', 'managed-select', 'staff');
    // レベル欄: resolveLevelPropName() が行の実データキー（無ければ優先順位の先頭候補）を
    // 解決し、表示・保存先の両方にそのキーを使う。
    const displayLevelLabels = classificationLabels(row, component);
    const rawLevelLabels = rawClassificationLabels(row, component);
    displayLevelLabels.forEach((labelText, index) => {
      const levelName = resolveLevelPropName(row, rawLevelLabels, index);
      buildField(levelName, labelText, 'text');
    });
    buildField('作業対象リスト', '作業対象', 'managed-select', 'targets');
    buildField('作業内容リスト', '作業内容', 'managed-select', 'contents');
    buildField('作業規模リスト', '作業規模', 'managed-select', 'scales');
    buildField('対象数', '対象数', 'number');
    // 制作管理UX改善計画（2026-08-04）§6-2: 予定（作業予定日時＋作業予定時間）と目標時間は
    // 再計算エンジン・同期フックが更新する自動列のため読み取り専用表示にする（編集フォームの
    // controls/changedProperties には含めない＝保存対象外）。
    const scheduleReason = prop(row, 'シフト割当不能理由');
    const scheduleText = [
      formatScheduleRangeDisplay(prop(row, '作業予定日時')),
      formatScheduleHoursDisplay(prop(row, '作業予定時間')) ? `（${formatScheduleHoursDisplay(prop(row, '作業予定時間'))}）` : '',
    ].filter(Boolean).join(' ');
    form.appendChild(readOnlyField('割当作業時間', scheduleText, {
      e2eId: 'gb-production-task-detail-schedule',
      warning: scheduleReason ? `シフト割当不能: ${scheduleReason}` : '',
    }));
    form.appendChild(readOnlyField('予定作業時間', formatScheduleHoursDisplay(prop(row, '目標作業時間_値')), {
      e2eId: 'gb-production-task-detail-target-hours',
    }));
    buildField('優先度', '優先度', 'priority');
    buildField('対象色', '色', 'color');
    form.appendChild(readOnlyField(
      '実績作業時間',
      formatScheduleHoursDisplay(prop(row, '作業時間_実績') || prop(row, '実績作業時間')),
      { e2eId: 'gb-production-task-detail-actual-hours' },
    ));
    buildField('開始日時', '開始日時', 'datetime-local');
    buildField('完了日時', '完了日時', 'datetime-local');
    buildField('備考', '備考', 'textarea');
    // 保護トグル（再計算ロック/担当者固定/シフト固定）。カレンダー上のドラッグ移動・
    // リサイズ（§6-4）は書き戻し時に「シフト固定」を自動付与する。
    buildField('再計算ロック', '再計算ロック', 'checkbox', null, undefined, 'オンにすると、このタスクは自動割り当てで動かなくなります');
    buildField('担当者固定', '担当者固定', 'checkbox', null, undefined, 'オンにすると、自動割り当てでも担当者が変わりません');
    buildField('シフト固定', 'シフト固定', 'checkbox', null, undefined, 'オンにすると、この予定日時は自動割り当てで動かなくなります');
    const hierarchy = window.MeldexProductionTaskHierarchyUi?.create?.({
      parentValue: prop(row, '親タスクID'),
      checklistValue: prop(row, 'チェックリスト'),
      rowId: row.id,
      scopePath: row.path,
      onChange: () => form.dispatchEvent(new Event('change', { bubbles: true })),
    });
    if (hierarchy) {
      controls.set('親タスクID', hierarchy.parentControl);
      controls.set('チェックリスト', hierarchy.checklistControl);
      form.appendChild(hierarchy.root);
      fieldControls.push(...hierarchy.parentControl.controls, ...hierarchy.checklistInputs());
    }
    fieldControls.forEach(control => window.MeldexProductionUiAvailability?.markWriteControl?.(control));
    const initialValues = new Map(Array.from(controls, ([name, item]) => [name, String(item.value() ?? '')]));
    managedSelectQueue.forEach(({ item, managedKey }) => {
      populateManagedSelect(item.selectEl, managedKey, options, row);
    });
    const changedProperties = () => {
      const properties = {};
      controls.forEach((item, name) => {
        const next = String(item.value() ?? '');
        if (next !== initialValues.get(name)) properties[name] = next;
      });
      return properties;
    };
    const updateDirtyState = () => {
      setDetailDirty(options, component, 'taskDetailDirty', Object.keys(changedProperties()).length > 0);
    };
    form.addEventListener('input', updateDirtyState);
    form.addEventListener('change', updateDirtyState);
    const actions = document.createElement('div');
    actions.className = 'gb-production-sidebar-actions';
    const save = button('変更を保存', 'save', () => {}, true, true);
    save.type = 'submit';
    save.dataset.e2eId = 'gb-production-task-detail-save';
    const source = button('元シートを開く', 'externalLink', () => {
      if (row.path && typeof openPage === 'function') openPage(row.name || '制作タスク', row.path);
    });
    const snapshotBtn = button('日次記録', 'calendar', () => {
      if (window.MeldexProductionDailySnapshotPanel && typeof window.MeldexProductionDailySnapshotPanel.open === 'function') {
        window.MeldexProductionDailySnapshotPanel.open({ taskRow: row });
      }
    });
    snapshotBtn.dataset.e2eId = 'gb-production-open-daily-snapshot';
    actions.append(save, source, snapshotBtn);
    const openPaint = paintTaskButton(row, false);
    if (openPaint) actions.appendChild(openPaint);
    const collaboration = document.createElement('div');
    collaboration.className = 'gb-production-sidebar-actions gb-production-collaboration-actions';
    collaboration.setAttribute('role', 'group');
    collaboration.setAttribute('aria-label', 'タスクについて相談・確認');
    const collaborationFeedback = document.createElement('div');
    collaborationFeedback.className = 'gb-production-collaboration-feedback';
    collaborationFeedback.dataset.e2eId = 'gb-production-task-collaboration-feedback';
    collaborationFeedback.setAttribute('role', 'alert');
    collaborationFeedback.hidden = true;
    const runCollaboration = async (control, failureMessage, callback) => {
      if (control.dataset.busy === 'true') return;
      collaborationFeedback.hidden = true;
      collaborationFeedback.textContent = '';
      control.dataset.busy = 'true';
      control.disabled = true;
      control.setAttribute('aria-busy', 'true');
      try { await callback(); }
      catch (error) {
        const message = error?.message || failureMessage;
        collaborationFeedback.textContent = message;
        collaborationFeedback.hidden = false;
        status(message, true);
      }
      finally {
        control.dataset.busy = 'false';
        control.disabled = false;
        control.setAttribute('aria-busy', 'false');
      }
    };
    const annotation = button('アノテート', 'squarePen', () => runCollaboration(annotation, 'このタスクのアノテートを開けません', async () => {
      if (!row.path || typeof openPage !== 'function' || typeof openRightPanelTab !== 'function') throw new Error('このタスクのアノテートを開けません');
      await openPage(row.name || '制作タスク', row.path);
      openRightPanelTab('annotation', { surface: 'main' });
      const annotationOpened = document.getElementById('right-panel')?.classList.contains('open')
        || (window.GBDockPopup?.isOpen?.() && window.GBDockPopup.getCurrentPopupTarget?.()?.tabType === 'annotation')
        || (typeof GBTabs !== 'undefined' && !!GBTabs.findPaneWithTab?.('annotation', ''));
      if (annotationOpened) {
        document.dispatchEvent(new CustomEvent('meldex:production-collaboration-handoff', {
          detail: { kind: 'annotation', path: row.path },
        }));
        status('このタスクのアノテートを開きました');
      } else throw new Error('このタスクのアノテートを開けません');
    }));
    annotation.dataset.e2eId = 'gb-production-task-collaboration-annotation';
    annotation.dataset.gbTooltip = 'このタスクのアノテートを開きます';
    const notifications = button('通知', 'bell', () => runCollaboration(notifications, '通知を確認できません', async () => {
      const calendar = componentFor(options);
      if (typeof calendar?._checkAlarms !== 'function') throw new Error('通知を確認できません');
      await calendar._checkAlarms({ throwOnError: true });
      status('現在の通知を確認しました');
    }));
    notifications.dataset.e2eId = 'gb-production-task-collaboration-notifications';
    notifications.dataset.gbTooltip = '現在の通知を確認します';
    collaboration.append(annotation, notifications, collaborationFeedback);
    form.appendChild(actions);
    form.appendChild(collaboration);
    window.MeldexProductionUiAvailability?.markWriteForm?.(form);
    const setFormBusy = busy => {
      fieldControls.forEach(control => { control.disabled = busy; });
      hierarchy?.setBusy?.(busy);
      save.disabled = busy;
      source.disabled = busy;
    };
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (window.MeldexProductionUiAvailability?.ensureWritable?.() === false) return;
      form.querySelector(':scope > [data-e2e-id="gb-production-task-detail-error"]')?.remove();
      const properties = changedProperties();
      if (!Object.keys(properties).length) {
        status('変更はありません');
        return;
      }
      setFormBusy(true);
      const savingState = STATE.get(options.body);
      if (savingState) savingState.saveInFlight = true;
      try {
        const result = await api().patchEntryWithHistory({
          sheet: 'タスクリスト', path: row.path, id: row.id,
          expectedModified: row.modified || '',
          entry_revision: row.entry_revision,
          transport_revision: row.transport_revision,
          properties,
        }, row, {
          label: 'タスクを編集', scope: 'schedule:' + (component?.tabId || ''),
          onRestore: updated => { emitUpdated(updated); syncTask(updated, component); },
          onRefreshError: () => status('変更は保存しましたが、表示を更新できませんでした', true),
        });
        const updated = result.row || row;
        status('タスクを保存しました');
        emitUpdated(updated);
        setFormBusy(false);
        // Apply the save result (and clear taskDetailDirty) before awaiting the calendar
        // reload below, which can take several seconds. Otherwise a classification-name
        // save that finishes first sees taskDetailDirty still true and cannot flush a
        // pending external update, which then gets silently dropped once this handler
        // resumes (see setDetailDirty's single pendingRow-apply path).
        if (isCurrentDetail(options, row)) {
          const current = STATE.get(options.body);
          current.row = updated;
          setDetailDirty(options, component, 'taskDetailDirty', false, () => taskDetail(content, updated, options));
        }
        let refreshFailed = false;
        try {
          const refreshResult = await refreshProductionEvents(component);
          refreshFailed = refreshResult?.ok === false;
        } catch (_error) {
          refreshFailed = true;
        }
        if (refreshFailed) {
          status('タスクは保存しましたが、カレンダーを再読み込みできませんでした。カレンダーを再読み込みしてください', true);
        }
      } catch (error) {
        setFormBusy(false);
        const translated = window.MeldexErrorMessages?.translate?.(error, { path: row.path });
        const reason = String(error?.userMessage || (translated?.matched
          ? [translated.message, translated.action].filter(Boolean).join(' ') : error?.message)
          || '保存先を確認して再試行してください。')
          .replace(/^\s*HTTP\s+\d{3}\s*:?\s*/i, '');
        const message = 'タスクを保存できませんでした。入力はそのままです。 ' + reason;
        const feedback = window.GBUI.createInlineError(message);
        feedback.dataset.e2eId = 'gb-production-task-detail-error';
        feedback.title = String(error?.message || '');
        form.insertBefore(feedback, actions);
        feedback.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        status(message, true);
      } finally {
        if (savingState) savingState.saveInFlight = false;
      }
    });
    content.append(header, form, taskTopicResources(row), classificationEditor(row, component, options));
  }

  function buildShell(body, state, options) {
    body.replaceChildren();
    const shell = document.createElement('div');
    shell.className = 'gb-production-sidebar';
    state.sidebarDomId = state.sidebarDomId || `gb-production-sidebar-${++SIDEBAR_ID_SEQ}`;
    const panelId = `${state.sidebarDomId}-panel`;
    const entrances = document.createElement('div');
    entrances.className = 'gb-production-sidebar-entrances';
    entrances.setAttribute('role', 'group');
    entrances.setAttribute('aria-label', '制作管理の主要操作');
    const project = button('プロジェクト', 'folderKanban', () => {
      runAfterDiscardConfirmation(body, false, () => options.component?._selectProductionTab?.('works'));
    });
    project.dataset.e2eId = 'gb-production-sidebar-open-projects';
    const settings = button('制作設定', 'settings2', () => {
      window.MeldexProductionSettingsDialog?.open?.({ trigger: settings, component: options.component });
    });
    settings.dataset.e2eId = 'gb-production-sidebar-open-settings';
    const allocation = button('自動割り当て', 'calculator', () => {
      const selectedTaskPaths = state.row?.path ? [state.row.path] : [];
      window.MeldexSchedulerUi?.openAutoAllocation?.({ selectedTaskPaths });
    });
    allocation.dataset.e2eId = 'gb-production-sidebar-open-allocation';
    entrances.append(project, settings, allocation);
    const content = document.createElement('div');
    content.className = 'gb-production-sidebar-content';
    content.id = panelId;
    content.setAttribute('aria-label', '選択中の制作タスク');
    shell.append(entrances, content);
    body.appendChild(shell);
    return content;
  }

  function taskListSurfaceNotice(content) {
    const notice = document.createElement('div');
    notice.className = 'gb-production-task-list-sidebar-note';
    notice.dataset.e2eId = 'gb-production-task-list-sidebar-note';
    const title = document.createElement('strong');
    title.innerHTML = 'タスクリストは表で編集します ' + fieldHelp(
      'タスク詳細は、カレンダー上の制作予定を選んだときだけ表示されます。',
      { e2eId: 'gb-production-task-list-sidebar-help' },
    );
    notice.append(title);
    content.appendChild(notice);
  }

  function render(body, options = {}) {
    if (!body) return;
    LAST_BODY = body;
    const eventRequestId = Number(options.eventRequestId || 0);
    if (eventRequestId) {
      if (EVENT_REQUESTS.get(body) !== eventRequestId) return;
    } else {
      nextEventRequest(body);
    }
    const previous = STATE.get(body) || { mode: 'detail', row: null };
    const component = componentFor(options) || previous.component || null;
    const state = {
      ...previous,
      mode: MODES.some(([key]) => key === options.mode) ? options.mode : previous.mode,
      row: options.row !== undefined ? options.row : previous.row,
      component,
      detailDirty: false,
      taskDetailDirty: false,
      classificationDirty: false,
      pendingRow: null,
      saveInFlight: false,
      contextGeneration: window.MeldexProductionApi?.contextGeneration?.() ?? null,
      revision: Number(previous.revision || 0) + 1,
    };
    STATE.set(body, state);
    if (state.row?.path) {
      window.GBOptionTargetContext?.set?.({ path: state.row.path, kind: 'file' }, 'production-task');
      const detailEl = body.closest?.('#rp-detail');
      if (detailEl) window.GBOptionTargetContext?.renderHeader?.(detailEl);
    }
    const context = { ...options, body, row: state.row, component, revision: state.revision };
    delete context.eventRequestId;
    const content = buildShell(body, state, context);
    if (state.mode === 'detail') {
      // forceDetail: 埋め込みシート表そのものが編集場所になる作品別タブとは異なり、
      // 「すべて」タブのフラット表はセル直接編集を持たない（第一段階の設計）ため、行クリック
      // からはこのタスクリスト面上でも実際の編集フォームを開く必要がある
      // （gb-tool-calendar-production-all-view.js の onOpenTask 経由）。
      if (options.forceDetail !== true && (options.taskListSurface === true || component?._surface === 'productionTasks')) taskListSurfaceNotice(content);
      else taskDetail(content, state.row, context);
    }
    else if (state.mode === 'project') window.MeldexSchedulerUi?.renderProject?.(content, context.component);
    else if (state.mode === 'taskSettings') window.MeldexSchedulerUi?.renderTaskSettings?.(content, context.component);
    else if (state.mode === 'allocation') window.MeldexSchedulerUi?.renderAllocation?.(content, context.component);
    else if (state.mode === 'calendar') window.MeldexSchedulerUi?.renderCalendar?.(content, context.component);
    appendProposalSection(content.parentElement, state);
  }

  // 自動割り当てで作った案の確認・比較・採用・保管の入口。2026-08-25 の統合で「割り当て」モードを外した時に
  // 入口ごと消え、案を作れても採用も保管もできなくなっていた（カレンダーの案の表示は「採用すると確定版へ反映」と案内する）。
  // 案を選んでいる時の操作はここ（制作管理タブの下段）に置く。
  function appendProposalSection(shell, state) {
    const renderAllocation = window.MeldexSchedulerUi?.renderAllocation;
    if (!shell || typeof renderAllocation !== 'function') return;
    if (state.mode === 'detail' && state.row) return; // タスクの編集中はフォームを優先する（案の操作は未選択の時）
    const section = document.createElement('section');
    section.className = 'gb-production-sidebar-proposals';
    section.setAttribute('aria-label', 'スケジュール案');
    const host = document.createElement('div');
    host.className = 'gb-scheduler-allocation-host';
    section.appendChild(host);
    shell.appendChild(section);
    renderAllocation(host);
  }

  function openTask(row, component, options = {}) {
    const body = optionBody(true);
    if (!body) {
      status('制作管理の詳細パネルを開けませんでした', true);
      return;
    }
    const current = STATE.get(body);
    const sameRow = !!current && current.mode === 'detail' && rowIdentity(current.row) === rowIdentity(row);
    const forceDetail = options.forceDetail === true;
    runAfterDiscardConfirmation(body, sameRow, () => render(body, { mode: 'detail', row, component, forceDetail }));
  }

  function syncTask(row, component) {
    const identity = rowIdentity(row);
    const body = identity ? existingOptionBody() : null;
    const state = body ? STATE.get(body) : null;
    if (!state || state.mode !== 'detail' || rowIdentity(state.row) !== identity) return { synced: false, reason: 'not-current' };
    if (component && state.component && component !== state.component) return { synced: false, reason: 'different-component' };
    if (state.detailDirty) {
      state.pendingRow = row;
      return { synced: false, dirty: true };
    }
    const forceDetail = !!body.querySelector('[data-e2e-id="gb-production-task-detail-form"]');
    render(body, { mode: 'detail', row, component: component || state.component, forceDetail });
    return { synced: true, dirty: false };
  }

  async function openTaskEvent(body, event, component) {
    const targetBody = body || optionBody(true);
    if (!targetBody) {
      status('制作タスクの詳細パネルを開けませんでした', true);
      return;
    }
    const requestId = nextEventRequest(targetBody);
    try {
      const data = await api().taskByEvent(event?.id || '');
      if (EVENT_REQUESTS.get(targetBody) !== requestId) return;
      const nextRow = data.row || null;
      const current = STATE.get(targetBody);
      const sameRow = !!current && current.mode === 'detail' && rowIdentity(current.row) === rowIdentity(nextRow);
      runAfterDiscardConfirmation(targetBody, sameRow, () => {
        if (EVENT_REQUESTS.get(targetBody) !== requestId) return;
        render(targetBody, { mode: 'detail', row: nextRow, component, eventRequestId: requestId });
      });
    } catch (error) {
      if (EVENT_REQUESTS.get(targetBody) !== requestId) return;
      status(error?.message || '制作タスクの詳細を読み込めませんでした', true);
      runAfterDiscardConfirmation(targetBody, false, () => {
        if (EVENT_REQUESTS.get(targetBody) !== requestId) return;
        render(targetBody, { mode: 'detail', row: null, component, eventRequestId: requestId });
      });
    }
  }

  function showTemplates(component) {
    window.MeldexProductionSettingsDialog?.open?.({ component });
  }

  function showActions(component) {
    window.MeldexProductionSettingsDialog?.open?.({ component });
  }

  function prepareTaskListSurface(component, onConfirmed) {
    const body = existingOptionBody();
    if (!body) return true;
    const current = STATE.get(body);
    if (current?.mode && current.mode !== 'detail') return true;
    const prepare = () => {
      render(body, { mode: 'detail', row: null, component, taskListSurface: true });
      closeProductionOptionPanelIfOpen();
    };
    if (!confirmDiscardUnsavedDetail(body, false, () => {
      prepare();
      onConfirmed?.();
    })) return false;
    prepare();
    return true;
  }

  function hasSelectedTask(component, body = existingOptionBody()) {
    const current = STATE.get(body);
    const rows = component?._productionTaskState?.allView?._rows;
    return !!(current?.row && current.component === component && current.contextGeneration != null
      && current.contextGeneration === window.MeldexProductionApi?.contextGeneration?.()
      && Array.isArray(rows) && rows.some(row => rowIdentity(row) === rowIdentity(current.row))
      && body.querySelector('[data-e2e-id="gb-production-task-detail-form"]'));
  }

  function syncTaskListSurface(component) {
    const body = existingOptionBody();
    if (!body) return;
    const current = STATE.get(body);
    if ((current?.mode && current.mode !== 'detail') || current?.detailDirty || current?.taskDetailDirty || current?.classificationDirty) return;
    if (hasSelectedTask(component, body)) return;
    if (!body.querySelector('[data-e2e-id="gb-production-task-list-sidebar-note"]')) {
      render(body, { mode: 'detail', row: null, component, taskListSurface: true });
    }
    closeProductionOptionPanelIfOpen();
  }

  window.MeldexProductionSidebar = Object.freeze({
    openTopicResource,
    hasSelectedTask,
    render,
    openTask,
    syncTask,
    openTaskEvent,
    showTemplates,
    showActions,
    prepareTaskListSurface,
    syncTaskListSurface,
  });
})();
