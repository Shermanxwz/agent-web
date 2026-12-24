import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { companions } from '../public/companion-identity.js';
import { applyThreadContextUsage, contextUsageForModel, indexContextUsage, threadContextUsage } from '../public/context-usage.js';
import { qwenColabMode, colabWindow } from '../public/colab-runtime.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const usage = { last: { inputTokens: 100 }, modelContextWindow: 1000 };

test('context uses the last actual request, never cumulative tokens or a second copy of cached input', () => {
  const snapshot = vm.runInNewContext(app.slice(app.indexOf('function finiteTokenCount('),
    app.indexOf('function syncContextUsagePanel(')) + '\ncontextUsageSnapshot', { window: { addEventListener() {} }, qwenColabMode, colabWindow });
  const last = { last: { inputTokens: 118304, cachedInputTokens: 118144 }, total: { inputTokens: 24322437, totalTokens: 24322437 }, modelContextWindow: 272000, cumulativeVerified: false };
  assert.equal(snapshot(last).used, 118304);
  assert.equal(snapshot(last).total, null);
  assert.equal(snapshot({ ...last, last: {} }), null);
});

test('the server and composer only return measurements for the requested model', () => {
  for (const engine of ['codex', 'agy', 'dsh', 'custom', ...Object.keys(companions), 'new-provider']) {
    const model = engine === 'codex' ? 'gpt' : engine + '/model';
    const measured = { ...usage, model };
    const thread = { model, tokenUsage: measured };
    applyThreadContextUsage(thread);
    assert.equal(thread.tokenUsage, measured);
    assert.equal(contextUsageForModel(threadContextUsage(thread), model), measured);
    thread.model += '-other';
    applyThreadContextUsage(thread);
    assert.equal(thread.tokenUsage, undefined);
    assert.equal(contextUsageForModel(threadContextUsage(thread), thread.model), null);
  }
  assert.equal(contextUsageForModel(indexContextUsage(usage), ''), null);
  assert.equal(contextUsageForModel(indexContextUsage(usage), 'agy/gemini-pro-orchestrator-neon'), null);
});

test('a companion thread never rebrands cached native or Antigravity measurements as companion context', () => {
  const native = { ...usage, last: { inputTokens: 237 } };
  const agy = { ...usage, model: 'agy/gemini-fixture', engine: 'agy' };
  for (const engine of Object.keys(companions)) {
    const model = engine + '/fixture';
    const thread = { model, tokenUsage: native, agyTokenUsage: agy };
    applyThreadContextUsage(thread, native);
    assert.equal(thread.tokenUsage, undefined);
    const bucket = threadContextUsage(JSON.parse(JSON.stringify(thread)));
    assert.equal(contextUsageForModel(bucket, model), null);
    assert.equal(contextUsageForModel(bucket, 'gpt').last.inputTokens, 237);
    assert.equal(contextUsageForModel(bucket, agy.model).last.inputTokens, 100);
    assert.equal(contextUsageForModel(indexContextUsage({ [engine]: native }), model), null);
    assert.equal(contextUsageForModel(indexContextUsage({ ...usage, engine: 'codex', model }), model), null);
    assert.equal(contextUsageForModel(indexContextUsage({ ...usage, model, reportedModel: agy.model }), model), null);
    const exact = { ...usage, model, engine };
    Object.assign(bucket, indexContextUsage(exact));
    assert.equal(contextUsageForModel(bucket, model), exact);
    assert.equal(contextUsageForModel(bucket, 'gpt').last.inputTokens, 237);
    assert.equal(contextUsageForModel(bucket, agy.model).last.inputTokens, 100);
  }
});

test('unknown, estimated and cleared usage cannot revive an old percentage', () => {
  const model = 'agy/model';
  const measured = { ...usage, model, engine: 'agy' };
  for (const partial of [{ last: {} }, { modelContextWindow: null }, { estimated: true }, { last: { inputTokens: -1 } }]) {
    assert.equal(contextUsageForModel(indexContextUsage({ ...measured, ...partial }), model), null);
  }
  const thread = { model, agyTokenUsage: measured };
  const clear = { engine: 'agy', cleared: true };
  applyThreadContextUsage(thread, { agy: clear });
  assert.equal(thread.tokenUsage, undefined);
  assert.equal(contextUsageForModel(threadContextUsage(thread, { agy: measured }), model), null);
  assert.equal(contextUsageForModel(indexContextUsage({ ...usage, last: { inputTokens: 0 } }), 'gpt').last.inputTokens, 0);
});
