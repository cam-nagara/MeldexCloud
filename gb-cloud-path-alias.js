/* Durable Cloud path aliases.  A path is only redirected after the provider
   identity at the destination has been freshly verified. */
(function initMeldexCloudPathAlias(root) {
  'use strict';
  const KIND = () => root.MeldexSystemStorage?.SystemStorageKind?.BATCH_FILE_OPERATIONS;
  const DOCUMENT_PREFIX = 'cloud-path-aliases-';
  const SHARD_COUNT = 32;
  const MAX_ALIASES = 4096;
  // 満杯になった時は1件ごとに詰め直さないよう、3/4まで空ける
  const TRIM_TARGET = 3072;
  const DAY_MS = 24 * 60 * 60 * 1000;
  // 最後に使われてから（移動して記録した時・古いパスから開いて案内した時）1年経った記録は消してよい。
  // 案内が要るのは移動時の書き換えで拾えないリンク・他の端末の開いていたタブ・外に貼ったURLで、
  // どれも参照元の索引に載らないため、参照の有無ではなく利用の有無で決める（2026-12-05 利用者決定）。
  const RETENTION_MS = 365 * DAY_MS;
  // 古いパスから開いた時の「使った日」の書き直しは、同じ記録につき30日に1回まで
  const TOUCH_INTERVAL_MS = 30 * DAY_MS;

  function normalize(value) { return String(value || '').replace(/^\/+|\/+$/g, ''); }
  const statAliasPath = (provider, path) => provider.statPathFresh?.(path, { skipMissingGuard: true });
  function shardFor(path) {
    let hash = 2166136261;
    for (const char of normalize(path)) { hash ^= char.charCodeAt(0); hash = Math.imul(hash, 16777619); }
    return DOCUMENT_PREFIX + String((hash >>> 0) % SHARD_COUNT).padStart(2, '0');
  }

  function rowFor(alias, boundary) {
    const now = new Date().toISOString();
    return { old_path: normalize(alias?.oldPath), new_path: normalize(alias?.newPath),
      provider_id: String(alias?.providerId || ''), provider_rev: String(alias?.providerRev || ''),
      boundary: String(boundary || alias?.boundary || ''), is_folder: !!alias?.isFolder, updated_at: now, last_used_at: now };
  }

  const aliasKey = row => JSON.stringify([row?.old_path, row?.provider_id]);

  // 旧版が書いた記録には last_used_at が無いので、記録した時刻を使った日とみなす。日付が読めない記録は NaN。
  function lastUsedMs(row) {
    const times = [row?.last_used_at, row?.updated_at].map(value => Date.parse(String(value || ''))).filter(Number.isFinite);
    return times.length ? Math.max(...times) : NaN;
  }

  const usedWithin = (row, ms, now) => {
    const last = lastUsedMs(row);
    return Number.isFinite(last) && now - last < ms;
  };

  // 書き込む区画から、最後に使われてから1年経った記録を除く。それでも上限を超える時は、
  // 最も長く使われていない記録から3/4まで除く（後処理が毎回失敗し続けるより、最も古い案内を諦める）。
  // 今回書く記録は除かない。片付けは区画を書くついでにだけ行い、片付けのためだけの読み書きはしない。
  // 日付が読めない記録は、期限では消さず、満杯の時には最初に除く。
  function compactAliases(next, keep, now) {
    const cutoff = now - RETENTION_MS;
    for (const [id, row] of next) {
      if (!keep.has(id) && lastUsedMs(row) < cutoff) next.delete(id);
    }
    if (next.size <= MAX_ALIASES) return;
    const order = value => (Number.isFinite(value) ? value : -Infinity);
    const evictable = [...next].filter(([id]) => !keep.has(id))
      .map(([id, row]) => [id, order(lastUsedMs(row))])
      .sort((a, b) => a[1] - b[1]);
    for (const [id] of evictable) {
      if (next.size <= TRIM_TARGET) break;
      next.delete(id);
    }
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

  // 移動の後処理は、旧パスが別のファイルの物になっていないかを確かめる時に、記録先と同じ対応表を読む。
  // 数秒後の記録ではその読んだ版を書き込みの基準に1回だけ使い、読み直さない。版が変わっていれば
  // Dropboxの版条件付き保存が競合で止めるので、その時だけ最新を読み直して記録し直す。
  // 管理データの読み書き口は呼び出しごとに作られるので、保存先（範囲・管理フォルダ・アカウント）と
  // 対応表の番号で覚え、記録する時は読んだ時と同じ読み書き口で保存する（版の基準をその口が覚えている）。
  const RECENT_SHARD_MS = 30000;
  const RECENT_SHARD_LIMIT = 64;
  const recentShardReads = new Map();

  async function shardReadKey(adapter, documentId, accountId) {
    if (!adapter || typeof adapter !== 'object' || !accountId) return '';
    const scope = moveScopeKey(await adapter.describe?.());
    return scope ? JSON.stringify([accountId, scope, documentId]) : '';
  }

  async function rememberShardRead(adapter, documentId, accountId, record) {
    const key = await shardReadKey(adapter, documentId, accountId);
    if (!key) return;
    recentShardReads.delete(key);
    recentShardReads.set(key, { adapter, record: record || null, at: Date.now() });
    while (recentShardReads.size > RECENT_SHARD_LIMIT) recentShardReads.delete(recentShardReads.keys().next().value);
  }

  async function takeShardRead(adapter, documentId, accountId) {
    const key = await shardReadKey(adapter, documentId, accountId);
    const entry = key ? recentShardReads.get(key) : null;
    if (!entry) return null;
    recentShardReads.delete(key);
    return Date.now() - entry.at <= RECENT_SHARD_MS ? entry : null;
  }

  // apply は区画の記録（キー→行）を書き換え、今回書いた記録のキーの集合を返す。変更が無ければ null。
  // 版条件付き保存が競合した時は、最新を読み直して apply をやり直す。
  async function updateShard({ adapter, kind, documentId }, apply, writeScope, { reuseRecentRead = false } = {}) {
    const { expectedAccountId } = writeScope;
    const accountOptions = expectedAccountId
      ? { expectedAccountId, reuseLoadedBaseWithExpectedAccount: true } : {};
    let reusable = reuseRecentRead ? await takeShardRead(adapter, documentId, expectedAccountId) : null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      writeScope.check();
      const reused = !!reusable;
      const target = reused ? reusable.adapter : adapter;
      const current = reused ? reusable.record
        : await adapter.load(kind, documentId, expectedAccountId ? { expectedAccountId, fresh: true } : undefined);
      reusable = null;
      writeScope.check();
      const aliases = Array.isArray(current?.payload?.aliases) ? current.payload.aliases : [];
      const next = new Map(aliases.map(row => [aliasKey(row), row]));
      const written = apply(next, Date.now());
      if (!written) {
        // 先に読んだ版に既に同じ行があっても、最新の版で確かめてから「記録済み」とする
        if (reused) { attempt -= 1; continue; }
        return;
      }
      compactAliases(next, written, Date.now());
      if (next.size > MAX_ALIASES) throw new Error('Cloud alias shard is full; refusing silent alias loss');
      try {
        await target.save(kind, documentId, { schema_version: 1, aliases: [...next.values()] }, {
          expectedRevision: current?.revision ?? null,
          ...(current ? { baseRecord: current } : { baseRecordMissing: !!expectedAccountId }),
          ...accountOptions,
        });
        return;
      } catch (error) {
        const retryable = Number(error?.status) === 409 || /conflict|cas/i.test(String(error?.name || '') + ' ' + String(error?.message || ''));
        if (!retryable || (attempt === 2 && !reused)) throw error;
        // 先に読んだ版が古かっただけなら、最新を読み直す回数を減らさない
        if (reused) attempt -= 1;
      }
    }
    throw new Error('Cloud alias save failed');
  }

  function putRows(destination, rows, writeScope) {
    return updateShard(destination, (next, now) => {
      const written = new Set();
      let changed = false;
      for (const row of rows) {
        const id = aliasKey(row);
        written.add(id);
        const previous = next.get(id);
        // 同じ移動の記録し直し（数秒後の再試行）は書かない。久しぶりに同じ移動をした時は使った日を更新する。
        if (previous?.new_path === row.new_path && previous.provider_rev === row.provider_rev
            && previous.boundary === row.boundary && previous.is_folder === row.is_folder
            && usedWithin(previous, TOUCH_INTERVAL_MS, now)) continue;
        next.set(id, row);
        changed = true;
      }
      return changed ? written : null;
    }, writeScope, { reuseRecentRead: true });
  }

  // 古いパスから開いて案内できた時、その記録の「使った日」を裏で更新する（開く処理は待たせない）。
  // 同じ記録は30日に1回まで。移動の照合で読んだ区画の使い回しには乗らず、自分で最新を読む。
  // 書けない保存先（読み取り専用の共有など）や保存先の切り替え後は何もしない。
  const touchedThisSession = new Map();
  function noteAliasUsed(provider, row, isCurrent) {
    const now = Date.now();
    if (!row?.old_path || !row.provider_id || usedWithin(row, TOUCH_INTERVAL_MS, now)) return;
    const sessionKey = JSON.stringify([row.boundary, row.old_path, row.provider_id]);
    const touched = touchedThisSession.get(sessionKey);
    if (touched && now - touched < TOUCH_INTERVAL_MS) return;
    touchedThisSession.set(sessionKey, now);
    while (touchedThisSession.size > 256) touchedThisSession.delete(touchedThisSession.keys().next().value);
    void (async () => {
      if (!isCurrent()) return;
      const writeScope = await aliasWriteScope(provider);
      if (!isCurrent()) return;
      const { adapter, kind } = await adapterFor(provider, row.old_path);
      if (String((await adapter.describe?.())?.boundary || '') !== String(row.boundary || '') || !isCurrent()) return;
      const id = aliasKey(row);
      await updateShard({ adapter, kind, documentId: shardFor(row.old_path) }, (next, writeNow) => {
        const stored = next.get(id);
        if (!stored || usedWithin(stored, TOUCH_INTERVAL_MS, writeNow)) return null;
        next.set(id, { ...stored, last_used_at: new Date(writeNow).toISOString() });
        return new Set([id]);
      }, writeScope);
    })().catch(() => {});
  }

  // 対応表が変わった回数（版の履歴が、覚えている持ち主の照会結果を捨てる合図）
  let formerGeneration = 0;

  async function record(provider, alias) {
    formerGeneration += 1;
    const writeScope = await aliasWriteScope(provider);
    const prepared = await verifiedRow(provider, alias);
    if (!prepared) return { ok: true, unchanged: true };
    await putRows(prepared, [prepared.row], writeScope);
    const { old_path, new_path, provider_id } = prepared.row;
    return { ok: true, old_path, new_path, provider_id };
  }

  async function recordBatch(provider, aliases) {
    formerGeneration += 1;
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

  // M-036: In-memory old-path projection for fast Explorer-style Dropbox moves.
  // Resolves session-local old paths immediately without writing or reading
  // cloud-file-moves.json or cloud-path-aliases-* shards on every move.
  const inMemoryScopes = new Map();

  function memoryScopeKey(provider) {
    const vault = typeof provider?.getVaultPath === 'function' ? normalize(provider.getVaultPath()) : '';
    const ns = String(root.MeldexDropboxAuth?.getVaultNamespaceKind?.() || 'home');
    const accountId = String(
      root.MeldexDropboxAuth?.peekAccountId?.()
      || root.MeldexDropboxAuth?.getCachedSession?.()?.accountId
      || root.MeldexDropboxAuth?.getCachedSession?.()?.account_id
      || ''
    );
    return `${accountId}|${ns}|${vault}`;
  }

  function memoryMapFor(provider, create = false) {
    const key = memoryScopeKey(provider);
    let map = inMemoryScopes.get(key);
    if (!map && create) {
      if (inMemoryScopes.size >= 16) inMemoryScopes.delete(inMemoryScopes.keys().next().value);
      map = new Map();
      inMemoryScopes.set(key, map);
    }
    return map || null;
  }

  // M-036 の高速移動では共有ファイルを読み書きしない。被リンクだけが
  // 同じ端末の再起動後も使えるよう、旧パスと ID を保存先ごとに記録する。
  // 通常のファイルを開く処理や書込み先の決定には、この手掛かりを使わない。
  async function backlinkScope(provider) {
    const auth = root.MeldexDropboxAuth;
    if (!provider?._dropboxLocation || !auth?.getSession) return '';
    const session = await auth.getSession();
    const account = session?.account;
    const id = account?.account_id || session?.accountId;
    if (!id || !auth.hasConnection(session)) return '';
    return JSON.stringify([id, account?.root_info?.root_namespace_id || '',
      account?.root_info?.home_namespace_id || '', auth.getVaultNamespaceKind?.() || 'home',
      provider.getVaultPath()]);
  }

  const pendingHints = new WeakMap();
  const sessionHints = new WeakMap();
  // ゴミ箱への移動結果だけを欠落表示に利用する。リンクを開く経路の別名にはしない。
  function rememberBacklinkTrash(provider, path, metadata, generation) {
    if (provider._folderSnapshotGeneration !== generation || metadata?.['.tag'] !== 'file') return;
    const id = String(metadata.id || '');
    if (!/^id:[A-Za-z0-9_-]+$/.test(id)) return;
    rememberBacklinkMoves(provider, [{ oldPath: path, providerId: id, deleted: true }]);
  }

  function rememberBacklinkMoves(provider, aliases) {
    const store = root.__MeldexPwaDataAccessInternals?._saveBacklinkMoves;
    if (!store || !provider?._dropboxLocation || !aliases.length) return;
    const generation = provider._folderSnapshotGeneration;
    const observedAt = Date.now();
    const scopeRead = backlinkScope(provider).catch(() => '');
    const pending = (pendingHints.get(provider) || Promise.resolve()).then(async () => {
      const scope = await scopeRead;
      if (!scope || generation !== provider._folderSnapshotGeneration) return;
      const writes = [];
      for (const alias of aliases) {
        const path = normalize(alias?.oldPath), destination = normalize(alias?.newPath);
        if (path && alias.deleted) {
          writes.push({ scope, path, providerId: alias.providerId, deleted: true, observedAt });
          continue;
        }
        if (!path || !destination || path === destination) continue;
        // 戻す・やり直す場合も、再利用した名前の古い案内を取り消す。
        writes.push({ scope, path: destination, providerId: '', observedAt },
          { scope, path, providerId: alias.isFolder ? '' : String(alias.providerId || ''), observedAt });
      }
      if (!writes.length) return;
      let local = sessionHints.get(provider);
      if (local?.scope !== scope || local.generation !== generation) {
        local = { scope, generation, rows: new Map() };
        sessionHints.set(provider, local);
      }
      for (const row of writes) {
        local.rows.delete(row.path);
        if (row.providerId) local.rows.set(row.path, row);
        if (local.rows.size > MAX_ALIASES) local.rows.delete(local.rows.keys().next().value);
      }
      await store(writes);
    }).catch(() => {});
    pendingHints.set(provider, pending);
  }

  async function backlinkMoves(provider, deleted = new Map()) {
    const generation = provider._folderSnapshotGeneration;
    const moves = new Map();
    try {
      await pendingHints.get(provider);
      const scope = await backlinkScope(provider);
      if (!scope) return provider?._dropboxLocation && root.MeldexDropboxAuth?.getSession ? moves : null;
      const local = sessionHints.get(provider);
      const rows = await root.__MeldexPwaDataAccessInternals?._readBacklinkMoves?.(scope)
        ?? (local?.scope === scope && local.generation === generation ? local.rows : null);
      if (generation !== provider._folderSnapshotGeneration) return moves;
      const now = Date.now();
      for (const [path, row] of rows || []) {
        if (row.scope === scope && row.path === path && typeof row.providerId === 'string'
            && row.providerId && Number.isFinite(row.observedAt)
            && row.observedAt <= now && now - row.observedAt < RETENTION_MS) (row.deleted === true ? deleted : moves).set(path, row.providerId);
      }
    } catch { /* 端末の記憶が読めない場合は、他の保存先の記録を使わない。 */ }
    return moves;
  }

  function rememberInMemory(provider, alias) {
    formerGeneration += 1;
    rememberBacklinkMoves(provider, [alias]);
    rememberSessionMove(provider, alias);
  }

  function rememberSessionMove(provider, alias) {
    const oldPath = normalize(alias?.oldPath);
    const newPath = normalize(alias?.newPath);
    const providerId = String(alias?.providerId || '');
    const isFolder = !!alias?.isFolder;
    if (!oldPath || !newPath || oldPath === newPath) return;
    if (provider?._idPathIndex instanceof Map && /^id:[A-Za-z0-9_-]+$/.test(providerId)) {
      provider._idPathIndex.set(providerId, newPath);
    }
    const map = memoryMapFor(provider, true);
    // Destination is now occupied by the moved entry; drop any old alias from newPath.
    map.delete(newPath);
    // Chain any prior session moves that landed at oldPath (or inside a moved folder).
    for (const [prevOld, row] of [...map.entries()]) {
      if (row.new_path === oldPath && (!providerId || !row.provider_id || row.provider_id === providerId)) {
        if (prevOld === newPath) map.delete(prevOld);
        else map.set(prevOld, { ...row, new_path: newPath, provider_id: providerId || row.provider_id, updated_at: Date.now() });
      } else if (isFolder && row.new_path.startsWith(oldPath + '/')) {
        const chained = newPath + row.new_path.slice(oldPath.length);
        if (prevOld === chained) map.delete(prevOld);
        else map.set(prevOld, { ...row, new_path: chained, updated_at: Date.now() });
      }
    }
    map.delete(oldPath);
    map.set(oldPath, { old_path: oldPath, new_path: newPath, provider_id: providerId, is_folder: isFolder, updated_at: Date.now() });
    while (map.size > MAX_ALIASES) map.delete(map.keys().next().value);
  }

  function rememberBatchInMemory(provider, aliases) {
    formerGeneration += 1;
    rememberBacklinkMoves(provider, aliases || []);
    for (const item of aliases || []) rememberSessionMove(provider, item);
  }

  function lookupInMemory(provider, oldPath) {
    const map = memoryMapFor(provider, false);
    if (!map || !map.size) return null;
    const exact = map.get(oldPath);
    if (exact) {
      map.delete(oldPath);
      map.set(oldPath, exact);
      return { targetPath: exact.new_path, providerId: exact.provider_id, isFolder: exact.is_folder, descendant: false };
    }
    const segments = oldPath.split('/');
    for (let length = segments.length - 1; length >= 1; length -= 1) {
      const ancestor = segments.slice(0, length).join('/');
      const row = map.get(ancestor);
      if (row && row.is_folder && row.new_path) {
        return {
          targetPath: row.new_path + oldPath.slice(ancestor.length),
          providerId: '',
          folderProviderId: row.provider_id,
          isFolder: false,
          descendant: true,
        };
      }
    }
    return null;
  }

  // A folder move records only the folder's identity. A child's old path is
  // resolved through the nearest moved ancestor whose ID still locates a
  // folder in the same scope, so moved children never need their own rows or
  // body rewrites. The mapped child is the same object a rewritten path
  // reference would open; an expected child ID is enforced when supplied.
  async function resolveThroughFolder(provider, oldPath, context, options, depth) {
    const { boundary, loadShard, sameScope, isCurrent, used } = context;
    const segments = oldPath.split('/');
    for (let length = segments.length - 1; length >= 1; length -= 1) {
      const ancestor = segments.slice(0, length).join('/');
      const stored = await loadShard(shardFor(ancestor));
      if (!isCurrent()) return null;
      // A folder move committed in this tab whose alias row is still being
      // published counts as the same proof: its ID is located below.
      const pendingRows = root.MeldexCloudCopyOperationJournal?.pendingFolderAliasRows?.() || [];
      const storedRows = Array.isArray(stored?.payload?.aliases) ? stored.payload.aliases : [];
      const aliases = [...storedRows, ...pendingRows];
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
      const storedFolderRow = rows.filter(row => storedRows.includes(row)).at(-1);
      if (storedFolderRow) used.push(storedFolderRow);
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
    const memHit = lookupInMemory(provider, oldPath);
    if (memHit) {
      if (expected && memHit.providerId && memHit.providerId !== expected) return null;
      const cachedOccupant = provider._metaCache instanceof Map ? provider._metaCache.get(oldPath) : undefined;
      if (cachedOccupant && (!expected || String(cachedOccupant.id || '') === expected)) return null;
      const cachedTarget = provider._metaCache instanceof Map ? provider._metaCache.get(memHit.targetPath) : undefined;
      if (cachedTarget && cachedTarget.id && (!memHit.providerId || cachedTarget.id === memHit.providerId)
          && (!expected || cachedTarget.id === expected)) {
        return {
          path: memHit.targetPath,
          providerId: String(cachedTarget.id),
          kind: cachedTarget['.tag'] === 'folder' ? 'directory' : 'file',
          ...(memHit.folderProviderId ? { folderProviderId: memHit.folderProviderId } : {}),
        };
      }
      const occupant = await statAliasPath(provider, oldPath);
      if (occupant && (!expected || entryId(occupant) === expected)) return null;
      if (!isCurrent()) return null;
      if (!memHit.descendant && memHit.providerId && typeof provider.resolveFileIdentity === 'function') {
        try {
          const kind = memHit.isFolder ? 'directory' : 'file';
          const located = normalize(await provider.resolveFileIdentity(memHit.providerId, memHit.targetPath, { kind }));
          if (located && located !== oldPath && isCurrent()) {
            return { path: located, providerId: memHit.providerId, kind };
          }
        } catch {}
      }
      const target = await statAliasPath(provider, memHit.targetPath);
      const targetId = entryId(target);
      if (target && targetId && (!memHit.providerId || targetId === memHit.providerId)
          && (!expected || targetId === expected) && isCurrent()) {
        return {
          path: memHit.targetPath,
          providerId: targetId,
          kind: target.kind === 'directory' ? 'directory' : 'file',
          ...(memHit.folderProviderId ? { folderProviderId: memHit.folderProviderId } : {}),
        };
      }
    }
    // A new object at the old path is read directly unless the caller holds
    // the moved object's ID and the occupant is proven to be a different one.
    const occupant = await statAliasPath(provider, oldPath);
    if (occupant && (!expected || entryId(occupant) === expected)) return null;
    // 案内に使った対応表の記録は、案内できた時だけ「使った日」を更新する
    const used = [];
    const accept = (result) => {
      if (!result || (expected && result.providerId !== expected)) return null;
      for (const row of used) noteAliasUsed(provider, row, isCurrent);
      return result;
    };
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
          ? accept(await resolveThroughFolder(provider, oldPath, { boundary, loadShard, sameScope, isCurrent, used }, options, depth))
          : null;
      }
      providerId = candidate.provider_id;
      if (!candidate.journal_verified) used.push(candidate);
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

  // その場所から移動していったファイルの識別番号（対応表・移動の途中記録・この画面で行った移動）。
  // 版の履歴が「場所だけで結び付いた古い版」の持ち主を決めるのに使う。使った日は更新しない。
  async function formerIdentities(provider, path) {
    const oldPath = normalize(path);
    if (!oldPath) return [];
    const { adapter, kind } = await adapterFor(provider, oldPath);
    const scope = await adapter.describe?.();
    const boundary = String(scope?.boundary || '');
    if (!boundary) throw new Error('Cloud alias storage scope is unavailable');
    const auth = typeof provider?._dropboxLocation === 'function' ? root.MeldexDropboxAuth : null;
    const accountId = String((await auth?.getCurrentAccount?.(false))?.account_id || '');
    const documentId = shardFor(oldPath);
    // 対応表と移動の途中記録は互いの結果を使わない読み取り。1つずつ待たず同時に読む。
    const pendingRead = journalCandidates(provider, oldPath, scope, { historical: true });
    pendingRead.catch(() => {});
    const stored = await adapter.load(kind, documentId, accountId ? { expectedAccountId: accountId } : undefined);
    await rememberShardRead(adapter, documentId, accountId, stored);
    const aliases = Array.isArray(stored?.payload?.aliases) ? stored.payload.aliases : [];
    const ids = new Set(aliases.filter(row => row.old_path === oldPath && row.boundary === boundary && row.provider_id)
      .map(row => row.provider_id));
    // 先に始めた記録の読み込みを残したまま戻らない（後の確認がその古い読み込みに相乗りしないように）
    for (const id of (await pendingRead).identities) ids.add(id);
    const mem = memoryMapFor(provider, false)?.get(oldPath);
    if (mem?.provider_id) ids.add(mem.provider_id);
    return [...ids];
  }

  async function hasDifferentIdentity(provider, path, providerId) {
    if (!normalize(path) || !providerId) return false;
    return (await formerIdentities(provider, path)).some(id => id !== providerId);
  }

  // 本文を書き換えない改名の手掛かり。呼出側で旧パスの不在と移動先のIDを照合する。
  function knownMovedFileId(provider, path) {
    const row = memoryMapFor(provider, false)?.get(normalize(path));
    return row && !row.is_folder ? row.provider_id : '';
  }

  root.MeldexCloudPathAlias = Object.freeze({
    knownMovedFileId, backlinkMoves, rememberBacklinkTrash,
    record, recordBatch, rememberInMemory, rememberBatchInMemory, resolve, resolveTarget, hasDifferentIdentity,
    formerIdentities, formerGeneration: () => formerGeneration, scopeForMove,
  });
})(window);
