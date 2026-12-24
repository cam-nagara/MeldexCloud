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
  'numbering', 'xmind', 'statusDefs', 'groups', 'cardStyles', 'lineStyles',
  'depthStyles', 'boardUi', 'connections', 'llmSemantics', 'tails', 'topicRefs',
  'topicViewDocument', 'boardTextFormats',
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

// プレーン本文を正本にする。装飾は同じ文字列内の UTF-16 半開区間だけを持ち、
// HTML・CSS・イベント属性はファイルから取り込まない。
const BD_TEXT_BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'callout']);
const BD_TEXT_INLINE = new Set(['b', 'i', 'u', 's', 'a', 'color', 'bg']);

function bdTextSafeValue(kind, value) {
  if (typeof value !== 'string') return false;
  if (kind === 'a') {
    if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(value) || /[\s\u0000-\u001f\u007f-\u009f<>"'\\]/.test(value)) return false;
    try { return !!new URL(value).protocol; } catch { return false; }
  }
  return /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)
    || /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(value);
}

function bdTextBoundary(text, offset) {
  return !(/[\ud800-\udbff]/.test(text[offset - 1]) && /[\udc00-\udfff]/.test(text[offset]));
}

function bdValidTextFormat(format, text) {
  if (format?.v !== 1 || !text || typeof text !== 'string' || format.text !== text
      || !Array.isArray(format.runs) || !format.runs.length || format.runs.length > text.length * 8) return false;
  const ends = new Map();
  for (const run of format.runs) {
    if (!Array.isArray(run)) return false;
    const [start, end, kind, value] = run;
    const block = BD_TEXT_BLOCKS.has(kind), slot = block ? 'block' : kind;
    if (!block && !BD_TEXT_INLINE.has(kind)) return false;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start
        || end > text.length || !bdTextBoundary(text, start) || !bdTextBoundary(text, end)
        || start < (ends.get(slot) || 0)) return false;
    if (block && ((start && text[start - 1] !== '\n') || (end < text.length && text[end] !== '\n'))) return false;
    if (kind === 'a' || kind === 'color' || kind === 'bg') {
      if (run.length !== 4 || !bdTextSafeValue(kind, value)) return false;
    } else if (run.length !== 3) return false;
    ends.set(slot, end);
  }
  return true;
}

// 検索時は元の本文で確定した全一致位置を使う。通常の本文変更では
// 共通の先頭・末尾を調べるが、サロゲートペアの途中を境界にしない。
function bdRebaseTextFormat(format, before, text, edits) {
  if (!bdValidTextFormat(format, before) || !text) return null;
  if (text === before) return format;
  if (!edits) {
    let start = 0, end = before.length, next = text.length;
    while (start < end && before[start] === text[start]) start++;
    if (!bdTextBoundary(before, start) || !bdTextBoundary(text, start)) start--;
    while (end > start && next > start && before[end - 1] === text[next - 1]) { end--; next--; }
    if (!bdTextBoundary(before, end) || !bdTextBoundary(text, next)) { end++; next++; }
    edits = { starts: [start], removed: end - start, inserted: next - start };
  }
  const { starts, removed, inserted } = edits;
  const delta = inserted - removed;
  // 置換のたびに全文を作り直さず、元の各端点までの増減だけを集計する。
  // 色やリンクの境界をまたぐ場合、置換文字には片側だけの装飾を引き継がない。
  function translate(offset, left) {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const end = starts[mid] + removed;
      if (end < offset || (end === offset && (removed || left))) lo = mid + 1;
      else hi = mid;
    }
    const start = starts[lo];
    if (offset > start) return start + lo * delta + (left ? inserted : 0);
    return offset + lo * delta;
  }
  const runs = [];
  for (const [a, b, ...style] of format.runs) {
    const left = translate(a, true), right = translate(b, false);
    if (right <= left) continue;
    if (BD_TEXT_BLOCKS.has(style[0]) && ((left && text[left - 1] !== '\n')
        || (right < text.length && text[right] !== '\n'))) continue;
    runs.push([left, right, ...style]);
  }
  const result = { v: 1, text, runs };
  return bdValidTextFormat(result, text) ? result : null;
}

