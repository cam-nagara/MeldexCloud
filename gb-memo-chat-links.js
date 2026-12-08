/* gb-memo-chat-links.js — Meldex本体からメモチャットを開く入口。

   ・トピック本文の「メモチャットの発言を開く」（meldex-memo-chat://open?room=…&message=…）を、
     各面のリンク処理より先に捕捉段階で受け取る。
   ・パソコン版はメモチャットの単独アプリを起動（前面へ）し、その発言へ移動させる。
   ・Cloud版（ブラウザ・スマホ）はメモチャットの画面（apps/memo-chat/）を別のタブで開く。
     押した操作のうちに開かないとポップアップとして止められる端末があるため、待たずに開く。
   ・コマンドパレット・スマホのメニューは openApp() でメモチャットを開く。 */
(() => {
  'use strict';
  const RE = /^meldex-memo-chat:\/\/open\?room=([\w-]{1,64})&message=([\w-]{1,64})$/;
  const isLink = href => RE.test(String(href || '').trim());
  const say = (text, error) => window.showStatus?.(text, !!error);
  const browserData = () => !!window.MeldexRuntimeAdapter?.isBrowserDataMode?.();

  function openCloud(match) {
    const url = new URL('apps/memo-chat/', location.href);
    if (match) {
      url.searchParams.set('room', match[1]);
      url.searchParams.set('message', match[2]);
    }
    const opened = window.open(url.href, 'MeldexMemoChat');
    if (!opened) {
      say('メモチャットを開けません。ポップアップの許可を確認してください', true);
      return false;
    }
    try { opened.opener = null; opened.focus(); } catch { /* 開いた画面の操作は必須ではない */ }
    return true;
  }

  async function open(link) {
    const match = String(link || '').trim().match(RE);
    if (browserData()) return openCloud(match);
    try {
      await apiPost('/memo-chat/open', match ? { link } : {});
      if (match) say('メモチャットに発言を表示しました');
      return true;
    } catch (error) {
      say('メモチャットを開けませんでした: ' + (error?.message || error), true);
      return false;
    }
  }

  document.addEventListener('click', event => {
    const el = event.target?.closest?.('.auto-link[data-path],a[href]');
    const href = String(el?.getAttribute('data-path') || el?.getAttribute('href') || '').trim();
    if (!isLink(href)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    open(href);
  }, true);

  window.MeldexMemoChatLinks = Object.freeze({ isLink, open, openApp: () => open('') });
})();
