import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createJobStore, createJobCollector, jobDataDir, openJobStore } from '../src/jobs.js';
import { createServer } from '../src/server.js';
import { classifyRunners, observeWorkers, parsePs } from '../src/status.js';

const t = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const worker = (pid, startedAt = t(0), runnerId = 'runner-A') =>
  ({ pid, startedAt, runnerId, runnerName: runnerId });
const observation = (...workers) => ({ available: true, workers });

test('worker attribution includes a stable identity and keeps unmapped workers visible', () => {
  const processes = [
    { pid: 10, ppid: 1, name: 'Runner.Listener.exe' },
    { pid: 11, ppid: 10, name: 'Runner.Worker.exe', startedAt: t(0) },
    { pid: 20, ppid: 1, name: 'Runner.Listener.exe' },
    { pid: 21, ppid: 20, name: 'Runner.Worker.exe', startedAt: t(1) },
    { pid: 30, ppid: 99, name: 'Runner.Worker.exe' }
  ];
  const runners = classifyRunners([], processes);
  const result = observeWorkers(processes, runners, true);
  assert.deepEqual(result.workers.map(w => [w.pid, w.runnerId, w.startedAt]),
    [[11, 'listener-10', t(0)], [21, 'listener-20', t(1)], [30, null, null]]);
  assert.equal(observeWorkers([], [], false).available, false);
  assert.equal(parsePs('11 10 Runner.Worker Thu Jan  1 00:00:00 2026')[0].startedAt, t(0));
  assert.equal(parsePs('11 10 Runner.Worker bad-time')[0].startedAt, undefined);
});

test('deduplicates polls, persists independent jobs, distinguishes exit from result and PID reuse', () => {
  const store = createJobStore(new DatabaseSync(':memory:'));
  try {
    store.record(observation(worker(10), worker(20, t(0), 'runner-B')), t(1));
    store.record(observation(worker(10), worker(20, t(0), 'runner-B')), t(2));
    assert.equal(store.list().length, 2);
    assert.equal(store.list()[0].lastSeenAt, t(2));
    store.record(observation(worker(10, t(3)), worker(20, null)), t(4));
    const rows = store.list();
    assert.equal(rows.length, 3);
    assert.equal(rows.filter(r => r.state === 'observed_running').length, 2);
    assert.equal(rows.find(r => r.pid === 10 && r.processStartedAt === t(0)).exitObservedAt, t(4));
    assert.equal(rows.find(r => r.pid === 20).runnerId, 'runner-B');
    assert.equal(rows.find(r => r.pid === 20).lastSeenAt, t(2));
    assert.equal(store.list({ limit: 1, offset: 1 }).length, 1);
    assert.throws(() => store.list({ limit: 201 }), RangeError);
    assert.equal(store.record({ available: false, workers: [] }, t(5)), false);
    assert.equal(store.list().filter(r => r.state === 'observed_running').length, 2);
    store.record(observation(worker(10, t(3), null)), t(6));
    assert.equal(store.list().find(r => r.processStartedAt === t(3)).lastSeenAt, t(6));
    assert.equal(store.list().find(r => r.pid === 20).exitObservedAt, t(6));
    store.record(observation(), t(7));
    assert.equal(store.list().every(r => r.state === 'worker_exited'), true);
  } finally { store.close(); }
});