function bdReadTextEdit(editor) {
  if (!editor.querySelector?.('b,strong,i,em,s,strike,del,u,a[href],font[color],[style],p,h1,h2,h3,ul,ol,.callout-block')) {
    return { text: editor.innerText.trim(), format: null };
  }
  let raw = '', afterBlock = false;
  const spans = [], styles = new Map();
  function append(value) {
    if (!value) return;
    if (afterBlock && raw && !raw.endsWith('\n')) raw += '\n';
    afterBlock = false;
    const from = raw.length;
    raw += value;
    if (styles.size) spans.push([from, raw.length, new Map(styles)]);
  }
  function visit(el) {
    if (el.nodeType === 3) { append(el.nodeValue); return; }
    if (el.nodeType !== 1) return;
    const tag = el.localName;
    if (tag === 'br') {
      if (el.parentElement !== editor && el.parentElement?.childNodes.length === 1 && afterBlock) {
        if (raw && !raw.endsWith('\n')) raw += '\n';
        // <li><br></li> のような空段落も、前後と同じブロックなら連結する。
        if (styles.has('block')) spans.push([raw.length, raw.length, new Map([['block', styles.get('block')]])]);
        raw += '\n';
        afterBlock = false;
      } else append('\n');
      return;
    }
    if (['script', 'style', 'template', 'noscript'].includes(tag)) return;
    const block = el.classList.contains('callout-block') ? 'callout'
      : tag === 'li' ? (el.parentElement?.localName === 'ol' ? 'ol' : 'ul')
      : ['p', 'h1', 'h2', 'h3'].includes(tag) ? tag : '';
    const boundary = !!block || tag === 'div';
    if (boundary) afterBlock = true;
    const saved = new Map(styles);
    if (block && !styles.has('block')) styles.set('block', block);
    const css = el.style;
    if (tag === 'b' || tag === 'strong' || css.fontWeight === 'bold' || Number(css.fontWeight) >= 600) styles.set('b', true);
    if (tag === 'i' || tag === 'em' || css.fontStyle === 'italic') styles.set('i', true);
    const decoration = css.textDecorationLine || css.textDecoration || '';
    if (tag === 'u' || decoration.includes('underline')) styles.set('u', true);
    if (['s', 'strike', 'del'].includes(tag) || decoration.includes('line-through')) styles.set('s', true);
    const color = css.color || (tag === 'font' && el.getAttribute('color'));
    if (color && bdTextSafeValue('color', color)) styles.set('color', color);
    if (css.backgroundColor && bdTextSafeValue('bg', css.backgroundColor)) styles.set('bg', css.backgroundColor);
    if (tag === 'a' && bdTextSafeValue('a', el.getAttribute('href'))) styles.set('a', el.getAttribute('href'));
    for (const child of el.childNodes) visit(child);
    styles.clear();
    saved.forEach((value, key) => styles.set(key, value));
    if (boundary) afterBlock = true;
  }
  for (const child of editor.childNodes) visit(child);
  const text = raw.trim(), offset = raw.length - raw.trimStart().length;
  const runs = [], last = new Map();
  let pendingBlock = null;
  for (const [a, b, traits] of spans) {
    const start = Math.max(0, a - offset);
    for (const [slot, value] of traits) {
      const kind = slot === 'block' ? value : slot;
      let end = Math.min(text.length, b - offset);
      const previous = last.get(kind);
      // 末尾の br は次の段落との境界。区切りを次の段落の先頭まで延ばさない。
      if (slot === 'block' && text[end - 1] === '\n' && text[end] !== '\n') end--;
      const sameBlock = slot === 'block' && previous && previous[1] + 1 === start
        && text[start - 1] === '\n';
      // 先頭の空段落は同種の本文が直後に続いた場合だけ、その区間に含める。
      // 通常の空行や別種の段落をまたがず、空行だけの区間は生成しない。
      const followsEmpty = slot === 'block' && pendingBlock?.kind === kind && pendingBlock.next === start;
      const from = followsEmpty ? pendingBlock.start : start;
      if (slot === 'block' && start === end && text[start] === '\n' && !sameBlock) {
        pendingBlock = { kind, start: from, next: start + 1 };
        continue;
      }
      if (slot === 'block') pendingBlock = null;
      if (start >= end && !(sameBlock && start === end && text[start] === '\n')) continue;
      if (previous && (previous[1] === start || sameBlock)
          && (previous[3] ?? true) === (slot === 'block' ? true : value)) {
        previous[1] = end;
      } else {
        const run = value === true || slot === 'block' ? [from, end, kind] : [start, end, kind, value];
        runs.push(run);
        last.set(kind, run);
      }
    }
  }
  const format = { v: 1, text, runs };
  return { text, format: bdValidTextFormat(format, text) ? format : null };
}

