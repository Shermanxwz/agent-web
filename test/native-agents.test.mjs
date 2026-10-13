import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  createWorkerActivityView,
  createWorkerDismissalStore,
  createNativeWorkerSnapshotStore,
  nativeWorkerActivity,
  workerActivityKey,
  workerTaskTerminal,
} from '../public/native-agents.js';

test('native activity uses child state rather than completed spawn acknowledgement', () => {
  const task = nativeWorkerActivity({ id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running', message: null } } }, 'main');
  assert.equal(task.provenance, 'native');
  assert.equal(task.supervisorThreadId, 'main');
  assert.equal(task.status, 'running');
  assert.equal(workerTaskTerminal(task), false);
  assert.equal(nativeWorkerActivity({ id: 'x', type: 'agentMessage' }, 'main'), null);
  assert.equal(workerTaskTerminal(nativeWorkerActivity({ id: 'done', type: 'subAgentActivity', agentThreadId: 'child', kind: 'completed' }, 'main')), true);
});

test('activity stays active while any official child remains active', () => {
  const task = nativeWorkerActivity({ id: 'wait', type: 'collabAgentToolCall', tool: 'wait', receiverThreadIds: ['done', 'live'], agentsStates: { done: { status: 'completed', message: 'First result' }, live: { status: 'running' } } }, 'main');
  assert.equal(task.status, 'running');
  assert.equal(task.result.output, 'First result');
  assert.equal(workerTaskTerminal(task), false);
});

test('native terminal status accepts official status variants', () => {
  for (const status of ['completed', 'failed', 'interrupted', 'errored', 'shutdown', 'notFound', { type: 'cancelled' }]) {
    assert.equal(workerTaskTerminal({ status }), true);
  }
  for (const status of ['pendingInit', 'running', 'inProgress', 'unknown']) {
    assert.equal(workerTaskTerminal({ status }), false);
  }
});

test('dismissed native results survive reload and remain scoped to their parent', () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const task = { taskId: 'spawn-1', supervisorThreadId: 'main', provenance: 'native' };
  const key = workerActivityKey(task);
  const first = createWorkerDismissalStore(storage, 'dismissed', 2);
  first.add(key);
  const reloaded = createWorkerDismissalStore(storage, 'dismissed', 2);
  assert.equal(reloaded.has(key), true);
  assert.equal(reloaded.has(workerActivityKey({ ...task, supervisorThreadId: 'other' })), false);
  reloaded.add(workerActivityKey({ ...task, taskId: 'spawn-2' }));
  reloaded.add(workerActivityKey({ ...task, taskId: 'spawn-3' }));
  const bounded = createWorkerDismissalStore(storage, 'dismissed', 2);
  assert.equal(bounded.has(key), false);
  assert.equal(bounded.size, 2);
});

// Verify live node identity, focus and scroll without relying on browser layout.
class Element {
  constructor(document, tag) {
    this.ownerDocument = document; this.tagName = tag; this.children = []; this.dataset = {};
    this.attributes = {}; this.scrollTop = 0; this.textWrites = 0; this.isConnected = true;
    const classes = new Set();
    this.classList = { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) };
  }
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
  const stopped = [], dismissed = [];
  const view = createWorkerActivityView({ document, panel, body, meta,
    canStop: task => Boolean(task.nativeTurnId), onStop: async task => stopped.push(task.taskId),
    onDismiss: task => dismissed.push(task.taskId), ...options });
  return { document, panel, body, meta, view, stopped, dismissed };
}

const activity = (value = {}) => ({ taskId: 'spawn', supervisorThreadId: 'main', provenance: 'native', status: 'running', ...value });

test('opening native history refreshes official child details and displays only child output', async () => {
  const reads = [];
  const { view, body } = viewHarness({ canOpenThread: () => true, onOpenThread: async task => reads.push(task.taskId) });
  const task = activity({ taskId: 'old-spawn', status: 'pendingInit', prompt: 'original assignment' });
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
});

test('native details show public output and actions without assignment or private reasoning', () => {
  const { view, body } = viewHarness();
  const task = activity({ prompt: 'ASSIGNMENT_NOT_OUTPUT', reasoningText: 'PRIVATE_NOT_OUTPUT',
    result: { output: 'Public update' }, latestAction: { text: 'commandExecution · check · completed' } });
  view.open(task);
  const output = body.children[2].children[1];
  assert.equal(output.textContent, 'Public update');
  assert.match(body.children[1].textContent, /commandExecution/);
  assert.doesNotMatch(output.textContent, /ASSIGNMENT_NOT_OUTPUT|PRIVATE_NOT_OUTPUT/);
  output.scrollTop = 42;
  view.update({ ...task, status: 'failed', error: { message: 'Actual failure' } });
  assert.match(output.textContent, /Actual failure/);
  assert.equal(output.scrollTop, 42);
});

