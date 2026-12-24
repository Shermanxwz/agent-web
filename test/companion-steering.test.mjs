import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { ExternalAgentBridge, COMPANION_MODELS } from '../src/external-agent-bridge.mjs';
import { createCompanionsHub } from '../src/companions/hub.mjs';

const source = await readFile(new URL('../src/server.mjs', import.meta.url), 'utf8');
const dispatchSource = source.slice(source.indexOf('async function dispatchQueuedPromptNow('), source.indexOf('function applySavedThreadModel('));

async function fixture(t, spec, { beforePickup = false } = {}) {
  const { model, companion } = spec;
  const dir = await mkdtemp(path.join(tmpdir(), 'cweb-steer-companion-'));
  const threadId = 'worker-' + companion, tid = 'cweb_' + threadId;
  const events = [];
  const bridge = new ExternalAgentBridge({
    stateDir: dir, env: { HOME: dir, CWEB_COMPANION_TURN_TIMEOUT_MS: '5000' },
    publishNotification: event => events.push(event),
  });
  let pushes = 0;
  const hub = createCompanionsHub({
    config: {
      [companion + 'StateDir']: path.join(dir, companion), museDoorbellId: 'test-muse',
      geminiResendApiKey: 'test', geminiDoorbellFrom: 'test@example.org', geminiDoorbellTo: 'owner@example.org',
    },
    emailDoorbellTransport: async () => {
      pushes++;
      return { ok: true, status: 200, json: async () => ({ id: 'test-sent' }) };
    },
  });
  t.after(async () => {
    await bridge.prepareShutdown();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });
  await hub.init();
  hub.mcp.dispatchDotsEvent = async () => {
    pushes++;
    return { status: 'delivered', deliveredCount: 1 };
  };
  const store = hub[companion + 'Store'];
  bridge.setCompanionsHub(hub);
  const { turn } = await bridge.startExternalTurn({
    threadId, stateDir: dir, params: { threadId, cwd: dir, model, input: [{ type: 'text', text: 'start' }] },
    codex: { request: async () => ({ thread: { turns: [] } }) },
  });
  for (let i = 0; i < 100 && !store.state.runs[tid]; i++) await delay(10);
  const remoteTurn = store.state.runs[tid]?.turn_id;
  assert.ok(remoteTurn);
  const call = async (name, args) => {
    const res = await hub.mcp.handleJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: { companion, thread_id: tid, turn_id: remoteTurn, ...args } },
    }, { principal: 'owner' });
    return res.result.structuredContent;
  };
  const status = () => call('companion_update_status', { state: 'working', status_text: 'live' });
  const reply = (content, final) => call('companion_post_reply', { content, final });
  if (!beforePickup) assert.equal((await status()).ok, true);
  const dispatch = vm.runInNewContext(dispatchSource + '\ndispatchQueuedPromptNow', {
    externalBridge: bridge, config: { stateDir: dir }, shuttingDown: false,
    modelSettings: { get: () => ({}), update() {} }, collectionContext: { getStore: () => null },
    settleThreadPromptQueue: async () => false,
  });
  return {
    dir, threadId, tid, remoteTurn, root: turn.id, bridge, hub, store, status, reply, call, events, pushes: () => pushes,
    sendNow: id => dispatch(threadId, id),
    enqueue: (id, text, overrides = {}) => bridge.enqueuePrompt(threadId,
      { id, clientUserMessageId: id, model, input: [{ type: 'text', text }], text, ...overrides }, dir),
  };
}

for (const spec of COMPANION_MODELS.filter(m => ['muse', 'gemini'].includes(m.companion))) {
  test(spec.companion + ': pickup and later context never replay a worker direction as a separate request', async t => {
    const h = await fixture(t, spec, { beforePickup: true });
    const pickup = () => h.call('companion_check_pending', { turn_id: undefined, wait_seconds: 0 });
    const active = h.bridge.activeTurn(h.threadId, h.dir);
    await h.enqueue('early', 'direction before pickup');
    assert.equal((await h.sendNow('early')).steered, true);
    const first = await pickup();
    assert.deepEqual(first.messages.map(m => m.turn_id), [h.remoteTurn]);
    assert.deepEqual(first.recent_context || [], []);
    assert.deepEqual((await h.status()).pending_steering.map(m => m.content), ['direction before pickup']);
    assert.equal((await h.status()).pending_steering, undefined);

    await h.enqueue('late', 'unconsumed direction');
    assert.equal((await h.sendNow('late')).steered, true);
    h.bridge.interruptTurn(h.threadId, active.turnId, h.dir);
    await active.settlementPromise;
    const next = await h.hub[spec.companion].sendScheduled({ threadId: h.tid, taskId: 'next', text: 'new request' });
    const following = await pickup();
    assert.deepEqual(following.messages.map(m => m.turn_id), [next.message.turn_id]);
    assert.deepEqual(following.recent_context || [], []);
    assert.equal(h.store.getMessages(h.tid).filter(m => m.turn_status === 'steered').length, 2);
  });
}

