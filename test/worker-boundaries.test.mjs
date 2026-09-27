import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildOfficialWorkerMainTurnParams } from '../public/worker-integration.js';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const host = fs.readFileSync(new URL('../public/mcp-app-host.js', import.meta.url), 'utf8');
const slice = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

test('native selections are re-read per conversation and passed as explicit spawn settings without global writes', async () => {
  const globalConfig = { agents: { default_subagent_model: 'user-default' } };
  const selections = { A: { officialWorkerModelId: 'worker-a', officialWorkerReasoningEffort: 'low' }, B: { officialWorkerModelId: 'worker-b', officialWorkerReasoningEffort: 'high' } };
  const c = vm.createContext({ state: { workerModelByThread: {}, workerReasoningByThread: {}, codexConfig: globalConfig },
    workerModeEnabledForThread: () => true, hasRequestField: () => true, effortValue: x => x || '', tr: x => x,
    readWorkerConfiguration: async id => selections[id], officialWorkerModels: () => [{ id: 'worker-a' }, { id: 'worker-b' }],
    modelId: x => x.id, officialWorkerEfforts: () => ['low', 'high'], writeWorkerModelStore() {}, writeWorkerReasoningStore() {},
    rpc() { throw new Error('No global configuration RPC allowed'); },
  });
  vm.runInContext(slice(app, 'function validateOfficialWorkerSettings(', 'function renderEfforts('), c);
  for (const id of ['A', 'B', 'A']) {
    await c.prepareOfficialWorkerTurn(id);
    const request = buildOfficialWorkerMainTurnParams({ threadId: id, model: 'main-model', effort: 'medium' }, { enabled: true, workerModel: c.state.workerModelByThread[id], workerEffort: c.state.workerReasoningByThread[id], planMode: true });
    assert.equal(request.model, 'main-model'); assert.equal(request.effort, 'medium');
    assert.equal(request.collaborationMode.mode, 'plan');
    assert.equal(request.collaborationMode.settings.reasoning_effort, 'medium');
    assert.ok(request.collaborationMode.settings.developer_instructions.includes(JSON.stringify({ model: selections[id].officialWorkerModelId, reasoning_effort: selections[id].officialWorkerReasoningEffort })));
    assert.equal(globalConfig.agents.default_subagent_model, 'user-default');
  }
  selections.A.officialWorkerReasoningEffort = 'high'; await c.prepareOfficialWorkerTurn('A');
  assert.equal(c.state.workerReasoningByThread.A, 'high', 'panel saves apply to the next turn without reactivating mode');
  selections.A.officialWorkerModelId = 'removed-upstream'; await assert.rejects(() => c.prepareOfficialWorkerTurn('A'));
  c.hasRequestField = () => false; await assert.rejects(() => c.prepareOfficialWorkerTurn('B'));
  assert.doesNotMatch(slice(app, 'function validateOfficialWorkerSettings(', 'function renderEfforts('), /config\/batchWrite|config\/value\/write/);
});

function panelHarness() {
  let view = { threadId: 'A', navigationGeneration: 1, homeView: false }, resolveInventory = null, resolveRpc = null, resolveMount = null;
  let calls = 0, mounts = 0;
  const timeline = { children: [], append(node) { node.parent = this; this.children.push(node); } };
  const document = {
    contains: node => timeline.children.includes(node),
    querySelector: selector => selector === '#timeline' ? timeline : timeline.children.find(n => selector.includes(n.dataset.itemId)),
    createElement: () => ({ dataset: {}, children: [], setAttribute() {}, scrollIntoView() {}, append(...nodes) { this.children.push(...nodes); }, remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); } }),
  };
  const c = vm.createContext({ document, readNavigationContext: () => view, standaloneApps: new Map(), items: new Map(), cssEscape: x => x,
    inventory: () => resolveInventory ? resolveInventory.promise : {},
    toolFromInventory: () => ({ title: 'Worker', _meta: { ui: { resourceUri: 'ui://worker' } } }), toolVisibleToApp: () => true,
    rpc: () => { calls++; return resolveRpc ? resolveRpc.promise : {}; },
    mount: () => { mounts++; return resolveMount ? resolveMount.promise : undefined; }, teardown() {}, showError() {},
  });
  vm.runInContext(slice(host, 'export async function openStandaloneMcpApp(', 'window.cwebOpenMcpApp =').replace('export ', ''), c);
  return { c, timeline, open: () => c.openStandaloneMcpApp({ threadId: 'A', server: 'fixture', tool: 'worker_panel' }), calls: () => calls, mounts: () => mounts,
    gate(stage) { const gate = deferred(); if (stage === 'inventory') resolveInventory = gate; if (stage === 'rpc') resolveRpc = gate; if (stage === 'mount') resolveMount = gate; return gate; },
    navigate(threadId) { view = { ...view, threadId, navigationGeneration: view.navigationGeneration + 1 }; timeline.children = []; },
  };
}

