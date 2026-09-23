import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
function harness({ managed = true, writable = true, create } = {}) {
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', hidden: false, attrs: {},
    classList: { remove() {}, add() {} }, setAttribute(k, v) { this.attrs[k] = v; }, focus() { this.focused = true; } }); return nodes.get(id); };
  const calls = [], state = { meta: { workspace: '/ordinary' }, attachments: [] };
  const c = vm.createContext({ state, $: node, Promise, renderCollectionContext() {}, collectionWorkspace: () => managed ? '/collection/project' : '',
    requestAnimationFrame: fn => fn(), requireWebWrite: () => writable, invalidateThreadSelection: () => { state.navigationGeneration = (state.navigationGeneration || 0) + 1; },
    createThread: async cwd => { calls.push(['create', cwd]); const thread = create ? await create() : { id: 'thread-1' }; if (thread) state.currentThread = thread; return thread; },
    closeMobileSidebar: () => calls.push(['close']), setWorkerMode: async enabled => calls.push(['worker', enabled]),
    sendPrompt: async () => calls.push(['send', node('prompt').value]),
  });
  vm.runInContext(section('function openNewThreadModal(', 'function closeNewThreadModal('), c);
  return { c, calls, state, node };
}

test('managed conversation opens directly and double clicks share one official creation', async () => {
  let resolve; const wait = new Promise(r => { resolve = r; });
  const h = harness({ create: () => wait });
  const one = h.c.openNewThreadModal(), two = h.c.openNewThreadModal();
  assert.equal(one, two); await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(h.calls, [['create', '/collection/project']]);
  resolve({ id: 'thread-1' }); await one;
  assert.equal(h.state.managedThreadCreation, null); assert.equal(h.node('prompt').focused, true);
  assert.equal(h.calls.some(([kind]) => kind === 'send'), false);
});

test('first managed prompt and Worker intent survive automatic conversation creation exactly once', async () => {
  const h = harness();
  await h.c.openNewThreadModal({ text: 'Build this', worker: true });
  assert.deepEqual(h.calls, [['create', '/collection/project'], ['close'], ['worker', true], ['send', 'Build this']]);
  const attachment = harness(); attachment.state.attachments = [{ name: 'fixture.txt' }];
  await attachment.c.openNewThreadModal({ text: '' });
  assert.equal(attachment.calls.filter(([kind]) => kind === 'send').length, 1);
});

test('failed or read-only managed creation never sends and remains retryable', async () => {
  let attempts = 0;
  const h = harness({ create: async () => ++attempts === 1 ? null : { id: 'retry' } });
  await h.c.openNewThreadModal({ text: 'keep draft' });
  assert.equal(h.state.managedThreadCreation, null);
  assert.equal(h.calls.some(([kind]) => kind === 'send'), false);
  await h.c.openNewThreadModal({ text: 'keep draft' });
  assert.equal(h.calls.filter(([kind]) => kind === 'send').length, 1);
  const read = harness({ writable: false }); await read.c.openNewThreadModal();
  assert.equal(read.calls.length, 0);
});

test('ordinary workspace retains directory selection and deferred prompt intent', () => {
  const h = harness({ managed: false }); h.c.openNewThreadModal({ text: 'later' });
  assert.equal(h.calls.length, 0); assert.equal(h.node('newThreadCwd').value, '/ordinary');
  assert.equal(h.node('newThreadCwd').readOnly, false); assert.equal(h.node('newThreadModal').attrs['aria-hidden'], 'false');
  assert.equal(h.state.newThreadResolver.text, 'later');
});

test('conversation section moves as one live node, retains controls, and hides when collection collapses', () => {
  const list = { children: ['archive-control', 'conversation-row'] };
  const parent = () => ({ append(n) { n.parentNode = this; } });
  const home = parent(), host = parent(), section = { ...list, setAttribute(k, v) { this[k] = v; } };
  home.append(section);
  const c = vm.createContext({ $: id => ({ threadSection: section, threadSectionHome: home })[id] });
  vm.runInContext(app.slice(app.indexOf('function mountThreadSection('), app.indexOf('function collectionWorkspace(')), c);
  c.mountThreadSection(host); assert.equal(section.parentNode, host); assert.equal(section.hidden, false);
  c.mountThreadSection(null, { hidden: true }); assert.equal(section.parentNode, home); assert.equal(section.hidden, true);
  c.mountThreadSection(host); assert.deepEqual(section.children, list.children);
});


test('a late official creation cannot replace a newer navigation or submit its pending prompt', async () => {
  let resolve; const response = new Promise(r => { resolve = r; });
  const state = { navigationGeneration: 1, meta: {}, currentThread: { id: 'newer-selection' } }, calls = [];
  const c = vm.createContext({ state, collectionWorkspace: () => '/managed', collectionScopeFromLocation: () => ({ collection: 'c', project: 'p' }),
    $: () => ({ value: '', textContent: '' }), historyPagingAvailable: () => false, autonomousParams: (_, p) => p,
    rpc: () => response, refreshThreads: async () => calls.push('refresh'), closeNewThreadModal: () => calls.push('close'),
    renderThread: () => calls.push('render'), requireWebWrite: () => true, tr: x => x, toast: () => calls.push('toast') });
  vm.runInContext(section('async function createThread(', 'function loadedIds(') + section('const createThreadBeforeWriteControl=', 'const interruptBeforeWriteControl='), c);
  const pending = c.createThread('/managed', { navigationGeneration: 1 }); state.navigationGeneration = 2;
  resolve({ thread: { id: 'late-thread' } }); assert.equal(await pending, null);
  assert.deepEqual(calls, ['refresh']); assert.equal(state.currentThread.id, 'newer-selection');
});


test('sending while a new managed conversation opens waits instead of using the previous thread', async () => {
  let resolve; const creation = new Promise(r => { resolve = r; }), sent = [];
  const state = { managedThreadCreation: creation, navigationGeneration: 2, currentThread: { id: 'old' } };
  const c = vm.createContext({ state });
  vm.runInContext(app.split('\n').find(line => line.startsWith('async function sendPrompt()')), c);
  const send = c.sendPrompt();
  c.sendPrompt = () => sent.push(state.currentThread.id);
  state.currentThread = { id: 'new' }; state.managedThreadCreation = null; resolve({ id: 'new' }); await send;
  assert.deepEqual(sent, ['new']);
});

test('navigation away or failed creation keeps the pending draft unsent', async () => {
  for (const result of [null, { id: 'new' }]) {
    let resolve; const creation = new Promise(r => { resolve = r; }), sent = [];
    const state = { managedThreadCreation: creation, navigationGeneration: 2, currentThread: { id: 'old' } };
    const c = vm.createContext({ state });
    vm.runInContext(app.split('\n').find(line => line.startsWith('async function sendPrompt()')), c);
    const send = c.sendPrompt(); c.sendPrompt = () => sent.push(true);
    state.navigationGeneration = 3; resolve(result); await send; assert.deepEqual(sent, []);
  }
});
