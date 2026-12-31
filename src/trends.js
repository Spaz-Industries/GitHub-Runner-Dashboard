const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const WINDOWS = Object.freeze({
  '24h': { key: '24h', windowMs: DAY_MS, bucketCount: 24, bucketMs: HOUR_MS },
  '7d': { key: '7d', windowMs: 7 * DAY_MS, bucketCount: 7, bucketMs: DAY_MS },
  '30d': { key: '30d', windowMs: 30 * DAY_MS, bucketCount: 30, bucketMs: DAY_MS }
});

const round1 = value => Math.round(value * 10) / 10;
const parseMs = value => {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

export function parseTrendsQuery({ window = '7d', runner = '' } = {}) {
  if (typeof window !== 'string' || !Object.hasOwn(WINDOWS, window) ||
      typeof runner !== 'string' || runner.length > 200) {
    throw new RangeError('Invalid trends filter');
  }
  return { window, runner: runner.trim() };
}

function percentile(sorted, p) {
  const index = p * (sorted.length - 1);
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
}

export function summarizeDurations(values) {
  const sorted = values.filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!sorted.length) {
    return { count: 0, avgSeconds: null, medianSeconds: null, p95Seconds: null, minSeconds: null, maxSeconds: null };
  }
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    avgSeconds: round1(sum / sorted.length),
    medianSeconds: round1(percentile(sorted, 0.5)),
    p95Seconds: round1(percentile(sorted, 0.95)),
    minSeconds: round1(sorted[0]),
    maxSeconds: round1(sorted[sorted.length - 1])
  };
}