function bdFormattedTextHtml(node, options = {}) {
  const format = node?.textFormat;
  if (!format || !bdValidTextFormat(format, node.text)) return null;
  const escape = globalThis.MeldexEscape?.html;
  if (!escape) return null;
  const source = options.firstLineOnly ? node.text.split('\n', 1)[0] : node.text;
  if (!source) return null;
  const starts = new Map(), stops = new Map(), ranges = new Set([0, source.length]);
  const at = (map, pos, key, value) => {
    ranges.add(pos);
    if (!map.has(pos)) map.set(pos, new Map());
    map.get(pos).set(key, value);
  };
  const add = (a, b, key, value) => {
    if (a >= source.length) return;
    at(starts, a, key, value);
    at(stops, Math.min(b, source.length), key, null);
  };
  let blocks = false;
  for (const [start, end, kind, value] of format.runs) {
    if (BD_TEXT_BLOCKS.has(kind)) {
      blocks = true;
      add(start, end, 'block', kind);
    } else add(start, end, kind, value || true);
  }
  if (options.query && typeof _bdFindOccurrences === 'function') {
    _bdFindOccurrences(source, options.query).forEach((pos, index) => {
      add(pos, pos + options.query.length, 'mark', index);
    });
  }
  if (blocks || options.accent) {
    for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) {
      ranges.add(i);
      ranges.add(i + 1);
    }
  }
  const points = [...ranges].sort((a,b) => a - b);
  const active = new Map();
  let html = '', line = '', block = '', list = '', first = true, mark = null;
  const closeMark = () => {
    if (mark !== null) line += '</mark>';
    mark = null;
  };
  function flush(last) {
    closeMark();
    if (first && options.prefix) line = escape(options.prefix) + line;
    const group = block === 'ul' || block === 'ol' ? block : '';
    if (block && !line) line = '<br>';
    if (group && first && options.accent) {
      line = '<' + group + '><li>' + line + '</li></' + group + '>';
    } else if (list !== group) {
      if (list) html += '</' + list + '>';
      if (group) html += '<' + group + '>';
      list = group;
    }
    if (group) {
      if (list) line = '<li>' + line + '</li>';
    }
    else if (block === 'callout') line = '<div class="callout-block">' + line + '</div>';
    else if (block) line = '<' + block + '>' + line + '</' + block + '>';
    else if (blocks) line = '<div>' + (line || '<br>') + '</div>';
    if (options.accent) {
      html += first ? '<span class="bd-text-title">' + line + '</span>' : line;
      if (first && !last) html += '<span class="bd-text-body">';
      else if (!last && !blocks) html += '<br>';
    } else html += line + (!last && !blocks ? '<br>' : '');
    if (last && list) html += '</' + list + '>';
    if (last && options.accent && !first) html += '</span>';
    line = block = '';
    first = false;
  }
  for (let j = 0; j < points.length - 1; j++) {
    const pos = points[j];
    // 改行位置で終わるブロックの末尾の空行も、閉じる前の書式で描画する。
    const endingBlock = active.get('block');
    stops.get(pos)?.forEach((_, key) => active.delete(key));
    starts.get(pos)?.forEach((value, key) => active.set(key, value));
    if ((blocks || options.accent) && source[pos] === '\n') {
      if (!line) block = active.get('block') || endingBlock || '';
      flush(false);
      continue;
    }
    block = active.get('block') || '';
    const match = active.get('mark') ?? null;
    if (match !== mark) {
      closeMark();
      mark = match;
      if (match !== null) line += '<mark class="bd-find-hl' + (match === options.occurrence ? ' bd-find-hl-current' : '') + '">';
    }
    let segment = escape(source.slice(pos, points[j + 1])).replace(/\n/g, '<br>');
    for (const tag of ['b', 'i', 'u', 's']) {
      if (active.has(tag)) segment = '<' + tag + '>' + segment + '</' + tag + '>';
    }
    if (active.has('color')) segment = '<span style="color:' + active.get('color') + '">' + segment + '</span>';
    if (active.has('bg')) segment = '<span style="background-color:' + active.get('bg') + '">' + segment + '</span>';
    if (active.has('a')) segment = '<a href="' + escape(active.get('a')) + '" rel="noopener noreferrer">' + segment + '</a>';
    line += segment;
  }
  flush(true);
  return html;
}
