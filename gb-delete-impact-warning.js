/* gb-delete-impact-warning.js
 * ファイル参照整合性・削除警告・全ファイルバックリンク実装計画 Phase 4:
 * 削除確認ダイアログへの被参照警告の統合。
 *
 * 計画書: app/docs/file-reference-integrity-and-backlinks-plan-2026-07-31.md §2.2・§10.1
 * Phase0委任: app/docs/file-reference-integrity-phase0-2026-08-01/notes.md §4「4c」
 *
 * 完全削除など確認が必要な操作には被参照件数を表示し、ゴミ箱＋Undo/Redo＋共通履歴で
 * 回復できる通常削除には、同じ整合性トークンだけを非表示で取得する薄いレイヤー。
 * サーバー側の判定・カウントは一切行わず、削除影響照会（POST /references/delete-impact。
 * apiPost が API ベース URL を前置するため、ここでは `/api` を自分で付けないこと —
 * 付けると `/api/api/...` になり常に失敗し、削除確認そのものが黙って中止されていた
 * 〔2026-08-18 実UI検査で判明。承認済みバックログ完了計画 Track A-4〕）
 * （meldex_api_reference_delete_impact.py）の結果をそのままDOMへ反映する。
 *
 * 影響照会が完了しtokenを発行できた場合だけ確認操作を有効にする。削除APIは
 * tokenを再検証するため、UIを迂回しても被参照ありの削除は進まない。
 *
 * [2026-08-01 フェーズB徹底チェック 修正3(b)] 大きなフォルダの削除影響照会は
 * 数百ms〜数秒かかることがある。以前は confirmDeleteWithImpact が照会完了を
 * 待ってから cfConfirm を呼んでいたため、確認ダイアログの表示自体が照会の
 * 遅さに引きずられてブロックされ、さらに照会がタイムアウト/失敗すると
 * 警告なしのまま静かに進んでいた（「遅いほど警告が消える」）。
 * 今は確認ダイアログを即座に表示し、「参照を確認しています…」のプレースホルダー
 * を非同期の実結果へ差し替える。照会失敗時は「参照0件」と偽らず、明示的に
 * 確認できなかった旨を表示する（黙って消さない）。
 */
