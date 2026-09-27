import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildCollaborationMode } from '../public/plan-mode-state.js';
import {
  buildThirdPartyMainTurnParams,
  buildOfficialWorkerMainTurnParams,
  createWorkerActivityView,
  createWorkerRequestCache,
  createWorkerDismissalStore,
  createNativeWorkerSnapshotStore,
  nativeWorkerActivity,
  workerActivityKey,
  rememberWorkerTaskId,
  normalizeWorkerTask,
  shouldAcceptWorkerPoll,
  workerTaskTerminal,
} from '../public/worker-integration.js';

test('third-party composer turns stay on Main while allowing scoped Worker delegation', () => {
  const params = buildThirdPartyMainTurnParams(
    { threadId: 'thread-1', model: 'gpt-5.6-luna', effort: 'high', input: [] },
    { enabled: true, planMode: true, model: 'gpt-5.6-luna', effort: 'high' },
  );
  assert.equal(params.threadId, 'thread-1');
  assert.equal(params.collaborationMode.mode, 'plan');
  assert.equal(params.collaborationMode.settings.model, 'gpt-5.6-luna');
  assert.match(params.collaborationMode.settings.developer_instructions, /primary conversation owner/);
  assert.match(params.collaborationMode.settings.developer_instructions, /bounded execution step/);
  assert.match(params.collaborationMode.settings.developer_instructions, /return its primary result, never to await its own automatic verifier/);
  assert.match(params.collaborationMode.settings.developer_instructions, /Main waits for terminal status and reviews the evidence/);

  const native = buildThirdPartyMainTurnParams({ threadId: 'thread-1' }, { enabled: false });
  assert.deepEqual(native, { threadId: 'thread-1' });
});

test('native adapter uses child state, never the completed spawn call, as Worker completion', () => {
  const task = nativeWorkerActivity({ id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running', message: null } } }, 'main');
  assert.equal(task.provenance, 'native');
  assert.equal(task.supervisorThreadId, 'main');
  assert.equal(task.status, 'running');
  assert.equal(workerTaskTerminal(task), false);
  assert.equal(nativeWorkerActivity({ id: 'x', type: 'agentMessage' }, 'main'), null);
  assert.equal(workerTaskTerminal(nativeWorkerActivity({ id: 'done', type: 'subAgentActivity', agentThreadId: 'child', kind: 'completed' }, 'main')), true);
});

test('task references keep distinct history IDs without storing transcript or invented status', () => {
  let index = rememberWorkerTaskId({}, 'main', 'first');
  index = rememberWorkerTaskId(index, 'main', 'second');
  assert.deepEqual(index.main, ['first', 'second']);
  index = rememberWorkerTaskId(index, 'other', 'third');
  assert.deepEqual(index.main, ['first', 'second']);
  for (let i = 0; i < 40; i++) index = rememberWorkerTaskId(index, 'main', String(i));
  assert.equal(index.main.length, 24);
  assert.deepEqual(index.other, ['third']);
});

test('dismissed terminal Worker cards remain hidden after reloading recovered task references', () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const first = createWorkerDismissalStore(storage, 'dismissed', 2);
  const taskKey = JSON.stringify(['main', 'third-party', 'task-1']);
  first.add(taskKey);
  assert.equal(first.has(taskKey), true);

  const reloaded = createWorkerDismissalStore(storage, 'dismissed', 2);
  assert.equal(reloaded.has(taskKey), true);
  reloaded.add(JSON.stringify(['main', 'third-party', 'task-2']));
  reloaded.add(JSON.stringify(['main', 'third-party', 'task-3']));
  const bounded = createWorkerDismissalStore(storage, 'dismissed', 2);
  assert.equal(bounded.has(taskKey), false);
  assert.equal(bounded.has(JSON.stringify(['main', 'third-party', 'task-2'])), true);
  assert.equal(bounded.has(JSON.stringify(['main', 'third-party', 'task-3'])), true);
});

test('recovered completed Worker tasks do not recreate a dismissed activity card', () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const task = { taskId: 'task-1', supervisorThreadId: 'main', provenance: 'third-party', status: 'completed' };
  const key = JSON.stringify(['main', 'third-party', 'task-1']);
  createWorkerDismissalStore(storage, 'dismissed').add(key);
  const workerDismissed = createWorkerDismissalStore(storage, 'dismissed');
  const children = [];
  const root = { classList: { hidden: false, toggle(name, value) { if (name === 'hidden') this.hidden = value; } }, append(node) { children.push(node); node.parentNode = this; } };
  const timeline = { append(node) { node.parentNode = this; } };
  const context = vm.createContext({
    state: { currentThread: { id: 'main' } },
    workerRecords: new Map([[key, task]]), workerRows: new Map(), workerDismissed,
    workerTaskForCurrentThread: value => value.supervisorThreadId === 'main', workerActivityKey,
    $: id => id === 'timeline' ? timeline : id === 'workerDock' ? root : null,
  });
  vm.runInContext(appSection('function renderWorkerTask(){', 'function resetWorkerNavigation('), context);
  context.renderWorkerTask();
  assert.equal(root.classList.hidden, true);
  assert.deepEqual(children, []);
});

