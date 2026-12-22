import assert from 'node:assert/strict';
import { snapshot } from '../src/status.js';
const status = await snapshot();
const expected = process.env.EXPECTED_RUNNER_NAME;
console.log(JSON.stringify(status, null, 2));
if (expected) {
  const runner = status.runners.find(candidate => candidate.name === expected);
  assert.ok(runner, 'Expected local service for runner ' + expected);
  assert.equal(runner.status, 'busy', 'The running CI job must be attributed to its own runner');
  assert.ok(runner.workerPids.length, 'No local job worker detected');
}
