/* Open one Meldex surface when a native standalone host starts Meldex.html.
 *
 * The native shell keeps the authenticated local service and the normal app
 * data contract. This small entry module only selects the first tool pane.
 * It intentionally does not load folders, history, tags, or other shared
 * stores. Those services stay owned by the normal lazy panel lifecycle.
 */
(function () {
  'use strict';

  const params = new URLSearchParams(window.location.search || '');
  const requested = String(params.get('standaloneApp') || '').trim().toLowerCase();
  if (!requested) return;
  if (requested === 'chat') {
    document.documentElement.dataset.standaloneApp = 'chat';
    window._gbStandaloneApp = 'chat';
    document.title = 'Meldex チャット';
    function openChatSurface() {
      if (typeof window.openRightPanelTab === 'function') {
        try { window.openRightPanelTab('chat', document.body); } catch (_) {}
      }
      const panel = document.getElementById('right-panel');
      const chat = document.getElementById('rp-chat');
      panel?.classList.add('open');
      chat?.classList.add('active');
      if (panel) panel.style.display = 'flex';
      if (chat) chat.style.display = 'flex';
      if (typeof window.switchChatMode === 'function') {
        try { window.switchChatMode('llm', { skipModePersist: true }); } catch (_) {}
      }
    }
    window.addEventListener('meldex-startup-ready', openChatSurface, { once: true });
    if (window._meldexStartupReady) openChatSurface();
    return;
  }
  // A native --file launch is translated by the host to the normal `open`
  // and `path` query contract. gb-app owns that path open and creates the
  // correct document tab, so this selector must not add a second blank tab.
  if (params.has('open') && params.get('open')) return;

  const TOOL_BY_APP = Object.freeze({
    note: 'page',
    scenario: 'scriptnote',
    board: 'board',
    sheet: 'database',
    map: 'map',
    form: 'form-app',
    'form-app': 'form-app',
    calendar: 'calendar',
    schedule: 'calendar',
    folder: 'folder',
    outliner: 'outliner',
    viewer: 'preview',
  });
  const TITLE_BY_APP = Object.freeze({
    note: 'Meldex ノート', scenario: 'Meldex シナリオ', board: 'Meldex ボード',
    sheet: 'Meldex シート', map: 'Meldex マップ', form: 'Meldex フォーム',
    'form-app': 'Meldex フォーム', calendar: 'Meldex スケジュール',
    schedule: 'Meldex スケジュール', folder: 'Meldex フォルダ',
    outliner: 'Meldex フォルダツリー', viewer: 'Meldex ビューワー',
  });
  const tool = TOOL_BY_APP[requested];
  if (!tool) return;

  document.documentElement.dataset.standaloneApp = requested;
  window._gbStandaloneApp = requested;
  document.title = TITLE_BY_APP[requested] || document.title;
  window._gbSingleWindow = true;
  document.documentElement.dataset.singleWindow = '1';
  window._skipLastViewSave = true;

  function connectStandaloneFolderPicker() {
    if (requested !== 'folder') return;
    const grid = document.getElementById('folder-grid');
    const empty = grid?.querySelector('.gb-empty-state');
    if (!empty || empty.querySelector('[data-e2e-id="standalone-folder-open"]')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'gb-btn gb-btn-sm';
    button.dataset.e2eId = 'standalone-folder-open';
    button.textContent = 'フォルダを開く';
    button.addEventListener('click', async () => {
      if (typeof window.GBFolderPicker?.pickFolder !== 'function') {
        if (typeof window.showStatus === 'function') window.showStatus('フォルダ選択を利用できません', true);
        return;
      }
      const selected = await window.GBFolderPicker.pickFolder({ title: 'フォルダを開く', dialogVariant: 'standard' });
      const path = selected?.path || selected?.relativePath || '';
      if (!path || typeof window.openFolder !== 'function') return;
      const label = String(path).split(/[\\/]/).pop() || 'フォルダ';
      await window.openFolder(label, path, { skipSaveLastView: true });
    });
    empty.appendChild(button);
  }

  let opened = false;
  function open() {
    if (opened) return true;
    try {
      let result;
      if (['calendar', 'schedule'].includes(requested)) {
        const mainCalId = localStorage.getItem('main-calendar-id');
        const mainCalPath = (mainCalId && typeof window._fileIdToPath === 'function' ? window._fileIdToPath(mainCalId) : '')
          || localStorage.getItem('main-calendar-path') || '';
        if (mainCalPath && typeof window.openCalendarFile === 'function') {
          const label = String(mainCalPath).split(/[\\/]/).pop()?.replace(/\.json$/i, '') || 'スケジュール';
          result = window.openCalendarFile(label, mainCalPath, { preferTargetPane: true, standaloneEntry: true });
        }
      }
      if (result === undefined) {
        if (typeof window.openToolTab !== 'function') return false;
        result = window.openToolTab(tool, { preferTargetPane: true, standaloneEntry: true });
      }
      if (result === false) return false;
      opened = true;
      if (requested === 'folder') connectStandaloneFolderPicker();
      window.dispatchEvent(new CustomEvent('meldex-standalone-entry-opened', {
        detail: { app: requested, tool },
      }));
      return true;
    } catch (_) {
      return false;
    }
  }

  // gb-app emits this after its normal startup/initial URL handling. This is
  // one bounded entry point, so a surface never races shared pane restoration.
  window.addEventListener('meldex-startup-ready', open, { once: true });
  if (window._meldexStartupReady) open();

  window.MeldexStandaloneEntry = Object.freeze({ app: requested, tool, open });
}());
