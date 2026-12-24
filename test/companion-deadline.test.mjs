import test from 'node:test';
import assert from 'node:assert/strict';
import { companionDeadline, scheduleReceipt, observeScheduleReceipt } from '../src/companions/deadline.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const timeouts = [];
  const clock = companionDeadline({ idleMs: 100, totalMs: 1000, manualMs: 350,
    onTimeout: (reason, ms) => timeouts.push([reason, ms]) });
  return { clock, timeouts, tick: ms => t.mock.timers.tick(ms) };
}

test('changed observations renew inactivity but duplicate frames and a reconnect do not', t => {
  const { clock, timeouts, tick } = fixture(t);
  tick(80);
  clock.observe('status', 'one');
  tick(80);
  clock.observe('body', 'draft');
  tick(80);
  clock.observe('status', 'one');
  clock.observe('body', 'draft');
  assert.deepEqual(timeouts, []);
  tick(20);
  assert.deepEqual(timeouts, [['idle', 100]]);
});

test('concurrent decisions pause idle until all resolve, no response still expires', t => {
  const { clock, timeouts, tick } = fixture(t);
  tick(85);
  clock.hold('card', true);
  clock.hold('interaction', true);
  tick(150);
  clock.hold('card', false);
  tick(150);
  clock.hold('interaction', false);
  tick(95);
  assert.deepEqual(timeouts, []);
  clock.hold('card', true);
  tick(300);
  clock.hold('card', true);
  clock.observe('status', 'tick');
  tick(50);
  assert.deepEqual(timeouts, [['manual', 350]]);
});

test('total limit bounds continuous output, close cancels all waiters', t => {
  const { clock, timeouts, tick } = fixture(t);
  const second = companionDeadline({ idleMs: 5, totalMs: 500, manualMs: 50, onTimeout: () => assert.fail() });
  second.close();
  for (let n = 0; n < 20; ++n) { tick(50); clock.observe('body', String(n)); }
  assert.deepEqual(timeouts, [['limit', 1000]]);
  tick(500);
  assert.equal(timeouts.length, 1);
});

test('scheduled receipts honor activity and manual waiting, stop on error and require a matching final', () => {
  const spec = { defaultName: 'Companion', timeoutMs: 35 * 60000 };
  const now = Date.now();
  const check = snapshot => scheduleReceipt(spec, 'first', snapshot, now - 90 * 60000, now);
  assert.equal(check({ status: 'running', progress: { last_progress_at: new Date(now - 30_000).toISOString() } }), null);
  assert.equal(check({ status: 'needs_approval' }), null);
  assert.equal(check({ status: 'completed', turn_id: 'other' }), null);
  assert.equal(check({ status: 'completed', turn_id: 'first' }).status, 'completed');
  assert.equal(check({ status: 'interrupted' }).status, 'interrupted');
  assert.match(check({ status: 'running' }).error.message, /未收到进展/);
  assert.equal(check({ status: 'failed', failure_reason: 'not accepted' }).error.message, 'not accepted');
});

test('schedule events settle exactly their triggering turn even with a newer run', () => {
  const observed = [];
  const schedules = { observeTurn: (...args) => observed.push(args) };
  for (const provider of ['dots', 'muse', 'gemini']) {
    const message = { turn_id: 'one', final: true };
    const send = event => observeScheduleReceipt(schedules, provider, { threadId: 'test', message, run: { turn_id: 'other' }, ...event });
    send({ type: 'reply_chunk' });
    send({ type: 'reply', final: true, proactive: true });
    send({ type: 'assistant_message', message: { ...message, final: false } });
    send({ type: 'status', run: { turn_id: 'one', state: 'done' } });
    assert.equal(observed.length, 0);
    send({ type: 'turn_expired' });
    send({ type: 'turn_stopped', message: { ...message, turn_status: 'interrupted' } });
    send({ type: 'run_updated', run: { turn_id: 'one', status: 'error' } });
    send({ type: provider === 'muse' ? 'assistant_message' : 'reply', final: true });
    assert.deepEqual(observed.splice(0).map(a => a.slice(0, 3)),
      ['failed', 'interrupted', 'failed', 'completed'].map(s => [provider + ':test', 'one', s]));
  }
});
