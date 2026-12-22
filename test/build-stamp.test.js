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
