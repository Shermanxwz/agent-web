import test from 'node:test';
import assert from 'node:assert/strict';
import { withExternalLiveStatus, agyFailureMessage } from '../src/external-live-status.mjs';

test('native thread status is reconciled against the owning external turn without changing native payloads', () => {
  const idle = { method: 'thread/status/changed', params: { threadId: 'thread', status: { type: 'idle' } } };
  assert.equal(withExternalLiveStatus(idle, null), idle);
  const projected = withExternalLiveStatus(idle, { turnId: 'turn-ext-live', snapshot: { startedAt: 1794512488 } });
  assert.equal(projected.params.status.type, 'active');
  assert.equal(projected.params.activeTurnId, 'turn-ext-live');
  assert.equal(projected.params.activeTurnStartedAt, 1794512488);
  assert.equal(idle.params.status.type, 'idle');
  const terminal = { method: 'turn/completed', params: { turn: { id: 'native' } } };
  assert.equal(withExternalLiveStatus(terminal, { turnId: 'external' }), terminal);
});

test('AGY terminal summary preserves a specific upstream failure and ignores startup noise', () => {
  const quota = 'RESOURCE_EXHAUSTED (code 429): Individual quota reached.';
  assert.equal(agyFailureMessage(quota, 'Antigravity finished with error'), quota);
  assert.equal(agyFailureMessage('', 'Antigravity finished with error', 'not authenticated\nPrint mode: run ended with error and no response: '+quota), quota);
  assert.equal(agyFailureMessage('', 'Antigravity finished with error', 'startup: not authenticated'), 'Antigravity finished with error');
});
