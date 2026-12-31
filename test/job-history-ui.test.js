import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const formatScript = await readFile(new URL('../public/format.js', import.meta.url), 'utf8');
const script = await readFile(new URL('../public/jobs.js', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const currentTime = new Date().toISOString();
const job = (id, state = 'observed_running') => ({
  id, pid: 100 + id, runnerName: 'Runner ' + id, runnerId: 'runner-' + id, state,
  firstSeenAt: currentTime, lastSeenAt: currentTime, processStartedAt: currentTime,
  exitObservedAt: state === 'worker_exited' ? currentTime : null
});
function setup(fetch) {
  const elements = new Map();
  const node = () => ({
    children: [],
    events: {},
    addEventListener(name, callback) { (this.events[name] ??= []).push(callback); },
    fire(name, arg = {}) { this.events[name]?.forEach(callback => callback(arg)); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute(name, value) { this[name] = value; },
    showModal() { this.open = true; },
    close() { this.open = false; }
  });
  const get = id => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  get('jobs-state').value = 'all';
  get('jobs-search').value = '';
  get('auto').checked = true;
  let tick, timerTick;
  runInNewContext(formatScript + '\n' + script, {
    document: { getElementById: get, createElement: node },
    fetch, AbortController, AbortSignal, URLSearchParams,
    setInterval(fn, ms) { if (ms === 1000) timerTick = fn; else tick = fn; }
  });
  return { get, tick, timerTick };
}
const response = (jobs, total, status = 'ok') => ({ ok: true, json: async () => ({
  jobs, total, activeTotal: 3,
  collection: { status, lastSuccessfulPollAt: currentTime }
}) });

test('history UI pages, filters globally, shows local details and collection health', async () => {
  const requests = [];
  let result = response([job(30)], 30);
  const ui = setup(async url => { requests.push(new URL(url, 'http://localhost').searchParams); return result; });
  await settle();
  assert.equal(ui.get('jobs-active').textContent, '3 last observed running');
  assert.equal(ui.get('jobs-next').disabled, false);
  assert.equal(ui.get('jobs-rows').children[0].children[1].children[0].textContent, 'Last observed running');
  result = response([job(5, 'worker_exited')], 30);
  ui.get('jobs-next').fire('click');
  await settle();
  assert.equal(requests.at(-1).get('offset'), '25');
  assert.equal(ui.get('jobs-prev').disabled, false);
  assert.equal(ui.get('jobs-next').disabled, true);
  const button = ui.get('jobs-rows').children[0].children.at(-1).children[0];
  button.fire('click');
  assert.equal(ui.get('job-detail').open, true);
  assert.equal(ui.get('job-detail-title').textContent, 'Execution #5');
  const durationLabelIdx = ui.get('job-detail-fields').children.findIndex(n => n.textContent === 'Duration');
  assert.ok(durationLabelIdx >= 0);
  assert.equal(ui.get('job-detail-fields').children[durationLabelIdx + 1].textContent, '<1s');
  assert.equal(ui.get('jobs-rows').children[0].children[4].textContent, '<1s');
  ui.get('job-detail-close').fire('click');
  assert.equal(ui.get('job-detail').open, false);
  ui.get('jobs-search').value = 'Runner 5';
  ui.get('jobs-state').value = 'worker_exited';
  result = response([job(5, 'worker_exited')], 1, 'partial');
  ui.get('jobs-filter').fire('submit', { preventDefault() {} });
  await settle();
  assert.equal(requests.at(-1).get('q'), 'Runner 5');
  assert.equal(requests.at(-1).get('state'), 'worker_exited');
  assert.equal(requests.at(-1).get('offset'), '0');
  assert.match(ui.get('jobs-collection').textContent, /may be stale/);
  ui.get('auto').checked = false;
  const before = requests.length;
  ui.tick();
  await settle();
  assert.equal(requests.length, before);
});

test('a superseded response cannot overwrite new filters and failed refresh clears rows', async () => {
  const resolvers = [];
  const ui = setup(() => new Promise(resolve => resolvers.push(resolve)));
  ui.get('jobs-search').value = 'Runner 2';
  ui.get('jobs-filter').fire('submit', { preventDefault() {} });
  resolvers[1](response([job(2)], 1));
  await settle();
  resolvers[0](response([job(1)], 5));
  await settle();
  assert.match(ui.get('jobs-rows').children[0].children[0].children[0].textContent, /Runner 2/);
  ui.get('refresh').fire('click');
  resolvers[2]({ ok: false });
  await settle();
  assert.equal(ui.get('jobs-rows').children.length, 0);
  assert.equal(ui.get('jobs-active').textContent, 'History unavailable');
});

test('active history returns to a valid page when workers exit', async () => {
  let shrinking = false;
  const offsets = [];
  const ui = setup(async url => {
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'));
    offsets.push(offset);
    if (!shrinking) return response([job(30)], 30);
    return response(offset ? [] : [job(1)], 1);
  });
  await settle();
  ui.get('jobs-state').value = 'observed_running';
  ui.get('jobs-state').fire('change');
  await settle();
  ui.get('jobs-next').fire('click');
  await settle();
  shrinking = true;
  ui.tick();
  await settle();
  assert.deepEqual(offsets.slice(-2), [25, 0]);
  assert.equal(ui.get('jobs-count').textContent, '1–1 of 1');
  assert.equal(ui.get('jobs-prev').disabled, true);
});
