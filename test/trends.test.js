import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createJobStore } from '../src/jobs.js';
import { createServer } from '../src/server.js';
import { parseTrendsQuery, summarizeDurations, mergedBusyMs, buildTrendsReport } from '../src/trends.js';

test('parseTrendsQuery validates allowed windows and runner filter length', () => {
  assert.deepEqual(parseTrendsQuery(), { window: '7d', runner: '' });
  assert.deepEqual(parseTrendsQuery({ window: '24h', runner: '  win-1  ' }), { window: '24h', runner: 'win-1' });
  assert.deepEqual(parseTrendsQuery({ window: '30d', runner: '' }), { window: '30d', runner: '' });
  assert.throws(() => parseTrendsQuery({ window: '90d' }), RangeError);
  assert.throws(() => parseTrendsQuery({ window: '7d', runner: 'a'.repeat(201) }), RangeError);
});

test('summarizeDurations computes avg, median, p95, min and max accurately', () => {
  assert.deepEqual(summarizeDurations([]), {
    count: 0, avgSeconds: null, medianSeconds: null, p95Seconds: null, minSeconds: null, maxSeconds: null
  });
  assert.deepEqual(summarizeDurations([30]), {
    count: 1, avgSeconds: 30, medianSeconds: 30, p95Seconds: 30, minSeconds: 30, maxSeconds: 30
  });
  const stats = summarizeDurations([10, 20, 30, 40, 100, -5, Number.NaN]);
  assert.equal(stats.count, 5);
  assert.equal(stats.avgSeconds, 40);
  assert.equal(stats.medianSeconds, 30);
  assert.equal(stats.p95Seconds, 88);
  assert.equal(stats.minSeconds, 10);
  assert.equal(stats.maxSeconds, 100);
});

test('mergedBusyMs merges overlapping intervals without double-counting', () => {
  assert.equal(mergedBusyMs([[100, 300], [200, 500], [600, 700], [500, 500]]), 500);
  assert.equal(mergedBusyMs([]), 0);
});

test('buildTrendsReport computes local utilization, clipped intervals, durations and buckets', () => {
  const db = new DatabaseSync(':memory:');
  const store = createJobStore(db);
  // Window: 24h ending at 2026-12-23T12:00:00Z -> starts 2026-12-22T12:00:00Z
  const nowMs = Date.parse('2026-12-23T12:00:00Z');
  // Job 1: started before window (11:00Z), exited at 13:00Z -> 1h inside window, total duration 2h (7200s)
  store.record({ available: true, workers: [{ pid: 10, startedAt: '2026-12-22T11:00:00Z', runnerId: 'r-win', runnerName: 'Win Runner' }] }, '2026-12-22T11:00:00Z');
  store.record({ available: true, workers: [] }, '2026-12-22T13:00:00Z');
  // Job 2: started 2026-12-23T09:00:00Z, exited 10:00:00Z -> 1h (3600s)
  store.record({ available: true, workers: [{ pid: 11, startedAt: '2026-12-23T09:00:00Z', runnerId: 'r-win', runnerName: 'Win Runner' }] }, '2026-12-23T09:00:00Z');
  store.record({ available: true, workers: [] }, '2026-12-23T10:00:00Z');
  // Job 3: active on another runner from 11:00Z to now (12:00Z) -> 1h active
  store.record({ available: true, workers: [{ pid: 12, startedAt: '2026-12-23T11:00:00Z', runnerId: 'r-lin', runnerName: 'Linux Runner' }] }, '2026-12-23T11:00:00Z');

  const jobs = { range: options => ({ collection: { status: 'ok', lastPollAt: '2026-12-23T12:00:00Z', lastSuccessfulPollAt: '2026-12-23T12:00:00Z' }, ...store.inRange(options) }) };
  const report = buildTrendsReport({ jobs, query: { window: '24h' }, now: () => nowMs });

  assert.equal(report.window, '24h');
  assert.equal(report.local.totalExecutions, 3);
  assert.equal(report.local.activeExecutions, 1);
  assert.equal(report.local.exitedExecutions, 2);
  assert.equal(report.local.duration.count, 2);
  assert.equal(report.local.duration.avgSeconds, 5400);
  assert.equal(report.local.runners.length, 2);
  const win = report.local.runners.find(r => r.runnerId === 'r-win');
  assert.equal(win.busySeconds, 7200); // 1h clipped + 1h = 2h out of 24h = 8.3%
  assert.equal(win.utilizationPct, 8.3);
  assert.equal(win.executions, 2);
  assert.equal(win.active, 0);
  const lin = report.local.runners.find(r => r.runnerId === 'r-lin');
  assert.equal(lin.busySeconds, 3600);
  assert.equal(lin.utilizationPct, 4.2);
  assert.equal(lin.active, 1);
  assert.equal(report.local.buckets.length, 24);

  // Runner filter scopes both local and GitHub results
  const filtered = buildTrendsReport({ jobs, query: { window: '24h', runner: 'linux' }, now: () => nowMs });
  assert.equal(filtered.local.totalExecutions, 1);
  assert.equal(filtered.local.runners.length, 1);
  assert.equal(filtered.local.runners[0].runnerId, 'r-lin');
  store.close();
});

