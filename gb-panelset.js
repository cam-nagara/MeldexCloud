// gb-panelset.js — パネルセット（CSP ドック相当）
// 構造: 列（水平スプリットの子 or 単独ルート）の位置に、複数の列構成（groups）
//       を重ねて保持し、アイコンタブバーで切り替える。
// 生成: 列ヘッダ間の D&D で自動生成（gb-docking.js 側）。
// 解体: groups が 1 件になったら自動解体し、その唯一の group.root を親に戻す。
(function() {
  'use strict';

  let _groupIdCounter = 0;
  let _panelsetIdCounter = 0;
  const _rightRailHistory = new Map();

  function _rightRailButtons() {
    return Array.from(document.querySelectorAll('.gb-dock-fixed-right .gb-dock-icon[data-panelset-id]'));
  }

  function _nodeContainsId(node, targetId) {
    if (!node) return false;
    if (node.id === targetId) return true;
    if (node.type === 'split') return (node.children || []).some(child => _nodeContainsId(child, targetId));
    if (node.type === 'panelset') return (node.groups || []).some(group => _nodeContainsId(group?.root, targetId));
    return false;
  }

  function _findRightRailPanelset(node, targetId) {
    if (!node) return null;
    if (node.type === 'panelset') {
      if (_fixedDockSide(node) === 'right' && (node.id === targetId || _nodeContainsId(node, targetId))) return node;
      for (const group of node.groups || []) {
        const nested = _findRightRailPanelset(group?.root, targetId);
        if (nested) return nested;
      }
      return null;
    }
    if (node.type === 'split') {
      for (const child of node.children || []) {
        const nested = _findRightRailPanelset(child, targetId);
        if (nested) return nested;
      }
    }
    return null;
  }

  function _rightRailContext(targetId, tabId) {
    const id = String(targetId || '');
    const requestedTabId = String(tabId || '');
    const button = _rightRailButtons().find(btn => {
      if (requestedTabId && btn.dataset.tabId !== requestedTabId) return false;
      return btn.dataset.panelsetId === id || btn.dataset.paneId === id;
    }) || null;
    const panelsetNode = _findRightRailPanelset(GBLayout?.root, button?.dataset?.panelsetId || id);
    if (!panelsetNode || panelsetNode.type !== 'panelset') return null;
    return { panelsetId: panelsetNode.id, panelsetNode, button };
  }

  function _activeRightRailEntry(panelsetNode) {
    const activeButton = _rightRailButtons().find(btn => (
      btn.dataset.panelsetId === panelsetNode.id && btn.classList.contains('active')
    ));
    if (activeButton) {
      return {
        groupId: activeButton.dataset.groupId || '',
        paneId: activeButton.dataset.paneId || '',
        tabId: activeButton.dataset.tabId || '',
      };
    }
    const group = (panelsetNode.groups || []).find(item => item?.id === panelsetNode.activeGroupId);
    const pane = group?.root ? _collectPanesInGroup(group.root)[0] : null;
    const tab = pane?.tabs?.[pane.activeTabIndex] || null;
    if (!group || !pane || !tab) return null;
    return { groupId: group.id, paneId: pane.id, tabId: tab.id || '' };
  }

  function _rightRailEntryFromButton(button) {
    if (!button) return null;
    return {
      groupId: button.dataset.groupId || '',
      paneId: button.dataset.paneId || '',
      tabId: button.dataset.tabId || '',
    };
  }

  function _sameRightRailEntry(left, right) {
    return !!left && !!right
      && left.groupId === right.groupId
      && left.paneId === right.paneId
      && left.tabId === right.tabId;
  }

  function _rightRailState(panelsetId) {
    let state = _rightRailHistory.get(panelsetId);
    if (!state) {
      state = { entries: [], index: -1 };
      _rightRailHistory.set(panelsetId, state);
    }
    return state;
  }

  function recordRightRailSwitch(targetId, tabId) {
    const context = _rightRailContext(targetId, tabId);
    if (!context?.button) return false;
    const current = _activeRightRailEntry(context.panelsetNode);
    const next = _rightRailEntryFromButton(context.button);
    if (!current || !next || _sameRightRailEntry(current, next)) return false;
    const state = _rightRailState(context.panelsetId);
    if (!state.entries.length) {
      state.entries.push(current);
      state.index = 0;
    } else if (!_sameRightRailEntry(state.entries[state.index], current)) {
      state.entries.splice(state.index + 1);
      state.entries.push(current);
      state.index = state.entries.length - 1;
    }
    state.entries.splice(state.index + 1);
    state.entries.push(next);
    if (state.entries.length > 50) state.entries.splice(0, state.entries.length - 50);
    state.index = state.entries.length - 1;
    return true;
  }

  function _resolveRightRailEntry(panelsetNode, entry) {
    const group = (panelsetNode.groups || []).find(item => item?.id === entry?.groupId);
    if (!group?.root) return null;
    const pane = _collectPanesInGroup(group.root).find(item => item?.id === entry.paneId);
    const tabIndex = pane?.tabs?.findIndex(tab => (tab?.id || '') === entry.tabId) ?? -1;
    if (!pane || tabIndex < 0) return null;
    return { group, pane, tabIndex };
  }

  function rightRailNavigationState(targetId) {
    const context = _rightRailContext(targetId);
    if (!context) return null;
    const state = _rightRailState(context.panelsetId);
    return {
      panelsetId: context.panelsetId,
      canBack: state.index > 0,
      canForward: state.index >= 0 && state.index < state.entries.length - 1,
      index: state.index,
      length: state.entries.length,
    };
  }

  function navigateRightRail(targetId, direction) {
    const context = _rightRailContext(targetId);
    if (!context) return false;
    const state = _rightRailState(context.panelsetId);
    const delta = direction < 0 ? -1 : 1;
    let nextIndex = state.index + delta;
    while (nextIndex >= 0 && nextIndex < state.entries.length) {
      const resolved = _resolveRightRailEntry(context.panelsetNode, state.entries[nextIndex]);
      if (resolved) {
        state.index = nextIndex;
        context.panelsetNode.activeGroupId = resolved.group.id;
        resolved.pane.activeTabIndex = resolved.tabIndex;
        if (context.panelsetNode.collapsed) {
          _setPanelsetCollapsed(context.panelsetNode, false, { skipActivePaneCallback: true, skipSave: true });
        } else if (typeof GBLayout?.render === 'function') GBLayout.render();
        if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
        return true;
      }
      state.entries.splice(nextIndex, 1);
      if (delta < 0) state.index = Math.min(state.index - 1, state.entries.length - 1);
      nextIndex = state.index + delta;
    }
    return false;
  }

  function _isFreeLayoutUiEnabled() {
    if (typeof GBLayout === 'undefined') return true;
    return typeof GBLayout.isFreeLayoutUiEnabled === 'function'
      ? !!GBLayout.isFreeLayoutUiEnabled()
      : true;
  }

  function _nextPanelsetId() {
    _panelsetIdCounter += 1;
    return 'panelset-' + Date.now().toString(36) + '-' + _panelsetIdCounter;
  }
  function _nextGroupId() {
    _groupIdCounter += 1;
    return 'group-' + Date.now().toString(36) + '-' + _groupIdCounter;
  }

  function createGroup(root) {
    return { id: _nextGroupId(), root: root || null };
  }

  function createPanelSetNode(groups, activeGroupId) {
    const list = Array.isArray(groups) ? groups.filter(Boolean) : [];
    return {
      type: 'panelset',
      id: _nextPanelsetId(),
      activeGroupId: activeGroupId || list[0]?.id || null,
      groups: list,
    };
  }

  function _capturePanelsetLayoutHistory() {
    return (typeof GBLayout !== 'undefined' && typeof GBLayout.captureLayoutSnapshot === 'function')
      ? GBLayout.captureLayoutSnapshot()
      : null;
  }

  function _pushPanelsetLayoutHistory(label, beforeSnapshot, detail) {
    if (!beforeSnapshot || typeof GBLayout === 'undefined' || typeof GBLayout.pushLayoutHistory !== 'function') return;
    GBLayout.pushLayoutHistory(label, beforeSnapshot, GBLayout.captureLayoutSnapshot(), detail || '');
  }

  // グループ内のすべてのペインのすべてのタブの type を列挙（アイコン合成用、
  // 順序保持。ペイン配下のタブ順 → ペイン順 → 深度優先）。
  function collectGroupTabTypes(groupRoot) {
    const out = [];
    function walk(node) {
      if (!node) return;
      if (node.type === 'pane') {
        (node.tabs || []).forEach(t => { if (t?.type) out.push(t.type); });
        return;
      }
      if (node.type === 'split' && Array.isArray(node.children)) {
        node.children.forEach(walk);
      }
      if (node.type === 'panelset' && Array.isArray(node.groups)) {
        const active = node.groups.find(g => g && g.id === node.activeGroupId);
        if (active?.root) walk(active.root);
      }
    }
    walk(groupRoot);
    return out;
  }

  // アイコンボタン生成。そのグループに含まれるタブ種別を合成アイコンとして並べる。
  function renderGroupIconButton(panelsetNode, group) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-panelset-icon' + (group.id === panelsetNode.activeGroupId ? ' active' : '');
    btn.dataset.groupId = group.id;
    btn.dataset.panelsetId = panelsetNode.id;
    btn.dataset.e2eId = `panelset-${panelsetNode.id}-group-${group.id}`;
    btn.draggable = _isFreeLayoutUiEnabled();
    btn.addEventListener('dragstart', (e) => {
      if (!_isFreeLayoutUiEnabled()) {
        e.preventDefault();
        return;
      }
      e.dataTransfer.setData('application/x-gb-panelset-group', JSON.stringify({
        panelsetId: panelsetNode.id, groupId: group.id,
      }));
      e.dataTransfer.effectAllowed = 'move';
      e.stopPropagation();
    });
    // ドロップ受理失敗時のインジケータ残留を防ぐ
    btn.addEventListener('dragend', () => {
      if (typeof GBDocking !== 'undefined' && typeof GBDocking.hideIndicator === 'function') {
        GBDocking.hideIndicator();
      }
      btn.classList.remove('gb-panelset-drop-before', 'gb-panelset-drop-after');
      document.querySelectorAll('.gb-panelset-tabbar-drop').forEach(el => el.classList.remove('gb-panelset-tabbar-drop'));
      document.querySelectorAll('.gb-panelset-tabbar[data-drop-side]').forEach(el => el.removeAttribute('data-drop-side'));
    });
    // 別グループの上にドラッグ → 挿入位置インジケータ
    // 注: stopPropagation は呼ばない（親タブバーの dragover にも届かせてカラム間判定を有効化）
    btn.addEventListener('dragover', (e) => {
      if (!_isFreeLayoutUiEnabled()) return;
      if (!e.dataTransfer.types.includes('application/x-gb-panelset-group')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = btn.getBoundingClientRect();
      const isBefore = (e.clientX - rect.left) < rect.width / 2;
      btn.classList.toggle('gb-panelset-drop-before', isBefore);
      btn.classList.toggle('gb-panelset-drop-after', !isBefore);
    });
    btn.addEventListener('dragleave', () => {
      btn.classList.remove('gb-panelset-drop-before', 'gb-panelset-drop-after');
    });
    btn.addEventListener('drop', (e) => {
      if (!_isFreeLayoutUiEnabled()) return;
      if (!e.dataTransfer.types.includes('application/x-gb-panelset-group')) return;
      // 親タブバーが side='left'/'right' を設定している場合はそちらに委ねる
      const parentBar = btn.closest('.gb-panelset-tabbar');
      const parentSide = parentBar?.dataset?.dropSide;
      if (parentSide === 'left' || parentSide === 'right') {
        // 親の drop ハンドラに処理を任せる（bubbling で実行される）。
        // ブラウザのデフォルト drop 動作を抑止するために preventDefault は呼ぶが、
        // stopPropagation は呼ばず親へ bubble する。
        e.preventDefault();
        btn.classList.remove('gb-panelset-drop-before', 'gb-panelset-drop-after');
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      btn.classList.remove('gb-panelset-drop-before', 'gb-panelset-drop-after');
      try {
        const data = JSON.parse(e.dataTransfer.getData('application/x-gb-panelset-group') || '{}');
        if (!data.groupId) return;
        if (data.groupId === group.id && data.panelsetId === panelsetNode.id) return;
        const rect = btn.getBoundingClientRect();
        const pos = (e.clientX - rect.left) < rect.width / 2 ? 'before' : 'after';
        reorderOrMoveGroup(data.panelsetId, data.groupId, panelsetNode.id, group.id, pos);
      } catch {}
    });
    const types = collectGroupTabTypes(group.root);
    btn.title = (types.join(' / ') || '(空)') + (_isFreeLayoutUiEnabled() ? '\nAlt+ドラッグ: 別カラムに移動' : '');
    const iconBox = document.createElement('span');
    iconBox.className = 'gb-panelset-icon-box';
    types.forEach((type) => {
      const iconName = (typeof GBTabs !== 'undefined' && typeof GBTabs.tabIcon === 'function')
        ? GBTabs.tabIcon(type)
        : 'page';
      const iconEl = document.createElement('span');
      iconEl.className = 'gb-panelset-mini-icon';
      iconEl.innerHTML = (typeof lucide === 'function') ? lucide(iconName, 12) : '';
      iconBox.appendChild(iconEl);
    });
    if (types.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'gb-panelset-mini-empty';
      empty.textContent = '·';
      iconBox.appendChild(empty);
    }
    btn.appendChild(iconBox);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      switchGroup(panelsetNode, group.id);
    });
    // 中クリックでそのグループを閉じる（タブ閉じの慣例に合わせる）
    btn.addEventListener('mousedown', (e) => {
      if (!_isFreeLayoutUiEnabled()) return;
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        closeGroup(panelsetNode, group.id);
      }
    });
    // 右クリックメニュー: 閉じる（将来: 複製・リネーム等の拡張余地）＋ 長押しで同メニュー
    btn.addEventListener('contextmenu', (e) => {
      if (!_isFreeLayoutUiEnabled()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      _showGroupContextMenu(e, panelsetNode, group);
    });
    if (_isFreeLayoutUiEnabled() && typeof addLongPressHandler === 'function') {
      addLongPressHandler(btn, (e) => _showGroupContextMenu(e, panelsetNode, group));
    }
    return btn;
  }

  function _showGroupContextMenu(e, panelsetNode, group) {
    const anchor = e.currentTarget || e.target;
    document.querySelectorAll('.gb-context-menu').forEach(m => m.remove());
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu gb-panelset-group-menu';
    menu.setAttribute('role', 'menu');
    const z = (typeof _getZoom === 'function') ? _getZoom() : 1;
    menu.style.cssText = 'position:fixed;z-index:10000;left:' + (e.clientX / z) + 'px;top:' + (e.clientY / z) + 'px;';
    const closeMenu = (restoreFocus) => {
      menu.remove();
      document.removeEventListener('pointerdown', closeOnPointerDown, true);
      document.removeEventListener('keydown', closeOnKeyDown, true);
      if (restoreFocus && typeof anchor?.focus === 'function') anchor.focus();
    };
    const closeOnPointerDown = (ev) => {
      if (!menu.isConnected) {
        document.removeEventListener('pointerdown', closeOnPointerDown, true);
        document.removeEventListener('keydown', closeOnKeyDown, true);
        return;
      }
      if (!menu.contains(ev.target)) closeMenu(false);
    };
    const closeOnKeyDown = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu(true);
    };
    function addItem(label, fn) {
      const mi = document.createElement('button');
      mi.type = 'button';
      mi.className = 'gb-context-menu-item';
      mi.setAttribute('role', 'menuitem');
      mi.textContent = label;
      mi.addEventListener('click', () => {
        closeMenu(false);
        fn();
      });
      menu.appendChild(mi);
    }
    addItem('このドックを閉じる', () => closeGroup(panelsetNode, group.id));
    document.body.appendChild(menu);
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
    menu.querySelector('.gb-context-menu-item')?.focus?.();
    setTimeout(() => {
      if (!menu.isConnected) return;
      document.addEventListener('pointerdown', closeOnPointerDown, true);
      document.addEventListener('keydown', closeOnKeyDown, true);
    }, 0);
  }

  // パネルセット内の特定グループを閉じる。残り 1 件になれば自動解体。
  async function closeGroup(panelsetNode, groupId) {
    if (!panelsetNode || !groupId) return;
    const idx = (panelsetNode.groups || []).findIndex(g => g && g.id === groupId);
    if (idx < 0) return;
    // グループ内の全タブのコンポーネント破棄
    const group = panelsetNode.groups[idx];
    if (group?.root && typeof removeComponentInstance === 'function') {
      const ids = [];
      (function walk(n) {
        if (!n) return;
        if (n.type === 'pane' && Array.isArray(n.tabs)) n.tabs.forEach(t => { if (t?.id) ids.push(t.id); });
        if (n.type === 'split' && Array.isArray(n.children)) n.children.forEach(walk);
        if (n.type === 'panelset' && Array.isArray(n.groups)) n.groups.forEach(g2 => { if (g2?.root) walk(g2.root); });
      })(group.root);
      if (typeof flushComponentInstancesBeforeRemoval === 'function'
        && !await flushComponentInstancesBeforeRemoval(ids)) return false;
      ids.forEach(id => removeComponentInstance(id, { skipFlush: true }));
    }
    panelsetNode.groups.splice(idx, 1);
    if (panelsetNode.groups.length === 0) {
      // 空 panelset → ツリーから除去（B 案では 1 件の panelset は解体しない）
      if (typeof GBLayout?._layoutInternal?.detachNodeById === 'function') {
        GBLayout._layoutInternal.detachNodeById(panelsetNode.id);
      }
    } else {
      // 1 件以上残る → activeGroupId 補正のみ（単一 group でも panelset を解体しない）
      if (!panelsetNode.groups.some(g => g && g.id === panelsetNode.activeGroupId)) {
        panelsetNode.activeGroupId = panelsetNode.groups[0].id;
      }
    }
    if (typeof GBLayout?.render === 'function') GBLayout.render();
    if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
    return true;
  }

  // 列ヘッダとして panelset のタブバーを描画（上端・横帯）
  function renderPanelSetTabbar(panelsetNode) {
    const bar = document.createElement('div');
    bar.className = 'gb-panelset-tabbar';
    bar.dataset.panelsetId = panelsetNode.id;
    (panelsetNode.groups || []).forEach((g) => {
      if (g?.id) bar.appendChild(renderGroupIconButton(panelsetNode, g));
    });
    // タブバー上のドロップ位置: 左右 15% は新カラム挿入、それ以外はタブバーマージ
    function _sideFromEvent(e) {
      const rect = bar.getBoundingClientRect();
      const isVertical = bar.classList.contains('gb-panelset-tabbar-vertical');
      const pos = isVertical ? (e.clientY - rect.top) : (e.clientX - rect.left);
      const size = isVertical ? rect.height : rect.width;
      const edgePct = 0.15;
      if (pos < size * edgePct) return isVertical ? 'top' : 'left';
      if (pos > size * (1 - edgePct)) return isVertical ? 'bottom' : 'right';
      return 'center';
    }
    bar.addEventListener('dragover', (e) => {
      if (!_isFreeLayoutUiEnabled()) return;
      const types = e.dataTransfer.types;
      const isGroup = types.includes('application/x-gb-panelset-group');
      const isColumn = types.includes('application/x-gb-column');
      if (!isGroup && !isColumn) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const rawSide = _sideFromEvent(e);
      // top/bottom（縦タブバー用）は left/right として扱う
      const side = (rawSide === 'top') ? 'left' : (rawSide === 'bottom') ? 'right' : rawSide;
      bar.dataset.dropSide = side;
      if (side === 'center') {
        bar.classList.add('gb-panelset-tabbar-drop');
        if (typeof GBDocking?.hideIndicator === 'function') GBDocking.hideIndicator();
      } else {
        bar.classList.remove('gb-panelset-tabbar-drop');
        // カラム全体の要素を参照してカラムの左右辺にエッジインジケータを出す
        const columnEl = bar.closest('.gb-column') || bar;
        if (typeof GBDocking?.showEdgeIndicator === 'function') {
          GBDocking.showEdgeIndicator(columnEl, side);
        }
      }
    });
    bar.addEventListener('dragleave', (e) => {
      if (!bar.contains(e.relatedTarget)) {
        bar.classList.remove('gb-panelset-tabbar-drop');
        if (typeof GBDocking?.hideIndicator === 'function') GBDocking.hideIndicator();
      }
    });
    bar.addEventListener('drop', (e) => {
      if (!_isFreeLayoutUiEnabled()) return;
      const types = e.dataTransfer.types;
      const isGroup = types.includes('application/x-gb-panelset-group');
      const isColumn = types.includes('application/x-gb-column');
      if (!isGroup && !isColumn) return;
      e.preventDefault();
      e.stopPropagation();
      bar.classList.remove('gb-panelset-tabbar-drop');
      const side = bar.dataset.dropSide || 'center';
      bar.removeAttribute('data-drop-side');
      if (typeof GBDocking?.hideIndicator === 'function') GBDocking.hideIndicator();
      try {
        if (typeof GBDocking !== 'undefined' && typeof GBDocking.hasLockedPaneInNode === 'function' && GBDocking.hasLockedPaneInNode(panelsetNode.id)) {
          if (typeof showStatus === 'function') showStatus('ロック中のパネルには追加できません', true);
          return;
        }
        if (isColumn) {
          const data = JSON.parse(e.dataTransfer.getData('application/x-gb-column') || '{}');
          if (!data.nodeId || data.nodeId === panelsetNode.id) return;
          if (typeof GBDocking !== 'undefined' && typeof GBDocking.hasLockedPaneInNode === 'function' && GBDocking.hasLockedPaneInNode(data.nodeId)) {
            if (typeof showStatus === 'function') showStatus('ロック中のパネルを含むカラムは移動できません', true);
            return;
          }
          if ((side === 'left' || side === 'right') && typeof GBLayout?.insertColumnAround === 'function') {
            GBLayout.insertColumnAround(data.nodeId, panelsetNode.id, side);
          } else if (typeof GBLayout?.applyColumnDrop === 'function') {
            GBLayout.applyColumnDrop(data.nodeId, panelsetNode.id);
          }
          return;
        }
        const data = JSON.parse(e.dataTransfer.getData('application/x-gb-panelset-group') || '{}');
        if (!data.groupId) return;
        if (typeof GBDocking !== 'undefined' && typeof GBDocking.hasLockedPaneInGroup === 'function' && GBDocking.hasLockedPaneInGroup(data.panelsetId, data.groupId)) {
          if (typeof showStatus === 'function') showStatus('ロック中のパネルを含むグループは移動できません', true);
          return;
        }
        if (side === 'left' || side === 'right') {
          // グループを新カラムとして挿入。panelset 自身のカラム ID を target に
          if (typeof GBLayout?._findColumnAncestorId === 'function'
              && typeof insertGroupAsColumn === 'function') {
            // panelset の代表ペインを経由して columnId を確定させる
            // 代表ペインの id が不明なので、panelsetNode.id を直接使ってよい：
            // insertGroupAsColumn は targetPaneId を取るが、その関数内では
            // _findColumnAncestorId(targetPaneId) でカラム ID を解決する。
            // panelsetNode.id はそのまま columnId として使えるため、ここだけは
            // GBLayout.insertFreeNodeAsColumn を直接呼んでしまう。
            const internal = (typeof GBLayout !== 'undefined') ? GBLayout?._layoutInternal : null;
            if (!internal) return;
            const findNodeFn = (id) => (typeof GBLayout?.findNode === 'function' ? GBLayout.findNode(GBLayout.root, id) : null);
            const sourcePs = findNodeFn(data.panelsetId)?.node;
            if (!sourcePs || sourcePs.type !== 'panelset') return;
            if (data.panelsetId === panelsetNode.id) return; // 同一 panelset 内は並び替えで対応
            const srcIdx = (sourcePs.groups || []).findIndex(g => g && g.id === data.groupId);
            if (srcIdx < 0) return;
            const before = _capturePanelsetLayoutHistory();
            const [moved] = sourcePs.groups.splice(srcIdx, 1);
            if (!moved?.root) return;
            // 先に target の隣に挿入する（source の整理でツリーが変形する前に panelsetNode.id を
            // 解決させる）。この時点で source panelset は空/単一状態でもツリーに残っている。
            if (typeof GBLayout?.insertFreeNodeAsColumn === 'function') {
              GBLayout.insertFreeNodeAsColumn(moved.root, panelsetNode.id, side);
            }
            // source panelset の整理（後処理）
            if (sourcePs.groups.length === 0) {
              if (typeof internal.detachNodeById === 'function') internal.detachNodeById(sourcePs.id);
            } else if (!sourcePs.groups.some(g => g && g.id === sourcePs.activeGroupId)) {
              sourcePs.activeGroupId = sourcePs.groups[0].id;
            }
            if (typeof GBLayout?.render === 'function') GBLayout.render();
            if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
            _pushPanelsetLayoutHistory('レイアウト: パネルセット移動', before, moved.id || '');
          }
          return;
        }
        moveGroupToPanelset(data.panelsetId, data.groupId, panelsetNode.id);
      } catch {}
    });
    return bar;
  }

  // グループを特定位置に挿入しながら並び替え/移動する。
  // - 同一 panelset: 順序変更
  // - 別 panelset: source から detach、target の指定位置に挿入
  // pos: 'before' | 'after'（targetGroupId の前/後）
  function reorderOrMoveGroup(sourcePanelsetId, groupId, targetPanelsetId, targetGroupId, pos) {
    if (!groupId || !targetPanelsetId || !targetGroupId) return;
    const internal = (typeof GBLayout !== 'undefined') ? GBLayout?._layoutInternal : null;
    if (!internal) return;
    const findNode = (id) => (typeof GBLayout?.findNode === 'function' ? GBLayout.findNode(GBLayout.root, id) : null);
    const sourcePs = findNode(sourcePanelsetId)?.node;
    const targetPs = findNode(targetPanelsetId)?.node;
    if (!sourcePs || !targetPs || sourcePs.type !== 'panelset' || targetPs.type !== 'panelset') return;
    const srcIdx = (sourcePs.groups || []).findIndex(g => g && g.id === groupId);
    if (srcIdx < 0) return;
    const before = _capturePanelsetLayoutHistory();
    const [moved] = sourcePs.groups.splice(srcIdx, 1);
    // target のインデックス（splice 後の targetPs.groups で再計算）
    let tgtIdx = (targetPs.groups || []).findIndex(g => g && g.id === targetGroupId);
    if (tgtIdx < 0) {
      // 見つからなければ末尾へ
      targetPs.groups.push(moved);
    } else {
      const insertAt = pos === 'before' ? tgtIdx : tgtIdx + 1;
      targetPs.groups.splice(insertAt, 0, moved);
    }
    targetPs.activeGroupId = moved.id;
    // 異なる panelset の場合のみ source を整理
    if (sourcePs !== targetPs) {
      if (sourcePs.groups.length === 0) {
        if (typeof internal.detachNodeById === 'function') internal.detachNodeById(sourcePs.id);
      } else if (!sourcePs.groups.some(g => g && g.id === sourcePs.activeGroupId)) {
        sourcePs.activeGroupId = sourcePs.groups[0].id;
      }
    }
    if (typeof GBLayout?.render === 'function') GBLayout.render();
    if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
    _pushPanelsetLayoutHistory('レイアウト: パネルセット移動', before, moved.id || '');
  }

  // パネルセット間でグループを移動する。
  // - sourcePanelsetId === targetPanelsetId かつグループが同一なら何もしない
  // - 同一 panelset なら active 切替のみ
  // - 異なる panelset なら source から detach し target に append
  // - 移動後 source が 1 グループになったら自動解体
  function moveGroupToPanelset(sourcePanelsetId, groupId, targetPanelsetId) {
    if (!groupId || !targetPanelsetId) return;
    // GBLayout は classic script top-level const のため window 経由では取得できない（直接参照）
    const internal = (typeof GBLayout !== 'undefined') ? GBLayout?._layoutInternal : null;
    if (!internal) return;
    const findNode = (id) => (typeof GBLayout?.findNode === 'function' ? GBLayout.findNode(GBLayout.root, id) : null);
    const sourceInfo = findNode(sourcePanelsetId);
    const targetInfo = findNode(targetPanelsetId);
    const sourcePs = sourceInfo?.node;
    const targetPs = targetInfo?.node;
    if (!targetPs || targetPs.type !== 'panelset') return;
    // 同一 panelset 内: アクティブ切替のみ（並べ替えは未対応、要望が来たら追加）
    if (sourcePs === targetPs) {
      switchGroup(targetPs, groupId);
      return;
    }
    if (!sourcePs || sourcePs.type !== 'panelset') return;
    const idx = (sourcePs.groups || []).findIndex(g => g && g.id === groupId);
    if (idx < 0) return;
    const before = _capturePanelsetLayoutHistory();
    const [moved] = sourcePs.groups.splice(idx, 1);
    targetPs.groups.push(moved);
    targetPs.activeGroupId = moved.id;
    // source が空の場合のみ整理（B案では単一 group でも解体しない）
    if (sourcePs.groups.length === 0) {
      if (typeof internal.detachNodeById === 'function') internal.detachNodeById(sourcePs.id);
    } else if (!sourcePs.groups.some(g => g && g.id === sourcePs.activeGroupId)) {
      sourcePs.activeGroupId = sourcePs.groups[0].id;
    }
    if (typeof GBLayout?.render === 'function') GBLayout.render();
    if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
    _pushPanelsetLayoutHistory('レイアウト: パネルセット移動', before, moved.id || '');
  }

  // ペイン領域へのドロップで、グループをそのカラムに「単独カラム」として取り出す。
  // gb-docking.js のペイン dragover/drop から呼ばれる。
  function dropGroupOnPane(sourcePanelsetId, groupId, targetPaneId) {
    if (!sourcePanelsetId || !groupId || !targetPaneId) return;
    // GBLayout は classic script top-level const のため window 経由では取得できない（直接参照）
    const internal = (typeof GBLayout !== 'undefined') ? GBLayout?._layoutInternal : null;
    if (!internal) return;
    const findNode = (id) => (typeof GBLayout?.findNode === 'function' ? GBLayout.findNode(GBLayout.root, id) : null);
    const sourceInfo = findNode(sourcePanelsetId);
    const sourcePs = sourceInfo?.node;
    if (!sourcePs || sourcePs.type !== 'panelset') return;
    const targetColumnId = typeof GBLayout._findColumnAncestorId === 'function'
      ? GBLayout._findColumnAncestorId(targetPaneId) : null;
    const resolvedTargetColumnId = targetColumnId || (findNode(targetPaneId)?.node ? targetPaneId : null);
    // 同一 panelset へのドロップは何もしない
    if (!resolvedTargetColumnId || resolvedTargetColumnId === sourcePs.id) return;
    const targetInfo = findNode(resolvedTargetColumnId);
    const targetNode = targetInfo?.node;
    if (!targetNode) return;
    const idx = (sourcePs.groups || []).findIndex(g => g && g.id === groupId);
    if (idx < 0) return;
    const before = _capturePanelsetLayoutHistory();
    const [moved] = sourcePs.groups.splice(idx, 1);
    if (!moved?.root) return;
    // ターゲットがパネルセットなら、その panelset に追加
    if (targetNode && targetNode.type === 'panelset') {
      targetNode.groups.push(moved);
      targetNode.activeGroupId = moved.id;
    } else {
      // ターゲットが通常列: その列とマージして新しい panelset 化する
      const merged = mergeColumns(targetNode, moved.root);
      if (merged && merged !== targetNode && typeof internal.replaceNodeById === 'function') {
        internal.replaceNodeById(resolvedTargetColumnId, merged);
      }
    }
    // source の整理（B案では単一 group でも解体しない）
    if (sourcePs.groups.length === 0) {
      if (typeof internal.detachNodeById === 'function') internal.detachNodeById(sourcePs.id);
    } else if (!sourcePs.groups.some(g => g && g.id === sourcePs.activeGroupId)) {
      sourcePs.activeGroupId = sourcePs.groups[0].id;
    }
    if (typeof GBLayout?.render === 'function') GBLayout.render();
    if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
    _pushPanelsetLayoutHistory('レイアウト: パネルセット移動', before, moved.id || '');
  }

  // パネルセットからグループを取り出し、ペインの属するカラムの left/right に
  // 新カラムとして挿入する（カラム間ドロップ）。
  function insertGroupAsColumn(sourcePanelsetId, groupId, targetPaneId, position) {
    if (!sourcePanelsetId || !groupId || !targetPaneId) return;
    if (position !== 'left' && position !== 'right') return;
    const internal = (typeof GBLayout !== 'undefined') ? GBLayout?._layoutInternal : null;
    if (!internal) return;
    const findNode = (id) => (typeof GBLayout?.findNode === 'function' ? GBLayout.findNode(GBLayout.root, id) : null);
    const sourcePs = findNode(sourcePanelsetId)?.node;
    if (!sourcePs || sourcePs.type !== 'panelset') return;
    const targetColumnId = typeof GBLayout._findColumnAncestorId === 'function'
      ? GBLayout._findColumnAncestorId(targetPaneId) : null;
    if (!targetColumnId || targetColumnId === sourcePs.id) return;
    const idx = (sourcePs.groups || []).findIndex(g => g && g.id === groupId);
    if (idx < 0) return;
    const before = _capturePanelsetLayoutHistory();
    const [moved] = sourcePs.groups.splice(idx, 1);
    if (!moved?.root) return;
    // source の整理（B案では単一 group でも解体しない）
    if (sourcePs.groups.length === 0) {
      if (typeof internal.detachNodeById === 'function') internal.detachNodeById(sourcePs.id);
    } else if (!sourcePs.groups.some(g => g && g.id === sourcePs.activeGroupId)) {
      sourcePs.activeGroupId = sourcePs.groups[0].id;
    }
    // 新カラムとして挿入
    if (typeof GBLayout?.insertFreeNodeAsColumn === 'function') {
      GBLayout.insertFreeNodeAsColumn(moved.root, targetColumnId, position);
    } else {
      if (typeof GBLayout?.render === 'function') GBLayout.render();
      if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
    }
    _pushPanelsetLayoutHistory('レイアウト: パネルセット移動', before, moved.id || '');
  }

  // 現在のアクティブグループの root を描画
  function renderActiveGroupContent(panelsetNode, depth) {
    const wrap = document.createElement('div');
    wrap.className = 'gb-panelset-content';
    const active = Array.isArray(panelsetNode.groups)
      ? panelsetNode.groups.find(g => g && g.id === panelsetNode.activeGroupId)
      : null;
    if (active?.root && typeof GBLayout?.renderNode === 'function') {
      wrap.appendChild(GBLayout.renderNode(active.root, depth));
    }
    return wrap;
  }

  function switchGroup(panelsetNode, newGroupId, options) {
    if (!panelsetNode || !newGroupId) return;
    if (panelsetNode.activeGroupId === newGroupId) return;
    const exists = (panelsetNode.groups || []).some(g => g && g.id === newGroupId);
    if (!exists) return;
    panelsetNode.activeGroupId = newGroupId;
    if (!options?.deferRender && typeof GBLayout?.render === 'function') GBLayout.render();
    if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
  }

  // 2 つの列ノード（または panelset）を結合して 1 つの panelset を形成する。
  // target: 受け側の列ノード（ツリー内の位置を保持）
  // source: ドラッグ側の列ノード（ツリーから切り離されて groups に追加される）
  // 戻り値: 新しく形成された（または拡張された）panelset ノード
  function mergeColumns(target, source) {
    if (!target || !source) return null;
    // どちらかが既に panelset なら、その groups に他方を追加してマージ
    if (target.type === 'panelset') {
      const incoming = (source.type === 'panelset')
        ? (source.groups || [])
        : [createGroup(source)];
      incoming.forEach((g) => { if (g?.root) target.groups.push(g); });
      target.activeGroupId = incoming[0]?.id || target.activeGroupId;
      return target;
    }
    if (source.type === 'panelset') {
      const wrapped = createGroup(target);
      source.groups.unshift(wrapped);
      source.activeGroupId = wrapped.id;
      return source;
    }
    const gA = createGroup(target);
    const gB = createGroup(source);
    return createPanelSetNode([gA, gB], gB.id);
  }

  // ==========================================================================
  // Phase 3: renderDock — CSP パレット方式の常設ドックバー + 本体構造
  // ==========================================================================
  // パネル「+」ポップアップ (gb-outliner-search.part02.js の PANEL_MENU_SECTIONS) と
  // 完全に一致させる。追加種別はポップアップ側に合わせて更新すること。
  const _TAB_TYPE_ICON_MAP = {
    // 作業パネル
    folder: 'folder',
    page: 'page',
    scriptnote: 'bookOpenText',
    database: 'db',
    board: 'presentation',
    calendar: 'calendar',
    // 補助パネル
    outliner: 'folderTree',
    preview: 'tvMinimal',
    detail: 'slidersHorizontal',
    version: 'gitBranch',
    chat: 'messagesSquare',
    history: 'history',
    annotation: 'squarePen',
    tags: 'tag',
    information: 'info',
    backlinks: 'fileSymlink',
    'file-theme': 'palette',
    subpanel: 'panelRight',
    // その他
    search: 'search',
  };
  function _dockTabTypeIconName(type) {
    if (typeof uiTypeIconName === 'function') {
      const shared = uiTypeIconName(type);
      if (shared) return shared;
    }
    if (typeof GBTabs !== 'undefined' && typeof GBTabs.tabIcon === 'function') {
      const shared = GBTabs.tabIcon(type);
      if (shared) return shared;
    }
    return _TAB_TYPE_ICON_MAP[type] || 'page';
  }
  function _dockTabTypeIcon(type, size) {
    const name = _dockTabTypeIconName(type);
    return (typeof lucide === 'function') ? lucide(name, size) : '';
  }
  function _railIcon(iconName, size) {
    if (_TAB_TYPE_ICON_MAP[iconName]) return _dockTabTypeIcon(iconName, size);
    return (typeof lucide === 'function') ? lucide(iconName || 'page', size) : '';
  }
  function _collectPanesInGroup(root) {
    const out = [];
    function walk(n) {
      if (!n) return;
      if (n.type === 'pane') { out.push(n); return; }
      if (n.type === 'split' && Array.isArray(n.children)) n.children.forEach(walk);
      // ネストした panelset 配下には潜らない。各 panelset は自前の dockBar を持つため、
      // ここで拾うと外側の dockBar に内側のアイコンが重複表示されてしまう。
    }
    walk(root);
    return out;
  }

  function _fixedDockSide(panelsetNode) {
    if (panelsetNode?.meldexRole === 'left-sidebar') return 'left';
    if (panelsetNode?.meldexRole === 'right-sidebar') return 'right';
    return '';
  }

  function _setPanelsetCollapsed(panelsetNode, collapsed, options) {
    if (!panelsetNode) return false;
    if (typeof GBLayout?.setNodeCollapsed === 'function') {
      return !!GBLayout.setNodeCollapsed(panelsetNode.id, collapsed, options || {});
    }
    panelsetNode.collapsed = !!collapsed;
    if (typeof GBLayout?.render === 'function') GBLayout.render();
    if (!options?.skipSave && typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
    return true;
  }

  function _appendRailSeparator(dockBar) {
    const sep = document.createElement('div');
    sep.className = 'gb-dock-rail-separator';
    dockBar.appendChild(sep);
  }

  function _assignRailIconPaletteIndexes(dockBar) {
    if (!dockBar) return;
    const buttons = [...dockBar.querySelectorAll('.gb-dock-icon')];
    buttons.forEach((btn, index) => {
      btn.dataset.themeRailIcon = 'palette';
      btn.dataset.themeRailPaletteIndex = String(index % 10);
    });
  }

  function _railButton(className, iconName, title, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className || 'gb-dock-icon';
    btn.title = title || '';
    btn.setAttribute('aria-label', title || '');
    btn.innerHTML = _railIcon(iconName, 20);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof onClick === 'function') onClick(e, btn);
    });
    return btn;
  }

  function _toggleRailTitle(side, collapsed) {
    if (side === 'left') return collapsed ? 'フォルダツリーを開く' : 'フォルダツリーを閉じる';
    return collapsed ? '右サイドバーを開く' : '右サイドバーを閉じる';
  }

  function _toggleRailIcon(side, collapsed) {
    if (side === 'left') return collapsed ? 'panelLeftOpen' : 'panelLeftClose';
    return collapsed ? 'panelRightOpen' : 'panelRightClose';
  }

  function _renderRailToggle(panelsetNode, side) {
    const iconName = _toggleRailIcon(side, !!panelsetNode.collapsed);
    const btn = _railButton(
      'gb-dock-icon gb-dock-rail-toggle',
      iconName,
      _toggleRailTitle(side, !!panelsetNode.collapsed),
      () => {
        const activePaneId = side === 'left' ? _mainPaneIdForRailApp() : '';
        _setPanelsetCollapsed(panelsetNode, !panelsetNode.collapsed, {
          activePaneId,
          skipActivePaneCallback: true,
        });
      }
    );
    btn.dataset.e2eId = side === 'left' ? 'fixed-left-rail-toggle' : 'fixed-right-rail-toggle';
    return btn;
  }

  const _LEFT_APP_ITEMS = Object.freeze([
    { type: 'folder', label: 'フォルダ', icon: 'folder' },
    { type: 'page', label: 'ノート', icon: 'page', standalone: 'note-standalone.html' },
    { type: 'scriptnote', label: 'シナリオ', icon: 'scriptnote', standalone: 'scenario-standalone.html' },
    { type: 'database', label: 'シート', icon: 'database', standalone: 'sheet-standalone.html' },
    { type: 'board', label: 'ボード', icon: 'board', standalone: 'board-standalone.html' },
    { type: 'form-app', label: 'フォーム', icon: 'clipboardList' },
    { type: 'map', label: 'マップ', icon: 'map' },
    { type: 'calendar', label: 'スケジュール', icon: 'calendar' },
    { type: 'preview', label: 'ビューワー', icon: 'panelTop', standalone: 'viewer.html' },
  ]);

  function _mainPaneIdForRailApp() {
    if (typeof GBPaneDefaultLayout !== 'undefined' && typeof GBPaneDefaultLayout.resolveMainPaneId === 'function') {
      const mainPaneId = GBPaneDefaultLayout.resolveMainPaneId({ contentOnly: true });
      if (mainPaneId) return mainPaneId;
    }
    return (typeof GBLayout !== 'undefined' ? GBLayout.activePane : '') || '';
  }

  async function _openRailAppInMain(type) {
    const mainPaneId = _mainPaneIdForRailApp();
    if (mainPaneId && GBLayout.isPaneLocked?.(mainPaneId)) {
      if (typeof showStatus === 'function') showStatus('ロック中のパネルには開けません', true);
      return;
    }
    if (mainPaneId && typeof GBLayout?.setActivePane === 'function') {
      GBLayout.setActivePane(mainPaneId, { skipCallback: true });
    }
    if (type === 'preview' && typeof window.addPanelMenuTool === 'function') {
      return window.addPanelMenuTool(type, { paneId: mainPaneId });
    }
    if (!['folder', 'calendar', 'preview'].includes(type)) {
      if (localStorage.getItem('gb:rail-app-launch-mode') === 'last' && typeof navOpen === 'function') {
        const entries = typeof _readStorageArray === 'function'
          ? [..._readStorageArray('meldex-rail-last-files'), ..._readStorageArray('meldex-recent')] : [];
        const entry = entries.find(item => item?.path && typeof _railAppType === 'function' && _railAppType(item.type) === type);
        if (entry) {
          const openEntry = { ...entry, type: entry.type === 'scenario' ? 'scriptnote' : entry.type };
          try { return await navOpen(openEntry, { paneId: mainPaneId, preferTargetPane: true }); }
          catch (err) {
            if (typeof showStatus === 'function') showStatus(err.userMessage || '最後に開いたファイルを開けませんでした', true);
            return;
          }
        }
      }
      if (typeof window.addPanelMenuTool === 'function') return window.addPanelMenuTool(type, { paneId: mainPaneId });
    }
    if (typeof window.openToolTab === 'function') {
      window.openToolTab(type, { paneId: mainPaneId, preferTargetPane: true });
      return;
    }
    if (typeof window.addPanelMenuTool === 'function') {
      window.addPanelMenuTool(type, { paneId: mainPaneId });
    }
  }

  function _openStandaloneUrl(url) {
    if (!url) return;
    if (typeof _open_app_window_js === 'function') {
      _open_app_window_js(url);
      return;
    }
    window.open(url, '_blank', 'width=1000,height=720,menubar=no,toolbar=no,location=no');
  }

  function _showRailAppMenu(e, item) {
    e.preventDefault();
    e.stopPropagation();
    document.querySelectorAll('.gb-context-menu, .ab-dropdown.gb-rail-app-menu').forEach(menu => menu.remove());
    const menu = document.createElement('div');
    menu.className = 'ab-dropdown gb-rail-app-menu';
    menu.style.cssText = 'position:fixed;z-index:10060;min-width:190px;';
    const addItem = (actionId, label, icon, fn, disabled) => {
      const row = document.createElement('div');
      row.className = 'ab-dropdown-item';
      row.dataset.e2eId = `fixed-left-rail-app-menu-${item.type}-${actionId}`;
      row.setAttribute('role', 'menuitem');
      if (disabled) {
        row.style.opacity = '0.5';
        row.style.cursor = 'default';
        row.setAttribute('aria-disabled', 'true');
      }
      const iconEl = document.createElement('span');
      iconEl.className = 'gb-rail-app-menu-icon';
      iconEl.innerHTML = _railIcon(icon, 16);
      const labelEl = document.createElement('span');
      labelEl.className = 'gb-rail-app-menu-label';
      labelEl.textContent = label;
      row.appendChild(iconEl);
      row.appendChild(labelEl);
      if (!disabled) {
        row.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          menu.remove();
          fn();
        });
      }
      menu.appendChild(row);
    };
    addItem('open-main', 'メインパネルで開く', item.icon, () => _openRailAppInMain(item.type));
    addItem('open-standalone', '単独アプリとして起動', 'externalLink', () => _openStandaloneUrl(item.standalone), !item.standalone);
    document.body.appendChild(menu);
    const anchor = e.currentTarget || e.target;
    const closeMenu = (restoreFocus) => {
      menu.remove();
      document.removeEventListener('pointerdown', closeOnPointerDown, true);
      document.removeEventListener('keydown', closeOnKeyDown, true);
      if (restoreFocus && typeof focusMeldexDropdownTrigger === 'function') focusMeldexDropdownTrigger(anchor);
    };
    const closeOnPointerDown = (ev) => {
      if (!menu.contains(ev.target)) closeMenu(false);
    };
    const closeOnKeyDown = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu(true);
    };
    if (anchor && typeof positionPopup === 'function') positionPopup(menu, anchor.getBoundingClientRect());
    else if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
    setTimeout(() => {
      document.addEventListener('pointerdown', closeOnPointerDown, true);
      document.addEventListener('keydown', closeOnKeyDown, true);
    }, 0);
  }

  function _rightRailStandaloneUrl(tab) {
    const type = tab?.type || '';
    if (type === 'preview') return 'viewer.html';
    if (type === 'chat') return 'Meldex.html?single=1&standaloneApp=chat';
    return '';
  }

  function _showRightRailToolMenu(e, activateFn, tab) {
    e.preventDefault();
    e.stopPropagation();
    document.querySelectorAll('.gb-context-menu, .ab-dropdown.gb-rail-app-menu').forEach(menu => menu.remove());
    const menu = document.createElement('div');
    menu.className = 'ab-dropdown gb-rail-app-menu';
    menu.style.cssText = 'position:fixed;z-index:10060;min-width:190px;';
    const addItem = (actionId, label, icon, fn, disabled) => {
      const row = document.createElement('div');
      row.className = 'ab-dropdown-item';
      row.dataset.e2eId = `fixed-right-rail-tool-menu-${tab?.type || 'tool'}-${actionId}`;
      row.setAttribute('role', 'menuitem');
      if (disabled) {
        row.style.opacity = '0.5';
        row.style.cursor = 'default';
        row.setAttribute('aria-disabled', 'true');
      }
      const iconEl = document.createElement('span');
      iconEl.className = 'gb-rail-app-menu-icon';
      iconEl.innerHTML = _railIcon(icon, 16);
      const labelEl = document.createElement('span');
      labelEl.className = 'gb-rail-app-menu-label';
      labelEl.textContent = label;
      row.appendChild(iconEl);
      row.appendChild(labelEl);
      if (!disabled) {
        row.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          menu.remove();
          fn();
        });
      }
      menu.appendChild(row);
    };
    const standaloneUrl = _rightRailStandaloneUrl(tab);
    addItem('open-sidebar', '右サイドバーで開く', tab?.type || 'panelRight', activateFn);
    addItem('open-standalone', '単独アプリとして起動', 'externalLink', () => _openStandaloneUrl(standaloneUrl), !standaloneUrl);
    document.body.appendChild(menu);
    const anchor = e.currentTarget || e.target;
    if (anchor && typeof positionPopup === 'function') positionPopup(menu, anchor.getBoundingClientRect());
    else if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
    setTimeout(() => {
      const close = (ev) => {
        if (!menu.contains(ev.target)) {
          menu.remove();
          document.removeEventListener('pointerdown', close, true);
        }
      };
      document.addEventListener('pointerdown', close, true);
    }, 0);
  }

  function _appendLeftRailApps(dockBar) {
    _appendRailSeparator(dockBar);
    _LEFT_APP_ITEMS.forEach((item) => {
      if (item.type === 'map' && (typeof MeldexMapDocument === 'undefined' || !MeldexMapDocument.isAvailable())) return;
      const btn = _railButton('gb-dock-icon gb-dock-rail-app', item.icon, `${item.label}をメインパネルで開く`, () => {
        _openRailAppInMain(item.type);
      });
      btn.dataset.e2eId = `fixed-left-rail-app-${item.type}`;
      btn.dataset.railAppType = item.type;
      btn.setAttribute('aria-haspopup', 'menu');
      btn.addEventListener('contextmenu', (e) => _showRailAppMenu(e, item));
      if (typeof addLongPressHandler === 'function') {
        addLongPressHandler(btn, (e) => _showRailAppMenu(e, item));
      }
      dockBar.appendChild(btn);
    });
    syncLeftRailActiveApp(dockBar);
  }

  function syncLeftRailActiveApp(root = document) {
    const paneId = _mainPaneIdForRailApp();
    const pane = GBLayout?.findNode?.(GBLayout.root, paneId)?.node;
    const tabType = pane?.tabs?.[pane.activeTabIndex]?.type || '';
    const type = ['pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form'].includes(tabType)
      ? 'database' : tabType;
    root.querySelectorAll('.gb-dock-rail-app[data-rail-app-type]').forEach(btn => {
      const active = btn.dataset.railAppType === type;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  // 右レールの一番下に置くクイックメモ。Desktop はローカル保存、Cloud は
  // standalone の Cloud adapter を使い、同じUIから別契約を明示的に選ぶ。
  function _isQuickMemoRailAvailable() {
    return typeof GBQuickMemoPanel !== 'undefined';
  }

  function _appendRightRailQuickMemo(dockBar) {
    if (!_isQuickMemoRailAvailable()) return;
    const btn = _railButton('gb-dock-icon gb-dock-rail-quick-memo', 'notebookPen', 'クイックメモを別ウィンドウで開く', () => {
      GBQuickMemoPanel.openStandalone();
    });
    btn.dataset.e2eId = 'fixed-right-rail-quick-memo';
    dockBar.appendChild(btn);
    if (typeof GBQuickMemoPanel.syncRailButton === 'function') GBQuickMemoPanel.syncRailButton();
  }

  // 右レールのチャットボタンの開閉表示を、描画し直さずに現在の状態へ合わせる。
  function syncRightRailChatButton() {
    if (!window.GBChatSidebar || typeof document === 'undefined') return;
    const open = window.GBChatSidebar.isOpen();
    const title = open ? 'チャットを閉じる' : 'チャットを開く';
    document.querySelectorAll('.gb-dock-rail-chat').forEach(button => {
      button.classList.toggle('active', open);
      button.setAttribute('aria-pressed', String(open));
      button.setAttribute('aria-expanded', String(open));
      button.title = title;
      button.setAttribute('aria-label', title);
    });
  }

  function _appendRightRailChat(dockBar) {
    if (!window.GBChatSidebar) return;
    const open = window.GBChatSidebar.isOpen();
    const button = _railButton('gb-dock-icon gb-dock-rail-chat', 'messagesSquare', open ? 'チャットを閉じる' : 'チャットを開く', () => window.GBChatSidebar.toggle());
    button.dataset.tabType = 'chat';
    button.dataset.e2eId = 'fixed-right-rail-chat';
    button.classList.toggle('active', open);
    button.setAttribute('aria-pressed', String(open));
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-controls', 'rp-chat');
    dockBar.appendChild(button);
    if (window.MeldexAutoLauncher?.available()) {
      // 2026-12-07: 本体内のフロートパネルは撤去。押すとオートの単独アプリを起動する。
      const auto = _railButton('gb-dock-icon gb-dock-rail-auto', window.MeldexAutoLauncher.icon || 'clapperboard', 'オートアプリを開く', () => window.MeldexAutoLauncher.open());
      auto.dataset.e2eId = 'fixed-right-rail-auto';
      auto.dataset.tabType = 'auto';
      dockBar.appendChild(auto);
    }
    const annotate = _railButton('gb-dock-icon gb-dock-rail-annotate', 'pencil', 'アノテートツール', () => toggleAnnotationToolbar());
    annotate.dataset.tabType = 'annotate-tool';
    annotate.dataset.e2eId = 'fixed-right-rail-annotate';
    annotate.setAttribute('aria-controls', 'ann-toolbar');
    annotate.classList.toggle('active', typeof ann !== 'undefined' && ann.active);
    annotate.setAttribute('aria-expanded', String(typeof ann !== 'undefined' && ann.active));
    annotate.setAttribute('aria-pressed', String(typeof ann !== 'undefined' && ann.active));
    dockBar.appendChild(annotate);
  }

  function renderDock(panelsetNode, depth) {
    if (['chat-sidebar', 'subpanel-workspace'].includes(panelsetNode.meldexRole)) {
      const column = document.createElement('div');
      column.className = 'gb-column gb-dock gb-chat-sidebar' + (panelsetNode.collapsed ? ' gb-dock-collapsed' : '');
      column.dataset.panelsetId = panelsetNode.id;
      column.dataset.columnNodeId = panelsetNode.id;
      column.style.cssText = 'display:flex;width:100%;height:100%;min-width:0;min-height:0;';
      if (!panelsetNode.collapsed) {
        const group = panelsetNode.groups.find(item => item.id === panelsetNode.activeGroupId) || panelsetNode.groups[0];
        const body = document.createElement('div');
        body.className = 'gb-dock-body';
        body.style.cssText = 'display:flex;flex:1;min-width:0;min-height:0;overflow:hidden;';
        if (group?.root) body.appendChild(GBLayout.renderNode(group.root, depth));
        column.appendChild(body);
      }
      return column;
    }
    const col = document.createElement('div');
    col.className = 'gb-column gb-dock';
    const fixedSide = _fixedDockSide(panelsetNode);
    if (fixedSide) {
      col.classList.add('gb-dock-fixed', 'gb-dock-fixed-' + fixedSide);
      col.dataset.fixedDockSide = fixedSide;
    }
    if (panelsetNode.collapsed) col.classList.add('gb-dock-collapsed');
    col.dataset.columnNodeId = panelsetNode.id || '';
    col.dataset.panelsetId = panelsetNode.id || '';
    col.style.display = 'flex';
    col.style.flexDirection = 'row';
    col.style.width = '100%';
    col.style.height = '100%';
    // 固定レールのカラムだけは minWidth を 0 にしない。0 にすると分割比率や
    // ウィンドウ縮小でカラムがレール幅を下回り、レールの右端が親の
    // overflow:hidden に切られる。CSS 側の下限（--gb-rail-width）に任せる。
    col.style.minWidth = fixedSide ? '' : '0';
    col.style.minHeight = '0';

    // ==== 単一グループ判定 ====
    // groups が 1 件だけなら、それが pane の複数タブでも split でも通常カラムとして扱い、
    // ドックバーは描画しない。ドックバーは複数カラム/group を重ねた panelset のための UI。
    const _groups = Array.isArray(panelsetNode.groups) ? panelsetNode.groups : [];
    const _isSingleGroupExpanded = _groups.length === 1 && !panelsetNode.collapsed && !fixedSide;

    if (_isSingleGroupExpanded) {
      const body = document.createElement('div');
      body.className = 'gb-dock-body';
      body.style.flex = '1 1 auto';
      body.style.minWidth = '0';
      body.style.minHeight = '0';
      body.style.overflow = 'hidden';
      body.style.display = 'flex';
      body.style.flexDirection = 'column';
      if (typeof GBLayout?.renderNode === 'function') {
        body.appendChild(GBLayout.renderNode(_groups[0].root, depth));
      }
      col.appendChild(body);
      return col;
    }

    // ==== ドックバー（右32px 常設） ====
    const dockBar = document.createElement('div');
    dockBar.className = 'gb-dock-bar';
    if (fixedSide) dockBar.classList.add('gb-dock-bar-fixed', 'gb-dock-bar-' + fixedSide);
    dockBar.dataset.panelsetId = panelsetNode.id || '';

    if (fixedSide) {
      dockBar.appendChild(_renderRailToggle(panelsetNode, fixedSide));
      if (fixedSide === 'left') _appendLeftRailApps(dockBar);
      else _appendRailSeparator(dockBar);
    } else {
      // ドラッグハンドル
      const dragHandle = document.createElement('span');
      dragHandle.className = 'gb-dock-bar-handle';
      dragHandle.draggable = _isFreeLayoutUiEnabled();
      dragHandle.title = 'ドラッグ: ドック移動';
      dragHandle.innerHTML = (typeof lucide === 'function') ? lucide('gripHorizontal', 14) : '::';
      dragHandle.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
      dragHandle.addEventListener('dragstart', (e) => {
        if (!_isFreeLayoutUiEnabled()) {
          e.preventDefault();
          return;
        }
        e.stopPropagation();
        try {
          e.dataTransfer.setData('application/x-gb-column', JSON.stringify({ nodeId: panelsetNode.id }));
          e.dataTransfer.effectAllowed = 'move';
        } catch {}
      });
      dragHandle.addEventListener('dragend', () => {
        if (typeof GBDocking !== 'undefined' && typeof GBDocking.hideIndicator === 'function') {
          GBDocking.hideIndicator();
        }
      });
      if (_isFreeLayoutUiEnabled()) dockBar.appendChild(dragHandle);
    }

    // Phase 4: ドックバー本体にドロップで groups 末尾に挿入
    dockBar.addEventListener('dragover', (e) => {
      if (!_isFreeLayoutUiEnabled()) return;
      const types = e.dataTransfer?.types;
      const isGroup = types?.includes?.('application/x-gb-panelset-group');
      if (!isGroup) return;
      // 見出しが先に dragover を処理している場合はそちらに委譲
      if (e.target?.closest?.('.gb-dock-tab-header')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });
    dockBar.addEventListener('drop', (e) => {
      if (!_isFreeLayoutUiEnabled()) return;
      const types = e.dataTransfer?.types;
      const isGroup = types?.includes?.('application/x-gb-panelset-group');
      if (!isGroup) return;
      if (e.target?.closest?.('.gb-dock-tab-header')) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        const data = JSON.parse(e.dataTransfer.getData('application/x-gb-panelset-group') || '{}');
        if (!data.panelsetId || !data.groupId) return;
        if (data.panelsetId === panelsetNode.id) return; // 同 panelset 内の末尾drop は active 切替で代替
        if (typeof GBDocking !== 'undefined' && typeof GBDocking.hasLockedPaneInNode === 'function' && GBDocking.hasLockedPaneInNode(panelsetNode.id)) {
          if (typeof showStatus === 'function') showStatus('ロック中のパネルには追加できません', true);
          return;
        }
        if (typeof GBDocking !== 'undefined' && typeof GBDocking.hasLockedPaneInGroup === 'function' && GBDocking.hasLockedPaneInGroup(data.panelsetId, data.groupId)) {
          if (typeof showStatus === 'function') showStatus('ロック中のパネルを含むグループは移動できません', true);
          return;
        }
        moveGroupToPanelset(data.panelsetId, data.groupId, panelsetNode.id);
      } catch {}
    });

    const groups = Array.isArray(panelsetNode.groups) ? panelsetNode.groups : [];
    const multiGroup = groups.length >= 2;

    // ==== 各 group 分の見出し + パネルアイコン ====
    let _totalIconCount = 0;
    // ボタン1個ずつへの直接 addEventListener はやめ、dockBar 側の委譲リスナ1つで
    // click/dblclick をまとめて処理する（pointerdownからclickまでの間に別要因の
    // 再描画が挟まりクリックを取りこぼす問題への対策）。dockBar 自体は毎回 render
    // のたびに作り直されるDOMなので、このMapとリスナも同じ寿命で毎回作り直して
    // よい（同じ dockBar に重複登録される心配はない）。
    const _dockIconContexts = new Map();
    if (fixedSide === 'left') {
      // 左レールはフォルダツリー開閉とメインアプリ起動だけに限定する。
    } else groups.forEach((g) => {
      if (!g?.root) return;
      const isActiveGroup = g.id === panelsetNode.activeGroupId;

      // 各 group の間には視覚的な区切りとして空のスペーサーのみ置く。
      // 以前は clickable なドックタブ見出しだったが、タブアイコンクリックで
      // switchGroup されるためボタンとしては不要（スペーサーだけ残す）。
      if (multiGroup && !fixedSide) {
        const spacer = document.createElement('div');
        spacer.className = 'gb-dock-tab-spacer';
        dockBar.appendChild(spacer);
      }

      // 各パネル（pane）のタブをアイコン列挙
      const panes = _collectPanesInGroup(g.root);
      panes.forEach((pane) => {
        (pane.tabs || []).forEach((tab, tabIdx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'gb-dock-icon';
          // 右サイドバーを閉じている間は、保存している「次に開くタブ」と
          // 現在画面に開いているタブを区別する。折りたたみ中に active を残すと、
          // 何も表示していないのにオプション等がオンに見えてしまう。
          const isActiveTab = (pane.activeTabIndex === tabIdx) && isActiveGroup && !panelsetNode.collapsed;
          if (isActiveTab) btn.classList.add('active');
          btn.setAttribute('aria-pressed', isActiveTab ? 'true' : 'false');
          btn.dataset.paneId = pane.id;
          btn.dataset.tabId = tab.id || '';
          btn.dataset.groupId = g.id;
          btn.dataset.panelsetId = panelsetNode.id;
          btn.dataset.tabType = tab.type || '';
          btn.dataset.e2eId = `dock-${panelsetNode.id}-${g.id}-${pane.id}-${tab.id || tabIdx}`;
          btn.title = tab.label || '';
          btn.innerHTML = _dockTabTypeIcon(tab.type, 18);
          const preserveWorkActive = typeof GBLayout?.isPassivePaneType === 'function'
            && GBLayout.isPassivePaneType(tab.type, tab, pane);
          // 展開中の固定右レールの切替ではルートレイアウトを再描画しない。メインパネルの
          // DOM・選択・スクロールを保持したまま、右サイドバー本体だけ差し替える。
          const switchFixedRightRailContent = () => {
            if (!body.isConnected) return;
            const previousGroup = groups.find(item => item?.id === panelsetNode.activeGroupId);
            // 同じアイコンの再選択でも本体DOMを作り直すため、現在の
            // ライブコンテナを先に退避する。省略すると設定欄自体が消失する。
            if (previousGroup?.root) {
              _collectPanesInGroup(previousGroup.root).forEach(previousPane => {
                if (typeof GBPaneBridge?.retractPaneContent === 'function') {
                  GBPaneBridge.retractPaneContent(previousPane.id);
                }
                if (GBLayout?.paneMap) delete GBLayout.paneMap[previousPane.id];
              });
            }
            panelsetNode.activeGroupId = g.id;
            pane.activeTabIndex = tabIdx;
            // 閉じた右レールでも次のパネルの枠を先に作る。展開で全体描画へ
            // 戻ると、メインのビューワーやシートまで取り付け直してしまう。
            body.replaceChildren();
            if (g.root && typeof GBLayout?.renderNode === 'function') {
              body.appendChild(GBLayout.renderNode(g.root, depth));
            }
            if (panelsetNode.collapsed) {
              _setPanelsetCollapsed(panelsetNode, false, {
                skipActivePaneCallback: true, rightDockContentPrepared: true,
              });
              if (!body.isConnected) {
                // 局所切替が使えない画面では、全体描画で新しくできた枠だけを更新する。
                if (typeof GBPaneBridge?.refreshPaneAfterTabSwitch === 'function') {
                  GBPaneBridge.refreshPaneAfterTabSwitch(pane.id, { previousActivePane: null });
                }
                return;
              }
            }
            dockBar.querySelectorAll('.gb-dock-icon[data-tab-id]').forEach(icon => {
              const active = icon.dataset.groupId === g.id
                && icon.dataset.paneId === pane.id
                && icon.dataset.tabId === (tab.id || '');
              icon.classList.toggle('active', active);
              icon.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            if (typeof GBPaneBridge?.refreshPaneAfterTabSwitch === 'function') {
              GBPaneBridge.refreshPaneAfterTabSwitch(pane.id, { previousActivePane: null });
            }
            if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
          };
          const activateFixedTab = () => {
            if (fixedSide === 'right') recordRightRailSwitch(pane.id, tab.id || '');
            if (fixedSide === 'right') {
              switchFixedRightRailContent();
              return;
            }
            panelsetNode.activeGroupId = g.id;
            pane.activeTabIndex = tabIdx;
            if (panelsetNode.collapsed) {
              _setPanelsetCollapsed(panelsetNode, false, { skipActivePaneCallback: true });
            } else {
              if (typeof GBLayout?.render === 'function') GBLayout.render();
              if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
            }
          };
          // Phase 5: D4 仕様 (click/dblclick 分岐)
          //   折りたたみ時: click=ポップアップ / dblclick=展開+アクティブ化
          //   展開時:       click=アクティブ化 / dblclick=折りたたみ
          // 実処理は dockBar の委譲リスナ（このforEachの外）にまとめる。ここでは
          // クリック時に必要な文脈だけ btn 単位で登録する。
          _dockIconContexts.set(btn, { pane, tab, tabIdx, g, activateFixedTab, preserveWorkActive });
          if (fixedSide === 'right') {
            btn.setAttribute('aria-haspopup', 'menu');
            btn.addEventListener('contextmenu', (e) => _showRightRailToolMenu(e, activateFixedTab, tab));
            if (typeof addLongPressHandler === 'function') {
              addLongPressHandler(btn, (e) => _showRightRailToolMenu(e, activateFixedTab, tab));
            }
          }
          dockBar.appendChild(btn);
          _totalIconCount += 1;
        });
      });
    });
    // click/dblclick の委譲リスナ（dockBar 単位で1つ）。個々のボタンではなく
    // dockBar 側で e.target.closest('.gb-dock-icon') により対象を判定するため、
    // pointerdown〜click の間に別要因の再描画でボタンDOMが作り直されても、
    // 新しいボタン要素側で改めて発火したclickをここで確実に拾える。
    dockBar.addEventListener('click', (e) => {
      const btn = e.target.closest('.gb-dock-icon');
      if (!btn || !dockBar.contains(btn)) return;
      const ctx = _dockIconContexts.get(btn);
      if (!ctx) return;
      e.stopPropagation();
      const { pane, tab, tabIdx, g, activateFixedTab } = ctx;
      if (fixedSide) {
        // 右レールは同じ選択中アイコンをもう一度押した時に、
        // 中身だけを切り替え直さず右サイドバー全体を閉じる。
        if (fixedSide === 'right' && !panelsetNode.collapsed && btn.classList.contains('active')) {
          _setPanelsetCollapsed(panelsetNode, true, { skipActivePaneCallback: true });
          return;
        }
        activateFixedTab();
        return;
      }
      if (panelsetNode.collapsed) {
        // R7: 単体パネルのみポップアップ（ドック全体ではなく、対応タブをアクティブにしてポップアップ）
        if (typeof GBDockPopup?.open === 'function') {
          GBDockPopup.open({
            panelsetNode,
            groupId: g.id,
            paneNode: pane,
            tab,
            tabIdx,
            anchorEl: btn,
          });
        }
      } else {
        // 展開時: group をアクティブ化 + タブをアクティブ化
        switchGroup(panelsetNode, g.id);
        pane.activeTabIndex = tabIdx;
        if (typeof GBLayout?.render === 'function') GBLayout.render();
        if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
      }
    });
    dockBar.addEventListener('dblclick', (e) => {
      const btn = e.target.closest('.gb-dock-icon');
      if (!btn || !dockBar.contains(btn)) return;
      // rail-toggle/appボタン等（_dockIconContexts未登録）はdblclick対象外。
      // 旧実装でもこれらのボタンには個別のdblclickリスナが無かったため、
      // 挙動を変えないようここで context の有無を先に見る。
      const ctx = _dockIconContexts.get(btn);
      if (!ctx) return;
      if (!_isFreeLayoutUiEnabled()) {
        e.stopPropagation();
        return;
      }
      e.stopPropagation();
      const { pane, tabIdx, g, preserveWorkActive } = ctx;
      if (typeof GBDockPopup?.close === 'function') GBDockPopup.close();
      if (panelsetNode.collapsed) {
        panelsetNode.activeGroupId = g.id;
        pane.activeTabIndex = tabIdx;
        let revealed = false;
        if (typeof GBLayout?.revealPane === 'function') {
          revealed = !!GBLayout.revealPane(pane.id, { activate: !preserveWorkActive });
        }
        if (!revealed && panelsetNode.collapsed) {
          panelsetNode.collapsed = false;
          if (!preserveWorkActive && typeof GBLayout?.setActivePane === 'function') GBLayout.setActivePane(pane.id);
          if (typeof GBLayout?.render === 'function') GBLayout.render();
          if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
        }
      } else {
        panelsetNode.collapsed = true;
        if (typeof GBLayout?.render === 'function') GBLayout.render();
        if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
      }
    });
    if (fixedSide === 'right') {
      _appendRightRailQuickMemo(dockBar);
      _appendRightRailChat(dockBar);
    }
    if (fixedSide && typeof window.GBRailContract?.decorate === 'function') {
      window.GBRailContract.decorate(dockBar, fixedSide);
    }
    // ==== 本体 ====
    const body = document.createElement('div');
    body.className = 'gb-dock-body';
    body.style.flex = '1 1 auto';
    body.style.minWidth = '0';
    body.style.minHeight = '0';
    body.style.overflow = 'hidden';
    body.style.display = panelsetNode.collapsed ? 'none' : 'flex';
    body.style.flexDirection = 'column';
    const active = groups.find(g => g && g.id === panelsetNode.activeGroupId);
    if (active?.root && typeof GBLayout?.renderNode === 'function') {
      body.appendChild(GBLayout.renderNode(active.root, depth));
    }
    if (fixedSide) _assignRailIconPaletteIndexes(dockBar);
    if (fixedSide === 'left') col.appendChild(dockBar);
    col.appendChild(body);
    // ドックバーは右側に配置（body を先に、dockBar を後に追加）。
    // ただしアイコンが 1 件も無い場合（例: group.root が全てネスト panelset で
    // そちらが自前のドックバーを持つケース）は外側ドックバーを描画しない。
    // これを描画すると空の 32px バーが並び「ドックバーが二列」に見えてしまう。
    if (fixedSide === 'right' || (!fixedSide && _totalIconCount > 0)) {
      col.appendChild(dockBar);
    }
    return col;
  }

  // 固定サイドバー（フォルダツリー／右サイドバー）の開閉を、描画済みの列へその場で反映する。
  // 全体の描画し直しは、ノート本文・チャット欄などの大きな表示部品をいったん外して
  // 付け直すため、開くまでに時間がかかっていた（2026-11-12）。反映できない時は false。
  function syncFixedDockCollapsed(panelsetNode) {
    const side = _fixedDockSide(panelsetNode);
    if (!side || typeof document === 'undefined') return false;
    const col = document.querySelector(`.gb-dock-fixed-${side}[data-panelset-id="${panelsetNode.id}"]`);
    const body = col?.querySelector(':scope > .gb-dock-body');
    const toggle = col?.querySelector(':scope > .gb-dock-bar .gb-dock-rail-toggle');
    if (!col || !body || !toggle) return false;
    const collapsed = !!panelsetNode.collapsed;
    col.classList.toggle('gb-dock-collapsed', collapsed);
    body.style.display = collapsed ? 'none' : 'flex';
    const title = _toggleRailTitle(side, collapsed);
    toggle.title = title;
    toggle.setAttribute('aria-label', title);
    toggle.innerHTML = _railIcon(_toggleRailIcon(side, collapsed), 20);
    if (side === 'right') {
      const activeGroup = (panelsetNode.groups || []).find(group => group?.id === panelsetNode.activeGroupId);
      const activePaneTabs = new Map();
      if (activeGroup?.root) {
        _collectPanesInGroup(activeGroup.root).forEach(pane => {
          const tab = (pane.tabs || [])[pane.activeTabIndex];
          if (tab) activePaneTabs.set(pane.id, tab.id || '');
        });
      }
      col.querySelectorAll(':scope > .gb-dock-bar .gb-dock-icon[data-tab-id]').forEach(icon => {
        const active = !collapsed
          && icon.dataset.groupId === activeGroup?.id
          && activePaneTabs.get(icon.dataset.paneId) === icon.dataset.tabId;
        icon.classList.toggle('active', active);
        icon.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (!collapsed) {
        window.MeldexTagManagement?.flushDeferredTargetSync?.();
        window._flushDeferredFileInfoPanel?.();
        document.dispatchEvent(new CustomEvent('meldex:right-rail-revealed'));
      }
    }
    return true;
  }

  // ボード等から右サイドバーの特定ツールを開く場合も、ユーザーがレールアイコンを
  // 押した時と同じ局所切替を通す。GBLayout.render() でメインペインまで作り直すと、
  // D&D直後でまだ保存待ちのボード内容を失うため、描画済みレールがある時は全体再描画しない。
  function activateFixedRightRailTab(panelsetNode, groupId, paneId, tabId) {
    if (_fixedDockSide(panelsetNode) !== 'right' || typeof document === 'undefined') return false;
    const col = document.querySelector(`.gb-dock-fixed-right[data-panelset-id="${panelsetNode.id}"]`);
    const icon = [...(col?.querySelectorAll(':scope > .gb-dock-bar .gb-dock-icon[data-tab-id]') || [])]
      .find(item => item.dataset.groupId === groupId
        && item.dataset.paneId === paneId
        && item.dataset.tabId === (tabId || ''));
    if (!icon) return false;
    icon.click();
    return true;
  }

  // groups が 1 件になった panelset を解体し、唯一の group.root を返す。
  // 呼び出し側がツリー内の該当位置をこの戻り値で置換する。
  function extractSoleGroupRoot(panelsetNode) {
    if (!panelsetNode || panelsetNode.type !== 'panelset') return null;
    const groups = (panelsetNode.groups || []).filter(g => g && g.root);
    if (groups.length !== 1) return null;
    return groups[0].root;
  }

  window.GBPanelSet = {
    createGroup,
    createPanelSetNode,
    renderPanelSetTabbar,
    renderActiveGroupContent,
    renderGroupIconButton,
    renderDock,
    syncFixedDockCollapsed,
    activateFixedRightRailTab,
    syncRightRailChatButton,
    syncLeftRailActiveApp,
    collectGroupTabTypes,
    switchGroup,
    closeGroup,
    mergeColumns,
    extractSoleGroupRoot,
    moveGroupToPanelset,
    reorderOrMoveGroup,
    dropGroupOnPane,
    insertGroupAsColumn,
    recordRightRailSwitch,
    rightRailNavigationState,
    navigateRightRail,
  };
})();
