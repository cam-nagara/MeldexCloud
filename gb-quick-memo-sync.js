(function () {
  'use strict';

  const QUEUE_KEY = 'meldex:quick-memo:queue:v1';
  const CURRENT_KEY = 'meldex:quick-memo:current:v1';
  const SAVED_KEY = 'meldex:quick-memo:saved:v1';
  let syncing = false;

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
  }

  function signature(item) { return JSON.stringify(item); }

  function notFound(error) {
    const status = Number(error?.status || error?.status_code || 0);
    if (status) return status === 404;
    return /^(not_found|path\/not_found)$/.test(String(error?.code || error?.message || ''));
  }

  // 更新対象以外のYAMLブロックをそのまま保ち、未知の列や将来フィールドを落とさない。
  function patchMapping(raw, updates, indent = 0) {
    const lines = String(raw).split(/(?<=\n)/);
    const pattern = new RegExp('^' + ' '.repeat(indent) + '([^\\s:#][^:]*):');
    const starts = [];
    lines.forEach((line, index) => { const match = line.match(pattern); if (match) starts.push({ index, key: match[1].trim() }); });
    let output = lines.slice(0, starts[0]?.index ?? lines.length).join('');
    const seen = new Set();
    starts.forEach((start, index) => {
      const block = lines.slice(start.index, starts[index + 1]?.index ?? lines.length).join('');
      if (!Object.hasOwn(updates, start.key)) { output += block; return; }
      seen.add(start.key);
      if (start.key === 'properties' && /^properties:\s*(?:\r?\n|$)/.test(block)) {
        const tail = block.slice(block.indexOf('\n') + 1);
        const childIndent = tail.match(/^( +)\S[^:]*:/m)?.[1]?.length || 2;
        output += 'properties:\n' + patchMapping(tail, updates.properties, childIndent);
      } else output += ' '.repeat(indent) + start.key + ': ' + jsonValue(updates[start.key]) + '\n';
    });
    Object.entries(updates).forEach(([key, value]) => {
      if (seen.has(key)) return;
      if (output && !output.endsWith('\n')) output += '\n';
      output += ' '.repeat(indent) + key + ': ' + jsonValue(value) + '\n';
    });
    return output;
  }

  function jsonFetch(path, opts) {
    const options = opts || {};
    return apiFetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function jsonValue(value) {
    return JSON.stringify(value == null ? '' : value);
  }

  function frontmatterText(frontmatter, body) {
    const lines = ['---'];
    Object.entries(frontmatter || {}).forEach(([key, value]) => {
      if (!key || key.startsWith('_')) return;
      lines.push(`${key}: ${jsonValue(value)}`);
    });
    lines.push('---', '');
    return lines.join('\n') + String(body || '').replace(/\s+$/, '') + '\n';
  }

  function candidate(value) {
    return { value: String(value || ''), status: '採用', created: nowIso() };
  }

  function tagsValue(tags) {
    if (Array.isArray(tags)) return tags.map((tag) => String(tag || '').trim()).filter(Boolean).join(', ');
    return String(tags || '').trim();
  }

  function safeFileStem(value, fallback) {
    const text = String(value || fallback || 'クイックメモ')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 96);
    return text || fallback || 'クイックメモ';
  }

  function targetSheetPath(item) {
    const raw = String(item?.target_sheet || '').replace(/\\/g, '/').trim();
    const clean = raw
      .split('/')
      .map(part => safeFileStem(part, '').trim())
      .filter(Boolean)
      .join('/');
    const path = clean || 'クイックメモ';
    if (path.startsWith('__dropbox_root__/')) return path;
    const savedRoot = String(item?.server_path || '').match(/^__dropbox_root__\/[^/]+/)?.[0];
    const root = savedRoot || window.MeldexStandaloneCloud?.getStatus?.().activeRoot?.path;
    return root ? String(root).replace(/\/$/, '') + '/' + path : path;
  }

  function targetSheetName(item) {
    const path = targetSheetPath(item);
    return path.split('/').filter(Boolean).pop() || 'クイックメモ';
  }

  function memoTitle(item) {
    const title = String(item?.title || '').trim();
    if (title) return safeFileStem(title, 'メモ');
    const first = String(item?.text || '').trim().split(/\r?\n/)[0] || '';
    return safeFileStem(first || 'メモ ' + String(item?.updated_at || nowIso()).slice(0, 16).replace('T', ' '), 'メモ');
  }

  function memoPath(item) {
    if (item.server_path || item.path) return String(item.server_path || item.path).replace(/\\/g, '/');
    const stamp = String(item.created_at || nowIso()).replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '_').slice(0, 15);
    const id = String(item.memo_id || item.client_id || Date.now()).replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
    return `${targetSheetPath(item)}/${safeFileStem(stamp + '_' + memoTitle(item) + '_' + id, 'メモ')}.md`;
  }

  function sanitizeHtml(fragment) {
    const template = document.createElement('template');
    template.innerHTML = String(fragment || '');
    template.content.querySelectorAll('script,style,iframe,object,embed,link,meta').forEach((node) => node.remove());
    template.content.querySelectorAll('*').forEach((node) => {
      [...node.attributes].forEach((attr) => {
        const name = attr.name.toLowerCase();
        const value = attr.value || '';
        if (name.startsWith('on')) node.removeAttribute(attr.name);
        if ((name === 'href' || name === 'src') && /^(javascript|data:text)/i.test(value)) node.removeAttribute(attr.name);
      });
    });
    return template.innerHTML;
  }

  function safeDrawing(value) {
    const text = String(value || '').trim();
    return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/.test(text) ? text.replace(/\s+/g, '') : '';
  }

  function memoBody(item) {
    const html = sanitizeHtml(item.html || '');
    const text = String(item.text || '').trim();
    const drawing = safeDrawing(item.drawing_png || item.drawing || '');
    const parts = [];
    if (html) {
      parts.push('<div class="meldex-quick-memo-body">', html, '</div>', '');
    } else if (text) {
      parts.push('<div class="meldex-quick-memo-body">', MeldexEscape.html(text).replace(/\n/g, '<br>'), '</div>', '');
    }
    if (drawing) {
      parts.push('<figure class="meldex-quick-memo-drawing">', `<img alt="手書きメモ" src="${drawing}">`, '</figure>', '');
    }
    const clips = item.audio_clips || [];
    if (!Array.isArray(clips) || clips.length > 20 || clips.reduce((size, clip) => size + String(clip).length, 0) > 12 * 1024 * 1024) throw new Error('録音データの形式またはサイズを確認してください');
    for (const audio of clips) {
      if (!/^data:audio\/(?:webm|mp4|mpeg|ogg|wav);base64,[A-Za-z0-9+/=]+$/.test(audio) || audio.length > 12 * 1024 * 1024) throw new Error('録音データの形式またはサイズを確認してください');
      parts.push('<figure class="meldex-quick-memo-audio">', `<audio controls preload="metadata" src="${audio}"></audio>`, '</figure>', '');
    }
    return parts.join('\n');
  }

  function memoFrontmatter(item, path) {
    const created = String(item.created_at || nowIso());
    const updated = String(item.updated_at || nowIso());
    const properties = {
      種別: [candidate('メモ')],
      タグ: [candidate(tagsValue(item.tags))],
      追加日時: [candidate(created)],
      更新日時: [candidate(updated)],
      保存先: [candidate(path)],
      メモID: [candidate(String(item.memo_id || item.client_id || ''))],
    };
    if (item.source_url) properties.URL = [candidate(item.source_url)];
    if (item.share_title) properties.共有タイトル = [candidate(item.share_title)];
    if (item.source_label) properties.共有元 = [candidate(item.source_label)];
    return {
      type: 'settings-entry',
      id: 'ent_' + String(item.memo_id || item.client_id || Date.now()).replace(/[^A-Za-z0-9]/g, '').slice(0, 12),
      category: targetSheetName(item),
      quick_memo: true,
      quick_memo_id: String(item.memo_id || item.client_id || ''),
      quick_memo_title: String(item.title || '').trim(),
      quick_memo_input_mode: String(item.input_mode || 'text'),
      created,
      modified: updated,
      source_url: String(item.source_url || ''),
      share_title: String(item.share_title || ''),
      source_label: String(item.source_label || ''),
      target_sheet: targetSheetPath(item),
      properties,
      relations: [],
    };
  }

  async function saveViaExistingApis(item) {
    const savedPath = String(item.server_path || item.path || '').replace(/\\/g, '/');
    const target = savedPath ? savedPath.split('/').slice(0, -1).join('/')
      : (await apiFetch('/quick-memo/config', { silentError: true }))?.quick_memo_folder;
    if (!target) throw new Error('本体のクイックメモシートを確認できません');
    item = { ...item, target_sheet: target };
    const path = memoPath(item);
    const frontmatter = memoFrontmatter(item, path);
    let existing = null;
    try { existing = await apiFetch('/quick-memo/file?path=' + encodeURIComponent(path), { silentError: true }); }
    catch (error) { if (!notFound(error)) throw error; }
    let content = frontmatterText(frontmatter, memoBody(item));
    if (existing) {
      if (!existing.etag) throw new Error('既存メモの更新情報を確認できません');
      if (item.cloud_etag && item.cloud_etag !== existing.etag && item.cloud_etag !== existing.legacy_etag) throw new Error('クイックメモが別の画面で変更されています');
      const match = String(existing.content || '').match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      const parser = window.MeldexCloudFrontmatterLite?.yamlLite;
      if (!match || !parser) throw new Error('既存メモの追加情報を安全に読み取れません');
      const previous = parser(match[1]);
      if (previous.quick_memo !== true || previous.quick_memo_id !== item.memo_id) throw new Error('保存先は別のメモです');
      if (!Object.hasOwn(item, 'audio_clips')) item = { ...item, audio_clips: [...String(existing.content).matchAll(/<audio[^>]+src=["'](data:audio\/(?:webm|mp4|mpeg|ogg|wav);base64,[A-Za-z0-9+/=]+)["']/gi)].map(match => match[1]) };
      delete frontmatter.id;
      delete frontmatter.created;
      delete frontmatter.relations;
      const properties = frontmatter.properties;
      // Inline辞書は未知の列を含め、ブロック辞書は更新列だけを置換する。
      if (/^properties:\s*\S/m.test(match[1])) frontmatter.properties = { ...(previous.properties || {}), ...properties };
      content = '---\n' + patchMapping(match[1], frontmatter) + '---\n\n' + memoBody(item);
    }
    const written = await jsonFetch('/quick-memo/file?path=' + encodeURIComponent(path), {
      method: 'POST',
      silentError: true,
      body: JSON.stringify({ content, ...(existing ? { if_match_etag: existing.etag } : { create_only: true }) }),
    });
    item.server_path = path;
    return { ok: true, path, target_sheet: targetSheetPath(item), cloud_etag: written?.etag || '' };
  }

  async function saveItem(item) {
    try {
      const result = await jsonFetch('/quick-memo', {
        method: 'POST',
        silentError: true,
        body: JSON.stringify(item),
      });
      if (result?.ok) return result;
      throw new Error('クイックメモの保存を確認できませんでした');
    } catch (error) {
      // 権限、ロック、競合、通信失敗を別の書込APIで迂回しない。
      if (error?.code !== 'cloud_route_unwired'
        && ![404, 405, 501].includes(Number(error?.status || error?.status_code || 0))) throw error;
    }
    return saveViaExistingApis(item);
  }

  async function syncQueue() {
    const ok = await (navigator.locks?.request
      ? navigator.locks.request('meldex:quick-memo:sync', syncQueueUnlocked) : syncQueueUnlocked());
    window.MeldexGlobalTags?.retryQuickMemoAssignments?.(
      () => readJson(QUEUE_KEY, []), queue => writeJson(QUEUE_KEY, queue),
    )?.catch(error => console.warn('[quick-memo] tag retry failed', error));
    return ok;
  }

  async function syncQueueUnlocked() {
    if (syncing || typeof apiFetch !== 'function') return false;
    const stored = readJson(QUEUE_KEY, []);
    const queue = Array.isArray(stored) ? stored.filter(item => !item?.tag_sync_pending) : [];
    if (!queue.length) return true;
    syncing = true;
    const sent = new Map();
    const savedSheets = new Map();
    try {
      for (const raw of queue) {
        const item = raw && typeof raw === 'object' ? { ...raw } : null;
        if (!item) continue;
        try {
          const result = await saveItem(item);
          sent.set(item.memo_id, { signature: signature(raw), result });
          const current = readJson(CURRENT_KEY, {});
          if (current?.memo_id === item.memo_id) {
            current.server_path = result.path || item.server_path || current.server_path || '';
            if (Array.isArray(result.tags) && current.updated_at === item.updated_at) current.tags = result.tags;
            current.version_path = result.version_path || current.version_path || current.server_path;
            current.version_type = result.version_type || current.version_type || 'file';
            if (result.memo_revision) current.memo_revision = result.memo_revision;
            if (result.cloud_etag) current.cloud_etag = result.cloud_etag;
            delete current.auto_tag;
            writeJson(CURRENT_KEY, current);
          }
          const path = result.path || item.server_path || '';
          const folder = memoFolder(path);
          if (folder) savedSheets.set(folder, String(result.target_sheet || item.target_sheet || folder));
        } catch {}
      }
      const latest = readJson(QUEUE_KEY, []);
      const remaining = (Array.isArray(latest) ? latest : []).flatMap(item => {
        const saved = sent.get(item?.memo_id);
        if (!saved) return [item];
        const same = signature(item) === saved.signature;
        if (same && !item.tags?.length) return [];
        const receipt = saved.result;
        return [{ ...item, server_path: receipt.path || item.server_path || '',
          ...(receipt.memo_revision ? { memo_revision: receipt.memo_revision } : {}),
          ...(receipt.cloud_etag ? { cloud_etag: receipt.cloud_etag } : {}), tag_sync_pending: same }];
      });
      if (!writeJson(QUEUE_KEY, remaining)) return false;
      for (const [folder, templateTarget] of savedSheets) {
        refreshSavedSheet(folder);
        Promise.resolve().then(() => window.MeldexImportSheetTemplates?.apply?.('quick-memo', templateTarget))
          .catch(error => console.warn('クイックメモ保存先へのテンプレート適用に失敗しました', error));
      }
      return remaining.every(item => item.tag_sync_pending);
    } finally {
      syncing = false;
    }
  }

  function memoFolder(path) {
    return String(path || '').replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  }

  const refreshingSheets = new Set();
  const changedSheets = new Set();
  function refreshSavedSheet(folder) {
    if (!folder || typeof _dbPaneContextsForPath !== 'function') return;
    const contexts = _dbPaneContextsForPath(folder).filter(ctx => !ctx.destroyed && ctx.pivotData);
    if (!contexts.length) { changedSheets.delete(folder); return; }
    changedSheets.add(folder);
    if (refreshingSheets.has(folder) || document.visibilityState === 'hidden') return;
    if (typeof _dbReloadAfterEntityCreate !== 'function') return;
    refreshingSheets.add(folder);
    changedSheets.delete(folder);
    window.MeldexStorageAdapter?.getProvider?.()?.invalidateReadCache?.(folder);
    Promise.all(contexts.map(ctx => _dbReloadAfterEntityCreate(ctx, folder)))
      .catch(error => console.warn('クイックメモシートの更新に失敗しました', error))
      .finally(() => {
        refreshingSheets.delete(folder);
        if (changedSheets.has(folder)) refreshSavedSheet(folder);
      });
  }

  function refreshChangedSheets() {
    for (const folder of changedSheets) refreshSavedSheet(folder);
  }

  const VISIBILITY_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
  let lastVisibilityRefreshAt = Date.now();

  window.MeldexQuickMemoSync = Object.freeze({ syncQueue });
  window.addEventListener('online', () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    syncQueue();
  });
  window.addEventListener('storage', event => {
    if (event.key !== SAVED_KEY || !event.newValue) return;
    try { refreshSavedSheet(memoFolder(JSON.parse(event.newValue).path)); } catch {}
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || document.visibilityState !== 'visible') return;
    refreshChangedSheets();
    const pendingQueue = readJson(QUEUE_KEY, []);
    const hasPendingQueue = Array.isArray(pendingQueue) && pendingQueue.length > 0;
    const now = Date.now();
    if (!hasPendingQueue && (now - lastVisibilityRefreshAt) < VISIBILITY_REFRESH_COOLDOWN_MS) return;
    lastVisibilityRefreshAt = now;
    // A different Home Screen app or device cannot send a browser storage event.
    if (typeof _dbPaneContextsForPath === 'function') {
      for (const ctx of _dbPaneContextsForPath('')) {
        if (String(ctx.dbPath || '').split('/').at(-1) === 'クイックメモ') refreshSavedSheet(ctx.dbPath);
      }
    }
    syncQueue();
  });
  setTimeout(() => syncQueue(), 2500);
})();

// メモチャットの発言リンク。各面のリンク処理より先に捕捉段階で受け取る。
(() => {
  const RE = /^meldex-memo-chat:\/\/open\?room=[\w-]{1,64}&message=[\w-]{1,64}$/;
  const isLink = href => RE.test(String(href || '').trim());
  const say = (text, error) => window.showStatus?.(text, !!error);
  async function open(link) {
    try { await apiPost('/memo-chat/open', { link }); say('メモチャットに発言を表示しました'); return true; }
    catch (error) { say('メモチャットを開けませんでした: ' + (error?.message || error), true); return false; }
  }
  document.addEventListener('click', event => {
    const el = event.target?.closest?.('.auto-link[data-path],a[href]');
    const href = String(el?.getAttribute('data-path') || el?.getAttribute('href') || '').trim();
    if (!isLink(href)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    open(href);
  }, true);
  window.MeldexMemoChatLinks = Object.freeze({ isLink, open });
})();