test('concurrent status/recovery reads share one request and failures release the slot', async () => {
  const request = createWorkerRequestCache();
  let calls = 0, resolve;
  const read = () => { calls++; return new Promise(done => { resolve = done; }); };
  const first = request('thread/task', read), second = request('thread/task', read);
  await Promise.resolve(); assert.equal(calls, 1); assert.equal(first, second);
  resolve({ status: 'completed' }); await first;
  await assert.rejects(request('thread/task', () => Promise.reject(new Error('retry'))));
  assert.equal(await request('thread/task', () => 'recovered'), 'recovered');
});

// Minimal DOM contract: verifies live node identity/focus/scroll, not browser layout.
class Element {
  constructor(document, tag) { this.ownerDocument = document; this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.scrollTop = 0; this.textWrites = 0; this.isConnected = true; const classes = new Set(); this.classList = { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) }; }
  set textContent(value) { this.text = value; this.textWrites++; }
  get textContent() { return this.text || ''; }
  append(...nodes) { this.children.push(...nodes); for (const node of nodes) node.parentNode = this; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener() {}
  focus() { this.ownerDocument.activeElement = this; }
}
function viewHarness(options = {}) {
  const document = { activeElement: null, createElement(tag) { return new Element(this, tag); } };
  const panel = document.createElement('aside'), body = document.createElement('div'), meta = document.createElement('small');
  let stopped = [], dismissed = [];
  const view = createWorkerActivityView({ document, panel, body, meta, canStop: task => task.provenance !== 'native', onStop: async task => stopped.push(task.taskId), onDismiss: task => dismissed.push(task.taskId), ...options });
  return { document, panel, body, meta, view, stopped, dismissed };
}
test('opening native history refreshes official child details automatically, never labels assignment as output', async () => {
  const reads = [];
  const { view, body } = viewHarness({ canOpenThread: () => true, onOpenThread: async task => reads.push(task.taskId) });
  const task = { taskId: 'old-spawn', provenance: 'native', status: 'pendingInit', prompt: 'original assignment' };
  view.activity(task).node.children[0].onclick();
  await Promise.resolve();
  assert.deepEqual(reads, ['old-spawn']);
  assert.equal(body.children[2].children[1].textContent, 'workerNoOutput');
  view.update({ ...task, status: 'completed', result: { output: 'actual child result' } });
  assert.equal(body.children[2].children[1].textContent, 'actual child result');
  view.update({ ...task, status: 'interrupted' });
  assert.match(body.children[1].textContent, /workerNativeInterruptNotice/);
  view.close(); view.open(task); await Promise.resolve();
  assert.equal(reads.length, 2);
  view.open({ ...task, provenance: 'third-party' }); await Promise.resolve();
  assert.equal(reads.length, 2);
});
test('live detail shows public replies and official tool output before completion, never assignment or private reasoning', () => {
  const { view, body } = viewHarness();
  const task = { taskId: 'live', status: 'running', prompt: 'ASSIGNMENT_NOT_OUTPUT', reasoningText: 'PRIVATE_NOT_OUTPUT', liveOutput: 'Public update', liveToolOutput: { text: 'PROGRESS_60', stage: 'worker' } };
  view.open(task);
  const output = body.children[2].children[1];
  assert.match(output.textContent, /Public update/);
  assert.match(output.textContent, /workerToolOutput:\nPROGRESS_60/);
  assert.doesNotMatch(output.textContent, /ASSIGNMENT_NOT_OUTPUT|PRIVATE_NOT_OUTPUT/);
  output.scrollTop = 42;
  view.update({ ...task, status: 'failed', error: { message: 'Actual failure' } });
  assert.match(output.textContent, /Actual failure/); assert.equal(output.scrollTop, 42);
  view.update({ ...task, status: 'completed', result: { output: 'Final result' }, liveToolOutput: { text: 'CHECK_OK', stage: 'verification' } });
  assert.match(output.textContent, /Final result/); assert.doesNotMatch(output.textContent, /Public update/);
  assert.match(output.textContent, /workerVerifier/);
});

