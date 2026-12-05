/* gb-canvas-engine.part00.js: board frontmatter compatibility helpers */

function bdYamlScalar(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value || value === 'null' || value === '~') return '';
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.startsWith('{') && value.endsWith('}')) return bdYamlFlowMap(value);
  if (value.startsWith('[') && value.endsWith(']')) return bdYamlFlowList(value);
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    const inner = value.slice(1, -1);
    if (value.startsWith("'")) return inner.replace(/\\n/g, '\n').replace(/''/g, "'").replace(/\\'/g, "'");
    return inner
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\(["\\/bfnrt])/g, (_, ch) => ({
        '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
      }[ch] || ch));
  }
  return value;
}

const BD_MANAGED_FRONTMATTER_KEYS = new Set([
  'type', 'positions', 'ids', 'sizes', 'parents', 'structures', 'statuses', 'bgcolors',
  'balloons', 'containers', 'links', 'linkTypes', 'linkIds', 'imageIds', 'transforms', 'canvasBg', 'style',
  'theme', 'numbering', 'xmind', 'statusDefs', 'groups', 'cardStyles', 'lineStyles',
  'depthStyles', 'boardUi', 'connections', 'llmSemantics', 'tails', 'topicRefs',
  'topicViewDocument', 'nodes',
]);

function bdPreserveUnknownFrontmatter(fm) {
  const blocks = [];
  let current = null;
  String(fm || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').forEach(line => {
    const key = bdFrontmatterTopLevelKey(line);
    if (key !== null) {
      if (current?.keep) blocks.push(current.lines.join('\n'));
      current = { keep: !BD_MANAGED_FRONTMATTER_KEYS.has(key), lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else if (/^[^\s#]/.test(line)) {
      blocks.push(line);
    }
  });
  if (current?.keep) blocks.push(current.lines.join('\n'));
  return blocks.map(block => block.replace(/\n+$/, '')).filter(Boolean).join('\n');
}

function bdFrontmatterTopLevelKey(line) {
  const text = String(line || '').replace(/\s+$/, '');
  if (!text || /^[\s#%]/.test(text)) return null;
  // YAML整形後の配列は親キーと同じ桁から始まることがある。
  // `- id:` を別の設定キーとみなすと、管理済みリストの中身だけを
  // 未知の設定として追記してしまい、次の保存版が読めなくなる。
  if (/^-(?:\s|$)/.test(text)) return null;
  if (text[0] === '?') return '';
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (quote === '"' && char === '\\') index += 1;
      else if (char === quote) {
        if (quote === "'" && text[index + 1] === "'") index += 1;
        else quote = '';
      }
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char !== ':' || (text[index + 1] && !/\s/.test(text[index + 1]))) continue;
    const raw = text.slice(0, index).trim();
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
    }
    if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
    return raw;
  }
  return null;
}

function bdYamlSplitFlowItems(raw) {
  const parts = [];
  let buf = '';
  let quote = '';
  let depth = 0;
  const text = String(raw || '');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      buf += ch;
      if ((quote === '"' || quote === "'") && ch === '\\' && i + 1 < text.length) {
        i += 1;
        buf += text[i];
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          buf += text[i];
          continue;
        }
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      buf += ch;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
      buf += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      parts.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function bdYamlSplitFlowPair(raw) {
  let quote = '';
  let depth = 0;
  const text = String(raw || '');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if ((quote === '"' || quote === "'") && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ':' && depth === 0) return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
  }
  return null;
}

function bdYamlFlowMap(raw) {
  const inner = String(raw || '').trim().slice(1, -1).trim();
  if (!inner) return {};
  const result = {};
  bdYamlSplitFlowItems(inner).forEach(item => {
    const pair = bdYamlSplitFlowPair(item);
    if (!pair || !pair[0]) return;
    const keyValue = bdYamlScalar(pair[0]);
    const key = String(keyValue == null ? '' : keyValue).trim();
    if (!key) return;
    result[key] = bdYamlScalar(pair[1]);
  });
  return result;
}

function bdYamlFlowList(raw) {
  const inner = String(raw || '').trim().slice(1, -1).trim();
  if (!inner) return [];
  return bdYamlSplitFlowItems(inner).map(item => bdYamlScalar(item));
}

function bdNormalizeConnectionControlPoints(raw) {
  if (Array.isArray(raw) && raw.length === 2
      && raw[0] && raw[1]
      && Number.isFinite(+raw[0].dx) && Number.isFinite(+raw[0].dy)
      && Number.isFinite(+raw[1].dx) && Number.isFinite(+raw[1].dy)) {
    return [
      { dx: +raw[0].dx, dy: +raw[0].dy },
      { dx: +raw[1].dx, dy: +raw[1].dy },
    ];
  }
  if (Array.isArray(raw) && raw.length === 4 && raw.every(value => Number.isFinite(+value))) {
    return [
      { dx: +raw[0], dy: +raw[1] },
      { dx: +raw[2], dy: +raw[3] },
    ];
  }
  return null;
}

// カードのしっぽ (tail) の読込値を検証・正規化する。startX/startY/endX/endY が数値でなければ
// 読み込み自体を無視する（壊れた/意図しない値でカードのしっぽを復元しない）。
// target は kind/id が両方揃っている場合のみ残す。
function bdNormalizeTailValue(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const startX = Number(raw.startX);
  const startY = Number(raw.startY);
  const endX = Number(raw.endX);
  const endY = Number(raw.endY);
  if (![startX, startY, endX, endY].every(Number.isFinite)) return null;
  const tail = { startX, startY, endX, endY, target: null };
  const target = raw.target;
  if (target && typeof target === 'object' && target.kind && target.id != null && String(target.id) !== '') {
    const normalizedTarget = { kind: String(target.kind), id: String(target.id) };
    ['offsetX', 'offsetY', 'offsetXRatio', 'offsetYRatio'].forEach(key => {
      const n = Number(target[key]);
      if (Number.isFinite(n)) normalizedTarget[key] = n;
    });
    tail.target = normalizedTarget;
  }
  return tail;
}

function bdYamlTopLevelBlock(fm, key) {
  const lines = String(fm || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const start = lines.findIndex(line => line.trim() === key + ':');
  if (start < 0) return [];
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[A-Za-z_][A-Za-z0-9_-]*:\s*/.test(line)) break;
    block.push(line);
  }
  return block;
}

