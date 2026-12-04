/* Durable Cloud path aliases.  A path is only redirected after the provider
   identity at the destination has been freshly verified. */
(function initMeldexCloudPathAlias(root) {
  'use strict';
  const KIND = () => root.MeldexSystemStorage?.SystemStorageKind?.BATCH_FILE_OPERATIONS;
  const DOCUMENT_PREFIX = 'cloud-path-aliases-';
  const SHARD_COUNT = 32;
  const MAX_ALIASES = 4096;

  function normalize(value) { return String(value || '').replace(/^\/+|\/+$/g, ''); }
  const statAliasPath = (provider, path) => provider.statPathFresh?.(path, { skipMissingGuard: true });
  function shardFor(path) {
    let hash = 2166136261;
    for (const char of normalize(path)) { hash ^= char.charCodeAt(0); hash = Math.imul(hash, 16777619); }
    return DOCUMENT_PREFIX + String((hash >>> 0) % SHARD_COUNT).padStart(2, '0');
  }

  function rowFor(alias, boundary) {
    return { old_path: normalize(alias?.oldPath), new_path: normalize(alias?.newPath),
      provider_id: String(alias?.providerId || ''), provider_rev: String(alias?.providerRev || ''),
      boundary: String(boundary || alias?.boundary || ''), is_folder: !!alias?.isFolder, updated_at: new Date().toISOString() };
  }

  async function adapterFor(provider, targetPath) {
    const kind = KIND();
    if (!kind) throw new Error('Cloud alias storage kind is unavailable');
    if (typeof provider?.getSystemStorageAdapter === 'function') return { adapter: provider.getSystemStorageAdapter(), kind };
    const resolver = root.MeldexDropboxManagementRootResolver;
    if (!resolver?.resolveTypedAdapterForProvider) throw new Error('Cloud alias storage resolver is unavailable');
    return { adapter: await resolver.resolveTypedAdapterForProvider(provider, kind, targetPath ? { targetPath } : undefined), kind };
  }

  function moveScopeKey(scope) {
    const parts = [scope?.environment, scope?.boundary, scope?.management_root, scope?.namespace_kind];
    return parts.every(part => typeof part === 'string' && part) ? JSON.stringify(parts) : '';
  }

  async function describePath(provider, path) {
    const { adapter } = await adapterFor(provider, path);
    return adapter.describe?.();
  }

  async function scopeForMove(provider, oldPath, newPath) {
    const [oldScope, newScope] = await Promise.all([describePath(provider, oldPath), describePath(provider, newPath)]);
    const key = moveScopeKey(oldScope);
    return key && key === moveScopeKey(newScope) ? key : '';
  }

  async function journalCandidates(provider, path, sourceScope, { historical = false } = {}) {
    const journal = root.MeldexCloudCopyOperationJournal;
    const scope = moveScopeKey(sourceScope);
    if (!scope || !journal?.findMoveAliasIntents) return { rows: [], identities: [] };
    const intents = await journal.findMoveAliasIntents(provider, path, scope);
    const byIdentity = new Map();
    for (const intent of intents) {
      if (!byIdentity.has(intent.providerId)) byIdentity.set(intent.providerId, new Map());
      const destinations = byIdentity.get(intent.providerId);
      destinations.set(intent.destination, !!(intent.completed || destinations.get(intent.destination)));
    }
    const identities = [...byIdentity.keys()];
    // A reused path is ambiguous even if a provider lookup is currently unavailable.
    if (historical || identities.length > 4) return { rows: [], identities };
    const matching = await Promise.all([...byIdentity].map(async ([providerId, destinations]) => {
      const hint = [...destinations.keys()].at(-1);
      const completed = [...destinations].find(([, known]) => known);
      if (typeof provider.resolveFileIdentity !== 'function') return null;
      let located;
      try { located = normalize(await provider.resolveFileIdentity(providerId, hint, { kind: 'file' })); }
      catch (_) { return null; }
      if (!located || located === path || (!completed && !destinations.has(located))) return null;
      if (moveScopeKey(await describePath(provider, located)) !== scope) return null;
      return { ...rowFor({ oldPath: path, newPath: located, providerId }, sourceScope.boundary), journal_verified: true };
    }));
    return { rows: matching.filter(Boolean), identities };
  }

  async function verifiedRow(provider, alias) {
    const oldPath = normalize(alias?.oldPath);
    const newPath = normalize(alias?.newPath);
    const providerId = String(alias?.providerId || '');
    if (!oldPath || !newPath || !providerId || oldPath === newPath) return null;
    const [oldLocation, newLocation, oldCurrent, newCurrent] = await Promise.all([
      adapterFor(provider, oldPath), adapterFor(provider, newPath),
      statAliasPath(provider, oldPath), statAliasPath(provider, newPath),
    ]);
    const newId = String(newCurrent?.meta?.id || newCurrent?.meta?.provider_id || '');
    if (oldCurrent || !newCurrent || newId !== providerId) {
      throw Object.assign(new Error('Cloud alias endpoint identity is unproven'), { status: 409, meldexCode: 'alias_identity_unproven' });
    }
    const [oldScope, newScope] = await Promise.all([oldLocation.adapter.describe?.(), newLocation.adapter.describe?.()]);
    const boundary = String(newScope?.boundary || '');
    if (!boundary || String(oldScope?.boundary || '') !== boundary
        || oldScope?.namespace_kind !== newScope?.namespace_kind
        || oldScope?.management_root !== newScope?.management_root) return null;
    return { ...newLocation, documentId: shardFor(oldPath), row: rowFor(alias, boundary),
      scope: JSON.stringify([boundary, newScope?.namespace_kind, newScope?.management_root]) };
  }

  async function aliasWriteScope(provider) {
    const generation = provider._folderSnapshotGeneration;
    const auth = typeof provider._dropboxLocation === 'function' ? root.MeldexDropboxAuth : null;
    const account = await auth?.getCurrentAccount?.(false);
    const expectedAccountId = String(account?.account_id || '');
    if (typeof auth?.getCurrentAccount === 'function' && !expectedAccountId) {
      throw Object.assign(new Error('旧パスを記録するDropboxアカウントを確認できません'), {
        status: 409, meldexCode: 'alias_account_unproven',
      });
    }
    return {
      expectedAccountId,
      check() {
        if (generation !== provider._folderSnapshotGeneration) {
          throw Object.assign(new Error('旧パスの記録中にDropboxの保存先が変更されました'), {
            status: 409, meldexCode: 'alias_workspace_changed',
          });
        }
      },
    };
  }

  async function putRows({ adapter, kind, documentId }, rows, writeScope) {
    const { expectedAccountId } = writeScope;
    const accountOptions = expectedAccountId
      ? { expectedAccountId, reuseLoadedBaseWithExpectedAccount: true } : {};
    for (let attempt = 0; attempt < 3; attempt += 1) {
      writeScope.check();
      const current = await adapter.load(kind, documentId, expectedAccountId ? { expectedAccountId, fresh: true } : undefined);
      writeScope.check();
      const aliases = Array.isArray(current?.payload?.aliases) ? current.payload.aliases : [];
      const key = row => JSON.stringify([row.old_path, row.provider_id]);
      const next = new Map(aliases.map(row => [key(row), row]));
      let changed = false;
      for (const row of rows) {
        const id = key(row);
        const previous = next.get(id);
        if (previous?.new_path === row.new_path && previous.provider_rev === row.provider_rev
            && previous.boundary === row.boundary && previous.is_folder === row.is_folder) continue;
        next.set(id, row);
        changed = true;
      }
      if (!changed) return;
      if (next.size > MAX_ALIASES) throw new Error('Cloud alias shard is full; refusing silent alias loss');
      try {
        await adapter.save(kind, documentId, { schema_version: 1, aliases: [...next.values()] }, {
          expectedRevision: current?.revision ?? null,
          ...(current ? { baseRecord: current } : { baseRecordMissing: !!expectedAccountId }),
          ...accountOptions,
        });
        return;
      } catch (error) {
        const retryable = Number(error?.status) === 409 || /conflict|cas/i.test(String(error?.name || '') + ' ' + String(error?.message || ''));
        if (!retryable || attempt === 2) throw error;
      }
    }
    throw new Error('Cloud alias save failed');
  }

  async function record(provider, alias) {
    const writeScope = await aliasWriteScope(provider);
    const prepared = await verifiedRow(provider, alias);
    if (!prepared) return { ok: true, unchanged: true };
    await putRows(prepared, [prepared.row], writeScope);
    const { old_path, new_path, provider_id } = prepared.row;
    return { ok: true, old_path, new_path, provider_id };
  }

  async function recordBatch(provider, aliases) {
    const grouped = new Map();
    const input = aliases || [];
    if (!input.length) return { ok: true, count: 0 };
    const writeScope = await aliasWriteScope(provider);
    let count = 0;
    let firstError = null;
    for (let start = 0; start < input.length; start += 4) {
      const prepared = await Promise.allSettled(input.slice(start, start + 4).map(alias => verifiedRow(provider, alias)));
      for (const result of prepared) {
        if (result.status === 'rejected') { firstError ||= result.reason; continue; }
        const item = result.value;
        if (!item) continue;
        const key = JSON.stringify([item.scope, item.documentId]);
        if (!grouped.has(key)) grouped.set(key, { destination: item, rows: [] });
        grouped.get(key).rows.push(item.row);
        count += 1;
      }
    }
    for (const group of grouped.values()) {
      try { await putRows(group.destination, group.rows, writeScope); }
      catch (error) { firstError ||= error; }
    }
    if (firstError) throw firstError;
    return { ok: true, count };
  }

  const entryId = entry => String(entry?.meta?.id || entry?.meta?.provider_id || '');

  // A folder move records only the folder's identity. A child's old path is
  // resolved through the nearest moved ancestor whose ID still locates a
  // folder in the same scope, so moved children never need their own rows or
  // body rewrites. The mapped child is the same object a rewritten path
  // reference would open; an expected child ID is enforced when supplied.
  async function resolveThroughFolder(provider, oldPath, context, options, depth) {
    const { boundary, loadShard, sameScope, isCurrent } = context;
    const segments = oldPath.split('/');
    for (let length = segments.length - 1; length >= 1; length -= 1) {
      const ancestor = segments.slice(0, length).join('/');
      const stored = await loadShard(shardFor(ancestor));
      if (!isCurrent()) return null;
      // A folder move committed in this tab whose alias row is still being
      // published counts as the same proof: its ID is located below.
      const pendingRows = root.MeldexCloudCopyOperationJournal?.pendingFolderAliasRows?.() || [];
      const aliases = [...(Array.isArray(stored?.payload?.aliases) ? stored.payload.aliases : []), ...pendingRows];
      const rows = aliases.filter(row => row.old_path === ancestor && row.is_folder === true
        && row.new_path && row.provider_id && String(row.boundary || '') === boundary);
      if (!rows.length) continue;
      // A reused folder path is ambiguous; never pick one of the identities.
      if (new Set(rows.map(row => row.provider_id)).size > 1) return null;
      const folderId = rows.at(-1).provider_id;
      const hint = normalize(rows.at(-1).new_path);
      let located = '';
      if (typeof provider.resolveFileIdentity === 'function') {
        try { located = normalize(await provider.resolveFileIdentity(folderId, hint, { kind: 'directory' })); }
        catch { return null; }
      } else {
        const target = await statAliasPath(provider, hint);
        if (target?.kind === 'directory' && entryId(target) === folderId) located = hint;
      }
      if (!located || located === ancestor || !isCurrent()) return null;
      const { adapter: currentAdapter } = await adapterFor(provider, located);
      if (!sameScope(await currentAdapter.describe?.()) || !isCurrent()) return null;
      const mapped = located + oldPath.slice(ancestor.length);
      const child = await statAliasPath(provider, mapped);
      if (!isCurrent()) return null;
      if (!child) return depth < 4 ? resolveTargetAt(provider, mapped, options, depth + 1) : null;
      const childId = entryId(child);
      if (!childId || (options.expectedProviderId && childId !== options.expectedProviderId)) return null;
      return { path: mapped, providerId: childId, kind: child.kind === 'directory' ? 'directory' : 'file', folderProviderId: folderId };
    }
    return null;
  }

  async function resolveTarget(provider, path, options = {}) {
    return resolveTargetAt(provider, path, {
      expectedProviderId: /^id:[A-Za-z0-9_-]+$/.test(String(options?.expectedProviderId || '')) ? String(options.expectedProviderId) : '',
    }, 0);
  }

  async function resolveTargetAt(provider, path, options, depth) {
    const oldPath = normalize(path);
    if (!oldPath || typeof provider?.statPathFresh !== 'function') return null;
    const generation = provider._folderSnapshotGeneration;
    const isCurrent = () => generation === provider._folderSnapshotGeneration;
    const expected = options.expectedProviderId;
    // A new object at the old path is read directly unless the caller holds
    // the moved object's ID and the occupant is proven to be a different one.
    const occupant = await statAliasPath(provider, oldPath);
    if (occupant && (!expected || entryId(occupant) === expected)) return null;
    const accept = result => (result && (!expected || result.providerId === expected) ? result : null);
    const { adapter, kind } = await adapterFor(provider, oldPath);
    const sourceScope = await adapter.describe?.();
    const boundary = String(sourceScope?.boundary || '');
    if (!boundary) return null;
    const shards = new Map();
    const loadShard = id => {
      if (!shards.has(id)) shards.set(id, adapter.load(kind, id));
      return shards.get(id);
    };
    const sameScope = scope => String(scope?.boundary || '') === boundary
      && scope?.namespace_kind === sourceScope?.namespace_kind
      && scope?.management_root === sourceScope?.management_root;
    let cursor = oldPath;
    let providerId = '';
    const seen = new Set([oldPath]);
    for (let depth = 0; depth < 16; depth += 1) {
      const [stored, pending] = await Promise.all([
        loadShard(shardFor(cursor)),
        cursor === oldPath ? journalCandidates(provider, cursor, sourceScope) : { rows: [], identities: [] },
      ]);
      if (!isCurrent()) return null;
      const { payload } = stored || {};
      const aliases = Array.isArray(payload?.aliases) ? payload.aliases : [];
      const choices = [...aliases, ...pending.rows].filter(row => row.old_path === cursor && row.new_path && row.provider_id
        && String(row.boundary || '') === boundary && (!providerId || row.provider_id === providerId));
      if (new Set([...choices.map(row => row.provider_id), ...pending.identities]).size > 1) return null;
      const candidate = choices.at(-1);
      if (!candidate) {
        // Only an old path with no file-level record may use a folder alias.
        return cursor === oldPath && !pending.identities.length
          ? accept(await resolveThroughFolder(provider, oldPath, { boundary, loadShard, sameScope, isCurrent }, options, depth))
          : null;
      }
      providerId = candidate.provider_id;
      const kind = candidate.is_folder ? 'directory' : 'file';
      if (candidate.journal_verified) {
        const oldCurrent = await statAliasPath(provider, oldPath);
        if ((oldCurrent && (!expected || entryId(oldCurrent) === expected)) || !isCurrent()) return null;
        return accept({ path: candidate.new_path, providerId, kind });
      }
      if (typeof provider.resolveFileIdentity === 'function') {
        // The recorded ID can still locate the original after another move
        // outside Meldex, even if an intermediate filename was reused.
        let resolved;
        try { resolved = normalize(await provider.resolveFileIdentity(providerId, candidate.new_path, { kind })); }
        catch { return null; }
        if (!resolved || resolved === oldPath) return null;
        const { adapter: currentAdapter } = await adapterFor(provider, resolved);
        return sameScope(await currentAdapter.describe?.()) && isCurrent() ? accept({ path: resolved, providerId, kind }) : null;
      }
      if (seen.has(candidate.new_path)) return null;
      seen.add(candidate.new_path);
      const { adapter: targetAdapter } = await adapterFor(provider, candidate.new_path);
      if (!sameScope(await targetAdapter.describe?.())) return null;
      const target = await statAliasPath(provider, candidate.new_path);
      const id = String(target?.meta?.id || target?.meta?.provider_id || '');
      if (target && (id !== providerId || target.kind !== kind)) return null;
      cursor = candidate.new_path;
      if (target) return isCurrent() ? accept({ path: cursor, providerId, kind }) : null;
    }
    return null;
  }

  async function resolve(provider, path, options) {
    return (await resolveTarget(provider, path, options))?.path || '';
  }

  async function hasDifferentIdentity(provider, path, providerId) {
    const oldPath = normalize(path);
    if (!oldPath || !providerId) return false;
    const { adapter, kind } = await adapterFor(provider, oldPath);
    const scope = await adapter.describe?.();
    const boundary = String(scope?.boundary || '');
    if (!boundary) throw new Error('Cloud alias storage scope is unavailable');
    const stored = await adapter.load(kind, shardFor(oldPath));
    const aliases = Array.isArray(stored?.payload?.aliases) ? stored.payload.aliases : [];
    const isDifferent = row => row.old_path === oldPath && row.boundary === boundary
      && row.provider_id && row.provider_id !== providerId;
    if (aliases.some(isDifferent)) return true;
    const pending = await journalCandidates(provider, oldPath, scope, { historical: true });
    return pending.identities.some(id => id !== providerId);
  }

  root.MeldexCloudPathAlias = Object.freeze({ record, recordBatch, resolve, resolveTarget, hasDifferentIdentity, scopeForMove });
})(window);