(function () {
  'use strict';

  // 参照元の内訳表示の上限（計画書§2.2「代表的な参照元」）。API応答の
  // sources 自体も50件で切り詰められているが、UI表示はさらに少なく絞る。
  const NAMES_SHOWN = 3;

  function _isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '';
  }

  function targetFor(raw, overrides) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const extra = overrides && typeof overrides === 'object' ? overrides : {};
    const path = extra.path || source.path || '';
    const type = extra.kind || source.kind || source.type;
    const target = { path, kind: type === 'folder' || type === 'directory' ? 'folder' : 'file' };
    const assetId = extra.assetId || extra.asset_id || source.assetId || source.asset_id;
    if (_isNonEmptyString(assetId)) target.assetId = String(assetId);
    const physicalPath = extra.physicalPath || extra._physicalPath || source.physicalPath || source._physicalPath;
    if (_isNonEmptyString(physicalPath)) target.physicalPath = String(physicalPath);
    return target;
  }

  function _toDeleteImpactItems(targets) {
    const list = Array.isArray(targets) ? targets : [targets];
    return list
      .map((t) => {
        if (_isNonEmptyString(t)) return { path: t, kind: 'file' };
        if (t && typeof t === 'object' && _isNonEmptyString(t.path)) {
          const item = { path: t.path, kind: t.kind || (t.type === 'folder' ? 'folder' : 'file') };
          // フェーズB徹底チェック 修正1: assetId（改名・移動をまたいで不変の
          // 安定ID）を捨てずにサーバーへ渡す。camelCase/snake_caseどちらの
          // 呼び出し元にも対応する（呼び出し元は現状どちらも持たないことが
          // 多いが、将来 assetId を持つ呼び出し元が現れてもここで欠落しない）。
          const assetId = t.assetId || t.asset_id;
          if (_isNonEmptyString(assetId)) item.assetId = assetId;
          const physicalPath = t.physicalPath || t._physicalPath;
          if (_isNonEmptyString(physicalPath)) item.physicalPath = physicalPath;
          return item;
        }
        return null;
      })
      .filter(Boolean);
  }

  // サーバーへの照会本体。通信失敗・タイムアウト・ok!==true はすべて
  // failed:true として区別する（「参照なし」と黙って丸め込まない。修正3(b)）。
  async function _fetchDeleteImpactWithStatus(items, operation = 'trash', signal = null) {
    if (!items.length) return { impact: null, failed: false };
    if (typeof apiPost !== 'function') return { impact: null, failed: true };
    try {
      const result = await apiPost('/references/delete-impact', { items, operation }, { silentError: true, ...(signal ? { signal } : {}) });
      if (result && result.ok) return { impact: result, failed: false };
      return { impact: null, failed: true, status: Number(result?.status), reason: String(result?.error || result?.message || '') };
    } catch (error) {
      return { impact: null, failed: true, status: Number(error?.status ?? error?.response?.status), reason: String(error?.userMessage || error?.message || error || '') };
    }
  }

  // 参照の確認に失敗して削除を中止した時の表示。原因（通信・保存先のエラー）を必ず添える。
  function _impactFailureMessage(reason, fallback) {
    const base = fallback || '参照の確認に失敗したため、削除を中止しました';
    const detail = String(reason || '').trim();
    return detail ? `${base}（原因: ${detail}）` : `${base}。`;
  }

  // targets: パス文字列の配列、または {path, kind, assetId} オブジェクトの配列。
  // 通信失敗時は null を返す（後方互換の公開API。失敗と「確認できたが0件」を
  // 区別したい場合は confirmDeleteWithImpact 側の非同期差し替えを使うこと）。
  async function fetchDeleteImpact(targets) {
    const items = _toDeleteImpactItems(targets);
    const { impact } = await _fetchDeleteImpactWithStatus(items, 'trash');
    return impact;
  }

  // impact/itemCountから警告本文の子要素を組み立て、box（既存DOM要素）へ
  // 追加する。buildWarningNode（同期一括版）と confirmDeleteWithImpact
  // （非同期プレースホルダー差し替え版）の共通描画ロジック。
  // 戻り値: 実際に何か表示すべき内容があったかどうか（false なら警告不要）。
  function _renderWarningContent(box, impact, itemCount) {
    const sourceCount = Number((impact && impact.sourceFileCount) || 0);
    const incomplete = impact ? impact.complete === false : false;

    if (sourceCount > 0) {
      const headline = document.createElement('div');
      headline.className = 'gb-delete-impact-warning-headline';
      headline.dataset.e2eId = 'delete-impact-warning-headline';
      headline.textContent = itemCount > 1
        ? `削除対象は合計 ${sourceCount} 件のファイルから参照されています`
        : `このファイルは ${sourceCount} 件のファイルから参照されています`;
      box.appendChild(headline);

      const names = (impact.sources || [])
        .map((s) => (s && (s.display_name || s.source_path)) || '')
        .filter(_isNonEmptyString);
      if (names.length) {
        const list = document.createElement('div');
        list.className = 'gb-delete-impact-warning-list';
        list.dataset.e2eId = 'delete-impact-warning-list';
        const shown = names.slice(0, NAMES_SHOWN);
        const restCount = sourceCount - shown.length;
        list.textContent = restCount > 0 ? `${shown.join('、')} ほか${restCount}件` : shown.join('、');
        box.appendChild(list);
      }
    }

    if (incomplete) {
      const note = document.createElement('div');
      note.className = 'gb-delete-impact-warning-incomplete';
      note.dataset.e2eId = 'delete-impact-warning-incomplete';
      note.textContent = '一部の参照先を確認できませんでした。ゴミ箱へ移動できますが、表示されていない参照が残る可能性があります。完全削除は安全のため実行できません。';
      box.appendChild(note);
    }

    // インポート・機能生成ファイル保護計画 Phase 2: 削除対象が機能の保存先
    // （Xブックマーク・Web Clipper・外部インポート・スタッフ管理・クイックメモ・
    // エクスポート等）またはその祖先フォルダの場合の専用警告。削除はブロック
    // しない（案1「移動追従＋削除警告」）。
    const featureSaveDirs = Array.isArray(impact && impact.featureSaveDirs) ? impact.featureSaveDirs : [];
    const shownLabels = new Set();
    featureSaveDirs.forEach((item) => {
      const label = item && item.label;
      if (!_isNonEmptyString(label) || shownLabels.has(label)) return;
      shownLabels.add(label);
      const note = document.createElement('div');
      note.className = 'gb-delete-impact-warning-feature-save-dir';
      note.dataset.e2eId = 'delete-impact-warning-feature-save-dir';
      note.textContent = `このフォルダは${label}の保存先です。削除すると、次にこの機能を使うときに既定の場所へ新しく作り直されます`;
      box.appendChild(note);
    });

    return sourceCount > 0 || incomplete || shownLabels.size > 0;
  }

  // impact（fetchDeleteImpactの戻り値）から警告DOM要素を組み立てる。
  // 警告が不要（被参照0件かつ索引完全）なら null を返す。
  // itemCount: 削除対象トップレベル項目数（文言の単数/複数切替に使う）。
  function buildWarningNode(impact, itemCount) {
    if (!impact) return null;
    const box = document.createElement('div');
    // gb-confirm-message を継承させることで、cfConfirm/_enhanceCfDialog の
    // aria-describedby 収集にも自動的に含まれる（app/gb-ui.part03.css の
    // .gb-delete-impact-warning が見た目を通常削除と区別する）。
    box.className = 'gb-confirm-message gb-delete-impact-warning';
    box.setAttribute('role', 'note');
    box.dataset.e2eId = 'delete-impact-warning';
    const hasContent = _renderWarningContent(box, impact, itemCount);
    return hasContent ? box : null;
  }

  // 照会中に確認ダイアログへ即座に差し込むプレースホルダー。
  function _buildLoadingNode() {
    const box = document.createElement('div');
    box.className = 'gb-confirm-message gb-delete-impact-warning gb-delete-impact-warning-loading';
    box.setAttribute('role', 'note');
    box.setAttribute('aria-live', 'polite');
    box.dataset.e2eId = 'delete-impact-warning';
    const note = document.createElement('div');
    note.className = 'gb-delete-impact-warning-loading-text';
    note.dataset.e2eId = 'delete-impact-warning-loading';
    note.textContent = '参照を確認しています…';
    box.appendChild(note);
    return box;
  }

  // 非同期の照会結果を、既にダイアログへ挿入済みのプレースホルダーboxへ
  // 差し替える。box自体はDOMへ挿入済みのため、中身を書き換えるだけで表示中の
  // ダイアログへ即座に反映される（cfConfirmはextraNodeを参照渡しでDOMへ
  // 挿入するため）。ダイアログが既に閉じられていた場合（box.isConnected===false）
  // は何もしない。
  function _applyDeleteImpactResult(box, itemCount, impact, failed) {
    if (!box || !box.isConnected) return;
    box.classList.remove('gb-delete-impact-warning-loading');
    box.removeAttribute('aria-live');
    box.innerHTML = '';

    if (failed) {
      // 照会失敗・タイムアウト時は「参照0件」と偽らず、確認できなかった旨を
      // 明示する（修正3(b): 黙って警告を消さない）。
      const note = document.createElement('div');
      note.className = 'gb-delete-impact-warning-incomplete';
      note.dataset.e2eId = 'delete-impact-warning-failed';
      note.textContent = '参照の確認ができませんでした';
      box.appendChild(note);
      return;
    }

    const hasContent = _renderWarningContent(box, impact, itemCount);
    if (!hasContent) {
      // 警告不要と判明 → プレースホルダーごと消して通常の削除確認と同じ
      // 見た目に戻す。
      box.remove();
    }
  }

  // 削除確認ダイアログを、被参照警告つきで表示する共通入口。
  // 既存の cfConfirm(message, options) と同じ戻り値（Promise<boolean>）。
  // targets が空、cfConfirm未読込の場合は従来どおり確認は出す（警告が出せない
  // ことを理由に確認自体を省略しない）。被参照の照会はダイアログ表示を
  // ブロックしない（修正3(b)）。
  function confirmationPayload(confirmation) {
    if (!confirmation || typeof confirmation !== 'object') return {};
    const payload = {};
    if (Array.isArray(confirmation.confirmations) && confirmation.confirmations.length) {
      payload.confirmations = confirmation.confirmations;
    }
    const confirmationToken = String(confirmation.confirmationToken || '');
    const graphRevision = String(confirmation.graphRevision || '');
    if (confirmationToken && graphRevision) {
      payload.confirmationToken = confirmationToken;
      payload.graphRevision = graphRevision;
    }
    return payload;
  }

  async function confirmDeleteWithImpact(targets, message, options) {
    if (typeof cfConfirm !== 'function') return false;
    const items = _toDeleteImpactItems(targets);
    const opts = Object.assign({}, options || {});
    const operation = opts.operation === 'permanent' ? 'permanent' : 'trash';
    delete opts.operation;
    if (!items.length) {
      return cfConfirm(message, opts);
    }
    const { impact, failed, reason } = await _fetchDeleteImpactWithStatus(items, operation, opts.signal || null);
    if (failed || !impact || (operation === 'permanent' && impact.complete === false)) {
      if (typeof cfAlert === 'function') {
        await cfAlert(failed || !impact ? _impactFailureMessage(reason) : '参照の確認が不完全なため、完全削除を中止しました。');
      }
      return false;
    }
    const warning = buildWarningNode(impact, items.length);
    if (warning) opts.extraNode = warning;
    if (!await cfConfirm(message, opts)) return false;
    return {
      confirmed: true,
      confirmationToken: impact.confirmationToken,
      graphRevision: impact.graphRevision,
      confirmations: impact.confirmations,
      operation,
    };
  }

  // ゴミ箱とUndo/Redoで回復できる操作向け。参照グラフの整合性トークンは従来どおり
  // 取得するが、利用者を確認ダイアログで止めない。照会に失敗した場合は安全側で中止する。
  // 削除の参照確認を始めた呼び出し元（関数名だけ。パスや名前は含めない）を、サポートへ送る
  // 「直近の操作」に残す。どの操作から削除が始まったかを後から確かめられるようにする。
  function _noteDeleteRequest(items) {
    try {
      const names = String(new Error().stack || '').split(String.fromCharCode(10)).slice(2)
        .map(line => (line.match(/at (?:async )?([A-Za-z_$][\w$.]*)/) || [])[1] || '')
        .filter(name => name && !/^(?:Object|Array|Promise|_noteDeleteRequest|authorizeReversibleDelete|confirmDeleteWithImpact)/.test(name))
        .slice(0, 3);
      const folders = items.filter(item => item.kind === 'folder').length;
      window.MeldexDiagnostics?.recordOperation?.('削除の参照確認', {
        origin: names.join(' < '), count: items.length, folders,
      });
    } catch (_) { /* 記録の失敗で削除の判断を変えない */ }
  }

  async function authorizeReversibleDelete(targets, options) {
    const items = _toDeleteImpactItems(targets);
    const opts = Object.assign({}, options || {});
    if (!items.length) return { confirmed: true, operation: 'trash' };
    _noteDeleteRequest(items);
    let { impact, failed, reason, status } = await _fetchDeleteImpactWithStatus(items, 'trash', opts.signal || null);
    // 明示的な権限拒否を一時障害として再送しない。再実行は利用者の操作から始める。
    if ((failed || !impact) && status !== 401 && status !== 403 && !opts.signal?.aborted) {
      // 保存先の一覧の作り直しなどと重なった一時的な失敗は、1回だけ取り直す。
      await new Promise(resolve => setTimeout(resolve, 300));
      ({ impact, failed, reason } = await _fetchDeleteImpactWithStatus(items, 'trash', opts.signal || null));
    }
    if (failed || !impact) {
      const message = _impactFailureMessage(reason);
      if (typeof cfAlert === 'function') await cfAlert(message);
      else if (typeof showStatus === 'function') showStatus(message, true);
      return false;
    }
    return {
      confirmed: true,
      confirmationToken: impact.confirmationToken,
      graphRevision: impact.graphRevision,
      confirmations: impact.confirmations,
      operation: 'trash',
    };
  }

  window.MeldexDeleteImpactWarning = {
    fetchDeleteImpact,
    buildWarningNode,
    confirmDeleteWithImpact,
    authorizeReversibleDelete,
    confirmationPayload,
    targetFor,
  };
})();