function bdYamlNestedMap(fm, key) {
  const result = {};
  let current = '';
  for (const line of bdYamlTopLevelBlock(fm, key)) {
    let match = line.match(/^    ([^:\n]+):\s*(.*)$/);
    if (match && current && result[current] && typeof result[current] === 'object') {
      result[current][match[1].trim()] = bdYamlScalar(match[2]);
      continue;
    }
    match = line.match(/^  ([^:\n]+):\s*(.*)$/);
    if (match) {
      current = match[1].trim();
      const rest = match[2].trim();
      result[current] = rest ? bdYamlScalar(rest) : {};
      continue;
    }
  }
  return result;
}

function bdYamlListObjects(fm, key) {
  const list = [];
  let current = null;
  let nestedKey = '';
  const assignPair = (target, pairText) => {
    const match = String(pairText || '').match(/^([^:\n]+):\s*(.*)$/);
    if (!match || !target) return;
    const prop = match[1].trim();
    const rest = match[2].trim();
    target[prop] = rest ? bdYamlScalar(rest) : {};
    nestedKey = rest ? '' : prop;
  };
  for (const line of bdYamlTopLevelBlock(fm, key)) {
    const item = line.match(/^\s*-\s*(.*)$/);
    if (item) {
      const rest = item[1].trim();
      const flowValue = bdYamlScalar(rest);
      if (flowValue && typeof flowValue === 'object' && !Array.isArray(flowValue)) {
        current = flowValue;
        nestedKey = '';
        list.push(current);
        continue;
      }
      if (Array.isArray(flowValue)) {
        current = null;
        nestedKey = '';
        continue;
      }
      current = {};
      nestedKey = '';
      list.push(current);
      assignPair(current, rest);
      continue;
    }
    if (!current) continue;
    let match = line.match(/^    ([^:\n]+):\s*(.*)$/);
    if (match && nestedKey) {
      if (!current[nestedKey] || typeof current[nestedKey] !== 'object') current[nestedKey] = {};
      current[nestedKey][match[1].trim()] = bdYamlScalar(match[2]);
      continue;
    }
    match = line.match(/^  ([^:\n]+):\s*(.*)$/);
    if (match) {
      assignPair(current, `${match[1]}: ${match[2]}`);
    }
  }
  return list;
}

