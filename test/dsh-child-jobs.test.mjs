import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForDshChildJobs } from '../src/dsh-background.mjs';

function fixture() {
  const controller = new AbortController(), listeners = new Map();
  const agent = { session: { id: 'child', header: { origin: 'subagent' } }, inbox: { nextStep: [], nextTurn: [] } };
  const rows = [{ id: 'own', owner: 'child', status: 'running' }, { id: 'foreign', owner: 'other', status: 'running' }];
  const on = (name, listener) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(listener);
    return () => listeners.get(name).delete(listener);
  };
  const emit = (name, value) => { for (const listener of [...(listeners.get(name) || [])]) listener(value); };
  const services = { agents: { get: id => id === 'child' ? agent : undefined }, jobs: {
    list: () => rows, events: { subscribe: (filter, listener) => { assert.deepEqual(filter, { owner: 'child' }); return on('job', listener); } },
    read() { assert.fail('must not consume job output'); }, wait() { assert.fail('must not consume model cursor'); },
  } };
  const ctx = { get: name => services[name], on };
  return { agent, rows, ctx, emit, controller, listeners, start: () => waitForDshChildJobs(ctx, { agent, signal: controller.signal }) };
}

for (const status of ['completed', 'failed', 'killed']) test(`child waits for owned jobs to become ${status}, ignoring foreign jobs`, async () => {
  const f = fixture();
  let done = false;
  const pending = f.start().then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  f.rows[0].status = 'stopping'; f.emit('job');
  await Promise.resolve();
  assert.equal(done, false);
  f.rows[0].status = status; f.emit('job');
  await pending;
  assert.equal(done, true);
  assert.ok([...f.listeners.values()].every(set => set.size === 0));
});

for (const trigger of ['stop', 'dispose', 'nextStep', 'nextTurn']) test(`child wait releases on ${trigger} without hiding or killing jobs`, async () => {
  const f = fixture(), pending = f.start();
  if (trigger === 'stop') f.controller.abort();
  else if (trigger === 'dispose') f.emit('dispose');
  else { f.agent.inbox[trigger].push({ text: 'change direction' }); f.emit('agent/inbox/inserted', { agent: f.agent }); }
  await pending;
  assert.equal(f.rows[0].status, 'running');
  assert.ok([...f.listeners.values()].every(set => set.size === 0));
});

test('root agent and idle children keep their native completion behavior', async () => {
  const f = fixture();
  f.agent.session.header.origin = 'sdk'; await f.start();
  f.agent.session.header.origin = 'subagent'; f.rows[0].status = 'completed'; await f.start();
  assert.equal(f.listeners.size, 0);
});