test('poll updates preserve row/panel nodes, focused control, details expansion and independent scroll', () => {
  const { view, body, document } = viewHarness();
  const task = normalizeWorkerTask({ taskId: 'a', status: 'running', result: { output: 'initial' } }, 'main');
  const row = view.activity(task), summary = row.node.children[0];
  summary.onclick();
  const details = body.children[2], output = details.children[1], stop = body.children[3].children[0];
  details.open = false; body.scrollTop = 123; output.scrollTop = 56; stop.focus();
  row.update({ ...task, result: { output: 'x'.repeat(40000) } });
  assert.equal(row.node.children[0], summary);
  assert.equal(body.children[3].children[0], stop);
  assert.equal(document.activeElement, stop);
  assert.equal(details.open, false);
  assert.equal(body.scrollTop, 123); assert.equal(output.scrollTop, 56);
  assert.ok(output.textContent.length <= 16002);
  const writes = output.textWrites;
  row.update({ ...task, result: { output: 'x'.repeat(40000) } });
  assert.equal(output.textWrites, writes, 'unchanged polling must not rewrite text');
});

test('close only closes panel; explicit stop/dismiss and unavailable native controls stay distinct', async () => {
  const { view, body, panel, stopped, dismissed, document } = viewHarness();
  const task = normalizeWorkerTask({ taskId: 'a', status: 'running' }, 'main');
  const row = view.activity(task), summary = row.node.children[0];
  summary.onclick(); view.close();
  assert.equal(panel.classList.contains('hidden'), true); assert.deepEqual(stopped, []);
  assert.equal(document.activeElement, summary);
  summary.onclick(); await body.children[3].children[0].onclick(); assert.deepEqual(stopped, ['a']);
  row.update({ ...task, status: 'needs_followup' });
  assert.equal(body.children[3].children[0].disabled, true);
  row.node.children[1].onclick(); assert.deepEqual(dismissed, ['a']);
  view.open({ ...task, provenance: 'native' });
  assert.equal(body.children[3].children[0].disabled, true);
  await body.children[3].children[0].onclick(); assert.deepEqual(stopped, ['a']);
});

test('explicit detail guidance sends once without stopping or losing a draft on failure', async () => {
  let calls = [], reject = true;
  const { view, body, stopped } = viewHarness({ canSteer: () => true, onSteer: async (task, text) => { calls.push([task.taskId, text]); if (reject) throw new Error('offline'); } });
  view.open({ taskId: 'a', status: 'running' });
  const form = body.children[4], input = form.children[0].children[0], button = form.children[1];
  input.value = 'help with solution'; await form.onsubmit({ preventDefault() {} });
  assert.equal(input.value, 'help with solution'); assert.equal(button.disabled, false);
  reject = false; await form.onsubmit({ preventDefault() {} });
  assert.equal(input.value, ''); assert.equal(calls.length, 2); assert.deepEqual(stopped, []);
  view.update({ taskId: 'a', status: 'completed' }); assert.equal(button.disabled, true);
});

