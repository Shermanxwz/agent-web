import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

const source = await readFile(new URL('../src/server.mjs', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const eio = () => Object.assign(new Error('synthetic post-accept disk error'), { code: 'EIO' });
async function fixture(t, engine = 'dsh') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-steer-acceptance-'));
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir, env: { HOME: dir, CWEB_EXTERNAL_AGENTS: '0' } });
  t.after(async () => { await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
  const entry = { id: 'same-id', clientUserMessageId: 'same-id', text: 'one direction', input: [{ type: 'text', text: 'one direction' }], model: `${engine}/fixture` };
  await bridge.enqueuePrompt('t', entry, dir);
  let accepts = 0;
  const active = { engine, turnId: 'turn-ext-root', acceptSteer: () => { accepts++; return true; } };
  bridge.activeRuns.set(bridge.runKey('t', dir), active);
  return { bridge, dir, entry, active, accepts: () => accepts };
}
test('unconfirmed draft recovery fences a late POST across restart and preserves queued or delivered messages', async t => {
  const h = await fixture(t);
  const clientId = 'never-admitted';
  const [first, late] = await Promise.allSettled([
    h.bridge.recoverUnconfirmedQueueDraft('t', clientId, h.dir),
    h.bridge.enqueuePrompt('t', { ...h.entry, id: clientId, clientUserMessageId: clientId }, h.dir),
  ]);
  assert.equal(first.value.recovered, true);
  assert.equal(late.reason.code, 'QUEUE_SUBMISSION_WITHDRAWN');
  const fresh = new ExternalAgentBridge({ getStateDir: () => h.dir, env: { HOME: h.dir, CWEB_EXTERNAL_AGENTS: '0' } });
  assert.equal((await fresh.recoverUnconfirmedQueueDraft('t', clientId, h.dir)).recovered, true);
  await assert.rejects(fresh.enqueuePrompt('t', { ...h.entry, clientUserMessageId: clientId }, h.dir), {code:'QUEUE_SUBMISSION_WITHDRAWN'});
  const present = await h.bridge.recoverUnconfirmedQueueDraft('t', h.entry.id, h.dir);
  assert.equal(present.recovered, false);
  assert.equal(present.queue[0].id, h.entry.id);
  const dispatched = dispatchHarness(h.bridge, h.dir);
  t.after(dispatched.restore);
  await dispatched.dispatch();
  const consumed = await h.bridge.recoverUnconfirmedQueueDraft('t', h.entry.id, h.dir);
  assert.equal(consumed.recovered, false);
  assert.equal(consumed.delivery.clientUserMessageId, h.entry.id);
});
function dispatchHarness(bridge, dir, model = 'dsh/fixture', overrides = {}) {
  let preempts = 0;
  const original = bridge.preemptActiveTurnForQueue;
  bridge.preemptActiveTurnForQueue = async () => { preempts++; return true; };
  const context = vm.createContext({ externalBridge: bridge, config: { stateDir: dir }, shuttingDown: false,
    modelSettings: { get: () => ({ threads: { t: { model } } }), update() {} },
    collectionContext: { getStore: () => null }, scopeState: () => ({ turns: new Set() }),
    settleThreadPromptQueue: async () => false, isExternalModel: model => /^(dsh|agy|custom)\//.test(model),
    managedParams: (_method, params) => params, guardCollectionRequest: async () => {}, pushEvent() {},
    ...overrides,
  });
  vm.runInContext(section('function uncertainQueueDelivery(', '\nasync function settleThreadPromptQueue'), context);
  vm.runInContext(section('async function dispatchQueuedPromptNow(', '\nfunction applySavedThreadModel'), context);
  return { dispatch: () => context.dispatchQueuedPromptNow('t', 'same-id'), preempts: () => preempts,
    restore: () => { bridge.preemptActiveTurnForQueue = original; } };
}

for (const engine of ['dsh', 'agy']) {
  test(`${engine}: accepted steer survives ledger EIO without a second delivery`, async t => {
    const h = await fixture(t, engine), write = h.bridge.writeLedger.bind(h.bridge);
    h.bridge.writeLedger = async (threadId, ledger, stateDir) => {
      if (ledger.queuedPrompts.some(item => item.deliveryAttempt)) return write(threadId, ledger, stateDir);
      throw eio();
    };
    const first = await h.bridge.steerActiveTurnFromQueue('t', 'same-id', h.dir).catch(error => ({ error: error.code }));
    h.bridge.writeLedger = write;
    const second = await h.bridge.steerActiveTurnFromQueue('t', 'same-id', h.dir);
    assert.equal(h.accepts(), 1, 'the same accepted client ID must never be delivered twice');
    assert.equal(first.steered, true, 'post-accept persistence failure must preserve the accepted acknowledgment');
    assert.equal(second.steered, true, 'duplicate dispatch returns the original acknowledgment');
    assert.equal((await h.bridge.getQueuedPrompts('t', h.dir)).length, 0);
  });

  test(`${engine}: repeated enqueue and dispatch after acknowledgment remain idempotent`, async t => {
    const h = await fixture(t, engine), d = dispatchHarness(h.bridge, h.dir, `${engine}/fixture`);
    t.after(d.restore);
    const first = await d.dispatch();
    assert.equal(first.steered, true);
    const repeated = await h.bridge.enqueuePrompt('t', h.entry, h.dir);
    assert.equal(repeated.queue.length, 0, 'an accepted message ID must not re-enter the queue');
    const second = await d.dispatch();
    assert.equal(second.steered, true);
    assert.equal(second.turnId, first.turnId);
    assert.equal(h.accepts(), 1);
    assert.equal(d.preempts(), 0);
  });

  test(`${engine}: startup readiness gap never falls back to killing the active turn`, async t => {
    const h = await fixture(t, engine), d = dispatchHarness(h.bridge, h.dir, `${engine}/fixture`);
    t.after(d.restore); h.active.acceptSteer = null;
    const result = await d.dispatch();
    assert.equal(d.preempts(), 0, 'same-engine startup must keep its active root and queued direction');
    assert.equal(result.dispatched, false);
    assert.equal(result.pending, true);
    assert.equal((await h.bridge.getQueuedPrompts('t', h.dir)).length, 1);
  });

  test(`${engine}: first dispatch waits for readiness and consumes its direction once`, async t => {
    const h = await fixture(t, engine), d = dispatchHarness(h.bridge, h.dir, `${engine}/fixture`);
    t.after(d.restore);
    const accept = h.active.acceptSteer; h.active.acceptSteer = null;
    let ready; h.active.steerReady = new Promise(resolve => { ready = resolve; });
    const pending = d.dispatch();
    setTimeout(() => { h.active.acceptSteer = accept; ready(); }, 20);
    const result = await pending;
    assert.equal(result.steered, true); assert.equal(h.accepts(), 1); assert.equal(d.preempts(), 0);
  });

  test(`${engine}: concurrent dispatches return one acceptance without interrupting it`, async t => {
    const h = await fixture(t, engine), d = dispatchHarness(h.bridge, h.dir, `${engine}/fixture`);
    t.after(d.restore);
    const responses = await Promise.all([d.dispatch(), d.dispatch()]);
    assert.ok(responses.every(item => item.dispatched && item.turnId === 'turn-ext-root'));
    assert.equal(h.accepts(), 1); assert.equal(d.preempts(), 0);
  });

  test(`${engine}: stale queue view after automatic turn start returns its accepted receipt`, async t => {
    const h = await fixture(t, engine), stale = await h.bridge.getQueuedPrompts('t', h.dir);
    h.bridge.noteQueueDelivery('t', h.entry, h.dir, { turnId: 'turn-ext-root', steered: false });
    await h.bridge.commitQueuedPrompt('t', h.entry.id, h.dir);
    const getQueue = h.bridge.getQueuedPrompts.bind(h.bridge); let firstRead = true;
    h.bridge.getQueuedPrompts = (...args) => { if (firstRead) { firstRead = false; return Promise.resolve(stale); } return getQueue(...args); };
    const d = dispatchHarness(h.bridge, h.dir, `${engine}/fixture`); t.after(d.restore);
    const response = await d.dispatch();
    assert.equal(response.dispatched, true); assert.equal(response.steered, false);
    assert.equal(response.turnId, 'turn-ext-root'); assert.equal(h.accepts(), 0); assert.equal(d.preempts(), 0);
  });

  test(`${engine}: pre-accept persistence failure has zero delivery side effects`, async t => {
    const h = await fixture(t, engine);
    h.bridge.writeLedger = async () => { throw eio(); };
    await assert.rejects(h.bridge.steerActiveTurnFromQueue('t', 'same-id', h.dir), { code: 'EIO' });
    assert.equal(h.accepts(), 0);
    assert.equal((await h.bridge.getQueuedPrompts('t', h.dir))[0].deliveryStatus, undefined);
  });

  test(`${engine}: crash after acceptance and receipt EIO leaves an uncertain queue, never automatic replay`, async t => {
    const h = await fixture(t, engine), write = h.bridge.writeLedger.bind(h.bridge);
    h.bridge.writeLedger = async (threadId, ledger, stateDir) => {
      if (ledger.queuedPrompts.some(item => item.deliveryAttempt)) return write(threadId, ledger, stateDir);
      throw eio();
    };
    const first = await h.bridge.steerActiveTurnFromQueue('t', 'same-id', h.dir);
    assert.equal(first.steered, true);
    const raw = JSON.parse(await readFile(h.bridge.ledgerPath('t', h.dir), 'utf8'));
    assert.equal(raw.queuedPrompts[0].deliveryAttempt.method, 'turn/steer');
    const restarted = new ExternalAgentBridge({ getStateDir: () => h.dir, env: { HOME: h.dir, CWEB_EXTERNAL_AGENTS: '0' } });
    const recovered = await restarted.recoverStartupQueues(h.dir);
    assert.deepEqual(recovered.autoDispatchThreadIds, []); assert.deepEqual(recovered.pausedThreadIds, ['t']);
    assert.equal((await restarted.getQueuedPrompts('t', h.dir))[0].deliveryStatus, 'unknown');
    await assert.rejects(restarted.claimQueuedPrompt('t', h.dir, 'same-id'), { code: 'QUEUE_DELIVERY_UNCONFIRMED' });
    assert.equal(h.accepts(), 1);
    await restarted.prepareShutdown();
  });
}

test('native: post-accept handoff ledger EIO preserves the official acknowledgment and dedupe cache', async t => {
  const h = await fixture(t), before = h.bridge.defaultLedger();
  before.lastModel = 'dsh/fixture'; h.bridge.activeRuns.clear();
  h.bridge.readLedger = async () => structuredClone(before);
  h.bridge.updateLedger = async () => { throw eio(); };
  let accepts = 0;
  const context = vm.createContext({ taskNotifications: null, createHash, turnStartDedupe: new Map(), TURN_START_DEDUPE_TTL_MS: 600000, TURN_START_DEDUPE_MAX: 1024,
    scheduleThreadReservations:new Map(),officialInputInFlight:new Map(),scheduleThreadKey:id=>JSON.stringify(['',id]),
    sendOfficialWithContextPolicy: (_method, params) => h.bridge.sendCodexTurn({ threadId: 't', params, stateDir: h.dir,
      send: async () => { accepts++; return { turn: { id: 'native-root' } }; } }),
  });
  vm.runInContext(section('function turnStartDedupeKey(', '\nfunction officialPlanIdentity'), context);
  const params = { threadId: 't', clientUserMessageId: 'same-id', input: [{ type: 'text', text: 'one native input' }] };
  const first = await context.requestOfficial('turn/start', params).catch(error => ({ error: error.code }));
  const second = await context.requestOfficial('turn/start', params).catch(error => ({ error: error.code }));
  assert.equal(accepts, 1, 'a successful native start must not be evicted because ledger metadata failed');
  assert.equal(first.turn?.id, 'native-root'); assert.deepEqual(second, first);
});

test('native: normal first queued steer uses expectedTurnId and repeated dispatch returns its receipt', async t => {
  const h = await fixture(t, 'native'); h.bridge.activeRuns.clear();
  const calls = [];
  const d = dispatchHarness(h.bridge, h.dir, 'native/fixture', { scopeState: () => ({ turns: new Set(['t:native-root']) }),
    requestOfficial: async (method, params) => { calls.push({ method, params }); return { turnId: 'native-root' }; } });
  t.after(d.restore);
  const first = await d.dispatch(), repeated = await d.dispatch();
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'turn/steer');
  assert.equal(calls[0].params.expectedTurnId, 'native-root');
  assert.equal(calls[0].params.clientUserMessageId, 'same-id');
  assert.equal(first.steered, true); assert.equal(repeated.steered, true);
  assert.equal(repeated.turnId, first.turnId);
});

