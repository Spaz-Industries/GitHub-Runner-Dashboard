import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, appendFile, symlink, link, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { diagnosticRoots } from '../src/status.js';
import { sanitizeDiagnostic, logSettings, createLogStore, openLogStore, createLogCollector, diagnosticFiles, canonicalDirectory } from '../src/logs.js';
import { createServer } from '../src/server.js';

const line = message => '[2026-01-01 00:00:00Z INFO Runner] ' + message + '\n';
const settings = { retentionDays: 365, maxBytes: 5_000_000, details: false };

test('runner roots are uniquely attributed and platform-specific', () => {
  const processes = [
    { pid: 1, name: 'Runner.Listener.exe', executable: 'C:\\actions-runner\\bin\\Runner.Listener.exe' },
    { pid: 2, name: 'Runner.Listener.exe', executable: 'C:\\second\\bin.2.3.4\\Runner.Listener.exe' },
    { pid: 3, name: 'Runner.Listener.exe', executable: 'C:\\unrelated\\Runner.Listener.exe' }
  ];
  const runners = [{ id: 'A', name: 'A', listenerPids: [1] }, { id: 'B', name: 'B', listenerPids: [2, 3] }];
  assert.deepEqual(diagnosticRoots(processes, runners, 'win32').map(x => x.root), ['C:\\actions-runner', 'C:\\second']);
  assert.equal(diagnosticRoots(processes, [...runners, { id: 'C', listenerPids: [1] }], 'win32').length, 1);
  assert.deepEqual(diagnosticRoots([{ name: 'Runner.Listener', pid: 4, executable: '/runner/bin/Runner.Listener' }],
    [{ id: 'D', name: 'D', listenerPids: [4] }], 'linux'), [{ root: '/runner', runnerId: 'D', runnerName: 'D' }]);
});

test('safe summaries suppress arbitrary values and sensitive details are omitted in opt-in mode', () => {
  assert.match(sanitizeDiagnostic(line('Job request ABCVALUE').trim()), /Job request observed/);
  assert.doesNotMatch(sanitizeDiagnostic(line('Job request ABCVALUE').trim()), /ABCVALUE/);
  assert.match(sanitizeDiagnostic(line('password=supersecret').trim(), true), /omitted/);
  assert.doesNotMatch(sanitizeDiagnostic(line('bearer ABCVALUE').trim(), true), /ABCVALUE/);
  assert.equal(sanitizeDiagnostic('unstructured credential file'), '');
  assert.match(sanitizeDiagnostic(line('Worker failed unexpectedly').trim(), true), /Worker failed unexpectedly/);
  assert.doesNotMatch(sanitizeDiagnostic(line('request https://example.invalid/private').trim(), true), /example/);
  assert.throws(() => logSettings({ DASHBOARD_LOG_MAX_BYTES: '0' }));
});

test('archive reads only matching regular diagnostic logs and persists incremental cursor', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'diagnostic-'));
  const directory = path.join(root, '_diag');
  const archive = path.join(root, 'archive');
  const filename = path.join(directory, 'Worker_20260101-000000-utc.log');
  await mkdir(directory);
  await writeFile(filename, line('Job request received') + '[2026-01-01 00:00:00Z INFO Runner] Worker');
  await writeFile(path.join(directory, '.credentials'), line('Job request must not read'));
  await writeFile(path.join(directory, 'arbitrary.log'), line('must not read'));
  await link(filename, path.join(directory, 'Worker_20260102-000000-utc.log'));
  const roots = [{ root, runnerId: 'runner-a', runnerName: 'Runner A' }];
  const scan = await diagnosticFiles(roots, 0);
  assert.equal(scan.files.length, 0); // hard links refused
  await rm(path.join(directory, 'Worker_20260102-000000-utc.log'));
  if (process.platform !== 'win32') await symlink(path.join(directory, '.credentials'), path.join(directory, 'Runner_20260102-000000-utc.log'));
  const available = await diagnosticFiles(roots, 0);
  assert.equal(available.partial, false, 'ordinary diagnostic directory must be discovered');
  assert.equal(available.files.length, 1, 'exactly the unlinked diagnostic file must be discovered');
  let collector = createLogCollector({ getSnapshot: async () => ({ diagnosticRoots: roots }),
    settings, openStore: () => openLogStore(settings, archive) });
  try {
    await collector.collect();
    const first = collector.history();
    assert.equal(first.total, 1);
    const id = first.logs[0].id;
    assert.match(collector.read(id).content, /Job request observed/);
    assert.equal(collector.read(id).content.split('\n').filter(Boolean).length, 1);
    await collector.stop();
    await appendFile(filename, ' failed\n' + line('token secret-value'));
    collector = createLogCollector({ getSnapshot: async () => ({ diagnosticRoots: roots }),
      settings, openStore: () => openLogStore(settings, archive) });
    await collector.collect();
    assert.equal(collector.history().total, 1);
    const { content } = collector.read(id);
    assert.equal(content.split('\n').filter(Boolean).length, 3);
    assert.match(content, /Error or exception diagnostic/);
    assert.doesNotMatch(content, /secret-value/);
    // A faulty discovery cycle must not erase old archived content.
    assert.equal(collector.history({ runner: 'other' }).total, 0);
  } finally { await collector.stop(); await rm(root, { recursive: true, force: true }); }
});

