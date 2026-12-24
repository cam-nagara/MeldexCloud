/* gb-reference-codecs.js
 *
 * ファイル参照整合性・削除警告・全ファイルバックリンク実装計画 Phase 3。
 * 計画書: app/docs/file-reference-integrity-and-backlinks-plan-2026-07-31.md
 *         §6.5(共通コーデック)
 * Phase0監査: app/docs/file-reference-integrity-phase0-2026-08-01/notes.md
 *
 * Python側の正本 `meldex_reference_codecs.py`（JSON_REFERENCE_PATH_KEYS /
 * is_json_reference_path_key / is_external_reference）を、Cloud/Dropbox環境
 * (gb-data-access.part01.js の `_relocateReferences` 等）が使う判定として
 * JSへ移植する。キー台帳・判定アルゴリズムはPython側と1対1で対応させ、
 * `app/tests/test_meldex_reference_codec_parity.py` が両者の一致を機械的に
 * 固定する（どちらかを変更したら必ずもう片方も直すこと。ズレを検知する
 * テストが存在する）。
 *
 * 「動作を変えずに一元化」ではなく「意図的な拡大」であることに注意:
 * `gb-data-access.part01.js` の `_relocateReferences` は、移植前は固定19
 * キーのみを認識する独立実装だった（例: `imageSourcePath` のような
 * camelCase合成キーを認識できなかった）。本モジュールへの置き換えにより、
 * Python側と同じ「末尾一致・snake_case正規化」を含む判定へ広がる
 * （superset。認識するキーが増える方向にのみ変わる）。
 */
