import assert from 'node:assert/strict';
import test from 'node:test';
import { latestGeminiMessage, mergeGeminiSnapshot, geminiTimelineEntries, geminiActiveRunAnchorId } from '../public/gemini-timeline.js';

const orderGeminiTimeline = (items, threadId) => geminiTimelineEntries(items, threadId).map(e => e.message);

function message(id, turn_id, second, extra = {}) {
  return {
    id, thread_id: 'main', turn_id, role: id.startsWith('q') ? 'user' : 'assistant',
    created_at: new Date(second * 1000).toISOString(), ...extra,
  };
}

const ids = items => items.map(m => m.id);

test('late replies follow their question, even if snapshots and live events arrive in reverse order', () => {
  const items = Object.freeze([
    message('q2', 'two', 2), message('a1', 'one', 4), message('q1', 'one', 1),
    message('q3', 'three', 3), message('a3', 'three', 5), message('a2', 'two', 6),
  ]);
  const ordered = orderGeminiTimeline(items, 'main');
  assert.deepEqual(ids(ordered), ['q1', 'a1', 'q2', 'a2', 'q3', 'a3']);
  assert.deepEqual(orderGeminiTimeline(ordered, 'main'), ordered);
  assert.deepEqual(ids(items), ['q2', 'a1', 'q1', 'q3', 'a3', 'a2']);
});

test('keep a truncated first reply, notices, unmatched questions and optimistic sends separate', () => {
  const items = [
    message('orphan', 'gone', 1), message('q1', 'one', 2), message('q2', 'two', 2),
    message('notice', 'one', 3, { proactive: true }), message('a1', 'one', 4),
    message('q3', null, 5), message('unpaired', '', 6), message('q4', '', 0, { _optimistic: true }),
    message('other', 'two', 7, { thread_id: 'other' }),
  ];
  assert.deepEqual(ids(orderGeminiTimeline(items, 'main')), ['orphan', 'q1', 'a1', 'q2', 'notice', 'q3', 'unpaired', 'q4']);
  assert.deepEqual(ids(orderGeminiTimeline(items, 'other')), ['other']);
});

test('a slow snapshot cannot resurrect withdrawn messages, hide new ones or revert a newer edit', () => {
  const q1 = message('q1', 'one', 1);
  const q2 = message('q2', 'two', 2);
  const draft = message('a1', 'one', 3, { streaming: true });
  const final = { ...draft, streaming: false, updated_at: new Date(4000).toISOString() };
  const q3 = message('q3', 'three', 5);
  const changes = new Map([['a1', final], ['q2', null], ['q3', q3]]);
  assert.deepEqual(mergeGeminiSnapshot([q1, q2, draft], changes), [q1, final, q3]);
  assert.deepEqual(mergeGeminiSnapshot([q1, final], new Map([['a1', draft]])), [q1, final]);
  assert.equal(latestGeminiMessage(final, { ...draft, updated_at: final.updated_at }), final);
});

test('mid-turn steering keeps live progress card and combined reply below the steering message', () => {
  const q1 = message('q1', 'one', 60, { turn_status: 'working' });
  const steer = message('q2', 'two', 120, {
    turn_status: 'pending',
    queued_while_running: true,
    steered_into_turn_id: 'one',
    steering_synced_at: new Date(150 * 1000).toISOString(),
  });
  const activeRun = {
    thread_id: 'main',
    turn_id: 'one',
    state: 'working',
    steered_turn_ids: ['two'],
    updated_at: new Date(180 * 1000).toISOString(),
  };

  // While running: progress card anchors AFTER q2 (the mid-turn steering message)
  const runningEntries = geminiTimelineEntries([q1, steer], 'main');
  assert.deepEqual(ids(runningEntries.map(e => e.message)), ['q1', 'q2']);
  assert.equal(geminiActiveRunAnchorId(runningEntries, activeRun), 'q2');

  // Legacy already-persisted state (only queued_while_running: true, no steered_turn_ids)
  const legacySteer = message('q2', 'two', 120, { turn_status: 'pending', queued_while_running: true });
  const legacyRun = { thread_id: 'main', turn_id: 'one', state: 'working', updated_at: new Date(180 * 1000).toISOString() };
  assert.equal(geminiActiveRunAnchorId(geminiTimelineEntries([q1, legacySteer], 'main'), legacyRun), 'q2');

  // Once final reply arrives (even if draft started before steer at t=90 and updated at t=240):
  // reply appears AFTER q2 and displays its updated_at timestamp.
  const a1 = message('a1', 'one', 90, {
    updated_at: new Date(240 * 1000).toISOString(),
    steered_turn_ids: ['two'],
  });
  const finalEntries = geminiTimelineEntries([q1, steer, a1], 'main');
  assert.deepEqual(ids(finalEntries.map(e => e.message)), ['q1', 'q2', 'a1']);
  assert.equal(finalEntries[2].time, a1.updated_at);

  // Legacy reply without steered_turn_ids still lands below un-replied queued_while_running steer
  const legacyReply = message('a1', 'one', 240);
  assert.deepEqual(ids(orderGeminiTimeline([q1, legacySteer, legacyReply], 'main')), ['q1', 'q2', 'a1']);

  // Covered turns also place the combined reply below all covered user messages
  const qCovered = message('q2', 'two', 120, { covered_by_turn_id: 'one' });
  const aCombined = message('a1', 'one', 240, { covered_turn_ids: ['two'] });
  assert.deepEqual(ids(orderGeminiTimeline([q1, qCovered, aCombined], 'main')), ['q1', 'q2', 'a1']);

  // Independent queued follow-up that was NOT synced into turn 1 and got its own reply stays paired
  const a1Separate = message('a1', 'one', 150);
  const a2Separate = message('a2', 'two', 200);
  assert.deepEqual(ids(orderGeminiTimeline([q1, legacySteer, a1Separate, a2Separate], 'main')), ['q1', 'a1', 'q2', 'a2']);

  // Independent answered later turn does NOT hijack activeRun anchor for turn 2
  const q3 = message('q3', 'three', 180);
  const a3 = message('a3', 'three', 210);
  const a2Draft = message('a2', 'two', 190, { streaming: true });
  const batchEntries = geminiTimelineEntries([q1, a1Separate, message('q2', 'two', 120), a2Draft, q3, a3], 'main');
  assert.equal(geminiActiveRunAnchorId(batchEntries, { thread_id: 'main', turn_id: 'two', state: 'working' }), 'a2');
});
