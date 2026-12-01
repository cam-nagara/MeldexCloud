/* 公開 HTML ランタイム生成
 *
 * 役割: 現在のビュー (page/database/csv/calendar/entity) を
 *   現テーマを完全再現した静的 HTML としてエクスポートする。
 *   + 編集不可 (input を span 化 / contenteditable 除去)
 *   + 画像埋込 / フォント埋込 / CSS 変数取込
 *   + フォーム送信ランタイム (現在表示がフォームビューの場合のみ注入)
 *
 * 生成経路は MeldexExportHtml の共通ヘルパを再利用し、`buildHtml` と
 * DOM パイプライン (cloneAndClean / convertDataRuby / embedImages / embedFont)
 * を統一する。旧 payload-rebuild 方式 (固定ライトテーマ) は廃止。
 */

const MeldexPublicRuntime = (() => {
  function _jsonForScript(payload) {
    // `<` のみエスケープして `</script>` で DOM が閉じないようにする。
    // JSON は正しい文字列リテラルを含むので二重引用符はそのまま。
    return JSON.stringify(payload || {}).replace(/</g, '\\u003c');
  }

  // ==========================================================================
  // ランタイムスクリプト: 公開 HTML に注入されてクライアントで動作する。
  //   - フォーム送信 (form[data-publish-form] があれば有効化)
  //   - 現バージョンではタブ切替はサポートしない (単一ビュー公開)
  // ==========================================================================
  // ランタイムスクリプト: 公開 HTML 内でフォーム入力を収集し POST する。
  // - checkbox: チェック状態を 'true' / 'false' の文字列で明示送信 (未チェックも区別)
  // - image (file): 各ファイルを base64 data URL に読み込み、バックエンド契約の
  //   [{filename, type, data_url}, ...] 形式 JSON 文字列で送信
  // - その他: input.value をそのまま送信
  // 入力種別は _buildFormInputRow が付与する data-form-type で判別。
  const RUNTIME_SCRIPT = "(function(){\n"
    + "  function init() {\n"
    + "  var cfgEl = document.getElementById('meldex-publish-cfg');\n"
    + "  var cfg = {};\n"
    + "  try { cfg = JSON.parse(cfgEl && cfgEl.textContent || '{}'); } catch (e) {}\n"
    + "  var form = document.querySelector('form[data-publish-form]');\n"
    + "  if (!form) return;\n"
    + "  var msg = document.getElementById('meldex-publish-msg');\n"
    + "  var pendingKey = '', pendingId = '', pendingName = '';\n"
    + "  function successMessage() { return cfg.success_message || cfg.successMessage || '送信しました'; }\n"
    + "  function pad2(value) { return String(value).padStart(2, '0'); }\n"
    + "  function templateEntityName(template) {\n"
    + "    var d = new Date();\n"
    + "    return String(template || 'フォーム送信 {yyyy}-{MM}-{dd} {HH}:{mm}')\n"
    + "      .replace(/\\{yyyy\\}/g, String(d.getFullYear()))\n"
    + "      .replace(/\\{MM\\}/g, pad2(d.getMonth() + 1))\n"
    + "      .replace(/\\{dd\\}/g, pad2(d.getDate()))\n"
    + "      .replace(/\\{HH\\}/g, pad2(d.getHours()))\n"
    + "      .replace(/\\{mm\\}/g, pad2(d.getMinutes()))\n"
    + "      .replace(/\\{ss\\}/g, pad2(d.getSeconds()));\n"
    + "  }\n"
    + "  function buildEntityName(fields) {\n"
    + "    var source = cfg.form_entity_name_source || cfg.formEntityNameSource || null;\n"
    + "    if (!source || typeof source !== 'object') return '';\n"
    + "    if (source.kind === 'property') {\n"
    + "      var prop = String(source.property || '');\n"
    + "      return prop ? String(fields[prop] || '').trim().slice(0, 80) : '';\n"
    + "    }\n"
    + "    if (source.kind === 'timestamp') return templateEntityName('フォーム送信 {yyyy}-{MM}-{dd} {HH}-{mm}-{ss}');\n"
    + "    if (source.kind === 'template') return templateEntityName(source.template || '');\n"
    + "    return '';\n"
    + "  }\n"
    + "  function postFeedbackToGoogle(payload) {\n"
    + "    var url = String(cfg.feedback_google_url || '').trim();\n"
    + "    if (!cfg.feedback_relay_enabled || !/^https:\\/\\/script\\.google\\.com\\/macros\\/s\\//.test(url)) return;\n"
    + "    try {\n"
    + "      fetch(url, {\n"
    + "        method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain;charset=utf-8' },\n"
    + "        body: JSON.stringify({ app: 'Meldex', kind: 'feedback', sheet: cfg.feedback_google_sheet || 'feedback', payload: payload, sentAt: new Date().toISOString() })\n"
    + "      });\n"
    + "    } catch (err) {}\n"
    + "  }\n"
    + "  function readFileAsDataUrl(file) {\n"
    + "    return new Promise(function (resolve, reject) {\n"
    + "      var r = new FileReader();\n"
    + "      r.onload = function () { resolve(String(r.result || '')); };\n"
    + "      r.onerror = function () { reject(r.error || new Error('read failed')); };\n"
    + "      r.readAsDataURL(file);\n"
    + "    });\n"
    + "  }\n"
    + "  async function collectFields() {\n"
    + "    var fields = Object.create(null);\n"
    + "    // name 属性付きの入力要素を全部見る (checkbox / file も含めて明示的に処理)\n"
    + "    var els = form.querySelectorAll('input[name], textarea[name], select[name]');\n"
    + "    for (var i = 0; i < els.length; i += 1) {\n"
    + "      var el = els[i];\n"
    + "      var name = el.getAttribute('name');\n"
    + "      if (!name) continue;\n"
    + "      var type = (el.dataset && el.dataset.formType) || el.type || 'text';\n"
    + "      if (type === 'checkbox' || el.type === 'checkbox') {\n"
    + "        fields[name] = el.checked ? 'true' : 'false';\n"
    + "        continue;\n"
    + "      }\n"
    + "      if (type === 'image' || el.type === 'file') {\n"
    + "        var files = Array.from(el.files || []);\n"
    + "        var items = [];\n"
    + "        for (var j = 0; j < files.length; j += 1) {\n"
    + "          var f = files[j];\n"
    + "          try {\n"
    + "            var dataUrl = await readFileAsDataUrl(f);\n"
    + "            items.push({ filename: f.name, type: f.type || '', data_url: dataUrl });\n"
    + "          } catch (err) { throw new Error('画像を読み込めませんでした: ' + (f && f.name || '添付ファイル')); }\n"
    + "        }\n"
    + "        fields[name] = JSON.stringify(items);\n"
    + "        continue;\n"
    + "      }\n"
    + "      if (el.type === 'radio') {\n"
    + "        if (el.checked) fields[name] = el.value;\n"
    + "        else if (!(name in fields)) fields[name] = '';\n"
    + "        continue;\n"
    + "      }\n"
    + "      fields[name] = el.value != null ? String(el.value) : '';\n"
    + "    }\n"
    + "    return fields;\n"
    + "  }\n"
    + "  form.addEventListener('input', function (e) { if (e.target.setCustomValidity) e.target.setCustomValidity(''); });\n"
    + "  form.addEventListener('submit', async function (e) {\n"
    + "    e.preventDefault();\n"
    + "    if (!cfg.form_submit_enabled) { if (msg) msg.textContent = '現在受付停止中です'; return; }\n"
    + "    if (form._meldexSubmitting) return;\n"
    + "    form._meldexSubmitting = true;\n"
    + "    var submitButton = form.querySelector('button[type=submit]'), wasDisabled = submitButton && submitButton.disabled;\n"
    + "    if (submitButton) submitButton.disabled = true;\n"
    + "    try {\n"
    + "    var limited = form.querySelectorAll('[data-form-min-length], [data-form-max-length]');\n"
    + "    for (var n = 0; n < limited.length; n += 1) {\n"
    + "      var input = limited[n], raw = String(input.value || '').trim(), error = '';\n"
    + "      if (input.disabled || !raw) continue;\n"
    + "      var length = Array.from(raw).length, label = input.getAttribute('aria-label') || input.name;\n"
    + "      if (input.dataset.formMinLength !== undefined && length < Number(input.dataset.formMinLength)) error = label + ' は ' + input.dataset.formMinLength + ' 文字以上で入力してください';\n"
    + "      if (input.dataset.formMaxLength !== undefined && length > Number(input.dataset.formMaxLength)) error = label + ' は ' + input.dataset.formMaxLength + ' 文字以内で入力してください';\n"
    + "      input.setCustomValidity(error);\n"
    + "      if (error) { if (msg) msg.textContent = error; input.reportValidity(); return; }\n"
    + "    }\n"
    + "    if (msg) msg.textContent = '送信中...';\n"
    + "    var fields = Object.create(null);\n"
    + "    try { fields = await collectFields(); } catch (err) {\n"
    + "      if (msg) msg.textContent = '入力収集失敗: ' + (err && err.message || err);\n"
    + "      return;\n"
    + "    }\n"
    + "    var body = {\n"
    + "      db_path: cfg.db_path || '',\n"
    + "      token: cfg.form_submit_token || '',\n"
    + "      form_id: cfg.form_id || '',\n"
    + "      form_source_id: cfg.form_source_id || '',\n"
    + "      name: buildEntityName(fields),\n"
    + "      fields: fields\n"
    + "    };\n"
    + "    var key = JSON.stringify([body.form_source_id, body.token, body.form_id, fields]);\n"
    + "    if (key !== pendingKey) {\n"
    + "      var bytes = new Uint8Array(16); crypto.getRandomValues(bytes);\n"
    + "      pendingId = Array.from(bytes).map(function(v){return v.toString(16).padStart(2,'0');}).join('');\n"
    + "      pendingKey = key; pendingName = body.name;\n"
    + "    }\n"
    + "    body.submission_id = pendingId; body.name = pendingName;\n"
    + "    try {\n"
    + "      if (cfg.intake) {\n"
    + "        await MeldexCloudFormRelay.submitViaCloud(cfg.intake, body);\n"
    + "        if (msg) msg.textContent = '回答を受け付けました。作成者がMeldexを開くとシートへ反映されます';\n"
    + "        pendingKey = ''; form.reset(); return;\n"
    + "      }\n"
    + "      var res = await fetch(cfg.submit_url || '/api/public-form/submit', {\n"
    + "        method: 'POST', headers: { 'Content-Type': 'application/json' },\n"
    + "        body: JSON.stringify(body)\n"
    + "      });\n"
    + "      if (msg) msg.textContent = res.ok ? successMessage() : ('送信失敗 (' + res.status + ')');\n"
    + "      if (res.ok) {\n"
    + "        postFeedbackToGoogle({ dbPath: body.db_path, formId: body.form_id, fields: fields, source: 'public-form', userAgent: navigator.userAgent || '' });\n"
    + "        pendingKey = ''; form.reset();\n"
    + "      }\n"
    + "    } catch (err) {\n"
    + "      if (msg) msg.textContent = '送信失敗: ' + (err && err.message || err);\n"
    + "    }\n"
    + "    } finally { form._meldexSubmitting = false; if (submitButton) submitButton.disabled = !!wasDisabled; }\n"
    + "  });\n"
    + "  }\n"
    + "  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();\n"
    + "})();";

  // ==========================================================================
  // ビュータイプごとの入力要素取得・CSS ファイル・追加 CSS を決定
  // ==========================================================================
  function _resolveViewDef(viewType, publishCfg) {
    if (viewType === 'page' || viewType === 'entity') {
      const el = viewType === 'entity'
        ? document.getElementById('entity-view')
        : (window.GBEditorHost?.surfaceElement?.('page-content') || document.getElementById('page-content'));
      // ノート本文の組方向は公開HTMLにも反映する。スタイル本体は gb-export-html.js の
      // noteExportCss と共有して、書き出し・画像・公開で見た目がずれないようにする。
      const noteVertical = viewType === 'page'
        && !!(window.MeldexNoteWritingMode && window.MeldexNoteWritingMode.isVertical(el));
      const noteCss = (typeof MeldexExportHtml !== 'undefined' && MeldexExportHtml.noteExportCss)
        ? MeldexExportHtml.noteExportCss(noteVertical)
        : '#page-content, [id="page-content"] { padding: 16px 60px; line-height: 1.7; max-width: 900px; margin: 0 auto; }\n'
          + 'ruby { ruby-position: over; }\n'
          + 'rt { font-size: 0.55em; line-height: 1; color: inherit; opacity: 0.75; }\n';
      return {
        el,
        // エントリはエントリレイアウト（自由配置キャンバス）を表示している場合があるため、
        // そのスタイルも同梱する（無ければ未使用のCSSが増えるだけで無害）
        cssFiles: viewType === 'entity'
          ? ['gb-tools.css', 'gb-ui.css', 'gb-db-entity-layout.css']
          : ['gb-tools.css', 'gb-ui.css'],
        extraCss:
          noteCss + '\n'
          + '#entity-view { padding: 16px 60px; line-height: 1.7; max-width: 900px; margin: 0 auto; box-sizing: border-box; }\n',
        preTransform: viewType === 'entity' ? _preTransformEntityViewForPublish : undefined,
        // 画面と同じ見た目にする（祖先の変数・文字設定の固定、アプリの基本リセット、ルビの組み方）
        inheritComputedContext: true,
        keepDataRuby: true,
        appReset: true,
        notFound: 'ノートが開かれていません',
      };
    }
    if (viewType === 'database' || viewType === 'form-app') {
      const app = viewType === 'form-app' ? publishCfg.form_app : null;
      // 現在の DB ビューモードで分岐: フォームビューならフォームを、それ以外はテーブルを公開
      const dbPath = app?.ctx.dbPath || (typeof state !== 'undefined' && state.currentDbPath) || '';
      const viewMode = app ? 'form' : (typeof getCurrentViewMode === 'function' && dbPath) ? getCurrentViewMode(dbPath) : (state?.view || 'pivot');
      if (viewMode === 'form') {
        // 公開用フォームを新規構築 (_buildFormAnswerPanel で publicMode=true 指定)
        const props = app?.ctx.pivotData?.properties || state.pivotData?.properties || [];
        const propTypes = (typeof getPropertyTypes === 'function') ? getPropertyTypes(dbPath, app?.ctx) || {} : {};
        const formCfg = app ? app.getConfig(props, propTypes) : (typeof getActiveFormConfig === 'function')
          ? getActiveFormConfig(dbPath, props, propTypes)
          : null;
        if (!formCfg) return { el: null, cssFiles: [], extraCss: '', notFound: 'フォーム設定を取得できません' };
        let formEl = null;
        if (typeof _buildFormAnswerPanel === 'function') {
          formEl = _buildFormAnswerPanel(dbPath, formCfg, propTypes, true);
        }
        if (!formEl) return { el: null, cssFiles: [], extraCss: '', notFound: 'フォームを構築できません' };
        // 送信ランタイム検出用マーカー
        formEl.setAttribute('data-publish-form', '1');
        // ランタイムスクリプトが何らかの理由で動作しない場合でも、
        // デフォルト submit によるページリロードを抑止する。
        // action="javascript:void(0)" は form のネイティブ送信を無害化。
        formEl.setAttribute('action', 'javascript:void(0)');
        // DOM に接続しないまま cloneAndClean に渡す
        // （_buildFormAnswerPanel は computed style に依存しないため DOM 接続不要）
        return {
          el: formEl,
          preserveFormControls: true,
          runtimeExtras: {
            form_id: formCfg?.id || '',
            success_message: formCfg?.successMessage || '送信しました',
            feedback_relay_enabled: !!formCfg?.betaFeedbackRelay,
            ...(formCfg?.entityNameProp ? { form_entity_name_source: { kind: 'property', property: formCfg.entityNameProp } } : {}),
          },
          cssFiles: ['gb-tools.css', 'gb-ui.css'],
          extraCss:
            'body { padding: 24px; }\n'
            + 'form[data-publish-form] { max-width: 680px; margin: 0 auto; }\n'
            // getStaticCss の `input,textarea,select { display:none !important; }` を
            // 高特異度セレクタで上書き (pointer-events/cursor も有効化)
            + 'form[data-publish-form] input,\n'
            + 'form[data-publish-form] textarea,\n'
            + 'form[data-publish-form] select {\n'
            + '  display: revert !important;\n'
            + '  pointer-events: auto !important;\n'
            + '  cursor: text !important;\n'
            + '}\n'
            + 'form[data-publish-form] input[type="checkbox"],\n'
            + 'form[data-publish-form] input[type="radio"] { cursor: pointer !important; }\n'
            + 'form[data-publish-form] button,\n'
            + 'form[data-publish-form] button[type="submit"] {\n'
            + '  display: revert !important;\n'
            + '  pointer-events: auto !important;\n'
            + '  cursor: pointer !important;\n'
            + '  opacity: 1 !important;\n'
            + '}\n',
          notFound: 'フォームを構築できません',
        };
      }
      // 表ビュー以外（ツリー・ギャラリー・カンバン・タイムライン・チャート・グラフ）は、
      // 表示中のビューの領域をそのまま公開する（表の要素を固定で拾うと別のビューを書き出す）
      const viewEl = _visibleDatabaseViewElement(viewMode);
      if (viewEl && viewEl.id !== 'pivot-table') {
        return {
          el: viewEl,
          cssFiles: ['gb-tools.css', 'gb-ui.css'],
          extraCss: 'body { padding: 16px; }\n',
          notFound: 'シートのビューが表示されていません',
        };
      }
      return {
        el: (window.GBEditorHost?.surfaceElement?.('pivot-table') || document.getElementById('pivot-table')),
        cssFiles: ['gb-tools.css', 'gb-ui.css'],
        extraCss:
          'body { padding: 16px; }\n'
          + 'table { border-collapse: collapse; table-layout: fixed; width: 100%; }\n'
          + 'th, td { border: 1px solid var(--border, #333); padding: 4px 8px; }\n'
          + 'thead { position: static; }\n',
        notFound: 'シートが開かれていません',
        preTransform: _preTransformDatabaseTable,
      };
    }
    if (viewType === 'csv') {
      return {
        el: _visibleCsvTable(),
        cssFiles: [],
        extraCss:
          'body { padding: 16px; }\n'
          + 'table { border-collapse: collapse; table-layout: auto; }\n'
          + 'th, td { border: 1px solid var(--border, #333); padding: 4px 8px; white-space: pre-wrap; }\n'
          + 'thead th { background: var(--bg2, #252525); position: static; }\n',
        notFound: 'CSV が開かれていません',
      };
    }
    if (viewType === 'calendar') {
      const calRoot = document.querySelector('.gb-cal-root');
      return {
        el: calRoot,
        cssFiles: ['gb-tools.css', 'gb-ui.css'],
        extraCss: 'body { padding: 16px; }\n',
        notFound: 'カレンダーが開かれていません',
      };
    }
    if (viewType === 'board') {
      const snapshot = publishCfg?.board_snapshot;
      if (snapshot?.schema !== 'meldex.board-publish-snapshot.v1'
        || snapshot.contextPolicy !== 'saved-active-board'
        || !snapshot.canvasHtml
        || !snapshot.bounds?.width
        || !snapshot.bounds?.height) {
        return { el: null, cssFiles: [], extraCss: '', notFound: '保存済みボードの公開スナップショットを確認できません' };
      }
      const holder = document.createElement('div');
      holder.innerHTML = snapshot.canvasHtml;
      const el = holder.firstElementChild;
      const bounds = snapshot.bounds;
      return {
        el,
        disposeEl: holder,
        preFrozen: !!snapshot.frozen,
        preFrozenCss: snapshot.frozenCss || '',
        backdropColor: snapshot.backdropColor || '',
        frozenExtraCss: '#bd-canvas { margin: 0 auto; }',
        cssFiles: ['gb-tools.css', 'gb-ui.css'],
        extraCss: 'body { padding: 16px; }\n#bd-canvas { margin: 0 auto; }\n',
        notFound: 'ボードの公開内容を構築できません',
        preTransform: (_original, clone) => {
          clone.style.position = 'relative';
          clone.style.flex = 'none';
          clone.style.width = bounds.width + 'px';
          clone.style.height = bounds.height + 'px';
          clone.style.overflow = 'hidden';
          const world = clone.querySelector('[data-bd-role="world"]');
          if (!world) return;
          world.style.position = 'absolute';
          world.style.left = '0';
          world.style.top = '0';
          world.style.transformOrigin = '0 0';
          world.style.transform = `translate(${-bounds.x0}px, ${-bounds.y0}px)`;
          world.querySelectorAll('[data-bd-role="svg"]').forEach(svg => {
            svg.setAttribute('width', String(bounds.width));
            svg.setAttribute('height', String(bounds.height));
            svg.style.width = bounds.width + 'px';
            svg.style.height = bounds.height + 'px';
            svg.style.overflow = 'visible';
          });
          const resizeLayer = world.querySelector('[data-bd-role="resize-layer"]');
          if (resizeLayer) resizeLayer.innerHTML = '';
          clone.querySelectorAll('.bd-selected, .bd-selection-preview, .bd-drag-preview')
            .forEach(node => node.classList.contains('bd-selected') ? node.classList.remove('bd-selected') : node.remove());
        },
        runtimeExtras: {
          publish_manifest: {
            schema: 'meldex.publish-manifest.v1',
            kind: 'board',
            context_policy: 'saved-active-board',
            active_board_view_id: snapshot.activeBoardViewId || '',
            source_revision: snapshot.sourceRevision || '',
          },
        },
      };
    }
    return { el: null, cssFiles: [], extraCss: '', notFound: 'この種別は公開 HTML 未対応です' };
  }

  const DATABASE_VIEW_ELEMENT_IDS = {
    pivot: 'pivot-table', tree: 'tree-view', gallery: 'gallery-view', kanban: 'kanban-view',
    timeline: 'timeline-view', chart: 'chart-view', graph: 'graph-view',
  };

  function _isShown(el) {
    if (!el?.isConnected) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  }

  function _visibleDatabaseViewElement(viewMode) {
    const id = DATABASE_VIEW_ELEMENT_IDS[viewMode] || 'pivot-table';
    const el = document.getElementById(id);
    if (_isShown(el)) return el;
    return Object.values(DATABASE_VIEW_ELEMENT_IDS).map(key => document.getElementById(key)).find(_isShown) || el;
  }

  // CSV は通常シートと同じ表（#pivot-table）で表示される。サブパネル等では専用の描画先へ出る。
  // 画面に出ていない旧来の表示領域を書き出さないよう、表示中の表を選ぶ。
  function _visibleCsvTable() {
    const sheetMode = typeof _csvSheetModeActive !== 'undefined' && _csvSheetModeActive;
    if (sheetMode) {
      const table = (window.GBEditorHost?.surfaceElement?.('pivot-table') || document.getElementById('pivot-table'));
      if (table?.isConnected) return table;
    }
    const container = typeof _csvTableContainerEl === 'function'
      ? _csvTableContainerEl()
      : document.getElementById('csv-table-container');
    return container ? container.querySelector('table') : null;
  }

  // DB テーブル: 列幅とステータスバッジ色を computed value でインライン化
  // (これがないとクローン側では getComputedStyle が効かない)
  // エントリのフルページにエントリレイアウトが表示されている場合の公開用静的化。
  // タブ行・編集ツールバー・セルの編集チロームは公開HTMLでは操作できないため取り除く。
  // キャンバスは表示時点のフィット縮尺のまま静的スナップショットとして残す。
  function _preTransformEntityViewForPublish(originalEl, clone) {
    clone.querySelectorAll(
      '[data-e2e-id="entity-layout-tabbar"], .el-edit-toolbar, .el-cell-remove, .el-cell-settings, .el-cell-resize'
    ).forEach(node => node.remove());
    clone.querySelectorAll('.el-cell.el-editable').forEach(node => node.classList.remove('el-editable'));
    clone.querySelectorAll('.el-viewport.el-editing').forEach(node => node.classList.remove('el-editing'));
  }

  function _preTransformDatabaseTable(originalEl, clone) {
    if (!originalEl || !clone) return;
    const origCells = originalEl.querySelectorAll('th, td');
    const cellWidths = Array.from(origCells).map(c => c.getBoundingClientRect().width);
    const cloneCells = clone.querySelectorAll('th, td');
    cellWidths.forEach((w, i) => {
      if (cloneCells[i]) {
        cloneCells[i].style.width = w + 'px';
        cloneCells[i].style.minWidth = w + 'px';
      }
    });
    const origBadges = originalEl.querySelectorAll('[class*="status-"]');
    const cloneBadges = clone.querySelectorAll('[class*="status-"]');
    origBadges.forEach((b, i) => {
      if (!cloneBadges[i]) return;
      const cs = getComputedStyle(b);
      cloneBadges[i].style.backgroundColor = cs.backgroundColor;
      cloneBadges[i].style.color = cs.color;
    });
  }

  // ==========================================================================
  // 公開 HTML 構築メイン: viewType + publish 設定から自己完結 HTML 文字列を返す
  // ==========================================================================
  async function buildPublishHtml(viewType, publishCfg, options) {
    publishCfg = publishCfg || {};
    const assetCollector = options?.assetCollector || null;
    if (typeof MeldexExportHtml === 'undefined') {
      showStatus('HTML 出力エンジンを読み込めませんでした', true);
      return null;
    }
    const def = _resolveViewDef(viewType, publishCfg);
    if (!def.el) {
      showStatus(def.notFound || '公開対象が見つかりません', true);
      return null;
    }
    try {
      // 画面に表示中の要素は、計算済みスタイルを固定して画面と同じ見た目で書き出す。
      // 画面に無い要素（公開フォーム・保存済みスナップショット）は従来どおりCSSで組む。
      const freeze = !def.preserveFormControls && !!def.el.isConnected
        && typeof MeldexExportHtml.freezeComputedStyles === 'function';
      const frozen = freeze || !!def.preFrozen;
      const frozenCss = [];
      let frozenBackdrop = '';
      // DOM クローン → 見た目の固定 → クリーンアップ → ルビ変換 → preTransform → 画像埋込
      const clone = MeldexExportHtml.cloneAndClean(def.el, {
        preserveFormControls: !!def.preserveFormControls,
        freezeStyles: freeze,
        frozenCssOut: frozenCss,
      });
      if (def.preFrozenCss) frozenCss.push(def.preFrozenCss);
      if (!frozen && def.inheritComputedContext && typeof MeldexExportHtml.applyComputedContext === 'function') {
        MeldexExportHtml.applyComputedContext(def.el, clone);
      }
      if (!frozen && !def.keepDataRuby) MeldexExportHtml.convertDataRuby(clone);
      if (typeof def.preTransform === 'function') def.preTransform(def.el, clone);
      await MeldexExportHtml.embedImages(clone, assetCollector);
      MeldexExportHtml.sanitizePublishedClone(clone, {
        preserveFormControls: !!def.preserveFormControls,
      });

    // CSS: ルート変数 + 追加 CSS ファイル + ビュー固有 CSS + 公開ランタイム CSS
    const varDecls = typeof MeldexExportHtml.collectCssVars === 'function'
      ? MeldexExportHtml.collectCssVars()
      : '';
    let cssText = ((frozen || def.appReset) && MeldexExportHtml.APP_RESET_CSS ? MeldexExportHtml.APP_RESET_CSS + '\n' : '')
      + ':root { ' + varDecls + ' }\n';
    cssText += 'html, body { margin: 0; padding: 0; background: var(--bg, #1e1e1e); color: var(--fg, #d4d4d4);'
      + ' font-family: var(--ui-font, "Noto Sans JP", "Hiragino Sans", "Yu Gothic UI", "Meiryo", sans-serif);'
      + ' font-size: var(--ui-font-size, 15px); }\n';
    const inlineCss = async text => (MeldexExportHtml.inlineCssAssets
      ? MeldexExportHtml.inlineCssAssets(text, document.baseURI, assetCollector)
      : text);
    if (frozen) {
      // 見た目は各要素へ固定済み。アプリのCSSを足すと、画面では効いていない規則が効いてずれる。
      cssText += 'body { padding: 16px; }\n';
      // 画面で要素の後ろに見えている色を下地にする（半透明の背景・罫線の色を画面と同じにする）
      const backdrop = def.backdropColor || (freeze && typeof MeldexExportHtml.backdropColor === 'function'
        ? MeldexExportHtml.backdropColor(def.el) : '');
      if (backdrop) cssText += `html, body { background: ${backdrop}; }\n`;
      frozenBackdrop = backdrop;
      cssText += await inlineCss(frozenCss.filter(Boolean).join('\n')) + '\n';
      if (typeof MeldexExportHtml.frozenPublishCss === 'function') cssText += MeldexExportHtml.frozenPublishCss() + '\n';
      if (def.frozenExtraCss) cssText += def.frozenExtraCss + '\n';
    } else {
      for (const f of def.cssFiles) {
        cssText += await MeldexExportHtml.fetchCss(f, undefined, assetCollector) + '\n';
      }
      cssText += await inlineCss(def.extraCss) + '\n';
    }
    // 公開ランタイム用の補助スタイル (メッセージ表示等)
    cssText += '#meldex-publish-msg { margin-top: 10px; color: var(--accent, #4a90d9); font-size: 13px; }\n';

    // フォント埋込 (publish 設定で制御)
    // 画面で使っている太さのフォントを埋め込む（通常の太さだけだと太字が合成の太字になり形が変わる）
    const fontWeights = freeze && typeof MeldexExportHtml.usedFontWeights === 'function'
      ? MeldexExportHtml.usedFontWeights(def.el)
      : (def.fontWeights || undefined);
    // 使っている文字だけのフォント（画面と同じ書体）を埋め込む。作れない環境では同梱のフォントを丸ごと埋め込む
    let fontCss = '';
    if (publishCfg.embed_font !== false) {
      const subset = freeze && typeof MeldexExportHtml.subsetFontCss === 'function'
        ? await MeldexExportHtml.subsetFontCss(def.el)
        : null;
      fontCss = subset?.css || await MeldexExportHtml.embedFont(fontWeights, assetCollector);
    }

    const isFormPublication = !!def.preserveFormControls && !!(clone.matches?.('form[data-publish-form]') || clone.querySelector('form[data-publish-form]'));
    // ランタイム設定は公開フォームにだけ埋め込む。通常公開へdb pathやtokenを
    // 混ぜない。
    const runtimeCfg = isFormPublication ? {
      db_path: viewType === 'form-app' ? '' : publishCfg.db_path || (typeof state !== 'undefined' && state.currentDbPath) || '',
      form_source_id: publishCfg.form_source_id || '',
      title: publishCfg.title || '',
      intake: publishCfg.intake || null,
      form_submit_enabled: !!publishCfg.form_submit_enabled,
      form_submit_token: publishCfg.form_submit_token || '',
      form_id: publishCfg.form_id || '',
      success_message: publishCfg.success_message || publishCfg.successMessage || '',
      form_entity_name_source: publishCfg.form_entity_name_source || publishCfg.formEntityNameSource || null,
      feedback_relay_enabled: !!publishCfg.feedback_relay_enabled,
      feedback_google_url: publishCfg.feedback_google_url || (window.MeldexReleaseConfig?.betaFeedback?.googleWebAppUrl || ''),
      feedback_google_sheet: publishCfg.feedback_google_sheet || (window.MeldexReleaseConfig?.betaFeedback?.feedbackSheetName || 'feedback'),
      submit_url: publishCfg.intake ? '' : (publishCfg.submit_url
        || (publishCfg.server_public_url
          ? String(publishCfg.server_public_url).replace(/\/+$/, '') + '/api/public-form/submit'
          : '')),
      ...(def.runtimeExtras || {}),
    } : {};
    const connectOrigins = [];
    if (isFormPublication) {
      for (const value of [runtimeCfg.submit_url, runtimeCfg.feedback_google_url]) {
        try {
          const url = new URL(String(value || ''), document.baseURI);
          if (url.protocol === 'https:' || url.protocol === 'http:') connectOrigins.push(url.origin);
        } catch {}
      }
    }
    const assetSource = assetCollector ? "'self' data:" : 'data:';
    const csp = isFormPublication
      ? `default-src 'none'; style-src 'unsafe-inline'; img-src ${assetSource}; font-src ${assetSource}; script-src 'unsafe-inline'; connect-src ${Array.from(new Set(connectOrigins)).join(' ') || "'none'"}; form-action 'none'`
      : `default-src 'none'; style-src 'unsafe-inline'; img-src ${assetSource}; font-src ${assetSource}; media-src ${assetSource}; form-action 'none'`;
    const relayScript = runtimeCfg.intake ? MeldexCloudFormRelay.publicRuntimeSource() : '';
    const extraHeadHtml = '<meta http-equiv="Content-Security-Policy" content="'
      + MeldexEscape.html(csp) + '">\n'
      + (isFormPublication
        ? '<script type="application/json" id="meldex-publish-cfg">'
          + _jsonForScript(runtimeCfg)
          + '</script>\n' + (relayScript ? '<script>' + relayScript.replace(/<\/script/gi, '<\\/script') + '</script>\n' : '') + '<script>' + RUNTIME_SCRIPT + '</script>'
        : '');

    // body: クローン済み HTML + メッセージ領域
    // 画面でアプリの部品と同じ描画面に描かれる本文は、図形の縁のにじませ方を画面とそろえる
    // （本文の外の余白に、下地と同じ色の見えない図形を置く。gb-export-html.js の説明参照）。
    const rasterParity = freeze && typeof MeldexExportHtml.rasterParityHtml === 'function'
      ? MeldexExportHtml.rasterParityHtml(def.el, frozenBackdrop) : '';
    const bodyHtml = rasterParity + clone.outerHTML + (isFormPublication ? '\n<div id="meldex-publish-msg"></div>' : '');

    const title = publishCfg.title || (typeof _getViewTitle === 'function' ? _getViewTitle(viewType) : 'Meldex');
      return MeldexExportHtml.buildHtml(title, bodyHtml, cssText, fontCss, extraHeadHtml, { frozen });
    } finally {
      // 画面外に一時配置したフォーム等の仮要素を破棄
      if (def.disposeEl && def.disposeEl.parentNode) {
        try { def.disposeEl.parentNode.removeChild(def.disposeEl); } catch {}
      }
    }
  }

  async function buildPublishPackage(viewType, publishCfg) {
    if (typeof MeldexExportHtml?.createAssetCollector !== 'function') {
      return { html: await buildPublishHtml(viewType, publishCfg), assets: [] };
    }
    const assetCollector = MeldexExportHtml.createAssetCollector();
    const html = await buildPublishHtml(viewType, publishCfg, { assetCollector });
    return { html, assets: assetCollector.assets.slice() };
  }

  return {
    buildPublishHtml,
    buildPublishPackage,
  };
})();
