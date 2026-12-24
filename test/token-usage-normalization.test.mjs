import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeExternalStepUsage, normalizeStoredTokenUsage } from '../src/external-agent-bridge.mjs';

test('native usage conventions count cached input and reasoning once', () => {
  const cases = [
    { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 10 } },
    { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 10 } },
    { promptTokenCount: 100, cachedContentTokenCount: 80, candidatesTokenCount: 10, thoughtsTokenCount: 10 },
    { input: 20, cacheRead: 80, cacheWrite: 0, output: 20 },
    { input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 10, output_tokens: 20 },
  ];
  for (const raw of cases) {
    const usage = normalizeExternalStepUsage(raw);
    assert.equal(usage.inputTokens, 100); assert.equal(usage.cachedInputTokens, 80);
    assert.equal(usage.outputTokens, 20); assert.equal(usage.totalTokens, 120);
  }
  assert.equal(normalizeExternalStepUsage({totalTokens:100000,outputTokens:100}),null,'aggregate usage alone is not a current context measurement');
  const unknown = normalizeExternalStepUsage({ input_tokens: 100, output_tokens: 20 });
  assert.equal(Object.hasOwn(unknown, 'cachedInputTokens'), false);
  assert.equal(normalizeExternalStepUsage({ input_tokens: 100, input_tokens_details: { cached_tokens: 0 } }).cachedInputTokens, 0);
});

test('Harness native disjoint input counters include cache reads and writes exactly once', () => {
  const raw = { inputTokens: 160, cacheReadTokens: 118144, outputTokens: 226, totalTokens: 118530 };
  const usage = normalizeExternalStepUsage(raw, { engine: 'dsh' });
  assert.equal(usage.inputTokens, 118304);
  assert.equal(usage.totalTokens, 118530);
  assert.equal(normalizeExternalStepUsage({ ...raw, cacheWriteTokens: 100 }, { engine: 'dsh' }).inputTokens, 118404);
  assert.equal(normalizeExternalStepUsage(usage, { engine: 'dsh' }).inputTokens, 118304);
  const nativeUsage = normalizeExternalStepUsage({
    inputTokens: 400,
    cachedReadTokens: 9600,
    cachedWriteTokens: 500,
    outputTokens: 300,
    thoughtTokens: 180,
    totalTokens: 10800,
  }, { engine: 'dsh' });
  assert.equal(nativeUsage.inputTokens, 10500, 'official Harness disjoint input + cache counters must sum once');
  assert.equal(nativeUsage.cachedInputTokens, 9600);
  assert.equal(nativeUsage.cacheWriteInputTokens, 500);
  assert.equal(nativeUsage.outputTokens, 300);
  assert.equal(nativeUsage.reasoningOutputTokens, 180);
  assert.equal(nativeUsage.totalTokens, 10800);
});

test('legacy Harness snapshot repair requires an exact total and never edits the source', () => {
  const old = { engine: 'custom', model: 'custom/gateway/gpt', modelContextWindow: 272000,
    last: { inputTokens: 160, cachedInputTokens: 118144, cacheWriteInputTokens: 0, outputTokens: 226, totalTokens: 118530 },
    total: { inputTokens: 160, totalTokens: 24322437 } };
  const fixed = normalizeStoredTokenUsage(old);
  assert.equal(fixed.last.inputTokens, 118304);
  assert.equal(fixed.total.inputTokens, 118304);
  assert.equal(fixed.cumulativeVerified, false, 'legacy cumulative baseline cannot be claimed exact');
  assert.equal(old.last.inputTokens, 160);
  assert.equal(normalizeStoredTokenUsage(fixed).last.inputTokens, 118304);
  assert.equal(normalizeStoredTokenUsage({ ...old, last: { ...old.last, totalTokens: 999 } }), null);
  assert.equal(normalizeStoredTokenUsage({ ...old, engine: 'codex' }).last.inputTokens, 160);
});
