/* Immutable assignment partitions published through one revision-checked manifest. */
(function (root) {
  'use strict';

  const DATA_FIELDS = Object.freeze([
    'assignments', 'auto_assignments', 'asset_assignments', 'asset_auto_assignments',
    'asset_locators', 'asset_provider_ids', 'legacy_migrations', 'asset_recovery_operations',
    'asset_tombstones', 'asset_lineages',
  ]);
  const INDEX_FIELD = 'tag_targets';
  const FIELDS = Object.freeze([...DATA_FIELDS, INDEX_FIELD]);
  const MANIFEST = 'tag-assignments-v6';
  const PARTITION_PREFIX = MANIFEST + '-part-';
  const BUCKETS = 128;
  const LIMIT = 5;

  function isConflict(error) {
    return error?.code === 'system_storage_conflict' || error?.name === 'SystemStorageConflictError';
  }

  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
  }

  function bucket(key) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < key.length; index++) {
      hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
    }
    return hash & (BUCKETS - 1);
  }

  function objectMap() {
    return Object.create(null);
  }

  function emptyStore(extra) {
    return Object.assign(structuredClone(extra), Object.fromEntries(DATA_FIELDS.map(field => [field, objectMap()])));
  }

  function split(store) {
    const result = Object.fromEntries(FIELDS.map(field => [field, []]));
    for (const field of FIELDS) {
      for (const [key, value] of Object.entries(store[field] || {})) {
        const number = bucket(key);
        const partition = result[field][number] ||= objectMap();
        partition[key] = value;
      }
    }
    return result;
  }

  function tagBucket(tagId, path) {
    return JSON.stringify([tagId, bucket(path) & 31]);
  }

  function tagDifferences(before, after) {
    const changes = new Map();
    const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
    const list = value => new Set(Array.isArray(value) ? value.filter(id => typeof id === 'string' && id) : []);
    for (const path of paths) {
      const previous = list(Object.hasOwn(before, path) ? before[path] : []);
      const current = list(Object.hasOwn(after, path) ? after[path] : []);
      for (const tagId of new Set([...previous, ...current])) {
        if (previous.has(tagId) === current.has(tagId)) continue;
        const key = tagBucket(tagId, path);
        if (!changes.has(key)) changes.set(key, []);
        changes.get(key).push([path, current.has(tagId)]);
      }
    }
    return changes;
  }

  function applyTagDifferences(entries, changes) {
    for (const [key, operations] of changes) {
      const paths = Object.assign(objectMap(), entries[key]);
      for (const [path, added] of operations) {
        if (added) paths[path] = true;
        else delete paths[path];
      }
      if (Object.keys(paths).length) entries[key] = paths;
      else delete entries[key];
    }
    return entries;
  }

  async function digest(partition) {
    const encoded = new TextEncoder().encode(JSON.stringify(canonical(partition)));
    const hash = new Uint8Array(await root.crypto.subtle.digest('SHA-256', encoded));
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function invalid(message) {
    const error = new Error(message);
    error.code = 'tag_assignment_ledger_invalid';
    return error;
  }

  function validateManifest(manifest) {
    if (manifest?.version !== 6 || typeof manifest.legacy_revision !== 'string'
        || !manifest.extra || typeof manifest.extra !== 'object' || Array.isArray(manifest.extra)
        || !manifest.partitions || typeof manifest.partitions !== 'object') {
      throw invalid('タグ割り当ての索引を確認できません');
    }
    for (const [field, partitions] of Object.entries(manifest.partitions)) {
      if (!FIELDS.includes(field) || !partitions || typeof partitions !== 'object'
          || Object.entries(partitions).some(([number, hash]) =>
            !/^\d+$/.test(number) || Number(number) >= BUCKETS || !/^[a-f0-9]{64}$/.test(hash))) {
        throw invalid('タグ割り当ての索引が破損しています');
      }
    }
    return manifest;
  }

  // 割り当ての分割データは中身のハッシュを名前にしていて、同じ名前なら中身も必ず同じ（書き換えない）。
  // 確かめ終えた中身を保存先ごとに端末内で使い回し、1回の書き換えの中で同じ分割データを読み直さない。
  const PARTITION_CACHE_LIMIT = 64;
  const verifiedPartitions = new WeakMap();

  function cachedPartition(adapter, key) {
    const cache = adapter && typeof adapter === 'object' ? verifiedPartitions.get(adapter) : null;
    const entries = cache?.get(key);
    if (!entries) return null;
    cache.delete(key);
    cache.set(key, entries);
    return Object.assign(objectMap(), structuredClone(entries));
  }

  function rememberPartition(adapter, key, entries) {
    if (!adapter || typeof adapter !== 'object') return;
    if (!verifiedPartitions.has(adapter)) verifiedPartitions.set(adapter, new Map());
    const cache = verifiedPartitions.get(adapter);
    cache.set(key, structuredClone(entries));
    while (cache.size > PARTITION_CACHE_LIMIT) cache.delete(cache.keys().next().value);
  }

  class AssignmentLedger {
    constructor(adapter, kind, legacyRevision, accountId) {
      this.adapter = adapter;
      this.kind = kind;
      this.legacyRevision = legacyRevision;
      this.accountOptions = { expectedAccountId: accountId, reuseLoadedBaseWithExpectedAccount: true };
    }

    async readManifest() {
      const record = await this.adapter.load(this.kind, MANIFEST, { ...this.accountOptions, fresh: true });
      if (record) validateManifest(record.payload);
      return record;
    }

    async saveManifest(payload, previous) {
      return this.adapter.save(this.kind, MANIFEST, payload, {
        ...this.accountOptions, expectedRevision: previous?.revision || null, baseRecord: previous || undefined,
      });
    }

    async open() {
      const record = await this.readManifest();
      if (!record || record.payload.state === 'legacy') return null;
      if (record.payload.state === 'rollback_pending') {
        throw Object.assign(new Error('タグ割り当てを旧形式へ戻しています。メンテナンスで再開してください'), { status: 409 });
      }
      await this.assertLegacyRevision(record.payload.legacy_revision);
      return record;
    }

    async assertLegacyRevision(expected) {
      if (expected === await this.legacyRevision()) return;
      const error = new Error('旧版でタグの割り当てが更新されました。割り当てを照合してから編集してください');
      error.code = 'tag_assignment_legacy_changed';
      error.status = 409;
      throw error;
    }

    async readPartition(field, number, hash) {
      if (!hash) return objectMap();
      const id = PARTITION_PREFIX + hash;
      const cacheKey = JSON.stringify([this.accountOptions.expectedAccountId, this.kind, id, field, number]);
      const cached = cachedPartition(this.adapter, cacheKey);
      if (cached) return cached;
      const result = await this.adapter.load(this.kind, id, this.accountOptions);
      const part = result?.payload;
      if (part?.field !== field || part.number !== number || !part.entries || Array.isArray(part.entries)
          || typeof part.entries !== 'object' || await digest(part) !== hash
          || Object.keys(part.entries).some(key => bucket(key) !== number)) {
        throw invalid('タグ割り当ての保存データが破損しています');
      }
      rememberPartition(this.adapter, cacheKey, part.entries);
      return Object.assign(objectMap(), part.entries);
    }

    async writePartition(field, number, entries) {
      if (!Object.keys(entries).length) return null;
      const part = { field, number, entries };
      const hash = await digest(part);
      try {
        await this.adapter.save(this.kind, PARTITION_PREFIX + hash, part, { ...this.accountOptions, expectedRevision: null });
      } catch (error) {
        if (!isConflict(error)) throw error;
        // A retry or another participant may already have staged these bytes.
        await this.readPartition(field, number, hash);
      }
      return hash;
    }

    async *partitions(record, selected) {
      const requested = [];
      for (const field of FIELDS) {
        if (field === INDEX_FIELD && !selected) continue;
        const partitions = record.payload.partitions[field] || {};
        const numbers = selected ? [...new Set((selected[field] || []).map(bucket))] : Object.keys(partitions).map(Number);
        for (const number of numbers) requested.push({ field, number, hash: partitions[number] });
      }
      // Bound network fanout on a new device or during a migration.
      for (let start = 0; start < requested.length; start += 4) {
        const group = requested.slice(start, start + 4);
        yield* await Promise.all(group.map(async ({ field, number, hash }) => ({
          field, number, entries: await this.readPartition(field, number, hash),
        })));
      }
    }

    async slice(record, selected) {
      const view = emptyStore(record.payload.extra);
      if (selected?.[INDEX_FIELD]) view[INDEX_FIELD] = objectMap();
      for await (const { field, entries } of this.partitions(record, selected)) {
        if (!selected) Object.assign(view[field], entries);
        else for (const key of selected[field] || []) {
          if (Object.hasOwn(entries, key)) view[field][key] = entries[key];
        }
      }
      return view;
    }

    async migrate(legacy, revision) {
      const previous = await this.readManifest();
      if (previous && previous.payload.state !== 'legacy') throw invalid('タグ割り当ては移行済みです');
      await this.assertLegacyRevision(revision);
      const payload = {
        version: 6, state: 'active', legacy_revision: revision,
        extra: Object.fromEntries(Object.entries(legacy).filter(([key]) => !FIELDS.includes(key))),
        partitions: Object.fromEntries(FIELDS.map(field => [field, objectMap()])),
      };
      const indexed = applyTagDifferences(objectMap(), tagDifferences({}, legacy.assignments || {}));
      const splitValue = split({ ...legacy, [INDEX_FIELD]: indexed });
      for (const field of FIELDS) {
        const groups = Object.entries(splitValue[field]);
        for (let start = 0; start < groups.length; start += 4) {
          await Promise.all(groups.slice(start, start + 4).map(async ([number, entries]) => {
            payload.partitions[field][number] = await this.writePartition(field, Number(number), entries);
          }));
        }
      }
      await this.assertLegacyRevision(revision);
      return this.saveManifest(payload, previous);
    }

    async rollback(publish) {
      let record = await this.readManifest();
      if (!record || record.payload.state === 'legacy') return false;
      if (record.payload.state !== 'rollback_pending') {
        await this.assertLegacyRevision(record.payload.legacy_revision);
        record = await this.saveManifest({
          ...record.payload, state: 'rollback_pending', rollback_id: root.crypto.randomUUID(),
        }, record);
      }
      const store = await this.slice(record, null);
      const revision = await publish({ store, id: record.payload.rollback_id, expected: record.payload.legacy_revision });
      await this.saveManifest({
        ...record.payload, state: 'legacy', legacy_revision: revision,
      }, record);
      return true;
    }

    async assignmentsForTags(record, tagIds, matchMode) {
      const ids = [...new Set(tagIds)];
      if (!ids.length) return emptyStore(record.payload.extra);
      const requested = ids.flatMap(tagId =>
        Array.from({ length: 32 }, (_, number) => JSON.stringify([tagId, number])));
      const index = await this.slice(record, { [INDEX_FIELD]: requested });
      const counts = new Map();
      for (const key of requested) {
        for (const path of Object.keys(index[INDEX_FIELD][key] || {})) counts.set(path, (counts.get(path) || 0) + 1);
      }
      const paths = [...counts].filter(([, count]) => matchMode === 'any' || count === ids.length)
        .map(([path]) => path).sort();
      return this.slice(record, { assignments: paths, auto_assignments: paths });
    }

    async updateTagIndex(payload, differences) {
      const groups = new Map();
      for (const change of differences.entries()) {
        const number = bucket(change[0]);
        if (!groups.has(number)) groups.set(number, []);
        groups.get(number).push(change);
      }
      const index = payload.partitions[INDEX_FIELD] ||= objectMap();
      for (const [number, changes] of groups) {
        const entries = await this.readPartition(INDEX_FIELD, number, index[number]);
        const hash = await this.writePartition(INDEX_FIELD, number, applyTagDifferences(entries, changes));
        if (hash) index[number] = hash;
        else delete index[number];
      }
    }

    // initialRecord: 呼び出し側が直前に open() で確かめた索引。最初の1回だけ読み直さずに使う。
    // 保存は索引の版を条件にするので、間に更新があれば競合になり、2回目からは読み直す。
    async update(select, apply, { initialRecord = null } = {}) {
      for (let attempt = 0; attempt < LIMIT; attempt++) {
        const record = attempt === 0 && initialRecord ? initialRecord : await this.open();
        if (!record) throw invalid('タグ割り当ての索引はまだ作成されていません');
        const selected = await select(record);
        const before = emptyStore(record.payload.extra);
        const partitions = [];
        for await (const part of this.partitions(record, selected)) {
          partitions.push(part);
          if (!selected) Object.assign(before[part.field], part.entries);
          else for (const key of selected[part.field] || []) {
            if (Object.hasOwn(part.entries, key)) before[part.field][key] = part.entries[key];
          }
        }
        const input = structuredClone(before);
        const updated = await apply(input) || input;
        const delta = split(updated);
        const payload = structuredClone(record.payload);
        payload.extra = Object.fromEntries(Object.entries(updated).filter(([key]) => !FIELDS.includes(key)));
        const planned = new Map(partitions.map(part => [part.field + ':' + part.number, part]));
        for (const [field, entries] of Object.entries(delta)) {
          for (const [number, contents] of Object.entries(entries)) {
            const key = field + ':' + number;
            if (!planned.has(key)) {
              if (selected) throw invalid('対象外のタグ割り当てを変更できません');
              planned.set(key, { field, number: Number(number), entries: objectMap() });
            }
            if (selected && Object.keys(contents).some(value => !selected[field]?.includes(value))) {
              throw invalid('対象外のタグ割り当てを変更できません');
            }
          }
        }
        for (const { field, number, entries } of planned.values()) {
          const next = delta[field][number] || objectMap();
          if (selected) for (const [key, value] of Object.entries(entries)) {
            if (!selected[field]?.includes(key)) next[key] = value;
          }
          if (JSON.stringify(canonical(entries)) === JSON.stringify(canonical(next))) continue;
          const hash = await this.writePartition(field, number, next);
          const destination = payload.partitions[field] ||= objectMap();
          if (hash) destination[number] = hash;
          else delete destination[number];
        }
        await this.updateTagIndex(payload, tagDifferences(before.assignments, updated.assignments));
        await this.assertLegacyRevision(payload.legacy_revision);
        try {
          if (JSON.stringify(canonical(payload)) !== JSON.stringify(canonical(record.payload))) {
            await this.saveManifest(payload, record);
          }
          return updated;
        } catch (error) {
          if (!isConflict(error)) throw error;
        }
      }
      throw invalid('タグ割り当ての同時更新を解決できませんでした');
    }
  }

  root.MeldexDropboxTagAssignmentLedger = Object.freeze({ AssignmentLedger });
})(globalThis.window || globalThis);
