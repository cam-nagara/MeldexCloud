/* gb-settings-cli-chat.js: CLI chat settings UI */
function _settingsCliEsc(value) {
  return MeldexEscape.html(value);
}

function _settingsCliIcon(name, size) {
  return typeof lucide === 'function' ? lucide(name, size || 14) : '';
}

const SETTINGS_CLI_CHAT_MODEL_FALLBACK = {
  codex: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
    { id: 'gpt-6-sol', name: 'GPT-6 Sol' },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
    { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra' },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
  ],
  claude_code: [
    { id: 'opus', name: 'Opus（最新版）' },
    { id: 'sonnet', name: 'Sonnet（最新版）' },
    { id: 'haiku', name: 'Haiku（最新版）' },
    { id: 'fable', name: 'Fable（最新版）' },
  ],
  antigravity_cli: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { id: 'gemini-4-argon', name: 'Gemini 4 Argon（終了予定）' },
    { id: 'gemini-helium', name: 'Gemini Helium' },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash（終了予定）' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
  ],
};

function _settingsCliModelChoices(key) {
  const sentinel = typeof CLI_CHAT_DEFAULT_MODEL_SENTINEL !== 'undefined' ? CLI_CHAT_DEFAULT_MODEL_SENTINEL : '';
  const shared = (typeof CHAT_CLI_MODEL_CATALOG !== 'undefined' && CHAT_CLI_MODEL_CATALOG[key]) || null;
  const source = shared || SETTINGS_CLI_CHAT_MODEL_FALLBACK[key] || [];
  return source
    .filter(item => item && item.id && item.id !== sentinel)
    .map(item => ({ id: String(item.id), name: String(item.name || item.id) }));
}

function _settingsCliProviderRows(config) {
  const providers = config?.providers || {};
  const order = ['codex', 'claude_code', 'antigravity_cli'];
  const labels = { codex: 'Codex CLI', claude_code: 'Claude Code', antigravity_cli: 'Antigravity CLI' };
  const defaultModels = { codex: 'CLI既定（推奨）', claude_code: 'Claude Code', antigravity_cli: 'Antigravity CLI' };
  const modelTitles = {
    codex: 'CLIへ渡すモデルです。「CLI既定」ならCodex CLI自身の既定モデルを使います',
    claude_code: 'CLIへ渡すモデルです。「CLI既定」ならClaude Code自身の既定モデルを使います',
    antigravity_cli: 'CLIへ渡すモデルです。「CLI既定」ならAntigravity CLI自身の既定モデルを使います',
  };
  return order.map(key => {
    const item = providers[key] || {};
    const label = item.label || labels[key] || key;
    const command = item.command || (key === 'claude_code' ? 'claude' : key === 'antigravity_cli' ? 'agy' : 'codex');
    const placeholderModel = defaultModels[key] || label;
    const rawModel = String(item.model || '').trim();
    const modelValue = (!rawModel || rawModel === placeholderModel) ? '' : rawModel;
    const available = item.available !== false;
    const compatible = item.compatible !== false;
    const statusText = !available ? '未検出' : !compatible ? '更新必要' : item.version ? `v${item.version}` : '検出済み';
    const statusTitle = !available || !compatible ? '' : 'これは実行ファイルの検出状態です。ログイン状態とは別に、CLIチャット送信時またはエラー時に確認されます。';
    const statusColor = available && compatible ? 'var(--accent)' : 'var(--red)';
    const compatibilityMessage = String(item.compatibility_message || '').trim();
    const choices = _settingsCliModelChoices(key).slice();
    if (modelValue && !choices.some(choice => choice.id === modelValue)) choices.push({ id: modelValue, name: modelValue });
    const modelOptions = [`<option value=""${modelValue ? '' : ' selected'}>CLI既定（推奨）</option>`]
      .concat(choices.map(choice => `<option value="${_settingsCliEsc(choice.id)}"${choice.id === modelValue ? ' selected' : ''}>${_settingsCliEsc(choice.name)}</option>`))
      .join('');
    return `
      <div class="settings-cli-chat-row" data-provider="${_settingsCliEsc(key)}" style="display:grid;grid-template-columns:minmax(105px,.9fr) minmax(110px,1fr) minmax(110px,1fr) 72px;gap:8px;align-items:center;margin-top:8px;">
        <label class="gb-check" style="min-width:0;">
          <input type="checkbox" data-e2e-id="settings-cli-chat-${_settingsCliEsc(key)}-enabled" data-cli-chat-field="enabled" ${item.enabled === false ? '' : 'checked'}>
          <span>${_settingsCliEsc(label)}</span>
        </label>
        <input class="gb-input" data-e2e-id="settings-cli-chat-${_settingsCliEsc(key)}-command" data-cli-chat-field="command" value="${_settingsCliEsc(command)}" placeholder="${_settingsCliEsc(command)}">
        <select class="gb-select" style="min-width:0;" data-e2e-id="settings-cli-chat-${_settingsCliEsc(key)}-model" data-cli-chat-field="model" title="${_settingsCliEsc(modelTitles[key] || 'CLIへ渡すモデル')}">${modelOptions}</select>
        <span style="font-size:11px;color:${statusColor};white-space:nowrap;"${statusTitle ? ` title="${_settingsCliEsc(statusTitle)}"` : ''}>${_settingsCliEsc(statusText)}</span>
        ${compatibilityMessage ? `<div class="gb-section-desc" style="grid-column:1/-1;color:${compatible ? 'var(--fg2)' : 'var(--red)'};">${_settingsCliEsc(compatibilityMessage)}</div>` : ''}
      </div>`;
  }).join('');
}