test('trimmed original turn identity keeps the final-answer steering check in force', async t => {
  const h = await fixture(t, COMPANION_MODELS.find(m => m.companion === 'dots'));
  await h.enqueue('late', 'add this before finishing');
  assert.equal((await h.sendNow('late')).steered, true);
  const response = await h.call('companion_post_reply', { turn_id: ' ' + h.remoteTurn + ' ', content: 'stale', final: true });
  assert.equal(response.error, 'STEERING_PENDING');
  assert.deepEqual(response.pending_steering.map(m => m.content), ['add this before finishing']);
  assert.equal((await h.reply('revised', true)).ok, true);
});

for (const spec of COMPANION_MODELS) {
  test(spec.companion + ': exact live steering keeps the same reply, delivery and history including attachments', async t => {
    const h = await fixture(t, spec);
    const { store, tid, threadId, bridge, remoteTurn, root } = h;
    const active = bridge.activeTurn(threadId, h.dir);
    assert.equal((await h.reply('draft', false)).ok, true);
    const deliveryCount = h.pushes();
    const upload = path.join(h.dir, '.cweb-uploads', 'upload-abcd1234', 'file-12345678-source.txt');
    await mkdir(path.dirname(upload), { recursive: true });
    await writeFile(upload, 'reference');
    await h.enqueue('q1', 'add this\n- ' + upload, { attachmentsCount: 1 });
    const calls = await Promise.all([h.sendNow('q1'), h.sendNow('q1')]);
    assert.ok(calls.every(r => r.steered && r.turnId === root));
    assert.equal(bridge.activeTurn(threadId, h.dir), active);
    assert.equal(active.interrupted, false);
    assert.equal(store.state.runs[tid].turn_id, remoteTurn);
    const userMessages = store.getMessages(tid).filter(m => m.role === 'user');
    assert.equal(userMessages.length, 2);
    assert.equal(userMessages[1].steered_into_turn_id, remoteTurn);
    assert.equal(userMessages[1].turn_status, 'steered');
    assert.equal(h.pushes(), deliveryCount);
    assert.equal((await bridge.getQueuedPrompts(threadId, h.dir)).length, 0);
    assert.equal(h.events.filter(e => e.method === 'item/completed' && e.params.item?.companionEvent === 'steer').length, 1);
    const notes = (await h.status()).pending_steering;
    assert.equal(notes.length, 1);
    assert.ok(notes[0].content.includes('add this'));
    assert.ok(!notes[0].content.includes(h.dir));
    assert.equal(notes[0].attachments[0].size, 9);
    assert.ok(notes[0].attachments[0].stored_name);
    assert.equal((await h.status()).pending_steering, undefined);
    await h.enqueue('q2', 'second');
    assert.equal((await h.sendNow('q2')).steered, true);
    const finalAttempt = await h.reply('stale answer', true);
    assert.equal(finalAttempt.error, 'STEERING_PENDING');
    assert.equal(finalAttempt.pending_steering[0].content, 'second');
    assert.equal(bridge.activeTurn(threadId, h.dir), active);
    assert.equal((await h.reply('final answer', true)).ok, true);
    await active.settlementPromise;
    const items = (await bridge.readLedger(threadId, h.dir)).externalTurns.find(r => r.id === root).items;
    const steers = items.filter(i => i.companionEvent === 'steer');
    assert.deepEqual(steers.map(i => i.clientUserMessageId), ['q1', 'q2']);
    assert.ok(steers.every(i => i.remoteThreadId === tid && i.remoteTurnId === remoteTurn && i.companion === spec.companion));
    const run = items.find(i => i.type === 'companionRun');
    const replies = items.filter(i => i.type === 'agentMessage');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text, 'final answer');
    assert.ok(items.indexOf(steers[1]) < items.indexOf(run) && items.indexOf(run) < items.indexOf(replies[0]));
    assert.equal(store.state.runs[tid], undefined, 'no follow-up task remains');
  });
}

