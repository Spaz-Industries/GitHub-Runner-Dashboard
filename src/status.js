import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { readlink } from 'node:fs/promises';

const exec = promisify(execFile);
const options = { timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
const PREFIX = 'actions.runner.';

export function parseSystemdList(text) {
  return text.split(/\r?\n/).map(line => line.trim().split(/\s+/)[0])
    .filter(name => name.startsWith(PREFIX) && name.endsWith('.service'));
}

export function parseSystemdService(text, name) {
  const fields = Object.fromEntries(text.split(/\r?\n/).filter(line => line.includes('='))
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { name, state: fields.ActiveState ?? 'unknown', detail: fields.SubState ?? '',
    pid: Number(fields.MainPID) || 0 };
}

export function parsePs(text) {
  return text.split(/\r?\n/).flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.+))?$/);
    if (!match) return [];
    const process = { pid: Number(match[1]), ppid: Number(match[2]), name: match[3] };
    // ps is run in the C locale and UTC. Missing/invalid start time is not an identity.
    if (match[4]) {
      const time = Date.parse(match[4] + ' UTC');
      if (Number.isFinite(time)) process.startedAt = new Date(time).toISOString();
    }
    return [process];
  });
}

function isRunnerProcess(process, kind) {
  return process.name.toLowerCase().replace(/\.exe$/, '') === 'runner.' + kind;
}

function belongsTo(process, root, byPid) {
  if (!root) return false;
  const seen = new Set();
  let pid = process.pid;
  while (pid && !seen.has(pid)) {
    if (pid === root) return true;
    seen.add(pid);
    pid = byPid.get(pid)?.ppid;
  }
  return false;
}

function runnerName(service) {
  const name = service.replace(/^actions\.runner\./, '').replace(/\.service$/, '');
  const separator = name.indexOf('.');
  return separator >= 0 ? name.slice(separator + 1) : name;
}

export function classifyRunners(services, processes, processAvailable = true) {
  const byPid = new Map(processes.map(process => [process.pid, process]));
  const listeners = processes.filter(process => isRunnerProcess(process, 'listener'));
  const workers = processes.filter(process => isRunnerProcess(process, 'worker'));
  const matched = new Set();
  const runners = services.map(service => {
    const localListeners = listeners.filter(process => belongsTo(process, service.pid, byPid));
    const localWorkers = workers.filter(process => belongsTo(process, service.pid, byPid));
    localListeners.forEach(process => matched.add(process.pid));
    const state = service.state.toLowerCase();
    let status = 'unknown';
    if (['stopped', 'inactive'].includes(state)) status = 'stopped';
    else if (['failed', 'deactivating', 'stop pending', 'paused', 'pause pending'].includes(state)) status = 'attention';
    else if (['running', 'active'].includes(state)) {
      if (!processAvailable) status = 'unknown';
      else if (localWorkers.length) status = 'busy';
      else if (localListeners.length) status = 'listening';
      else status = 'starting';
    } else if (['start pending', 'activating', 'continue pending'].includes(state)) status = 'starting';
    return { id: service.name, name: runnerName(service.name), service: service.name,
      state: service.state, detail: service.detail, servicePid: service.pid || null,
      listenerPids: localListeners.map(p => p.pid), workerPids: localWorkers.map(p => p.pid), status };
  });
  // A manually launched runner is not necessarily installed as a service.
  for (const listener of listeners.filter(process => !matched.has(process.pid))) {
    const active = workers.filter(process => belongsTo(process, listener.pid, byPid));
    runners.push({ id: 'listener-' + listener.pid, name: 'Manual listener ' + listener.pid,
      service: null, state: 'process only', detail: 'No matching runner service',
      servicePid: null, listenerPids: [listener.pid], workerPids: active.map(p => p.pid),
      status: active.length ? 'busy' : 'listening' });
  }
  return runners.sort((a, b) => a.name.localeCompare(b.name));
}

