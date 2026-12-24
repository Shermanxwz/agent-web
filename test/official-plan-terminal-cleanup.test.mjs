import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  inferOfficialActiveTurnId,
  isActiveOfficialStatus,
  isTerminalOfficialStatus,
} from '../public/live-activity.js';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function buildPlanFixture({ currentThread = null, threads = [], activeTurnId = null, localActive = false } = {}) {
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };
  const state = {
    currentThread,
    threads,
    activeTurnId,
    officialActiveTurnId: null,
    officialThreadActive: false,
    officialPlans: new Map(),
    officialPlanReplayByThread: new Map(),
  };
  let dockRenders = 0;
  let statusUpdates = 0;
  let threadRenders = 0;
  const invalidatedCaches = [];

  const readStoreFn = sliceBetween('const OFFICIAL_PLAN_STORAGE_KEY=', '\nfunction closeOpenOfficialPlans(');
  const forgetFn = sliceBetween('function forgetOfficialPlan(', '\nfunction observeOfficialTurnEvent(');
  const dockBlock = sliceBetween('const loadOfficialPlansForDock=', '\nfunction ensureHistorySearchBar(');

  const ctx = vm.createContext({
    state,
    localStorage,
    scopedStorageKey: (k) => k,
    sameThread: (a, b) => Boolean(a && b && String(a) === String(b)),
    isOfficialActiveStatus: isActiveOfficialStatus,
    isTerminalOfficialStatus,
    inferActiveTurnId: (thread) => inferOfficialActiveTurnId(thread),
    localWebTurnActive: () => Boolean(localActive && state.activeTurnId),
    officialPlanSnapshot: (turnId, payload) => {
      const id = String(turnId || payload?.turnId || '');
      const plan = Array.isArray(payload?.plan) ? payload.plan : [];
      return id && plan.length ? { turnId: id, explanation: String(payload?.explanation || ''), plan } : null;
    },
    renderOfficialPlanDock: () => { dockRenders += 1; },
    renderThreads: () => { threadRenders += 1; },
    updateStatus: () => { statusUpdates += 1; },
    invalidateThreadCache: (tid) => { invalidatedCaches.push(String(tid)); },
  });

  vm.runInContext([readStoreFn, forgetFn, dockBlock].join('\n'), ctx);
  return {
    state,
    storage,
    ctx,
    counts: () => ({ dockRenders, statusUpdates, threadRenders }),
    invalidatedCaches,
  };
}

function buildSettleFixture({ threadId = 'example-thread', turnId = 'turn-5' } = {}) {
  const state = {
    currentThread: { id: threadId, status: { type: 'active' }, turns: [{ id: turnId, status: 'inProgress', items: [] }] },
    threads: [{ id: threadId, status: { type: 'active' } }],
    activeTurnId: turnId,
    officialActiveTurnId: turnId,
    officialThreadActive: true,
    officialPlans: new Map([[turnId, { threadId, turnId, plan: [{ step: 'step 4', status: 'inProgress' }] }]]),
    officialPlanReplayByThread: new Map([[threadId, turnId]]),
    queuedDirections: 0,
    fullHistoryMode: false,
  };
  const forgottenPlans = [];
  const forgottenLocal = [];
  let statusUpdates = 0;

  const settleFn = sliceBetween('function sealedSettleLocalTurn(', '\nfunction sealedHandleTerminalTurnMessage(');
  const ctx = vm.createContext({
    state,
    sameThread: (a, b) => Boolean(a && b && String(a) === String(b)),
    settleSidebarTurn: () => {},
    sealedHistoryOwnsActiveTurn: (tid, id) => String(tid) === threadId && String(id) === turnId,
    forgetLocalTurn: (tid, id) => { forgottenLocal.push([String(tid), String(id)]); },
    forgetOfficialPlan: (id) => {
      forgottenPlans.push(String(id));
      state.officialPlans.delete(String(id));
      for (const [k, v] of state.officialPlanReplayByThread) if (v === String(id)) state.officialPlanReplayByThread.delete(k);
    },
    resetContextCompaction: () => {},
    mergeCompletedTurn: (_tid, turn) => {
      const idx = state.currentThread.turns.findIndex((t) => String(t.id) === String(turn.id));
      if (idx >= 0) state.currentThread.turns[idx] = { ...state.currentThread.turns[idx], ...turn };
    },
    sealedHistoryTurn: (_tid, id) => state.currentThread.turns.find((t) => String(t.id) === String(id)),
    sealedReplaceTurnBlock: () => {},
    renderThreads: () => {},
    updateStatus: () => { statusUpdates += 1; },
    queueTerminalThreadRefresh: () => {},
    sealedHydrateQuickHistory: async () => {},
  });
  vm.runInContext(settleFn, ctx);
  return { state, ctx, forgottenPlans, forgottenLocal, statusUpdates: () => statusUpdates };
}

test('loadOfficialPlansForThread never resurrects a completed turn from stale replay/localStorage', () => {
  const thread = {
    id: 'example-thread',
    status: { type: 'idle' },
    cwebHistoryPending: false,
    turns: [{ id: 'turn-5', status: 'completed', completedAt: 1796714451 }],
  };
  const f = buildPlanFixture({ currentThread: thread });
  f.ctx.upsertOfficialPlan('turn-5', {
    threadId: 'example-thread',
    plan: [
      { step: 'a', status: 'completed' },
      { step: 'b', status: 'inProgress' },
    ],
  });
  f.state.officialPlanReplayByThread.set('example-thread', 'turn-5');

  f.ctx.loadOfficialPlansForThread('example-thread', thread);

  assert.equal(f.state.officialActiveTurnId, null);
  assert.equal(f.state.officialThreadActive, false);
  assert.equal(f.state.officialPlans.size, 0);
  assert.equal(f.state.officialPlanReplayByThread.has('example-thread'), false);
  assert.deepEqual(JSON.parse(f.storage.get('cweb_official_plans_v1') || '{}'), {});
});