test('standalone panel rejects stale inventory, tool and mount replies across A-B and A-B-A', async () => {
  for (const stage of ['inventory', 'rpc', 'mount']) for (const back of [false, true]) {
    const h = panelHarness(), gate = h.gate(stage), opening = h.open();
    await Promise.resolve(); await Promise.resolve();
    h.navigate('B'); if (back) h.navigate('A'); gate.resolve({});
    assert.equal(await opening, null); assert.equal(h.timeline.children.length, 0);
    assert.equal(h.c.items.size, 0); assert.equal(h.c.standaloneApps.size, 0);
    if (stage === 'inventory') assert.equal(h.calls(), 0);
    if (stage === 'rpc') assert.equal(h.mounts(), 0);
  }
});

test('pending panel is deduplicated, close cancels late mount, failure permits retry', async () => {
  const h = panelHarness(), gate = h.gate('rpc'), opening = h.open();
  await Promise.resolve(); await h.open(); assert.equal(h.calls(), 1); assert.equal(h.timeline.children.length, 1);
  h.timeline.children[0].children[0].children[1].onclick(); gate.resolve({});
  assert.equal(await opening, null); assert.equal(h.mounts(), 0);
  const failure = h.gate('rpc'), retrying = h.open(); await Promise.resolve(); failure.reject(new Error('offline'));
  await assert.rejects(retrying, /offline/); assert.equal(h.c.standaloneApps.size, 0);
  h.gate('rpc').resolve({}); assert.ok(await h.open()); assert.equal(h.mounts(), 1);
});

test('stale panel cannot initiate a write after an inventory wait', async () => {
  const gate = deferred(); let current = true, writes = 0;
  const c = vm.createContext({ recordThreadId: () => true, inventory: () => gate.promise, toolFromInventory: () => ({}), toolVisibleToApp: () => true,
    rpc: () => { writes++; }, window: { dispatchEvent() {} }, CustomEvent: class {} });
  vm.runInContext(slice(host, 'async function callServerTool(', 'function recordThreadId('), c);
  const write = c.callServerTool({ threadId: 'A', item: { server: 'fixture' }, isCurrent: () => current }, { name: 'worker_config_set' });
  current = false; gate.resolve({}); await assert.rejects(write, /previous conversation/); assert.equal(writes, 0);
});

test('closing during sandbox handshake releases timer/listeners and cannot deliver a late resource', async () => {
  const listeners = new Set(), timers = new Set(), sent = [];
  const node = () => ({ dataset: {}, classList: { remove() {} }, children: [], querySelector() { return null; },
    setAttribute() {}, append(x) { this.children.push(x); }, replaceChildren(x) { this.children = [x]; }, remove() {} });
  const card = node(); let current = true;
  const record = { item: { server: 'fixture', tool: 'panel', appContext: { resourceUri: 'ui://test' } }, threadId: 'A', isCurrent: () => current };
  const c = vm.createContext({ items: new Map([['id', record]]), sessions: new Map(), MAX_SESSIONS: 32,
    document: { contains: () => current, createElement: node }, resourceUri: i => i.appContext.resourceUri,
    meta: async () => ({}), inventory: async () => ({}), toolFromInventory: () => ({}), toolVisibleToApp: () => true,
    readUiResource: async () => ({ validated: { meta: {}, uri: 'ui://test', html: '<p>fixture</p>' } }),
    normalizeResourceCsp: x => x, buildGrantedPermissions: () => ({}), permissionAllowMap: () => ({}), buildIframeAllow: () => '',
    window: { addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) },
    setTimeout: fn => { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn), location: { origin: 'http://localhost' },
    sandboxProxyUrl: () => '/mcp-sandbox-proxy.html#http%3A%2F%2Flocalhost', onMessage() {}, post: (...args) => sent.push(args), notification: () => ({}),
  });
  vm.runInContext(slice(host, 'async function mountApp(', 'function mount(') + slice(host, 'function teardown(', 'const observer ='), c);
  const mounting = c.mountApp('id', card);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(c.sessions.size, 1); assert.equal(listeners.size, 2); assert.equal(timers.size, 1);
  current = false; c.teardown('id', 'removed'); await mounting;
  assert.equal(c.sessions.size, 0); assert.equal(c.items.size, 0);
  assert.equal(listeners.size, 0); assert.equal(timers.size, 0); assert.equal(sent.length, 0);
});
