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
function elapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return days + 'd ' + hours + 'h ' + minutes + 'm';
  if (hours > 0) return hours + 'h ' + minutes + 'm ' + seconds + 's';
  if (minutes > 0) return minutes + 'm ' + seconds + 's';
  return seconds + 's';
}
function timestamp(value) {
  if (!value) return '—';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : '—';
}
function tickTimers() {
  const now = Date.now();
  for (const timer of liveTimers) {
    timer.node.textContent = timer.prefix + elapsed(now - timer.startMs);
  }
}
function gib(bytes) { return (bytes / 1073741824).toFixed(1); }
function render(data) {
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
    const started = element('td');
    const listenerStartMs = runner.listenerStartedAt ? Date.parse(runner.listenerStartedAt) : NaN;
    const workerStartMs = runner.workerStartedAt ? Date.parse(runner.workerStartedAt) : NaN;
    started.append(element('div', Number.isFinite(listenerStartMs) ? timestamp(runner.listenerStartedAt) : '—'));
    if (Number.isFinite(workerStartMs)) {
      started.append(element('span', 'Job: ' + timestamp(runner.workerStartedAt), 'service'));
    }
    const dur = element('td', undefined, 'pid');
    if (Number.isFinite(listenerStartMs)) {
      const upNode = element('div', elapsed(now - listenerStartMs));
      liveTimers.push({ node: upNode, startMs: listenerStartMs, prefix: '' });
      dur.append(upNode);
    } else {
      dur.append(element('div', '—'));
    }
    if (Number.isFinite(workerStartMs)) {
      const jobNode = element('span', 'Job: ' + elapsed(now - workerStartMs), 'service');
      liveTimers.push({ node: jobNode, startMs: workerStartMs, prefix: 'Job: ' });
      dur.append(jobNode);
    }
    row.append(name, badge, service, started, dur, element('td', runner.listenerPids.join(', ') || '—', 'pid'),
      element('td', runner.workerPids.join(', ') || '—', 'pid'));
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