test('approval, stale remote identity and invalid attachments leave the queue editable and never cancel the current turn', async t => {
  const h = await fixture(t, COMPANION_MODELS.find(m => m.companion === 'muse'));
  const { tid, store, hub, root, remoteTurn } = h;
  const run = store.state.runs[tid];
  await h.enqueue('q1', 'wait until the decision');
  run.approval_hint = true;
  assert.equal((await h.sendNow('q1')).pending, true);
  delete run.approval_hint;
  store.state.interactions.push({ thread_id: tid, turn_id: remoteTurn, status: 'pending', kind: 'approval', blocking: true });
  assert.equal((await h.sendNow('q1')).pending, true);
  store.state.interactions.pop();
  const data = { threadId: tid, turnId: remoteTurn, taskId: root, directionId: 'q1', text: 'no' };
  for (const override of [{ turnId: 'other' }, { threadId: 'main' }, { taskId: 'unrelated' }]) {
    assert.equal(hub.steerCompanionTurn('muse', { ...data, ...override }), null);
  }
  await h.enqueue('bad', 'outside\n- /unrelated/.cweb-uploads/upload-abcd1234/file-12345678-note.txt', { attachmentsCount: 1 });
  await assert.rejects(h.sendNow('bad'), { code: 'STEER_ATTACHMENT_REJECTED' });
  const pending = await h.bridge.getQueuedPrompts(h.threadId, h.dir);
  assert.deepEqual(pending.map(i => i.id), ['q1', 'bad']);
  assert.ok(pending.every(i => !i.deliveryStatus));
  assert.equal(store.state.runs[tid].turn_id, remoteTurn);
  assert.equal((await h.sendNow('q1')).steered, true);
  assert.equal((await h.reply('new draft', false)).pending_steering[0].content, 'wait until the decision');
  assert.equal((await h.reply('done', true)).ok, true);
});

test('Gemini pickup and new progress clear stale cooldown and website-end hints on the original run', async t => {
  const h = await fixture(t, COMPANION_MODELS.find(m => m.companion === 'gemini'));
  const waiter = h.bridge.companionTurnWaiters.get(h.root);
  const view = () => h.events.filter(e => e.method === 'cweb/companionStream' && e.params.kind === 'run').at(-1).params.item.run;
  const run = { thread_id: h.tid, turn_id: h.remoteTurn, state: 'queued' };
  const wake = new Date(Date.now() + 30000).toISOString();
  waiter.onEvent('status', { run: { ...run, cooldown_wake_at: wake } });
  assert.equal(view().cooldown_wake_at, wake);
  waiter.onEvent('message_updated', { message: { picked_up_at: new Date().toISOString() } });
  assert.equal(view().cooldown_wake_at, null);
  waiter.onEvent('status', { run: { ...run, state: 'working', web_ended: true } });
  assert.equal(view().web_ended, true);
  await h.status();
  assert.equal(view().web_ended, false);
  waiter.onEvent('status', { run: { ...run, state: 'working', web_ended: true } });
  await h.reply('draft', false);
  assert.equal(view().web_ended, false);
  await h.reply('done', true);
});

test('a stopped worker never replays an unconsumed direction into a later run', async t => {
  const h = await fixture(t, COMPANION_MODELS.find(m => m.companion === 'dots'));
  await h.enqueue('q1', 'belongs only to the previous turn');
  await h.sendNow('q1');
  const active = h.bridge.activeTurn(h.threadId, h.dir);
  h.bridge.interruptTurn(h.threadId, active.turnId, h.dir);
  await active.settlementPromise;
  assert.equal(h.store.state.runs[h.tid], undefined);
  const next = await h.hub.dots.sendScheduled({ threadId: h.tid, taskId: 'new-turn', text: 'next' });
  const result = await h.hub.mcp.handleJsonRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'companion_update_status', arguments: {
      companion: 'dots', thread_id: h.tid, turn_id: next.message.turn_id, state: 'working', status_text: 'new progress',
    } },
  }, { principal: 'owner' });
  assert.equal(result.result.structuredContent.ok, true);
  assert.equal(result.result.structuredContent.pending_steering, undefined);
});
