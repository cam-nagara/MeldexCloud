/* gb-tool-menu.part03.js: 辞書ファイルの出力と状態選択ダイアログ。
 * part02.js が1000行を超えたため分けた（2026-12-01。動作は変えない）。 */

function _dictReadingStatus(status) {
  const normalized = String(status || '').trim();
  return normalized || '(未設定)';
}

function _dictEntryReadings(entry) {
  if (!entry || !entry.text) return [];
  const candidates = Array.isArray(entry.readings) && entry.readings.length
    ? entry.readings
    : (entry.ruby ? [{ value: entry.ruby, status: entry.status }] : []);
  return candidates
    .map((reading) => ({
      value: String(reading?.value || reading?.ruby || '').trim(),
      status: _dictReadingStatus(reading?.status),
    }))
    .filter((reading) => reading.value);
}

function _prepareDictExport(entries, allowedStatuses) {
  const lines = [];
  const statuses = new Set();
  const pairs = new Set();
  let withoutReading = 0;
  let duplicateCount = 0;
  (entries || []).forEach((entry) => {
    const text = String(entry?.text || '').trim();
    if (!text) return;
    const readings = _dictEntryReadings(entry);
    if (!readings.length) {
      withoutReading += 1;
      return;
    }
    readings.forEach((reading) => statuses.add(reading.status));
    readings.forEach((reading) => {
      if (allowedStatuses && !allowedStatuses.has(reading.status)) return;
      const pairKey = reading.value + '\u0000' + text;
      if (pairs.has(pairKey)) {
        duplicateCount += 1;
        return;
      }
      pairs.add(pairKey);
      lines.push(reading.value + '\t' + text + '\t固有名詞');
    });
  });
  return { lines, statuses: [...statuses], withoutReading, duplicateCount };
}

// 辞書出力で出力ステータスを選ぶダイアログ。
// 戻り値: Set=書き出し、null=キャンセル。
function _showDictStatusDialog(statuses, summary, options = {}) {
  return new Promise((resolve) => {
  const trigger = options.trigger
    || document.activeElement?.closest?.('.tool-menu-btn, button, [role="button"], [tabindex]')
    || null;
  const body = document.createElement('div');
  body.className = 'gb-tool-dict-status-content';
  const toggleRow = document.createElement('div');
  toggleRow.className = 'gb-tool-dict-status-toggle-row';
  const selectAllBtn = document.createElement('button');
  selectAllBtn.type = 'button';
  selectAllBtn.className = 'gb-btn gb-btn-sm';
  selectAllBtn.textContent = 'すべて選択';
  selectAllBtn.dataset.e2eId = 'dict-status-select-all';
  const clearAllBtn = document.createElement('button');
  clearAllBtn.type = 'button';
  clearAllBtn.className = 'gb-btn gb-btn-sm';
  clearAllBtn.textContent = 'すべて解除';
  clearAllBtn.dataset.e2eId = 'dict-status-clear-all';
  toggleRow.append(selectAllBtn, clearAllBtn);
  body.appendChild(toggleRow);
  const listWrap = document.createElement('div');
  listWrap.className = 'gb-tool-dict-status-list';
  listWrap.setAttribute('role', 'group');
  listWrap.setAttribute('aria-label', '辞書に出力するステータス');
  listWrap.dataset.e2eId = 'dict-status-options';
  listWrap.dataset.smallList = (statuses || []).length <= 3 ? '1' : '0';
  const boxes = [];
  (statuses || []).forEach((st, index) => {
    const row = document.createElement('label');
    row.className = 'gb-tool-dict-status-option';
    row.dataset.status = st;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = st === '採用';
    cb.dataset.status = st;
    cb.dataset.e2eId = `dict-status-option-${index + 1}`;
    boxes.push(cb);
    row.appendChild(cb);
    const labelText = document.createElement('span');
    labelText.textContent = st;
    row.appendChild(labelText);
    listWrap.appendChild(row);
  });
  body.appendChild(listWrap);
  const reason = document.createElement('div');
  reason.className = 'gb-tool-dict-status-reason';
  reason.dataset.e2eId = 'dict-status-selection-reason';
  reason.setAttribute('role', 'status');
  reason.setAttribute('aria-live', 'polite');
  const excluded = Number(summary?.withoutReading) || 0;
  reason.textContent = excluded > 0 ? `ルビのない${excluded}件は除外されます。` : '';
  body.appendChild(reason);
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gb-btn gb-btn-sm';
  cancelBtn.textContent = 'キャンセル';
  cancelBtn.dataset.e2eId = 'dict-status-cancel';
  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'gb-btn gb-btn-sm gb-btn-primary primary';
  okBtn.textContent = '書き出し';
  okBtn.dataset.e2eId = 'dict-status-export';
  let closeValue = null;
  let settled = false;
  const initialFocus = boxes.find((box) => box.checked) || boxes[0] || cancelBtn;
  const modalApi = window.GBUI.createModal({
    id: 'tool-menu-dict-status-dialog',
    titleId: 'tool-menu-dict-status-title',
    title: '辞書に出力するステータス',
    body,
    footer: [cancelBtn, okBtn],
    variant: 'standard',
    extraClass: 'gb-tool-dict-status-modal',
    geometryKey: 'tool-menu-dict-status-dialog',
    minWidth: '0',
    initialFocus,
    returnFocus: () => trigger,
    closeLabel: '辞書の出力対象選択を閉じる',
    closeOnEsc: true,
    closeOnOverlay: true,
    onClose: () => {
      if (settled) return;
      settled = true;
      resolve(closeValue);
    },
  });
  const overlay = modalApi.overlay;
  overlay.classList.add('modal-overlay', 'gb-tool-dict-status-overlay');
  overlay.dataset.e2eId = 'dict-status-dialog-overlay';
  overlay._toolMenuDictStatusModalApi = modalApi;
  modalApi.modal.classList.add('modal');
  modalApi.modal.dataset.e2eId = 'dict-status-dialog';
  modalApi.modal.style.minHeight = '320px';
  modalApi.header.querySelector('.gb-modal-close')?.setAttribute('data-e2e-id', 'dict-status-header-close');
  modalApi.footer.dataset.e2eId = 'dict-status-footer';
  const updateState = () => {
    const selectedCount = boxes.filter((box) => box.checked).length;
    okBtn.disabled = selectedCount === 0;
    if (!selectedCount) reason.textContent = '出力するステータスを1つ以上選択してください。';
    else reason.textContent = excluded > 0 ? `ルビのない${excluded}件は除外されます。` : '';
  };
  const close = (result, reason) => {
    closeValue = result;
    modalApi.close(reason || 'programmatic');
  };
  boxes.forEach((box) => box.addEventListener('change', updateState));
  selectAllBtn.addEventListener('click', () => {
    boxes.forEach((box) => { box.checked = true; });
    updateState();
  });
  clearAllBtn.addEventListener('click', () => {
    boxes.forEach((box) => { box.checked = false; });
    updateState();
  });
  cancelBtn.addEventListener('click', () => close(null, 'cancel'));
  okBtn.addEventListener('click', () => {
    const allowed = new Set(boxes.filter(b => b.checked).map(b => b.dataset.status));
    if (!allowed.size) return;
    close(allowed, 'export');
  });
  updateState();
  modalApi.open();
  });
}

