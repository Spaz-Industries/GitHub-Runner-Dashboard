(() => {
  'use strict';
  function formatDateTime(value) {
    if (!value) return '—';
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toLocaleString() : '—';
  }
  function formatElapsed(ms, { includeSecondsWithDays = false } = {}) {
    if (!Number.isFinite(ms)) return '—';
    const total = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (days > 0) {
      return includeSecondsWithDays
        ? days + 'd ' + hours + 'h ' + minutes + 'm ' + seconds + 's'
        : days + 'd ' + hours + 'h ' + minutes + 'm';
    }
    if (hours > 0) return hours + 'h ' + minutes + 'm ' + seconds + 's';
    if (minutes > 0) return minutes + 'm ' + seconds + 's';
    return seconds + 's';
  }
  function formatDuration(startIso, endIso, active = false) {
    const startMs = Date.parse(startIso || '');
    if (!Number.isFinite(startMs)) return '—';
    if (endIso) {
      const endMs = Date.parse(endIso);
      if (!Number.isFinite(endMs)) return '—';
      const diff = Math.max(0, endMs - startMs);
      return diff < 1000 ? '<1s' : formatElapsed(diff);
    }
    if (!active) return '—';
    return formatElapsed(Math.max(0, Date.now() - startMs));
  }
  function formatSeconds(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return formatElapsed(Math.round(value) * 1000);
  }
  globalThis.DashboardFormat = { formatDateTime, formatElapsed, formatDuration, formatSeconds };
})();
