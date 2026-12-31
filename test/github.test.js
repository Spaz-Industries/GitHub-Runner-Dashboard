import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGithubConfig, loadGithubConfig, createGithubClient, collectGithubJobs, createGithubMonitor } from '../src/github.js';
import { createServer } from '../src/server.js';

const configuration = { repositories: [{ repository: 'Org/Repo', runners: [
  { githubRunnerId: 6, localRunnerId: 'actions.runner.Org.Windows' },
  { githubRunnerId: 7, localRunnerId: 'actions.runner.Org.Linux' }
] }] };
const config = parseGithubConfig(configuration);
const run = { id: 100, run_attempt: 2, name: 'CI', head_branch: 'main', head_sha: 'a'.repeat(40), pull_requests: [{ number: 3 }] };
const job = (id, runner) => ({ id, runner_id: runner, runner_name: 'Build runner', name: 'Tests', status: 'completed',
  conclusion: 'failure', started_at: '2026-12-22T00:00:00Z', completed_at: '2026-12-22T00:01:00Z',
  steps: [{ number: 1, name: 'Run tests', status: 'completed', conclusion: 'failure' }] });
const reply = (value, headers = {}) => new Response(JSON.stringify(value), { headers });

test('optional configuration fails closed and validates exact runner and repository identity', async () => {
  assert.equal(config.token, null);
  assert.equal(config.repositories[0].repository, 'org/repo');
  assert.throws(() => parseGithubConfig({ repositories: [{ repository: 'org/..', runners: configuration.repositories[0].runners }] }));
  assert.throws(() => parseGithubConfig({ repositories: [{ repository: 'org/repo?x', runners: configuration.repositories[0].runners }] }));
  assert.throws(() => parseGithubConfig({ repositories: [{ repository: 'Org/Repo', runners: [{ githubRunnerId: 6, localRunnerId: 'a' }, { githubRunnerId: 6, localRunnerId: 'b' }] }] }));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'github-config-'));
  try {
    assert.equal(await loadGithubConfig(dir), null);
    await writeFile(path.join(dir, 'github.json'), '{bad');
    await assert.rejects(loadGithubConfig(dir), /configuration unavailable or invalid/);
    await writeFile(path.join(dir, 'github.json'), JSON.stringify(configuration));
    assert.deepEqual(await loadGithubConfig(dir), config);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('recent runs use latest attempt and bounded job pagination; only exact configured IDs are included', async () => {
  const calls = [];
  const client = { json: async route => {
    calls.push(route);
    if (!route.includes('/attempts/')) return { value: { workflow_runs: [run], total_count: 99 }, next: true };
    if (route.endsWith('page=1')) return { value: { jobs: [job(101, 6), job(102, 999), job(103, null)], total_count: 120 }, next: true };
    return { value: { jobs: [job(104, 7), job(101, 6)], total_count: 120 }, next: true };
  } };
  const report = await collectGithubJobs(config, client);
  assert.equal(calls.length, 3);
  assert.ok(calls[1].includes('/100/attempts/2/jobs'));
  assert.equal(report.limited, true);
  assert.deepEqual(report.jobs.map(j => j.jobId).sort(), [101, 104]);
  assert.equal(report.jobs.find(j => j.jobId === 101).localRunnerId, 'actions.runner.Org.Windows');
  assert.equal(report.jobs[0].steps[0].conclusion, 'failure');
  assert.equal(report.jobs[0].attempt, 2);
  assert.deepEqual(report.jobs[0].pullRequests, [3]);
});

test('public API uses no token; rate-limit reset prevents more network requests', async () => {
  let calls = 0;
  const client = createGithubClient(config, { now: () => 1000, fetchImpl: async (url, options) => {
    calls++;
    assert.equal(options.headers.Authorization, undefined);
    return new Response(null, { status: 429, headers: { 'retry-after': '120' } });
  } });
  await assert.rejects(client.json('/repos/org/repo/actions/runs'));
  await assert.rejects(client.json('/repos/org/repo/actions/runs'));
  assert.equal(calls, 1);
  assert.equal(client.blockedUntil(), 121000);
});

test('monitor retains last successful snapshot after failure', async () => {
  let fail = false;
  const client = { json: async route => {
    if (fail) throw Error('network');
    return { value: route.includes('/attempts/') ? { jobs: [job(101, 6), { ...job(102, 7), status: 'in_progress' }] } : { workflow_runs: [run] } };
  } };
  const monitor = createGithubMonitor({ config, client });
  await monitor.poll();
  assert.equal(monitor.report().jobs.length, 2);
  fail = true;
  await monitor.poll();
  assert.equal(monitor.report().status, 'unavailable');
  assert.equal(monitor.report().jobs.length, 2);
  await monitor.stop();
  assert.equal(createGithubMonitor().report().status, 'disabled');
});

test('GitHub endpoints are read-only and optional', async () => {
  const github = createGithubMonitor();
  const server = createServer(async () => ({}), null, github);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    assert.equal((await (await fetch(base + '/api/github/jobs')).json()).status, 'disabled');
    assert.equal((await fetch(base + '/api/github/diagnose?job=unknown')).status, 404);
    assert.equal((await fetch(base + '/api/github/jobs', { method: 'POST' })).status, 405);
    assert.equal((await fetch(base + '/github.js')).status, 200);
  } finally { server.close(); await once(server, 'close'); }
});

