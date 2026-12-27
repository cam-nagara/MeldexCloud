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

function _snAiRubySettings(cli) {
  if (cli) return { confirmed: true };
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
  if (!words.length) return 0;
  let added = 0;
  const pattern = new RegExp(words.map(pair => pair.text).join('|'), 'gu');
  const lookup = new Map(words.map(pair => [pair.text, pair.ruby]));
  for (const node of _snAiRubyNodes(cell)) {
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of node.data.matchAll(pattern)) {
      const span = document.createElement('span');
      added++;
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
  return added;
}

// 応答本文・原稿・接続情報を進捗欄やコピー用の詳細に流さない。
function _snAiRubyFailure(error, cli) {
  if (cli) {
    if (error?.status === 409) return '設定 → AI → CLI でCodex CLIを有効にしてください';
    if (error?.status === 504) return 'Codex CLIの応答が時間切れになりました';
    if (![402, 403, 429].includes(error?.status)) return 'Codex CLIの設定とログイン状態を確認してください';
  }
  switch (error?.status) {
    case 402: return 'AIの利用上限を確認してください';
    case 403: return 'このPCのMeldexでAIルビを実行してください';
    case 429: return '別のAI処理が実行中です。少し待って再試行してください';
    case 503: return 'ローカルLLMに接続できません。起動と接続先を確認してください';
    case 504: return 'ローカルLLMの応答が時間切れになりました';
    default: return '読みを取得できません。ローカルLLMの設定とモデルを確認してください';
  }
}

Object.assign(ScriptNoteEditor.prototype, {

  // Cloudで本体の原稿を開いた時も設定を保持し、生成や接続エラー表示は行わない。
  _canUseLocalAiRuby() {
    return SN2_AI_RUBY_HOSTS.includes(location.hostname) && typeof API_BASE === 'string'
      && new URL(API_BASE, location.href).origin === location.origin
      && typeof apiPost === 'function' && !window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
  },

  _aiRubyProvider() {
    return this._snRubyProvider ??= localStorage.getItem('sn-ai-ruby-provider') === 'local_llm' ? 'local_llm' : 'codex';
  },

  _changeAiRubyProvider(provider) {
    this._stopAiRuby();
    this._snRubyProvider = provider === 'local_llm' ? 'local_llm' : 'codex';
    localStorage.setItem('sn-ai-ruby-provider', this._snRubyProvider);
    this.host.querySelectorAll('.sn2-row .sn2-text').forEach(cell => {
      if (!cell._snAiRuby) return;
      cell.querySelectorAll('[data-auto-ruby="ai"]').forEach(span => span.replaceWith(span.textContent));
      cell.normalize();
      this._queueAiRuby(cell);
    });
    this._adjustRubySpacing?.();
  },

  _stopAiRuby(keepCache = false) {
    const state = this._snRubyState;
    if (!state) return;
    clearTimeout(state.timer);
    state.pending.clear();
    state.controller?.abort();
    state.progress?.dispose();
    this._snRubyState = keepCache
      ? { doc: this.doc, pending: new Map(), cache: state.cache, nextRequest: state.nextRequest }
      : null;
  },

  _retryAiRuby(state) {
    if (state !== this._snRubyState || state.doc !== this.doc || !this.host?.isConnected) return;
    state.failedUntil = 0;
    this._queueAiRuby();
  },

  // 明示的にオンにした時は、対象行がなくても確認結果を表示する。
  _queueAiRuby(cell = null) {
    const ticket = {};
    if (cell) cell._snRubyTicket = ticket;
    if ((cell && !cell._snAiRuby) || !this._canUseLocalAiRuby()) return;
    if (this._snRubyState && this._snRubyState.doc !== this.doc) this._stopAiRuby();
    const state = this._snRubyState ||= { doc: this.doc, pending: new Map(), cache: new Map() };
    if (cell) state.pending.set(cell, ticket);
    else state.explicit = true;
    if (!state.timer && !state.running) {
      state.timer = setTimeout(() => this._drainAiRuby(state), 200);
    }
  },

  async _drainAiRuby(state) {
    state.timer = null;
    state.running = true;
    const cli = this._aiRubyProvider() === 'codex';
    let processed = 0, added = 0, deferred = false;
    const active = () => this._snRubyState === state && this.doc === state.doc;
    const label = this.doc.title ? 'AIルビ　' + this.doc.title : 'AIルビ';
    const show = phase => {
      if (!active()) return;
      if (!state.progress || state.progress.getState().status !== 'running') {
        state.progress?.dispose();
        state.progress = window.MeldexOperationProgress?.begin({
          kind: 'scenario-ai-ruby', label, phase, background: true, showImmediately: true,
        });
      }
      return state.progress;
    };
    const report = phase => show(phase)?.update({
      phase, processed, total: processed + 1 + state.pending.size, message: `ルビ ${added}か所`,
    });
    try {
      if (!state.explicit && (state.declined || state.failedUntil > Date.now())) {
        state.pending.clear();
        return;
      }
      if (state.interrupted) {
        // 再試行・再開のどちらでも、現在の原稿から未処理行だけを拾い直す。
        state.interrupted = false;
        state.failedUntil = 0;
        this.host.querySelectorAll('.sn2-row .sn2-text').forEach(cell => {
          if (cell._snAiRuby && !cell._snRubyTicket?.done) this._queueAiRuby(cell);
        });
      }
      // 再描画前のセルや、手入力・シートで読みが揃った行は分母に含めない。
      for (const [cell, ticket] of state.pending) {
        if (!cell.isConnected || !this.host?.contains(cell) || !cell._snAiRuby
            || cell._snRubyTicket !== ticket || !_snAiRubyNodes(cell).length) state.pending.delete(cell);
      }
      if (state.explicit) show('対象行を確認中');
      while (active() && state.pending.size) {
        const [cell, ticket] = state.pending.entries().next().value;
        state.pending.delete(cell);
        const doc = this.doc;
        const current = () => active() && cell.isConnected && this.host?.contains(cell) && this.doc === doc
          && cell._snAiRuby && cell._snRubyTicket === ticket;
        const editing = () => {
          if (!cell.contains(document.activeElement)) return false;
          deferred = true;
          if (!cell._snRubyAwaitBlur) {
            cell._snRubyAwaitBlur = true;
            cell.addEventListener('focusout', () => {
              cell._snRubyAwaitBlur = false;
              if (active() && cell.isConnected && cell._snAiRuby) this._queueAiRuby(cell);
            }, {once: true});
          }
          return true;
        };
        if (!current() || editing() || !this._canUseLocalAiRuby() || !_snAiRubyNodes(cell).length) continue;
        const text = cell.textContent;
        try {
          if (cli && !state.confirmed) {
            const accepted = await cfConfirm(
              'このシナリオでAIルビがオンの行の本文を、本人のCodex CLI経由でOpenAIに送信します。開いている間は編集後も自動で送信し、CLIの利用枠を消費します。続けますか？',
              {okLabel: 'Codex CLIで開始', cancelLabel: '送信しない'});
            if (!active()) return;
            if (!accepted) {
              state.declined = state.interrupted = true;
              state.pending.clear();
              show('保留')?.fail({label, error: '送信を見送りました。ローカルLLMは書式設定で選べます',
                retry: () => this._retryAiRuby(state)});
              return;
            }
            state.confirmed = true;
            state.declined = false;
            if (!current() || cell.textContent !== text || editing()) continue;
          }
          const settings = _snAiRubySettings(cli);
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
              if (wait > 0) {
                report('次の行を待機中');
                await new Promise(resolve => setTimeout(resolve, wait));
              }
              if (!current() || cell.textContent !== text || editing() || !this._canUseLocalAiRuby()
                  || JSON.stringify(settings) !== JSON.stringify(_snAiRubySettings(cli))) break;
              report(cli ? 'Codex CLIの応答待ち' : 'ローカルLLMの応答待ち');
              state.controller = ticket.controller = new AbortController();
              const response = await apiPost(cli ? '/chat/cli/ruby' : '/chat/local-llm/ruby', {...settings, text: chunk},
                {silentError: true, timeoutMs: cli ? 100000 : 50000, redirect: 'error', signal: state.controller.signal});
              state.nextRequest = Date.now() + 1050;
              if (!Array.isArray(response?.readings)) throw new Error('invalid');
              pairs = response.readings;
              if (!active() || this.doc !== doc) break;
              if (state.cache.size >= 256) state.cache.delete(state.cache.keys().next().value);
              state.cache.set(key, pairs);
            }
            results.push(...pairs);
          }
          if (!current() || cell.textContent !== text || editing()
              || JSON.stringify(settings) !== JSON.stringify(_snAiRubySettings(cli))) continue;
          added += _snPaintAiRuby(cell, results);
          // 読み候補が一部の語だけでも、同じ入力の確認は完了。編集時は新しいticketになる。
          ticket.done = true;
          processed++;
          this._adjustRubySpacing?.();
        } catch (error) {
          if (!current()) continue;
          state.interrupted = true;
          state.failedUntil = Date.now() + 30000;
          state.pending.clear();
          const reason = _snAiRubyFailure(error, cli);
          const progress = show('停止');
          if (progress) progress.fail({
            label, error: reason, retry: () => this._retryAiRuby(state),
            details: [{message: `${processed}行を処理、${added}か所にルビを追加しました。再試行すると残りを確認します。`}],
          });
          else if (typeof showStatus === 'function') showStatus(reason, true);
          return;
        } finally {
          state.controller = ticket.controller = null;
        }
      }
      if (active() && state.progress?.getState().status === 'running') {
        const result = processed ? `${processed}行を確認、ルビ ${added}か所` : '読みを補う漢字はありません';
        state.progress.succeed({
          label, dismissMs: 4000,
          summary: deferred ? (processed ? result + '。' : '') + '編集中の行はセルを離れると処理します' : result,
        });
      }
    } finally {
      state.explicit = false;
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
