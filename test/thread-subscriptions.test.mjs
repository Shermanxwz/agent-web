import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureLoadedThreadSubscription, forgetThreadSubscription, findNativeTurn } from '../src/thread-subscriptions.mjs';

test('recovery searches older turn summaries and stops on a repeated cursor', async () => {
  const calls = [];
  const client = {request: async (method, params) => {
    assert.equal(method, 'thread/turns/list');
    assert.equal(params.itemsView, 'notLoaded');
    calls.push(params.cursor);
    return { data: [{id: params.cursor ? 'older' : 'latest'}], nextCursor: 'older-page' };
  }};
  assert.equal((await findNativeTurn(client, 'chat', 'older', 5000)).id, 'older');
  assert.equal(await findNativeTurn(client, 'chat', 'absent', 5000), undefined);
  assert.deepEqual(calls, [undefined, 'older-page', undefined, 'older-page']);
});

const descriptor = { paramsSchema: { properties: { excludeTurns: {} } } };
const thread = { id: 'active', path: '/history/rollout.jsonl', status: { type: 'active' } };

test('loaded thread on a new connection needs resume before live notifications arrive', async () => {
  let subscribed = false;
  const calls = [];
  const client = { generation: 1, request: async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/read') return { thread };
    if (method === 'thread/resume') subscribed = true;
    return {};
  } };
  const snapshot = await client.request('thread/read', { threadId: thread.id });
  assert.equal(subscribed, false);
  await Promise.all(Array.from({ length: 5 }, () => ensureLoadedThreadSubscription(client, snapshot.thread, descriptor)));
  assert.equal(subscribed, true);
  assert.deepEqual(calls.slice(1), [['thread/resume', { threadId: 'active', excludeTurns: true }]]);
  await ensureLoadedThreadSubscription(client, thread, descriptor);
  assert.equal(calls.length, 2);
  client.generation++; subscribed = false;
  await ensureLoadedThreadSubscription(client, thread, descriptor);
  assert.equal(subscribed, true);
  assert.equal(calls.length, 3);
});

test('subscriptions are scoped to the captured runtime, and explicit unsubscribe can reattach', async () => {
  let resumes = 0;
  const make = () => ({ generation: 1, request: async () => { resumes++; } });
  const a = make(), b = make();
  await ensureLoadedThreadSubscription(a, thread, descriptor);
  await ensureLoadedThreadSubscription(b, thread, descriptor);
  assert.equal(resumes, 2);
  forgetThreadSubscription(a, thread.id);
  await ensureLoadedThreadSubscription(a, thread, descriptor);
  assert.equal(resumes, 3);
});

test('does not wake cold history, external-only records, new ephemeral threads or old protocols', async () => {
  const client = { request: async () => { assert.fail('must not resume'); } };
  for (const value of [{ ...thread, status: { type: 'notLoaded' } },
    { ...thread, status: { type: 'systemError' } }, { ...thread, path: null }]) {
    await ensureLoadedThreadSubscription(client, value, descriptor);
  }
  await ensureLoadedThreadSubscription(client, thread, { paramsSchema: {} });
});

test('a failed subscription remains retryable without changing model, settings or turn', async () => {
  let count = 0;
  const client = { generation: 1, request: async (method, params) => {
    assert.equal(method, 'thread/resume');
    assert.deepEqual(params, { threadId: 'active', excludeTurns: true });
    if (++count === 1) throw Error('active writer');
  } };
  await assert.rejects(ensureLoadedThreadSubscription(client, { ...thread, model: 'unrelated' }, descriptor), /active writer/);
  await ensureLoadedThreadSubscription(client, thread, descriptor);
  assert.equal(count, 2);
});

test('repeated history reads never replay the original collaboration-mode snapshot', async () => {
  const result={collaborationMode:{mode:'default'}};
  let count=0;
  const client={generation:1,request:async()=>{count++;return result;}};
  const concurrent=await Promise.all([ensureLoadedThreadSubscription(client,thread,descriptor),ensureLoadedThreadSubscription(client,thread,descriptor)]);
  assert.deepEqual(concurrent,[result,result]);
  assert.equal(await ensureLoadedThreadSubscription(client,thread,descriptor),undefined);
  assert.equal(count,1);
  client.generation++;
  assert.deepEqual(await ensureLoadedThreadSubscription(client,thread,descriptor),result);
  assert.equal(count,2);
});

test('reattaching to a persisted rollout passes its recorded rollout model to avoid spurious mismatch warnings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-sub-rollout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rolloutPath = path.join(dir, 'rollout-recorded.jsonl');
  fs.writeFileSync(
    rolloutPath,
    `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra' } })}\n`,
  );
  const calls = [];
  const client = {
    generation: 1,
    request: async (method, params) => {
      calls.push([method, params]);
      return {};
    },
  };
  const modelAwareDescriptor = { paramsSchema: { properties: { excludeTurns: {}, model: {} } } };
  await ensureLoadedThreadSubscription(
    client,
    { id: 't-recorded', path: rolloutPath, status: { type: 'idle' }, model: 'custom/gateway/gpt-6.2-sol' },
    modelAwareDescriptor,
  );
  assert.deepEqual(calls, [['thread/resume', { threadId: 't-recorded', excludeTurns: true, model: 'gpt-6-astra' }]]);
});
