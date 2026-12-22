import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { diagnosticMarker, archiveInsights, hostInsights } from '../src/diagnostics.js';
import { sanitizeDiagnostic, createLogStore } from '../src/logs.js';
import { createServer } from '../src/server.js';

const fixtures = [
  ['ENOSPC on private-file', 'disk-full'],
  ['System.OutOfMemoryException', 'memory-exhausted'],
  ['Access is denied', 'access-denied'],
  ['getaddrinfo ENOTFOUND', 'network-dns'],
  ['ECONNRESET', 'network-connection'],
  ['TaskAgentSessionConflictException', 'session-conflict'],
  ['npm ERR! ERESOLVE', 'dependency-conflict'],
  ['There were failing tests', 'test-failure'],
  ['Process completed with exit code 42', 'process-exit'],
  ['Tag must match package.json', 'version-mismatch']
];
const line = (message, severity = 'ERR', time = '00:00:00') =>
  '[2026-12-22 ' + time + 'Z ' + severity + ' Worker] ' + message;

test('fixed diagnostic markers classify specific signatures and never expose raw evidence', () => {
  for (const [message, id] of fixtures) {
    assert.equal(diagnosticMarker(message, 'ERR'), 'Diagnostic finding: ' + id);
    for (const details of [false, true]) {
      assert.equal(sanitizeDiagnostic(line(message + ' arbitrary-private-value'), details),
        '[2026-12-22 00:00:00Z ERR] Diagnostic finding: ' + id);
    }
  }
  assert.equal(diagnosticMarker('Process completed with exit code 0', 'ERR'), null);
  assert.equal(diagnosticMarker('ENOSPC', 'INFO'), null);
  assert.match(sanitizeDiagnostic(line('ENOSPC password=private')), /sensitive diagnostic omitted/);
  assert.equal(diagnosticMarker('Worker failed unexpectedly', 'ERROR'), null);
});

test('archives aggregate by runner and signature, preserving counts, timestamps and source IDs', () => {
  const now = Date.now();
  const store = createLogStore(new DatabaseSync(':memory:'));
  const add = (id, runner, lines) => {
    const source = { id: id.repeat(64), runnerId: runner, runnerName: runner,
      filename: 'Worker_20260101-000000-utc.log', modified: now };
    store.cursor(source, now);
    store.append(source, { offset: 100, discard: false }, lines.map(x => sanitizeDiagnostic(x)), now);
  };
  try {
    add('a', 'Runner A', [line('ENOSPC'), line('ENOSPC', 'WARN', '00:00:01'), line('ENOSPC', 'INFO'), line('ENOSPC password=private')]);
    add('b', 'Runner A', [line('ENOSPC', 'ERR', '00:00:03'), line('Worker failed unexpectedly'), line('success', 'INFO')]);
    add('c', 'Runner B', [line('ENOSPC')]);
    const logs = { history: page => ({ ...store.list(page), collection: { status: 'ok' } }), read: store.read };
    const report = archiveInsights(logs);
    const a = report.findings.find(x => x.runnerId === 'Runner A' && x.id === 'disk-full');
    assert.equal(a.count, 3); assert.equal(a.files, 2); assert.equal(a.source.id, 'b'.repeat(64));
    assert.equal(a.firstSeen, '2026-12-22T00:00:00.000Z');
    assert.equal(a.lastSeen, '2026-12-22T00:00:03.000Z');
    assert.equal(a.confidence, 'observed');
    assert.equal(report.findings.find(x => x.id === 'unclassified-error').confidence, 'suspected');
    assert.equal(report.findings.find(x => x.runnerId === 'Runner B').count, 1);
    assert.equal(report.coverage.scanned, 3);
    assert.doesNotMatch(JSON.stringify(report), /password|arbitrary-private-value/);
    assert.ok(report.findings.every(x => x.action && !Object.hasOwn(x, 'pattern')));
    assert.equal(archiveInsights(logs, 'Runner B').findings.length, 1);
  } finally { store.close(); }
});

test('analysis is bounded and accurately reports incomplete sources', () => {
  const logs = { history: ({ limit }) => {
    assert.equal(limit, 12);
    return { logs: Array.from({ length: limit }, (_, i) => ({ id: String(i), runnerId: 'A' })),
      total: 50, collection: { status: 'partial' } };
  }, read: id => id === '0' ? null : { content: '', truncated: id === '1' } };
  const { findings, coverage } = archiveInsights(logs);
  assert.deepEqual(findings, []);
  assert.equal(coverage.scanned, 11);
  assert.equal(coverage.total, 50);
  assert.equal(coverage.limited, 1);
  assert.equal(coverage.missing, 1);
});

test('host findings indicate observed pressure/services, not inferred failed jobs', () => {
  const snapshot = { memory: { total: 100, used: 93 }, runners: [
    { id: 'A', name: 'A', status: 'stopped' }, { id: 'B', name: 'B', status: 'attention' },
    { id: 'C', name: 'C', status: 'busy' }, { id: 'D', name: 'D', status: 'unknown' }] };
  assert.deepEqual(hostInsights(snapshot).map(x => x.id), ['memory-pressure', 'service-stopped', 'service-attention']);
  assert.deepEqual(hostInsights({ memory: { total: 100, used: 89 }, runners: [] }), []);
});

test('diagnostics endpoint is read-only, uses available archives and never exposes raw lines', async () => {
  const log = { id: 'a'.repeat(64), runnerId: 'A', runnerName: 'A', filename: 'Worker_20260101-000000-utc.log' };
  const logs = { history: () => ({ logs: [log], total: 1, collection: { status: 'ok' } }),
    read: () => ({ content: sanitizeDiagnostic(line('permission denied /private/path')), truncated: false }) };
  const server = createServer(async () => ({ memory: { used: 99, total: 100 }, observedAt: '2026-12-22T00:00:00Z' }), null, logs);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const response = await fetch(base + '/api/diagnostics');
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.findings[0].id, 'access-denied');
    assert.equal(report.host[0].id, 'memory-pressure');
    assert.doesNotMatch(JSON.stringify(report), /private\/path/);
    assert.equal((await fetch(base + '/api/diagnostics', { method: 'POST' })).status, 405);
    assert.equal((await fetch(base + '/diagnostics.js')).status, 200);
  } finally { server.close(); await once(server, 'close'); }
});
