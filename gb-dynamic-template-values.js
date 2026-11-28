/* ノート・シナリオを作成／適用する瞬間に動的値を確定する。 */
(function () {
  'use strict';
  function formatDate(value, withTime) {
    const date = value instanceof Date ? value : new Date(value || Date.now());
    if (Number.isNaN(date.getTime())) return '';
    const pad = number => String(number).padStart(2, '0');
    const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return withTime ? `${base}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` : base;
  }
  function expand(value, context = {}) {
    if (typeof value !== 'string') return value;
    const now = context.now || new Date();
    const user = String(context.user || (typeof getUsername === 'function' ? getUsername() : '') || 'anonymous');
    const sourceTopic = String(context.sourceTopic || context.entryName || '');
    return value.replace(/\$(today|now|user|created_at|created_by|source_topic)\b/g, (_, token) => {
      if (token === 'today') return formatDate(now, false);
      if (token === 'now' || token === 'created_at') return formatDate(now, true);
      if (token === 'source_topic') return sourceTopic;
      return user;
    });
  }
  function expandObject(value, context = {}) {
    if (typeof value === 'string') return expand(value, context);
    if (Array.isArray(value)) return value.map(item => expandObject(item, context));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandObject(item, context)]));
  }
  window.MeldexDynamicTemplateValues = Object.freeze({ expand, expandObject });
})();
