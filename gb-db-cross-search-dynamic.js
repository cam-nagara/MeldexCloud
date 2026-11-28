/* シート横断検索結果にも、元シートと同じ動的条件を適用する。 */
(function () {
  'use strict';
  function values(entry) {
    const out = [];
    const visit = (value, key = '') => {
      if (value == null) return;
      if (typeof value !== 'object') { out.push({ key, value }); return; }
      if (Array.isArray(value)) return value.forEach(item => visit(item, key));
      Object.entries(value).forEach(([childKey, childValue]) => visit(childValue, childKey));
    };
    visit(entry?.fields || entry?.properties || entry?.matched_props || entry);
    return out;
  }
  function filterResults(results, context = {}) {
    const helper = window.MeldexDynamicViewValues;
    if (!helper?.isDynamicOperator || !helper?.matches) return Array.isArray(results) ? results.slice() : [];
    return (Array.isArray(results) ? results : []).filter(entry => {
      const filters = (entry.dynamicFilters || entry.filters || []).filter(filter => helper.isDynamicOperator(filter?.operator));
      if (!filters.length) return true;
      const fields = values(entry);
      return filters.every(filter => fields.some(item => helper.matches(item.value, filter, context) === true));
    });
  }
  window.MeldexDbCrossSearchDynamic = { filterResults };
})();
