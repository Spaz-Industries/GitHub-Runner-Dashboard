import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';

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

function validStartedAt(value) {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function earliestStartedAt(processes) {
  let earliest = null;
  let earliestMs = Infinity;
  for (const process of processes) {
    const iso = validStartedAt(process?.startedAt);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (ms < earliestMs) { earliestMs = ms; earliest = iso; }
  }
  return earliest;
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
    const serviceProc = service.pid ? byPid.get(service.pid) : null;
    const listenerStartedAt = earliestStartedAt(localListeners) ?? validStartedAt(serviceProc?.startedAt);
    const workerStartedAt = earliestStartedAt(localWorkers);
    return { id: service.name, name: runnerName(service.name), service: service.name,
      state: service.state, detail: service.detail, servicePid: service.pid || null,
      listenerPids: localListeners.map(p => p.pid), workerPids: localWorkers.map(p => p.pid),
      listenerStartedAt, workerStartedAt, status };
  });
  // A manually launched runner is not necessarily installed as a service.
  for (const listener of listeners.filter(process => !matched.has(process.pid))) {
    const active = workers.filter(process => belongsTo(process, listener.pid, byPid));
    runners.push({ id: 'listener-' + listener.pid, name: 'Manual listener ' + listener.pid,
      service: null, state: 'process only', detail: 'No matching runner service',
      servicePid: null, listenerPids: [listener.pid], workerPids: active.map(p => p.pid),
      listenerStartedAt: validStartedAt(listener.startedAt), workerStartedAt: earliestStartedAt(active),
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
  return { services, processes, processAvailable, warnings };
}

const powershell = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$services = @(); $processes = @(); $warnings = @(); $processAvailable = $true',
  'try { $services = @(Get-CimInstance Win32_Service -Filter "Name LIKE \'actions.runner.%\'" | ForEach-Object { @{ name = $_.Name; state = $_.State; detail = $_.StartMode; pid = [int]$_.ProcessId } }) } catch { $warnings += "Windows service query failed." }',
  'try { $processes = @(Get-CimInstance Win32_Process | ForEach-Object { @{ name = $_.Name; pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; startedAt = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString("o") } else { $null }) } }) } catch { $warnings += "Windows process query failed."; $processAvailable = $false }',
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

export async function snapshot(platform = process.platform) {
  const local = platform === 'win32' ? await windowsSnapshot()
    : platform === 'linux' ? await linuxSnapshot()
    : { services: [], processes: [], processAvailable: false, warnings: ['Only Windows and Linux are supported.'] };
  const total = os.totalmem();
  const runners = classifyRunners(local.services, local.processes, local.processAvailable);
  return { hostname: os.hostname(), platform: platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : platform,
    uptimeSeconds: os.uptime(), memory: { total, used: total - os.freemem() }, logicalCpus: os.cpus().length,
    observedAt: new Date().toISOString(), warnings: local.warnings,
    runners, jobObservation: observeWorkers(local.processes, runners, local.processAvailable) };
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
