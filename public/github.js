(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  let pending = false;
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const time = value => value ? new Date(value).toLocaleString() : '—';
  function formatDuration(startIso, endIso, active = false) {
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
  const result = job => job.conclusion || job.status || 'unknown';
  const badge = job => node('span', result(job), 'badge ' + (job.conclusion === 'success' ? 'listening'
    : job.conclusion === 'failure' ? 'stopped' : job.status === 'in_progress' ? 'busy' : 'unknown'));
  function detail(job) {
    $('github-detail-title').textContent = job.jobName || 'Workflow job';
    const fields = [['Repository', job.repository], ['Workflow', job.workflow], ['Run / attempt', job.runId + ' / ' + job.attempt],
      ['Job ID', job.jobId], ['Local mapping', job.localRunnerId], ['GitHub runner', job.runnerName + ' (#' + job.githubRunnerId + ')'],
      ['Branch / ref', job.branch], ['Commit', job.commit], ['Pull requests', job.pullRequests.join(', ')],
      ['GitHub status', job.status], ['GitHub conclusion', job.conclusion || 'Not completed / unknown'],
      ['Started', time(job.startedAt)], ['Completed', time(job.completedAt)],
      ['Duration', formatDuration(job.startedAt, job.completedAt, job.status === 'in_progress')]];
    $('github-fields').replaceChildren(...fields.flatMap(([name, value]) => [node('dt', name), node('dd', value || '—')]));
    $('github-link').href = 'https://github.com/' + job.repository + '/actions/runs/' + job.runId + '/job/' + job.jobId;
    $('github-steps').replaceChildren(...job.steps.map(step => {
      const row = node('div', undefined, 'github-step');
      const meta = node('span', undefined, 'github-step-meta');
      meta.append(node('span', formatDuration(step.startedAt, step.completedAt, step.status === 'in_progress'), 'pid muted'), badge(step));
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
    const button = node('button', 'Details', 'jobs-details-button');
    button.type = 'button'; button.addEventListener('click', () => detail(job)); action.append(button);
    tr.append(label, node('td', job.localRunnerId), outcome, node('td', time(job.startedAt)),
      node('td', formatDuration(job.startedAt, job.completedAt, job.status === 'in_progress'), 'pid'), action);
    return tr;
  }
  async function refresh() {
    if (pending) return;
    pending = true;
    try {
      const response = await fetch('/api/github/jobs', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error('Unavailable');
      const data = await response.json();
      const descriptions = { disabled: 'Not configured. Local monitoring remains active. See README for optional configuration.',
        'configuration-error': 'Configuration invalid. Check the private github.json file and restart.',
        waiting: 'Waiting for the initial GitHub observation.',
        unavailable: 'GitHub query unavailable; any displayed metadata is from the last successful poll.',
        'rate-limited': 'GitHub rate limit reached; displaying the last successful poll.',
        ok: 'GitHub metadata received.' };
      $('github-status').textContent = (descriptions[data.status] || 'Unknown') +
        (data.observedAt ? ' · Last complete query: ' + time(data.observedAt) : '') +
        (data.configured ? ' · ' + data.runsScanned + ' recent run(s) scanned, latest attempt only' : '') +
        (data.limited ? ' · Sample limited; older runs or jobs may be missing' : '') +
        (data.nextAllowedAt ? ' · Requests paused until ' + time(data.nextAllowedAt) : '');
      $('github-rows').replaceChildren(...data.jobs.map(row));
      $('github-table').hidden = !data.jobs.length;
      $('github-empty').hidden = !!data.jobs.length || !data.configured;
      $('github-empty').textContent = 'No mapped jobs in the available sample. This is not proof that no jobs ran.';
    } catch {
      $('github-status').textContent = 'GitHub enrichment unavailable. Local monitoring remains active.';
      $('github-rows').replaceChildren(); $('github-table').hidden = true; $('github-empty').hidden = true;
    } finally { pending = false; }
  }
  $('github-close').addEventListener('click', () => $('github-detail').close());
  $('github-refresh').addEventListener('click', refresh);
  $('refresh').addEventListener('click', refresh);
  $('auto').addEventListener('change', () => { if ($('auto').checked) void refresh(); });
  setInterval(() => { if ($('auto').checked) void refresh(); }, 15000);
  void refresh();
})();
