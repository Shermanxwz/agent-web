import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptCompanionReply, acceptsRun, applyCompanionReply, applyCompanionStatus,
  latestCompanionMessage, mergeCompanionSnapshot, progressLabel } from '../public/companion-queue.js';

const base = { thread_id: 't', turn_id: 'first' };
const q = { ...base, id: 'question', role: 'user', turn_status: 'pending', created_at: 100 };
const draft = { ...base, id: 'result', role: 'assistant', updated_at: 120, revision_ms: 120012, streaming: true, final: false };
const final = { ...draft, streaming: false, final: true, revision_ms: 120089 };

test('a delayed reload, send acknowledgment, or heartbeat cannot undo a final', () => {
  const messages = [{ ...q }, final];
  const changes = new Map([[final.id, final]]);
  applyCompanionReply(messages, { type: 'done', message: final }, m => changes.set(m.id, m));
  const merged = mergeCompanionSnapshot([q, draft], changes);
  assert.equal(merged[0].turn_status, 'replied');
  assert.equal(merged[1], final);
  assert.equal(latestCompanionMessage(merged[0], q), merged[0]);
  assert.equal(acceptsRun(merged, { ...base, status: 'running' }), false);
  applyCompanionStatus(merged, { ...base, status: 'running' });
  assert.equal(merged[0].turn_status, 'replied');
  assert.equal(acceptCompanionReply(merged, { type: 'reply_chunk', message: draft }), false);
  assert.equal(acceptsRun(merged, { ...base, turn_id: 'second' }), true);
});

test('subsecond Muse revisions, late chunks and explicit combined replies respect turn boundaries', () => {
  const current = { ...draft, revision_ms: 120032 };
  assert.equal(acceptCompanionReply([current], { type: 'reply_chunk', message: draft }), false);
  assert.equal(acceptCompanionReply([current], { type: 'reply_chunk', message: final, final: true }), true);
  const items = [{ ...q }, { ...q, id: 'next', turn_id: 'second' }, { ...draft, id: 'd2', turn_id: 'second' }];
  applyCompanionReply(items, { type: 'done', message: { ...final, covered_turn_ids: ['second'] } });
  assert.equal(items[1].covered_by_turn_id, 'first');
  assert.equal(items[2].streaming, false);
  assert.equal(items[2].turn_status, 'covered');
  assert.equal(acceptCompanionReply(items, { type: 'reply_chunk', message: { ...items[2], streaming: true } }), false);
});

test('progress labels do not imply that pickup is body output', () => {
  const at = '2026-12-01T11:10:00Z';
  const sample = { started_at: at, last_progress_at: at, phase: 'pickup' };
  assert.doesNotMatch(progressLabel(sample, zh => zh), /正文|正在执行/);
  assert.match(progressLabel({ ...sample, phase: 'draft', first_body_at: '2026-12-01T11:10:08Z' }, zh => zh), /首段正文 8.0 秒/);
});

test('a completion status pauses live text until a new draft or the actual final arrives', () => {
  const messages = [{ ...q }, { ...draft }];
  applyCompanionStatus(messages, { ...base, state: 'done' });
  const paused = messages[1];
  assert.equal(paused.turn_status, 'awaiting_reply');
  assert.equal(paused.streaming, false);
  assert.equal(paused.final, false);
  assert.equal(acceptCompanionReply(messages, { type: 'reply_chunk', message: draft }), false);
  const newer = { ...draft, revision_ms: 120044 };
  assert.equal(acceptCompanionReply(messages, { type: 'reply_chunk', message: newer }), true);
  assert.equal(acceptCompanionReply(messages, { type: 'done', message: final }), true);
});