test('child updates preserve controls, focus, details expansion and independent scroll', () => {
  const { view, body, document } = viewHarness();
  const task = activity({ nativeTurnId: 'turn', result: { output: 'initial' } });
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
  assert.equal(output.textWrites, writes);
});

test('closing details never stops a child; explicit stop and terminal dismissal stay distinct', async () => {
  const { view, body, panel, stopped, dismissed, document } = viewHarness();
  const task = activity({ nativeTurnId: 'turn' });
  const row = view.activity(task), summary = row.node.children[0];
  summary.onclick(); view.close();
  assert.equal(panel.classList.contains('hidden'), true);
  assert.deepEqual(stopped, []);
  assert.equal(document.activeElement, summary);
  summary.onclick(); await body.children[3].children[0].onclick();
  assert.deepEqual(stopped, ['spawn']);
  row.update({ ...task, status: 'completed', nativeTurnId: null });
  assert.equal(body.children[3].children[0].disabled, true);
  assert.equal(row.node.children[1].hidden, false);
  assert.equal(body.children[3].children[2].hidden, false);
  row.node.children[1].onclick();
  assert.deepEqual(dismissed, ['spawn']);
  view.open(activity({ taskId: 'unavailable' }));
  assert.equal(body.children[3].children[0].disabled, true);
  await body.children[3].children[0].onclick();
  assert.deepEqual(stopped, ['spawn']);
});

test('explicit native guidance preserves its draft on failure and never stops the child', async () => {
  const calls = []; let reject = true;
  const { view, body, stopped } = viewHarness({ canSteer: () => true,
    onSteer: async (task, text) => { calls.push([task.taskId, text]); if (reject) throw new Error('offline'); } });
  view.open(activity());
  const form = body.children[4], input = form.children[0].children[0], button = form.children[1];
  input.value = 'help with solution'; await form.onsubmit({ preventDefault() {} });
  assert.equal(input.value, 'help with solution'); assert.equal(button.disabled, false);
  reject = false; await form.onsubmit({ preventDefault() {} });
  assert.equal(input.value, ''); assert.equal(calls.length, 2); assert.deepEqual(stopped, []);
  view.update(activity({ status: 'completed' }));
  assert.equal(button.disabled, true);
});

const appSource = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function appSection(start, end) {
  const from = appSource.indexOf(start), to = appSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return appSource.slice(from, to);
}

test('dismissed native results stay hidden when reload replays a pending spawn acknowledgement', () => {
  const item = { type: 'collabAgentToolCall', id: 'old-spawn', tool: 'spawnAgent', status: 'completed',
    receiverThreadIds: ['child'], agentsStates: { child: { status: 'pendingInit' } } };
  const source = nativeWorkerActivity(item, 'main');
  const beforeReload = createNativeWorkerSnapshotStore();
  const completed = beforeReload.save({ ...source, status: 'completed', nativeTurnId: null,
    nativeSnapshotTurnId: 'child-turn', result: { output: 'Finished work' } }, beforeReload.begin(source));
  assert.equal(workerTaskTerminal(completed), true);

  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  createWorkerDismissalStore(storage, 'dismissed').add(workerActivityKey(completed));

  // Refresh loses the child snapshot while retaining the user's dismissal and
  // the original official history item, which never claimed child completion.
  const afterReload = createNativeWorkerSnapshotStore();
  assert.equal(afterReload.resolve(source).status, 'pendingInit');
  const { view, document } = viewHarness();
  const rows = new Map();
  const context = vm.createContext({
    state: { currentThread: { id: 'main' } }, nativeWorkerActivity, workerActivityKey, workerTaskTerminal,
    nativeWorkerSnapshots: afterReload, nativeWorkerRows: rows,
    workerDismissed: createWorkerDismissalStore(storage, 'dismissed'), getWorkerView: () => view,
    itemKey: value => value.id,
    el: (tag, className) => { const node = document.createElement(tag); node.className = className; return node; },
  });
  vm.runInContext(appSection('function renderNativeWorkerActivity(', 'function observeNativeWorkerLifecycle('), context);

  assert.match(context.renderNativeWorkerActivity(item).className, /\bhidden\b/);
  assert.equal(rows.size, 0);

  const newActivity = context.renderNativeWorkerActivity({ ...item, id: 'new-spawn' });
  assert.match(newActivity.className, /worker-card/);
  assert.doesNotMatch(newActivity.className, /\bhidden\b/);
  assert.equal(newActivity.dataset.itemId, 'new-spawn');

  context.state.currentThread.id = 'other-main';
  const otherParent = context.renderNativeWorkerActivity(item);
  assert.match(otherParent.className, /worker-card/);
  assert.doesNotMatch(otherParent.className, /\bhidden\b/);
  assert.equal(rows.size, 2);
});

