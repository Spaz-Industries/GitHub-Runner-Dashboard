import { DatabaseSync } from 'node:sqlite';
import { constants, mkdirSync } from 'node:fs';
import { lstat, realpath, opendir, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { jobDataDir } from './jobs.js';
import { diagnosticMarker } from './diagnostics.js';

const LOG_NAME = /^(?:Runner|Worker)_\d{8}-\d{6}-utc\.log$/i;
const ID = /^[a-f0-9]{64}$/;
const DAY = 86400000;
const MAX_LOG = 2 * 1024 * 1024;
const CHUNK = 64 * 1024;
const MAX_FILES = 4096;
const MAX_ROOTS = 64;

export function logSettings(env = process.env) {
  function integer(name, fallback, min, max) {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw Error('Invalid diagnostic archive configuration');
    return value;
  }
  return {
    retentionDays: integer('DASHBOARD_LOG_RETENTION_DAYS', 365, 1, 3650),
    maxBytes: integer('DASHBOARD_LOG_MAX_BYTES', 5000000000, 1048576, 5000000000),
    details: env.DASHBOARD_DIAGNOSTIC_DETAILS === '1'
  };
}

// Treat arbitrary message bodies as potentially sensitive. Default to recognized
// event categories, not raw messages, and drop unstructured continuation lines.
export function sanitizeDiagnostic(line, details = false) {
  const match = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ?)\s+(INFO|WARN|WARNING|ERR|ERROR|DEBUG|TRACE)\s+([A-Za-z][A-Za-z0-9_.-]{0,63})\]\s*(.*)$/i.exec(line);
  if (!match) return '';
  const [, timestamp, severity, , message] = match;
  const prefix = '[' + timestamp + ' ' + severity.toUpperCase() + '] ';
  // Do not persist the supplied component name: it may itself contain arbitrary data.
  const sensitive = /token|password|passwd|secret|credential|authorization|cookie|private.?key|bearer|gh[pousr]_|github_pat_|-----BEGIN|[?&](?:sig|key|code)=/i;
  if (sensitive.test(message)) return prefix + '[sensitive diagnostic omitted]';
  const marker = diagnosticMarker(message, severity);
  if (marker) return prefix + marker;
  const categories = [
    [/job.*(?:request|receiv|dispatch)/i, 'Job request observed'],
    [/job.*(?:complet|finish|result)/i, 'Job completion diagnostic'],
    [/exception|error|fail/i, 'Error or exception diagnostic'],
    [/connect|session|listen/i, 'Connection or listener diagnostic'],
    [/worker|process/i, 'Worker or process diagnostic'],
    [/step|task/i, 'Step or task diagnostic'],
    [/start|initializ/i, 'Startup diagnostic'],
    [/cancel|stop|shutdown/i, 'Cancellation or shutdown diagnostic']
  ];
  // Opt-in detail mode additionally strips recognizable tokens, URLs, quoted values
  // and control characters; it cannot guarantee detection of all unknown secrets.
  if (details) {
    const clean = message.replace(/https?:\/\/\S+/gi, '[URL omitted]')
      .replace(/"[^"]*"|'[^']*'/g, '[quoted value omitted]')
      .replace(/[A-Za-z0-9_+/=-]{24,}/g, '[value omitted]')
      .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 1000);
    return prefix + clean;
  }
  return prefix + (categories.find(([pattern]) => pattern.test(message))?.[1] || 'Diagnostic event');
}