export function mergedBusyMs(intervals) {
  const valid = intervals.filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  if (!valid.length) return 0;
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i++) {
    const [start, end] = valid[i];
    if (start <= curEnd) {
      if (end > curEnd) curEnd = end;
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  return total + (curEnd - curStart);
}

function bucketLabel(startMs, bucketMs) {
  const iso = new Date(startMs).toISOString();
  return bucketMs < DAY_MS ? iso.slice(11, 16) + 'Z' : iso.slice(5, 10);
}

function makeBuckets(winStart, config) {
  const list = [];
  for (let i = 0; i < config.bucketCount; i++) {
    const start = winStart + i * config.bucketMs;
    const end = start + config.bucketMs;
    list.push({ start, end, label: bucketLabel(start, config.bucketMs) });
  }
  return list;
}

function matchesRunner(filterLower, ...candidates) {
  if (!filterLower) return true;
  return candidates.some(value => typeof value === 'string' && value.toLowerCase().includes(filterLower));
}

function summarizeLocal(jobsRange, winStart, winEnd, config, filterLower) {
  const windowSeconds = config.windowMs / 1000;
  const buckets = makeBuckets(winStart, config).map(b => ({
    ...b, executions: 0, exited: 0, intervals: [], durations: []
  }));
  const byRunner = new Map();
  const overallDurations = [];
  let totalExecutions = 0;
  let activeExecutions = 0;
  let exitedExecutions = 0;

  for (const job of jobsRange.jobs) {
    if (!matchesRunner(filterLower, job.runnerName, job.runnerId)) continue;
    const startMs = parseMs(job.processStartedAt) ?? parseMs(job.firstSeenAt);
    if (startMs === null || startMs > winEnd) continue;
    const exitMs = parseMs(job.exitObservedAt);
    const endMs = exitMs !== null ? exitMs : winEnd;
    if (endMs < winStart) continue;

    const clampedStart = Math.max(startMs, winStart);
    const clampedEnd = Math.min(endMs, winEnd);
    const isActive = exitMs === null;
    totalExecutions++;
    if (isActive) activeExecutions++;
    else exitedExecutions++;

    let entry = byRunner.get(job.runnerId);
    if (!entry) {
      entry = { runnerId: job.runnerId, runnerName: job.runnerName || job.runnerId, executions: 0, active: 0, exited: 0, intervals: [], durations: [] };
      byRunner.set(job.runnerId, entry);
    }
    entry.executions++;
    if (isActive) entry.active++;
    else entry.exited++;
    if (clampedEnd > clampedStart) entry.intervals.push([clampedStart, clampedEnd]);

    let durationSeconds = null;
    if (exitMs !== null && exitMs >= startMs) {
      durationSeconds = (exitMs - startMs) / 1000;
      if (exitMs >= winStart && exitMs <= winEnd) {
        overallDurations.push(durationSeconds);
        entry.durations.push(durationSeconds);
      }
    }

    if (startMs >= winStart && startMs < winEnd) {
      const idx = Math.min(config.bucketCount - 1, Math.floor((startMs - winStart) / config.bucketMs));
      buckets[idx].executions++;
    }
    if (exitMs !== null && exitMs >= winStart && exitMs <= winEnd && durationSeconds !== null) {
      const idx = Math.min(config.bucketCount - 1, Math.floor(Math.max(0, exitMs - winStart - 1) / config.bucketMs));
      buckets[idx].exited++;
      buckets[idx].durations.push(durationSeconds);
    }
    if (clampedEnd > clampedStart) {
      const firstIdx = Math.max(0, Math.floor((clampedStart - winStart) / config.bucketMs));
      const lastIdx = Math.min(config.bucketCount - 1, Math.floor(Math.max(0, clampedEnd - winStart - 1) / config.bucketMs));
      for (let i = firstIdx; i <= lastIdx; i++) {
        const bStart = Math.max(clampedStart, buckets[i].start);
        const bEnd = Math.min(clampedEnd, buckets[i].end);
        if (bEnd > bStart) buckets[i].intervals.push([bStart, bEnd]);
      }
    }
  }

  const runners = [...byRunner.values()].map(entry => {
    const busySeconds = round1(mergedBusyMs(entry.intervals) / 1000);
    return {
      runnerId: entry.runnerId,
      runnerName: entry.runnerName,
      executions: entry.executions,
      active: entry.active,
      exited: entry.exited,
      busySeconds,
      utilizationPct: round1(Math.min(100, (busySeconds / windowSeconds) * 100)),
      duration: summarizeDurations(entry.durations)
    };
  }).sort((a, b) => b.utilizationPct - a.utilizationPct || b.executions - a.executions || a.runnerName.localeCompare(b.runnerName));

  return {
    collection: jobsRange.collection,
    truncated: Boolean(jobsRange.truncated),
    totalExecutions,
    activeExecutions,
    exitedExecutions,
    duration: summarizeDurations(overallDurations),
    runners,
    buckets: buckets.map(b => {
      const busySeconds = round1(mergedBusyMs(b.intervals) / 1000);
      const stats = summarizeDurations(b.durations);
      return {
        label: b.label,
        start: new Date(b.start).toISOString(),
        end: new Date(b.end).toISOString(),
        executions: b.executions,
        exited: b.exited,
        busySeconds,
        avgDurationSeconds: stats.avgSeconds
      };
    })
  };
}

function emptyOutcomeGroup(key, extra = {}) {
  return { ...extra, key, total: 0, completed: 0, inProgress: 0, success: 0, failure: 0, cancelled: 0, other: 0, durations: [] };
}

function recordOutcome(group, job, durationSeconds) {
  group.total++;
  if (job.status !== 'completed') {
    group.inProgress++;
    return;
  }
  group.completed++;
  if (job.conclusion === 'success') group.success++;
  else if (job.conclusion === 'failure') group.failure++;
  else if (job.conclusion === 'cancelled') group.cancelled++;
  else group.other++;
  if (durationSeconds !== null) group.durations.push(durationSeconds);
}

function finalizeOutcomeGroup(group, labelField) {
  return {
    [labelField]: group.key,
    total: group.total,
    completed: group.completed,
    inProgress: group.inProgress,
    success: group.success,
    failure: group.failure,
    cancelled: group.cancelled,
    other: group.other,
    successRatePct: group.completed > 0 ? round1((group.success / group.completed) * 100) : null,
    duration: summarizeDurations(group.durations)
  };
}

function summarizeGithub(githubReport, winStart, winEnd, config, filterLower) {
  const report = githubReport || { configured: false, status: 'disabled', limited: false, runsScanned: 0, observedAt: null, jobs: [] };
  const buckets = makeBuckets(winStart, config).map(b => ({
    ...b, total: 0, success: 0, failure: 0, cancelled: 0, other: 0
  }));
  const overall = emptyOutcomeGroup('all');
  const byRepo = new Map();
  const byRunner = new Map();

  for (const job of Array.isArray(report.jobs) ? report.jobs : []) {
    if (!matchesRunner(filterLower, job.localRunnerId, job.runnerName)) continue;
    const startMs = parseMs(job.startedAt);
    const completedMs = parseMs(job.completedAt);
    const anchorMs = completedMs ?? startMs;
    if (anchorMs === null || anchorMs < winStart || anchorMs > winEnd) continue;

    const durationSeconds = job.status === 'completed' && startMs !== null && completedMs !== null && completedMs >= startMs
      ? (completedMs - startMs) / 1000 : null;

    recordOutcome(overall, job, durationSeconds);

    const repoKey = job.repository || 'unknown';
    let repoGroup = byRepo.get(repoKey);
    if (!repoGroup) { repoGroup = emptyOutcomeGroup(repoKey); byRepo.set(repoKey, repoGroup); }
    recordOutcome(repoGroup, job, durationSeconds);

    const runnerKey = job.localRunnerId || job.runnerName || 'unknown';
    let runnerGroup = byRunner.get(runnerKey);
    if (!runnerGroup) { runnerGroup = emptyOutcomeGroup(runnerKey); byRunner.set(runnerKey, runnerGroup); }
    recordOutcome(runnerGroup, job, durationSeconds);

    const idx = Math.min(config.bucketCount - 1, Math.floor(Math.max(0, anchorMs - winStart - (anchorMs === winEnd ? 1 : 0)) / config.bucketMs));
    buckets[idx].total++;
    if (job.status === 'completed') {
      if (job.conclusion === 'success') buckets[idx].success++;
      else if (job.conclusion === 'failure') buckets[idx].failure++;
      else if (job.conclusion === 'cancelled') buckets[idx].cancelled++;
      else buckets[idx].other++;
    }
  }

  return {
    configured: Boolean(report.configured),
    status: report.status || 'disabled',
    limited: Boolean(report.limited),
    runsScanned: report.runsScanned || 0,
    observedAt: report.observedAt || null,
    totalJobs: overall.total,
    completedJobs: overall.completed,
    inProgressJobs: overall.inProgress,
    success: overall.success,
    failure: overall.failure,
    cancelled: overall.cancelled,
    other: overall.other,
    successRatePct: overall.completed > 0 ? round1((overall.success / overall.completed) * 100) : null,
    duration: summarizeDurations(overall.durations),
    repositories: [...byRepo.values()].map(g => finalizeOutcomeGroup(g, 'repository'))
      .sort((a, b) => b.total - a.total || a.repository.localeCompare(b.repository)),
    runners: [...byRunner.values()].map(g => finalizeOutcomeGroup(g, 'localRunnerId'))
      .sort((a, b) => b.total - a.total || a.localRunnerId.localeCompare(b.localRunnerId)),
    buckets: buckets.map(b => ({
      label: b.label,
      start: new Date(b.start).toISOString(),
      end: new Date(b.end).toISOString(),
      total: b.total,
      success: b.success,
      failure: b.failure,
      cancelled: b.cancelled,
      other: b.other
    }))
  };
}

export function buildTrendsReport({ jobs, github = null, query = {}, now = Date.now } = {}) {
  const parsed = parseTrendsQuery(query);
  const config = WINDOWS[parsed.window];
  const winEnd = typeof now === 'function' ? now() : now;
  const winStart = winEnd - config.windowMs;
  const sinceIso = new Date(winStart).toISOString();
  const filterLower = parsed.runner.toLowerCase();
  const jobsRange = jobs ? jobs.range({ since: sinceIso }) : { collection: { status: 'waiting', lastPollAt: null, lastSuccessfulPollAt: null }, jobs: [], truncated: false };
  const githubReport = github ? github.report() : null;

  return {
    window: parsed.window,
    windowSeconds: config.windowMs / 1000,
    generatedAt: new Date(winEnd).toISOString(),
    runnerFilter: parsed.runner,
    local: summarizeLocal(jobsRange, winStart, winEnd, config, filterLower),
    github: summarizeGithub(githubReport, winStart, winEnd, config, filterLower)
  };
}
