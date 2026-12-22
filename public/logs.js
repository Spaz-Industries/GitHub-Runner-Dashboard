(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const pageSize = 25, lineSize = 100;
  let runner = '', offset = 0, total = 0, selected = null, lineOffset = 0, lineTotal = 0, query = '';
  let listing = 0, viewing = 0, listPending = false, viewPending = false;
  function node(tag, text) { const item = document.createElement(tag); if (text !== undefined) item.textContent = text; return item; }
  function bytes(value) { return value < 1024 ? value + ' B' : (value / 1024).toFixed(1) + ' KiB'; }
  async function json(url) {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Error('Diagnostics unavailable');
    return response.json();
  }
  function select(log) {
    selected = log;
    lineOffset = 0; query = ''; $('log-search').value = '';
    $('log-title').textContent = log.filename;
    $('log-info').textContent = log.runnerName + ' · Runner-scoped archive; no verified execution association';
    $('log-output').textContent = 'Loading archived events…';
    $('log-download').href = '/api/logs/' + log.id + '/download';
    $('log-download').hidden = true;
    $('log-detail').showModal();
    void read(true);
  }
  function row(log) {
    const tr = node('tr');
    const action = node('td');
    const button = node('button', 'View');
    button.type = 'button'; button.className = 'jobs-details-button';
    button.setAttribute('aria-label', 'View ' + log.filename);
    button.addEventListener('click', () => select(log));
    action.append(button);
    tr.append(node('td', log.runnerName), node('td', log.filename),
      node('td', new Date(log.modified).toLocaleString()),
      node('td', bytes(log.bytes) + (log.truncated ? ' · limited' : '')), action);
    return tr;
  }
  async function refresh(force = false) {
    if (listPending && !force) return;
    const request = ++listing;
    listPending = true;
    try {
      const data = await json('/api/logs?' + new URLSearchParams({ runner, limit: pageSize, offset }));
      if (request !== listing) return;
      total = data.total;
      if (offset > 0 && offset >= total) { offset = Math.max(0, Math.floor((total - 1) / pageSize) * pageSize); return refresh(true); }
      const mode = data.collection.details ? 'Opt-in redacted details' : 'Safe event summaries';
      $('logs-health').textContent = mode + ' · Collection ' + data.collection.status +
        ' · Last complete poll: ' + (data.collection.lastSuccessfulPollAt ? new Date(data.collection.lastSuccessfulPollAt).toLocaleString() : '—') +
        ' · ' + bytes(data.archivedBytes) + ' archived' + (data.capacityLimited ? ' · Source record limit reached' : '');
      $('logs-rows').replaceChildren(...data.logs.map(row));
      $('logs-empty').hidden = data.logs.length > 0;
      $('logs-empty').textContent = data.collection.status === 'ok' ? 'No archived diagnostics match.' : 'No matching archive; collection may be incomplete.';
      $('logs-count').textContent = total ? (offset + 1) + '–' + (offset + data.logs.length) + ' of ' + total : '0 diagnostic files';
      $('logs-prev').disabled = offset === 0; $('logs-next').disabled = offset + pageSize >= total;
    } catch {
      if (request !== listing) return;
      $('logs-health').textContent = 'Diagnostic archive unavailable; retrying.';
      $('logs-rows').replaceChildren();
      $('logs-empty').hidden = true; $('logs-count').textContent = '';
      $('logs-prev').disabled = $('logs-next').disabled = true;
    } finally { if (request === listing) listPending = false; }
  }
  async function read(force = false) {
    if (!selected || !$('log-detail').open || (viewPending && !force)) return;
    const request = ++viewing;
    viewPending = true;
    try {
      const result = await json('/api/logs/' + selected.id + '?' + new URLSearchParams({ q: query, limit: lineSize, offset: lineOffset }));
      if (request !== viewing) return;
      lineTotal = result.total;
      if (lineOffset > 0 && lineOffset >= lineTotal) { lineOffset = Math.max(0, Math.floor((lineTotal - 1) / lineSize) * lineSize); return read(true); }
      $('log-output').textContent = result.lines.join('\n') || 'No matching safe events.';
      $('log-count').textContent = (lineTotal ? (lineOffset + 1) + '–' + (lineOffset + result.lines.length) + ' of ' + lineTotal : '0 events') +
        (result.truncated ? ' · Capture limit reached / source truncated' : '');
      $('log-prev').disabled = lineOffset === 0; $('log-next').disabled = lineOffset + lineSize >= lineTotal;
      $('log-download').hidden = false;
    } catch {
      if (request !== viewing) return;
      $('log-output').textContent = 'Archive no longer available or collection unavailable.';
      $('log-count').textContent = '';
      $('log-prev').disabled = $('log-next').disabled = true; $('log-download').hidden = true;
    } finally { if (request === viewing) viewPending = false; }
  }
  function filterRunner(id) {
    runner = id; offset = 0;
    $('logs-filter-label').textContent = id ? 'Runner: ' + id + ' · not job-specific' : 'All runners';
    $('logs-clear-runner').hidden = !id;
    $('logs-rows').replaceChildren();
    void refresh(true);
  }
  document.addEventListener('diagnostic-source', event => {
    if (/^[a-f0-9]{64}$/.test(event.detail?.id)) select(event.detail);
  });
  document.addEventListener('runner-diagnostics', event => {
    filterRunner(event.detail);
    $('diagnostic-panel').scrollIntoView({ block: 'start' });
  });
  $('logs-clear-runner').addEventListener('click', () => filterRunner(''));
  $('logs-refresh').addEventListener('click', () => { void refresh(true); void read(true); });
  $('logs-prev').addEventListener('click', () => { if (offset > 0) { offset -= pageSize; void refresh(true); } });
  $('logs-next').addEventListener('click', () => { if (offset + pageSize < total) { offset += pageSize; void refresh(true); } });
  $('log-search-form').addEventListener('submit', event => {
    event.preventDefault(); query = $('log-search').value.trim(); lineOffset = 0; void read(true);
  });
  $('log-prev').addEventListener('click', () => { if (lineOffset > 0) { lineOffset -= lineSize; void read(true); } });
  $('log-next').addEventListener('click', () => { if (lineOffset + lineSize < lineTotal) { lineOffset += lineSize; void read(true); } });
  $('log-close').addEventListener('click', () => $('log-detail').close());
  $('log-detail').addEventListener('close', () => { selected = null; viewing++; viewPending = false; });
  $('refresh').addEventListener('click', () => { void refresh(true); void read(true); });
  $('auto').addEventListener('change', () => { if ($('auto').checked) { void refresh(); void read(); } });
  setInterval(() => { if ($('auto').checked) { void refresh(); void read(); } }, 5000);
  void refresh();
})();
