import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { releaseInfo, validateUpgrade, readPointer, writePointer, verifyReleaseEndpoints } from '../scripts/deployment.mjs';
import { jobDataDir, openJobStore } from '../src/jobs.js';
import { logSettings, openLogStore } from '../src/logs.js';
import { createServer } from '../src/server.js';

const pkgVersion = createRequire(import.meta.url)('../package.json').version;
const commitA = 'a'.repeat(40);
const commitB = 'b'.repeat(40);

test('validateUpgrade allows upgrades and idempotent retries but refuses downgrades or replacements', () => {
  const v160 = releaseInfo('1.6.0', commitA);
  const v170 = releaseInfo('1.7.0', commitB);
  const v160Alt = releaseInfo('1.6.0', commitB);

  assert.deepEqual(validateUpgrade(null, v160), v160);
  assert.deepEqual(validateUpgrade(v160, v170), v170);
  assert.deepEqual(validateUpgrade(v160, v160), v160);
  assert.throws(() => validateUpgrade(v170, v160), /downgrade/i);
  assert.throws(() => validateUpgrade(v160, v160Alt), /replacement/i);
});

test('SQLite job history and diagnostic archives persist outside releases across upgrade and rollback', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runner-dashboard-persist-'));
  try {
    const v160 = releaseInfo('1.6.0', commitA);
    const v170 = releaseInfo('1.7.0', commitB);
    const dirA = jobDataDir({ env: { DASHBOARD_COMMIT: v160.commit }, release: path.join(root, 'releases', v160.directory) });
    const dirB = jobDataDir({ env: { DASHBOARD_COMMIT: v170.commit }, release: path.join(root, 'releases', v170.directory) });
    assert.equal(dirA, path.join(root, 'data'));
    assert.equal(dirB, dirA);

    // Phase A: running v1.6.0
    await writePointer(root, v160);
    let jobs = openJobStore(dirA);
    jobs.record({ available: true, workers: [{ pid: 1001, startedAt: '2026-12-25T01:00:00Z', runnerId: 'r-win', runnerName: 'Win Runner' }] }, '2026-12-25T01:00:00Z');
    jobs.record({ available: true, workers: [] }, '2026-12-25T01:05:00Z');
    jobs.close();

    let logs = openLogStore(logSettings({}), dirA);
    try {
      const now = Date.parse('2026-12-25T01:05:00Z');
      const source = { id: 'c'.repeat(64), runnerId: 'r-win', runnerName: 'Win Runner', filename: 'Worker_20261225-010000-utc.log', modified: now };
      assert.deepEqual(logs.cursor(source, now), { offset: 0, discard: false });
      logs.append(source, { offset: 120, discard: false }, ['[2026-12-25 01:00:00Z INFO] Job request observed'], now);
    } finally { logs.close(); }

    // Upgrade pointer to v1.7.0 and verify existing data survives + new data appends cleanly
    validateUpgrade(await readPointer(root), v170);
    await writePointer(root, v170);
    jobs = openJobStore(dirB);
    try {
      assert.equal(jobs.page().total, 1);
      jobs.record({ available: true, workers: [{ pid: 1002, startedAt: '2026-12-25T02:00:00Z', runnerId: 'r-lin', runnerName: 'Linux Runner' }] }, '2026-12-25T02:00:00Z');
    } finally { jobs.close(); }

    // Roll back pointer to v1.6.0 and verify both pre-upgrade and post-upgrade records remain intact
    await writePointer(root, v160);
    assert.deepEqual(await readPointer(root), v160);
    jobs = openJobStore(dirA);
    try { assert.equal(jobs.page().total, 2); } finally { jobs.close(); }

    logs = openLogStore(logSettings({}), dirA);
    try { assert.equal(logs.read('c'.repeat(64))?.content.includes('Job request observed'), true); }
    finally { logs.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verifyReleaseEndpoints validates all read-only endpoints, headers and fails on mismatch', async () => {
  const prevCommit = process.env.DASHBOARD_COMMIT;
  process.env.DASHBOARD_COMMIT = commitA;
  const jobs = {
    history: () => ({ collection: { status: 'ok' }, jobs: [], total: 0, activeTotal: 0 }),
    range: () => ({ collection: { status: 'ok' }, jobs: [], truncated: false })
  };
  const logs = {
    history: () => ({ collection: { status: 'ok' }, logs: [], total: 0, activeBytes: 0, maxBytes: 5000000000, retentionDays: 365 }),
    read: () => null,
    summary: () => ({ collection: { status: 'ok' }, files: [], total: 0 })
  };
  const github = {
    report: () => ({ configured: false, status: 'disabled', limited: false, runsScanned: 0, observedAt: null, jobs: [] }),
    analyze: async () => ({ status: 'not-found' })
  };
  const status = async () => ({ hostname: 'test-vm', platform: process.platform, logicalCpus: 4, uptimeSeconds: 60,
    memory: { total: 8e9, used: 2e9 }, runners: [], warnings: [], observedAt: '2026-12-25T00:00:00Z' });
  const server = createServer(status, jobs, logs, github);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const matching = releaseInfo(pkgVersion, commitA);
    const ok = await verifyReleaseEndpoints(matching, port);
    assert.equal(ok.ok, true, 'Expected all endpoint checks to pass: ' + JSON.stringify(ok.failed));
    assert.equal(ok.checks.length, 9);

    const mismatched = releaseInfo('9.9.9', commitB);
    const bad = await verifyReleaseEndpoints(mismatched, port);
    assert.equal(bad.ok, false);
    assert.equal(bad.failed.some(item => item.name === 'healthz'), true);
  } finally {
    if (prevCommit === undefined) delete process.env.DASHBOARD_COMMIT;
    else process.env.DASHBOARD_COMMIT = prevCommit;
    await new Promise(resolve => server.close(resolve));
  }
});
