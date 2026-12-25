      const prevCalc = prevVisibleCalc;
      const rowEl = this._buildRowEl(this.doc.rows[i], i, calc[i], mergeDisplay, prevRow, prevCalc, customCols, cols);
      allRowEls.push(rowEl);
      allRowCalcs.push(calc[i]);
      prevVisibleRow = this.doc.rows[i];
      prevVisibleCalc = calc[i];
    }
    if (cooperative) {
      yield;
      if (this._renderId !== renderId) return;
    }
    // 見開き区切り線: 次ページ先頭行の手前に区切り属性を付与
    if (sb?.enabled && allRowEls.length > 0) {
      const sbStart = sb.start ?? 1;
      const sbEvery = sb.every ?? 2;
      if (sbEvery > 0) {
        for (let j = 0; j < allRowEls.length - 1; j++) {
          const pg = allRowCalcs[j]?.page;
          const nextPg = allRowCalcs[j + 1]?.page;
          if (pg != null && nextPg != null && pg !== nextPg && (pg - sbStart) % sbEvery === 0 && pg >= sbStart) {
            allRowEls[j + 1].dataset.spreadBorder = 'true';
          }
        }
      }
    }

    if (!wrapMode) {
      // === 折り返しOFF ===
      // scroll直下にヘッダー（sticky）、その後にeditor
      scroll.appendChild(header);
      if (viewMode === 'horizontal' && allRowEls.length >= 1000) editor.classList.add('sn2-long-horizontal');
      allRowEls.forEach(el => editor.appendChild(el));
      scroll.appendChild(editor);
    } else {
      // === 折り返しON: JSで段を手動分割 ===
      // 前回の描画で測った行サイズ（行の見た目と表示設定が同じ行だけ）を再利用できる時は、
      // 段に分ける前の「全行を並べて測る」仮レンダリングを省く。最終的な段組みは
      // 後の settleWrapPacking が実寸で測り直して確定するため、結果は測った場合と同じになる。
      const wrapSizeGlobalKey = JSON.stringify([
        viewMode, editor.style.cssText, scroll.style.cssText,
        typeof _getZoom === 'function' ? _getZoom() : 1,
        'destination-break-gap-v1',
      ]);
      const selectedWrapSizeCache = this._findWrapRowSizeCache(wrapSizeGlobalKey);
      const wrapSizeCache = selectedWrapSizeCache?.map || null;
      const wrapRowKeys = [];
      let keyStart = cooperative ? performance.now() : 0;
      for (const el of allRowEls) {
        wrapRowKeys.push(this._wrapRowMeasurementKey(el, viewMode));
        if (cooperative && performance.now() - keyStart >= 8) {
          yield;
          if (this._renderId !== renderId) return;
          keyStart = performance.now();
        }
      }
      if (cooperative) {
        // この次のステップからホストへ接続し、段組みを実測する。
        yield 'mount';
        if (this._renderId !== renderId) return;
      }
      const cachedRowSizes = wrapRowKeys.map(key => wrapSizeCache?.get(key) ?? null);
      const unmeasuredRowIndices = cachedRowSizes.flatMap((size, index) => size == null ? [index] : []);
      let lastFinalRowSizes = null;
      let lastWrapAvailableSize = 0;
      let lastWrapViewportSize = null;
      let lastWrapHeaderSize = null;
      let verticalWrapHeaderHeight = 0;
      const cachedVerticalHeight = viewMode === 'vertical' && wrapSizeCache
        ? Number(selectedWrapSizeCache.verticalHeight) : 0;
      if (cachedVerticalHeight > 0) {
        allRowEls.forEach(el => { el.style.height = cachedVerticalHeight + 'px'; });
      }
      // 一旦仮レンダリングして行の高さ/幅を測定
      // 縦書き時は仮レンダリングでも縦書きレイアウトにする
      if (unmeasuredRowIndices.length) {
        if (viewMode === 'vertical') {
          editor.style.display = 'flex';
          editor.style.flexDirection = 'row-reverse';
          editor.style.alignItems = 'flex-start';
          editor.style.width = 'max-content';
        }
      }
      scroll.appendChild(editor);
      this.host.innerHTML = '';
      this.host.appendChild(scroll);

      // 段の最大サイズ = scrollの高さ（横書き）or 幅（縦書き）
      // CSS zoom 下で offsetHeight/clientHeight がブラウザ間で不整合な値を返す
      // 問題を避けるため、getBoundingClientRect + _getZoom() で CSS ピクセルに
      // 正規化してから packing 計算する。
      const zPack = typeof _getZoom === 'function' ? _getZoom() : 1;
      let lastWrapViewportRectSize = null;
      const measureWrapViewportSize = () => {
        const rect = scroll.getBoundingClientRect();
        lastWrapViewportRectSize = viewMode === 'vertical' ? rect.width : rect.height;
        const rectSize = lastWrapViewportRectSize / zPack;
        const clientSize = viewMode === 'vertical' ? scroll.clientWidth : scroll.clientHeight;
        if (Number.isFinite(clientSize) && clientSize > 0) return Math.min(rectSize, clientSize);
        return rectSize;
      };
      const wrapFitGuard = 2;
      // 空の領域を配置してから測ると、本文を置く前後で画面全体の見た目を
      // 計算し直す。仮の段分けには既知の表示領域を使い、最終段分けで実測する。
      const initialViewportSize = (viewMode === 'vertical'
        ? previousViewportRect?.width ?? window.innerWidth
        : previousViewportRect?.height ?? window.innerHeight) / zPack;
      const maxSize = Number.isFinite(initialViewportSize) && initialViewportSize > 0 ? initialViewportSize : 100;
      let verticalMeasureHeader = null;
      if (viewMode === 'vertical' && unmeasuredRowIndices.length) {
        verticalMeasureHeader = buildHeader(false, 'measure');
        verticalMeasureHeader.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;left:0;top:0;';
        scroll.appendChild(verticalMeasureHeader);
        const headerHeight = verticalMeasureHeader.getBoundingClientRect().height / zPack;
        if (headerHeight > 0) {
          allRowEls.forEach(el => { el.style.height = headerHeight + 'px'; });
        }
      }
      // 表示領域と縦書きの行高を先に確定する。全行を置いてから測ると、
      // 未確定の高さで全文を配置し、直後に同じ全文を配置し直してしまう。
      // 本文は縦横とも最終の段だけに置く。初期の分割は目安に留め、
      // ルビ確定後に全行を実測して分割し直すため、ここで全文を仮配置しない。
      // ヘッダーサイズ: 縦書きではヘッダーの幅（行と同じ方向で場所を取る）
      // 仮測定ではなく、固定値を使う（ヘッダーの実幅は行のレイアウト確定後でないと正確に測れない）
      const headerSize = viewMode === 'vertical' ? 40 : 28;
      // 初回もマウント先の幅で仮配置できる。確定寸法は行を置いてから一度測る。
      const availSize = Math.max(maxSize - headerSize - wrapFitGuard, 100);

      // 読み取りと書き込みを分けてまとめる。行ごとに「書いて測る」を繰り返すと、
      // 1行ごとに画面全体の再レイアウトが走り、行数に比例して重くなる。
      const applyVerticalWrapSizing = (measurements = null, expandText = true) => {
        if (viewMode !== 'vertical') return;
        const zV = typeof _getZoom === 'function' ? _getZoom() : 1;
        const groups = [...editor.querySelectorAll('.sn2-column-group')];
        // 画面外の段の子を測ると、ブラウザが省いた全文の配置を同期的に強制してしまう。
        // 見出しは全段共通。行の外寸は表示された時に必ず実測して置き換える。
        if (editor.classList?.contains('sn2-long-tiers')) {
          // 先頭の1画面ぶんの段は省かせない。作った直後の段は、ブラウザが近いかどうかを判定する前で
          // すべて「省いた段」に見えるため、そのままでは最初の描画がルビと段の配置前の状態になり、
          // 次のフレームで動いて見える（2026-12-24 実測）。先頭の段は同じ更新の中で測って配置する。
          const tierHeight = parseFloat(editor.style.getPropertyValue('--sn2-tier-height')) || 0;
          const alwaysShown = tierHeight > 0 ? Math.ceil((scroll.clientHeight || 0) / tierHeight) + 2 : groups.length;
          groups.forEach((group, index) => {
            const shown = index < alwaysShown;
            if (shown !== (group.style.contentVisibility === 'visible')) {
              if (shown) group.style.contentVisibility = 'visible';
              else group.style.removeProperty('content-visibility');
            }
            group._snSkipped = !shown && !group.firstElementChild.checkVisibility({contentVisibilityAuto: true});
          });
        }
        const headerHeights = groups.map(group => {
          const h = group.querySelector('.sn2-header');
          if (!h || group._snSkipped) return null;
          if (measurements?.has(h)) return measurements.get(h);
          // 段ごとの見出しは同じ列・書式の複製。同じ同期更新中に段が増えても、
          // 先に測った実寸を使い、移した全文を新しい見出しのために配置し直さない。
          const sharedHeight = measurements?.get(applyVerticalWrapSizing);
          if (sharedHeight > 0) {
            measurements.set(h, sharedHeight);
            return sharedHeight;
          }
          const height = h.getBoundingClientRect().height / zV;
          measurements?.set(h, height);
          if (height > 0) measurements?.set(applyVerticalWrapSizing, height);
          return height;
        });
        verticalWrapHeaderHeight = headerHeights.find(height => height > 0) || 0;
        if (verticalWrapHeaderHeight && editor.classList?.contains('sn2-long-tiers')) {
          const height = verticalWrapHeaderHeight + 'px';
          if (editor.style.getPropertyValue('--sn2-tier-height') !== height) {
            editor.style.setProperty('--sn2-tier-height', height);
            allRowEls.forEach(row => { if (row.style.height !== height) row.style.height = height; });
          }
        }
        const groupRows = groups.map((group, index) => (headerHeights[index] == null ? [] : [...group.querySelectorAll('.sn2-row')]));
        groupRows.forEach((rows, index) => rows.forEach(r => {
          const height = headerHeights[index] + 'px';
          // CSSの文字列表現やzoom除算の丸め差で、同じ高さを書き直さない。
          const currentHeight = r.style.height || '';
          if (!currentHeight.endsWith('px') || Math.abs(parseFloat(currentHeight) - headerHeights[index]) >= 0.001) r.style.height = height;
        }));
        // ルビ配置前は行高だけを確定する。途中の本文幅を測ってから広げると、
        // 直後のルビ計測・最終幅の計測でも全文の再配置が必要になる。
        if (!expandText) return;
        const widths = [];
        groupRows.forEach(rows => rows.forEach(r => {
          const txt = r.querySelector('.sn2-text');
          if (txt) widths.push([r, r.getBoundingClientRect().width / zV, txt.scrollWidth]);
        }));
        widths.forEach(([r, rowWidth, scrollW]) => {
          const minWidth = Math.ceil(scrollW) + 'px';
          if (scrollW > rowWidth && r.style.minWidth !== minWidth) r.style.minWidth = minWidth;
        });
      };
      const rebuildWrapColumns = (columnsToBuild) => {
        const groups = [...editor.querySelectorAll(':scope > .sn2-column-group')];
        // ここでは行を段の間で付け替えるだけで、行の中身は変えない。
        columnsToBuild.forEach((colRows, groupIndex) => {
          let group = groups[groupIndex];
          if (!group) {
            group = document.createElement('div');
            group.className = 'sn2-column-group';
            group.appendChild(buildHeader(true, groupIndex === 0 ? '' : `wrap-${groupIndex + 1}`));
            // 新しい段は未接続のまま行を揃える。既存の段を移す場合は接続を保つ。
            if (groups.length) editor.appendChild(group);
          }
          colRows.forEach((el, index) => {
            const before = group.children[index + 1] || null;
            if (before === el) return;
            if (window.GBPaneKeepAlive) GBPaneKeepAlive.move(group, el, before);
            else group.insertBefore(el, before);
          });
          if (!group.parentNode) editor.appendChild(group);
        });
        [...editor.children].forEach(child => {
          const index = groups.indexOf(child);
          if (!child.classList.contains('sn2-column-group') || index >= columnsToBuild.length) child.remove();
        });
        setColVars(editor);
      };
      const packWrapColumns = (sizes, availableSize) => {
        const packed = [[]];
        let current = 0;
        for (let i = 0; i < allRowEls.length; i++) {
          const before = packed[packed.length - 1].length ? (getWrapBreakBefore(allRowEls[i]) ?? 0) : 0;
          let rowSize = Math.max(1, Math.ceil((sizes[i] || 1) + before));
          if (current + rowSize > availableSize && packed[packed.length - 1].length > 0) {
            packed.push([]);
            current = 0;
            rowSize = Math.max(1, Math.ceil(sizes[i] || 1));
          }
          packed[packed.length - 1].push(allRowEls[i]);
          current += rowSize;
        }
        return packed;
      };
      const wrapColumnSignature = (columnsToCheck) => columnsToCheck
        .map(colRows => colRows.map(row => row.dataset.rowId || '').join(','))
        .join('|');
      const currentWrapColumnSignature = () => wrapColumnSignature([...editor.querySelectorAll('.sn2-column-group')]
        .map(group => [...group.querySelectorAll(':scope > .sn2-row')]));
      const measureWrapMargins = (el) => {
        const style = getComputedStyle(el);
        const before = parseFloat(viewMode === 'vertical' ? style.marginRight : style.marginTop) || 0;
        const after = parseFloat(viewMode === 'vertical' ? style.marginLeft : style.marginBottom) || 0;
        return { before, after, total: before + after };
      };
      const parseWrapGap = value => {
        const text = String(value || '').trim();
        if (text === '0') return 0;
        return /^(?:\d+(?:\.\d+)?|\.\d+)px$/.test(text) ? parseFloat(text) : null;
      };
      const inlineWrapGap = name => parseWrapGap(editor.style.getPropertyValue(name) || scroll.style.getPropertyValue(name));
      let wrapBreakGap = inlineWrapGap('--sn2-page-break-gap');
      let wrapSpreadGap = inlineWrapGap('--sn2-spread-border-gap');
      let fixedWrapMarginRows = new WeakSet();
      const getWrapBreakBefore = el => {
        if (el.dataset?.kind !== 'break' || scroll.classList.contains('sn2-no-page-break-spacing')
            || fixedWrapMarginRows.has(el) || wrapBreakGap === null) return null;
        if (!el.hasAttribute('data-spread-border')) return wrapBreakGap;
        return wrapSpreadGap === null ? null : wrapBreakGap + wrapSpreadGap;
      };
      const refreshWrapBreakSpacing = () => {
        const style = getComputedStyle(editor);
        wrapBreakGap = parseWrapGap(style.getPropertyValue('--sn2-page-break-gap'));
        wrapSpreadGap = parseWrapGap(style.getPropertyValue('--sn2-spread-border-gap'));
        fixedWrapMarginRows = new WeakSet();
      };
      const measureWrapOuterSize = (el) => {
        if (el.parentElement?._snSkipped) return el._snMeasuredWidth || headerSize;
        const rect = el.getBoundingClientRect();
        const margins = measureWrapMargins(el);
        const bodySize = (viewMode === 'vertical' ? rect.width : rect.height) / zPack;
        const gap = getWrapBreakBefore(el);
        let before = margins.before;
        if (gap !== null) {
          const first = el.previousElementSibling?.classList.contains('sn2-header');
          if (Math.abs(before - (first ? 0 : gap)) < 0.01) before = 0;
          else fixedWrapMarginRows.add(el);
        }
        // 段の先頭では消える改ページ余白は、移動先で加える。個別のmargin指定は保持する。
        const outerSize = Math.max(bodySize + before + margins.after, 1);
        if (viewMode === 'vertical') el._snMeasuredWidth = outerSize;
        return outerSize;
      };
      const repackVerticalWrapFromFinalWidths = (measurements = null) => {
        if (viewMode !== 'vertical') return false;
        applyVerticalWrapSizing(measurements);
        return true;
      };
      const measureWrapOverflowAmounts = () => {
        const zV = typeof _getZoom === 'function' ? _getZoom() : 1;
        const currentScrollRect = scroll.getBoundingClientRect();
        if (viewMode === 'vertical') {
          const visibleRight = Math.min(
            currentScrollRect.right,
            currentScrollRect.left + (((scroll.clientWidth || currentScrollRect.width / zV) * zV))
          );
          // 行の段内での収まりを測る。横へパンした表示位置は段の幅には含めない。
          const panOffset = scroll.scrollLeft * zV;
          return [...editor.querySelectorAll('.sn2-column-group > .sn2-row')].map(row => {
            if (row.parentElement?._snSkipped) return 0;
            const rect = row.getBoundingClientRect();
            return Math.max(0, currentScrollRect.left - (rect.left + panOffset), rect.right + panOffset - visibleRight);
          }).filter(amount => amount > 1);
        }
        const visibleBottom = Math.min(
          currentScrollRect.bottom,
          currentScrollRect.top + (((scroll.clientHeight || currentScrollRect.height / zV) * zV))
        );
        return [...editor.querySelectorAll('.sn2-column-group > .sn2-row')].map(row => {
          const rect = row.getBoundingClientRect();
          return Math.max(0, currentScrollRect.top - rect.top, rect.bottom - visibleBottom);
        }).filter(amount => amount > 1);
      };
      let wrapSettledAfterRebuild = false;
      const repackWrapFromFinalSizes = (force = false, measurements = null) => {
        if (viewMode === 'vertical') repackVerticalWrapFromFinalWidths(measurements);
        let overflowAmounts = force ? null : measureWrapOverflowAmounts();
        if (!force && !overflowAmounts.length) return false;
        const zV = typeof _getZoom === 'function' ? _getZoom() : 1;
        const firstHeader = editor.querySelector('.sn2-column-group .sn2-header');
        const measuredHeaderSize = firstHeader
          ? (viewMode === 'vertical' ? firstHeader.getBoundingClientRect().width : firstHeader.getBoundingClientRect().height) / zV
          : headerSize;
        const currentMaxSize = measureWrapViewportSize();
        const baseAvailSize = Math.max(currentMaxSize - Math.ceil(measuredHeaderSize) - wrapFitGuard, 100);
        lastWrapAvailableSize = baseAvailSize;
        refreshWrapBreakSpacing();
        if (typeof _scriptNotePerfCount === 'function') _scriptNotePerfCount('wrapFullMeasure');
        const finalRowSizes = allRowEls.map(measureWrapOuterSize);
        lastFinalRowSizes = finalRowSizes;
        lastWrapViewportSize = currentMaxSize;
        lastWrapHeaderSize = measuredHeaderSize;
        const packedColumns = packWrapColumns(finalRowSizes, baseAvailSize);
        const columnsChanged = currentWrapColumnSignature() !== wrapColumnSignature(packedColumns);
        // 所属が変わる段は必ず配置し直す。古い位置での全行計測を挟まず、
        // 下の配置後の実測で収まりを確認する。同じ段なら現在のはみ出しも測る。
        if (!columnsChanged && overflowAmounts === null) overflowAmounts = measureWrapOverflowAmounts();
        const needsRebuild = columnsChanged || overflowAmounts?.length;
        if (!needsRebuild) return false;
        rebuildWrapColumns(packedColumns);
        if (viewMode === 'vertical') repackVerticalWrapFromFinalWidths(measurements);
        const remainingOverflow = measureWrapOverflowAmounts();
        // 配置後にはみ出しが無ければ、次の周回は同じ画面を測り直して「変更なし」で終わるだけになる。
        // 縦書きは周回の先頭で行幅を整え直すので、従来どおりもう一度確かめる。
        wrapSettledAfterRebuild = viewMode !== 'vertical' && !remainingOverflow.length;
        if (remainingOverflow.length) {
          const overflowGuard = Math.ceil(Math.max(...remainingOverflow) / zV) + wrapFitGuard;
          const adjustedAvailSize = Math.max(baseAvailSize - overflowGuard, 100);
          if (adjustedAvailSize < baseAvailSize) {
            lastWrapAvailableSize = adjustedAvailSize;
            rebuildWrapColumns(packWrapColumns(finalRowSizes, adjustedAvailSize));
            if (viewMode === 'vertical') repackVerticalWrapFromFinalWidths(measurements);
          }
        }
        return true;
      };
      const resetVerticalWrapHorizontalPosition = () => {
        if (viewMode !== 'vertical' || scroll.scrollLeft === 0) return;
        scroll.scrollLeft = 0;
      };
      const settleWrapPacking = (forceFirstPass = false, resetPosition = true, measurements = new Map()) => {
        if (resetPosition) resetVerticalWrapHorizontalPosition();
        for (let pass = 0; pass < 4; pass += 1) {
          wrapSettledAfterRebuild = false;
          if (!repackWrapFromFinalSizes(forceFirstPass && pass === 0, measurements)) break;
          if (wrapSettledAfterRebuild) break;
        }
      };

      const rowSizes = cachedRowSizes.slice();
      unmeasuredRowIndices.forEach(index => { rowSizes[index] = headerSize; });

      // 段に分割
      let initialAvailable = availSize;
      // 長い横書きの初回だけ先頭の数行で見積もる。全行を見出しと同じ高さと
      // 仮定すると、実測の直後にほぼ全文を別の段へ動かすことになる。
      if (viewMode === 'horizontal' && unmeasuredRowIndices.length >= 1000) {
        const sample = allRowEls.slice(0, 12);
        rebuildWrapColumns([sample.slice(0, 6), sample.slice(6)]);
        const headerHeight = editor.querySelector('.sn2-header').getBoundingClientRect().height / zPack;
        const viewport = measureWrapViewportSize();
        refreshWrapBreakSpacing();
        const heights = sample.map(measureWrapOuterSize).sort((a, b) => a - b);
        if (headerHeight > 0 && viewport > 0 && heights[5] > 1) {
          initialAvailable = Math.max(viewport - Math.ceil(headerHeight) - wrapFitGuard, 100);
          unmeasuredRowIndices.forEach(index => { rowSizes[index] = heights[5]; });
        }
      }
      // 本文・編集ノードは全行保持。折返しで段の高さが共通の長い縦書きだけ、
      // 画面から遠い段のレイアウトをブラウザに任せる。ルビなど全文の字形測定が
      // 必要な文書と、段をまたいで描く指定は通常経路のままにする。
      const useTiers = viewMode === 'vertical' && allRowEls.length >= 200
        && typeof ContentVisibilityAutoStateChangeEvent === 'function'
        && typeof editor.checkVisibility === 'function' && !customCols.length
        && !allRowEls.some(row => row.querySelector('.sn2-text[data-overflow="overflow"]'));
      if (useTiers) {
        editor.classList.add('sn2-long-tiers');
        editor.style.setProperty('--sn2-tier-height', allRowEls[0].style.height);
      }
      const columns = packWrapColumns(rowSizes, initialAvailable);

      // editorを再構築: 各段 = column-group div（ヘッダー + 行）
      // 子要素をdetach（参照を保持したまま除去）
      rebuildWrapColumns(columns);
      if (verticalMeasureHeader) verticalMeasureHeader.remove();
      // 仮レンダリング用のスタイルをリセット
      editor.style.removeProperty('display');
      editor.style.removeProperty('flex-direction');
      editor.style.removeProperty('align-items');
      editor.style.removeProperty('width');
      this._repackWrapForResize = (refreshRows = false, measurements = new Map(), previousScroll = null) => {
        const top = previousScroll?.top ?? scroll.scrollTop, left = previousScroll?.left ?? scroll.scrollLeft;
        if (refreshRows) {
          const previousSizes = lastWrapAvailableSize > 0 && lastFinalRowSizes?.length === allRowEls.length
            ? new Map(allRowEls.map((row, index) => [row.dataset.rowId, lastFinalRowSizes[index]])) : null;
          const byId = new Map([...editor.querySelectorAll('.sn2-row')].map(row => [row.dataset.rowId, row]));
          const current = this.doc.rows.filter(row => this._isRoleVisible(row)).map(row => byId.get(row.id));
          if (current.some(row => !row)) return false;
          allRowEls.splice(0, allRowEls.length, ...current);
          // 古い段のまま寸法を確定せず、直前の実寸で先に仮配置する。
          // 下のforce計測は省かず、本文やviewportが変わった場合も実寸で補正する。
          if (previousSizes) {
            const estimate = allRowEls.map(row => previousSizes.get(row.dataset.rowId) ?? headerSize);
            const columns = packWrapColumns(estimate, lastWrapAvailableSize);
            if (currentWrapColumnSignature() !== wrapColumnSignature(columns)) rebuildWrapColumns(columns);
          }
        }
        settleWrapPacking(true, false, measurements);
        if (scroll.scrollTop !== top) scroll.scrollTop = top;
        if (scroll.scrollLeft !== left) scroll.scrollLeft = left;
        return true;
      };
      // 文字入力のたびに全行の実寸を測り直さないための判定。直前の詰め直しで確定した実寸と
      // 表示領域・見出しの大きさが同じで、入力した行の外寸も同じなら、詰め直しの結果は変わらない
      // （1,000行で1文字ごとに全行の実測約16ms、10,000行で100ms超かかっていた。2026-12-18）。
      this._wrapRowSizeUnchanged = (rowEl) => {
        if (!rowEl?.isConnected || !lastFinalRowSizes || lastFinalRowSizes.length !== allRowEls.length
            || !(lastWrapAvailableSize > 0) || lastWrapViewportSize === null) return false;
        const index = allRowEls.indexOf(rowEl);
        if (index < 0) return false;
        if (measureWrapViewportSize() !== lastWrapViewportSize) return false;
        const zV = typeof _getZoom === 'function' ? _getZoom() : 1;
        const firstHeader = editor.querySelector('.sn2-column-group .sn2-header');
        const headerNow = firstHeader
          ? (viewMode === 'vertical' ? firstHeader.getBoundingClientRect().width : firstHeader.getBoundingClientRect().height) / zV
          : headerSize;
        if (headerNow !== lastWrapHeaderSize) return false;
        return Math.abs(measureWrapOuterSize(rowEl) - lastFinalRowSizes[index]) < 0.01;
      };
      let ownerDocument = this.doc;
      const ownerHost = this.host;
      this._prepareWrapRowHeights = measurements => {
        if (this.doc !== ownerDocument || this.host !== ownerHost || !scroll.isConnected
            || !ownerHost.contains(scroll)) return false;
        applyVerticalWrapSizing(measurements, false);
        return true;
      };
      this._adoptScriptNoteRenderedDocument = (previous, next) => {
        if (ownerDocument !== previous || this.doc !== next || this.host !== ownerHost
            || !scroll.isConnected || !ownerHost.contains(scroll)) return false;
        ownerDocument = next;
        return true;
      };
      this._refreshScriptNoteColumnLayout = () => {
        if (this.doc !== ownerDocument || this.host !== ownerHost || !scroll.isConnected
          || !ownerHost.contains(scroll)) return false;
        const specifications = new Map(buildColumns().map(column => [column.id, column]));
        const ids = this._getVisibleColumnIds();
        if (ids.length !== cols.length || new Set(ids).size !== ids.length
          || ids.some(id => !specifications.has(id) || !cols.some(column => column.id === id))) return false;
        const models = new Map(this.doc.rows.map(row => [row.id, row]));
        const rows = allRowEls.map(row => ({ row, model: models.get(row.dataset.rowId), cells: new Map([...row.children]
          .filter(cell => cell.dataset?.colId).map(cell => [cell.dataset.colId, cell])) }));
        if (rows.some(({ model, cells }) => !model || ids.some(id => !cells.has(id)))) return false;
        let nextColumnWidth = null;
        if (viewMode !== 'vertical') {
          const previousWidth = parseFloat(editor.style.getPropertyValue('--sn2-column-width'));
          if (!Number.isFinite(previousWidth) || previousWidth <= 0) return false;
          // 既存の見積りに含まれる非表示列等の幅は保持し、変えた列の差だけ反映する。
          nextColumnWidth = previousWidth + cols.reduce((sum, column) => sum
            + (specifications.get(column.id).width || 300) - (column.width || 300), 0);
          if (nextColumnWidth <= 0) return false;
        }
        const top = scroll.scrollTop, left = scroll.scrollLeft;
        const orderChanged = ids.some((id, index) => cols[index].id !== id);
        cols.splice(0, cols.length, ...ids.map(id => specifications.get(id)));
        rows.forEach(({ row, model, cells }) => {
          // スペーサー等は末尾へ残し、編集欄を同じ要素のまま並べ直す。
          const tail = [...row.children].filter(cell => !cell.dataset?.colId);
          const order = [...ids.map(id => cells.get(id)), ...tail];
          order.forEach((cell, index) => {
            if (row.children[index] === cell) return;
            if (window.GBPaneKeepAlive) GBPaneKeepAlive.move(row, cell, row.children[index] || null);
            else row.insertBefore(cell, row.children[index] || null);
          });
          row.style.removeProperty('min-width');
          // 前回の段の高さを残すと、狭めた後の測り直しが古い高さに引きずられる。
          if (viewMode === 'vertical') row.style.removeProperty('height');
          if (orderChanged) this._applyRowStyle(row, model.role);
        });
        [...editor.querySelectorAll('.sn2-column-group')].forEach((group, index) => {
          group.querySelector('.sn2-header')?.replaceWith(buildHeader(true, index ? `wrap-${index + 1}` : ''));
        });
        setColVars(scroll); setColVars(editor);
        if (nextColumnWidth !== null) editor.style.setProperty('--sn2-column-width', nextColumnWidth + 'px');
        // 初期配置と同じく、高さを先に決めてルビを測り、全行の配置は最後の1回にする。
        if (viewMode === 'vertical') applyVerticalWrapSizing(null, false);
        this._adjustRubySpacing();
        this._repackWrapForResize();
        this._setupPanSpacer(scroll, editor, viewMode);
        scroll.scrollTop = top; scroll.scrollLeft = left;
        return true;
      };
      if (useTiers) {
        let queued = false;
        editor.addEventListener('contentvisibilityautostatechange', event => {
          if (event.skipped || queued || event.target.parentElement !== editor || !event.target._snSkipped) return;
          queued = true;
          requestAnimationFrame(() => {
            queued = false;
            if (this.doc !== ownerDocument || this.host !== ownerHost || !scroll.isConnected
              || !ownerHost.contains(scroll) || !scroll.clientWidth
              || scroll.ownerDocument.querySelector('.gb-split-handle.active')) return;
            // 近づいた段のルビをここで配置する（遠い段のルビは測らずに置いてある）。縦中横の位置合わせも中で行う。
            this._adjustRubySpacing(editor);
            this._repackWrapForResize();
            this._setupPanSpacer(scroll, editor, viewMode);
          });
        }, true);
      }
      this._bind();
      this._applyReadOnlyDom();
      // 先に行の高さを決め、ルビ等の寸法が確定してから段を最終配置する。
      // まだ寸法の変わる途中で全行を段組みすると、直後に同じ計測をやり直す。
      // 同期更新中だけ同じ見出しの実寸を共有する。別フレーム・リサイズには持ち越さない。
      const initialHeaderMeasurements = new Map();
      if (viewMode === 'vertical') applyVerticalWrapSizing(initialHeaderMeasurements, false);
      this._adjustRubySpacing();
      // 新しく作った領域は未スクロール。再配置時も表示位置に依存せず段内の収まりを測る。
      settleWrapPacking(true, false, initialHeaderMeasurements);
      if (lastFinalRowSizes?.length === wrapRowKeys.length) {
        // Undo/Redoで直前の本文へ戻る時も、その本文の実測寸法を再利用する。
        // 最終配置は上で毎回検査する。異なる表示設定はglobalKeyで分離し、
        // 保持量は現在の行数の3倍までにして、編集履歴全体を溜め込まない。
        const measuredSizes = new Map(wrapSizeCache || []);
        wrapRowKeys.forEach((key, index) => {
          if (useTiers && !allRowEls[index]._snMeasuredWidth) return;
          measuredSizes.delete(key);
          measuredSizes.set(key, lastFinalRowSizes[index]);
        });
        const cacheLimit = Math.max(64, wrapRowKeys.length * 3);
        while (measuredSizes.size > cacheLimit) measuredSizes.delete(measuredSizes.keys().next().value);
        this._rememberWrapRowSizeCache({
          globalKey: wrapSizeGlobalKey,
          map: measuredSizes,
          verticalHeight: verticalWrapHeaderHeight,
        });
      }
      // 縦書き折り返し: 各段のヘッダー高さを測定し行に適用 + テキスト幅拡張
      if (viewMode === 'vertical') {
        requestAnimationFrame(() => {
          if (this.doc !== ownerDocument || this.host !== ownerHost || !scroll.isConnected
            || !ownerHost.contains(scroll)) return;
          // 同期更新で段組みは確定済み。次フレームでも実際のはみ出しを確認し、
          // 収まっている本文の全行寸法・余白は重ねて測らない。
          // 再配置を予約済みならその実測で収まりも確認する。
          if (this._wrapResizeTimer == null) settleWrapPacking();
