import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function versionFromTag(tag) {
  if (typeof tag !== 'string' || !tag.startsWith('v') || !versionPattern.test(tag.slice(1))) {
    throw new Error('Release tag must be v followed by a three-part numeric version.');
  }
  return tag.slice(1);
}

export function releaseInfo(version, commit) {
  if (typeof version !== 'string' || !versionPattern.test(version) ||
      typeof commit !== 'string' || !commitPattern.test(commit)) {
    throw new Error('Version must be a three-part numeric version and commit must be a Git SHA.');
  }
  return { version, commit, directory: 'v' + version + '-' + commit };
}

export function parsePointer(value) {
  const expected = releaseInfo(value?.version, value?.commit);
  if (value.directory !== expected.directory) throw new Error('Invalid release directory.');
  return expected;
}

export function compareVersions(a, b) {
  if (!versionPattern.test(a) || !versionPattern.test(b)) throw new Error('Invalid version.');
  const left = a.split('.').map(BigInt), right = b.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function validateUpgrade(current, next) {
  const target = parsePointer(next);
  if (!current) return target;
  const active = parsePointer(current);
  if (compareVersions(active.version, target.version) > 0 ||
      (active.version === target.version && active.commit !== target.commit)) {
    throw new Error('Refusing downgrade or replacement of an existing version.');
  }
  return target;
}

export async function readPointer(root) {
  try { return parsePointer(JSON.parse(await readFile(path.join(root, 'active.json'), 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function writePointer(root, release) {
  const target = path.join(root, 'active.json');
  if (!release) { await rm(target, { force: true }); return; }
  const temp = path.join(root, '.active-' + randomUUID() + '.json');
  try {
    await writeFile(temp, JSON.stringify(parsePointer(release)) + '\n', { flag: 'wx' });
    await rename(temp, target);
  } finally { await rm(temp, { force: true }); }
}

export function deployRoot(platform = process.platform, env = process.env) {
  if (env.DASHBOARD_DEPLOY_ROOT) return path.resolve(env.DASHBOARD_DEPLOY_ROOT);
  if (platform === 'win32') return path.join(env.ProgramData || 'C:\\ProgramData', 'GitHubRunnerDashboard');
  if (platform === 'linux') return '/opt/github-runner-dashboard';
  throw new Error('Unsupported deployment platform.');
}

export async function healthMatches(release, port = 8787) {
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return false;
    const value = await response.json();
    return value.version === release.version && value.commit === release.commit;
  } catch { return false; }
}

export async function verifyReleaseEndpoints(release = null, port = 8787, { fetchImpl = fetch } = {}) {
  const base = 'http://127.0.0.1:' + port;
  const checks = [];
  async function check(name, pathname, validate, options = {}) {
    try {
      const response = await fetchImpl(base + pathname, { signal: AbortSignal.timeout(5000), ...options });
      const ok = await validate(response);
      checks.push({ name, ok: Boolean(ok), status: response.status });
      return Boolean(ok);
    } catch {
      checks.push({ name, ok: false, status: 0 });
      return false;
    }
  }
  await check('healthz', '/healthz', async res => {
    if (res.status !== 200) return false;
    if (res.headers.get('x-content-type-options') !== 'nosniff') return false;
    if (res.headers.get('cache-control') !== 'no-store') return false;
    if (res.headers.get('referrer-policy') !== 'no-referrer') return false;
    if (!res.headers.get('content-security-policy')) return false;
    const body = await res.json();
    if (release) return body.version === release.version && body.commit === release.commit;
    return typeof body.version === 'string' && body.version.length > 0;
  });
  await check('status', '/api/status', async res => {
    if (res.status !== 200) return false;
    const body = await res.json();
    return typeof body.hostname === 'string' && Array.isArray(body.runners);
  });
  await check('jobs', '/api/jobs?limit=5&offset=0', async res => {
    if (res.status !== 200) return false;
    const body = await res.json();
    return Array.isArray(body.jobs) && typeof body.collection === 'object';
  });
  await check('logs', '/api/logs?limit=5&offset=0', async res => {
    if (res.status !== 200) return false;
    const body = await res.json();
    return Array.isArray(body.logs);
  });
  await check('diagnostics', '/api/diagnostics', async res => {
    if (res.status !== 200) return false;
    const body = await res.json();
    return Array.isArray(body.findings) && Array.isArray(body.host);
  });
  await check('github', '/api/github/jobs', async res => {
    if (res.status !== 200) return false;
    const body = await res.json();
    return typeof body.status === 'string' && Array.isArray(body.jobs);
  });
  await check('trends', '/api/trends?window=7d', async res => {
    if (res.status !== 200) return false;
    const body = await res.json();
    return body.window === '7d' && typeof body.local === 'object' && typeof body.github === 'object';
  });
  await check('ui', '/', async res => {
    if (res.status !== 200) return false;
    const text = await res.text();
    return text.includes('GitHub Runner Dashboard');
  });
  await check('read-only', '/api/status', async res => res.status === 405, { method: 'POST' });
  const failed = checks.filter(item => !item.ok);
  return { ok: failed.length === 0, checks, failed };
}