const appSource = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function exitHarness({ active = true, answer = true, failure = false, mode = 'NATIVE' } = {}) {
  const calls = [], task = { taskId: 'task', supervisorThreadId: 'main', status: 'verifying', result: { output: 'primary evidence' } };
  let enabled = true, confirmations = 0;
  const context = vm.createContext({
    state: { currentThread: { id: 'main' }, workerTask: task }, workerEpoch: 1,
    workerMcpModeEnabledForThread: () => enabled, requireWebWrite: () => true, workerMcpHostAvailable: () => true,
    sameThread: (a, b) => a === b, normalizeWorkerTask, workerTaskTerminal,
    callDelegationWorkerTool: async (tool, args) => { calls.push([tool, args]); if (tool === 'delegation_status') return { activeWorker: active ? task : null }; if (failure) throw new Error('WORKER_MODE_EXIT_UNCONFIRMED'); return { mode }; },
    confirmWorkerModeExit: async () => { confirmations++; return answer; }, acceptWorkerTask: () => {}, scheduleWorkerPoll: () => {},
    clearThirdPartyMainInstructions: async () => calls.push(['clear-instructions']),
    setWorkerMcpModeLocal: (_, value) => { enabled = value; },
    refreshWorkerTask: async () => { calls.push(['authoritative-status']); }, renderWorkerTask: () => {}, toast: () => {}, tr: key => key,
  });
  vm.runInContext(appSection('async function disableThirdPartyWorkerMode(', 'let workerExitConfirmation;'), context);
  return { context, calls, task, enabled: () => enabled, confirmations: () => confirmations };
}
test('active verification mode exit decline makes no backend/settings mutation', async () => {
  const h = exitHarness({ answer: false }); assert.equal(await h.context.disableThirdPartyWorkerMode('main'), false);
  assert.deepEqual(h.calls.map(call => call[0]), ['delegation_status']); assert.equal(h.confirmations(), 1);
  assert.equal(h.enabled(), true); assert.equal(h.context.state.workerTask, h.task);
});
test('idle exit needs no stop confirmation; active accepted exit reads terminal authority without inventing cancellation', async () => {
  for (const active of [false, true]) {
    const h = exitHarness({ active }); assert.equal(await h.context.disableThirdPartyWorkerMode('main'), true);
    assert.equal(h.confirmations(), Number(active)); assert.equal(h.enabled(), false);
    assert.deepEqual(h.calls.map(call => call[0]), ['delegation_status', 'session_mode_set', 'clear-instructions', ...(active ? ['authoritative-status'] : [])]);
    assert.equal(h.task.status, 'verifying', 'mode ack must not fabricate a terminal task status');
    assert.equal(h.task.result.output, 'primary evidence');
  }
});
test('failed/unconfirmed backend exit retains mode, task, output, and inherited instructions for reconciliation', async () => {
  for (const options of [{ failure: true }, { mode: 'WORKER' }]) {
    const h = exitHarness(options); await assert.rejects(h.context.disableThirdPartyWorkerMode('main'));
    assert.equal(h.enabled(), true); assert.equal(h.context.state.workerTask, h.task);
    assert.equal(h.calls.some(([method]) => method === 'clear-instructions'), false);
  }
});
test('navigation during exit confirmation cannot mutate the previous or newly selected task', async () => {
  const h = exitHarness(); h.context.confirmWorkerModeExit = async () => { h.context.workerEpoch++; return true; };
  assert.equal(await h.context.disableThirdPartyWorkerMode('main'), false);
  assert.deepEqual(h.calls.map(call => call[0]), ['delegation_status']);
});
const appFunction = name => {
  const line = appSource.split('\n').find(line => line.startsWith(`function ${name}(`) || line.startsWith(`async function ${name}(`));
  assert.ok(line, name); return line;
};
function routingHarness({ active = false, thirdParty = false, plan = false } = {}) {
  const calls = [], controls = { prompt: { value: 'Explain the result' }, send: {}, modelSelect: { value: 'live-main-model' }, effortSelect: { value: 'high' } };
  const noop = () => {};
  const context = vm.createContext({
    state: { currentThread: { id: 'main' }, activeTurnId: 'main-turn', attachments: [], webTurnStartAttempts: new Map(), queuedDirections: 0 },
    $: id => controls[id], buildThirdPartyMainTurnParams, buildOfficialWorkerMainTurnParams, buildCollaborationMode,
    workerMcpModeEnabledForThread: () => thirdParty, workerModeEnabledForThread: () => false, planModeEnabledForThread: () => plan,
    localWebTurnActive: () => active, hasRequest: () => true, requireWebWrite: () => true,
    ensureThreadLoaded: async () => {}, prepareOfficialWorkerTurn: async () => {}, uploadAttachments: async () => {}, currentAttachmentWorkspace: () => '/tmp',
    makeClientUserMessageId: () => 'message', beginWebTurnStart: () => ({}), optimisticUser: () => ({ remove: noop }),
    rpc: async (method, params) => { calls.push({ method, params }); return { turn: { id: 'main-turn' } }; },
    autonomousParams: (_method, params) => params, buildTurnInput: text => [{ type: 'text', text }],
    clearComposer: noop, noteWebTurnStartResult: noop, rememberLocalTurn: noop, confirmWebSubmission: noop,
    updateStatus: noop, setTimeout: noop, renderDeliveryState: noop, toast: noop, tr: text => text,
    isUncertainSendError: () => false, restoreComposerFromAttempt: noop,
  });
  vm.runInContext(['mainTurnStartParams', 'steerPrompt', 'sendPrompt', 'clearThirdPartyMainInstructions'].map(appFunction).join('\n'), context);
  return { context, calls };
}
test('actual composer sends both modes to selected Main; active directions use official steer', async () => {
  for (const thirdParty of [false, true]) for (const active of [false, true]) {
    const { context, calls } = routingHarness({ thirdParty, active, plan: true });
    await context.sendPrompt();
    assert.equal(calls.length, 1); assert.equal(calls[0].method, active ? 'turn/steer' : 'turn/start');
    assert.equal(calls[0].params.threadId, 'main');
    if (active) assert.equal(calls[0].params.expectedTurnId, 'main-turn');
    else assert.equal(calls[0].params.model, 'live-main-model');
    if (thirdParty && !active) assert.equal(calls[0].params.collaborationMode.mode, 'plan');
  }
});
test('mode exit explicitly clears inherited developer instructions while preserving Plan and permissions', async () => {
  const { context, calls } = routingHarness({ thirdParty: true, plan: true });
  await context.clearThirdPartyMainInstructions('main');
  assert.equal(calls[0].method, 'thread/settings/update');
  assert.equal(calls[0].params.collaborationMode.settings.developer_instructions, null);
  assert.equal(calls[0].params.collaborationMode.mode, 'plan');
  assert.equal(calls[0].params.approvalPolicy, undefined);
  assert.equal(calls[0].params.sandboxPolicy, undefined);
});