test('retention, per-file cap, quota and detail visibility are bounded', () => {
  const now = Date.now();
  const source = (id, modified = now) => ({ id: id.repeat(64), runnerId: 'r', runnerName: 'R', filename: 'Worker_20260101-000000-utc.log', modified });
  const store = createLogStore(new DatabaseSync(':memory:'), { maxBytes: 100, maxLogBytes: 60, retentionDays: 1 });
  try {
    const a = source('a', now - 1000), b = source('b');
    assert.equal(store.cursor(source('c', now - 2 * 86400000), now), null);
    store.cursor(a, now); store.append(a, { offset: 1, discard: false }, ['a'.repeat(50)], now);
    store.cursor(b, now); store.append(b, { offset: 1, discard: false }, ['b'.repeat(50)], now);
    assert.equal(store.read(a.id), null);
    assert.equal(store.list().archivedBytes, 51);
    store.append(b, { offset: 2, discard: false }, ['b'.repeat(50)], now);
    assert.equal(store.read(b.id).truncated, true);
    store.prune(now + 2 * 86400000);
    assert.equal(store.list().total, 0);
  } finally { store.close(); }
});

test('log routes are read-only, search bounded, opaque IDs and download sanitized archive', async () => {
  const id = 'a'.repeat(64);
  const logs = { history: page => ({ page, logs: [], total: 0 }), read: value => value === id
    ? { content: 'event one\nWARNING event two\n', truncated: false } : null };
  const server = createServer(async () => ({}), null, logs);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const root = 'http://127.0.0.1:' + server.address().port;
  try {
    const list = await (await fetch(root + '/api/logs?runner=a&limit=3')).json();
    assert.deepEqual(list.page, { runner: 'a', limit: 3, offset: 0 });
    const result = await (await fetch(root + '/api/logs/' + id + '?q=warning')).json();
    assert.deepEqual(result.lines, ['WARNING event two']);
    assert.equal((await fetch(root + '/api/logs/' + id + '?limit=201')).status, 400);
    assert.equal((await fetch(root + '/api/logs/..%2f.credentials')).status, 404);
    assert.equal((await fetch(root + '/api/logs/' + id, { method: 'POST' })).status, 405);
    const download = await fetch(root + '/api/logs/' + id + '/download');
    assert.match(download.headers.get('content-disposition'), /attachment/);
    assert.equal(await download.text(), 'event one\nWARNING event two\n');
    assert.equal((await fetch(root + '/logs.js')).status, 200);
  } finally { server.close(); await once(server, 'close'); }
});

test('opt-in detail records are not exposed after reopening in default mode', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'diagnostic-detail-'));
  const id = 'd'.repeat(64), now = Date.now();
  const source = { id, runnerId: 'r', runnerName: 'R', filename: 'Worker_20260101-000000-utc.log', modified: now };
  let store;
  try {
    store = openLogStore({ ...settings, details: true }, root);
    store.cursor(source, now);
    store.append(source, { offset: 1, discard: false }, ['redacted opt-in detail'], now);
    assert.equal(store.list().total, 1);
    assert.match(store.read(id).content, /opt-in detail/);
    store.close();
    store = openLogStore(settings, root);
    assert.equal(store.list().total, 0);
    assert.equal(store.read(id), null);
  } finally { store?.close(); await rm(root, { recursive: true, force: true }); }
});

test('Windows short directory names may resolve to the same object but junctions and different objects are refused', async () => {
  const short = 'C:\\Users\\RUNNER~1\\Temp\\_diag';
  const long = 'C:\\Users\\runneradmin\\Temp\\_diag';
  const ordinary = { isDirectory: () => true, isSymbolicLink: () => false, dev: 1, ino: 9, birthtimeMs: 10 };
  const io = {
    lstat: async p => ordinary,
    realpath: async () => long
  };
  const options = { io, paths: path.win32, platform: 'win32' };
  assert.equal(await canonicalDirectory(short, options), long);
  io.lstat = async p => p === 'C:\\Users\\RUNNER~1'
    ? { ...ordinary, isSymbolicLink: () => true } : ordinary;
  assert.equal(await canonicalDirectory(short, options), null);
  io.lstat = async p => p === long ? { ...ordinary, ino: 10 } : ordinary;
  assert.equal(await canonicalDirectory(short, options), null);
});

test('diagnostic discovery refuses a linked ancestor even if the leaf directory is ordinary', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'diagnostic-junction-'));
  try {
    const real = path.join(root, 'real');
    await mkdir(path.join(real, '_diag'), { recursive: true });
    await writeFile(path.join(real, '_diag', 'Worker_20260101-000000-utc.log'), line('Worker started'));
    const alias = path.join(root, 'alias');
    await symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const scan = await diagnosticFiles([{ root: alias, runnerId: 'r', runnerName: 'R' }], 0);
    assert.equal(scan.files.length, 0);
    assert.equal(scan.partial, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
