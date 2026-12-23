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
