import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readPointer, deployRoot } from './deployment.mjs';

const root = process.argv[2] ? path.resolve(process.argv[2]) : deployRoot();
let child = null;
let active = null;
let stopping = false;
function stop() { stopping = true; }
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

async function stopChild() {
  if (!child) return;
  const current = child;
  child = null;
  active = null;
  if (current.exitCode !== null || current.signalCode !== null) return;
  const exited = once(current, 'exit').catch(() => {});
  current.kill();
  await Promise.race([exited, delay(5000)]);
  if (current.exitCode === null && current.signalCode === null) {
    current.kill('SIGKILL');
    await Promise.race([exited, delay(5000)]);
    if (current.exitCode === null && current.signalCode === null) {
      throw new Error('Previous dashboard process did not exit');
    }
  }
}

async function reconcile() {
  const desired = await readPointer(root);
  if (active?.directory === desired?.directory && child && child.exitCode === null && child.signalCode === null) return;
  await stopChild();
  if (!desired || stopping) return;
  const folder = path.join(root, 'releases', desired.directory);
  active = desired;
  const current = spawn(process.execPath, [path.join(folder, 'src', 'server.js')], {
    cwd: folder, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, DASHBOARD_COMMIT: desired.commit }
  });
  child = current;
  current.on('error', error => {
    console.error('Dashboard startup failed:', error.message);
    if (child === current) { child = null; active = null; }
  });
  current.on('exit', (code, signal) => console.log('Dashboard exited:', code, signal));
  console.log('Dashboard desired version:', desired.version);
}

console.log('Runner dashboard supervisor:', root);
try {
  while (!stopping) {
    try { await reconcile(); }
    catch (error) { console.error('Dashboard supervisor:', error.message); }
    if (!stopping) await delay(2000);
  }
} finally { await stopChild(); }
