/* viewer-annotation-scene.js — Meldexビューワー: アノテートの画像固有ピクセル座標シーン。
   計画書: app/docs/viewer-stability-common-ui-plan-2026-07-31.md「実装変更 > 3. アノテートの画像追従」
   方針:
     - 表示中の画像・PDFページ1枚ごとに「メディア(img/canvas) + アノテートSVG」を1つの<div>で束ねる
       （見開き/マンガでは2シーンが同時に独立して存在する）。
     - アノテートSVGは viewBox="0 0 mediaWidth mediaHeight" を画像の固有ピクセル座標系として使う。
       SVGを画像と同じ祖先（#layer→#display）の中に、画像の実描画サイズへ position:relative の
       ラッパーで一致させて置くことで、フィット倍率×ズーム×パン×回転×反転は
       既存のCSS transform連鎖（#displayのscale/rotate、#layerのtranslate、img/canvasの
       実寸style.width/height）にそのまま追従する。JS側で個別に再計算しない。
     - 画面座標→画像固有座標の逆変換は SVGElement.getScreenCTM().inverse() を使う
       （ブラウザが実際の合成後行列を返すため、回転90/180/270度・反転を含めて正確）。
     - 新規に作成する線・付箋は必ず coordinateSpace: "media-pixel-v1" を付けて保存する。
       coordinateSpace を持たない既存アノテート（旧仕様）は破壊的変換をせず、
       viewer-annotation-legacy.js の「表示領域全体基準」オーバーレイでそのまま表示する
       （このファイルの責務外）。
   公開: window.MeldexViewerAnnotationScene */