test('buildTrendsReport aggregates optional GitHub outcomes per repository and runner separately from local', () => {
  const nowMs = Date.parse('2026-12-23T12:00:00Z');
  const github = {
    report: () => ({
      configured: true,
      status: 'ok',
      limited: true,
      runsScanned: 4,
      observedAt: '2026-12-23T11:55:00Z',
      jobs: [
        { repository: 'org/app', localRunnerId: 'r-win', runnerName: 'Win', status: 'completed', conclusion: 'success', startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:02:00Z' },
        { repository: 'org/app', localRunnerId: 'r-win', runnerName: 'Win', status: 'completed', conclusion: 'failure', startedAt: '2026-12-23T10:10:00Z', completedAt: '2026-12-23T10:14:00Z' },
        { repository: 'org/app', localRunnerId: 'r-win', runnerName: 'Win', status: 'completed', conclusion: 'success', startedAt: '2026-12-23T10:20:00Z', completedAt: '2026-12-23T10:21:00Z' },
        { repository: 'org/lib', localRunnerId: 'r-lin', runnerName: 'Lin', status: 'completed', conclusion: 'cancelled', startedAt: '2026-12-23T11:00:00Z', completedAt: '2026-12-23T11:00:30Z' },
        { repository: 'org/lib', localRunnerId: 'r-lin', runnerName: 'Lin', status: 'in_progress', conclusion: null, startedAt: '2026-12-23T11:50:00Z', completedAt: null },
        // Outside 24h window -> excluded
        { repository: 'org/old', localRunnerId: 'r-win', runnerName: 'Win', status: 'completed', conclusion: 'failure', startedAt: '2026-12-20T10:00:00Z', completedAt: '2026-12-20T10:05:00Z' }
      ]
    })
  };
  const report = buildTrendsReport({ jobs: null, github, query: { window: '24h' }, now: () => nowMs });
  assert.equal(report.github.configured, true);
  assert.equal(report.github.limited, true);
  assert.equal(report.github.totalJobs, 5);
  assert.equal(report.github.completedJobs, 4);
  assert.equal(report.github.inProgressJobs, 1);
  assert.equal(report.github.success, 2);
  assert.equal(report.github.failure, 1);
  assert.equal(report.github.cancelled, 1);
  assert.equal(report.github.successRatePct, 50);
  assert.equal(report.github.repositories.length, 2);
  const appRepo = report.github.repositories.find(r => r.repository === 'org/app');
  assert.equal(appRepo.successRatePct, 66.7);
  assert.equal(appRepo.duration.medianSeconds, 120);
  assert.equal(report.github.runners.length, 2);
  assert.equal(report.local.totalExecutions, 0);
});

test('trends HTTP route is read-only, validates query parameters and serves trends.js', async () => {
  const jobs = { range: () => ({ collection: { status: 'ok', lastPollAt: null, lastSuccessfulPollAt: null }, jobs: [], truncated: false }) };
  const server = createServer(async () => ({}), jobs, null, null);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/api/trends?window=7d&runner=win`);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.window, '7d');
    assert.equal(body.runnerFilter, 'win');
    assert.equal(body.github.configured, false);

    const bad = await fetch(`http://127.0.0.1:${port}/api/trends?window=invalid`);
    assert.equal(bad.status, 400);

    const method = await fetch(`http://127.0.0.1:${port}/api/trends`, { method: 'POST' });
    assert.equal(method.status, 405);

    const asset = await fetch(`http://127.0.0.1:${port}/trends.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
