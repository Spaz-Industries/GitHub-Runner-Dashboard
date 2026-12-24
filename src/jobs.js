import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const releaseDir = fileURLToPath(new URL('../', import.meta.url));

export function jobDataDir({ env = process.env, platform = process.platform,
  home = os.homedir(), release = releaseDir } = {}) {
  if (env.DASHBOARD_DATA_DIR) return path.resolve(env.DASHBOARD_DATA_DIR);
  // The existing supervisor sets DASHBOARD_COMMIT and runs inside releases/<version>.
  // No supervisor reinstall is necessary; derive the stable deployment root.
  if (env.DASHBOARD_COMMIT) return path.resolve(release, '..', '..', 'data');
  const root = platform === 'win32' ? env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  return path.join(root, 'GitHubRunnerDashboard');
}

export function openJobStore(directory = jobDataDir()) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return createJobStore(new DatabaseSync(path.join(directory, 'jobs.sqlite')));
}

export function jobPage({ limit = 100, offset = 0, q = '', state = 'all' } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
      !Number.isSafeInteger(offset) || offset < 0 ||
      typeof q !== 'string' || q.length > 200 ||
      !['all', 'observed_running', 'worker_exited'].includes(state)) {
    throw new RangeError('Invalid job page or filter');
  }
  return { limit, offset, q: q.trim(), state };
}

export function createJobStore(db) {
  try {
    db.exec('PRAGMA busy_timeout = 2500;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS executions (
        id INTEGER PRIMARY KEY,
        pid INTEGER NOT NULL,
        process_started_at TEXT NOT NULL,
        runner_id TEXT NOT NULL,
        runner_name TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        exit_observed_at TEXT,
        UNIQUE(pid, process_started_at)
      );
      CREATE INDEX IF NOT EXISTS executions_recent ON executions(first_seen_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS executions_exit ON executions(exit_observed_at);
    `);
  } catch (error) { db.close(); throw error; }
  const insert = db.prepare(`INSERT INTO executions
      (pid, process_started_at, runner_id, runner_name, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(pid, process_started_at) DO UPDATE SET
        last_seen_at = excluded.last_seen_at, exit_observed_at = NULL`);
  const touch = db.prepare(`UPDATE executions SET last_seen_at = ?, exit_observed_at = NULL
      WHERE pid = ? AND process_started_at = ?`);
  const active = db.prepare('SELECT pid, process_started_at FROM executions WHERE exit_observed_at IS NULL');
  const finish = db.prepare('UPDATE executions SET exit_observed_at = ? WHERE pid = ? AND process_started_at = ?');
  // Bound parameters and literal substring matching: no wildcard or SQL interpolation.
  const where = `WHERE (? = 'all'
    OR (? = 'observed_running' AND exit_observed_at IS NULL)
    OR (? = 'worker_exited' AND exit_observed_at IS NOT NULL))
    AND (? = '' OR instr(lower(runner_name), lower(?)) > 0
      OR instr(lower(runner_id), lower(?)) > 0
      OR instr(CAST(pid AS TEXT), ?) > 0 OR instr(CAST(id AS TEXT), ?) > 0)`;
  const params = ({ state, q }) => [state, state, state, q, q, q, q, q];
  const count = db.prepare(`SELECT COUNT(*) AS total FROM executions ${where}`);
  const activeCount = db.prepare('SELECT COUNT(*) AS total FROM executions WHERE exit_observed_at IS NULL');
  const list = db.prepare(`SELECT id, pid, process_started_at AS processStartedAt,
      runner_id AS runnerId, runner_name AS runnerName,
      first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt,
      exit_observed_at AS exitObservedAt,
      CASE WHEN exit_observed_at IS NULL THEN 'observed_running' ELSE 'worker_exited' END AS state
      FROM executions ${where} ORDER BY first_seen_at DESC, id DESC LIMIT ? OFFSET ?`);
  const rangeQuery = db.prepare(`SELECT id, pid, process_started_at AS processStartedAt,
      runner_id AS runnerId, runner_name AS runnerName,
      first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt,
      exit_observed_at AS exitObservedAt
      FROM executions
      WHERE (? IS NULL OR exit_observed_at IS NULL OR exit_observed_at >= ?)
      ORDER BY first_seen_at DESC, id DESC LIMIT ?`);
  function readPage(options) {
    const page = jobPage(options);
    const values = params(page);
    return {
      jobs: list.all(...values, page.limit, page.offset).map(row => ({ ...row })),
      total: count.get(...values).total,
      activeTotal: activeCount.get().total
    };
  }
  function inRange({ since = null, limit = 5000 } = {}) {
    if ((since !== null && (typeof since !== 'string' || !Number.isFinite(Date.parse(since)))) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
      throw new RangeError('Invalid job range');
    }
    const rows = rangeQuery.all(since, since, limit + 1);
    return {
      jobs: rows.slice(0, limit).map(row => ({ ...row })),
      truncated: rows.length > limit
    };
  }
  return {
    record(observation, at) {
      // Failed process discovery is not evidence of an exit.
      if (!observation?.available) return false;
      const workers = new Map(observation.workers.map(w => [w.pid, w]));
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const worker of workers.values()) {
          if (!worker.startedAt) continue;
          if (worker.runnerId) insert.run(worker.pid, worker.startedAt, worker.runnerId, worker.runnerName, at, at);
          else touch.run(at, worker.pid, worker.startedAt);
        }
        for (const row of active.all()) {
          const worker = workers.get(row.pid);
          // A PID with unavailable start time could still be the same worker.
          if (!worker || (worker.startedAt && worker.startedAt !== row.process_started_at)) {
            finish.run(at, row.pid, row.process_started_at);
          }
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return true;
    },
    list(options) { return readPage(options).jobs; },
    page: readPage,
    inRange,
    close() { db.close(); }
  };
}

// One periodic, non-overlapping collection loop, independent of HTTP clients.
export function createJobCollector({ getSnapshot, openStore = openJobStore, intervalMs = 5000,
  now = () => new Date().toISOString(), onError = () => {} }) {
  let store, inFlight, timer, stopped = false;
  let state = { status: 'waiting', lastPollAt: null, lastSuccessfulPollAt: null };
  function collect() {
    if (stopped) return Promise.resolve();
    if (!inFlight) inFlight = (async () => {
      try {
        const snapshot = await getSnapshot();
        const at = snapshot.observedAt || now();
        state.lastPollAt = at;
        store ??= openStore();
        const recorded = store.record(snapshot.jobObservation, at);
        const complete = recorded && snapshot.jobObservation.workers.every(w => w.startedAt && w.runnerId);
        state.status = complete ? 'ok' : 'partial';
        if (complete) state.lastSuccessfulPollAt = at;
      } catch {
        state.status = 'unavailable';
        state.lastPollAt = now();
        onError('Job collection unavailable; retrying automatically.');
      }
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  }
  return {
    collect,
    start() {
      if (stopped || timer) return;
      void collect();
      timer = setInterval(() => { void collect(); }, intervalMs);
      timer.unref();
    },
    history(page) {
      const result = store ? store.page(page) : { jobs: [], total: 0, activeTotal: 0 };
      return { collection: { ...state }, ...result };
    },
    range(options) {
      const result = store ? store.inRange(options) : { jobs: [], truncated: false };
      return { collection: { ...state }, ...result };
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
      store?.close();
      store = undefined;
    }
  };
}
