import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from '../src/server.js';

const { version } = createRequire(import.meta.url)('../package.json');
const commit = 'a'.repeat(64);

test('health information identifies the running package and supplied deployment commit', async () => {
  const previous = process.env.DASHBOARD_COMMIT;
  process.env.DASHBOARD_COMMIT = commit;
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    const health = await fetch(url + '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await health.json(), { version, commit });
    assert.match(await (await fetch(url)).text(), /id="build-stamp"/);
    delete process.env.DASHBOARD_COMMIT;
    assert.deepEqual(await (await fetch(url + '/healthz')).json(), { version, commit: null });
  } finally {
    if (previous === undefined) delete process.env.DASHBOARD_COMMIT;
    else process.env.DASHBOARD_COMMIT = previous;
    server.close();
    await once(server, 'close');
  }
});

test('dashboard refreshes the running version independently of runner status', async () => {
  const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, {
      addEventListener(name, handler) { this[name] = handler; }
    });
    return nodes.get(id);
  };
  let health = { version: '1.1.1', commit };
  let fail = false;
  const requests = [];
  runInNewContext(script, {
    document: { getElementById },
    setInterval() {},
    AbortSignal,
    fetch: async (url, options) => {
      requests.push([url, options.cache]);
      // A status collection failure must not hide a successful build stamp.
      if (url !== '/healthz' || fail) throw Error('Unavailable');
      return { ok: true, json: async () => health };
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  const stamp = getElementById('build-stamp');
  const refresh = getElementById('refresh');
  assert.equal(stamp.textContent, 'v1.1.1 · ' + commit.slice(0, 12));
  assert.equal(stamp.title, 'Running commit: ' + commit);
  assert.deepEqual(requests[0], ['/healthz', 'no-store']);
  health = { version: '1.2.0', commit: 'b'.repeat(40) };
  await refresh.click();
  assert.equal(stamp.textContent, 'v1.2.0 · ' + 'b'.repeat(12));
  health = { version: '1.2.0', commit: null };
  await refresh.click();
  assert.equal(stamp.textContent, 'v1.2.0 · Commit unavailable');
  fail = true;
  await refresh.click();
  assert.equal(stamp.textContent, 'Build version unavailable');
  assert.equal(stamp.title, '');
});

test('local runners table renders start timestamps and live ticking durations for listener and worker', async () => {
  const formatScript = await readFile(new URL('../public/format.js', import.meta.url), 'utf8');
  const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const makeNode = (tag = '') => ({
    tag, children: [],
    addEventListener(name, handler) { this[name] = handler; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; }
  });
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  let now = Date.parse('2026-12-30T12:05:30Z');
  const intervals = [];
  const statusPayload = {
    hostname: 'build-vm', platform: 'Windows', logicalCpus: 8, uptimeSeconds: 3600,
    memory: { total: 16e9, used: 4e9 }, observedAt: '2026-12-30T12:05:30Z', warnings: [],
    runners: [{
      id: 'actions.runner.Spaz-Industries.Win', name: 'Win', service: 'actions.runner.Spaz-Industries.Win',
      state: 'Running', detail: 'Auto', status: 'busy', listenerPids: [105], workerPids: [106],
      listenerStartedAt: '2026-12-22T10:00:00Z', workerStartedAt: '2026-12-30T12:04:00Z'
    }, {
      id: 'actions.runner.Spaz-Industries.Idle', name: 'Idle', service: 'actions.runner.Spaz-Industries.Idle',
      state: 'Running', detail: 'Auto', status: 'listening', listenerPids: [205], workerPids: [],
      listenerStartedAt: '2026-12-22T10:00:00Z', workerStartedAt: null
    }]
  };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const ctx = {
    document: { getElementById, createElement: makeNode },
    Date: FakeDate,
    setInterval(fn, ms) { intervals.push([fn, ms]); },
    AbortSignal,
    fetch: async url => ({ ok: true, json: async () => url === '/healthz' ? { version: '1.5.0', commit } : statusPayload })
  };
  runInNewContext(formatScript + '\n' + script, ctx);
  await new Promise(resolve => setImmediate(resolve));
  const busyRow = getElementById('rows').children[0];
  const idleRow = getElementById('rows').children[1];
  assert.equal(busyRow.children.length, 6);
  // Active worker duration is primary and highlighted; listener uptime is muted subtext
  assert.equal(busyRow.children[4].children[0].textContent, '1m 30s');
  assert.equal(busyRow.children[4].children[0].className, 'duration-active');
  assert.match(busyRow.children[4].children[1].textContent, /^Up: 8d 2h 5m$/);
  // Combined PIDs cell
  assert.equal(busyRow.children[5].children[0].textContent, 'L: 105');
  assert.equal(busyRow.children[5].children[1].textContent, 'W: 106');
  // Idle runner still ticks seconds visibly even when up for multiple days
  assert.equal(idleRow.children[4].children[0].textContent, '8d 2h 5m 30s');
  now += 5000;
  const ticker = intervals.find(([, ms]) => ms === 1000);
  assert.ok(ticker);
  ticker[0]();
  assert.equal(busyRow.children[4].children[0].textContent, '1m 35s');
  assert.equal(idleRow.children[4].children[0].textContent, '8d 2h 5m 35s');
});