// 旧式ボード互換: フロントマター直下に `nodes:` をカード配列（各要素が
// id/text/x/y/w/h/color 等をフラットに持つ、YAML block style のリスト）として
// 直接持つスキーマの互換パーサ。現行の positions/sizes マップ方式や
// 本文見出し方式とは別の旧フォーマット（例: 旧同梱サンプル）向け。
// `nodes` は管理対象キーとして保存時に旧ブロックを残さず、読み込んだ全カードを
// 現行形式へ正規化する。旧ブロックを残すと次回読込で現行本文より優先され、
// 追加・編集したカードが消えたように見えるためである。
//
// bdYamlListObjects は各プロパティが1行で完結する前提（`from: n1, to: n2` 等の
// フロー形式や単一行スカラー）のため、この関数はそれとは別に、複数行にまたがる
// 折り畳みスカラー（引用符あり/なしいずれも）を先頭〜終端まで蓄積してから
// 1つの値へ畳み込む。畳み込み規則は本文見出しパーサ（bdParseMd の "# " 解析）と
// 揃え、空行は落として残りの行を単一の '\n' で結合する（段落ごとに改行1つ）。
function bdParseFrontmatterNodeList(fm) {
  const lines = bdYamlTopLevelBlock(fm, 'nodes');
  const listIndent = lines.find(line => /^\s*-\s/.test(line))?.match(/^(\s*)-/)?.[1].length || 0;
  const items = [];
  let current = null;
  let openKey = '';
  let openLines = null;

  const finishOpen = () => {
    if (!current || !openKey || !openLines) return;
    const nonEmpty = openLines.filter(l => l.trim().length > 0);
    let value;
    if (!nonEmpty.length) {
      value = '';
    } else if (nonEmpty.length === 1) {
      value = bdYamlScalar(nonEmpty[0].trim());
    } else {
      const first = nonEmpty[0].trim();
      const last = nonEmpty[nonEmpty.length - 1].trim();
      const quoteChar = (first[0] === "'" || first[0] === '"') ? first[0] : '';
      if (quoteChar && last.endsWith(quoteChar)) {
        const folded = nonEmpty.map((l, i) => {
          let t = l.trim();
          if (i === 0 && t.startsWith(quoteChar)) t = t.slice(1);
          if (i === nonEmpty.length - 1 && t.endsWith(quoteChar)) t = t.slice(0, -1);
          if (quoteChar === "'") t = t.replace(/''/g, "'");
          return t;
        });
        value = folded.join('\n');
      } else {
        value = nonEmpty.map(l => l.trim()).join('\n');
      }
    }
    current[openKey] = value;
    openKey = ''; openLines = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '').slice(listIndent);
    const itemMatch = line.match(/^-\s*(.*)$/);
    if (itemMatch) {
      finishOpen();
      current = {};
      items.push(current);
      const pair = itemMatch[1].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (pair) { openKey = pair[1]; openLines = [pair[2]]; }
      continue;
    }
    if (!current) continue;
    const propMatch = line.match(/^  ([A-Za-z_][\w-]*):\s*(.*)$/);
    if (propMatch) {
      finishOpen();
      openKey = propMatch[1];
      openLines = [propMatch[2]];
      continue;
    }
    if (openLines) openLines.push(line);
  }
  finishOpen();
  return items.filter(item => Number.isFinite(+item.x) && Number.isFinite(+item.y));
}

