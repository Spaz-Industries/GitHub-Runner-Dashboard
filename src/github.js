import { lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { jobDataDir } from './jobs.js';
import { workflowLogFindings } from './diagnostics.js';

const API = 'https://api.github.com';
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const safeText = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300) : '';
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REPOS = 4;
const MAX_RUNS = 5;
const MAX_JOB_PAGES = 2;
const JOB_PAGE = 50;
const MAX_ROWS = 200;
const MAX_LOG_CACHE = 30;
const MAX_ETAG_CACHE = 64;
const MAX_COMPLETED_RUN_CACHE = 64;

export function parseGithubConfig(value) {
  if (!value || !Array.isArray(value.repositories) || !value.repositories.length ||
      value.repositories.length > MAX_REPOS || (value.token !== undefined &&
      (typeof value.token !== 'string' || !/^[A-Za-z0-9_]{1,512}$/.test(value.token)))) throw Error('Invalid GitHub configuration');
  const names = new Set();
  const repositories = value.repositories.map(item => {
    if (!item || typeof item.repository !== 'string' || !REPO.test(item.repository) ||
        ['.', '..'].includes(item.repository.split('/')[1]) ||
        !Array.isArray(item.runners) || !item.runners.length || item.runners.length > 16) throw Error('Invalid GitHub repository mapping');
    const repository = item.repository.toLowerCase();
    if (names.has(repository)) throw Error('Duplicate GitHub repository');
    names.add(repository);
    const ids = new Set(), locals = new Set();
    const runners = item.runners.map(runner => {
      if (!runner || !positive(runner.githubRunnerId) || typeof runner.localRunnerId !== 'string' ||
          !runner.localRunnerId || safeText(runner.localRunnerId) !== runner.localRunnerId ||
          ids.has(runner.githubRunnerId) || locals.has(runner.localRunnerId)) throw Error('Invalid GitHub runner mapping');
      ids.add(runner.githubRunnerId); locals.add(runner.localRunnerId);
      return { githubRunnerId: runner.githubRunnerId, localRunnerId: runner.localRunnerId };
    });
    return { repository, runners };
  });
  return { repositories, token: value.token || null };
}

export async function loadGithubConfig(directory = jobDataDir()) {
  const filename = path.join(directory, 'github.json');
  try {
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16384)
      throw Error('Invalid GitHub configuration file');
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const actual = await file.stat();
      if (!actual.isFile() || actual.nlink !== 1 || actual.size > 16384 ||
          actual.dev !== stat.dev || actual.ino !== stat.ino || actual.birthtimeMs !== stat.birthtimeMs) throw Error('Configuration changed');
      const buffer = Buffer.alloc(16385);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > 16384) throw Error('Configuration too large');
      return parseGithubConfig(JSON.parse(buffer.subarray(0, length).toString('utf8')));
    } finally { await file.close(); }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('GitHub configuration unavailable or invalid');
  }
}

class RateLimited extends Error {}
async function boundedBody(response, limit = MAX_BYTES) {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const parts = [];
  let bytes = 0, truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit - bytes;
      if (value.byteLength > remaining) {
        parts.push(Buffer.from(value.subarray(0, remaining))); truncated = true; break;
      }
      parts.push(Buffer.from(value)); bytes += value.byteLength;
    }
  } finally { if (truncated) await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return { text: Buffer.concat(parts).toString('utf8'), truncated };
}

