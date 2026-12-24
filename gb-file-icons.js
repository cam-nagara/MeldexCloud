/* Document icons share the callout picker and its image registration UI. */
(function (global) {
  'use strict';
  // フォルダのアイコンは変更できない（2026-12-05 利用者判断。色の変更は従来どおり可）。既に保存済みのフォルダのアイコンも表示しない。
  const supported = new Set(['page', 'database', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'chart', 'graph', 'board', 'calendar', 'scenario', 'scriptnote', 'timer', 'form-app', 'map', 'chat']);
  const cache = new Map();
  const pending = new Set();
  const providers = new WeakMap();
  let providerSerial = 0;
  const header = /^\uFEFF?---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/;
  // .mel-board は拡張子が .mel-* でも先頭にフロントマターを持つMarkdown形式。中身で判定する。
  // 新形式の文書（.mbrd / .mnot / .msht など）は、中の本文の種類でJSONかフロントマターかを決める（本体の保存先と同じ判定）。
  const packageBody = path => global.MeldexDocumentPackage?.formatForPath?.(path || '')?.[1] || '';
  const isJson = (path, text) => (packageBody(path) ? /\.json$/i.test(packageBody(path)) : /\.(?:json|mfrm|mel-[a-z-]+)$/i.test(path || ''))
    && !/^\uFEFF?---(?:\r?\n|$)/.test(String(text || ''));
  function readFields(text, path) {
    if (!String(text || '').trim()) return {};
    if (isJson(path, text)) {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('メタデータの形式が不正です');
      return data;
    }
    const match = String(text).match(header);
    if (!match && /^\uFEFF?---(?:\r?\n|$)/.test(text)) throw new Error('メタデータを読み取れません');
    const result = {};
    for (const key of ['display_icon', 'display_icon_source', 'file_icon_metadata_only']) {
      const matches = [...(match?.[1] || '').matchAll(new RegExp('^' + key + ': *([^\\r\\n]*)$', 'gm'))];
      if (matches.length > 1) throw new Error('アイコンのメタデータが重複しています');
      if (matches.length) {
        const raw = matches[0][1].trim();
        result[key] = raw.startsWith('"') || raw === 'true' || raw === 'false' ? JSON.parse(raw) : raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1,-1).replace(/''/g, "'") : raw;
      }
    }
    return result;
  }
  function writeFields(text, fields, path) {
    const data = readFields(text, path);
    if (isJson(path, text)) return JSON.stringify({...data, ...fields}, null, 2);
    const match = String(text || '').match(header);
    let raw = match?.[1] || '';
    for (const [key, value] of Object.entries(fields)) {
      const line = key + ': ' + JSON.stringify(value);
      if (Object.prototype.hasOwnProperty.call(data, key)) {
        if (/^[|>]/.test(String(data[key]))) throw new Error('このアイコン設定は変更できません');
        raw = raw.replace(new RegExp('^' + key + ':[^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*', 'm'), line);
      } else raw += (raw ? '\n' : '') + line;
    }
    return '---\n' + raw + '\n---\n' + (match ? text.slice(match[0].length) : text || '');
  }
  // 通常の保存の入口（Cloud版の /file 保存）で通す。フォルダの表示設定（folder_display）も同じく守る。
  function preserve(newText, oldText, path) {
    const kept = preserveIcon(newText, oldText, path);
    const folderDisplay = global.MeldexFolderDisplaySettings?.preserve;
    return typeof folderDisplay === 'function' ? folderDisplay(kept, oldText, path) : kept;
  }
  function preserveIcon(newText, oldText, path) {
    if (!String(oldText || '').trim()) return newText;
    if (!/^display_icon(?:_source)?:|"display_icon(?:_source)?"\s*:/m.test(oldText)) return newText;
    const old = readFields(oldText, path), incoming = readFields(newText, path);
    const fields = Object.fromEntries(['display_icon','display_icon_source'].filter(k => Object.prototype.hasOwnProperty.call(old,k)).map(k => [k,old[k]]));
    return Object.entries(fields).every(([k,v]) => incoming[k] === v) ? newText : writeFields(newText, fields, path);
  }
  function normalize(spec) {
    if (spec === '') return '';
    if (typeof spec !== 'string' || spec.length > 2500) throw new Error('アイコンの形式が不正です');
    const parsed = GBIconAssets.parseSpec(spec);
    if (!['lucide', 'material', 'pack', 'noto', 'image'].includes(parsed.type) || !parsed.spec || /[\x00-\x1f\x7f]/.test(parsed.spec)) throw new Error('アイコンの形式が不正です');
    if (parsed.type === 'lucide' && !/^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(parsed.name)) throw new Error('アイコンの形式が不正です');
    if (parsed.type === 'noto') {
      const points = parsed.spec.slice(5).split('-').map(part => parseInt(part,16));
      if (points.length > 32 || points.some(cp => cp < 32 || cp === 127 || (cp >= 0xD800 && cp <= 0xF8FF) || cp >= 0xF0000)) throw new Error('アイコンの形式が不正です');
    }
    return parsed.spec;
  }
  function refreshTabs(path) {
    const layout = typeof GBLayout !== 'undefined' ? GBLayout : global.GBLayout;
    if (layout?.getAllPanes) {
      for (const pane of layout.getAllPanes(layout.root)) {
        let changed = false;
        for (const tab of pane.tabs || []) {
          if (path && !samePath(tab?.path, path)) continue;
          changed = true;
          const icon = document.querySelector('[data-tab-id="' + global.MeldexEscape.cssIdent(tab.id) + '"] .gb-tab-icon');
          if (icon) icon.innerHTML = render(tabItem(tab), 14, typeof lucide === 'function' ? lucide(tab.icon || 'page', 14) : '');
        }
        if (changed) layout.refreshPaneTabs?.(pane.id);
      }
    }
    if (typeof renderTabs === 'function') renderTabs();
    scheduleToolbarSync();
  }
  function scope() {
    const state = global.MeldexRuntimeAdapter?.getWorkspaceState?.();
    const provider = global.MeldexStorageAdapter?.getProvider?.();
    let providerId = '';
    if (provider && typeof provider === 'object') {
      if (!providers.has(provider)) providers.set(provider, ++providerSerial);
      providerId = providers.get(provider);
    }
    const workspace = state?.workspaceId || state?.workspace_id || state?.stableId
      || global.MeldexWorkspaces?.getActiveId?.() || global.MeldexStandaloneFS?.rootPathLabel?.()
      || (typeof _homeFolderPath !== 'undefined' ? _homeFolderPath : 'desktop');
    return String(workspace) + ':' + providerId;
  }
  function key(path) { return scope() + '\n' + String(path || '').replace(/\\/g, '/'); }
  function matchesScope(token, provider) {
    const current = global.MeldexStorageAdapter?.getProvider?.();
    return token === scope() && (!current || current === provider);
  }
  function canEdit(item) { return !!item?.path && supported.has(item.type) && !item._isRoot; }
  // この画面で保存した直後の値。別セクション（ホームフォルダ等）や端末内の一覧キャッシュが
  // 古いデータで後から描き直しても、旧アイコンへ戻さない。一覧キャッシュの更新を待つ間
  // （2分）だけ優先し、その後は一覧データ（他の端末での変更を含む）に従う。
  const savedOverrides = new Map();
  const SAVED_OVERRIDE_MS = 120000;
  function remember(item) {
    if (!item?.path || !Object.prototype.hasOwnProperty.call(item, 'display_icon')) return item;
    const k = key(item.path);
    const saved = savedOverrides.get(k);
    if (saved && Date.now() - saved.at > SAVED_OVERRIDE_MS) savedOverrides.delete(k);
    else if (saved && (item.display_icon || '') !== saved.spec) item.display_icon = saved.spec;
    cache.set(k, item.display_icon || '');
    return item;
  }
  function render(item, size, fallback) {
    if (item?.type === 'folder') return fallback;
    remember(item);
    const spec = item?.display_icon ?? cache.get(key(item?.path));
    if (!spec || !global.GBIconAssets) return fallback;
    const parsed = GBIconAssets.parseSpec(spec);
    if (!['lucide', 'material', 'pack', 'noto', 'image'].includes(parsed.type) || (parsed.type === 'lucide' && !GBIconAssets.hasLucideName(parsed.name))) return fallback;
    const markup = GBIconAssets.render(spec, size || 18, {contextPath: item.path, className: 'gb-file-custom-icon'});
    return parsed.type === 'image' ? '<span data-file-icon-type="' + MeldexEscape.attr(item.type || 'page') + '">' + markup + '</span>' : markup;
  }
  // アイコンの保存はファイル自体を書き換えるため、そのファイルを開いている編集画面の
  // 「最後に保存した版」が古くなり、次の保存が競合（他の編集あり）で止まっていた。
  // アイコン変更の直前と同じ版を持つ編集画面だけ、新しい版へ進める（それ以外の変更は
  // 通常どおり競合として扱う）。本文は変えていないので、編集中の内容はそのまま残る。
  function adoptRevision(path, previousEtag, etag) {
    if (!path || !etag || !previousEtag || etag === previousEtag) return;
    const canonicalPath = value => {
      if (global.MeldexRuntimeAdapter?.isBrowserDataMode?.() === true) {
        const provider = global.MeldexStorageAdapter?.getProvider?.();
        if (typeof provider?._dropboxLocation === 'function') {
          try {
            const location = provider._dropboxLocation(value);
            return JSON.stringify([location.namespaceKind || 'home', String(location.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()]);
          } catch (_) { return ''; }
        }
      }
      const resolved = global.MeldexRuntimeAdapter?.isBrowserDataMode?.() === true ? value
        : (global.GBPathUtils?.resolveForClipboard?.(value, stateValue('vaultPath')) ?? value);
      return String(resolved || '').replace(/\\/g, '/').replace(/\/+$/, '');
    };
    const target = canonicalPath(path);
    const same = value => !!value && !!target && canonicalPath(value) === target;
    const coordinator = global.MeldexDocumentSaveCoordinator;
    const transport = value => coordinator?.normalizeTransportRevision?.(coordinator.currentTransportName?.(), value) || value;
    const advance = (holder, etagKey, revisionKey) => {
      if (!holder || holder[etagKey] !== previousEtag) return;
      holder[etagKey] = etag;
      if (revisionKey && holder[revisionKey]) holder[revisionKey] = transport(etag);
    };
    try {
      if (typeof bd !== 'undefined' && bd && same(bd.path)) advance(bd, 'lastSavedEtag', 'lastSavedTransportRevision');
      if (typeof _sn2Editors !== 'undefined' && _sn2Editors) {
        Object.values(_sn2Editors).forEach(editor => {
          if (editor && same(editor._path)) advance(editor, '_lastSavedEtag', '_lastSavedTransportRevision');
        });
      }
      if (typeof forEachComponent === 'function') {
        forEachComponent(component => {
          // フォーム・マップは保存の基準版をストアに持つ。
          if (component?.store && same(component.path) && !component.store.pending) advance(component.store, 'etag');
        });
      }
    } catch (error) {
      console.warn('[Meldex] アイコン変更後の保存基準を更新できませんでした', error);
    }
  }
  async function refresh(path, spec) {
    const activeScope = scope();
    cache.set(key(path), spec || '');
    savedOverrides.set(key(path), {spec: spec || '', at: Date.now()});
    const updateItem = item => {
      if (item?.path && key(item.path) === key(path)) item.display_icon = spec || '';
    };
    const refreshTree = () => document.querySelectorAll('.tree-node').forEach(node => {
      updateItem(node._nodeData);
      if (!node._nodeData?.path || key(node._nodeData.path) !== key(path)) return;
      const icon = node.querySelector('.tree-node-row .tree-icon');
      if (icon) icon.innerHTML = typeof _outlinerIconMarkup === 'function'
        ? _outlinerIconMarkup(node._nodeData, 18)
        : render(node._nodeData, 18, typeof lucide === 'function' ? lucide('file', 18) : '');
    });
    refreshTree();
    // アイコン以外の構造は変えていないため、一覧全体を読み直さない。
    // 次の一覧更新で古い控えが返っても、savedOverridesで保存済みの値を維持する。
    // タブにはアイコンを持たせず（tabItem参照）、表示をキャッシュから引き直す。
    document.querySelectorAll('.fv-item[data-path]').forEach(element => {
      if (key(element.dataset.path) !== key(path)) return;
      if (element._folderItem) element._folderItem.display_icon = spec || '';
      const badge = element.querySelector('.fv-document-format');
      if (badge && element._folderItem?.type === 'form-app') {
        const fallback = typeof _outlinerIconName === 'function' ? _outlinerIconName('form-app', path, false) : 'clipboardList';
        badge.innerHTML = render(element._folderItem, 16, typeof lucide === 'function' ? lucide(fallback, 16) : '');
      }
      const icon = element.querySelector('.fv-icon');
      if (icon) icon.innerHTML = render(element._folderItem || {path, display_icon:spec}, 36,
        typeof fileTypeIcon === 'function' ? fileTypeIcon(element._folderItem?.type || 'page') : '');
    });
    try { await global.MeldexCloudMobileExplorer?.renderCurrent?.({force:true}); } catch (_) {}
    if (scope() !== activeScope) return;
    refreshTabs(path);
    global.dispatchEvent(new CustomEvent('meldex:file-icon-changed', {detail: {path, icon: spec}}));
  }
  // 取り消し・やり直し用: 今の版を読み直してからアイコンを書き換える（失敗は例外にして履歴に任せる）。
  async function replaceIcon(path, spec) {
    const current = await apiFetch('/file-icon?path=' + encodeURIComponent(path), {silentError: true});
    const result = await apiFetch('/file-icon', {method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({path, icon: spec || '', if_match_etag: current?.etag || ''}), silentError: true});
    adoptRevision(path, current?.etag || '', result?.etag || '');
    await refresh(path, result?.icon || '');
    return true;
  }
  const pendingIconSaves = new Set();
  const iconPreviews = new WeakMap();
  function previewIcon(item, anchor, spec, isCurrent) {
    if (anchor?.classList?.contains('fv-item')) {
      anchor = anchor.querySelector('.fv-icon') || anchor.querySelector('.fv-thumb');
    }
    if (!anchor?.isConnected || !anchor?.classList) return () => {};
    iconPreviews.get(anchor)?.release(true);
    const busy = anchor.getAttribute('aria-busy');
    const token = {path: item.path, scope: scope(), release: null};
    const size = Number(anchor.querySelector('svg, img')?.getAttribute('width')) || 18;
    const fallback = typeof uiTypeIconName === 'function' ? uiTypeIconName(item.type) : 'file';
    let markup = spec ? GBIconAssets.render(spec, size, {contextPath:item.path, className:'gb-file-custom-icon'})
      : (typeof lucide === 'function' ? lucide(fallback || 'file', size) : '');
    if (spec && GBIconAssets.parseSpec(spec).type === 'image') {
      markup = '<span data-file-icon-type="' + global.MeldexEscape.attr(item.type) + '">' + markup + '</span>';
    }
    const overlay = document.createElement('span');
    overlay.className = 'gb-file-icon-preview';
    overlay.innerHTML = markup;
    anchor.appendChild(overlay);
    anchor.setAttribute('aria-busy', 'true');
    anchor.classList.add('gb-file-icon-pending');
    iconPreviews.set(anchor, token);
    token.release = committed => {
      if (iconPreviews.get(anchor) !== token) return;
      const ownerPath = anchor.dataset.fileIconPath || anchor.closest('.tree-node')?._nodeData?.path
        || anchor.closest('.fv-item')?.dataset?.path || item.path;
      if (committed && isCurrent() && samePath(ownerPath, item.path) && overlay.parentNode === anchor) {
        anchor.innerHTML = markup;
      }
      overlay.remove();
      if (busy === null) anchor.removeAttribute('aria-busy'); else anchor.setAttribute('aria-busy', busy);
      anchor.classList.remove('gb-file-icon-pending');
      iconPreviews.delete(anchor);
    };
    return token.release;
  }
  async function openPicker(item, anchorEl) {
    if (!canEdit(item) || !global.GBIconAssets) return;
    if (pendingIconSaves.has(key(item.path))) {
      showStatus('アイコンを保存しています。完了してから変更してください');
      return;
    }
    const path = item.path, activeScope = scope();
    const isCurrent = () => scope() === activeScope;
    try {
      const loaded = await apiFetch('/file-icon?path=' + encodeURIComponent(path), {silentError: true});
      if (!isCurrent()) return;
      // Reuse callout image upload, validation, resize, and registered-image list.
      const context = document.createElement('div'); context.dataset.path = path;
      const imageOptions = typeof _calloutImageOptions === 'function' ? _calloutImageOptions(context, isCurrent) : {};
      if (GBIconAssets.parseSpec(loaded.icon || '').type === 'image') {
        imageOptions.imageItems = [...(imageOptions.imageItems || []), {type:'image',spec:loaded.icon,label:'現在のアイコン',keywords:'画像'}];
      }
      const save = async spec => {
        if (!isCurrent()) return;
        const pendingKey = key(path);
        if (pendingIconSaves.has(pendingKey)) return;
        // アイコンの変更を取り消せるようにする（以前は記録が無く Ctrl+Z で戻せなかった: 2026-11-22 M-014 網羅テスト）。
        // 枠は選んだ時点で取り、共通の履歴（ファイルの操作と同じ）へ積む。保存に失敗したら枠を外す。
        const previousIcon = loaded.icon || '';
        const reservation = typeof global.historyReserve === 'function' ? global.historyReserve('アイコンを変更', '') : null;
        pendingIconSaves.add(pendingKey);
        let committed = false, finishPreview = () => {};
        try {
          finishPreview = previewIcon(item, anchorEl, spec, isCurrent);
          let result;
          try {
            result = await apiFetch('/file-icon', {method: 'PUT', headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({path, icon: spec || '', if_match_etag: loaded.etag}), silentError: true});
          } catch (error) {
            // 応答が届かなくても（時間切れ・通信の失敗）、サーバーは書き込み済みのことがある。
            // 読み直して選んだアイコンになっていれば成功として扱う（失敗表示なのに変わっている、を防ぐ）。
            if (error?.status) throw error;
            const saved = await apiFetch('/file-icon?path=' + encodeURIComponent(path), {silentError: true}).catch(() => null);
            if (!saved || (saved.icon || '') !== (spec || '') || !saved.etag || saved.etag === loaded.etag) throw error;
            result = saved;
          }
          committed = true;
          if (!isCurrent()) { reservation?.cancel(); return; }
          item.display_icon = result.icon || '';
          adoptRevision(path, loaded.etag, result.etag);
          const nextIcon = result.icon || '';
          const pushHistory = () => typeof global.historyPush === 'function'
            ? global.historyPush('アイコンを変更', () => replaceIcon(path, previousIcon), () => replaceIcon(path, nextIcon), '', path)
            : null;
          if (reservation) reservation.capture(pushHistory); else pushHistory();
          await refresh(path, result.icon);
        } catch (error) {
          reservation?.cancel();
          const busy = error?.payload?.detail?.code === 'write_busy' ? error.payload.detail.message : '';
          showStatus(busy ? 'アイコンを保存できませんでした。' + busy
            : 'アイコンを保存できませんでした。開き直して再試行してください: ' + (error.userMessage || error.message || error), true);
        } finally {
          pendingIconSaves.delete(pendingKey);
          finishPreview(committed);
        }
      };
      GBIconAssets.openPicker({...imageOptions, title: 'ファイルアイコン', anchorEl, current: loaded.icon || '',
        includeLucide: true, includeNoto: true, allowReset: true, resetLabel: '既定に戻す',
        onSelect: spec => save(spec), onReset: () => save('')});
    } catch (error) {
      showStatus('アイコンを読み込めませんでした: ' + (error.userMessage || error.message || error), true);
    }
  }
  // 保存済みアイコンを1ファイル1回だけ読み、タブとツールバーの表示へ反映する。
  function prefetch(item) {
    const id = key(item?.path);
    if (!canEdit(item) || isStandalone() || cache.has(id) || pending.has(id) || typeof apiFetch !== 'function') return;
    pending.add(id);
    const activeScope = scope();
    apiFetch('/file-icon?path=' + encodeURIComponent(item.path), {silentError: true}).then(data => {
      if (scope() !== activeScope) return;
      if (cache.has(id)) return;
      cache.set(id, data.icon || '');
      refreshTabs(item.path);
    }).catch(() => { if (scope() === activeScope && !cache.has(id)) cache.set(id, ''); }).finally(() => pending.delete(id));
  }
  // タブはファイルを開き替えても同じオブジェクトのまま残るため、アイコンをタブ自体に持たせると
  // 前に開いていたファイルのアイコンが次のファイル（フォルダ等）へ持ち越されていた。
  // タブのアイコンは常にパスから引き、古い版が保存したタブ上の値は捨てる。
  function tabItem(tab) {
    if (tab && Object.prototype.hasOwnProperty.call(tab, 'display_icon')) delete tab.display_icon;
    return {type: tab?.type, path: tab?.path || ''};
  }
  function tabIcon(tab, size, fallback) {
    const item = tabItem(tab);
    const result = render(item, size, fallback);
    prefetch(item);
    // タブ見出しの描き直し（タブの追加・切替・改名・パス変更）にツールバーのアイコンも追従させる。
    scheduleToolbarSync();
    return result;
  }

  // ---- ツールバーのファイル名直前のファイルアイコン（UI共通ルール19「ツールバー」） ----
  // アプリを表す左端の .tb-app-icon とは別の部品。フォルダツリー・フォルダパネルと同じ解決
  // （カスタムアイコン → 種別の既定アイコン）で、表示中のファイル自身のアイコンを出す。
  const TOOLBAR_ICON_SIZE = 16;
  const TOOLBAR_APPS = {
    page: {type: 'page', keys: ['pagePath'], current: () => stateValue('currentPagePath')},
    database: {type: 'database', keys: ['dbPath'], current: () => stateValue('currentDbPath')},
    csv: {type: 'csv', keys: ['csvPath'], current: () => (typeof _csvPath !== 'undefined' ? _csvPath : '')},
    folder: {type: 'folder', keys: ['folderPath'], current: () => (typeof _folderMainPath === 'function' ? _folderMainPath() : '')},
    scriptnote: {type: 'scriptnote', keys: ['scenarioPath', 'scriptnotePath']},
    board: {type: 'board', keys: ['boardPath']},
    'form-app': {type: 'form-app', keys: ['formPath']},
    map: {type: 'map', keys: ['mapPath']},
  };
  const TOOLBAR_LABEL = 'ファイルアイコン';
  const TOOLBAR_EDIT_LABEL = 'ファイルアイコンを変更';
  let toolbarSyncQueued = false;
  function stateValue(name) {
    try { return (typeof state !== 'undefined' && state && state[name]) || ''; } catch (_) { return ''; }
  }
  // 単独アプリ（単独ビューワーを含むネイティブ外殻の画面）は保存済みアイコンの読み書き先を持たない。
  function isStandalone() {
    return !!(global.MeldexStandaloneFS || global.BoardStandaloneFS
      || global.document?.documentElement?.dataset?.standaloneNative === '1');
  }
  function samePath(a, b) {
    const left = String(a || '').replace(/\\/g, '/').replace(/\/+$/, ''), right = String(b || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return !!left && !!right && (left === right || left.endsWith('/' + right) || right.endsWith('/' + left));
  }
  function findTab(tabId) {
    const layout = typeof GBLayout !== 'undefined' ? GBLayout : global.GBLayout;
    for (const pane of layout?.getAllPanes?.(layout.root) || []) {
      const tab = (pane.tabs || []).find(candidate => candidate?.id === tabId);
      if (tab) return tab;
    }
    return null;
  }
  // 同じアプリを2つのパネルで開いても、各ツールバーは自分を含むタブのファイルを出す。
  // 共有の「アクティブなタブ」ではなく、ツールバーを内包するコンポーネント→そのタブで解決する。
  function ownTab(el) {
    let tab = null;
    if (typeof forEachComponent === 'function') {
      forEachComponent((instance, tabId) => {
        if (!tab && instance?.el && instance.el !== el && instance.el.contains?.(el)) tab = findTab(tabId);
      });
    }
    if (tab) return tab;
    const paneId = el.closest?.('.gb-pane[data-pane-id]')?.dataset?.paneId;
    try { return paneId && typeof GBTabs !== 'undefined' ? GBTabs.getActiveTab?.(paneId) || null : null; } catch (_) { return null; }
  }
  function tabPath(tab, keys) {
    if (tab?.path) return tab.path;
    for (const name of keys) if (tab?.state?.[name]) return tab.state[name];
    return '';
  }
  // ルート（保存先そのもの）はフォルダツリーと同じく変更対象外。見るのは最上位の行だけで、ツリー全体は走査しない。
  function isRootPath(path) {
    const normalizePath = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const target = normalizePath(path);
    if (!target || typeof document.querySelectorAll !== 'function') return false;
    return [...document.querySelectorAll('#outliner-tree > .tree-node, #body-home > .tree-node')].some(node => node._nodeData?._isRoot
      && normalizePath(node._nodeData.path) === target);
  }
  function toolbarTarget(el) {
    const app = TOOLBAR_APPS[el.dataset.fileIconApp] || TOOLBAR_APPS.page;
    // 本体のシート・ノート・CSV・フォルダ表示は画面を1つだけ持つ（表示中のファイルが正）。
    // 画面側が明示したパスを最優先にする。ただし同期が自分で書き込んだパスは明示ではない。それを明示として
    // 読み返すと、同じタブでファイルが替わってもアイコンが前のファイルを指し続ける。解決できない間だけ直前の値を保つ。
    const stamped = String(el.dataset.fileIconPath || '');
    const explicit = stamped && stamped !== el._fileIconDerivedPath ? stamped : '';
    const path = String(explicit || (app.current && app.current()) || tabPath(ownTab(el), app.keys) || stamped || '');
    el._fileIconDerivedPath = explicit ? undefined : path;
    const item = {path, type: el.dataset.fileIconType || app.type};
    if (app.type === 'folder' && isRootPath(path)) item._isRoot = true;
    let reason = '';
    if (el.dataset.fileIconStatic === 'true') reason = '表示中のファイル';
    else if (!path) reason = TOOLBAR_LABEL;
    else if (isStandalone()) reason = 'この画面ではアイコンを変更できません';
    else if (item.type === 'folder') reason = 'フォルダのアイコンは変更できません（色は変更できます）';
    else if (!canEdit(item)) reason = 'このファイルはアイコンを変更できません';
    else if (document.body?.dataset?.cloudReadonly === '1' || document.body?.dataset?.cloudQuotaBlocked === '1') reason = '閲覧専用のためアイコンを変更できません';
    else {
      let locked = false;
      try { locked = typeof isItemLocked === 'function' && isItemLocked(path); } catch (_) { locked = false; }
      if (locked) reason = '編集ロック中のためアイコンを変更できません';
    }
    return {item, editable: !reason, reason};
  }
  function toolbarMarkup(item) {
    if (typeof _outlinerIconMarkup === 'function') return _outlinerIconMarkup(item, TOOLBAR_ICON_SIZE);
    const name = (typeof uiTypeIconName === 'function' && uiTypeIconName(item.type)) || 'page';
    const fallback = typeof lucide === 'function' ? lucide(name, TOOLBAR_ICON_SIZE) : '';
    return item.path ? render(item, TOOLBAR_ICON_SIZE, fallback) : fallback;
  }
  // JSで組むツールバー用の初期マークアップ。種別の既定アイコンを最初から入れ、表示のちらつきを出さない。
  function toolbarIconHtml(app) {
    const appKey = String(app || '').replace(/[^A-Za-z0-9_-]/g, '');
    const config = TOOLBAR_APPS[appKey] || TOOLBAR_APPS.page;
    scheduleToolbarSync();
    return '<span class="tb-file-icon" data-e2e-id="toolbar-file-icon-' + appKey + '" data-file-icon-app="' + appKey + '" role="img" aria-label="' + TOOLBAR_LABEL + '">'
      + toolbarMarkup({path: '', type: config.type}) + '</span>';
  }
  function watchTitle(el) {
    if (el._fileIconTitleWatched) return;
    const title = el.nextElementSibling;
    if (!title || typeof MutationObserver !== 'function') return;
    el._fileIconTitleWatched = true;
    // ファイル名の差し替え（ファイル切替・改名）で追従する。監視するのはファイル名だけで、
    // アイコン側の書き込みはここに通知されないため自己再帰しない。
    new MutationObserver(scheduleToolbarSync).observe(title, {childList: true, characterData: true, subtree: true});
    title.addEventListener('input', scheduleToolbarSync);
  }
  function setAttr(el, name, value) {
    if (value == null) { if (el.hasAttribute(name)) el.removeAttribute(name); }
    else if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  }
  function syncToolbarIcon(el) {
    watchTitle(el);
    const {item, editable, reason} = toolbarTarget(el);
    const preview = iconPreviews.get(el);
    if (preview) {
      if (preview.scope === scope() && samePath(preview.path, item.path)) return;
      preview.release(true);
    }
    if (item.path) prefetch(item);
    const spec = item.path ? (cache.get(key(item.path)) ?? '') : '';
    const signature = [item.type, item.path, spec, editable ? '1' : '0', reason].join('\n');
    if (el._fileIconSignature === signature) return;
    el._fileIconSignature = signature;
    el.innerHTML = toolbarMarkup(item);
    setAttr(el, 'data-file-icon-path', item.path || null);
    setAttr(el, 'data-file-icon-editable', editable ? 'true' : 'false');
    setAttr(el, 'role', editable ? 'button' : 'img');
    setAttr(el, 'tabindex', editable ? '0' : null);
    setAttr(el, 'aria-haspopup', editable ? 'dialog' : null);
    setAttr(el, 'aria-label', editable ? TOOLBAR_EDIT_LABEL : TOOLBAR_LABEL);
    setAttr(el, 'title', editable ? 'アイコンを変更' : reason);
  }
  function syncToolbarIcons(root) {
    const base = root?.querySelectorAll ? root : document;
    if (typeof base?.querySelectorAll !== 'function') return;
    base.querySelectorAll('.tb-file-icon[data-file-icon-app]').forEach(syncToolbarIcon);
  }
  function scheduleToolbarSync() {
    if (toolbarSyncQueued) return;
    toolbarSyncQueued = true;
    // 非表示の画面では描画フレームが来ないことがあるため、タイマーでまとめて1回だけ同期する。
    setTimeout(() => { toolbarSyncQueued = false; syncToolbarIcons(); }, 0);
  }
  function openToolbarIcon(el) {
    const {item, editable} = toolbarTarget(el);
    if (!editable) return;
    openPicker(item, el);
  }
  document.addEventListener('click', event => {
    const el = event.target?.closest?.('.tb-file-icon[data-file-icon-app]');
    if (!el || el.dataset.fileIconEditable !== 'true') return;
    event.preventDefault();
    openToolbarIcon(el);
  });
  document.addEventListener('keydown', event => {
    const el = event.target;
    if (!(el instanceof Element) || !el.matches('.tb-file-icon[data-file-icon-app]') || el.dataset.fileIconEditable !== 'true') return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    openToolbarIcon(el);
  });
  global.addEventListener?.('meldex:file-icon-changed', event => {
    const {path, icon} = event.detail || {};
    // 同じファイルをツリーと別表記のパス（相対／絶対）で開いている場合も最新値にする。
    document.querySelectorAll('.tb-file-icon[data-file-icon-path]').forEach(el => {
      if (samePath(el.dataset.fileIconPath, path)) cache.set(key(el.dataset.fileIconPath), icon || '');
    });
    scheduleToolbarSync();
  });
  global.addEventListener?.('meldex:outliner-rendered', scheduleToolbarSync);
  global.addEventListener?.('meldex:file-locks-updated', scheduleToolbarSync);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scheduleToolbarSync, {once: true});
  else scheduleToolbarSync();
  // A missing image returns to the document's type icon without hiding its name.
  document.addEventListener('error', event => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('gb-file-custom-icon')) return;
    // Cloud版の画像アイコンは、画面に入った時に保存先（Dropbox）から読んだ画像へ差し替える。
    // タブは画面に入れる前に組み立てるので、その前にブラウザが元のアドレスを直接読みに行って失敗する。
    // ここで既定のアイコンへ置き換えると差し替えの機会が無くなり、タブだけ表のアイコンのままだった
    // （2026-11-26 利用者報告。フォルダツリーとスマホのタブでは出ていた）。差し替えを待ち、読めなかった時だけ置き換える。
    const src = img.getAttribute('src') || '';
    const files = global.MeldexPwaFileUrl;
    if (src && !/^(?:blob:|data:)/i.test(src) && global.MeldexRuntimeAdapter?.isBrowserDataMode?.()
        && typeof files?.applyToElement === 'function' && files.extractPath?.(src)) {
      if (!img.isConnected || img.dataset.fileIconResolving === '1') return;
      img.dataset.fileIconResolving = '1';
      files.applyToElement(img, src).then(info => {
        if (!/^(?:blob:|data:)/i.test(String(info?.url || '')) && img.isConnected) replaceWithTypeIcon(img);
      }, () => { if (img.isConnected) replaceWithTypeIcon(img); });
      return;
    }
    replaceWithTypeIcon(img);
  }, true);
  function replaceWithTypeIcon(img) {
    const fallback = document.createElement('span');
    const type = img.closest('[data-file-icon-type]')?.dataset.fileIconType || 'user';
    const name = (typeof uiTypeIconName === 'function' && uiTypeIconName(type)) || (type === 'user' ? 'user' : 'file');
    fallback.innerHTML = typeof lucide === 'function' ? lucide(name, Number(img.width) || 18) : '';
    img.replaceWith(fallback);
  }
  // フォルダツリー以外（選択ダイアログ・検索結果など）でファイルを並べる時のアイコン。
  // 独自の種別→アイコン表を持つと、シートなどがフォルダツリーと違う絵になる（2026-11-19）。
  // フォルダツリーと同じ判定（拡張子による種別の解決・作品フォルダ・ファイル別アイコン）を使う。
  function itemIconName(type, path) {
    if (typeof _outlinerIconName === 'function') return _outlinerIconName(type, path, false);
    return (typeof uiTypeIconName === 'function' && uiTypeIconName(type || 'page')) || (type === 'folder' ? 'folder' : 'page');
  }
  function itemIconHtml(item, size) {
    const value = item && typeof item === 'object' ? item : {};
    const px = size || 18;
    if (typeof _outlinerIconMarkup === 'function') return _outlinerIconMarkup(value, px);
    const fallback = typeof lucide === 'function' ? lucide(itemIconName(value.type, value.path), px) : '';
    return value.path ? render(value, px, fallback) : fallback;
  }
  global.MeldexFileIcons = {canEdit, remember, render, openPicker, tabIcon, readFields, writeFields, preserve, matchesScope,
    scope, adoptRevision, toolbarIconHtml, syncToolbarIcons, scheduleToolbarSync, itemIconName, itemIconHtml};
  const extensions = global.__MeldexPwaDataAccessExtensions;
  if (Array.isArray(extensions)) extensions.push(async ({pathname, method, url, body, headers}) => {
    const internals = global.__MeldexPwaDataAccessInternals;
    if (pathname !== '/file-icon' || !['GET','PUT'].includes(method)) return internals?.NOT_HANDLED;
    const provider = await internals._requirePwaProvider(method === 'PUT' ? 'readwrite' : 'read');
    const scopeToken = scope();
    const requireScope = () => { if (!matchesScope(scopeToken,provider)) throw new Error('保存先が変わりました。アイコンを開き直してください'); };
    const path = internals._normalizeFolderPath(method === 'PUT' ? body?.path : url.searchParams.get('path'));
    if (!path) throw new Error('path は必須です');
    const entry = await internals._resolveEntryHandle(provider, path);
    if (!entry) throw new Error('ファイルが見つかりません');
    let note = path;
    if (entry.kind === 'directory') {
      const sheetSchema = internals._joinPath(path, '_meldex_sheet.json');
      const calSchema = internals._joinPath(path, '_meldex_calendar.json');
      const folderSettings = internals._joinPath(path, '_meldex_folder.json');
      if (await internals._resolveEntryHandle(provider, sheetSchema)) {
        note = sheetSchema;
      } else if (await internals._resolveEntryHandle(provider, calSchema)) {
        note = calSchema;
      } else {
        const dbKind = typeof internals._databaseKind === 'function' ? await internals._databaseKind(provider, path) : '';
        if (dbKind === 'settings-db') note = sheetSchema;
        else if (dbKind === 'calendar-db') note = calSchema;
        else {
          if (method === 'PUT') {
            throw Object.assign(new Error('フォルダのアイコンは変更できません'), { status: 400 });
          }
          note = folderSettings;
        }
      }
    }
    if (entry.kind !== 'directory' && !packageBody(path) && !/\.(?:md|json|mfrm|mel-[a-z-]+)$/i.test(path)) throw new Error('このファイル形式はアイコン変更に対応していません');
    const noteExists = !!await internals._resolveEntryHandle(provider, note);
    requireScope();
    const loaded = noteExists ? await global.MeldexDataAccess.requestJson('/file?path=' + encodeURIComponent(note)) : {content:'',etag:''};
    requireScope();
    const data = readFields(loaded.content, note);
    if (method === 'GET') {
      const isRegularFolder = entry.kind === 'directory' && note.endsWith('/_meldex_folder.json');
      return {ok:true,icon:isRegularFolder ? '' : (data.display_icon || ''),etag:loaded.etag,path};
    }
    if (!Object.prototype.hasOwnProperty.call(body || {},'if_match_etag')) throw new Error('再読込してから変更してください');
    if ((body.if_match_etag || '') !== (loaded.etag || '')) throw new Error('他の編集が保存されています。開き直してください');
    const spec = normalize(body.icon);
    const fields = {display_icon:spec,display_icon_source:'user'};
    if (entry.kind === 'directory' && !noteExists) {
      if (note.endsWith('/_meldex_calendar.json')) Object.assign(fields, {fileType:'meldex-calendar-schema',type:'calendar-db',schema_version:1});
      else Object.assign(fields, {fileType:'meldex-sheet-schema',type:'settings-db',schema_version:1});
    }
    const content = writeFields(loaded.content, fields, note);
    const saved = await global.MeldexDataAccess.requestJson('/file?path=' + encodeURIComponent(note), {
      method:'PUT',headers:new Headers(headers || undefined),
      body:{content,if_match_etag:loaded.etag,create_only:!noteExists,_file_icon_write:true,_file_icon_scope:scopeToken},
    });
    return {...saved,ok:true,icon:spec};
  });
})(window);
