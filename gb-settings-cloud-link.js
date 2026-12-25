/**
 * Meldex 設定画面: 「Dropboxで共有」状態カード + ソースフォルダ一覧の共有バッジ
 *
 * デスクトップ版・クラウド版どちらの設定画面からも呼び出される。
 * - デスクトップ版: GET /api/dropbox-link/status でこのPC上のDropbox同期フォルダ検出状況と
 *   共有済みソースフォルダ件数を表示し、未検出時はフォルダを指定して同期先を設定できるようにする。
 * - クラウド版: window.MeldexDropboxAuth.getCurrentAccount() で接続中アカウント名を表示する
 *   （クラウド版のソースフォルダは常にDropbox上にあるため、状態確認のAPIは呼ばない）。
 *
 * window.MeldexSettingsCloudLink として公開する:
 *   - renderStatusCard(container): 状態カードを描画
 *   - decorateRootRow(rowEl, root): 設定画面のソースフォルダ一覧の各行へ共有状態バッジを付与
 *   - confirmSourceFolderLocation(root): 「場所を確認」導線（フォルダツリー側のバッジからも呼ばれる）
 *   - confirmShareSourceFolder(root) / showMoveFolderIntoSyncRootInstructions(root):
 *     「この端末のみ」バッジからの共有導線
 *   - confirmDeleteSourceFolder(root): 共有中・場所未確認・状態未取得のソースフォルダ削除時の確認
 *     （gb-settings側から呼ばれる。純ローカルの行だけ確認なしで削除できる）
 */
