/* gb-icon-assets.js - Lucide / Material Symbols / Noto Emoji shared picker and renderer */
(function(global) {
  'use strict';

  const HEX_SEQ_RE = /^[0-9a-f]{1,6}(?:[-_][0-9a-f]{1,6})*$/i;
  const MATERIAL_NAME_RE = /^[a-z0-9][a-z0-9_]{0,79}$/;
  const PACK_SPEC_RE = /^pack:([0-9a-f]{12})\/([a-z0-9][a-z0-9_-]{0,63})$/;

  function _esc(value) {
    return MeldexEscape.html(value);
  }

  function _escAttr(value) {
    return MeldexEscape.attr(value);
  }

  function _normalizeCode(code) {
    const parts = String(code || '').trim().replace(/_/g, '-').split('-');
    const out = [];
    for (const part of parts) {
      if (!part) return '';
      const cp = parseInt(part, 16);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10FFFF || _isPrivateUseCodePoint(cp)) return '';
      out.push(cp.toString(16).toUpperCase());
    }
    return out.join('-');
  }

  function _isPrivateUseCodePoint(cp) {
    return (cp >= 0xE000 && cp <= 0xF8FF)
      || (cp >= 0xF0000 && cp <= 0xFFFFD)
      || (cp >= 0x100000 && cp <= 0x10FFFD);
  }

  function codeToEmoji(code) {
    try {
      return _normalizeCode(code).split('-').map((part) => String.fromCodePoint(parseInt(part, 16))).join('');
    } catch {
      return '';
    }
  }

  function _toKebab(name) {
    return String(name || '')
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .replace(/_/g, '-')
      .toLowerCase();
  }

  function _normalizeSearch(value) {
    return String(value || '').normalize('NFKC').toLowerCase().replace(/[ァ-ヶ]/g,
      ch => String.fromCharCode(ch.charCodeAt(0) - 0x60)).replace(/[-_\s:]/g, '');
  }

  // 同梱の日本語絵文字辞書を、Lucideの英語名・タグにも接続する。
  let _japaneseIndex = null;
  let _japaneseIndexSource = null;
  const JAPANESE_ICON_WORDS = {
    accessibility: 'アクセシビリティ 支援', activity: '活動 心拍 波形', align: '整列 揃える',
    arrow: '矢印 やじるし', asterisk: '星印 アスタリスク', audio: '音声 音楽', axis: '軸 座標',
    badge: 'バッジ 印章', between: '間 間隔', blend: '混合 重ねる', blocks: 'ブロック',
    book: '本 読書', bookmark: 'ブックマーク しおり', bot: 'ボット ロボット', box: '箱',
    braces: '波括弧', brackets: '角括弧', bring: '前面', case: '文字 大文字 小文字',
    chart: 'グラフ 図表', chevron: '山形 矢印', circle: '円 丸', clipboard: 'クリップボード 貼り付け',
    columns: '列 段組', combine: '結合', command: 'コマンド 命令', component: '部品 コンポーネント',
    concatenate: '連結', container: 'コンテナ 容器', contrast: 'コントラスト 明暗', copy: 'コピー 複製',
    corner: '角 曲がる', crop: '切り抜き トリミング', crosshair: '照準 目標', database: 'データベース 保存',
    delete: '削除 消す', diff: '差分 比較', dimensions: '寸法 大きさ', distribute: '均等 配置',
    dock: 'ドック 固定', ellipsis: '省略 三点', equal: '等しい 同じ', expand: '拡大 展開',
    external: '外部', file: 'ファイル 書類', filter: 'フィルター 絞り込み', flip: '反転',
    fold: '折り畳み', folder: 'フォルダ', format: '書式', frame: '枠 フレーム', fullscreen: '全画面',
    furigana: 'ふりがな ルビ 読み仮名',
    gantt: 'ガント 工程', git: 'ギット 変更履歴 分岐', grip: 'ハンドル つかむ 移動', group: 'グループ',
    heading: '見出し', indent: 'インデント 字下げ', info: '情報 案内', inspection: '点検 検査',
    italic: '斜体', iteration: '反復 繰り返し', kanban: 'カンバン 看板', layers: 'レイヤー 階層',
    layout: 'レイアウト 配置', ligature: '合字', list: 'リスト 一覧 箇条書き', loader: '読込 待機',
    locate: '位置 現在地', maximize: '最大化', merge: '統合 結合', minimize: '最小化',
    minus: 'マイナス 引く 減らす', monitor: 'モニター 画面', mouse: 'マウス', move: '移動 動かす',
    navigation: 'ナビゲーション 方角', network: 'ネットワーク 接続', option: 'オプション 選択',
    outdent: '字下げ解除', package: '荷物 パッケージ', panel: 'パネル', panels: 'パネル',
    parentheses: '丸括弧', pilcrow: '段落記号', pivot: 'ピボット 集計', plus: 'プラス 追加 足す',
    pointer: 'ポインター カーソル', ratio: '比率', redo: 'やり直す', regex: '正規表現',
    replace: '置換 入れ替え', rotate: '回転', rows: '行 段組', scan: 'スキャン 読取',
    scaling: '拡大縮小', search: '検索 探す', send: '送信 送る', separator: '区切り線',
    settings: '設定 歯車', shapes: '図形', shrink: '縮小', sliders: 'スライダー 調整',
    space: '空白 間隔', spell: '綴り スペル 校正', split: '分割 分岐', square: '四角 正方形',
    stretch: '伸ばす', strikethrough: '取り消し線', subscript: '下付き文字', superscript: '上付き文字',
    table: 'テーブル 表', text: 'テキスト 文字', toggle: '切替 スイッチ', tooltip: 'ツールチップ ヒント',
    type: '文字 書体', underline: '下線', undo: '元に戻す', ungroup: 'グループ解除',
    unlink: 'リンク解除', unfold: '展開', upload: 'アップロード 登録', variable: '変数',
    view: '表示 ビュー', waypoints: '経由地', wrap: '折り返し', zoom: 'ズーム 拡大縮小',
    bluetooth: 'ブルートゥース 無線', building: '建物 ビル', calendar: 'カレンダー 日付 予定',
    cast: 'キャスト 配信', clock: '時計 時間', code: 'コード プログラム', copyleft: 'コピーレフト 著作権',
    dice: 'サイコロ', disc: 'ディスク 円盤', flower: '花', gamepad: 'ゲーム コントローラー',
    grid: 'グリッド 格子', languages: '言語 翻訳', lasso: '投げ縄 選択', link: 'リンク 接続',
    microwave: '電子レンジ', music: '音楽 音符', plug: 'プラグ 電源', repeat: '繰り返し リピート',
    scale: '尺度 拡大縮小', share: '共有 シェア', tablet: 'タブレット 端末', tally: '集計 数える',
    touchpad: 'タッチパッド', trash: 'ごみ箱 削除', volume: '音量 ボリューム', wallet: '財布',
    db: 'シート データベース', scenario: 'シナリオ', sync: '同期 更新',
  };

  function _japaneseKeywords(name, tags, normalizedName) {
    if (!_japaneseIndex || _japaneseIndexSource !== global.EMOJI_ANNOTATIONS) {
      _japaneseIndexSource = global.EMOJI_ANNOTATIONS;
      const counts = new Map();
      for (const entry of Object.values(global.EMOJI_ANNOTATIONS || {})) {
        for (const en of entry.e || []) {
          if (!counts.has(en)) counts.set(en, new Map());
          const words = counts.get(en);
          for (const ja of entry.j || []) words.set(ja, (words.get(ja) || 0) + 1);
        }
      }
      _japaneseIndex = new Map([...counts].map(([en, words]) => [en,
        [...words].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([ja]) => ja).join(' ')]));
    }
    const kebab = normalizedName ?? _toKebab(name);
    const tokens = [kebab, ...kebab.replace(/\d+(?:d)?/g, '-').split('-'), ...(tags || '').split(' ')];
    return [...new Set(tokens.flatMap(token => [JAPANESE_ICON_WORDS[token], _japaneseIndex.get(token)]).filter(Boolean))].join(' ');
  }

  function _itemTooltip(item) {
    return (item.label || item.spec) + '\n検索ワード: ' + (item.search || item.keywords || item.label || item.spec);
  }

  function _lucidePaths(name) {
    if (!name) return '';
    if (typeof global.LUCIDE !== 'undefined' && global.LUCIDE && global.LUCIDE[name] != null) {
      return global.LUCIDE[name];
    }
    if (global.LUCIDE_FULL && global.LUCIDE_FULL[name] != null) return global.LUCIDE_FULL[name];
    const kebab = _toKebab(name);
    if (global.LUCIDE_FULL && global.LUCIDE_FULL[kebab] != null) return global.LUCIDE_FULL[kebab];
    return '';
  }

  function hasLucideName(name) {
    return !!_lucidePaths(name);
  }

  function _emojiAnnotationKeywords(emoji) {
    const src = global.EMOJI_ANNOTATIONS;
    if (!src || !emoji) return '';
    const entry = src[emoji];
    if (!entry) return '';
    const parts = [];
    if (Array.isArray(entry.j)) parts.push(...entry.j);
    if (Array.isArray(entry.e)) parts.push(...entry.e);
    return parts.join(' ');
  }

  function _notoEntries() {
    const src = Array.isArray(global.NOTO_EMOJI) ? global.NOTO_EMOJI : [];
    return src.map((entry) => {
      const code = _normalizeCode(entry.code);
      const emoji = entry.emoji || codeToEmoji(code);
      const annotations = _emojiAnnotationKeywords(emoji);
      const fallbackLabel = /^[0-9]$/.test(emoji) ? '数字 ' + emoji
        : /^1F1[EF][0-9A-F]$/.test(code) ? '地域記号 ' + String.fromCodePoint(parseInt(code, 16) - 0x1F1E6 + 65)
        : code === '20E3' ? 'キーキャップ結合記号' : code;
      return {
        type: 'noto',
        spec: 'noto:' + code,
        code,
        emoji,
        label: entry.name || global.EMOJI_ANNOTATIONS?.[emoji]?.j?.slice(-1)[0] || fallbackLabel,
        search: [entry.emoji || '', code, entry.name || '', annotations,
          /^[0-9]$/.test(emoji) ? '数字 番号 ' + emoji : '',
          /^1F1[EF][0-9A-F]$/.test(code) ? '地域記号 アルファベット ' + emoji : '',
          code === '20E3' ? 'キーキャップ 囲み数字' : ''].join(' '),
      };
    }).filter((entry) => entry.code);
  }

  let _notoMap = null;
  function _findNoto(code) {
    const normalized = _normalizeCode(code);
    if (!_notoMap) {
      _notoMap = new Map(_notoEntries().map((entry) => [entry.code, entry]));
    }
    return _notoMap.get(normalized) || {
      type: 'noto',
      spec: 'noto:' + normalized,
      code: normalized,
      emoji: codeToEmoji(normalized),
      label: normalized,
      search: normalized,
    };
  }

  function normalizeSpec(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const lower = raw.toLowerCase();
    if (lower.startsWith('image:')) {
      try {
        const path = decodeURIComponent(raw.slice(6)).replace(/\\/g, '/');
        if (!path || path.length > 2048 || /[:\x00-\x1f]/.test(path)
          || path.startsWith('/') || path.split('/').includes('..')) return '';
        return 'image:' + encodeURIComponent(path);
      } catch (_) { return ''; }
    }
    if (lower.startsWith('lucide:')) {
      const name = raw.slice(raw.indexOf(':') + 1).trim();
      return name ? 'lucide:' + name : '';
    }
    if (lower.startsWith('material:')) {
      const name = raw.slice(raw.indexOf(':') + 1).trim().toLowerCase();
      return MATERIAL_NAME_RE.test(name) ? 'material:' + name : '';
    }
    if (lower.startsWith('pack:')) {
      const value = 'pack:' + raw.slice(5).trim().toLowerCase();
      return PACK_SPEC_RE.test(value) ? value : '';
    }
    if (lower.startsWith('noto:') || lower.startsWith('emoji:') || lower.startsWith('twemoji:')) {
      const code = _normalizeCode(raw.slice(raw.indexOf(':') + 1));
      return code ? 'noto:' + code : '';
    }
    if (HEX_SEQ_RE.test(raw)) {
      const code = _normalizeCode(raw);
      return code ? 'noto:' + code : '';
    }
    if (hasLucideName(raw)) return 'lucide:' + raw;
    return raw;
  }

  function parseSpec(value) {
    const spec = normalizeSpec(value);
    if (!spec) return { type: '', spec: '', label: '' };
    if (spec.startsWith('image:')) return { type: 'image', spec, path: decodeURIComponent(spec.slice(6)), label: '画像' };
    if (spec.toLowerCase().startsWith('lucide:')) {
      const name = spec.slice(7);
      return { type: 'lucide', spec: 'lucide:' + name, name, label: _toKebab(name), search: name + ' ' + _toKebab(name) };
    }
    if (spec.toLowerCase().startsWith('noto:')) return _findNoto(spec.slice(5));
    if (spec.startsWith('pack:')) {
      const match = PACK_SPEC_RE.exec(spec);
      const info = global.MeldexIconPacks?.describe?.(spec) || { state: 'missing' };
      return { type: 'pack', spec, packId: match[1], iconId: match[2], label: info.icon?.name || match[2],
        search: (info.icon?.name || '') + ' ' + match[2] };
    }
    if (spec.startsWith('material:')) {
      const name = spec.slice(9);
      return { type: 'material', spec, name, label: name.replace(/_/g, ' '), search: name + ' ' + name.replace(/_/g, ' ') };
    }
    if (hasLucideName(spec)) return parseSpec('lucide:' + spec);
    return { type: 'text', spec, label: spec, search: spec };
  }

  function sameSpec(a, b) {
    const left = normalizeSpec(a), right = normalizeSpec(b);
    if (left.startsWith('image:') || right.startsWith('image:')) return left === right;
    return left.toLowerCase() === right.toLowerCase();
  }

  function render(spec, size, options = {}) {
    const parsed = parseSpec(spec);
    const px = Math.max(10, Number(size) || 20);
    const className = options.className ? ' ' + options.className : '';
    if (parsed.type === 'image') {
      const endpoint = parsed.path.startsWith('_media/') ? '/api/media/file' : '/api/file-raw';
      const context = endpoint === '/api/file-raw' && options.contextPath
        ? '&context_path=' + encodeURIComponent(options.contextPath) : '';
      const assetScope = /^(?:Meldex画像|Meldexファイル)\//.test(parsed.path) ? '&asset_scope=home' : '';
      const src = endpoint + '?path=' + encodeURIComponent(parsed.path) + context + assetScope;
      return `<img class="gb-icon-render gb-icon-image${_escAttr(className)}" src="${_escAttr(src)}" alt="" width="${px}" height="${px}" loading="lazy" decoding="async" style="object-fit:cover;border-radius:4px;">`;
    }
    if (parsed.type === 'lucide') {
      if (typeof global.lucide === 'function' && hasLucideName(parsed.name)) {
        return global.lucide(parsed.name, px);
      }
    }
    if (parsed.type === 'pack') {
      // 利用者が登録した素材集。読み込み前・見つからない時は仮の絵を置き、素材集の状態が変わると描き直される。
      const info = global.MeldexIconPacks?.describe?.(parsed.spec) || { state: 'missing' };
      const base = `class="gb-icon-render gb-icon-pack${className}" data-icon="${_escAttr(parsed.spec)}" data-pack-state="${info.state}"`
        + (options.className ? ` data-extra-class="${_escAttr(options.className)}"` : '');
      if (info.state === 'ready') {
        const url = global.MeldexIconPacks.iconDataUrl(info.icon);
        if (info.icon.tint) {
          return `<span ${base} role="img" aria-label="${_escAttr(info.icon.name)}" style="--gb-icon-size:${px}px;--gb-icon-pack-mask:url(&quot;${_escAttr(url)}&quot;);" data-tint="1"></span>`;
        }
        return `<span ${base} role="img" aria-label="${_escAttr(info.icon.name)}" style="--gb-icon-size:${px}px;"><img src="${_escAttr(url)}" alt="" width="${px}" height="${px}" decoding="async" draggable="false"></span>`;
      }
      const glyph = info.state === 'pending' ? '' : (typeof global.lucide === 'function' ? global.lucide('image-off', Math.round(px * 0.8)) : '?');
      const label = info.state === 'pending' ? '読み込み中' : 'アイコンの素材集が見つかりません';
      return `<span ${base} role="img" aria-label="${label}" style="--gb-icon-size:${px}px;">${glyph}</span>`;
    }
    if (parsed.type === 'material') {
      // 合字で描くため、名前→文字コードの対応表なしで描ける（一覧の読み込みは選択画面を開いた時だけ）。
      return `<span class="gb-icon-render gb-material-symbol${className}" data-icon="${_escAttr(parsed.spec)}" role="img" aria-label="${_escAttr(parsed.label)}" translate="no" style="--gb-icon-size:${px}px;">${_esc(parsed.name)}</span>`;
    }
    if (parsed.type === 'noto') {
      const label = parsed.label || parsed.code;
      // 外側要素 (button 等) が title を持つケースが多く、span の title を重ねると
      // gb-tooltip のサプレッション対象外の親 title でネイティブツールチップが二重表示されるため、
      // aria-label のみに留める。
      return `<span class="gb-icon-render gb-noto-emoji${className}" data-icon="${_escAttr(parsed.spec)}" role="img" aria-label="${_escAttr(label)}" style="--gb-icon-size:${px}px;">${_esc(parsed.emoji || codeToEmoji(parsed.code) || '?')}</span>`;
    }
    return `<span class="gb-icon-render gb-icon-text${className}" style="--gb-icon-size:${px}px;">${_esc(parsed.label || '?')}</span>`;
  }

  function renderInto(element, spec, size, options = {}) {
    if (!element) return;
    element.innerHTML = render(spec, size, options);
    element.dataset.iconSpec = normalizeSpec(spec);
  }

  function _lucideTagKeywords(name, normalizedName) {
    const src = global.LUCIDE_TAGS;
    if (!src) return '';
    const kebab = normalizedName ?? _toKebab(name);
    const tags = src[name] || src[kebab] || null;
    if (!Array.isArray(tags) || !tags.length) return '';
    return tags.join(' ');
  }

  function listLucideIcons() {
    const names = new Set();
    const add = (name) => {
      if (!name || String(name).includes('-')) return;
      if (_lucidePaths(name)) names.add(name);
    };
    if (typeof global.LUCIDE !== 'undefined' && global.LUCIDE) Object.keys(global.LUCIDE).forEach(add);
    if (global.LUCIDE_FULL) Object.keys(global.LUCIDE_FULL).forEach(add);
    return [...names].map((name) => {
      const kebab = _toKebab(name);
      const tags = _lucideTagKeywords(name, kebab);
      return {
        type: 'lucide',
        spec: 'lucide:' + name,
        name,
        label: kebab,
        search: [name, kebab, tags, _japaneseKeywords(name, tags, kebab)].filter(Boolean).join(' '),
      };
    }).sort((a, b) => a.label.localeCompare(b.label));
  }

  // Material Symbols の名前・分類・検索語は大きいので、選択画面を開いた時に一度だけ読む。
  let _materialIndexPromise = null;
  function _materialIndexUrl() {
    const script = document.querySelector('script[src*="gb-icon-assets.js"]');
    const base = script ? script.src.replace(/gb-icon-assets\.js(?:\?.*)?$/, '') : '';
    return base + 'vendor/material-symbols-index.js';
  }
  function loadMaterialIndex() {
    if (global.MATERIAL_SYMBOLS_INDEX) return Promise.resolve(global.MATERIAL_SYMBOLS_INDEX);
    if (_materialIndexPromise) return _materialIndexPromise;
    _materialIndexPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = _materialIndexUrl();
      el.async = true;
      el.dataset.meldexAsset = 'material-symbols-index';
      el.onload = () => global.MATERIAL_SYMBOLS_INDEX ? resolve(global.MATERIAL_SYMBOLS_INDEX)
        : reject(new Error('Material Symbols の一覧を読み込めませんでした'));
      el.onerror = () => { el.remove(); reject(new Error('Material Symbols の一覧を読み込めませんでした')); };
      document.head.appendChild(el);
    }).catch((error) => { _materialIndexPromise = null; throw error; });
    return _materialIndexPromise;
  }

  let _materialItems = null;
  let _materialItemsSource = null;
  function listMaterialSymbols() {
    const index = global.MATERIAL_SYMBOLS_INDEX;
    if (!index || !Array.isArray(index.icons)) return [];
    if (_materialItems && _materialItemsSource === index) return _materialItems;
    const categories = Array.isArray(index.categories) ? index.categories : [];
    _materialItemsSource = index;
    _materialItems = index.icons.map(([name, cats, tags]) => {
      const catLabels = (cats || []).map(i => categories[i]).filter(Boolean);
      const spaced = String(name).replace(/_/g, ' ');
      return {
        type: 'material',
        spec: 'material:' + name,
        name,
        label: spaced,
        categories: catLabels.map(([key]) => key),
        search: [name, spaced, tags || '', catLabels.map(([key, ja]) => key + ' ' + ja).join(' '),
          _japaneseKeywords(String(name).replace(/_/g, '-'), tags || '')].filter(Boolean).join(' '),
      };
    });
    return _materialItems;
  }

  function listNotoEmoji() {
    return _notoEntries();
  }

  function _makePresetItems(presets) {
    return (presets || []).map((preset) => {
      const spec = normalizeSpec(preset.spec || preset.icon || preset.code);
      return {
        ...preset,
        type: parseSpec(spec).type,
        spec,
        label: preset.label || parseSpec(spec).label || spec,
        search: [preset.label || '', preset.keywords || '', parseSpec(spec).search || '', spec].join(' '),
        preset: true,
      };
    }).filter((item) => item.spec);
  }

  function _makeAllItems(options) {
    const includeLucide = options.includeLucide !== false;
    const includeNoto = options.includeNoto !== false;
    const items = [];
    if (includeLucide) items.push(...listLucideIcons());
    if (options.includeMaterial) items.push(...listMaterialSymbols());
    if (options.includePacks) items.push(...(global.MeldexIconPacks?.pickerItems?.() || []));
    if (includeNoto) items.push(...listNotoEmoji());
    const seen = new Set();
    for (const item of options.imageItems || []) {
      const spec = normalizeSpec(item.spec);
      if (!spec.startsWith('image:') || seen.has(spec)) continue;
      seen.add(spec);
      const filename = parseSpec(spec).path.replace(/\\/g, '/').split('/').pop();
      items.push({ ...item, type: 'image', spec, label: item.label || filename || '画像',
        search: [item.label, filename, item.keywords, '画像 写真 カスタム'].filter(Boolean).join(' ') });
    }
    return items;
  }

  function _normalizeSourceDefs(options, includeLucide, includeNoto, includeMaterial, includePacks) {
    const custom = Array.isArray(options.sources) ? options.sources : [];
    if (custom.length) {
      return custom.map((source) => {
        const id = String(source.id || source.source || source.type || '').trim();
        if (!id) return null;
        return {
          ...source,
          id,
          label: String(source.label || source.title || id).trim(),
          type: source.type || '',
          filter: typeof source.filter === 'function'
            ? source.filter
            : (typeof source.match === 'function' ? source.match : null),
        };
      }).filter(Boolean);
    }

    const defs = [];
    if (includeLucide && includeNoto && options.hideAllTab !== true && options.showAllTab !== false) {
      defs.push({ id: 'all', label: 'すべて' });
    }
    if (includeLucide) defs.push({ id: 'lucide', label: 'Lucide', type: 'lucide' });
    if (includeMaterial) defs.push({ id: 'material', label: 'Material', type: 'material', description: 'Google Material Symbols（丸型・塗りつぶし）' });
    if (includeNoto) defs.push({ id: 'noto', label: 'Noto Emoji', type: 'noto' });
    if (includePacks) defs.push({ id: 'packs', label: '素材集', type: 'pack', description: '設定の「アイコン素材集」で登録したアイコン' });
    if (options.onUploadImage) defs.push({ id: 'image', label: '登録画像', type: 'image' });
    return defs;
  }

  function _sourceDefMatches(def, item) {
    if (!def || def.id === 'all') return true;
    if (def.filter) {
      try { return !!def.filter(item); } catch { return false; }
    }
    if (def.type) return item.type === def.type;
    return item.type === def.id;
  }

  function openPicker(options = {}) {
    if (global.MeldexStandaloneNative && !global.NOTO_EMOJI && !options.nativeIconsReady) {
      global.MeldexStandaloneNative.loadFeature('icons')
        .then(() => openPicker({ ...options, nativeIconsReady: true }))
        .catch(error => global.showStatus?.(error.message, true));
      return null;
    }
    const includeLucide = options.includeLucide !== false;
    const includeNoto = options.includeNoto !== false;
    // Material Symbols は線画アイコンの仲間なので、Lucide を出す選択画面に既定で並べる。
    const includeMaterial = options.includeMaterial ?? includeLucide;
    // 利用者の素材集も同じ所に並べる（使う設定の素材集が1つも無ければタブを出さない）。
    const includePacks = (options.includePacks ?? includeLucide)
      && (global.MeldexIconPacks?.pickerItems?.() || []).length > 0;
    options = { ...options, includeMaterial, includePacks };
    // 絵文字の種類を押してから大きなフォントを初めて解決しないよう、選択画面を開いた時に準備する。
    if (includeNoto) {
      try { document.fonts?.load?.('22px "Meldex Noto Emoji"', '😀')?.catch?.(() => {}); } catch (_) {}
    }
    let allItems = null;
    const cellNodes = new WeakMap();
    const presets = _makePresetItems(options.presets);
    const current = normalizeSpec(options.current || '');
    const sourceDefs = _normalizeSourceDefs(options, includeLucide, includeNoto, includeMaterial, includePacks);
    const defaultSource = includeLucide && includeNoto ? 'all' : includeNoto ? 'noto' : 'lucide';
    let activeSource = options.defaultSource || defaultSource;
    if (!sourceDefs.some((source) => source.id === activeSource)) {
      activeSource = sourceDefs[0]?.id || defaultSource;
    }
    const pageSize = Math.max(24, Math.min(1000, Number(options.pageSize || options.initialPageSize) || 240));
    // 初回は画面外の候補を作り過ぎず、追加表示は従来の件数を保つ。呼出元の明示指定は変えない。
    const initialLimit = options.pageSize || options.initialPageSize ? pageSize : Math.min(pageSize, 64);
    let visibleLimit = initialLimit;
    let renderToken = 0;
    document.querySelectorAll('.gb-icon-picker').forEach((picker) => {
      if (typeof picker._requestClose === 'function') picker._requestClose();
      else picker.remove();
    });
    const restoreTarget = options.restoreFocusEl || options.anchorEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const restoreFocus = () => {
      if (!restoreTarget || typeof restoreTarget.focus !== 'function' || !restoreTarget.isConnected) return;
      try { restoreTarget.focus({ preventScroll: true }); } catch { restoreTarget.focus(); }
    };

    const picker = document.createElement('div');
    const pickerId = 'gb-icon-picker-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    const childPopups = new Map();
    picker._registerChildPopup = (popup, close, relatedSelector = '') => {
      if (!popup) return;
      for (const child of childPopups.keys()) if (!child.isConnected) childPopups.delete(child);
      childPopups.set(popup, { close, relatedSelector });
    };
    // 本体の共通dismissも、body直下に開く子ポップアップを内側として扱う。
    picker._isPopupChildTarget = (target) => [...childPopups].some(([popup, child]) =>
      popup.isConnected && (popup.contains(target) || (child.relatedSelector && target?.closest?.(child.relatedSelector))));
    picker.className = 'gb-icon-picker gb-context-menu' + (options.className ? ' ' + options.className : '');
    picker.dataset.e2eId = 'icon-picker-popup';
    picker.setAttribute('role', 'dialog');
    picker.setAttribute('aria-modal', 'false');
    picker.style.position = 'fixed';
    picker.style.zIndex = String(options.zIndex || 10004);
    // タブや「さらに表示」はクリック中に自身を再描画する。切断された
    // event.targetを共通dismissが外側クリックと判定しないよう境界で止める。
    picker.addEventListener('click', (event) => event.stopPropagation());
    let closeHandler = null;
    let keydownHandler = null;
    const removePicker = () => {
      renderToken++;
      for (const [popup, child] of childPopups) if (popup.isConnected) child.close?.();
      childPopups.clear();
      picker.remove();
      if (closeHandler) document.removeEventListener('pointerdown', closeHandler, true);
      if (keydownHandler) document.removeEventListener('keydown', keydownHandler, true);
      closeHandler = null;
      keydownHandler = null;
      setTimeout(restoreFocus, 0);
    };
    picker._requestClose = removePicker;

    const header = document.createElement('div');
    header.className = 'gb-icon-picker-header';
    const title = document.createElement('div');
    title.id = pickerId + '-title';
    title.className = 'gb-icon-picker-title';
    title.textContent = options.title || 'アイコン';
    picker.setAttribute('aria-labelledby', title.id);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'gb-icon-picker-close';
    closeBtn.dataset.e2eId = 'icon-picker-close';
    closeBtn.title = '閉じる';
    closeBtn.setAttribute('aria-label', 'アイコンピッカーを閉じる');
    closeBtn.innerHTML = typeof global.lucide === 'function' ? global.lucide('x', 14) : 'x';
    closeBtn.addEventListener('click', removePicker);
    header.append(title, closeBtn);
    picker.appendChild(header);

    const selectItem = (item) => {
      if (!item || !item.spec) return;
      if (typeof options.onSelect === 'function') options.onSelect(item.spec, item);
      removePicker();
    };

    if (presets.length) {
      const presetWrap = document.createElement('div');
      presetWrap.className = 'gb-icon-picker-presets';
      if (options.presetsIconOnly) presetWrap.classList.add('gb-icon-picker-presets-icons');
      presets.forEach((item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gb-icon-picker-preset';
        btn.dataset.e2eId = 'icon-picker-preset';
        btn.title = _itemTooltip(item);
        btn.setAttribute('aria-label', item.label + 'を選択');
        btn.setAttribute('aria-pressed', sameSpec(item.spec, current) ? 'true' : 'false');
        if (sameSpec(item.spec, current)) btn.classList.add('is-selected');
        const previewColor = item.color ? ` style="color:${_escAttr(item.color)};"` : '';
        btn.innerHTML = `<span class="gb-icon-picker-preset-icon"${previewColor}>${render(item.spec, 18)}</span>`
          + (options.presetsIconOnly ? '' : `<span>${_esc(item.label)}</span>`);
        btn.querySelectorAll('[aria-label]').forEach(icon => { icon.removeAttribute('aria-label'); icon.setAttribute('aria-hidden', 'true'); });
        btn.addEventListener('click', () => selectItem(item));
        presetWrap.appendChild(btn);
      });
      picker.appendChild(presetWrap);
    }

    if (sourceDefs.length > 1) {
      const tabs = document.createElement('div');
      tabs.className = 'gb-icon-picker-tabs';
      tabs.setAttribute('role', 'tablist');
      tabs.setAttribute('aria-label', 'アイコンの種類');
      sourceDefs.forEach((sourceDef) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'gb-icon-picker-tab';
        tab.textContent = sourceDef.label;
        tab.dataset.source = sourceDef.id;
        tab.dataset.e2eId = 'icon-picker-tab-' + sourceDef.id;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', sourceDef.id === activeSource ? 'true' : 'false');
        if (sourceDef.description) tab.title = sourceDef.description;
        if (sourceDef.id === activeSource) tab.classList.add('active');
        tab.addEventListener('click', () => {
          activeSource = sourceDef.id;
          visibleLimit = initialLimit;
          tabs.querySelectorAll('.gb-icon-picker-tab').forEach((el) => el.classList.toggle('active', el === tab));
          tabs.querySelectorAll('.gb-icon-picker-tab').forEach((el) => el.setAttribute('aria-selected', el === tab ? 'true' : 'false'));
          renderGrid();
        });
        tabs.appendChild(tab);
      });
      picker.appendChild(tabs);
    }

    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'gb-input gb-icon-picker-search';
    search.dataset.e2eId = 'icon-picker-search';
    search.placeholder = options.placeholder || '検索';
    search.setAttribute('aria-label', options.searchLabel || 'アイコンを検索');
    picker.appendChild(search);

    let materialCategory = '';
    let materialCategorySelect = null;
    if (sourceDefs.some(def => def.id === 'material')) {
      materialCategorySelect = document.createElement('select');
      materialCategorySelect.className = 'gb-input gb-icon-picker-category';
      materialCategorySelect.dataset.e2eId = 'icon-picker-material-category';
      materialCategorySelect.setAttribute('aria-label', 'Material Symbols の分類');
      materialCategorySelect.hidden = activeSource !== 'material';
      const allOption = document.createElement('option');
      allOption.value = '';
      allOption.textContent = 'すべての分類';
      materialCategorySelect.appendChild(allOption);
      materialCategorySelect.addEventListener('change', () => {
        materialCategory = materialCategorySelect.value;
        resetAndRenderGrid();
      });
      picker.appendChild(materialCategorySelect);
    }
    let packFilter = '';
    let packSelect = null;
    if (sourceDefs.some(def => def.id === 'packs')) {
      packSelect = document.createElement('select');
      packSelect.className = 'gb-input gb-icon-picker-category';
      packSelect.dataset.e2eId = 'icon-picker-pack-filter';
      packSelect.setAttribute('aria-label', '素材集');
      packSelect.hidden = activeSource !== 'packs';
      const allPacks = document.createElement('option');
      allPacks.value = '';
      allPacks.textContent = 'すべての素材集';
      packSelect.appendChild(allPacks);
      for (const pack of global.MeldexIconPacks.list().filter(p => p.enabled)) {
        const option = document.createElement('option');
        option.value = pack.id;
        option.textContent = pack.name;
        packSelect.appendChild(option);
      }
      packSelect.addEventListener('change', () => { packFilter = packSelect.value; resetAndRenderGrid(); });
      picker.appendChild(packSelect);
    }
    function fillMaterialCategories() {
      const cats = global.MATERIAL_SYMBOLS_INDEX?.categories;
      if (!materialCategorySelect || !Array.isArray(cats) || materialCategorySelect.options.length > 1) return;
      for (const [key, label] of cats) {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = label;
        materialCategorySelect.appendChild(option);
      }
    }

    let imageRegistration = null;
    if (typeof options.onUploadImage === 'function') {
      const form = document.createElement('div'); form.className = 'gb-icon-image-register';
      imageRegistration = form;
      form.hidden = activeSource !== 'image';
      const upload = document.createElement('button'); upload.type = 'button'; upload.className = 'gb-btn gb-btn-xs';
      upload.textContent = '画像を登録'; upload.dataset.e2eId = 'icon-picker-image-upload';
      const fileInput = document.createElement('input'); fileInput.type = 'file'; fileInput.hidden = true;
      fileInput.accept = 'image/png,image/jpeg,image/gif,image/webp';
      const status = document.createElement('div'); status.setAttribute('role', 'status');
      upload.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0]; if (!file) return;
        upload.disabled = true; status.textContent = '登録中…';
        try {
          const item = await options.onUploadImage(file, { label: file.name, keywords: '画像 写真 カスタム' });
          if (picker.isConnected) selectItem(item);
        } catch (error) { if (picker.isConnected) status.textContent = error.message || '画像の登録に失敗しました'; }
        finally { upload.disabled = false; fileInput.value = ''; }
      });
      form.append(upload, fileInput, status); picker.appendChild(form);
    }

    const grid = document.createElement('div');
    grid.className = 'gb-icon-picker-grid';
    grid.dataset.e2eId = 'icon-picker-grid';
    grid.setAttribute('role', 'list');
    grid.setAttribute('aria-label', 'アイコン一覧');
    const loading = document.createElement('div');
    loading.className = 'gb-icon-picker-empty';
    loading.textContent = options.loadingLabel || '読み込み中';
    grid.appendChild(loading);
    picker.appendChild(grid);

    if (typeof options.extraFooter === 'function') {
      const extra = options.extraFooter(picker);
      if (extra) picker.appendChild(extra);
    }

    const footer = document.createElement('div');
    footer.className = 'gb-icon-picker-footer';
    const credit = document.createElement('div');
    credit.className = 'gb-icon-picker-credit';
    credit.textContent = [includeLucide ? 'Lucide (ISC)' : '', includeMaterial ? 'Material Symbols (Apache-2.0)' : '',
      includeNoto ? 'Noto Emoji (OFL 1.1)' : ''].filter(Boolean).join(' / ');
    const actions = document.createElement('div');
    actions.className = 'gb-icon-picker-actions';
    if (options.allowReset) {
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'gb-btn gb-btn-xs gb-btn-quiet';
      reset.dataset.e2eId = 'icon-picker-reset';
      reset.textContent = options.resetLabel || 'リセット';
      reset.setAttribute('aria-label', reset.textContent);
      reset.addEventListener('click', () => {
        if (typeof options.onReset === 'function') options.onReset();
        removePicker();
      });
      actions.appendChild(reset);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'gb-btn gb-btn-xs gb-btn-quiet';
    cancel.dataset.e2eId = 'icon-picker-cancel';
    cancel.textContent = 'キャンセル';
    cancel.setAttribute('aria-label', 'アイコン選択をキャンセル');
    cancel.addEventListener('click', removePicker);
    actions.appendChild(cancel);
    footer.append(credit, actions);
    picker.appendChild(footer);

    function getAllItems() {
      if (!allItems) allItems = _makeAllItems(options);
      return allItems;
    }

    function sourceMatches(item) {
      const sourceDef = sourceDefs.find((source) => source.id === activeSource);
      return _sourceDefMatches(sourceDef, item);
    }

    function renderGrid(appendPage = false) {
      if (!picker.isConnected) return;
      if (imageRegistration) imageRegistration.hidden = activeSource !== 'image';
      if (materialCategorySelect) materialCategorySelect.hidden = activeSource !== 'material';
      if (packSelect) packSelect.hidden = activeSource !== 'packs';
      const qRaw = search.value.trim();
      const q = _normalizeSearch(qRaw);
      const exactEmoji = qRaw && qRaw.length <= 8 ? qRaw : '';
      const filtered = getAllItems().filter((item) => {
        if (!sourceMatches(item)) return false;
        if (materialCategory && activeSource === 'material' && !(item.categories || []).includes(materialCategory)) return false;
        if (packFilter && activeSource === 'packs' && item.packId !== packFilter) return false;
        if (!q) return true;
        if (exactEmoji && item.emoji === exactEmoji) return true;
        return _normalizeSearch(item.search || item.label || item.spec).includes(q);
      });
      const previousMore = appendPage === true ? grid.querySelector('.gb-icon-picker-more') : null;
      const keepFocus = previousMore && document.activeElement === previousMore;
      const start = previousMore ? grid.querySelectorAll('.gb-icon-picker-cell').length : 0;
      if (!previousMore) grid.textContent = '';
      const fragment = document.createDocumentFragment();
      let firstAdded = null;
      filtered.slice(start, visibleLimit).forEach((item) => {
        let btn = cellNodes.get(item);
        if (!btn) {
          btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'gb-icon-picker-cell';
          // 安定ID: アイコンごとに別の値（同じ画面に同じIDの部品が並ばないように）。
          btn.dataset.e2eId = 'icon-picker-cell:' + item.spec;
          btn.title = _itemTooltip(item);
          btn.setAttribute('aria-label', (item.label || item.spec) + 'を選択');
          btn.setAttribute('aria-pressed', sameSpec(item.spec, current) ? 'true' : 'false');
          if (sameSpec(item.spec, current)) btn.classList.add('is-selected');
          btn.innerHTML = render(item.spec, options.itemSize || 22, { contextPath: options.imageContextPath });
          btn.querySelectorAll('[aria-label]').forEach(icon => { icon.removeAttribute('aria-label'); icon.setAttribute('aria-hidden', 'true'); });
          btn.addEventListener('click', () => selectItem(item));
          cellNodes.set(item, btn);
        }
        if (!firstAdded) firstAdded = btn;
        fragment.appendChild(btn);
      });
      if (!filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'gb-icon-picker-empty';
        empty.textContent = '該当するアイコンがありません';
        fragment.appendChild(empty);
      }
      if (filtered.length > visibleLimit) {
        const more = previousMore || document.createElement('button');
        more.type = 'button';
        more.className = 'gb-icon-picker-more';
        more.dataset.e2eId = 'icon-picker-more';
        more.textContent = 'さらに表示（残り' + (filtered.length - visibleLimit) + '件）';
        more.setAttribute('aria-label', more.textContent);
        if (!previousMore) {
          more.addEventListener('click', () => {
            visibleLimit += pageSize;
            renderGrid(true);
          });
          fragment.appendChild(more);
        }
      } else if (previousMore) {
        previousMore.remove();
      }
      if (previousMore?.isConnected) grid.insertBefore(fragment, previousMore);
      else grid.appendChild(fragment);
      // 最後のページで「さらに表示」が消えても、キーボードの行き先を失わない。
      if (keepFocus && !previousMore.isConnected) firstAdded?.focus();
    }

    function resetAndRenderGrid() {
      visibleLimit = initialLimit;
      renderGrid();
    }

    function scheduleInitialRender() {
      const token = ++renderToken;
      const run = () => {
        if (token !== renderToken || !picker.isConnected) return;
        renderGrid();
      };
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
      else window.setTimeout(run, 0);
    }

    search.addEventListener('input', resetAndRenderGrid);
    const anchorRect = options.anchorEl?.getBoundingClientRect?.() || {
      left: window.innerWidth / 2 - 180,
      right: window.innerWidth / 2 + 180,
      top: 80,
      bottom: 80,
    };
    // positionPopup は viewport を読んだ後に追加する。先に追加すると寸法読取で
    // 新規画面のレイアウトを一度余計に確定してしまう。
    if (typeof global.positionPopup === 'function') global.positionPopup(picker, anchorRect, { prefer: options.prefer || 'below' });
    else {
      document.body.appendChild(picker);
      if (typeof global.clampPopupToViewport === 'function') global.clampPopupToViewport(picker);
    }
    search.focus();
    scheduleInitialRender();
    if (includeMaterial) {
      loadMaterialIndex().then(() => {
        if (!picker.isConnected) return;
        fillMaterialCategories();
        allItems = null;
        renderGrid();
      }).catch((error) => {
        if (picker.isConnected && activeSource === 'material') grid.textContent = error.message;
      });
    }
    if (global.MeldexCloudAssets) {
      global.MeldexCloudAssets.load('icons').then(() => {
        allItems = null;
        renderGrid();
      }).catch(error => {
        if (picker.isConnected) {
          // 一覧（grid）は直後の描画・検索・種類の切替で作り直されるため、失敗の案内は一覧の外の
          // 共通の領域内エラーへ出す（一覧の中に置くと、直後の描画で消えて再試行できなかった）。
          picker.querySelector('.gb-icon-picker-load-error')?.remove();
          const failure = document.createElement('div');
          failure.className = 'gb-inline-error gb-icon-picker-load-error';
          failure.setAttribute('role', 'alert');
          const message = document.createElement('span');
          message.textContent = error?.message || 'アイコン素材を読み込めませんでした';
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'gb-btn';
          retry.textContent = '再試行';
          retry.onclick = () => { removePicker(); openPicker(options); };
          failure.append(message, retry);
          grid.parentNode?.insertBefore(failure, grid);
        }
      });
    }

    closeHandler = (ev) => {
      if (picker._isPopupChildTarget(ev.target)) return;
      if (!picker.contains(ev.target) && ev.target !== options.anchorEl) {
        removePicker();
      }
    };
    keydownHandler = (ev) => {
      if (ev.key === 'Escape') {
        // 子パレットが先にEscapeを処理する。次のEscapeで親を閉じる。
        if ([...childPopups.keys()].some(popup => popup.isConnected)) {
          // 子が処理した同じEscapeを本体の共通dismissへ渡さない。
          ev.stopPropagation();
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        removePicker();
      }
    };
    if (picker.isConnected && closeHandler && keydownHandler) {
      document.addEventListener('pointerdown', closeHandler, true);
      document.addEventListener('keydown', keydownHandler, true);
    }
    return picker;
  }

  function _avatarColor(value, fallback) {
    const raw = String(value || '').trim();
    if (/^#[0-9a-f]{3,8}$/i.test(raw) || /^rgba?\(/i.test(raw) || /^hsla?\(/i.test(raw)) return raw;
    return fallback;
  }

  function toAvatarDataUrl(spec, options = {}) {
    const parsed = parseSpec(spec);
    const bg = _avatarColor(options.bg, '#000000');
    const fg = _avatarColor(options.fg || options.color, '#d4d4d4');
    let content = '';
    if (parsed.type === 'lucide') {
      const paths = _lucidePaths(parsed.name);
      content = `<svg x="34" y="34" width="60" height="60" viewBox="0 0 24 24" fill="none" stroke="${_escAttr(fg)}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    } else if (parsed.type === 'noto') {
      const emoji = parsed.emoji || codeToEmoji(parsed.code) || '?';
      content = `<text x="64" y="73" text-anchor="middle" dominant-baseline="middle" font-family="Meldex Noto Emoji, Noto Color Emoji, Segoe UI Emoji, Apple Color Emoji, sans-serif" font-size="66">${_esc(emoji)}</text>`;
    } else {
      content = `<text x="64" y="72" text-anchor="middle" dominant-baseline="middle" fill="${_escAttr(fg)}" font-family="Noto Sans JP, sans-serif" font-size="48" font-weight="700">${_esc((parsed.label || '?').slice(0, 2))}</text>`;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="64" fill="${_escAttr(bg)}"/>${content}</svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  // Material Symbols は合字フォントなので、<img> 用の画像が要る所（画像セル・ユーザーアイコン）では
  // 読み込み済みのフォントをキャンバスへ描いて PNG にする。
  const MATERIAL_FONT = '"Meldex Material Symbols Rounded"';
  function _materialFontReady(name, px) {
    try { return !!document.fonts?.check?.(`${px}px ${MATERIAL_FONT}`, name); } catch { return false; }
  }
  function _drawMaterialPng(name, options) {
    const size = Math.max(16, Math.min(512, Number(options.size) || 128));
    const glyph = Math.round(size * (options.scale || 1));
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    if (options.bg) {
      ctx.fillStyle = options.bg;
      ctx.beginPath(); ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = options.color || '#9aa0a6';
    ctx.font = `${glyph}px ${MATERIAL_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const metrics = ctx.measureText(name);
    const asc = metrics.actualBoundingBoxAscent || glyph * 0.9;
    const desc = metrics.actualBoundingBoxDescent || 0;
    ctx.fillText(name, size / 2, (size + asc - desc) / 2);
    return canvas.toDataURL('image/png');
  }
  // フォントが読み込み済みなら即座に返す。未読込なら '' を返す（非同期版を使う）。
  function materialImageDataUrlSync(spec, options = {}) {
    const parsed = parseSpec(spec);
    if (parsed.type === 'pack') {
      // 塗らない素材（色付きのSVG・PNG）はそのまま使える。塗る素材は非同期版で色を付ける。
      const info = global.MeldexIconPacks?.describe?.(spec);
      return info?.state === 'ready' && !info.icon.tint ? global.MeldexIconPacks.iconDataUrl(info.icon) : '';
    }
    if (parsed.type !== 'material') return '';
    return _materialFontReady(parsed.name, 24) ? _drawMaterialPng(parsed.name, options) : '';
  }
  async function materialImageDataUrl(spec, options = {}) {
    const parsed = parseSpec(spec);
    if (parsed.type === 'pack') return (await global.MeldexIconPacks?.imageDataUrl?.(spec, options)) || '';
    if (parsed.type !== 'material') return '';
    try { await document.fonts?.load?.(`24px ${MATERIAL_FONT}`, parsed.name); } catch (_) {}
    return _drawMaterialPng(parsed.name, options);
  }
  async function toAvatarDataUrlAsync(spec, options = {}) {
    const parsed = parseSpec(spec);
    if (parsed.type === 'pack') {
      return (await global.MeldexIconPacks?.imageDataUrl?.(spec, { size: 128, scale: 0.55, bg: _avatarColor(options.bg, '#000000'),
        color: _avatarColor(options.fg || options.color, '#d4d4d4') })) || toAvatarDataUrl(spec, options);
    }
    if (parsed.type !== 'material') return toAvatarDataUrl(spec, options);
    return materialImageDataUrl(spec, { size: 128, scale: 0.5, bg: _avatarColor(options.bg, '#000000'),
      color: _avatarColor(options.fg || options.color, '#d4d4d4') });
  }

  global.GBIconAssets = {
    materialImageDataUrl,
    materialImageDataUrlSync,
    toAvatarDataUrlAsync,
    normalizeSpec,
    parseSpec,
    sameSpec,
    render,
    renderInto,
    listLucideIcons,
    listNotoEmoji,
    listMaterialSymbols,
    loadMaterialIndex,
    codeToEmoji,
    hasLucideName,
    openPicker,
    toAvatarDataUrl,
  };
})(window);
