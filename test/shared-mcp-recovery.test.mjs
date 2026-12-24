import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexRpcError } from '../src/codex-client.mjs';
import { SharedMcpRelay, recoverSharedMcpThread } from '../src/shared-mcp.mjs';

const missing = (id = 'thread-a', code = -32600) => {
  const message = `thread not found: ${id}`;
  return new CodexRpcError(message, { code, message });
};
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const schema = { paramsSchema: { properties: { excludeTurns: {}, model: {} } } };

async function fixture(t) {
  const relay = new SharedMcpRelay();
  t.after(() => relay.close());
  const state = { loaded: true, calls: [], policy: {}, writable: true, beforeRequest: async () => {}, onResume: async () => {} };
  const client = { request: async (method, params, timeout, signal) => {
    state.calls.push({ method, params, signal });
    await state.beforeRequest(method, params, signal);
    if (signal?.aborted) throw Error('aborted');
    if (method === 'mcpServerStatus/list') return { data: [{ name: 'codex_apps', tools: {
      'memory.status': { inputSchema: { type: 'object' }, _meta: { connector_id: 'memory', ui: { resourceUri: 'ui://memory/status' } }, annotations: { readOnlyHint: true } },
      'memory.put': { inputSchema: { type: 'object' }, _meta: { connector_id: 'memory' }, annotations: { readOnlyHint: false, destructiveHint: true } },
    }, resources: [{ uri: 'ui://memory/status', name: 'Memory' }] }] };
    if (method === 'app/installed') return { apps: [{ id: 'memory', enabled: true, callable: true }] };
    if (method === 'thread/read') return { thread: { id: 'thread-a', model: 'gpt-6-astra', status: { type: state.loaded ? 'idle' : 'notLoaded' } } };
    if (method === 'thread/resume') { await state.onResume(signal); state.loaded = true; return { thread: { id: params.threadId } }; }
    if (!state.loaded) throw missing();
    if (method === 'mcpServer/tool/call') return state.result || { content: [{ type: 'text', text: 'ok' }] };
    if (method === 'mcpServer/resource/read') return { contents: [{ uri: params.uri, text: 'ok' }] };
    throw Error(`Unexpected method ${method}`);
  } };
  const handle = await relay.open({ threadId: 'thread-a', request: client.request,
    recoverThread: signal => recoverSharedMcpThread(client, 'thread-a', schema, signal),
    writable: () => state.writable, policy: async () => state.policy });
  const lease = [...relay.leases.values()][0];
  const rpc = (method, params) => relay.dispatch(lease, method, params);
  const search = () => rpc('tools/call', { name: 'search_tools', arguments: { query: 'memory' } });
  const tools = (await search()).structuredContent.tools;
  const call = (tool = 'memory.status') => rpc('tools/call', { name: 'call_tool', arguments: { name: tools.find(x => x.originalName === tool).name, arguments: {} } });
  const count = method => state.calls.filter(x => x.method === method).length;
  return { relay, state, client, handle, lease, rpc, search, call, count };
}

test('unloaded shared MCP recovers the same official thread once without model inference', async t => {
  const f = await fixture(t); f.state.loaded = false;
  assert.equal((await f.call()).content[0].text, 'ok');
  assert.equal(f.count('mcpServer/tool/call'), 2);
  assert.equal(f.count('thread/resume'), 1);
  const resume = f.state.calls.find(x => x.method === 'thread/resume');
  assert.deepEqual(resume.params, { threadId: 'thread-a', model: 'gpt-6-astra', excludeTurns: true });
  assert.equal(resume.signal, f.lease.abort.signal);
  assert.equal(f.count('thread/start') + f.count('turn/start'), 0);
  assert.equal(f.count('mcpServerStatus/list'), 3, 'permissions/catalog refreshed after resume');
});

test('discovery and resource reads recover too', async t => {
  for (const method of ['mcpServerStatus/list', 'mcpServer/resource/read']) await t.test(method, async t => {
    const f = await fixture(t);
    const uri = (await f.rpc('resources/list')).resources[0].uri;
    f.state.loaded = false;
    f.state.beforeRequest = async m => { if (m === method && !f.state.loaded) throw missing(); };
    const result = method === 'mcpServerStatus/list' ? await f.search() : await f.rpc('resources/read', { uri });
    assert.ok(result);
    assert.equal(f.count('thread/resume'), 1);
  });
});

