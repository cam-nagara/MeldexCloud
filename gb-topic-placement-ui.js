(function initMeldexTopicPlacementUi(global) {
  'use strict';

  const MIME = 'application/x-meldex-topic-transfer-id';
  const viewsByPath = new Map();
  const failedRefreshes = new Map();
  const viewStorage = new WeakMap();
  const refreshing = new Map();
  const placementChannel = typeof BroadcastChannel === 'function'
    ? new BroadcastChannel('meldex-topic-placement-v1') : null;

  function clone(value) {
    if (value === undefined) return undefined;
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
  }

  function normalizePath(value) {
    return String(value || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  }

  function topicKey(value) {
    return JSON.stringify([String(value?.sourceId || ''), String(value?.topicId || '')]);
  }

  function mutationId(prefix) {
    return `${prefix || 'topic-placement'}:${global.crypto?.randomUUID?.() || Date.now().toString(36)}`;
  }

  function checkpointId(value) {
    // 空の checkpoint（読取専用の移行結果では {} になる）を "[object Object]" という
    // 偽の識別子にしない。以前はこれで列名変更の事前確認を素通りしていた。
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    return String(value?.checkpointId || value?.revision || '');
  }

  function rememberView(detail, options = {}) {
    const path = normalizePath(detail?.dbPath || detail?.legacyPath);
    if (!path || !detail?.viewDocument) return;
    const previous = options.cache === false ? null : viewsByPath.get(path);
    const sameSource = previous?.sourceId === String(detail.sourceId || '');
    const legacyRefsByName = new Map(sameSource ? previous?.legacyRefsByName || [] : []);
    (detail.topicRecords || []).forEach((record) => {
      const legacyName = String(record?.legacyPath || '').replace(/\\/g, '/').split('/').pop();
      const ref = record?.topicRef || (record?.topicId && detail.sourceId
        ? { sourceId: detail.sourceId, topicId: record.topicId } : null);
      if (legacyName && !record.createdByPlacementMutationId && ref?.sourceId && ref?.topicId
        && (!record.originDocumentId || record.originDocumentId === detail.viewDocument.documentId)) {
        legacyRefsByName.set(legacyName.replace(/\.[^.]+$/, ''), clone(ref));
      }
    });
    const view = {
      sourceId: String(detail.sourceId || ''),
      path,
      relativePath: normalizePath(detail.relativePath || (sameSource ? previous?.relativePath : '') || ''),
      archiveRelativePath: String(detail.archiveRelativePath || ''),
      document: clone(detail.viewDocument),
      checkpoint: clone(detail.checkpoint || {}),
      records: clone(detail.topicRecords || []),
      legacyRefsByName,
      readOnly: detail.readOnly === true,
      updatedAt: Date.now(),
    };
    if (options.cache !== false) {
      viewStorage.set(view, placementConnection().current);
      viewsByPath.set(path, view);
    }
    return view;
  }

  function recordKey(record, fallbackSourceId) {
    return topicKey(record?.topicRef || {
      sourceId: fallbackSourceId, topicId: record?.topicId,
    });
  }

  function sheetColumns(document, placements) {
    const views = Array.isArray(document?.sheetViews) ? document.sheetViews : [];
    const preferredIds = new Set((placements || []).map(item => String(item.viewId || '')));
    const view = views.find(item => preferredIds.has(String(item.viewId || item.sheetViewId || '')))
      || views.find(item => String(item.viewId || item.sheetViewId || '')
        === String(document?.activeSheetViewId || document?.activeView || ''))
      || views[0];
    return Array.isArray(view?.columns) ? view.columns : [];
  }

  function propertyForColumn(record, placement, column) {
    const values = record?.propertyValuesByFamilyId || {};
    const targetFamilyId = String(column?.propertyFamilyId || '');
    if (targetFamilyId && Object.prototype.hasOwnProperty.call(values, targetFamilyId)) {
      return values[targetFamilyId]?.value;
    }
    const sourceFamilyId = String(column?.sourcePropertyFamilyId || '');
    if (sourceFamilyId && Object.prototype.hasOwnProperty.call(values, sourceFamilyId)) {
      return values[sourceFamilyId]?.value;
    }
    const binding = (placement?.columnBindings || []).find(item =>
      String(item?.targetPropertyFamilyId || '') === targetFamilyId);
    if (binding && Object.prototype.hasOwnProperty.call(values, binding.sourcePropertyFamilyId)) {
      return values[binding.sourcePropertyFamilyId]?.value;
    }
    // propertyValuesByFamilyId が存在するTopicRecordではfamily/bindingだけを正本にする。
    // 同名列fallbackは旧record（typed map自体が無い）を読む互換経路に限定する。
    if (record && Object.prototype.hasOwnProperty.call(record, 'propertyValuesByFamilyId')) {
      return undefined;
    }
    const name = String(column?.name || column?.columnId || '');
    return Object.prototype.hasOwnProperty.call(record?.properties || {}, name)
      ? record.properties[name] : undefined;
  }

  function effectivePropertyFamilyId(record, placement, column) {
    const values = record?.propertyValuesByFamilyId || {};
    const targetFamilyId = String(column?.propertyFamilyId || '');
    if (targetFamilyId && Object.prototype.hasOwnProperty.call(values, targetFamilyId)) {
      return targetFamilyId;
    }
    const sourceFamilyId = String(column?.sourcePropertyFamilyId || '');
    if (sourceFamilyId && Object.prototype.hasOwnProperty.call(values, sourceFamilyId)) {
      return sourceFamilyId;
    }
    const binding = (placement?.columnBindings || []).find(item =>
      String(item?.targetPropertyFamilyId || '') === targetFamilyId
      && Object.prototype.hasOwnProperty.call(values, item?.sourcePropertyFamilyId));
    return String(binding?.sourcePropertyFamilyId || targetFamilyId || '');
  }

  function uniqueEntityName(base, topicRef, entities) {
    const title = String(base || '無題').trim() || '無題';
    if (!Object.prototype.hasOwnProperty.call(entities, title)) return title;
    if (topicKey(entities[title]?.topicRef) === topicKey(topicRef)) return title;
    const suffix = String(topicRef?.topicId || '').slice(0, 6) || 'topic';
    let candidate = `${title} · ${suffix}`;
    let number = 2;
    while (Object.prototype.hasOwnProperty.call(entities, candidate)
      && topicKey(entities[candidate]?.topicRef) !== topicKey(topicRef)) {
      candidate = `${title} · ${suffix}-${number++}`;
    }
    return candidate;
  }

  function legacyEntryPath(dbPath, record) {
    const path = normalizePath(record?.legacyPath);
    if (!path) return '';
    return path.startsWith(normalizePath(dbPath) + '/') || /^(?:[a-z]:\/|\/|source:)/i.test(path)
      ? path : normalizePath(dbPath + '/' + path);
  }

  function matchesLegacyEntry(view, record, entity) {
    if (!entity?._entry_path || (entity._id && String(entity._id) !== String(record?.topicId))) return false;
    const path = normalizePath(entity._entry_path);
    return path === legacyEntryPath(view.path, record)
      || (!!view.relativePath && path === legacyEntryPath(view.relativePath, record));
  }

  function projectSheetPivot(dbPath, pivotData, preferredViewId, snapshotView) {
    const view = snapshotView || viewsByPath.get(normalizePath(dbPath));
    if (!view || !pivotData?.entities) return pivotData;
    const previousProjection = pivotData._topicPlacementProjection || {};
    const baseProperties = Array.isArray(previousProjection.baseProperties)
      ? previousProjection.baseProperties
      : [...(pivotData.properties || [])];
    Object.keys(pivotData.entities).forEach((name) => {
      if (pivotData.entities[name]?._topicCanonicalOnly === true) delete pivotData.entities[name];
    });
    // 画面のビューID（旧シートの保存ビュー view_… 等）が共通保管庫の文書に無いことがある。
    // 以前はその場合に配置が0件になり、旧シートの行をすべて表示から外していた（移行できる
    // シートが増えて発覚）。文書に無いビューIDは使わず、文書の表示中ビュー、それも無ければ
    // シートの全配置を使う。
    const sheetPlacements = (view.document?.placements || []).filter(item => item?.surface === 'sheet');
    const placementViewIds = new Set(sheetPlacements.map(item => String(item.viewId || '')));
    let requestedViewId = String(preferredViewId || '');
    if (!placementViewIds.has(requestedViewId)) {
      requestedViewId = String(view.document?.activeSheetViewId || view.document?.activeView || '');
    }
    if (!placementViewIds.has(requestedViewId)) requestedViewId = '';
    const placements = sheetPlacements.filter(item => !requestedViewId
      || String(item.viewId || '') === requestedViewId);
    const records = new Map((view.records || []).map(record => [recordKey(record, view.sourceId), record]));
    // 保存名と表示名は異なる。移行キャッシュの旧名で行を作らず、現在の保存先へ結び付ける。
    const legacyNames = new Map();
    for (const [oldName, ref] of view.legacyRefsByName || []) {
      const key = topicKey(ref);
      const record = records.get(key);
      const matched = Object.entries(pivotData.entities).find(([, entity]) =>
        matchesLegacyEntry(view, record, entity))?.[0];
      const fallback = pivotData.new_format !== true && pivotData.entities[oldName]
        && !pivotData.entities[oldName]._entry_path ? oldName : null;
      legacyNames.set(key, matched || fallback);
    }
    // 同じ行名を持つ古いトピック（行IDの付け直し前のもの等）が名前の対応表を取ると、
    // 現在の行のトピックが対応先を失い「C · ent_…」のような重複行として表示されていた。
    // 旧シートの行ID（_id）で直接対応付け、まだ対応の無いトピックを現在の行へ結び付ける。
    const placedKeys = new Set(placements.map(item => topicKey(item.topicRef)));
    const claimedNames = new Set([...legacyNames.values()].filter(Boolean));
    const entityNameById = new Map();
    Object.entries(pivotData.entities).forEach(([entityName, entity]) => {
      if (entity?._id && entity._topicCanonicalOnly !== true) entityNameById.set(String(entity._id), entityName);
    });
    records.forEach((record, key) => {
      if (legacyNames.get(key) || !placedKeys.has(key)) return;
      const entityName = entityNameById.get(String(record?.topicId || ''));
      if (!entityName || claimedNames.has(entityName)) return;
      if (!matchesLegacyEntry(view, record, pivotData.entities[entityName])) return;
      legacyNames.set(key, entityName);
      claimedNames.add(entityName);
    });
    const placementKeys = new Set(placements.map(item => topicKey(item.topicRef)));
    for (const [key, name] of legacyNames) {
      if (name && !placementKeys.has(key)) delete pivotData.entities[name];
    }
    const columns = columnsForDocument(view.document, requestedViewId);
    const propertyNames = columns.map(column => String(column?.name || column?.columnId || '')).filter(Boolean);
    // 旧シート自身の列は、まだ値が無くても旧シートが正本。以前は「値を持つ列」（/pivot の
    // properties）だけを正本扱いしており、値の無い列には保存先を持たない仮の値を作っていた。
    // そのため空のセルが「値のあるセル」として開かれ、新規作成ではなく更新が走り、保存先が
    // 分からない更新は直前に開いていたトピックへ向かって拒否されていた（リレーションを設定
    // しても登録できない不具合）。
    let currentTypes = null;
    try { currentTypes = global.getPropertyTypes?.(dbPath) || null; } catch { currentTypes = null; }
    const legacyColumnTypes = { ...(view.document?.legacySheet?.propertyTypes || {}), ...(currentTypes || {}) };
    const isLegacyColumn = columnName => baseProperties.includes(columnName)
      || Object.prototype.hasOwnProperty.call(legacyColumnTypes, columnName);
    pivotData.properties = [...new Set([...baseProperties, ...propertyNames])];
    placements.forEach((placement) => {
      const ref = placement.topicRef;
      const record = records.get(topicKey(ref));
      if (!record) return;
      const legacyName = legacyNames.get(topicKey(ref));
      // SQLiteから消えた行を古い配置スナップショットで再生成しない。
      if (pivotData.new_format === true && legacyNames.has(topicKey(ref)) && !legacyName) return;
      const name = legacyName || uniqueEntityName(record.title || ref.topicId, ref, pivotData.entities);
      const savedEntity = legacyName ? pivotData.entities[legacyName] : null;
      const entity = { ...savedEntity, topicRef: clone(ref), _topicPlacementId: placement.placementId,
        _topicViewId: placement.viewId,
        _topicCanonicalOnly: !legacyName, _topicDbPath: normalizePath(dbPath),
        _topicReadOnly: view.readOnly === true };
      columns.forEach((column) => {
        const columnName = String(column?.name || column?.columnId || '');
        const value = propertyForColumn(record, placement, column);
        if (!columnName) return;
        if (legacyName && isLegacyColumn(columnName)) {
          // 元シートの値が正本。配置キャッシュで候補ID・保存先・新しい値を落とさない。
          const native = savedEntity?.[columnName];
          entity[columnName] = Array.isArray(native) ? native.map(candidate => ({ ...candidate,
            topicRef: clone(ref), _topicCanonicalOnly: false, _topicDbPath: normalizePath(dbPath),
            _topicReadOnly: view.readOnly === true,
            _topicPropertyFamilyId: effectivePropertyFamilyId(record, placement, column),
            _topicColumnId: column.columnId || column.id || columnName, _topicColumnName: columnName,
            _topicColumnType: column.columnType || column.type || 'text',
          })) : [];
          return;
        }
        // Legacy sheet values are candidate records, not a single cell value.
        const candidates = Array.isArray(value) && value.every(candidate =>
          candidate && typeof candidate === 'object' && !Array.isArray(candidate)
          && Object.prototype.hasOwnProperty.call(candidate, 'value'))
          ? value : [{ value: value === undefined ? '' : value, status: '採用', note: '' }];
        entity[columnName] = candidates.map((candidate, candidateIndex) => ({
          ...clone(candidate),
          ...(candidates === value ? { candidate_index: candidateIndex, _topicCandidateList: true,
            _topicCandidateOriginal: clone(candidate) } : {}),
          topicRef: clone(ref), _topicCanonicalOnly: !legacyName,
          _topicValueMissing: value === undefined,
          _topicDbPath: normalizePath(dbPath),
          _topicReadOnly: view.readOnly === true,
          _topicPropertyFamilyId: effectivePropertyFamilyId(record, placement, column),
          _topicColumnId: column.columnId || column.id || columnName,
          _topicColumnName: columnName,
          _topicColumnType: column.columnType || column.type || 'text',
        }));
      });
      pivotData.entities[name] = entity;
    });
    pivotData._topicPlacementProjection = {
      documentId: view.document.documentId, viewId: requestedViewId,
      baseProperties, propertyNames, updatedAt: view.updatedAt,
    };
    return pivotData;
  }

  function rerenderProjectedSheets(path) {
    const visible = data => JSON.stringify({ properties: data.properties, entities: data.entities }, (key, value) =>
      ['_topicReadOnly', 'entry_revision', '_revision'].includes(key) ? undefined : value);
    const contexts = Object.values(global.getAllPanes?.() || {});
    const current = global._currentPaneState?.();
    if (current && !contexts.includes(current)) contexts.push(current);
    contexts.forEach((ctx) => {
      if (!ctx?.pivotData || normalizePath(ctx.dbPath) !== normalizePath(path)) return;
      const visibleBefore = visible(ctx.pivotData);
      projectSheetPivot(path, ctx.pivotData, ctx.currentViewId);
      const visibleAfter = visible(ctx.pivotData);
      // 保存の反映だけでセル・範囲選択や編集中のDOMを破棄しない。
      if (visibleBefore === visibleAfter) return;
      const mode = ctx.viewMode || 'pivot';
      if (mode === 'gallery' || mode === 'blog') global.renderGallery?.(ctx);
      else if (mode === 'kanban') global.renderKanban?.(ctx);
      else if (mode === 'gantt') global.renderGantt?.(ctx);
      else if (['timeline', 'calendar', 'tasks', 'shifts'].includes(mode)) global.renderTimeline?.(ctx);
      else if (mode === 'chart') global.renderChart?.(ctx);
      else if (mode === 'graph') global.renderGraph?.(ctx);
      else global.renderPivot?.(ctx);
    });
  }

  global.addEventListener?.('meldex:topic-records-updated', (event) => {
    rememberView(event.detail);
    rerenderProjectedSheets(event.detail?.dbPath || event.detail?.legacyPath);
  });

  // 移行に失敗したシートの古い表示定義を使い続けない（削除・改名済みの列が古い値つきで
  // 再表示されるのを防ぐ）。旧シートの表示に戻る。
  global.addEventListener?.('meldex:topic-migration-failed', (event) => {
    const path = normalizePath(event.detail?.dbPath);
    if (!path || !viewsByPath.has(path)) return;
    viewsByPath.delete(path);
    rerenderProjectedSheets(event.detail?.dbPath);
  });

  function recordRef(view, entityName, entityData) {
    if (entityData?.topicRef?.sourceId && entityData?.topicRef?.topicId) return clone(entityData.topicRef);
    const name = String(entityName || '');
    const record = (view?.records || []).find(item => {
      if (item.originDocumentId && item.originDocumentId !== view.document?.documentId) return false;
      if (entityData?._entry_path) {
        return matchesLegacyEntry(view, item, entityData);
      }
      const legacy = String(item?.legacyPath || '').replace(/\\/g, '/').split('/').pop() || '';
      const stem = legacy.replace(/\.[^.]+$/, '');
      return legacy === name || stem === name;
    });
    return record?.topicId ? { sourceId: view.sourceId, topicId: String(record.topicId) } : null;
  }

  function findPlacement(document, topicRef, preferredViewId, preferredPlacementId) {
    const key = topicKey(topicRef);
    const placements = Array.isArray(document?.placements) ? document.placements : [];
    if (preferredPlacementId) {
      return clone(placements.find(item => String(item?.placementId || '')
        === String(preferredPlacementId) && topicKey(item?.topicRef) === key) || null);
    }
    if (preferredViewId) {
      return clone(placements.find(item => topicKey(item?.topicRef) === key
        && String(item.viewId || '') === String(preferredViewId)) || null);
    }
    return clone(placements.find(item => topicKey(item?.topicRef) === key) || null);
  }

  function sheetSource(dbPath, entityName, entityData, preferredViewId) {
    const view = viewsByPath.get(normalizePath(dbPath));
    if (!view) return null;
    const topicRef = recordRef(view, entityName, entityData);
    if (!topicRef) return null;
    const placement = findPlacement(
      view.document, topicRef, entityData?._topicViewId || preferredViewId,
      entityData?._topicPlacementId,
    );
    if (!placement) return null;
    const record = (view.records || []).find(item => String(item?.topicId || '') === topicRef.topicId) || null;
    return {
      topicRef, placement, record: clone(record), path: normalizePath(dbPath),
      document: clone(view.document), revision: checkpointId(view.checkpoint),
      label: String(entityName || record?.title || 'トピック'), surface: 'sheet',
      readOnly: view.readOnly === true,
    };
  }

  function treeSource(nodeData) {
    if (nodeData?.type !== 'entity') return null;
    const dbPath = normalizePath(nodeData._dbPath
      || String(nodeData.path || '').replace(/[\\/][^\\/]+$/, ''));
    return sheetSource(dbPath, nodeData.name, nodeData.entityData);
  }

  function liveBoardState() {
    try { return typeof bd !== 'undefined' ? bd : global.bd; } catch (_) { return global.bd; }
  }

  function activePaneTab(paneId) {
    // 本体の gb-tabs.js はトップレベルの const で、window には登録されない。
    const tabs = typeof GBTabs !== 'undefined' ? GBTabs : global.GBTabs;
    return tabs?.getActiveTab?.(paneId);
  }

  function boardContextForElement(element) {
    const pane = element?.closest?.('.gb-pane');
    const paneId = pane?.dataset?.paneId || '';
    const tab = paneId ? activePaneTab(paneId) : null;
    const component = tab?.id && typeof global.getComponentInstance === 'function'
      ? global.getComponentInstance(tab.id) : null;
    const live = liveBoardState();
    const tabPath = normalizePath(tab?.state?.boardPath || tab?.path || component?.state?.boardPath);
    const activeState = component?._active && normalizePath(live?.path || live?.boardPath) === tabPath
      ? live : null;
    const boardState = activeState || component?._bdDump?.bd
      || (normalizePath(live?.path || live?.boardPath) === tabPath ? live : null);
    const canvas = component?.el?.querySelector?.('[data-bd-role="canvas"]')
      || pane?.querySelector?.('[data-bd-role="canvas"]') || null;
    return { pane, paneId, tab, component, boardState, canvas, path: tabPath };
  }

  function boardSource(node, boardState, boardPath) {
    const state = boardState || liveBoardState();
    const path = normalizePath(boardPath || state?.path || state?.boardPath || '');
    const view = viewsByPath.get(path);
    const document = view?.document || state?.topicViewDocument;
    const topicRef = node?.topicRef;
    if (!document || !topicRef?.sourceId || !topicRef?.topicId) return null;
    const preferredViewId = state?.activeBoardViewId || document.activeBoardViewId;
    const placement = findPlacement(document, topicRef, preferredViewId);
    if (!placement) return null;
    return {
      topicRef: clone(topicRef), placement, record: (view?.records || []).find(
        item => String(item?.topicId || '') === String(topicRef.topicId)
      ) || null,
      path, document: clone(document), revision: checkpointId(view?.checkpoint),
      label: String(node?.text || '').split('\n')[0] || 'トピック', surface: 'board',
      pendingSave: !!(state?.dirty || state?.editing || (state?.nodes || []).some(item => global.bdHasPendingNodeTextWrite?.(item))),
      readOnly: view?.readOnly === true,
    };
  }

  async function fetchView(documentId) {
    if (typeof global.apiFetch !== 'function') throw new Error('トピック配置APIへ接続できません');
    return global.apiFetch(`/topic-views/${encodeURIComponent(documentId)}`, { silentError: true });
  }

  // フォルダの選択の結果（絶対パス）を、アプリの中で使うパス（保存先の中の相対パス）へ直す。
  // 選択の表示用のパス（「保存先の名前/…」）を移動先のパスにすると、移動先のボードの再描画（パスで照合）と、
  // 取り消しの時の移動先の確認（/topic-migrations/open）が食い違っていた（M-014 第3段階 links で発見）。
  function appPathForSelection(selection) {
    const path = normalizePath(selection?.path || selection?.legacyPath);
    const appState = typeof state !== 'undefined' ? state : global.state;
    const vault = normalizePath(appState?.vaultPath || '');
    if (vault && path.toLowerCase().startsWith(vault.toLowerCase() + '/')) return path.slice(vault.length + 1);
    return path;
  }

  async function registeredTarget(selection, preferredViewId) {
    const resourceType = selection?.type === 'board' ? 'board' : 'sheet';
    const path = appPathForSelection(selection);
    // 開いている面の更新・履歴には、読込時に登録したパスを使う（ツリーから開くと絶対パス）。
    const cached = viewsByPath.get(normalizePath(selection?.path || selection?.legacyPath)) || viewsByPath.get(path);
    if (cached?.document && viewStorage.get(cached)() && (!selection.sourceId || selection.sourceId === cached.sourceId)
        && global.MeldexTopicViewPicker?.blockFromDocument) {
      const snapshot = await fetchView(cached.document.documentId);
      if (snapshot?.viewDocument?.documentId !== cached.document.documentId) throw new Error('移動先が変更されています');
      if (snapshot?.readOnly) throw new Error('選択した移動先は読み取り専用です');
      const block = await global.MeldexTopicViewPicker.blockFromDocument(
        snapshot.viewDocument, resourceType,
        { ...selection, sourceId: cached.sourceId, path },
        cached.archiveRelativePath, preferredViewId,
      );
      return {
        sourceId: cached.sourceId, documentId: block.documentId, viewId: block.viewId,
        surface: resourceType, revision: checkpointId(snapshot.checkpoint),
        document: snapshot.viewDocument, path: cached.path, label: selection.name || block.fallback?.title || '移動先',
      };
    }
    // 単一ビューなら選択待ちがなく、登録先を読み戻した応答に版と書込可否も揃う。
    const current = placementConnection().current;
    let verified;
    const block = await global.MeldexTopicViewPicker?.resolveSelection?.(selection, resourceType, {
      check: () => requireCurrent(current),
      verified: value => { verified = value; },
    });
    requireCurrent(current);
    if (!block?.documentId || !block?.viewId) throw new Error('移動先のトピックビューを準備できません');
    const snapshot = verified?.documentId === block.documentId
      && verified.viewDocument?.documentId === block.documentId && checkpointId(verified.checkpoint)
      && typeof verified.readOnly === 'boolean' ? verified : await fetchView(block.documentId);
    if (snapshot?.viewDocument?.documentId !== block.documentId) throw new Error('移動先が変更されています');
    if (snapshot?.readOnly) throw new Error('選択した移動先は読み取り専用です');
    return {
      sourceId: block.sourceId,
      documentId: block.documentId,
      viewId: block.viewId,
      surface: resourceType,
      revision: checkpointId(snapshot.checkpoint),
      document: snapshot.viewDocument,
      path: path || block.legacyPath || selection.path || '',
      label: selection.name || block.fallback?.title || '移動先',
    };
  }

  async function pickTarget(current = placementConnection().current) {
    if (!global.GBFolderPicker?.pickFolder) throw new Error('移動先選択を開けません');
    const selection = await global.GBFolderPicker.pickFolder({
      title: '移動先のシートまたはボードを選択', selectFiles: true,
      fileTypes: ['database', 'board'], includeHome: false,
      includeSources: true, includeWorkspaces: false,
      emptyText: '移動先にできるシートまたはボードがありません。',
    });
    requireCurrent(current);
    return selection ? registeredTarget(selection) : null;
  }

  function columnsForDocument(document, viewId) {
    const views = document?.sheetViews || [];
    const requested = String(viewId || document?.activeSheetViewId || document?.activeView || '');
    const view = views.find(item => String(item?.viewId || item?.sheetViewId || '') === requested)
      || views[0] || {};
    const types = document?.legacySheet?.propertyTypes || {};
    return (Array.isArray(view.columns) ? view.columns : []).map((column, index) => {
      const raw = typeof column === 'string' ? { columnId: column, name: column } : (column || {});
      const name = String(raw.name || raw.label || raw.columnId || raw.propertyId || `列${index + 1}`);
      const config = types[name] || {};
      return global.MeldexTopicPropertyFamily.normalizeColumn({
        ...clone(config), ...clone(raw), name,
        columnId: String(raw.columnId || raw.propertyId || name),
        columnType: raw.columnType || raw.type || config.type || 'text',
        propertyFamilyId: raw.propertyFamilyId || config.propertyFamilyId
          || global.MeldexTopicPropertyFamily.legacyPropertyFamilyId(document.documentId, name),
      });
    });
  }

  function bindingDialog(value, candidates) {
    if (!global.GBUI?.createModal) return Promise.resolve({ decision: 'cancel' });
    return new Promise(resolve => {
      const body = document.createElement('div');
      const message = document.createElement('p');
      message.textContent = `「${value.displayName}」（${value.columnType}）と同名・同タイプの列があります。`;
      const select = document.createElement('select');
      select.className = 'gb-select';
      select.setAttribute('aria-label', '共通化する既存列');
      candidates.forEach(candidate => {
        const option = document.createElement('option');
        option.value = candidate.propertyFamilyId || candidate.columnId;
        const origin = candidate.legacyPath || candidate.documentId || candidate.columnId;
        const count = Number(candidate.existingValueCount || 0);
        option.textContent = `${candidate.name} / ${candidate.columnType} / ${origin} / 値${count}件`;
        select.appendChild(option);
      });
      const help = document.createElement('p');
      help.textContent = '共通化すると、この値を選択した移動先の列へ表示します。別の列として保持した場合、値はトピック内に残り、この場所では非表示です。';
      body.append(message, select, help);
      const commonize = document.createElement('button');
      commonize.type = 'button'; commonize.className = 'gb-btn gb-btn-primary';
      commonize.textContent = '既存の列と共通化';
      const separate = document.createElement('button');
      separate.type = 'button'; separate.className = 'gb-btn';
      separate.textContent = '同名の別の列として保持';
      const cancel = document.createElement('button');
      cancel.type = 'button'; cancel.className = 'gb-btn'; cancel.textContent = 'キャンセル';
      let settled = false;
      const modal = global.GBUI.createModal({
        id: 'topic-column-binding-dialog', title: '同名・同タイプの列を確認', body,
        footer: [cancel, separate, commonize], variant: 'mobile-sheet',
        onClose: () => { if (!settled) resolve({ decision: 'cancel' }); },
      });
      const finish = decision => {
        settled = true;
        modal.close('submit');
        resolve({ decision, candidateId: select.value });
      };
      commonize.addEventListener('click', () => finish('commonize'));
      separate.addEventListener('click', () => finish('keep-separate'));
      cancel.addEventListener('click', () => finish('cancel'));
      modal.open();
    });
  }

  // 列名変更の前に、このシートの共通保管庫の表示定義を最新化する。戻り値:
  //   { view }                      … 書き込み可能な最新の表示定義
  //   { readOnly: true, message }   … 閲覧専用・競合中（旧シートも変更しない）
  //   { unavailable: true, message }… 移行できない（共通化の確認は省略して旧シートだけ改名）
  async function refreshViewForColumnChange(dbPath) {
    const path = normalizePath(dbPath);
    const bridge = global.GbTopicLiveBridge;
    if (!bridge?.migrateOpenedSheet) return { unavailable: true, message: '共通保管庫に接続していません' };
    const result = await bridge.migrateOpenedSheet(dbPath, { reason: 'column-confirm' });
    if (result?.detail) rememberView(result.detail);
    const view = viewsByPath.get(path) || null;
    if (result?.ok && view && !view.readOnly && checkpointId(view.checkpoint)) return { view };
    // 移行の確定が「競合」（409）で拒否されただけなら、旧シート（正本）は書き込める。
    // 以前はこれも閲覧専用と同じに扱い、列名変更そのものを拒否していた（改名・移動した
    // シートや、行IDが他のシートと重なるシートで列名を一切変えられなかった）。
    const migrationStatus = Number(result?.error?.status || result?.error?.response?.status
      || result?.error?.payload?.status || 0);
    if (result?.ok && result.mode === 'preview' && migrationStatus === 409) {
      viewsByPath.delete(path);
      return { unavailable: true, message: '共通保管庫への移行が他の変更と競合しています' };
    }
    if (result?.ok && (result.mode === 'preview' || view?.readOnly)) {
      return { readOnly: true, message: 'このシートは閲覧専用または他の操作と競合しているため、列名を変更しませんでした' };
    }
    // 失敗した移行の古い表示定義を使い回さない。
    viewsByPath.delete(path);
    const reason = result?.error?.message || result?.error?.payload?.detail || result?.status || '';
    return { unavailable: true, message: reason ? String(reason) : '共通保管庫へ移行できませんでした' };
  }

  function renamedSheetViews(document, oldName, newName, familyId, currentColumn) {
    const views = clone(document.sheetViews || []);
    views.forEach(view => {
      if (!Array.isArray(view.columns)) return;
      view.columns = view.columns.map(raw => {
        const column = typeof raw === 'string'
          ? { ...clone(currentColumn || {}), columnId: raw, name: raw }
          : clone(raw);
        const name = String(column.name || column.label || column.columnId || '');
        if (name !== oldName) return column;
        column.name = newName;
        if (column.label === oldName) column.label = newName;
        if (familyId) {
          if (familyId !== currentColumn?.propertyFamilyId) {
            column.sourcePropertyFamilyId = currentColumn?.propertyFamilyId || '';
          }
          column.propertyFamilyId = familyId;
        }
        return column;
      });
    });
    return views;
  }

  // 直前の移行・列名変更で得た書き込み可能な表示定義をそのまま使う。以前は列名変更のたびに
  // 移行をやり直しており（サーバー往復3回＋全トピックの再移行）、見出しが数秒変わらず、
  // 移行完了の通知でフォルダツリーまで読み直していた。古い checkpoint だった場合は
  // PATCH の競合で検出し、最新の文書へ載せ直す（patchSheetViews の rebase）。
  function cachedViewForColumnChange(dbPath) {
    const view = viewsByPath.get(normalizePath(dbPath)) || null;
    if (view && !view.readOnly && view.document && checkpointId(view.checkpoint)) return { view, cached: true };
    return null;
  }

  function findColumnInView(view, options) {
    const requestedViewId = options.viewId || options.ctx?.currentViewId;
    let current = columnsForDocument(view.document, requestedViewId).find(column => column.name === options.oldName);
    if (!current) {
      for (const sheetView of (view.document.sheetViews || [])) {
        const id = sheetView?.viewId || sheetView?.sheetViewId;
        current = columnsForDocument(view.document, id).find(column => column.name === options.oldName);
        if (current) break;
      }
    }
    return current || null;
  }

  async function renameColumn(options) {
    let refreshed = cachedViewForColumnChange(options.dbPath);
    // 移行後に追加した列（挿入直後の列名入力など）は手元の表示定義にまだ無い。
    // その時だけ移行し直して列の安定IDを得る。
    if (refreshed && !findColumnInView(refreshed.view, options)) refreshed = null;
    if (!refreshed) refreshed = await refreshViewForColumnChange(options.dbPath);
    if (refreshed.readOnly) throw new Error(refreshed.message);
    if (refreshed.unavailable) {
      // 共通保管庫へ移行できないシートでは、共通化の対象（他の場所の同じ列）が存在しない。
      // 以前はここで列名変更そのものを拒否していたため、移行できないシートでは列名を一切
      // 変えられなかった。旧シート（正本）の列名だけを変更する。
      // 利用者向けには結果だけを出す（省略した理由は内部の判定なので記録にだけ残す。2026-11-22 利用者役の探索で
      // 「共通化の確認は省略: unregistered」と内部の用語がステータスバーに出ていた）。
      await options.rename();
      try { global.console?.info?.('[Meldex] 列名変更: 共通保管庫の確認を省略', refreshed.message); } catch (_) { /* 記録できない環境 */ }
      if (typeof global.showStatus === 'function') global.showStatus('列名を変更しました');
      return true;
    }
    const view = refreshed.view;
    const baseCheckpointId = checkpointId(view?.checkpoint);
    if (!view?.document || !baseCheckpointId) {
      throw new Error('列の共通化候補を確認できないため、列名を変更しませんでした');
    }
    // テンプレート適用直後など、画面側の viewId と canonical 側の active view が
    // 一時的にずれていても、同じ文書内の列の安定IDを失わないよう全ビューを探す。
    let current = findColumnInView(view, options);
    // 旧シートには存在するが、移行済みビューの columns へまだ投影されていない列も
    // legacy の型と決定的IDから安全に補完する。
    if (!current) {
      const legacyConfig = view.document.legacySheet?.propertyTypes?.[options.oldName];
      if (legacyConfig) {
        current = global.MeldexTopicPropertyFamily.normalizeColumn({
          ...clone(legacyConfig),
          name: options.oldName,
          columnId: String(legacyConfig.columnId || legacyConfig.propertyId || options.oldName),
          columnType: legacyConfig.columnType || legacyConfig.type || 'text',
          propertyFamilyId: legacyConfig.propertyFamilyId
            || global.MeldexTopicPropertyFamily.legacyPropertyFamilyId(view.document.documentId, options.oldName),
        });
      }
    }
    if (!current) throw new Error('変更する列の型と安定IDを確認できません');
    // 列名の変更では、ほかのシートの同名・同タイプの列との共通化を確認しない（2026-11-20 ユーザー判断）。
    // トピックの共有が無い無関係なシートまで候補になり、よくある列名では改名のたびに確認が出ていた。
    // 列は別の列のまま保ち、共通化はトピックを別のシートへ移す・置く時（移動先の同名列）だけ尋ねる。
    const familyId = current.propertyFamilyId;
    const expectedSheetViews = renamedSheetViews(
      view.document, options.oldName, options.newName, familyId, current,
    );
    const patchMutationId = mutationId('column-rename');
    await options.rename();
    try {
      const result = await global.apiFetch(`/topic-views/${encodeURIComponent(view.document.documentId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, silentError: true,
        body: JSON.stringify({
          baseCheckpointId,
          mutationId: patchMutationId,
          changes: { sheetViews: expectedSheetViews },
        }),
      });
      view.document = clone(result.viewDocument);
      view.checkpoint = clone(result.checkpoint);
      return true;
    } catch (error) {
      // 応答喪失時に無条件でlegacy側を戻すと、保存済みcanonical viewと分裂する。
      // 現在のcheckpointを読み直し、保存済みか未保存かを確定できた場合だけ続行する。
      try {
        const currentSnapshot = await global.apiFetch(
          `/topic-views/${encodeURIComponent(view.document.documentId)}/snapshot`,
          { silentError: true },
        );
        if (JSON.stringify(currentSnapshot?.viewDocument?.sheetViews || [])
            === JSON.stringify(expectedSheetViews)) {
          view.document = clone(currentSnapshot.viewDocument);
          view.checkpoint = clone(currentSnapshot.checkpoint);
          return true;
        }
        if (refreshed.cached && currentSnapshot?.viewDocument
            && checkpointId(currentSnapshot?.checkpoint)
            && checkpointId(currentSnapshot.checkpoint) !== baseCheckpointId) {
          // 手元の表示定義が古かった（他の操作で checkpoint が進んでいた）。旧シートの列名は
          // 変更済みなので、最新の文書に同じ列名変更を載せ直す。列名の付け替えは同じ名前に
          // 対して冪等なので、先の PATCH が実は保存済みだった場合も結果は変わらない。
          const rebasedViews = renamedSheetViews(
            currentSnapshot.viewDocument, options.oldName, options.newName, familyId, current,
          );
          const rebased = await global.apiFetch(`/topic-views/${encodeURIComponent(view.document.documentId)}`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, silentError: true,
            body: JSON.stringify({
              baseCheckpointId: checkpointId(currentSnapshot.checkpoint),
              mutationId: mutationId('column-rename'),
              changes: { sheetViews: rebasedViews },
            }),
          }).catch(() => null);
          if (rebased?.viewDocument) {
            view.document = clone(rebased.viewDocument);
            view.checkpoint = clone(rebased.checkpoint);
            return true;
          }
        }
        if (checkpointId(currentSnapshot?.checkpoint) !== baseCheckpointId) {
          const unknown = new Error('列名変更と列定義の保存結果が競合しています');
          unknown.resultUnknown = true;
          throw unknown;
        }
      } catch (verificationError) {
        if (verificationError?.resultUnknown) throw verificationError;
        const unknown = new Error('列定義の保存結果を確認できません');
        unknown.resultUnknown = true;
        throw unknown;
      }
      try {
        await options.rollback?.();
      } catch (rollbackError) {
        const combined = new Error(
          `列定義と実シートの復元結果を確認できません: ${rollbackError?.message || rollbackError}`,
        );
        combined.resultUnknown = true;
        throw combined;
      }
      throw error;
    }
  }

  async function columnBindings(record, targetDocument, targetViewId) {
    if (!record || targetDocument?.defaultSurface !== 'sheet') return [];
    const columns = columnsForDocument(targetDocument, targetViewId);
    const values = Object.values(record.propertyValuesByFamilyId || {});
    const bindings = [];
    const boundTargets = new Set();
    for (const value of values) {
      if (columns.some(column => column.propertyFamilyId === value.propertyFamilyId)) continue;
      const sourceColumn = {
        columnId: value.propertyFamilyId, propertyFamilyId: value.propertyFamilyId,
        name: value.displayName || value.propertyFamilyId, columnType: value.columnType,
        typeConfig: value.typeConfig || {},
      };
      const candidates = columns.filter(column => !boundTargets.has(column.propertyFamilyId)
        && column.normalizedName
        === global.MeldexTopicPropertyFamily.normalizeColumn(sourceColumn).normalizedName
        && global.MeldexTopicPropertyFamily.compatibleTypes(sourceColumn, column));
      if (!candidates.length) continue;
      const choice = await bindingDialog(value, candidates);
      if (choice.decision === 'cancel') return null;
      if (choice.decision !== 'commonize') continue;
      const targetColumn = candidates.find(candidate => (candidate.propertyFamilyId || candidate.columnId) === choice.candidateId);
      bindings.push({
        sourcePropertyFamilyId: value.propertyFamilyId,
        targetPropertyFamilyId: targetColumn.propertyFamilyId,
        sourceColumn, targetColumn, confirmed: true,
      });
      boundTargets.add(targetColumn.propertyFamilyId);
    }
    return bindings;
  }

  function requireCurrent(current) {
    if (!current()) throw new Error('保存先が変わりました。元の保存先で配置を再確認してください');
  }

  // 完了済みID・通信中の再試行も接続先をまたいで共有しない。
  let connection;
  function placementConnection() {
    if (connection?.current()) return connection;
    const current = global.GbTopicLiveBridge?.storageGuard?.() || (() => true);
    const client = global.MeldexTopicPlacement?.createClient?.({
      isOnline: () => global.navigator?.onLine !== false,
      prepare: payload => global.apiFetch('/topic-placements/prepare', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), silentError: true,
      }),
      commit: payload => {
        requireCurrent(current);
        return global.apiFetch('/topic-placements/commit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload), silentError: true,
        });
      },
    });
    connection = { current, client };
    return connection;
  }

  async function refreshView(documentId, path, sourceId, options) {
    if (!documentId || typeof global.apiFetch !== 'function') return null;
    const current = placementConnection().current;
    const key = normalizePath(path);
    const request = global.apiFetch(
      `/topic-views/${encodeURIComponent(documentId)}/snapshot`, { silentError: true },
    );
    refreshing.set(key, request);
    let snapshot;
    try {
      snapshot = await request;
      requireCurrent(current);
      if (refreshing.get(key) !== request) return null;
      if (snapshot?.viewDocument?.documentId !== documentId) throw new Error('配置先が変更されています');
    } finally {
      if (refreshing.get(key) === request) refreshing.delete(key);
    }
    const previous = viewsByPath.get(normalizePath(path));
    const detail = {
      sourceId: String(sourceId || previous?.sourceId || ''),
      dbPath: path,
      legacyPath: path,
      archiveRelativePath: previous?.archiveRelativePath || '',
      viewDocument: snapshot.viewDocument,
      checkpoint: snapshot.checkpoint,
      topicRecords: (snapshot.topics || []).map(item => item?.record && ({
        ...item.record, topicRef: item.topicRef,
      })).filter(Boolean),
      readOnly: snapshot.readOnly === true,
      authoritativePlacements: options?.authoritativePlacements === true,
    };
    global.dispatchEvent?.(new CustomEvent('meldex:topic-records-updated', { detail }));
    const board = liveBoardState();
    if (detail.authoritativePlacements && !detail.readOnly
        && board && normalizePath(board.path) === normalizePath(path) && !board.editing && !board.dirty) {
      // 共通の配置が確定した結果を、開いている旧ボードの保存形式にも反映する。
      // 通常の遅延読込では、未反映の手元のカードを消さない。
      global.bdDirty?.();
      global.clearTimeout?.(global._bdTimer);
      global._bdTimer = null;
      if (typeof global.bdSave === 'function' && await global.bdSave() === false) {
        throw new Error('共通トピックの配置は保存しましたが、ボードの表示を保存できません');
      }
    }
    return detail;
  }

  function uniqueRefreshTargets(items) {
    return (items || []).filter((item, index, rows) => item?.documentId && item?.path
      && rows.findIndex(other => String(other?.documentId || '') === String(item.documentId)) === index);
  }

  async function refreshAffectedViews(items, options) {
    const settings = options || {};
    const sameStorage = placementConnection().current;
    const targets = uniqueRefreshTargets(items).map(item => ({ ...item,
      authoritativePlacements: item.authoritativePlacements === true
        || String(settings.reason || '').startsWith('topic-placement-') }));
    const settled = await Promise.allSettled(targets.map(item => refreshView(
      item.documentId, item.path, item.sourceId, item,
    )));
    const failures = settled.map((result, index) => result.status === 'rejected' && ({
      target: clone(targets[index]),
      message: String(result.reason?.message || result.reason || '再読込に失敗しました'),
    })).filter(Boolean);
    if (!sameStorage()) return { ok: false, state: 'superseded' };
    if (settings.broadcast !== false) {
      targets.forEach(item => placementChannel?.postMessage({ kind: 'refresh-topic-view', ...item }));
    }
    if (!failures.length) return { ok: true, targets: clone(targets), failures: [] };
    const retryId = mutationId('topic-refresh');
    failedRefreshes.set(retryId, { targets: clone(targets), sameStorage });
    const detail = {
      retryId, reason: String(settings.reason || 'topic-refresh'),
      failures: clone(failures), targets: clone(targets), saved: settings.saved === true,
    };
    global.dispatchEvent?.(new CustomEvent('meldex:topic-placement-refresh-failed', { detail }));
    if (settings.notify !== false) {
      const prefix = settings.saved === true ? '保存は完了しましたが、' : '';
      global.showStatus?.(`${prefix}${failures.length}画面を更新できませんでした。更新ボタンまたは再試行で最新状態を取得してください`, true);
    }
    return { ok: false, retryId, targets: clone(targets), failures };
  }

  async function retryRefresh(retryId) {
    const retry = failedRefreshes.get(String(retryId || ''));
    if (!retry?.sameStorage()) return { ok: false, state: 'missing' };
    const { targets } = retry;
    const result = await refreshAffectedViews(targets, {
      reason: 'topic-refresh-retry', saved: true, broadcast: true,
    });
    if (result.ok) {
      failedRefreshes.delete(String(retryId));
      global.showStatus?.('保存済みのトピック表示を更新しました');
    }
    return result;
  }

  async function updateProjectedValue(valueRef, updates) {
    const ref = valueRef?.topicRef;
    const task = () => updateProjectedValueNow(valueRef, updates);
    if (ref?.sourceId && ref?.topicId && typeof global._dbQueueEntryMutation === 'function') {
      return global._dbQueueEntryMutation(`topic:${ref.sourceId}/${ref.topicId}`, valueRef._topicDbPath, task);
    }
    return task();
  }

  function projectSheetSnapshot(dbPath, pivotData, detail) {
    const view = rememberView({ ...detail, dbPath }, { cache: false });
    return view ? projectSheetPivot(dbPath, pivotData, null, view) : pivotData;
  }

  function emptyProjectedValue(dbPath, entity, columnName) {
    const view = viewsByPath.get(normalizePath(dbPath));
    if (!view || !entity?._topicCanonicalOnly || !entity.topicRef) return null;
    const column = columnsForDocument(view.document, entity._topicViewId).find(item => String(item.name || item.columnId || '') === columnName);
    const placement = (view.document.placements || []).find(item => item.placementId === entity._topicPlacementId);
    const record = (view.records || []).find(item => recordKey(item, view.sourceId) === topicKey(entity.topicRef));
    if (!column || !placement || !record) throw new Error('この列の共有列IDを確認できません');
    return { topicRef: clone(entity.topicRef), _topicCanonicalOnly: true, _topicDbPath: normalizePath(dbPath),
      _topicReadOnly: entity._topicReadOnly, _topicPropertyFamilyId: effectivePropertyFamilyId(record, placement, column),
      _topicColumnId: column.columnId, _topicColumnName: columnName, property: columnName,
      _topicColumnType: column.columnType || column.type || 'text' };
  }

  async function updateProjectedValueNow(valueRef, updates) {
    const ref = valueRef?.topicRef;
    const dbPath = normalizePath(valueRef?._topicDbPath);
    const view = viewsByPath.get(dbPath);
    if (!ref?.sourceId || !ref?.topicId || !view) {
      throw new Error('リンク複製したトピックの保存先を確認できません');
    }
    if (valueRef?._topicReadOnly === true || view.readOnly === true) {
      throw new Error('このトピック表示は読み取り専用です');
    }
    const loaded = await global.apiFetch(
      `/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`,
      { silentError: true },
    );
    const record = loaded.topic;
    const familyId = String(valueRef._topicPropertyFamilyId || '');
    if (!familyId) throw new Error('この列の共有列IDを確認できません');
    const typed = clone(record.propertyValuesByFamilyId || {});
    if (Object.prototype.hasOwnProperty.call(updates || {}, '_expected_value')
      && JSON.stringify(typed[familyId]?.value) !== JSON.stringify(updates._expected_value)) {
      throw new Error('場所の値が変更されています。シートを再読込してから編集してください');
    }
    const order = [...(record.propertyValueOrder || [])];
    const properties = clone(record.properties || {});
    const columnName = String(valueRef.property || valueRef._topicColumnName || valueRef._topicColumnId || '');
    let nextValue = updates?.new_value !== undefined ? updates.new_value : valueRef.value;
    const candidateList = valueRef._topicCandidateList === true;
    if (updates?._append_candidate) {
      const stored = typed[familyId]?.value;
      if (stored !== undefined && !Array.isArray(stored)) throw new Error('列の保存形式が変わりました。シートを再読込してください');
      nextValue = [...clone(stored || []), clone(updates._append_candidate)];
    }
    if (candidateList) {
      const stored = typed[familyId]?.value;
      const identity = valueRef.candidate_id || valueRef._topicCandidateOriginal?.candidate_id;
      const matched = Array.isArray(stored) && identity
        ? stored.map((candidate, index) => candidate?.candidate_id === identity ? index : -1).filter(index => index >= 0) : [];
      const index = identity ? matched.length === 1 ? matched[0] : -1 : valueRef.candidate_index;
      if (!Array.isArray(stored) || !Number.isInteger(index) || !stored[index]
          || JSON.stringify(stored[index]) !== JSON.stringify(valueRef._topicCandidateOriginal)) {
        throw new Error('候補値が更新されています。シートを再読込してから編集してください');
      }
      nextValue = clone(stored);
      if (updates?._delete) nextValue.splice(index, 1);
      else {
        const candidate = nextValue[index];
        if (updates?.new_value !== undefined) {
          candidate.value = clone(updates.new_value);
          if (updates?.new_rich_html === undefined) delete candidate.rich_html;
        }
        for (const field of ['status', 'note']) {
          const update = updates?.['new_' + field] ?? updates?.[field];
          if (update !== undefined && update !== null) candidate[field] = clone(update);
        }
        if (updates?.new_rich_html !== undefined) {
          if (updates.new_rich_html) candidate.rich_html = updates.new_rich_html;
          else delete candidate.rich_html;
        }
        if (updates?.new_link !== undefined) {
          if (updates.new_link && typeof updates.new_link === 'object') candidate.link = clone(updates.new_link);
          else delete candidate.link;
        }
      }
    }
    if (updates?._delete && (!candidateList || !nextValue.length)) {
      delete typed[familyId];
      delete properties[columnName];
      const index = order.indexOf(familyId);
      if (index >= 0) order.splice(index, 1);
    } else {
      typed[familyId] = {
        ...(typed[familyId] || {}), propertyFamilyId: familyId,
        displayName: columnName, columnType: valueRef._topicColumnType || 'text',
        typeConfig: clone(typed[familyId]?.typeConfig || {}), value: clone(nextValue),
        origins: clone(typed[familyId]?.origins || [{
          sourceId: ref.sourceId, documentId: view.document.documentId,
          columnId: valueRef._topicColumnId || columnName, columnName,
        }]),
        revision: Number(typed[familyId]?.revision || 0) + 1,
      };
      properties[columnName] = clone(nextValue);
      if (!order.includes(familyId)) order.push(familyId);
    }
    const saved = await global.apiFetch(
      `/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`,
      {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, silentError: true,
        body: JSON.stringify({ mutationId: mutationId('topic-value'), baseRevision: record.revision,
          changes: { propertyValuesByFamilyId: typed, propertyValueOrder: order, properties } }),
      },
    );
    if (candidateList && !updates?._delete) {
      const identity = valueRef.candidate_id || valueRef._topicCandidateOriginal?.candidate_id;
      if (identity) valueRef.candidate_index = nextValue.findIndex(candidate => candidate?.candidate_id === identity);
      valueRef._topicCandidateOriginal = clone(nextValue[valueRef.candidate_index]);
    }
    const affected = [];
    for (const [path, cached] of viewsByPath.entries()) {
      if (!(cached.document?.placements || []).some(item => topicKey(item.topicRef) === topicKey(ref))) continue;
      affected.push({ documentId: cached.document.documentId, path, sourceId: cached.sourceId });
    }
    const refresh = await refreshAffectedViews(affected, {
      reason: 'topic-value-updated', saved: true,
    });
    return { ...saved, revision: saved?.record?.revision, refresh };
  }

  async function renameProjectedTopic(entity, title) {
    const ref = entity?.topicRef;
    if (!ref?.sourceId || !ref?.topicId) throw new Error('トピックIDを確認できません');
    const view = viewsByPath.get(normalizePath(entity?._topicDbPath));
    if (entity?._topicReadOnly === true || view?.readOnly === true) {
      throw new Error('このトピック表示は読み取り専用です');
    }
    const loaded = await global.apiFetch(
      `/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`,
      { silentError: true },
    );
    const saved = await global.apiFetch(
      `/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, silentError: true,
        body: JSON.stringify({ mutationId: mutationId('topic-title'),
          baseRevision: loaded.topic.revision, changes: { title } }) },
    );
    const affected = [];
    for (const [path, cached] of viewsByPath.entries()) {
      if ((cached.document?.placements || []).some(item => topicKey(item.topicRef) === topicKey(ref))) {
        affected.push({ documentId: cached.document.documentId, path, sourceId: cached.sourceId });
      }
    }
    const refresh = await refreshAffectedViews(affected, {
      reason: 'topic-title-updated', saved: true,
    });
    return { ...saved, refresh };
  }

  async function updateProjectedBoardText(node, text) {
    const ref = node?.topicRef;
    const task = () => updateProjectedBoardTextNow(node, text);
    if (ref?.sourceId && ref?.topicId && typeof global._dbQueueEntryMutation === 'function') {
      return global._dbQueueEntryMutation(`topic:${ref.sourceId}/${ref.topicId}`, liveBoardState()?.path || '', task);
    }
    return task();
  }

  async function updateProjectedBoardTextNow(node, text) {
    const ref = node?.topicRef;
    if (!ref?.sourceId || !ref?.topicId) throw new Error('トピックIDを確認できません');
    if (node?._topicReadOnly === true) throw new Error('このトピック表示は読み取り専用です');
    const loaded = await global.apiFetch(
      `/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`,
      { silentError: true },
    );
    const [title, ...noteLines] = String(text || '').split('\n');
    const saved = await global.apiFetch(
      `/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, silentError: true,
        body: JSON.stringify({ mutationId: mutationId('topic-board-text'),
          baseRevision: loaded.topic.revision, changes: { title, note: noteLines.join('\n') } }) },
    );
    const affected = [];
    for (const [path, cached] of viewsByPath.entries()) {
      if ((cached.document?.placements || []).some(item => topicKey(item.topicRef) === topicKey(ref))) {
        affected.push({ documentId: cached.document.documentId, path, sourceId: cached.sourceId });
      }
    }
    const refresh = await refreshAffectedViews(affected, {
      reason: 'topic-board-text-updated', saved: true,
    });
    return { ...saved, refresh };
  }

  placementChannel && (placementChannel.onmessage = event => {
    const detail = event?.data;
    if (detail?.kind === 'refresh-topic-view' && detail.documentId && detail.path) {
      void refreshAffectedViews([detail], {
        reason: 'cross-window-topic-refresh', saved: true, broadcast: false,
      });
    }
  });

  async function execute(source, operation, explicitTarget, options) {
    const executeOptions = options || {};
    const { current: sameStorage, client } = placementConnection();
    if (!client || !source?.topicRef
        || (['move', 'detach'].includes(operation) && !source?.placement)) {
      throw new Error('このトピックの配置情報を確認できません');
    }
    let target = explicitTarget || null;
    if (!target && ['move', 'link-duplicate'].includes(operation)) {
      // 選択画面は保存の待機で塞がない。選択後に元のトピックを改めて検証する。
      target = await pickTarget(sameStorage);
      requireCurrent(sameStorage);
      if (!target) return { ok: false, state: 'cancelled' };
    }
    if (source.surface === 'board' && global.GbTopicLiveBridge?.flushOpenedSheet
        && !(source._savedSnapshotVerified && normalizePath(liveBoardState()?.path) !== normalizePath(source.path))) {
      const board = liveBoardState();
      if (!board || normalizePath(board.path) !== normalizePath(source.path)) {
        throw new Error('元のボードを表示してから操作してください');
      }
      global.MeldexBoardTopicIntegration?.commitPendingEdits?.(board);
      const openSeq = board._openSeq;
      let flushed;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (normalizePath(board.path) !== normalizePath(source.path) || board._openSeq !== openSeq || board.editing) {
          throw new Error('操作中にボードの表示が変わったため、変更しませんでした');
        }
        const pending = global.bdWaitPendingNodeTextWrites?.(board.nodes);
        if (pending && await pending === false) throw new Error('トピックの保存を完了できません');
        requireCurrent(sameStorage);
        if (board.dirty && await global.bdSave?.() !== true) throw new Error('ボードの保存を完了できません');
        requireCurrent(sameStorage);
        flushed = await global.GbTopicLiveBridge.flushOpenedSheet(source.path, { owner: board });
        requireCurrent(sameStorage);
        if (flushed.status !== 'superseded') break;
      }
      if (!flushed.ok || flushed.mode !== 'commit') {
        throw new Error('最新のボードを確認できないため操作を中止しました: ' + (flushed.error?.message || flushed.status || flushed.mode));
      }
      const current = viewsByPath.get(normalizePath(source.path));
      let record = current?.records.find(item => recordKey(item, current.sourceId) === topicKey(source.topicRef));
      const placement = current?.document?.placements?.find(item =>
        item.placementId === source.placement?.placementId && topicKey(item.topicRef) === topicKey(source.topicRef));
      if (!placement && !['move', 'detach'].includes(operation)) {
        const loaded = await global.apiFetch(`/topic-stores/${encodeURIComponent(source.topicRef.sourceId)}/topics/${encodeURIComponent(source.topicRef.topicId)}`, { silentError: true });
        record = loaded?.topic || loaded?.record || loaded;
      }
      if (!record || (['move', 'detach'].includes(operation) && !placement)) throw new Error('トピックの配置が変更されています');
      source = { ...source, record, placement, document: current.document,
        revision: checkpointId(current.checkpoint), readOnly: current.readOnly };
    }
    // 元のフォルダ形式のシートの行を確かめるのは、そのトピックが生まれたシート（originDocumentId）で操作する時だけ。
    // リンク複製で別のシートに置いたトピックは、そのシートのフォルダに元の行が無いので「元のトピックが変更されています」で
    // 止まり、取り消し（この場所から外す）もできなかった（M-014 第3段階 links で発見）。
    const originHere = !source.record?.originDocumentId
      || String(source.record.originDocumentId) === String(source.placement?.documentId || source.document?.documentId || '');
    if (source.placement?.surface === 'sheet' && source.record?.legacyPath && originHere
        && !source.record.createdByPlacementMutationId && global.GbTopicLiveBridge?.flushOpenedSheet) {
      const previousView = viewsByPath.get(normalizePath(source.path));
      if (previousView && (!viewStorage.get(previousView)()
          || previousView.document.documentId !== source.placement.documentId)) {
        throw new Error('元のシートが変更されています');
      }
      if (await global.waitForPendingDbValueMutations?.(source.path) === false) {
        throw new Error('保存が続いているため、トピックの操作を中止しました');
      }
      if (previousView?.relativePath && previousView.relativePath !== normalizePath(source.path)) {
        if (await global.waitForPendingDbValueMutations?.(previousView.relativePath) === false) {
          throw new Error('保存が続いているため、トピックの操作を中止しました');
        }
      }
      requireCurrent(sameStorage);
      const flushed = await global.GbTopicLiveBridge.flushOpenedSheet(source.path, {
        expectedSourceId: previousView?.sourceId || source.topicRef.sourceId,
      });
      requireCurrent(sameStorage);
      if (!flushed.ok || flushed.mode !== 'commit') {
        throw new Error('最新の保存内容を確認できないため、トピックの操作を中止しました: ' + (flushed.error?.message || flushed.status || flushed.mode));
      }
      const current = viewsByPath.get(normalizePath(source.path));
      const record = current?.records.find(item => recordKey(item, current.sourceId) === topicKey(source.topicRef));
      const placement = current?.document?.placements?.find(item =>
        item.placementId === source.placement.placementId && topicKey(item.topicRef) === topicKey(source.topicRef));
      if (!record || !placement || current.document.documentId !== source.placement.documentId
          || placement.viewId !== source.placement.viewId) throw new Error('トピックの配置が変更されています');
      const pivot = await global.apiFetch(`/pivot?path=${encodeURIComponent(source.path)}`, { silentError: true });
      if (pivot?.new_format === true && !Object.values(pivot.entities || {}).some(entity => matchesLegacyEntry(current, record, entity))) {
        throw new Error('元のトピックが変更されています');
      }
      source = { ...source, record, placement, document: current.document,
        revision: checkpointId(current.checkpoint), readOnly: current.readOnly };
    }
    if (source.readOnly === true) throw new Error('このトピック表示は読み取り専用です');
    if (operation === 'duplicate' && !target) {
      target = {
        documentId: source.placement.documentId, viewId: source.placement.viewId,
        surface: source.placement.surface, revision: source.revision, document: source.document,
        path: source.path, label: source.label,
      };
    } else if (!target && operation !== 'detach') {
      target = await pickTarget(sameStorage);
      requireCurrent(sameStorage);
      if (!target) return { ok: false, state: 'cancelled' };
    }
    if (target?.documentId === source.document?.documentId) {
      target = { ...target, revision: source.revision, document: source.document };
    }
    else if (target?.surface === 'board' && source.surface !== 'board'
        && global.GbTopicLiveBridge?.flushOpenedSheet) {
      // 配置先が開いているボードなら、保存後に予約された裏の共通化を先に済ませてから版を読み直す。
      // 済ませないと、読んだ版と確定の間に共通化が版を進め、配置が「版が変わった」で失敗する。
      const board = liveBoardState();
      if (board && !board.editing && normalizePath(board.path) === normalizePath(target.path)) {
        if (board.dirty && await global.bdSave?.() !== true) throw new Error('ボードの保存を完了できません');
        requireCurrent(sameStorage);
        const flushed = await global.GbTopicLiveBridge.flushOpenedSheet(board.path, { owner: board });
        requireCurrent(sameStorage);
        if (flushed?.ok) {
          const snapshot = await fetchView(target.documentId);
          requireCurrent(sameStorage);
          if (snapshot?.viewDocument?.documentId === target.documentId) {
            target = { ...target, revision: checkpointId(snapshot.checkpoint), document: snapshot.viewDocument };
          }
        }
      }
    }
    const bindings = operation === 'detach' ? []
      : Array.isArray(executeOptions.columnBindings) ? clone(executeOptions.columnBindings)
        : await columnBindings(source.record, target.document, target.viewId);
    if (bindings === null) return { ok: false, state: 'cancelled' };
    if (target) target.columnBindings = clone(bindings);
    const baseRevisions = {};
    if (source.placement?.documentId) baseRevisions[source.placement.documentId] = source.revision;
    if (target) baseRevisions[target.documentId] = target.revision;
    const request = {
      operation, operationId: executeOptions.operationId || mutationId(operation), topicRef: source.topicRef,
      sourcePlacement: ['move', 'detach'].includes(operation) ? source.placement : null,
      target: target ? { documentId: target.documentId, viewId: target.viewId,
        surface: target.surface, position: clone(target.position || null) } : null,
      columnBindings: bindings, baseRevisions,
    };
    if (operation === 'detach') {
      const usage = await global.apiFetch(`/topics/${encodeURIComponent(source.topicRef.sourceId)}/${encodeURIComponent(source.topicRef.topicId)}/usages`, { silentError: true });
      const count = (usage?.usages || []).filter(item => item.kind === 'placement').length;
      request.currentPlacementCount = count;
      if (count <= 1 && executeOptions.allowOrphan !== true) {
        const confirmed = await global.cfConfirm?.('最後の登録先から外すと、トピックはどこにも表示されなくなります。続行しますか？');
        if (!confirmed) return { ok: false, state: 'cancelled' };
        request.allowOrphan = true;
      } else if (count <= 1) {
        request.allowOrphan = true;
      }
    }
    requireCurrent(sameStorage);
    const result = await client.execute(request);
    requireCurrent(sameStorage);
    if (!result.ok) {
      global.showStatus?.(result.message || 'トピックの配置を変更できませんでした', true);
      return result;
    }
    if (result.noOp === true) {
      global.showStatus?.(`${source.label}は既にこの場所へ登録されています`);
      return result;
    }
    const refreshTargets = [
      ...(source.placement?.documentId ? [{ documentId: source.placement.documentId, path: source.path,
        sourceId: source.topicRef.sourceId }] : []),
      ...(target ? [{ documentId: target.documentId, path: target.path,
        sourceId: target.sourceId || source.topicRef.sourceId }] : []),
    ].filter((item, index, items) => item.documentId && item.path
      && items.findIndex(other => other.documentId === item.documentId) === index);
    const label = ({ move: '移動', 'link-duplicate': '別の場所にも配置', duplicate: '複製', detach: 'この場所から外す' })[operation];
    const refresh = await refreshAffectedViews(refreshTargets, {
      reason: `topic-placement-${operation}`, saved: true,
    });
    requireCurrent(sameStorage);
    if (refresh.ok) global.showStatus?.(`${source.label}を${label}しました`);
    if (!executeOptions.skipHistory) {
      global.dispatchEvent?.(new CustomEvent('meldex:topic-placement-committed', {
        detail: { operation, source: clone(source), target: clone(target), result: clone(result) },
      }));
    }
    return { ...result, refresh };
  }

  function usageTarget(row) {
    const target = row?.target || row?.location || {};
    const path = row?.kind === 'placement'
      ? (target.sourceQualifiedPath || target.legacyPath || target.relativePath || target.path || target.href)
      : (target.href || target.legacyPath || target.relativePath || target.path);
    const href = String(path || '').trim();
    if (!href || /[\u0000-\u001f\u007f]/.test(href)) return null;
    const scheme = href.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase() || '';
    if (scheme && !['http', 'https', 'mailto', 'source'].includes(scheme)) return null;
    const router = global.GBLinkRouter;
    if (typeof router?.resolve !== 'function') return null;
    const resolved = router.resolve(href, {
      label: row?.label, linkType: target.linkType || (row?.kind === 'placement' ? target.surface : ''),
    });
    return resolved?.recognized !== false && resolved?.type !== 'unsupported' ? resolved : null;
  }

  function usageCanOpen(row) {
    return typeof global.openLink === 'function' && !!usageTarget(row);
  }

  function openUsage(row) {
    const resolved = usageTarget(row);
    if (resolved && typeof global.openLink === 'function') {
      return global.openLink(resolved.path,
        row?.label || resolved.label || String(resolved.path).split(/[\\/]/).pop(),
        { linkType: resolved.type });
    }
    global.showStatus?.('登録先のファイルを現在のソースで確認できません', true);
    return false;
  }

  async function showDetail(source) {
    if (!source?.topicRef || !global.MeldexTopicDetail?.mount) throw new Error('トピック詳細を開けません');
    const ref = source.topicRef;
    const [topic, usage] = await Promise.all([
      global.apiFetch(`/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`, { silentError: true }),
      global.apiFetch(`/topics/${encodeURIComponent(ref.sourceId)}/${encodeURIComponent(ref.topicId)}/usages`, { silentError: true }),
    ]);
    const record = topic?.topic || topic?.record || topic;
    const body = document.createElement('div');
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'gb-btn'; close.textContent = '閉じる';
    const modal = global.GBUI.createModal({
      id: 'topic-detail-dialog', title: record?.title || source.label || 'トピック詳細',
      body, footer: [close], variant: 'mobile-sheet',
    });
    close.addEventListener('click', () => modal.close('close'));
    global.MeldexTopicDetail.mount(body, {
      topicRef: ref, ...clone(record), currentColumns: columnsForDocument(
        source.document, source.placement?.viewId,
      ),
      usageIndex: { topicRef: ref, revision: 0, partial: usage?.coverage !== 'complete',
        usages: (usage?.usages || []).map(item => ({ ...item,
          available: item.available !== false && usageCanOpen(item) })) },
    }, {
      onOpenUsage: openUsage,
      readOnly: source.readOnly === true,
      sourceFolder: global.MeldexAutoTagSourceFolder?.(source.path) || '',
      onUpdateValue: async (row, nextValue) => updateProjectedValue({
        candidate_index: row.candidate_index,
        _topicCandidateList: row._topicCandidateList,
        _topicCandidateOriginal: clone(row._topicCandidateOriginal),
        topicRef: ref,
        _topicDbPath: source.path,
        _topicPropertyFamilyId: row.id,
        _topicColumnName: row.label,
        _topicColumnType: row.type,
        property: row.label,
        value: row.value,
      }, { new_value: nextValue }),
    });
    modal.open();
  }

  function menuItems(source) {
    if (!source) return [];
    const invoke = (operation, target) => execute(source, operation, target).catch(error => {
      global.showStatus?.(String(error?.message || error), true);
    });
    return [
      { icon: 'move', label: '移動...', action: () => invoke('move') },
      { icon: 'copy', label: '同じトピックを別の場所にも配置…', action: () => invoke('link-duplicate') },
      { icon: 'copyPlus', label: '複製', action: () => invoke('duplicate') },
      { icon: 'unlink', label: 'この場所から外す', action: () => invoke('detach') },
      { icon: 'list', label: 'トピック詳細', action: () => showDetail(source).catch(error => global.showStatus?.(String(error?.message || error), true)) },
    ];
  }

  function transferSource(source) {
    return {
      topicRef: clone(source.topicRef),
      documentId: String(source.placement?.documentId || ''),
      placementId: String(source.placement?.placementId || ''),
      viewId: String(source.placement?.viewId || ''),
      surface: String(source.placement?.surface || source.surface || ''),
      baseRevision: String(source.revision || ''),
      path: normalizePath(source.path),
      label: String(source.label || 'トピック').slice(0, 256),
      ...(source.pendingSave ? { pendingSave: true } : {}),
    };
  }

  async function resolveTransferredSource(value) {
    if (value?.surface === 'board' && value?.pendingSave) {
      throw new Error('元のボードの保存中です。保存が完了してからドラッグしてください');
    }
    const ref = value?.topicRef;
    const documentId = String(value?.documentId || '');
    if (!ref?.sourceId || !ref?.topicId || !documentId) {
      throw new Error('ドラッグ元のトピックIDを確認できません');
    }
    const snapshot = await global.apiFetch(
      `/topic-views/${encodeURIComponent(documentId)}/snapshot`, { silentError: true },
    );
    const revision = checkpointId(snapshot?.checkpoint);
    if (String(value.baseRevision || '') !== revision) {
      const error = new Error('ドラッグ開始後に元のシートまたはボードが更新されました');
      error.status = 409;
      throw error;
    }
    if (snapshot?.readOnly) throw new Error('ドラッグ元は読み取り専用です');
    const placement = (snapshot?.viewDocument?.placements || []).find(item => (
      String(item?.placementId || '') === String(value.placementId || '')
      && topicKey(item?.topicRef) === topicKey(ref)
    ));
    if (!placement) throw new Error('ドラッグ元の登録が現在の保存内容と一致しません');
    const loaded = await global.apiFetch(
      `/topic-stores/${encodeURIComponent(ref.sourceId)}/topics/${encodeURIComponent(ref.topicId)}`,
      { silentError: true },
    );
    return {
      topicRef: clone(ref), placement: clone(placement),
      record: clone(loaded?.topic || loaded?.record || loaded),
      path: normalizePath(value.path), document: clone(snapshot.viewDocument), revision,
      label: String(value.label || loaded?.topic?.title || 'トピック'),
      surface: String(placement.surface || value.surface || ''), readOnly: false,
      _savedSnapshotVerified: true,
    };
  }

  function sheetRowContext(row) {
    // 行チェックと表の dragstart は tbody の選択を使う。外側のエディタの選択とは異なることがある。
    const table = row.closest?.('tbody')?._meldexCtx;
    return table && !table.destroyed ? table : global._dbPaneContextFromEvent?.(row) || global.state;
  }

  function sourceFromElement(element) {
    const boardCard = element?.closest?.('.bd-node');
    if (boardCard) {
      const context = boardContextForElement(boardCard);
      const node = context.boardState?.nodes?.find(
        item => String(item.id) === String(boardCard.dataset.cardId),
      );
      return node ? boardSource(node, context.boardState, context.path) : null;
    }
    const treeNode = element?.closest?.('.tree-node')?._nodeData;
    if (treeNode?.type === 'entity') return treeSource(treeNode);
    const row = element?.closest?.('[data-entity-name]');
    if (row) {
      const entityName = row.dataset.entityName;
      const paneState = sheetRowContext(row);
      return sheetSource(
        paneState?.dbPath || global.state?.currentDbPath, entityName,
        paneState?.pivotData?.entities?.[entityName], paneState?.currentViewId,
      );
    }
    return null;
  }

  function sourcesFromElement(element) {
    const boardCard = element?.closest?.('.bd-node');
    if (boardCard) {
      const context = boardContextForElement(boardCard);
      const node = context.boardState?.nodes?.find(
        item => String(item.id) === String(boardCard.dataset.cardId),
      );
      if (!node) return { sources: [], selectionCount: 0 };
      const selected = context.boardState?.selected;
      const group = selected instanceof Set && selected.has(node.id) && selected.size > 1;
      const nodes = group ? (context.boardState.nodes || []).filter(item => selected.has(item.id)) : [node];
      return {
        sources: nodes.map(item => boardSource(item, context.boardState, context.path)).filter(Boolean),
        selectionCount: group ? selected.size : 1,
      };
    }
    const row = element?.closest?.('[data-entity-name]');
    if (row) {
      const paneState = sheetRowContext(row);
      const entityName = row.dataset.entityName;
      const selected = paneState?._selectedEntities;
      const names = selected instanceof Set && selected.has(entityName) && selected.size > 1
        ? [...selected] : [entityName];
      return {
        sources: names.map(name => sheetSource(
          paneState?.dbPath || global.state?.currentDbPath, name,
          paneState?.pivotData?.entities?.[name], paneState?.currentViewId,
        )).filter(Boolean),
        selectionCount: names.length,
      };
    }
    const source = sourceFromElement(element);
    if (!source) return { sources: [], selectionCount: 0 };
    // document の捕捉はツリー行の dragstart より先。未選択行をつかむと行側で単一選択に
    // 切り替わる。選択済みなら、配置を持たない項目や仮想化で画面外の選択も件数に残す。
    const treeNode = element?.closest?.('.tree-node');
    let selectionCount = 1;
    if (treeNode && typeof treeSelection !== 'undefined' && treeSelection.has(treeNode)) {
      const paths = typeof _captureTreeClickSelection === 'function' ? _captureTreeClickSelection().paths : [];
      selectionCount = Math.max(treeSelection.items.size, paths.length, 1);
    }
    return { sources: [source], selectionCount };
  }

  async function targetFromDrop(element) {
    const treeNode = element?.closest?.('.tree-node')?._nodeData;
    if (treeNode && ['database', 'board'].includes(treeNode.type)) return registeredTarget(treeNode);
    const subpanel = element?.closest?.('.gb-subpanel');
    if (subpanel) {
      const current = global.GBSubPanel?.getCurrentTarget?.();
      const sheetTypes = new Set(['database', 'pivot', 'gallery', 'blog', 'kanban', 'timeline',
        'calendar', 'tasks', 'shifts', 'chart', 'graph']);
      const type = current?.type === 'board' ? 'board'
        : (sheetTypes.has(current?.type) ? 'database' : '');
      if (type && current?.path) {
        return registeredTarget({ path: current.path, name: current.label, type },
          current.state?.currentViewId || current.state?.activeBoardViewId || '');
      }
    }
    const pane = element?.closest?.('.gb-pane');
    const tab = pane?.dataset?.paneId ? activePaneTab(pane.dataset.paneId) : null;
    if (tab && ['database', 'board'].includes(tab.type)) {
      const paneState = global.getPaneContext?.(pane.dataset.paneId);
      const boardContext = tab.type === 'board' ? boardContextForElement(element) : null;
      const preferredViewId = tab.viewId || tab.currentViewId || paneState?.currentViewId
        || boardContext?.boardState?.activeBoardViewId || '';
      const result = await registeredTarget(
        { path: tab.path, name: tab.label, type: tab.type }, preferredViewId,
      );
      if (tab.type === 'board') result._dropCanvas = boardContext?.canvas;
      return result;
    }
    return null;
  }

  // gb-dnd.js の MeldexDnD は window のプロパティではない（最上位の const）。以前は global.MeldexDnD を見ていたため
  // トピックのドラッグが始まらず、シート・ボードへの配置ドロップが一度も動いていなかった（M-024 段階2で発見）。
  function dndApi() {
    return global.MeldexDnD || (typeof MeldexDnD !== 'undefined' ? MeldexDnD : null);
  }

  // ドロップ先がトピックを配置できる面（シート・ボード）でないと確かめられた時だけ true。targetFromDrop と同じ順で見る。
  // リンク付きトピックのドラッグは参照先（ファイル）も運ぶので、ノートを開いたサブパネルのタブ列などへのドロップは
  // 参照先の受け口へ渡す（配置として受けると「移動先を確認できません」で失敗し、参照先も開かない）。
  // ドラッグ中は同じ要素の上で dragover が続く。同じ要素なら短い間だけ前の判定を使い回す
  // （タブの切替などで面が変わるので、長くは持たない）。
  let offSurfaceElement = null, offSurfaceResult = false, offSurfaceAt = 0;
  function dropIsOffPlacementSurface(element) {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (element && element === offSurfaceElement && now - offSurfaceAt < 200) return offSurfaceResult;
    offSurfaceElement = element || null;
    offSurfaceAt = now;
    return (offSurfaceResult = computeOffPlacementSurface(element));
  }

  function computeOffPlacementSurface(element) {
    if (typeof element?.closest !== 'function') return false;
    const treeNode = element.closest('.tree-node')?._nodeData;
    if (treeNode && ['database', 'board'].includes(treeNode.type)) return false;
    const sheetTypes = new Set(['database', 'pivot', 'gallery', 'blog', 'kanban', 'timeline',
      'calendar', 'tasks', 'shifts', 'chart', 'graph']);
    if (element.closest('.gb-subpanel')) {
      const current = global.GBSubPanel?.getCurrentTarget?.();
      if ((current?.type === 'board' || sheetTypes.has(current?.type)) && current?.path) return false;
    }
    const pane = element.closest('.gb-pane');
    const tab = pane?.dataset?.paneId ? activePaneTab(pane.dataset.paneId) : null;
    // どのパネルの中かを確かめられない時は、従来どおり配置の受け口で扱う。
    if (!tab) return !!element.closest('.gb-subpanel');
    return !['database', 'board'].includes(tab.type);
  }

  function topicDropMoves(event) {
    return event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
  }

  function installDragAndDrop() {
    document.addEventListener('dragstart', event => {
      const { sources, selectionCount } = sourcesFromElement(event.target);
      if (!sources.length || !event.dataTransfer) return;
      const payload = { sources: sources.map(transferSource), selectionCount };
      const nonce = dndApi()?.beginCrossWindowDrag?.(
        event.dataTransfer, payload, 'topic',
      );
      if (!nonce) return;
      event.dataTransfer.effectAllowed = 'all';
    }, true);
    const previewTopicDrop = event => {
      if (!dndApi()?.hasDropKind?.(event, 'topic')) return;
      const route = dndApi()?.resolveTargetRoute?.(event);
      if (route?.kind !== 'topic-placement' || dropIsOffPlacementSurface(event.target)) return;
      event.preventDefault();
      // ドロップ前に実行する操作を出す（M-024 段階2）。Shift で「配置を移動」に切り替わる
      const move = topicDropMoves(event);
      const operation = move ? 'topic-move' : 'topic-link';
      if (event.dataTransfer) event.dataTransfer.dropEffect = move ? 'move' : 'link';
      dndApi().showDropHint?.(event, { operation });
    };
    if (typeof MeldexDnD !== 'undefined' && MeldexDnD.onDragOverCapture) MeldexDnD.onDragOverCapture(previewTopicDrop);
    else document.addEventListener('dragover', previewTopicDrop, true);
    document.addEventListener('drop', async event => {
      if (!dndApi()?.hasDropKind?.(event, 'topic')) return;
      const route = dndApi()?.resolveTargetRoute?.(event);
      // note編集領域・linkセル・panel chromeは既存node receiverへ渡す。
      if (route?.kind !== 'topic-placement' || dropIsOffPlacementSurface(event.target)) return;
      // MIMEと受け口が確定した時点で確保する。同じ入力を待機中に汎用ファイル移動へ流さない。
      event.preventDefault();
      event.stopImmediatePropagation();
      let resolved = null;
      try {
        const { current } = placementConnection();
        resolved = await dndApi().resolveDropData(event, 'topic');
        requireCurrent(current);
        if (!resolved) throw new Error('ドラッグしたトピックを読み取れません');
        const offered = Array.isArray(resolved.payload?.sources) ? resolved.payload.sources : [];
        // A legacy item without a placement can be selected with a migrated item.
        // Its absence from the transferable sources must never become a single-item drop.
        const selectionCount = resolved.payload?.selectionCount ?? offered.length;
        if (offered.length !== 1 || selectionCount !== 1) {
          throw new Error(`複数選択${selectionCount}件の配置は安全な一括保存を利用できないため変更しませんでした`);
        }
        const source = await resolveTransferredSource(offered[0]);
        requireCurrent(current);
        const target = await targetFromDrop(event.target);
        requireCurrent(current);
        if (!source || !target) throw new Error('トピックの移動先を確認できません');
        if (target.surface === 'board' && typeof global.bdClientToCanvasLocal === 'function') {
          target.position = global.bdClientToCanvasLocal(event.clientX, event.clientY, target._dropCanvas);
        }
        delete target._dropCanvas;
        // 通常のドロップは同じトピックを別の場所にも配置し、Shift の時だけ元の配置を移動する（M-024 段階2）。
        // Alt・Ctrl/Cmd は従来どおり「同じトピックを配置」（R-014 互換）。
        const operation = topicDropMoves(event) ? 'move' : 'link-duplicate';
        const result = await execute(source, operation, target);
        if (!result?.ok) throw new Error(result?.message || '配置を保存できませんでした');
        dndApi().completeDrop(resolved);
      } catch (error) {
        if (resolved) dndApi().failDrop(resolved);
        global.showStatus?.(`トピックの配置を変更できませんでした: ${error?.message || error}`, true);
      }
    }, true);
  }

  if (typeof document !== 'undefined') installDragAndDrop();
  global.MeldexTopicPlacementUI = Object.freeze({
    MIME, rememberView, sheetSource, treeSource, boardSource, menuItems, execute, showDetail, pickTarget,
    renameColumn, projectSheetPivot, projectSheetSnapshot, emptyProjectedValue, refreshView, updateProjectedValue, renameProjectedTopic,
    updateProjectedBoardText, usageTarget, usageCanOpen, openUsage, retryRefresh,
    sourcesFromElement, transferSource, resolveTransferredSource,
  });
})(typeof window !== 'undefined' ? window : globalThis);
