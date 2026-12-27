/* gb-scriptnote-ruby.js: 台本エディタ v2 — ルビタブ
   ScriptNoteEditor.prototype を拡張する */

function _snRubyIcon(name, size, fallback) {
  if (typeof lucide === 'function') return lucide(name, size || 14);
  return fallback || '';
}

function _snRubyConfirmDelete(message) {
  if (typeof cfConfirm === 'function') {
    return Promise.resolve(cfConfirm(message, { danger: true, okLabel: '解除' })).then(Boolean);
  }
  if (typeof showConfirmDialog === 'function') {
    return new Promise(resolve => showConfirmDialog(message, () => resolve(true), () => resolve(false)));
  }
  if (typeof confirm === 'function') return Promise.resolve(!!confirm(message));
  return Promise.resolve(false);
}

// 手入力・シート・登録ルールを描画した後、まだ読みのない文字だけを装飾する。
const SN2_AI_RUBY_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function _snAiRubySettings() {
  const {base_url, model} = typeof chatLocalLlmSettings === 'function' ? chatLocalLlmSettings() : {
    base_url: localStorage.getItem('chat-local-llm-base-url') || 'http://127.0.0.1:11434/v1',
    model: localStorage.getItem('chat-model:local_llm') || localStorage.getItem('chat-local-llm-model'),
  };
  if (!model || /cloud|:\/\//i.test(model) || !SN2_AI_RUBY_HOSTS.includes(new URL(base_url).hostname)) return null;
  return {base_url, model};
}

function _snAiRubyNodes(cell) {
  const nodes = [];
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (/[一-鿿㐀-䶿]/u.test(node.data) && !node.parentElement.closest('[data-ruby], [data-auto-ruby]')) nodes.push(node);
  }
  return nodes;
}

function _snPaintAiRuby(cell, readings) {
  const words = readings.filter(pair => /^[一-鿿㐀-䶿々〆ヶ]{1,32}$/u.test(pair?.text)
    && /^[ぁ-ゖァ-ヺー]{1,64}$/u.test(pair?.ruby)).sort((a,b) => b.text.length - a.text.length);
  if (!words.length) return;
  const pattern = new RegExp(words.map(pair => pair.text).join('|'), 'gu');
  const lookup = new Map(words.map(pair => [pair.text, pair.ruby]));
  for (const node of _snAiRubyNodes(cell)) {
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of node.data.matchAll(pattern)) {
      const span = document.createElement('span');
      span.dataset.autoRuby = 'ai';
      span.dataset.ruby = lookup.get(match[0]);
      span.textContent = match[0];
      fragment.append(node.data.slice(offset, match.index), span);
      offset = match.index + match[0].length;
    }
    if (offset) {
      fragment.append(node.data.slice(offset));
      node.replaceWith(fragment);
    }
  }
}