test('composer model stays bound to its Main while a thread load is pending', async () => {
  const { context, calls } = routingHarness({ thirdParty: true });
  context.ensureThreadLoaded = async () => { context.$('modelSelect').value = 'other-thread-model'; context.state.currentThread = { id: 'other' }; };
  await context.sendPrompt();
  assert.equal(calls[0].params.threadId, 'main');
  assert.equal(calls[0].params.model, 'live-main-model');
});

test('official Worker configuration does not replace Main reasoning selection', async () => {
  const { context, calls } = routingHarness();
  context.workerModeEnabledForThread = () => true;
  context.state.workerModelByThread = { main: 'worker-model' }; context.state.workerReasoningByThread = { main: 'low' };
  context.officialWorkerEffortForThread = () => 'ultra';
  await context.sendPrompt();
  assert.equal(calls[0].params.effort, 'high');
});

function appSection(start, end) {
  const from = appSource.indexOf(start), to = appSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from); return appSource.slice(from, to);
}
test('actual poll loop deduplicates and rejects late success/failure after navigation, including A-B-A', async () => {
  const pending = [], applied = [], scheduled = [];
  const context = vm.createContext({
    state: { currentThread: { id: 'A' }, workerTask: { taskId: 'task' }, workerPollRequestToken: 0 },
    workerEpoch: 1, workerViewThreadId: 'A',
    sameThread: (a, b) => a === b, shouldAcceptWorkerPoll, workerTaskTerminal,
    requestWorkerStatus: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    acceptWorkerTask: value => applied.push(value), scheduleWorkerPoll: value => scheduled.push(value), console: { warn() {} },
  });
  vm.runInContext(appSection('async function refreshWorkerTask(', 'function renderWorkerModeToggle('), context);
  const first = context.refreshWorkerTask('task'), duplicate = context.refreshWorkerTask('task');
  assert.equal(pending.length, 1);
  context.workerEpoch = 3; // A -> B -> A: IDs alone would accept this stale response.
  pending[0].resolve({ taskId: 'task', status: 'running' }); await Promise.all([first, duplicate]);
  assert.equal(applied.length, 0); assert.equal(scheduled.length, 0);
  const failure = context.refreshWorkerTask('task'); context.workerEpoch++;
  pending[1].reject(new Error('late failure')); await failure;
  assert.equal(scheduled.length, 0);
  const terminal = context.refreshWorkerTask('task');
  pending[2].resolve({ taskId: 'task', status: 'verification_failed' }); await terminal;
  assert.equal(applied.length, 1); assert.equal(scheduled.length, 0);
});