export function createLogStore(db, { maxBytes = 5000000000, retentionDays = 365, maxLogBytes = MAX_LOG, details = false } = {}) {
  db.exec('PRAGMA busy_timeout=2500; PRAGMA journal_mode=DELETE;');
  db.exec(`CREATE TABLE IF NOT EXISTS diagnostic_logs (
    id TEXT PRIMARY KEY, runner_id TEXT NOT NULL, runner_name TEXT NOT NULL,
    filename TEXT NOT NULL, modified INTEGER NOT NULL, cursor INTEGER NOT NULL,
    discard INTEGER NOT NULL, content TEXT NOT NULL, bytes INTEGER NOT NULL,
    truncated INTEGER NOT NULL, detail INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0
  ); CREATE INDEX IF NOT EXISTS diagnostic_recent ON diagnostic_logs(modified DESC,id);`);
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  db.exec('PRAGMA max_page_count=' + Math.max(32, Math.floor(maxBytes / pageSize)));
  const get = db.prepare('SELECT * FROM diagnostic_logs WHERE id=?');
  const insert = db.prepare(`INSERT INTO diagnostic_logs
    (id,runner_id,runner_name,filename,modified,cursor,discard,content,bytes,truncated,detail)
    VALUES (?,?,?,?,?,0,0,'',0,0,?) ON CONFLICT(id) DO NOTHING`);
  const update = db.prepare(`UPDATE diagnostic_logs SET modified=?,cursor=?,discard=?,
    content=content||?,bytes=bytes+?,truncated=? WHERE id=? AND retired=0`);
  const retire = db.prepare("UPDATE diagnostic_logs SET content='',bytes=0,retired=1 WHERE id=?");
  const oldest = db.prepare('SELECT id FROM diagnostic_logs WHERE retired=0 ORDER BY modified,id LIMIT 1');
  const usage = db.prepare('SELECT COALESCE(SUM(bytes),0) AS bytes FROM diagnostic_logs');
  const expire = db.prepare('DELETE FROM diagnostic_logs WHERE modified<?');
  const count = db.prepare('SELECT COUNT(*) AS n FROM diagnostic_logs');
  const oldestRecord = db.prepare('SELECT id,modified FROM diagnostic_logs ORDER BY modified,id LIMIT 1');
  const deleteRecord = db.prepare('DELETE FROM diagnostic_logs WHERE id=?');
  const list = db.prepare(`SELECT id,runner_id AS runnerId,runner_name AS runnerName,filename,
    modified,bytes,truncated FROM diagnostic_logs WHERE retired=0 AND detail=?
    AND (?='' OR runner_id=?) ORDER BY modified DESC,id LIMIT ? OFFSET ?`);
  const total = db.prepare("SELECT COUNT(*) AS n FROM diagnostic_logs WHERE retired=0 AND detail=? AND (?='' OR runner_id=?)");
  // Reserve space for SQLite/index overhead and cap the physical database separately.
  const payloadBudget = Math.floor(maxBytes * 0.75);
  function prune(now, extra = 0) {
    expire.run(now - retentionDays * DAY);
    while (usage.get().bytes + extra > payloadBudget) {
      const victim = oldest.get();
      if (!victim) break;
      retire.run(victim.id);
    }
  }
  return {
    prune,
    cursor(source, now) {
      if (source.modified < now - retentionDays * DAY) return null;
      let row = get.get(source.id);
      if (!row) {
        if (count.get().n >= MAX_FILES) {
          const victim = oldestRecord.get();
          if (!victim || source.modified <= victim.modified) return null;
          deleteRecord.run(victim.id);
        }
        insert.run(source.id, source.runnerId, source.runnerName, source.filename, source.modified, +details);
        row = get.get(source.id);
      }
      return row.retired || row.truncated ? null : { offset: row.cursor, discard: !!row.discard };
    },
    append(source, cursor, lines, now) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = get.get(source.id);
        if (!row || row.retired || row.truncated) { db.exec('COMMIT'); return; }
        const text = lines.length ? lines.join('\n') + '\n' : '';
        const bytes = Buffer.byteLength(text);
        const truncated = row.bytes + bytes > maxLogBytes || bytes > payloadBudget;
        if (!truncated) prune(now, bytes);
        update.run(source.modified, cursor.offset, +cursor.discard, truncated ? '' : text,
          truncated ? 0 : bytes, +truncated, source.id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    markTruncated(id) {
      db.prepare('UPDATE diagnostic_logs SET truncated=1 WHERE id=?').run(id);
    },
    list({ runner = '', limit = 50, offset = 0 } = {}) {
      return { logs: list.all(+details, runner, runner, limit, offset).map(x => ({ ...x })),
        total: total.get(+details, runner, runner).n, archivedBytes: usage.get().bytes, capacityLimited: count.get().n >= MAX_FILES };
    },
    read(id) {
      const row = ID.test(id) ? get.get(id) : null;
      return row && !row.retired && row.detail === +details ? { content: row.content, truncated: !!row.truncated } : null;
    },
    close() { db.close(); }
  };
}

export function openLogStore(settings, directory = jobDataDir()) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(directory, 'diagnostics.sqlite'));
  try { return createLogStore(db, settings); } catch (error) { db.close(); throw error; }
}

function samePath(a, b) { return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; }

// Windows realpath may expand DOS 8.3 components (including the runner's TEMP
// directory). Verify each component is a real directory before accepting the
// canonical spelling; never treat a symlink or junction as a harmless alias.
async function directoryChain(directory, io, paths) {
  let current = directory;
  let leaf;
  while (true) {
    const stat = await io.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    leaf ??= stat;
    const parent = paths.dirname(current);
    if (parent === current) return leaf;
    current = parent;
  }
}

