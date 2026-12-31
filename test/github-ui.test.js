import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('workflow UI renders job and step durations and live-ticks in-progress jobs and steps', async () => {
  const formatScript = await readFile(new URL('../public/format.js', import.meta.url), 'utf8');
  const script = await readFile(new URL('../public/github.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const node = () => ({ children: [], events: {},
    addEventListener(name, handler) { this.events[name] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    showModal() { this.open = true; }, close() { this.open = false; } });
  const get = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  let now = Date.parse('2026-12-22T00:03:00Z');
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const job = { key: 'org:repo:101', repository: 'org/repo', runId: 100, attempt: 2, jobId: 101,
    localRunnerId: 'runner-local', githubRunnerId: 7, runnerName: 'Runner', workflow: 'CI', jobName: '<literal>',
    branch: 'main', commit: 'a'.repeat(40), pullRequests: [3], status: 'completed', conclusion: 'failure',
    startedAt: '2026-12-22T00:00:00Z', completedAt: '2026-12-22T00:02:15Z',
    steps: [
      { number: 1, name: 'Setup', status: 'completed', conclusion: 'success',
        startedAt: '2026-12-22T00:00:00Z', completedAt: '2026-12-22T00:00:00Z' },
      { number: 2, name: 'Test', status: 'completed', conclusion: 'failure',
        startedAt: '2026-12-22T00:00:10Z', completedAt: '2026-12-22T00:01:45Z' }
    ] };
  const runningJob = { key: 'org:repo:102', repository: 'org/repo', runId: 101, attempt: 1, jobId: 102,
    localRunnerId: 'runner-local', githubRunnerId: 7, runnerName: 'Runner', workflow: 'CI', jobName: 'Build',
    branch: 'main', commit: 'b'.repeat(40), pullRequests: [], status: 'in_progress', conclusion: null,
    startedAt: '2026-12-22T00:02:00Z', completedAt: null,
    steps: [{ number: 1, name: 'Compile', status: 'in_progress', conclusion: null,
      startedAt: '2026-12-22T00:02:30Z', completedAt: null }] };
  let report = { configured: true, status: 'ok', limited: true, runsScanned: 1, observedAt: '2026-12-22T00:00:00Z', jobs: [job, runningJob] };
  const urls = [];
  const fetch = async url => { urls.push(url); return { ok: true, json: async () => report }; };
  const intervals = [];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  runInNewContext(formatScript + '\n' + script, {
    document: { getElementById: get, createElement: node }, Date: FakeDate, fetch, AbortSignal, URLSearchParams,
    setInterval(fn, ms) { intervals.push([fn, ms]); }
  });
  await settle();
  assert.match(get('github-status').textContent, /Sample limited/);
  const row = get('github-rows').children[0];
  assert.equal(row.children[0].children[0].textContent, '<literal>');
  assert.equal(row.children[4].textContent, '2m 15s');
  row.children.at(-1).children[0].events.click();
  assert.equal(get('github-detail').open, true);
  assert.equal(get('github-link').href, 'https://github.com/org/repo/actions/runs/100/job/101');
  assert.equal(get('github-fields').children.at(-1).textContent, '2m 15s');
  assert.equal(get('github-steps').children[0].children[1].children[0].textContent, '<1s');
  const stepMeta = get('github-steps').children[1].children[1];
  assert.equal(stepMeta.children[0].textContent, '1m 35s');
  assert.equal(stepMeta.children[1].textContent, 'failure');
  get('github-close').events.click();

  // Open in-progress job and verify live ticking in both table and modal
  const runningRow = get('github-rows').children[1];
  assert.equal(runningRow.children[4].textContent, '1m 0s');
  runningRow.children.at(-1).children[0].events.click();
  assert.equal(get('github-fields').children.at(-1).textContent, '1m 0s');
  assert.equal(get('github-steps').children[0].children[1].children[0].textContent, '30s');
  now += 5000;
  intervals.find(([, ms]) => ms === 1000)[0]();
  assert.equal(runningRow.children[4].textContent, '1m 5s');
  assert.equal(get('github-fields').children.at(-1).textContent, '1m 5s');
  assert.equal(get('github-steps').children[0].children[1].children[0].textContent, '35s');
  get('github-close').events.click();

  report = { configured: true, status: 'unavailable', lastError: 'HTTP 403', runsScanned: 1, jobs: [job] };
  get('github-refresh').events.click(); await settle();
  assert.equal(urls.at(-1), '/api/github/jobs?refresh=1');
  assert.match(get('github-status').textContent, /HTTP 403/);
  assert.equal(get('github-table').hidden, false);

  report = { configured: false, status: 'disabled', jobs: [] };
  get('github-refresh').events.click(); await settle();
  assert.match(get('github-status').textContent, /Not configured/);
  assert.equal(get('github-table').hidden, true);
});
