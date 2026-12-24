(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  let request = 0;
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  function formatSeconds(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    const rounded = Math.round(value);
    if (rounded < 60) return rounded + 's';
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const seconds = rounded % 60;
    if (hours > 0) return hours + 'h ' + minutes + 'm';
    return minutes + 'm ' + seconds + 's';
  }
  function formatPair(stats) {
    if (!stats || stats.count === 0) return '—';
    return formatSeconds(stats.medianSeconds) + ' / ' + formatSeconds(stats.p95Seconds);
  }
  function meter(value, max, label, className) {
    const bar = node('progress', undefined, className || 'trend-meter');
    bar.max = max > 0 ? max : 100;
    bar.value = Math.max(0, Math.min(bar.max, value || 0));
    bar.setAttribute('aria-label', label);
    return bar;
  }
  function localRunnerRow(item) {
    const tr = node('tr');
    const name = node('td');
    name.append(node('div', item.runnerName, 'name'), node('span', item.runnerId, 'service'));
    const util = node('td', undefined, 'trends-bar-cell');
    util.append(node('span', item.utilizationPct.toFixed(1) + '% (' + formatSeconds(item.busySeconds) + ')', 'pid'),
      meter(item.utilizationPct, 100, item.runnerName + ' utilization'));
    const execs = node('td', item.executions + (item.active ? ' (' + item.active + ' active)' : ''), 'pid');
    tr.append(name, util, execs,
      node('td', formatSeconds(item.duration.avgSeconds), 'pid'),
      node('td', formatSeconds(item.duration.medianSeconds), 'pid'),
      node('td', formatSeconds(item.duration.p95Seconds), 'pid'));
    return tr;
  }
  function bucketRow(bucket, maxBusy) {
    const tr = node('tr');
    const busy = node('td', undefined, 'trends-bar-cell');
    busy.append(node('span', formatSeconds(bucket.busySeconds), 'pid'),
      meter(bucket.busySeconds, maxBusy, bucket.label + ' busy time'));
    tr.append(node('td', bucket.label, 'pid'), node('td', String(bucket.executions), 'pid'),
      busy, node('td', formatSeconds(bucket.avgDurationSeconds), 'pid'));
    return tr;
  }
  function outcomeRow(item, labelField) {
    const tr = node('tr');
    const rate = node('td', undefined, 'trends-bar-cell');
    const rateText = item.successRatePct !== null ? item.successRatePct.toFixed(1) + '%' : '—';
    rate.append(node('span', rateText, 'pid'),
      meter(item.successRatePct ?? 0, 100, item[labelField] + ' success rate', 'trend-meter success'));
    const detail = item.success + ' passed · ' + item.failure + ' failed' +
      (item.cancelled ? ' · ' + item.cancelled + ' cancelled' : '') +
      (item.other ? ' · ' + item.other + ' other' : '') +
      (item.inProgress ? ' · ' + item.inProgress + ' running' : '');
    tr.append(node('td', item[labelField], 'name'), rate, node('td', detail),
      node('td', formatSeconds(item.duration.avgSeconds), 'pid'),
      node('td', formatSeconds(item.duration.medianSeconds), 'pid'),
      node('td', formatSeconds(item.duration.p95Seconds), 'pid'));
    return tr;
  }
  function render(data) {
    const local = data.local;
    const gh = data.github;
    $('trends-local-total').textContent = String(local.totalExecutions);
    $('trends-local-active').textContent = local.activeExecutions + ' active · ' + local.exitedExecutions + ' exited';
    $('trends-local-duration').textContent = formatPair(local.duration);
    $('trends-gh-rate').textContent = gh.successRatePct !== null ? gh.successRatePct.toFixed(1) + '%' : '—';
    $('trends-gh-counts').textContent = !gh.configured ? 'GitHub enrichment not configured'
      : gh.completedJobs ? gh.success + ' passed / ' + gh.failure + ' failed (' + gh.completedJobs + ' completed)'
      : 'No completed GitHub jobs in window';
    $('trends-gh-duration').textContent = gh.configured ? formatPair(gh.duration) : '—';

    const statusParts = ['Window: ' + data.window, 'Local collection: ' + (local.collection?.status || 'unknown')];
    if (local.truncated) statusParts.push('Local execution scan reached capture limit; older rows omitted');
    if (gh.configured) {
      statusParts.push('GitHub: ' + gh.status + ' (' + gh.runsScanned + ' recent run(s) scanned)');
      if (gh.limited) statusParts.push('GitHub sample limited; outcomes reflect recent runs only');
    } else {
      statusParts.push('GitHub outcomes not configured (local trends active)');
    }
    $('trends-status').textContent = statusParts.join(' · ');

    $('trends-local-rows').replaceChildren(...local.runners.map(localRunnerRow));
    $('trends-local-table').hidden = !local.runners.length;
    $('trends-local-empty').hidden = !!local.runners.length;

    const activeBuckets = local.buckets.filter(b => b.executions > 0 || b.busySeconds > 0);
    const maxBusy = activeBuckets.reduce((m, b) => Math.max(m, b.busySeconds), 0) || 1;
    $('trends-buckets-rows').replaceChildren(...activeBuckets.map(b => bucketRow(b, maxBusy)));
    $('trends-buckets-wrap').hidden = !activeBuckets.length;

    $('trends-repo-rows').replaceChildren(...gh.repositories.map(item => outcomeRow(item, 'repository')));
    $('trends-repo-table').hidden = !gh.repositories.length;
    $('trends-gh-runner-rows').replaceChildren(...gh.runners.map(item => outcomeRow(item, 'localRunnerId')));
    $('trends-gh-runner-table').hidden = !gh.runners.length;
    const hasGhRows = gh.repositories.length > 0 || gh.runners.length > 0;
    $('trends-gh-empty').hidden = hasGhRows;
    $('trends-gh-empty').textContent = !gh.configured
      ? 'Optional GitHub enrichment is not configured. Local utilization and duration trends remain active.'
      : 'No GitHub-confirmed jobs in the selected window and filter.';
  }
  async function refresh() {
    const id = ++request;
    $('trends-refresh').disabled = true;
    const params = new URLSearchParams({
      window: $('trends-window').value || '7d',
      runner: ($('trends-runner').value || '').trim()
    });
    try {
      const response = await fetch('/api/trends?' + params, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error('Unavailable');
      const data = await response.json();
      if (request !== id) return;
      render(data);
    } catch {
      if (request !== id) return;
      $('trends-status').textContent = 'Trends unavailable; local monitoring remains active.';
      $('trends-local-rows').replaceChildren();
      $('trends-buckets-rows').replaceChildren();
      $('trends-repo-rows').replaceChildren();
      $('trends-gh-runner-rows').replaceChildren();
      $('trends-local-table').hidden = true;
      $('trends-buckets-wrap').hidden = true;
      $('trends-repo-table').hidden = true;
      $('trends-gh-runner-table').hidden = true;
    } finally {
      if (request === id) $('trends-refresh').disabled = false;
    }
  }
  $('trends-filter').addEventListener('submit', event => { event.preventDefault(); void refresh(); });
  $('trends-window').addEventListener('change', () => void refresh());
  $('trends-refresh').addEventListener('click', () => void refresh());
  $('refresh').addEventListener('click', () => void refresh());
  $('auto').addEventListener('change', () => { if ($('auto').checked) void refresh(); });
  setInterval(() => { if ($('auto').checked) void refresh(); }, 15000);
  void refresh();
})();