test('native: uncertain steer acknowledgment retains its pre-dispatch marker and never retries upstream', async t => {
  const h = await fixture(t, 'native'); h.bridge.activeRuns.clear(); let calls = 0;
  const d = dispatchHarness(h.bridge, h.dir, 'native/fixture', { scopeState: () => ({ turns: new Set(['t:native-root']) }),
    requestOfficial: async () => { calls++; throw Object.assign(new Error('synthetic lost upstream ack'), { code: 'CODEX_RPC_TIMEOUT' }); } });
  t.after(d.restore);
  await assert.rejects(d.dispatch(), { code: 'CODEX_RPC_TIMEOUT' });
  await assert.rejects(d.dispatch(), { code: 'QUEUE_DELIVERY_UNCONFIRMED' });
  assert.equal(calls, 1);
  assert.equal((await h.bridge.getQueuedPrompts('t', h.dir))[0].deliveryStatus, 'unknown');
});

test('native: definite stale expectedTurnId rejection releases its attempt without pretending delivery', async t => {
  const h = await fixture(t, 'native'); h.bridge.activeRuns.clear(); const calls = []; let activeTurnId = 'old-root';
  const d = dispatchHarness(h.bridge, h.dir, 'native/fixture', { scopeState: () => ({ turns: new Set([`t:${activeTurnId}`]) }),
    requestOfficial: async (_method, params) => {
      calls.push(params.expectedTurnId);
      if (params.expectedTurnId === 'old-root') throw Object.assign(new Error('turn is no longer active'), { code: 'INVALID_TURN', status: 409 });
      return { turnId: activeTurnId };
    } });
  t.after(d.restore);
  await assert.rejects(d.dispatch(), { code: 'INVALID_TURN' });
  assert.equal((await h.bridge.getQueuedPrompts('t', h.dir))[0].deliveryStatus, undefined);
  assert.equal(await h.bridge.getQueueDelivery('t', 'same-id', h.dir), null);
  activeTurnId = 'new-root'; assert.equal((await d.dispatch()).steered, true);
  assert.deepEqual(calls, ['old-root', 'new-root']);
});