(function () {
  'use strict';

  if (window.MeldexSettingsCloudLink) return;

  // デスクトップ版のみ使用。GET /api/dropbox-link/status の結果をキャッシュし、
  // ソースフォルダ一覧の行バッジ判定（decorateRootRow）で使い回す（行ごとにAPIを叩かない）。
  let _statusCache = null;
  let _statusCacheOk = false;

  // 直近にバッジを掛け直した時点の状態カード内容（JSON化した指紋）。
  // renderStatusCard は候補change・sync-root指定などで連続して呼ばれるため、
  // 内容が変わっていない呼び出しでは行の掛け直しを省略する。
  let _lastRedecorateFingerprint = null;

  function _isCloudMode() {
    return !!window.MeldexRuntimeAdapter?.isDropboxMode?.();
  }

  function _isBrowserMode() {
    return !!window.MeldexRuntimeAdapter?.isBrowserMode?.();
  }

  function _injectStyles() {
    if (document.getElementById('mscl-styles')) return;
    const style = document.createElement('style');
    style.id = 'mscl-styles';
    style.textContent = `
      .mscl-root-badge{display:inline-flex;align-items:center;margin-left:6px;padding:1px 7px;border-radius:10px;font-size:11px;line-height:1.6;white-space:nowrap;border:1px solid var(--border);color:var(--fg2);background:var(--bg3);}
      .mscl-root-badge--shared{color:var(--green);border-color:var(--green);}
      .mscl-root-badge--needs-mapping{color:var(--orange);border-color:var(--orange);cursor:pointer;}
      .mscl-root-badge--needs-mapping:hover{background:var(--bg4);}
      .mscl-root-badge--local-only[role="button"]{cursor:pointer;}
      .mscl-root-badge--local-only[role="button"]:hover{background:var(--bg4);}
      .mscl-status-card .mscl-candidate-row,.mscl-status-card .mscl-vault-optin{margin-top:8px;align-items:center;flex-wrap:wrap;}
      .mscl-connection-actions{justify-content:flex-start;flex-wrap:wrap;gap:8px;margin-top:8px;}
    `;
    document.head.appendChild(style);
  }

  function _normPath(value) {
    return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function _pathBasename(value) {
    const normalized = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = normalized.split('/').filter(Boolean);
    return parts[parts.length - 1] || normalized;
  }

  function _errorText(e) {
    return (e && (e.userMessage || e.message)) ? String(e.userMessage || e.message) : String(e || '');
  }

  // UI共通ルール: 説明文はツールチップに集約する。この関数は共通ヘルパー
  // fieldHelp() を安全に呼び出すラッパー（この file 専用の手作りNode実行
  // テストハーネスの一部が fieldHelp をスタブしていないため、未定義時は
  // 何も出さずに済ませる。実アプリでは meldex-core.js 経由で常に定義済み）。
  function _cloudLinkHelp(text) {
    return typeof fieldHelp === 'function' ? fieldHelp(text) : '';
  }

  function _identifyCloudLinkHelp(host, identity) {
    const help = host?.querySelector?.('.gb-field-help');
    if (help) help.dataset.e2eId = identity;
  }

  /* ==============================
     状態カード
     ============================== */

  async function renderStatusCard(container) {
    if (!container) return;
    _injectStyles();
    try {
      if (_isCloudMode()) {
        await _renderCloudStatusCard(container);
      } else if (_isBrowserMode()) {
        _renderBrowserStatusCard(container);
      } else {
        await _renderDesktopStatusCard(container);
      }
    } catch (e) {
      // 取得できない場合は静かに非表示にする（設定画面の他の項目は普通に使えるようにする）
      container.innerHTML = '';
    }
  }

  async function _renderCloudStatusCard(container) {
    let accountLabel = '';
    try {
      const account = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
      accountLabel = String(account?.name?.display_name || account?.email || '').trim();
    } catch {}

    const card = document.createElement('section');
    card.className = 'gb-section gb-section--boxed settings-section-wide mscl-status-card';
    const title = document.createElement('div');
    title.className = 'gb-section-title';
    title.innerHTML = `${lucide('cloud', 14)} Dropbox`;
    const line1 = document.createElement('div');
    line1.className = 'gb-section-desc';
    line1.textContent = accountLabel ? `Dropbox: 接続済み（${accountLabel}）` : 'Dropbox: 接続済み';
    const line2 = document.createElement('div');
    line2.className = 'gb-section-desc';
    line2.innerHTML = `ソースフォルダはこのDropboxにつないだすべての端末で共通です。 ${_cloudLinkHelp('デスクトップ版MeldexはDropboxアプリ経由で同じフォルダを開けます。')}`;
    _identifyCloudLinkHelp(line2, 'settings-cloud-source-sharing-help');
    const connectionRow = document.createElement('div');
    connectionRow.className = 'gb-field-row mscl-connection-actions';
    const disconnect = document.createElement('button');
    disconnect.type = 'button';
    disconnect.className = 'gb-btn gb-btn-sm gb-btn-quiet';
    disconnect.textContent = 'Dropbox接続を解除';
    disconnect.dataset.e2eId = 'settings-dropbox-disconnect';
    disconnect.addEventListener('click', () => _disconnectDropbox(disconnect));
    connectionRow.appendChild(disconnect);
    card.append(title, line1, line2, connectionRow);
    card.appendChild(_buildReferenceMovePolicyRow(card));
    _appendDocumentIntegrityRow(card);
    _appendWorkspaceJoinSection(card, container);
    window.MeldexOfflineShell?.renderSettings?.(card);

    container.innerHTML = '';
    container.appendChild(card);
  }

  async function _disconnectDropbox(btn) {
    const proceed = await _confirmYesNo(
      'このブラウザのDropbox接続を解除しますか？ Dropbox上のファイル、ソースフォルダ、共有ワークスペースは削除されません。再接続すれば同じ内容を利用できます。'
    );
    if (!proceed) return;
    if (btn) btn.disabled = true;
    try {
      const provider = window.MeldexStorageAdapter?.getProvider?.();
      if (provider?.clearWorkspace) await provider.clearWorkspace();
      await window.MeldexDropboxAuth?.clearSession?.();
      window.MeldexRuntimeAdapter?.clearWorkspaceState?.();
      if (typeof showStatus === 'function') showStatus('Dropbox接続を解除しました');
      // Dropboxモードのまま古いproviderを使い続けないよう、認証セッションと
      // ワークスペース状態を破棄した後に起動判定からやり直す。
      window.location.reload();
    } catch (e) {
      if (btn) btn.disabled = false;
      if (typeof showStatus === 'function') showStatus('Dropbox接続を解除できませんでした: ' + _errorText(e), true);
    }
  }

  function _renderBrowserStatusCard(container) {
    const card = document.createElement('section');
    card.className = 'gb-section gb-section--boxed settings-section-wide mscl-status-card';
    const title = document.createElement('div');
    title.className = 'gb-section-title';
    title.innerHTML = `${lucide('hardDrive', 14)} この端末内に保存`;
    const line1 = document.createElement('div');
    line1.className = 'gb-section-desc';
    line1.textContent = 'アカウントなしで使用中です。ワークスペースとファイルは、このブラウザの端末内ストレージに保存されます。';
    const line2 = document.createElement('div');
    line2.className = 'gb-section-desc';
    line2.textContent = 'Dropboxへ接続しても、現在の端末内データは自動で移動・削除されません。';
    const row = document.createElement('div');
    row.className = 'gb-field-row';
    row.style.cssText = 'justify-content:flex-start;flex-wrap:wrap;gap:8px;margin-top:8px;';
    const connect = document.createElement('button');
    connect.type = 'button';
    connect.className = 'gb-btn gb-btn-sm';
    connect.textContent = 'Dropboxに接続する';
    connect.addEventListener('click', () => {
      if (typeof closeSettingsModalRestoringTheme === 'function') closeSettingsModalRestoringTheme();
      window.MeldexCloudBootstrap?.connectDropbox?.();
    });
    row.appendChild(connect);
    card.append(title, line1, line2, row);
    // このカードには写せる共通ヘルプが無いので、点検の行のヘルプをここで作って渡す。
    const integrityHelp = document.createElement('span');
    integrityHelp.innerHTML = _cloudLinkHelp(DOCUMENT_INTEGRITY_HELP);
    _appendDocumentIntegrityRow(card, integrityHelp.querySelector?.('.gb-field-help') || null);
    window.MeldexOfflineShell?.renderSettings?.(card);
    container.replaceChildren(card);
  }

  /* ==============================
     共有ワークスペースへの参加／作成（クラウド版の状態カード専用）
     ============================== */

  function _workspaceLedgerIO() {
    return window.MeldexWorkspaceLedgerIO;
  }

  function _folderPicker() {
    return window.MeldexDropboxFolderPicker;
  }

  async function _confirmYesNo(message) {
    if (typeof cfConfirm === 'function') return cfConfirm(message);
    if (typeof confirm === 'function') return confirm(message);
    return true;
  }

  // 「共有ワークスペースに参加」「このフォルダを共有ワークスペースにする」の
  // 2ボタンと、参加中の共有ワークスペース一覧をカード末尾へ追加する。
  function _appendWorkspaceJoinSection(card, container) {
    const btnRow = document.createElement('div');
    btnRow.className = 'gb-field-row mscl-workspace-join-row';
    btnRow.style.cssText = 'justify-content:flex-start;flex-wrap:wrap;gap:8px;margin-top:8px;';

    const joinBtn = document.createElement('button');
    joinBtn.type = 'button';
    joinBtn.className = 'gb-btn gb-btn-sm';
    joinBtn.textContent = '共有ワークスペースに参加';
    joinBtn.dataset.e2eId = 'settings-cloud-workspace-join';
    joinBtn.addEventListener('click', () => _joinSharedWorkspace(container, joinBtn));

    const makeBtn = document.createElement('button');
    makeBtn.type = 'button';
    makeBtn.className = 'gb-btn gb-btn-sm';
    makeBtn.textContent = 'このフォルダを共有ワークスペースにする';
    makeBtn.dataset.e2eId = 'settings-cloud-workspace-create';
    makeBtn.addEventListener('click', () => _makeOrJoinSharedWorkspace(container, makeBtn));

    btnRow.append(joinBtn, makeBtn);
    card.appendChild(btnRow);
    card.appendChild(_buildJoinedWorkspaceList(container));
  }

  function _buildJoinedWorkspaceList(container) {
    const ledgerIO = _workspaceLedgerIO();
    const list = ledgerIO?.listJoinedWorkspaces ? ledgerIO.listJoinedWorkspaces() : [];

    const wrap = document.createElement('div');
    wrap.className = 'mscl-joined-workspace-list';
    wrap.style.cssText = 'margin-top:10px;';

    const heading = document.createElement('div');
    heading.className = 'gb-section-desc';
    heading.style.cssText = 'font-weight:600;';
    heading.textContent = '参加中の共有ワークスペース';
    wrap.appendChild(heading);

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'gb-section-desc';
      empty.textContent = '参加中の共有ワークスペースはありません';
      wrap.appendChild(empty);
      return wrap;
    }

    list.forEach((ws) => {
      const row = document.createElement('div');
      row.className = 'gb-field-row mscl-joined-workspace-row';
      row.style.cssText = 'justify-content:space-between;align-items:center;margin-top:4px;gap:8px;';

      const label = document.createElement('span');
      label.className = 'gb-section-desc';
      label.textContent = ws?.name || ws?.dropboxPath || '';

      const leaveBtn = document.createElement('button');
      leaveBtn.type = 'button';
      leaveBtn.className = 'gb-btn gb-btn-sm gb-btn-quiet';
      leaveBtn.textContent = '離脱';
      leaveBtn.addEventListener('click', () => _leaveSharedWorkspace(container, ws, leaveBtn));

      row.append(label, leaveBtn);
      wrap.appendChild(row);
    });
    return wrap;
  }

  async function _joinSharedWorkspace(container, btn) {
    const picker = _folderPicker();
    const ledgerIO = _workspaceLedgerIO();
    if (!picker?.pickFolder || !ledgerIO?.addJoinedWorkspace || !ledgerIO?.readWorkspaceLedgerStatus
        || !ledgerIO?.readWorkspaceMetadata || !window.MeldexWorkspaces?.create) {
      if (typeof showStatus === 'function') showStatus('参加できませんでした: この端末では利用できません', true);
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const picked = await picker.pickFolder({ title: '参加する共有ワークスペースフォルダを選択', mode: 'workspace' });
      if (!picked || !picked.path) return;
      if (picked.path === '/') {
        if (typeof showStatus === 'function') showStatus('Dropbox全体は共有ワークスペースにできません。中のフォルダを選択してください', true);
        return;
      }

      // 選択画面の絞り込みは検索結果に頼るため取りこぼしがあり得る。参加を記録する前に、
      // そのフォルダが本当に共有ワークスペースかをここで必ず確かめる。読み取りに失敗した
      // ときは「未登録」と決めつけず中断する（「共有ワークスペースにする」導線と同じ作法）。
      let joinStatus = null;
      try {
        joinStatus = await ledgerIO.readWorkspaceLedgerStatus(picked.path, picked.namespaceKind);
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('共有状態を確認できませんでした: ' + _errorText(e), true);
        return;
      }
      if (!joinStatus?.exists) {
        if (typeof showStatus === 'function') {
          showStatus(`「${picked.name}」は共有ワークスペースではありません。共有ワークスペースとして作られたフォルダを選んでください`, true);
        }
        return;
      }

      // 旧版はソース台帳だけを作り、共同作業ワークスペースの正本を作らない経路が
      // あった。参加時に共有メタデータが無ければ正式な作成APIで一度だけ移行する。
      let workspaceMetadata = null;
      try {
        workspaceMetadata = await ledgerIO.readWorkspaceMetadata(picked.path, picked.namespaceKind);
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('ワークスペース情報を確認できませんでした: ' + _errorText(e), true);
        return;
      }
      if (!workspaceMetadata?.payload) {
        try {
          await window.MeldexWorkspaces.create({
            name: picked.name,
            folder: picked.path,
            namespaceKind: picked.namespaceKind,
          });
        } catch (e) {
          if (typeof showStatus === 'function') showStatus('旧形式の共有ワークスペースを移行できませんでした: ' + _errorText(e), true);
          return;
        }
      }

      try {
        ledgerIO.addJoinedWorkspace({
          dropboxPath: picked.path,
          name: picked.name,
          namespaceKind: picked.namespaceKind,
        });
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('参加できませんでした: ' + _errorText(e), true);
        return;
      }
      if (typeof showStatus === 'function') showStatus(`「${picked.name}」に参加しました`);
      if (typeof loadOutliner === 'function') {
        try { await loadOutliner(); } catch { /* フォルダツリーの再読込に失敗しても参加自体は完了しているため処理を止めない */ }
      }
      await renderStatusCard(container);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // 選択したフォルダがまだ共有ワークスペースでなければ、確認の上で新規に
  // 共有ワークスペース化してから参加する。既に共有ワークスペースとして
  // 登録済みの場合は、確認なしで参加のみ行う（作成処理は行わない）。
  async function _makeOrJoinSharedWorkspace(container, btn) {
    const picker = _folderPicker();
    const ledgerIO = _workspaceLedgerIO();
    if (!picker?.pickFolder || !ledgerIO?.readWorkspaceLedgerStatus || !ledgerIO?.readWorkspaceMetadata
        || !ledgerIO?.addJoinedWorkspace || !window.MeldexWorkspaces?.create) {
      if (typeof showStatus === 'function') showStatus('共有ワークスペースにできませんでした: この端末では利用できません', true);
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const picked = await picker.pickFolder({ title: '共有ワークスペースにするDropbox内フォルダを選択' });
      if (!picked || !picked.path) return;
      if (picked.path === '/') {
        // Dropbox全体を1つの共有ソース化すると全データが共有対象になる。
        // ほぼ確実に選択ミスなので明示的に拒否する（デスクトップ側APIと同じガード）。
        if (typeof showStatus === 'function') showStatus('Dropbox全体は共有ワークスペースにできません。中のフォルダを選択してください', true);
        return;
      }

      // 【データ保護】共有状態の読み取りに失敗した場合はここで必ず中断する。
      // 一時的な通信障害を「未登録」と誤判定して書き込むと、他メンバーの
      // 登録済みソースフォルダを全置換で消してしまう（敵対的検証 2026-07-21 で
      // 実行再現された事故経路）。「無い」と断定できるのは not_found だけ
      // （readWorkspaceLedgerStatus が exists:false で返す）。
      let ledgerStatus = null;
      try {
        ledgerStatus = await ledgerIO.readWorkspaceLedgerStatus(picked.path, picked.namespaceKind);
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('共有状態を確認できませんでした: ' + _errorText(e), true);
        return;
      }
      const existingRoots = Array.isArray(ledgerStatus?.roots) ? ledgerStatus.roots : [];
      const alreadyWorkspace = existingRoots.some((r) => r && !r.deleted);

      if (!alreadyWorkspace) {
        if (ledgerStatus?.exists && existingRoots.length === 0) {
          // ファイルは実在するのに1件も解釈できない＝壊れているか、より新しい
          // バージョンのMeldexが書いた形式の可能性。上書きすると他メンバーの
          // 共有内容を消しかねないため、作成扱いにせず中断する。
          if (typeof showStatus === 'function') showStatus('このフォルダの共有情報を読み取れませんでした。壊れているか、新しいバージョンのMeldexで作成された可能性があるため、上書きを避けて処理を中止しました', true);
          return;
        }
        const proceed = await _confirmYesNo(
          `「${picked.name}」を共有ワークスペースにします。このフォルダ全体が1つの共有ソースフォルダとして、参加した他のメンバーと共有されます。よろしいですか？`
        );
        if (!proceed) return;

        try {
          // 正式な作成APIがソース台帳・共有メタデータ・個人発見インデックス・
          // 参加記録をまとめて作る。ここで台帳だけを直接作る旧経路へ戻さない。
          await window.MeldexWorkspaces.create({
            name: picked.name,
            folder: picked.path,
            namespaceKind: picked.namespaceKind,
          });
        } catch (e) {
          if (typeof showStatus === 'function') showStatus('共有ワークスペースにできませんでした: ' + _errorText(e), true);
          return;
        }

        try {
          ledgerIO.addJoinedWorkspace({
            dropboxPath: picked.path,
            name: picked.name,
            namespaceKind: picked.namespaceKind,
          });
        } catch (e) {
          if (typeof showStatus === 'function') showStatus('参加できませんでした: ' + _errorText(e), true);
          return;
        }
        if (typeof showStatus === 'function') showStatus(`「${picked.name}」を共有ワークスペースにしました`);
      } else {
        let workspaceMetadata = null;
        try {
          workspaceMetadata = await ledgerIO.readWorkspaceMetadata(picked.path, picked.namespaceKind);
          if (!workspaceMetadata?.payload) {
            await window.MeldexWorkspaces.create({
              name: picked.name,
              folder: picked.path,
              namespaceKind: picked.namespaceKind,
            });
          }
        } catch (e) {
          if (typeof showStatus === 'function') showStatus('ワークスペース情報を準備できませんでした: ' + _errorText(e), true);
          return;
        }
        try {
          ledgerIO.addJoinedWorkspace({
            dropboxPath: picked.path,
            name: picked.name,
            namespaceKind: picked.namespaceKind,
          });
        } catch (e) {
          if (typeof showStatus === 'function') showStatus('参加できませんでした: ' + _errorText(e), true);
          return;
        }
        if (typeof showStatus === 'function') showStatus(`「${picked.name}」に共有ワークスペースとして参加しました`);
      }

      if (typeof loadOutliner === 'function') {
        try { await loadOutliner(); } catch { /* フォルダツリーの再読込に失敗しても登録自体は完了しているため処理を止めない */ }
      }
      await renderStatusCard(container);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function _leaveSharedWorkspace(container, ws, btn) {
    const ledgerIO = _workspaceLedgerIO();
    const label = ws?.name || ws?.dropboxPath || 'このワークスペース';
    const proceed = await _confirmYesNo(
      `「${label}」から離脱しますか？このワークスペースのフォルダがフォルダツリーから消えます（Dropbox上のフォルダ自体は消えません）`
    );
    if (!proceed) return;
    if (btn) btn.disabled = true;
    try {
      ledgerIO?.removeJoinedWorkspace?.(ws?.id);
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('離脱できませんでした: ' + _errorText(e), true);
      if (btn) btn.disabled = false;
      return;
    }
    if (typeof loadOutliner === 'function') {
      try { await loadOutliner(); } catch { /* フォルダツリーの再読込に失敗しても離脱自体は完了しているため処理を止めない */ }
    }
    await renderStatusCard(container);
  }

  // 同期フォルダが見つかっている（自動検出・手動指定いずれか、または複数候補が
  // 未選択のambiguousな状態も含む）場合の本文行と「指定し直す…」導線を組み立てる。
  function _appendSyncRootFoundLines(card, container, status, sharedCount) {
    const line1 = document.createElement('div');
    line1.className = 'gb-section-desc';
    if (status.activeSyncRoot) {
      line1.textContent = status.syncRootSource === 'manual'
        ? `Dropboxの同期フォルダ: ${status.activeSyncRoot}（手動で指定）`
        : `Dropboxアプリ: 検出済み（${status.activeSyncRoot}）`;
    } else {
      line1.textContent = 'Dropboxアプリ: 検出済み（同期フォルダを下から選んでください）';
    }
    const line2 = document.createElement('div');
    line2.className = 'gb-section-desc';
    line2.textContent = sharedCount
      ? `共有ソースフォルダ: ${sharedCount}件（ブラウザ版Meldexと共通）`
      : '共有中のソースフォルダはまだありません';
    card.append(line1, line2);
    if (!status.activeSyncRoot) return;

    // 自動検出・手動指定のどちらでも、間違えた場合に選び直せる導線を常設する
    const redoRow = document.createElement('div');
    redoRow.className = 'gb-field-row';
    redoRow.style.cssText = 'justify-content:flex-start;margin-top:6px;';
    const redoBtn = document.createElement('button');
    redoBtn.type = 'button';
    redoBtn.className = 'gb-btn gb-btn-sm gb-btn-quiet';
    redoBtn.textContent = '指定し直す…';
    redoBtn.dataset.e2eId = 'settings-dropbox-root-reselect';
    redoBtn.addEventListener('click', () => _specifyDropboxSyncRoot(container, redoBtn));
    redoRow.appendChild(redoBtn);
    card.appendChild(redoRow);
  }

  function _appendSyncRootNotFoundPrompt(card, container) {
    const line1 = document.createElement('div');
    line1.className = 'gb-section-desc';
    line1.innerHTML = `Dropboxアプリが見つかりません。 ${_cloudLinkHelp('Dropboxの中にデータを置くと、ブラウザ版Meldexや他のPCと共有できます。')}`;
    _identifyCloudLinkHelp(line1, 'settings-dropbox-root-availability-help');
    card.appendChild(line1);

    const btnRow = document.createElement('div');
    btnRow.className = 'gb-field-row';
    btnRow.style.cssText = 'justify-content:flex-start;margin-top:6px;';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn gb-btn-sm';
    btn.textContent = 'フォルダを指定…';
    btn.dataset.e2eId = 'settings-dropbox-root-select';
    btn.addEventListener('click', () => _specifyDropboxSyncRoot(container, btn));
    btnRow.appendChild(btn);
    card.appendChild(btnRow);
  }

  function _statusCacheFingerprint() {
    try { return JSON.stringify(_statusCache); } catch { return null; }
  }

  // 状態取得の完了直後に一覧のバッジを描き直す。状態は同期フォルダ指定・場所確認・
  // 共有切替の直後にも変わるため、初回限りではなく取得成功のたびに呼ばれる
  // （内容が変わっていない場合はフィンガープリント比較で掛け直しを省略する）。
  //
  // サーバーから読み直す（loadOutlinerRootsForSettings）と、状態取得の待ち時間中に
  // ユーザーが行った未保存の編集（削除・改名・表示切替）が黙って捨てられ、未保存
  // フラグまで false に戻ってしまう。また renderOutlinerRootsSettings() による全再構築も、
  // 名前入力中にフォーカス・キャレットが飛ぶため避ける。行DOM（renderOutlinerRootsSettings
  // 側で row.__msclRoot に控えられたroot）を走査し、バッジ部分だけを decorateRootRow で
  // 掛け直す。行にrootを紐付けられない場合（一覧が空・読み込み失敗表示中等）だけ、
  // メモリ上の一覧をそのまま描き直す従来経路にフォールバックする。
  function _redecorateRootRowsOnce() {
    const container = document.getElementById('modal-outliner-roots');
    if (!container) return;
    const fingerprint = _statusCacheFingerprint();
    if (fingerprint !== null && fingerprint === _lastRedecorateFingerprint) return;
    _lastRedecorateFingerprint = fingerprint;
    const rows = Array.from(container.children || []).filter((row) => row && row.__msclRoot);
    if (!rows.length) {
      if (typeof renderOutlinerRootsSettings === 'function') {
        try { renderOutlinerRootsSettings(); } catch { /* 描き直しの失敗は状態カードの表示を妨げない */ }
      }
      return;
    }
    rows.forEach((row) => {
      try { decorateRootRow(row, row.__msclRoot); } catch { /* 1行の失敗で他行の描き直しを止めない */ }
    });
  }

  async function _renderDesktopStatusCard(container) {
    let status = null;
    try {
      status = await apiFetch('/dropbox-link/status', { silentError: true });
    } catch (e) {
      _statusCache = null;
      _statusCacheOk = false;
      container.innerHTML = '';
      return;
    }
    _statusCache = status;
    _statusCacheOk = true;
    // ソースフォルダ一覧の描画は状態取得と並行して走るため、初回はバッジ判定の
    // 時点で状態が未取得（decorateRootRow が何も付けずに戻る）になる。また
    // 同期フォルダ指定・場所確認・共有切替の直後は状態の中身自体が変わる
    // （場所を確認済みになる、needsMappingが外れる等）。初回限りではなく、
    // 状態取得が成功するたびに掛け直す（フィンガープリントが同じ場合は内部で
    // 省略される）。
    _redecorateRootRowsOnce();

    const card = document.createElement('section');
    card.className = 'gb-section gb-section--boxed settings-section-wide mscl-status-card';
    const title = document.createElement('div');
    title.className = 'gb-section-title';
    title.innerHTML = `${lucide('cloud', 14)} Dropbox`;
    card.appendChild(title);

    const sharedCount = Array.isArray(status?.roots) ? status.roots.length : 0;

    // 分岐は「自動検出できたか(detected)」ではなく「同期フォルダが有効か」で行う。
    // 手動指定（フォルダを指定…）で成功した場合、候補は0件（detected:false）のまま
    // activeSyncRoot だけが決まることがあるため、detected と activeSyncRoot の
    // どちらかが真であれば「見つかっている」側として扱う。これにより、自動検出に
    // 失敗しても手動指定が成功していれば「見つかりません」を再表示しない。
    // （複数候補が未選択のambiguousな状態は detected:true / activeSyncRoot:null で
    // 表現され、その場合も「見つかっている」側で「下から選んでください」を出す）
    if (status?.detected || status?.activeSyncRoot) {
      _appendSyncRootFoundLines(card, container, status, sharedCount);
    } else {
      _appendSyncRootNotFoundPrompt(card, container);
    }

    const explain = document.createElement('div');
    explain.className = 'gb-section-desc';
    explain.style.marginTop = '6px';
    explain.innerHTML = `Dropboxの中に置いたソースフォルダは、同じDropboxにつないだブラウザ版Meldexや他のPCにも自動で表示されます。 ${_cloudLinkHelp('共有の設定はDropbox内に保存されます。')}`;
    _identifyCloudLinkHelp(explain, 'settings-dropbox-source-sharing-help');
    card.appendChild(explain);

    await _appendDesktopWorkspaceJoinSection(card, container);
    await _appendDesktopIdConnectionSection(card, container);
    card.appendChild(_buildReferenceMovePolicyRow(card));
    const candidates = Array.isArray(status?.candidates) ? status.candidates : [];
    if (candidates.length > 1) {
      card.appendChild(_buildCandidateSwitchRow(container, status, candidates));
    }

    container.innerHTML = '';
    container.appendChild(card);

    await _maybeAppendVaultOptIn(card, container, status);
  }

  // M-026 段階2（案2）: デスクトップ版の Dropbox 接続（ファイルの番号の写し）。
  // 移動しても参照が切れないよう、Dropboxのファイルの番号をこのPCに写す。読み取りの権限だけを使い、
  // 接続の鍵はサーバー側でOSの資格情報保管にだけ置く（画面には返さない）。
  async function _appendDesktopIdConnectionSection(card, container) {
    let status = null;
    try {
      status = await apiFetch('/dropbox-desktop/status', { silentError: true });
    } catch {
      return;
    }
    if (!status || typeof status !== 'object') return;
    const line = document.createElement('div');
    line.className = 'gb-section-desc';
    line.style.marginTop = '8px';
    line.dataset.e2eId = 'settings-dropbox-id-status';
    const count = Math.max(0, Math.floor(Number(status.entries) || 0)).toLocaleString('ja-JP');
    const label = status.connected ? `ファイルの番号の写し: 接続済み（${count}件）` : 'ファイルの番号の写し: 未接続';
    line.innerHTML = `${label} ${_cloudLinkHelp(
      '移動しても参照が切れないよう、Dropboxのファイルの番号をこのPCに写します。Dropboxへは読み取りの権限だけで接続し、接続の鍵はこのPCの資格情報保管にだけ保存します。'
    )}`;
    _identifyCloudLinkHelp(line, 'settings-dropbox-id-help');
    card.appendChild(line);

    const warning = status.connected ? _desktopIdWarning(status) : '';
    if (warning) {
      const note = document.createElement('div');
      note.className = 'gb-section-desc';
      note.style.color = 'var(--orange)';
      note.dataset.e2eId = 'settings-dropbox-id-warning';
      note.textContent = warning;
      card.appendChild(note);
    }

    const row = document.createElement('div');
    row.className = 'gb-field-row mscl-connection-actions';
    if (status.connected) {
      const sync = document.createElement('button');
      sync.type = 'button';
      sync.className = 'gb-btn gb-btn-sm';
      sync.textContent = '今すぐ取り込む';
      sync.dataset.e2eId = 'settings-dropbox-id-sync';
      sync.addEventListener('click', () => _syncDesktopDropboxIds(sync));
      const disconnect = document.createElement('button');
      disconnect.type = 'button';
      disconnect.className = 'gb-btn gb-btn-sm gb-btn-quiet';
      disconnect.textContent = '接続を解除';
      disconnect.dataset.e2eId = 'settings-dropbox-id-disconnect';
      disconnect.addEventListener('click', () => _disconnectDesktopDropboxIds(container, disconnect));
      row.append(sync, disconnect);
    } else {
      const connect = document.createElement('button');
      connect.type = 'button';
      connect.className = 'gb-btn gb-btn-sm';
      connect.textContent = 'Dropboxに接続';
      connect.dataset.e2eId = 'settings-dropbox-id-connect';
      connect.addEventListener('click', () => _connectDesktopDropboxIds(container, connect));
      row.appendChild(connect);
    }
    card.appendChild(row);
    if (status.connected) _appendReferenceMaintenanceRow(card);
    _appendDocumentIntegrityRow(card);
  }

  function _desktopIdWarning(status) {
    if (status.last_sync && status.last_sync.ok === false && status.last_sync.reason === 'credential_expired') {
      return 'Dropboxの接続が切れました。接続を解除してから、もう一度接続してください。';
    }
    if (!status.local_root_found) return 'このPCで、接続したDropboxの同期フォルダが見つかりません。';
    return '';
  }

  async function _connectDesktopDropboxIds(container, btn) {
    if (btn) btn.disabled = true;
    try {
      const begun = await apiPost('/dropbox-desktop/login/begin', {});
      if (typeof openExternalBrowserUrl === 'function') await openExternalBrowserUrl(begun.authorization_url);
      else await apiPost('/open-external-url', { url: begun.authorization_url });
      const code = await cfPrompt('ブラウザで「許可」を押した後に表示されるコードを貼り付けてください。', '', { okLabel: '接続' });
      if (!code || !String(code).trim()) return;
      await apiPost('/dropbox-desktop/login/complete', { code: String(code).trim(), state: begun.state });
      if (typeof showStatus === 'function') showStatus('Dropboxに接続しました。ファイルの番号の写しを裏で取り込みます');
      await renderStatusCard(container);
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('Dropboxに接続できませんでした: ' + _errorText(e), true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function _syncDesktopDropboxIds(btn) {
    if (btn) btn.disabled = true;
    try {
      await apiPost('/dropbox-desktop/sync', {});
      if (typeof showStatus === 'function') showStatus('ファイルの番号の写しを裏で更新します');
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('ファイルの番号の写しを更新できませんでした: ' + _errorText(e), true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function _disconnectDesktopDropboxIds(container, btn) {
    const proceed = await _confirmYesNo('このPCのDropbox接続（ファイルの番号の写し）を解除しますか？ Dropbox上のファイルは変わりません。');
    if (!proceed) return;
    if (btn) btn.disabled = true;
    try {
      await apiPost('/dropbox-desktop/logout', {});
      if (typeof showStatus === 'function') showStatus('Dropbox接続を解除しました');
      await renderStatusCard(container);
    } catch (e) {
      if (btn) btn.disabled = false;
      if (typeof showStatus === 'function') showStatus('Dropbox接続を解除できませんでした: ' + _errorText(e), true);
    }
  }

  // カードに描いた共通ヘルプ（_cloudLinkHelp の出力）を写して、別の説明のヘルプにする。
  // innerHTML を増やさずに共通のヘルプ部品（fieldHelp と同じ見た目・ツールチップ）を使うため。
  // fieldHelp の無い環境（テスト用の簡易実行）ではヘルプを付けない（_cloudLinkHelp と同じ扱い）。
  function _setHelpText(help, text) {
    if (!help) return;
    help.setAttribute('data-gb-tooltip', text);
    help.setAttribute('aria-label', text);
  }

  function _cloneCardHelp(card, text, identity) {
    const template = card?.querySelector?.('.gb-field-help');
    if (!template || typeof template.cloneNode !== 'function') return null;
    const help = template.cloneNode(true);
    _setHelpText(help, text);
    help.dataset.e2eId = identity;
    return help;
  }

  /* ==============================
     M-026: 移動しても参照のパスを書き換えない（既定は無効）
     個人設定 reference-move-policy（このDropboxアカウントの全端末で共通）に置く。
     デスクトップ版とCloud版の状態カードが同じ部品を使う。
     ============================== */

  const REFERENCE_MOVE_POLICY_PATH = '/personal-preferences/reference-move-policy';
  const REFERENCE_MOVE_POLICY_HELP = '番号で探して開くので、移動しても参照が切れません。この変更より前の版のMeldexでは、移動した参照を開けなくなります。デスクトップ版とCloud版をすべて新しい版にしてから有効にしてください。設定はこのDropboxアカウントの全端末で共通です。無効に戻す時は「参照のパスを整える」で今の場所へ書き直せます。';
  const REFERENCE_MOVE_POLICY_UNAVAILABLE = 'Dropboxに接続すると使えます';
  const REFERENCE_MOVE_POLICY_LOAD_FAILED = '設定を読み込めませんでした。設定を開き直してください';

  function _referenceMovePolicyEnabled(payload) {
    const parse = window.MeldexReferenceIdPolicy?.fromPayload;
    if (typeof parse === 'function') return parse(payload) === true;
    return !!(payload && payload.version === 1 && payload.keepByIdOnMove === true);
  }

  function _buildReferenceMovePolicyRow(card) {
    const row = document.createElement('div');
    row.className = 'gb-check-help-row';
    row.style.marginTop = '8px';
    const label = document.createElement('label');
    label.className = 'gb-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = false;
    input.disabled = true;
    input.dataset.e2eId = 'settings-reference-move-policy';
    const text = document.createElement('span');
    text.textContent = '移動しても参照のパスを書き換えない';
    label.append(input, text);
    row.appendChild(label);
    const help = _cloneCardHelp(card, REFERENCE_MOVE_POLICY_HELP, 'settings-reference-move-policy-help');
    if (help) row.appendChild(help);
    const state = { available: false, revision: null };
    input.addEventListener('change', () => _saveReferenceMovePolicy(input, help, state));
    row.__msclPolicyLoad = _loadReferenceMovePolicy(input, help, state);
    return row;
  }

  async function _loadReferenceMovePolicy(input, help, state) {
    let res = null;
    let failed = false;
    try {
      res = await apiFetch(REFERENCE_MOVE_POLICY_PATH, { silentError: true, skipBrowseCache: true });
    } catch {
      failed = true; // 読めない時は無効として扱い、上書きしないよう切り替えも止める
    }
    state.available = !failed && !!(res && res.available === true);
    state.revision = state.available ? (res.revision || null) : null;
    input.checked = state.available && _referenceMovePolicyEnabled(res.payload);
    input.disabled = !state.available;
    _setHelpText(help, state.available ? REFERENCE_MOVE_POLICY_HELP
      : (failed ? REFERENCE_MOVE_POLICY_LOAD_FAILED : REFERENCE_MOVE_POLICY_UNAVAILABLE));
    return state;
  }

  async function _saveReferenceMovePolicy(input, help, state) {
    const desired = input.checked === true;
    if (!state.available) {
      input.checked = !desired;
      return;
    }
    input.disabled = true;
    try {
      const result = await apiFetch(REFERENCE_MOVE_POLICY_PATH, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        silentError: true,
        body: JSON.stringify({ payload: { version: 1, keepByIdOnMove: desired }, expectedRevision: state.revision || null }),
      });
      if (result?.available === false) {
        state.available = false;
        _setHelpText(help, REFERENCE_MOVE_POLICY_UNAVAILABLE);
        throw new Error(REFERENCE_MOVE_POLICY_UNAVAILABLE);
      }
      if (!result || result.ok !== true) throw new Error('保存できませんでした');
      state.revision = result.revision || null;
      window.MeldexReferenceIdPolicy?.set?.(desired);
      if (typeof showStatus === 'function') {
        showStatus(desired ? '移動しても参照のパスを書き換えないようにしました' : '移動した時に参照のパスを書き換えるようにしました');
      }
    } catch (e) {
      if (Number(e?.status) === 409) {
        // 他の端末・画面が先に変えた。上書きせず、今の値を読み直して見せる
        await _loadReferenceMovePolicy(input, help, state);
        if (typeof showStatus === 'function') showStatus('他の環境の変更と競合しました。最新の設定を読み直しました', true);
        return;
      }
      input.checked = !desired;
      if (typeof showStatus === 'function') showStatus('設定を保存できませんでした: ' + _errorText(e), true);
    } finally {
      input.disabled = !state.available;
    }
  }

  /* ==============================
     M-026: 既存の参照の保守（デスクトップ版・番号の写しに接続済みの時だけ）
     「参照に番号を補う」は確認なしで実行して結果を出す。「参照のパスを整える」は件数を確かめてから書き直す。
     ============================== */

  const REFERENCE_BACKFILL_HELP = 'すでにある参照のうち番号の無いものへ、Dropboxのファイルの番号を書き足します。パスは変えません。ファイルを移動しても参照が切れにくくなります。';
  const REFERENCE_REPAIR_HELP = '番号つきの参照のパスを、ファイルの今の場所へ書き直します。古い版のMeldexへ戻す時や、古いパスを片付けたい時に使います。実行の前に件数を確認します。';
  let _referenceMaintenanceLastResult = '';

  function _appendReferenceMaintenanceRow(card) {
    const row = document.createElement('div');
    row.className = 'gb-field-row mscl-connection-actions';
    row.dataset.e2eId = 'settings-dropbox-id-maintenance';
    const line = document.createElement('div');
    line.className = 'gb-section-desc';
    line.dataset.e2eId = 'settings-dropbox-id-maintenance-result';
    line.setAttribute('role', 'status');
    line.textContent = _referenceMaintenanceLastResult;
    line.hidden = !_referenceMaintenanceLastResult;
    const buttons = [];
    const addButton = (labelText, identity, helpText, run) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'gb-btn gb-btn-sm';
      btn.textContent = labelText;
      btn.dataset.e2eId = identity;
      btn.addEventListener('click', () => run(buttons, line));
      buttons.push(btn);
      row.appendChild(btn);
      const help = _cloneCardHelp(card, helpText, identity + '-help');
      if (help) row.appendChild(help);
    };
    addButton('参照に番号を補う', 'settings-dropbox-id-backfill', REFERENCE_BACKFILL_HELP, _backfillReferenceIds);
    addButton('参照のパスを整える', 'settings-dropbox-id-repair', REFERENCE_REPAIR_HELP, _repairReferencePaths);
    card.append(row, line);
  }

  function _setReferenceMaintenanceLine(line, text) {
    _referenceMaintenanceLastResult = String(text || '');
    if (!line) return;
    line.textContent = _referenceMaintenanceLastResult;
    line.hidden = !_referenceMaintenanceLastResult;
  }

  async function _runReferenceMaintenance(mode, dryRun, label) {
    const runner = typeof runBackgroundJob === 'function' ? runBackgroundJob : window.runBackgroundJob;
    if (typeof runner !== 'function') throw new Error('この画面では裏の処理を使えません');
    const result = await runner('/reference-ids/maintenance', { mode, dry_run: dryRun }, {
      operationLabel: label,
      operationKind: 'reference-maintenance',
    });
    if (result?.ok === false) throw new Error(result.error || result.summary || '実行できませんでした');
    return result || {};
  }

  function _referenceMaintenanceText(result) {
    const skipped = Math.max(0, Math.floor(Number(result?.skipped_files) || 0));
    return String(result?.summary || '') + (skipped ? `。見送り${skipped}ファイル` : '');
  }

  function _referenceMaintenanceFailed(line, prefix, e) {
    const text = e?.name === 'AbortError' ? '途中で中止しました' : prefix + _errorText(e);
    _setReferenceMaintenanceLine(line, text);
    if (typeof showStatus === 'function') showStatus(text, e?.name !== 'AbortError');
  }

  /* ==============================
     新しい保存形式の文書の点検（本体・Cloud版・端末内保存で共通の行）
     一覧を出すだけで、何も書き換えない。本体は裏の処理、ブラウザは索引の実行部の点検を使う。
     ============================== */

  const DOCUMENT_INTEGRITY_HELP = '新しい保存形式のノート・ボードなどのうち、開けないものと、文書の識別番号が重複しているものを探して一覧にします。確認するだけで、ファイルは書き換えません。版・ごみ箱の中は見ません。Cloud版では対象のファイルを1件ずつ読むため、件数が多いと時間がかかります。';
  const DOCUMENT_INTEGRITY_SHOWN = 50;
  let _documentIntegrityLast = null;

  const DOCUMENT_REWRAP_HELP = '文字のまま保存された文書を、本文はそのままで、開ける形に直します。直す前に、元のファイルの写しを保存先の「_Meldex修復前の写し」フォルダへ残します。';
  const DOCUMENT_COPY_NOTE = '元のファイルの写しを残してから書き換えます。よろしいですか？';

  // 修復は本体だけ（ブラウザ側は点検だけ）。
  function _documentRewrapAvailable() {
    return !_isCloudMode() && !_isBrowserMode();
  }

  function _documentRewrapTargets(result) {
    return (result?.unreadable || []).filter((item) => item.cause === 'plain_text').map((item) => item.path);
  }

  function _rewrapAction(paths, label, identity) {
    return {
      label, identity, help: DOCUMENT_REWRAP_HELP, url: '/document-integrity/rewrap', body: { paths },
      running: '文書を開ける形に直しています',
      confirm: paths.length === 1
        ? `「${paths[0]}」を開ける形に直します。${DOCUMENT_COPY_NOTE}`
        : `文字のまま保存された文書${paths.length}件を開ける形に直します。${DOCUMENT_COPY_NOTE}`,
    };
  }

  // 複製・別名保存で壊れた写し: 元の文書があればその複製で置き換える。無ければ本文の文字だけで作り直す。
  // 添付が失われる操作と、写しの側の変更が失われる操作は、確認にそのことを出す。まとめての実行は用意しない。
  function _recoverActions(item) {
    const info = item.recover || {};
    if (!info.extractable) return [];
    const lost = Number(info.attachments) || 0;
    const lostNote = lost ? `添付${lost}件は取り戻せません。` : '';
    const textOnly = (label) => ({
      label, identity: 'settings-document-integrity-recover-text', url: '/document-integrity/recover',
      body: { path: item.path, mode: 'text', ...(info.original ? { original: info.original } : {}) },
      running: '壊れた写しを直しています',
      confirm: `「${item.path}」を、残っている本文の文字だけで作り直します。${lostNote}${DOCUMENT_COPY_NOTE}`,
    });
    if (!info.original) return [textOnly('本文だけ取り出す')];
    const replace = {
      label: '元の複製で置き換える', identity: 'settings-document-integrity-recover-original', url: '/document-integrity/recover',
      body: { path: item.path, mode: 'original', original: info.original, ...(info.same_body ? {} : { accept_difference: true }) },
      running: '壊れた写しを直しています',
      confirm: `「${item.path}」を、元の文書「${info.original}」の複製で置き換えます（新しい番号を付けます）。`
        + (info.same_body ? '' : '写しの側で変えた本文は、置き換えた文書には残りません。') + DOCUMENT_COPY_NOTE,
    };
    return info.same_body ? [replace] : [replace, textOnly('写しの本文を残す')];
  }

  // 番号の重複: 残す1件を利用者が選ぶ。作成の順を示す確かな記録が文書に無いので、既定は選ばない。
  function _renumberActions(group) {
    const paths = group.paths || [];
    return paths.map((keep) => {
      const others = paths.filter((path) => path !== keep);
      return {
        label: `「${keep}」の番号を残す`, identity: 'settings-document-integrity-renumber-keep', url: '/document-integrity/renumber',
        body: { keep, paths: others }, running: '文書に新しい番号を付けています', duplicateId: group.document_id,
        confirm: `「${keep}」の番号を残し、ほかの${others.length}件（${others.join('、')}）へ新しい番号を付けます。`
          + `番号で指している参照は「${keep}」を指し続けます。${DOCUMENT_COPY_NOTE}`,
      };
    });
  }

  function _documentIntegrityRows(result) {
    const rows = [];
    for (const item of result?.unreadable || []) {
      const info = item.recover || {};
      const changed = item.cause === 'text_roundtrip' && info.original && !info.same_body ? '（複製の後で本文が変わっています）' : '';
      rows.push({
        kind: 'unreadable', text: `${item.path} — ${item.cause_label || '読み取れません'}${changed}`,
        actions: item.cause === 'plain_text' ? [_rewrapAction([item.path], '開ける形に直す', 'settings-document-integrity-rewrap-one')]
          : (item.cause === 'text_roundtrip' ? _recoverActions(item) : []),
      });
    }
    for (const group of result?.duplicates || []) {
      rows.push({ kind: 'duplicate', text: `番号が同じ: ${(group.paths || []).join(' ／ ')}`, actions: _renumberActions(group) });
    }
    return rows;
  }

  function _afterDocumentRepair(last, action, result) {
    const done = new Set((result.repaired || []).map((item) => item.path));
    const failed = (result.skipped || []).map((item) => `${item.path}: ${item.message}`);
    const unreadable = (last.unreadable || []).filter((item) => !done.has(item.path));
    // 番号の付け替え: 選んだ組の、付け替えられなかった文書だけを残す（1件になれば重複ではない）
    const duplicates = (last.duplicates || []).map((group) => (group.document_id === action.duplicateId
      ? { ...group, paths: (group.paths || []).filter((path) => !done.has(path)) } : group)).filter((group) => (group.paths || []).length > 1);
    return {
      ...last, unreadable, duplicates,
      counts: { ...(last.counts || {}), unreadable: unreadable.length + Math.max(0, (Number(last.counts?.unreadable) || 0) - (last.unreadable || []).length),
        duplicate_groups: duplicates.length + Math.max(0, (Number(last.counts?.duplicate_groups) || 0) - (last.duplicates || []).length) },
      summary: String(result.summary || '') + (failed.length ? `。${failed.slice(0, 3).join('／')}` : ''),
    };
  }

  async function _runDocumentRepair(action, line, list, buttons) {
    const proceed = typeof cfConfirm === 'function' ? await cfConfirm(action.confirm, { okLabel: '直す' }) : await _confirmYesNo(action.confirm);
    if (!proceed) return;
    _setButtonsDisabled(buttons, true);
    try {
      const runner = typeof runBackgroundJob === 'function' ? runBackgroundJob : window.runBackgroundJob;
      if (typeof runner !== 'function') throw new Error('この画面では裏の処理を使えません');
      const result = await runner(action.url, action.body, { operationLabel: action.running, operationKind: 'document-integrity' }) || {};
      if (result.ok === false) throw new Error(result.error || result.summary || '実行できませんでした');
      _documentIntegrityLast = _afterDocumentRepair(_documentIntegrityLast || {}, action, result);
      _renderDocumentIntegrityResult(line, list, _documentIntegrityLast);
      if (typeof showStatus === 'function') showStatus(String(result.summary || ''), !(result.repaired || []).length);
    } catch (e) {
      const text = e?.name === 'AbortError' ? '途中で中止しました' : '文書を直せませんでした: ' + _errorText(e);
      line.textContent = text;
      if (typeof showStatus === 'function') showStatus(text, e?.name !== 'AbortError');
      _setButtonsDisabled(buttons, false);
    }
  }

  function _renderDocumentIntegrityResult(line, list, result) {
    const text = String(result?.summary || '');
    line.textContent = text;
    line.hidden = !text;
    const rows = _documentIntegrityRows(result);
    const total = (Number(result?.counts?.unreadable) || 0) + (Number(result?.counts?.duplicate_groups) || 0);
    const canRepair = _documentRewrapAvailable();
    const repairButtons = [];
    const repairButton = (action) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'gb-btn gb-btn-sm';
      btn.textContent = action.label;
      if (action.help) btn.title = action.help;
      btn.dataset.e2eId = action.identity;
      btn.addEventListener('click', () => _runDocumentRepair(action, line, list, repairButtons));
      repairButtons.push(btn);
      return btn;
    };
    const items = rows.slice(0, DOCUMENT_INTEGRITY_SHOWN).map((row) => {
      const item = document.createElement('li');
      item.dataset.kind = row.kind;
      if (canRepair && row.actions.length) {
        const label = document.createElement('span');
        label.textContent = row.text + ' ';
        item.append(label, ...row.actions.map(repairButton));
      } else {
        item.textContent = row.text;
      }
      return item;
    });
    const targets = canRepair ? _documentRewrapTargets(result) : [];
    if (targets.length > 1) {
      const all = document.createElement('li');
      all.dataset.kind = 'rewrap-all';
      all.appendChild(repairButton(_rewrapAction(targets, `文字のまま保存された${targets.length}件をまとめて直す`, 'settings-document-integrity-rewrap-all')));
      items.unshift(all);
    }
    if (total > items.length - (targets.length > 1 ? 1 : 0)) {
      const more = document.createElement('li');
      more.dataset.kind = 'more';
      more.textContent = `ほか${total - items.length + (targets.length > 1 ? 1 : 0)}件`;
      items.push(more);
    }
    list.textContent = '';
    items.forEach((item) => list.appendChild(item));
    list.hidden = !items.length;
  }

  function _appendDocumentIntegrityRow(card, ownHelp = null) {
    const row = document.createElement('div');
    row.className = 'gb-field-row mscl-connection-actions';
    row.dataset.e2eId = 'settings-document-integrity';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn gb-btn-sm';
    btn.textContent = '文書を点検';
    btn.dataset.e2eId = 'settings-document-integrity-check';
    row.appendChild(btn);
    const help = ownHelp || _cloneCardHelp(card, DOCUMENT_INTEGRITY_HELP, 'settings-document-integrity-help');
    if (help) {
      help.dataset.e2eId = 'settings-document-integrity-help';
      row.appendChild(help);
    }
    const line = document.createElement('div');
    line.className = 'gb-section-desc';
    line.dataset.e2eId = 'settings-document-integrity-result';
    line.setAttribute('role', 'status');
    const list = document.createElement('ul');
    list.className = 'gb-section-desc mscl-integrity-list';
    list.dataset.e2eId = 'settings-document-integrity-list';
    _renderDocumentIntegrityResult(line, list, _documentIntegrityLast);
    btn.addEventListener('click', () => {
      // ブラウザの点検の実行中は、同じボタンが「中止」になる（本体は処理パネルから中止する）。
      if (btn.__msclAbort) return btn.__msclAbort.abort();
      return _checkDocumentIntegrity(btn, line, list);
    });
    card.append(row, line, list);
  }

  async function _runDocumentIntegrityCheck(btn, line) {
    if (_isCloudMode() || _isBrowserMode()) {
      const check = window.MeldexPortableKnowledge?.checkDocumentIntegrity;
      if (typeof check !== 'function') throw new Error('この画面では文書の点検を使えません');
      const abort = new AbortController();
      btn.__msclAbort = abort;
      btn.disabled = false;
      btn.textContent = '中止';
      try {
        return await check({
          signal: abort.signal,
          onProgress: ({ processed, total }) => { line.hidden = false; line.textContent = `確認中… ${processed} / ${total}`; },
        });
      } finally {
        btn.__msclAbort = null;
        btn.textContent = '文書を点検';
      }
    }
    const runner = typeof runBackgroundJob === 'function' ? runBackgroundJob : window.runBackgroundJob;
    if (typeof runner !== 'function') throw new Error('この画面では裏の処理を使えません');
    return runner('/document-integrity/check', {}, { operationLabel: '文書を点検しています', operationKind: 'document-integrity' });
  }

  async function _checkDocumentIntegrity(btn, line, list) {
    btn.disabled = true;
    line.hidden = false;
    line.textContent = '確認中…';
    try {
      const result = await _runDocumentIntegrityCheck(btn, line) || {};
      if (result.ok === false) throw new Error(result.error || result.summary || '実行できませんでした');
      _documentIntegrityLast = result;
      _renderDocumentIntegrityResult(line, list, result);
      if (typeof showStatus === 'function') showStatus(String(result.summary || ''));
    } catch (e) {
      const text = e?.name === 'AbortError' ? '途中で中止しました' : '文書を点検できませんでした: ' + _errorText(e);
      line.textContent = text;
      if (typeof showStatus === 'function') showStatus(text, e?.name !== 'AbortError');
    } finally {
      btn.disabled = false;
    }
  }

  function _setButtonsDisabled(buttons, disabled) {
    (buttons || []).forEach((btn) => { btn.disabled = !!disabled; });
  }

  async function _backfillReferenceIds(buttons, line) {
    _setButtonsDisabled(buttons, true);
    try {
      const result = await _runReferenceMaintenance('backfill', false, '参照に番号を補っています');
      const text = _referenceMaintenanceText(result);
      _setReferenceMaintenanceLine(line, text);
      if (typeof showStatus === 'function') showStatus(text);
    } catch (e) {
      _referenceMaintenanceFailed(line, '参照に番号を補えませんでした: ', e);
    } finally {
      _setButtonsDisabled(buttons, false);
    }
  }

  async function _repairReferencePaths(buttons, line) {
    _setButtonsDisabled(buttons, true);
    try {
      const preview = await _runReferenceMaintenance('repair', true, '整える参照を確かめています');
      const count = Math.max(0, Math.floor(Number(preview?.counts?.would_change) || 0));
      if (!count) {
        _setReferenceMaintenanceLine(line, '整えるパスはありません');
        if (typeof showStatus === 'function') showStatus('整えるパスはありません');
        return;
      }
      const files = Math.max(0, Math.floor(Number(preview?.files?.would_change) || 0));
      const message = `参照のパスを今の場所へ書き直します（${count}件・${files}ファイル）。よろしいですか？`;
      const proceed = typeof cfConfirm === 'function'
        ? await cfConfirm(message, { okLabel: '整える' })
        : await _confirmYesNo(message);
      if (!proceed) return;
      const result = await _runReferenceMaintenance('repair', false, '参照のパスを整えています');
      const text = _referenceMaintenanceText(result);
      _setReferenceMaintenanceLine(line, text);
      if (typeof showStatus === 'function') showStatus(text);
    } catch (e) {
      _referenceMaintenanceFailed(line, '参照のパスを整えられませんでした: ', e);
    } finally {
      _setButtonsDisabled(buttons, false);
    }
  }

  function _candidateLabel(candidate) {
    const kind = candidate?.account_kind === 'business' ? 'Business' : '個人';
    const team = candidate?.is_team ? '（チーム）' : '';
    return `${kind}${team}: ${candidate?.local_root || ''}`;
  }

  function _buildCandidateSwitchRow(container, status, candidates) {
    const row = document.createElement('div');
    row.className = 'gb-field-row mscl-candidate-row';
    const label = document.createElement('span');
    label.className = 'gb-label';
    label.textContent = '同期フォルダ:';
    const select = document.createElement('select');
    select.className = 'gb-select';
    candidates.forEach((candidate) => {
      const opt = document.createElement('option');
      opt.value = candidate.local_root;
      opt.textContent = _candidateLabel(candidate);
      if (candidate.local_root === status.activeSyncRoot) opt.selected = true;
      select.appendChild(opt);
    });
    select.addEventListener('change', async () => {
      const value = select.value;
      select.disabled = true;
      try {
        await apiPut('/dropbox-link/sync-root', { localRoot: value });
        if (typeof showStatus === 'function') showStatus('同期フォルダを切り替えました');
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('切り替えできませんでした: ' + _errorText(e), true);
      }
      await renderStatusCard(container);
    });
    row.append(label, select);
    return row;
  }

  async function _specifyDropboxSyncRoot(container, btn) {
    if (btn) btn.disabled = true;
    if (typeof showStatus === 'function') showStatus('フォルダ選択ダイアログを開いています...');
    let path = null;
    try {
      const res = await apiFetch('/add-outliner-root', { method: 'POST' });
      if (res.ok && res.path) path = res.path;
      else if (res.needManualInput && typeof _promptFolderPath === 'function') path = await _promptFolderPath();
      else if (typeof showStatus === 'function') showStatus('キャンセルされました');
    } catch (e) {
      if (typeof _promptFolderPath === 'function') path = await _promptFolderPath();
    }
    if (path) {
      try {
        await apiPut('/dropbox-link/sync-root', { localRoot: path });
        if (typeof showStatus === 'function') showStatus('Dropbox同期フォルダを設定しました');
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('Dropbox同期フォルダを設定できませんでした: ' + _errorText(e), true);
      }
    }
    if (btn) btn.disabled = false;
    await renderStatusCard(container);
  }

  function _sameLocalPath(root, targetPath) {
    if (!root) return false;
    const target = _normPath(targetPath);
    const candidatePaths = [];
    if (root.localPath) candidatePaths.push(root.localPath);
    if (!(root.provider === 'dropbox' || root.dropboxPath) && root.path) candidatePaths.push(root.path);
    return candidatePaths.some((p) => _normPath(p) === target);
  }

  async function _maybeAppendVaultOptIn(card, container, status) {
    if (!status?.activeSyncRoot) return;
    let vault = null;
    try {
      vault = await apiFetch('/vault', { silentError: true });
    } catch {
      return;
    }
    const vaultPath = String(vault?.path || '').trim();
    if (!vaultPath) return;
    const syncNorm = _normPath(status.activeSyncRoot);
    const vaultNorm = _normPath(vaultPath);
    const underSyncRoot = vaultNorm === syncNorm || vaultNorm.startsWith(syncNorm + '/');
    if (!underSyncRoot) return;
    const alreadyShared = (Array.isArray(status.roots) ? status.roots : [])
      .some((r) => r?.localPath && _normPath(r.localPath) === vaultNorm);
    if (alreadyShared) return;
    if (card.isConnected === false) return; // 再描画中に古いカードへ追加しない

    const wrap = document.createElement('div');
    wrap.className = 'gb-field-row mscl-vault-optin';
    const label = document.createElement('span');
    label.className = 'gb-section-desc';
    label.textContent = `メインの保存先「${vault?.name || _pathBasename(vaultPath)}」もDropboxの中にあります`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn gb-btn-sm';
    btn.textContent = '他の端末とも共有する';
    btn.addEventListener('click', () => _optInVaultSharing(container, vaultPath, vault, btn));
    wrap.append(label, btn);
    card.appendChild(wrap);
  }

  async function _optInVaultSharing(container, vaultPath, vault, btn) {
    if (btn) btn.disabled = true;
    try {
      const roots = await apiFetch('/outliner-roots');
      const already = (Array.isArray(roots) ? roots : []).some((r) => _sameLocalPath(r, vaultPath));
      const nextRoots = Array.isArray(roots) ? roots.slice() : [];
      if (!already) nextRoots.push({ path: vaultPath, name: vault?.name || _pathBasename(vaultPath), visible: true });
      await apiPut('/outliner-roots', { roots: nextRoots });
      if (typeof showStatus === 'function') showStatus('保存先をDropboxで共有しました');
      // サーバーから丸ごと読み直す（loadOutlinerRootsForSettings）と、設定ダイアログ内の
      // 未保存の編集（削除・改名・表示切替）が黙って捨てられ、未保存フラグまで戻って
      // しまう。サーバー由来のフィールドだけをメモリ上の一覧へマージする。
      if (typeof mergeServerOutlinerRootsIntoSettings === 'function') {
        try { await mergeServerOutlinerRootsIntoSettings(); } catch {}
      }
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('共有を開始できませんでした: ' + _errorText(e), true);
    }
    if (btn) btn.disabled = false;
    await renderStatusCard(container);
  }

  /* ==============================
     共有ワークスペースへの参加／ワークスペース化（デスクトップ版の状態カード専用）

     クラウド版の _joinSharedWorkspace 等（ブラウザから直接Dropbox APIを叩く
     クライアント側モジュール経由）とは別経路。デスクトップ版はネイティブの
     フォルダ選択ダイアログ + サーバー側の
     /api/dropbox-link/pick-workspace-folder・/join-workspace・
     /joined-workspaces・/leave-workspace を使う。
     ============================== */

  // フォルダ選択→（ネイティブダイアログ失敗時は）手入力フォールバックの一連の
  // 流れをボタン1・ボタン2で共通化する。戻り値は成功時 { ok:true, path, name }、
  // 選択できなかった場合は null。
  async function _desktopPickWorkspaceFolder() {
    let res = null;
    try {
      res = await apiFetch('/dropbox-link/pick-workspace-folder', { method: 'POST' });
    } catch (e) {
      res = null;
    }
    if (res?.ok && res.path) return res;
    if (res?.needManualInput && typeof _promptFolderPath === 'function') {
      const manualPath = await _promptFolderPath();
      if (!manualPath) return null;
      try {
        // apiFetch は Content-Type ヘッダを自動付与しない。文字列bodyのみだと
        // ブラウザのfetchはデフォルトで text/plain を付けるため、FastAPI側の
        // dict Body解析が失敗し422になるため、明示的にJSONヘッダを付ける。
        const validated = await apiFetch('/dropbox-link/pick-workspace-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: manualPath }),
        });
        if (validated?.ok && validated.path) return validated;
        if (typeof showStatus === 'function') showStatus(validated?.error || 'フォルダが見つかりません', true);
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('フォルダを確認できませんでした: ' + _errorText(e), true);
      }
      return null;
    }
    if (typeof showStatus === 'function') showStatus('キャンセルされました');
    return null;
  }

  async function _desktopCallJoinWorkspace(localPath, createIfEmpty) {
    return apiFetch('/dropbox-link/join-workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localPath, createIfEmpty: !!createIfEmpty }),
    });
  }

  async function _afterDesktopWorkspaceChange(container) {
    if (typeof loadOutliner === 'function') {
      try { await loadOutliner(); } catch { /* フォルダツリーの再読込に失敗しても参加/離脱自体は完了しているため処理を止めない */ }
    }
    await renderStatusCard(container);
  }

  async function _desktopJoinWorkspace(container, btn) {
    if (btn) btn.disabled = true;
    try {
      if (typeof showStatus === 'function') showStatus('フォルダ選択ダイアログを開いています...');
      const picked = await _desktopPickWorkspaceFolder();
      if (!picked) return;
      try {
        const res = await _desktopCallJoinWorkspace(picked.path, false);
        if (typeof showStatus === 'function') showStatus(`「${res?.workspace?.name || picked.name || ''}」に参加しました`);
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('参加できませんでした: ' + _errorText(e), true);
        return;
      }
      await _afterDesktopWorkspaceChange(container);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function _desktopMakeWorkspace(container, btn) {
    if (btn) btn.disabled = true;
    try {
      if (typeof showStatus === 'function') showStatus('フォルダ選択ダイアログを開いています...');
      const picked = await _desktopPickWorkspaceFolder();
      if (!picked) return;

      const label = picked.name || _pathBasename(picked.path) || 'このフォルダ';
      const proceed = await _confirmYesNo(
        `「${label}」を共有ワークスペースにします。このフォルダ全体が1つの共有ソースフォルダとして、参加した他のメンバーと共有されます。よろしいですか？`
      );
      if (!proceed) return;

      try {
        const res = await _desktopCallJoinWorkspace(picked.path, true);
        if (typeof showStatus === 'function') showStatus(`「${res?.workspace?.name || label}」を共有ワークスペースにしました`);
      } catch (e) {
        if (typeof showStatus === 'function') showStatus('共有ワークスペースにできませんでした: ' + _errorText(e), true);
        return;
      }
      await _afterDesktopWorkspaceChange(container);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function _desktopLeaveWorkspace(container, ws, btn) {
    const label = ws?.name || ws?.dropboxPath || 'このワークスペース';
    const proceed = await _confirmYesNo(
      `「${label}」から離脱しますか？このワークスペースのフォルダがフォルダツリーから消えます（Dropbox上のフォルダ自体は消えません）`
    );
    if (!proceed) return;
    if (btn) btn.disabled = true;
    try {
      await apiFetch('/dropbox-link/leave-workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: ws?.id }),
      });
      if (typeof showStatus === 'function') showStatus(`「${label}」から離脱しました`);
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('離脱できませんでした: ' + _errorText(e), true);
      if (btn) btn.disabled = false;
      return;
    }
    await _afterDesktopWorkspaceChange(container);
  }

  async function _buildDesktopJoinedWorkspaceList(container) {
    const wrap = document.createElement('div');
    wrap.className = 'mscl-joined-workspace-list';
    wrap.style.cssText = 'margin-top:10px;';

    const heading = document.createElement('div');
    heading.className = 'gb-section-desc';
    heading.style.cssText = 'font-weight:600;';
    heading.textContent = '参加中の共有ワークスペース';
    wrap.appendChild(heading);

    let list = [];
    try {
      const res = await apiFetch('/dropbox-link/joined-workspaces', { silentError: true });
      list = Array.isArray(res?.workspaces) ? res.workspaces : [];
    } catch (e) {
      list = [];
    }

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'gb-section-desc';
      empty.textContent = '参加中の共有ワークスペースはありません';
      wrap.appendChild(empty);
      return wrap;
    }

    list.forEach((ws) => {
      const row = document.createElement('div');
      row.className = 'gb-field-row mscl-joined-workspace-row';
      row.style.cssText = 'justify-content:space-between;align-items:center;margin-top:4px;gap:8px;';

      const label = document.createElement('span');
      label.className = 'gb-section-desc';
      label.textContent = ws?.name || ws?.dropboxPath || '';

      const leaveBtn = document.createElement('button');
      leaveBtn.type = 'button';
      leaveBtn.className = 'gb-btn gb-btn-sm gb-btn-quiet';
      leaveBtn.textContent = '離脱';
      leaveBtn.addEventListener('click', () => _desktopLeaveWorkspace(container, ws, leaveBtn));

      row.append(label, leaveBtn);
      wrap.appendChild(row);
    });
    return wrap;
  }

  // 「共有ワークスペースに参加」「このフォルダを共有ワークスペースにする」の
  // 2ボタンと、参加中の共有ワークスペース一覧をデスクトップ版の状態カード末尾へ追加する。
  async function _appendDesktopWorkspaceJoinSection(card, container) {
    const btnRow = document.createElement('div');
    btnRow.className = 'gb-field-row mscl-workspace-join-row';
    btnRow.style.cssText = 'justify-content:flex-start;flex-wrap:wrap;gap:8px;margin-top:8px;';

    const joinBtn = document.createElement('button');
    joinBtn.type = 'button';
    joinBtn.className = 'gb-btn gb-btn-sm';
    joinBtn.textContent = '共有ワークスペースに参加';
    joinBtn.addEventListener('click', () => _desktopJoinWorkspace(container, joinBtn));
    joinBtn.dataset.e2eId = 'settings-desktop-workspace-join';

    const makeBtn = document.createElement('button');
    makeBtn.type = 'button';
    makeBtn.className = 'gb-btn gb-btn-sm';
    makeBtn.textContent = 'このフォルダを共有ワークスペースにする';
    makeBtn.addEventListener('click', () => _desktopMakeWorkspace(container, makeBtn));
    makeBtn.dataset.e2eId = 'settings-desktop-workspace-create';

    btnRow.append(joinBtn, makeBtn);
    card.appendChild(btnRow);
    card.appendChild(await _buildDesktopJoinedWorkspaceList(container));
  }

  /* ==============================
     ソースフォルダ一覧の行バッジ
     ============================== */

  // 状態カードのAPI応答（/dropbox-link/status の unsharedLocalFolders）から、
  // このrootが「同期フォルダ配下だが未共有」の一覧に載っているかを調べる。
  // sourceId優先、無ければ実パス(localPath/path)の正規化一致で照合する。
  function _pendingShareEntryFor(root) {
    const list = Array.isArray(_statusCache?.unsharedLocalFolders) ? _statusCache.unsharedLocalFolders : [];
    if (!list.length) return null;
    const sourceId = root?.sourceId || root?.id;
    const targetPath = root?.localPath || root?.path || '';
    const targetNorm = targetPath ? _normPath(targetPath) : '';
    return list.find((entry) => {
      if (sourceId && entry?.sourceId && entry.sourceId === sourceId) return true;
      if (targetNorm && entry?.localPath && _normPath(entry.localPath) === targetNorm) return true;
      return false;
    }) || null;
  }

  // 共有設定を実際に読めている場合だけ、dropbox provider root の実際の共有状態
  // （/dropbox-link/status の roots[].state）を返す。共有設定が未ダウンロード
  // （オンラインのみ・初回同期前）の間は null を返し、呼び出し側を
  // 「常にshared扱い」の従来判定へフォールバックさせる（全件が誤ってlocal-only
  // 表示になることを防ぐ）。一覧に該当フォルダが無い場合も同様にnullを返す。
  function _rootSyncStateFor(root) {
    if (!_statusCache?.ledger?.found) return null;
    const list = Array.isArray(_statusCache.roots) ? _statusCache.roots : [];
    const sourceId = root?.sourceId || root?.id;
    const dropboxKey = root?.dropboxPath ? _normPath(root.dropboxPath) : '';
    const match = list.find((r) => {
      if (sourceId && r?.sourceId && r.sourceId === sourceId) return true;
      if (dropboxKey && r?.dropboxPath && _normPath(r.dropboxPath) === dropboxKey) return true;
      return false;
    });
    return match ? match.state : null;
  }

  // 非dropbox-provider（プレーンなローカルパス）rootのバッジを判定する。
  // 同期フォルダ配下にあり、まだ共有設定へ登録されていないフォルダはクリックで
  // 共有を提案できる。配下でない場合は移動手順を案内する（検出済みの同期フォルダ
  // が無ければ案内のしようがないため非クリックのまま）。
  function _localOnlyBadgeSpec(root) {
    if (_pendingShareEntryFor(root)) {
      return {
        kind: 'local-only',
        label: 'この端末のみ',
        title: 'このPCだけで使うフォルダです。クリックすると他の端末とも共有できます',
        clickable: true,
        action: 'share',
      };
    }
    const syncRoot = _statusCache?.activeSyncRoot || '';
    return {
      kind: 'local-only',
      label: 'この端末のみ',
      title: syncRoot
        ? `このPCだけで使うフォルダです。Dropboxの同期フォルダ（${syncRoot}）の中にフォルダを移動すると、他の端末とも共有できます`
        : 'このPCだけで使うフォルダです。Dropboxの中に置くと他の端末とも共有できます',
      clickable: !!syncRoot,
      action: 'move-instructions',
    };
  }

  function _rootBadgeSpec(root) {
    if (_isCloudMode()) {
      return {
        kind: 'shared',
        label: '共有中',
        title: 'このフォルダはDropboxを通じて他の端末・ブラウザ版Meldexと共有されています',
        clickable: false,
      };
    }
    if (!_statusCacheOk) return null; // 状態未取得の間はバッジを出さない
    const isDropboxBacked = !!(root && (root.provider === 'dropbox' || root.dropboxPath));
    if (!isDropboxBacked) return _localOnlyBadgeSpec(root);
    if (root.needsMapping) {
      return {
        kind: 'needs-mapping',
        label: '場所を確認',
        title: '他の端末で追加されたフォルダです。このPCでの場所を確認すると開けるようになります。'
          + 'このPCにフォルダがまだ同期されていない場合は、Dropboxアプリで「オフラインで使用」を有効にすると開けるようになります',
        clickable: true,
      };
    }
    // サーバー算出の共有状態を反映する。共有設定を実際に読めていて、かつ一覧上に
    // このフォルダが見つかり、まだ共有(shared)に達していない場合だけ降格する
    // （未共有のフォルダに「共有中」を出さない）。
    const syncState = _rootSyncStateFor(root);
    if (syncState && syncState !== 'shared') {
      return {
        kind: 'local-only',
        label: 'この端末のみ',
        title: 'このフォルダはまだ他の端末に反映されていません。もう一度保存すると共有されます',
        clickable: false,
      };
    }
    return {
      kind: 'shared',
      label: '共有中',
      title: 'このフォルダはDropboxを通じて他の端末・ブラウザ版Meldexと共有されています',
      clickable: false,
    };
  }

  function decorateRootRow(rowEl, root) {
    if (!rowEl) return;
    _injectStyles();
    const existing = rowEl.querySelector('.mscl-root-badge');
    if (existing) existing.remove();
    const spec = _rootBadgeSpec(root);
    if (!spec) return;

    const badge = document.createElement('span');
    badge.className = 'mscl-root-badge mscl-root-badge--' + spec.kind;
    badge.textContent = spec.label;
    badge.title = spec.title;
    badge.dataset.gbTooltip = spec.title;

    if (spec.clickable) {
      badge.tabIndex = 0;
      badge.setAttribute('role', 'button');
      const activate = (e) => {
        e.preventDefault?.();
        e.stopPropagation?.();
        if (spec.kind === 'needs-mapping') return confirmSourceFolderLocation(root);
        if (spec.action === 'share') return confirmShareSourceFolder(root);
        if (spec.action === 'move-instructions') return showMoveFolderIntoSyncRootInstructions(root);
        return undefined;
      };
      badge.addEventListener('click', activate);
      badge.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') activate(e);
      });
    }

    const deleteBtn = rowEl.querySelector('.or-delete');
    if (deleteBtn) rowEl.insertBefore(badge, deleteBtn);
    else rowEl.appendChild(badge);
  }

  /* ==============================
     「場所を確認」導線
     ============================== */

  async function confirmSourceFolderLocation(root) {
    const sourceId = root?.sourceId || root?.id;
    if (!sourceId) {
      if (typeof showStatus === 'function') showStatus('ソースフォルダの情報が見つかりません', true);
      return;
    }
    if (typeof showStatus === 'function') showStatus('フォルダ選択ダイアログを開いています...');
    let path = null;
    try {
      const res = await apiFetch('/add-outliner-root', { method: 'POST' });
      if (res.ok && res.path) {
        path = res.path;
      } else if (res.needManualInput && typeof _promptFolderPath === 'function') {
        path = await _promptFolderPath();
      } else {
        if (typeof showStatus === 'function') showStatus('キャンセルされました');
        return;
      }
    } catch (e) {
      if (typeof _promptFolderPath === 'function') path = await _promptFolderPath();
    }
    if (!path) return;
    try {
      const saved = await apiPut('/source-folder-local-mappings', { sourceId, localPath: path });
      if (saved?.mapping && Object.hasOwn(saved, 'previousMapping') && typeof historyPush === 'function') {
        const before = saved.previousMapping?.localPath ?? null;
        const after = saved.mapping.localPath;
        let expectedMapping = saved.mapping;
        const restore = async localPath => {
          const result = await apiPut('/source-folder-local-mappings', {sourceId, localPath, expectedMapping});
          expectedMapping = result.mapping;
          await refreshSourceFolderLocation();
        };
        if (before !== after) historyPush('ソースフォルダの場所を確認', () => restore(before), () => restore(after), '');
      }
      if (typeof showStatus === 'function') showStatus('このPCでの場所を確認しました');
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('場所を確認できませんでした: ' + _errorText(e), true);
      return;
    }
    await refreshSourceFolderLocation();
  }

  async function refreshSourceFolderLocation() {
    if (typeof loadOutliner === 'function') {
      try { await loadOutliner(); } catch {}
    }
    // サーバーから丸ごと読み直す（loadOutlinerRootsForSettings）と、設定ダイアログ内の
    // 未保存の編集（削除・改名・表示切替）が黙って捨てられ、未保存フラグまで戻って
    // しまう。サーバー由来のフィールドだけをメモリ上の一覧へマージする。
    if (typeof mergeServerOutlinerRootsIntoSettings === 'function' && document.getElementById('modal-outliner-roots')) {
      try { await mergeServerOutlinerRootsIntoSettings(); } catch {}
    }
    // 状態カードが開いていればバッジ判定も更新する
    const card = document.getElementById('settings-cloud-link-card');
    if (card) {
      try { await renderStatusCard(card); } catch {}
    }
  }

  /* ==============================
     「この端末のみ」バッジからの共有導線
     ============================== */

  // 同期フォルダ配下にあるが未共有のフォルダを、既存の保存経路
  // （GET /outliner-roots → PUT /outliner-roots）で共有する。共有設定への
  // 書き込みを直接呼ばない — サーバー側の保存処理が、同期フォルダ配下の
  // ローカルrootを自動的にdropbox providerへ昇格させ共有設定へ登録するため、
  // 内容を変更せずに保存し直すだけで共有が始まる。
  async function _shareLocalOnlyRoot(root) {
    const targetPath = root?.path || root?.localPath || '';
    // 設定ダイアログに未保存の編集がある状態でここへ進むと、下のGET結果は
    // その編集を反映していないまま保存し直されてしまい、末尾の一覧再読み込みが
    // 未保存の削除・改名・表示切替を黙って捨ててしまう。先に保存させる。
    if (window._settingsOutlinerRootsDirty) {
      if (typeof showStatus === 'function') showStatus('先に設定を保存してから、もう一度お試しください', true);
      return;
    }
    if (typeof showStatus === 'function') showStatus('共有を開始しています...');
    try {
      const roots = await apiFetch('/outliner-roots');
      const list = Array.isArray(roots) ? roots : [];
      if (!list.some((r) => _sameLocalPath(r, targetPath))) {
        // 設定ダイアログ内で追加してまだ保存していない場合はここに来る。
        // 他端末分の共有設定を巻き込んで消さないよう、ここでは保存を試みない。
        if (typeof showStatus === 'function') showStatus('先に設定を保存してから、もう一度お試しください', true);
        return;
      }
      await apiPut('/outliner-roots', { roots: list });
      if (typeof showStatus === 'function') showStatus('このフォルダを他の端末とも共有します');
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('共有を開始できませんでした: ' + _errorText(e), true);
      return;
    }
    if (typeof loadOutlinerRootsForSettings === 'function' && document.getElementById('modal-outliner-roots')) {
      try { await loadOutlinerRootsForSettings(); } catch {}
    }
    if (typeof loadOutliner === 'function') {
      try { await loadOutliner(); } catch {}
    }
    const card = document.getElementById('settings-cloud-link-card');
    if (card) {
      try { await renderStatusCard(card); } catch {}
    }
  }

  async function confirmShareSourceFolder(root) {
    const label = root?.name || _pathBasename(root?.path || root?.localPath || '') || 'このフォルダ';
    if (typeof cfConfirm === 'function') {
      const proceed = await cfConfirm(
        `「${label}」を他の端末とも共有しますか？ Dropboxを通じて、ブラウザ版Meldexや他のPCにも表示されるようになります。`
      );
      if (!proceed) return;
    }
    await _shareLocalOnlyRoot(root);
  }

  async function showMoveFolderIntoSyncRootInstructions(root) {
    const syncRoot = _statusCache?.activeSyncRoot || '';
    const label = root?.name || _pathBasename(root?.path || root?.localPath || '') || 'このフォルダ';
    const message = syncRoot
      ? `「${label}」を他の端末とも共有するには、フォルダをDropboxの同期フォルダ（${syncRoot}）の中に移動し、Meldexでソースフォルダのパスを変更してください。`
      : `「${label}」を他の端末とも共有するには、Dropboxの同期フォルダの中にフォルダを移動してください。`;
    if (typeof cfAlert === 'function') await cfAlert(message);
  }

  /* ==============================
     ソースフォルダ削除時の確認
     ============================== */

  // 削除確認の要否を「共有中バッジか」から切り離して判定する。バッジ表示（
  // _rootBadgeSpec）は「見た目としてどう見せるか」のためのもので、「場所を確認」
  // 待ちの行（needsMapping）や、共有設定がまだ読めていない行（unknown）はバッジ上は
  // shared と表示されないが、削除すれば他端末・クラウド版の一覧からも消える点は
  // 共有中の行と同じ。確認要否はこの3区分＋純ローカルで別に持つ。
  //
  // 注意: needsMapping の判定順序は _rootBadgeSpec 側（内部で絶対に動かさないこと。
  // 動かすと「場所を確認」導線が壊れる）と同じ意味で使うが、本関数はバッジ表示とは
  // 独立した専用の述語として持つ。
  function _rootDeletionScope(root) {
    if (_isCloudMode()) return 'shared';
    if (root?.needsMapping) return 'remote'; // 他端末が登録し、このPCで未確認
    const isDropboxBacked = !!(root && (root.provider === 'dropbox' || root.dropboxPath));
    if (!isDropboxBacked) return 'local';
    if (!_statusCacheOk) return 'unknown'; // 状態が取れていない＝安全側で確認
    return _rootSyncStateFor(root) === 'shared' ? 'shared' : 'local';
  }

  const _ROOT_DELETION_CONFIRM_MESSAGES = {
    shared: (label) => `「${label}」を一覧から外しますか？ 他の端末やクラウド版の一覧からも表示されなくなります（フォルダの中身は削除されません）。`,
    remote: (label) => `「${label}」は他の端末で追加されたフォルダです。一覧から外すと、他の端末やクラウド版の一覧からも表示されなくなります（フォルダの中身は削除されません）。`,
    unknown: (label) => `「${label}」は他の端末と共有されている可能性があります。一覧から外しますか？（フォルダの中身は削除されません）`,
  };

  async function confirmDeleteSourceFolder(root) {
    const scope = _rootDeletionScope(root);
    if (scope === 'local') return true;
    if (typeof cfConfirm !== 'function') return true;
    const label = root?.name || _pathBasename(root?.path || root?.localPath || root?.dropboxPath || '') || 'このフォルダ';
    const buildMessage = _ROOT_DELETION_CONFIRM_MESSAGES[scope] || _ROOT_DELETION_CONFIRM_MESSAGES.shared;
    // 確定ボタンは「登録解除」を明示指定する（cfConfirmは既定でメッセージ文中の「削除」を
    // 検出してボタンラベルを自動決定するため、指定しないとメッセージ中の「削除されません」に
    // 反応して「削除」ボタンになってしまう）。
    return await cfConfirm(buildMessage(label), { okLabel: '登録解除' });
  }

  window.MeldexSettingsCloudLink = {
    renderStatusCard,
    decorateRootRow,
    confirmSourceFolderLocation,
    confirmShareSourceFolder,
    showMoveFolderIntoSyncRootInstructions,
    confirmDeleteSourceFolder,
  };
})();