export function createGithubClient(config, { fetchImpl = fetch, now = Date.now } = {}) {
  let blockedUntil = 0;
  const etagCache = new Map();
  function backoff(response) {
    const retry = Number(response.headers.get('retry-after'));
    const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
    if (response.status === 429 || response.status === 403 && (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0')
        || response.headers.get('x-ratelimit-remaining') === '0') {
      blockedUntil = Math.max(blockedUntil, now() + 60000, retry > 0 ? now() + retry * 1000 : 0, reset || 0);
    }
  }
  async function request(endpoint, extraHeaders = null) {
    if (now() < blockedUntil) throw new RateLimited();
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'GitHub-Runner-Dashboard',
      ...extraHeaders
    };
    if (config.token) headers.Authorization = 'Bearer ' + config.token;
    const response = await fetchImpl(API + endpoint, { headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    backoff(response);
    if (response.status === 429 || (!response.ok && now() < blockedUntil && response.status === 403)) {
      await response.body?.cancel().catch(() => {}); throw new RateLimited();
    }
    return response;
  }
  async function json(endpoint) {
    const cached = etagCache.get(endpoint);
    const response = await request(endpoint, cached?.etag ? { 'If-None-Match': cached.etag } : null);
    if (response.status === 304 && cached) {
      await response.body?.cancel().catch(() => {});
      etagCache.delete(endpoint);
      etagCache.set(endpoint, cached);
      return { value: cached.value, next: cached.next };
    }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw Error('GitHub API unavailable'); }
    const data = await boundedBody(response);
    if (data.truncated) throw Error('GitHub response exceeds scan limit');
    const result = { value: JSON.parse(data.text), next: /rel="next"/.test(response.headers.get('link') || '') };
    const etag = response.headers.get('etag');
    if (etag && etag.length <= 256) {
      etagCache.delete(endpoint);
      if (etagCache.size >= MAX_ETAG_CACHE) etagCache.delete(etagCache.keys().next().value);
      etagCache.set(endpoint, { etag, ...result });
    }
    return result;
  }
  async function logs(repository, id) {
    const response = await request('/repos/' + repository + '/actions/jobs/' + id + '/logs');
    if (response.status !== 302) { await response.body?.cancel().catch(() => {}); throw Error('Workflow log unavailable'); }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    const url = new URL(location);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !(/^[a-z0-9-]+\.blob\.core\.windows\.net$/i.test(url.hostname) ||
        /^[a-z0-9.-]+\.actions\.githubusercontent\.com$/i.test(url.hostname))) throw Error('Unrecognized workflow log destination');
    // Never forward the API Authorization header to the signed download URL.
    const download = await fetchImpl(url.href, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!download.ok) { await download.body?.cancel().catch(() => {}); throw Error('Workflow log unavailable'); }
    return boundedBody(download);
  }
  return { json, logs, blockedUntil: () => blockedUntil };
}

function projectJob(repository, run, job, mapping) {
  if (!positive(job.id) || !positive(run.id) || !positive(run.run_attempt)) return null;
  return {
    key: repository.replace('/', ':') + ':' + job.id,
    repository, runId: run.id, attempt: run.run_attempt, jobId: job.id,
    localRunnerId: mapping.localRunnerId, githubRunnerId: mapping.githubRunnerId,
    runnerName: safeText(job.runner_name), workflow: safeText(run.name), jobName: safeText(job.name),
    branch: safeText(run.head_branch), commit: /^[a-f0-9]{40,64}$/i.test(run.head_sha || '') ? run.head_sha : null,
    pullRequests: (Array.isArray(run.pull_requests) ? run.pull_requests : []).filter(x => positive(x?.number)).slice(0, 20).map(x => x.number),
    status: safeText(job.status), conclusion: safeText(job.conclusion) || null,
    startedAt: iso(job.started_at), completedAt: iso(job.completed_at),
    steps: (Array.isArray(job.steps) ? job.steps : []).filter(x => positive(x?.number)).slice(0, 200)
      .map(x => ({ number: x.number, name: safeText(x.name), status: safeText(x.status),
        conclusion: safeText(x.conclusion) || null, startedAt: iso(x.started_at), completedAt: iso(x.completed_at) })),
    stepsLimited: Array.isArray(job.steps) && job.steps.length > 200
  };
}