export async function canonicalDirectory(directory, {
  io = { lstat, realpath }, paths = path, platform = process.platform
} = {}) {
  if (!paths.isAbsolute(directory)) return null;
  const original = paths.normalize(directory);
  const initial = await directoryChain(original, io, paths);
  if (!initial) return null;
  const canonical = await io.realpath(original);
  const equal = platform === 'win32' ? canonical.toLowerCase() === original.toLowerCase() : canonical === original;
  if (equal) return canonical;
  // Only Windows short-name aliases are expected here. Check both chains and
  // require the same filesystem object; do not allow a reparse-point redirect.
  if (platform !== 'win32' || !paths.isAbsolute(canonical)) return null;
  const resolved = await directoryChain(canonical, io, paths);
  if (!resolved || initial.dev !== resolved.dev || initial.ino !== resolved.ino ||
      initial.birthtimeMs !== resolved.birthtimeMs) return null;
  return canonical;
}
export async function diagnosticFiles(roots, cutoff, details = false) {
  const files = [];
  let partial = false, scanned = 0;
  for (const root of roots.slice(0, MAX_ROOTS)) {
    try {
      const directory = await canonicalDirectory(path.join(root.root, '_diag'));
      if (!directory) { partial = true; continue; }
      const dir = await opendir(directory);
      for await (const entry of dir) {
        if (++scanned > MAX_FILES) { partial = true; break; }
        if (!entry.isFile() || !LOG_NAME.test(entry.name)) continue;
        const filename = path.join(directory, entry.name);
        const stat = await lstat(filename).catch(() => null);
        if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.mtimeMs < cutoff) continue;
        const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(':');
        const id = createHash('sha256').update(JSON.stringify([directory, root.runnerId, entry.name, identity, details])).digest('hex');
        files.push({ id, runnerId: root.runnerId, runnerName: root.runnerName, filename: entry.name,
          path: filename, modified: Math.trunc(stat.mtimeMs), size: stat.size, identity });
        if (files.length >= MAX_FILES) { partial = true; break; }
      }
      if (files.length >= MAX_FILES || scanned > MAX_FILES) break;
    } catch { partial = true; }
  }
  files.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id));
  return { files, partial };
}
export async function readDiagnostic(source, cursor, details) {
  const directory = await canonicalDirectory(path.dirname(source.path));
  if (!directory || !samePath(directory, path.dirname(source.path))) throw Error('Unsafe diagnostics directory');
  const before = await lstat(source.path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      !samePath(await realpath(source.path), source.path)) throw Error('Unsafe diagnostic file');
  const file = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 ||
        [stat.dev, stat.ino, stat.birthtimeMs].join(':') !== source.identity) throw Error('Diagnostic source changed');
    if (stat.size < cursor.offset) return { truncated: true };
    const buffer = Buffer.alloc(Math.min(CHUNK, stat.size - cursor.offset));
    if (!buffer.length) return null;
    const { bytesRead } = await file.read(buffer, 0, buffer.length, cursor.offset);
    const raw = buffer.subarray(0, bytesRead);
    const end = raw.lastIndexOf(10);
    if (end < 0) return raw.length === CHUNK
      ? { cursor: { offset: cursor.offset + raw.length, discard: true }, lines: [] } : null;
    const lines = raw.subarray(0, end).toString('utf8').split('\n');
    if (cursor.discard) lines.shift();
    return { cursor: { offset: cursor.offset + end + 1, discard: false },
      lines: lines.map(line => sanitizeDiagnostic(line.replace(/\r$/, ''), details)).filter(Boolean) };
  } finally { await file.close(); }
}

export function createLogCollector({ getSnapshot, settings = logSettings(), openStore = () => openLogStore(settings),
  intervalMs = 5000, now = Date.now, onError = () => {} }) {
  let store, timer, inFlight, stopped = false, rotation = 0;
  let state = { status: 'waiting', lastPollAt: null, lastSuccessfulPollAt: null, details: settings.details };
  function collect() {
    if (stopped) return Promise.resolve();
    if (!inFlight) inFlight = (async () => {
      const at = now();
      state.lastPollAt = new Date(at).toISOString();
      try {
        store ??= openStore();
        store.prune(at);
        const snapshot = await getSnapshot();
        const roots = snapshot.diagnosticRoots || [];
        const { files, partial } = await diagnosticFiles(roots, at - settings.retentionDays * DAY, settings.details);
        let failed = partial || !roots.length;
        const pending = files.filter(source => {
          const cursor = store.cursor(source, at);
          return cursor && source.size !== cursor.offset;
        });
        if (pending.length > 16) failed = true;
        // Rotate through pending files, taking no more than 16 bounded reads per poll.
        for (let i = 0; i < Math.min(16, pending.length); i++) {
          const source = pending[(rotation + i) % pending.length];
          try {
            const cursor = store.cursor(source, at);
            if (!cursor) continue;
            const result = await readDiagnostic(source, cursor, settings.details);
            if (result?.truncated) store.markTruncated(source.id);
            else if (result) {
              store.append(source, result.cursor, result.lines, at);
              if (source.size - result.cursor.offset >= CHUNK) failed = true;
            }
          } catch { failed = true; }
        }
        if (pending.length) rotation = (rotation + 16) % pending.length;
        state.status = failed ? 'partial' : 'ok';
        if (!failed) state.lastSuccessfulPollAt = state.lastPollAt;
      } catch {
        state.status = 'unavailable';
        onError('Diagnostic collection unavailable; retrying automatically.');
      }
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  }
  return {
    collect,
    start() {
      if (timer || stopped) return;
      void collect();
      timer = setInterval(() => { void collect(); }, intervalMs);
      timer.unref();
    },
    history(page) {
      return { collection: { ...state }, ...(store?.list(page) || { logs: [], total: 0, archivedBytes: 0 }) };
    },
    read(id) { return store?.read(id) || null; },
    async stop() {
      stopped = true; clearInterval(timer); await inFlight; store?.close(); store = undefined;
    }
  };
}
