(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  let pending = false;
  let liveTimers = [], detailTimers = [];
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const fmt = () => globalThis.DashboardFormat;
  const time = value => fmt().formatDateTime(value);
  const dur = (start, end, active) => fmt().formatDuration(start, end, active);
  const result = job => job.conclusion || job.status || 'unknown';
  const badge = job => node('span', result(job), 'badge ' + (job.conclusion === 'success' ? 'listening'
    : job.conclusion === 'failure' ? 'stopped' : job.status === 'in_progress' ? 'busy' : 'unknown'));
  function tickTimers() {
    const f = fmt();
    if (!f) return;
    const now = Date.now();
    for (const timer of liveTimers) timer.node.textContent = f.formatElapsed(now - timer.startMs);
    for (const timer of detailTimers) timer.node.textContent = f.formatElapsed(now - timer.startMs);
  }
  function detail(job) {
    detailTimers = [];
    $('github-detail-title').textContent = job.jobName || 'Workflow job';
    const isRunning = job.status === 'in_progress' && !job.completedAt;
    const fields = [['Repository', job.repository], ['Workflow', job.workflow], ['Run / attempt', job.runId + ' / ' + job.attempt],
      ['Job ID', job.jobId], ['Local mapping', job.localRunnerId], ['GitHub runner', job.runnerName + ' (#' + job.githubRunnerId + ')'],
      ['Branch / ref', job.branch], ['Commit', job.commit], ['Pull requests', job.pullRequests.join(', ')],
      ['GitHub status', job.status], ['GitHub conclusion', job.conclusion || 'Not completed / unknown'],
      ['Started', time(job.startedAt)],
      ['Duration', dur(job.startedAt, job.completedAt, isRunning)]];
    const fieldNodes = [];
    for (const [name, value] of fields) {
      const dd = node('dd', value || '—');
      if (name === 'Duration' && isRunning) {
        const startMs = Date.parse(job.startedAt || '');
        if (Number.isFinite(startMs)) detailTimers.push({ node: dd, startMs });
      }
      fieldNodes.push(node('dt', name), dd);
    }
    $('github-fields').replaceChildren(...fieldNodes);
    $('github-link').href = 'https://github.com/' + job.repository + '/actions/runs/' + job.runId + '/job/' + job.jobId;
    $('github-steps').replaceChildren(...job.steps.map(step => {
      const row = node('div', undefined, 'github-step');
      const meta = node('span', undefined, 'github-step-meta');
      const stepRunning = step.status === 'in_progress' && !step.completedAt;
      const stepDur = node('span', dur(step.startedAt, step.completedAt, stepRunning),
        'pid ' + (stepRunning ? 'duration-active' : 'muted'));
      if (stepRunning) {
        const startMs = Date.parse(step.startedAt || '');
        if (Number.isFinite(startMs)) detailTimers.push({ node: stepDur, startMs });
      }
      meta.append(stepDur, badge(step));
      row.append(node('span', step.number + '. ' + step.name), meta);
      return row;
    }), ...(job.stepsLimited ? [node('p', 'Step list limited to 200.', 'muted')] : []),
    ...(!job.steps.length ? [node('p', 'No step metadata available.', 'muted')] : []));
    $('github-detail').showModal();
  }
  function row(job) {
    const tr = node('tr');
    const label = node('td'), outcome = node('td'), action = node('td');
    label.append(node('div', job.jobName, 'name'), node('span', job.repository + ' · ' + job.workflow, 'service'));
    outcome.append(badge(job));
    const isRunning = job.status === 'in_progress' && !job.completedAt;
    const durCell = node('td', dur(job.startedAt, job.completedAt, isRunning), 'pid' + (isRunning ? ' duration-active' : ''));
    if (isRunning) {
      const startMs = Date.parse(job.startedAt || '');
      if (Number.isFinite(startMs)) liveTimers.push({ node: durCell, startMs });
    }
    const button = node('button', 'Details', 'jobs-details-button');
    button.type = 'button'; button.addEventListener('click', () => detail(job)); action.append(button);
    tr.append(label, node('td', job.localRunnerId), outcome, node('td', time(job.startedAt), 'nowrap'), durCell, action);
    return tr;
  }
  async function refresh(force = false) {
    if (pending) return;
    pending = true;
    try {
      const url = force ? '/api/github/jobs?refresh=1' : '/api/github/jobs';
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw Error('Unavailable');
      const data = await response.json();
      const descriptions = { disabled: 'Not configured. Local monitoring remains active. See README for optional configuration.',
        'configuration-error': 'Configuration invalid. Check the private github.json file and restart.',
        waiting: 'Waiting for the initial GitHub observation.',
        partial: 'Partial GitHub metadata' + (data.lastError ? ' (' + data.lastError + ')' : '') + '.',
        unavailable: 'GitHub query unavailable' + (data.lastError ? ' (' + data.lastError + ')' : '') + '; any displayed metadata is from the last successful poll.',
        'rate-limited': 'GitHub rate limit reached; displaying the last successful poll.',
        ok: 'GitHub metadata received.' };
      $('github-status').textContent = (descriptions[data.status] || 'Unknown') +
        (data.observedAt ? ' · Last complete query: ' + time(data.observedAt) : '') +
        (data.configured ? ' · ' + data.runsScanned + ' recent run(s) scanned, latest attempt only' : '') +
        (data.limited ? ' · Sample limited; older runs or jobs may be missing' : '') +
        (data.nextAllowedAt ? ' · Requests paused until ' + time(data.nextAllowedAt) : '');
      liveTimers = [];
      $('github-rows').replaceChildren(...data.jobs.map(row));
      $('github-table').hidden = !data.jobs.length;
      $('github-empty').hidden = !!data.jobs.length || !data.configured;
      $('github-empty').textContent = 'No mapped jobs in the available sample. This is not proof that no jobs ran.';
    } catch {
      liveTimers = [];
      $('github-status').textContent = 'GitHub enrichment unavailable. Local monitoring remains active.';
      $('github-rows').replaceChildren(); $('github-table').hidden = true; $('github-empty').hidden = true;
    } finally { pending = false; }
  }
  $('github-close').addEventListener('click', () => { detailTimers = []; $('github-detail').close(); });
  $('github-detail').addEventListener('close', () => { detailTimers = []; });
  $('github-refresh').addEventListener('click', () => void refresh(true));
  $('refresh').addEventListener('click', () => void refresh(false));
  $('auto').addEventListener('change', () => { if ($('auto').checked) void refresh(false); });
  setInterval(() => { if ($('auto').checked) void refresh(false); }, 15000);
  setInterval(tickTimers, 1000);
  void refresh(false);
})();