let _dictExportInProgress = false;
async function _exportDictFile(options = {}) {
  if (_dictExportInProgress) {
    showStatus('辞書を準備しています。しばらくお待ちください');
    return;
  }
  _dictExportInProgress = true;
  try {
    const fetchProgress = window.MeldexOperationProgress?.begin?.({
      kind: 'dictionary-export',
      label: '辞書データを準備しています',
      mode: 'indeterminate',
      showInTray: true,
      priority: 35,
    });
    if (!fetchProgress) showStatus('辞書を準備中…');
    const work = typeof getWorkFolder === 'function' ? getWorkFolder() : '';
    // 辞書ファイルは追加したばかりのふりがなも含めて書く（自動リンク用の速い経路は古い写しを返すことがある）。
    const url = '/link-dict?fresh=1' + (work ? '&work=' + encodeURIComponent(work) : '');
    let data;
    try {
      data = await apiFetch(url, { timeoutMs: 120000 });
      fetchProgress?.succeed?.({ summary: '辞書データを準備しました' });
    } catch (error) {
      const message = `辞書データの取得に失敗しました: ${error?.message || '通信エラー'}`;
      if (fetchProgress) fetchProgress.fail({ error: message });
      else showStatus(message, true);
      return;
    }
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const prepared = _prepareDictExport(entries, new Set());
    if (prepared.statuses.length === 0) {
      showStatus('ルビ付きトピックがありません', true);
      return;
    }
    const STATUS_ORDER = ['採用', '掲載済み', '連載中', '確定', '案', '草稿', '保留', 'ボツ', '(未設定)'];
    const present = prepared.statuses.sort((a, b) => {
      const ia = STATUS_ORDER.indexOf(a), ib = STATUS_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const allowed = await _showDictStatusDialog(present, prepared, options);
    if (!allowed) {
      showStatus('辞書出力をキャンセルしました');
      return;
    }
    let output;
    try {
      output = _prepareDictExport(entries, allowed);
    } catch (error) {
      showStatus(`辞書データの生成に失敗しました: ${error?.message || 'データ形式エラー'}`, true);
      return;
    }
    if (output.lines.length === 0) {
      showStatus('選択したステータスの辞書項目がありません', true);
      return;
    }
    if (typeof MeldexExportSave === 'undefined' || typeof MeldexExportSave.saveText !== 'function') {
      showStatus('保存ダイアログを初期化できませんでした', true);
      return;
    }
    const excluded = [];
    if (output.withoutReading) excluded.push(`ルビなし${output.withoutReading}件`);
    if (output.duplicateCount) excluded.push(`重複${output.duplicateCount}件`);
    await MeldexExportSave.saveText(output.lines.join('\n'), {
        filename: (work ? work.replace(/[\\/]/g, '_') + '_' : '') + 'dictionary.txt',
        extension: '.txt',
        dialogTitle: '辞書ファイルを書き出し',
        filetypes: [['テキストファイル', '*.txt'], ['すべてのファイル', '*.*']],
        bom: true,
        okMessage: `${output.lines.length}件の辞書項目を出力しました${excluded.length ? `（${excluded.join('、')}を除外）` : ''}`,
        cancelMessage: '辞書ファイルの保存をキャンセルしました',
        errorMessage: '辞書ファイルの保存に失敗しました',
    });
  } catch (error) {
    showStatus(`辞書ファイルの出力に失敗しました: ${error?.message || '不明なエラー'}`, true);
  } finally {
    _dictExportInProgress = false;
  }
}