test('native detail reads child progress without selecting child or interrupting Main', async () => {
  const calls = [], updates = [];
  const context = vm.createContext({
    state: { currentThread: { id: 'main' } }, workerEpoch: 2,
    hasRequest: () => true, sameThread: (a, b) => a === b,
    rpc: async (method, params) => { calls.push({ method, params }); return { thread: { id: 'child', turns: [{ id: 'child-turn', status: 'inProgress', items: [{ type: 'commandExecution', command: 'check', status: 'completed' }, { type: 'agentMessage', text: 'Evidence' }] }] } }; },
    inferActiveTurnId: thread => thread.turns[0].id, getWorkerView: () => ({ update: task => updates.push(task) }),
    nativeWorkerSnapshots:createNativeWorkerSnapshotStore(),nativeWorkerRows:new Map(),workerActivityKey:task=>task.taskId,
    toast: assert.fail, tr: value => value,
  });
  vm.runInContext(appSection('async function readNativeWorkerDetail(', 'function renderNativeWorkerActivity('), context);
  await context.readNativeWorkerDetail({ taskId: 'native-item', provenance: 'native', supervisorThreadId: 'main', childThreadIds: ['child'] });
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'thread/read');
  assert.equal(calls[0].params.threadId, 'child'); assert.equal(context.state.currentThread.id, 'main');
  assert.equal(updates[0].nativeTurnId, 'child-turn'); assert.equal(updates[0].result.output, 'Evidence');
});

test('authoritative native read survives history repaint/reopen, isolated by parent/activity/child', () => {
  const store=createNativeWorkerSnapshotStore();
  const spawn=nativeWorkerActivity({type:'collabAgentToolCall',id:'spawn',tool:'spawnAgent',status:'completed',receiverThreadIds:['child'],agentsStates:{child:{status:'pendingInit'}}},'main');
  const current={...spawn,status:'completed',nativeTurnId:null,nativeSnapshotTurnId:'turn-1',latestAction:{text:'list · completed'},result:{output:'alpha.txt\nbeta.txt'}};
  store.save(current,store.begin(spawn));
  const {view,body}=viewHarness(),row=view.activity(store.resolve(spawn));row.node.children[0].onclick();
  row.update(store.resolve(spawn)); // Original spawn item replayed by a full history render.
  assert.equal(view.current.status,'completed');assert.equal(view.current.result.output,current.result.output);
  assert.equal(body.children[3].children[0].disabled,true);
  view.close();row.node.children[0].onclick();assert.equal(view.current.status,'completed');
  assert.equal(store.resolve({...spawn,supervisorThreadId:'other'}).status,'pendingInit');
  assert.equal(store.resolve({...spawn,childThreadIds:['different']}).status,'pendingInit');
  assert.equal(store.resolve({...spawn,taskId:'wait'}).status,'completed','same child shares authoritative lifecycle without changing activity identity');
});

test('only real child lifecycle changes supersede snapshot; late reads cannot undo a newer turn', () => {
  const store=createNativeWorkerSnapshotStore(),task={provenance:'native',supervisorThreadId:'main',taskId:'activity',childThreadIds:['child'],status:'completed',nativeSnapshotTurnId:'turn-1',nativeTurnId:null,result:{output:'old result'}};
  store.save(task,store.begin(task));
  const token=store.begin(task);
  store.observe('main','child',{turnId:'turn-1',status:'completed'});
  assert.ok(store.save(task,token),'duplicate terminal event must not invalidate read');
  const stale=store.begin(task);
  store.observe('main','child',{turnId:'turn-2',status:'inProgress'});
  assert.equal(store.save(task,stale),null);
  const next=store.resolve(task);
  assert.equal(next.status,'inProgress');assert.equal(next.nativeTurnId,'turn-2');assert.equal(next.result.output,'');
  store.observe('main','child',{turnId:'turn-2',status:'completed',output:'new result'});
  assert.equal(store.resolve(task).result.output,'new result');assert.equal(store.resolve(task).nativeTurnId,null);
});

