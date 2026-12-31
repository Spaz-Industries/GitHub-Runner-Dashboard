import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('trends UI renders local utilization, buckets, GitHub outcomes, filters and handles errors safely', async () => {
  const formatScript = await readFile(new URL('../public/format.js', import.meta.url), 'utf8');
  const script = await readFile(new URL('../public/trends.js', import.meta.url), 'utf8');
  const nodes = new Map(), calls = [];
  const node = () => ({ children: [], events: {}, attrs: {}, value: '',
    addEventListener(name, handler) { this.events[name] = handler; },
    setAttribute(name, value) { this.attrs[name] = value; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; } });
  const get = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  get('trends-window').value = '7d';
  get('trends-runner').value = '';

  let payload = {
    window: '7d',
    windowSeconds: 604800,
    local: {
      collection: { status: 'ok' },
      truncated: false,
      totalExecutions: 4,
      activeExecutions: 1,
      exitedExecutions: 3,
      duration: { count: 3, avgSeconds: 120, medianSeconds: 90, p95Seconds: 200 },
      runners: [{
        runnerId: 'r-1', runnerName: '<literal-runner>', executions: 4, active: 1, exited: 3,
        busySeconds: 3600, utilizationPct: 12.5,
        duration: { count: 3, avgSeconds: 120, medianSeconds: 90, p95Seconds: 200 }
      }],
      buckets: [{ label: '12-23', executions: 4, exited: 3, busySeconds: 3600, avgDurationSeconds: 120 }]
    },
    github: {
      configured: true,
      status: 'ok',
      limited: true,
      runsScanned: 5,
      completedJobs: 3,
      success: 2,
      failure: 1,
      cancelled: 0,
      other: 0,
      successRatePct: 66.7,
      duration: { count: 3, avgSeconds: 95, medianSeconds: 80, p95Seconds: 150 },
      repositories: [{ repository: 'org/repo', total: 3, completed: 3, inProgress: 0, success: 2, failure: 1, cancelled: 0, other: 0, successRatePct: 66.7, duration: { count: 3, avgSeconds: 95, medianSeconds: 80, p95Seconds: 150 } }],
      runners: [{ localRunnerId: 'r-1', total: 3, completed: 3, inProgress: 0, success: 2, failure: 1, cancelled: 0, other: 0, successRatePct: 66.7, duration: { count: 3, avgSeconds: 95, medianSeconds: 80, p95Seconds: 150 } }]
    }
  };
  let fail = false;
  const fetch = async url => {
    calls.push(url);
    return { ok: !fail, json: async () => payload };
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));

  runInNewContext(formatScript + '\n' + script, { document: { getElementById: get, createElement: node }, fetch, AbortSignal, URLSearchParams, setInterval() {} });
  await settle();

  assert.match(calls[0], /\/api\/trends\?window=7d&runner=/);
  assert.equal(get('trends-local-total').textContent, '4');
  assert.equal(get('trends-gh-rate').textContent, '66.7%');
  assert.match(get('trends-status').textContent, /GitHub sample limited/);
  assert.equal(get('trends-local-rows').children[0].children[0].children[0].textContent, '<literal-runner>');
  assert.equal(get('trends-repo-rows').children[0].children[0].textContent, 'org/repo');
  assert.equal(get('trends-gh-empty').hidden, true);

  // Switch window to 24h and unconfigured GitHub state
  get('trends-window').value = '24h';
  get('trends-runner').value = 'r-1';
  payload = {
    ...payload,
    window: '24h',
    github: { configured: false, status: 'disabled', limited: false, runsScanned: 0, completedJobs: 0, success: 0, failure: 0, cancelled: 0, other: 0, successRatePct: null, duration: { count: 0 }, repositories: [], runners: [] }
  };
  get('trends-window').events.change();
  await settle();
  assert.match(calls.at(-1), /window=24h&runner=r-1/);
  assert.equal(get('trends-gh-rate').textContent, '—');
  assert.equal(get('trends-gh-empty').hidden, false);
  assert.match(get('trends-gh-empty').textContent, /not configured/);

  // Failure clears tables and shows graceful message
  fail = true;
  get('trends-refresh').events.click();
  await settle();
  assert.match(get('trends-status').textContent, /Trends unavailable/);
  assert.equal(get('trends-local-table').hidden, true);
  assert.equal(get('trends-refresh').disabled, false);
});