Object.assign(ScriptNoteEditor.prototype, {

  // Cloudで本体の原稿を開いた時も設定を保持し、生成や接続エラー表示は行わない。
  _canUseLocalAiRuby() {
    return SN2_AI_RUBY_HOSTS.includes(location.hostname) && typeof API_BASE === 'string'
      && new URL(API_BASE, location.href).origin === location.origin
      && typeof apiPost === 'function' && !window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
  },

  _queueAiRuby(cell) {
    const ticket = {};
    cell._snRubyTicket = ticket;
    if (!cell._snAiRuby || !this._canUseLocalAiRuby()) return;
    const state = this._snRubyState ||= { pending: new Map(), cache: new Map() };
    if (state.doc !== this.doc) {
      state.doc = this.doc;
      state.pending.clear();
      state.cache.clear();
      state.failedUntil = 0;
    }
    state.pending.set(cell, ticket);
    if (!state.timer && !state.running) {
      state.timer = setTimeout(() => this._drainAiRuby(state), 200);
    }
  },

  async _drainAiRuby(state) {
    state.timer = null;
    state.running = true;
    try {
      while (state.pending.size) {
        const [cell, ticket] = state.pending.entries().next().value;
        state.pending.delete(cell);
        const doc = this.doc;
        const current = () => cell.isConnected && this.host?.contains(cell) && this.doc === doc
          && cell._snAiRuby && cell._snRubyTicket === ticket;
        const editing = () => {
          if (!cell.contains(document.activeElement)) return false;
          if (!cell._snRubyAwaitBlur) {
            cell._snRubyAwaitBlur = true;
            cell.addEventListener('focusout', () => {
              cell._snRubyAwaitBlur = false;
              if (cell.isConnected && cell._snAiRuby) this._queueAiRuby(cell);
            }, {once: true});
          }
          return true;
        };
        if (!current() || editing() || !this._canUseLocalAiRuby() || !_snAiRubyNodes(cell).length) continue;
        if (state.failedUntil > Date.now()) continue;
        const text = cell.textContent;
        try {
          const settings = _snAiRubySettings();
          if (!settings) throw new Error('local');
          const results = [];
          // 長文でもリクエストを直列化し、同じ設定・本文の再描画では再生成しない。
          for (const chunk of text.match(/[\s\S]{1,1200}/gu) || []) {
            if (!current() || cell.textContent !== text || editing()) break;
            if (!/[一-鿿㐀-䶿]/u.test(chunk)) continue;
            const key = JSON.stringify([settings, chunk]);
            let pairs = state.cache.get(key);
            if (!pairs) {
              const wait = (state.nextRequest || 0) - Date.now();
              if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
              if (!current() || cell.textContent !== text || editing() || !this._canUseLocalAiRuby()
                  || JSON.stringify(settings) !== JSON.stringify(_snAiRubySettings())) break;
              const response = await apiPost('/chat/local-llm/ruby', {...settings, text: chunk},
                {silentError: true, timeoutMs: 50000, redirect: 'error'});
              state.nextRequest = Date.now() + 1050;
              if (!Array.isArray(response?.readings)) throw new Error('invalid');
              pairs = response.readings;
              if (this.doc !== doc) break;
              if (state.cache.size >= 256) state.cache.delete(state.cache.keys().next().value);
              state.cache.set(key, pairs);
            }
            results.push(...pairs);
          }
          if (!current() || cell.textContent !== text || editing()
              || JSON.stringify(settings) !== JSON.stringify(_snAiRubySettings())) continue;
          _snPaintAiRuby(cell, results);
          this._adjustRubySpacing?.();
        } catch {
          if (!current()) continue;
          state.failedUntil = Date.now() + 30000;
          if (typeof showStatus === 'function') showStatus('AIルビを取得できません。このPCのローカルLLM設定を確認し、AIルビを入れ直してください', true);
        }
      }
    } finally {
      state.running = false;
    }
  },

  _refreshAutoRubyDisplay() {
    this.host?.querySelectorAll('.sn2-text, .sn2-custom-text').forEach((textEl) => {
      textEl.querySelectorAll('.sn2-tcy, .sn2-tcy-wide').forEach(span => {
        span.replaceWith(document.createTextNode(span.textContent));
      });
      if (typeof this._applyAutoRuby === 'function') this._applyAutoRuby(textEl);
      if (this.doc.editor?.viewMode === 'vertical') this._wrapTcy(textEl);
    });
    if (typeof this._adjustRubySpacing === 'function') this._adjustRubySpacing();
  },

  renderRubyPanel(container) {
    if (!container || !this.doc) return;
    container.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'sn2-ruby-panel';

    // ヘッダー
    const header = document.createElement('div');
    header.className = 'sn2-detail-header';
    const title = document.createElement('span');
    title.className = 'sn2-ruby-title';
    title.textContent = 'ルビ';
    header.appendChild(title);
    const headerBtns = document.createElement('div');
    headerBtns.className = 'sn2-ruby-header-actions';
    const mkBtn = (label, title, onClick, e2eId, iconName = 'plus') => {
      const b = document.createElement('button');
      b.className = 'sn2-detail-add-btn gb-btn gb-btn-sm gb-btn-quiet sn2-ruby-add-rule';
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', title || label);
      if (e2eId) b.dataset.e2eId = e2eId;
      const icon = document.createElement('span');
      icon.className = 'sn2-ruby-btn-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = _snRubyIcon(iconName, 13, label);
      const text = document.createElement('span');
      text.className = 'sn2-ruby-btn-label';
      text.textContent = label;
      b.append(icon, text);
      b.addEventListener('click', onClick);
      return b;
    };
    headerBtns.appendChild(mkBtn('追加', '自動ルビルール追加', () => {
      this._pushUndo('ルビルール追加');
      if (!this.doc.rubyRules) this.doc.rubyRules = [];
      this.doc.rubyRules.push({ text: '', ruby: '', auto: true });
      this._refreshAutoRubyDisplay();
      this._markDirty({ skipUndo: true });
      this.renderRubyPanel(container);
    }, 'scriptnote-ruby-add-rule'));
    headerBtns.appendChild(mkBtn('全解除', 'ファイル内ルビを全解除', async () => {
      const hasRuby = this.doc.rows.some(row => {
        const re = typeof _sn2NewRubyRegex === 'function' ? _sn2NewRubyRegex() : /\{([^|{}]+)\|([^|{}]+)\}/g;
        return re.test(String(row.text || ''));
      });
      if (!hasRuby) return;
      const ok = await _snRubyConfirmDelete('ファイル内の手動ルビをすべて解除しますか？');
      if (!ok) return;
      this._pushUndo('ルビ全解除');
      this.doc.rows.forEach(row => {
        const re = typeof _sn2NewRubyRegex === 'function' ? _sn2NewRubyRegex() : /\{([^|{}]+)\|([^|{}]+)\}/g;
        row.text = String(row.text || '').replace(re, (_matched, base) => base);
      });
      this._render();
      this._markDirty({ skipUndo: true });
      this.renderRubyPanel(container);
    }, 'scriptnote-ruby-clear-all', 'xCircle'));
    header.appendChild(headerBtns);
    wrap.appendChild(header);

    // ── 表示設定セクション（ルビ一覧の上に配置） ──
    const settingsLabel = document.createElement('div');
    settingsLabel.className = 'sn2-detail-settings-label sn2-ruby-section-label';
    settingsLabel.textContent = '表示設定';
    wrap.appendChild(settingsLabel);
    if (typeof MeldexRubySettingsUI !== 'undefined') {
      wrap.appendChild(MeldexRubySettingsUI.createEditorSettings(this, { scope: 'ruby-tab' }));
    }

    // ── ファイル内ルビ一覧（テーブル形式） ──
    // gb-scriptnote-editor.js の _sn2NewRubyRegex / _sn2UnescapeRubyText を利用
    const fileRubies = [];
    this.doc.rows.forEach((r, i) => {
      if (!r.text) return;
      const re = typeof _sn2NewRubyRegex === 'function'
        ? _sn2NewRubyRegex()
        : /\{([^|{}]+)\|([^|{}]+)\}/g;
      const unescape = typeof _sn2UnescapeRubyText === 'function' ? _sn2UnescapeRubyText : (s => s);
      let m;
      while ((m = re.exec(r.text)) !== null) {
        fileRubies.push({
          text: unescape(m[1]), ruby: unescape(m[2]), rowIdx: i, role: r.character || r.role,
          rawIndex: m.index, rawLength: m[0].length,
        });
      }
    });

    const autoRules = Array.isArray(this.doc.rubyRules) ? this.doc.rubyRules : [];

    if (fileRubies.length) {
      const secLabel = document.createElement('div');
      secLabel.className = 'sn2-detail-settings-label sn2-ruby-section-label';
      secLabel.textContent = `ファイル内ルビ（${fileRubies.length}件）`;
      wrap.appendChild(secLabel);
      const table = document.createElement('table');
      table.className = 'sn2-ruby-table';
      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      ['対象', 'ルビ', '位置', '操作'].forEach((text, index) => {
        const th = document.createElement('th');
        th.textContent = text;
        if (index === 2) th.className = 'sn2-ruby-file-pos';
        headRow.appendChild(th);
      });
      thead.appendChild(headRow);
      table.appendChild(thead);
      const tbody = document.createElement('tbody');
      fileRubies.forEach((fr, idx) => {
        const tr = document.createElement('tr');
        tr.className = 'sn2-ruby-file-row';
        tr.tabIndex = 0;
        tr.setAttribute('role', 'button');
        tr.setAttribute('aria-label', `${fr.text} のルビ位置へ移動`);
        tr.dataset.e2eId = 'scriptnote-ruby-file-row-' + idx;
        const baseCell = document.createElement('td');
        baseCell.textContent = fr.text;
        const rubyCell = document.createElement('td');
        rubyCell.className = 'sn2-ruby-file-ruby';
        rubyCell.textContent = fr.ruby;
        const posCell = document.createElement('td');
        posCell.className = 'sn2-ruby-file-pos';
        posCell.textContent = fr.role || '行' + (fr.rowIdx + 1);
        const actionCell = document.createElement('td');
        actionCell.className = 'sn2-ruby-file-actions';
        const replaceRuby = nextRuby => {
          const row = this.doc.rows[fr.rowIdx];
          if (!row) return;
          const raw = String(row.text || '');
          const replacement = nextRuby
            ? (typeof _sn2BuildRubyMarkup === 'function' ? _sn2BuildRubyMarkup(fr.text, nextRuby) : `{${fr.text}|${nextRuby}}`)
            : (typeof _sn2EscapeScriptNotePlainText === 'function' ? _sn2EscapeScriptNotePlainText(fr.text) : fr.text);
          this._pushUndo(nextRuby ? 'ルビ編集' : 'ルビ解除');
          row.text = raw.slice(0, fr.rawIndex) + replacement + raw.slice(fr.rawIndex + fr.rawLength);
          this._render();
          this._markDirty({ skipUndo: true });
          this.renderRubyPanel(container);
        };
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'gb-btn gb-btn-xs gb-btn-quiet';
        editBtn.textContent = '編集';
        editBtn.dataset.e2eId = 'scriptnote-ruby-file-edit-' + idx;
        editBtn.addEventListener('click', async event => {
          event.stopPropagation();
          if (typeof cfPrompt !== 'function') return;
          const next = await cfPrompt(`「${fr.text}」のルビ`, fr.ruby, { okLabel: '編集' });
          if (next == null || !String(next).trim() || String(next).trim() === fr.ruby) return;
          replaceRuby(String(next).trim());
        });
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'gb-btn gb-btn-xs gb-btn-quiet';
        removeBtn.textContent = '解除';
        removeBtn.dataset.e2eId = 'scriptnote-ruby-file-remove-' + idx;
        removeBtn.addEventListener('click', async event => {
          event.stopPropagation();
          const ok = await _snRubyConfirmDelete(`「${fr.text}」のルビを解除しますか？`);
          if (ok) replaceRuby('');
        });
        actionCell.append(editBtn, removeBtn);
        tr.append(baseCell, rubyCell, posCell, actionCell);
        const jumpToRubyRow = () => {
          const row = this.doc.rows[fr.rowIdx];
          if (row) {
            const safeRowId = MeldexEscape.cssIdent(row.id);
            const rowEl = this.host?.querySelector(`.sn2-row[data-row-id="${safeRowId}"]`);
            if (rowEl) {
              rowEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
              rowEl.classList.add('sn2-swap-highlight');
              setTimeout(() => rowEl.classList.remove('sn2-swap-highlight'), 600);
            }
          }
        };
        tr.addEventListener('click', jumpToRubyRow);
        tr.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          ev.preventDefault();
          jumpToRubyRow();
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      const tableWrap = document.createElement('div');
      tableWrap.className = 'sn2-ruby-table-wrap';
      tableWrap.appendChild(table);
      wrap.appendChild(tableWrap);
    }

    // ── 自動ルビルール（テーブル形式） ──
    const autoLabel = document.createElement('div');
    autoLabel.className = 'sn2-detail-settings-label sn2-ruby-section-label sn2-ruby-section-label--ruled';
    autoLabel.textContent = `自動ルビルール（${autoRules.length}件）`;
    wrap.appendChild(autoLabel);

    const ruleList = document.createElement('div');
    ruleList.className = 'sn2-detail-list';
    autoRules.forEach((rule, i) => {
      const item = document.createElement('div');
      item.className = 'sn2-detail-item sn2-ruby-rule-item';
      item.draggable = true;
      item.dataset.idx = i;

      const handle = document.createElement('span');
      handle.className = 'sn2-detail-handle sn2-ruby-rule-handle';
      handle.tabIndex = 0;
      handle.setAttribute('role', 'button');
      handle.dataset.e2eId = 'scriptnote-ruby-rule-drag-' + i;
      handle.title = '自動ルビルール ' + (i + 1) + ' を並べ替え（ドラッグまたは Alt+↑/↓）';
      handle.setAttribute('aria-label', handle.title);
      handle.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
      handle.textContent = '⠿';
      handle.addEventListener('keydown', (event) => {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        event.preventDefault();
        event.stopPropagation();
        const targetIdx = i + (event.key === 'ArrowUp' ? -1 : 1);
        this._moveRubyRule(i, targetIdx, container, true);
      });
      item.appendChild(handle);

      const textInp = document.createElement('input');
      textInp.type = 'text';
      textInp.value = rule.text || '';
      textInp.placeholder = '漢字';
      textInp.dataset.e2eId = 'scriptnote-ruby-rule-text-' + i;
      textInp.setAttribute('aria-label', '自動ルビ対象 ' + (i + 1));
      textInp.title = '自動ルビ対象';
      textInp.className = 'gb-input-sm sn2-ruby-rule-input';
      textInp.addEventListener('change', () => {
        if (this._readOnly || !this.doc.rubyRules?.[i]) return;
        this._pushUndo('ルビルール編集');
        // 保存・タイプ正規化で配列が置き換わるため、描画時のruleを
        // 更新せず、操作時の文書から対象を引き直す。
        this.doc.rubyRules[i].text = textInp.value.trim();
        this._refreshAutoRubyDisplay();
        this._markDirty({ skipUndo: true });
      });
      item.appendChild(textInp);

      const arrow = document.createElement('span');
      arrow.textContent = '→';
      arrow.className = 'sn2-ruby-rule-arrow';
      item.appendChild(arrow);

      const rubyInp = document.createElement('input');
      rubyInp.type = 'text';
      rubyInp.value = rule.ruby || '';
      rubyInp.placeholder = 'ルビ';
      rubyInp.dataset.e2eId = 'scriptnote-ruby-rule-ruby-' + i;
      rubyInp.setAttribute('aria-label', '自動ルビ ' + (i + 1));
      rubyInp.title = '自動ルビ';
      rubyInp.className = 'gb-input-sm sn2-ruby-rule-input';
      rubyInp.addEventListener('change', () => {
        if (this._readOnly || !this.doc.rubyRules?.[i]) return;
        this._pushUndo('ルビルール編集');
        this.doc.rubyRules[i].ruby = rubyInp.value.trim();
        this._refreshAutoRubyDisplay();
        this._markDirty({ skipUndo: true });
      });
      item.appendChild(rubyInp);

      // 解除ボタン（右端固定、改行しない）
      const delBtn = document.createElement('button');
      delBtn.className = 'gb-btn gb-btn-xs gb-btn-icon gb-btn-quiet sn2-ruby-delete-rule';
      delBtn.type = 'button';
      delBtn.title = '解除';
      delBtn.dataset.e2eId = 'scriptnote-ruby-rule-delete-' + i;
      delBtn.setAttribute('aria-label', '自動ルビルールを解除 ' + (i + 1));
      delBtn.innerHTML = _snRubyIcon('trash2', 13, '解除');
      delBtn.addEventListener('click', async () => {
        const current = this.doc.rubyRules?.[i];
        if (this._readOnly || !current) return;
        const path = this._path;
        const expected = { text: current.text, ruby: current.ruby };
        const ok = await _snRubyConfirmDelete(`ルビルール「${current.text || '(空)'}→${current.ruby || '(空)'}」を解除しますか？`);
        if (!ok) return;
        const target = this.doc.rubyRules?.[i];
        if (this._readOnly || this._path !== path || !item.isConnected
          || !target || target.text !== expected.text || target.ruby !== expected.ruby) return;
        this._pushUndo('ルビルール解除');
        this.doc.rubyRules.splice(i, 1);
        this._refreshAutoRubyDisplay();
        this._markDirty({ skipUndo: true });
        this.renderRubyPanel(container);
      });
      item.appendChild(delBtn);

      ruleList.appendChild(item);
    });
    wrap.appendChild(ruleList);

    // D&D for auto rules
    this._setupRubyDragDrop(ruleList, container);

    container.appendChild(wrap);
  },

  _moveRubyRule(fromIdx, toIdx, panelContainer, restoreFocus = false) {
    const rules = this.doc.rubyRules || [];
    if (this._readOnly || !Number.isInteger(fromIdx) || !Number.isInteger(toIdx)
      || fromIdx < 0 || fromIdx >= rules.length || toIdx < 0 || toIdx >= rules.length
      || fromIdx === toIdx) return false;
    this._pushUndo('ルビルール並び替え');
    const [moved] = rules.splice(fromIdx, 1);
    rules.splice(toIdx, 0, moved);
    this._refreshAutoRubyDisplay();
    this._markDirty({ skipUndo: true });
    this.renderRubyPanel(panelContainer);
    if (restoreFocus) requestAnimationFrame(() => {
      panelContainer.querySelector(`[data-e2e-id="scriptnote-ruby-rule-drag-${toIdx}"]`)?.focus();
    });
    return true;
  },

  _setupRubyDragDrop(listEl, panelContainer) {
    let dragIdx = -1;
    const clearDragState = () => {
      dragIdx = -1;
      listEl.querySelectorAll('.sn2-detail-item').forEach(el => el.classList.remove('sn2-dragging', 'sn2-drop-above', 'sn2-drop-below'));
    };
    listEl.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.sn2-detail-item');
      if (!item) return;
      dragIdx = Number(item.dataset.idx);
      item.classList.add('sn2-dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    listEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      listEl.querySelectorAll('.sn2-detail-item').forEach(el => el.classList.remove('sn2-drop-above', 'sn2-drop-below'));
      const item = e.target.closest('.sn2-detail-item');
      if (item) {
        const rect = item.getBoundingClientRect();
        item.classList.toggle('sn2-drop-above', e.clientY < rect.top + rect.height / 2);
        item.classList.toggle('sn2-drop-below', e.clientY >= rect.top + rect.height / 2);
      }
    });
    listEl.addEventListener('dragend', () => {
      clearDragState();
    });
    listEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const item = e.target.closest('.sn2-detail-item');
      if (!item || dragIdx < 0) { clearDragState(); return; }
      let dropIdx = Number(item.dataset.idx);
      const rect = item.getBoundingClientRect();
      if (e.clientY >= rect.top + rect.height / 2) dropIdx++;
      if (dropIdx === dragIdx || dropIdx === dragIdx + 1) { clearDragState(); return; }
      const fromIdx = dragIdx;
      const toIdx = dropIdx > dragIdx ? dropIdx - 1 : dropIdx;
      clearDragState();
      this._moveRubyRule(fromIdx, toIdx, panelContainer);
    });
  },

  _escHtml(s) {
    return MeldexEscape.html(s);
  },

});
