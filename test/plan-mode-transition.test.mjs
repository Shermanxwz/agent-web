import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildCollaborationMode, extractPlanModeState } from '../public/plan-mode-state.js';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = app.indexOf('const CWEB_SEALED_PLAN_ACK_TIMEOUT_MS=');
const end = app.indexOf('const cwebSealedPreviousRpc=rpc;', start);
assert.ok(start >= 0 && end > start);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function until(predicate) {
  for (let i = 0; i < 40; i++) { if (predicate()) return; await Promise.resolve(); }
  assert.ok(predicate(), 'expected Plan-mode boundary was reached');
}

// Execute the production transition with a virtual clock: no gateway, model,
// session writes or real ten-second waits are needed to reproduce slow links.
function harness({ enabled = false } = {}) {
  const resume = deferred(), reply = deferred(), calls = [], notices = [], timers = new Map();
  let now = 0, sequence = 0;
  const state = { currentThread: { id: 'one' }, planModeBusy: false, planModeByThread: { one: enabled } };
  const context = vm.createContext({
    state, Map, WeakSet, Promise,
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) { const id = ++sequence; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    extractPlanModeState, buildCollaborationMode,
    syncPlanModeFromOfficial: () => false,
    planModeEnabledForThread: id => Boolean(state.planModeByThread[id]),
    setPlanModeEnabled(id, value) { state.planModeByThread[id] = value; },
    ensureThreadLoaded: () => resume.promise,
    rpc: async (method, params) => { calls.push({ method, params }); return reply.promise; },
    closeComposerPalette() {}, requireWebWrite: () => true, hasRequest: () => true,
    $: id => ({ value: id === 'modelSelect' ? 'fixture-model' : 'high' }),
    renderPlanModeToggle() {}, toast: (text, kind) => notices.push({ text, kind }), tr: key => key,
  });
  vm.runInContext(app.slice(start, end), context);
  return {
    state, context, resume, reply, calls, notices, timers,
    toggle: () => context.toggleOfficialPlanMode(),
    observe: value => context.cwebSealedObservePlanMode(value),
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    },
  };
}

function clean(h) {
  assert.equal(h.state.planModeBusy, false);
  assert.equal(h.state.planModeTransition.size, 0);
  assert.equal(h.state.planModeWaiters.size, 0);
  assert.equal(h.timers.size, 0);
}

test('slow resume and settings RPC do not consume the Plan confirmation timeout', async () => {
  const h = harness(), task = h.toggle();
  assert.equal(h.state.planModeBusy, true);
  assert.equal(h.timers.size, 0, 'no confirmation timer while the thread is resuming');
  h.advance(20_000);
  h.resume.resolve(null);
  await until(() => h.calls.length === 1);
  assert.equal(h.timers.size, 0, 'the settings RPC owns its network deadline');
  h.advance(20_000);
  h.reply.resolve({});
  await task;
  assert.equal(h.state.planModeByThread.one, true);
  assert.deepEqual(h.notices.map(n => n.text), ['planModeSyncing', 'composerPlanEnabled']);
  assert.equal(h.calls[0].method, 'thread/settings/update');
  assert.equal(h.calls[0].params.collaborationMode.mode, 'plan');
  clean(h);
});

test('an early official notification and a delayed empty acknowledgment succeed once', async () => {
  const h = harness(), task = h.toggle();
  h.resume.resolve(null); await until(() => h.calls.length === 1);
  h.observe({ threadId: 'one', threadSettings: { collaborationMode: { mode: 'plan' } } });
  h.advance(25_000);
  h.reply.resolve({}); await task;
  assert.equal(h.state.planModeByThread.one, true);
  assert.equal(h.notices.filter(n => n.text === 'composerPlanEnabled').length, 1);
  assert.equal(h.notices.some(n => n.kind === 'error'), false);
  clean(h);
});

test('a resume failure does not send settings or leave a rejecting confirmation promise', async () => {
  const h = harness(), task = h.toggle();
  h.advance(20_000);
  h.resume.reject(new Error('Resume timed out')); await task;
  assert.equal(h.calls.length, 0);
  assert.equal(h.state.planModeByThread.one, false);
  assert.match(h.notices.at(-1).text, /Resume timed out/);
  clean(h);
});

test('a settings rejection preserves the previous mode and releases the toggle', async () => {
  const h = harness(), task = h.toggle();
  h.resume.resolve(null); await until(() => h.calls.length === 1);
  h.advance(20_000);
  h.reply.reject(new Error('Official write rejected')); await task;
  assert.equal(h.state.planModeByThread.one, false);
  assert.match(h.notices.at(-1).text, /Official write rejected/);
  clean(h);
});

test('a contradictory mode response still has a bounded confirmation timeout', async () => {
  const h = harness(), task = h.toggle();
  h.resume.resolve(null); await until(() => h.calls.length === 1);
  h.reply.resolve({ threadId: 'one', collaborationMode: { mode: 'default' } });
  await until(() => h.timers.size === 1);
  h.advance(10_001); await task;
  assert.equal(h.state.planModeByThread.one, false);
  assert.equal(h.notices.at(-1).text, 'planModeSyncFailed');
  assert.equal(h.notices.at(-1).kind, 'error');
  clean(h);
});

test('exiting Plan mode also accepts a slow empty reply without a duplicate update', async () => {
  const h = harness({ enabled: true }), task = h.toggle();
  await h.toggle();
  h.resume.resolve(null); await until(() => h.calls.length === 1);
  h.advance(25_000); h.reply.resolve({}); await task;
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].params.collaborationMode.mode, 'default');
  assert.equal(h.state.planModeByThread.one, false);
  assert.equal(h.notices.at(-1).text, 'composerPlanDisabled');
  clean(h);
});

test('reopening or switching threads with omitted mode preserves confirmed Plan; explicit default clears it', () => {
  const h=harness({enabled:true});
  const begin=app.indexOf('const renderThreadBeforePlanModeState=renderThread;');
  const end=app.indexOf('\n',app.indexOf('renderThread=thread=>',begin));
  h.context.renderThread=thread=>{h.state.currentThread=thread;};
  vm.runInContext(app.slice(begin,end),h.context);
  h.context.renderThread({id:'one',turns:[]});
  assert.equal(h.state.planModeByThread.one,true,'absence is not an exit event');
  h.observe({threadId:'one',collaborationMode:{mode:'plan'}});
  h.context.renderThread({id:'another',turns:[]});
  h.context.renderThread({id:'one',turns:[],cwebHistoryPending:true});
  h.context.renderThread({id:'one',turns:[]});
  assert.equal(h.context.planModeEnabledForThread('one'),true);
  h.context.renderThread({id:'one',collaborationMode:null});
  assert.equal(h.context.planModeEnabledForThread('one'),false);
});

test('first send after a full reload preserves saved Plan before official mode fields arrive', async () => {
  const h=harness({enabled:true});
  const begin=app.indexOf('const cwebSealedPreviousRpc=rpc;');
  const end=app.indexOf('\n};',begin)+3;
  vm.runInContext(app.slice(begin,end),h.context);
  const pending=h.context.rpc('turn/start',{threadId:'one',model:'fixture-model'});
  assert.equal(h.calls[0].params.collaborationMode.mode,'plan');
  h.reply.resolve({});await pending;
});
