import test from 'node:test';
import assert from 'node:assert/strict';
import { missingThreadResponse, requestLoadedThread } from '../src/loaded-thread-request.mjs';
import { CodexRpcError } from '../src/codex-client.mjs';

const resumeDescriptor = { paramsSchema: { properties: { excludeTurns: {}, model: {} } } };
const missing = () => new CodexRpcError('thread not found: t', { code: -32600 });
for (const method of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/settings/update', 'thread/turns/list']) {
  test(`${method} recovers a native unloaded rejection once with no history or duplicate turn`, async () => {
    const calls = []; let loaded = false, accepted = 0;
    const params = { threadId: 't', model: 'selected', clientUserMessageId: 'same-id' };
    const client = { request: async (m, p) => {
      calls.push([m, p]);
      if (m === 'thread/read') return { thread: { id: 't', model: 'recorded' } };
      if (m === 'thread/resume') { loaded = true; return {}; }
      if (!loaded) throw missing();
      accepted++; return { turn: { id: 'accepted' } };
    } };
    assert.equal((await requestLoadedThread(client, method, params, { resumeDescriptor })).turn.id, 'accepted');
    assert.equal(accepted, 1);
    assert.deepEqual(calls.map(([m]) => m), [method, 'thread/read', 'thread/resume', method]);
    assert.deepEqual(calls[2][1], { threadId: 't', model: 'recorded', excludeTurns: true });
    assert.equal(calls[3][1], params);
  });
}
test('uncertain, foreign and permission errors never replay a send', async () => {
  for (const error of [new Error('timeout'), new Error('thread not found: t'),
    new CodexRpcError('thread not found: other', { code: -32600 }),
    new CodexRpcError('thread not found: t', { code: -32001 })]) {
    let count = 0;
    await assert.rejects(requestLoadedThread({ request: async () => { count++; throw error; } }, 'turn/start', { threadId: 't' }, { resumeDescriptor }), e => e === error);
    assert.equal(count, 1);
  }
});
test('failed recovery keeps the original thread and a second unloaded rejection is not looped', async () => {
  let resumes = 0, starts = 0;
  const client = { request: async method => {
    if (method === 'thread/read') return { thread: { id: 't' } };
    if (method === 'thread/resume') { resumes++; return {}; }
    starts++; throw missing();
  } };
  await assert.rejects(requestLoadedThread(client, 'turn/start', { threadId: 't' }, { resumeDescriptor }));
  assert.equal(resumes, 1); assert.equal(starts, 2);
});

test('historical read recovers via one metadata-only read; a metadata read never recurses', async () => {
  const calls = [];
  let loaded = false;
  const client = { request: async (method, params) => {
    calls.push([method, params.includeTurns]);
    if (method === 'thread/resume') { loaded = true; return {}; }
    if (params.includeTurns && !loaded) throw missing();
    return { thread: { id: 't' } };
  } };
  await requestLoadedThread(client, 'thread/read', { threadId: 't', includeTurns: true }, { resumeDescriptor });
  assert.deepEqual(calls, [['thread/read', true], ['thread/read', false], ['thread/resume', undefined], ['thread/read', true]]);
  let failedReads = 0;
  const gone = { request: async () => { failedReads++; throw missing(); } };
  await assert.rejects(requestLoadedThread(gone, 'thread/read', { threadId: 't', includeTurns: false }, { resumeDescriptor }), e => e.message === 'thread not found: t');
  assert.equal(failedReads, 1);
});

test('lost ephemeral thread receives a structured response with no replay', async () => {
  const calls = [];
  const absent = new CodexRpcError('no rollout found for thread id t', { code: -32600 });
  const client = { request: async method => { calls.push(method); throw method === 'thread/read' ? absent : missing(); } };
  await assert.rejects(requestLoadedThread(client, 'turn/steer', { threadId: 't' }, { resumeDescriptor }), e => e === absent);
  assert.deepEqual(calls, ['turn/steer', 'thread/read']);
  const response = missingThreadResponse('turn/steer', absent, 'visible-t', 't');
  assert.deepEqual({ error: response.error, threadId: response.threadId }, { error: 'THREAD_UNAVAILABLE', threadId: 'visible-t' });
  assert.doesNotMatch(response.message, /rollout|thread not found|visible-t/);
  assert.equal(missingThreadResponse('turn/start', absent, 'foreign'), null);
  assert.equal(missingThreadResponse('turn/start', new Error('timeout'), 't'), null);
  assert.equal(missingThreadResponse('turn/start', new CodexRpcError('thread not found: t', { code: -32001 }), 't'), null);
  assert.equal(missingThreadResponse('thread/delete', absent, 't'), null);
});

test('aborted recovery does not retry an otherwise definite native rejection', async () => {
  const controller = new AbortController();
  let count = 0;
  const client = { request: async method => {
    count++;
    if (method === 'thread/read') return { thread: { id: 't' } };
    if (method === 'thread/resume') { controller.abort(); return {}; }
    throw missing();
  } };
  await assert.rejects(requestLoadedThread(client, 'turn/start', { threadId: 't' }, { resumeDescriptor, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(count, 3);
});

test('neutral alias rejection recovers only on the original scoped client and backing id', async () => {
  const clientCalls = [];
  let loaded = false;
  const client = { request: async (method, params) => {
    clientCalls.push([method, params.threadId]);
    if (method === 'thread/read') return { thread: { id: 'backing' } };
    if (method === 'thread/resume') { loaded = true; return {}; }
    if (!loaded) throw new CodexRpcError('thread not found: backing', { code: -32600 });
    return { turnId: 'turn' };
  } };
  assert.equal((await requestLoadedThread(client, 'turn/steer', { threadId: 'visible' }, {
    resumeDescriptor, nativeThreadId: 'backing',
  })).turnId, 'turn');
  assert.deepEqual(clientCalls, [['turn/steer', 'visible'], ['thread/read', 'backing'],
    ['thread/resume', 'backing'], ['turn/steer', 'visible']]);
});
