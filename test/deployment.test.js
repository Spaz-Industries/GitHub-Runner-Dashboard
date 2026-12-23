import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { versionFromTag, releaseInfo, parsePointer, compareVersions, readPointer, writePointer } from '../scripts/deployment.mjs';
const commit = 'a'.repeat(64);
test('release tags derive valid three-part versions and reject malformed tags', () => {
  assert.equal(versionFromTag('v1.5.1'), '1.5.1');
  assert.equal(versionFromTag('v0.0.1'), '0.0.1');
  assert.throws(() => versionFromTag('1.5.1'));
  assert.throws(() => versionFromTag('v01.5.1'));
  assert.throws(() => versionFromTag('v1.5'));
  assert.throws(() => versionFromTag('v1.5.1-rc1'));
  assert.throws(() => versionFromTag(null));
});
test('release pointers reject traversal and incorrect version formats', () => {
  const release = releaseInfo('1.0.0', commit);
  assert.deepEqual(parsePointer(release), release);
  assert.throws(() => parsePointer({...release,directory:'../../other'}));
  assert.throws(() => releaseInfo('1.0.0.1',commit));
  assert.throws(() => releaseInfo('1.0.0','abc'));
  assert.throws(() => releaseInfo('01.0.0',commit));
});
test('version comparisons are numeric', () => {
  assert.equal(compareVersions('1.10.0','1.2.9'),1);
  assert.equal(compareVersions('2.0.0','2.0.0'),0);
  assert.equal(compareVersions('1.0.0','1.0.1'),-1);
});
test('atomically replace a deployed release pointer and clear it on first-deploy rollback',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runner-dashboard-'));
  try{
    assert.equal(await readPointer(root),null);
    const first=releaseInfo('1.0.0',commit);
    await writePointer(root,first);assert.deepEqual(await readPointer(root),first);
    const second=releaseInfo('1.0.1','b'.repeat(40));
    await writePointer(root,second);assert.deepEqual(await readPointer(root),second);
    await writePointer(root,first);assert.deepEqual(await readPointer(root),first);
    await writePointer(root,null);assert.equal(await readPointer(root),null);
  }finally{await rm(root,{recursive:true,force:true});}
});
