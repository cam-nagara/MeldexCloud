(function () {
  'use strict';

  if (window.MeldexDropboxSharingDialog) return;

  const PLAN_UNSUPPORTED_MESSAGE =
    'DropboxのファイルロックはProfessional/Businessプランの共有フォルダ内ファイルで利用できます';

  function _auth() {
    return window.MeldexDropboxAuth || null;
  }

  function _registry() {
    return window.MeldexSourceFolderRegistry || null;
  }

  function _el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.entries(attrs).forEach(([key, value]) => {
        if (value == null) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else node.setAttribute(key, String(value));
      });
    }
    (children || []).forEach((child) => {
      if (child == null) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function _normalizeRelative(path) {
    return String(path || '')
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .trim();
  }

  function _normalizeDropboxPath(path) {
    const reg = _registry();
    if (typeof reg?.normalizeDropboxPath === 'function') {
      return reg.normalizeDropboxPath(path);
    }
    const clean = String(path || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    if (!clean || clean === '/') return '/';
    const trimmed = clean.replace(/\/+$/, '');
    return trimmed.startsWith('/') ? trimmed : '/' + trimmed;
  }

  function _resolveDropboxLocation(itemPath, options = {}) {
    if (itemPath && typeof itemPath === 'object') {
      options = { ...itemPath, ...options };
      itemPath = itemPath.path || itemPath.itemPath || '';
    }
    const auth = _auth();
    const reg = _registry();
    const explicitNs = options.namespaceKind === 'team_root' ? 'team_root' : '';
    const raw = String(itemPath || '').trim();
    const vaultPath = String(options.vaultPath || auth?.getVaultPath?.() || '').trim();

    if (reg?.resolveDropboxLocation && (vaultPath || reg.parseSourcePath?.(raw))) {
      const loc = reg.resolveDropboxLocation(_normalizeRelative(raw), vaultPath || '/');
      const resolved = auth?.resolveFileLocation?.(loc.path, explicitNs || loc.namespaceKind) || loc;
      return {
        path: _normalizeDropboxPath(resolved.path),
        namespaceKind: explicitNs || (resolved.namespaceKind === 'team_root' ? 'team_root' : 'home'),
      };
    }

    if (raw.startsWith('/') && !vaultPath) {
      const resolved = auth?.resolveFileLocation?.(raw, explicitNs || 'home') || { path: raw, namespaceKind: explicitNs || 'home' };
      return {
        path: _normalizeDropboxPath(resolved.path),
        namespaceKind: resolved.namespaceKind === 'team_root' ? 'team_root' : 'home',
      };
    }

    const base = _normalizeDropboxPath(vaultPath || '/');
    const rel = _normalizeRelative(raw);
    const combined = !rel ? base : (base === '/' ? '/' + rel : base + '/' + rel);
    const defaultNs = explicitNs || (auth?.getVaultNamespaceKind?.() === 'team_root' ? 'team_root' : 'home');
    const resolved = auth?.resolveFileLocation?.(combined, defaultNs) || { path: combined, namespaceKind: defaultNs };
    return {
      path: _normalizeDropboxPath(resolved.path),
      namespaceKind: resolved.namespaceKind === 'team_root' ? 'team_root' : 'home',
    };
  }

  function _dropboxWebUrl(dropboxPath, isFolder) {
    const normalized = _normalizeDropboxPath(dropboxPath);
    const folderPath = isFolder
      ? normalized
      : (normalized.slice(0, normalized.lastIndexOf('/')) || '/');
    if (!folderPath || folderPath === '/') return 'https://www.dropbox.com/home';
    const encoded = folderPath
      .split('/')
      .filter(Boolean)
      .map(part => encodeURIComponent(part))
      .join('/');
    return 'https://www.dropbox.com/home/' + encoded;
  }

  function _openDropboxWeb(dropboxPath, isFolder) {
    const url = _dropboxWebUrl(dropboxPath, isFolder);
    if (typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return url;
  }

  function canManage(itemPath) {
    const auth = _auth();
    if (typeof auth?.apiRpc !== 'function') return false;
    const text = _normalizeRelative(itemPath);
    if (!text && !String(itemPath || '').trim()) return false;
    const parts = text.toLowerCase().split('/').filter(Boolean);
    const systemDirs = new Set(['_chat', '_skills', '_models', '_knowledge', '.meldex', '_meldex', '.trash', '_trash']);
    return !parts.some(part => systemDirs.has(part));
  }

  function _isPlanOrUnsupportedLockError(errOrTag) {
    const text = String(
      (typeof errOrTag === 'string' ? errOrTag : (errOrTag?.message || errOrTag?.error_summary || ''))
    ).toLowerCase();
    return /insufficient_plan|unsupported|not_in_shared_folder|cannot_be_locked|team_folder|no_permission|disallowed|upgrade|business|professional|file_not_shared|shared_folder/i.test(text)
      || Number(errOrTag?.httpStatus || errOrTag?.status) === 403;
  }

  function _extractBatchFailureReason(response) {
    const first = Array.isArray(response?.entries) ? response.entries[0] : null;
    if (!first) return '';
    if (first['.tag'] === 'failure') {
      const err = first.failure || {};
      return String(err['.tag'] || JSON.stringify(err) || 'lock_failed');
    }
    return '';
  }

  function _extractBatchLockInfo(response) {
    const first = Array.isArray(response?.entries) ? response.entries[0] : null;
    if (!first || first['.tag'] === 'failure') return null;
    return first.lock || first.metadata?.file_lock_info || null;
  }

  async function _rpc(route, body, location, extraOptions = null) {
    const auth = _auth();
    if (typeof auth?.apiRpc !== 'function') {
      throw new Error('Dropboxへ接続してください');
    }
    return auth.apiRpc(route, body, {
      namespaceKind: location?.namespaceKind || 'home',
      priority: auth.API_PRIORITY?.VISIBLE ?? 0,
      ...(extraOptions?.signal ? { signal: extraOptions.signal } : {}),
    });
  }

  async function lockFile(itemPath, options = {}) {
    const location = _resolveDropboxLocation(itemPath, options);
    try {
      const res = await _rpc('files/lock_file_batch', {
        entries: [{ path: location.path }],
      }, location);
      const failure = _extractBatchFailureReason(res);
      if (failure) {
        if (_isPlanOrUnsupportedLockError(failure)) {
          return {
            ok: false,
            unsupportedPlan: true,
            message: PLAN_UNSUPPORTED_MESSAGE,
            webUrl: _dropboxWebUrl(location.path, false),
          };
        }
        throw new Error('ファイルロックを設定できませんでした: ' + failure);
      }
      const lockInfo = _extractBatchLockInfo(res) || { is_locked: true, is_lockholder: true };
      try {
        window.dispatchEvent?.(new CustomEvent('meldex:dropbox-sharing-updated', {
          detail: { path: itemPath, dropboxPath: location.path, file_lock_info: lockInfo },
        }));
      } catch {}
      return { ok: true, file_lock_info: lockInfo };
    } catch (error) {
      if (_isPlanOrUnsupportedLockError(error)) {
        return {
          ok: false,
          unsupportedPlan: true,
          message: PLAN_UNSUPPORTED_MESSAGE,
          webUrl: _dropboxWebUrl(location.path, false),
        };
      }
      throw error;
    }
  }

  async function unlockFile(itemPath, options = {}) {
    const location = _resolveDropboxLocation(itemPath, options);
    try {
      const res = await _rpc('files/unlock_file_batch', {
        entries: [{ path: location.path }],
      }, location);
      const failure = _extractBatchFailureReason(res);
      if (failure) {
        if (_isPlanOrUnsupportedLockError(failure)) {
          return {
            ok: false,
            unsupportedPlan: true,
            message: PLAN_UNSUPPORTED_MESSAGE,
            webUrl: _dropboxWebUrl(location.path, false),
          };
        }
        throw new Error('ファイルロックを解除できませんでした: ' + failure);
      }
      const lockInfo = { is_locked: false, is_lockholder: false };
      try {
        window.dispatchEvent?.(new CustomEvent('meldex:dropbox-sharing-updated', {
          detail: { path: itemPath, dropboxPath: location.path, file_lock_info: lockInfo },
        }));
      } catch {}
      return { ok: true, file_lock_info: lockInfo };
    } catch (error) {
      if (_isPlanOrUnsupportedLockError(error)) {
        return {
          ok: false,
          unsupportedPlan: true,
          message: PLAN_UNSUPPORTED_MESSAGE,
          webUrl: _dropboxWebUrl(location.path, false),
        };
      }
      throw error;
    }
  }

  function _accessTag(accessType) {
    const tag = String(accessType?.['.tag'] || accessType || '').toLowerCase();
    if (tag === 'owner') return 'owner';
    if (tag === 'editor') return 'editor';
    return 'viewer';
  }

  function _accessLabel(tag) {
    if (tag === 'owner') return 'オーナー';
    if (tag === 'editor') return '編集可';
    return '閲覧のみ';
  }

  function _normalizeMembersPayload(payload) {
    const members = [];
    for (const row of Array.isArray(payload?.users) ? payload.users : []) {
      const profile = row?.user || {};
      const email = String(profile.email || '').trim();
      const accountId = String(profile.account_id || '').trim();
      members.push({
        kind: 'user',
        displayName: String(profile.display_name || email || accountId || 'メンバー'),
        email,
        accountId,
        role: _accessTag(row?.access_type),
        isInherited: row?.is_inherited === true,
        selector: accountId
          ? { '.tag': 'dropbox_id', dropbox_id: accountId }
          : { '.tag': 'email', email },
      });
    }
    for (const row of Array.isArray(payload?.invitees) ? payload.invitees : []) {
      const invitee = row?.invitee || {};
      const email = String(invitee.email || '').trim();
      if (!email) continue;
      members.push({
        kind: 'invitee',
        displayName: `${email}（招待中）`,
        email,
        accountId: '',
        role: _accessTag(row?.access_type),
        isInherited: row?.is_inherited === true,
        selector: { '.tag': 'email', email },
      });
    }
    for (const row of Array.isArray(payload?.groups) ? payload.groups : []) {
      const group = row?.group || {};
      const groupId = String(group.group_id || '').trim();
      members.push({
        kind: 'group',
        displayName: `${group.group_name || groupId || 'グループ'}（グループ）`,
        email: '',
        accountId: groupId,
        role: _accessTag(row?.access_type),
        isInherited: true,
        selector: null,
      });
    }
    return members;
  }

  async function _loadAllFolderMembers(sharedFolderId, location, extraOptions = null) {
    let payload = await _rpc('sharing/list_folder_members', {
      shared_folder_id: sharedFolderId,
      limit: 100,
    }, location, extraOptions);
    const combined = {
      users: [...(payload?.users || [])],
      invitees: [...(payload?.invitees || [])],
      groups: [...(payload?.groups || [])],
    };
    while (payload?.cursor) {
      payload = await _rpc('sharing/list_folder_members/continue', {
        cursor: payload.cursor,
      }, location, extraOptions);
      combined.users.push(...(payload?.users || []));
      combined.invitees.push(...(payload?.invitees || []));
      combined.groups.push(...(payload?.groups || []));
    }
    return _normalizeMembersPayload(combined);
  }

  async function _shareFolderAndWait(location) {
    const res = await _rpc('sharing/share_folder', {
      path: location.path,
      acl_update_policy: { '.tag': 'editors' },
      shared_link_policy: { '.tag': 'anyone' },
      force_async: false,
    }, location);
    if (res?.shared_folder_id) return res;
    if (res?.['.tag'] === 'async_job_id' && res.async_job_id) {
      for (let attempt = 0; attempt < 15; attempt += 1) {
        await new Promise(r => setTimeout(r, 400));
        const status = await _rpc('sharing/check_share_job_status', {
          async_job_id: res.async_job_id,
        }, location);
        if (status?.['.tag'] === 'complete' || status?.shared_folder_id) return status;
        if (status?.['.tag'] === 'failed') {
          throw new Error('共有フォルダの作成に失敗しました');
        }
      }
    }
    return res;
  }

  function open(itemPath, options = {}) {
    return new Promise((resolve) => {
      if (!window.GBUI?.createModal) {
        throw new Error('GBUI.createModal が読み込まれていません');
      }
      const location = _resolveDropboxLocation(itemPath, options);
      const modalId = `meldex-dropbox-sharing-${Date.now().toString(36)}`;
      const restoreFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      const body = _el('div', {
        class: 'meldex-dropbox-sharing-body',
        'data-e2e-id': 'dropbox-sharing-body',
      });
      body.style.display = 'flex';
      body.style.flexDirection = 'column';
      body.style.gap = '12px';

      const targetSummary = _el('div', {
        class: 'gb-section-desc',
        'data-e2e-id': 'dropbox-sharing-target-path',
        text: `対象: ${location.path}`,
      });

      const accessBanner = _el('div', {
        class: 'gb-section-desc',
        'data-e2e-id': 'dropbox-sharing-access-banner',
      });

      const fileLockSection = _el('section', {
        class: 'meldex-dropbox-sharing-lock-section',
        'aria-label': 'Dropboxファイルロック',
        'data-e2e-id': 'dropbox-sharing-lock-section',
      });
      fileLockSection.hidden = true;

      const membersSection = _el('section', {
        class: 'meldex-dropbox-sharing-members-section',
        'aria-label': '共有メンバーと権限',
        'data-e2e-id': 'dropbox-sharing-members-section',
      });

      const inviteSection = _el('section', {
        class: 'meldex-dropbox-sharing-invite-section',
        'aria-label': 'メンバー招待',
        'data-e2e-id': 'dropbox-sharing-invite-section',
      });
      inviteSection.hidden = true;

      const statusEl = _el('div', {
        class: 'gb-validation-message',
        role: 'status',
        'aria-live': 'polite',
        'data-e2e-id': 'dropbox-sharing-status',
      });

      body.append(targetSummary, accessBanner, fileLockSection, inviteSection, membersSection, statusEl);

      const openWebBtn = _el('button', {
        type: 'button',
        class: 'gb-btn gb-btn-sm',
        text: 'Dropbox.comで共有設定を開く',
        'data-e2e-id': 'dropbox-sharing-open-web',
      });
      const closeBtn = _el('button', {
        type: 'button',
        class: 'gb-btn gb-btn-sm gb-btn-primary primary',
        text: '閉じる',
        'data-e2e-id': 'dropbox-sharing-close',
      });

      let busy = false;
      let mutating = false;
      let settled = false;
      let currentIsFolder = true;
      let refreshController = null;

      const dialog = window.GBUI.createModal({
        id: modalId,
        title: options.title || 'Dropboxの共有・権限設定',
        titleId: `${modalId}-title`,
        body,
        footer: [openWebBtn, closeBtn],
        variant: 'standard',
        extraClass: 'meldex-dropbox-sharing-modal',
        initialFocus: closeBtn,
        returnFocus: restoreFocusTo || undefined,
        closeOnEsc: true,
        closeOnOverlay: true,
        onBeforeClose: () => !mutating,
        onClose: () => {
          refreshController?.abort?.();
          refreshController = null;
          if (settled) return;
          settled = true;
          resolve({ closed: true });
        },
      });

      dialog.overlay.classList.add('modal-overlay', 'meldex-dropbox-sharing-overlay');
      dialog.overlay.dataset.e2eId = 'dropbox-sharing-overlay';
      dialog.modal.classList.add('modal');
      dialog.modal.dataset.e2eId = 'dropbox-sharing-dialog';
      dialog.modal.style.width = 'min(580px, calc(100vw - 32px))';
      dialog.modal.style.maxHeight = 'min(80vh, calc(100dvh - 24px))';

      openWebBtn.addEventListener('click', () => {
        _openDropboxWeb(location.path, currentIsFolder);
      });
      closeBtn.addEventListener('click', () => dialog.close('close'));

      function setStatus(msg, isError = false) {
        statusEl.textContent = msg || '';
        statusEl.dataset.error = isError ? '1' : '0';
      }

      function setBusy(nextBusy, optionsBusy = null) {
        const isWrite = optionsBusy?.mutating !== false;
        busy = !!nextBusy;
        mutating = busy && isWrite;
        dialog.overlay.setAttribute('aria-busy', busy ? 'true' : 'false');
        closeBtn.disabled = mutating;
      }

      function renderFileLockSection(meta) {
        fileLockSection.textContent = '';
        if (meta?.['.tag'] !== 'file') {
          fileLockSection.hidden = true;
          return;
        }
        fileLockSection.hidden = false;
        const lockInfo = meta.file_lock_info || {};
        const isLocked = lockInfo.is_locked === true;
        const isHolder = lockInfo.is_lockholder === true;
        const holderName = String(lockInfo.lockholder_name || '').trim();

        const title = _el('div', {
          class: 'gb-field-label',
          text: 'Dropboxファイルロック',
        });
        const descText = !isLocked
          ? '現在ロックされていません。'
          : isHolder
            ? `あなたがこのファイルをロック中です${holderName ? `（${holderName}）` : ''}。`
            : `${holderName || '他のメンバー'}がこのファイルをロック中です（閲覧専用）。`;
        const desc = _el('div', {
          class: 'gb-section-desc',
          'data-e2e-id': 'dropbox-sharing-lock-state',
          text: descText,
        });

        const actionRow = _el('div', { class: 'gb-field-row' });
        actionRow.style.display = 'flex';
        actionRow.style.gap = '8px';
        actionRow.style.alignItems = 'center';
        actionRow.style.marginTop = '6px';

        const toggleBtn = _el('button', {
          type: 'button',
          class: 'gb-btn gb-btn-sm',
          text: isLocked ? 'ファイルロックを解除' : 'ファイルをロック',
          'data-e2e-id': isLocked ? 'dropbox-sharing-unlock-file' : 'dropbox-sharing-lock-file',
        });
        if (isLocked && !isHolder && meta?.sharing_info?.read_only === true) {
          toggleBtn.disabled = true;
        }

        const fallbackBox = _el('div', {
          class: 'gb-section-desc',
          'data-e2e-id': 'dropbox-sharing-lock-plan-fallback',
        });
        fallbackBox.hidden = true;

        toggleBtn.addEventListener('click', async () => {
          if (busy) return;
          setBusy(true);
          toggleBtn.disabled = true;
          setStatus(isLocked ? 'ファイルロックを解除しています...' : 'ファイルロックを設定しています...');
          try {
            const outcome = isLocked
              ? await unlockFile(itemPath, options)
              : await lockFile(itemPath, options);
            if (!outcome.ok && outcome.unsupportedPlan) {
              fallbackBox.textContent = '';
              fallbackBox.hidden = false;
              const msgNode = _el('div', { text: outcome.message });
              const webFallbackBtn = _el('button', {
                type: 'button',
                class: 'gb-btn gb-btn-sm',
                text: 'Dropbox.comで共有設定を開く',
                'data-e2e-id': 'dropbox-sharing-lock-fallback-web',
              });
              webFallbackBtn.style.marginTop = '6px';
              webFallbackBtn.addEventListener('click', () => _openDropboxWeb(location.path, false));
              fallbackBox.append(msgNode, webFallbackBtn);
              setStatus(outcome.message, true);
              toggleBtn.disabled = false;
              return;
            }
            setStatus(isLocked ? 'ファイルロックを解除しました。' : 'ファイルをロックしました。');
            await refreshState();
          } catch (err) {
            setStatus(err?.message || 'ファイルロックの操作に失敗しました', true);
            toggleBtn.disabled = false;
          } finally {
            setBusy(false);
          }
        });

        actionRow.appendChild(toggleBtn);
        fileLockSection.append(title, desc, actionRow, fallbackBox);
      }

      function renderInviteSection(sharedFolderId, canManageAcl) {
        inviteSection.textContent = '';
        if (!sharedFolderId || !canManageAcl) {
          inviteSection.hidden = true;
          return;
        }
        inviteSection.hidden = false;
        const label = _el('label', {
          class: 'gb-field-label',
          for: `${modalId}-invite-email`,
          text: 'メンバーを招待（メールアドレス）',
        });
        const row = _el('div', { class: 'gb-field-row' });
        row.style.display = 'flex';
        row.style.gap = '6px';
        row.style.flexWrap = 'wrap';

        const emailInput = _el('input', {
          id: `${modalId}-invite-email`,
          type: 'email',
          class: 'gb-input',
          placeholder: 'member@example.com',
          'aria-label': '招待するメールアドレス',
          'data-e2e-id': 'dropbox-sharing-invite-email',
        });
        emailInput.style.flex = '1 1 200px';

        const roleSelect = _el('select', {
          class: 'gb-select',
          'aria-label': '招待するメンバーの権限',
          'data-e2e-id': 'dropbox-sharing-invite-role',
        });
        roleSelect.append(
          _el('option', { value: 'editor', text: '編集可' }),
          _el('option', { value: 'viewer', text: '閲覧のみ' }),
        );

        const inviteBtn = _el('button', {
          type: 'button',
          class: 'gb-btn gb-btn-sm gb-btn-primary primary',
          text: '招待',
          'data-e2e-id': 'dropbox-sharing-invite-submit',
        });

        inviteBtn.addEventListener('click', async () => {
          const email = String(emailInput.value || '').trim();
          if (!email || !email.includes('@')) {
            setStatus('有効なメールアドレスを入力してください。', true);
            emailInput.focus();
            return;
          }
          if (busy) return;
          setBusy(true);
          inviteBtn.disabled = true;
          setStatus('メンバーを招待しています...');
          try {
            await _rpc('sharing/add_folder_member', {
              shared_folder_id: sharedFolderId,
              members: [{
                member: { '.tag': 'email', email },
                access_level: { '.tag': roleSelect.value === 'viewer' ? 'viewer' : 'editor' },
              }],
              quiet: false,
            }, location);
            emailInput.value = '';
            setStatus(`${email} を招待しました。`);
            await refreshState();
          } catch (err) {
            setStatus('招待に失敗しました: ' + (err?.message || err), true);
          } finally {
            setBusy(false);
            inviteBtn.disabled = false;
          }
        });

        row.append(emailInput, roleSelect, inviteBtn);
        inviteSection.append(label, row);
      }

      function renderMembersList(sharedFolderId, members, canManageAcl) {
        membersSection.textContent = '';
        const heading = _el('div', {
          class: 'gb-field-label',
          text: '共有メンバー一覧',
        });
        membersSection.appendChild(heading);

        if (!members.length) {
          membersSection.appendChild(_el('div', {
            class: 'gb-section-desc',
            text: '共有メンバーはいません。',
          }));
          return;
        }

        const list = _el('div', {
          class: 'meldex-dropbox-sharing-member-list',
          role: 'list',
          'data-e2e-id': 'dropbox-sharing-member-list',
        });
        list.style.display = 'flex';
        list.style.flexDirection = 'column';
        list.style.gap = '6px';

        members.forEach((member, index) => {
          const row = _el('div', {
            class: 'meldex-dropbox-sharing-member-row',
            role: 'listitem',
            'data-e2e-id': `dropbox-sharing-member-row-${index}`,
          });
          row.style.display = 'flex';
          row.style.alignItems = 'center';
          row.style.justifyContent = 'space-between';
          row.style.gap = '8px';
          row.style.padding = '6px 8px';

          const info = _el('div', { class: 'meldex-dropbox-sharing-member-info' });
          info.appendChild(_el('div', { text: member.displayName }));
          if (member.email && member.displayName !== member.email) {
            info.appendChild(_el('div', { class: 'gb-section-desc', text: member.email }));
          }

          const controls = _el('div', { class: 'meldex-dropbox-sharing-member-controls' });
          controls.style.display = 'flex';
          controls.style.alignItems = 'center';
          controls.style.gap = '6px';

          const editable = canManageAcl && member.role !== 'owner' && !member.isInherited && !!member.selector;
          if (!editable) {
            controls.appendChild(_el('span', {
              class: 'gb-badge',
              'data-e2e-id': `dropbox-sharing-member-role-badge-${index}`,
              text: _accessLabel(member.role),
            }));
          } else {
            const select = _el('select', {
              class: 'gb-select',
              'aria-label': `${member.displayName}の権限`,
              'data-e2e-id': `dropbox-sharing-member-role-${index}`,
            });
            select.append(
              _el('option', { value: 'editor', text: '編集可' }),
              _el('option', { value: 'viewer', text: '閲覧のみ' }),
            );
            select.value = member.role === 'editor' ? 'editor' : 'viewer';
            select.addEventListener('change', async () => {
              const nextRole = select.value === 'editor' ? 'editor' : 'viewer';
              if (busy) return;
              setBusy(true);
              select.disabled = true;
              setStatus(`${member.displayName} の権限を更新しています...`);
              try {
                await _rpc('sharing/update_folder_member', {
                  shared_folder_id: sharedFolderId,
                  member: member.selector,
                  access_level: { '.tag': nextRole },
                }, location);
                setStatus(`${member.displayName} の権限を「${_accessLabel(nextRole)}」に変更しました。`);
                await refreshState();
              } catch (err) {
                select.value = member.role === 'editor' ? 'editor' : 'viewer';
                setStatus('権限の変更に失敗しました: ' + (err?.message || err), true);
              } finally {
                setBusy(false);
                select.disabled = false;
              }
            });

            const removeBtn = _el('button', {
              type: 'button',
              class: 'gb-btn gb-btn-sm',
              text: '削除',
              'aria-label': `${member.displayName}を共有から削除`,
              'data-e2e-id': `dropbox-sharing-member-remove-${index}`,
            });
            removeBtn.addEventListener('click', async () => {
              if (busy) return;
              setBusy(true);
              removeBtn.disabled = true;
              setStatus(`${member.displayName} を共有から外しています...`);
              try {
                await _rpc('sharing/remove_folder_member', {
                  shared_folder_id: sharedFolderId,
                  member: member.selector,
                  leave_a_copy: false,
                }, location);
                setStatus(`${member.displayName} を共有から削除しました。`);
                await refreshState();
              } catch (err) {
                setStatus('メンバーの削除に失敗しました: ' + (err?.message || err), true);
              } finally {
                setBusy(false);
                removeBtn.disabled = false;
              }
            });

            controls.append(select, removeBtn);
          }

          row.append(info, controls);
          list.appendChild(row);
        });

        membersSection.appendChild(list);
      }

      async function refreshState() {
        refreshController?.abort?.();
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        refreshController = controller;
        const rpcOpts = controller ? { signal: controller.signal } : null;
        setBusy(true, { mutating: false });
        setStatus('読み込み中...');
        try {
          const meta = await _rpc('files/get_metadata', {
            path: location.path,
            include_deleted: false,
            include_has_explicit_shared_members: true,
          }, location, rpcOpts);
          if (settled || controller?.signal?.aborted) return;
          currentIsFolder = meta?.['.tag'] === 'folder';
          const sharing = meta?.sharing_info || {};
          const readOnly = sharing.read_only === true;
          const sharedFolderId = String(sharing.shared_folder_id || sharing.parent_shared_folder_id || '').trim();

          accessBanner.textContent = readOnly
            ? '現在のアクセス権: 閲覧専用'
            : (sharedFolderId ? '現在のアクセス権: 編集可（共有フォルダ）' : '現在のアクセス権: 個人フォルダ（未共有）');

          renderFileLockSection(meta);

          if (!sharedFolderId) {
            inviteSection.hidden = true;
            membersSection.textContent = '';
            if (currentIsFolder) {
              const shareBtn = _el('button', {
                type: 'button',
                class: 'gb-btn gb-btn-sm gb-btn-primary primary',
                text: 'このフォルダを共有フォルダにする',
                'data-e2e-id': 'dropbox-sharing-share-folder',
              });
              shareBtn.addEventListener('click', async () => {
                if (busy) return;
                setBusy(true);
                shareBtn.disabled = true;
                setStatus('共有フォルダを作成しています...');
                try {
                  await _shareFolderAndWait(location);
                  setStatus('共有フォルダを有効にしました。メンバーを招待できます。');
                  await refreshState();
                } catch (err) {
                  setStatus('フォルダ共有の開始に失敗しました: ' + (err?.message || err), true);
                  shareBtn.disabled = false;
                } finally {
                  setBusy(false);
                }
              });
              membersSection.append(
                _el('div', { class: 'gb-section-desc', text: 'このフォルダはまだ共有されていません。' }),
                shareBtn,
              );
            } else {
              membersSection.appendChild(_el('div', {
                class: 'gb-section-desc',
                text: '親フォルダが共有フォルダではないため、メンバー一覧はありません。',
              }));
            }
            setStatus('');
            return;
          }

          const [folderMeta, members] = await Promise.all([
            _rpc('sharing/get_folder_metadata', { shared_folder_id: sharedFolderId }, location, rpcOpts).catch(() => null),
            _loadAllFolderMembers(sharedFolderId, location, rpcOpts),
          ]);
          if (settled || controller?.signal?.aborted) return;
          const accessType = _accessTag(folderMeta?.access_type || (readOnly ? 'viewer' : 'editor'));
          const aclPolicy = String(folderMeta?.policy?.acl_update_policy?.['.tag'] || 'editors');
          const canManageAcl = !readOnly && (accessType === 'owner' || (accessType === 'editor' && aclPolicy === 'editors'));

          if (folderMeta?.name) {
            accessBanner.textContent = `共有フォルダ「${folderMeta.name}」 — あなたの権限: ${_accessLabel(accessType)}`;
          }
          renderInviteSection(sharedFolderId, canManageAcl);
          renderMembersList(sharedFolderId, members, canManageAcl);
          setStatus('');
        } catch (err) {
          if (settled || controller?.signal?.aborted || err?.name === 'AbortError') return;
          setStatus('共有情報の取得に失敗しました: ' + (err?.message || err), true);
        } finally {
          if (refreshController === controller) refreshController = null;
          if (!mutating) setBusy(false, { mutating: false });
        }
      }

      dialog.open();
      void refreshState();
    });
  }

  window.MeldexDropboxSharingDialog = {
    open,
    canManage,
    lockFile,
    unlockFile,
    itemWebUrl(itemPath, isFolder) {
      if (!window.MeldexRuntimeAdapter?.isDropboxMode?.() || !_auth()?.getVaultPath?.()) return '';
      try {
        const registry = _registry();
        if (registry?.isDesktopDrivePath?.(itemPath)) {
          itemPath = registry.virtualPathFromDesktopPath(itemPath);
          if (!itemPath) return '';
          if (itemPath === '.') itemPath = '';
        }
        return _dropboxWebUrl(_resolveDropboxLocation(itemPath).path, isFolder);
      } catch {
        return '';
      }
    },
  };
})();
