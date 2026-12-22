import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('diagnostics UI filters by runner, searches events and offers archived download', async () => {
  const script = await readFile(new URL('../public/logs.js', import.meta.url), 'utf8');
  const nodes = new Map(), events = {}, requests = [];
  const node = () => ({ children: [], events: {},
    addEventListener(name, callback) { this.events[name] = callback; },
    fire(name, arg = {}) { this.events[name]?.(arg); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this[name] = value; },
    showModal() { this.open = true; },
    close() { this.open = false; this.fire('close'); },
    scrollIntoView() {}
  });
  const get = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const id = 'a'.repeat(64);
  const fetch = async url => {
    requests.push(url);
    return { ok: true, json: async () => url.startsWith('/api/logs?')
      ? { logs: [{ id, runnerName: 'Runner A', filename: 'Worker_20260101-000000-utc.log',
        modified: Date.now(), bytes: 15, truncated: 0 }], total: 1, archivedBytes: 15,
        collection: { status: 'ok', details: false } }
      : { lines: ['[INFO] <literal event>'], total: 1, truncated: false } };
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  runInNewContext(script, { document: { getElementById: get, createElement: node,
    addEventListener(name, callback) { events[name] = callback; } },
    fetch, AbortSignal, URLSearchParams, setInterval() {} });
  await settle();
  assert.match(get('logs-health').textContent, /Safe event summaries/);
  events['runner-diagnostics']({ detail: 'runner-A' });
  await settle();
  assert.match(requests.at(-1), /runner=runner-A/);
  get('logs-rows').children[0].children.at(-1).children[0].fire('click');
  await settle();
  assert.equal(get('log-detail').open, true);
  assert.equal(get('log-output').textContent, '[INFO] <literal event>');
  assert.equal(get('log-download').href, '/api/logs/' + id + '/download');
  get('log-search').value = 'warning';
  get('log-search-form').fire('submit', { preventDefault() {} });
  await settle();
  assert.match(requests.at(-1), /q=warning/);
  get('log-close').fire('click');
  assert.equal(get('log-detail').open, false);
  events['diagnostic-source']({ detail: { id, runnerName: 'Runner A', filename: 'Worker_20260101-000000-utc.log' } });
  await settle();
  assert.equal(get('log-detail').open, true);
  assert.match(requests.at(-1), new RegExp('/api/logs/' + id));
});
