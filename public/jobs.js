(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const pageSize = 25;
  let offset = 0, q = '', state = 'all', total = 0;
  let controller, requestId = 0;
  const labels = { observed_running: 'Last observed running', worker_exited: 'Worker exited' };
  const collectionLabels = { waiting: 'Waiting for first observation', ok: 'Collection healthy',
    partial: 'Partial observation — history may be stale', unavailable: 'Collection unavailable — history may be stale' };
  function node(tag, value, className) {
    const el = document.createElement(tag);
    if (value !== undefined) el.textContent = value;
    if (className) el.className = className;
    return el;
  }
  function time(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unknown';
  }
  function formatDuration(startIso, endIso, active) {
    const startMs = Date.parse(startIso || '');
    if (!Number.isFinite(startMs)) return '—';
    const endMs = endIso ? Date.parse(endIso) : (active ? Date.now() : NaN);
    if (!Number.isFinite(endMs)) return '—';
    const total = Math.max(0, Math.floor((endMs - startMs) / 1000));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (days > 0) return days + 'd ' + hours + 'h ' + minutes + 'm';
    if (hours > 0) return hours + 'h ' + minutes + 'm ' + seconds + 's';
    if (minutes > 0) return minutes + 'm ' + seconds + 's';
    return seconds + 's';
  }
  function jobDuration(job) {
    return formatDuration(job.processStartedAt || job.firstSeenAt, job.exitObservedAt, job.state === 'observed_running');
  }
  function statusLabel(job) { return labels[job.state] || 'Unknown'; }
  function detail(job) {
    $('job-detail-title').textContent = 'Execution #' + job.id;
    $('job-detail-observation').textContent =
      'Snapshot from the selected row. Refresh and reopen to check for new observations.';
    const fields = [
      ['Runner', job.runnerName], ['Runner identity', job.runnerId], ['Worker PID', job.pid],
      ['Observed state', statusLabel(job)], ['Duration', jobDuration(job)],
      ['Worker process created', time(job.processStartedAt)],
      ['First seen', time(job.firstSeenAt)], ['Last seen', time(job.lastSeenAt)],
      ['Exit observed', time(job.exitObservedAt)], ['GitHub conclusion', 'Unknown']
    ];
    $('job-detail-fields').replaceChildren(...fields.flatMap(([name, value]) =>
      [node('dt', name), node('dd', value ?? 'Unknown')]));
    $('job-detail').showModal();
  }
  function row(job) {
    const tr = node('tr');
    const name = node('td');
    name.append(node('div', job.runnerName, 'name'), node('span', 'Execution #' + job.id, 'service'));
    const badge = node('td');
    badge.append(node('span', statusLabel(job), 'badge ' +
      (job.state === 'observed_running' ? 'observed-running' : job.state === 'worker_exited' ? 'worker-exited' : 'unknown')));
    const action = node('td');
    const button = node('button', 'Details', 'jobs-details-button');
    button.type = 'button';
    button.setAttribute('aria-label', 'Details for execution ' + job.id);
    button.addEventListener('click', () => detail(job));
    action.append(button);
    tr.append(name, badge, node('td', job.pid, 'pid'), node('td', time(job.processStartedAt || job.firstSeenAt)),
      node('td', jobDuration(job), 'pid'), action);
    return tr;
  }
  function renderCollection(collection, activeTotal) {
    const label = collectionLabels[collection.status] || 'Collection state unknown';
    const last = collection.lastSuccessfulPollAt;
    const lastTime = Date.parse(last);
    const stale = collection.status === 'ok' && (!Number.isFinite(lastTime) || Date.now() - lastTime > 20000);
    $('jobs-collection').textContent = (stale ? 'Collection delayed — history may be stale' : label)
      + ' · Last complete observation: ' + time(last);
    $('jobs-active').textContent = collection.status === 'waiting'
      ? 'Waiting for observations' : activeTotal + ' last observed running';
    $('jobs-active').className = 'badge ' + (collection.status === 'ok' && !stale ? 'observed-running' : 'unknown');
  }
  function render(data) {
    total = data.total;
    renderCollection(data.collection, data.activeTotal);
    $('jobs-rows').replaceChildren(...data.jobs.map(row));
    $('jobs-empty').hidden = data.jobs.length > 0;
    $('jobs-empty').textContent = data.collection.status === 'waiting'
      ? 'Waiting for the first collection.' : data.collection.status !== 'ok'
        ? 'No matching records; collection is incomplete.' : 'No matching executions.';
    $('jobs-count').textContent = total ? (offset + 1) + '–' + (offset + data.jobs.length) + ' of ' + total : '0 executions';
    $('jobs-prev').disabled = offset === 0;
    $('jobs-next').disabled = offset + pageSize >= total;
  }
  function unavailable() {
    // Do not display previous rows as though they match the latest filter.
    $('jobs-collection').textContent = 'Unable to load job history. Refresh to retry.';
    $('jobs-active').textContent = 'History unavailable';
    $('jobs-active').className = 'badge unknown';
    $('jobs-rows').replaceChildren();
    $('jobs-empty').hidden = false;
    $('jobs-empty').textContent = 'Job history unavailable.';
    $('jobs-count').textContent = 'No current results';
    $('jobs-prev').disabled = offset === 0;
    $('jobs-next').disabled = true;
  }
  async function refreshJobs(replace = false) {
    if (controller && !replace) return;
    if (controller) controller.abort();
    const current = new AbortController();
    controller = current;
    const id = ++requestId;
    if (replace) {
      $('jobs-count').textContent = 'Updating…';
      $('jobs-prev').disabled = true;
      $('jobs-next').disabled = true;
      $('jobs-rows').replaceChildren();
      $('jobs-empty').hidden = true;
    }
    try {
      const query = new URLSearchParams({ limit: pageSize, offset, q, state });
      const response = await fetch('/api/jobs?' + query, {
        cache: 'no-store', signal: AbortSignal.any([current.signal, AbortSignal.timeout(10000)])
      });
      if (!response.ok) throw Error('History unavailable');
      const data = await response.json();
      if (id !== requestId) return;
      // Active rows can exit while the user is on a later page.
      if (offset > 0 && offset >= data.total) {
        offset = Math.max(0, Math.floor((data.total - 1) / pageSize) * pageSize);
        return refreshJobs(true);
      }
      render(data);
    } catch {
      if (id === requestId) unavailable();
    } finally {
      if (id === requestId) controller = undefined;
    }
  }
  function applyFilters() {
    q = $('jobs-search').value.trim();
    state = $('jobs-state').value;
    offset = 0;
    void refreshJobs(true);
  }
  $('job-detail-close').addEventListener('click', () => $('job-detail').close());
  $('jobs-filter').addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
  $('jobs-state').addEventListener('change', applyFilters);
  $('jobs-prev').addEventListener('click', () => {
    if (offset > 0) { offset = Math.max(0, offset - pageSize); void refreshJobs(true); }
  });
  $('jobs-next').addEventListener('click', () => {
    if (offset + pageSize < total) { offset += pageSize; void refreshJobs(true); }
  });
  $('refresh').addEventListener('click', () => { void refreshJobs(true); });
  $('auto').addEventListener('change', () => { if ($('auto').checked) void refreshJobs(); });
  setInterval(() => { if ($('auto').checked) void refreshJobs(); }, 5000);
  void refreshJobs();
})();
