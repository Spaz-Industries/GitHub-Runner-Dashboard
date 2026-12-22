// Rules classify explicit error signatures, not GitHub job outcomes.
// Only fixed identifiers and explanatory strings leave this module.
const rules = [
  ['disk-full', /\b(?:ENOSPC|no space left on device|not enough space on the disk|disk full)\b/i,
    'Storage exhausted', 'infrastructure', 'The diagnostic reports a disk-space error.',
    'Check free space on the runner work, temp and dashboard data volumes. Review retention and remove only verified disposable artifacts.'],
  ['memory-exhausted', /\b(?:OutOfMemoryException|JavaScript heap out of memory|ENOMEM|cannot allocate memory)\b/i,
    'Memory allocation failed', 'infrastructure', 'The diagnostic reports a memory allocation failure.',
    'Check VM memory and concurrent workers; inspect OS memory pressure and job memory requirements before increasing resources.'],
  ['access-denied', /\b(?:EACCES|EPERM|UnauthorizedAccessException|access is denied|permission denied)\b/i,
    'Access denied', 'permissions', 'The diagnostic reports a filesystem or process access error.',
    'Check the affected resource and runner service account permissions. Grant only the access required; do not elevate the dashboard.'],
  ['network-dns', /\b(?:ENOTFOUND|EAI_AGAIN|no such host is known|name or service not known|temporary failure in name resolution)\b/i,
    'Name resolution failed', 'connectivity', 'The diagnostic reports a DNS resolution error.',
    'Check DNS resolution from the runner VM, then its proxy and network configuration.'],
  ['network-connection', /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection refused|connection reset|connection timed out)\b/i,
    'Connection failed', 'connectivity', 'The diagnostic reports a connection error or timeout.',
    'Check runner connectivity to the intended endpoint, proxy/firewall settings and service availability. Retry only after checking the failure.'],
  ['session-conflict', /\b(?:TaskAgentSessionConflictException|session already exists|already has an active session)\b/i,
    'Runner session conflict', 'runner', 'The diagnostic reports a conflicting runner session.',
    'Check for duplicate listener installations or services registered with the same identity. Stop only the verified duplicate.'],
  ['dependency-conflict', /\b(?:ERESOLVE|NU1107)\b/i,
    'Dependency resolution conflict', 'dependencies', 'The diagnostic contains a dependency conflict signature.',
    'Inspect the failing restore/install step and its dependency versions and lockfile. Resolve the conflicting requirements before retrying.'],
  ['test-failure', /\b(?:there were failing tests|test run failed|one or more tests failed)\b/i,
    'Test failure reported', 'testing', 'The diagnostic reports a failed test run.',
    'Open the failing test step or test report to identify the specific assertion and reproduce it locally.'],
  ['process-exit', /\b(?:process completed with exit code|process exited with code|exit code:)\s+[1-9]\d*\b/i,
    'Process returned nonzero exit code', 'execution', 'The diagnostic reports a nonzero exit code.',
    'Open the affected step and locate the first error preceding the exit code. An exit code alone does not explain the failure.'],
  ['version-mismatch', /\bTag must match package\.json\b/i,
    'Release tag version mismatch', 'release', 'The diagnostic contains the explicit tag/package version mismatch message.',
    'Check the commit referenced by the tag and its package.json version. Verify main is current and CI passed before creating the intended tag.']
].map(([id, pattern, title, category, evidence, action]) => ({ id, pattern, title, category, evidence, action, confidence: 'observed' }));

const generic = { id: 'unclassified-error', title: 'Unclassified error', category: 'unknown',
  evidence: 'An error-level event or generic warning about an error was archived; its exact cause is unavailable.',
  action: 'Open the relevant archived events and inspect the matching GitHub Actions run and failing step if available.',
  confidence: 'suspected' };
const byId = new Map([...rules, generic].map(rule => [rule.id, rule]));
const errorSeverity = /^(?:ERR|ERROR|WARN|WARNING)$/i;

export function diagnosticMarker(message, severity) {
  if (!errorSeverity.test(severity)) return null;
  const rule = rules.find(rule => rule.pattern.test(message));
  return rule ? 'Diagnostic finding: ' + rule.id : null;
}

function parseEvent(line) {
  const match = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ?) (ERR|ERROR|WARN|WARNING)\] (.*)$/i.exec(line);
  if (!match || match[3] === '[sensitive diagnostic omitted]') return null;
  const [, time, severity, message] = match;
  const timestamp = new Date(time.replace(' ', 'T').replace(/Z?$/, 'Z'));
  if (!Number.isFinite(timestamp.getTime())) return null;
  const marker = /^Diagnostic finding: ([a-z-]+)$/.exec(message);
  const rule = marker && byId.get(marker[1])
    || (message === 'Error or exception diagnostic' || /^(?:ERR|ERROR)$/i.test(severity) ? generic : null);
  return rule ? { rule, timestamp: timestamp.toISOString() } : null;
}

