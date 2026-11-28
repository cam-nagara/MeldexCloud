/* ボード上のシート参照カードへ、位置・線とは独立した動的条件の強調を適用する。 */
(function () {
  'use strict';
  const topicKey = ref => JSON.stringify([String(ref?.sourceId || ''), String(ref?.topicId || '')]);
  function defaultResolver(board, node) {
    const helper = window.MeldexDynamicViewValues;
    if (!helper?.matches || !helper?.isDynamicOperator) return false;
    const active = board?.topicViewDocument?.activeViewRef;
    const views = board?.topicViewDocument?.boardViews || [];
    const view = views.find(item => String(item?.boardViewId || '') === String(active?.viewId || board?.activeBoardViewId || ''));
    const filters = board?.dynamicFilters || board?.displayFilters?.dynamicFilters || view?.advancedFilters || view?.filters || [];
    const dynamic = filters.filter(filter => helper.isDynamicOperator(filter?.operator));
    if (!dynamic.length) return false;
    const record = (board?.topicViewDocument?.topicRecords || []).find(item => topicKey(item?.topicRef || item) === topicKey(node?.topicRef));
    if (!record) return false;
    const people = [];
    const dates = [];
    const visit = (value, key = '') => {
      if (value == null) return;
      if (typeof value !== 'object') {
        if (/owner|assignee|担当|作成者|user|member/i.test(key)) people.push(value);
        if (/due|deadline|期限|date|日付|start|end/i.test(key)) dates.push(value);
        return;
      }
      if (Array.isArray(value)) { value.forEach(item => visit(item, key)); return; }
      Object.entries(value).forEach(([childKey, childValue]) => visit(childValue, childKey));
    };
    visit(record);
    const context = helper.getEvaluationContext ? helper.getEvaluationContext() : {};
    return dynamic.every(filter => {
      const values = filter.operator === 'dynamic_self' ? people : dates;
      return values.some(value => helper.matches(value, filter, context) === true);
    });
  }
  function resolveSelfNodeIds(board, options = {}) {
    const nodes = Array.isArray(board?.nodes) ? board.nodes : [];
    const resolve = typeof options.resolveNode === 'function' ? options.resolveNode : node => defaultResolver(board, node);
    const out = new Set();
    nodes.forEach(node => {
      const ref = node?.topicRef || node?.sheetRef || node?.sourceRef;
      if (!ref) return;
      try { if (resolve(node, ref) === true) out.add(String(node.id)); } catch {}
    });
    return out;
  }
  function apply(board, options = {}) {
    const ids = resolveSelfNodeIds(board, options);
    (board?.nodes || []).forEach(node => { node._dynamicSelfHighlight = ids.has(String(node.id)); });
    return ids;
  }
  window.MeldexBoardDynamicViewHighlight = { resolveSelfNodeIds, apply };
})();
