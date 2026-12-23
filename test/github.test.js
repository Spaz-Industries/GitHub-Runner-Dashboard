import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGithubConfig, loadGithubConfig, createGithubClient, collectGithubJobs, createGithubMonitor } from '../src/github.js';
import { workflowLogFindings } from '../src/diagnostics.js';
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

test('API passes credentials only to GitHub and signed log requests never follow further redirects', async () => {
  const calls = [];
  const client = createGithubClient({ ...config, token: 'secret_TEST' }, { fetchImpl: async (url, options) => {
    calls.push([url, options]);
    return calls.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://example.blob.core.windows.net/log?sig=secret' } })
      : new Response('##[error]Tag must match package.json');
  } });
  const log = await client.logs('org/repo', 101);
  assert.match(log.text, /Tag must match/);
  assert.equal(calls[0][1].headers.Authorization, 'Bearer secret_TEST');
  assert.equal(calls[0][1].redirect, 'manual');
  assert.equal(calls[1][1].headers, undefined);
  assert.equal(calls[1][1].redirect, 'error');
  for (const location of ['http://example.blob.core.windows.net/log', 'https://example.invalid/log', 'https://user@example.blob.core.windows.net/log']) {
    const blocked = createGithubClient(config, { fetchImpl: async () => new Response(null, { status: 302, headers: { location } }) });
    await assert.rejects(blocked.logs('org/repo', 101), /Unrecognized/);
  }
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

test('logs are bounded and safe console findings exclude arbitrary secrets and distinguish unannotated matches', async () => {
  const client = createGithubClient(config, { fetchImpl: async url => url.startsWith('https://api.github.com/')
    ? new Response(null, { status: 302, headers: { location: 'https://example.blob.core.windows.net/log' } })
    : new Response('##[error]Tag must match package.json private-value\n' + 'x'.repeat(2 * 1024 * 1024)) });
  const log = await client.logs('org/repo', 101);
  assert.equal(log.truncated, true);
  assert.ok(Buffer.byteLength(log.text) <= 2 * 1024 * 1024);
  const result = workflowLogFindings(log.text, log.truncated);
  assert.equal(result.findings[0].id, 'version-mismatch');
  assert.equal(result.findings[0].confidence, 'observed');
  assert.doesNotMatch(JSON.stringify(result), /private-value/);
  const echo = workflowLogFindings('echo Tag must match package.json');
  assert.equal(echo.findings[0].confidence, 'suspected');
  assert.equal(workflowLogFindings('##[error]unknown private-value').findings[0].id, 'unclassified-error');
});

test('monitor retains last successful snapshot after failure; log analysis only for allowlisted completed jobs', async () => {
  let fail = false, logCalls = 0;
  const client = { json: async route => {
    if (fail) throw Error('network');
    return { value: route.includes('/attempts/') ? { jobs: [job(101, 6), { ...job(102, 7), status: 'in_progress' }] } : { workflow_runs: [run] } };
  }, logs: async () => { logCalls++; return { text: '##[error]ENOSPC hidden-data', truncated: false }; } };
  const monitor = createGithubMonitor({ config, client });
  await monitor.poll();
  assert.equal(monitor.report().jobs.length, 2);
  assert.equal((await monitor.analyze('unknown')).status, 'not-found');
  assert.equal((await monitor.analyze('org:repo:102')).status, 'not-completed');
  const first = await monitor.analyze('org:repo:101');
  assert.equal(first.findings[0].id, 'disk-full');
  assert.deepEqual(await monitor.analyze('org:repo:101'), first);
  assert.equal(logCalls, 1);
  fail = true;
  await monitor.poll();
  assert.equal(monitor.report().status, 'unavailable');
  assert.equal(monitor.report().jobs.length, 2);
  await monitor.stop();
  assert.equal(createGithubMonitor().report().status, 'disabled');
});

test('GitHub endpoints are read-only, optional and reject cross-site analysis requests', async () => {
  const github = createGithubMonitor();
  const server = createServer(async () => ({}), null, null, github);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    assert.equal((await (await fetch(base + '/api/github/jobs')).json()).status, 'disabled');
    assert.equal((await fetch(base + '/api/github/diagnose?job=unknown')).status, 404);
    assert.equal((await fetch(base + '/api/github/diagnose?job=unknown', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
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