function _renderCliChatSettingsContainer(container, config) {
  if (!container) return;
  container.innerHTML = `
    <div class="gb-check-help-row" style="margin-top:4px;">
      <label class="gb-check"><input id="settings-cli-chat-enabled" type="checkbox" ${config?.enabled === false ? '' : 'checked'}><span>CLIチャットを有効にする</span></label>
      ${fieldHelp('コマンド名は、ターミナルで実行する名前と同じにしてください。例: codex / claude / agy')}
    </div>
    <div style="margin-top:4px;">${_settingsCliProviderRows(config)}</div>
    <div class="btn-row" style="justify-content:flex-start;gap:8px;margin-top:10px;flex-wrap:wrap;">
      <button type="button" class="gb-btn gb-btn-sm" id="settings-cli-chat-refresh">${_settingsCliIcon('refreshCw',14)} 状態を更新</button>
      <button type="button" class="gb-btn gb-btn-sm" id="settings-cli-chat-save">${_settingsCliIcon('save',14)} CLIチャット設定を保存</button>
    </div>
    <div id="settings-cli-chat-status" class="gb-section-desc" style="margin-top:6px;"></div>
    <div id="settings-workspace-cli-relay-container"></div>`;
  container.querySelector('#settings-cli-chat-refresh')?.addEventListener('click', () => renderCliChatSettingsForSettings(container.closest('.modal-overlay') || document, { forceLineup: true }));
  container.querySelector('#settings-cli-chat-save')?.addEventListener('click', async () => {
    const overlay = container.closest('.modal-overlay');
    const status = container.querySelector('#settings-cli-chat-status');
    await _runSettingsMaintenanceAction(overlay || container, status, async () => {
      const saved = await saveCliChatSettingsFromSettingsDialog(overlay || document, { skipReload: true });
      if (saved && overlay?.__settingsDirtyControlIds instanceof Set) {
        [...overlay.__settingsDirtyControlIds].filter(id => id.startsWith('settings-cli-chat-')
          || id.startsWith('settings-workspace-cli-')).forEach(id => overlay.__settingsDirtyControlIds.delete(id));
      }
    });
  });
  if (typeof renderWorkspaceCliRelaySettingsForSettings === 'function') renderWorkspaceCliRelaySettingsForSettings(container.closest('.modal-overlay') || document);
  if (typeof replaceIcons === 'function') replaceIcons(container);
}