test('native: accepted queued steer with receipt EIO returns success and never re-enters upstream', async t => {
  const h = await fixture(t, 'native'); h.bridge.activeRuns.clear(); let calls = 0;
  const write = h.bridge.writeLedger.bind(h.bridge);
  h.bridge.writeLedger = async (threadId, ledger, stateDir) => {
    if (ledger.queuedPrompts.some(item => item.deliveryAttempt)) return write(threadId, ledger, stateDir);
    throw eio();
  };
  const d = dispatchHarness(h.bridge, h.dir, 'native/fixture', { scopeState: () => ({ turns: new Set(['t:native-root']) }),
    requestOfficial: async () => { calls++; return { turnId: 'native-root' }; } });
  t.after(d.restore);
  assert.equal((await d.dispatch()).steered, true);
  assert.equal((await d.dispatch()).steered, true);
  assert.equal(calls, 1);
  const raw = JSON.parse(await readFile(h.bridge.ledgerPath('t', h.dir), 'utf8'));
  assert.equal(raw.queuedPrompts[0].deliveryAttempt.method, 'turn/steer');
});

test('legacy dispatchingAt-only queue recovers as unknown, not automatic replay', async t => {
  const h = await fixture(t); h.bridge.activeRuns.clear();
  await h.bridge.updateLedger('t', h.dir, ledger => { ledger.queuedPrompts[0].dispatchingAt = Date.now(); });
  const restarted = new ExternalAgentBridge({ getStateDir: () => h.dir, env: { HOME: h.dir, CWEB_EXTERNAL_AGENTS: '0' } });
  const recovered = await restarted.recoverStartupQueues(h.dir);
  assert.deepEqual(recovered.autoDispatchThreadIds, []); assert.deepEqual(recovered.pausedThreadIds, ['t']);
  assert.equal((await restarted.getQueuedPrompts('t', h.dir))[0].deliveryStatus, 'unknown');
  await assert.rejects(restarted.claimQueuedPrompt('t', h.dir, 'same-id'), { code: 'QUEUE_DELIVERY_UNCONFIRMED' });
  await restarted.prepareShutdown();
});