export async function collectGithubJobs(config, client, completedRunCache = null) {
  const rows = [];
  let limited = false, runsScanned = 0;
  for (const { repository, runners } of config.repositories) {
    const root = '/repos/' + repository + '/actions/runs';
    const runs = await client.json(root + '?per_page=' + MAX_RUNS + '&page=1');
    if (!Array.isArray(runs.value.workflow_runs)) throw Error('Invalid workflow response');
    limited ||= runs.next || runs.value.total_count > MAX_RUNS;
    for (const run of runs.value.workflow_runs.slice(0, MAX_RUNS)) {
      if (!positive(run?.id) || !positive(run.run_attempt)) continue;
      runsScanned++;
      const runKey = repository + ':' + run.id + ':' + run.run_attempt;
      const runCompleted = run.status === 'completed';
      if (completedRunCache && runCompleted && completedRunCache.has(runKey)) {
        const cached = completedRunCache.get(runKey);
        completedRunCache.delete(runKey);
        completedRunCache.set(runKey, cached);
        for (const row of cached.rows) {
          if (!rows.some(x => x.key === row.key)) rows.push(row);
        }
        limited ||= cached.limited;
        continue;
      }
      const runRows = [];
      let runLimited = false;
      for (let page = 1; page <= MAX_JOB_PAGES; page++) {
        const jobs = await client.json(root + '/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=' + JOB_PAGE + '&page=' + page);
        if (!Array.isArray(jobs.value.jobs)) throw Error('Invalid job response');
        for (const job of jobs.value.jobs.slice(0, JOB_PAGE)) {
          const mapping = runners.find(x => x.githubRunnerId === job?.runner_id);
          if (!mapping) continue;
          const row = projectJob(repository, run, job, mapping);
          if (row && !runRows.some(x => x.key === row.key)) runRows.push(row);
        }
        const more = jobs.next || jobs.value.total_count > page * JOB_PAGE;
        if (!more) break;
        if (page === MAX_JOB_PAGES) runLimited = true;
      }
      for (const row of runRows) {
        if (!rows.some(x => x.key === row.key)) rows.push(row);
      }
      limited ||= runLimited;
      if (completedRunCache && runCompleted && runRows.every(x => x.status === 'completed')) {
        completedRunCache.delete(runKey);
        if (completedRunCache.size >= MAX_COMPLETED_RUN_CACHE) completedRunCache.delete(completedRunCache.keys().next().value);
        completedRunCache.set(runKey, { rows: runRows, limited: runLimited });
      }
    }
  }
  rows.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || '') || b.jobId - a.jobId);
  return { jobs: rows.slice(0, MAX_ROWS), limited: limited || rows.length > MAX_ROWS, runsScanned };
}

export function createGithubMonitor({ config, client = config && createGithubClient(config), now = Date.now,
  intervalMs = config?.token ? 300000 : 1800000, initialStatus = config ? 'waiting' : 'disabled' } = {}) {
  let state = { status: initialStatus, jobs: [], limited: false, runsScanned: 0, observedAt: null };
  let timer, pending, stopped = false, logPending, nextLogAt = 0;
  const logCache = new Map();
  const completedRunCache = new Map();
  function poll() {
    if (!config || stopped) return Promise.resolve();
    if (!pending) pending = (async () => {
      try {
        const report = await collectGithubJobs(config, client, completedRunCache);
        state = { ...report, status: 'ok', observedAt: new Date(now()).toISOString() };
      } catch (error) {
        state = { ...state, status: error instanceof RateLimited ? 'rate-limited' : 'unavailable' };
      }
    })().finally(() => { pending = null; });
    return pending;
  }
  async function analyze(key) {
    const job = state.jobs.find(x => x.key === key);
    if (!job) return { status: 'not-found' };
    if (job.status !== 'completed') return { status: 'not-completed' };
    if (logCache.has(key)) return logCache.get(key);
    if (logPending || now() < nextLogAt) return { status: 'busy' };
    nextLogAt = now() + 10000;
    logPending = true;
    try {
      const log = await client.logs(job.repository, job.jobId);
      const result = { status: 'ok', ...workflowLogFindings(log.text, log.truncated), truncated: log.truncated };
      if (logCache.size >= MAX_LOG_CACHE) logCache.delete(logCache.keys().next().value);
      logCache.set(key, result);
      return result;
    } catch (error) {
      return { status: error instanceof RateLimited ? 'rate-limited' : 'unavailable' };
    } finally { logPending = false; }
  }
  return {
    poll,
    start() {
      if (!config || stopped || timer) return;
      void poll();
      timer = setInterval(() => { void poll(); }, intervalMs); timer.unref();
    },
    report() { return { ...state, nextAllowedAt: client?.blockedUntil?.() > now() ? new Date(client.blockedUntil()).toISOString() : null,
      intervalSeconds: intervalMs / 1000, configured: !!config }; },
    analyze,
    async stop() { stopped = true; clearInterval(timer); await pending; }
  };
}