test('empty activeWorker recovers distinct terminal records from retained IDs via authoritative status', async () => {
  const read = [], recovered = [];
  const context = vm.createContext({
    state: { currentThread: { id: 'main' }, workerStateSyncAt: 0 }, workerEpoch: 1,
    workerViewThreadId: 'main', workerSync: null, workerRecoveryEpoch: -1, workerTaskIndex: { main: ['first', 'second'] },
    sameThread: (a, b) => a === b, workerMcpHostAvailable: () => true,
    workerMcpModeEnabledForThread: () => false, setWorkerMcpModeLocal() {}, setWorkerModeLocal() {},
    callDelegationWorkerTool: async () => ({ mode: 'NATIVE', activeWorker: null }),
    requestWorkerStatus: async id => { read.push(id); return normalizeWorkerTask({ taskId: id, status: id === 'first' ? 'completed' : 'verification_failed', result: { output: `evidence-${id}` } }, 'main'); },
    normalizeWorkerTask, workerTaskTerminal,
    acceptWorkerTask: (task, options) => recovered.push({ task, options }),
    renderWorkerTask() {}, renderWorkerModeToggle() {}, console,
  });
  vm.runInContext(appSection('async function syncWorkerState(', 'async function readWorkerConfiguration('), context);
  await context.syncWorkerState('main');
  assert.deepEqual(read, ['first', 'second']);
  assert.equal(recovered.length, 2); assert.equal(recovered[0].task.result.output, 'evidence-first');
  assert.equal(recovered[1].task.status, 'verification_failed'); assert.equal(recovered[1].options.current, true);
  assert.deepEqual(context.workerTaskIndex.main, ['first', 'second']);
});

test('native activation and exit acknowledge canonical MCP mode before showing local success', async () => {
  const calls = [], local = [], errors = [];
  const model = { id: 'live-model', supportedReasoningEfforts: ['low'] };
  const context = vm.createContext({
    state: { currentThread: { id: 'main' }, workerModelByThread: {}, workerReasoningByThread: {} },
    closeComposerPalette() {}, requireWebWrite: () => true, hasRequest: () => true,
    renderWorkerModeToggle() {}, tr: x => x, toast: (message, kind) => { if(kind==='error')errors.push(message); },
    readWorkerConfiguration: async () => ({ workerModePreference: 'OFFICIAL_WORKER', officialWorkerModelId: 'live-model', officialWorkerReasoningEffort: 'low' }),
    workerMcpModeEnabledForThread: () => false, loadCodexConfig: async () => {},
    officialWorkerModels: () => [model], modelId: x => x.id, effortValue: x => x || '', officialWorkerEfforts: () => ['low'],
    validateOfficialWorkerSettings: () => calls.push('settings'), clearThirdPartyMainInstructions: async () => calls.push('clear-instructions'),
    callDelegationWorkerTool: async (tool,args,id) => { calls.push([tool,args.mode,id]); return { mode: args.mode }; },
    writeWorkerModelStore() {}, writeWorkerReasoningStore() {}, setWorkerModeLocal: (id,value) => local.push([id,value]),
    stopWorkerPoll() {}, renderWorkerTask() {},
  });
  vm.runInContext(appSection('async function setOfficialWorkerMode(', 'async function setWorkerMode('), context);
  await context.setOfficialWorkerMode(true); await context.setOfficialWorkerMode(false);
  assert.deepEqual(calls, ['settings',['session_mode_set','OFFICIAL_WORKER','main'],['session_mode_set','NATIVE','main'],'clear-instructions']);
  assert.deepEqual(local, [['main',true],['main',false]]);
  context.callDelegationWorkerTool = async () => ({ mode: 'NATIVE' });
  await context.setOfficialWorkerMode(true);
  assert.equal(local.length,2); assert.equal(errors.length,1); assert.equal(context.state.workerModeBusy,false);
});

test('terminal status and task normalization preserve provenance and thread ownership', () => {
  const task = normalizeWorkerTask({ taskId: 'task-1', status: 'needs_followup' }, 'thread-1');
  assert.equal(task.supervisorThreadId, 'thread-1');
  assert.equal(task.provenance, 'third-party');
  assert.equal(workerTaskTerminal(task), true);
  assert.equal(workerTaskTerminal({ status: 'in_progress' }), false);
});

test('poll acceptance rejects stale thread, task, and overlapping responses', () => {
  const accepted = { threadId: 'thread-1', currentThreadId: 'thread-1', taskId: 'task-1', currentTaskId: 'task-1', requestToken: 4, currentRequestToken: 4 };
  assert.equal(shouldAcceptWorkerPoll(accepted), true);
  assert.equal(shouldAcceptWorkerPoll({ ...accepted, currentThreadId: 'thread-2' }), false);
  assert.equal(shouldAcceptWorkerPoll({ ...accepted, currentTaskId: 'task-2' }), false);
  assert.equal(shouldAcceptWorkerPoll({ ...accepted, currentRequestToken: 5 }), false);
});