// CLIが示す最新のモデル一覧が届いたら、モデル欄の候補だけを描き直す（選択中の値は保つ）。
function _settingsCliRefreshModelSelects(container) {
  container?.querySelectorAll?.('.settings-cli-chat-row[data-provider]').forEach(row => {
    const key = row.dataset.provider;
    const select = row.querySelector('[data-cli-chat-field="model"]');
    if (!select) return;
    const current = select.value;
    const choices = _settingsCliModelChoices(key).slice();
    if (current && !choices.some(choice => choice.id === current)) choices.push({ id: current, name: current });
    select.innerHTML = [`<option value="">CLI既定（推奨）</option>`]
      .concat(choices.map(choice => `<option value="${_settingsCliEsc(choice.id)}">${_settingsCliEsc(choice.name)}</option>`))
      .join('');
    select.value = current;
  });
}

async function _settingsCliLoadModelLineups(container, force) {
  if (typeof window.refreshCliChatModelLineup !== 'function') return;
  const results = await Promise.all(['codex', 'claude_code', 'antigravity_cli']
    .map(key => window.refreshCliChatModelLineup(key, { force: !!force }).catch(() => false)));
  if (results.some(Boolean) && container?.isConnected) _settingsCliRefreshModelSelects(container);
}

async function renderCliChatSettingsForSettings(root, options = {}) {
  const scope = root?.querySelector ? root : document;
  const container = scope.querySelector('#settings-cli-chat-container') || document.getElementById('settings-cli-chat-container');
  if (!container) return;
  if (typeof _settingsDesktopFeaturesAvailable === 'function' && !_settingsDesktopFeaturesAvailable()) {
    // The existing security UI observes this container. Cloud can inspect its
    // signed permissions without pretending that local executables exist.
    container.innerHTML = '<div id="settings-workspace-cli-relay-container"></div>';
    return;
  }
  container.innerHTML = '<div class="gb-section-desc">CLIチャット設定を読み込み中...</div>';
  try {
    const config = await apiFetch('/cli-chat/config');
    if (!container.isConnected) return;
    _renderCliChatSettingsContainer(container, config);
    _settingsCliLoadModelLineups(container, !!options.forceLineup);
    // 設定画面で確認できた状態を、起動時の取得失敗が残るチャットにも反映する。
    if (typeof _chatRefreshProviderAvailability === 'function'
      && typeof _chatCliProviderReadyStatus === 'function') {
      const statuses = {};
      for (const key of ['codex', 'claude_code', 'antigravity_cli']) {
        statuses[key] = await _chatCliProviderReadyStatus(key, config);
      }
      await _chatRefreshProviderAvailability(statuses);
    }
  } catch (e) {
    container.innerHTML = `<div class="gb-section-desc" style="color:var(--red);">CLIチャット設定を読み込めませんでした: ${_settingsCliEsc(e?.message || e)}</div>`;
  }
}

