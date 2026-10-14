import test from 'node:test';
import assert from 'node:assert/strict';
import { sidebarStatus, observeSidebarActivity } from '../public/sidebar-status.js';

test('sidebar state distinguishes running, pending input, failure and idle', () => {
  assert.deepEqual(sidebarStatus({ status: 'active' }, { status: 'running', since: 1000 }, 0, 6500), { kind: 'running', elapsed: 5 });
  assert.equal(sidebarStatus({ status: 'active' }, null, 2).kind, 'waiting');
  assert.equal(sidebarStatus({ status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }).kind, 'waiting');
  assert.equal(sidebarStatus({ status: 'error' }).kind, 'error');
  assert.equal(sidebarStatus({ status: 'notLoaded' }).kind, 'idle');
});
test('official events update each thread independently, including a failure without a status field', () => {
  const running = observeSidebarActivity(null, { method: 'turn/started' }, 1000);
  assert.equal(sidebarStatus({}, running, 0, 3000).elapsed, 2);
  assert.equal(sidebarStatus({}, observeSidebarActivity(running, { method: 'turn/completed', params: { turn: { status: 'failed' } } })).kind, 'error');
  assert.equal(sidebarStatus({}, observeSidebarActivity(running, { method: 'thread/status/changed', params: { status: { type: 'idle' } } })).kind, 'idle');
});