test('native detail reads official child progress without selecting the child or interrupting Main', async () => {
  const calls = [], updates = [];
  const context = vm.createContext({
    state: { currentThread: { id: 'main' } }, workerEpoch: 2,
    hasRequest: () => true, sameThread: (a, b) => a === b,
    rpc: async (method, params) => {
      calls.push({ method, params });
      return { thread: { id: 'child', turns: [{ id: 'child-turn', status: 'inProgress', items: [
        { type: 'commandExecution', command: 'check', status: 'completed' }, { type: 'agentMessage', text: 'Evidence' },
      ] }] } };
    },
    inferActiveTurnId: thread => thread.turns[0].id, getWorkerView: () => ({ update: task => updates.push(task) }),
    nativeWorkerSnapshots: createNativeWorkerSnapshotStore(), nativeWorkerRows: new Map(), workerActivityKey,
    toast: assert.fail, tr: value => value,
  });
  vm.runInContext(appSection('async function readNativeWorkerDetail(', 'function renderNativeWorkerActivity('), context);
  await context.readNativeWorkerDetail(activity({ taskId: 'native-item', childThreadIds: ['child'] }));
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'thread/read');
  assert.equal(calls[0].params.threadId, 'child'); assert.equal(context.state.currentThread.id, 'main');
  assert.equal(updates[0].nativeTurnId, 'child-turn'); assert.equal(updates[0].result.output, 'Evidence');
});

test('authoritative native reads survive history repaint, isolated by parent and child', () => {
  const store = createNativeWorkerSnapshotStore();
  const spawn = nativeWorkerActivity({ type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child'], agentsStates: { child: { status: 'pendingInit' } } }, 'main');
  const current = { ...spawn, status: 'completed', nativeTurnId: null, nativeSnapshotTurnId: 'turn-1', latestAction: { text: 'list · completed' }, result: { output: 'alpha.txt\nbeta.txt' } };
  store.save(current, store.begin(spawn));
  const { view, body } = viewHarness(), row = view.activity(store.resolve(spawn));
  row.node.children[0].onclick();
  row.update(store.resolve(spawn));
  assert.equal(view.current.status, 'completed'); assert.equal(view.current.result.output, current.result.output);
  assert.equal(body.children[3].children[0].disabled, true);
  view.close(); row.node.children[0].onclick(); assert.equal(view.current.status, 'completed');
  assert.equal(store.resolve({ ...spawn, supervisorThreadId: 'other' }).status, 'pendingInit');
  assert.equal(store.resolve({ ...spawn, childThreadIds: ['different'] }).status, 'pendingInit');
  assert.equal(store.resolve({ ...spawn, taskId: 'wait' }).status, 'completed');
});

test('real child lifecycle supersedes snapshots while duplicate events preserve pending reads', () => {
  const store = createNativeWorkerSnapshotStore(), task = activity({ childThreadIds: ['child'], status: 'completed',
    nativeSnapshotTurnId: 'turn-1', nativeTurnId: null, result: { output: 'old result' } });
  store.save(task, store.begin(task));
  const token = store.begin(task);
  store.observe('main', 'child', { turnId: 'turn-1', status: 'completed' });
  assert.ok(store.save(task, token));
  const stale = store.begin(task);
  store.observe('main', 'child', { turnId: 'turn-2', status: 'inProgress' });
  assert.equal(store.save(task, stale), null);
  const next = store.resolve(task);
  assert.equal(next.status, 'inProgress'); assert.equal(next.nativeTurnId, 'turn-2'); assert.equal(next.result.output, '');
  store.observe('main', 'child', { turnId: 'turn-2', status: 'completed', output: 'new result' });
  assert.equal(store.resolve(task).result.output, 'new result'); assert.equal(store.resolve(task).nativeTurnId, null);
});

test('overlapping child reads accept only the newest response', () => {
  const store = createNativeWorkerSnapshotStore(), task = activity({ childThreadIds: ['child'] });
  const stale = store.begin(task), current = store.begin(task);
  assert.equal(store.save({ ...task, result: { output: 'stale' } }, stale), null);
  assert.ok(store.save({ ...task, result: { output: 'current' } }, current));
  assert.equal(store.resolve(task).result.output, 'current');
});
