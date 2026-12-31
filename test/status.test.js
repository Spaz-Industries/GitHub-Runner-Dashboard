import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRunners, parsePs, parseSystemdList, parseSystemdService } from '../src/status.js';

const service = (name, state, pid) => ({name:'actions.runner.Spaz-Industries.'+name, state, detail:'', pid});
const proc = (pid, ppid, name, startedAt) => startedAt ? ({pid, ppid, name, startedAt}) : ({pid, ppid, name});
test('two Windows services remain independently attributed', () => {
  const rows=classifyRunners([service('Vyper-Build','Running',100),service('Vyper-Build-2','Running',200)],[
    proc(100,1,'RunnerService.exe','2026-12-30T00:00:00.000Z'),
    proc(105,100,'Runner.Listener.exe','2026-12-30T00:00:05.000Z'),
    proc(106,105,'Runner.Worker.exe','2026-12-30T01:00:00.000Z'),
    proc(200,1,'RunnerService.exe','2026-12-30T00:10:00.000Z'),
    proc(205,200,'Runner.Listener.exe','2026-12-30T00:10:02.000Z')]);
  assert.equal(rows[0].name,'Vyper-Build');
  assert.equal(rows[0].status,'busy');
  assert.deepEqual(rows[0].workerPids,[106]);
  assert.equal(rows[0].listenerStartedAt,'2026-12-30T00:00:05.000Z');
  assert.equal(rows[0].workerStartedAt,'2026-12-30T01:00:00.000Z');
  assert.equal(rows[1].status,'listening');
  assert.deepEqual(rows[1].workerPids,[]);
  assert.equal(rows[1].listenerStartedAt,'2026-12-30T00:10:02.000Z');
  assert.equal(rows[1].workerStartedAt,null);
});
test('Linux parent tree traverses intermediate service processes',()=>{
  const rows=classifyRunners([service('vyper-ubuntu-build.service','active',10)],[
    proc(10,1,'runsvc.sh'),proc(11,10,'node'),proc(12,11,'Runner.Listener'),proc(13,12,'Runner.Worker')]);
  assert.equal(rows[0].name,'vyper-ubuntu-build');
  assert.equal(rows[0].status,'busy');
});
test('stopped, failed, starting and unavailable process states are distinct',()=>{
  const rows=classifyRunners([service('Stopped','Stopped',0),service('Failed','failed',0),service('Starting','Running',100)],[]);
  assert.deepEqual(Object.fromEntries(rows.map(r=>[r.name,r.status])),{Failed:'attention',Starting:'starting',Stopped:'stopped'});
  assert.equal(classifyRunners([service('Unknown','Running',100)],[],false)[0].status,'unknown');
});
test('manually launched runner is shown separately',()=>{
  const rows=classifyRunners([], [proc(100,1,'Runner.Listener'),proc(101,100,'Runner.Worker')]);
  assert.equal(rows[0].status,'busy');
  assert.equal(rows[0].service,null);
});
test('a worker outside the service tree is not attributed to it',()=>{
  const rows=classifyRunners([service('First','Running',1)],[proc(1,0,'service'),proc(2,1,'Runner.Listener'),proc(55,54,'Runner.Worker')]);
  assert.equal(rows[0].status,'listening');
});
test('systemctl and ps output parsing',()=>{
  assert.deepEqual(parseSystemdList('actions.runner.org.runner.service enabled enabled\nfoo.service disabled\n'),['actions.runner.org.runner.service']);
  assert.deepEqual(parseSystemdService('ActiveState=active\nSubState=running\nMainPID=123\n','r'),{name:'r',state:'active',detail:'running',pid:123});
  assert.deepEqual(parsePs('  1  0 systemd\n 123  1 Runner.Listener\n'),[proc(1,0,'systemd'),proc(123,1,'Runner.Listener')]);
});
