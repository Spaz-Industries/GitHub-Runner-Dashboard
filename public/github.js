(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  let pending = false, selected = null, request = 0;
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const time = value => value ? new Date(value).toLocaleString() : '—';
  const result = job => job.conclusion || job.status || 'unknown';
  const badge = job => node('span', result(job), 'badge ' + (job.conclusion === 'success' ? 'listening'
    : job.conclusion === 'failure' ? 'stopped' : job.status === 'in_progress' ? 'busy' : 'unknown'));
  function detail(job) {
    selected = job; request++;
    $('github-detail-title').textContent = job.jobName || 'Workflow job';
    const fields = [['Repository', job.repository], ['Workflow', job.workflow], ['Run / attempt', job.runId + ' / ' + job.attempt],
      ['Job ID', job.jobId], ['Local mapping', job.localRunnerId], ['GitHub runner', job.runnerName + ' (#' + job.githubRunnerId + ')'],
      ['Branch / ref', job.branch], ['Commit', job.commit], ['Pull requests', job.pullRequests.join(', ')],
      ['GitHub status', job.status], ['GitHub conclusion', job.conclusion || 'Not completed / unknown'],
      ['Started', time(job.startedAt)], ['Completed', time(job.completedAt)]];
    $('github-fields').replaceChildren(...fields.flatMap(([name, value]) => [node('dt', name), node('dd', value || '—')]));
    $('github-link').href = 'https://github.com/' + job.repository + '/actions/runs/' + job.runId + '/job/' + job.jobId;
    $('github-steps').replaceChildren(...job.steps.map(step => {
      const row = node('div', undefined, 'github-step');
      row.append(node('span', step.number + '. ' + step.name), badge(step));
      return row;
    }), ...(job.stepsLimited ? [node('p', 'Step list limited to 200.', 'muted')] : []),
    ...(!job.steps.length ? [node('p', 'No step metadata available.', 'muted')] : []));
    $('github-analyze').disabled = job.status !== 'completed';
    $('github-analysis-status').textContent = job.status === 'completed' ? '' : 'Log analysis is available after completion.';
    $('github-findings').replaceChildren();
    $('github-detail').showModal();
  }
  function row(job) {
    const tr = node('tr');
    const label = node('td'), outcome = node('td'), action = node('td');
    label.append(node('div', job.jobName, 'name'), node('span', job.repository + ' · ' + job.workflow, 'service'));
    outcome.append(badge(job));
    const button = node('button', 'Details', 'jobs-details-button');
    button.type = 'button'; button.addEventListener('click', () => detail(job)); action.append(button);
    tr.append(label, node('td', job.localRunnerId), outcome, node('td', time(job.startedAt)), action);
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
  async function analyze() {
    if (!selected || selected.status !== 'completed') return;
    const id = ++request;
    $('github-analyze').disabled = true;
    $('github-analysis-status').textContent = 'Analyzing workflow console…';
    $('github-findings').replaceChildren();
    try {
      const response = await fetch('/api/github/diagnose?' + new URLSearchParams({ job: selected.key }), { cache: 'no-store', signal: AbortSignal.timeout(40000) });
      if (!response.ok) throw Error('Unavailable');
      const data = await response.json();
      if (request !== id) return;
      if (data.status !== 'ok') {
        $('github-analysis-status').textContent = data.status === 'busy' ? 'Analysis busy or cooling down. Try again shortly.'
          : data.status === 'rate-limited' ? 'GitHub rate limit reached. Try after the reset.'
          : 'Log unavailable; open the job in GitHub for more information.';
        return;
      }
      $('github-analysis-status').textContent = data.errorAnnotations + ' error annotation(s)' +
        (data.truncated ? ' · First 2 MiB only; output truncated' : '') +
        (!data.findings.length ? ' · No recognized signatures; inspect GitHub for the actual cause.' : '');
      $('github-findings').replaceChildren(...data.findings.map(finding => {
        const card = node('article', undefined, 'insight');
        card.append(node('span', finding.confidence === 'observed' ? 'Annotated signal' : 'Needs investigation', 'badge attention'),
          node('h3', finding.title), node('p', finding.count + ' matching line(s)', 'muted'),
          node('p', finding.evidence), node('h4', 'Recommended action'), node('p', finding.action));
        return card;
      }));
    } catch {
      if (request === id) $('github-analysis-status').textContent = 'Unable to analyze this log. Open the job in GitHub.';
    } finally { if (request === id) $('github-analyze').disabled = false; }
  }
  $('github-close').addEventListener('click', () => $('github-detail').close());
  $('github-detail').addEventListener('close', () => { selected = null; request++; });
  $('github-analyze').addEventListener('click', analyze);
  $('github-refresh').addEventListener('click', refresh);
  $('refresh').addEventListener('click', refresh);
  $('auto').addEventListener('change', () => { if ($('auto').checked) void refresh(); });
  setInterval(() => { if ($('auto').checked) void refresh(); }, 15000);
  void refresh();
})();
