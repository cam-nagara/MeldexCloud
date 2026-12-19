/* gb-scriptnote-filter.js: シナリオのタイプ/採用状況フィルタ UI */

Object.assign(ScriptNoteEditor.prototype, {

  // フィルタメニューで絞り込みを変えた時に呼ばれる。絞り込みは表示中のビューへ保存する
  // （旧機能のフィルタプリセット選択欄は、ビュータブへ置き換えた）。
  _setFilterPresetSelection(value) {
    this._activeFilterPreset = value;
    this._onScenarioFilterChanged?.();
  },

  _rebindRoleFilters(beforeRoles, afterRoles) {
    const namesById = new Map(afterRoles.filter(item => item?.id).map(item => [item.id, item.name]));
    const renamed = new Map(beforeRoles
      .filter(item => namesById.has(item?.id) && namesById.get(item.id) !== item.name)
      .map(item => [item.name, namesById.get(item.id)]));
    let changed = false;
    for (const key of ['_filterRoles', '_hideRoles']) {
      const values = this[key];
      if (!(values instanceof Set) || ![...values].some(name => renamed.has(name))) continue;
      this[key] = new Set([...values].map(name => renamed.get(name) ?? name));
      changed = true;
    }
    // ビューの絞り込み条件（この文書内）も同じ名前へ付け替える。
    this._renameScenarioViewRoles?.(renamed);
    if (changed) this._syncFilterButtonState?.();
  },

  _isRoleVisible(roleOrRow, statusValue = '') {
    const row = roleOrRow && typeof roleOrRow === 'object' ? roleOrRow : null;
    const role = row ? String(row.role || '') : String(roleOrRow || '');
    const status = row ? String(row.status || '') : String(statusValue || '');
    // タイプ・キャラの絞り込みも非表示指定も無い時は、行ごとのタイプ解決と鍵の集合作りを省く
    // （行追加1回につき全行×数回呼ばれる。空の非表示集合はどの行にも当たらないので結果は同じ）。
    if (!this._filterRoles && !(this._hideRoles && this._hideRoles.size)) {
      if (this.doc?.editor?.statusEnabled) {
        if (this._hideStatuses && this._hideStatuses.has(status)) return false;
        if (this._filterStatuses && !this._filterStatuses.has(status)) return false;
      }
      return true;
    }
    const effective = globalThis.GBScriptNoteRoleModel?.getEffectiveRole?.(this.doc, row || role);
    const roleKeys = new Set([
      role,
      row?.character,
      effective?.name,
      effective?.type?.name,
      effective?.character?.name,
    ].filter((value) => value != null && String(value) !== ''));
    // 「（タイプなし）」の鍵（空文字）は、タイプもキャラも持たない行だけに当てる。
    // キャラの無い行（ト書き等）の row.character の空文字を鍵に入れると、タイプの「表示」を
    // 外しても「（タイプなし）」の表示で残ってしまう（M-014 S15）。
    if (!roleKeys.size) roleKeys.add('');
    if (this._hideRoles && [...roleKeys].some((key) => this._hideRoles.has(key))) return false;
    if (this._filterRoles && ![...roleKeys].some((key) => this._filterRoles.has(key))) return false;
    if (this.doc?.editor?.statusEnabled) {
      if (this._hideStatuses && this._hideStatuses.has(status)) return false;
      if (this._filterStatuses && !this._filterStatuses.has(status)) return false;
    }
    return true;
  },

  _showFilterMenu(anchorBtn, positionAnchor = null) {
    document.querySelectorAll('.sn2-filter-popup').forEach((el) => el.remove());
    const anchorForPosition = positionAnchor || anchorBtn;
    const roles = new Set();
    this.doc.rows.forEach((row) => {
      if (row.character) roles.add(row.character);
      if (row.role) roles.add(row.role);
      const typeName = globalThis.GBScriptNoteRoleModel?.getEffectiveRole?.(this.doc, row)?.type?.name;
      if (typeName) roles.add(typeName);
    });
    const statusEnabled = !!this.doc.editor?.statusEnabled;
    const statusItems = statusEnabled
      ? [{ label: '（未設定）', key: '', color: '' }, ...this._getStatusList().map((item) => ({ label: item.name, key: item.name, color: item.color }))]
      : [];

    const popup = document.createElement('div');
    popup.className = 'sn2-filter-popup sn2-header-popup';

    const hasAnyFilter = () => !!this._filterRoles
      || !!(this._hideRoles && this._hideRoles.size)
      || !!this._filterStatuses
      || !!(this._hideStatuses && this._hideStatuses.size);

    const updateFilterActive = () => {
      anchorBtn?.classList?.toggle('active', hasAnyFilter());
    };

    const setPresetSelection = value => this._setFilterPresetSelection(value);

    const markCustomFilter = () => setPresetSelection('__custom__');

    let closeHandler;
    let keyHandler;
    const close = () => {
      popup.remove();
      if (closeHandler) document.removeEventListener('pointerdown', closeHandler);
      if (keyHandler) document.removeEventListener('keydown', keyHandler);
    };
    closeHandler = (ev) => {
      if (!popup.contains(ev.target) && ev.target !== anchorBtn && ev.target !== anchorForPosition) close();
    };
    keyHandler = (ev) => {
      if (ev.key !== 'Escape') return;
      // ポップアップが閉じる処理を通らずに外された時は、残った Escape 処理が次の Escape を横取りしないよう後始末だけする（M-014 S20/S21）。
      if (!popup.isConnected) { close(); return; }
      ev.preventDefault();
      ev.stopPropagation();
      close();
      if (typeof focusMeldexDropdownTrigger === 'function') focusMeldexDropdownTrigger(anchorForPosition);
    };

    const allLbl = document.createElement('label');
    allLbl.className = 'sn2-filter-all-row';
    const allCb = document.createElement('input');
    allCb.type = 'checkbox';
    allCb.dataset.e2eId = 'scriptnote-filter-all';
    allCb.setAttribute('aria-label', 'すべて表示');
    allCb.checked = !hasAnyFilter();
    allCb.addEventListener('change', () => {
      this._filterRoles = null;
      this._hideRoles = null;
      this._filterStatuses = null;
      this._hideStatuses = null;
      this._render();
      updateFilterActive();
      setPresetSelection('__all__');
      allCb.checked = !hasAnyFilter();
    });
    allLbl.appendChild(allCb);
    allLbl.appendChild(document.createTextNode('すべて表示'));
    popup.appendChild(allLbl);

    const sep = document.createElement('div');
    sep.className = 'sn2-header-popup-sep';
    popup.appendChild(sep);

    const appendSection = (title, items, visibleProp, hiddenProp) => {
      if (!items.length) return;
      const titleEl = document.createElement('div');
      titleEl.className = 'sn2-header-popup-label';
      titleEl.textContent = title;
      popup.appendChild(titleEl);

      const headerRow = document.createElement('div');
      headerRow.className = 'sn2-filter-grid-header';
      const showHead = document.createElement('div');
      showHead.textContent = '表示';
      const hideHead = document.createElement('div');
      hideHead.textContent = '非表示';
      const typeHead = document.createElement('div');
      typeHead.className = 'sn2-filter-grid-label';
      typeHead.textContent = title;
      headerRow.appendChild(showHead);
      headerRow.appendChild(hideHead);
      headerRow.appendChild(typeHead);
      popup.appendChild(headerRow);

      const visibleSet = this[visibleProp] || new Set(items.map((item) => item.key));
      const sectionKey = visibleProp === '_filterStatuses' ? 'status' : 'role';
      items.forEach((item, itemIndex) => {
        const row = document.createElement('div');
        row.className = 'sn2-filter-row';

        const showCb = document.createElement('input');
        showCb.type = 'checkbox';
        showCb.className = 'sn2-filter-checkbox';
        // 安定ID: 区分と並び順で項目ごとに別の値にする（名前はタイプ名を含む aria-label）。
        showCb.dataset.e2eId = `scriptnote-filter-${sectionKey}-show-${itemIndex}`;
        showCb.setAttribute('aria-label', `表示: ${item.label}`);
        showCb.checked = visibleSet.has(item.key);
        showCb.addEventListener('click', (ev) => {
          if (ev.altKey) {
            ev.preventDefault();
            this[visibleProp] = new Set([item.key]);
            this[hiddenProp] = null;
            popup.querySelectorAll(`input[data-filter-prop="${visibleProp}"]`).forEach((other) => {
              other.checked = other.dataset.filterKey === item.key;
            });
            popup.querySelectorAll(`input[data-filter-hidden-prop="${hiddenProp}"]`).forEach((other) => {
              other.checked = false;
            });
            allCb.checked = false;
            markCustomFilter();
            this._render();
            updateFilterActive();
          }
        });
        showCb.dataset.filterProp = visibleProp;
        showCb.dataset.filterKey = item.key;
        showCb.addEventListener('change', (ev) => {
          if (!this[visibleProp]) this[visibleProp] = new Set(items.map((entry) => entry.key));
          if (ev.target.checked) {
            this[visibleProp].add(item.key);
            if (this[hiddenProp]) {
              this[hiddenProp].delete(item.key);
              if (!this[hiddenProp].size) this[hiddenProp] = null;
            }
            hideCb.checked = false;
          } else {
            this[visibleProp].delete(item.key);
          }
          this._render();
          updateFilterActive();
          allCb.checked = false;
          markCustomFilter();
        });

        const hideCb = document.createElement('input');
        hideCb.type = 'checkbox';
        hideCb.className = 'sn2-filter-checkbox';
        hideCb.dataset.e2eId = `scriptnote-filter-${sectionKey}-hide-${itemIndex}`;
        hideCb.setAttribute('aria-label', `非表示: ${item.label}`);
        hideCb.checked = !!(this[hiddenProp] && this[hiddenProp].has(item.key));
        hideCb.title = 'チェックすると常に非表示';
        hideCb.dataset.filterHiddenProp = hiddenProp;
        hideCb.dataset.filterKey = item.key;
        hideCb.addEventListener('change', (ev) => {
          if (!this[hiddenProp]) this[hiddenProp] = new Set();
          if (ev.target.checked) {
            this[hiddenProp].add(item.key);
            if (this[visibleProp]) this[visibleProp].delete(item.key);
            showCb.checked = false;
          } else {
            this[hiddenProp].delete(item.key);
          }
          if (!this[hiddenProp].size) this[hiddenProp] = null;
          this._render();
          updateFilterActive();
          allCb.checked = false;
          markCustomFilter();
        });

        const labelEl = document.createElement('span');
        labelEl.className = 'sn2-filter-item-label';
        if (item.color) {
          const dot = document.createElement('span');
          dot.className = 'sn2-status-dot';
          dot.style.background = item.color;
          labelEl.appendChild(dot);
        }
        const text = document.createElement('span');
        text.textContent = item.label;
        labelEl.appendChild(text);

        const showCell = document.createElement('label');
        showCell.className = 'sn2-filter-checkbox-cell';
        showCell.title = `表示: ${item.label}`;
        showCell.appendChild(showCb);

        const hideCell = document.createElement('label');
        hideCell.className = 'sn2-filter-checkbox-cell';
        hideCell.title = `非表示: ${item.label}`;
        hideCell.appendChild(hideCb);

        row.appendChild(showCell);
        row.appendChild(hideCell);
        row.appendChild(labelEl);
        popup.appendChild(row);
      });
    };

    const charaOrder = (globalThis.GBScriptNoteRoleModel?.buildRoleChoices?.(this.doc) || [])
      .map((choice) => choice?.name)
      .filter(Boolean);
    const sortedRoles = Array.from(roles).sort((a, b) => {
      const ai = charaOrder.indexOf(a);
      const bi = charaOrder.indexOf(b);
      if (ai >= 0 && bi >= 0) return ai - bi;
      if (ai >= 0) return -1;
      if (bi >= 0) return 1;
      return a.localeCompare(b);
    }).map((role) => ({ label: role, key: role, color: '' }));

    appendSection('タイプ', [...sortedRoles, { label: '（タイプなし）', key: '', color: '' }], '_filterRoles', '_hideRoles');
    if (statusEnabled) {
      const sep2 = document.createElement('div');
      sep2.className = 'sn2-header-popup-sep';
      popup.appendChild(sep2);
      appendSection('採用状況', statusItems, '_filterStatuses', '_hideStatuses');
    }
    if (typeof attachMeldexDropdownCloseButton === 'function') {
      attachMeldexDropdownCloseButton(popup, {
        trigger: anchorForPosition,
        close,
      });
    }

    popup.style.cssText = 'position:fixed;z-index:10000;min-width:240px;max-height:420px;overflow-y:auto;';
    positionPopup(popup, anchorForPosition.getBoundingClientRect());
    setTimeout(() => {
      document.addEventListener('pointerdown', closeHandler);
      document.addEventListener('keydown', keyHandler);
    }, 0);
  },

});
