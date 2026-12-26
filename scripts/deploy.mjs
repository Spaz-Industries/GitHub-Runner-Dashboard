import { access, cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { versionFromTag, releaseInfo, readPointer, writePointer, validateUpgrade, deployRoot, healthMatches, verifyReleaseEndpoints } from './deployment.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
const release = releaseInfo(versionFromTag(process.env.RELEASE_TAG), process.env.RELEASE_COMMIT);
const root = deployRoot();
const port = Number(process.env.DASHBOARD_PORT || 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid dashboard port.');
try { await access(path.join(root, 'supervisor.mjs')); await access(path.join(root, 'deployment.mjs')); }
catch { throw new Error('VM is not bootstrapped. Run the platform installation script as administrator first: ' + root); }
const old = await readPointer(root);
validateUpgrade(old, release);
const releases = path.join(root, 'releases');
const target = path.join(releases, release.directory);
await mkdir(releases, { recursive: true });
const staging = path.join(releases, '.stage-' + randomUUID());
try {
  await mkdir(staging);
  // The application is dependency-free; copy only runtime files, not the checkout or secrets.
  for (const item of ['src', 'public']) {
    await cp(path.join(source, item), path.join(staging, item), { recursive: true, errorOnExist: true });
  }
  await writeFile(path.join(staging, 'package.json'), JSON.stringify({ ...pkg, version: release.version }, null, 2) + '\n');
  try { await rename(staging, target); }
  catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
    // A previous attempt may have already staged this exact immutable commit.
    async function verifyTree(relative = '') {
      const entries = await readdir(path.join(staging, relative), { withFileTypes: true });
      for (const entry of entries) {
        const item = path.join(relative, entry.name);
        if (entry.isDirectory()) await verifyTree(item);
        else {
          const original = await readFile(path.join(staging, item));
          const existing = await readFile(path.join(target, item));
          if (!original.equals(existing)) throw new Error('Existing release differs from the validated checkout: ' + item);
        }
      }
    }
    await verifyTree();
  }
} finally { await rm(staging, { recursive: true, force: true }); }
await writePointer(root, release);
const deadline = Date.now() + 45000;
while (Date.now() < deadline) {
  if (await healthMatches(release, port)) {
    const verification = await verifyReleaseEndpoints(release, port);
    if (verification.ok) {
      console.log('Dashboard running and verified:', release.version, release.commit, root);
      process.exit(0);
    }
    console.warn('Waiting for endpoints to pass verification:', verification.failed.map(f => f.name).join(', '));
  }
  await delay(1000);
}
// Never revert somebody else's later deployment.
const current = await readPointer(root);
if (current?.directory === release.directory) {
  await writePointer(root, old);
  if (old && old.directory !== release.directory) {
    const rollbackDeadline = Date.now() + 30000;
    while (Date.now() < rollbackDeadline) {
      if (await healthMatches(old, port)) {
        throw new Error('New dashboard failed health check; previous version restored.');
      }
      await delay(1000);
    }
    throw new Error('New dashboard failed health check; previous pointer restored but rollback health could not be confirmed.');
  }
}
throw new Error('Dashboard failed health check. Confirm the supervisor is running and the port is free.');