test('API sends User-Agent and reuses cached JSON on 304 Not Modified via ETag / If-None-Match', async () => {
  const seenHeaders = [];
  const client = createGithubClient(config, { fetchImpl: async (_url, options) => {
    seenHeaders.push(options.headers);
    if (seenHeaders.length === 1) {
      return reply({ workflow_runs: [run] }, { etag: 'W/"runs-etag-1"' });
    }
    return new Response(null, { status: 304, headers: { etag: 'W/"runs-etag-1"' } });
  } });
  const first = await client.json('/repos/org/repo/actions/runs?per_page=5&page=1');
  const second = await client.json('/repos/org/repo/actions/runs?per_page=5&page=1');
  assert.equal(seenHeaders[0]['User-Agent'], 'GitHub-Runner-Dashboard');
  assert.equal(seenHeaders[0]['If-None-Match'], undefined);
  assert.equal(seenHeaders[1]['If-None-Match'], 'W/"runs-etag-1"');
  assert.deepEqual(second, first);
});

test('monitor caches jobs for completed runs across polls while still refreshing active runs', async () => {
  const jobFetches = [];
  const completedRun = { ...run, id: 200, status: 'completed' };
  const activeRun = { ...run, id: 201, status: 'in_progress' };
  const client = { json: async route => {
    if (!route.includes('/attempts/')) return { value: { workflow_runs: [completedRun, activeRun], total_count: 2 }, next: false };
    jobFetches.push(route);
    return route.includes('/200/')
      ? { value: { jobs: [job(2001, 6)], total_count: 1 }, next: false }
      : { value: { jobs: [{ ...job(2011, 7), status: 'in_progress', conclusion: null }], total_count: 1 }, next: false };
  } };
  const monitor = createGithubMonitor({ config, client });
  await monitor.poll();
  assert.equal(jobFetches.length, 2);
  assert.equal(monitor.report().jobs.length, 2);
  await monitor.poll();
  assert.equal(jobFetches.length, 3);
  assert.ok(jobFetches[2].includes('/201/'));
  assert.equal(monitor.report().jobs.length, 2);
  await monitor.stop();
});