test('parallel failures share recovery, including an old failure arriving after recovery', async t => {
  const f = await fixture(t), bothEntered = deferred(), releaseLateFailure = deferred();
  let attempts = 0;
  f.state.beforeRequest = async method => {
    if (method !== 'mcpServer/tool/call') return;
    const n = ++attempts;
    if (n === 1) { await bothEntered.promise; throw missing(); }
    if (n === 2) { bothEntered.resolve(); await releaseLateFailure.promise; throw missing(); }
  };
  const first = f.call(), second = f.call();
  await first;
  releaseLateFailure.resolve();
  await second;
  assert.equal(f.count('thread/resume'), 1);
  assert.equal(f.count('mcpServer/tool/call'), 4);
});

test('concurrent missing-thread errors await a single in-flight resume', async t => {
  const f = await fixture(t), started = deferred(), release = deferred();
  f.state.loaded = false;
  f.state.onResume = async () => { started.resolve(); await release.promise; };
  const first = f.call(), second = f.call();
  await started.promise;
  assert.equal(f.count('thread/resume'), 1);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(f.count('thread/resume'), 1);
});

test('permission removal during recovery prevents retrying a write', async t => {
  const f = await fixture(t); f.state.loaded = false;
  f.state.onResume = async () => { f.state.policy = { accountApps: [] }; };
  await assert.rejects(f.call('memory.put'), /未获/);
  assert.equal(f.count('thread/resume'), 1);
  assert.equal(f.count('mcpServer/tool/call'), 1);
});

test('stopping, pausing or closing the collection during recovery prevents dispatch', async t => {
  for (const change of ['abort', 'pause', 'close']) await t.test(change, async t => {
    const f = await fixture(t); f.state.loaded = false;
    f.state.onResume = async () => {
      if (change === 'abort') f.handle.close();
      if (change === 'pause') f.state.writable = false;
      if (change === 'close') f.state.policy.closed = true;
    };
    await assert.rejects(f.call(), /已结束|暂停|已停止/);
    assert.equal(f.count('mcpServer/tool/call'), 1);
  });
});

test('already revoked lease is never resumed even when its last RPC fails late', async t => {
  const f = await fixture(t);
  f.state.beforeRequest = async method => { if (method === 'mcpServer/tool/call') { f.handle.close(); throw missing(); } };
  await assert.rejects(f.call(), /已结束/);
  assert.equal(f.count('thread/resume'), 0);
});

test('failed resume or repeated missing thread ends the request without a retry loop', async t => {
  for (const failsResume of [true, false]) await t.test(String(failsResume), async t => {
    const f = await fixture(t); f.state.loaded = false;
    if (failsResume) f.state.onResume = async () => { throw Error('resume unavailable'); };
    else f.state.beforeRequest = async method => { if (method === 'mcpServer/tool/call') throw missing(); };
    await assert.rejects(f.call(), failsResume ? /resume unavailable/ : /thread not found/);
    assert.equal(f.count('thread/resume'), 1);
    assert.equal(f.count('mcpServer/tool/call'), failsResume ? 1 : 2);
  });
});

test('ambiguous errors and tool error results never repeat external side effects', async t => {
  for (const error of [new Error('request timed out'), new Error('thread not found: thread-a'), missing('other-thread'), missing('thread-a', -32000)]) {
    const f = await fixture(t);
    f.state.beforeRequest = async method => { if (method === 'mcpServer/tool/call') throw error; };
    await assert.rejects(f.call('memory.put'), e => e === error);
    assert.equal(f.count('mcpServer/tool/call'), 1);
    assert.equal(f.count('thread/resume'), 0);
  }
  const f = await fixture(t);
  f.state.result = { isError: true, content: [{ type: 'text', text: 'thread not found: thread-a' }] };
  assert.equal((await f.call('memory.put')).isError, true);
  assert.equal(f.count('mcpServer/tool/call'), 1);
  assert.equal(f.count('thread/resume'), 0);
});

test('missing or mismatched persisted thread is not replaced with another conversation', async () => {
  for (const read of [async () => { throw missing(); }, async () => ({ thread: { id: 'other-thread' } })]) {
    const calls = [];
    const client = { request: async method => { calls.push(method); return read(); } };
    await assert.rejects(recoverSharedMcpThread(client, 'thread-a', schema));
    assert.deepEqual(calls, ['thread/read']);
  }
});