(function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const COORD_SPACE = 'media-pixel-v1';

  function Scene() { return window.MeldexViewerScene; }

  // ============================================================
  // 座標変換ヘルパー（getScreenCTM ベース。回転/反転/ズーム/パンを個別計算しない）
  // ============================================================

  // 画面座標(clientX/clientY) → シーンSVGのローカル座標(viewBox空間 = 画像固有ピクセル座標)
  function clientToLocal(svg, clientX, clientY) {
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const pt = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
    return { x: pt.x, y: pt.y };
  }

  // シーンSVGのローカル座標(viewBox空間) → 画面座標(clientX/clientY)
  function localToClient(svg, x, y) {
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const pt = new DOMPoint(x, y).matrixTransform(ctm);
    return { x: pt.x, y: pt.y };
  }

  // 画面上のNピクセルに相当するローカル(画像固有ピクセル)距離。ヒット許容量・ハンドルサイズ計算用。
  function localLengthForScreenPx(svg, px) {
    const ctm = svg.getScreenCTM();
    if (!ctm) return px;
    const scale = Math.hypot(ctm.a, ctm.b) || 1;
    return px / scale;
  }

  // ============================================================
  // シーン管理
  // ============================================================

  let _scenes = [];
  let _rebuildToken = 0;
  let _ann = {
    active: false, visible: true, tool: 'pen', color: (window.PALETTE_COLORS && window.PALETTE_COLORS[7]) || '#c48080',
    opacity: 1, drawing: false, widths: {},
  };

  function ann() { return _ann; }

  function annotationCursor(tool = _ann.tool) {
    if (tool === 'sticky') return 'cell';
    const lineTools = new Set(['polyline', 'ellipse-line', 'rect-line']);
    if (!['pen', 'marker', 'eraser'].includes(tool) && !lineTools.has(tool)) return 'crosshair';
    const widthKey = lineTools.has(tool) ? 'pen' : tool;
    const width = Math.max(4, Math.min(48, Number(_ann.widths?.[widthKey]) || 3));
    const size = Math.ceil(width + 6);
    const shape = tool === 'marker'
      ? `<rect x="3" y="3" width="${width}" height="${width}" fill="rgba(255,255,255,.18)" stroke="white"/><rect x="2" y="2" width="${width + 2}" height="${width + 2}" fill="none" stroke="black"/>`
      : `<circle cx="${size / 2}" cy="${size / 2}" r="${width / 2}" fill="rgba(255,255,255,.12)" stroke="white"/><circle cx="${size / 2}" cy="${size / 2}" r="${width / 2 + 1}" fill="none" stroke="black"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${shape}</svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${Math.floor(size / 2)} ${Math.floor(size / 2)}, crosshair`;
  }

  function getScenes() { return _scenes.slice(); }

  function findSceneByPath(path) {
    return _scenes.find(s => s.path === path) || null;
  }

  function findSceneForClientPoint(clientX, clientY) {
    for (const scene of _scenes) {
      const r = scene.wrap.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return scene;
    }
    return null;
  }

  function _wrapMediaElement(mediaEl) {
    const existing = mediaEl.parentElement;
    if (existing && existing.classList.contains('viewer-ann-scene-wrap')) return existing;
    const wrap = document.createElement('div');
    wrap.className = 'viewer-ann-scene-wrap';
    existing.insertBefore(wrap, mediaEl);
    wrap.appendChild(mediaEl);
    return wrap;
  }

  function _naturalMediaSize(mediaEl, item, isPdf) {
    if (isPdf) {
      const w = Number(item?.w) || mediaEl.width || 1;
      const h = Number(item?.h) || mediaEl.height || 1;
      return { w, h };
    }
    // M-028: Cloudで縮小版を表示中の画像は、原寸の寸法を座標系にする（保存する座標は常に原寸の値）。
    const original = mediaEl._viewerOriginalSize;
    if (original?.w > 0 && original?.h > 0) return { w: original.w, h: original.h };
    const w = mediaEl.naturalWidth || Number(item?.w) || mediaEl.width || 1;
    const h = mediaEl.naturalHeight || Number(item?.h) || mediaEl.height || 1;
    return { w, h };
  }

  function _buildSceneSvg(mediaWidth, mediaHeight) {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${mediaWidth} ${mediaHeight}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.classList.add('viewer-ann-scene-svg');
    svg.style.display = _ann.visible === false ? 'none' : '';
    svg.style.pointerEvents = _ann.active ? 'auto' : 'none';
    svg.style.cursor = _ann.active ? annotationCursor() : '';
    const strokesG = document.createElementNS(NS, 'g');
    strokesG.classList.add('viewer-ann-strokes');
    svg.appendChild(strokesG);
    const notesG = document.createElementNS(NS, 'g');
    notesG.classList.add('viewer-ann-notes');
    svg.appendChild(notesG);
    return { svg, strokesG, notesG };
  }

  // 表示中グループ(1枚 or 見開き2枚)へ、シーンを1件ずつ再構築する。
  // viewer-scene.js の showGroup() → swapLayers() 完了後（画像ロード後・レイヤー入替後）に
  // window.MeldexViewerAnnotations.onSceneChanged() から呼ばれるほか、アノテートモードON時の
  // 再読み込み（同じimg/canvas要素のまま）でも呼ばれる。後者では既存のwrap/svgを再利用し、
  // 描画内容だけをクリアして再構築する（DOM要素の作り直しによるSVG二重化を避ける）。
  async function rebuild() {
    const scene = Scene();
    if (!scene) return [];
    const token = ++_rebuildToken;
    const order = scene.currentDisplayOrder();
    const items = scene.getItems();
    const isPdf = scene.isPdf();
    const activeLayerId = scene.getActiveLayerId();
    const layerEl = document.getElementById('layer' + activeLayerId);
    const mediaEls = layerEl ? Array.from(layerEl.querySelectorAll('img, canvas')) : [];
    const prevByEl = new Map(_scenes.map(s => [s.mediaEl, s]));

    const nextScenes = [];
    for (let i = 0; i < mediaEls.length && i < order.length; i++) {
      const mediaEl = mediaEls[i];
      const item = items[order[i]];
      if (!item) continue;
      const path = scene.itemAnnotationPath(item);
      if (!path) continue;
      // 縮小版を表示中で原寸の寸法がまだ分からない画像は、座標がずれるためシーンを作らない。
      // 原寸を表示中の順位で取り、差し替え後に作り直す（viewer-scene.js の upgradeDisplayedItem）。
      if (!isPdf && mediaEl._viewerScenePending) {
        if (_ann.active) scene.ensureItemOriginalForEdit?.(item);
        continue;
      }
      const reuse = prevByEl.get(mediaEl);
      let entry;
      if (reuse && reuse.mediaEl.isConnected) {
        entry = reuse;
        entry.path = path;
        entry.provider_id = String(item?.provider_id || item?.providerId || item?.meta?.id || entry.provider_id || '');
        entry.provider_rev = String(item?.provider_rev || item?.providerRev || item?.meta?.rev || entry.provider_rev || '');
        entry.strokesG.replaceChildren();
        entry.notesG.replaceChildren();
        (entry.notes || []).forEach(n => n.resizeObserver?.disconnect());
        entry.notes = [];
      } else {
        const { w, h } = _naturalMediaSize(mediaEl, item, isPdf);
        const wrap = _wrapMediaElement(mediaEl);
        const built = _buildSceneSvg(w, h);
        wrap.appendChild(built.svg);
        entry = {
          path,
          provider_id: String(item?.provider_id || item?.providerId || item?.meta?.id || ''),
          provider_rev: String(item?.provider_rev || item?.providerRev || item?.meta?.rev || ''),
          mediaEl,
          wrap,
          svg: built.svg,
          strokesG: built.strokesG,
          notesG: built.notesG,
          mediaWidth: w,
          mediaHeight: h,
          pageIndex: isPdf ? (Number(item.pageNum) || 1) - 1 : undefined,
          isPdf,
          notes: [],
        };
      }
      nextScenes.push(entry);
    }
    // 表示グループから外れた旧シーンのSVG・付箋を除去する
    _scenes.forEach(s => {
      if (nextScenes.includes(s)) return;
      (s.notes || []).forEach(n => n.resizeObserver?.disconnect());
      if (s.svg?.isConnected) s.svg.remove();
    });
    if (token !== _rebuildToken) return _scenes;
    _scenes = nextScenes;
    _draw.reset();
    window.MeldexViewerAnnotationLegacy?.rebuild?.(_scenes.map(s => s.path));
    await Promise.all(_scenes.map(s => _loadScene(s, token)));
    if (token !== _rebuildToken) return _scenes;
    return _scenes;
  }

  // ============================================================
  // ストローク描画（pen/marker/lasso/rect）＋消しゴム
  // ============================================================

  function _pathD(pts) {
    if (pts.length < 2) return '';
    let d = 'M ' + pts[0][0] + ' ' + pts[0][1];
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = (pts[i][0] + pts[i + 1][0]) / 2;
      const midY = (pts[i][1] + pts[i + 1][1]) / 2;
      d += ` Q ${pts[i][0]} ${pts[i][1]} ${midX} ${midY}`;
    }
    const last = pts[pts.length - 1];
    return d + ` L ${last[0]} ${last[1]}`;
  }
  function _rectData(pts) {
    const a = pts?.[0] || [0, 0], b = pts?.[pts.length - 1] || a;
    const x1 = Number(a[0]) || 0, y1 = Number(a[1]) || 0, x2 = Number(b[0]) || 0, y2 = Number(b[1]) || 0;
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
  }
  function _ellipseData(pts) {
    const rect = _rectData(pts);
    return { cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2, rx: rect.width / 2, ry: rect.height / 2 };
  }
  function _drawWidth(tool, widthOverride, fallback) {
    const w = Number(widthOverride);
    if (Number.isFinite(w) && w > 0) return w;
    return fallback;
  }
  function _normalizeOpacity(value, fallback = 1) {
    if (typeof window._normalizeCoreAnnotationOpacity === 'function') return window._normalizeCoreAnnotationOpacity(value, fallback);
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
  }

  // 塗りの透け具合。新しい塗り（data.opacityModel）は色の不透明度だけ、以前の塗りは従来どおり半透明で描く。
  const OPACITY_MODEL = 'color-alpha-v1';
  function _fillOpacity(data, opacity, preview) {
    if (typeof window._annotationFillOpacity === 'function') return window._annotationFillOpacity(data, opacity, preview);
    const o = _normalizeOpacity(opacity, 1);
    return data?.opacityModel === OPACITY_MODEL ? o : o * (preview ? 0.2 : 0.4);
  }

  function _applyRectEl(el, data, color, opacity, preview) {
    const o = _normalizeOpacity(opacity, 1);
    el.setAttribute('x', Number(data?.x) || 0);
    el.setAttribute('y', Number(data?.y) || 0);
    el.setAttribute('width', Math.max(0.01, Number(data?.width) || 0));
    el.setAttribute('height', Math.max(0.01, Number(data?.height) || 0));
    el.setAttribute('fill', color);
    el.setAttribute('fill-opacity', String(_fillOpacity(data, o, preview)));
    el.setAttribute('stroke', color);
    el.setAttribute('stroke-width', '1');
    el.setAttribute('stroke-opacity', String(o));
    if (preview) el.setAttribute('stroke-dasharray', '4,4'); else el.removeAttribute('stroke-dasharray');
    return el;
  }

  function renderStroke(scene, type, points, color, opacity, annId, widthMedia, data) {
    const o = _normalizeOpacity(opacity, 1);
    let el;
    if (type === 'lasso') {
      el = document.createElementNS(NS, 'polygon');
      el.setAttribute('points', points.map(p => p[0] + ',' + p[1]).join(' '));
      el.setAttribute('fill', color); el.setAttribute('fill-opacity', String(_fillOpacity(data, o, false)));
      el.setAttribute('stroke', color); el.setAttribute('stroke-width', String(_drawWidth(type, widthMedia, 1)));
    } else {
      el = document.createElementNS(NS, 'path');
      el.setAttribute('d', _pathD(points));
      el.setAttribute('fill', 'none'); el.setAttribute('stroke', color);
      el.setAttribute('stroke-width', String(_drawWidth(type, widthMedia, type === 'marker' ? 12 : 3)));
      el.setAttribute('stroke-opacity', type === 'marker' ? String(o * 0.5) : String(o));
      el.setAttribute('stroke-linecap', type === 'marker' ? 'butt' : 'round'); el.setAttribute('stroke-linejoin', 'round');
    }
    // pointer-eventsは個別指定しない（setState()が切り替える親svgの値をそのまま継承させる。
    // 徹底チェック2026-08-02: 個別にautoを指定すると、アノテートOFF(svg側none)時でも子要素の
    // 明示autoが親のnoneを上書きし、下にあるページ送り領域(#nav-prev-area等)やパン操作の
    // クリックを奪ってしまう。消しゴムのヒット判定は_coreAnnotationElementHitの座標計算
    // ベースでDOMのpointer-eventsに依存しないため、個別autoは不要）。
    if (annId) el.dataset.annId = annId;
    scene.strokesG.appendChild(el);
    return el;
  }

  function renderRect(scene, data, color, opacity, annId) {
    const el = document.createElementNS(NS, Array.isArray(data.boxes) && data.boxes.length ? 'g' : 'rect');
    // 新しいハイライトは下の文字が読めるよう、色を乗算で重ねる（色の不透明度が100%でも文字が隠れない）
    if (data?.highlight && data.opacityModel === OPACITY_MODEL) el.style.mixBlendMode = 'multiply';
    if (el.tagName.toLowerCase() === 'g') {
      for (const box of data.boxes) el.appendChild(_applyRectEl(document.createElementNS(NS, 'rect'), { ...box, opacityModel: data.opacityModel }, color, opacity, false));
    } else _applyRectEl(el, data, color, opacity, false);
    // renderStroke同様、pointer-eventsは親svgからの継承に一本化する（個別指定禁止）。
    if (annId) el.dataset.annId = annId;
    scene.strokesG.appendChild(el);
    return el;
  }

  function renderShape(scene, type, data, color, opacity, annId, preview) {
    if (type === 'rect') return renderRect(scene, data, color, opacity, annId);
    const ellipse = type.startsWith('ellipse');
    const el = document.createElementNS(NS, ellipse ? 'ellipse' : 'rect');
    const outlined = type === 'ellipse-line' || type === 'rect-line';
    if (ellipse) {
      el.setAttribute('cx', Number(data?.cx) || 0); el.setAttribute('cy', Number(data?.cy) || 0);
      el.setAttribute('rx', Math.max(.01, Number(data?.rx) || 0)); el.setAttribute('ry', Math.max(.01, Number(data?.ry) || 0));
    } else {
      el.setAttribute('x', Number(data?.x) || 0); el.setAttribute('y', Number(data?.y) || 0);
      el.setAttribute('width', Math.max(.01, Number(data?.width) || 0)); el.setAttribute('height', Math.max(.01, Number(data?.height) || 0));
    }
    const o = _normalizeOpacity(opacity, 1);
    el.setAttribute('fill', outlined ? 'none' : color);
    el.setAttribute('fill-opacity', outlined ? '0' : String(_fillOpacity(data, o, preview)));
    el.setAttribute('stroke', color); el.setAttribute('stroke-opacity', String(o));
    el.setAttribute('stroke-width', String(_drawWidth(type, data?.lineWidth, 1)));
    if (preview) el.setAttribute('stroke-dasharray', '4,4');
    if (annId) el.dataset.annId = annId;
    scene.strokesG.appendChild(el);
    return el;
  }

  const _draw = (() => {
    let active = null; // { scene, tool, path, pressures, previewEl, widthMedia }
    function reset() {
      active?.previewEl?.remove();
      active = null;
      _ann.drawing = false;
    }
    function begin(scene, clientX, clientY) {
      const local = clientToLocal(scene.svg, clientX, clientY);
      const baseWidthScreen = _ann.tool === 'marker' ? 14 : (_ann.tool === 'pen' ? 3 : 1);
      const widthMedia = localLengthForScreenPx(scene.svg, _ann.widths?.[_ann.tool === 'marker' ? 'marker' : 'pen'] || baseWidthScreen);
      active = { scene, tool: _ann.tool, path: [[local.x, local.y]], widthMedia, previewEl: null };
      _ann.drawing = true;
    }
    function move(clientX, clientY) {
      if (!active) return;
      const local = clientToLocal(active.scene.svg, clientX, clientY);
      active.path.push([local.x, local.y]);
      const ellipseTool = active.tool === 'ellipse-line' || active.tool === 'ellipse-fill';
      const rectTool = active.tool === 'rect' || active.tool === 'rect-line';
      const tag = active.tool === 'lasso' ? 'polygon' : (ellipseTool ? 'ellipse' : (rectTool ? 'rect' : 'path'));
      if (!active.previewEl || active.previewEl.tagName.toLowerCase() !== tag) {
        active.previewEl?.remove();
        active.previewEl = document.createElementNS(NS, tag);
        active.previewEl.classList.add('viewer-ann-preview');
        active.previewEl.style.pointerEvents = 'none';
        active.scene.strokesG.appendChild(active.previewEl);
      }
      if (ellipseTool || rectTool) {
        const data = ellipseTool ? _ellipseData(active.path) : _rectData(active.path);
        data.lineWidth = active.widthMedia;
        data.opacityModel = OPACITY_MODEL;
        const replacement = renderShape(active.scene, active.tool, data, _ann.color, _ann.opacity, null, true);
        active.previewEl.remove();
        active.previewEl = replacement;
        active.previewEl.classList.add('viewer-ann-preview');
        active.previewEl.style.pointerEvents = 'none';
      } else if (active.tool === 'lasso') {
        active.previewEl.setAttribute('points', active.path.map(p => p[0] + ',' + p[1]).join(' '));
        active.previewEl.setAttribute('fill', _ann.color); active.previewEl.setAttribute('fill-opacity', String(_normalizeOpacity(_ann.opacity, 1)));
        active.previewEl.setAttribute('stroke', _ann.color); active.previewEl.setAttribute('stroke-dasharray', String(active.widthMedia) + ',' + String(active.widthMedia));
      } else {
        active.previewEl.setAttribute('d', _pathD(active.path));
        active.previewEl.setAttribute('fill', 'none'); active.previewEl.setAttribute('stroke', _ann.color);
        active.previewEl.setAttribute('stroke-width', String(active.widthMedia));
        active.previewEl.setAttribute('stroke-opacity', active.tool === 'marker' ? String(_normalizeOpacity(_ann.opacity, 1) * 0.5) : String(_normalizeOpacity(_ann.opacity, 1)));
        active.previewEl.setAttribute('stroke-linecap', active.tool === 'marker' ? 'butt' : 'round'); active.previewEl.setAttribute('stroke-linejoin', 'round');
      }
    }
    async function end() {
      if (!active) return;
      const { scene, tool, path, widthMedia } = active;
      active.previewEl?.remove();
      active = null;
      _ann.drawing = false;
      if (path.length < 2) return;
      const shapeTypes = new Set(['rect', 'rect-line', 'ellipse-line', 'ellipse-fill']);
      const type = shapeTypes.has(tool) ? tool : (tool === 'lasso' ? 'lasso' : (tool === 'marker' ? 'marker' : (tool === 'polyline' ? 'polyline' : 'stroke')));
      const data = type.startsWith('ellipse') ? _ellipseData(path) : (shapeTypes.has(type) ? _rectData(path) : { points: path, width: widthMedia });
      if (shapeTypes.has(type)) data.lineWidth = widthMedia;
      // 新しい塗りは色の不透明度だけで描く（半透明を強制しない）
      if (['lasso', 'rect', 'ellipse-fill'].includes(type)) data.opacityModel = OPACITY_MODEL;
      data.coordinateSpace = COORD_SPACE;
      data.mediaWidth = scene.mediaWidth;
      data.mediaHeight = scene.mediaHeight;
      if (scene.isPdf && scene.pageIndex != null) data.pageIndex = scene.pageIndex;
      const el = shapeTypes.has(type) ? renderShape(scene, type, data, _ann.color, _ann.opacity, null, false) : renderStroke(scene, type, path, _ann.color, _ann.opacity, null, widthMedia, data);
      try {
        const row = {
          target_path: scene.path, type, data, color: _ann.color, opacity: _ann.opacity, user: viewerAnnotationUser(),
          ...(scene.provider_id ? { provider_id: scene.provider_id, provider_rev: scene.provider_rev } : {}),
        };
        const res = await window.apiPost('/annotations', row);
        // 保存完了までにページ送り等でシーンが差し替わっていても、要素自体への id 付与は無害
        // （表示から外れたSVGは破棄済みで、以後参照されない）。
        if (res?.id) el.dataset.annId = res.id;
        const after = {
          ...row,
          id: res?.id || '',
          created: res?.created || '',
          modified: res?.modified || res?.created || '',
          data: { ...data },
        };
        el._viewerAnnotationHistoryRow = after;
        window.__viewerAnnotationReportSave?.(true, 'create', null, res, { before: null, after });
      } catch (error) {
        el.remove();
        viewerAnnotationSaveFailed(error);
        window.__viewerAnnotationReportSave?.(false, 'create', error);
      }
    }
    function isDrawing() { return !!active; }
    function activeScene() { return active?.scene || null; }
    return { begin, move, end, reset, isDrawing, activeScene };
  })();

  function viewerAnnotationUser() {
    try { return JSON.parse(localStorage.getItem('meldex-user') || '{}').name || 'anonymous'; } catch { return 'anonymous'; }
  }
  let _lastSaveFailureAt = 0;
  let _lastSaveFailureMessage = '';
  function viewerAnnotationSaveFailed(error, message = 'アノテートの保存に失敗しました') {
    const now = Date.now();
    if (message !== _lastSaveFailureMessage || now - _lastSaveFailureAt > 1500) {
      window.showStatus?.(message, true);
      // 単独の閲覧画面には本体のステータスバーがない。ログだけで済ませずHUDにも残す。
      window.MeldexViewerScene?.flashStatus?.(message, 5000);
      _lastSaveFailureAt = now;
      _lastSaveFailureMessage = message;
    }
    try { console.warn(message, error); } catch {}
  }

  async function _eraseAt(scene, clientX, clientY) {
    const local = clientToLocal(scene.svg, clientX, clientY);
    // 消しゴムの当たり半径はフロートパネルの太さスライダーに従う（既定14で従来と同じ約10px）。
    const eraserWidth = Number(_ann.widths?.eraser);
    const tolerance = localLengthForScreenPx(scene.svg, Math.max(4, (Number.isFinite(eraserWidth) && eraserWidth > 0 ? eraserWidth : 14) * 0.7));
    const els = Array.from(scene.strokesG.querySelectorAll('path, polygon, rect')).reverse();
    for (const shape of els) {
      const el = shape.closest('[data-ann-id]') || shape;
      if (el.classList.contains('viewer-ann-preview')) continue;
      if (typeof window._coreAnnotationElementHit === 'function' && window._coreAnnotationElementHit(shape, local.x, local.y, tolerance)) {
        try {
          const before = el._viewerAnnotationHistoryRow ? { ...el._viewerAnnotationHistoryRow } : null;
          const result = el.dataset.annId ? await window.apiDelete('/annotations/' + encodeURIComponent(el.dataset.annId)) : null;
          el.remove();
          window.__viewerAnnotationReportSave?.(true, 'delete', null, result, { before, after: null });
        } catch (error) {
          viewerAnnotationSaveFailed(error, 'アノテートを削除できませんでした');
          window.__viewerAnnotationReportSave?.(false, 'delete', error);
        }
        return true;
      }
    }
    const noteHit = window.MeldexViewerAnnotationNotes?.eraseAt?.(scene, local.x, local.y);
    if (noteHit) return true;
    return window.MeldexViewerAnnotationLegacy?.eraseAt?.(clientX, clientY) || false;
  }

  // ============================================================
  // ポインタ入力の配線（シーン単位。各シーンのSVGは自分の矩形内だけをカバーするため、
  // どのシーン向けの描画かはブラウザの通常のヒットテストに任せられる）
  // ============================================================

  function _bindScenePointerEvents(scene) {
    scene.svg.addEventListener('pointerdown', async (e) => {
      if (!_ann.active || e.button !== 0) return;
      if (_ann.tool === 'sticky') {
        window.MeldexViewerAnnotationNotes?.createAt?.(scene, e.clientX, e.clientY);
        return;
      }
      if (_ann.tool === 'eraser') {
        _eraseAt(scene, e.clientX, e.clientY);
        return;
      }
      e.preventDefault();
      _draw.begin(scene, e.clientX, e.clientY);
      try { scene.svg.setPointerCapture(e.pointerId); } catch {}
    });
    scene.svg.addEventListener('pointermove', (e) => {
      if (!_draw.isDrawing() || _draw.activeScene() !== scene) return;
      const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
      for (const sample of samples?.length ? samples : [e]) _draw.move(sample.clientX, sample.clientY);
      if (samples?.length) _draw.move(e.clientX, e.clientY);
    });
    scene.svg.addEventListener('pointerup', () => {
      if (!_draw.isDrawing() || _draw.activeScene() !== scene) return;
      _draw.end();
    });
    scene.svg.addEventListener('pointercancel', () => {
      if (_draw.activeScene() === scene) _draw.reset();
    });
  }

  // ============================================================
  // 読み込み・状態反映
  // ============================================================

  async function _loadScene(sceneEntry, token) {
    try {
      if (window.MeldexViewerCloudFileOpen?.annotationCapability?.()?.available === false
          || /^blob:/i.test(String(sceneEntry.path || ''))) {
        window.MeldexViewerAnnotationLegacy?.setItemsForPath?.(sceneEntry.path, []);
        return;
      }
      let items = await window.apiFetch('/annotations?target=' + encodeURIComponent(sceneEntry.path));
      if (sceneEntry.provider_id) {
        items = await window.apiFetch('/annotations?target=' + encodeURIComponent(sceneEntry.path)
          + '&provider_id=' + encodeURIComponent(sceneEntry.provider_id)
          + '&include_legacy_path=1');
      }
      if (token !== _rebuildToken) return;
      const legacyItems = [];
      (items || []).forEach(item => {
        let data = {};
        try { data = item.data ? (typeof item.data === 'string' ? JSON.parse(item.data) : item.data) : {}; }
        catch { return; }
        if (!data || data.coordinateSpace !== COORD_SPACE) {
          legacyItems.push(item);
          return;
        }
        if (item.type === 'comment' || item.shape === 'sticky') {
          window.MeldexViewerAnnotationNotes?.render?.(sceneEntry, item, data);
        } else if (['rect', 'rect-line', 'ellipse-line', 'ellipse-fill'].includes(item.type)) {
          const element = renderShape(sceneEntry, item.type, data, item.color, item.opacity, item.id, false);
          element._viewerAnnotationHistoryRow = { ...item, data: { ...data } };
        } else if (data.points) {
          const element = renderStroke(sceneEntry, item.type, data.points, item.color, item.opacity, item.id, data.width, data);
          element._viewerAnnotationHistoryRow = { ...item, data: { ...data } };
        }
      });
      window.MeldexViewerAnnotationLegacy?.setItemsForPath?.(sceneEntry.path, legacyItems);
      if (!sceneEntry._bound) {
        _bindScenePointerEvents(sceneEntry);
        sceneEntry._bound = true;
      }
    } catch (error) {
      if (token === _rebuildToken) viewerAnnotationSaveFailed(error, 'アノテートを読み込めませんでした');
    }
  }

  function setState(active) {
    _ann.active = !!active;
    _scenes.forEach(scene => {
      scene.svg.style.pointerEvents = _ann.active ? 'auto' : 'none';
      scene.svg.style.cursor = _ann.active ? annotationCursor() : '';
    });
    window.MeldexViewerAnnotationNotes?.setInteractive?.(_ann.active);
    window.MeldexViewerAnnotationLegacy?.setState?.(_ann.active, _ann);
    if (!_ann.active) _draw.reset();
  }
  function toggle(active) {
    const next = active === undefined ? !_ann.active : !!active;
    setState(next);
    return next;
  }
  function setTool(tool) {
    // 以前のマーカー（保存したツールの状態・古い常駐パレット）はペンとして扱う
    _ann.tool = tool === 'marker' || tool === 'highlight' ? 'pen' : tool;
    tool = _ann.tool;
    _scenes.forEach(scene => {
      if (_ann.active) scene.svg.style.cursor = annotationCursor(tool);
    });
  }
  // 表示/非表示（active=描画・編集可否とは独立）。非表示中は消しゴム等の操作対象からも外れる
  // （svgのdisplay:noneでポインタイベント自体が発生しなくなるため、pointer-events側の変更は不要）。
  function setVisible(visible) {
    _ann.visible = visible !== false;
    _scenes.forEach(scene => { scene.svg.style.display = _ann.visible ? '' : 'none'; });
  }
  function setColor(color) { _ann.color = color; }
  // フロートパネルの太さスライダー（ペン・マーカー・消しゴム）。画面上のpxで保持し、
  // 描画時に localLengthForScreenPx() で画像固有ピクセルへ換算する。
  function setWidth(tool, width) {
    const value = Number(width);
    if (!tool || !Number.isFinite(value) || value <= 0) return;
    _ann.widths[tool] = value;
    _scenes.forEach(scene => {
      if (_ann.active) scene.svg.style.cursor = annotationCursor();
    });
  }
  // 表示中のすべてのシーンのアノテートを消す（本体の annClear() 相当）。
  async function clearAll(options = {}) {
    const run = report => clearCurrentScenes(report);
    return window.__viewerAnnotationWithHistoryBatch
      ? window.__viewerAnnotationWithHistoryBatch(run) : run(window.__viewerAnnotationReportSave);
  }
  async function clearCurrentScenes(reportSave) {
    const strokes = [];
    _scenes.forEach(scene => {
      scene.strokesG.querySelectorAll('path, polygon, rect, ellipse').forEach(el => {
        if (!el.classList.contains('viewer-ann-preview')) strokes.push(el);
      });
    });
    const noteCount = _scenes.reduce((sum, scene) => sum + (scene.notes?.length || 0), 0);
    if (!strokes.length && !noteCount) return false;
    for (const el of strokes) {
      try {
        const before = el._viewerAnnotationHistoryRow ? { ...el._viewerAnnotationHistoryRow } : null;
        const result = el.dataset.annId ? await window.apiDelete('/annotations/' + encodeURIComponent(el.dataset.annId)) : null;
        el.remove();
        reportSave?.(true, 'delete', null, result, { before, after: null });
      } catch (error) {
        viewerAnnotationSaveFailed(error, 'アノテートを削除できませんでした');
        reportSave?.(false, 'delete', error);
        return false;
      }
    }
    for (const scene of _scenes) {
      if (await window.MeldexViewerAnnotationNotes?.deleteAll?.(scene, reportSave) === false) return false;
    }
    // 旧座標系のアノテート（viewer-annotation-legacy.js）は消しゴムと同じく対象外。
    // 破壊的な座標変換を避けるため表示専用で扱っている。
    return true;
  }
  function setOpacity(opacity) {
    _ann.opacity = _normalizeOpacity(opacity, 1);
    _scenes.forEach(scene => { scene.svg.style.opacity = _ann.opacity; });
    window.MeldexViewerAnnotationLegacy?.setOpacity?.(_ann.opacity);
  }
  // 右クリックした位置の線・塗り（新しい座標系で保存したもの）。旧座標の表示専用アノテートは対象外。
  function hitAt(clientX, clientY) {
    if (_ann.visible === false || typeof window._coreAnnotationElementHit !== 'function') return null;
    for (const scene of _scenes) {
      const rect = scene.wrap.getBoundingClientRect();
      if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) continue;
      const local = clientToLocal(scene.svg, clientX, clientY);
      const tolerance = localLengthForScreenPx(scene.svg, 6);
      for (const el of Array.from(scene.strokesG.querySelectorAll('[data-ann-id]')).reverse()) {
        if (el.classList.contains('viewer-ann-preview') || !el._viewerAnnotationHistoryRow) continue;
        const parts = el.matches('path,polygon,rect,ellipse') ? [el] : Array.from(el.querySelectorAll('path,polygon,rect,ellipse'));
        if (parts.some(part => window._coreAnnotationElementHit(part, local.x, local.y, tolerance))) return { scene, el };
      }
    }
    return null;
  }
  // 描いた後の色の変更（共通カラーパレット。不透明度も選べる）。選んでいる間は見た目だけ変え、閉じた時に1回保存する。
  async function recolor(hit, clientX, clientY) {
    const el = hit?.el;
    const id = el?.dataset?.annId;
    if (!id || typeof window.openColorPalette !== 'function' || typeof window._annotationRecolorUpdate !== 'function') return false;
    let before = null;
    try { before = (await window.apiFetch('/annotations?ann_id=' + encodeURIComponent(id) + '&limit=1'))?.[0] || null; } catch {}
    if (before) {
      try { before = { ...before, data: typeof before.data === 'string' ? JSON.parse(before.data || '{}') : (before.data || {}) }; } catch { before = null; }
    }
    if (!before) { viewerAnnotationSaveFailed(null, 'アノテートが見つかりません'); return false; }
    const initial = window._annotationRecolorInitialColor(before);
    let picked = '';
    const anchor = { getBoundingClientRect: () => ({ left: clientX, right: clientX, top: clientY, bottom: clientY, width: 0, height: 0, x: clientX, y: clientY }) };
    return new Promise(resolve => {
      window.openColorPalette(anchor, initial, color => {
        if (!color || color === 'transparent') return;
        picked = color;
        window._paintAnnotationRecolorPreview?.(el, { ...before, ...window._annotationRecolorUpdate(before, color) });
      }, { allowTransparent: false, onClose: async () => {
        if (!picked || picked === initial) { if (picked) await rebuild(); resolve(false); return; }
        try {
          const update = window._annotationRecolorUpdate(before, picked);
          const result = await window.apiPut('/annotations/' + encodeURIComponent(id), { ...update, expected_modified: before.modified });
          const after = { ...before, ...update, modified: result?.modified || before.modified };
          el._viewerAnnotationHistoryRow = after;
          window.__viewerAnnotationReportSave?.(true, 'update', null, result, { before, after });
          resolve(true);
        } catch (error) {
          viewerAnnotationSaveFailed(error, 'アノテートの色を保存できませんでした');
          window.__viewerAnnotationReportSave?.(false, 'update', error);
          resolve(false);
        } finally { await rebuild(); }
      } });
    });
  }
  function flushDrawing() {
    if (_draw.isDrawing()) { _draw.end(); return true; }
    return false;
  }

  window.MeldexViewerAnnotationScene = {
    COORD_SPACE,
    rebuild,
    getScenes,
    findSceneByPath,
    findSceneForClientPoint,
    clientToLocal,
    localToClient,
    localLengthForScreenPx,
    renderStroke,
    renderRect,
    renderShape,
    ann,
    setState,
    toggle,
    setTool,
    setColor,
    setWidth,
    setVisible,
    setOpacity,
    clearAll,
    flushDrawing,
    hitAt,
    recolor,
    isDrawing: () => _draw.isDrawing(),
    viewerAnnotationUser,
    viewerAnnotationSaveFailed,
  };
})();