async function linuxSnapshot() {
  const warnings = [];
  const result = await Promise.allSettled([
    exec('systemctl', ['list-unit-files', '--type=service', '--no-legend', '--no-pager', '--plain', 'actions.runner.*.service'], options),
    exec('systemctl', ['list-units', '--type=service', '--all', '--no-legend', '--no-pager', '--plain', 'actions.runner.*.service'], options),
    exec('ps', ['-eo', 'pid=,ppid=,comm=,lstart='], { ...options, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
  ]);
  const services = [];
  const names = new Set(result.slice(0, 2).flatMap(r => r.status === 'fulfilled' ? parseSystemdList(r.value.stdout) : []));
  if (result[0].status === 'rejected' && result[1].status === 'rejected') {
    warnings.push('Systemd service discovery unavailable. Process-only detection may omit stopped runners.');
  } else if (result.slice(0, 2).some(r => r.status === 'rejected')) {
    warnings.push('Systemd service discovery is partial; stopped services may be missing.');
  }
  // Group calls to avoid launching an unbounded number of subprocesses.
  const batches = [...names];
  for (let i = 0; i < batches.length; i += 8) {
    const items = await Promise.all(batches.slice(i, i + 8).map(async name => {
      try {
        const { stdout } = await exec('systemctl', ['show', '--property=ActiveState,SubState,MainPID', '--', name], options);
        return parseSystemdService(stdout, name);
      } catch {
        warnings.push('Could not query service ' + name);
        return { name, pid: 0, state: 'unknown', detail: 'Service query unavailable' };
      }
    }));
    services.push(...items);
  }
  const processAvailable = result[2].status === 'fulfilled';
  if (!processAvailable) warnings.push('Process discovery unavailable; active job state is unknown.');
  const processes = processAvailable ? parsePs(result[2].value.stdout) : [];
  await Promise.all(processes.filter(p => isRunnerProcess(p, 'listener')).slice(0, 64).map(async p => {
    try { p.executable = await readlink('/proc/' + p.pid + '/exe'); } catch { /* unavailable */ }
  }));
  return { services, processes, processAvailable, warnings };
}

const powershell = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$services = @(); $processes = @(); $warnings = @(); $processAvailable = $true',
  'try { $services = @(Get-CimInstance Win32_Service -Filter "Name LIKE \'actions.runner.%\'" | ForEach-Object { @{ name = $_.Name; state = $_.State; detail = $_.StartMode; pid = [int]$_.ProcessId } }) } catch { $warnings += "Windows service query failed." }',
  'try { $processes = @(Get-CimInstance Win32_Process | ForEach-Object { @{ name = $_.Name; pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; executable = $(if ($_.Name -eq \'Runner.Listener.exe\') { $_.ExecutablePath } else { $null }); startedAt = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString("o") } else { $null }) } }) } catch { $warnings += "Windows process query failed."; $processAvailable = $false }',
  '@{ services = $services; processes = $processes; warnings = $warnings; processAvailable = $processAvailable } | ConvertTo-Json -Depth 4 -Compress'
].join('; ');

async function windowsSnapshot() {
  try {
    const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', powershell], { ...options, timeout: 12000 });
    const value = JSON.parse(stdout.trim().replace(/^\uFEFF/, ''));
    return { ...value, services: (value.services || []).filter(service => service.name.startsWith(PREFIX)),
      processes: value.processes || [], warnings: value.warnings || [] };
  } catch {
    return { services: [], processes: [], processAvailable: false,
      warnings: ['Windows service/process discovery failed. Ensure Windows PowerShell and CIM are available.'] };
  }
}

export function diagnosticRoots(processes, runners, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const candidates = new Map();
  for (const listener of processes.filter(p => isRunnerProcess(p, 'listener'))) {
    if (typeof listener.executable !== 'string' || !paths.isAbsolute(listener.executable) ||
        !/^Runner\.Listener(?:\.exe)?$/i.test(paths.basename(listener.executable))) continue;
    const bin = paths.dirname(listener.executable);
    if (!/^bin(?:\.[0-9]+(?:\.[0-9]+)*)?$/i.test(paths.basename(bin))) continue;
    const root = paths.dirname(bin);
    const key = platform === 'win32' ? root.toLowerCase() : root;
    const matches = runners.filter(r => r.listenerPids.includes(listener.pid));
    const group = candidates.get(key) || { root, matches: new Map(), ambiguous: false };
    if (matches.length !== 1) group.ambiguous = true;
    for (const runner of matches) group.matches.set(runner.id, runner);
    candidates.set(key, group);
  }
  return [...candidates.values()].filter(g => !g.ambiguous && g.matches.size === 1)
    .map(g => {
      const runner = [...g.matches.values()][0];
      return { root: g.root, runnerId: runner.id, runnerName: runner.name };
    }).slice(0, 64);
}

export async function snapshot(platform = process.platform) {
  const local = platform === 'win32' ? await windowsSnapshot()
    : platform === 'linux' ? await linuxSnapshot()
    : { services: [], processes: [], processAvailable: false, warnings: ['Only Windows and Linux are supported.'] };
  const total = os.totalmem();
  const runners = classifyRunners(local.services, local.processes, local.processAvailable);
  const value = { hostname: os.hostname(), platform: platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : platform,
    uptimeSeconds: os.uptime(), memory: { total, used: total - os.freemem() }, logicalCpus: os.cpus().length,
    observedAt: new Date().toISOString(), warnings: local.warnings,
    runners, jobObservation: observeWorkers(local.processes, runners, local.processAvailable) };
  // Installation paths are internal to collection, not exposed by /api/status.
  Object.defineProperty(value, 'diagnosticRoots', { value: diagnosticRoots(local.processes, runners, platform) });
  return value;
}

// Do not assign an ambiguous worker to either runner. Still retain its PID in
// the observed process set so a temporarily unmapped worker is not marked exited.
export function observeWorkers(processes, runners, available) {
  return { available, workers: processes.filter(p => isRunnerProcess(p, 'worker')).map(p => {
    const matches = runners.filter(r => r.workerPids.includes(p.pid));
    const runner = matches.length === 1 ? matches[0] : null;
    const time = p.startedAt ? Date.parse(p.startedAt) : NaN;
    return { pid: p.pid, startedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
      runnerId: runner?.id ?? null, runnerName: runner?.name ?? null };
  }) };
}