async function saveCliChatSettingsFromSettingsDialog(root, options = {}) {
  const scope = root?.querySelector ? root : document;
  const container = scope.querySelector('#settings-cli-chat-container') || document.getElementById('settings-cli-chat-container');
  if (!container || !container.querySelector('[data-provider]')) return true;
  const providers = {};
  container.querySelectorAll('[data-provider]').forEach(row => {
    const key = row.dataset.provider || '';
    if (!key) return;
    providers[key] = {
      enabled: row.querySelector('[data-cli-chat-field="enabled"]')?.checked !== false,
      command: row.querySelector('[data-cli-chat-field="command"]')?.value?.trim() || '',
      model: row.querySelector('[data-cli-chat-field="model"]')?.value?.trim() || '',
    };
  });
  const body = { cli_chat_enabled: document.getElementById('settings-cli-chat-enabled')?.checked !== false, cli_chat_providers: providers };
  const status = container.querySelector('#settings-cli-chat-status');
  const settingsRoot = container.closest('.modal-overlay') || document;
  const relayContainer = settingsRoot.querySelector?.('#settings-workspace-cli-relay-container')
    || document.getElementById('settings-workspace-cli-relay-container');
  const relayEditable = !!relayContainer?.querySelector?.('#settings-workspace-cli-enabled');
  let previousCli = null;
  let previousRelay = null;
  let cliWriteAttempted = false;
  let relayWriteAttempted = false;
  try {
    if (status) { status.textContent = '保存中...'; status.style.color = 'var(--fg2)'; }
    // CLI本体とworkspace中継は1つの設定domainとして扱う。両方のsnapshotを
    // 取得できるまで書き込まず、後段失敗時は逆順で補償する。
    const cliSnapshot = await apiFetch('/cli-chat/config', { silentError: true });
    if (!cliSnapshot || typeof cliSnapshot !== 'object' || !cliSnapshot.providers || typeof cliSnapshot.providers !== 'object') {
      throw new Error('CLIチャット設定の保存前状態を確認できませんでした');
    }
    previousCli = {
      cli_chat_enabled: cliSnapshot.enabled !== false,
      cli_chat_providers: cliSnapshot.providers,
    };
    if (relayEditable) {
      const relaySnapshot = await apiFetch('/workspace-cli/config', { silentError: true });
      if (!relaySnapshot || typeof relaySnapshot !== 'object') {
        throw new Error('workspace中継設定の保存前状態を確認できませんでした');
      }
      previousRelay = {
        enabled: relaySnapshot.enabled === true,
        node_name: String(relaySnapshot.node_name || ''),
        poll_interval_seconds: Number(relaySnapshot.poll_interval_seconds || 5) || 5,
        enabled_workspace_ids: Array.isArray(relaySnapshot.enabled_workspace_ids)
          ? relaySnapshot.enabled_workspace_ids.map(String)
          : [],
        provider: String(relaySnapshot.provider || 'codex'),
      };
    }
    cliWriteAttempted = true;
    await apiPut('/cli-chat/config', body);
    if (relayEditable && typeof saveWorkspaceCliRelaySettingsFromSettingsDialog === 'function') {
      relayWriteAttempted = true;
      const relayOk = await saveWorkspaceCliRelaySettingsFromSettingsDialog(settingsRoot, { silent: true, skipReload: true });
      if (relayOk === false) throw new Error('workspace中継設定を保存できませんでした');
    }
    if (status) { status.textContent = '保存しました。未検出のままならMeldexを再起動してください。'; status.style.color = 'var(--fg2)'; }
    if (typeof window.GBChatCli?.loadChatConfig === 'function') {
      const reload = window.GBChatCli.loadChatConfig().catch(() => {});
      if (!options.backgroundChatRefresh) await reload;
    }
    if (typeof _chatRefreshApiKeyState === 'function') _chatRefreshApiKeyState().catch(() => {});
    if (!options.skipReload) await renderCliChatSettingsForSettings(settingsRoot);
    if (!options.silent && typeof showStatus === 'function') showStatus('CLIチャット設定を保存しました');
    return true;
  } catch (e) {
    const rollbackFailures = [];
    if (relayWriteAttempted && previousRelay) {
      try { await apiPut('/workspace-cli/config', previousRelay); }
      catch (rollbackError) { rollbackFailures.push(rollbackError?.message || String(rollbackError)); }
    }
    if (cliWriteAttempted && previousCli) {
      try { await apiPut('/cli-chat/config', previousCli); }
      catch (rollbackError) { rollbackFailures.push(rollbackError?.message || String(rollbackError)); }
    }
    const rollbackWarning = rollbackFailures.length
      ? ' 保存前状態を自動復元できませんでした。設定を再読込してください。'
      : '';
    if (status) { status.textContent = '保存に失敗しました: ' + (e?.message || e) + rollbackWarning; status.style.color = 'var(--red)'; }
    if (!options.silent && typeof showStatus === 'function') showStatus('CLIチャット設定の保存に失敗しました', true);
    if (rollbackFailures.length && options.propagateRollbackFailure) {
      const rollbackError = new Error((e?.message || String(e)) + rollbackWarning);
      rollbackError.settingsRollbackFailed = true;
      rollbackError.settingsDomain = 'cli-chat';
      throw rollbackError;
    }
    return false;
  }
}
