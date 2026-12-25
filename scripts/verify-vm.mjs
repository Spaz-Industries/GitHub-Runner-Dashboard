import { verifyReleaseEndpoints, readPointer, deployRoot } from './deployment.mjs';

const port = Number(process.env.DASHBOARD_PORT || 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('DASHBOARD_PORT must be a valid TCP port.');
  process.exit(1);
}

let pointer = null;
try {
  pointer = await readPointer(deployRoot());
} catch {
  // Manual or non-bootstrapped instance: verify endpoints without a deployment pointer.
}

const result = await verifyReleaseEndpoints(pointer, port);
for (const check of result.checks) {
  console.log((check.ok ? 'PASS' : 'FAIL') + ' ' + check.name + ' (HTTP ' + check.status + ')');
}
if (!result.ok) {
  console.error('VM dashboard verification failed:', result.failed.map(f => f.name).join(', '));
  process.exit(1);
}
console.log('All VM dashboard checks passed on http://127.0.0.1:' + port +
  (pointer ? ' (' + pointer.version + ' @ ' + pointer.commit.slice(0, 12) + ')' : ''));
