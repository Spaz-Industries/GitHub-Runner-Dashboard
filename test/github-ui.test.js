import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('workflow UI renders job and step durations and opens job details', async () => {
  const script = await readFile(new URL('../public/github.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const node = () => ({ children: [], events: {},
    addEventListener(name, handler) { this.events[name] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    showModal() { this.open = true; }, close() { this.open = false; } });
  const get = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const job = { key: 'org:repo:101', repository: 'org/repo', runId: 100, attempt: 2, jobId: 101,
    localRunnerId: 'runner-local', githubRunnerId: 7, runnerName: 'Runner', workflow: 'CI', jobName: '<literal>',
    branch: 'main', commit: 'a'.repeat(40), pullRequests: [3], status: 'completed', conclusion: 'failure',
    startedAt: '2026-12-22T00:00:00Z', completedAt: '2026-12-22T00:02:15Z',
    steps: [{ number: 1, name: 'Test', status: 'completed', conclusion: 'failure',
      startedAt: '2026-12-22T00:00:10Z', completedAt: '2026-12-22T00:01:45Z' }] };
  let report = { configured: true, status: 'ok', limited: true, runsScanned: 1, observedAt: '2026-12-22T00:00:00Z', jobs: [job] };
  const fetch = async () => ({ ok: true, json: async () => report });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  runInNewContext(script, { document: { getElementById: get, createElement: node }, fetch, AbortSignal, URLSearchParams, setInterval() {} });
  await settle();
  assert.match(get('github-status').textContent, /Sample limited/);
  const row = get('github-rows').children[0];
  assert.equal(row.children[0].children[0].textContent, '<literal>');
  assert.equal(row.children[4].textContent, '2m 15s');
  row.children.at(-1).children[0].events.click();
  assert.equal(get('github-detail').open, true);
  assert.equal(get('github-link').href, 'https://github.com/org/repo/actions/runs/100/job/101');
  assert.equal(get('github-fields').children.at(-1).textContent, '2m 15s');
  const stepMeta = get('github-steps').children[0].children[1];
  assert.equal(stepMeta.children[0].textContent, '1m 35s');
  assert.equal(stepMeta.children[1].textContent, 'failure');
  get('github-close').events.click();
  report = { configured: false, status: 'disabled', jobs: [] };
  get('github-refresh').events.click(); await settle();
  assert.match(get('github-status').textContent, /Not configured/);
  assert.equal(get('github-table').hidden, true);
});