const ARCHIVE_LIMIT = 12;
const FINDING_LIMIT = 30;

export function archiveInsights(logs, runner = '') {
  const page = logs.history({ runner, limit: ARCHIVE_LIMIT, offset: 0 });
  const grouped = new Map();
  let scanned = 0, limited = 0, missing = 0;
  for (const source of page.logs) {
    const archive = logs.read(source.id);
    if (!archive) { missing++; continue; }
    scanned++;
    if (archive.truncated) limited++;
    const sourceGroups = new Set();
    for (const line of archive.content.split('\n')) {
      const event = parseEvent(line);
      if (!event) continue;
      const { rule, timestamp } = event;
      const key = JSON.stringify([source.runnerId, rule.id]);
      let finding = grouped.get(key);
      if (!finding) {
        const { pattern, ...description } = rule;
        finding = { ...description, runnerId: source.runnerId, runnerName: source.runnerName,
          scope: 'archive', count: 0, files: 0, firstSeen: timestamp, lastSeen: timestamp, source: null };
        grouped.set(key, finding);
      }
      finding.count++;
      if (!sourceGroups.has(key)) { sourceGroups.add(key); finding.files++; }
      if (finding.firstSeen > timestamp) finding.firstSeen = timestamp;
      if (finding.lastSeen <= timestamp) {
        finding.lastSeen = timestamp;
        finding.source = { id: source.id, filename: source.filename, runnerName: source.runnerName };
      }
    }
  }
  const all = [...grouped.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.id.localeCompare(b.id));
  return { findings: all.slice(0, FINDING_LIMIT), coverage: { scanned, total: page.total, limited, missing,
    findingsTotal: all.length, collection: page.collection } };
}

export function hostInsights(snapshot) {
  const result = [];
  const { total, used } = snapshot.memory || {};
  if (Number.isFinite(total) && total > 0 && Number.isFinite(used) && used / total >= 0.9) {
    result.push({ id: 'memory-pressure', title: 'High host memory usage', category: 'infrastructure',
      confidence: 'observed', scope: 'host', evidence: Math.round(100 * used / total) + '% of host memory was in use at the latest observation.',
      action: 'Review VM memory usage and concurrent workloads. This does not by itself establish an out-of-memory failure.' });
  }
  for (const runner of (snapshot.runners || []).slice(0, 64)) {
    if (!['stopped', 'attention'].includes(runner.status)) continue;
    result.push({ id: 'service-' + runner.status, title: runner.status === 'stopped' ? 'Runner service stopped' : 'Runner service needs attention',
      category: 'runner', confidence: 'observed', scope: 'host', runnerId: runner.id, runnerName: runner.name,
      evidence: 'Latest local service observation: ' + runner.status + '. This may be intentional.',
      action: 'Check the runner service and its recent OS service events. Restart only if the service is supposed to be running and no job is active.' });
  }
  return result;
}

// GitHub console output can contain arbitrary secrets and user-controlled text.
// Process only explicit error annotations and known signatures; never return raw lines.
export function workflowLogFindings(text, truncated = false) {
  const grouped = new Map();
  let errorAnnotations = 0;
  const lines = text.split('\n');
  if (truncated && !text.endsWith('\n')) lines.pop();
  for (const line of lines) {
    const message = line.replace(/\x1b\[[0-9;]*m/g, '');
    const annotated = /##\[error\]|::error(?:\s[^:]*)?::/i.test(message);
    if (annotated) errorAnnotations++;
    // Explicit annotations or narrow rule signatures. A match is evidence of
    // a string in console output, not a proven underlying cause.
    const rule = rules.find(rule => rule.pattern.test(message));
    if (!rule && !annotated) continue;
    const selected = rule || generic;
    const existing = grouped.get(selected.id);
    if (existing) {
      existing.count++;
      if (annotated && rule) existing.confidence = 'observed';
    } else {
      const { pattern, ...description } = selected;
      grouped.set(selected.id, { ...description, count: 1,
        confidence: annotated && rule ? 'observed' : 'suspected',
        evidence: rule ? 'Matching signature in workflow console output; verify it is not echoed command text.'
          : 'An error annotation was present, but no specific failure signature matched.' });
    }
  }
  return { findings: [...grouped.values()], errorAnnotations };
}
