        color: body?.color || '#569cd6',
        location: event.location || '',
        url: event.url || '',
        description: event.description || '',
        recurrence: event.recurrence || '',
        alert_minutes: Number.isFinite(Number(event.alert_minutes)) ? Number(event.alert_minutes) : -1,
        calendar_id: body?.calendar_id || 'default',
        creator: body?.creator || body?.user || '',
        members: [],
      };
      if (found) {
        const next = await _calendarDbUpdate(provider, found.name, payload);
        Object.assign(found, payload, { name: next.name, path: next.path });
        updated += 1;
      } else {
        const created = await _calendarDbCreate(provider, payload);
        existing.push({ ...payload, name: created.name, path: created.path });
        imported += 1;
      }
    }
    return { ok: true, imported, updated };
  }

  function _sheetImportCellText(value) {
    if (value == null) return '';
    const num = Number(value);
    if (typeof value === 'number' && Number.isInteger(num)) return String(num);
    return String(value).trim();
  }

  function _sheetImportPropertyName(value) {
    return _sheetImportCellText(value).replace(/\s+/g, ' ').trim();
  }

  function _sheetImportHeaders(rawHeaders) {
    const headers = [];
    const seen = new Map();
    (rawHeaders || []).forEach((raw, index) => {
      const base = _sheetImportPropertyName(raw) || (index === 0 ? 'Name' : '列' + (index + 1));
      const count = seen.get(base) || 0;
      seen.set(base, count + 1);
      headers.push(count ? base + '_' + (count + 1) : base);
    });
    return headers;
  }

  function _sheetImportDateSpec(header, values) {
    const headerText = _sheetImportCellText(header).toLowerCase();
    const texts = (values || []).map(_sheetImportCellText).filter(Boolean);
    if (!texts.length) return null;
    const dateLike = texts.filter(text => (
      /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text)
      || /^\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text)
    ));
    const headerSuggestsDate = /date|time|start|end|due|期限|日付|日時|開始|終了|時刻/.test(headerText);
    if (!dateLike.length || (!headerSuggestsDate && dateLike.length < texts.length)) return null;
    return {
      type: 'date',
      withTime: dateLike.some(text => /\d{1,2}:\d{2}/.test(text)),
      range: texts.some(text => /(?:\s+-\s+|〜|~)/.test(text)),
    };
  }

  function _sheetImportPropertySpecs(rawHeaders, headers, rows) {
    const specs = {};
    headers.slice(1).forEach((propName, offset) => {
      const index = offset + 1;
      const spec = _sheetImportDateSpec(rawHeaders?.[index], (rows || []).map(row => row?.[index]));
      if (spec) specs[propName] = spec;
    });
    return specs;
  }

  async function _mergeSheetImportPropertyTypes(provider, dbPath, specs) {
    if (!specs || !Object.keys(specs).length) return;
    const notePath = await _folderNotePath(provider, dbPath);
    if (!notePath) return;
    await _requireUnlocked(provider, notePath, { action: 'import-csv-metadata' });
    const parsed = await _readFrontmatterFile(provider, notePath);
    const frontmatter = { ...(parsed.frontmatter || {}) };
    const propertyTypes = frontmatter.property_types && typeof frontmatter.property_types === 'object' ? { ...frontmatter.property_types } : {};
    const productionSheet = _isProductionManagementSheetMetadataPath(dbPath);
    let changed = false;
    Object.entries(specs).forEach(([propName, spec]) => {
      const current = propertyTypes[propName] && typeof propertyTypes[propName] === 'object' ? { ...propertyTypes[propName] } : null;
      if (!current) {
        propertyTypes[propName] = { ...spec };
        changed = true;
        return;
      }
      // 制作管理の既存列はCSVの推測型で上書き・拡張しない。新規カスタム列だけ追加できる。
      if (productionSheet) return;
      if (current.type !== 'date') return;
      ['withTime', 'range'].forEach(key => {
        if (spec[key] && !current[key]) {
          current[key] = true;
          changed = true;
        }
      });
      propertyTypes[propName] = current;
    });
    if (!changed) return;
    frontmatter.property_types = propertyTypes;
    await _writeFrontmatterFile(provider, notePath, frontmatter, parsed.body || '');
  }

  function _parseImportCsv(text) {
    if (window.MeldexCsv) return window.MeldexCsv.parse(text).rows;
    const normalized = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let cell = '';
    let inQuote = false;
    let sawCell = false;
    for (let i = 0; i < normalized.length; i += 1) {
      const ch = normalized[i];
      if (inQuote) {
        if (ch === '"' && normalized[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else if (ch === '"') {
          inQuote = false;
        } else {
          cell += ch;
        }
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        sawCell = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
        sawCell = true;
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && normalized[i + 1] === '\n') i += 1;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        sawCell = false;
      } else {
        cell += ch;
        sawCell = true;
      }
    }
    if (sawCell || cell || row.length) {
      row.push(cell);
      rows.push(row);
    }
    return rows;
  }

  async function _readImportCsvText(provider, path) {
    if (typeof provider.downloadAsFile === 'function') {
      const file = await provider.downloadAsFile(path);
      const bytes = await file.arrayBuffer();
      const view = new Uint8Array(bytes);
      const bom = view.length >= 3 && view[0] === 0xEF && view[1] === 0xBB && view[2] === 0xBF;
      try {
        return {
          text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
          encoding: bom ? 'utf-8-bom' : 'utf-8',
          bom,
        };
      } catch {
        return {
          text: new TextDecoder('shift_jis', { fatal: true }).decode(bytes),
          encoding: 'cp932',
          bom: false,
        };
      }
    }
    const text = await provider.readText(path);
    return { text, encoding: 'utf-8', bom: String(text || '').charCodeAt(0) === 0xFEFF };
  }

  function _csvImportSpecs(body, rows) {
    const hasHeader = body?.has_header !== false && body?.hasHeader !== false;
    const columnCount = rows.reduce((max, row) => Math.max(max, row?.length || 0), 0);
    if (!columnCount) throw new Error('CSVに列がありません');
    const baseHeaders = hasHeader ? rows[0] || [] : [];
    const headers = window.MeldexCsv
      ? window.MeldexCsv.uniqueHeaders(Array.from({ length: columnCount }, (_, index) => baseHeaders[index] || `列${index + 1}`))
      : _sheetImportHeaders(baseHeaders);
    let renamedHeaders = headers.reduce((count, name, index) => (
      name !== String(baseHeaders[index] ?? '').trim() ? count + 1 : count
    ), 0);
    const start = hasHeader ? 1 : 0;
    const supplied = Array.isArray(body?.columns) ? body.columns : [];
    const columns = headers.map((header, index) => {
      const inferred = window.MeldexCsv
        ? window.MeldexCsv.inferColumn(rows.slice(start).map(row => row?.[index] ?? ''))
        : { type: 'text', formula: '', warning: '' };
      const configured = supplied[index] && typeof supplied[index] === 'object' ? supplied[index] : {};
      const type = String(configured.type || inferred.type || 'text');
      const formula = String(configured.formula || inferred.formula || '');
      const name = String(configured.name || header).trim() || header;
      if (!['text', 'number', 'formula'].includes(type)) throw new Error(`未対応の列タイプです: ${type}`);
      if (type === 'formula' && (!window.MeldexCsv || !window.MeldexCsv.isMeldexFormula(formula))) {
        throw new Error(`列「${name}」のMeldex数式が正しくありません`);
      }
      if (type === 'number' && window.MeldexCsv) {
        const invalid = rows.slice(start).find(row => String(row?.[index] ?? '').trim() && !window.MeldexCsv.isSafeNumber(row?.[index]));
        if (invalid) throw new Error(`列「${name}」に数値でない値があります`);
      }
      return { name, type, formula, warning: String(configured.warning || inferred.warning || '') };
    });
    const uniqueNames = window.MeldexCsv
      ? window.MeldexCsv.uniqueHeaders(columns.map(column => column.name))
      : _sheetImportHeaders(columns.map(column => column.name));
    columns.forEach((column, index) => {
      if (column.name !== uniqueNames[index]) renamedHeaders += 1;
      column.name = uniqueNames[index];
    });
    const itemColumn = Number(body?.item_name_column ?? body?.itemNameColumn ?? 0);
    if (!Number.isInteger(itemColumn) || itemColumn < 0 || itemColumn >= columns.length) {
      throw new Error('項目名に使う列が範囲外です');
    }
    const records = [];
    const names = new Set();
    let completed = 0;
    let renamed = 0;
    rows.slice(start).forEach((row, offset) => {
      const rawName = String(row?.[itemColumn] ?? '').trim();
      const baseName = rawName || `行 ${offset + 1}`;
      if (!rawName) completed += 1;
      let name = baseName;
      let suffix = 2;
      while (names.has(name)) {
        name = `${baseName} ${suffix}`;
        suffix += 1;
      }
      if (name !== baseName) renamed += 1;
      names.add(name);
      const properties = {};
      columns.forEach((column, index) => {
        if (index === itemColumn || column.type === 'formula') return;
        const value = String(row?.[index] ?? '');
        if (!value) return;
        properties[column.name] = [{ value, status: '採用', note: '', created: _nowIso() }];
      });
      records.push({ name, properties });
    });
    return {
      columns,
      records,
      itemColumn,
      completed,
      renamed,
      renamedHeaders,
      warnings: columns.map(column => column.warning).filter(Boolean),
    };
  }

  async function _setCsvImportPropertyTypes(provider, dbPath, specs, append) {
    const notePath = await _folderNotePath(provider, dbPath);
    if (!notePath) throw new Error('シート定義を作成できませんでした');
    const parsed = await _readFrontmatterFile(provider, notePath);
    const frontmatter = { ...(parsed.frontmatter || {}) };
    const current = frontmatter.property_types && typeof frontmatter.property_types === 'object'
      ? { ...frontmatter.property_types }
      : {};
    const incoming = {};
    specs.columns.forEach((column, index) => {
      if (index === specs.itemColumn) return;
      incoming[column.name] = column.type === 'formula'
        ? { type: 'formula', formula: column.formula }
        : { type: column.type };
    });
    if (append) {
      const conflicts = Object.entries(incoming).filter(([name, spec]) => {
        const existing = current[name];
        return existing && (String(existing.type || 'text') !== spec.type
          || (spec.type === 'formula' && String(existing.formula || '') !== spec.formula));
      });
      if (conflicts.length) throw new Error(`列タイプが一致しません: ${conflicts.map(([name]) => name).join('、')}`);
    }
    frontmatter.property_types = { ...current, ...incoming };
    await _writeFrontmatterFile(provider, notePath, frontmatter, parsed.body || '');
  }

  async function _importCsvToDb(provider, body) {
    const csvPath = _normalizeFolderPath(body?.csv_path || body?.csvPath || '');
    let content = body?.content;
    let encoding = String(body?.encoding || '');
    let bom = body?.bom;
    if (content == null) {
      if (!csvPath) throw new Error('csv_path または content が必要です');
      const csvEntry = await _resolveEntryHandle(provider, csvPath);
      if (!csvEntry || csvEntry.kind !== 'file') throw new Error('CSV not found');
      const expectedEtag = String(body?.if_match_etag || body?.ifMatchEtag || '').trim();
      if (expectedEtag) {
        const currentEtag = await _fileEtag(provider, csvPath, csvEntry);
        if (!currentEtag || currentEtag !== expectedEtag) _throwEtagConflict(csvPath, expectedEtag, currentEtag);
      }
      const read = await _readImportCsvText(provider, csvPath);
      content = read.text;
      encoding = encoding || read.encoding;
      if (bom == null) bom = read.bom;
    }
    if (typeof content !== 'string') throw new Error('content must be text');
    const parsed = window.MeldexCsv
      ? window.MeldexCsv.parse(content, { delimiter: body?.delimiter || '', encoding, bom })
      : { rows: _parseImportCsv(content), dialect: { delimiter: ',', newline: '\n', encoding } };
    if (!parsed.rows.length) throw new Error('CSVに行がありません');
    const specs = _csvImportSpecs(body || {}, parsed.rows);
    const explicit = ['mode', 'has_header', 'hasHeader', 'item_name_column', 'itemNameColumn', 'columns', 'sheet_name']
      .some(key => Object.prototype.hasOwnProperty.call(body || {}, key));
    const mode = String(body?.mode || (explicit ? 'create' : 'append')).toLowerCase();
    if (!['create', 'append'].includes(mode)) throw new Error('mode は create または append を指定してください');
    let dbPath = _normalizeFolderPath(body?.db_path || body?.dbPath || '');
    if (!dbPath) {
      const parent = _normalizeFolderPath(body?.destination_parent || '');
      const stem = String(body?.filename || 'CSV').replace(/\.[^.]+$/, '') || 'CSV';
      dbPath = _joinPath(parent, _safeFileStem(stem, 'CSV'));
    }
    if (!dbPath) throw new Error('保存先が必要です');
    let targetPath = dbPath;
    const targetExists = await _pathExists(provider, targetPath);
    const legacyCreate = !explicit && mode === 'append' && !targetExists;
    if (mode === 'append' && !targetExists && !legacyCreate) throw new Error('追加先シートが見つかりません');
    if (mode === 'create' && targetExists) {
      const unique = await _uniqueName(provider, _dirname(targetPath), _basename(targetPath), '');
      targetPath = _joinPath(_dirname(targetPath), unique);
    }
    await _requireUnlocked(provider, targetPath, { action: 'import-csv' });

    const importedPropertyNames = specs.columns
      .filter((_column, index) => index !== specs.itemColumn)
      .map(column => column.name);
    _rejectProductionReservedLegacyProperties(targetPath, importedPropertyNames);
    // インポート・機能生成ファイル保護計画 Phase 3 / 承認済みバックログ完了計画 Track A-1:
    // 取得列（Xブックマーク・Web Clipper・エクスポート等の source 付き列）へのCSV上書きは
    // Cloud側でも拒否する（Desktop の meldex_api_file_content.py と同じ契約）。
    // 取込先が未作成なら取得列そのものが存在しないため素通りする。
    await _rejectImportLockedPropertyEdit(provider, targetPath, importedPropertyNames);
    const legacyDateSpecs = explicit
      ? null
      : _sheetImportPropertySpecs(parsed.rows[0] || [], _sheetImportHeaders(parsed.rows[0] || []), parsed.rows.slice(1));

    const importInto = async (path, category) => {
      await _ensureFolderNote(provider, path, 'settings-db');
      if (legacyDateSpecs) await _mergeSheetImportPropertyTypes(provider, path, legacyDateSpecs);
      else await _setCsvImportPropertyTypes(provider, path, specs, mode === 'append');
      for (const record of specs.records) {
        await _createEntity(provider, {
          parent_path: path,
          category,
          name: record.name,
          properties: record.properties,
          source: 'csv-import',
          user: body?.user || 'anonymous',
        });
      }
    };

    // 取込先が存在しない場合（append指定の暗黙作成 legacyCreate を含む）は、既存フォルダの
    // コピー・バックアップを前提とする追記経路を使えないため、新規作成経路で取り込む。
    if (mode === 'create' || !targetExists) {
      const tempPath = _joinPath(_dirname(targetPath), `.${_basename(targetPath)}.meldex-import-${_randomId('')}`);
      try {
        await importInto(tempPath, _basename(targetPath));
        await provider.movePath(tempPath, targetPath);
      } catch (error) {
        await provider.deletePath(tempPath).catch(() => {});
        throw error;
      }
    } else {
      const tempPath = _joinPath(_dirname(targetPath), `.${_basename(targetPath)}.meldex-import-${_randomId('')}`);
      const backupPath = _joinPath(_dirname(targetPath), `.${_basename(targetPath)}.meldex-backup-${_randomId('')}`);
      let originalMoved = false;
      try {
        await provider.copyPath(targetPath, tempPath);
        await importInto(tempPath, _basename(targetPath));
        await provider.movePath(targetPath, backupPath);
        originalMoved = true;
        try {
          await provider.movePath(tempPath, targetPath);
        } catch (error) {
          await provider.movePath(backupPath, targetPath);
          originalMoved = false;
          throw error;
        }
        await provider.deletePath(backupPath).catch(() => {});
        originalMoved = false;
      } catch (error) {
        await provider.deletePath(tempPath).catch(() => {});
        if (originalMoved) {
          await provider.deletePath(targetPath).catch(() => {});
          await provider.movePath(backupPath, targetPath).catch(() => {});
        }
        throw error;
      }
    }
    return {
      ok: true,
      path: targetPath,
      count: specs.records.length,
      imported_count: specs.records.length,
      completed_name_count: specs.completed,
      renamed_count: specs.renamed + specs.renamedHeaders,
      warnings: specs.warnings,
      columns: specs.columns,
      encoding: parsed.dialect?.encoding || encoding || 'utf-8',
      delimiter: parsed.dialect?.delimiter || ',',
      newline: parsed.dialect?.newline || '\n',
    };
  }

  function _yamlFlowSplit(text) {
    const parts = [];
    let buf = '';
    let quote = '';
    let depth = 0;
    String(text || '').split('').forEach((ch) => {
      if (quote) {
        buf += ch;
        if (ch === quote && !buf.endsWith('\\' + ch)) quote = '';
        return;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
        return;
      }
      if (ch === '{' || ch === '[') depth += 1;
      if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        parts.push(buf.trim());
        buf = '';
      } else {
        buf += ch;
      }
    });
    if (buf.trim()) parts.push(buf.trim());
    return parts;
  }

  function _yamlPairIndex(text) {
    let quote = '';
    let depth = 0;
    for (let i = 0; i < String(text || '').length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === quote && text[i - 1] !== '\\') quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
      else if (ch === ':' && depth === 0) return i;
    }
    return -1;
  }

  function _yamlLiteScalar(raw, anchors) {
    const value = String(raw == null ? '' : raw).trim();
    if (!value) return '';
    if (/^\*[A-Za-z0-9_-]+$/.test(value)) {
      const name = value.slice(1);
      if (!anchors?.has(name)) throw new Error('未解決のYAML参照があるため保存できません');
      return JSON.parse(JSON.stringify(anchors.get(name)));
    }
    if (/^[&*!]/.test(value)) throw new Error('未対応のYAML参照があるため保存できません');
    if (value === '{}') return {};
    if (value === '[]') return [];
    if (value.startsWith('{') && value.endsWith('}')) {
      const obj = {};
      _yamlFlowSplit(value.slice(1, -1)).forEach((part) => {
        const idx = _yamlPairIndex(part);
        if (idx <= 0) return;
        const key = part.slice(0, idx).trim().replace(/^['"]|['"]$/g, '');
        obj[key] = _yamlLiteScalar(part.slice(idx + 1), anchors);
      });
      return obj;
    }
    if (value.startsWith('[') && value.endsWith(']')) return _yamlFlowSplit(value.slice(1, -1)).map(part => _yamlLiteScalar(part, anchors));
    return _parseFrontmatterValue(value);
  }

  function _yamlLiteIsOpenQuotedScalar(text) {
    const value = String(text || '').trim();
    const quote = value[0];
    return (quote === "'" || quote === '"') && !(value.length > 1 && value.endsWith(quote));
  }

  function _yamlLiteMergeQuotedLines(rawLines) {
    const merged = [];
    let pending = null;
    let quote = '';
    rawLines.forEach((raw) => {
      const line = String(raw || '');
      if (pending) {
        pending += '\n' + line.trim();
        if (pending.trim().endsWith(quote)) {
          merged.push(pending);
          pending = null;
          quote = '';
        }
        return;
      }
      const idx = _yamlPairIndex(line.trim());
      const value = idx >= 0 ? line.trim().slice(idx + 1).trim() : '';
      if (_yamlLiteIsOpenQuotedScalar(value)) {
        pending = line;
        quote = value[0];
        return;
      }
      merged.push(line);
    });
    if (pending) merged.push(pending);
    return merged;
  }

  // デスクトップ版（PyYAML）と同じ値として読む共通読込へ委ねる。旧読込は、折り返された
  // 引用符つきの値の継ぎ目を改行に変え（実データ151件で値が変わる）、リスト項目内の
  // リストを読めなかった。共通読込が無い画面（単独のクイックメモ等）だけ旧読込を使う。
  function _yamlLiteObject(text) {
    const shared = window.MeldexCloudFrontmatterLite;
    if (shared && typeof shared.yamlLite === 'function' && typeof shared.assertWritable === 'function') {
      return shared.yamlLite(text);
    }
    return _yamlLiteObjectLegacy(text);
  }

  function _yamlLiteObjectLegacy(text) {
    const anchors = new Map();
    const lines = _yamlLiteMergeQuotedLines(String(text || '').replace(/\t/g, '  ').split(/\r?\n/))
      .map((raw) => ({ raw, indent: (String(raw || '').match(/^ */) || [''])[0].length, text: String(raw || '').trim() }))
      .filter(line => line.text && !line.text.startsWith('#'));

    function readBlockScalar(index, baseIndent, folded) {
      const chunks = [];
      while (index < lines.length && lines[index].indent > baseIndent) {
        chunks.push(String(lines[index].raw || '').slice(Math.min(lines[index].raw.length, baseIndent + 2)));
        index += 1;
      }
      const value = folded ? chunks.join(' ').replace(/\s+/g, ' ').trim() : chunks.join('\n').replace(/\n+$/g, '');
      return { value, index };
    }

    function parseBlock(index) {
      if (index >= lines.length) return { value: '', index };
      return lines[index].text.startsWith('- ') ? parseArray(index, lines[index].indent) : parseObject(index, lines[index].indent);
    }

    function parseObject(index, baseIndent) {
      const obj = {};
      while (index < lines.length) {
        const line = lines[index];
        if (line.indent < baseIndent || line.text.startsWith('- ')) break;
        if (line.indent > baseIndent) {
          index += 1;
          continue;
        }
        const idx = _yamlPairIndex(line.text);
        if (idx <= 0) {
          index += 1;
          continue;
        }
        const key = line.text.slice(0, idx).trim();
        let rawValue = line.text.slice(idx + 1).trim();
        const anchor = rawValue.match(/^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/);
        if (anchor) rawValue = anchor[2] || '';
        if (/^[>|][+-]?$/.test(rawValue)) {
          const scalar = readBlockScalar(index + 1, line.indent, rawValue[0] === '>');
          obj[key] = scalar.value;
          index = scalar.index;
          continue;
        }
        if (rawValue) {
          obj[key] = _yamlLiteScalar(rawValue, anchors);
          if (anchor) anchors.set(anchor[1], obj[key]);
          index += 1;
          continue;
        }
        const next = lines[index + 1];
        const hasChild = next && (next.indent > line.indent || (next.indent === line.indent && next.text.startsWith('- ')));
        if (hasChild) {
          const child = parseBlock(index + 1);
          obj[key] = child.value;
          if (anchor) anchors.set(anchor[1], obj[key]);
          index = child.index;
        } else {
          obj[key] = '';
          index += 1;
        }
      }
      return { value: obj, index };
    }

    function parseArray(index, baseIndent) {
      const arr = [];
      while (index < lines.length) {
        const line = lines[index];
        if (line.indent < baseIndent || line.indent !== baseIndent || !line.text.startsWith('- ')) break;
        const rawValue = line.text.slice(2).trim();
        if (!rawValue) {
          const child = lines[index + 1] && lines[index + 1].indent > baseIndent ? parseBlock(index + 1) : { value: '', index: index + 1 };
          arr.push(child.value);
          index = child.index;
          continue;
        }
        const idx = _yamlPairIndex(rawValue);
        let item = idx > 0 ? { [rawValue.slice(0, idx).trim()]: _yamlLiteScalar(rawValue.slice(idx + 1), anchors) } : _yamlLiteScalar(rawValue, anchors);
        index += 1;
        while (index < lines.length && lines[index].indent > baseIndent) {
          const childLine = lines[index];
          const childIdx = _yamlPairIndex(childLine.text);
          if (childIdx <= 0 || !item || typeof item !== 'object' || Array.isArray(item)) break;
          const key = childLine.text.slice(0, childIdx).trim();
          const rawChild = childLine.text.slice(childIdx + 1).trim();
          if (/^[>|][+-]?$/.test(rawChild)) {
            const scalar = readBlockScalar(index + 1, childLine.indent, rawChild[0] === '>');
            item[key] = scalar.value;
            index = scalar.index;
            continue;
          }
          if (rawChild) {
            item[key] = _yamlLiteScalar(rawChild, anchors);
            index += 1;
            continue;
          }
          const next = lines[index + 1];
          const hasChild = next && (next.indent > childLine.indent || (next.indent === childLine.indent && next.text.startsWith('- ')));
          if (hasChild) {
            const parsed = parseBlock(index + 1);
            item[key] = parsed.value;
            index = parsed.index;
          } else {
            item[key] = '';
            index += 1;
          }
        }
        arr.push(item);
      }
      return { value: arr, index };
    }

    const parsed = parseBlock(0);
    if (parsed.index !== lines.length) throw new Error('シートmetadataの構造が不正なため保存できません');
    return parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : {};
  }

  function _isWorkspaceScanExcluded(path) {
    const normalized = _normalizeFolderPath(path);
    const parsedSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(normalized);
    const relative = _normalizeFolderPath(parsedSource?.relativePath ?? normalized);
    const parts = relative.split('/').filter(Boolean);
    if (parts.some(part => part.startsWith('.'))) return true;
    return WORKSPACE_SCAN_EXCLUDES.some(prefix => relative === prefix.replace(/\/$/, '') || relative.startsWith(prefix));
  }

  function _safeVersionName(value) {
    const name = decodeURIComponent(String(value || '')).trim();
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('version が不正です');
    return name;
  }

  function _isSheetCloudStoreFileName(name) {
    const value = String(name || '');
    return value === SHEET_CLOUD_STORE_FILE || value === SHEET_CLOUD_MANIFEST_FILE || _isSheetCloudShardFileName(value);
  }

  function _dbSnapshotStoreError(message) {
    return Object.assign(new Error(message), { status: 409, code: 'sheet_store_snapshot_invalid' });
  }

  function _sheetStoreFromSnapshotFiles(fileTexts, dbPath) {
    const parse = (fileName, label) => {
      try { return JSON.parse(String(fileTexts.get(fileName))); }
      catch { throw _dbSnapshotStoreError(`シート履歴の保管ファイル（${label}）を読み取れませんでした`); }
    };
    const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
    if (fileTexts.has(SHEET_CLOUD_MANIFEST_FILE)) {
      const manifest = parse(SHEET_CLOUD_MANIFEST_FILE, 'マニフェスト');
      const valid = isObject(manifest) && manifest.kind === SHEET_CLOUD_MANIFEST_KIND
        && Array.isArray(manifest.shards)
        && manifest.shards.every(name => typeof name === 'string' && _isSheetCloudShardFileName(name))
        && isObject(manifest.row_shard);
      if (!valid) throw _dbSnapshotStoreError('シート履歴の保管ファイル（マニフェスト）の形式が不正です');
      const rows = {};
      const seen = new Set();
      for (const shardFileName of manifest.shards) {
        if (seen.has(shardFileName)) continue;
        seen.add(shardFileName);
        if (!fileTexts.has(shardFileName)) throw _dbSnapshotStoreError(`シート履歴にシャード ${shardFileName} が含まれていません`);
        const shard = parse(shardFileName, `シャード ${shardFileName}`);
        if (!isObject(shard) || shard.kind !== SHEET_CLOUD_SHARD_KIND || !isObject(shard.rows)) {
          throw _dbSnapshotStoreError(`シート履歴の保管ファイル（シャード ${shardFileName}）の形式が不正です`);
        }
        Object.entries(shard.rows).forEach(([key, row]) => { if (isObject(row)) rows[key] = row; });
      }
      return _normalizeSheetStore({ kind: SHEET_CLOUD_STORE_KIND, schema_version: manifest.schema_version,
        db_path: manifest.db_path, created: manifest.created, modified: manifest.modified, rows }, dbPath);
    }
    if (fileTexts.has(SHEET_CLOUD_STORE_FILE)) {
      const raw = parse(SHEET_CLOUD_STORE_FILE, '保管ファイル');
      if (!isObject(raw)) throw _dbSnapshotStoreError('シート履歴の保管ファイルの形式が不正です');
      return _normalizeSheetStore(raw, dbPath);
    }
    return null;
  }

  function _overlaySheetStoreRows(markdownFiles, store) {
    const files = new Map(markdownFiles);
    Object.values(store?.rows || {}).forEach((row) => {
      const fileName = _sheetStoreFileName(row.file_name || row.path || row.name);
      if (row.deleted) files.delete(fileName);
      else files.set(fileName, _frontmatterText(row.frontmatter || {}, row.body || ''));
    });
    return files;
  }

  function _dbSnapshotFileList(files) {
    return [...files.keys()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
      .map(name => ({ path: name, text: String(files.get(name)) }));
  }

  async function _readCurrentDbSnapshot(provider, path) {
    const base = _normalizeFolderPath(path);
    const entry = await _resolveEntryHandle(provider, base);
    if (!entry || entry.kind !== 'directory') throw Object.assign(new Error(`シートが見つかりません: ${base}`), { status: 404 });
    const dbType = await _databaseKind(provider, base);
    if (!dbType) throw Object.assign(new Error('新形式DBではありません'), { status: 400 });
    const markdownFiles = new Map();
    for (const item of await _listDirectoryEntries(provider, base)) {
      if (item.handle.kind !== 'file' || item.name.startsWith('.') || (!/\.md$/i.test(item.name) && !_isFolderSchemaFileName(item.name))) continue;
      markdownFiles.set(item.name, await provider.readText(_joinPath(base, item.name)));
    }
    const store = await _readSheetStoreMaybe(provider, base);
    return { format: 'new-format-v1', db_type: dbType,
      files: _dbSnapshotFileList(_overlaySheetStoreRows(markdownFiles, store)), timestamp: _nowIso(),
      annotation_snapshot: await window.MeldexFileVersionProviderOps.captureAnnotations(provider, base) };
  }

  async function _readDbVersionSnapshot(provider, path, version) {
    const normalized = _normalizeFolderPath(path);
    const safeVersion = _safeVersionName(version);
    const storage = window.MeldexSystemStorage;
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!storage?.SystemStorageKind?.VERSIONS || typeof resolver?.resolveTypedAdapterForProvider !== 'function') {
      throw new Error('シート履歴の管理領域を利用できません');
    }
    // 版の持ち主はフォルダの版と同じ決め方で引く（識別番号で照合。場所だけで引くと、シートを移動した先で読めず、
    // 元の場所に出来た別のシートから前のシートの版が読めてしまう）。
    const found = await window.MeldexFolderVersionProviderOps.find(provider, normalized, safeVersion);
    let meta = found.record?.payload;
    const ownerUnverified = !!found.ownerUnverified;
    let legacyVersionDir = '';
    if (!meta) {
      legacyVersionDir = _joinPath(
        LEGACY_VERSION_FOLDER_DIR,
        _fnvFileId(normalized || '.'),
        safeVersion,
      );
      meta = await _readJsonSafe(provider, _joinPath(legacyVersionDir, '_meta.json'), null);
    }
    if (!meta || typeof meta !== 'object') throw new Error('シート履歴が見つかりません');
    const markdownFiles = new Map();
    const storeFiles = new Map();
    for (const file of (Array.isArray(meta.files) ? meta.files : [])) {
      if (file?.entry_type === 'directory') continue;
      const rel = _normalizeFolderPath(file?.rel_path || '');
      if (!rel || rel.includes('/') || rel.startsWith('.')) continue;
      const isMarkdown = /\.md$/i.test(rel) || _isFolderSchemaFileName(rel);
      const isStore = _isSheetCloudStoreFileName(rel);
      if (!isMarkdown && !isStore) continue;
      let text;
      if (file.content_base64) {
        const binary = atob(file.content_base64);
        const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
        text = new TextDecoder().decode(bytes);
      } else if (legacyVersionDir) {
        text = await provider.readText(_joinPath(legacyVersionDir, 'files', rel));
      } else {
        throw new Error(`シート履歴内のファイルが見つかりません: ${rel}`);
      }
      (isMarkdown ? markdownFiles : storeFiles).set(rel, text);
    }
    const files = _dbSnapshotFileList(_overlaySheetStoreRows(
      markdownFiles,
      _sheetStoreFromSnapshotFiles(storeFiles, normalized),
    ));
    const note = files.find(file => _isFolderSchemaFileName(file.path))
      || files.find(file => /(?:^|-)db$/i.test(String(_parseFrontmatter(file.text, file.path).frontmatter?.type || '')));
    const dbType = note ? String(_parseFrontmatter(note.text, note.path).frontmatter?.type || '') : '';
    const currentAnnotations = meta.annotation_snapshot == null ? null : await window.MeldexFileVersionProviderOps.captureAnnotations(provider, normalized);
    return { format: 'new-format-v1', db_type: dbType, files, timestamp: meta.created_at || meta.created || '',
      annotation_snapshot: meta.annotation_snapshot, current_annotation_snapshot: currentAnnotations,
      restore_revision: meta.annotation_snapshot ? await window.MeldexFolderVersionProviderOps.restoreRevision(provider, normalized, meta.files || []) : '',
      // 持ち主を確かめられない版は、復元の確認に添える「今の内容との違い」も返す（その版を開いた時だけ読む）
      ...(ownerUnverified ? { owner_unverified: true,
        restore_preview: (await window.MeldexFolderVersionProviderOps.readForRestore(provider, normalized, safeVersion)).restore_preview || [] } : {}),
      annotation_revision: currentAnnotations ? 'fnv64:'+_fnvFileId(JSON.stringify(currentAnnotations)) : '' };
  }

  function _recurrenceObject(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    try { return JSON.parse(String(value)); } catch { return null; }
  }

  function _recurrenceToRrule(value) {
    const rec = _recurrenceObject(value);
    if (!rec || !rec.type) return '';
    const parts = ['FREQ=' + String(rec.type).toUpperCase()];
    const interval = Number(rec.interval || 1);
    if (interval > 1) parts.push('INTERVAL=' + Math.floor(interval));
    if (rec.endDate) parts.push('UNTIL=' + _icalDate(rec.endDate, /^\d{4}-\d{2}-\d{2}$/.test(String(rec.endDate))));
    if (rec.count) parts.push('COUNT=' + Math.max(1, Math.floor(Number(rec.count) || 1)));
    if (Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length) {
      const dayMap = { 0: 'SU', 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA' };
      const days = rec.daysOfWeek.map(day => dayMap[Number(day)]).filter(Boolean).join(',');
      if (days) parts.push('BYDAY=' + days);
    }
    return parts.join(';');
  }

  function _rruleToRecurrenceJson(rrule) {
    const parts = {};
    String(rrule || '').split(';').forEach((part) => {
      const idx = part.indexOf('=');
      if (idx > 0) parts[part.slice(0, idx).toUpperCase()] = part.slice(idx + 1);
    });
    const type = String(parts.FREQ || '').toLowerCase();
    if (!type) return '';
    const rec = { type, interval: Math.max(1, Number(parts.INTERVAL || 1) || 1) };
    if (parts.UNTIL) rec.endDate = _icalDateValue(parts.UNTIL);
    if (parts.COUNT) rec.count = Math.max(1, Number(parts.COUNT) || 1);
    if (parts.BYDAY) {
      const dayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
      rec.daysOfWeek = parts.BYDAY.split(',').map(day => dayMap[day.trim().slice(-2).toUpperCase()]).filter(day => day != null);
    }
    return JSON.stringify(rec);
  }

  function _parseCalendarDate(value) {
    const text = String(value || '');
    if (!text) return null;
    const parsed = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? text + 'T00:00:00' : text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  function _parseCalendarRangeEndDate(value) {
    const text = String(value || '');
    const parsed = _parseCalendarDate(text);
    if (parsed && /^\d{4}-\d{2}-\d{2}$/.test(text)) parsed.setHours(23, 59, 59, 999);
    return parsed;
  }

  function _addCalendarMonths(date, interval) {
    const next = new Date(date.getTime());
    const day = next.getDate();
    next.setDate(1);
    next.setMonth(next.getMonth() + interval);
    const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(day, lastDay));
    return next;
  }

  function _addCalendarYears(date, interval) {
    const next = new Date(date.getTime());
    const month = next.getMonth();
    const day = next.getDate();
    next.setDate(1);
    next.setFullYear(next.getFullYear() + interval);
    next.setMonth(month);
    const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(day, lastDay));
    return next;
  }

  function _expandCalendarRecurrence(event, startDate, endDate) {
    const rec = _recurrenceObject(event.recurrence);
    const baseStart = _parseCalendarDate(event.start);
    if (!rec || !rec.type || !baseStart) return [event];
    const rangeStart = _parseCalendarDate(startDate) || baseStart;
    const rangeEnd = _parseCalendarRangeEndDate(endDate) || new Date(rangeStart.getTime() + 90 * 86400000);
    const baseEnd = _parseCalendarDate(event.end) || new Date(baseStart.getTime() + 3600000);
    const duration = Math.max(0, baseEnd.getTime() - baseStart.getTime());
    const interval = Math.max(1, Number(rec.interval || 1) || 1);
    const countLimit = Math.max(0, Number(rec.count || 0) || 0);
    const recurrenceEnd = rec.endDate ? (_parseCalendarRangeEndDate(rec.endDate) || rangeEnd) : new Date(rangeStart.getTime() + 365 * 86400000);
    const results = [];
    const occurrenceKey = date => {
      const pad = n => String(n).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    };
    const overrides = new Map();
    const allowed = new Set(['title', 'start', 'end', 'all_day', 'color', 'color_override', 'description', 'location', 'url', 'alert_minutes']);
    if (rec.overrides && typeof rec.overrides === 'object' && !Array.isArray(rec.overrides)) {
      for (const [original, patch] of Object.entries(rec.overrides)) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
        const originalAt = _parseCalendarDate(original);
        if (!originalAt) continue;
        const changedStart = patch.start ? _parseCalendarDate(patch.start) : originalAt;
        const changedEnd = patch.end ? (event.all_day ? _parseCalendarRangeEndDate(patch.end) : _parseCalendarDate(patch.end)) : (changedStart && new Date(changedStart.getTime() + duration));
        if (!changedStart || !changedEnd || changedEnd <= changedStart) continue;
        const changed = { ...event };
        Object.entries(patch).forEach(([key, value]) => { if (allowed.has(key)) changed[key] = value; });
        overrides.set(occurrenceKey(originalAt), { ...changed, start: changedStart.toISOString(), end: changedEnd.toISOString(),
          original_start: originalAt.toISOString(), _recurrence_instance: true });
      }
    }
    let current = new Date(baseStart.getTime());
    let generated = 0;
    for (let guard = 0; guard < 2000 && current <= rangeEnd && current <= recurrenceEnd; guard += 1) {
      const weeklyDays = Array.isArray(rec.daysOfWeek) ? rec.daysOfWeek.map(Number) : [];
      const jsDay = current.getDay();
      const weekNo = Math.floor((current.getTime() - baseStart.getTime()) / (7 * 86400000));
      const weeklyOk = rec.type !== 'weekly' || ((weekNo % interval) === 0 && (!weeklyDays.length || weeklyDays.includes(jsDay)));
      if (weeklyOk) {
        generated += 1;
        if (!countLimit || generated <= countLimit) {
          if (!overrides.has(occurrenceKey(current)) && current <= rangeEnd && new Date(current.getTime() + duration) >= rangeStart) {
            const occurrence = { ...event, start: current.toISOString(), end: new Date(current.getTime() + duration).toISOString(),
              original_start: current.toISOString(), _recurrence_instance: true };
            results.push(occurrence);
          }
        }
        if (countLimit && generated >= countLimit) break;
      }
      if (rec.type === 'minutely') current = new Date(current.getTime() + interval * 60000);
      else if (rec.type === 'hourly') current = new Date(current.getTime() + interval * 3600000);
      else if (rec.type === 'daily') current = new Date(current.getTime() + interval * 86400000);
      else if (rec.type === 'weekly') current = new Date(current.getTime() + 86400000);
      else if (rec.type === 'monthly') current = _addCalendarMonths(current, interval);
      else if (rec.type === 'yearly') current = _addCalendarYears(current, interval);
      else break;
    }
    for (const changed of overrides.values()) {
      if (_parseCalendarDate(changed.start) <= rangeEnd && _parseCalendarDate(changed.end) >= rangeStart) results.push(changed);
    }
    if (overrides.size) results.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    return results;
  }

  async function _calendarAlerts(provider, url) {
    const minutes = Math.max(0, Number(url.searchParams.get('minutes_ahead') || 30) || 30);
    const lookback = Math.max(0, Number(url.searchParams.get('lookback_minutes') || 0) || 0);
    const user = String(url.searchParams.get('user') || '');
    const now = new Date();
    const windowStart = new Date(now.getTime() - lookback * 60000);
    const windowEnd = new Date(now.getTime() + minutes * 60000);
    const rows = (await _calendarList(provider, 'events', url)).filter(event => Number(event.alert_minutes) >= 0);
    const alerts = [];
    rows.forEach((event) => {
      if (user && event.user && event.user !== user && event.creator !== user) return;
      const offset = Math.max(0, Number(event.alert_minutes || 0) || 0);
      const eventWindowEnd = new Date(windowEnd.getTime() + offset * 60000);
      const candidates = event.recurrence ? _expandCalendarRecurrence(event, windowStart.toISOString(), eventWindowEnd.toISOString()) : [event];
      candidates.forEach((candidate) => {
        const start = _parseCalendarDate(candidate.start);
        if (!start) return;
        const alertTime = new Date(start.getTime() - offset * 60000);
        if (alertTime >= windowStart && alertTime <= windowEnd) alerts.push({ ...candidate, _alert_time: alertTime.toISOString() });
      });
    });
    return alerts;
  }

  const RELOCATE_TEXT_EXTS = new Set(['.md', '.json', '.mel-board', '.mel-sheet', '.scriptnote.json', '.board.md', '.html', '.css', '.js', '.txt', '.csv']);

  function _relocateText(text, oldPath, newPath) {
    const oldNorm = _normalizeFolderPath(oldPath);
    const newNorm = _normalizeFolderPath(newPath);
    if (!oldNorm || oldNorm === newNorm) return text;
    const encodedOld = encodeURI(oldNorm);
    const encodedNew = encodeURI(newNorm);
    return String(text || '').split(oldNorm).join(newNorm).split(encodedOld).join(encodedNew);
  }

  async function _relocateWorkspaceReferences(provider, oldPath, newPath) {
    // The shared reference index rewrites only the files that refer to the
    // moved path. There is no folder-by-folder fallback (M-031).
    if (typeof _relocateReferences !== 'function') throw new Error('参照の書き換え機能を読み込めませんでした');
    return _relocateReferences(provider, oldPath, newPath, false);
  }


  const SEARCH_TEXT_EXTS = new Set(['.md', '.json', '.mel-scenario', '.scriptnote.json', '.board.md', '.txt', '.csv']);

  function _isPackagedNotePath(path) {
    return /\.mnot$/i.test(String(path || '')) && !!window.MeldexDocumentPackage?.formatForPath?.(path);
  }

  function _searchReplaceByteFormat(bytes, path) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    const startsWith = signature => signature.every((value, index) => view[index] === value);
    if (startsWith([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00])) return 'sqlite';
    if (startsWith([0x50, 0x4b, 0x03, 0x04]) || startsWith([0x50, 0x4b, 0x05, 0x06]) || startsWith([0x50, 0x4b, 0x07, 0x08])) return 'portable-zip';
    const lower = String(path || '').toLowerCase();
    if (lower.endsWith('.mel-form') || lower.endsWith('.mel-board') || lower.endsWith('.mel-sheet') || lower.endsWith('.mel-timer')) return 'unsupported-structured';
    return 'text';
  }

  async function _readVerifiedSearchReplaceText(provider, path, readBytes) {
    let bytes;
    let revision = '';
    if (typeof readBytes === 'function') {
      // A file just seen in the recursive listing (M-031): no parent check.
      const read = await readBytes();
      bytes = read?.bytes;
      revision = String(read?.revision || read?.rev || '').trim();
    } else if (typeof provider?.readBytesFresh === 'function') {
      const read = await provider.readBytesFresh(path);
      bytes = read?.bytes;
      revision = String(read?.revision || read?.rev || '').trim();
    } else if (typeof provider?.downloadAsFile === 'function') {
      bytes = new Uint8Array(await (await provider.downloadAsFile(path)).arrayBuffer());
    } else {
      throw new Error('安全な形式判定に必要なbyte読込へ対応していません');
    }
    if (_isPackagedNotePath(path)) {
      // 標準の形式のノート（.mnot）は中の本文を検索・置換する。添付は書き戻しの時にそのまま返す。
      const document = await window.MeldexDocumentPackage.decode(path, bytes, { hydrateImages: false });
      return {
        text: String(document.content ?? '').replace(/^\uFEFF/, ''), revision,
        bytes: bytes.slice(), attachments: document.attachments,
      };
    }
    const format = _searchReplaceByteFormat(bytes, path);
    if (format !== 'text') throw new Error(`${format}形式は通常の検索置換に対応していません`);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('未対応のbinary形式は通常の検索置換に対応していません');
    }
    if (text.includes('\u0000')) throw new Error('未対応のbinary形式は通常の検索置換に対応していません');
    const originalBytes = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes || []);
    return { text: text.replace(/^\uFEFF/, ''), revision, bytes: originalBytes };
  }

  function _scenarioSearchReplaceDocument(text, path) {
    let document;
    try { document = JSON.parse(String(text || '')); } catch { throw new Error(`不正なシナリオ形式です: ${_basename(path)}`); }
    if (!document || typeof document !== 'object' || Array.isArray(document) || !Array.isArray(document.rows)
      || document.rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || typeof (row.text ?? '') !== 'string')) {
      throw new Error(`不正なシナリオ形式です: ${_basename(path)}`);
    }
    return document;
  }

  function _scenarioDisplayFields(document) {
    const fields = [];
    if (typeof document?.title === 'string') fields.push({ owner: document, key: 'title', field: 'title' });
    (document?.rows || []).forEach((row, index) => fields.push({ owner: row, key: 'text', field: `row:${index}` }));
    return fields;
  }

  function _searchPattern(q, caseSensitive, useRegex) {
    if (!q) return null;
    const flags = caseSensitive ? 'g' : 'gi';
    try {
      return useRegex ? new RegExp(q, flags) : new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    } catch {
      return null;
    }
  }

  function _collectTextMatches(text, pattern, field) {
    const matches = [];
    String(text || '').split(/\r?\n/).forEach((line, index) => {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(line)) && matches.length < 50) {
        matches.push({ line: index + 1, field: field || '', text: line.slice(0, 200).trim(), col: match.index });
        if (!match[0]) pattern.lastIndex += 1;
      }
    });
    return matches;
  }

  function _sheetStoreSearchText(row) {
    const parts = [row.name || '', row.body || ''];
    const fm = row.frontmatter || {};
    const props = fm.properties && typeof fm.properties === 'object' ? fm.properties : {};
    Object.entries(props).forEach(([prop, values]) => {
      parts.push(prop);
      _normalizeCandidates(values).forEach((candidate) => {
        parts.push(candidate.value || '', candidate.status || '', candidate.note || '', candidate.rich_html || '');
      });
    });
    return parts.filter(Boolean).join('\n');
  }

  function _searchSheetStoreRows(store, pattern, results) {
    Object.values(store?.rows || {}).forEach((row) => {
      const fileName = _sheetStoreFileName(row.file_name || row.path || row.name);
      const path = _joinPath(store.db_path || '', fileName);
      const matches = _collectTextMatches(_sheetStoreSearchText(row), pattern, 'sheet');
      if (matches.length) {
        results.push({ path, name: _sheetStoreEntityName(row.name || fileName), type: 'database', matches });
      }
    });
  }

  async function _cloudSearch(provider, url) {
    const q = String(url.searchParams.get('q') || '');
    if (!q) return { results: [], total: 0 };
    const caseSensitive = _truthy(url.searchParams.get('case'));
    const useRegex = _truthy(url.searchParams.get('regex'));
    const pattern = _searchPattern(q, caseSensitive, useRegex);
    if (!pattern) return { results: [], total: 0, error: '無効な正規表現' };
    const root = _normalizeFolderPath(url.searchParams.get('path') || '');
    const results = [];
    const searchedSheetStores = new Set();
    function searchSheetStoreOnce(dbPath, store, out) {
      const normalizedDbPath = _normalizeFolderPath(dbPath);
      if (searchedSheetStores.has(normalizedDbPath)) return;
      searchedSheetStores.add(normalizedDbPath);
      _searchSheetStoreRows(store, pattern, out);
    }
    // One recursive Dropbox listing of the search root, not one request per folder (M-031).
    const listed = [];
    await _forEachWorkspaceFile(provider, async (path, meta) => { listed.push({ path, meta: meta || {} }); }, [root]);
    // A folder's sheet record is read once, not once per note in it.
    // A folder with neither a sheet record nor a folder note is never a sheet,
    // so the listing alone settles it without reading the folder again.
    const listedNames = new Map();
    for (const { path } of listed) {
      const dir = _normalizeFolderPath(_dirname(path));
      if (!listedNames.has(dir)) listedNames.set(dir, new Set());
      listedNames.get(dir).add(_basename(path));
    }
    const sheetStores = new Map();
    const sheetStoreFor = dbPath => {
      const key = _normalizeFolderPath(dbPath);
      const names = listedNames.get(key);
      if (names && !names.has(SHEET_CLOUD_STORE_FILE) && !names.has(SHEET_CLOUD_MANIFEST_FILE)
          && !names.has(SHEET_SCHEMA_FILE)) return null;
      if (!sheetStores.has(key)) sheetStores.set(key, _sheetStoreForRead(provider, key).catch(() => null));
      return sheetStores.get(key);
    };
    const found = listed.map(() => []);
    const visit = async (path, meta, out) => {
      const normalized = _normalizeFolderPath(path);
      if (_isWorkspaceScanExcluded(normalized)) return;
      const baseName = _basename(normalized);
      // 大規模シート対策（Phase 3）で単一JSON→マニフェスト+複数シャードへ
      // 分割されたシートは、しきい値超過を境に SHEET_CLOUD_STORE_FILE
      // （_meldex_sheet.cloud.json）が行を持たないスタブへ置き換わる。
      // ここを従来どおり素通しで検索すると分割済みシートが検索から
      // 消え、代わりに下のシャード本体が生JSONの「ページ」として
      // 誤ってヒットする（独立レビューで発見）。マニフェスト・スタブの
      // どちらを踏んでも _readSheetStoreMaybe が透過的に統合済みの行を
      // 返すので、対象dbPathにつき1回だけシート検索へ回す。シャード本体
      // ファイルはここでは何もしない（マニフェスト経由で既に検索済みに
      // なる。生JSONとして個別にヒットさせない）。
      if (baseName === SHEET_CLOUD_STORE_FILE || baseName === SHEET_CLOUD_MANIFEST_FILE) {
        // 分割済みシートは単一JSON（互換性ミラー）とマニフェストの両方が
        // 同じフォルダに存在するため、先に読んでしまうとどちらを先に踏むかで
        // 毎回2回分（全シャード分）読むことになる。dedup判定を読み込みより
        // 先に行い、既に検索済みのdbPathなら読まずに抜ける（独立レビューで
        // 指摘・性能上の指摘であり正しさには影響しないが、Phase 3が対象と
        // する大規模シートでの無駄な二重読み込みを避ける）。
        if (searchedSheetStores.has(_normalizeFolderPath(_dirname(normalized)))) return;
        const store = await _readSheetStoreMaybe(provider, _dirname(normalized)).catch(() => null);
        if (store) searchSheetStoreOnce(_dirname(normalized), store, out);
        return;
      }
      if (_isSheetCloudShardFileName(baseName) || _isFolderSchemaFileName(baseName)) return;
      // 行の目次（派生ファイル）も同じく、検索結果の「ページ」として拾わない。
      if (baseName === SHEET_CLOUD_INDEX_FILE) return;
      const lower = normalized.toLowerCase();
      if (![...SEARCH_TEXT_EXTS].some(ext => lower.endsWith(ext)) && !_isPackagedNotePath(normalized)) return;
      if (lower.endsWith('.md')) {
        const store = await sheetStoreFor(_dirname(normalized));
        if (store?.rows?.[_sheetStoreFileName(normalized)]) {
          searchSheetStoreOnce(_dirname(normalized), store, out);
          return;
        }
      }
      try {
        const { text: content, revision } = await _readVerifiedSearchReplaceText(provider, normalized, meta.readBytes);
        let matches;
        if (lower.endsWith('.mel-scenario')) {
          const document = _scenarioSearchReplaceDocument(content, normalized);
          matches = _scenarioDisplayFields(document).flatMap(({ owner, key, field }) => _collectTextMatches(owner[key], pattern, field));
        } else {
          matches = _collectTextMatches(content, pattern, '');
        }
        if (matches.length) {
          const type = await _classifyFileType(provider, normalized, { allFiles: true, readText: async () => content }).catch(() => 'page');
          out.push({ path: normalized, name: _basename(normalized).replace(/\.[^.]+$/, ''), type: type || 'page', matches, etag: revision });
        }
      } catch {}
    };
    let next = 0;
    const worker = async () => {
      while (next < listed.length) {
        const index = next++;
        await visit(listed[index].path, listed[index].meta, found[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, listed.length) }, worker));
    for (const rows of found) results.push(...rows);
    return { results, total: results.reduce((sum, item) => sum + (item.matches?.length || 0), 0) };
  }

  const CLOUD_UNIFIED_SEARCH_SCOPES = new Set(['name', 'content', 'clip', 'tags', 'memo']);

  function _cloudUnifiedSearchType(path, fallback) {
    if (fallback) return fallback;
    const lower = String(path || '').toLowerCase();
    if (/\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/.test(lower)) return 'image';
    if (/\.(?:mel-scenario|scriptnote\.json|scenario\.json)$/.test(lower)) return 'scriptnote';
    if (lower.endsWith('.mel-form')) return 'form-app';
    if (/\.(?:mel-board|board\.md)$/.test(lower)) return 'board';
    return 'page';
  }

  function _cloudUnifiedPathMatches(path, root) {
    const normalized = _normalizeFolderPath(path).toLowerCase();
    const prefix = _normalizeFolderPath(root).toLowerCase();
    return !prefix || normalized === prefix || normalized.startsWith(prefix + '/');
  }

  function _cloudUnifiedAdd(merged, sourceCounts, row, source) {
    const path = _normalizeFolderPath(row?.path || '');
    if (!path) return;
    const key = path.toLowerCase();
    let current = merged.get(key);
    if (!current) {
      current = {
        path,
        name: String(row?.name || _basename(path)),
        type: _cloudUnifiedSearchType(path, row?.type),
        asset_id: String(row?.asset_id || ''),
        portable_uid: String(row?.portable_uid || ''),
        score: Number.isFinite(Number(row?.score)) ? Number(row.score) : null,
        matches: [],
        source,
        sources: [],
      };
      merged.set(key, current);
    }
    if (!current.sources.includes(source)) current.sources.push(source);
    if (Array.isArray(row?.matches)) current.matches.push(...row.matches);
    if (Number.isFinite(Number(row?.score))) {
      current.score = current.score == null ? Number(row.score) : Math.max(current.score, Number(row.score));
    }
    sourceCounts[source] = (sourceCounts[source] || 0) + 1;
  }

  // タグ選択フロートパネル向け: 複数タグ・厳密照合・すべて/どれか判定の結果を
  // path(正規化・小文字) -> item のMapで返す。デスクトップ版の
  // search_targets(tags=...) と同じ意味（1件も無ければ空）。
  async function _cloudTagCondition(tagIds, tagMode, root) {
    const payload = await window.MeldexDataAccess.requestJson(
      '/global-tags/search?tags=' + encodeURIComponent(tagIds.join(',')) + '&match_mode=' + encodeURIComponent(tagMode),
      { method: 'GET' },
    );
    const rows = new Map();
    (payload?.results || []).forEach((row) => {
      if (!_cloudUnifiedPathMatches(row?.path, root)) return;
      const key = _normalizeFolderPath(row?.path || '').toLowerCase();
      if (key) rows.set(key, row);
    });
    return rows;
  }

  async function _cloudUnifiedSearch(provider, url) {
    const query = String(url.searchParams.get('q') || '').trim();
    const requested = String(url.searchParams.get('scopes') || '')
      .split(',').map(value => value.trim().toLowerCase()).filter(value => CLOUD_UNIFIED_SEARCH_SCOPES.has(value));
    const scopes = requested.length ? [...new Set(requested)] : ['name', 'content'];
    const root = _normalizeFolderPath(url.searchParams.get('path') || '');
    const parsedLimit = Number(url.searchParams.get('limit') || 50);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(100, Math.floor(parsedLimit))) : 50;
    const tagIds = String(url.searchParams.get('tag_ids') || '').split(',').map(value => value.trim()).filter(Boolean);
    const tagMode = String(url.searchParams.get('tag_mode') || 'all').trim().toLowerCase() === 'any' ? 'any' : 'all';

    let tagCondition = null; // null=条件なし。Map=条件を満たすpath(正規化小文字)集合
    if (tagIds.length) tagCondition = await _cloudTagCondition(tagIds, tagMode, root);

    // 文字列が空でもタグ条件だけなら結果を返す（両方空の時だけ打ち切る）。
    if (!query && !tagCondition) return { results: [], total: 0, limit, scopes, source_counts: {}, unavailable: [], partial: false };

    const needle = query.toLowerCase();
    const merged = new Map();
    const sourceCounts = {};
    const unavailable = [];

    if (!query && tagCondition) {
      tagCondition.forEach((row) => {
        const text = (row.tags || []).map(tag => tag?.name || tag?.label || '').filter(Boolean).join(', ');
        _cloudUnifiedAdd(merged, sourceCounts, {
          ...row,
          matches: [{ line: 1, field: 'タグ', text: text || '', col: 0 }],
        }, 'tags');
      });
    }

    for (const source of query ? scopes : []) {
      try {
        if (source === 'clip') {
          // 画像の内容検索のテキスト埋め込み生成にはデスクトップ側のローカルの
          // 画像認識モデルが必要。Cloud静的版で見せかけの文字列検索へ落とさず、
          // 部分結果として明示する（内部用語は出さない）。
          unavailable.push({ source, message: '画像の内容検索はデスクトップ版で利用できます' });
          sourceCounts[source] = 0;
          continue;
        }
        if (source === 'name') {
          const index = await _globalIndex(provider);
          (index.files || []).forEach((item) => {
            const name = String(item?.name || _basename(item?.path || ''));
            if (!name.toLowerCase().includes(needle) || !_cloudUnifiedPathMatches(item?.path, root)) return;
            _cloudUnifiedAdd(merged, sourceCounts, {
              ...item,
              matches: [{ line: 1, field: '名前', text: name, col: Math.max(0, name.toLowerCase().indexOf(needle)) }],
            }, source);
          });
          continue;
        }
        if (source === 'content') {
          const searchUrl = new URL(url.toString());
          searchUrl.pathname = '/search';
          searchUrl.search = '';
          searchUrl.searchParams.set('q', query);
          if (root) searchUrl.searchParams.set('path', root);
          const payload = await _cloudSearch(provider, searchUrl);
          (payload.results || []).forEach(row => _cloudUnifiedAdd(merged, sourceCounts, row, source));
          continue;
        }
        if (source === 'tags') {
          const payload = await window.MeldexDataAccess.requestJson(
            '/global-tags/search?tag=' + encodeURIComponent(query),
            { method: 'GET' },
          );
          (payload?.results || []).forEach((row) => {
            if (!_cloudUnifiedPathMatches(row?.path, root)) return;
            const text = (row.tags || []).map(tag => tag?.name || tag?.label || '').filter(Boolean).join(', ');
            _cloudUnifiedAdd(merged, sourceCounts, {
              ...row,
              matches: [{ line: 1, field: 'タグ', text: text || query, col: 0 }],
            }, source);
          });
          continue;
        }
        const rows = await window.MeldexDataAccess.requestJson('/annotations?limit=0', { method: 'GET' });
        (Array.isArray(rows) ? rows : []).forEach((row) => {
          const path = _normalizeFolderPath(row?.target_path || '');
          if (!path || !_cloudUnifiedPathMatches(path, root)) return;
          const text = [row?.body, row?.text, row?.data].filter(Boolean).join('\n');
          const col = text.toLowerCase().indexOf(needle);
          if (col < 0) return;
          _cloudUnifiedAdd(merged, sourceCounts, {
            path,
            name: _basename(path),
            matches: [{ line: 1, field: 'メモ', text: text.slice(0, 200), col }],
          }, source);
        });
      } catch (error) {
        sourceCounts[source] = sourceCounts[source] || 0;
        unavailable.push({ source, message: String(error?.userMessage || error?.message || error) });
      }
    }

    let results = [...merged.values()];
    if (query && tagCondition) {
      // 文字列とタグ条件の両方がある場合は、両方を満たすものだけに絞る。
      results = results.filter(row => tagCondition.has(_normalizeFolderPath(row.path || '').toLowerCase()));
    }
    results.sort((a, b) => (Number(b.score ?? -1) - Number(a.score ?? -1))
      || String(a.name || '').localeCompare(String(b.name || ''), 'ja'));
    return {
      results: results.slice(0, limit), total: results.length, limit, scopes,
      source_counts: sourceCounts, unavailable, partial: unavailable.length > 0,
    };
  }

  function _replaceStringValue(value, pattern, replacement, state) {
    if (state.remaining === 0) return value;
    const text = String(value || '');
    pattern.lastIndex = 0;
    const matches = [...text.matchAll(pattern)];
    if (!matches.length) return value;
    const count = state.replaceAll ? matches.length : 1;
    state.count += count;
    if (!state.replaceAll) state.remaining = 0;
    if (state.replaceAll) return text.replace(pattern, replacement);
    const once = new RegExp(pattern.source, pattern.flags.replace(/g/g, ''));
    return text.replace(once, replacement);
  }

  function _replaceSheetPropertyDisplayValues(value, pattern, replacement, state) {
    if (typeof value === 'string') return _replaceStringValue(value, pattern, replacement, state);
    if (Array.isArray(value)) return value.map(item => _replaceSheetPropertyDisplayValues(item, pattern, replacement, state));
    if (!value || typeof value !== 'object') return value;
    const out = { ...value };
    ['value', 'note', 'rich_html'].forEach((key) => {
      if (typeof out[key] === 'string') out[key] = _replaceStringValue(out[key], pattern, replacement, state);
    });
    return out;
  }

  function _replaceSheetDisplayFrontmatter(frontmatter, pattern, replacement, state) {
    const next = { ...(frontmatter || {}) };
    ['title', 'name', 'display_name'].forEach((key) => {
      if (typeof next[key] === 'string') next[key] = _replaceStringValue(next[key], pattern, replacement, state);
    });
    if (next.properties && typeof next.properties === 'object' && !Array.isArray(next.properties)) {
      next.properties = Object.fromEntries(Object.entries(next.properties).map(([name, value]) => [
        name,
        _replaceSheetPropertyDisplayValues(value, pattern, replacement, state),
      ]));
    }
    return next;
  }

  async function _replaceInSheetStoreEntry(provider, path, body, pattern) {
    const stored = await _readSheetStoreEntry(provider, path);
    if (!stored) return null;
    throw new Error('シート構造ストアは通常の検索置換に対応していません');
  }

  async function _cloudReplace(provider, body, options = {}) {
    const path = _normalizeFolderPath(body?.path || '');
    const q = String(body?.search || '');
    if (!path || !q) throw new Error('path, search は必須です');
    if (_isProductionManagementFolderNotePath(path)) {
      throw new Error('制作管理の列定義ファイルは一括置換から変更できません');
    }
    const pattern = _searchPattern(q, _truthy(body?.case), _truthy(body?.regex));
    if (!pattern) throw new Error('無効な正規表現');
    const storeResult = await _replaceInSheetStoreEntry(provider, path, body || {}, pattern);
    if (storeResult) return storeResult;
    const entry = await _resolveEntryHandle(provider, path);
    if (!entry || entry.kind !== 'file') throw new Error('ファイルが見つかりません');
    const lower = path.toLowerCase();
    if (lower.endsWith('.mel-form') || lower.endsWith('.mel-board') || lower.endsWith('.mel-sheet') || lower.endsWith('.mel-timer')) {
      await _readVerifiedSearchReplaceText(provider, path);
    }
    if (![...SEARCH_TEXT_EXTS].some(ext => lower.endsWith(ext)) && !_isPackagedNotePath(path)) throw new Error('この形式は通常の検索置換に対応していません');
    await _requireUnlocked(provider, path, { action: 'replace' });
    const { text: content, revision, bytes: originalBytes, attachments: packagedAttachments } = await _readVerifiedSearchReplaceText(provider, path);
    if (!revision || typeof provider?.uploadBytesConditional !== 'function') {
      const error = new Error('厳密な競合検出に対応していないため検索置換を中止しました');
      error.status = 503;
      error.code = 'strict_cas_unavailable';
      throw error;
    }
    const expectedRevision = String(body?.etag || '').trim();
    if (expectedRevision && revision !== expectedRevision) {
      const error = new Error('確認後に置換対象が更新されたため、一括置換を中止しました');
      error.status = 409;
      error.code = 'replace_target_changed';
      error.path = path;
      throw error;
    }
    const state = { count: 0, replaceAll: _truthy(body?.all), remaining: _truthy(body?.all) ? Number.POSITIVE_INFINITY : 1 };
    let next;
    if (lower.endsWith('.mel-scenario')) {
      const document = _scenarioSearchReplaceDocument(content, path);
      const replacement = String(body?.replace ?? '');
      _scenarioDisplayFields(document).some(({ owner, key }) => {
        owner[key] = _replaceStringValue(owner[key], pattern, replacement, state);
        return state.remaining === 0;
      });
      next = JSON.stringify(document, null, 2);
    } else {
      next = _replaceStringValue(content, pattern, String(body?.replace ?? ''), state);
    }
    const nextBytes = packagedAttachments
      ? (state.count > 0 ? await window.MeldexDocumentPackage.encode(path, next, packagedAttachments) : originalBytes)
      : new TextEncoder().encode(next);
    if (state.count > 0) {
      _rejectProductionReservedLegacyPropertyObject(_dirname(path), _parseFrontmatter(next).frontmatter?.properties);
    }
    if (options.prepareOnly) {
      return { path, count: state.count, revision, originalBytes, nextBytes };
    }
    if (state.count > 0) {
      await provider.uploadBytesConditional(path, nextBytes, revision);
    }
    return { ok: true, count: state.count };
  }

  async function _cloudReplaceBatch(provider, body) {
    const targets = body?.targets;
    if (!Array.isArray(targets) || !targets.length) throw Object.assign(new Error('targets は1件以上必要です'), { status: 400 });
    if (targets.length > 500) throw Object.assign(new Error('一度に置換できるファイルは500件までです'), { status: 413 });
    const search = String(body?.search || '');
    if (!search) throw Object.assign(new Error('search は必須です'), { status: 400 });

    const common = {
      search,
      replace: String(body?.replace ?? ''),
      case: _truthy(body?.case),
      regex: _truthy(body?.regex),
      all: _truthy(body?.all),
    };
    const plans = [];
    const seen = new Set();
    for (const item of targets) {
      const path = _normalizeFolderPath(item?.path || '');
      const etag = String(item?.etag || '').trim();
      const key = path.toLowerCase();
      if (!path || !etag) throw Object.assign(new Error('各置換対象には検索時のetagが必要です'), { status: 428 });
      if (seen.has(key)) throw Object.assign(new Error(`置換対象が重複しています: ${path}`), { status: 400 });
      seen.add(key);
      plans.push(await _cloudReplace(provider, { ...common, path, etag }, { prepareOnly: true }));
    }

    const changed = plans.filter(plan => plan.count > 0);
    if (!changed.length) return { ok: true, count: 0, file_count: 0, reverted: false };
    const committed = [];
    try {
      for (const plan of changed) {
        const saved = await provider.uploadBytesConditional(plan.path, plan.nextBytes, plan.revision);
        const committedRevision = String(saved?.revision || saved?.rev || '').trim();
        if (!committedRevision) throw Object.assign(new Error('置換後の世代を確認できません'), { status: 503, code: 'strict_cas_unavailable' });
        committed.push({ plan, committedRevision });
      }
    } catch (error) {
      const compensationFailures = [];
      for (const entry of [...committed].reverse()) {
        try {
          await provider.uploadBytesConditional(entry.plan.path, entry.plan.originalBytes, entry.committedRevision);
        } catch (rollbackError) {
          compensationFailures.push({ path: entry.plan.path, error: String(rollbackError?.message || rollbackError) });
        }
      }
      if (compensationFailures.length) {
        const failed = new Error('一括置換の補償復旧に失敗しました。対象ファイルを再読込してください');
        failed.status = 500;
        failed.code = 'replace_batch_compensation_failed';
        failed.failures = compensationFailures;
        throw failed;
      }
      const reverted = new Error('一括置換は完了できなかったため、変更済みファイルを元に戻しました');
      reverted.status = Number(error?.status || 500);
      reverted.code = 'replace_batch_reverted';
      throw reverted;
    }
    const restoreId = _cloudStashReplaceBatchRestore(committed.map(entry => ({
      path: entry.plan.path, before: entry.plan.originalBytes, after: entry.plan.nextBytes, revision: entry.committedRevision,
    })));
    return {
      ok: true,
      count: changed.reduce((sum, plan) => sum + plan.count, 0),
      file_count: changed.length,
      reverted: false,
      // 取り消し・やり直し用。控えが大きすぎて持てない時は空。
      restore_id: restoreId,
      files: committed.map(entry => ({ path: entry.plan.path })),
    };
  }

  // 一括置換の取り消し・やり直し用の控え（置換前後の内容と、書いた直後の世代）。画面の履歴と同じく
  // この画面を開いている間だけ持つ。件数と合計サイズに上限を置き、古いものから捨てる。
  const _cloudReplaceBatchRestoreStash = new Map();
  function _cloudStashReplaceBatchRestore(files) {
    const sizeOf = bytes => Number(bytes?.byteLength ?? bytes?.length ?? 0);
    const size = files.reduce((sum, item) => sum + sizeOf(item.before) + sizeOf(item.after), 0);
    if (!files.length || size > 64 * 1024 * 1024) return '';
    const id = (globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random().toString(16).slice(2)).replace(/-/g, '');
    _cloudReplaceBatchRestoreStash.set(id, { files, state: 'applied', size });
    let total = 0;
    _cloudReplaceBatchRestoreStash.forEach(entry => { total += entry.size; });
    while (_cloudReplaceBatchRestoreStash.size > 8 || total > 64 * 1024 * 1024) {
      const oldest = _cloudReplaceBatchRestoreStash.keys().next().value;
      total -= _cloudReplaceBatchRestoreStash.get(oldest).size;
      _cloudReplaceBatchRestoreStash.delete(oldest);
    }
    return id;
  }

  // 置換が書いた直後の世代のままのファイルだけを条件付きで書き戻す。他で更新されていれば、その書き込みは
  // 断られるので、書き戻した分を元へ戻して全体を失敗にする（一部だけ戻した状態を成功として返さない）。
  async function _cloudReplaceBatchRestore(provider, body) {
    const restoreId = String(body?.restore_id || '').trim();
    const direction = String(body?.direction || 'undo').trim();
    if (direction !== 'undo' && direction !== 'redo') throw Object.assign(new Error('direction は undo か redo です'), { status: 400 });
    const entry = _cloudReplaceBatchRestoreStash.get(restoreId);
    if (!entry) {
      throw Object.assign(new Error('一括置換の取り消し用の控えが残っていません。各ファイルの版の履歴から戻してください'),
        { status: 410, code: 'replace_batch_restore_expired' });
    }
    if (entry.state !== (direction === 'undo' ? 'applied' : 'undone')) {
      throw Object.assign(new Error('一括置換は既に' + (direction === 'undo' ? '取り消し済みです' : 'やり直し済みです')), { status: 409 });
    }
    const sourceKey = direction === 'undo' ? 'after' : 'before';
    const targetKey = direction === 'undo' ? 'before' : 'after';
    const committed = [];
    try {
      for (const item of entry.files) {
        const saved = await provider.uploadBytesConditional(item.path, item[targetKey], item.revision);
        const revision = String(saved?.revision || saved?.rev || '').trim();
        if (!revision) throw Object.assign(new Error('書き戻し後の世代を確認できません'), { status: 503, code: 'strict_cas_unavailable' });
        committed.push({ item, revision });
      }
    } catch (error) {
      const compensationFailures = [];
      for (const done of [...committed].reverse()) {
        try {
          const back = await provider.uploadBytesConditional(done.item.path, done.item[sourceKey], done.revision);
          const backRevision = String(back?.revision || back?.rev || '').trim();
          if (!backRevision) throw new Error('元へ戻した後の世代を確認できません');
          done.item.revision = backRevision;
        } catch (rollbackError) {
          compensationFailures.push({ path: done.item.path, error: String(rollbackError?.message || rollbackError) });
        }
      }
      if (compensationFailures.length) {
        _cloudReplaceBatchRestoreStash.delete(restoreId);
        const failed = new Error('一括置換の書き戻しを元へ戻せませんでした。対象ファイルを再読込してください');
        failed.status = 500;
        failed.code = 'replace_batch_compensation_failed';
        failed.failures = compensationFailures;
        throw failed;
      }
      const conflict = Number(error?.status || 0) === 409 || Number(error?.status || 0) === 412;
      const reverted = new Error(conflict
        ? '置換の後に更新されたファイルがあるため、一括では戻せません（変更は元に戻しました）'
        : '一括置換の書き戻しは完了できなかったため、変更済みファイルを元に戻しました');
      reverted.status = Number(error?.status || 500);
      reverted.code = conflict ? 'replace_batch_restore_conflict' : 'replace_batch_reverted';
      throw reverted;
    }
    committed.forEach(done => { done.item.revision = done.revision; });
    entry.state = direction === 'undo' ? 'undone' : 'applied';
    return { ok: true, file_count: entry.files.length, direction, files: entry.files.map(item => ({ path: item.path })) };
  }

  // ふりがな列の対象。rubyBaseProp があれば、その列の値の読み（無ければトピック名の読み）。
  function _cloudRubyBaseOf(name, spec) {
    const base = String(spec?.rubyBaseProp || '').trim();
    return base && base !== name ? base : '';
  }

  function _cloudLinkDictFuriganaSpec(note) {
    const propertyTypes = note?.frontmatter?.property_types;
    if (!propertyTypes || typeof propertyTypes !== 'object' || Array.isArray(propertyTypes)) return { keys: [], pairs: [] };
    const furigana = Object.entries(propertyTypes)
      .filter(([, spec]) => spec && typeof spec === 'object' && spec.type === 'furigana');
    return {
      keys: furigana.filter(([name, spec]) => !_cloudRubyBaseOf(name, spec)).map(([name]) => name),
      pairs: furigana.filter(([name, spec]) => _cloudRubyBaseOf(name, spec))
        .map(([name, spec]) => [name, _cloudRubyBaseOf(name, spec)]),
    };
  }

  function _cloudAdoptedValue(props, key) {
    const values = (Array.isArray(props?.[key]) ? props[key] : []).filter(item => String(item?.value || '').trim());
    const adopted = values.find(item => ['採用', '掲載済み'].includes(String(item?.status || '').trim())) || values[0];
    return adopted ? String(adopted.value).trim() : '';
  }

  function _cloudLinkDictReadings(props, rubyKeys) {
    const readings = [];
    const seen = new Set();
    for (const key of rubyKeys) {
      const values = Array.isArray(props?.[key]) ? props[key] : [];
      for (const item of values) {
        const value = String(item?.value || '').trim();
        if (!value) continue;
        const status = String(item?.status || '(未設定)').trim() || '(未設定)';
        const dedupeKey = `${value}\u0000${status}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        readings.push({ value, status });
      }
    }
    return readings;
  }

  // 辞書作りで使う読みの列（_cloudLinkDict が参照する列と同じ）。
  function _cloudLinkDictReadingProps(folderNote) {
    const furigana = _cloudLinkDictFuriganaSpec(folderNote);
    return [...new Set([...furigana.keys, ...furigana.pairs.flat(), 'ふりがな', 'ルビ', 'フリガナ', 'ruby'])];
  }

  // 覚えておくのは名前・場所・読みの列だけにする。行の全データを持ち続けない。
  function _slimCloudLinkDictRows(rows, folderNote) {
    const wanted = _cloudLinkDictReadingProps(folderNote);
    return rows.map(row => {
      const properties = {};
      for (const key of wanted) {
        if (Object.prototype.hasOwnProperty.call(row.properties || {}, key)) properties[key] = row.properties[key];
      }
      return { name: row.name, path: row.path, properties };
    });
  }

  // スマホ・タブレットはページが使えるメモリが小さいので、大きいシートを同時に組み立てない。
  function _cloudLinkDictParallelReads() {
    try { return window.matchMedia?.('(pointer: coarse)')?.matches ? 1 : 4; } catch { return 4; }
  }

  async function _cloudLinkDictRows(provider, dbPath, folderNote, status = null) {
    const release = _holdSheetShardTexts(provider, _joinPath(_normalizeFolderPath(dbPath), '_meldex_sheet.cloud.shard-'));
    const background = { done: null };
    try {
      return _slimCloudLinkDictRows(await _cloudLinkDictFullRows(provider, dbPath, folderNote, status, background), folderNote);
    } finally {
      // 目次の作り直しは読んだシャードを使うので、終わってから手放す。
      if (background.done) void background.done.finally(release);
      else release();
    }
  }

  async function _cloudLinkDictFullRows(provider, dbPath, folderNote, status, background) {
    const base = _normalizeFolderPath(dbPath);
    // 分割保管の大きいシートは、行の目次から材料を作る（読みに使う列があるシャードだけ読む）。
    // マニフェストはここで1回だけ読み、目次の確認と保管ファイルの読込の両方で使う（小さいシートの通信を増やさない）。
    const manifest = await _readSheetManifest(provider, base).catch(() => undefined);
    const indexed = manifest ? await _sheetLinkDictRowsFromIndex(provider, base,
      _cloudLinkDictReadingProps(folderNote), manifest).catch(() => null) : null;
    if (indexed?.rows) return indexed.rows;
    const light = manifest ? await _readSheetRowsForLinkDict(provider, base, manifest,
      _cloudLinkDictReadingProps(folderNote), indexed?.context, _cloudLinkDictParallelReads()).catch(() => null) : null;
    const store = light || await (async () => {
      const mode = folderNote ? await _sheetStoreMode(provider, base, undefined, { folderNote, manifest }) : undefined;
      return _sheetStoreForRead(provider, base, mode);
    })().catch(() => { if (status) status.failed = true; return null; });
    // 全体を読み終えたので、次からは目次で済むよう裏で目次を作り直す。
    if (store && indexed?.fallback) background.done = _refreshSheetIndexInBackground(provider, base, indexed.context);
    if (store) {
      // tombstone行（deleted:true）は削除済みのため、リンク辞書候補から除く。
      return Object.values(store.rows || {}).filter(row => !row?.deleted).map(row => ({
        name: _sheetStoreEntityName(row?.name || row?.file_name || row?.path),
        path: row?.path || _joinPath(base, _sheetStoreFileName(row?.name || row?.file_name)),
        properties: row?.frontmatter?.properties || {},
      }));
    }
    const rows = [];
    const items = await _listDirectoryEntries(provider, base);
    for (const item of items) {
      if (item.handle.kind !== 'file' || !item.name.endsWith('.md')
          || item.name.startsWith('_')) continue;
      const path = _joinPath(base, item.name);
      const parsed = await _readFrontmatterFile(provider, path);
      if (String(parsed.frontmatter?.type || '') !== 'settings-entry') continue;
      rows.push({
        name: item.name.replace(/\.md$/i, ''),
        path,
        properties: parsed.frontmatter?.properties || {},
      });
    }
    return rows;
  }

  function _cloudLinkDictMergeReadings(target, additions) {
    const identities = new Set((target.readings || []).map(item => `${item.value}\u0000${item.status}`));
    for (const item of additions || []) {
      const identity = `${item.value}\u0000${item.status}`;
      if (!item.value || identities.has(identity)) continue;
      identities.add(identity);
      target.readings.push({ value: item.value, status: item.status });
    }
    target.ruby = target.readings.find(item => item.status === '採用')?.value || '';
  }

  // リンク辞書の材料（シートごとのフォルダノートと行）は、そのシートの中のファイルの版が変わった時だけ読み直す。
  // 版は辞書を作る時に取る保存先の一覧（続きだけを読む）から分かるので、確認のための通信は増えない。
  // 以前は辞書を作るたびに全シートを1つずつ順に読み直しており、シートを開く・保存する・移動するたびに
  // 数十回のダウンロードが走って、移動などの通信を待たせていた（2026-12-05 利用者の報告）。
  const _cloudLinkDictSources = new WeakMap();
  const CLOUD_LINK_DICT_SOURCE_LIMIT = 500;

  function _cloudLinkDictSignatures(rows, dbPaths) {
    const owners = new Map(dbPaths.map(path => [_normalizeFolderPath(path).toLowerCase(), path]));
    const parts = new Map(dbPaths.map(path => [path, []]));
    const untrusted = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const lower = _normalizeFolderPath(row?.path || '').toLowerCase();
      for (let cut = lower.lastIndexOf('/'); cut > 0; cut = lower.lastIndexOf('/', cut - 1)) {
        const owner = owners.get(lower.slice(0, cut));
        if (!owner) continue;
        if (!row.revision) untrusted.add(owner);
        else parts.get(owner).push(lower + '\u0000' + row.revision);
      }
    }
    const signatures = new Map();
    if (!Array.isArray(rows)) return signatures;
    for (const [path, list] of parts) {
      if (!untrusted.has(path)) signatures.set(path, list.sort().join('\u0001'));
    }
    return signatures;
  }

  async function _cloudLinkDictSource(provider, db, signature, scope) {
    let cache = _cloudLinkDictSources.get(provider);
    if (!cache) { cache = new Map(); _cloudLinkDictSources.set(provider, cache); }
    const key = scope && signature !== undefined ? JSON.stringify([scope, _normalizeFolderPath(db.path).toLowerCase()]) : '';
    const known = key ? cache.get(key) : null;
    if (known && known.signature === signature) return known;
    const status = { failed: false };
    const folderNote = await _folderFrontmatter(provider, db.path, { forDisplay: true })
      .catch(() => { status.failed = true; return null; });
    const rows = await _cloudLinkDictRows(provider, db.path, folderNote, status)
      .catch(() => { status.failed = true; return []; });
    const source = { signature, folderNote, rows };
    // 読めなかった時は覚えない（次の辞書作りでもう一度読む）
    if (key && !status.failed) {
      cache.delete(key);
      cache.set(key, source);
      if (cache.size > CLOUD_LINK_DICT_SOURCE_LIMIT) cache.delete(cache.keys().next().value);
    }
    return source;
  }

  async function _cloudLinkDict(provider, url) {
    const work = _normalizeFolderPath(url.searchParams.get('work') || '');
    const dbs = [];
    const baseKind = work ? await _databaseKind(provider, work).catch(() => '') : '';
    if (baseKind === 'settings-db') dbs.push({ path: work, kind: baseKind });
    const listing = {};
    dbs.push(...await _findDatabaseFolders(provider, work, 6, listing));
    const sheets = dbs.filter(db => !db.kind || db.kind === 'settings-db');
    const signatures = _cloudLinkDictSignatures(listing.rows, sheets.map(db => db.path));
    const scope = Array.isArray(listing.rows) ? String(listing.rows.find(row => row?.cacheScope)?.cacheScope || '') : '';
    // 読み直しが要るシートは少数ずつ並行に読む（順に読むと件数ぶん待たされる）。辞書への反映はシートの順のまま。
    const sources = new Array(sheets.length);
    let nextSheet = 0;
    await Promise.all(Array.from({ length: Math.min(_cloudLinkDictParallelReads(), sheets.length) }, async () => {
      while (nextSheet < sheets.length) {
        const index = nextSheet++;
        sources[index] = await _cloudLinkDictSource(provider, sheets[index], signatures.get(sheets[index].path), scope);
      }
    }));
    const entries = [];
    const byText = new Map();
    const baseEntries = [];
    for (const [index, db] of sheets.entries()) {
      const { folderNote, rows } = sources[index];
      const furigana = _cloudLinkDictFuriganaSpec(folderNote);
      const based = new Set(furigana.pairs.map(([name]) => name));
      const rubyKeys = [...new Set([...furigana.keys, 'ふりがな', 'ルビ', 'フリガナ', 'ruby'])].filter(name => !based.has(name));
      rows.forEach(row => {
        furigana.pairs.forEach(([furiganaProp, baseProp]) => {
          const text = _cloudAdoptedValue(row.properties, baseProp);
          const readings = _cloudLinkDictReadings(row.properties, [furiganaProp]);
          if (text.length < 2 || !readings.length) return;
          baseEntries.push({
            text, type: 'entity', path: row.path || _joinPath(db.path, _sheetStoreFileName(row.name)),
            entity: String(row.name || '').trim(), ruby: '', readings,
          });
        });
      });
      rows.forEach(row => {
        const text = String(row.name || '').trim();
        if (text.length < 2) return;
        const readings = _cloudLinkDictReadings(row.properties, rubyKeys);
        const current = byText.get(text);
        if (current) {
          _cloudLinkDictMergeReadings(current, readings);
          return;
        }
        const entry = {
          text,
          type: 'entity',
          path: row.path || _joinPath(db.path, _sheetStoreFileName(text)),
          entity: text,
          ruby: '',
          readings: [],
        };
        _cloudLinkDictMergeReadings(entry, readings);
        byText.set(text, entry);
        entries.push(entry);
      });
    }
    // 列の値に付く読みは、同じ文字列のトピック名より後に加える（デスクトップ版と同じ）
    baseEntries.forEach(item => {
      const current = byText.get(item.text);
      if (current) { _cloudLinkDictMergeReadings(current, item.readings); return; }
      const entry = { ...item, readings: [] };
      _cloudLinkDictMergeReadings(entry, item.readings);
      byText.set(item.text, entry);
      entries.push(entry);
    });
    entries.sort((a, b) => b.text.length - a.text.length);
    return { entries };
  }

  async function _cloudRubyReading(provider, url) {
    const query = String(url.searchParams.get('text') || '').trim();
    if (!query) return { ruby: null, candidates: [] };
    const work = url.searchParams.get('work') || '';
    const dictUrl = new URL('http://x/link-dict');
    if (work) dictUrl.searchParams.set('work', work);
    const dict = await _cloudLinkDict(provider, dictUrl).catch(() => ({ entries: [] }));
    const folded = query.toLowerCase();
    const exact = [];
    const loose = [];
    (dict.entries || []).forEach((entry) => {
      const text = String(entry.text || '').trim();
      const ruby = String(entry.ruby || '').trim();
      if (!text || !ruby) return;
      const candidate = { text, ruby, path: entry.path || '' };
      if (text === query) exact.push(candidate);
      else if (text.toLowerCase() === folded) loose.push(candidate);
    });
    const candidates = exact.concat(loose);
    return { ruby: candidates.length ? candidates[0].ruby : null, candidates };
  }

  // ルビ設定ポップアップの「シートに登録」（デスクトップ版 /api/ruby-sheets と同じ形）。
  // フォルダノートだけを読み、ふりがな型（または旧名 ふりがな/ルビ/フリガナ/ruby）の列を持つ
  // シートを作品フォルダ → ソースフォルダの順に返す。フォルダノートの読み取りは並列にする。
  const _CLOUD_RUBY_SHEET_LEGACY = ['ふりがな', 'ルビ', 'フリガナ', 'ruby'];
  async function _cloudRubySheetColumns(provider, dbPath) {
    try {
      const note = await _folderFrontmatter(provider, dbPath);
      const types = note?.frontmatter?.property_types;
      if (!types || typeof types !== 'object' || Array.isArray(types)) return [];
      const based = new Set(Object.entries(types).filter(([name, spec]) => _cloudRubyBaseOf(name, spec)).map(([name]) => name));
      const furigana = Object.entries(types)
        .filter(([name, spec]) => spec && typeof spec === 'object' && spec.type === 'furigana' && !based.has(name))
        .map(([name]) => name);
      const legacy = Object.keys(types).filter(name => _CLOUD_RUBY_SHEET_LEGACY.includes(name) && !furigana.includes(name) && !based.has(name));
      return furigana.concat(legacy);
    } catch {
      return [];
    }
  }

  async function _cloudRubySheets(provider, url) {
    const work = _normalizeFolderPath(url.searchParams.get('work') || '');
    const roots = [];
    if (work) roots.push({ kind: 'work', label: '作品フォルダ', root: work, depth: 6 });
    roots.push({ kind: 'source', label: 'ソースフォルダ', root: '', depth: 4 });
    const seen = new Set();
    const groups = [];
    for (const group of roots) {
      const dbs = [];
      const baseKind = group.root ? await _databaseKind(provider, group.root).catch(() => '') : '';
      if (baseKind === 'settings-db') dbs.push({ path: group.root, kind: baseKind });
      dbs.push(...await _findDatabaseFolders(provider, group.root, group.depth).catch(() => []));
      const targets = dbs.filter(db => db.kind === 'settings-db' && !seen.has(db.path));
      targets.forEach(db => seen.add(db.path));
      const columns = await Promise.all(targets.map(db => _cloudRubySheetColumns(provider, db.path)));
      const sheets = [];
      targets.forEach((db, index) => {
        if (!columns[index].length) return;
        const rel = group.root && db.path.startsWith(group.root + '/') ? db.path.slice(group.root.length + 1) : db.path;
        sheets.push({ path: db.path, name: _basename(db.path), relPath: rel || _basename(db.path), furiganaProps: columns[index] });
      });
      sheets.sort((a, b) => a.relPath.localeCompare(b.relPath, 'ja'));
      groups.push({ kind: group.kind, label: group.label, rootName: _basename(group.root) || '', sheets });
    }
    return { groups, truncated: false };
  }

  async function _cloudRubySheetEntry(provider, url) {
    const sheet = _normalizeFolderPath(url.searchParams.get('sheet') || '');
    const name = String(url.searchParams.get('name') || '').trim();
    if (!sheet || !name) {
      const error = new Error('sheet, name は必須です');
      error.status = 400;
      throw error;
    }
    const columns = await _cloudRubySheetColumns(provider, sheet);
    const rows = await _cloudLinkDictRows(provider, sheet).catch(() => []);
    const row = rows.find(item => String(item.name || '').trim() === name);
    if (!row) return { exists: false, furiganaProps: columns, readings: [], path: '' };
    return {
      exists: true,
      furiganaProps: columns,
      readings: _cloudLinkDictReadings(row.properties, columns),
      path: row.path || _joinPath(sheet, _sheetStoreFileName(name)),
    };
  }

  async function _handleCalendar(provider, method, body, url, pathname) {
    const historyRoute = pathname.match(/^\/cal\/history\/(event|todo|shift)\/([^/]+)(?:\/([^/]+)(\/restore)?)?$/);
    if (historyRoute) {
      const kind = historyRoute[1];
      const itemId = decodeURIComponent(historyRoute[2]);
      const versionId = historyRoute[3] ? decodeURIComponent(historyRoute[3]) : '';
      if (method === 'GET' && !versionId) return _calendarHistoryList(provider, kind, itemId);
      if (method === 'GET' && versionId && !historyRoute[4]) return _calendarHistoryCompare(provider, kind, itemId, versionId);
      if (method === 'POST' && versionId && historyRoute[4]) {
        const leaseToken = String(body?._calendar_lease_token || '').trim();
        return _withCloudCalendarLease(provider, leasedProvider => _calendarHistoryRestore(
          leasedProvider, kind, itemId, versionId, String(body?.expectedRevision || ''),
        ), leaseToken);
      }
      return NOT_HANDLED;
    }
    if (pathname === '/cal/sync/status' && method === 'GET') {
      return { enabled: true, configured: false, ical: true, google: false, microsoft: false, caldav: false };
    }
    if (pathname === '/cal/sync/ical/export' && method === 'GET') {
      return { ok: true, mime: 'text/calendar;charset=utf-8', filename: 'meldex-calendar.ics', content: _icalExport(await _calendarList(provider, 'events', url)) };
    }
    if (pathname === '/cal/sync/ical/import' && method === 'POST') {
      return _withCloudCalendarLease(provider, leasedProvider => _importCalendarStoreIcs(leasedProvider, body || {}));
    }
    if (/^\/cal\/sync\//.test(pathname)) return { ok: false, unsupported: true, error: 'Cloud BETAでは外部カレンダー同期リレー未設定のため無効です' };
    if (pathname === '/cal/alerts' && method === 'GET') {
      return _calendarAlerts(provider, url);
    }
    if (pathname === '/cal/export/attendance-csv' && method === 'GET') {
      return _cloudAttendanceCsv(provider, url);
    }
    const route = pathname.match(/^\/cal\/(calendars|events|tasks|time|shifts|schedule-templates)(?:\/([^/]+))?$/);
    if (!route) return NOT_HANDLED;
    const name = route[1] === 'schedule-templates' ? 'schedule-templates' : route[1];
    const id = route[2] ? decodeURIComponent(route[2]) : '';
    const leaseToken = String(body?._calendar_lease_token || '').trim();
    const routeBody = { ...(body || {}) };
    delete routeBody._calendar_lease_token;
    if (method === 'GET' && !id) return _calendarList(provider, name, url, leaseToken);
    if (method === 'GET' && id && ['events', 'tasks', 'shifts'].includes(name)) {
      const visibleRows = await _calendarList(provider, name, url, leaseToken);
      const row = visibleRows.find(item => String(item?.id) === String(id));
      if (!row) throw _calendarError('対象が見つからないか、参照権限がありません', 404, 'CALENDAR_ROW_NOT_FOUND');
      return row;
    }
    if (method === 'POST' && !id) return _withCloudCalendarLease(provider, leasedProvider => _calendarCreate(leasedProvider, name, routeBody), leaseToken);
    if (method === 'PUT' && id) return _withCloudCalendarLease(provider, leasedProvider => _calendarUpdate(leasedProvider, name, id, routeBody), leaseToken);
    if (method === 'DELETE' && id) return _withCloudCalendarLease(provider, leasedProvider => _calendarDelete(leasedProvider, name, id), leaseToken);
    return NOT_HANDLED;
  }

  function _fallbackModels(provider) {
    const key = String(provider || '').toLowerCase();
    // Desktopの推奨一覧と同じ候補を返す。Cloudでは常にこの経路を使う。
    const catalog = {
      gemini: ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.6-flash'],
      anthropic: ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
      openai: ['gpt-6-luna', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.4-mini', 'gpt-5.5'],
      local_llm: ['llama3.1', 'qwen4:35b-a3b', 'qwen4-35b-a3b', 'qwen2.5', 'mistral', 'gemma3'],
    };
    return (catalog[key] || catalog.gemini).map(id => ({ id, name: id }));
  }

  function _cloudRole() {
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    return {
      access: String(state.access || state.role || '').toLowerCase(),
      isOwner: state.isOwner === true,
    };
  }

  async function assertOwnerWrite(provider, path) {
    const role = _cloudRole();
    if (role.access === 'viewer' || document.body?.dataset?.cloudReadonly === '1') {
      throw new Error('閲覧専用モードではCloud保存APIキーを更新できません');
    }
    if (typeof provider?.assertOwnerWrite === 'function') {
      return provider.assertOwnerWrite(path);
    }
    if (!role.isOwner) {
      throw new Error('Cloud保存APIキーの作成・更新・削除は管理者のみ可能です');
    }
    return { ok: true, path: _normalizeFolderPath(path) };
  }

  async function _requireCloudSecretWritable(provider) {
    const ledger = window.MeldexWorkspaceLedgerIO;
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!ledger || typeof ledger.listJoinedWorkspaces !== 'function' || !resolver) {
      throw new Error('個人Dropbox領域か判定できないため、Cloud保存APIキーを書き込めません');
    }
    try {
      const joined = ledger.listJoinedWorkspaces();
      if (!Array.isArray(joined)) throw new Error('workspace-ledger-unavailable');
    } catch {
      throw new Error('個人Dropbox領域か判定できないため、Cloud保存APIキーを書き込めません');
    }
    const info = await resolver.resolveConnectionInfo(provider);
    if (info.isSharedWorkspace) {
      throw new Error('Cloud保存APIキーは共有ワークスペースへ保存できません');
    }
  }

  function _secretAuth() {
    const auth = window.MeldexDropboxAuth;
    if (!auth || typeof auth.apiRpc !== 'function' || typeof auth.apiContent !== 'function') {
      throw new Error('Dropboxへ接続してください');
    }
    return auth;
  }

  async function _readCloudSecretEnvelope() {
    try {
      const response = await _secretAuth().apiContent(
        'files/download',
        { path: SECRET_FILE },
        undefined,
        { namespaceKind: 'home', checkMissing: true },
      );
      return JSON.parse(await response.text());
    } catch (error) {
      if (/not_found|path_lookup|path\/not_found/i.test(String(error?.message || error))) return null;
      throw error;
    }
  }

  async function _writeCloudSecretEnvelope(envelope) {
    const bytes = new TextEncoder().encode(JSON.stringify(envelope));
    await _secretAuth().apiContent(
      'files/upload',
      { path: SECRET_FILE, mode: 'overwrite', autorename: false, mute: false },
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes },
      { namespaceKind: 'home' },
    );
  }

  async function _deleteCloudSecretEnvelope() {
    try {
      await _secretAuth().apiRpc(
        'files/delete_v2',
        { path: SECRET_FILE },
        { namespaceKind: 'home' },
      );
      return true;
    } catch (error) {
      if (/not_found|path_lookup|path\/not_found/i.test(String(error?.message || error))) return false;
      throw error;
    }
  }

  handlers.push(async function _dropboxExpandedFeatureHandler({ method, body, url, pathname, signal, headers }) {
    if (pathname === '/file-path' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return { path: await provider.resolveFileIdentity(url.searchParams.get('id'), url.searchParams.get('hint') || '') };
    }
    if (pathname === '/form-publication/prepare' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const path = _normalizeFolderPath(body?.path || '');
      await _requireUnlocked(provider, path, { action: 'form-publication' });
      const doc = window.MeldexFormDocument.parse(await _readFormBody(provider, path));
      const sheetPath = await _resolvePublishedSheet(provider, doc.sheet);
      await _requireUnlocked(provider, sheetPath, { action: 'form-publication' });
      const [source, sheet] = await Promise.all([provider.getMetadata(path), provider.getMetadata(sheetPath)]);
      if (!source?.id || !sheet?.id) throw new Error('フォームとシートの識別番号を確認できません');
      return { form_source_id: doc.publish?.form_source_id || source.id, sheet_cloud_id: sheet.id,
        sheet_id: doc.sheet.id || '', sheet_path: sheetPath,
        receipt_store_path: doc.publish?.receipt_store?.path || _joinPath(_dirname(path), '_meldex-form-receipts/' + crypto.randomUUID().replace(/-/g, '')) };
    }
    if (pathname === '/form-publication/import' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const source = _normalizeFolderPath(body?.source_path || '');
      await _requireUnlocked(provider, source, { action: 'form-response-import' });
      const doc = window.MeldexFormDocument.parse(await _readFormBody(provider, source));
      const cfg = doc.publish || {};
      if (!cfg.form_submit_enabled || cfg.form_submit_token !== body?.token || cfg.form_source_id !== body?.form_source_id)
        throw Object.assign(new Error('フォームの受付が停止・変更されています'), { status: 403 });
      const id = String(body?.submission_id || '');
      if (!/^[a-f0-9]{32}$/.test(id) || !body.fields || Array.isArray(body.fields) || typeof body.fields !== 'object')
        throw new Error('回答の形式が不正です');
      const parent = await _resolvePublishedSheet(provider, doc.sheet);
      const metadata = (await _folderFrontmatter(provider, parent)).frontmatter || {};
      const invalid = window.MeldexDbFormModel.validatePublicFields(doc, body.fields, metadata.property_types || {});
      if (invalid) throw Object.assign(new Error(invalid), { status: 400 });
      // The durable private receipt also survives deleting an imported row and
      // losing browser storage; an old packet must never resurrect that row.
      await _requireUnlocked(provider, parent, { action: 'form-response-import' });
      const result = await window.MeldexCloudFormRelay.withReceipt(cfg, id, body.fields, {
        read: async path => {
          const meta = await provider.refreshMetadata(path);
          return meta ? { content: await provider.readText(path), etag: meta.rev } : null;
        },
        write: async (path, content, etag) => {
          await _requireUnlocked(provider, path, { action: 'form-response-receipt' });
          return provider.uploadBytesConditional(path, new TextEncoder().encode(content), etag);
        },
      }, async () => {
        const properties = await window.MeldexCloudFormRelay.normalizeImages(body.fields, metadata.property_types || {}, async (bytes, ext, hash) => {
          const attachments = window.MeldexSheetAttachments;
          const folder = attachments.attachmentFolderNameFromFrontmatter(metadata) || attachments.ATTACHMENT_FOLDER_NAME;
          const dir = _joinPath(parent, folder), path = _joinPath(dir, hash + '.' + ext);
          await _requireUnlocked(provider, dir, { action: 'form-response-image' });
          if (!metadata.attachment_folder) {
            await _directoryHandle(provider, dir, true);
            await _putDbMetadata(provider, parent, { attachment_folder: folder });
            metadata.attachment_folder = folder;
          }
          if (!await _pathExists(provider, path)) {
            const aftercare = window.MeldexCreatedImageIdentityAftercare;
            const prepared = await aftercare.prepare(provider, path, bytes, { source: 'public-form', filename: hash + '.' + ext });
            try { if (prepared.mode === 'not-image' || prepared.publish_required) await provider.uploadBytesConditional(path, bytes, null); }
            catch (error) { await aftercare.cancel(provider, prepared, error?.message).catch(console.warn); throw error; }
            await aftercare.record(provider, path, bytes, { source: 'public-form', prepared });
          }
          return path;
        });
        return _createEntity(provider, { parent_path: parent, name: 'フォーム回答-' + id,
          properties, source: 'public-form', reviewed: false }, id);
      });
      return { ok: true, submission_id: id, replayed: !!result.replayed };
    }
    if (pathname === '/outliner/add' && method === 'POST' && ['database', 'calendar'].includes(String(body?.type || ''))) {
      const provider = await _requirePwaProvider('readwrite');
      const parent = _normalizeFolderPath(body?.parent || '');
      const rawTitle = window.GBPathUtils?.displayTitle?.validate(body?.label || '無題') || String(body?.label || '無題');
      const label = window.GBPathUtils?.displayTitle?.storageName(rawTitle) || _validateItemName(rawTitle,'label');
      const type = String(body?.type || '');
      await _requireUnlocked(provider, parent, { action: 'outliner-add-parent' });
      if (type === 'database') {
        const name = await _uniqueName(provider, parent, label, '');
        const path = _joinPath(parent, name);
        await _requireUnlocked(provider, path, { action: 'outliner-add-database' });
        await _ensureFolderNote(provider, path, 'settings-db',rawTitle !== label ? rawTitle : '');
        return { ok: true, node: { type: 'database', label: rawTitle !== label ? rawTitle : name, path } };
      }
      if (type === 'calendar') {
        const name = await _uniqueName(provider, parent, label, '');
        const path = _joinPath(parent, name);
        await _requireUnlocked(provider, path, { action: 'outliner-add-calendar' });
        await _ensureFolderNote(provider, path, 'calendar-db',rawTitle !== label ? rawTitle : '');
        return { ok: true, node: { type: 'calendar', label: rawTitle !== label ? rawTitle : name, path } };
      }
      throw new Error(`不正なタイプ: ${type}`);
    }

    if (pathname === '/quick-memo/config' && method === 'GET') return _quickMemoTarget(await _requirePwaProvider('read'));
    if (pathname === '/quick-memo/files' && method === 'GET') return _quickMemoFiles(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    if (pathname === '/quick-memo/batch' && method === 'GET') return _quickMemoBatchRead(
      await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('paths') || '[]',
    );
    if (pathname === '/quick-memo/batch' && method === 'POST') return _quickMemoBatchWrite(
      await _requirePwaProvider('readwrite'), url.searchParams.get('path') || '', body || {},
    );
    if (pathname === '/quick-memo/file' && ['GET', 'POST', 'PUT'].includes(method)) return _quickMemoFile(
      await _requirePwaProvider(method === 'GET' ? 'read' : 'readwrite'), url.searchParams.get('path') || '', method, body || {},
    );
    if (pathname === '/databases' && method === 'GET') return _listDatabases(await _requirePwaProvider('read'));
    if (pathname === '/pivot' && method === 'GET') return _readPivot(await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('status_filter') || '', signal,
      { windowLimit: Number(url.searchParams.get('window_limit') || 0) });
    if (pathname === '/pivot/window' && method === 'POST') return _readPivotWindowSlice(await _requirePwaProvider('read'), body || {}, signal);
    if (pathname === '/entity' && method === 'GET') return _readEntity(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    if (pathname === '/value' && method === 'PUT') return _updateValue(
      await _requirePwaProvider('readwrite'), url.searchParams.get('path') || '', body || {},
    );
    if (pathname === '/value' && method === 'POST') return _addValue(
      await _requirePwaProvider('readwrite'), body || {},
    );
    if (pathname === '/entity/create' && method === 'POST') return _createEntity(
      await _requirePwaProvider('readwrite'), body || {},
    );
    if (pathname === '/entity/rename' && method === 'POST') {
      const production = window.MeldexProductionManagement;
      if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(body?.path)
        && typeof production?.renameCloudManagedEntry === 'function') {
        return production.renameCloudManagedEntry(body || {});
      }
      return _renameEntity(await _requirePwaProvider('readwrite'), body || {});
    }
    if (pathname === '/import-csv' && method === 'POST') return _importCsvToDb(await _requirePwaProvider('readwrite'), body || {});
    // 画像列を編集するたびに呼ばれる後始末（画像の参照一覧の作り直し）。クラウド版では
    // 保存先全体を走査する処理を行わない（Dropbox越しの全走査は現実的な時間で終わらない）。
    // 参照一覧はデスクトップ版の不要画像の掃除だけが使うため、ここで何もしなくても
    // データは壊れない。**ただし空の参照一覧を書き戻してはならない**（掃除が
    // 「どこからも参照されていない」と誤判定して実データを消しうる）。
    // 未配線のままだと画像セルを触るたびに「操作を完了できませんでした」が出る。
    if (pathname === '/media/rebuild-refs' && method === 'POST') {
      return { ok: true, refs: {}, hash_count: 0, skipped: true, reason: 'cloud-no-index-rebuild' };
    }
    if (pathname === '/db-metadata' && method === 'GET') return _dbMetadata(await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('include_form') === 'true');
    if (pathname === '/db-metadata' && method === 'PUT') return _putDbMetadata(await _requirePwaProvider('readwrite'), url.searchParams.get('path') || '', body || {});
    if (pathname === '/db-property/rename' && method === 'PUT') return _renameDbProperty(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/sheet-search' && method === 'GET') return _sheetSearch(await _requirePwaProvider('read'), url);
    if (pathname === '/global-index' && method === 'GET') return _globalIndex(await _requirePwaProvider('read'));
    if (pathname === '/search-unified' && method === 'GET') return _cloudUnifiedSearch(await _requirePwaProvider('read'), url);
    if (pathname === '/search' && method === 'GET') return _cloudSearch(await _requirePwaProvider('read'), url);
    if (pathname === '/replace' && method === 'PUT') return _cloudReplace(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/replace-batch' && method === 'PUT') return _cloudReplaceBatch(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/replace-batch/restore' && method === 'PUT') return _cloudReplaceBatchRestore(await _requirePwaProvider('readwrite'), body || {});
    if (pathname === '/link-dict' && method === 'GET') return _cloudLinkDict(await _requirePwaProvider('read'), url);
    // ルビの読み取得。デスクトップ版の /api/ruby と同じく、リンク辞書が集めた
    // 「ふりがな」系プロパティから引く（外部の日本語解析は使わない）。
    if (pathname === '/ruby' && method === 'GET') return _cloudRubyReading(await _requirePwaProvider('read'), url);
    if (pathname === '/ruby-sheets' && method === 'GET') return _cloudRubySheets(await _requirePwaProvider('read'), url);
    if (pathname === '/ruby-sheets/entry' && method === 'GET') return _cloudRubySheetEntry(await _requirePwaProvider('read'), url);

    if (pathname === '/version/current-db-snapshot' && method === 'GET') {
      return _readCurrentDbSnapshot(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read-db' && method === 'GET') {
      return _readDbVersionSnapshot(await _requirePwaProvider('read'), url.searchParams.get('path') || '', url.searchParams.get('version') || '');
    }
    if (/^\/version\/(list-db|save-db|restore-db|delete-db|undelete-db)/.test(pathname)) {
      const route = pathname.replace('-db', '-folder');
      return window.MeldexDataAccess.requestJson(route + (url.search || ''), { method, body: { ...body, include_annotations: true }, headers });
    }

    if (pathname === '/calendar-db/events' && method === 'GET') return _calendarDbEvents(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
    if (pathname === '/calendar-db/events' && method === 'POST') return _calendarDbCreate(await _requirePwaProvider('readwrite'), body || {});
    if (/^\/calendar-db\/events\/[^/]+$/.test(pathname) && method === 'PUT') {
      return _calendarDbUpdate(await _requirePwaProvider('readwrite'), decodeURIComponent(pathname.split('/').pop()), body || {});
    }
    if (/^\/calendar-db\/events\/[^/]+$/.test(pathname) && method === 'DELETE') {
      return _calendarDbDelete(await _requirePwaProvider('readwrite'), decodeURIComponent(pathname.split('/').pop()), url.searchParams.get('db_path') || body?.db_path || '');
    }
    if (pathname === '/calendar-db/ical/export' && method === 'GET') {
      const events = await _calendarDbEvents(await _requirePwaProvider('read'), url.searchParams.get('path') || '');
      return { ok: true, mime: 'text/calendar;charset=utf-8', filename: 'meldex-calendar-db.ics', content: _icalExport(events) };
    }
    if (pathname === '/calendar-db/ical/import' && method === 'POST') return _importCalendarDbIcs(await _requirePwaProvider('readwrite'), body || {});
    if (/^\/calendar-db\/(sync|caldav)\//.test(pathname)) return { ok: false, unsupported: true, error: 'Cloud BETAでは外部カレンダー同期リレー未設定のため無効です' };
    if (/^\/cal(\/|$)/.test(pathname)) return _handleCalendar(await _requirePwaProvider(method === 'GET' ? 'read' : 'readwrite'), method, body || {}, url, pathname);

    if (pathname === '/chat/budget' && method === 'GET') {
      if (window.MeldexLlmClient?.clientBudgetStatus) return window.MeldexLlmClient.clientBudgetStatus(url.searchParams.get('session_id') || '');
      return { settings: { daily_budget_usd: 0, monthly_budget_usd: 0 }, totals: { day: { cost_usd: 0 }, month: { cost_usd: 0 } }, cloud: true };
    }
    if (pathname === '/chat/budget' && method === 'PUT') {
      try { localStorage.setItem('meldex-cloud-chat-budget', JSON.stringify(body || {})); }
      catch { throw new Error('このブラウザーにAI予算を保存できません。保存領域を確認して再試行してください。'); }
      return { ok: true, cloud: true };
    }
    if (pathname === '/chat/usage/reset' && method === 'POST') {
      if (window.MeldexLlmClient?.resetClientUsage) return window.MeldexLlmClient.resetClientUsage();
      return { ok: true, cloud: true };
    }
    if (pathname === '/chat/models' && method === 'GET') return { provider: url.searchParams.get('provider') || 'gemini', models: _fallbackModels(url.searchParams.get('provider')), fallback: true };
    if (pathname === '/chat/client-tool-result' && method === 'POST') return { ok: false, unsupported: true, error: 'Cloud BETAではローカルOS/CLIツール結果の送信は無効です' };

    if (pathname === '/llm-keys/cloud' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      await _requireCloudSecretWritable(provider);
      const envelope = await _readCloudSecretEnvelope();
      return envelope ? { exists: true, envelope } : { exists: false, envelope: null };
    }
    if (pathname === '/llm-keys/cloud' && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      await _requireCloudSecretWritable(provider);
      await _writeCloudSecretEnvelope({ ...(body || {}), updated_at: _nowIso() });
      return { ok: true, path: SECRET_FILE };
    }
    if (pathname === '/llm-keys/cloud' && method === 'DELETE') {
      const provider = await _requirePwaProvider('readwrite');
      await _requireCloudSecretWritable(provider);
      const removed = await _deleteCloudSecretEnvelope();
      return removed ? { ok: true } : { ok: true, missing: true };
    }

    return NOT_HANDLED;
  });
})();
