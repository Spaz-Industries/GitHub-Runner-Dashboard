import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('findings render safe text, indicate sampled coverage, and link evidence', async () => {
  const script = await readFile(new URL('../public/diagnostics.js', import.meta.url), 'utf8');
  const nodes = new Map(), events = [];
  const node = () => ({ children: [], handlers: {},
    addEventListener(name, handler) { this.handlers[name] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; } });
  const get = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const source = { id: 'a'.repeat(64), runnerName: 'A', filename: 'Worker_20261222-000000-utc.log' };
  const finding = { confidence: 'observed', category: 'infrastructure', title: 'Storage exhausted',
    runnerName: '<literal runner>', scope: 'archive', count: 2, files: 1,
    evidence: 'Disk-space error', action: 'Check disk space', lastSeen: '2026-12-22T00:00:00Z', source };
  let report = { host: [], findings: [finding], coverage: { scanned: 1, total: 20, limited: 1,
    missing: 0, findingsTotal: 1, collection: { status: 'partial' } } };
  let fail = false;
  const fetch = async () => ({ ok: !fail, json: async () => report });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  runInNewContext(script, { document: { getElementById: get, createElement: node, dispatchEvent: event => events.push(event) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    fetch, AbortSignal, setInterval() {} });
  await settle();
  assert.match(get('insights-coverage').textContent, /1 of 20/);
  assert.match(get('insights-coverage').textContent, /partial/);
  const card = get('insights-results').children[0];
  assert.match(card.children[2].textContent, /<literal runner>/);
  card.children.at(-1).handlers.click();
  assert.equal(events[0].type, 'diagnostic-source');
  assert.equal(events[0].detail.id, source.id);
  report = { ...report, findings: [] };
  get('insights-refresh').handlers.click(); await settle();
  assert.match(get('insights-empty').textContent, /does not establish/);
  assert.equal(get('insights-empty').hidden, false);
  fail = true;
  get('insights-refresh').handlers.click(); await settle();
  assert.match(get('insights-coverage').textContent, /unavailable/);
  assert.equal(get('insights-results').children.length, 0);
  assert.equal(get('insights-refresh').disabled, false);
});
