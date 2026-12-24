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

test('native idle cannot hide an external turn, late completion cannot end its successor', () => {
  const start = id => ({ method: 'turn/started', params: { turn: { id } } });
  let activity = observeSidebarActivity(null, start('turn-ext-one'), 1000);
  activity = observeSidebarActivity(activity, { method: 'thread/status/changed', params: { status: { type: 'idle' } } });
  assert.equal(sidebarStatus({}, activity).kind, 'running');
  activity = observeSidebarActivity(activity, start('turn-ext-two'), 2000);
  activity = observeSidebarActivity(activity, { method: 'turn/completed', params: { turn: { id: 'turn-ext-one', status: 'completed' } } });
  assert.equal(activity.turnId, 'turn-ext-two');
  assert.equal(sidebarStatus({}, activity).kind, 'running');
  activity = observeSidebarActivity(activity, { method: 'turn/completed', params: { turn: { id: 'turn-ext-two', status: 'completed' } } });
  const row = { status: { type: 'active' }, activeTurnId: 'turn-ext-two' };
  assert.equal(sidebarStatus(row, activity).kind, 'idle', 'terminal event beats stale list snapshot');
  assert.equal(sidebarStatus({ ...row, activeTurnId: 'turn-ext-three' }, activity).kind, 'running', 'fresh active turn beats old terminal');
  assert.equal(observeSidebarActivity(activity, { method: 'item/completed', params: { turnId: 'turn-ext-two' } }), activity);
});

test('progress recovers a missed start and active list repairs a stale idle notification', () => {
  const idle = observeSidebarActivity(null, { method: 'thread/status/changed', params: { status: 'idle' } });
  assert.equal(sidebarStatus({ status: { type: 'active' } }, idle).kind, 'running');
  const live = observeSidebarActivity(idle, { method: 'turn/progress', params: { turnId: 'turn-ext-recovered' } }, 1000);
  assert.equal(sidebarStatus({}, live, 0, 4000).elapsed, null, 'arrival time is not an execution start');
});

test('maintenance compaction and completed-item replay cannot resurrect an idle turn', () => {
  for (const method of ['item/started', 'item/completed']) {
    assert.equal(observeSidebarActivity(null, { method, params: { turnId: 'turn-ext-old', item: { type: 'contextCompaction' } } }), null);
  }
  assert.equal(observeSidebarActivity(null, { method: 'item/completed', params: { turnId: 'old', item: { type: 'commandExecution' } } }), null);
});
test('official events update each thread independently, including a failure without a status field', () => {
  const running = observeSidebarActivity(null, { method: 'turn/started', params: { turn: { startedAt: 1794512488 } } });
  assert.equal(sidebarStatus({}, running, 0, 1794512490000).elapsed, 2);
  assert.equal(sidebarStatus({}, observeSidebarActivity(running, { method: 'turn/completed', params: { turn: { status: 'failed' } } })).kind, 'error');
  assert.equal(sidebarStatus({}, observeSidebarActivity(running, { method: 'thread/status/changed', params: { status: { type: 'idle' } } })).kind, 'idle');
});

test('sidebar restores official start time after reload, normalizes timestamp formats and ignores arrival time', () => {
  const start = 1794512488000, now = start + 7200000;
  for (const startedAt of [start, start / 1000, new Date(start).toISOString()]) {
    const row = { status: 'active', activeTurnId: 'live', activeTurnStartedAt: startedAt };
    assert.equal(sidebarStatus(row, null, 0, now).elapsed, 7200);
    const activity = observeSidebarActivity(null, { method: 'turn/started', params: { turn: { id: 'live', startedAt } } }, now);
    assert.equal(sidebarStatus({}, activity, 0, now).elapsed, 7200);
    const duplicate = observeSidebarActivity(activity, { method: 'turn/started', params: { turn: { id: 'live' } } }, now);
    assert.equal(sidebarStatus({}, duplicate, 0, now + 5000).elapsed, 7205);
  }
});

test('sidebar start times stay attached to their turn across stale lists, terminal events and projected live status', () => {
  const start = 1794512488000, now = start + 7200000;
  const row = { status: 'active', activeTurnId: 'old', activeTurnStartedAt: start / 1000 };
  const live = { status: 'running', turnId: 'new', since: now - 10000, terminal: false };
  assert.equal(sidebarStatus(row, live, 0, now).elapsed, 10, 'old list cannot reuse previous start');
  assert.equal(sidebarStatus(row, { ...live, since: null }, 0, now).elapsed, null);
  const fresh = { ...row, activeTurnId: 'next', activeTurnStartedAt: (now - 3000) / 1000 };
  assert.equal(sidebarStatus(fresh, live, 0, now).elapsed, 3, 'newer list can recover a missed start event');
  assert.equal(sidebarStatus(fresh, { ...live, terminal: true }, 0, now).elapsed, 3);
  const projected = observeSidebarActivity(live, { method: 'thread/status/changed', params: { status: 'active', activeTurnId: 'next', activeTurnStartedAt: fresh.activeTurnStartedAt } });
  assert.equal(sidebarStatus({}, projected, 0, now).elapsed, 3);
  const terminal = { ...projected, terminal: true, status: 'completed' };
  assert.equal(observeSidebarActivity(terminal, { method: 'thread/status/changed', params: { activeTurnId: 'next', activeTurnStartedAt: fresh.activeTurnStartedAt } }), terminal);
  assert.equal(observeSidebarActivity(projected, { method: 'thread/status/changed', params: { activeTurnId: 'old', activeTurnStartedAt: start / 1000 } }), projected);
});
