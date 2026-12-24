/* Live board bridge for the additive TopicViewDocument frontmatter contract. */
(function initMeldexBoardTopicIntegration(global) {
  'use strict';

  const FIELD = 'topicViewDocument';
  const REFS_FIELD = 'topicRefs';
  const openBoards = new Set();
  let topicRecordListenerInstalled = false;

  function clone(value) {
    if (value === undefined) return undefined;
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
  }

  function hashText(value) {
    let hash = 2166136261;
    const text = String(value || '').replace(/\\/g, '/').toLowerCase();
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function normalizePath(value) {
    return String(value || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  }

  function parseScalar(raw) {
    // 保存側のYAML整形はJSONを単一引用符と継続行へ変換することがある。
    // 単一引用符内のJSONエスケープ（\\nなど）はYAMLでは展開しない。
    let value = String(raw || '').trim().replace(/\n[ \t]+/g, ' ');
    try {
      if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replace(/''/g, "'");
      for (let depth = 0; depth < 2 && typeof value === 'string'; depth += 1) value = JSON.parse(value);
      return value && typeof value === 'object' ? value : null;
    } catch (_) {
      try {
        const fallback = global.bdYamlScalar?.(String(raw || '').trim());
        return fallback && typeof fallback === 'object' ? fallback : null;
      } catch (_) { return null; }
    }
  }

  function parseFrontmatter(frontmatter) {
    const text = String(frontmatter || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const documentMatch = text.match(/^topicViewDocument:[ \t]*(.+(?:\n[ \t]+[^\n]*)*)/m);
    const topicViewDocument = documentMatch ? parseScalar(documentMatch[1]) : null;
    const topicRefsByNodeKey = {};
    const lines = typeof global.bdYamlTopLevelBlock === 'function'
      ? global.bdYamlTopLevelBlock(text, REFS_FIELD)
      : [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const match = line.match(/^\s+(n\d+):\s*(.*)$/);
      if (!match) continue;
      let raw = match[2];
      while (index + 1 < lines.length && /^\s{4,}\S/.test(lines[index + 1])) raw += '\n' + lines[++index];
      const parsed = parseScalar(raw);
      if (parsed?.sourceId && parsed?.topicId) topicRefsByNodeKey[match[1]] = parsed;
    }
    return { topicViewDocument, topicRefsByNodeKey };
  }

  function legacyTopicRef(node, path) {
    return {
      sourceId: 'local-vault',
      topicId: `legacy-board:${hashText(path)}:${encodeURIComponent(String(node?.id || 'topic'))}`,
    };
  }

  function ensureTopicRefs(board, parsed, path) {
    const byKey = parsed?.topicRuntime?.topicRefsByNodeKey || {};
    (board.nodes || []).forEach((node, index) => {
      const saved = byKey[`n${index}`];
      if (saved?.sourceId && saved?.topicId) node.topicRef = clone(saved);
      else if (!node.topicRef?.sourceId || !node.topicRef?.topicId) node.topicRef = legacyTopicRef(node, path);
    });
  }

  function legacyGroupsToView(board) {
    const byId = new Map((board.nodes || []).map((node) => [node.id, node.topicRef]));
    return (board.groups || []).map((group, index) => {
      const saved = clone(group);
      // 文書側はgroupIdが正本。実行時のDOM用idを追加し直さない。
      delete saved.id;
      return {
        ...saved,
        groupId: String(group.groupId || group.id || `group-${index + 1}`),
        name: String(group.name || 'グループ'),
        topicRefs: (group.topicRefs || group.nodeIds || []).map((value) => (
          value?.sourceId ? value : byId.get(value)
        )).filter(Boolean).map(clone),
        styleRef: group.styleRef || null,
        styleOverrides: clone(group.styleOverrides || group.style || {}),
        locked: !!group.locked,
        collapsed: !!group.collapsed,
        x: Number(group.x) || 0,
        y: Number(group.y) || 0,
        w: Number(group.w) || undefined,
        h: Number(group.h) || undefined,
      };
    });
  }

  function lineWithoutEditState(line) {
    const result = clone(line);
    for (const key of ['_editingInline', '_labelWasEmpty', '_labelPlaceholderUndoCaptured', '_labelEditOriginalLabel']) delete result[key];
    return result;
  }

  function legacyLinesToView(board) {
    const refs = Object.fromEntries((board.nodes || []).map((node) => [node.id, node.topicRef]));
    return (board.connections || []).map((line) => {
      const saved = lineWithoutEditState(line);
      if (!global.MeldexBoardOutlineEndpoints) return saved;
      return global.MeldexBoardOutlineEndpoints.normalizeLine(saved, refs);
    });
  }

  function resolveTopicRef(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const source = value.topicRef && typeof value.topicRef === 'object' && !Array.isArray(value.topicRef)
      ? value.topicRef : value;
    if (typeof source.sourceId !== 'string' || !source.sourceId.trim()) return null;
    if (typeof source.topicId !== 'string' || !source.topicId.trim()) return null;
    return clone(source);
  }

  function keepTopicRefs(values) {
    const seen = new Set();
    return (Array.isArray(values) ? values : []).map(resolveTopicRef).filter((ref) => {
      if (!ref) return false;
      const key = JSON.stringify([ref.sourceId, ref.topicId]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function keepEdges(values) {
    return (Array.isArray(values) ? values : []).map((edge) => {
      if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return null;
      const parentTopicRef = resolveTopicRef(edge.parentTopicRef);
      const childTopicRef = resolveTopicRef(edge.childTopicRef);
      if (!parentTopicRef || !childTopicRef) return null;
      return Object.assign(clone(edge), { parentTopicRef, childTopicRef });
    }).filter(Boolean);
  }

  function keepRelationSets(values) {
    return (Array.isArray(values) ? values : [])
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item)
        && typeof item.relationSetId === 'string' && !!item.relationSetId.trim())
      .map((item) => Object.assign(clone(item), { edges: keepEdges(item.edges) }));
  }

  function keepPlacements(values) {
    const normalize = global.MeldexTopicContract?.normalizeTopicPlacement;
    return (Array.isArray(values) ? values : []).map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const topicRef = resolveTopicRef(item.topicRef);
      if (!topicRef) return null;
      const placement = Object.assign(clone(item), { topicRef });
      if (!normalize) return placement;
      try { normalize(placement); return placement; } catch (_) { return null; }
    }).filter(Boolean);
  }

  function normalizeTopicDocument(document, board, path) {
    const refs = (board?.nodes || [])
      .map((node) => clone(node.topicRef))
      .filter((ref) => ref?.sourceId && ref?.topicId);
    const source = clone(document || {});
    const membership = clone(source.membership || {});
    const membershipRefs = Array.isArray(membership.manualTopicRefs)
      ? membership.manualTopicRefs
      : (Array.isArray(membership.topicRefs) ? membership.topicRefs : refs);
    // 旧ボードや保存途中の文書には、削除済みカードに対応するnull/空TopicRefが
    // membershipへ残ることがある。厳格な共通契約へ渡す前に、安定IDが揃う参照だけへ
    // 収斂させる（タイトル等から別Topicを捏造しない）。
    membership.manualTopicRefs = keepTopicRefs(membershipRefs);
    membership.mode = ['manual', 'query', 'hybrid'].includes(membership.mode)
      ? membership.mode : 'manual';
    if (membership.mode === 'manual' && !Object.prototype.hasOwnProperty.call(membership, 'queryDefinition')) {
      membership.queryDefinition = null;
    }
    const prepared = {
      ...source,
      schemaVersion: source.schemaVersion || 1,
      documentId: source.documentId || `legacy-board-document:${hashText(path)}`,
      defaultSurface: 'board',
      membership,
      sheetViews: Array.isArray(source.sheetViews) ? source.sheetViews : [],
      boardViews: Array.isArray(source.boardViews) ? source.boardViews : [],
      relationSets: keepRelationSets(source.relationSets),
      placements: keepPlacements(source.placements),
      topicLayouts: Array.isArray(source.topicLayouts) ? source.topicLayouts : [],
      lastCompleteSnapshot: Object.prototype.hasOwnProperty.call(source, 'lastCompleteSnapshot')
        ? source.lastCompleteSnapshot : null,
    };
    const boardNormalized = global.MeldexBoardTopicViews.normalizeDocument(prepared);
    const normalized = global.MeldexTopicViewDocument?.normalizeDocument
      ? global.MeldexTopicViewDocument.normalizeDocument(boardNormalized)
      : boardNormalized;
    // 新規カードを作成した直後の初回保存では、ライン端点が安定TopicRefへ移行する前の
    // node id文字列で保存された版がある。ノード側のTopicRefを確定した後なら安全に対応付け
    // できるため、読込時に全ビューのライン端点を同じ正規化経路へ通して再描画可能にする。
    if (global.MeldexBoardOutlineEndpoints) {
      const refsByLegacyId = Object.fromEntries((board?.nodes || [])
        .filter(node => node?.id && node?.topicRef?.sourceId && node?.topicRef?.topicId)
        .map(node => [node.id, node.topicRef]));
      (normalized.boardViews || []).forEach((view) => {
        view.lines = (view.lines || []).map(line => (
          global.MeldexBoardOutlineEndpoints.normalizeLine(line, refsByLegacyId)
        ));
      });
    }
    return normalized;
  }

  function runtimeForCapture(board) {
    return {
      nodes: board.nodes || [],
      groups: legacyGroupsToView(board),
      lines: legacyLinesToView(board),
      hiddenTopicRefs: clone(board.hiddenTopicRefs || []),
      collapsedTopicRefs: (board.nodes || []).filter((node) => node.collapsed).map((node) => clone(node.topicRef)),
      styleOverrides: clone(board.topicStyleOverrides || {}),
      camera: { pan: { x: Number(board.panX) || 0, y: Number(board.panY) || 0 },
        zoom: Number(board.zoom) || 1, rotation: Number(board.rotation) || 0 },
    };
  }

  function createDocument(board, path) {
    const normalized = normalizeTopicDocument({
      schemaVersion: 1,
      documentId: `legacy-board-document:${hashText(path)}`,
      defaultSurface: 'board',
      membership: {
        mode: 'manual',
        manualTopicRefs: keepTopicRefs((board.nodes || []).map((node) => node.topicRef)),
        queryDefinition: null,
      },
      sources: [{ sourceId: 'local-vault' }],
      sheetViews: [],
      relationSets: [],
      boardViews: [{
        boardViewId: `board-view:${hashText(path)}`, name: '既定ビュー', relationSetId: null,
        positionsByTopicRef: {}, groups: [], lines: [], hiddenTopicRefs: [], collapsedTopicRefs: [],
        styleOverrides: {}, camera: { pan: { x: 0, y: 0 }, zoom: 1, rotation: 0 },
      }],
      topicLayouts: [],
      lastCompleteSnapshot: null,
    }, board, path);
    normalized.boardViews[0] = global.MeldexBoardTopicViews.captureViewState(
      normalized.boardViews[0], runtimeForCapture(board),
    );
    return normalized;
  }

  function activeView(board) {
    const document = board.topicViewDocument;
    return document?.boardViews?.find((view) => view.boardViewId === board.activeBoardViewId)
      || document?.boardViews?.[0] || null;
  }

  const pendingSheetEditors = new WeakMap();

  function commitPendingEdits(board) {
    // 保存・ビュー操作はblurの発生順序に依存させない。
    if (board?.editing) global.bdFinishEdit?.();
    (pendingSheetEditors.get(board) || []).forEach(commit => commit());
  }

  function captureRuntime(board, options = {}) {
    if (options.commitEdits !== false) commitPendingEdits(board);
    // hydrate後に追加されたカードにも、ビューとラインを保存する前に安定TopicRefを付与する。
    // これが無いと初回保存だけ端点targetRefが一時的なnode idのまま残り、再読込時に
    // viewLinesToLegacyが接続元・接続先を解決できない。
    ensureTopicRefs(board, null, board.path);
    if (!global.MeldexBoardTopicViews) return null;
    if (!board.topicViewDocument) board.topicViewDocument = createDocument(board, board.path);
    const document = normalizeTopicDocument(board.topicViewDocument, board, board.path);
    if (!document.boardViews.length) {
      document.membership = document.membership || { mode: 'manual' };
      document.membership.manualTopicRefs = keepTopicRefs((board.nodes || []).map((node) => node.topicRef));
      board.topicViewDocument = document;
      board.activeBoardViewId = null;
      return null;
    }
    const targetIndex = document.boardViews.findIndex((view) => view.boardViewId === board.activeBoardViewId);
    // 削除したビューの実行時配置を、残った別ビューへ書き込まない。
    if (targetIndex < 0) {
      board.topicViewDocument = document;
      return null;
    }
    document.boardViews[targetIndex] = global.MeldexBoardTopicViews.captureViewState(
      document.boardViews[targetIndex], runtimeForCapture(board),
    );
    document.membership = document.membership || { mode: 'manual' };
    document.membership.manualTopicRefs = keepTopicRefs((board.nodes || []).map((node) => node.topicRef));
    board.topicViewDocument = document;
    board.activeBoardViewId = document.boardViews[targetIndex].boardViewId;
    return document.boardViews[targetIndex];
  }

  function topicKey(value) {
    const ref = value?.topicRef || value;
    return JSON.stringify([String(ref?.sourceId || ''), String(ref?.topicId || '')]);
  }

  function canonicalRef(sourceId, topicId) {
    return { sourceId: String(sourceId || ''), topicId: String(topicId || '') };
  }

  function replaceTopicRef(value, replacements) {
    const replacement = replacements.get(topicKey(value));
    return replacement ? clone(replacement) : clone(value);
  }

  function replaceDocumentTopicRefs(document, replacements) {
    const next = clone(document || {});
    const membership = next.membership;
    if (Array.isArray(membership?.manualTopicRefs)) {
      membership.manualTopicRefs = membership.manualTopicRefs.map((ref) => replaceTopicRef(ref, replacements));
    }
    (next.boardViews || []).forEach((view) => {
      const positions = {};
      Object.entries(view.positionsByTopicRef || {}).forEach(([savedKey, position]) => {
        let savedRef = position?.topicRef;
        if (!savedRef) {
          try {
            const pair = JSON.parse(savedKey);
            if (Array.isArray(pair) && pair.length === 2) savedRef = canonicalRef(pair[0], pair[1]);
          } catch (_) {}
        }
        const topicRef = replaceTopicRef(savedRef, replacements);
        const key = topicKey(topicRef);
        if (!key || key === '["",""]') return;
        positions[key] = { ...clone(position), topicRef };
      });
      view.positionsByTopicRef = positions;
      Object.values(view.positionsByNodeId || {}).forEach(position => {
        if (position?.topicRef) position.topicRef = replaceTopicRef(position.topicRef, replacements);
      });
      (view.groups || []).forEach((group) => {
        group.topicRefs = (group.topicRefs || []).map((ref) => replaceTopicRef(ref, replacements));
      });
      (view.lines || []).forEach((line) => {
        ['fromTopicRef', 'toTopicRef'].forEach((field) => {
          if (line[field]) line[field] = replaceTopicRef(line[field], replacements);
        });
        ['fromEndpoint', 'toEndpoint'].forEach((field) => {
          if (line[field]?.targetKind === 'topic') {
            line[field].targetRef = replaceTopicRef(line[field].targetRef, replacements);
          }
        });
      });
      view.hiddenTopicRefs = (view.hiddenTopicRefs || []).map((ref) => replaceTopicRef(ref, replacements));
      view.collapsedTopicRefs = (view.collapsedTopicRefs || []).map((ref) => replaceTopicRef(ref, replacements));
    });
    (next.sheetViews || []).forEach(view => {
      if (Array.isArray(view.collapsedTopicRefs)) view.collapsedTopicRefs = view.collapsedTopicRefs.map(ref => replaceTopicRef(ref, replacements));
    });
    (next.relationSets || []).forEach((relationSet) => {
      (relationSet.edges || []).forEach((edge) => {
        if (edge.parentTopicRef) edge.parentTopicRef = replaceTopicRef(edge.parentTopicRef, replacements);
        if (edge.childTopicRef) edge.childTopicRef = replaceTopicRef(edge.childTopicRef, replacements);
      });
    });
    (next.topicLayouts || []).forEach((layout) => {
      if (layout.topicRef) layout.topicRef = replaceTopicRef(layout.topicRef, replacements);
    });
    return next;
  }

  function recordText(record) {
    const title = String(record?.title ?? '');
    return typeof record?.note === 'string' && record.note ? `${title}\n${record.note}` : title;
  }

  function setBoardRecordText(node, record) {
    const nextText = recordText(record);
    if (node.text === nextText) return false;
    node.text = nextText;
    // 別画面で本文を変更した後、同じ文面へ戻っても古い範囲を復活させない。
    delete node.textFormat;
    return true;
  }

  function updateBoardRecordDisplays(board, detail) {
    const byRef = new Map((detail?.topicRecords || []).map((record) => [
      topicKey(record?.topicRef || canonicalRef(detail?.sourceId, record?.topicId)), record,
    ]));
    let changed = false;
    (board.nodes || []).forEach((node) => {
      const record = byRef.get(topicKey(node.topicRef));
      if (!record) return;
      if (global.bdHasPendingNodeTextWrite?.(node)) return;
      if (setBoardRecordText(node, record)) changed = true;
    });
    return changed;
  }

  function runtimeDisplaySignature(board) {
    const runtime = runtimeForCapture(board);
    runtime.nodes = runtime.nodes.map(node => ({ ...node, collapsed: !!node.collapsed,
      _topicCanonicalOnly: !!node._topicCanonicalOnly, _topicReadOnly: !!node._topicReadOnly }));
    // 共通の保存契約が補ったnullは、端点の自動位置の見た目を変えない。
    // 追加直後のラインにも同じ既定値を当てて比較し、初回保存で全体を描き直さない。
    runtime.lines = runtime.lines.map(line => {
      const result = { ...line };
      for (const side of ['from', 'to']) {
        result[side + 'Anchor'] = result[side + 'Anchor'] || null;
        const endpoint = result[side + 'Endpoint'];
        if (endpoint) result[side + 'Endpoint'] = { ...endpoint,
          outlinePosition: endpoint.outlinePosition || null, legacyAnchor: endpoint.legacyAnchor || null };
      }
      return result;
    });
    const ordered = value => {
      if (Array.isArray(value)) return value.map(ordered);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
    };
    // 保存先のJSONのキー順や、未設定からfalseへの正規化は表示変更ではない。
    return JSON.stringify(ordered(runtime));
  }

  function reconcileBoardPlacements(board, detail) {
    if (!detail?.viewDocument || normalizePath(board.path) !== normalizePath(detail.dbPath || detail.legacyPath)) {
      return false;
    }
    const beforeRuntime = runtimeDisplaySignature(board);
    const previousNodes = board.nodes;
    const liveTails = [];
    const beforeViewId = board.activeBoardViewId;
    const document = normalizeTopicDocument(detail.viewDocument, board, board.path);
    // 開いた直後のボードは、手元で作った仮のビューID（board-view:<hash>）を持つ。共通トピックへの移行で
    // 保存先の文書が別のビューIDを返すと、仮のIDで配置を絞り込んで0件になり、全トピックを消した後に
    // 文字と位置だけのトピックを作り直していた（親子・リンク・画像・書式・IDが失われる。M-014 link で発見）。
    // 保存先の文書に実在するビューIDだけを使う。
    const viewIds = new Set((document.boardViews || []).map(view => String(view?.boardViewId || '')));
    const activeId = [board.activeBoardViewId, document.activeBoardViewId, document.boardViews?.[0]?.boardViewId]
      .find(id => id && viewIds.has(String(id))) || null;
    const members = new Set((document.membership?.manualTopicRefs || []).map(topicKey));
    const manualMembership = detail.authoritativePlacements === true
      && !document.systemProvider && document.membership?.mode === 'manual'
      && detail.mode !== 'preview' && detail.readOnly !== true;
    const placements = (document.placements || []).filter(item => item?.surface === 'board'
      && (!activeId || String(item.viewId) === String(activeId))
      && (document.systemProvider || document.membership?.mode !== 'manual' || members.has(topicKey(item.topicRef))));
    // 手動の登録先を確定できない写しが空でも、手元のトピックを消さない。
    if (!placements.length && !manualMembership && (board.nodes || []).some(node => node?.topicRef)) return false;
    const allowed = new Set(placements.map(item => topicKey(item.topicRef)));
    const records = new Map((detail.topicRecords || []).map(record => [
      topicKey(record?.topicRef || canonicalRef(detail.sourceId, record?.topicId)), record,
    ]));
    const existing = new Map();
    (board.nodes || []).filter(node => node?.topicRef).forEach(node => {
      if (node.tail) liveTails.push([node, node.tail]);
      const key = topicKey(node.topicRef);
      if (!existing.has(key)) existing.set(key, []);
      existing.get(key).push(node);
    });
    // 配置の写しが遅れているだけなら保持する。一方、明示的な登録先の一覧から
    // 外されたトピックは、移動／「この場所から外す」の結果なので表示からも外す。
    const existingNodes = (board.nodes || []).filter(node => !manualMembership
      || !node.topicRef || members.has(topicKey(node.topicRef)));
    const nodes = [];
    placements.forEach((placement, index) => {
      const key = topicKey(placement.topicRef);
      const record = records.get(key);
      const position = placement.position || placement.boardPosition || {};
      const visuals = existing.get(key) || [];
      const created = !visuals.length;
      if (created) {
        const legacyId = record?.originDocumentId === document.documentId ? String(record?.legacyNodeId || '') : '';
        const id = legacyId && !(board.nodes || []).some(node => node.id === legacyId)
          ? legacyId : `topic-${hashText(key)}`;
        const x = Number.isFinite(+position.x) ? +position.x : 40 + (index % 5) * 180;
        const y = Number.isFinite(+position.y) ? +position.y : 40 + Math.floor(index / 5) * 100;
        const node = typeof global.bdNode === 'function'
          ? global.bdNode(recordText(record), x, y, position.w, position.h, { id, topicRef: clone(placement.topicRef) })
          : { id, text: recordText(record), x, y, w: position.w || 160, h: position.h || 0,
            topicRef: clone(placement.topicRef) };
        visuals.push(node);
      }
      visuals.forEach(node => {
        node.topicRef = clone(placement.topicRef);
        if (record && !global.bdHasPendingNodeTextWrite?.(node)) setBoardRecordText(node, record);
        // 位置は新しく作ったトピックにだけ入れる。手元のボード（ファイル）の配置が正で、保存先の写しは
        // 保存の直後には古いことがある（古い写しで、動かしたトピックが元の位置へ戻っていた）。
        if (created && Number.isFinite(+position.x)) node.x = +position.x;
        if (created && Number.isFinite(+position.y)) node.y = +position.y;
        node._topicCanonicalOnly = !record?.legacyNodeId || (record?.originDocumentId
          && record.originDocumentId !== document.documentId)
          || (record?.topicRef?.sourceId && record.topicRef.sourceId !== detail.sourceId);
        node._topicReadOnly = detail.readOnly === true;
        if (!nodes.some(item => item.id === node.id)) nodes.push(node);
      });
    });
    // 配置の写しにまだ無い登録済みトピックも保持する。配置の欠落だけで外すと、
    // 追加→取り消し→やり直しの後、次の保存でファイルからも消えていた。
    const createdNodes = nodes.filter(node => !existingNodes.includes(node));
    board.nodes = [...existingNodes, ...createdNodes];
    if (board._provisionalBoardViewId && board._provisionalBoardViewId === beforeViewId) {
      // 初回読込中に開いた選択画面は仮IDを保持する。正式IDへ結び直しても同じビューを指せるようにする。
      if (beforeViewId && activeId && beforeViewId !== activeId) {
        board._boardViewRefAliases ||= Object.create(null);
        board._boardViewRefAliases[beforeViewId] = activeId;
      }
      board._provisionalBoardViewId = null;
    }
    board.topicViewDocument = document;
    board.activeBoardViewId = activeId;
    // 写しのビューへ手元の配置・ライン・グループを写してから表示へ当てる（古い写しで手元の配置を戻さない）。
    if (activeId) captureRuntime(board, { commitEdits: false });
    applyView(board, activeView(board));
    // 保存後や別パネルの操作に続く同じ通知を、配置変更として扱わない。
    // 文書の照合自体は行うが、表示が同じならカードDOMを作り直す必要はない。
    const changed = beforeViewId !== board.activeBoardViewId
      || beforeRuntime !== runtimeDisplaySignature(board);
    // 保存後の同じ配置通知でも applyView は配列としっぽを複製する。
    // 同一ビューで表示内容もカードの実体と順序も変わらない時だけ、押下時の参照を保つ。
    // 切替・差し替え・位置やしっぽの変更はドラッグ側で従来どおり検出する。
    if (!changed && previousNodes?.length === board.nodes.length
        && previousNodes.every((node, index) => board.nodes[index] === node)) {
      board.nodes = previousNodes;
      for (const [node, tail] of liveTails) node.tail = tail;
    }
    return changed;
  }

  function canonicalizeBoard(board, detail) {
    if (board.editing || board.dirty || (board.connections || []).some(line => line._editingInline)) {
      return { replacementCount: 0, placementsChanged: false, displayChanged: false, deferred: true };
    }
    const sourceId = String(detail?.sourceId || '');
    // 登録元が同じ別文書の通知でも、旧形式のカード番号（n0等）はその文書だけで有効。
    const path = normalizePath(detail?.dbPath || detail?.legacyPath);
    const mapping = !path || path === normalizePath(board.path) ? detail?.legacyNodeTopicIds || {} : {};
    let formatRemoved = false;
    // 初回保存前にコピーしたカードも原本の仮参照を共有する。同じ文書内の移行に限り各表示の書式を保つ。
    const provisionalRefs = new Set();
    if (Object.keys(mapping).length) {
      const prefix = 'legacy-board:' + hashText(board.path) + ':';
      for (const node of board.nodes || []) {
        if (node.topicRef?.sourceId === 'local-vault'
            && node.topicRef.topicId === prefix + encodeURIComponent(String(node.id || 'topic'))) {
          provisionalRefs.add(topicKey(node.topicRef));
        }
      }
    }
    function bindRef(node, nextRef) {
      if (node.textFormat && topicKey(node.topicRef) !== topicKey(nextRef)
          && !provisionalRefs.has(topicKey(node.topicRef))) {
        delete node.textFormat;
        formatRemoved = true;
      }
      node.topicRef = nextRef;
    }
    const replacements = new Map();
    (board.nodes || []).forEach((node) => {
      const topicId = Object.prototype.hasOwnProperty.call(mapping, node.id) ? String(mapping[node.id] || '') : '';
      if (!sourceId || !topicId) return;
      const nextRef = canonicalRef(sourceId, topicId);
      if (topicKey(node.topicRef) === topicKey(nextRef)) return;
      replacements.set(topicKey(node.topicRef), nextRef);
      bindRef(node, nextRef);
    });
    if (replacements.size) {
      board.nodes.forEach(node => {
        if (node.topicRef) bindRef(node, replaceTopicRef(node.topicRef, replacements));
      });
      board.topicViewDocument = replaceDocumentTopicRefs(board.topicViewDocument, replacements);
      board.hiddenTopicRefs = (board.hiddenTopicRefs || []).map((ref) => replaceTopicRef(ref, replacements));
      const runtime = replaceDocumentTopicRefs({ boardViews: [{ groups: board.groups || [], lines: board.connections || [] }] }, replacements).boardViews[0];
      runtime.groups.forEach((group, index) => Object.assign(board.groups[index], group));
      runtime.lines.forEach((line, index) => Object.assign(board.connections[index], line));
      // Binding canonical identities does not switch views. Preserve edits
      // made since the saved view snapshot, including geometry and camera.
      captureRuntime(board, { commitEdits: false });
    }
    const previousViewId = board.activeBoardViewId;
    const placementsChanged = reconcileBoardPlacements(board, detail);
    const displayChanged = updateBoardRecordDisplays(board, detail) || formatRemoved;
    // 保存先の管理番号を結び直してもカードID・見た目は変わらない。
    // 初回保存のたびに全カードを再生成すると、入力と部分描画を止めてしまう。
    if (placementsChanged || displayChanged) {
      redraw();
      const active = board.topicViewDocument?.activeViewRef;
      const mountPoint = global._bdToolbarRoot?.()?.querySelector?.('.bd-mixed-sheet-mount');
      if (active?.surface === 'sheet' && mountPoint) renderMixedSheet(board, active.viewId, mountPoint,
        !!(board.readOnly || board.readonly || board.isReadOnly));
    }
    if (previousViewId !== board.activeBoardViewId
        && (!global.bdIsActiveBoardState || global.bdIsActiveBoardState(board))) {
      // 初回の正式IDへの切替後も、表示中の操作列を仮IDのまま残さない。
      mountToolbar(board);
    }
    return { replacementCount: replacements.size, placementsChanged, displayChanged };
  }

  function installTopicRecordListener() {
    if (topicRecordListenerInstalled || typeof global.addEventListener !== 'function') return;
    topicRecordListenerInstalled = true;
    // ボード上でボタンを押している間（トピックの移動・しっぽ・ラインのドラッグ）に届いた通知は、離した後に当てる。
    // 押下中にトピックを作り直すと、進行中の操作が打ち切られ、プレビュー中の値が写しへ入る。
    let heldPointers = 0;
    // 同じ保存先・同じ文書の通知は最新の1件へまとめて待たせる（旧カード番号の対応とトピックの内容は足し合わせる）。
    // 件数は文書の数で頭打ちになるので、押下中に作り直すことも、後でまとめて何度も描き直すこともない。
    const waiting = new Map();
    const hold = (detail) => {
      const key = String(detail?.sourceId || '') + '\n' + normalizePath(detail?.dbPath || detail?.legacyPath);
      const earlier = waiting.get(key);
      waiting.delete(key);
      if (!earlier) { waiting.set(key, detail); return; }
      // 部分的な通知が続いても、先に届いたトピックの内容を落とさない（同じトピックは後の通知が勝つ）。
      const records = new Map();
      for (const record of [...(earlier.topicRecords || []), ...(detail.topicRecords || [])]) {
        records.set(topicKey(record?.topicRef || canonicalRef(detail?.sourceId, record?.topicId)), record);
      }
      waiting.set(key, { ...detail, topicRecords: [...records.values()],
        legacyNodeTopicIds: { ...(earlier.legacyNodeTopicIds || {}), ...(detail.legacyNodeTopicIds || {}) } });
    };
    const apply = (detail) => {
      for (const board of openBoards) {
        if (!board || board._topicBridgeDestroyed || !board.path) continue;
        const sourceId = String(detail?.sourceId || '');
        const samePath = normalizePath(board.path) === normalizePath(detail?.dbPath || detail?.legacyPath);
        if (!samePath && !(board.nodes || []).some((node) => String(node.topicRef?.sourceId || '') === sourceId)) continue;
        canonicalizeBoard(board, samePath ? detail : { ...detail, legacyNodeTopicIds: {} });
      }
    };
    const release = () => {
      heldPointers = 0;
      if (!waiting.size) return;
      // 離した時の確定処理（保存の予約・取り消し履歴）を先に終わらせる。
      setTimeout(() => {
        if (heldPointers) return;
        const details = [...waiting.values()];
        waiting.clear();
        details.forEach(apply);
      }, 0);
    };
    // 離した通知は window で受ける（window へ直接届く pointerup を取りこぼすと、押下中のまま通知が溜まる）。
    global.addEventListener('pointerdown', (event) => {
      // ボードを開いていない画面では何もしない（押下のたびの探索を足さない）。
      if (!openBoards.size && !heldPointers) return;
      const onBoard = !!event.target?.closest?.('#bd-canvas, .bd-canvas');
      if (!onBoard && heldPointers) release();
      heldPointers = onBoard ? 1 : 0;
    }, true);
    for (const type of ['pointerup', 'pointercancel', 'blur']) {
      global.addEventListener(type, () => { if (heldPointers) release(); }, true);
    }
    global.addEventListener('meldex:topic-records-updated', (event) => {
      const detail = event?.detail || {};
      if (heldPointers) hold(detail);
      else apply(detail);
    });
  }

  function installSaveHook(board) {
    if (typeof global.bdSave !== 'function') return false;
    if (global.bdSave._meldexTopicSaveHook) {
      global.bdSave._meldexTopicBoard = board;
      return true;
    }
    const original = global.bdSave;
    const wrapped = async function meldexTopicAwareBoardSave() {
      const current = wrapped._meldexTopicBoard;
      if (current?.readOnly || current?.readonly || current?.isReadOnly) {
        global.showStatus?.('読み取り専用のボードは保存できません', true);
        return false;
      }
      const savedPath = current?.path || '';
      const result = await original.apply(this, arguments);
      if (result === true && savedPath && !current?._topicBridgeDestroyed
          && !current?.readOnly && !current?.readonly && !current?.isReadOnly) {
        global.GbTopicLiveBridge?.scheduleAfterSave?.(savedPath, { reason: 'board-save', owner: current });
      }
      return result;
    };
    wrapped._meldexTopicSaveHook = true;
    wrapped._meldexTopicBoard = board;
    global.bdSave = wrapped;
    return true;
  }

  function viewGroupsToLegacy(board, groups) {
    const nodeByRef = new Map((board.nodes || []).map((node) => [topicKey(node.topicRef), node.id]));
    const liveIds = new Set((board.nodes || []).map(node => node.id));
    return (groups || []).map((group) => ({
      ...clone(group), id: group.groupId, groupId: group.groupId,
      nodeIds: Array.isArray(group.nodeIds) ? group.nodeIds.filter(id => liveIds.has(id))
        : (group.topicRefs || []).map((ref) => nodeByRef.get(topicKey(ref))).filter(Boolean),
    }));
  }

  function viewLinesToLegacy(board, lines) {
    const nodeByRef = new Map((board.nodes || []).map((node) => [topicKey(node.topicRef), node.id]));
    return (lines || []).map((line) => {
      const result = lineWithoutEditState(line);
      ['from', 'to'].forEach((side) => {
        const endpoint = result[`${side}Endpoint`];
        if (!endpoint) return;
        delete result[side]; delete result[`${side}Point`]; delete result[`${side}Anchor`];
        if (endpoint.targetKind === 'point') result[`${side}Point`] = clone(endpoint.targetRef);
        else if (endpoint.targetKind === 'topic') {
          const visual = (board.nodes || []).find(node => node.id === line[side]);
          result[side] = visual && topicKey(visual.topicRef) === topicKey(endpoint.targetRef)
            ? visual.id : nodeByRef.get(topicKey(endpoint.targetRef)) || '';
        } else if (endpoint.targetKind === 'group') {
          result[side] = typeof endpoint.targetRef === 'string'
            ? endpoint.targetRef : endpoint.targetRef?.groupId || '';
        }
        if (global.MeldexBoardOutlineEndpoints) {
          result[`${side}Anchor`] = endpoint.legacyAnchor
            || global.MeldexBoardOutlineEndpoints.outlineToLegacyAnchor(endpoint.outlinePosition);
        }
      });
      return result;
    });
  }

  function applyView(board, view) {
    if (!view || !global.MeldexBoardTopicViews) return;
    const next = global.MeldexBoardTopicViews.applyViewState(view, { nodes: board.nodes || [] });
    // Pointer, label and context-menu handlers retain these objects. Applying
    // a view must update them in place, otherwise an in-flight edit writes to
    // a detached copy while the visible board keeps the old value.
    const retainObjects = (previous, incoming) => {
      const byId = new Map((previous || []).map(item => [item.id, item]));
      return incoming.map(item => {
        const live = byId.get(item.id);
        if (!live) return item;
        for (const key of Object.keys(live)) if (!(key in item)) delete live[key];
        return Object.assign(live, item);
      });
    };
    board.nodes = retainObjects(board.nodes, next.nodes);
    const canonicalIds = new Set(view.canonicalTopicNodeIds || []);
    board.nodes.forEach(node => { if (canonicalIds.has(node.id)) node._topicCanonicalOnly = true; });
    board.groups = retainObjects(board.groups, viewGroupsToLegacy(board, view.groups));
    board.connections = retainObjects(board.connections, viewLinesToLegacy(board, view.lines));
    board.hiddenTopicRefs = clone(view.hiddenTopicRefs || []);
    const collapsed = new Set((view.collapsedTopicRefs || []).map(topicKey));
    const counts = new Map();
    board.nodes.forEach(node => counts.set(topicKey(node.topicRef), (counts.get(topicKey(node.topicRef)) || 0) + 1));
    board.nodes.forEach(node => {
      const own = view.positionsByNodeId?.[node.id];
      node.collapsed = own && topicKey(own.topicRef) === topicKey(node.topicRef)
        ? !!own.collapsed : counts.get(topicKey(node.topicRef)) > 1 ? !!node.collapsed
          : !!node.topicRef && collapsed.has(topicKey(node.topicRef));
    });
    board.topicStyleOverrides = clone(view.styleOverrides || {});
    board.panX = Number(view.camera?.pan?.x) || 0;
    board.panY = Number(view.camera?.pan?.y) || 0;
    board.zoom = Number(view.camera?.zoom) || 1;
    board.rotation = Number(view.camera?.rotation) || 0;
    board.activeBoardViewId = view.boardViewId;
  }

  function hydrate(board, parsed, path) {
    if (!global.MeldexBoardTopicViews) return;
    board._topicBridgeDestroyed = false;
    openBoards.add(board);
    installTopicRecordListener();
    installSaveHook(board);
    ensureTopicRefs(board, parsed, path);
    board.topicViewDocument = parsed?.topicRuntime?.topicViewDocument
      ? normalizeTopicDocument(parsed.topicRuntime.topicViewDocument, board, path)
      : createDocument(board, path);
    board.activeBoardViewId = board.topicViewDocument.activeBoardViewId
      || board.topicViewDocument.boardViews[0]?.boardViewId || null;
    // ファイルを開き直した後へ、以前の選択画面の参照を持ち越さない。
    board._boardViewRefAliases = Object.create(null);
    board._provisionalBoardViewId = parsed?.topicRuntime?.topicViewDocument ? null : board.activeBoardViewId;
    applyView(board, activeView(board));
    const bridge = global.GbTopicLiveBridge;
    if (bridge?.migrateOpenedSheet) {
      const expectedPath = path;
      board._topicMigrationPromise = bridge.migrateOpenedSheet(path, {
        owner: board,
        readOnly: !!(board.readOnly || board.readonly || board.isReadOnly),
        reason: 'board-open',
      }).then((result) => {
        if (!result?.ok || board._topicBridgeDestroyed || board.path !== expectedPath) return result;
        canonicalizeBoard(board, result.detail || {});
        return result;
      }).catch((error) => {
        // 旧ボードが正本なので操作は続けるが、配置など移行が必要な操作で原因を追えるよう、
        // 記録を残して共通の失敗イベント（gb-topic-live-bridge と同じ形）を出す。
        const message = String(error?.message || error || '');
        try { console.warn('[board] 共通トピックへの移行に失敗しました:', expectedPath, error); } catch (_) {}
        if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
          try {
            global.dispatchEvent(new global.CustomEvent('meldex:topic-migration-failed', {
              detail: { dbPath: expectedPath, status: 'fallback', message },
            }));
          } catch (_) {}
        }
        return { ok: false, status: 'fallback', error };
      });
    } else {
      board._topicMigrationPromise = Promise.resolve({ ok: false, status: 'offline' });
    }
  }

  function destroy(board) {
    if (!board) return;
    board._topicBridgeDestroyed = true;
    openBoards.delete(board);
    global.GbTopicLiveBridge?.destroyOwner?.(board);
  }

  function serializeFrontmatter(board) {
    // 自動保存や入力保全用スナップショットの読み取りで、現在の本文編集を終了しない。
    captureRuntime(board, { commitEdits: false });
    let output = '';
    if ((board.nodes || []).some((node) => node.topicRef?.sourceId && node.topicRef?.topicId)) {
      output += `${REFS_FIELD}:\n`;
      (board.nodes || []).forEach((node, index) => {
        if (node.topicRef?.sourceId && node.topicRef?.topicId) {
          output += `  n${index}: ${JSON.stringify(JSON.stringify(node.topicRef))}\n`;
        }
      });
    }
    if (board.topicViewDocument) {
      const document = clone(board.topicViewDocument);
      document.activeBoardViewId = board.activeBoardViewId;
      output += `${FIELD}: ${JSON.stringify(JSON.stringify(document))}\n`;
    }
    return output;
  }

  function redraw() {
    if (global._bdRenderKeepingDetailTab) global._bdRenderKeepingDetailTab();
    else global.bdRender?.();
    global.bdDrawConns?.();
    global.bdDrawFrames?.();
    global.bdTransform?.();
    // ビュー／保存結果の反映は選択操作ではない。選択中のオプションタブを維持する。
    global.bdSyncBoardUi?.(true);
  }

  function switchView(board, boardViewId, options) {
    commitPendingEdits(board);
    const readOnly = !!(board?.readOnly || board?.readonly || board?.isReadOnly);
    if (!readOnly && !options?.skipCapture) captureRuntime(board);
    const target = board.topicViewDocument.boardViews.find((view) => view.boardViewId === boardViewId);
    if (!target) return false;
    if (!readOnly && !options?.skipUndo) global.bdPushUndo?.('ボードビューを切り替え');
    applyView(board, target);
    board.topicViewDocument.activeViewRef = { surface: 'board', viewId: boardViewId };
    board.topicViewDocument.activeBoardViewId = boardViewId;
    if (!readOnly) global.bdDirty?.();
    redraw();
    return true;
  }

  function shuffle(board) {
    if (board?.readOnly || board?.readonly || board?.isReadOnly) return false;
    const view = captureRuntime(board);
    if (!view || !global.MeldexBoardShuffle) return false;
    const selected = new Set(board.selected || []);
    const hidden = new Set((view.hiddenTopicRefs || []).map(topicKey));
    const items = (board.nodes || []).map((node) => ({ ...node, topicRef: clone(node.topicRef),
      editable: !node.readOnly, locked: node.locked === true,
      hidden: hidden.has(topicKey(node.topicRef)), visible: true }));
    const plan = global.MeldexBoardShuffle.planShuffle({
      items,
      selectedTopicRefs: items.filter((node) => selected.has(node.id)).map((node) => node.topicRef),
    });
    if (!plan.changed) return false;
    global.bdPushUndo?.('トピックをシャッフル');
    const index = board.topicViewDocument.boardViews.findIndex((item) => item.boardViewId === view.boardViewId);
    board.topicViewDocument.boardViews[index] = global.MeldexBoardShuffle.applyToBoardView(view, plan);
    applyView(board, board.topicViewDocument.boardViews[index]);
    global.bdDirty?.();
    redraw();
    return true;
  }

  function createGroupStyleId() {
    if (global.crypto?.randomUUID) return global.crypto.randomUUID();
    return `group-style-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function showGroupMessage(message, error) {
    global.showStatus?.(String(message || ''), !!error);
  }

  function createGroupUiController(board, options) {
    const groupsApi = global.MeldexBoardGroups;
    const readOnly = !!(board?.readOnly || board?.readonly || board?.isReadOnly);
    const active = () => activeView(board);
    const selectedGroup = (groupId) => (active()?.groups || []).find((group) => group.groupId === groupId) || null;
    const rejectReadOnly = () => ({ ok: false, reason: 'read-only' });
    const redrawGroups = (previousGroups) => {
      if (typeof global.bdCollapsedGroupNodeIds !== 'function') {
        redraw();
        return;
      }
      const before = global.bdCollapsedGroupNodeIds(previousGroups);
      const after = global.bdCollapsedGroupNodeIds(board.groups || []);
      const changed = [...new Set([...before, ...after])].filter(id => before.has(id) !== after.has(id));
      const previousSelection = [...(board.selected || [])];
      previousSelection.forEach(id => { if (after.has(id)) board.selected.delete(id); });
      if (after.has(board._activeNode)) board._activeNode = [...(board.selected || [])][0] || null;
      if (board.selected?.size !== previousSelection.length) global.bdMarkSelectionDirty?.(previousSelection, 'group-collapse');
      if (typeof global.bdRefreshNodesPartial !== 'function') { redraw(); return; }
      if (changed.length) global.bdRefreshNodesPartial(changed, 'group-visibility', { boardUi: false });
      global.bdDrawFrames?.();
      if (typeof global.bdMarkConnectionDirty === 'function') {
        (board.connections || []).forEach(line => {
          if (line.fromEndpoint?.targetKind === 'group' || line.toEndpoint?.targetKind === 'group') {
            global.bdMarkConnectionDirty(line.id, 'group-frame');
          }
        });
      } else if (changed.length) global.bdDrawConns?.();
      global.bdSyncBoardUi?.(true);
    };
    const commitView = (view, label) => {
      if (readOnly) return false;
      const index = board.topicViewDocument.boardViews.findIndex((item) => item.boardViewId === view.boardViewId);
      if (index < 0) return false;
      const previousGroups = clone(board.groups || []);
      global.bdPushUndo?.(label);
      board.topicViewDocument.boardViews[index] = view;
      applyView(board, view);
      global.bdDirty?.();
      redrawGroups(previousGroups);
      return true;
    };
    const commitDocument = (documentValue, label) => {
      if (readOnly) return false;
      const previousGroups = clone(board.groups || []);
      global.bdPushUndo?.(label);
      board.topicViewDocument = groupsApi.normalizeGroupStyles(documentValue);
      const view = activeView(board);
      if (view) applyView(board, view);
      global.bdDirty?.();
      redrawGroups(previousGroups);
      return true;
    };
    const attempt = (callback) => {
      try {
        // 保存待ちの移動・カメラ・入力を先に取り込み、枠の変更で古い配置へ戻さない。
        captureRuntime(board);
        return callback();
      }
      catch (error) {
        showGroupMessage(error?.message || 'グループを更新できません', true);
        return { ok: false, error };
      }
    };
    return {
      readOnly,
      listGroups: () => clone(active()?.groups || []),
      getGroup: (groupId) => clone(selectedGroup(groupId)),
      getResolvedGroupStyle: (groupId) => clone(groupsApi.resolveGroupStyle(board.topicViewDocument, selectedGroup(groupId))),
      listGroupStyles: () => clone(groupsApi.normalizeGroupStyles(board.topicViewDocument).groupStyles),
      getGroupStyle: (groupStyleId) => clone(groupsApi.normalizeGroupStyles(board.topicViewDocument).groupStyles
        .find(style => style.groupStyleId === groupStyleId) || null),
      createGroupStyle(name, groupId) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => {
          const group = selectedGroup(groupId);
          const saved = groupsApi.createGroupStyle(board.topicViewDocument, {
            name: String(name || 'グループスタイル').trim(),
            visualStyle: group ? groupsApi.resolveGroupStyle(board.topicViewDocument, group) : {},
          }, options?.idFactory || createGroupStyleId);
          commitDocument(saved.document, 'グループスタイルを作成');
          return { ok: true, groupStyle: saved.groupStyle };
        });
      },
      updateGroupStyle(groupStyleId, changes) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => ({ ok: commitDocument(
          groupsApi.updateGroupStyle(board.topicViewDocument, groupStyleId, changes), 'グループスタイルを変更',
        ) }));
      },
      duplicateGroupStyle(groupStyleId) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => {
          const saved = groupsApi.duplicateGroupStyle(board.topicViewDocument, groupStyleId, {}, options?.idFactory || createGroupStyleId);
          commitDocument(saved.document, 'グループスタイルを複製');
          return { ok: true, groupStyle: saved.groupStyle };
        });
      },
      setActiveGroupStyle(groupStyleId) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => {
          const next = groupsApi.normalizeGroupStyles(board.topicViewDocument);
          if (!next.groupStyles.some(style => style.groupStyleId === groupStyleId)) throw new Error('グループスタイルが見つかりません');
          next.activeGroupStyleId = groupStyleId;
          return { ok: commitDocument(next, '既定グループスタイルを変更') };
        });
      },
      applyGroupStyle(groupStyleId, groupId) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => ({ ok: commitView(groupsApi.applyGroupStyle(active(), groupId, groupStyleId), 'グループスタイルを適用') }));
      },
      clearGroupOverrides(groupId) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => ({ ok: commitView(groupsApi.updateGroup(active(), groupId, { styleOverrides: {} }), 'グループの個別上書きを解除') }));
      },
      promoteGroupOverrides(groupId) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => {
          const group = selectedGroup(groupId);
          if (!group?.styleRef) throw new Error('先に名前付きグループスタイルを適用してください');
          const style = this.getGroupStyle(group.styleRef);
          const nextDoc = groupsApi.updateGroupStyle(board.topicViewDocument, group.styleRef, {
            visualStyle: { ...(style?.visualStyle || {}), ...(group.styleOverrides || {}) },
          });
          // スタイル更新と個別上書きの解除は一つの操作として取り消す。
          // 別々に確定すると、1回のUndoでは名前付きスタイルだけ変更後のまま残る。
          const viewIndex = nextDoc.boardViews.findIndex(view => view.boardViewId === active()?.boardViewId);
          nextDoc.boardViews[viewIndex] = groupsApi.updateGroup(nextDoc.boardViews[viewIndex], groupId, { styleOverrides: {} });
          return { ok: commitDocument(nextDoc, '個別上書きをグループスタイルへ反映') };
        });
      },
      removeGroupStyle(groupStyleId, mode, replacementId) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => {
          const result = groupsApi.removeGroupStyle(board.topicViewDocument, groupStyleId, { mode, replacementId });
          if (result.confirmationRequired) return { ok: false, ...result };
          return { ok: commitDocument(result.document, 'グループスタイルを削除'), ...result };
        });
      },
      updateGroup(groupId, changes) {
        if (readOnly) return rejectReadOnly();
        return attempt(() => {
          const view = groupsApi.updateGroup(active(), groupId, changes);
          return { ok: commitView(view, 'グループ設定を変更'), group: clone(selectedGroup(groupId)) };
        });
      },
    };
  }

  function compactGroupStyleFields(host, visualStyle) {
    if (!global.gbFmt || typeof global.openFormatPopup !== 'function') return;
    global.gbFmt.closeOwnedPopups(host);
    const fields = [...host.querySelectorAll('[data-group-style-field]')]
      .filter(el => !['locked','collapsed','borderRadius','padding'].includes(el.dataset.groupStyleField))
      .map(el => el.closest('label'));
    if (!fields.length) return;
    const section = document.createElement('section'); section.className = 'gb-style-format-section';
    const heading = document.createElement('div'); heading.className = 'gb-fmt-section-title'; heading.textContent = '背景・枠・ラベル';
    const row = document.createElement('div'); row.className = 'gb-fmt-popup-row gb-fmt-popup-row--wrap gb-style-fields-row';
    fields.forEach(el => row.appendChild(el)); section.append(heading, row);
    const store = document.createElement('div'); store.hidden = true; store.appendChild(section);
    const open = document.createElement('button'); open.type = 'button'; open.className = 'bd-style-format-open';
    open.dataset.e2eId = 'board-group-format-open';
    open.setAttribute('aria-haspopup','dialog'); open.setAttribute('aria-label','グループの書式設定');
    const preview = document.createElement('span'); preview.className = 'bd-style-format-preview'; preview.setAttribute('aria-hidden','true');
    preview.innerHTML = _bdCardStylePreviewHtml({ bgColor:visualStyle?.background, bgOpacity:visualStyle?.backgroundOpacity, borderColor:visualStyle?.borderColor, borderOpacity:visualStyle?.borderOpacity, borderWidth:visualStyle?.borderWidth, borderRadius:visualStyle?.borderRadius, textColor:visualStyle?.labelColor, fontBold:visualStyle?.labelBold, fontFamily:visualStyle?.labelFontFamily });
    const caption = document.createElement('span'); caption.textContent = 'グループの書式設定…'; open.append(preview,caption);
    host.append(open,store);
    open.addEventListener('click', () => global.openFormatPopup(open, {
      title:'グループの書式設定', fields:[], content:[section], className:'gb-fmt-popup--group-style',
      onClose() { store.appendChild(section); },
    }));
  }

  function groupStyleField(root, labelText, key, value, type, onChange) {
    const label = document.createElement('label'); label.textContent = labelText;
    label.className = 'gb-style-field';
    if (type === 'color' && global.gbFmt) {
      const swatch = global.gbFmt.makeSwatchBg({ title:labelText, color:value || '', onPick:onChange });
      swatch.dataset.groupStyleField = key;
      label.appendChild(swatch); root.appendChild(label);
      return;
    }
    if (type === 'color') {
      const swatch = document.createElement('button'); swatch.type = 'button';
      swatch.className = 'gb-fmt-btn cs-swatch';
      swatch.style.width = '32px'; swatch.style.height = '24px';
      swatch.dataset.groupStyleField = key;
      swatch.setAttribute('aria-label', labelText + 'を変更');
      let color = value || '';
      const refresh = () => {
        if (typeof global.setColorSwatchValue === 'function') global.setColorSwatchValue(swatch, color);
        else swatch.style.background = color;
      };
      refresh();
      swatch.addEventListener('click', event => {
        event.preventDefault();
        global.openColorPalette(swatch, color, next => { color = next; refresh(); onChange(next); });
      });
      label.appendChild(swatch); root.appendChild(label);
      return;
    }
    const input = document.createElement('input'); input.type = type === 'opacity-percent' ? 'number' : (type || 'text');
    if (input.type !== 'checkbox') input.className = input.type === 'number' ? 'gb-fmt-num' : 'gb-fmt-text';
    input.title = labelText;
    if (type === 'checkbox') input.checked = !!value;
    else if (type === 'opacity-percent') {
      input.min = '0'; input.max = '100'; input.step = '1';
      input.value = String(Math.round((value == null ? 1 : Math.max(0, Math.min(1, Number(value) || 0))) * 100));
    } else input.value = value == null ? '' : String(value);
    input.dataset.groupStyleField = key;
    input.addEventListener('change', () => onChange(type === 'checkbox'
      ? input.checked
      : type === 'opacity-percent'
        ? Math.max(0, Math.min(100, Number(input.value) || 0)) / 100
        : input.value));
    label.appendChild(input); root.appendChild(label);
  }

  function mountGroupControls(root, board, options) {
    if (!root?.appendChild || !global.MeldexBoardGroups) return null;
    const controller = createGroupUiController(board, options);
    if (controller.readOnly) return null;
    const panelMode = options?.panel === true;
    root.querySelectorAll?.('[data-bd-group-manager]').forEach((element) => element.remove());
    const details = document.createElement(panelMode ? 'section' : 'details');
    details.className = panelMode
      ? 'bd-group-manager bd-group-manager--panel'
      : 'bd-topic-view-overflow bd-group-manager';
    details.dataset.bdGroupManager = 'true';
    details.dataset.e2eId = 'board-group-manager';
    if (!panelMode) {
      const summary = document.createElement('summary'); summary.textContent = 'グループ'; details.appendChild(summary);
    }
    const panel = document.createElement('div');
    panel.className = panelMode ? 'bd-group-manager-panel' : 'bd-topic-view-overflow-menu';
    details.appendChild(panel);
    const labeledControl = (labelText, control) => {
      const label = document.createElement('label');
      label.className = 'bd-group-manager-field';
      const caption = document.createElement('span'); caption.textContent = labelText;
      label.append(caption, control);
      return label;
    };
    const groupSelect = document.createElement('select'); groupSelect.setAttribute('aria-label', '編集するグループ');
    groupSelect.dataset.e2eId = 'board-group-manager-group';
    const optionsHost = document.createElement('div');
    const styleManager = document.createElement('fieldset');
    styleManager.className = 'bd-group-style-manager';
    styleManager.dataset.bdGroupStyleManager = 'true';
    const styleLegend = document.createElement('legend'); styleLegend.textContent = 'グループスタイル'; styleManager.appendChild(styleLegend);
    const styleSelect = document.createElement('select'); styleSelect.setAttribute('aria-label', '名前付きグループスタイル');
    styleSelect.dataset.e2eId = 'board-group-style-select';
    const styleName = document.createElement('input'); styleName.placeholder = 'グループスタイル名';
    styleName.dataset.e2eId = 'board-group-style-name';
    const styleFields = document.createElement('div'); styleFields.className = 'bd-group-style-fields';
    const styleActions = document.createElement('div'); styleActions.className = 'bd-group-style-actions';
    styleManager.append(
      labeledControl('スタイル', styleSelect),
      labeledControl('名前', styleName),
      styleFields,
      styleActions,
    );
    const refreshOptions = () => {
      const group = controller.getGroup(groupSelect.value);
      if (!group) { optionsHost.replaceChildren(); return; }
      const section = global.MeldexBoardGroups.renderOptionsTab(optionsHost, group, {
        onChange: (groupId, changes) => { controller.updateGroup(groupId, changes); refreshAll(); },
      });
      const effectiveStyle = controller.getResolvedGroupStyle(group.groupId);
      const applyStyle = (key, value) => {
        const current = controller.getGroup(group.groupId);
        controller.updateGroup(group.groupId, {
          styleOverrides: { ...(current?.styleOverrides || {}), [key]: value,
            ...({ background: { backgroundOpacity: 1 }, borderColor: { borderOpacity: 1 } }[key] || {}) },
        });
      };
      [['背景色', 'background', _bdColorWithOpacity(effectiveStyle.background, effectiveStyle.backgroundOpacity), 'color'],
        ['透明度', 'opacity', group.styleOverrides?.opacity, 'number'],
        ['枠色', 'borderColor', _bdColorWithOpacity(effectiveStyle.borderColor, effectiveStyle.borderOpacity), 'color'],
        ['枠幅', 'borderWidth', group.styleOverrides?.borderWidth, 'number'],
        ['線種', 'borderStyle', group.styleOverrides?.borderStyle, 'text'],
        ['角丸', 'borderRadius', group.styleOverrides?.borderRadius, 'number'],
        ['影', 'shadow', group.styleOverrides?.shadow, 'text'],
        ['内側余白', 'padding', group.styleOverrides?.padding, 'number'],
        ['ラベル色', 'labelColor', group.styleOverrides?.labelColor, 'color'],
        ['ラベルサイズ', 'labelFontSize', group.styleOverrides?.labelFontSize, 'number'],
        ['ラベルフォント', 'labelFontFamily', group.styleOverrides?.labelFontFamily, 'text'],
        ['ラベル太字', 'labelBold', group.styleOverrides?.labelBold, 'checkbox']]
        .forEach(([label, key, value, type]) => groupStyleField(section, label, key, value, type, (next) => applyStyle(key, next)));
      groupStyleField(section, 'ロック', 'locked', group.locked, 'checkbox', (value) => controller.updateGroup(group.groupId, { locked: value }));
      groupStyleField(section, '折りたたむ', 'collapsed', group.collapsed, 'checkbox', (value) => controller.updateGroup(group.groupId, { collapsed: value }));
      compactGroupStyleFields(section, effectiveStyle);
    };
    const refreshStyles = () => {
      const previous = styleSelect.value;
      styleSelect.replaceChildren();
      controller.listGroupStyles().forEach(style => {
        const option = document.createElement('option'); option.value = style.groupStyleId;
        option.textContent = `${board.topicViewDocument.activeGroupStyleId === style.groupStyleId ? '★ ' : ''}${style.name}`;
        styleSelect.appendChild(option);
      });
      if (controller.getGroupStyle(previous)) styleSelect.value = previous;
      const selected = controller.getGroupStyle(styleSelect.value);
      styleName.value = selected?.name || '';
      global.gbFmt?.closeOwnedPopups(styleFields);
      styleFields.replaceChildren();
      if (!selected) return;
      const updateVisual = (key, value) => controller.updateGroupStyle(selected.groupStyleId, {
        visualStyle: { ...(controller.getGroupStyle(selected.groupStyleId)?.visualStyle || {}), [key]: value,
          ...({ background: { backgroundOpacity: 1 }, borderColor: { borderOpacity: 1 } }[key] || {}) },
      });
      [['背景色', 'background', 'color'], ['透明度', 'opacity', 'number'], ['枠色', 'borderColor', 'color'],
        ['枠幅', 'borderWidth', 'number'], ['線種', 'borderStyle', 'text'], ['角丸', 'borderRadius', 'number'],
        ['影', 'shadow', 'text'], ['内側余白', 'padding', 'number'], ['ラベル色', 'labelColor', 'color'],
        ['ラベルサイズ', 'labelFontSize', 'number'], ['ラベルフォント', 'labelFontFamily', 'text'],
        ['ラベル太字', 'labelBold', 'checkbox']]
        .forEach(([label, key, type]) => groupStyleField(styleFields, label, key, (type === 'color' && ['background','borderColor'].includes(key) ? _bdColorWithOpacity(selected.visualStyle?.[key], selected.visualStyle?.[key === 'background' ? 'backgroundOpacity' : 'borderOpacity']) : selected.visualStyle?.[key]), type,
          value => { updateVisual(key, value); refreshAll(); }));
      compactGroupStyleFields(styleFields, selected.visualStyle);
    };
    const refreshAll = () => {
      const selectedId = groupSelect.value;
      groupSelect.replaceChildren();
      controller.listGroups().forEach((group) => {
        const option = document.createElement('option'); option.value = group.groupId; option.textContent = group.name;
        groupSelect.appendChild(option);
      });
      if (controller.getGroup(selectedId)) groupSelect.value = selectedId;
      refreshStyles(); refreshOptions();
    };
    panel.append(labeledControl('編集するグループ', groupSelect), optionsHost, styleManager);
    groupSelect.addEventListener('change', refreshOptions);
    styleSelect.addEventListener('change', refreshStyles);
    const styleButton = (text, e2eId, action) => {
      const element = document.createElement('button'); element.type = 'button'; element.textContent = text;
      element.dataset.e2eId = e2eId;
      element.addEventListener('click', async () => {
        // 非同期の確認や更新の失敗も受け取り、原因つきで表示する。
        // 操作側で例外を表示済み（error あり）の結果は二重に表示しない。
        try {
          const result = await action();
          if (result && result.ok === false && !result.error && !result.confirmationRequired) {
            showGroupMessage(result.reason === 'read-only'
              ? `「${text}」を実行できませんでした: 読み取り専用のため変更できません`
              : `「${text}」を実行できませんでした: 対象のグループまたはスタイルが見つかりません`, true);
          }
        } catch (error) {
          try { console.warn('[board] グループスタイル操作に失敗しました:', text, error); } catch (_) {}
          const reason = String(error?.message || '').trim();
          showGroupMessage(/[ぁ-んァ-ヶ一-龠]/.test(reason)
            ? `「${text}」を実行できませんでした: ${reason}`
            : `「${text}」を実行できませんでした（予期しない問題が発生しました。もう一度お試しください）`, true);
        }
        refreshAll();
      });
      styleActions.appendChild(element);
    };
    styleButton('作成', 'board-group-style-create', () => controller.createGroupStyle(styleName.value || 'グループスタイル', groupSelect.value));
    styleButton('適用', 'board-group-style-apply', () => controller.applyGroupStyle(styleSelect.value, groupSelect.value));
    styleButton('既定', 'board-group-style-default', () => controller.setActiveGroupStyle(styleSelect.value));
    styleButton('名前変更', 'board-group-style-rename', () => controller.updateGroupStyle(styleSelect.value, { name: styleName.value }));
    styleButton('複製', 'board-group-style-duplicate', () => controller.duplicateGroupStyle(styleSelect.value));
    styleButton('上書きを反映', 'board-group-style-promote', () => controller.promoteGroupOverrides(groupSelect.value));
    styleButton('上書きを解除', 'board-group-style-clear-overrides', () => controller.clearGroupOverrides(groupSelect.value));
    styleButton('削除', 'board-group-style-delete', async () => {
      const style = controller.getGroupStyle(styleSelect.value);
      if (!style) return;
      const affected = controller.removeGroupStyle(style.groupStyleId);
      if (affected?.confirmationRequired) {
        const confirmed = typeof global.cfConfirm === 'function'
          ? await global.cfConfirm(`グループスタイル「${style.name}」を削除します。使用中の${affected.affectedGroupCount}件は現在の見た目を個別値として保持しますか？`)
          : false;
        if (confirmed) return controller.removeGroupStyle(style.groupStyleId, 'preserve');
        return { ok: true, cancelled: true };
      }
      return affected;
    });
    root.appendChild(details);
    refreshAll();
    return { root: details, controller, refresh: refreshAll };
  }

  function teardownMixedSheetView(board) {
    try { board?._mixedSheetViewHost?.destroy?.(); } catch {}
    if (board) {
      board._mixedSheetViewHost = null;
      pendingSheetEditors.delete(board);
    }
    const root = global._bdToolbarRoot?.();
    root?.querySelector?.('[data-bd-mixed-sheet-host]')?.remove();
    root?.querySelector?.('[data-bd-mixed-view-empty]')?.remove();
    root?.querySelector?.('[data-bd-role="canvas"]')?.removeAttribute('hidden');
  }

  function showMixedViewEmptyState(board) {
    const root = global._bdToolbarRoot?.();
    const canvas = root?.querySelector?.('[data-bd-role="canvas"]');
    if (!root || !canvas) return false;
    teardownMixedSheetView(board);
    canvas.hidden = true;
    const empty = document.createElement('section');
    empty.className = 'bd-mixed-view-empty-host'; empty.dataset.bdMixedViewEmpty = 'true';
    empty.setAttribute('role', 'status');
    empty.innerHTML = '<strong>ビューがありません</strong><span>上の＋からテーブル、ツリー、またはボードを追加してください。</span>';
    root.appendChild(empty);
    return true;
  }

  function switchMixedView(board, ref, options) {
    if (!board?.topicViewDocument || !['board', 'sheet'].includes(ref?.surface) || !ref?.viewId) return false;
    const readOnly = !!(board.readOnly || board.readonly || board.isReadOnly);
    const documentValue = normalizeTopicDocument(board.topicViewDocument, board, board.path);
    const exists = ref.surface === 'board'
      ? documentValue.boardViews.some(view => view.boardViewId === ref.viewId)
      : documentValue.sheetViews.some(view => view.viewId === ref.viewId);
    if (!exists) return false;
    const root = ref.surface === 'sheet' ? global._bdToolbarRoot?.() : null;
    const canvas = root?.querySelector?.('[data-bd-role="canvas"]');
    // A failed mount must not commit an editor, push undo, or leave the active
    // view pointing at a sheet that was never rendered.
    if (ref.surface === 'sheet' && (!root || !canvas)) return false;
    commitPendingEdits(board);
    if (!readOnly && !options?.skipUndo) global.bdPushUndo?.('ビューを切り替え');
    if (ref.surface === 'board') {
      teardownMixedSheetView(board);
      documentValue.activeViewRef = { surface: 'board', viewId: ref.viewId };
      documentValue.activeBoardViewId = ref.viewId;
      board.topicViewDocument = documentValue;
      return switchView(board, ref.viewId, { ...options, skipUndo: true });
    }
    if (!readOnly && !options?.skipCapture && board.activeBoardViewId && documentValue.boardViews.length
      && board.topicViewDocument.activeViewRef?.surface !== 'sheet') captureRuntime(board);
    board.topicViewDocument.activeViewRef = { surface: 'sheet', viewId: ref.viewId };
    board.topicViewDocument.activeSheetViewId = ref.viewId;
    teardownMixedSheetView(board);
    canvas.hidden = true;
    const hostElement = document.createElement('section');
    hostElement.className = 'bd-mixed-sheet-host'; hostElement.dataset.bdMixedSheetHost = 'true';
    hostElement.setAttribute('aria-label', 'シートビュー');
    const status = document.createElement('div'); status.className = 'bd-mixed-sheet-status'; status.textContent = 'シートビューを読み込んでいます';
    const mountPoint = document.createElement('div'); mountPoint.className = 'bd-mixed-sheet-mount';
    hostElement.append(status, mountPoint); root.appendChild(hostElement);
    // 同じボード文書の未保存カード・ビューを表示する。サーバーsnapshotや
    // selectDatabase(board.path)では、新規ビュー未登録／ボードはシートでないため失敗する。
    renderMixedSheet(board, ref.viewId, mountPoint, readOnly);
    status.dataset.status = 'ready'; status.hidden = true;
    if (!readOnly) global.bdDirty?.();
    return true;
  }

  function mixedSheetRows(board, view) {
    const nodes = board.nodes || [];
    if (view.viewMode !== 'tree') return nodes.map(node => ({ node, depth: 0, hasChildren: false }));
    const byId = new Map(nodes.map(node => [node.id, node]));
    const children = new Map();
    nodes.forEach(node => {
      const parent = byId.has(node.parent) && node.parent !== node.id ? node.parent : '';
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(node);
    });
    const collapsed = new Set((view.collapsedTopicRefs || []).map(topicKey));
    const rows = []; const seen = new Set();
    const visit = root => {
      const stack = [{ node: root, depth: 0, hidden: false }];
      while (stack.length) {
        const item = stack.pop(); const { node, depth, hidden } = item;
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        if (!hidden) rows.push({ node, depth, hasChildren: !!children.get(node.id)?.length });
        const hideChildren = hidden || collapsed.has(topicKey(node.topicRef));
        [...(children.get(node.id) || [])].reverse().forEach(child => stack.push({ node: child, depth: depth + 1, hidden: hideChildren }));
      }
    };
    (children.get('') || []).forEach(visit);
    // 循環だけからなる旧データでもカードを失わずに表示する。
    nodes.forEach(node => { if (!seen.has(node.id)) visit(node); });
    return rows;
  }

  function renderMixedSheet(board, viewId, mountPoint, readOnly) {
    commitPendingEdits(board);
    const editors = [];
    pendingSheetEditors.set(board, editors);
    const documentId = board.topicViewDocument.documentId;
    const path = board.path;
    const view = board.topicViewDocument.sheetViews.find(item => item.viewId === viewId);
    const table = document.createElement('table'); table.className = 'bd-mixed-sheet-table';
    const columns = view.columns.length ? view.columns : [
      { columnId: 'title', name: 'カード' }, { columnId: 'note', name: '本文' },
    ];
    const head = document.createElement('thead'); const header = document.createElement('tr');
    columns.forEach(column => { const cell = document.createElement('th'); cell.textContent = column.name || column.columnId || column.id; header.appendChild(cell); });
    head.appendChild(header); table.appendChild(head);
    const body = document.createElement('tbody');
    mixedSheetRows(board, view).forEach(({ node, depth, hasChildren }) => {
      const row = document.createElement('tr'); row.dataset.topicId = node.topicRef?.topicId || node.id;
      columns.forEach((column, index) => {
        const key = column.columnId || column.id || column.name;
        const cell = document.createElement('td');
        if (index === 0 && view.viewMode === 'tree') {
          cell.style.paddingInlineStart = `${8 + depth * 20}px`;
          if (hasChildren) {
            const toggle = document.createElement('button'); toggle.type = 'button';
            toggle.dataset.e2eId = `board-sheet-toggle:${viewId}:${node.id}`;
            const collapsed = (view.collapsedTopicRefs || []).some(item => topicKey(item) === topicKey(node.topicRef));
            toggle.textContent = collapsed ? '▸' : '▾'; toggle.setAttribute('aria-label', collapsed ? '展開' : '折りたたむ');
            toggle.setAttribute('aria-expanded', String(!collapsed)); toggle.disabled = readOnly;
            toggle.addEventListener('click', () => {
              if (board.readOnly || board.readonly || board.isReadOnly || global.isItemLocked?.(board.path)) return;
              global.bdPushUndo?.('シートの階層表示を変更');
              const current = board.topicViewDocument.sheetViews.find(item => item.viewId === viewId);
              if (!current) return;
              current.collapsedTopicRefs = (current.collapsedTopicRefs || []).filter(item => topicKey(item) !== topicKey(node.topicRef));
              if (!collapsed) current.collapsedTopicRefs.push(clone(node.topicRef));
              global.bdDirty?.(); renderMixedSheet(board, viewId, mountPoint, readOnly);
            }); cell.appendChild(toggle);
          }
        }
        const text = String(node.text || ''); const separator = text.indexOf('\n');
        const title = separator < 0 ? text : text.slice(0, separator);
        const note = separator < 0 ? '' : text.slice(separator + 1);
        const value = key === 'title' ? title : key === 'note' ? note : key === 'status' ? node.status : node.properties?.[key];
        const input = document.createElement('textarea'); input.rows = 1;
        input.dataset.e2eId = `board-sheet-cell:${viewId}:${node.id}:${key}`;
        input.setAttribute('aria-label', `${column.name || key}: ${title}`);
        const scalar = value == null || ['string', 'number', 'boolean'].includes(typeof value);
        input.value = global.MeldexTopicDetail?.valueText
          ? global.MeldexTopicDetail.valueText(value)
          : scalar ? String(value ?? '') : JSON.stringify(value);
        const blocked = () => readOnly || board.readOnly || board.readonly || board.isReadOnly
          || node.readOnly || node._topicReadOnly || node.locked || global.isItemLocked?.(board.path);
        input.readOnly = !!blocked() || !scalar || !['title', 'note'].includes(key);
        let committedValue = String(value ?? '');
        const commit = () => {
          if (!input.isConnected || board.path !== path || board.topicViewDocument?.documentId !== documentId) return false;
          const currentNode = board.nodes.find(item => item.id === node.id);
          if (!currentNode || input.readOnly || blocked() || currentNode._topicReadOnly || currentNode.locked
            || input.value === committedValue) return false;
          global.bdPushUndo?.('シートからカードを編集');
          const beforeFormat = currentNode.textFormat;
          const currentText = String(currentNode.text || ''); const currentSeparator = currentText.indexOf('\n');
          const currentTitle = currentSeparator < 0 ? currentText : currentText.slice(0, currentSeparator);
          if (key === 'title') currentNode.text = input.value + (currentSeparator < 0 ? '' : currentText.slice(currentSeparator));
          else if (key === 'note') currentNode.text = currentTitle + (input.value ? '\n' + input.value : '');
          if (beforeFormat) {
            const next = global.bdRebaseTextFormat?.(beforeFormat, currentText, currentNode.text);
            if (next) currentNode.textFormat = next;
            else delete currentNode.textFormat;
          }
          committedValue = input.value;
          if (typeof global.bdPersistEditedNodeText === 'function') {
            void global.bdPersistEditedNodeText(currentNode, currentText, (failedNode = currentNode) => {
              if (board.path === path && board.topicViewDocument?.documentId === documentId
                && board.nodes.includes(failedNode)) global.bdRender?.();
            }, beforeFormat);
          } else global.bdDirty?.();
          return true;
        };
        editors.push(commit);
        input.addEventListener('input', () => {
          if (!input.readOnly && !blocked() && input.isConnected && board.path === path
            && board.topicViewDocument?.documentId === documentId) global.bdDirty?.();
        });
        input.addEventListener('change', () => {
          if (commit()) renderMixedSheet(board, viewId, mountPoint, readOnly);
        });
        cell.appendChild(input); row.appendChild(cell);
      }); body.appendChild(row);
    });
    table.appendChild(body); mountPoint.replaceChildren(table);
    if (!board.nodes?.length) {
      const empty = document.createElement('p'); empty.textContent = 'カードがありません'; mountPoint.appendChild(empty);
    }
  }

  // options.root: ビュータブ行を取り付けるボードの画面。ボードの部品は自分の画面を渡す。
  // 渡さない時は「いま前面のボード」を画面全体から探すため、2つのボードを同時に出している時や
  // 読み込みの完了が前後した時に、別のボードへ取り付けて自分には行が無いままになることがあった（2026-12-18）。
  function mountToolbar(board, options) {
    commitPendingEdits(board);
    const boardRoot = (options?.root?.isConnected ? options.root : null) || global._bdToolbarRoot?.();
    const desktopToolbar = boardRoot?.nodeType === 1
      ? (boardRoot.querySelector?.('[data-bd-role="toolbar-top"]') || boardRoot)
      : null;
    let desktopRoot = boardRoot?.querySelector?.('[data-bd-role="view-tabs"]') || null;
    if (!desktopRoot && desktopToolbar?.parentElement) {
      desktopRoot = global.document.createElement('div');
      desktopRoot.className = 'bd-view-tabs-row';
      desktopRoot.dataset.bdRole = 'view-tabs';
      desktopToolbar.after(desktopRoot);
    }
    const mobileRoot = global.document?.getElementById?.('cloud-mobile-boardbar') || null;
    const views = global.MeldexBoardTopicViews;
    const readOnly = !!(board.readOnly || board.readonly || board.isReadOnly);
    const roots = [...new Set([desktopRoot, mobileRoot].filter(Boolean))];
    if (!roots.length || !views || !board.topicViewDocument) return null;
    roots.forEach((root) => {
      root.querySelectorAll('[data-bd-topic-view-controls]').forEach((element) => element.remove());
    });
    const toolbars = [];
    const refreshToolbars = () => toolbars.forEach((item) => item?.refresh?.());
    const controller = views.createController({
      readOnly,
      resolveViewRef: ref => {
        if (ref?.surface !== 'board' || board.topicViewDocument.boardViews.some(view => view.boardViewId === ref.viewId)) return ref;
        const resolved = board._boardViewRefAliases?.[ref.viewId];
        return resolved && board.topicViewDocument.boardViews.some(view => view.boardViewId === resolved)
          ? { ...ref, viewId: resolved } : ref;
      },
      getDocument: () => {
        if (board.topicViewDocument.activeViewRef?.surface !== 'sheet') captureRuntime(board);
        return board.topicViewDocument;
      },
      setDocument: (document) => { board.topicViewDocument = document; },
      pushUndo: (label) => global.bdPushUndo?.(label),
      onChange: (_document, result, change) => {
        // 名前・図柄・順序だけの更新では、保存待ちの本文と配置へ同じビューを再適用しない。
        if (!['view-icon', 'view-name', 'view-order'].includes(change?.kind)) {
          const nextRef = result?.activeViewRef
            || (result?.activeBoardViewId ? { surface: 'board', viewId: result.activeBoardViewId } : board.topicViewDocument.activeViewRef);
          if (nextRef) switchMixedView(board, nextRef, { skipUndo: true, skipCapture: true });
          else showMixedViewEmptyState(board);
        }
        global.bdDirty?.();
        refreshToolbars();
      },
    });
    roots.forEach((root) => {
      const attached = views.attachToolbar(root, controller, {
        readOnly,
        getDocument: () => board.topicViewDocument,
        getActiveBoardViewId: () => board.activeBoardViewId,
        setActiveBoardViewId: (id) => { switchView(board, id); refreshToolbars(); },
        getActiveViewRef: () => board.topicViewDocument.activeViewRef
          || { surface: 'board', viewId: board.activeBoardViewId },
        setActiveViewRef: (ref) => { switchMixedView(board, ref); refreshToolbars(); },
      });
      if (!attached) return;
      if (root === mobileRoot) {
        attached.root.dataset.bdTopicViewMobile = '1';
        root.prepend(attached.root);
      }
      toolbars.push(attached);
    });
    const toolbar = toolbars.find((item) => item.root?.parentElement === desktopRoot) || toolbars[0];
    if (!toolbar) return null;
    if (!readOnly) global.MeldexBoardShuffle?.attachShuffleAction(toolbar.root, () => shuffle(board));
    desktopRoot?.querySelectorAll?.('[data-bd-group-manager]').forEach(element => element.remove());
    const groupPanel = global.document?.getElementById?.('detail-tab-board-group-style') || null;
    toolbar.groupControls = groupPanel ? mountGroupControls(groupPanel, board, { panel: true }) : null;
    global.showBoardTabs?.({ groupStyle: !readOnly });
    toolbar.toolbars = toolbars;
    const active = board.topicViewDocument.activeViewRef;
    if (active?.surface === 'sheet') switchMixedView(board, active, { skipCapture: true, skipUndo: true });
    else if (!active) showMixedViewEmptyState(board);
    return toolbar;
  }

  global.MeldexBoardTopicIntegration = Object.freeze({
    parseFrontmatter, hydrate, canonicalizeBoard, captureRuntime, commitPendingEdits, serializeFrontmatter,
    switchView, switchMixedView, mixedSheetRows, teardownMixedSheetView, showMixedViewEmptyState, shuffle, mountToolbar, createGroupUiController, mountGroupControls,
    installSaveHook, destroy,
  });
}(typeof globalThis !== 'undefined' ? globalThis : window));
