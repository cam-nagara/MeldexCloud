/* gb-scriptnote-template-picker.js: シナリオのテンプレート選択（共通のサムネイル選択画面）。
 *
 * ツールバーのテンプレートボタン・管理ボタン・モバイル編集バーのどこから開いても、この画面を使う。
 * 適用は従来の #scenario-note-layout-select の change 経路（取り消し記録・再描画込み）へ渡す。
 * 自分のテンプレートの保存・複製・並べ替え・削除は既存の保存処理（設定の取り消し記録つき）を使う。
 */
(function initScriptNoteTemplatePicker(global) {
  'use strict';

  const FALLBACK_BUILTIN = [
    { id: 'manga', name: 'マンガシナリオ', description: 'ページとコマで区切り、セリフ・ト書き・モノローグを書き分けるマンガ向けの書式。',
      sample: [['h2', 'P1'], ['line', 'コマ1　教室・放課後'], ['line', 'ト書き：窓の外を見る主人公'], ['say', '主人公「……まだ帰らないの？」'], ['line', 'コマ2'], ['say', 'ヒロイン「もう少しだけ」']] },
    { id: 'drama', name: 'ドラマ・映画シナリオ', description: '柱（場所・時間）、ト書き、台詞で構成する映像向けの書式。',
      sample: [['h2', '○ 駅前・夜'], ['line', '　雨が降っている。'], ['say', '主人公「待った？」'], ['say', 'ヒロイン「ううん、今来たところ」'], ['line', '　二人、歩き出す。']] },
    { id: 'afureko', name: 'アフレコシナリオ', description: 'タイムと役名を左に置き、収録で読みやすい台詞の並びにする書式。',
      sample: [['h2', 'Aパート'], ['say', '00:12　主人公　行くぞ！'], ['say', '00:15　相棒　　おう！'], ['line', '00:18　（SE：爆発音）'], ['say', '00:20　主人公　間に合え……！']] },
    { id: 'stage', name: '舞台シナリオ', description: '場・登場人物・台詞・動作の指示（ト書き）を舞台上演向けに並べる書式。',
      sample: [['h2', '第一場　公園'], ['line', '（明転。ベンチに主人公）'], ['say', '主人公　ここに来るのも久しぶりだ。'], ['line', '（ヒロイン、上手より登場）'], ['say', 'ヒロイン　やっぱりここにいた。']] },
  ];
  const BUILTIN = global.MeldexScriptNoteTemplateDefinitions?.all?.() || FALLBACK_BUILTIN;

  function readCustom() {
    const names = typeof global._snToolPresetNames === 'function'
      ? global._snToolPresetNames(global.SN2_TEMPLATE_STORAGE_KEY || 'sn2-templates', global.SN2_TEMPLATE_ORDER_STORAGE_KEY || 'sn2-templates-order')
      : [];
    const data = typeof global._snToolReadJsonObject === 'function' ? global._snToolReadJsonObject('sn2-templates') : {};
    return names.filter(name => Object.prototype.hasOwnProperty.call(data, name)).map(name => ({ name, value: data[name] || {} }));
  }

  function renderSample(host, sample, options = {}) {
    const page = document.createElement('div');
    page.className = 'gb-tpl-doc';
    if (options.vertical) {
      page.style.writingMode = 'vertical-rl';
      page.style.padding = '7% 8%';
    }
    sample.forEach(([kind, text]) => {
      const row = document.createElement('div');
      row.className = kind === 'h2' ? 'gb-tpl-doc-h2' : 'gb-tpl-doc-line';
      if (kind === 'say') row.style.fontWeight = '600';
      if (global.MeldexScriptNoteTemplateDefinitions?.appendSampleText) {
        global.MeldexScriptNoteTemplateDefinitions.appendSampleText(row, text);
      } else row.textContent = text;
      page.appendChild(row);
    });
    host.appendChild(page);
  }

  // 名前入力ダイアログを二重に開かない（連打・二度押し対策）。
  function nameDialogOpen() {
    return !!document.querySelector('[data-e2e-id="scriptnote-name-overlay"]');
  }

  // 原稿やキャラ名は使わず、登録した書式だけで見本を組む。
  const sampleText = new Map([
    ['ト書き', '扉が開く'], ['セリフ', 'ここだ'], ['心の声', '誰だ'],
    ['柱', '駅前・夜'], ['擬音', 'ガタン'], ['プロット', '鍵を発見'],
    ['右ページ', '扉絵'], ['左ページ', '時計塔'],
  ]);

  function renderCustom(host, types, template, vertical) {
    const editor = template.editor || {};
    // 表示中の原稿には触れず、見本の設定で本文と同じ番号書式を使う。
    const formatter = Object.create(ScriptNoteEditor.prototype);
    formatter.doc = template;
    const page = document.createElement('span');
    page.className = 'sn-tpl-scene';
    const ruby = global.MeldexRubyPresentation?.cssValues(template.rubyPresentation);
    if (ruby) {
      page.style.setProperty('--sn-tpl-ruby-size', ruby.size);
      page.style.setProperty('--sn-tpl-ruby-font', ruby.fontFamily);
    }
    page.style.writingMode = vertical ? 'vertical-rl' : 'horizontal-tb';
    page.style.backgroundColor = editor['--sn2-page-bg'] || editor.pageBgColor || editor['--content-bg'] || 'var(--bg)';
    page.style.color = editor.baseTextColor || editor['--sn2-base-text-color'] || editor['--fg'] || 'var(--fg)';
    const visible = editor.visibleStandardColumns || {};
    const order = editor.columnOrder || ['_gutter', '_gutter2', '_character', '_role', '_text'];
    const columns = order.filter(id => visible[id] !== false && id !== '_handle' && (id !== '_status' || editor.statusEnabled));
    const beforeText = columns.slice(0, Math.max(0, columns.indexOf('_text')));
    let pageNumber = 0, panelNumber = 0;
    const rows = types.slice(0, vertical ? 9 : 7);
    // ページ区切りから読み始め、残りは登録順に並べる。
    const firstBreak = rows.findIndex(type => type.kind === 'break');
    if (firstBreak > 0) rows.unshift(...rows.splice(firstBreak, 1));
    rows.forEach(type => {
      const row = document.createElement('span');
      row.className = 'sn-tpl-line';
      const style = type.textStyle || {};
      if (type.outline) row.style.boxShadow = 'inset 0 0 0 1px ' + (type.outlineColor || 'currentColor');
      const shift = type.textShiftDir ? Math.min(10, Math.max(0, Number(type.textShiftCols) || 0)) : 0;
      const start = Math.max(0, beforeText.length + (type.textShiftDir === 'before' ? -shift : shift));
      const label = document.createElement('span');
      label.className = 'sn-tpl-cue';
      label.style.flexBasis = Math.min(50, start * 13) + '%';
      const cue = type.kind === 'break' ? '_gutter' : type.kind === 'dialogue' && !shift ? '_character' : '_gutter2';
      if (beforeText.slice(0, start).includes(cue)) {
        if (cue === '_gutter') {
          label.textContent = formatter._formatGutterPrimary({ page: ++pageNumber });
          panelNumber = 0;
        } else if (cue === '_gutter2') {
          label.textContent = formatter._formatGutterSecondary({ showPanel: true, panel: ++panelNumber });
        } else label.textContent = '凛';
        if (vertical) formatter._wrapTcy(label, 'sn-tpl-number');
        const cueStyle = cue === '_character' ? editor.defaultCharacterStyle : editor.columnStyles?.[cue];
        label.style.color = cueStyle?.textColor || '';
        label.style.backgroundColor = cueStyle?.bgColor || '';
      }
      const text = document.createElement('span');
      text.className = 'sn-tpl-copy';
      text.append(style.textBefore ?? type.textBefore ?? '');
      global.MeldexScriptNoteTemplateDefinitions.appendSampleText(text, sampleText.get(type.name) || type.name || '本文');
      text.append(style.textAfter ?? type.textAfter ?? '');
      text.style.color = style.textColor || type.textColor || '';
      text.style.backgroundColor = style.bgColor || type.bgColor || '';
      text.style.fontWeight = style.fontWeight || type.fontWeight || '';
      text.style.fontFamily = style.fontFamily || type.fontFamily || '';
      text.style.fontStyle = style.fontStyle || type.fontStyle || '';
      text.style.textAlign = style.textAlign || '';
      if (style.underline) text.style.textDecoration = 'underline';
      row.append(label, text);
      page.appendChild(row);
    });
    host.appendChild(page);
  }

  function items() {
    const builtins = BUILTIN.map(item => ({
      id: item.id, name: item.name, description: item.description, builtin: true, badge: '初期搭載',
      category: 'builtin', categoryLabel: '初期搭載',
      renderThumbnail: host => {
        if (global.MeldexScriptNoteTemplateDefinitions?.get?.(item.id)) {
          global.MeldexScriptNoteTemplateDefinitions.renderThumbnail(item.id, host);
        } else renderSample(host, item.sample || []);
      },
    }));
    const custom = readCustom().map(({ name, value }) => {
      const types = Array.isArray(value.scenarioTypes) ? value.scenarioTypes.filter(type => type?.name) : [];
      const settings = value.editor || {};
      const base = BUILTIN.find(item => item.id === value.layoutMode) || BUILTIN[0];
      const vertical = (value.editor?.viewMode || value.viewMode || value.rubyPresentation?.writingMode) === 'vertical';
      return {
        id: 'custom:' + name, name, builtin: false, badge: 'カスタム', category: 'custom', categoryLabel: 'カスタム',
        createdAt: value.createdAt, updatedAt: value.updatedAt,
        description: [base.name, vertical ? '縦書き' : '横書き', types.length + 'タイプ',
          settings.__themeName, settings.templateRowset?.rows?.length
            ? `行セット ${settings.templateRowset.rows.length}行 × ${settings.templateRowset.repeat}回` : '行セットなし',
        ].filter(Boolean).join(' · '),
        details(host) {
          if (!types.length) return;
          const list = document.createElement('div');
          list.className = 'sn-tpl-types';
          types.forEach(type => {
            const entry = document.createElement('span');
            entry.textContent = type.name;
            const dot = document.createElement('i');
            dot.style.backgroundColor = type.textStyle?.textColor || type.textColor || settings['--sn2-base-text-color'] || 'currentColor';
            entry.prepend(dot);
            list.appendChild(entry);
          });
          host.appendChild(list);
        },
        renderThumbnail: host => types.length
          ? renderCustom(host, types, value, vertical)
          : renderSample(host, base.sample, { vertical }),
      };
    });
    return [...builtins, ...custom];
  }

  function install() {
    // class 宣言はwindowのプロパティにならないため、素の識別子で参照する。
    const Component = typeof ScriptNoteComponent !== 'undefined' ? ScriptNoteComponent : global.ScriptNoteComponent;
    if (!Component?.prototype || Component.prototype._showTemplatePicker) return;

    Component.prototype._currentTemplateId = function currentTemplateId() {
      const select = this.el?.querySelector('#scenario-note-layout-select');
      return select?.value || this._editor?.doc?.layoutMode || 'manga';
    };

    Component.prototype._syncTemplateButton = function syncTemplateButton() {
      const button = this.el?.querySelector('[data-sn-action="templatePicker"]');
      if (!button) return;
      const id = this._currentTemplateId();
      const label = id.startsWith('custom:') ? id.slice(7) : (BUILTIN.find(item => item.id === id)?.name || 'テンプレート');
      const text = button.querySelector('.sn2-template-button-label');
      if (text) text.textContent = label;
      button.title = `テンプレート: ${label}`;
      button.setAttribute('aria-label', `テンプレート: ${label}`);
    };

    Component.prototype._applyScriptNoteTemplate = async function applyScriptNoteTemplate(id) {
      const editor = this._editor;
      if (!editor?.doc) throw new Error('シナリオを開いてから適用してください');
      if (editor._readOnly) throw new Error('このシナリオは読取専用のためテンプレートを適用できません');
      const engine = global.MeldexScriptNoteTemplateDefinitions;
      if (!engine) throw new Error('シナリオテンプレート定義を読み込めませんでした');
      let prepared, rowsetChange;
      if (String(id).startsWith('custom:')) {
        const templates = typeof global._snToolReadJsonObject === 'function'
          ? global._snToolReadJsonObject(global.SN2_TEMPLATE_STORAGE_KEY || 'sn2-templates')
          : {};
        const name = String(id).slice(7);
        if (!Object.prototype.hasOwnProperty.call(templates, name)) throw new Error(`カスタムテンプレート「${name}」が見つかりません`);
        prepared = engine.prepareCustom(editor.doc, templates[name]);
        const settings = prepared.doc.editor;
        settings.rowsetTemplate = { id, createdAt: templates[name].createdAt || '' };
        if (!templates[name].editor) delete settings.templateRowset;
        if (Object.hasOwn(settings, 'templateRowset')) {
          const value = settings.templateRowset;
          if (!Array.isArray(value?.rows) || !value.rows.every(row => typeof row?.role === 'string')
              || !Number.isInteger(value.repeat) || value.repeat < 1 || value.repeat > 100) {
            throw new Error('テンプレートの行セットが不正です');
          }
        }
      } else {
        prepared = engine.prepareBuiltin(editor.doc, id);
        delete prepared.doc.editor.rowsetTemplate;
        delete prepared.doc.editor.templateRowset;
      }
      const before = editor._captureTemplateRowset();
      const selected = editor._rowsetSelectedPreset || '';
      const after = prepared.doc.editor.templateRowset || { rows: [], repeat: 1 };
      if (selected || JSON.stringify(before) !== JSON.stringify(after)) {
        rowsetChange = { before, selected, after };
      }
      // 検証済み作業コピーが完成してから履歴を積み、文書参照を保ったまま一括差し替えする。
      editor._pushUndo('テンプレート適用', rowsetChange);
      engine.commit(editor.doc, prepared);
      if (rowsetChange) editor._restoreTemplateRowset(rowsetChange.after);
      this.state.noteLayoutMode = editor.doc.layoutMode;
      editor._calcCache = null;
      editor._render();
      editor._markDirty();
      this._syncDetailPanel?.();
      this._syncEditorToggleButtons?.();
      const select = this.el?.querySelector('#scenario-note-layout-select');
      if (select) select.value = id;
      this._syncTemplateButton?.();
      return { ok: true, templateId: id, templateVersion: prepared.definition?.templateVersion || null };
    };

    Component.prototype._showTemplatePicker = function showTemplatePicker() {
      if (!global.MeldexTemplatePicker) {
        if (typeof global.showStatus === 'function') global.showStatus('テンプレート選択画面を読み込めませんでした', true);
        return false;
      }
      this._refreshTemplateSelect?.();
      const cfgKind = 'template';
      const custom = item => !item.builtin;
      const nameOf = item => item.id.slice(7);
      const after = ctx => { ctx.refresh(items()); this._syncTemplateButton(); };
      global.MeldexTemplatePicker.open({
        id: 'scriptnote-templates',
        title: 'シナリオテンプレート',
        items: items(),
        selectedId: this._currentTemplateId(),
        currentId: this._currentTemplateId(),
        footerActions: this._editor?.doc ? [{
          label: '現在の設定をテンプレートに登録', e2eId: 'scriptnote-templates-register',
          run: ctx => {
            if (nameDialogOpen()) return false;
            this._addTemplatePreset({
              allowOverwrite: false,
              onSaved: name => {
                after(ctx);
                ctx.select('custom:' + name, { reveal: true });
                ctx.setStatus(`テンプレート「${name}」を登録しました`);
              },
            });
            return false;
          },
        }] : [],
        primaryAction: {
          label: '適用',
          when: () => !!this._editor?.doc,
          run: async item => {
            const select = this.el?.querySelector('#scenario-note-layout-select');
            if (!select || !this._editor?.doc) throw new Error('シナリオを開いてから適用してください');
            if (![...select.options].some(option => option.value === item.id)) this._refreshTemplateSelect?.();
            await this._applyScriptNoteTemplate(item.id);
            this._syncTemplateButton();
            if (typeof global.showStatus === 'function') global.showStatus(`テンプレート「${item.name}」を適用しました`);
            return true;
          },
        },
        itemActions: [
          { label: '複製', when: custom, e2eId: 'scriptnote-templates-duplicate', run: (item, ctx) => {
            if (nameDialogOpen()) return false;
            this._duplicateManagedPreset(cfgKind, nameOf(item), () => after(ctx));
            return false;
          } },
          { label: '前へ', when: custom, e2eId: 'scriptnote-templates-up', run: (item, ctx) => {
            this._moveManagedPreset(cfgKind, nameOf(item), -1, () => after(ctx));
            ctx.select(item.id);
            return false;
          } },
          { label: '後へ', when: custom, e2eId: 'scriptnote-templates-down', run: (item, ctx) => {
            this._moveManagedPreset(cfgKind, nameOf(item), 1, () => after(ctx));
            ctx.select(item.id);
            return false;
          } },
          { label: '削除', danger: true, when: custom, e2eId: 'scriptnote-templates-delete', run: async (item, ctx) => {
            await this._deleteManagedPreset(cfgKind, nameOf(item), () => after(ctx));
            return false;
          } },
        ],
      });
      return true;
    };
  }

  // 取り消し・やり直しで書式が戻った時、ツールバーの表示（隠れた選択欄とボタン）を本体へ合わせる。
  global.addEventListener?.('meldex:scriptnote-history-restored', event => {
    const editor = event?.detail?.editor;
    const layoutMode = editor?.doc?.editor?.rowsetTemplate?.id || editor?.doc?.layoutMode;
    if (!layoutMode || !editor?.host) return;
    const roots = [...document.querySelectorAll('[data-sn-action="templatePicker"]')]
      .map(button => button.closest('.gb-pane-content, [data-pane-id], .tab-content') || button.parentElement?.parentElement)
      .filter(root => root && root.contains(editor.host));
    roots.forEach(root => {
      const select = root.querySelector('#scenario-note-layout-select');
      if (select && [...select.options].some(option => option.value === layoutMode)) select.value = layoutMode;
      const button = root.querySelector('[data-sn-action="templatePicker"]');
      const label = BUILTIN.find(item => item.id === (select?.value || layoutMode))?.name
        || (String(select?.value || '').startsWith('custom:') ? select.value.slice(7) : 'テンプレート');
      const text = button?.querySelector('.sn2-template-button-label');
      if (text) text.textContent = label;
      button?.setAttribute('title', `テンプレート: ${label}`);
      button?.setAttribute('aria-label', `テンプレート: ${label}`);
    });
  });

  install();
  global.MeldexScriptNoteTemplatePicker = Object.freeze({ install, builtins: () => BUILTIN.map(item => ({ ...item })) });
}(typeof globalThis !== 'undefined' ? globalThis : window));