(function () {
  'use strict';

  // 旧 meldex_backlinks_service._BACKLINKS_JSON_PATH_KEYS のスナップショット
  // (camelCase中心・21キー)。
  var LEGACY_BACKLINKS_JSON_PATH_KEYS = [
    'path', 'filePath', 'targetPath', 'sourcePath', 'linkPath', 'notePath',
    'entryPath', 'dbPath', 'folderPath', 'boardPath', 'calendarPath',
    'scriptnotePath', 'imagePath', 'mediaPath', 'audioPath', 'videoPath',
    'attachmentPath', 'attachment', 'href', 'src', 'url',
  ];

  // 旧 meldex_path_relocator_service._JSON_PATH_KEYS のスナップショット
  // (snake_case中心)。
  var LEGACY_RELOCATOR_JSON_PATH_KEYS = [
    'path', 'file_path', 'filepath', 'target_path', 'source_path', 'link', 'links',
    'url', 'href', 'src', 'source', 'target', 'image', 'images', 'thumbnail', 'thumb',
    'background', 'bg', 'cover', 'icon', 'avatar', 'attachment', 'attachments', 'file',
    'files', 'audio', 'video', 'media', 'pdf', 'embed', 'resource',
  ];

  // 統合後の正本キー集合(和集合)。Python側 JSON_REFERENCE_PATH_KEYS と
  // 同一の47件になる（test_meldex_reference_codec_parity.pyが件数・集合の
  // 一致を確認する）。
  var JSON_REFERENCE_PATH_KEYS = Array.from(new Set(
    LEGACY_BACKLINKS_JSON_PATH_KEYS.concat(LEGACY_RELOCATOR_JSON_PATH_KEYS),
  )).sort();
  var JSON_REFERENCE_PATH_KEYS_SET = new Set(JSON_REFERENCE_PATH_KEYS);

  /**
   * camelCase・PascalCase・snake_case・混在ケースを lower_snake_case へ
   * 正規化する。Python側 `_to_snake_case` と同一のアルゴリズム。
   */
  function toSnakeCase(key) {
    var text = String(key == null ? '' : key);
    var parts = [];
    var prevIsLowerOrDigit = false;
    for (var i = 0; i < text.length; i += 1) {
      var ch = text[i];
      var isUpper = ch !== ch.toLowerCase() && ch === ch.toUpperCase();
      if (isUpper && prevIsLowerOrDigit) parts.push('_');
      parts.push(ch.toLowerCase());
      var lower = ch.toLowerCase();
      prevIsLowerOrDigit = (lower === ch && /[a-z0-9]/.test(ch));
    }
    var normalized = parts.join('').replace(/[^a-z0-9]+/g, '_');
    return normalized.replace(/^_+|_+$/g, '');
  }

  var JSON_REFERENCE_PATH_KEYS_SNAKE = new Set(
    JSON_REFERENCE_PATH_KEYS.map(function (key) { return toSnakeCase(key); }),
  );

  /**
   * JSONのキー名がパス的参照を持ちうるキーかどうかを判定する
   * （Python側 `is_json_reference_path_key` と同一のアルゴリズム）。
   *
   * - 生の文字列、または先頭1文字だけ小文字化した文字列が正本集合に含まれる
   * - 完全小文字化した文字列が(区切り文字の有無を問わず)'path' で終わる
   * - snake_case正規化した文字列が正本集合のsnake_case版に含まれる、または
   *   '_path'/'_url' で終わる
   */
  function isJsonReferencePathKey(key) {
    if (!key) return false;
    var raw = String(key);
    var loweredFirst = raw.length ? raw[0].toLowerCase() + raw.slice(1) : raw;
    if (JSON_REFERENCE_PATH_KEYS_SET.has(raw) || JSON_REFERENCE_PATH_KEYS_SET.has(loweredFirst)) {
      return true;
    }
    if (raw.toLowerCase().endsWith('path')) return true;
    var normalized = toSnakeCase(raw);
    if (JSON_REFERENCE_PATH_KEYS_SNAKE.has(normalized)) return true;
    return normalized.endsWith('_path') || normalized.endsWith('_url');
  }

  var EXTERNAL_REFERENCE_PREFIXES = [
    'http://', 'https://', 'mailto:', 'ftp://',
    'javascript:', 'data:', '#', 'tel:',
  ];

  /**
   * URL/mailto等の外部参照、または非パス文字列かどうかを判定する
   * （Python側 `is_external_reference` と同一のロジック）。
   */
  function isExternalReference(value) {
    if (!value) return false;
    var lowered = String(value).trim().toLowerCase();
    return EXTERNAL_REFERENCE_PREFIXES.some(function (prefix) {
      return lowered.indexOf(prefix) === 0;
    });
  }

  function rewriteScenarioManualLinks(text, rewritePath) {
    return String(text || '').replace(/(\[(?:\\.|[^\]])+\]\(ml:)([^)]+)(\))/g,
      (match, prefix, encoded, suffix) => {
        let path;
        try { path = decodeURIComponent(encoded); } catch { return match; }
        const rewritten = rewritePath(path);
        if (rewritten === path) return match;
        return prefix + encodeURIComponent(rewritten).replace(/[()]/g,
          ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase()) + suffix;
      });
  }

  function scenarioManualLinkTargets(text) {
    const targets = [];
    rewriteScenarioManualLinks(text, path => { targets.push(path); return path; });
    return targets;
  }

  // シートのリレーション列が参照するシートの場所（列設定の relationDb）。
  // Python側 SHEET_RELATION_TARGET_KEYS と同じ。JSONの参照キー台帳とは別に持ち、
  // 台帳の件数や他の形式の判定は変えない。
  var SHEET_RELATION_TARGET_KEYS = ['relationDb', 'relation_db'];

  function isSheetRelationTargetKey(key) {
    return SHEET_RELATION_TARGET_KEYS.indexOf(String(key == null ? '' : key)) >= 0;
  }

  // ------------------------------------------------------------------
  //  移動時のリンク先の付け替え（M-026 段階1）
  //
  //  rewritePath(path) は保存先の中の完全な場所を受け取り、移動先（または同じ値）を返す。
  //  ここでは書かれた形（相対・URLの path= ・パーセント符号化・見出し付き）を解いてから
  //  rewritePath に渡し、結果を元の形へ戻す。参照元の索引も同じ関数で場所を集める。
  // ------------------------------------------------------------------

  function _segments(path) {
    var out = [];
    var parts = String(path == null ? '' : path).replace(/\\/g, '/').split('/');
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!out.length) return null;
        out.pop();
        continue;
      }
      out.push(part);
    }
    return out;
  }

  function _dirSegments(path) {
    var segments = _segments(path) || [];
    segments.pop();
    return segments;
  }

  function _relativeFrom(dirSegments, targetSegments) {
    var common = 0;
    while (common < dirSegments.length && common < targetSegments.length
      && dirSegments[common] === targetSegments[common]) common += 1;
    var ups = dirSegments.length - common;
    var rest = targetSegments.slice(common).join('/');
    var head = ups ? new Array(ups + 1).join('../') : './';
    if (rest) return head + rest;
    return ups ? head.slice(0, -1) : '.';
  }

  function _decodePercent(text) {
    try { return decodeURIComponent(text); } catch (_) { return null; }
  }

  function _encodeLike(original, path) {
    var asciiOnly = /^[\x00-\x7f]*$/.test(original);
    var out = asciiOnly ? encodeURI(path) : String(path).replace(/%/g, '%25').replace(/ /g, '%20');
    return out.replace(/[()#?]/g, function (ch) { return '%' + ch.charCodeAt(0).toString(16).toUpperCase(); });
  }

  function _isSchemeLike(text) {
    return /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[a-z]:[\\/]/i.test(text);
  }

  function _relocatePlainTarget(path, context, options) {
    var rewrite = context.rewritePath;
    var slashed = String(path).replace(/\\/g, '/');
    var bare = !!(options && options.bareRelative) && slashed.indexOf('/') < 0;
    if (!/^\.\.?\//.test(slashed) && !bare) {
      var next = rewrite(path);
      return next === path ? null : next;
    }
    if (!context.sourcePath) return null;
    var currentDir = _dirSegments(context.sourcePath);
    var oldSource = context.sourceOldPath || context.sourcePath;
    var moved = null;
    if (context.sourceOldPath && typeof context.exists === 'function') {
      // 参照元自身が動いた: 今の場所で実在するリンクは付け直し済み（または移動で変わらない）。
      // 参照の更新のやり直しで二重に付け直さないよう、今の場所からの一番短い形に揃えるだけにする。
      var current = _segments(currentDir.concat([slashed]).join('/'));
      if (current && current.length && context.exists(current.join('/')) === true) moved = current.join('/');
    }
    if (moved == null) {
      var target = _segments(_dirSegments(oldSource).concat([slashed]).join('/'));
      if (!target || !target.length) return null;
      var absolute = target.join('/');
      if (typeof context.onRelative === 'function') context.onRelative(absolute);
      moved = rewrite(absolute);
      if (moved === absolute && oldSource === context.sourcePath) return null;
    }
    var movedSegments = _segments(moved);
    if (!movedSegments || !movedSegments.length) return null;
    // 埋め込み（![[ ]]）は同じフォルダの対象を名前だけで書ける。`./` で書かれていなければ名前だけに戻す。
    var sameFolderName = !!(options && options.bareRelative) && !/^\.\//.test(slashed)
      && movedSegments.slice(0, -1).join('/') === currentDir.join('/');
    var result = sameFolderName ? movedSegments[movedSegments.length - 1] : _relativeFrom(currentDir, movedSegments);
    return result === slashed ? null : result;
  }

  function _relocateTargetCore(core, context, options) {
    var direct = _relocatePlainTarget(core, context, options);
    if (direct != null) return direct;
    if (/%[0-9A-Fa-f]{2}/.test(core)) {
      var decoded = _decodePercent(core);
      if (decoded && decoded !== core) {
        var moved = _relocatePlainTarget(decoded, context, options);
        if (moved != null) return _encodeLike(core, moved);
      }
    }
    var hash = core.indexOf('#');
    if (hash > 0) {
      var base = _relocateTargetCore(core.slice(0, hash), context, options);
      if (base != null) return base + core.slice(hash);
    }
    return null;
  }

  /**
   * リンク先1件を移動先へ付け替える。書かれた形（前後の空白・相対・符号化）を保つ。
   * 変更が無ければ同じ文字列を返す。
   */
  function relocateLinkTarget(raw, context, options) {
    var text = String(raw == null ? '' : raw);
    var lead = text.match(/^\s*/)[0];
    var core = text.slice(lead.length).replace(/\s+$/, '');
    var trail = text.slice(lead.length + core.length);
    if (!core || isExternalReference(core) || _isSchemeLike(core)) return text;
    var next = _relocateTargetCore(core, context, options || {});
    return next == null || next === core ? text : lead + next + trail;
  }

  // /api/file-raw?path=… などの取得URL（Python側 _RE_FILE_RAW_URL と同じ種類）。
  var API_PATH_URL_RE = /(\/api\/(?:file-raw|external-reference\/raw|thumbnail|image-preview|thumb|file-meta|media\/file|file|value|check-type)\?path=)([^\s"'<>)&]+)/gi;
  var MARKDOWN_LINK_RE = /(!?)\[((?:\\.|[^\]\\\n])*)\]\(((?:\\.|[^)\\\n])+)\)/g;
  var HTML_PATH_ATTR_RE = /(\b(?:src|href|data-path)\s*=\s*)(["'])([^"'\n]*)\2/gi;
  var BOARD_IMAGE_LINE_RE = /^(#[ \t]+\[img\])(.+)$/gm;
  var WIKI_LINK_RE = /(!?)\[\[([^\[\]\n|#]+)((?:#[^\[\]\n|]*)?(?:\|[^\[\]\n]*)?)\]\]/g;
  var FRONTMATTER_RE = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/;

  function _rewriteApiPathUrls(text, context) {
    return text.replace(API_PATH_URL_RE, function (match, prefix, encoded) {
      var decoded = _decodePercent(encoded);
      if (decoded == null) return match;
      var next = context.rewritePath(decoded);
      if (next === decoded) return match;
      return prefix + encodeURIComponent(next).replace(/[()]/g, function (ch) {
        return '%' + ch.charCodeAt(0).toString(16).toUpperCase();
      });
    });
  }

  function _escapeMarkdown(text, pattern, context) {
    return context.json ? text : text.replace(pattern, '\\$&');
  }

  function _rewriteImageAltPath(label, context) {
    var parts = label.split('|');
    if (parts.length < 2) return label;
    var changed = false;
    for (var i = 1; i < parts.length; i += 1) {
      var match = parts[i].match(/^(\s*path=)([\s\S]*)$/);
      if (!match) continue;
      var value = match[2].replace(/\\([\[\]()])/g, '$1');
      var next = relocateLinkTarget(value, context);
      if (next === value) continue;
      parts[i] = match[1] + _escapeMarkdown(next, /\]/g, context);
      changed = true;
    }
    return changed ? parts.join('|') : label;
  }

  function _rewriteLinkInner(inner, context) {
    var angle = inner.match(/^(\s*<)([^<>\n]*)(>[\s\S]*)$/);
    if (angle) {
      var angled = relocateLinkTarget(angle[2], context);
      return angled === angle[2] ? inner : angle[1] + angled + angle[3];
    }
    var titled = inner.match(/^([\s\S]*?)(\s+"[^"]*"\s*)$/);
    var target = titled ? titled[1] : inner;
    var unescaped = target.replace(/\\([\[\]()])/g, '$1');
    var next = relocateLinkTarget(unescaped, context);
    if (next === unescaped) return inner;
    return _escapeMarkdown(next, /\)/g, context) + (titled ? titled[2] : '');
  }

  function _rewriteMarkdownLinks(text, context) {
    return text.replace(MARKDOWN_LINK_RE, function (match, bang, label, inner) {
      var nextLabel = bang ? _rewriteImageAltPath(label, context) : label;
      var nextInner = _rewriteLinkInner(inner, context);
      return nextLabel === label && nextInner === inner ? match : bang + '[' + nextLabel + '](' + nextInner + ')';
    });
  }

  function _rewriteHtmlPathAttributes(text, context) {
    return text.replace(HTML_PATH_ATTR_RE, function (match, prefix, quote, value) {
      var next = relocateLinkTarget(value, context);
      return next === value ? match : prefix + quote + next + quote;
    });
  }

  function _rewriteBoardImageLines(text, context) {
    return text.replace(BOARD_IMAGE_LINE_RE, function (match, prefix, value) {
      var next = relocateLinkTarget(value, context);
      return next === value ? match : prefix + next;
    });
  }

  function _keptBoardLineToken(index) {
    return '\u0000meldex-kept-board-image-' + index + '\u0000';
  }

  // M-026 段階5: 設定欄の imageIds（位置のキー → {id, path}）の番号が移動先を指す画像カードの行を、
  // 目印に置き換えて退避する（他の書き換えに触らせない）。戻すのは書き換えの最後。
  function _protectKeptBoardImages(text, context, kept) {
    var frontmatter = text.match(FRONTMATTER_RE);
    if (!frontmatter || !/^imageIds:\s*$/m.test(frontmatter[2])) return text;
    var imageIds = _yamlBlockMap(frontmatter[2], 'imageIds');
    var bodyStart = frontmatter[0].length;
    var headingStarts = [];
    var headingRe = /^#(?:[ \t]|$)/gm;
    var body = text.slice(bodyStart);
    var heading;
    while ((heading = headingRe.exec(body)) !== null) {
      headingStarts.push(bodyStart + heading.index);
      if (headingRe.lastIndex === heading.index) headingRe.lastIndex += 1;
    }
    return text.replace(BOARD_IMAGE_LINE_RE, function (match, prefix, value, offset) {
      var index = headingStarts.indexOf(offset);
      var written = index >= 0 ? _boardImagePath(value) : '';
      if (!written || typeof context.rewritePath !== 'function') return match;
      // /api/file-raw?path=… の形は取り出したパスを、裸のパスは相対リンクも含めて移動先へ写す。
      var moved = _boardNormalizePath(String(context.rewritePath(written) || ''));
      if (!moved || moved === written) {
        var relocated = relocateLinkTarget(value, context);
        moved = relocated !== value ? _boardImagePath(relocated) : '';
      }
      if (!moved || moved === written) return match;
      if (!_keepsById(context, _boardRecordId(imageIds['n' + index], written), moved, 'board-image')) return match;
      kept.push(match);
      return _keptBoardLineToken(kept.length - 1);
    });
  }

  function _rewriteWikiLinks(text, context) {
    return text.replace(WIKI_LINK_RE, function (match, bang, path, tail) {
      var next = relocateLinkTarget(path, context, { bareRelative: !!bang });
      return next === path ? match : bang + '[[' + next + tail + ']]';
    });
  }

  // ボードのリンクトピック（設定欄 links: の `  n0: パス`）。キー名は参照キーではないので、
  // ブロックで判定する（デスクトップ版 _rewrite_md_frontmatter と同じ）。
  function _rewriteFrontmatterLinks(text, context) {
    var frontmatter = text.match(FRONTMATTER_RE);
    if (!frontmatter) return text;
    var pieces = frontmatter[2].split(/(\r?\n)/);
    var linkIds = context.keepById && /^linkIds:\s*$/m.test(frontmatter[2]) ? _yamlBlockMap(frontmatter[2], 'linkIds') : null;
    var inLinks = false;
    var changed = false;
    for (var i = 0; i < pieces.length; i += 2) {
      var line = pieces[i];
      if (/^\S/.test(line)) {
        inLinks = /^links:\s*$/.test(line);
        continue;
      }
      if (!inLinks || !line.trim()) continue;
      var match = line.match(/^(\s+[^\s:#]+:[ \t]*)(.*?)([ \t]*)$/);
      if (!match || !match[2]) continue;
      var value = match[2];
      var quote = '';
      if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
        quote = value[0];
        value = value.slice(1, -1);
      }
      var next = relocateLinkTarget(value, context);
      if (next === value) continue;
      if (linkIds && _keepsById(context,
        _boardRecordId(linkIds[_unquoteScalar(match[1].replace(/:[ \t]*$/, '').trim())], value), next, 'board-link')) continue;
      pieces[i] = match[1] + quote + next + quote + match[3];
      changed = true;
    }
    if (!changed) return text;
    return frontmatter[1] + pieces.join('') + frontmatter[3] + text.slice(frontmatter[0].length);
  }

  // M-026 段階5: 番号付きの参照は、番号が書き換え後の場所を今まさに指す時だけ書き換えを省く
  // （デスクトップ版 meldex_reference_id_rewrite.py と同じ規則）。
  // 省くかどうかは切り替えで決め、既定は「省かない」（すべての参照を従来どおり書き換える）。判断は
  // keepByIdEnabled の1か所だけで行う。開くときに番号を先に引く動作は切り替えと関係なく常に行う。
  // 番号で書き換えを省いてよい参照の種類（デスクトップ版 KEEP_BY_ID_KINDS と同じ）。
  var KEEP_BY_ID_KINDS = [
    'board-link',
    'board-image',
    'sheet-relation',
    'default-form',
    'entry-attachment',
    'form-sheet',
  ];
  var _keepByIdProvider = null;

  // 切り替えの値を返す関数（引数なし。true で有効）を登録する。null で外す。
  function registerKeepByIdProvider(provider) {
    _keepByIdProvider = typeof provider === 'function' ? provider : null;
  }

  // この種類の参照を、番号で確かめられた時に書き換えずに残してよいか。登録した関数が無い時は
  // window.MeldexReferenceIdPolicy.enabled を見る。どちらも true でなければ false（従来どおり書き換える）。
  function keepByIdEnabled(kind) {
    if (KEEP_BY_ID_KINDS.indexOf(String(kind || '')) < 0) return false;
    try {
      if (_keepByIdProvider) return _keepByIdProvider() === true;
      var policy = typeof window !== 'undefined' ? window.MeldexReferenceIdPolicy : null;
      return !!policy && policy.enabled === true;
    } catch (_) {
      return false;
    }
  }

  // パスの欄 → 同じ入れ物の番号の欄と、参照の種類。
  var COMPANION_ID_KEYS = {
    relationDb: ['relationDbId'],
    relation_db: ['relation_db_id', 'relationDbId'],
    default_form_path: ['default_form_id'],
  };
  var COMPANION_ID_KINDS = {
    relationDb: 'sheet-relation',
    relation_db: 'sheet-relation',
    default_form_path: 'default-form',
  };
  // シートの行の添付（entry_attachments[].path + dropbox_id）とフォームのシート（sheet.path + cloud_id）。
  // 読む側（添付の一覧・開く・外す・履歴の復元、フォームの読み込み・既定フォーム・公開・フォルダツリーの
  // 階層表示）は番号を先に引く。
  var ATTACHMENT_ID_KEY = 'dropbox_id';
  var FORM_SHEET_ID_KEY = 'cloud_id';
  var REFERENCE_ID_RE = /^id:[A-Za-z0-9_-]+$/;

  function _keepsById(context, id, nextPath, kind) {
    if (!keepByIdEnabled(kind)) return false;
    if (!context || typeof context.keepById !== 'function' || !REFERENCE_ID_RE.test(String(id || ''))) return false;
    try { return context.keepById(id, nextPath) === true; } catch (_) { return false; }
  }

  // ボードの linkIds / imageIds は位置のキーごとの記録 {id: "id:…", path: "…"}（gb-canvas-engine.part00.js）。
  // 読む側は path が今のリンク先（画像は `# [img]` から取り出したパス）と同じ時だけ番号を信じるので、
  // 書き換えを省くのも同じ条件の時だけにする（デスクトップ版 board_record_id と同じ）。
  var BOARD_IMAGE_URL_RE = /^((?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?)?\/?(?:api\/)?(?:file-raw|media\/file|thumbnail)\?(?:[^#]*?&)?path=)([^&#]*)(.*)$/i;

  function _boardNormalizePath(value) {
    return String(value == null ? '' : value).trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  }

  function _boardVaultPath(value) {
    var raw = String(value == null ? '' : value).trim().replace(/\\/g, '/');
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.charAt(0) === '#' || raw.indexOf('//') === 0 || /^\.\.?\//.test(raw)) return '';
    var path = _boardNormalizePath(raw);
    return path && path.indexOf('?') < 0 && path.split('/').indexOf('..') < 0 ? path : '';
  }

  function _boardImagePath(img) {
    var raw = String(img == null ? '' : img).trim();
    var match = raw.match(BOARD_IMAGE_URL_RE);
    if (match) {
      var decoded = '';
      try { decoded = decodeURIComponent(match[2].replace(/\+/g, '%20')); } catch (_) { return ''; }
      return _boardVaultPath(decoded);
    }
    return _boardVaultPath(raw);
  }

  // 設定欄の linkIds: / imageIds: ブロックの範囲（文書の先頭からの位置）。汎用のパスの欄の書き換えに記録の
  // path を触らせない（リンクを番号で残した時に記録だけ書き換わると、読む側が番号を信じなくなる）。
  // リンクを書き換えた時の記録の path は _followBoardRecordPaths が同じ新しいパスへ揃える。
  function boardIdRecordRanges(text) {
    var source = String(text || '');
    var frontmatter = source.match(FRONTMATTER_RE);
    if (!frontmatter || !/^(?:linkIds|imageIds):\s*$/m.test(frontmatter[2])) return [];
    var ranges = [];
    var offset = frontmatter[1].length;
    var lines = frontmatter[2].split(/(\r?\n)/);
    var start = -1;
    for (var i = 0; i < lines.length; i += 2) {
      var line = lines[i];
      if (/^\S/.test(line)) {
        if (start >= 0) { ranges.push([start, offset]); start = -1; }
        if (/^(?:linkIds|imageIds):\s*$/.test(line)) start = offset;
      }
      offset += line.length + (lines[i + 1] || '').length;
    }
    if (start >= 0) ranges.push([start, offset]);
    return ranges;
  }

  function _boardRecordId(raw, written) {
    var text = String(raw == null ? '' : raw).trim();
    if (text.charAt(0) !== '{' || text.charAt(text.length - 1) !== '}') return '';
    var inner = text.slice(1, -1);
    var field = function (name) {
      var match = inner.match(new RegExp('(?:^|[,\\s])' + name + '\\s*:[ \\t]*' + SIBLING_VALUE_SRC + '(?=[ \\t]*(?:,|$))'));
      return match ? _unquoteScalar(match[1]) : '';
    };
    var id = field('id');
    var path = _boardNormalizePath(field('path'));
    return REFERENCE_ID_RE.test(id) && path && path === _boardNormalizePath(written) ? id : '';
  }

  function _unquoteScalar(raw) {
    var text = String(raw == null ? '' : raw).trim();
    if (text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"') {
      try { return String(JSON.parse(text)); } catch (_) { return text.slice(1, -1); }
    }
    if (text.length >= 2 && text[0] === "'" && text[text.length - 1] === "'") return text.slice(1, -1).replace(/''/g, "'");
    return text;
  }

  function _yamlBlockMap(fmText, blockKey) {
    var result = {};
    var inside = false;
    var childIndent = -1;
    var nestedKey = '';
    var nested = [];
    // 値の無いキーの下の字下げした「名前: 値」は、block 形式の記録（LLMのボード更新が書く形）。
    // flow 形式 {名前: 値, …} の文字列へ揃える（値は書かれたまま。引用符もそのまま残す）。
    var closeNested = function () {
      if (nestedKey && nested.length) result[nestedKey] = '{' + nested.join(', ') + '}';
      nestedKey = '';
      nested = [];
    };
    var lines = String(fmText || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      if (line === blockKey + ':' || new RegExp('^' + blockKey + ':\\s*$').test(line)) { inside = true; continue; }
      if (!inside) continue;
      if (line.trim() && !/^[ \t]/.test(line)) break;
      if (!line.trim()) continue;
      var indent = line.length - line.replace(/^[ \t]+/, '').length;
      if (childIndent < 0) childIndent = indent;
      if (indent > childIndent) {
        if (nestedKey) {
          var inner = line.match(/^\s+([^:#\s][^:#]*?)\s*:[ \t]*(.+?)\s*$/);
          if (inner) nested.push(inner[1] + ': ' + inner[2]);
        }
        continue;
      }
      closeNested();
      var empty = line.match(/^\s+([^:#\s][^:#]*?)\s*:\s*$/);
      if (empty) { nestedKey = _unquoteScalar(empty[1]); continue; }
      var match = line.match(/^\s+([^:#\s][^:#]*?)\s*:\s*(.+?)\s*$/);
      if (match) result[_unquoteScalar(match[1])] = _unquoteScalar(match[2]);
    }
    closeNested();
    return result;
  }

  var SIBLING_VALUE_SRC = '("(?:[^"\\\\\\r\\n]|\\\\.)*"|\'(?:[^\'\\r\\n]|\'\')*\'|[^,}\\r\\n]+?)';

  // ボード本文のカードごとの画像のパス（位置のキーの順。画像でないカードは空文字）。
  function _boardImagePathsOf(body) {
    var paths = [];
    var headingRe = /^#(?:[ \t]|$)/gm;
    var heading;
    while ((heading = headingRe.exec(body)) !== null) {
      var end = body.indexOf('\n', heading.index);
      var line = body.slice(heading.index, end >= 0 ? end : body.length).replace(/\r$/, '');
      var image = line.match(/^#\s+\[img\](.+)$/);
      paths.push(image ? _boardImagePath(image[1]) : '');
      if (headingRe.lastIndex === heading.index) headingRe.lastIndex += 1;
    }
    return paths;
  }

  // 読取専用。YAMLのflow形式・block形式は移動時と同じ規則で位置と番号を対応付ける。
  function visitBoardReferences(header, body, visit) {
    var links = _yamlBlockMap(header, 'links');
    var ids = _yamlBlockMap(header, 'linkIds');
    Object.keys(links).forEach(function (key) {
      var path = links[key];
      visit(path, _boardRecordId(ids[key], path));
    });
    var images = _yamlBlockMap(header, 'imageIds');
    _boardImagePathsOf(body).forEach(function (path, index) {
      if (path) visit(path, _boardRecordId(images['n' + index], path));
    });
  }

  function _plainFlowOk(value) {
    if (!value || value !== value.trim() || /[\r\n\t,{}\[\]]/.test(value)) return false;
    return '"\'&*#?|<>=!%@`-~'.indexOf(value.charAt(0)) < 0 && value.indexOf(': ') < 0
      && value.indexOf(' #') < 0 && value.slice(-1) !== ':';
  }

  // 元の値と同じ書き方（二重引用符・一重引用符・引用符なし）で値を書く。書けない時は二重引用符。
  function _scalarLike(raw, value) {
    var text = String(raw == null ? '' : raw).trim();
    if (text.charAt(0) === "'") return "'" + value.replace(/'/g, "''") + "'";
    if (text.charAt(0) !== '"' && _plainFlowOk(value)) return value;
    return JSON.stringify(value);
  }

  function _hasKey(map, key) {
    return Object.prototype.hasOwnProperty.call(map, key);
  }

  // ボードの番号の記録 {id, path} のうち、記録のパスが移動前のパスと同じものを移動後のパスへ直す
  // （デスクトップ版 rewrite_board_record_paths と同じ）。moves は位置のキー → [移動前, 移動後]。番号は変えない。
  function _rewriteBoardRecordPaths(fmText, blockKey, moves) {
    if (!Object.keys(moves).length) return fmText;
    var pathField = new RegExp('((?:^|[,{\\s])path\\s*:[ \\t]*)' + SIBLING_VALUE_SRC + '(?=[ \\t]*(?:,|\\}|$))');
    var opener = new RegExp('^' + blockKey + ':\\s*$');
    var pieces = String(fmText).split(/(\r?\n)/);
    var inside = false;
    var childIndent = -1;
    var nestedKey = '';
    for (var i = 0; i < pieces.length; i += 2) {
      var line = pieces[i];
      if (opener.test(line)) { inside = true; childIndent = -1; nestedKey = ''; continue; }
      if (!inside || !line.trim()) continue;
      if (!/^[ \t]/.test(line)) { inside = false; nestedKey = ''; continue; }
      var indent = line.length - line.replace(/^[ \t]+/, '').length;
      if (childIndent < 0) childIndent = indent;
      if (indent > childIndent) {
        // 入れ子の記録（`  n0:` の下の `    path: …`）
        var sub = nestedKey ? line.match(/^(\s+path\s*:[ \t]*)(.+?)([ \t]*)$/) : null;
        if (sub && _boardNormalizePath(_unquoteScalar(sub[2])) === moves[nestedKey][0]) {
          pieces[i] = sub[1] + _scalarLike(sub[2], moves[nestedKey][1]) + sub[3];
        }
        continue;
      }
      nestedKey = '';
      var empty = line.match(/^\s+([^:#\s][^:#]*?)\s*:\s*$/);
      if (empty) {
        var emptyKey = _unquoteScalar(empty[1]);
        nestedKey = _hasKey(moves, emptyKey) ? emptyKey : '';
        continue;
      }
      var flow = line.match(/^(\s+([^:#\s][^:#]*?)\s*:[ \t]*\{)(.*)(\}[ \t]*)$/);
      var key = flow ? _unquoteScalar(flow[2]) : '';
      if (!flow || !_hasKey(moves, key)) continue;
      var inner = flow[3];
      var field = inner.match(pathField);
      if (!field || _boardNormalizePath(_unquoteScalar(field[2])) !== moves[key][0]) continue;
      var start = field.index + field[1].length;
      pieces[i] = flow[1] + inner.slice(0, start) + _scalarLike(field[2], moves[key][1])
        + inner.slice(start + field[2].length) + flow[4];
    }
    return pieces.join('');
  }

  // M-026: 移動で書き換えたボードのリンク・画像カードの記録のパスを、書き換え後のパスへ揃える（番号は残す）。
  // 書き換え前後の links: と `# [img]` を位置のキーごとに比べ、パスが変わった参照の記録だけを直す。
  // 古いパスのまま残すと読む側が番号を信じなくなり、切り替えを有効にした後の移動でも番号で開けない。
  // 番号で書き換えを省いた参照はパスが変わらないので、記録もそのまま残る（デスクトップ版
  // follow_board_record_paths と同じ）。
  function _followBoardRecordPaths(before, after) {
    var oldFm = before.match(FRONTMATTER_RE);
    var newFm = after.match(FRONTMATTER_RE);
    if (!oldFm || !newFm || !/^(?:linkIds|imageIds):\s*$/m.test(newFm[2])) return after;
    var fm = newFm[2];
    if (/^linkIds:\s*$/m.test(fm)) {
      var oldLinks = _yamlBlockMap(oldFm[2], 'links');
      var newLinks = _yamlBlockMap(fm, 'links');
      var linkMoves = {};
      Object.keys(oldLinks).forEach(function (key) {
        var from = _boardVaultPath(oldLinks[key]);
        var to = _boardVaultPath(newLinks[key]);
        if (from && to && from !== to) linkMoves[key] = [from, to];
      });
      fm = _rewriteBoardRecordPaths(fm, 'linkIds', linkMoves);
    }
    if (/^imageIds:\s*$/m.test(fm)) {
      var oldImages = _boardImagePathsOf(before.slice(oldFm[0].length));
      var newImages = _boardImagePathsOf(after.slice(newFm[0].length));
      if (oldImages.length === newImages.length) {
        var imageMoves = {};
        oldImages.forEach(function (from, index) {
          var to = newImages[index];
          if (from && to && from !== to) imageMoves['n' + index] = [from, to];
        });
        fm = _rewriteBoardRecordPaths(fm, 'imageIds', imageMoves);
      }
    }
    return fm === newFm[2] ? after : newFm[1] + fm + newFm[3] + after.slice(newFm[0].length);
  }

  function _escapeRe(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // JSON の中で pos を含む入れ物（{ と [）の開き括弧の位置。外側から順に並ぶ。
  function _jsonOpenStack(text, pos) {
    var stack = [];
    var inString = false;
    for (var i = 0; i < pos; i += 1) {
      var ch = text[i];
      if (inString) { if (ch === '\\') i += 1; else if (ch === '"') inString = false; continue; }
      if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') stack.push(i);
      else if (ch === '}' || ch === ']') stack.pop();
    }
    return stack;
  }

  // JSON の開き括弧（位置 index）の直前に書かれたキーの名前（"キー": の形でなければ空）。
  function _jsonKeyBefore(text, index) {
    var match = text.slice(Math.max(0, index - 256), index).match(/"((?:[^"\\]|\\.)*)"\s*:\s*$/);
    if (!match) return '';
    try { return String(JSON.parse('"' + match[1] + '"')); } catch (_) { return ''; }
  }

  // JSON の path の欄が、番号の欄を持つ入れ物の中にあるか。
  //  - entry_attachments の配列の要素 → 同じ要素の dropbox_id（シートの行の添付）
  //  - フォーム（"fileType": "meldex-form"）の最上位の sheet → 同じ入れ物の cloud_id
  function _jsonPathIdField(text, pos, stack) {
    var n = stack.length;
    if (!n || text[stack[n - 1]] !== '{') return null;
    if (n >= 2 && text[stack[n - 2]] === '[' && _jsonKeyBefore(text, stack[n - 2]) === 'entry_attachments') {
      return { names: [ATTACHMENT_ID_KEY], kind: 'entry-attachment' };
    }
    if (n === 2 && text[stack[0]] === '{' && _jsonKeyBefore(text, stack[1]) === 'sheet'
        && /"fileType"\s*:\s*"meldex-form"/.test(text)) {
      return { names: [FORM_SHEET_ID_KEY], kind: 'form-sheet' };
    }
    return null;
  }

  // JSON の中で pos を含む一番内側の {…} を探す。番号の欄は同じ階層の兄弟だけを見る。
  function _jsonSiblingString(text, pos, name, openStack) {
    var stack = openStack || _jsonOpenStack(text, pos);
    var start = stack.length ? stack[stack.length - 1] : -1;
    if (start < 0 || text[start] !== '{') return '';
    var depth = 0;
    var keyRe = /\s*:\s*("(?:[^"\\]|\\.)*")/y;
    for (var j = start; j < text.length; j += 1) {
      var c = text[j];
      if (c === '"') {
        var end = j + 1;
        while (end < text.length && text[end] !== '"') { if (text[end] === '\\') end += 1; end += 1; }
        if (depth === 1) {
          keyRe.lastIndex = end + 1;
          var m = keyRe.exec(text);
          if (m) {
            var key = null;
            try { key = JSON.parse(text.slice(j, end + 1)); } catch (_) { key = null; }
            if (key === name) { try { return String(JSON.parse(m[1])); } catch (_) { return ''; } }
          }
        }
        j = end;
        continue;
      }
      if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') { depth -= 1; if (depth === 0) break; }
    }
    return '';
  }

  // YAML の1行の字下げ。block の並びの項目の先頭（`- キー: 値`）は、キーの位置を字下げとする。
  function _yamlLineShape(line) {
    var item = line.match(/^( *)- +(?=\S)/);
    if (item) return { indent: item[0].length, dash: item[1].length, item: true, content: line.slice(item[0].length) };
    var indent = line.length - line.replace(/^ +/, '').length;
    return { indent: indent, dash: -1, item: false, content: line.slice(indent) };
  }

  // YAML: pos の行が属する最上位のキー（字下げ0の行）。設定欄の区切り（---）は越えない。
  function _yamlTopLevelKey(text, pos) {
    var lineStart = text.lastIndexOf('\n', pos - 1) + 1;
    for (;;) {
      var lineEnd = text.indexOf('\n', lineStart);
      var line = (lineEnd < 0 ? text.slice(lineStart) : text.slice(lineStart, lineEnd)).replace(/\r$/, '');
      if (/^---\s*$/.test(line)) return '';
      if (line && !/^[\s#-]/.test(line)) {
        var key = line.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:#][^:#]*?)\s*:/);
        return key ? _unquoteScalar(key[1]) : '';
      }
      if (lineStart === 0) return '';
      lineStart = lineStart < 2 ? 0 : text.lastIndexOf('\n', lineStart - 2) + 1;
    }
  }

  // YAML: 同じ行の flow {…} か、同じ字下げの block の兄弟。設定欄の区切り（---）は越えない。
  // block の並びの項目（`- キー: 値` から次の `- ` の前まで）は、その項目の中だけを見る。
  function _yamlSiblingString(text, pos, name) {
    var lineStart = text.lastIndexOf('\n', pos - 1) + 1;
    var lineEnd = text.indexOf('\n', pos);
    var line = (lineEnd < 0 ? text.slice(lineStart) : text.slice(lineStart, lineEnd)).replace(/\r$/, '');
    var rel = pos - lineStart;
    var openIdx = line.lastIndexOf('{', rel);
    var closeIdx = line.indexOf('}', rel);
    // flow のキーは引用符付き（Cloud版の設定欄は値を JSON で書く）でもよい。
    var pattern = new RegExp('(?:^|[,{\\s])(["\']?)' + _escapeRe(name) + '\\1\\s*:[ \\t]*' + SIBLING_VALUE_SRC + '(?=[ \\t]*(?:[,}]|$))');
    if (openIdx >= 0 && closeIdx >= 0) {
      var flow = line.slice(openIdx + 1, closeIdx).match(pattern);
      return flow ? _unquoteScalar(flow[2]) : '';
    }
    var shape = _yamlLineShape(line);
    var indent = shape.indent;
    var lines = text.split('\n');
    var index = text.slice(0, lineStart).split('\n').length - 1;
    var linePattern = new RegExp('^' + _escapeRe(name) + '\\s*:[ \\t]*(.+?)[ \\t]*$');
    for (var step = -1; step <= 1; step += 2) {
      if (step < 0 && shape.item) continue; // 項目の先頭の行より上は前の項目
      for (var cursor = index + step; cursor >= 0 && cursor < lines.length; cursor += step) {
        var candidate = lines[cursor].replace(/\r$/, '');
        if (/^---\s*$/.test(candidate)) break;
        if (!candidate.trim()) continue;
        var current = _yamlLineShape(candidate);
        if (current.item) {
          if (current.dash < indent && (step > 0 || current.indent !== indent)) break; // 別の項目
          if (step < 0 && current.indent === indent) {
            var head = current.content.match(linePattern);
            if (head) return _unquoteScalar(head[1]);
            break; // この項目の先頭
          }
          continue;
        }
        if (current.indent < indent) break;
        if (current.indent !== indent) continue;
        var hit = current.content.match(linePattern);
        if (hit) return _unquoteScalar(hit[1]);
      }
    }
    return '';
  }

  // pos にある「key: パス」の番号の欄の名前と参照の種類。番号の欄を持たないパスの欄は null。
  function _referenceIdField(source, pos, key, json, openStack) {
    var name = String(key || '');
    if (COMPANION_ID_KEYS[name]) return { names: COMPANION_ID_KEYS[name], kind: COMPANION_ID_KINDS[name] };
    if (name !== 'path') return null;
    if (json) return _jsonPathIdField(source, pos, openStack());
    return _yamlTopLevelKey(source, pos) === 'entry_attachments'
      ? { names: [ATTACHMENT_ID_KEY], kind: 'entry-attachment' } : null;
  }

  /**
   * text の pos にある「key: パス」と同じ入れ物にある番号の欄の値（Dropbox の番号でなければ空）。
   * 移動の書き換えで、書き換えを省いてよい番号付きの参照を見分けるのに使う。json は文書が JSON かどうか。
   * 参照の種類の切り替え（keepByIdEnabled）が無効なら常に空（従来どおり書き換える）。
   */
  function referenceSiblingId(text, pos, key, json) {
    var source = String(text || '');
    var name = String(key || '');
    if (source.indexOf('id:') < 0) return '';
    if (name === 'path' && !keepByIdEnabled('entry-attachment') && !keepByIdEnabled('form-sheet')) return '';
    var stack = null;
    var openStack = function () { if (!stack) stack = _jsonOpenStack(source, pos); return stack; };
    var field = _referenceIdField(source, pos, name, json, openStack);
    if (!field || !keepByIdEnabled(field.kind)) return '';
    for (var i = 0; i < field.names.length; i += 1) {
      var value = json ? _jsonSiblingString(source, pos, field.names[i], openStack())
        : _yamlSiblingString(source, pos, field.names[i]);
      if (REFERENCE_ID_RE.test(value)) return value;
    }
    return '';
  }

  /**
   * 文書1件の中のファイル参照を移動先へ付け替える（ボード・ノート・JSON形式の文書に共通）。
   * options: { rewritePath, sourcePath, sourceOldPath, onRelative }
   *  - sourcePath: 参照元の今の場所。相対リンクの起点。
   *  - sourceOldPath: 参照元自身が移動した場合の元の場所。相対リンクは元の場所から解いて、
   *    今の場所からの相対で書き直す。
   *  - onRelative: 相対リンクを見つけた時に呼ばれる（参照元の索引が印を付けるため）。
   *  - exists: 保存先のパスが今あるか（true / false / 分からない時は undefined）。参照元自身が
   *    動いた時、今の場所で実在する相対リンクには触れない（やり直しで二重に付け直さない）。
   *  - keepById(id, nextPath): 番号付きの参照（ボードの linkIds）で、番号が nextPath を指すなら true。
   *    true の参照は書き換えない（M-026 段階5）。
   */
  function rewriteDocumentReferences(content, options) {
    var text = String(content == null ? '' : content);
    var json = typeof options.json === 'boolean' ? options.json : false;
    if (typeof options.json !== 'boolean' && /^﻿?\s*[{\[]/.test(text)) {
      try { JSON.parse(text.replace(/^﻿/, '')); json = true; } catch (_) { json = false; }
    }
    var context = {
      rewritePath: options.rewritePath,
      sourcePath: String(options.sourcePath || ''),
      sourceOldPath: String(options.sourceOldPath || ''),
      onRelative: options.onRelative,
      exists: options.exists,
      keepById: options.keepById,
      json: json,
    };
    var keptLines = [];
    var next = !context.json && context.keepById ? _protectKeptBoardImages(text, context, keptLines) : text;
    next = _rewriteApiPathUrls(next, context);
    if (!context.json) {
      next = _rewriteFrontmatterLinks(next, context);
      next = _rewriteBoardImageLines(next, context);
    }
    next = _rewriteHtmlPathAttributes(next, context);
    next = _rewriteMarkdownLinks(next, context);
    next = _rewriteWikiLinks(next, context);
    for (var k = 0; k < keptLines.length; k += 1) next = next.replace(_keptBoardLineToken(k), function () { return keptLines[k]; });
    // ボードの番号の記録のパスも、書き換えたリンク・画像カードと同じ新しいパスへ揃える
    if (!context.json && next !== text && next.indexOf('Ids:') >= 0) next = _followBoardRecordPaths(text, next);
    return next;
  }

  // M-026 案2: 参照の番号。Dropboxの中のファイル・フォルダは Dropbox の番号（id:…）で指し、
  // パスは予備・表示・旧版互換のために残す（デスクトップ版は meldex_reference_ids.py が同じ規則）。
  // 開くときは 1. 一覧で覚えた番号（通信0回）→ 2. 番号で1回照会 → 3. 書かれたパス の順に解く。
  // 3 で返したパスが無いときの旧パス互換台帳・リンク切れ表示は、各経路の既存の開き方に任せる。
  const DROPBOX_ID_RE = /^id:[A-Za-z0-9_-]+$/;

  function isDropboxId(value) {
    return typeof value === 'string' && DROPBOX_ID_RE.test(value);
  }

  // Dropboxの外のファイルにデスクトップ版が付ける番号（local:…、meldex_local_reference_ids.py）。
  // この端末だけで通じる。Cloud版の一覧・照会は Dropbox の番号だけを扱うので、local: はパスで開く。
  const LOCAL_ID_RE = /^local:[0-9a-f]{32}$/;

  function isLocalId(value) {
    return typeof value === 'string' && LOCAL_ID_RE.test(value);
  }

  function isReferenceId(value) {
    return isDropboxId(value) || isLocalId(value);
  }

  function knownIdForPath(provider, path) {
    if (!provider || typeof provider.knownIdForPath !== 'function' || !path) return '';
    try {
      const id = provider.knownIdForPath(path);
      return isDropboxId(id) ? id : '';
    } catch (_) {
      return '';
    }
  }

  function knownPathForId(provider, id) {
    if (!provider || typeof provider.knownPathForId !== 'function' || !isDropboxId(id)) return null;
    try {
      const path = provider.knownPathForId(id);
      return typeof path === 'string' ? path : null;
    } catch (_) {
      return null;
    }
  }

  async function resolveReferencePath(provider, ref, options) {
    const id = isDropboxId(ref && ref.id) ? ref.id : '';
    const hint = String((ref && ref.path) || '');
    const kind = (options && options.kind) || '';
    if (id) {
      const cached = knownPathForId(provider, id);
      if (cached !== null) return { path: cached, via: 'cache' };
      if (provider && typeof provider.resolveFileIdentity === 'function' && hint) {
        try {
          const path = await provider.resolveFileIdentity(id, hint, kind ? { kind } : {});
          if (path) return { path, via: 'id' };
        } catch (_) {
          // 番号で見つからない・別の保存先へ移った: 書かれたパスで開く（別のファイルへ自動で結び付けない）。
        }
      }
    }
    return { path: hint || null, via: hint ? 'path' : 'missing' };
  }

  // 画面側の共通の入口。デスクトップ版は本体の /api/reference-ids/*（端末内の写し、通信0回）、
  // Cloud版は同じ経路を data-access が答える。失敗しても参照はパスだけで作る・開く。
  function _apiPost() {
    const fn = typeof window.apiPost === 'function' ? window.apiPost
      : (typeof apiPost === 'function' ? apiPost : null); // eslint-disable-line no-undef
    return fn;
  }

  async function lookupIds(paths, options) {
    const list = Array.from(new Set((Array.isArray(paths) ? paths : []).map((p) => String(p || '')).filter(Boolean)));
    const post = _apiPost();
    if (!list.length || !post) return {};
    try {
      const res = await post('/reference-ids/lookup', { paths: list, fetch: !!(options && options.fetch) });
      const ids = res && res.ids && typeof res.ids === 'object' ? res.ids : {};
      const out = {};
      list.forEach((path) => { if (isReferenceId(ids[path])) out[path] = ids[path]; });
      return out;
    } catch (_) {
      return {};
    }
  }

  async function lookupId(path, options) {
    const key = String(path || '');
    return key ? ((await lookupIds([key], options))[key] || '') : '';
  }

  async function resolveRefs(refs) {
    const list = (Array.isArray(refs) ? refs : []).map((ref) => ({
      id: isReferenceId(ref && ref.id) ? ref.id : '',
      path: String((ref && ref.path) || ''),
      kind: (ref && ref.kind) || '',
    }));
    const fallback = () => list.map((ref) => ({ path: ref.path || null, via: ref.path ? 'path' : 'missing' }));
    if (!list.length) return [];
    const post = _apiPost();
    if (!post || !list.some((ref) => ref.id)) return fallback();
    try {
      const res = await post('/reference-ids/resolve', { refs: list });
      if (res && Array.isArray(res.results) && res.results.length === list.length) return res.results;
    } catch (_) { /* パスで開く */ }
    return fallback();
  }

  async function resolveRef(ref) {
    return (await resolveRefs([ref]))[0] || { path: null, via: 'missing' };
  }

  window.MeldexReferenceIds = {
    isDropboxId,
    isLocalId,
    isReferenceId,
    knownIdForPath,
    knownPathForId,
    resolveReferencePath,
    lookupIds,
    lookupId,
    resolveRefs,
    resolveRef,
  };

  window.MeldexReferenceCodecs = {
    CODEC_VERSION: 1,
    JSON_REFERENCE_PATH_KEYS: JSON_REFERENCE_PATH_KEYS,
    SHEET_RELATION_TARGET_KEYS: SHEET_RELATION_TARGET_KEYS,
    isJsonReferencePathKey: isJsonReferencePathKey,
    isSheetRelationTargetKey: isSheetRelationTargetKey,
    isExternalReference: isExternalReference,
    rewriteScenarioManualLinks,
    scenarioManualLinkTargets,
    relocateLinkTarget: relocateLinkTarget,
    rewriteDocumentReferences: rewriteDocumentReferences,
    referenceSiblingId: referenceSiblingId,
    boardIdRecordRanges: boardIdRecordRanges,
    visitBoardReferences,
    KEEP_BY_ID_KINDS: KEEP_BY_ID_KINDS.slice(),
    keepByIdEnabled: keepByIdEnabled,
    registerKeepByIdProvider: registerKeepByIdProvider,
    _toSnakeCase: toSnakeCase,
  };
})();
