const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
const labels = { busy: 'Worker active', listening: 'Listening', stopped: 'Stopped',
  starting: 'Starting / no listener', attention: 'Needs attention', unknown: 'Unknown' };
let pending = false;
let liveTimers = [];
function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}
function duration(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds % 86400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return (days ? days + 'd ' : '') + hours + 'h ' + minutes + 'm';
}
function tickTimers() {
  const fmt = globalThis.DashboardFormat;
  if (!fmt) return;
  const now = Date.now();
  for (const timer of liveTimers) {
    timer.node.textContent = timer.prefix + fmt.formatElapsed(now - timer.startMs, { includeSecondsWithDays: timer.includeSeconds });
  }
}
function gib(bytes) { return (bytes / 1073741824).toFixed(1); }
function render(data) {
  const fmt = globalThis.DashboardFormat;
  text('host-name', data.hostname);
  text('host-detail', data.platform + ' · ' + data.logicalCpus + ' logical CPUs');
  text('uptime', duration(data.uptimeSeconds));
  text('memory', gib(data.memory.used) + ' / ' + gib(data.memory.total) + ' GiB');
  $('memory-bar').value = 100 * data.memory.used / data.memory.total;
  const runners = data.runners;
  const listening = runners.filter(r => r.status === 'listening').length;
  const busy = runners.filter(r => r.status === 'busy').length;
  text('total', runners.length); text('listening', listening); text('busy', busy); text('other', runners.length - listening - busy);
  liveTimers = [];
  const now = Date.now();
  const rows = runners.map(runner => {
    const row = element('tr');
    const name = element('td');
    name.append(element('div', runner.name, 'name'), element('span', runner.service || 'Manual process', 'service'));
    const badge = element('td');
    const status = Object.hasOwn(labels, runner.status) ? runner.status : 'unknown';
    badge.append(element('span', labels[status], 'badge ' + status));
    const service = element('td', runner.state);
    if (runner.detail) service.append(element('span', runner.detail, 'service'));
    const started = element('td', undefined, 'nowrap');
    const dur = element('td', undefined, 'pid');
    const listenerStartMs = runner.listenerStartedAt ? Date.parse(runner.listenerStartedAt) : NaN;
    const workerStartMs = runner.workerStartedAt ? Date.parse(runner.workerStartedAt) : NaN;
    if (Number.isFinite(workerStartMs)) {
      started.append(element('div', fmt.formatDateTime(runner.workerStartedAt)));
      if (Number.isFinite(listenerStartMs)) {
        started.append(element('span', 'Up: ' + fmt.formatDateTime(runner.listenerStartedAt), 'service'));
      }
      const jobNode = element('div', fmt.formatElapsed(now - workerStartMs, { includeSecondsWithDays: true }), 'duration-active');
      liveTimers.push({ node: jobNode, startMs: workerStartMs, prefix: '', includeSeconds: true });
      dur.append(jobNode);
      if (Number.isFinite(listenerStartMs)) {
        const upNode = element('span', 'Up: ' + fmt.formatElapsed(now - listenerStartMs), 'service');
        liveTimers.push({ node: upNode, startMs: listenerStartMs, prefix: 'Up: ', includeSeconds: false });
        dur.append(upNode);
      }
    } else if (Number.isFinite(listenerStartMs)) {
      started.append(element('div', fmt.formatDateTime(runner.listenerStartedAt)));
      const upNode = element('div', fmt.formatElapsed(now - listenerStartMs, { includeSecondsWithDays: true }));
      liveTimers.push({ node: upNode, startMs: listenerStartMs, prefix: '', includeSeconds: true });
      dur.append(upNode);
    } else {
      started.append(element('div', '—'));
      dur.append(element('div', '—'));
    }
    const pids = element('td', undefined, 'pid');
    if (runner.listenerPids.length || runner.workerPids.length) {
      pids.append(element('div', runner.listenerPids.length ? 'L: ' + runner.listenerPids.join(', ') : 'L: —'));
      if (runner.workerPids.length) {
        pids.append(element('span', 'W: ' + runner.workerPids.join(', '), 'service'));
      }
    } else {
      pids.append(element('div', '—'));
    }
    row.append(name, badge, service, started, dur, pids);
    return row;
  });
  $('rows').replaceChildren(...rows);
  $('empty').hidden = runners.length > 0;
  $('warnings').replaceChildren(...data.warnings.map(warning => element('p', warning)));
  $('warnings').hidden = data.warnings.length === 0;
  text('timing', 'Last observed: ' + new Date(data.observedAt).toLocaleTimeString());
  text('connection', data.warnings.length ? '● Partial data' : '● Live');
  $('connection').className = 'connection ' + (data.warnings.length ? '' : 'live');
}
async function refreshBuildInfo() {
  const stamp = $('build-stamp');
  try {
    const response = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Build information unavailable');
    const { version, commit } = await response.json();
    if (typeof version !== 'string' || !version) throw new Error('Missing application version');
    const knownCommit = typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit);
    stamp.textContent = 'v' + version + ' · ' + (knownCommit ? commit.slice(0, 12) : 'Commit unavailable');
    stamp.title = knownCommit ? 'Running commit: ' + commit : 'No deployment commit supplied';
  } catch {
    stamp.textContent = 'Build version unavailable';
    stamp.title = '';
  }
}
async function refresh() {
  if (pending) return;
  pending = true; $('refresh').disabled = true;
  const buildInfo = refreshBuildInfo();
  try {
    const response = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Status unavailable');
    render(await response.json());
  } catch {
    text('connection', '● Disconnected');
    $('connection').className = 'connection error';
    text('timing', 'Unable to refresh; previous values may be stale.');
  } finally { await buildInfo; pending = false; $('refresh').disabled = false; }
}
$('refresh').addEventListener('click', refresh);
$('auto').addEventListener('change', () => { if ($('auto').checked) refresh(); });
setInterval(() => { if ($('auto').checked) refresh(); }, 5000);
setInterval(tickTimers, 1000);
refresh();
