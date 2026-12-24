/* Dropbox-static: タグ台帳(auto-tag-dictionary)・割当ストア(global-tags)・その
   復旧データの管理領域JSON永続化層。

   2026-08-14期、gb-data-access-dropbox-tags.js の1000行制限（Meldex開発ルール
   「新規ファイルは1000行以内に設計する」）を機能追加で超えたため、責務単位
   （管理領域JSONの読み書きプリミティブ）で切り出した。window上の
   __MeldexPwaDataAccessInternals から直接読むのは gb-data-access-dropbox-tags.js
   と同じ。挙動は変えていない（移動のみ）。

   公開: window.MeldexDropboxManagedJson = { read, write, writeMerged, list, remove, provider } */
(function () {
  'use strict';
  const internals = window.__MeldexPwaDataAccessInternals;
  if (!internals) return;
  const { _readJsonSafe, _listDirectoryEntries } = internals;
  const ASSIGNMENTS_PATH = '.meldex/global-tags.json';

  // タグ台帳(auto-tag-dictionary)・割当ストア(global-tags)・その復旧データは、
  // 常に「接続中ルート」の管理スコープへ置く(2026-08-04 完成監査の設計判断)。
  //
  // /global-tags/target 等が受け取る対象文書パス(共有ソースの仮想パスを含む)で
  // 管理ルートを解決してはならない: 台帳・割当は全対象を1ドキュメントで持つ
  // 単一ストアのため、対象パスごとにスコープを切り替えると同じストアの複製が
  // 個人領域と共有領域へ分岐し(どちらも「全体」を自称する)、さらに割当が参照
  // するタグidの定義(台帳)と別スコープへ割れて参照整合が壊れる。旧実装
  // (`.meldex/global-tags.json` を接続中ルート直下へ置く)の可視性の意味論
  // (共有ワークスペースへ接続中はメンバー間で共有・個人接続では個人のみ)を
  // そのまま新管理領域へ引き継ぐ。ここへ渡す第2引数は種別判定用の旧論理パス
  // であり、管理ルート解決へは渡さない。
  function managedDocumentId(path) {
    const value = String(path || '').replaceAll('\\', '/').replace(/^\/+/, '');
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    const label = value.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '').slice(-72) || 'root';
    return `${label}-${(hash >>> 0).toString(16).padStart(8, '0')}`;
  }
  function managedKindForPath(path) {
    const systemStorage = window.MeldexSystemStorage;
    if (!systemStorage) throw new Error('Dropbox管理データストレージを先に読み込んでください');
    const value = String(path || '').replaceAll('\\', '/').replace(/^\/+/, '');
    const recovery = value.startsWith('.meldex/asset-recovery/')
      || value.startsWith('.meldex/auto-tag-recovery/')
      || value.startsWith('.meldex/global-tag-recovery/');
    return recovery ? systemStorage.SystemStorageKind.ASSET_RECOVERY : systemStorage.SystemStorageKind.TAGS;
  }
  async function managedAdapter(provider, _logicalPath) {
    const resolver = window.MeldexDropboxManagementRootResolver;
    if (!resolver || typeof resolver.resolveAdapterForProvider !== 'function') {
      throw new Error('Dropbox管理データ保存先を安全に判定できません');
    }
    return resolver.resolveAdapterForProvider(provider);
  }
  async function readLegacyManagedJson(provider, path, fallbackValue) {
    const adapter = await managedAdapter(provider, path);
    const record = await adapter.load(managedKindForPath(path), managedDocumentId(path));
    if (record) {
      const payload = record.payload;
      if (!payload || typeof payload !== 'object'
        || payload.legacy_path !== String(path)
        || !Object.prototype.hasOwnProperty.call(payload, 'value')) {
        throw new Error(`管理データが破損しています: ${String(path)}`);
      }
      return structuredClone(payload.value);
    }
    // M-038段階2: 旧 .meldex/* 実ファイルへのフォールバック読取通信は行わない(legacy_path 封筒キーのみ維持)。
    return structuredClone(fallbackValue);
  }
  const _managedWriteLocks = new Map();
  async function _withManagedWriteLock(lockKey, task) {
    const previous = _managedWriteLocks.get(lockKey);
    let release;
    const current = new Promise(resolve => { release = resolve; });
    _managedWriteLocks.set(lockKey, current);
    try {
      if (previous) await previous;
      return await task();
    } finally {
      release();
      if (_managedWriteLocks.get(lockKey) === current) _managedWriteLocks.delete(lockKey);
    }
  }
  async function writeLegacyManagedJsonMerged(provider, path, updater, fallbackValue, {
    skipUnchanged = false, expectedAccountId,
  } = {}) {
    const adapter = await managedAdapter(provider, path);
    const kind = managedKindForPath(path);
    const documentId = managedDocumentId(path);
    const desc = await Promise.resolve().then(() => adapter.describe?.()).catch(() => null);
    const lockKey = `${desc?.management_root || ''}|${kind}|${documentId}`;
    return _withManagedWriteLock(lockKey, async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = await adapter.load(kind, documentId, { expectedAccountId });
        if (current && (current.payload?.legacy_path !== String(path)
          || !Object.prototype.hasOwnProperty.call(current.payload || {}, 'value'))) {
          throw new Error(`管理データが破損しています: ${String(path)}`);
        }
        const base = current
          ? structuredClone(current.payload.value)
          : structuredClone(fallbackValue);
        const next = await updater(base);
        if (skipUnchanged && next === base) return structuredClone(base);
        try {
          const saved = await adapter.save(kind, documentId, {
            legacy_path: String(path),
            value: next,
          }, {
            expectedRevision: current ? current.revision : null, baseRecord: current,
            expectedAccountId, reuseLoadedBaseWithExpectedAccount: Boolean(expectedAccountId),
          });
          return structuredClone(saved.payload.value);
        } catch (error) {
          if (error?.name !== 'SystemStorageConflictError'
            && error?.code !== 'system_storage_conflict') throw error;
        }
      }
      throw new Error(`管理データの同時更新を解決できませんでした: ${String(path)}`);
    });
  }

  async function assignmentLedgerFor(provider) {
    if (provider?.confirmationActorKind === 'local-browser') return null;
    const Ledger = window.MeldexDropboxTagAssignmentLedger?.AssignmentLedger;
    const kind = window.MeldexSystemStorage?.SystemStorageKind.TAG_ASSIGNMENTS;
    if (!Ledger || !kind || !globalThis.crypto?.subtle || typeof provider.statPathFresh !== 'function') return null;
    const currentAccount = async () => String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
    const accountId = await currentAccount();
    if (!accountId) return null;
    const adapter = await managedAdapter(provider, ASSIGNMENTS_PATH);
    if (typeof adapter.listDocumentHeaders !== 'function') return null;
    const readLegacyRevision = async () => {
      const documentId = managedDocumentId(ASSIGNMENTS_PATH);
      let cursor;
      for (;;) {
        const page = await adapter.listDocumentHeaders(managedKindForPath(ASSIGNMENTS_PATH), { cursor, limit: 100 });
        const match = page.entries.find(entry => entry.documentId === documentId);
        if (match?.revision) return 'managed:' + match.revision;
        if (match || (!page.complete && (!page.cursor || page.cursor === cursor))) {
          throw new Error('旧版のタグ割り当ての版を確認できません');
        }
        if (page.complete) break;
        cursor = page.cursor;
      }
      return 'absent';
    };
    const legacyRevision = async () => {
      const revision = await readLegacyRevision();
      if (accountId !== await currentAccount()) {
        throw Object.assign(new Error('タグ割り当ての確認中にDropboxアカウントが変わりました'), { status: 409 });
      }
      return revision;
    };
    return { ledger: new Ledger(adapter, kind, legacyRevision, accountId), adapter, legacyRevision, accountId };
  }

  async function activeAssignmentLedger(provider) {
    const scope = await assignmentLedgerFor(provider);
    const record = await scope?.ledger.open();
    return record ? { ...scope, record } : null;
  }

  async function readManagedJson(provider, path, fallbackValue) {
    const scoped = path === ASSIGNMENTS_PATH && await activeAssignmentLedger(provider);
    if (scoped) return scoped.ledger.slice(scoped.record, null);
    return readLegacyManagedJson(provider, path, fallbackValue);
  }

  async function writeManagedJsonMerged(provider, path, updater, fallbackValue, options) {
    const scoped = path === ASSIGNMENTS_PATH && await activeAssignmentLedger(provider);
    if (scoped) return scoped.ledger.update(() => null, updater);
    return writeLegacyManagedJsonMerged(provider, path, updater, fallbackValue, options);
  }

  async function assignmentSelection(ledger, record, path, providerId) {
    const identity = window.MeldexDropboxAssetIdentity;
    const normalized = identity.normalizePath(path);
    const base = {
      assignments: [normalized], auto_assignments: [normalized],
      legacy_migrations: [normalized], asset_provider_ids: [providerId],
    };
    const seed = await ledger.slice(record, base);
    const asset = identity.resolveFromStore(seed, normalized, providerId).asset;
    const ids = [asset.asset_id];
    const keys = { ...base, asset_locators: ids, asset_assignments: ids, asset_auto_assignments: ids };
    const previousAsset = seed.legacy_migrations[normalized]?.asset_id;
    return { asset, keys, replaced: Boolean(previousAsset && previousAsset !== asset.asset_id) };
  }

  function projectTargetPath(store, selection) {
    const { path, asset_id: assetId } = selection.asset;
    if (selection.replaced) {
      delete store.assignments[path];
      delete store.auto_assignments[path];
    }
    if (Object.hasOwn(store.asset_assignments, assetId)) {
      store.assignments[path] = [...store.asset_assignments[assetId]];
      store.auto_assignments[path] = [...(store.asset_auto_assignments[assetId] || [])];
    }
    return store;
  }

  async function readTargetAssignment(provider, path, legacyDefault = undefined) {
    const scoped = await activeAssignmentLedger(provider);
    if (!scoped) {
      // 索引の有無はこの操作で確認済み。読み込みと保存、再試行の間では共有しない。
      if (legacyDefault === undefined) return null;
      return { legacyStore: await readLegacyManagedJson(provider, ASSIGNMENTS_PATH, legacyDefault) };
    }
    const providerId = await targetProviderId(provider, path);
    const selection = await assignmentSelection(scoped.ledger, scoped.record, path, providerId);
    const store = projectTargetPath(await scoped.ledger.slice(scoped.record, selection.keys), selection);
    return { asset: selection.asset, store };
  }

  async function readTaggedAssignments(provider, tagIds, matchMode) {
    const scoped = await activeAssignmentLedger(provider);
    if (!scoped) return null;
    return scoped.ledger.assignmentsForTags(scoped.record, tagIds, matchMode);
  }

  async function targetProviderId(provider, path) {
    const target = await provider.statPathFresh(path);
    const providerId = String(target?.meta?.id || '');
    if (!/^id:[A-Za-z0-9_-]+$/.test(providerId)) {
      throw Object.assign(new Error('タグ付けする項目のDropbox IDを確認できません'), { status: 409 });
    }
    return providerId;
  }

  async function writeTargetAssignment(provider, path, updater, legacyDefault = undefined) {
    const scoped = await activeAssignmentLedger(provider);
    if (!scoped) {
      // 索引の有無はこの操作で確認済み。読み込みと保存、再試行の間では共有しない。
      if (legacyDefault === undefined) return null;
      return { store: await writeLegacyManagedJsonMerged(provider, ASSIGNMENTS_PATH, updater, legacyDefault) };
    }
    const providerId = await targetProviderId(provider, path);
    let selection;
    const store = await scoped.ledger.update(async record => {
      selection = await assignmentSelection(scoped.ledger, record, path, providerId);
      return selection.keys;
    }, async current => {
      if (providerId !== await targetProviderId(provider, path)) {
        throw Object.assign(new Error('タグ付けする項目が置き換わりました'), { status: 409 });
      }
      return updater(projectTargetPath(current, selection), selection.asset);
    });
    return { asset: selection.asset, store };
  }

  async function writeMovedAssignments(provider, events, updater, knownScope = undefined) {
    if (!events.length || events.some(event => !['move', 'rename'].includes(event.action) || event.isFolder
        || !/^id:[A-Za-z0-9_-]+$/.test(String(event.providerId || '')))) return false;
    const scoped = knownScope === undefined ? await activeAssignmentLedger(provider) : knownScope;
    if (!scoped) return false;
    const identity = window.MeldexDropboxAssetIdentity;
    const paths = [...new Set(events.flatMap(event => [event.oldPath, event.newPath].map(identity.normalizePath)))];
    const providers = [...new Set(events.map(event => event.providerId))];
    const requested = {
      assignments: paths, auto_assignments: paths, legacy_migrations: paths,
      asset_provider_ids: providers, asset_recovery_operations: events.map(event => event.operationId),
    };
    let created;
    await scoped.ledger.update(async record => {
      created = [];
      const seed = await scoped.ledger.slice(record, requested);
      const ids = [];
      for (const event of events) {
        const oldPath = identity.normalizePath(event.oldPath);
        let assetId = seed.asset_provider_ids[event.providerId];
        const legacy = seed.legacy_migrations[oldPath]?.asset_id;
        // Use all identity metadata when the old projection may belong to
        // another provider ID. Do not guess from the old string alone.
        if (legacy && legacy !== assetId) return null;
        if (!assetId && (Object.hasOwn(seed.assignments, oldPath) || Object.hasOwn(seed.auto_assignments, oldPath))) {
          assetId = identity.resolveFromStore(seed, oldPath, event.providerId).asset.asset_id;
          created.push([event.providerId, assetId]);
        }
        if (assetId) ids.push(assetId);
      }
      return { ...requested, asset_locators: ids, asset_assignments: ids, asset_auto_assignments: ids };
    }, current => {
      for (const [providerId, assetId] of created) current.asset_provider_ids[providerId] = assetId;
      return updater(current);
    }, { initialRecord: scoped.record || null });
    return true;
  }

  // 移動・改名後のタグ追従。新しい割り当て索引が使えるかの確認（索引の読み込み）を1回にまとめ、
  // 使えない時はその結果のまま旧形式の保存へ進む（以前は同じ索引を続けて2回読んでいた）。
  async function writeMovedAssignmentsOrMerged(provider, events, updater, fallbackValue, options) {
    const scoped = await activeAssignmentLedger(provider);
    if (await writeMovedAssignments(provider, events, updater, scoped)) return;
    if (scoped) {
      await scoped.ledger.update(() => null, updater, { initialRecord: scoped.record });
      return;
    }
    await writeLegacyManagedJsonMerged(provider, ASSIGNMENTS_PATH, updater, fallbackValue, options);
  }

  async function requireAssignmentMigrationAccess(provider) {
    const scoped = await assignmentLedgerFor(provider);
    if (!scoped) throw new Error('この接続先はタグ割り当ての移行に対応していません');
    if (scoped.adapter.environment === 'dropbox-shared-workspace') {
      const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
      const role = String(state.access?.role || state.role || '').toLowerCase();
      if (state.isOwner !== true && !['owner', 'admin'].includes(role)) {
        throw Object.assign(new Error('共有タグ割り当てを移行できるのは所有者と管理者です'), { status: 403 });
      }
    }
    return scoped;
  }

  async function stageAssignmentMigration(provider) {
    const scoped = await requireAssignmentMigrationAccess(provider);
    if (await scoped.ledger.open()) return { alreadyMigrated: true };
    const revision = await scoped.legacyRevision();
    const legacy = await readLegacyManagedJson(provider, ASSIGNMENTS_PATH, { version: 5 });
    await scoped.ledger.migrate(legacy, revision);
    return { alreadyMigrated: false };
  }

  async function rollbackAssignmentMigration(provider) {
    const scoped = await requireAssignmentMigrationAccess(provider);
    const stringify = window.MeldexSystemStorage.canonicalJsonStringify;
    return scoped.ledger.rollback(async ({ store, id, expected }) => {
      const projection = { ...store, assignment_ledger_rollback_id: id };
      await writeLegacyManagedJsonMerged(provider, ASSIGNMENTS_PATH, async current => {
        if (current?.assignment_ledger_rollback_id === id
            && stringify(current) === stringify(projection)) return current;
        await scoped.ledger.assertLegacyRevision(expected);
        return projection;
      }, { version: 5 }, { skipUnchanged: true, expectedAccountId: scoped.accountId });
      return scoped.legacyRevision();
    });
  }
  async function writeManagedJson(provider, path, value) {
    return writeManagedJsonMerged(provider, path, () => value, {});
  }
  async function listManagedEntries(provider, directory) {
    const adapter = await managedAdapter(provider, directory);
    const prefix = `${String(directory || '').replace(/\/+$/g, '')}/`;
    const records = await adapter.listDocuments(managedKindForPath(prefix));
    const managed = records
      .filter(record => String(record?.payload?.legacy_path || '').startsWith(prefix))
      .map(record => {
        const path = String(record.payload.legacy_path);
        return { name: path.slice(prefix.length), path };
      })
      .filter(entry => entry.name && !entry.name.includes('/'));
    return managed;
  }
  async function removeManagedEntry(provider, path) {
    const adapter = await managedAdapter(provider, path);
    return adapter.delete(managedKindForPath(path), managedDocumentId(path));
  }
  function managedProvider(provider) {
    return {
      writeJson: (path, value) => writeManagedJson(provider, path, value),
      writeText: async (path, text) => {
        let value;
        try { value = JSON.parse(String(text)); } catch {
          throw new Error('管理データはJSON形式で保存する必要があります');
        }
        return writeManagedJson(provider, path, value);
      },
      writeJsonMerged: (path, updater, options) => writeManagedJsonMerged(
        provider,
        path,
        updater,
        options?.fallbackValue ?? {},
      ),
    };
  }
  window.MeldexDropboxManagedJson = {
    read: readManagedJson, write: writeManagedJson, writeMerged: writeManagedJsonMerged,
    list: listManagedEntries, remove: removeManagedEntry, provider: managedProvider,
    readTargetAssignment, readTaggedAssignments, writeTargetAssignment, writeMovedAssignments,
    writeMovedAssignmentsOrMerged, stageAssignmentMigration, rollbackAssignmentMigration,
  };
})();
