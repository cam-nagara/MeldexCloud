/**
 * Meldex Comment Badges (Phase 2e-ii)
 *
 * 各エディタ（ノート / シナリオ / ボード / シート）に
 * コメント件数バッジを描画し、クリックでアノテートパネルに該当コメントをフィルタ表示する。
 *
 * 使い方:
 *   CommentBadges.refreshNote(filePath, containerEl);
 *   CommentBadges.refreshScriptnote(filePath, hostEl);
 *   CommentBadges.refreshBoard(filePath, containerEl);   // TODO
 *   CommentBadges.refreshSheet(filePath, containerEl);   // TODO
 *
 * コメント作成/編集/削除後は CommentBadges.invalidate(filePath) を呼ぶこと。
 */
(function () {
  const CACHE_TTL_MS = 3000;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  let _cache = { path: '', items: [], ts: 0, inflight: null };
  const _boardLineCountsByPath = new Map();

  function _normalizeRow(a) {
    try {
      a.target_ref = (typeof a.target_ref === 'string' && a.target_ref)
        ? JSON.parse(a.target_ref) : (a.target_ref || null);
    } catch { a.target_ref = null; }
    try {
      a.data = (typeof a.data === 'string' && a.data) ? JSON.parse(a.data) : (a.data || {});
    } catch { a.data = {}; }
    return a;
  }

  async function fetchComments(filePath) {
    if (!filePath) return [];
    const now = Date.now();
    if (_cache.path === filePath && (now - _cache.ts) < CACHE_TTL_MS && !_cache.inflight) {
      return _cache.items;
    }
    if (_cache.path === filePath && _cache.inflight) return _cache.inflight;
    // レース対策: このフェッチが発行された時点の path を保持し、
    // invalidate() で cache がクリアされていたら結果を書き戻さない
    const requestPath = filePath;
    const p = (async () => {
      try {
        const url = '/annotations?ann_type=comment&target=' + encodeURIComponent(filePath) + '&limit=500';
        const raw = await apiFetch(url);
        const items = (raw || []).map(_normalizeRow).filter(a => !a.data?.deleted);
        // invalidate 後に古い結果で上書きしない
        if (_cache.path === requestPath && _cache.inflight === p) {
          _cache = { path: requestPath, items, ts: Date.now(), inflight: null };
        }
        return items;
      } catch {
        if (_cache.path === requestPath && _cache.inflight === p) {
          _cache = { path: requestPath, items: [], ts: Date.now(), inflight: null };
        }
        return [];
      }
    })();
    _cache.path = requestPath;
    _cache.inflight = p;
    return p;
  }

  function invalidate(filePath) {
    if (!filePath || _cache.path === filePath) {
      _cache = { path: '', items: [], ts: 0, inflight: null };
    }
    if (filePath) _boardLineCountsByPath.delete(filePath);
    if (filePath && typeof setTimeout === 'function') {
      setTimeout(() => { refreshFileIndicator(filePath).catch(() => {}); }, 0);
    }
  }

  function _normalizeCommentPath(value) {
    return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function _sameCommentPath(a, b) {
    const left = _normalizeCommentPath(a);
    const right = _normalizeCommentPath(b);
    if (!left || !right) return false;
    return left === right || left.endsWith('/' + right) || right.endsWith('/' + left);
  }

  function _matchesAnyCommentPath(filePath, candidates) {
    return (candidates || []).some(candidate => _sameCommentPath(filePath, candidate));
  }

  function _currentCommentIndicatorTargets() {
    const candidates = [];
    try { candidates.push(document.getElementById('page-content')?.dataset?.path || ''); } catch {}
    try { candidates.push(typeof state !== 'undefined' ? state.currentPagePath || '' : ''); } catch {}
    try { candidates.push(typeof state !== 'undefined' ? state.currentDbPath || '' : ''); } catch {}
    try { candidates.push(typeof bd !== 'undefined' ? bd?.path || '' : ''); } catch {}
    try {
      if (typeof _sn2Editors !== 'undefined') {
        Object.keys(_sn2Editors || {}).forEach(path => candidates.push(path));
      }
    } catch {}
    return candidates.filter(Boolean);
  }

  function _isIndicatorTargetCurrent(filePath) {
    const targets = _currentCommentIndicatorTargets();
    return !targets.length || _matchesAnyCommentPath(filePath, targets);
  }

  function _isRefreshTargetCurrent(filePath, containerEl, kind) {
    const data = containerEl?.dataset || {};
    const explicitTargets = [data.path, data.filePath, data.sourcePath, data.dbPath].filter(Boolean);
    if (explicitTargets.length) return _matchesAnyCommentPath(filePath, explicitTargets);
    try {
      if (containerEl?.isConnected === false) return false;
    } catch {}
    if (kind === 'note') {
      const candidates = [];
      try { candidates.push(document.getElementById('page-content')?.dataset?.path || ''); } catch {}
      try { candidates.push(typeof state !== 'undefined' ? state.currentPagePath || '' : ''); } catch {}
      return !candidates.some(Boolean) || _matchesAnyCommentPath(filePath, candidates);
    }
    if (kind === 'scriptnote') {
      try {
        if (typeof _sn2Editors !== 'undefined') {
          const direct = _sn2Editors[filePath];
          if (direct?.host === containerEl) return true;
          for (const [path, editor] of Object.entries(_sn2Editors || {})) {
            if (editor?.host === containerEl) return _sameCommentPath(filePath, path);
          }
        }
      } catch {}
      return true;
    }
    if (kind === 'board') {
      const boardPath = (() => { try { return typeof bd !== 'undefined' ? bd?.path || '' : ''; } catch { return ''; } })();
      return !boardPath || _sameCommentPath(filePath, boardPath);
    }
    if (kind === 'sheet') {
      const candidates = [];
      try { candidates.push(typeof state !== 'undefined' ? state.currentDbPath || '' : ''); } catch {}
      return !candidates.some(Boolean) || _matchesAnyCommentPath(filePath, candidates);
    }
    return true;
  }

  function _isCommentLayerEnabled(options) {
    if (options?.force) return true;
    if (typeof MeldexDisplayLayers === 'undefined') return true;
    return MeldexDisplayLayers.isEnabled('comments');
  }

  function _clearCommentLayer(containerEl) {
    if (!containerEl) return;
    try { _clearNoteCommentHighlights(containerEl); } catch {}
    containerEl.querySelectorAll('.cmt-badge,.cmt-cal-badge,.cmt-cal-clock-badge').forEach(el => el.remove());
    document.querySelectorAll('.bd-line-comment-badge').forEach(el => el.remove());
    containerEl.querySelectorAll('.cmt-line-highlight').forEach(el => el.classList.remove('cmt-line-highlight'));
    containerEl.querySelectorAll('.gb-cal-clock-event-slice').forEach(el => {
      delete el.dataset.commentCount;
      el.style.removeProperty('stroke');
      el.style.removeProperty('stroke-width');
    });
    containerEl.querySelectorAll('.bd-comment-hud').forEach(hud => {
      try { _updateBoardCommentHud(hud, 0); } catch {}
    });
  }

  function _activeCommentCount(items) {
    return (items || []).filter(a => !a.orphan && !a.resolved && !a.data?.deleted).length;
  }

  function _commentBadgeLabel(n) {
    return (n || 0) + '件のコメントを開く';
  }

  function _setCommentBadgeControlAttrs(badge, n) {
    if (!badge) return;
    const label = _commentBadgeLabel(n);
    try { badge.setAttribute('role', 'button'); } catch {}
    try { badge.setAttribute('tabindex', '0'); } catch {}
    try { badge.setAttribute('aria-label', label); } catch {}
    try { badge.tabIndex = 0; } catch {}
  }

  function _handleCommentBadgeKeydown(e, badge) {
    if (!e || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    e.stopPropagation();
    try { badge?._cmtClick?.(); } catch {}
  }

  function _setToolbarIndicator(filePath, count) {
    document.querySelectorAll('[data-display-layer="comments"]').forEach(btn => {
      btn.dataset.commentIndicatorPath = filePath || '';
      let badge = btn.querySelector(':scope > .display-layer-badge');
      if (count <= 0) {
        if (badge) badge.remove();
        return;
      }
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'display-layer-badge';
        badge.style.cssText = 'position:absolute;top:2px;right:2px;min-width:7px;height:7px;padding:0 2px;border-radius:999px;background:var(--accent,#4a90e2);box-shadow:0 0 0 1px var(--bg2);font-size:9px;line-height:10px;color:var(--ui-accent-fg, var(--ui-fg-strong));pointer-events:none;';
        btn.style.position = btn.style.position || 'relative';
        btn.appendChild(badge);
      }
      badge.textContent = count > 9 ? '9+' : '';
      badge.title = count + '件の未解決コメント';
    });
  }

  async function refreshFileIndicator(filePath) {
    if (!filePath) {
      _setToolbarIndicator('', 0);
      return;
    }
    const requestPath = filePath;
    const items = await fetchComments(filePath);
    if (!_isIndicatorTargetCurrent(requestPath)) return;
    _setToolbarIndicator(requestPath, _activeCommentCount(items));
  }

  // コメント一覧から target_kind + アンカー別の未解決件数マップを構築
  function buildCountMap(items) {
    const m = {
      note_line: new Map(),
      scriptnote_line: new Map(),
      board_card: new Map(),
      board_line: new Map(),
      sheet_cell: new Map(),
      sheet_entry: new Map(),
      calendar_event: new Map(),
      map_feature: new Map(),
      form_field: new Map(),
    };
    for (const a of items) {
      if (a.orphan || a.resolved) continue;
      const k = a.target_kind;
      const r = a.target_ref || {};
      if ((k === 'note_line' || k === 'scriptnote_line') && r.lineId) {
        const map = m[k];
        map.set(r.lineId, (map.get(r.lineId) || 0) + 1);
      } else if (k === 'board_card' && r.cardId) {
        m.board_card.set(r.cardId, (m.board_card.get(r.cardId) || 0) + 1);
      } else if (k === 'board_line' && r.lineId) {
        m.board_line.set(r.lineId, (m.board_line.get(r.lineId) || 0) + 1);
      } else if (k === 'sheet_cell' && r.entryId && r.colId) {
        const key = r.entryId + '\x00' + r.colId;
        m.sheet_cell.set(key, (m.sheet_cell.get(key) || 0) + 1);
      } else if (k === 'sheet_entry' && r.entryId) {
        // トピック（シートの行）全体へのコメント。デスクトップのアノテートバー等から付く
        m.sheet_entry.set(r.entryId, (m.sheet_entry.get(r.entryId) || 0) + 1);
      } else if (k === 'calendar_event' && r.eventId) {
        m.calendar_event.set(r.eventId, (m.calendar_event.get(r.eventId) || 0) + 1);
      } else if (k === 'map_feature' && r.featureId) {
        m.map_feature.set(r.featureId, (m.map_feature.get(r.featureId) || 0) + 1);
      } else if (k === 'form_field' && r.field) {
        m.form_field.set(r.field, (m.form_field.get(r.field) || 0) + 1);
      }
      // text_range は container 要素のバッジに +1 する（container があれば）
      if (k === 'text_range' && r.container) {
        const c = r.container;
        if ((c.kind === 'note_line' || c.kind === 'scriptnote_line') && c.id) {
          const map = m[c.kind];
          map.set(c.id, (map.get(c.id) || 0) + 1);
        } else if (c.kind === 'board_card' && c.id) {
          m.board_card.set(c.id, (m.board_card.get(c.id) || 0) + 1);
        } else if (c.kind === 'board_line' && c.id) {
          m.board_line.set(c.id, (m.board_line.get(c.id) || 0) + 1);
        } else if (c.kind === 'sheet_cell' && c.entryId && c.colId) {
          const key = c.entryId + '\x00' + c.colId;
          m.sheet_cell.set(key, (m.sheet_cell.get(key) || 0) + 1);
        } else if (c.kind === 'calendar_event' && c.id) {
          m.calendar_event.set(c.id, (m.calendar_event.get(c.id) || 0) + 1);
        }
      }
    }
    return m;
  }

  function _ensureBadge(hostEl, n, onClick) {
    if (!hostEl) return;
    let badge = hostEl.querySelector(':scope > .cmt-badge');
    if (n <= 0) { if (badge) badge.remove(); return; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'cmt-badge';
      // 画面部品の検査用の安定した目印（付け先の目印から作る。シートのセルなら行と列ごとに別の名前になる）
      const hostId = hostEl.dataset?.e2eId || hostEl.id || '';
      if (hostId) badge.dataset.e2eId = hostId + '-comment-badge';
      badge.contentEditable = 'false';
      badge.style.cssText = 'display:inline-flex;align-items:center;gap:2px;font-size:10px;padding:0 5px;margin-left:6px;background:var(--accent,#4a90e2);color:var(--ui-accent-fg, var(--ui-fg-strong));border-radius:8px;cursor:pointer;user-select:none;vertical-align:middle;line-height:14px;height:14px;';
      badge.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      badge.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); try { badge._cmtClick?.(); } catch {} });
      badge.addEventListener('keydown', (e) => _handleCommentBadgeKeydown(e, badge));
      hostEl.appendChild(badge);
    }
    badge.textContent = '💬' + n;
    badge.title = n + '件のコメント';
    // 安定ID: 付けた先（シナリオの行・シートの行等）の識別子から決める（同じ画面に同じIDのバッジが並ばないように）。
    const hostKey = hostEl.dataset?.rowId || hostEl.dataset?.entryId || hostEl.dataset?.e2eId || hostEl.id
      || hostEl.querySelector(':scope > span._nl-id[data-line-id]')?.dataset.lineId || '';
    if (hostKey && !badge.dataset.e2eId) badge.dataset.e2eId = 'cmt-badge:' + hostKey;
    _setCommentBadgeControlAttrs(badge, n);
    if (typeof onClick === 'function') badge._cmtClick = onClick;
  }

  function _cssEscape(value) {
    return MeldexEscape.cssIdent(value);
  }

  function _clearNoteCommentHighlights(containerEl) {
    containerEl.querySelectorAll('mark.cmt-highlight').forEach(mark => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      mark.remove();
      parent.normalize?.();
    });
    containerEl.querySelectorAll('.cmt-line-highlight').forEach(el => {
      el.classList.remove('cmt-line-highlight');
      delete el.dataset.cmtFile;
      delete el.dataset.cmtLineId;
      if (el._cmtComments) { el.removeAttribute('title'); delete el.dataset.gbTooltip; delete el.dataset.gbNativeTitle; delete el._cmtComments; }
    });
  }

  function _noteLineBlock(containerEl, lineId) {
    if (!containerEl || !lineId) return null;
    return containerEl.querySelector(`span._nl-id[data-line-id="${_cssEscape(lineId)}"]`)?.parentElement || null;
  }

  function _bindCommentHighlight(el, comments, filePath) {
    if (!el) return;
    if (!comments.length) {
      if (el._cmtComments) { el.removeAttribute('title'); delete el.dataset.gbTooltip; delete el.dataset.gbNativeTitle; delete el._cmtComments; delete el.dataset.cmtFile; }
      return;
    }
    el._cmtComments = comments;
    el.dataset.cmtFile = filePath;
    el.title = comments.map(a => String(a.body || a.data?.text || '')).filter(Boolean).join('\n\n');
    el.dataset.gbTooltip = el.title;
    delete el.dataset.gbNativeTitle;
  }

  function _commentsForTarget(items, kind, matches) {
    return items.filter(a => !a.orphan && !a.resolved && !a.data?.deleted && (
      a.target_kind === kind && matches(a.target_ref || {})
      || a.target_kind === 'text_range' && a.target_ref?.container?.kind === kind && matches(a.target_ref.container)));
  }

  function openPanelForHighlight(el) {
    const comments = el?._cmtComments || [];
    if (!comments.length) return;
    _openPanelForTarget(el.dataset.cmtFile, '', null, comments.map(a => a.id));
  }

  document.addEventListener('click', event => {
    const target = event.target.closest?.('.cmt-highlight,.cmt-line-highlight');
    const list = document.getElementById('rp-ann-list');
    if (target?._cmtComments?.length && list?.getClientRects().length) openPanelForHighlight(target);
  }, true);
  document.addEventListener('contextmenu', event => {
    const target = event.target.closest?.('.cmt-highlight,.cmt-line-highlight');
    if (!target?._cmtComments?.length) return;
    // シナリオの行は本文の右クリックメニュー（ルビ・リンク・貼り付け・コメントの追加と一覧）を
    // 持つので、コメントの付いた行でも横取りしない（M-014 S18）。
    if (event.target.closest?.('.sn2-row')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    window.closeMeldexDropdowns?.();
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu'; menu.setAttribute('role', 'menu');
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'gb-context-menu-item'; button.setAttribute('role', 'menuitem');
    button.textContent = 'アノテートパネルに表示';
    button.addEventListener('click', () => { menu.remove(); openPanelForHighlight(target); });
    menu.appendChild(button); document.body.appendChild(menu);
    if (typeof positionPopup === 'function') positionPopup(menu, { top:event.clientY, bottom:event.clientY, left:event.clientX, right:event.clientX }, { gap:0 });
    else { menu.style.position = 'fixed'; menu.style.left = event.clientX + 'px'; menu.style.top = event.clientY + 'px'; window.clampPopupToViewport?.(menu); }
    button.focus();
  }, true);

  function _wrapStableSnippetInBlock(block, ref, comment, filePath) {
    const needle = String(ref?.snippet || '').trim();
    if (!block || !needle) return false;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || parent.closest('.cmt-badge,._nl-id')) return NodeFilter.FILTER_REJECT;
        return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    const nodes = [];
    let fullText = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push({ node, start: fullText.length, end: fullText.length + node.nodeValue.length });
      fullText += node.nodeValue;
    }
    if (!nodes.length) return false;
    let index = -1;
    const stable = ref?.anchorSchema === 'meldex-text-anchor-v1';
    const expectedStart = Number(ref?.startOffset);
    const expectedEnd = Number(ref?.endOffset);
    if (stable && Number.isInteger(expectedStart) && Number.isInteger(expectedEnd)
      && expectedStart >= 0 && expectedEnd >= expectedStart
      && fullText.slice(expectedStart, expectedEnd) === needle) {
      index = expectedStart;
    } else {
      const candidates = [];
      for (let cursor = fullText.indexOf(needle); cursor >= 0; cursor = fullText.indexOf(needle, cursor + Math.max(1, needle.length))) {
        candidates.push(cursor);
      }
      if (!stable) index = candidates[0] ?? -1;
      else if (candidates.length === 1) index = candidates[0];
      else if (candidates.length > 1) {
        const prefix = String(ref?.prefix || '');
        const suffix = String(ref?.suffix || '');
        const contextual = candidates.filter(pos =>
          (!prefix || fullText.slice(Math.max(0, pos - prefix.length), pos) === prefix)
          && (!suffix || fullText.slice(pos + needle.length, pos + needle.length + suffix.length) === suffix));
        if (contextual.length === 1) index = contextual[0];
        else if (contextual.length > 1 && Number.isInteger(Number(ref?.occurrence))) {
          index = contextual[Number(ref.occurrence)] ?? -1;
        }
      }
    }
    if (index < 0) return false;
    const finish = index + needle.length;
    const startPart = nodes.find(part => index >= part.start && index < part.end);
    const endPart = nodes.find(part => finish > part.start && finish <= part.end);
    if (!startPart || !endPart) return false;
    const range = document.createRange();
    range.setStart(startPart.node, index - startPart.start);
    range.setEnd(endPart.node, finish - endPart.start);
    const mark = document.createElement('mark');
    mark.className = 'cmt-highlight';
    mark.dataset.cmtId = comment.id || '';
    mark.dataset.cmtFile = filePath || '';
    _bindCommentHighlight(mark, [comment], filePath);
    mark.appendChild(range.extractContents());
    range.insertNode(mark);
    return true;
  }

  function _applyNoteCommentHighlights(filePath, containerEl, items) {
    (items || []).forEach(a => {
      if (a.orphan || a.resolved || a.data?.deleted) return;
      const ref = a.target_ref || {};
      let block = null;
      if (a.target_kind === 'note_line' && ref.lineId) {
        block = _noteLineBlock(containerEl, ref.lineId);
      } else if (a.target_kind === 'text_range' && ref.container?.kind === 'note_line' && ref.container.id) {
        block = _noteLineBlock(containerEl, ref.container.id);
        const anchorRef = { ...ref, snippet: ref.snippet || a.target_snapshot || '' };
        if (_wrapStableSnippetInBlock(block, anchorRef, a, filePath)) return;
        // Older comments could anchor to a temporary heading-section wrapper.
        // Recover only a unique/context-matched quote, never its stale offset.
        if (!block && _wrapStableSnippetInBlock(containerEl, { ...anchorRef, startOffset: undefined, endOffset: undefined }, a, filePath)) return;
        if (!ref.anchorSchema && _wrapStableSnippetInBlock(containerEl, anchorRef, a, filePath)) return;
      }
      if (!block) return;
      block.classList.add('cmt-line-highlight');
      _bindCommentHighlight(block, [...(block._cmtComments || []), a], filePath);
      block.dataset.cmtFile = filePath || '';
      block.dataset.cmtLineId = ref.lineId || ref.container?.id || '';
    });
  }

  async function refreshNote(filePath, containerEl, options) {
    if (!containerEl || !filePath) return;
    if (!_isCommentLayerEnabled(options)) {
      _clearCommentLayer(containerEl);
      return;
    }
    const items = await fetchComments(filePath);
    if (!_isRefreshTargetCurrent(filePath, containerEl, 'note')) return;
    _clearNoteCommentHighlights(containerEl);
    _applyNoteCommentHighlights(filePath, containerEl, items);
    const counts = buildCountMap(items).note_line;
    containerEl.querySelectorAll('span._nl-id[data-line-id]').forEach(span => {
      const lid = span.dataset.lineId;
      const block = span.parentElement;
      if (!block) return;
      _ensureBadge(block, counts.get(lid) || 0,
        () => _openPanelForTarget(filePath, 'note_line', { file: filePath, lineId: lid }));
    });
  }

  async function refreshScriptnote(filePath, hostEl, options) {
    if (!hostEl || !filePath) return;
    if (!_isCommentLayerEnabled(options)) {
      _clearCommentLayer(hostEl);
      return;
    }
    const items = await fetchComments(filePath);
    if (!_isRefreshTargetCurrent(filePath, hostEl, 'scriptnote')) return;
    const counts = buildCountMap(items).scriptnote_line;
    hostEl.querySelectorAll('.sn2-row[data-row-id]').forEach(row => {
      const rid = row.dataset.rowId;
      row.classList.toggle('cmt-line-highlight', (counts.get(rid) || 0) > 0);
      _bindCommentHighlight(row, _commentsForTarget(items, 'scriptnote_line', ref => (ref.lineId || ref.id) === rid), filePath);
      _ensureBadge(row, counts.get(rid) || 0,
        () => _openPanelForTarget(filePath, 'scriptnote_line', { file: filePath, lineId: rid }));
    });
  }

  async function refreshBoard(filePath, containerEl, options) {
    if (!containerEl || !filePath) return;
    if (!_isCommentLayerEnabled(options)) {
      const previousLineIds = [...(_boardLineCountsByPath.get(filePath)?.keys() || [])];
      _boardLineCountsByPath.delete(filePath);
      _clearCommentLayer(containerEl);
      try {
        if (previousLineIds.length && typeof bd !== 'undefined' && bd?.path === filePath && typeof bdDrawConns === 'function') {
          bdDrawConns({ connIds: previousLineIds, reason: 'comment-badges-disabled' });
        }
      } catch {}
      return;
    }
    const started = typeof bdPerfStart === 'function' ? bdPerfStart('CommentBadges.refreshBoard') : 0;
    const items = await fetchComments(filePath);
    if (!_isRefreshTargetCurrent(filePath, containerEl, 'board')) {
      if (typeof bdPerfEnd === 'function') bdPerfEnd('CommentBadges.refreshBoard', started, 'stale');
      return;
    }
    const maps = buildCountMap(items);
    const counts = maps.board_card;
    const previousLineCounts = _boardLineCountsByPath.get(filePath) || new Map();
    const changedLineIds = new Set([...previousLineCounts.keys(), ...maps.board_line.keys()]);
    changedLineIds.forEach(lineId => {
      if ((previousLineCounts.get(lineId) || 0) === (maps.board_line.get(lineId) || 0)) changedLineIds.delete(lineId);
    });
    _boardLineCountsByPath.set(filePath, maps.board_line);
    const targetIds = options?.cardIds ? new Set(options.cardIds) : null;
    // ボードカード要素は id="bdn-<cardId>" の .bd-node（gb-canvas-engine.js 準拠）
    containerEl.querySelectorAll('.bd-node').forEach(card => {
      const cid = card.dataset.cardId || (card.id && card.id.startsWith('bdn-') ? card.id.slice(4) : '');
      if (!cid) return;
      if (targetIds && !targetIds.has(cid)) return;
      // 2026-04-18: ボードの HUD 化に伴い、旧 .cmt-badge は使用せず新 .bd-comment-hud に一本化
      // する。もし旧バッジが残っていれば削除し、HUD の件数/empty 状態を counts から再計算する。
      const legacyBadge = card.querySelector(':scope > .cmt-badge');
      if (legacyBadge) legacyBadge.remove();
      const hud = card.querySelector(':scope > .bd-comment-hud');
      if (!hud) return;
      const n = counts.get(cid) || 0;
      card.classList.toggle('cmt-line-highlight', n > 0);
      _bindCommentHighlight(card, _commentsForTarget(items, 'board_card', ref => (ref.cardId || ref.id) === cid), filePath);
      _updateBoardCommentHud(hud, n);
    });
    if (typeof bdPerfEnd === 'function') {
      bdPerfEnd('CommentBadges.refreshBoard', started, targetIds ? `cards=${targetIds.size}` : 'all');
    }
    try {
      if (typeof bd !== 'undefined' && bd?.path === filePath && typeof bdDrawConns === 'function') {
        bdDrawConns({ connIds: [...changedLineIds], reason: 'comment-badges' });
      }
    } catch {}
  }

  function getBoardLineCount(lineId, filePath) {
    if (!_isCommentLayerEnabled()) return 0;
    const path = filePath || (typeof bd !== 'undefined' ? bd?.path : '') || '';
    const counts = _boardLineCountsByPath.get(path);
    return counts?.get(lineId) || 0;
  }

  function _updateBoardCommentHud(hud, n) {
    if (n > 0) {
      hud.classList.remove('empty');
      hud.textContent = String(n);
      hud.title = n + '件のコメント';
    } else {
      hud.classList.add('empty');
      hud.innerHTML = typeof lucide === 'function' ? lucide('messageSquarePlus', 10) : '+';
      hud.title = 'コメントを追加';
    }
  }

  // カレンダーイベント要素は小さいため、通常のインラインバッジだと表示が崩れる。
  // 絶対配置の小型バッジを右上にオーバーレイする。
  function _ensureCalendarBadge(hostEl, n, onClick) {
    if (!hostEl) return;
    let badge = hostEl.querySelector(':scope > .cmt-cal-badge');
    if (n <= 0) { if (badge) badge.remove(); return; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'cmt-cal-badge';
      badge.contentEditable = 'false';
      badge.style.cssText = 'position:absolute;top:-4px;right:-4px;z-index:2;display:inline-flex;align-items:center;justify-content:center;font-size:9px;min-width:14px;height:12px;padding:0 3px;background:var(--accent,#4a90e2);color:var(--ui-accent-fg, var(--ui-fg-strong));border-radius:8px;cursor:pointer;user-select:none;line-height:12px;pointer-events:auto;box-shadow:0 0 0 1px var(--bg2);';
      badge.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      badge.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); try { badge._cmtClick?.(); } catch {} });
      badge.addEventListener('keydown', (e) => _handleCommentBadgeKeydown(e, badge));
      hostEl.appendChild(badge);
    }
    badge.textContent = '💬' + n;
    badge.title = n + '件のコメント';
    _setCommentBadgeControlAttrs(badge, n);
    if (typeof onClick === 'function') badge._cmtClick = onClick;
  }

  function _clockSliceTitle(hostEl) {
    try {
      return Array.from(hostEl?.children || []).find(el => String(el.tagName || '').toLowerCase() === 'title') || null;
    } catch {
      return null;
    }
  }

  function _ensureClockCalendarBadge(hostEl, n, onClick) {
    if (!hostEl) return;
    let badge = hostEl._cmtClockBadge;
    if (badge && !badge.isConnected) badge = null;
    if (n <= 0) {
      if (badge) badge.remove();
      hostEl._cmtClockBadge = null;
      delete hostEl.dataset.commentCount;
      hostEl.style.removeProperty('stroke');
      hostEl.style.removeProperty('stroke-width');
      const title = _clockSliceTitle(hostEl);
      if (title?.dataset?.baseTitle) title.textContent = title.dataset.baseTitle;
      return;
    }
    hostEl.dataset.commentCount = String(n);
    hostEl.style.stroke = 'var(--annotation-accent, var(--accent))';
    hostEl.style.strokeWidth = '3';
    const title = _clockSliceTitle(hostEl);
    if (title) {
      if (!title.dataset.baseTitle) title.dataset.baseTitle = title.textContent || '予定';
      title.textContent = `${title.dataset.baseTitle} / ${n}件のコメント`;
    }
    if (!badge) {
      badge = document.createElementNS(SVG_NS, 'text');
      badge.classList.add('cmt-cal-clock-badge');
      badge.setAttribute('text-anchor', 'middle');
      badge.setAttribute('dominant-baseline', 'middle');
      badge.setAttribute('font-size', '10');
      badge.setAttribute('font-weight', '700');
      badge.setAttribute('fill', 'var(--ui-fg-strong)');
      badge.setAttribute('paint-order', 'stroke');
      badge.setAttribute('stroke', 'var(--annotation-accent, var(--accent))');
      badge.setAttribute('stroke-width', '3');
      badge.style.cursor = 'pointer';
      badge.style.pointerEvents = 'auto';
      badge.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      badge.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); try { badge._cmtClick?.(); } catch {} });
      badge.addEventListener('keydown', (e) => _handleCommentBadgeKeydown(e, badge));
      hostEl.parentNode?.appendChild(badge);
      hostEl._cmtClockBadge = badge;
    }
    badge.dataset.eventId = hostEl.dataset.eventId || '';
    badge.textContent = n > 9 ? '9+' : String(n);
    _setCommentBadgeControlAttrs(badge, n);
    badge._cmtClick = typeof onClick === 'function' ? onClick : null;
    try {
      const box = hostEl.getBBox();
      badge.setAttribute('x', String(box.x + (box.width / 2)));
      badge.setAttribute('y', String(box.y + (box.height / 2)));
    } catch {
      badge.setAttribute('x', '128');
      badge.setAttribute('y', '128');
    }
  }

  // Audit-P1 H-6 (残作業): カレンダーイベント要素にコメントバッジを描画する。
  // calendar_event コメントは ev.calendar_id をキーにして保存されるため、
  // カレンダーコンポーネントから見えるイベントの calendar_id 一覧を走査して一括取得する。
  async function refreshCalendar(containerEl, options) {
    if (!containerEl) return;
    if (!_isCommentLayerEnabled(options)) {
      _clearCommentLayer(containerEl);
      return;
    }
    const evEls = [...containerEl.querySelectorAll('.gb-cal-day-event[data-event-id], .gb-cal-clock-event-slice[data-event-id]')];
    if (!evEls.length) return;
    // calendar_id の一覧を抽出
    const calIds = new Set();
    evEls.forEach(el => {
      const cid = el.dataset.calendarId || '_calendar';
      calIds.add(cid);
    });
    // eventId → count の集計
    const counts = new Map();
    await Promise.all([...calIds].map(async (cid) => {
      try {
        const url = '/annotations?ann_type=comment&target=' + encodeURIComponent(cid) + '&limit=500';
        const raw = await apiFetch(url);
        (raw || []).forEach(c => {
          try { c.target_ref = typeof c.target_ref === 'string' ? JSON.parse(c.target_ref) : c.target_ref; } catch { c.target_ref = null; }
          try { c.data = typeof c.data === 'string' ? JSON.parse(c.data) : (c.data || {}); } catch { c.data = {}; }
          if (c.data?.deleted) return;
          if (c.orphan || c.resolved) return;
          let eid = '';
          if (c.target_kind === 'calendar_event') {
            eid = c.target_ref?.eventId || '';
          } else if (c.target_kind === 'text_range' && c.target_ref?.container?.kind === 'calendar_event') {
            eid = c.target_ref.container.id || '';
          }
          if (!eid) return;
          counts.set(eid, (counts.get(eid) || 0) + 1);
        });
      } catch (_) {}
    }));
    evEls.forEach(evEl => {
      const eid = evEl.dataset.eventId;
      const cid = evEl.dataset.calendarId || '_calendar';
      const n = counts.get(eid) || 0;
      evEl.classList.toggle('cmt-line-highlight', n > 0);
      _bindCommentHighlight(evEl, _commentsForTarget(items, 'calendar_event', ref => (ref.eventId || ref.id) === eid), cid);
      const open = () => _openPanelForTarget(cid, 'calendar_event', { file: cid, eventId: eid });
      if (evEl.classList.contains('gb-cal-clock-event-slice')) {
        _ensureClockCalendarBadge(evEl, n, open);
      } else {
        _ensureCalendarBadge(evEl, n, open);
      }
    });
  }

  function refreshVisibleCalendarCommentBadges() {
    document.querySelectorAll('.gb-cal-content').forEach(container => {
      try { refreshCalendar(container); } catch (_) {}
    });
  }

  async function refreshSheet(filePath, containerEl, options) {
    if (!containerEl || !filePath) return;
    if (!_isCommentLayerEnabled(options)) {
      _clearCommentLayer(containerEl);
      return;
    }
    const items = await fetchComments(filePath);
    if (!_isRefreshTargetCurrent(filePath, containerEl, 'sheet')) return;
    const countMap = buildCountMap(items);
    const counts = countMap.sheet_cell;
    // renderPivot 準拠: tr[data-entity-name] > td[data-prop-name]
    // entryId=entityName, colId=propName
    containerEl.querySelectorAll('tr[data-entity-name]').forEach(tr => {
      const entryId = tr.dataset.entityName;
      // トピック全体へのコメントは名前の列（td.col-entity）に出す
      const entityTd = tr.querySelector(':scope > td.col-entity');
      if (entityTd) {
        const n = countMap.sheet_entry.get(entryId) || 0;
        entityTd.classList.toggle('cmt-line-highlight', n > 0);
        _bindCommentHighlight(entityTd, _commentsForTarget(items, 'sheet_entry', ref => ref.entryId === entryId), filePath);
        _ensureBadge(entityTd, n,
          () => _openPanelForTarget(filePath, 'sheet_entry', { file: filePath, entryId }));
      }
      tr.querySelectorAll('td[data-prop-name]').forEach(td => {
        const colId = td.dataset.propName;
        const key = entryId + '\x00' + colId;
        const n = counts.get(key) || 0;
        td.classList.toggle('cmt-line-highlight', n > 0);
        _bindCommentHighlight(td, _commentsForTarget(items, 'sheet_cell', ref => ref.entryId === entryId && ref.colId === colId), filePath);
        _ensureBadge(td, counts.get(key) || 0,
          () => _openPanelForTarget(filePath, 'sheet_cell', { file: filePath, entryId, colId }));
      });
    });
  }

  // バッジクリック時: アノテートタブを開いて該当コメントを絞り込む
  // 電話幅では右側のパネルは右ドロワーの中に出る。バッジを押した時はドロワーごと開く
  // （パネルの切替だけでは一覧が画面に出ず、コメントの場所へ移動できなかった）。
  function _showAnnotationPanel() {
    try { window.MeldexMobileNotionUi?.openRightDrawer?.('annotation'); } catch {}
    if (document.getElementById('mn-right-drawer')?.classList.contains('open')) return;
    if (typeof openRightPanelTab === 'function') openRightPanelTab('annotation');
    else if (typeof toggleRightPanelTab === 'function') toggleRightPanelTab('annotation');
    else if (typeof switchRightTab === 'function') switchRightTab('annotation');
  }

  function _openPanelForTarget(filePath, targetKind, targetRef, annotationIds) {
    _showAnnotationPanel();
    const typeSel = document.getElementById('rp-ann-type'); if (typeSel) typeSel.value = 'comment';
    const scopeSel = document.getElementById('rp-ann-scope'); if (scopeSel) scopeSel.value = 'current';
    const statusSel = document.getElementById('rp-ann-status'); if (statusSel) statusSel.value = 'all';
    const searchEl = document.getElementById('rp-ann-search');
    if (searchEl) {
      searchEl.value = '';
      searchEl.dataset.targetFilter = JSON.stringify({ targetPath: filePath, targetKind, targetRef, annotationIds });
    }
    if (typeof loadRpAnnotationList === 'function') loadRpAnnotationList();
  }

  function openPanelForFileComments(filePath) {
    _showAnnotationPanel();
    const typeSel = document.getElementById('rp-ann-type'); if (typeSel) typeSel.value = 'comment';
    const scopeSel = document.getElementById('rp-ann-scope'); if (scopeSel) scopeSel.value = 'current';
    const statusSel = document.getElementById('rp-ann-status'); if (statusSel) statusSel.value = 'open';
    const searchEl = document.getElementById('rp-ann-search');
    if (searchEl) {
      searchEl.value = '';
      searchEl.dataset.targetFilter = JSON.stringify({ targetPath: filePath || '' });
    }
    if (typeof loadRpAnnotationList === 'function') loadRpAnnotationList();
  }


  // === Phase 2e-iii + 2f: コメント追加 ===

  // 現在のフォーカス/選択からコメント対象を推定
  // scanOverride: 右クリックメニュー等から明示的に起点 DOM 要素を渡す場合に使用。
  //   省略時は window.getSelection() のアンカー or document.activeElement から推定する。
  // return: { targetKind, filePath, targetRef, snapshot }
  //   targetKind: 'note_line' | 'scriptnote_line' | 'text_range' | 'none'
  function _stableTextAnchor(container, selection, snippet) {
    if (!container || !selection?.rangeCount || selection.isCollapsed) return {};
    const range = selection.getRangeAt(0);
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return {};
    try {
      const before = document.createRange();
      before.selectNodeContents(container);
      before.setEnd(range.startContainer, range.startOffset);
      const selected = range.toString().replace(/\r\n?/g, '\n');
      const fullText = (container.textContent || '').replace(/\r\n?/g, '\n');
      const startOffset = before.toString().replace(/\r\n?/g, '\n').length;
      const endOffset = startOffset + selected.length;
      let occurrence = 0;
      let cursor = 0;
      const needle = String(snippet || selected);
      while (needle && cursor < startOffset) {
        const found = fullText.indexOf(needle, cursor);
        if (found < 0 || found >= startOffset) break;
        occurrence += 1;
        cursor = found + Math.max(1, needle.length);
      }
      return {
        anchorSchema: 'meldex-text-anchor-v1',
        stableContainerId: container.dataset?.lineId || container.dataset?.rowId || container.dataset?.cardId || container.dataset?.eventId || '',
        normalization: 'newline-v1',
        startOffset,
        endOffset,
        occurrence,
        prefix: fullText.slice(Math.max(0, startOffset - 48), startOffset),
        suffix: fullText.slice(endOffset, endOffset + 48),
      };
    } catch (_) {
      return {};
    }
  }

  function _textRangeRef(filePath, containerRef, containerEl, selection, snippet) {
    return {
      file: filePath,
      container: containerRef,
      anchorKind: 'offset',
      snippet: snippet.slice(0, 200),
      ..._stableTextAnchor(containerEl, selection, snippet),
    };
  }

  function _validCommentFilePath(value) {
    const path = String(value || '').trim();
    if (!path || /^(?:unknown|current|none|null|undefined)$/i.test(path)) return '';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path)) return '';
    return path;
  }

  function detectCommentContext(scanOverride) {
    const sel = window.getSelection && window.getSelection();
    const selText = (sel && !sel.isCollapsed) ? sel.toString().trim() : '';
    const anchor = sel && sel.anchorNode;
    const startEl = anchor && (anchor.nodeType === 3 ? anchor.parentElement : anchor);
    const active = document.activeElement;
    const scan = scanOverride || startEl || active;

    // 1) ノート系: #page-content 配下
    const pc = document.getElementById('page-content');
    if (pc && scan && pc.contains(scan)) {
      const filePath = pc.dataset.path || (typeof state !== 'undefined' ? state.currentPagePath : '') || '';
      const block = _findNoteLineBlock(scan, pc);
      if (selText) {
        const containerInfo = _noteLineContainerInfo(block);
        return {
          targetKind: 'text_range', filePath,
          targetRef: _textRangeRef(filePath, containerInfo, block || pc, sel, selText),
          snapshot: selText.slice(0, 200),
        };
      }
      if (block) {
        // 既存ID優先、無ければ遅延付与
        let lineId = '';
        const span = [...block.children].find(c => c.classList?.contains('_nl-id'));
        if (span && block.firstElementChild === span) lineId = span.dataset.lineId || '';
        if (!lineId && typeof getOrAssignNoteLineId === 'function') {
          lineId = getOrAssignNoteLineId(block);
        }
        if (lineId) {
          return {
            targetKind: 'note_line', filePath,
            targetRef: { file: filePath, lineId },
            snapshot: (block.textContent || '').trim().slice(0, 120),
          };
        }
      }
    }

    // 2a) ボードライン
    const bdLine = scan && scan.closest ? scan.closest('.bd-conn-hit[data-conn-id], .bd-conn-path[data-conn-id]') : null;
    if (bdLine) {
      const lineId = bdLine.dataset.connId || '';
      const filePath = (typeof bd !== 'undefined' && bd?.path) || (typeof state !== 'undefined' ? state.currentBoardPath : '') || '';
      if (lineId) {
        return {
          targetKind: 'board_line', filePath,
          targetRef: { file: filePath, lineId },
          snapshot: (bdLine.getAttribute?.('aria-label') || 'ボードライン').slice(0, 120),
        };
      }
    }

    // 2b) ボードカード: .bd-node 配下
    const bdCard = scan && scan.closest ? scan.closest('.bd-node') : null;
    if (bdCard && bdCard.id && bdCard.id.startsWith('bdn-')) {
      const cardId = bdCard.dataset.cardId || bdCard.id.slice(4);
      const filePath = (typeof bd !== 'undefined' && bd?.path) || (typeof state !== 'undefined' ? state.currentBoardPath : '') || '';
      if (selText) {
        return {
          targetKind: 'text_range', filePath,
          targetRef: _textRangeRef(filePath, { kind: 'board_card', id: cardId }, bdCard, sel, selText),
          snapshot: selText.slice(0, 200),
        };
      }
      return {
        targetKind: 'board_card', filePath,
        targetRef: { file: filePath, cardId },
        snapshot: (bdCard.textContent || '').trim().slice(0, 120),
      };
    }

    // 2c) シートセル: td[data-prop-name] > tr[data-entity-name]
    const cellTd = scan && scan.closest ? scan.closest('td[data-prop-name]') : null;
    const entryTr = cellTd && cellTd.closest('tr[data-entity-name]');
    if (cellTd && entryTr) {
      const entryId = entryTr.dataset.entityName;
      const colId = cellTd.dataset.propName;
      const filePath = (typeof state !== 'undefined' ? state.currentDbPath : '') || '';
      if (selText) {
        return {
          targetKind: 'text_range', filePath,
          targetRef: _textRangeRef(filePath, { kind: 'sheet_cell', entryId, colId }, cellTd, sel, selText),
          snapshot: selText.slice(0, 200),
        };
      }
      return {
        targetKind: 'sheet_cell', filePath,
        targetRef: { file: filePath, entryId, colId },
        snapshot: (cellTd.textContent || '').trim().slice(0, 120),
      };
    }

    // 2d) カレンダーイベント: .gb-cal-day-event / アナログ時計スライス
    const calEv = scan && scan.closest ? scan.closest('.gb-cal-day-event[data-event-id], .gb-cal-clock-event-slice[data-event-id]') : null;
    if (calEv) {
      const eventId = calEv.dataset.eventId;
      const calendarId = calEv.dataset.calendarId || '_calendar';
      const label = (calEv.textContent || '').trim().slice(0, 120);
      if (selText) {
        return {
          targetKind: 'text_range', filePath: calendarId,
          targetRef: _textRangeRef(calendarId, { kind: 'calendar_event', id: eventId }, calEv, sel, selText),
          snapshot: selText.slice(0, 200),
        };
      }
      return {
        targetKind: 'calendar_event', filePath: calendarId,
        targetRef: { file: calendarId, eventId },
        snapshot: label,
      };
    }

    // 3) シナリオ系: .sn2-row 配下
    const snRow = scan && scan.closest ? scan.closest('.sn2-row[data-row-id]') : null;
    if (snRow) {
      const host = snRow.closest('[data-sn2-path]') || snRow.closest('.sn2-host');
      const filePath = (host && host.dataset.sn2Path) || _findScriptnotePath(snRow);
      const rowId = snRow.dataset.rowId;
      if (selText) {
        return {
          targetKind: 'text_range', filePath,
          targetRef: _textRangeRef(filePath, { kind: 'scriptnote_line', id: rowId }, snRow.querySelector('.sn2-text') || snRow, sel, selText),
          snapshot: selText.slice(0, 200),
        };
      }
      return {
        targetKind: 'scriptnote_line', filePath,
        targetRef: { file: filePath, lineId: rowId },
        snapshot: (snRow.querySelector('.sn2-text')?.textContent || '').trim().slice(0, 120),
      };
    }

    // 3b) フォームの項目: フォームアプリ内の [data-form-field]
    const formField = scan && scan.closest ? scan.closest('.gb-form-app [data-form-field]') : null;
    const formApp = formField?.closest?.('.gb-form-app')?._gbFormApp || null;
    if (formField && formApp?.path) {
      const field = formField.dataset.formField;
      return {
        targetKind: 'form_field', filePath: formApp.path,
        targetRef: { file: formApp.path, field },
        snapshot: field.slice(0, 120),
      };
    }

    // 3c) マップの地点・図形: 選択中の項目（無ければマップ全体）
    const mapApp = scan && scan.closest ? scan.closest('.gb-map-app')?._gbMapApp : null;
    if (mapApp && typeof mapApp.annotationContext === 'function') {
      const mapContext = mapApp.annotationContext();
      if (mapContext) return mapContext;
    }

    // 3) フォールバック: 未紐付
    const curPath = _validCommentFilePath((typeof getAnnotationTarget === 'function') ? getAnnotationTarget() : '');
    return { targetKind: 'none', filePath: curPath || '', targetRef: null, snapshot: '' };
  }

  function _findNoteLineBlock(el, stopAt) {
    const row = window.MeldexNoteLogicalRows?.resolveRowAt?.(stopAt, el);
    if (row) return row;
    let cur = el;
    while (cur && cur !== stopAt) {
      if (cur.nodeType === 1 && cur.parentElement === stopAt) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function _noteLineContainerInfo(block) {
    if (!block) return null;
    // 既存の行ID span を探す
    let span = [...block.children].find(c => c.classList?.contains('_nl-id'));
    let lineId = span?.dataset?.lineId || '';
    // 未採番なら遅延付与を試みる
    if (!lineId && typeof getOrAssignNoteLineId === 'function') {
      lineId = getOrAssignNoteLineId(block) || '';
    }
    return lineId ? { kind: 'note_line', id: lineId } : null;
  }

  function _findScriptnotePath(snRow) {
    // _sn2Editors 逆引き
    try {
      if (typeof _sn2Editors !== 'undefined') {
        for (const [p, ed] of Object.entries(_sn2Editors)) {
          if (ed?.host && ed.host.contains(snRow)) return p;
        }
      }
    } catch {}
    return '';
  }

  // Audit-P1 H-5: インライン textarea によるコメント入力。
  // anchorEl の近傍に textarea を表示し、Enter=保存 / ESC=キャンセル / blur=保存 / Shift+Enter=改行。
  function _promptInlineComment(anchorEl, initialText, kindLabel, onSubmit) {
    return new Promise((resolve) => {
      document.querySelectorAll('._inline-comment-input').forEach(el => el.remove());
      const box = document.createElement('div');
      const labelId = 'inline-comment-input-label-' + Date.now().toString(36);
      box.className = '_inline-comment-input gb-inline-comment-popup';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'false');
      box.setAttribute('aria-labelledby', labelId);
      // mousedown で親側の選択破壊を防ぐ
      box.addEventListener('mousedown', (ev) => { if (ev.target.tagName !== 'TEXTAREA') ev.preventDefault(); });
      const label = document.createElement('div');
      label.id = labelId;
      label.className = 'gb-inline-comment-popup-label';
      label.textContent = 'コメントを追加 (対象: ' + (kindLabel || '') + ')';
      box.appendChild(label);
      const ta = document.createElement('textarea');
      ta.className = 'gb-inline-comment-popup-textarea';
      ta.dataset.e2eId = 'gb-inline-comment-input';
      ta.value = initialText || '';
      ta.placeholder = 'Enter=保存, Shift+Enter=改行, ESC=キャンセル';
      ta.setAttribute('aria-label', 'コメント本文');
      box.appendChild(ta);
      document.body.appendChild(box);
      try {
        if (typeof positionPopup === 'function' && anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
          positionPopup(box, anchorEl.getBoundingClientRect());
        } else if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
          const z = typeof _getZoom === 'function' ? _getZoom() : 1;
          const r = anchorEl.getBoundingClientRect();
          box.style.left = ((r.right + 8) / z) + 'px';
          box.style.top = (r.top / z) + 'px';
          if (typeof clampPopupToViewport === 'function') clampPopupToViewport(box);
        }
      } catch (_) {}
      let resolved = false;
      const finalize = (val) => {
        if (resolved) return;
        resolved = true;
        try { box.remove(); } catch (_) {}
        resolve(val);
      };
      let saving = false;
      const submit = async () => {
        if (resolved || saving) return;
        const text = ta.value;
        if (!onSubmit || !text.trim()) { finalize(text); return; }
        saving = true; ta.readOnly = true; box.setAttribute('aria-busy', 'true');
        label.textContent = 'コメントを保存しています…';
        try {
          if (await onSubmit(text) !== false) finalize(text);
          else if (!box.isConnected) finalize(null);
          else label.textContent = '保存できません。本文は残っています。Enterで再試行、ESCで閉じる';
        } finally {
          saving = false; ta.readOnly = false; box.removeAttribute('aria-busy');
          if (!resolved && box.isConnected) ta.focus({ preventScroll: true });
        }
      };
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          submit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          if (!saving) finalize(null);
        }
      });
      // blur は Escape 押下での finalize と競合するため次フレームに遅延
      ta.addEventListener('blur', () => { setTimeout(submit, 0); });
      setTimeout(() => { try { ta.focus(); } catch (_) {} }, 0);
    });
  }

  function _commentPromptAnchorFromContext(ctx) {
    const cssEscape = MeldexEscape.cssIdent;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const kind = ctx?.targetKind || '';
    const container = ctx?.targetRef?.container || null;
    if ((kind === 'note_line' || kind === 'scriptnote_line') && ctx?.targetRef?.lineId) {
      const target = document.querySelector(`span._nl-id[data-line-id="${cssEscape(ctx.targetRef.lineId)}"]`)?.parentElement
        || document.querySelector(`.sn2-row[data-row-id="${cssEscape(ctx.targetRef.lineId)}"]`);
      if (target) return target;
    }
    if (kind === 'board_card' && ctx?.targetRef?.cardId) {
