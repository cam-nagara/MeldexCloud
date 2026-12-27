(function (root) {
  'use strict';

  const FORMATS = new Map([
    ['.mbrd', ['board', 'board.md']],
    ['.mnot', ['note', 'note.md']],
    ['.msht', ['sheet', 'sheet.json']],
    ['.mscn', ['scenario', 'scenario.json']],
    ['.mfrm', ['form', 'form.json']],
    ['.mmap', ['map', 'map.json']],
  ]);
  const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
  const MAX_TEXT_BYTES = 64 * 1024 * 1024;
  const MAX_MANIFEST_BYTES = 16 * 1024;
  const MAX_MEMBERS = 4096;
  const MANIFEST = 'manifest.json';
  const imageUrl = /data:image\/(png|jpeg|gif|webp|avif);base64,([A-Za-z0-9+/]+={0,2})/g;
  const imagePath = /attachments\/embedded\/[0-9a-f]{64}\.(png|jpeg|gif|webp|avif)\b/g;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  function formatForPath(path) {
    const extension = /\.[a-z0-9]+$/i.exec(String(path));
    return extension ? FORMATS.get(extension[0].toLowerCase()) : undefined;
  }

  function manifestForPath(path) {
    const format = formatForPath(path);
    if (!format) throw new Error('未対応のMeldex文書形式です');
    const [kind, body] = format;
    return { format: 'meldex-document', version: 1, kind, body };
  }

  function attachmentKeys(names) {
    const keys = new Set();
    for (const name of names) {
      if (typeof name !== 'string' || !name.startsWith('attachments/')) {
        throw new Error('添付の保存先が不正です');
      }
      for (const part of name.split('/').slice(1)) {
        if (!part || /[. ]$/.test(part) || /[\x00-\x1f<>:"/\\|?*]/.test(part)
            || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(part.split('.')[0].replace(/ +$/, ''))
            || encoder.encode(part).length > 255) {
          throw new Error('添付ファイル名が不正です');
        }
      }
      const key = name.normalize('NFC').toLowerCase();
      if (keys.has(key)) throw new Error('添付ファイル名が重複しています');
      keys.add(key);
    }
    for (const key of keys) {
      const parts = key.split('/');
      for (let index = 2; index < parts.length; index += 1) {
        if (keys.has(parts.slice(0, index).join('/'))) {
          throw new Error('添付ファイル名とフォルダ名が衝突しています');
        }
      }
    }
  }

  function encodeBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }

  async function saveEmbeddedImages(content, attachments) {
    const stored = new Map(attachments);
    for (const name of stored.keys()) {
      if (/^attachments\/embedded\/[0-9a-f]{64}\.(?:png|jpeg|gif|webp|avif)$/.test(name)) stored.delete(name);
    }
    const replacements = new Map();
    for (const [source, subtype, encoded] of content.matchAll(imageUrl)) {
      if (replacements.has(source)) continue;
      let binary;
      try { binary = atob(encoded); } catch { continue; }
      if (btoa(binary) !== encoded) continue;
      const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      const name = 'attachments/embedded/' + hash + '.' + subtype;
      stored.set(name, bytes);
      replacements.set(source, name);
    }
    const text = content.replace(imageUrl, source => replacements.get(source) || source);
    for (const [name] of text.matchAll(imagePath)) {
      if (!stored.has(name) && attachments.has(name)) stored.set(name, attachments.get(name));
    }
    return { text, stored };
  }

  async function encode(path, content, attachments = new Map()) {
    const manifest = manifestForPath(path);
    if (typeof content !== 'string' || !(attachments instanceof Map)
        || Array.from(attachments.values()).some(data => !(data instanceof Uint8Array))) {
      throw new Error('文書の本文または添付が不正です');
    }
    let body = encoder.encode(content);
    if (body.length > MAX_TEXT_BYTES) throw new Error('文書の本文が大きすぎます');
    if (manifest.body.endsWith('.md')) {
      const embedded = await saveEmbeddedImages(content, attachments);
      attachments = embedded.stored;
      body = encoder.encode(embedded.text);
    }
    attachmentKeys(attachments.keys());
    const entries = [
      { name: MANIFEST, data: encoder.encode(JSON.stringify(manifest)) },
      { name: manifest.body, data: body },
      ...Array.from(attachments, ([name, data]) => ({ name, data })),
    ];
    if (body.length > MAX_TEXT_BYTES || entries.length > MAX_MEMBERS
        || entries.reduce((sum, entry) => sum + entry.data.length, 0) > MAX_PACKAGE_BYTES) {
      throw new Error('文書のサイズが上限を超えています');
    }
    const bytes = await root.MeldexArchiveZipEngine.buildZip(entries, {
      store: true,
      modified: new Date(1980, 0, 1),
    });
    if (bytes.length > MAX_PACKAGE_BYTES) throw new Error('文書のサイズが上限を超えています');
    return bytes;
  }

  async function decode(path, bytes, { includeAttachments = true, hydrateImages = true } = {}) {
    const expected = manifestForPath(path);
    if (!(bytes instanceof Uint8Array) || bytes.length > MAX_PACKAGE_BYTES) {
      throw new Error('文書のサイズまたはZIPデータが不正です');
    }
    const engine = root.MeldexArchiveZipEngine;
    const { members } = await engine.parseZip(bytes, { strictNames: true });
    const manifestMember = members.get(MANIFEST);
    const bodyMember = members.get(expected.body);
    if (!manifestMember || !bodyMember || manifestMember.size > MAX_MANIFEST_BYTES
        || bodyMember.size > MAX_TEXT_BYTES || members.size > MAX_MEMBERS
        || Array.from(members.values()).reduce((sum, member) => sum + member.size, 0) > MAX_PACKAGE_BYTES) {
      throw new Error('文書の本文または設定が不正です');
    }
    members.delete(MANIFEST);
    members.delete(expected.body);
    attachmentKeys(members.keys());
    const manifest = JSON.parse(decoder.decode(await engine.extractMember(bytes, manifestMember)));
    if (!manifest || Object.keys(manifest).length !== Object.keys(expected).length
        || Object.entries(expected).some(([key, value]) => manifest[key] !== value)) {
      throw new Error('文書の種類や形式バージョンが一致しません');
    }
    let content = decoder.decode(await engine.extractMember(bytes, bodyMember));
    const attachments = new Map();
    if (includeAttachments) {
      for (const [name, member] of members) {
        attachments.set(name, await engine.extractMember(bytes, member));
      }
    }
    if (hydrateImages && expected.body.endsWith('.md')) {
      const images = new Map();
      let hydratedSize = bodyMember.size;
      for (const [name, subtype] of content.matchAll(imagePath)) {
        if (!members.has(name)) continue;
        hydratedSize += 4 * Math.ceil(members.get(name).size / 3) + 32;
        if (hydratedSize > MAX_TEXT_BYTES) throw new Error('編集中に展開する本文のサイズが上限を超えています');
        if (!images.has(name)) {
          const data = attachments.get(name) || await engine.extractMember(bytes, members.get(name));
          images.set(name, 'data:image/' + subtype + ';base64,' + encodeBase64(data));
        }
      }
      content = content.replace(imagePath, name => images.get(name) || name);
    }
    return { content, attachments };
  }

  function browseTypeForPath(path) {
    const kind = formatForPath(path)?.[0];
    if (kind === 'board') return 'board';
    if (kind === 'note') return 'page';
    if (kind === 'scenario') return 'scriptnote';
    if (kind === 'map') return 'map';
    if (kind === 'form') return 'form-app';
    return kind ? 'archive' : '';
  }

  async function readText(provider, path) {
    if (!formatForPath(path)) return provider.readText(path);
    const handle = await provider.getFileHandle(path, { create: false });
    const file = await handle.getFile();
    const { content } = await decode(path, new Uint8Array(await file.arrayBuffer()), { includeAttachments: false });
    return content;
  }

  function rewriteReferences(content, references, isJson) {
    if (isJson) {
      const replace = value => {
        if (typeof value === 'string') return references.get(value) || value;
        if (Array.isArray(value)) return value.map(replace);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]));
        return value;
      };
      return JSON.stringify(replace(JSON.parse(content)), null, 2);
    }
    const patterns = [
      /(\]\(\s*<?)([^\s)>]+)(?=>?(?:\s|\)))/g,
      /(\b(?:src|href|poster)\s*=\s*["'])([^"']+)(?=["'])/gi,
      /(\burl\(\s*["']?)([^"')]+)(?=["')]?\s*\))/gi,
      /(^# \[img\])([^\r\n]+)/gm,
      /(!\[[^\]]*?\|path=)([^\]|\r\n]+)(?=[|\]]|$)/g,
      /(^\s*[\w-]*(?:path|src|href|image|media|asset|attachment|background)[\w-]*\s*:\s*["']?)([^"\r\n']+)(?=["'\r\n]|$)/gmi,
    ];
    for (const pattern of patterns) {
      content = content.replace(pattern, (_match, prefix, value) => prefix + (references.get(value) || value));
    }
    return content;
  }

  async function encodePortable(path, document, annotations, references, readAsset) {
    const expected = manifestForPath(path);
    if (!Array.isArray(annotations) || !Array.isArray(references)) throw new Error('文書の参照またはアノテートを確認できません');
    const attachments = new Map(document.attachments);
    const previousRows = name => {
      const bytes = attachments.get(name);
      if (!bytes) return [];
      const rows = JSON.parse(decoder.decode(bytes));
      if (!Array.isArray(rows)) throw new Error('ZIPに同梱された一覧を確認できません');
      return rows;
    };
    const members = previousRows('attachments/references.json').filter(row =>
      typeof row?.source === 'string' && typeof row?.member === 'string' && attachments.has(row.member));
    const replacements = new Map();
    const usedSources = new Set(members.map(row => row.source));
    let bytesUsed = Array.from(attachments.values()).reduce((total, bytes) => total + bytes.length, 0);
    for (const reference of references) {
      const source = String(reference.path || '');
      if (!source || usedSources.has(source)) continue;
      if (/^(?:https?:|data:|blob:)/i.test(source)
          || source.replace(/\\/g, '/').split('/').some(segment => /^(?:\.|_meldex$|_trash$|_versions$|_backup$|_system$)/i.test(segment))) continue;
      if (Number(reference.size) > MAX_PACKAGE_BYTES - bytesUsed) throw new Error('持ち出すファイルの合計が上限を超えています');
      const leaf = String(reference.name || source.split(/[\\/]/).pop()).normalize('NFC').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_');
      const safeLeaf = Array.from(leaf).slice(0, 55).join('').replace(/[. ]+$/, '') || 'file';
      let number = members.length + 1;
      let member;
      do { member = 'attachments/references/' + number++ + '-' + safeLeaf; } while (attachments.has(member));
      const data = await readAsset(source);
      if (!(data instanceof Uint8Array)) throw new Error('参照ファイルを読み込めません: ' + safeLeaf);
      bytesUsed += data.length;
      if (bytesUsed > MAX_PACKAGE_BYTES) throw new Error('持ち出すファイルの合計が上限を超えています');
      attachments.set(member, data);
      usedSources.add(source);
      const tokens = Array.isArray(reference.reference_tokens) ? reference.reference_tokens : [];
      for (const token of [source, ...tokens]) replacements.set(token, member);
      members.push({ source, member });
    }
    const annotationRows = new Map(previousRows('attachments/annotations.json').map(row => [row.id, row]));
    for (const row of annotations) annotationRows.set(row.id, row);
    attachments.set('attachments/annotations.json', encoder.encode(JSON.stringify([...annotationRows.values()], null, 2)));
    attachments.set('attachments/references.json', encoder.encode(JSON.stringify(members, null, 2)));
    return encode(path, rewriteReferences(document.content, replacements, expected.body.endsWith('.json')), attachments);
  }

  function sheetContent(metadata, pivot) {
    const fields = ['type', 'schema_version', 'property_types', 'property_ids', 'property_layout',
      'property_layout_templates', 'view_config', 'calendar_mapping', 'validation', 'validation_rules',
      'computed_props', 'note_template'];
    const settings = Object.fromEntries(fields.filter(key => Object.hasOwn(metadata, key)).map(key => [key, metadata[key]]));
    return JSON.stringify({ metadata: settings, pivot });
  }

  root.MeldexDocumentPackage = Object.freeze({ formatForPath, browseTypeForPath, encode, decode, readText, encodePortable, sheetContent });
})(typeof window !== 'undefined' ? window : globalThis);