test('monitor persists last successful jobs across restarts, surfaces safe HTTP errors, and supports cooldown-protected refresh', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'github-cache-'));
  try {
    let now = 100000;
    const goodClient = { json: async route => ({
      value: route.includes('/attempts/') ? { jobs: [job(301, 6)] } : { workflow_runs: [run] }
    }) };
    const first = createGithubMonitor({ config, client: goodClient, cacheDir: dir, now: () => now });
    await first.poll();
    assert.equal(first.report().jobs.length, 1);
    assert.equal(first.report().lastError, null);
    await first.stop();

    // Restart with a failing client (HTTP 403): persisted job must remain visible immediately and after failed poll
    let calls = 0;
    const failingClient = createGithubClient(config, {
      now: () => now,
      fetchImpl: async () => { calls++; return new Response('forbidden', { status: 403 }); }
    });
    const restarted = createGithubMonitor({ config, client: failingClient, cacheDir: dir, now: () => now, retryMs: 0, minRefreshIntervalMs: 30000 });
    assert.equal(restarted.report().jobs.length, 1);
    assert.equal(restarted.report().jobs[0].jobId, 301);
    await restarted.poll();
    assert.equal(restarted.report().status, 'unavailable');
    assert.equal(restarted.report().lastError, 'org/repo: HTTP 403');
    assert.equal(restarted.report().jobs.length, 1);

    // Refresh view triggers a retry respecting cooldown
    await restarted.refresh();
    assert.equal(calls, 2);
    await restarted.refresh();
    assert.equal(calls, 2);
    now += 31000;
    await restarted.refresh();
    assert.equal(calls, 3);
    await restarted.stop();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('monitor re-polls automatically when an in-progress job is present until it completes', async () => {
  let polls = 0;
  const client = { json: async route => {
    if (!route.includes('/attempts/')) {
      polls++;
      return { value: { workflow_runs: [{ ...run, status: polls === 1 ? 'in_progress' : 'completed' }] } };
    }
    return {
      value: {
        jobs: [polls === 1
          ? { ...job(401, 6), status: 'in_progress', conclusion: null, completed_at: null }
          : { ...job(401, 6), status: 'completed', conclusion: 'success' }]
      }
    };
  } };
  const monitor = createGithubMonitor({ config, client, intervalMs: 1800000, activePollMs: 30, retryMs: 0 });
  await monitor.poll();
  assert.equal(monitor.report().jobs[0].status, 'in_progress');
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(polls, 2);
  assert.equal(monitor.report().jobs[0].status, 'completed');
  assert.equal(monitor.report().jobs[0].conclusion, 'success');
  await monitor.stop();
});

test('multi-repo collection preserves working repo jobs and names the failing repo in partial status', async () => {
  const multi = parseGithubConfig({
    repositories: [
      { repository: 'Org/Good', runners: [{ githubRunnerId: 6, localRunnerId: 'r-1' }] },
      { repository: 'Org/Missing', runners: [{ githubRunnerId: 6, localRunnerId: 'r-1' }] }
    ]
  });
  const client = createGithubClient(multi, {
    fetchImpl: async url => {
      if (url.includes('/org/missing/')) return new Response('not found', { status: 404 });
      return reply(url.includes('/attempts/') ? { jobs: [job(501, 6)] } : { workflow_runs: [run] });
    }
  });
  const monitor = createGithubMonitor({ config: multi, client, retryMs: 0, activePollMs: 0 });
  await monitor.poll();
  assert.equal(monitor.report().status, 'partial');
  assert.equal(monitor.report().lastError, 'org/missing: HTTP 404');
  assert.equal(monitor.report().jobs.length, 1);
  assert.equal(monitor.report().jobs[0].repository, 'org/good');
  await monitor.stop();
});

test('GET /api/github/jobs?refresh=1 triggers refresh and rejects cross-site requests', async () => {
  let refreshed = 0;
  const github = {
    report: () => ({ configured: true, status: 'ok', jobs: [], runsScanned: 0, limited: false, observedAt: null, lastError: null }),
    refresh: async () => { refreshed++; }
  };
  const server = createServer(async () => ({}), null, github);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    assert.equal((await fetch(base + '/api/github/jobs')).status, 200);
    assert.equal(refreshed, 0);
    assert.equal((await fetch(base + '/api/github/jobs?refresh=1', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal(refreshed, 0);
    assert.equal((await fetch(base + '/api/github/jobs?refresh=1')).status, 200);
    assert.equal(refreshed, 1);
  } finally { server.close(); await once(server, 'close'); }
});
