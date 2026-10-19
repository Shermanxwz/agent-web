import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { CodexEarlyCompaction, nativeCompactionParams } from '../src/early-compaction.mjs';
const settings = () => ({ enabled: true, thresholdTokens: 200000 });

test('start, resume and fork receive native total-context threshold without mutating caller overrides', () => {
  for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
    const original = { threadId: 'one', config: { model: 'unchanged', model_auto_compact_token_limit: 123456 }, effort: 'high' };
    const result = nativeCompactionParams(method, original, settings);
    assert.equal(result.config.model_auto_compact_token_limit, 200000);
    assert.equal(result.config.model_auto_compact_token_limit_scope, 'total');
    assert.equal(result.config.model, 'unchanged'); assert.equal(result.effort, 'high');
    assert.equal(original.config.model_auto_compact_token_limit, 123456);
  }
});
test('disabled, read-only and turn calls preserve caller native configuration', () => {
  const p = { config: { model_auto_compact_token_limit: 123456 } };
  assert.equal(nativeCompactionParams('thread/start', p, () => ({ enabled: false })), p);
  assert.equal(nativeCompactionParams('thread/start', p, settings, false), p);
  for (const m of ['turn/start', 'turn/steer', 'thread/read', 'thread/compact/start']) {
    assert.equal(nativeCompactionParams(m, p, () => { throw new Error('must not read policy'); }), p);
  }
});
test('unsupported native override is explicit, with no manual compact fallback', () => {
  assert.throws(() => nativeCompactionParams('thread/start', {}, settings, true, false), e => e.code === 'NATIVE_COMPACTION_UNSUPPORTED');
});
test('notifications never schedule model requests, reads or force-resumes', () => {
  const c = new CodexEarlyCompaction();
  c.observe({ method: 'thread/tokenUsage/updated', params: { threadId: 'one', tokenUsage: { last: { inputTokens: 900000 } } } });
  assert.equal(c.isCompacting('one'), false);
  c.observe({ method: 'item/started', params: { threadId: 'one', item: { type: 'contextCompaction' } } });
  assert.equal(c.isCompacting('one'), true);
  const old = c.revision('one');
  c.observe({ method: 'turn/started', params: { threadId: 'one' } });
  c.snapshot('one', { thread: { status: 'idle' } }, old); assert.equal(c.isCompacting('one'), true);
  c.observe({ method: 'item/completed', params: { threadId: 'one', item: { type: 'contextCompaction' } } });
  assert.equal(c.isCompacting('one'), false);
});

test('the actual gateway applies native policy to managed loads only', () => {
  const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function managedParams('), end = source.indexOf('\nfunction encodedAttachmentHeader', start);
  const context = vm.createContext({ nativeCompactionParams, jsonObjectParams: (_m, p) => structuredClone(p),
    contextSettings: { get: settings }, controlState: { webWriteEnabled: true }, config: { accessProfile: 'full' },
    registry: { getRequest: () => ({ paramsSchema: { properties: { config: {} } } }) },
    dynamicToolHost: { size: 0 }, autonomousExecutionEnabled: () => false });
  vm.runInContext(source.slice(start, end), context);
  assert.equal(context.managedParams('thread/resume', { threadId: 'one' }).config.model_auto_compact_token_limit, 200000);
  assert.equal(context.managedParams('turn/start', { threadId: 'one' }).config, undefined);
});

test('an old turn completion cannot release a newer native compaction', () => {
  const c = new CodexEarlyCompaction();
  c.observe({ method: 'item/started', params: { threadId: 'one', turnId: 'new', item: { type: 'contextCompaction' } } });
  c.observe({ method: 'turn/completed', params: { threadId: 'one', turn: { id: 'old' } } });
  assert.equal(c.isCompacting('one'), true);
  c.observe({ method: 'turn/completed', params: { threadId: 'one', turn: { id: 'new' } } });
  assert.equal(c.isCompacting('one'), false);
});