test('distinct queue IDs share one canonical clientUserMessageId acceptance', async t => {
  const h = await fixture(t);
  const a = await h.bridge.enqueuePrompt('t', { ...h.entry, id: 'q-a' }, h.dir);
  const b = await h.bridge.enqueuePrompt('t', { ...h.entry, id: 'q-b' }, h.dir);
  assert.equal(a.entry.id, 'same-id'); assert.equal(b.entry.id, 'same-id'); assert.equal(b.queue.length, 1);
  await Promise.all([h.bridge.steerActiveTurnFromQueue('t', a.entry.id, h.dir), h.bridge.steerActiveTurnFromQueue('t', b.entry.id, h.dir)]);
  assert.equal(h.accepts(), 1);
});

test('queued identical client ID with different payload conflicts before any delivery', async t => {
  const h = await fixture(t);
  for (const id of ['same-id', 'another-queue-id']) {
    await assert.rejects(h.bridge.enqueuePrompt('t', { ...h.entry, id, text: 'different', input: [{ type: 'text', text: 'different' }] }, h.dir),
      { status: 409, code: 'SUBMISSION_ID_CONFLICT' });
  }
  assert.equal(h.accepts(), 0); assert.equal((await h.bridge.getQueuedPrompts('t', h.dir)).length, 1);
});
