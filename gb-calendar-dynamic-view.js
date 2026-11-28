/* カレンダーのシート連携イベントにシートと同じ動的条件を適用する。 */
(function () {
  'use strict';
  function filterEvents(events, filters = [], context = {}) {
    const rows = Array.isArray(events) ? events : [];
    const active = Array.isArray(filters) ? filters.filter(f => window.MeldexDynamicViewValues?.isDynamicOperator?.(f?.operator)) : [];
    if (!active.length) return rows.slice();
    return rows.filter(event => active.every(filter => {
      if (filter.operator === 'dynamic_self') {
        const people = event.assignee || event.assignees || event.owner || event.creator || event.user || event.members || '';
        return window.MeldexDynamicViewValues.matches(people, filter, context) === true;
      }
      const value = event.start || event.start_time || event.due || event.end || '';
      return window.MeldexDynamicViewValues.matches(value, filter, context) === true;
    }));
  }
  function filterComponentEvents(component, events) {
    const filters = component?._dynamicViewFilters || component?.dynamicViewFilters || [];
    if (!Array.isArray(filters) || !filters.length) return Array.isArray(events) ? events.slice() : [];
    const context = window.MeldexDynamicViewValues?.getEvaluationContext
      ? window.MeldexDynamicViewValues.getEvaluationContext() : {};
    return filterEvents(events, filters, context);
  }
  window.MeldexCalendarDynamicView = { filterEvents, filterComponentEvents };
})();