test('archive survives reopening and deployment version changes', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'runner-jobs-'));
  try {
    const dir = jobDataDir({ env: { DASHBOARD_COMMIT: 'test' }, release: path.join(root, 'releases', 'v1') });
    assert.equal(dir, jobDataDir({ env: { DASHBOARD_COMMIT: 'test' }, release: path.join(root, 'releases', 'v2') }));
    let store = openJobStore(dir);
    store.record(observation(worker(10)), t(1));
    store.close();
    store = openJobStore(dir);
    try {
      store.record(observation(worker(10)), t(2));
      assert.equal(store.list().length, 1);
      assert.equal(store.list()[0].firstSeenAt, t(1));
      store.record(observation(), t(3));
      assert.equal(store.list()[0].exitObservedAt, t(3));
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('collector polls without clients, retries storage failure and reports partial snapshots', async () => {
  let calls = 0, opens = 0, errors = 0;
  const collector = createJobCollector({
    intervalMs: 10,
    getSnapshot: async () => ({ observedAt: t(++calls), jobObservation: calls === 2
      ? { available: false, workers: [] } : observation(worker(10)) }),
    openStore: () => { if (++opens === 1) throw Error('private path'); return createJobStore(new DatabaseSync(':memory:')); },
    onError: () => { errors++; }
  });
  try {
    const a = collector.collect(), b = collector.collect();
    assert.equal(a, b);
    await a;
    assert.equal(errors, 1);
    assert.equal(collector.history().collection.status, 'unavailable');
    await collector.collect();
    assert.equal(collector.history().collection.status, 'partial');
    collector.start();
    const deadline = Date.now() + 2000;
    while (calls < 4 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.ok(calls >= 4);
    assert.equal(collector.history().collection.status, 'ok');
    assert.equal(collector.history().jobs.length, 1);
  } finally { await collector.stop(); }
});

test('history API is read-only and pagination is bounded', async () => {
  const jobs = { history: page => ({ collection: { status: 'ok' }, jobs: [page] }) };
  const server = createServer(async () => ({}), jobs);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/jobs';
  try {
    assert.deepEqual((await (await fetch(url + '?limit=2&offset=3')).json()).jobs, [{ limit: 2, offset: 3, q: '', state: 'all' }]);
    assert.equal((await fetch(url + '?limit=1000')).status, 400);
    assert.equal((await fetch(url + '?offset=-1')).status, 400);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  } finally { server.close(); await once(server, 'close'); }
});

test('history searches entire archive, filters local state and returns stable page counts', () => {
  const store = createJobStore(new DatabaseSync(':memory:'));
  try {
    store.record(observation(worker(101, t(0), 'North%'), worker(202, t(0), 'South')), t(1));
    store.record(observation(worker(303, t(2), 'Northwest')), t(3));
    assert.equal(store.page({ limit: 1 }).total, 3);
    assert.equal(store.page({ limit: 1 }).activeTotal, 1);
    assert.equal(store.page({ limit: 1 }).jobs[0].pid, 303);
    const older = store.page({ q: 'north', state: 'worker_exited', limit: 1 });
    assert.equal(older.total, 1);
    assert.equal(older.jobs[0].pid, 101);
    assert.equal(store.page({ q: '%' }).total, 1);
    assert.equal(store.page({ q: "x' OR 1=1 --" }).total, 0);
    assert.equal(store.page({ q: '202' }).jobs[0].runnerName, 'South');
    assert.equal(store.page({ state: 'observed_running' }).jobs[0].pid, 303);
    assert.equal(store.page({ limit: 1, offset: 1 }).jobs[0].pid, 202);
    assert.throws(() => store.page({ state: 'success' }), RangeError);
    assert.throws(() => store.page({ q: 'a'.repeat(201) }), RangeError);
  } finally { store.close(); }
});

test('filter HTTP inputs are validated and forwarded to history', async () => {
  const jobs = { history: page => ({ collection: { status: 'ok' }, jobs: [], filters: page }) };
  const server = createServer(async () => ({}), jobs);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = 'http://127.0.0.1:' + server.address().port;
  const url = root + '/api/jobs';
  try {
    const data = await (await fetch(url + '?q=North%25&state=worker_exited&limit=25&offset=50')).json();
    assert.deepEqual(data.filters, { limit: 25, offset: 50, q: 'North%', state: 'worker_exited' });
    assert.equal((await fetch(url + '?state=success')).status, 400);
    assert.equal((await fetch(url + '?q=' + 'a'.repeat(201))).status, 400);
    assert.equal((await fetch(root + '/jobs.js')).status, 404);
    assert.doesNotMatch(await (await fetch(root)).text(), /id="jobs-filter"/);
  } finally { server.close(); await once(server, 'close'); }
});