// --- M-026: リンク・画像カードの参照の番号（Dropboxの番号） ---
// 設定欄に追加する欄（旧版は知らない欄として残し、links: と `# [img]` のパスで開く）:
//   linkIds:
//     n0: {id: "id:…", path: "Notes/a.md"}      ← links: の n0 と対
//   imageIds:
//     n1: {id: "id:…", path: "Assets/a.png"}    ← n1 の `# [img]…` と対
// キーは positions: / links: と同じ位置のキー（本文の `#` 見出しの通し番号。画像カードも文字のカードも数える）。
// path は番号を付けた時のパス。今の links:（画像は `# [img]` から取り出したパス）と同じ時だけ番号を信じる。
// 旧版がカードを消して位置のキーがずれた時、旧版でリンク先を変えた時、移動でパスだけ書き換わった時は
// 一致しないので番号を使わず、書かれたパスで開く（別のファイルへ自動で結び付けない）。
// 番号は Dropbox の番号（id:…）か、Dropboxの外のファイルにこの端末で付ける番号（local:…）。
// local: はこの端末だけで通じ、Cloud版・別の端末では照会しても見つからないので書かれたパスで開く。
const BD_REF_ID_RE = /^(?:id:[A-Za-z0-9_-]+|local:[0-9a-f]{32})$/;
const BD_REF_IMAGE_URL_RE = /^((?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?)?\/?(?:api\/)?(?:file-raw|media\/file|thumbnail)\?(?:[^#]*?&)?path=)([^&#]*)(.*)$/i;
// 番号が見つからなかったパスは、しばらく照会し直さない（自動保存のたびに同じ照会を繰り返さない）。
const BD_REF_LOOKUP_RETRY_MS = 2 * 60 * 1000;
// 自動保存の前に番号を引く時の待ち時間の上限（照会が遅くても保存を待たせ続けない）。
const BD_REF_LOOKUP_WAIT_MS = 400;
// リンクを開く前の確認を、同じカード・同じパスで繰り返さない時間。
const BD_REF_FOLLOW_RECHECK_MS = 10 * 1000;
// 書き出しの前に番号で引き直す時の待ち時間の上限（通信が返らなくても書き出しを止め続けない）。
const BD_REF_EXPORT_WAIT_MS = 15 * 1000;
const _bdRefLookupMisses = new Map();
const _bdRefCheckedImages = new WeakMap();
const _bdRefFollowChecked = new WeakMap();
const _bdRefSettledImages = new Map();
let _bdRefSettleTimer = 0;

function bdRefNormalizePath(value) {
  return String(value == null ? '' : value).trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
}

// 番号を付けられる保存先の中のパスか（外部URL・data:・ドライブ名つき・参照元からの相対 ./ ../ は対象外）。
function bdRefIsVaultPath(value) {
  const raw = String(value == null ? '' : value).trim().replace(/\\/g, '/');
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('#') || raw.startsWith('//') || /^\.\.?\//.test(raw)) return false;
  const path = bdRefNormalizePath(raw);
  return !!path && !path.includes('?') && !path.split('/').includes('..');
}

// 画像カードの `# [img]` の値から保存先のパスを取り出す（/api/file-raw?path=… などは path を、
// それ以外はパスそのもの）。data: や外部URLは対象外。
function bdRefImagePath(img) {
  const raw = String(img == null ? '' : img).trim();
  if (!raw) return '';
  const match = raw.match(BD_REF_IMAGE_URL_RE);
  if (match) {
    let decoded = '';
    try { decoded = decodeURIComponent(match[2].replace(/\+/g, '%20')); } catch (_) { return ''; }
    return bdRefIsVaultPath(decoded) ? bdRefNormalizePath(decoded) : '';
  }
  return bdRefIsVaultPath(raw) ? bdRefNormalizePath(raw) : '';
}

// 画像の値のパスだけを差し替える（URLの形と他の指定はそのまま）。
function bdRefImageWithPath(img, nextPath) {
  const raw = String(img == null ? '' : img).trim();
  const match = raw.match(BD_REF_IMAGE_URL_RE);
  return match ? match[1] + encodeURIComponent(nextPath) + match[3] : nextPath;
}

function bdRefRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = String(value.id == null ? '' : value.id).trim();
  const path = bdRefNormalizePath(value.path);
  return BD_REF_ID_RE.test(id) && path ? { id, path } : null;
}

// 番号を付けた時のパスが今のパスと同じなら、その記録を返す。
function bdRefTrusted(ref, currentPath) {
  const record = bdRefRecord(ref);
  return record && record.path === bdRefNormalizePath(currentPath) ? record : null;
}

function bdRefParseIdMaps(fm) {
  const read = key => {
    const out = {};
    if (typeof bdYamlNestedMap !== 'function') return out;
    Object.entries(bdYamlNestedMap(fm, key)).forEach(([nid, value]) => {
      const record = bdRefRecord(value);
      if (record) out[String(nid).trim()] = record;
    });
    return out;
  };
  return { linkIds: read('linkIds'), imageIds: read('imageIds') };
}

// 読込時: 対になるパスと一致する記録だけをカードへ付ける（一致しない記録は捨て、次の保存で付け直す）。
function bdRefAttachParsed(node, refIds, nid) {
  if (!node || !refIds) return;
  const linkRef = node.link ? bdRefTrusted(refIds.linkIds && refIds.linkIds[nid], node.link) : null;
  if (linkRef) node.linkRef = linkRef;
  const imagePath = node.img ? bdRefImagePath(node.img) : '';
  const imageRef = imagePath ? bdRefTrusted(refIds.imageIds && refIds.imageIds[nid], imagePath) : null;
  if (imageRef) node.imgRef = imageRef;
}

// 保存時: 今のパスと対になっている記録だけを書く。利用者がリンク先・画像を変えたカードの古い番号は書かない。
function bdRefIdFrontmatter(nodes) {
  const yaml = ref => `{id: ${JSON.stringify(ref.id)}, path: ${JSON.stringify(ref.path)}}`;
  let links = '';
  let images = '';
  (nodes || []).forEach((n, i) => {
    if (!n) return;
    const linkRef = n.link && bdRefIsVaultPath(n.link) ? bdRefTrusted(n.linkRef, n.link) : null;
    if (linkRef) links += `  n${i}: ${yaml(linkRef)}\n`;
    const imagePath = n.img ? bdRefImagePath(n.img) : '';
    const imageRef = imagePath ? bdRefTrusted(n.imgRef, imagePath) : null;
    if (imageRef) images += `  n${i}: ${yaml(imageRef)}\n`;
  });
  return (links ? 'linkIds:\n' + links : '') + (images ? 'imageIds:\n' + images : '');
}

function _bdRefApi() {
  const api = typeof window !== 'undefined' ? window.MeldexReferenceIds : null;
  return api && typeof api.lookupIds === 'function' && typeof api.resolveRefs === 'function' ? api : null;
}

// 照会の答えが確かか。デスクトップ版は端末内の写しで答える（分からない＝そのパスに無い）ので確か。
// Cloud版（Dropbox）は一覧・照会で覚えた番号だけを答えるので、分からないだけでは無いと言えない。
function _bdRefLookupAuthoritative() {
  const runtime = typeof window !== 'undefined' ? window.MeldexRuntimeAdapter : null;
  return !(runtime && typeof runtime.isDropboxMode === 'function' && runtime.isDropboxMode());
}

// 番号の今の場所を、通信せずに分かる範囲（Cloud版が一覧・照会・移動で覚えた場所）で返す。分からなければ ''。
function _bdRefCachedPathForId(id) {
  const api = typeof window !== 'undefined' ? window.MeldexReferenceIds : null;
  const provider = typeof window !== 'undefined' ? window.MeldexStorageAdapter?.getProvider?.() : null;
  if (!api || typeof api.knownPathForId !== 'function' || !provider) return '';
  try {
    const path = api.knownPathForId(provider, id);
    return typeof path === 'string' && path ? bdRefNormalizePath(path) : '';
  } catch (_) {
    return '';
  }
}

// 番号を持つ参照を、番号で今の場所へ引き直すか（known = 書かれたパスの照会の答え、failed = 読めなかった）。
// 書かれたパスに別の番号のファイルがある・読めなかった時は引き直す。番号が分からない時は、照会が確かな
// デスクトップ版（引き直しも通信しない）と、Cloud版で番号の今の場所を覚えている時だけ引き直す。
// Cloud版で覚えていない時は、リンクは開く・選ぶ時、画像・動画は読めなかった時に引き直す（開くたびに件数分の照会をしない）。
function _bdRefNeedsResolve(ref, path, known, failed) {
  if (!ref) return false;
  if (BD_REF_ID_RE.test(String(known || ''))) return known !== ref.id;
  if (failed || _bdRefLookupAuthoritative()) return true;
  const cached = _bdRefCachedPathForId(ref.id);
  return !!cached && cached !== path;
}

// カードが指すファイル（リンク・画像）。
function _bdRefEntries(node) {
  const entries = [];
  if (!node) return entries;
  if (node.link && bdRefIsVaultPath(node.link)) entries.push({ node, kind: 'link', path: bdRefNormalizePath(node.link) });
  const imagePath = node.img ? bdRefImagePath(node.img) : '';
  if (imagePath) entries.push({ node, kind: 'img', path: imagePath });
  return entries;
}

function _bdRefOf(entry) {
  return bdRefTrusted(entry.kind === 'link' ? entry.node.linkRef : entry.node.imgRef, entry.path);
}

// 照会の間に利用者がリンク先・画像を変えていないか。
function _bdRefEntryCurrent(entry) {
  return _bdRefEntries(entry.node).some(item => item.kind === entry.kind && item.path === entry.path);
}

function _bdRefBoardToken() {
  return typeof bd !== 'undefined' && bd ? { state: bd, path: bd.path, seq: bd._openSeq } : null;
}

function _bdRefBoardTokenCurrent(token) {
  return !!token && typeof bd !== 'undefined' && bd === token.state && bd.path === token.path && bd._openSeq === token.seq;
}

function _bdRefRefreshNodes(ids) {
  if (!ids.length) return;
  // 描き直しだけ。未保存の印（bd.dirty）は付けない（開いただけでファイルを書かない）。
  if (typeof bdRefreshNodesPartial === 'function') bdRefreshNodesPartial(ids, 'reference-id-resolve', { detailPanel: true });
}

// 照会の結果で、番号の無いカードに番号を付ける（メモリ上だけ。ファイルへは次の保存で書く）。
function _bdRefApplyLookup(entries, ids, now) {
  let filled = 0;
  entries.forEach(entry => {
    if (_bdRefOf(entry)) return;
    const id = ids && ids[entry.path];
    if (!BD_REF_ID_RE.test(String(id || ''))) {
      _bdRefLookupMisses.set(entry.path, now);
      return;
    }
    if (!_bdRefEntryCurrent(entry)) return;
    const ref = { id, path: entry.path };
    if (entry.kind === 'link') entry.node.linkRef = ref;
    else entry.node.imgRef = ref;
    filled += 1;
  });
  return filled;
}

function _bdRefMissingEntries(nodes, now, force) {
  const entries = [];
  (nodes || []).forEach(node => _bdRefEntries(node).forEach(entry => {
    if (_bdRefOf(entry)) return;
    const missedAt = _bdRefLookupMisses.get(entry.path);
    if (!force && missedAt && now - missedAt < BD_REF_LOOKUP_RETRY_MS) return;
    entries.push(entry);
  }));
  return entries;
}

// 番号の無いリンク・画像の番号を、通信しない照会1回でまとめて引く
// （デスクトップ版は端末内の写し、Cloud版は一覧・照会で覚えた番号）。
async function bdRefFillMissingIds(nodes, options = {}) {
  const api = _bdRefApi();
  const now = Date.now();
  const entries = api ? _bdRefMissingEntries(nodes, now, !!options.force) : [];
  if (!entries.length) return 0;
  const ids = await api.lookupIds([...new Set(entries.map(entry => entry.path))]);
  return _bdRefApplyLookup(entries, ids, now);
}

// 自動保存の直前に呼ぶ。番号の無いリンク・画像があれば、引き終わるか上限時間が来るまでの Promise を返す。
// 無ければ null（従来どおりすぐ保存する）。
function bdReferenceIdsBeforeAutoSave(state) {
  if (!_bdRefApi() || !state || !Array.isArray(state.nodes)) return null;
  if (!_bdRefMissingEntries(state.nodes, Date.now(), false).length) return null;
  return Promise.race([
    bdRefFillMissingIds(state.nodes).catch(() => 0),
    new Promise(resolve => setTimeout(() => resolve(0), BD_REF_LOOKUP_WAIT_MS)),
  ]);
}

// 番号で今の場所を引き直したパスを、メモリ上のカードへ反映する（リンク・画像・元画像の記録）。
// 保存はしない。次に利用者が保存した時に、今のパスと番号が一緒に書かれる。
function bdRefApplyResolvedPath(node, oldPath, nextPath, id) {
  if (!node || !oldPath || !nextPath || oldPath === nextPath) return false;
  let changed = false;
  if (node.link && bdRefNormalizePath(node.link) === oldPath && (!bdRefRecord(node.linkRef) || node.linkRef.id === id)) {
    node.link = nextPath;
    node.linkRef = { id, path: nextPath };
    changed = true;
  }
  if (node.img && bdRefImagePath(node.img) === oldPath && (!bdRefRecord(node.imgRef) || node.imgRef.id === id)) {
    node.img = bdRefImageWithPath(node.img, nextPath);
    node.imgRef = { id, path: nextPath };
    node._imageLoadError = false;
    delete node._imageLoadErrorAt;
    _bdRefCheckedImages.set(node, node.img);
    changed = true;
  }
  if (changed && node.imageSourcePath && bdRefNormalizePath(node.imageSourcePath) === oldPath) node.imageSourcePath = nextPath;
  return changed;
}

// 番号を先に使って今の場所を引く（resolveRefs を1回）。via が 'id' / 'cache' の時だけ採る。
async function _bdRefResolveEntries(entries, token) {
  const api = _bdRefApi();
  const list = (entries || []).filter(entry => _bdRefOf(entry));
  if (!api || !list.length) return [];
  const results = await api.resolveRefs(list.map(entry => ({ id: _bdRefOf(entry).id, path: entry.path, kind: 'file' })));
  if (token && !_bdRefBoardTokenCurrent(token)) return [];
  const changed = new Set();
  list.forEach((entry, index) => {
    const result = Array.isArray(results) ? results[index] : null;
    if (!result || (result.via !== 'id' && result.via !== 'cache')) return;
    const next = bdRefNormalizePath(result.path);
    const ref = _bdRefOf(entry);
    if (!ref || !next || next === entry.path || !bdRefIsVaultPath(next) || !_bdRefEntryCurrent(entry)) return;
    if (bdRefApplyResolvedPath(entry.node, entry.path, next, ref.id)) changed.add(entry.node.id);
  });
  return [...changed];
}

// ボードを開いて描いた直後に1回。番号の無いカードの番号を引き（通信しない照会）、
// 番号を持つリンク・画像のうち、書かれたパスに無い・別のファイルがあると分かったものを番号で引き直して
// メモリ上だけ今のパスへ直す（_bdRefNeedsResolve。移動で書き換えを省いた参照もここで今の場所になる）。
// Cloud版で番号の場所を覚えていない時は、画像は読込の結果（bdReferenceIdsNoteImageSettled）、リンクは開く時に確かめる。
async function bdReferenceIdsAfterOpen(state) {
  const api = _bdRefApi();
  const token = _bdRefBoardToken();
  if (!api || !token || !state || state !== token.state || !Array.isArray(state.nodes)) return [];
  const entries = [];
  state.nodes.forEach(node => _bdRefEntries(node).forEach(entry => entries.push(entry)));
  if (!entries.length) return [];
  const now = Date.now();
  const ids = await api.lookupIds([...new Set(entries.map(entry => entry.path))]);
  if (!_bdRefBoardTokenCurrent(token)) return [];
  const needs = entries.filter(entry => _bdRefNeedsResolve(_bdRefOf(entry), entry.path, ids && ids[entry.path], false));
  _bdRefApplyLookup(entries, ids, now);
  const changed = await _bdRefResolveEntries(needs, token);
  _bdRefRefreshNodes(changed);
  return changed;
}

// 画像カードの読込が終わった（成功・失敗）時に呼ぶ。短い間をまとめて確かめる。
function bdReferenceIdsNoteImageSettled(node, ok) {
  if (!_bdRefApi() || !node || !node.img || !bdRefImagePath(node.img)) return;
  if (_bdRefCheckedImages.get(node) === node.img) return;
  _bdRefSettledImages.set(node, !!ok);
  clearTimeout(_bdRefSettleTimer);
  _bdRefSettleTimer = setTimeout(() => { bdRefFlushSettledImages(); }, 80);
}

async function bdRefFlushSettledImages() {
  const batch = [..._bdRefSettledImages.entries()];
  _bdRefSettledImages.clear();
  const api = _bdRefApi();
  const token = _bdRefBoardToken();
  if (!api || !token || !Array.isArray(token.state.nodes)) return [];
  const live = new Set(token.state.nodes);
  const entries = [];
  batch.forEach(([node, ok]) => {
    if (!live.has(node)) return;
    _bdRefCheckedImages.set(node, node.img);
    const path = bdRefImagePath(node.img);
    if (path) entries.push({ node, kind: 'img', path, ok });
  });
  if (!entries.length) return [];
  const now = Date.now();
  const ids = await api.lookupIds([...new Set(entries.map(entry => entry.path))]);
  if (!_bdRefBoardTokenCurrent(token)) return [];
  // 番号で引き直すのは、書かれたパスに別のファイルがあると分かった時、読めなかった時、照会が確かで番号が無い時。
  // 読めた画像は通信しない照会で番号が一致すれば確認済み（Cloudは画像の読込で番号を覚える）。
  const needs = entries.filter(entry => _bdRefNeedsResolve(_bdRefOf(entry), entry.path, ids && ids[entry.path], !entry.ok));
  _bdRefApplyLookup(entries, ids, now);
  const changed = await _bdRefResolveEntries(needs, token);
  _bdRefRefreshNodes(changed);
  return changed;
}

// リンク先を開く直前に呼ぶ。カード（またはリンクのパス）に信じられる番号があれば、番号で今の場所を
// 引いてカードを直す。確かめることが無ければ同期で引数をそのまま返し、あれば Promise を返す。
// Promise の結果は、パスで呼ばれた時は今のパス、カードで呼ばれた時はそのカード。
function bdReferenceIdsBeforeFollow(nodeOrPath) {
  if (!_bdRefApi() || !nodeOrPath) return nodeOrPath;
  const byPath = typeof nodeOrPath !== 'object';
  const wanted = byPath ? bdRefNormalizePath(nodeOrPath) : '';
  let node = byPath ? null : nodeOrPath;
  if (byPath) {
    if (!wanted || typeof bd === 'undefined' || !bd || !Array.isArray(bd.nodes)) return nodeOrPath;
    node = bd.nodes.find(item => _bdRefEntries(item).some(entry => entry.path === wanted && _bdRefOf(entry))) || null;
  }
  const entries = _bdRefEntries(node).filter(entry => (!byPath || entry.path === wanted) && _bdRefOf(entry));
  // 開く対象はリンクを優先（リンクの無い画像カードは画像）。
  const entry = entries.find(item => item.kind === 'link') || entries[0];
  // 選択時の確認の直後に開く時など、短い間の同じ確認は繰り返さない（後でまた移動された時は引き直す）。
  const checked = _bdRefFollowChecked.get(node);
  if (!entry || (checked && checked.key === entry.kind + '\n' + entry.path && Date.now() - checked.at < BD_REF_FOLLOW_RECHECK_MS)) return nodeOrPath;
  const token = _bdRefBoardToken();
  return _bdRefResolveEntries([entry], token).then(changed => {
    _bdRefFollowChecked.set(node, {
      key: entry.kind + '\n' + (entry.kind === 'link' ? bdRefNormalizePath(node.link) : bdRefImagePath(node.img)),
      at: Date.now(),
    });
    _bdRefRefreshNodes(changed);
    if (!byPath) return nodeOrPath;
    if (!changed.length) return nodeOrPath;
    return entry.kind === 'link' ? node.link : bdRefImagePath(node.img);
  }, () => nodeOrPath);
}

// --- M-026: ボードの外（ノートへの埋め込み・トピックへの変換）・書き出し・コピーで使う、番号を先にした今のパス ---

function bdRefRecordKey(record) {
  return record ? record.id + '\n' + record.path : '';
}

// 記録 {id, path} の並びについて、番号で引いた今のパスを返す（メモリ上だけ。何も書かない）。
// 通信しない照会1回で、書かれたパスに同じ番号があるものは確かめ済みとし、残りを resolveRefs 1回でまとめて引く。
// options.all: 確かめられないものは全部引く（利用者が選んだ書き出し。Cloud版では分からない番号ごとに照会する）。
// それ以外は _bdRefNeedsResolve と同じ（Cloud版で場所を覚えていないものは引かない。options.failed の記録は読めなかったもの）。
// 戻り値: { paths: Map(bdRefRecordKey → 今のパス。変わらないものは入れない), attempted: Set(番号で引いた記録のキー) }。
async function bdRefResolveRecords(records, options = {}) {
  const paths = new Map();
  const attempted = new Set();
  const api = _bdRefApi();
  const unique = new Map();
  (records || []).forEach(value => {
    const record = bdRefRecord(value);
    if (record) unique.set(bdRefRecordKey(record), record);
  });
  if (!api || !unique.size) return { paths, attempted };
  const items = [...unique.values()];
  let known = {};
  try { known = (await api.lookupIds([...new Set(items.map(item => item.path))])) || {}; } catch (_) { known = {}; }
  const failed = options.failed instanceof Set ? options.failed : null;
  const needs = items.filter(item => {
    const id = known[item.path];
    if (options.all) return id !== item.id;
    return _bdRefNeedsResolve(item, item.path, id, !!failed && failed.has(bdRefRecordKey(item)));
  });
  if (!needs.length) return { paths, attempted };
  needs.forEach(item => attempted.add(bdRefRecordKey(item)));
  let results = [];
  try { results = await api.resolveRefs(needs.map(item => ({ id: item.id, path: item.path, kind: 'file' }))); } catch (_) { results = []; }
  needs.forEach((item, index) => {
    const result = Array.isArray(results) ? results[index] : null;
    if (!result || (result.via !== 'id' && result.via !== 'cache')) return;
    const next = bdRefNormalizePath(result.path);
    if (next && next !== item.path && bdRefIsVaultPath(next)) paths.set(bdRefRecordKey(item), next);
  });
  return { paths, attempted };
}

// すぐにパスが要る時（ドラッグ・トピックへの変換）。記録が今のパスと対で、番号の今の場所が通信せずに分かれば
// （Cloud版が覚えている場所）そのパス、分からなければ書かれたパスを返す。デスクトップ版のボードは開いた時に直している。
function bdRefCurrentPathSync(ref, writtenPath) {
  const record = bdRefTrusted(ref, writtenPath);
  if (!record) return writtenPath;
  const cached = _bdRefCachedPathForId(record.id);
  return cached && cached !== record.path && bdRefIsVaultPath(cached) ? cached : writtenPath;
}

// パスのコピー。番号の今の場所が安く分かる時だけ（デスクトップ版は端末内の写しで通信しない、Cloud版は覚えている場所）
// 今のパスにする（メモリ上のカードも直す）。それ以外は書かれたパス。同期で返すか Promise を返す。
function bdReferenceIdsCheapPath(path) {
  if (!_bdRefApi() || !path || typeof bd === 'undefined' || !bd || !Array.isArray(bd.nodes)) return path;
  const wanted = bdRefNormalizePath(path);
  let found = null;
  bd.nodes.some(node => _bdRefEntries(node).some(entry => {
    if (entry.path !== wanted || !_bdRefOf(entry)) return false;
    if (!found || entry.kind === 'link') found = entry;
    return entry.kind === 'link';
  }));
  if (!found) return path;
  if (_bdRefLookupAuthoritative()) return bdReferenceIdsBeforeFollow(path);
  const ref = _bdRefOf(found);
  const cached = _bdRefCachedPathForId(ref.id);
  if (!cached || cached === wanted || !bdRefIsVaultPath(cached)) return path;
  if (bdRefApplyResolvedPath(found.node, wanted, cached, ref.id)) _bdRefRefreshNodes([found.node.id]);
  return cached;
}

// 書き出し（PNG・HTML）の前に1回。番号を持つ画像カードのうち、書かれたパスに同じ番号があると確かめられないものを
// 番号で引き直し、メモリ上だけ今のパスへ直す（画面外で一度も描いていない画像も書き出しで欠けない）。
// 利用者が選んだ書き出しなので、Cloud版でも分からない番号は照会する（resolveRefs 1回）。上限時間で打ち切る。
function bdReferenceIdsBeforeExport(state) {
  const token = _bdRefBoardToken();
  if (!_bdRefApi() || !token || !state || state !== token.state || !Array.isArray(state.nodes)) return Promise.resolve([]);
  // 照会の間にカードの記録が書き換わっても答えを照らし合わせられるよう、呼んだ時点の記録を控える。
  const records = new Map();
  state.nodes.forEach(node => _bdRefEntries(node).forEach(entry => {
    const ref = entry.kind === 'img' ? _bdRefOf(entry) : null;
    if (ref) records.set(entry, ref);
  }));
  const entries = [...records.keys()];
  if (!entries.length) return Promise.resolve([]);
  const work = bdRefResolveRecords([...records.values()], { all: true }).then(({ paths }) => {
    if (!_bdRefBoardTokenCurrent(token)) return [];
    const changed = new Set();
    entries.forEach(entry => {
      const ref = records.get(entry);
      const next = ref ? paths.get(bdRefRecordKey(ref)) : '';
      if (!next) return;
      if (_bdRefEntryCurrent(entry)) {
        if (bdRefApplyResolvedPath(entry.node, entry.path, next, ref.id)) changed.add(entry.node.id);
      } else if (bdRefImagePath(entry.node.img) === next) {
        // 照会の間に別の経路（読めなかった画像の引き直し等）で同じ場所へ直った。書き出しの写しは古いので返す。
        changed.add(entry.node.id);
      }
    });
    const ids = [...changed];
    _bdRefRefreshNodes(ids);
    return ids;
  }).catch(() => []);
  let timer = 0;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve([]), BD_REF_EXPORT_WAIT_MS); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