test('loadOfficialPlansForThread preserves an active replayed turn when turn is inProgress or history is pending', () => {
  const activeThread = {
    id: 'example-thread',
    status: { type: 'active' },
    cwebHistoryPending: false,
    turns: [{ id: 'turn-6', status: 'inProgress' }],
  };
  const f = buildPlanFixture({ currentThread: activeThread });
  f.ctx.upsertOfficialPlan('turn-6', {
    threadId: 'example-thread',
    plan: [{ step: 'running', status: 'inProgress' }],
  });
  f.state.officialPlanReplayByThread.set('example-thread', 'turn-6');

  f.ctx.loadOfficialPlansForThread('example-thread', { id: 'example-thread', turns: [], cwebHistoryPending: true });
  assert.equal(f.state.officialActiveTurnId, 'turn-6');
  assert.equal(f.state.officialThreadActive, true);

  f.state.officialActiveTurnId = null;
  f.state.officialThreadActive = false;
  f.ctx.loadOfficialPlansForThread('example-thread', activeThread);
  assert.equal(f.state.officialActiveTurnId, 'turn-6');
  assert.equal(f.state.officialThreadActive, true);
  assert.equal(f.state.officialPlans.has('turn-6'), true);
});

test('replayOfficialPlanNotifications([]) on SSE reconnect clears stale replay, localStorage, and stuck active header', () => {
  const thread = {
    id: 'example-thread',
    status: { type: 'active' },
    turns: [{ id: 'turn-5', status: 'completed' }],
  };
  const sidebar = { id: 'example-thread', status: { type: 'active' } };
  const f = buildPlanFixture({ currentThread: thread, threads: [sidebar] });
  f.ctx.upsertOfficialPlan('turn-5', {
    threadId: 'example-thread',
    plan: [{ step: 'step 4', status: 'inProgress' }],
  });
  f.state.officialPlanReplayByThread.set('example-thread', 'turn-5');
  f.state.officialActiveTurnId = 'turn-5';
  f.state.officialThreadActive = true;

  f.ctx.replayOfficialPlanNotifications([]);

  assert.equal(f.state.officialPlanReplayByThread.size, 0);
  assert.equal(f.state.officialPlans.size, 0);
  assert.equal(f.state.officialActiveTurnId, null);
  assert.equal(f.state.officialThreadActive, false);
  assert.equal(f.state.currentThread.status.type, 'idle');
  assert.equal(sidebar.status.type, 'idle');
  assert.deepEqual(JSON.parse(f.storage.get('cweb_official_plans_v1') || '{}'), {});
  assert.equal(f.counts().statusUpdates, 1);
});

test('replayOfficialPlanNotifications([]) does not disrupt a genuinely running turn with no plan', () => {
  const thread = {
    id: 'active-thread',
    status: { type: 'active' },
    turns: [{ id: 'turn-live', status: 'inProgress' }],
  };
  const f = buildPlanFixture({ currentThread: thread, activeTurnId: 'turn-live', localActive: true });
  f.state.officialActiveTurnId = 'turn-live';
  f.state.officialThreadActive = true;

  f.ctx.replayOfficialPlanNotifications([]);

  assert.equal(f.state.officialActiveTurnId, 'turn-live');
  assert.equal(f.state.officialThreadActive, true);
  assert.deepEqual(f.state.currentThread.status, { type: 'active' });
  assert.equal(f.counts().statusUpdates, 0);
});

test('replayOfficialPlanNotifications invalidates thread cache for active plans and skips already-completed turns', () => {
  const thread = {
    id: 'example-thread',
    status: { type: 'idle' },
    turns: [{ id: 'turn-5', status: 'completed' }],
  };
  const f = buildPlanFixture({ currentThread: thread });

  f.ctx.replayOfficialPlanNotifications([
    { method: 'turn/plan/updated', params: { threadId: 'example-thread', turnId: 'turn-5', plan: [{ step: 'stale', status: 'inProgress' }] } },
    { method: 'turn/plan/updated', params: { threadId: 'other', turnId: 'turn-9', plan: [{ step: 'active', status: 'inProgress' }] } },
  ]);

  assert.equal(f.state.officialActiveTurnId, null);
  assert.equal(f.state.officialThreadActive, false);
  assert.equal(f.state.officialPlanReplayByThread.has('example-thread'), false);
  assert.equal(f.state.officialPlanReplayByThread.get('other'), 'turn-9');
  assert.deepEqual(f.invalidatedCaches, ['other']);
});

test('sealedSettleLocalTurn clears officialActiveTurnId, officialThreadActive, and stale plan snapshot', () => {
  const f = buildSettleFixture();
  const ok = f.ctx.sealedSettleLocalTurn('example-thread', { id: 'turn-5', status: 'completed' });

  assert.equal(ok, true);
  assert.equal(f.state.activeTurnId, null);
  assert.equal(f.state.officialActiveTurnId, null);
  assert.equal(f.state.officialThreadActive, false);
  assert.equal(f.state.officialPlans.size, 0);
  assert.equal(f.state.officialPlanReplayByThread.size, 0);
  assert.equal(f.state.currentThread.status, 'idle');
  assert.deepEqual(f.forgottenPlans, ['turn-5']);
  assert.deepEqual(f.forgottenLocal, [['example-thread', 'turn-5']]);
  assert.equal(f.statusUpdates(), 1);
});
