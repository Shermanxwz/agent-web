import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { approvalDestination, approvalSite } from '../src/companions/approval.mjs';
import { createGeminiCardProbe, geminiFinishedHint, readGeminiCard, readGeminiCardMeta } from '../src/companions/gemini-approval.mjs';
import { GeminiStore } from '../src/companions/gemini-store.mjs';
import { createGeminiBridgeHandler } from '../src/gemini-bridge.mjs';

const task = 'https://gemini.google.com/app/scheduled_task';
const target = approvalSite('gemini', task).target;
const card = { id: target + '-2', target, pending: true };
const working = { thread_id: 'main', turn_id: 'turn1', state: 'working', approval_hint: false,
  status_text: '正在通过 MemoryBridge 登录 LabHost 测试主机巡检系统负载、服务与容器状态…' };

test('visible CWeb grants include a one-time choice and ignore the durable option, with no payload read', () => {
  function item(disabled, app = 'Cweb Chatgpt ChatGPT Custom MCP Hub', labels = ['不允许', '允许']) {
    return {
      get innerText() { throw new Error('must not inspect card text'); },
      querySelector: s => s === 'h3' ? { textContent: app } : null,
      querySelectorAll: () => labels.map(textContent => ({
        textContent, disabled, getAttribute: () => null, checkVisibility: () => true,
      })),
    };
  }
  const cards = [item(true), item(false, 'Other app')];
  const doc = { location: new URL(task), querySelectorAll: () => cards };
  assert.equal(readGeminiCard(doc), -1);
  cards.push(item(false));
  assert.equal(readGeminiCard(doc), 2);
  cards.push(item(false, undefined, ['Don’t allow', 'Allow']));
  assert.equal(readGeminiCard(doc), 3);
  cards.push(item(false, undefined, ['不允许', '允许一次', '始终允许']));
  assert.equal(readGeminiCard(doc), 4);
  cards.push(item(false, undefined, ['不允许', '始终允许']));
  assert.equal(readGeminiCard(doc), null);
  cards.push(item(false, undefined, ['Allow']));
  assert.equal(readGeminiCard(doc), null);
  doc.location = new URL('https://gemini.google.com.example/app/x');
  assert.equal(readGeminiCard(doc), null);
});

test('probe stays on the local raw socket, ignores unrelated and ambiguous tabs and returns opaque identifiers', async () => {
  const cloud = { cloudBrowserUrl: 'https://browser.test', cloudBrowserAdminUrl: 'http://localhost' };
  const tab = { type: 'page', id: '12345678', url: task + '?private', webSocketDebuggerUrl: 'ws://other.test/' };
  const tabs = [tab, { ...tab, url: 'https://gemini.google.com/app/other' }];
  const sockets = [];
  class Socket {
    constructor(url) { sockets.push(url); queueMicrotask(() => this.onopen()); }
    send(msg) {
      assert.equal(JSON.parse(msg).method, 'Runtime.evaluate');
      this.onmessage({ data: JSON.stringify({ id: 1, result: { result: { value: 2 } } }) });
    }
    close() {}
  }
  const probe = createGeminiCardProbe({ ...cloud, cloudBrowserRawCdpPort: 19900 }, {
    Socket, fetchImpl: async (url, opts) => {
      assert.equal(url, 'http://127.0.0.1:19900/json/list');
      assert.equal(opts.redirect, 'error');
      return { ok: true, json: async () => tabs };
    },
  });
  assert.equal(await probe(), null);
  assert.equal(await probe('not-a-target'), null);
  assert.deepEqual(await probe(target), card);
  assert.deepEqual(sockets, ['ws://127.0.0.1:19900/devtools/page/12345678']);
  assert.equal(createGeminiCardProbe({}), null);
  assert.equal(createGeminiCardProbe({ ...cloud, cloudBrowserRawCdpPort: 0 }), null);
});

function harness(t, cardProbe, signalNativeApproval, reviewRelayActive, hubOptions = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [], pushes = [];
  const api = createGeminiBridgeHandler({
    config: {}, cardProbe, reviewRelayActive, cardPollMs: 10, approvalConfirmDelayMs: 50,
    json: (_, status, data) => data, requireAuth: () => true,
    onEvent: ev => events.push(ev),
    companionsHub: { ...hubOptions, gemini: { enabled: true, signalNativeApproval, signalWebEnd: hubOptions.signalWebEnd, request: async () => ({ status: 200, data: {
      activeRun: working, threads: [{ id: 'main', activeRun: working }],
    } }) } },
    pushService: { watch() {}, observe(ev, _, title) {
      if (ev.method === 'turn/completed') pushes.push({ id: ev.params.turn.id, title });
    } },
  });
  t.after(() => api.stopEventRelay());
  const send = api._handleUpstreamEvent;
  return { api, send, pushes, events, tick: async (ms = 10) => { t.mock.timers.tick(ms); await setImmediate(); } };
}

test('withdrawal removes only the matching Gemini run and preserves a promoted turn on replay', t => {
  const { api, send, events } = harness(t, null);
  const first = { ...working, state: 'dispatched', cooldown_wake_at: '2026-12-17T03:43:10Z' };
  const other = { ...working, thread_id: 'other', turn_id: 'turn3' };
  const next = { ...working, turn_id: 'turn2' };
  const threads = activeRun => [{ id: 'main', activeRun }, { id: 'other', activeRun: other }];
  const withdraw = (turnId, run) => send({ type: 'message_withdrawn', threadId: 'main',
    messageId: 'msg-' + turnId, turnId, run, threads: threads(run) });
  send({ type: 'connected', runs: { main: first, other }, threads: threads(first) });
  withdraw(first.turn_id, next);
  assert.equal(api.getSnapshot().runs.main.turn_id, next.turn_id);
  assert.equal(events.at(-1).run.turn_id, next.turn_id);
  withdraw(first.turn_id, null);
  assert.equal(api.getSnapshot().runs.main.turn_id, next.turn_id);
  assert.equal(events.at(-1).run.turn_id, next.turn_id);
  withdraw(next.turn_id, null);
  assert.equal(api.getSnapshot().runs.main, undefined);
  assert.equal(api.getSnapshot().runs.other.turn_id, other.turn_id);
  assert.equal(events.at(-1).run, null);
  send({ type: 'threads', threads: [{ id: 'main', activeRun: null }] });
  assert.deepEqual(api.getSnapshot().runs, {});
});

test('web completion without MCP final is a reversible display hint, not a task outcome or approval', async t => {
  let value = { target, web_ended: true };
  const { api, send, tick, events, pushes } = harness(t, async () => value);
  send({ type: 'connected', runs: { main: working } });
  await tick();
  assert.equal(api.getSnapshot().runs.main.web_ended, true);
  assert.equal(api.getSnapshot().runs.main.state, 'working');
  assert.equal(events.at(-1).type, 'status');
  assert.equal(working.web_ended, undefined);
  const state = await api({ method: 'GET' }, {}, new URL('http://localhost/api/gemini/state'));
  assert.equal(state.activeRun.web_ended, true);
  assert.equal(state.activeRun.approval_target, target);
  assert.equal(state.activeRun.approval_hint, false);
  assert.equal(working.approval_target, undefined);
  assert.equal(state.threads[0].activeRun.web_ended, true);
  const count = events.length;
  await tick();
  assert.equal(events.length, count);
  assert.deepEqual(pushes, []);
  send({ type: 'reply_chunk', message: { id: 'draft', thread_id: 'main', turn_id: working.turn_id, streaming: true } });
  assert.ok(!api.getSnapshot().runs.main.web_ended);
  send({ type: 'status', run: { ...working, status_text: 'New progress' } });
  await tick();
  assert.ok(!api.getSnapshot().runs.main.web_ended);
  value = card;
  await tick();
  assert.equal(api.getSnapshot().runs.main.approval_confirmed, true);
  assert.ok(!api.getSnapshot().runs.main.web_ended);
  assert.equal(pushes.length, 1);
  send({ type: 'turn_expired', threadId: 'main', message: { turn_id: working.turn_id } });
  assert.equal(api.getSnapshot().runs.main, undefined);
});

test('delayed web completion hint cannot replace a newer update or a new turn', async t => {
  let future = Promise.withResolvers();
  const { api, send, tick, pushes } = harness(t, () => future.promise);
  send({ type: 'connected', runs: { main: working } });
  await tick();
  send({ type: 'status', run: { ...working, updated_at: '2026-01-01T12:00:00Z' } });
  future.resolve({ target, web_ended: true });
  await setImmediate();
  assert.ok(!api.getSnapshot().runs.main.web_ended);
  future = Promise.withResolvers();
  await tick();
  send({ type: 'status', run: { ...working, turn_id: 'turn2' } });
  future.resolve({ target, web_ended: true });
  await setImmediate();
  assert.equal(api.getSnapshot().runs.main.turn_id, 'turn2');
  assert.ok(!api.getSnapshot().runs.main.web_ended);
  assert.deepEqual(pushes, []);
});

test('the Gemini index defers to automatic review but still alerts for a later stuck card', async t => {
  let result = card, state = null;
  const { send, tick, pushes } = harness(t, async () => result, null, undefined, {
    unattendedReview: () => true, reviewHistory: { read: () => state },
  });
  send({ type: 'connected', runs: { main: working } });
  await tick();
  assert.equal(pushes.length, 0);
  state = { state: 'closed', updated_at: new Date().toISOString() };
  await tick(60);
  assert.equal(pushes.length, 0);
  result = { ...card, pending: false };
  await tick();
  state.updated_at = new Date(Date.now() - 20000).toISOString();
  result = { ...card, id: target + '-next' };
  await tick();
  await tick(60);
  assert.equal(pushes.length, 1);
  await tick(100);
  assert.equal(pushes.length, 1);
  result = { ...card, id: target + '-manual' };
  state = { state: 'manual', needs_owner: true };
  await tick();
  await tick(60);
  assert.equal(pushes.length, 1, 'the full relay already sent the owner a reminder');
});

test('missed Gemini hint is recovered on startup, survives state refresh, deduplicates and clears on decision', async t => {
  let result = null;
  const { api, send, tick, events, pushes } = harness(t, async () => result);
  send({ type: 'connected', runs: { main: working } });
  await tick(120000);
  assert.equal(pushes.length, 0, 'elapsed time alone is not approval');
  result = card;
  await tick();
  assert.equal(events.at(-1).run.approval_confirmed, true);
  assert.equal(events.at(-1).run.approval_card, card.id);
  assert.equal(working.approval_hint, false);
  assert.equal(approvalDestination(pushes[0].id), 'gemini:' + target);
  assert.doesNotMatch(pushes[0].title, /MemoryBridge|LabHost/);
  const state = await api({ method: 'GET' }, {}, new URL('http://localhost/api/gemini/state'));
  assert.equal(state.activeRun.approval_confirmed, true);
  assert.equal(state.threads[0].activeRun.approval_card, card.id);
  await tick();
  result = null;
  await tick();
  assert.equal(api.getSnapshot().runs.main.approval_confirmed, true);
  send({ type: 'status', threadId: 'main', run: { ...working, status_text: 'still busy' } });
  assert.equal(api.getSnapshot().runs.main.approval_card, card.id);
  await tick();
  assert.equal(pushes.length, 1);
  result = { ...card, pending: false };
  await tick();
  assert.equal(events.at(-1).run.approval_confirmed, false);
  assert.equal(pushes.length, 1);
  result = { ...card, id: target + '-3' };
  await tick();
  assert.equal(pushes.length, 2);
  send({ type: 'turn_stopped', threadId: 'main', message: { turn_id: 'turn1' } });
  await tick();
  assert.equal(api.getSnapshot().runs.main, undefined);
});

test('only one alert for model hint plus card, and no alert for a stale probe or unrelated threads', async t => {
  const late = Promise.withResolvers();
  let probes = 0;
  const { send, tick, pushes, api } = harness(t, () => ++probes === 1 ? late.promise : card);
  send({ type: 'status', run: working });
  await tick();
  send({ type: 'status', run: { ...working, turn_id: 'other', approval_hint: true } });
  late.resolve(card);
  await setImmediate();
  assert.equal(pushes.length, 0);
  await tick();
  await tick(100);
  assert.equal(pushes.length, 1);
  send({ type: 'connected', runs: { main: working, other: { ...working, thread_id: 'other', turn_id: 'other' } } });
  const before = probes;
  await tick();
  assert.equal(probes, before);
  api.stopEventRelay();
  await tick();
  assert.equal(pushes.length, 1);
});

test('pickup replaces the obsolete scheduled email step with a cancellation', () => {
  const store = new GeminiStore({ stateDir: '.' });
  store.save = async () => {};
  const msg = store.addUserMessage({ text: 'test' });
  store.updateMessageDelivery(msg.id, { status: 'cooldown_scheduled', scheduledWakeAt: new Date(Date.now() + 50000).toISOString(), stepText: '预约冷却归零' });
  store.getPendingItems();
  assert.equal(msg.delivery.provider, 'hot_standby');
  assert.equal(msg.delivery.scheduledWakeAt, null);
  const run = store.state.runs.main;
  assert.ok(!run.cooldown_wake_at);
  assert.ok(run.steps.some(s => /已取消备用/.test(s.text)));
  assert.ok(!run.steps.some(s => /预约冷却/.test(s.text)));
});

test('task and standalone overlap cannot steal an unbound approval or expose internal events', async t => {
  const native = [];
  let probes = 0;
  let observed = card;
  const { send, tick, api, events, pushes } = harness(t, async () => { probes++; return observed; }, r => native.push(r));
  const task = { ...working, thread_id: 'cweb_task', turn_id: 'flow1' };
  send({ type: 'connected', runs: { main: working, cweb_task: task } });
  assert.equal(api.getSnapshot().runs.cweb_task, undefined);
  await tick(30000);
  assert.equal(probes, 0);
  assert.equal(pushes.length + native.length, 0);
  send({ type: 'reply', threadId: 'main', final: true, message: { role: 'assistant', ...working, id: 'final' } });
  const baseline = events.length;
  await tick();
  assert.equal(native.length, 1);
  assert.equal(native[0].turn_id, 'flow1');
  assert.equal(native[0].approval_card, card.id);
  await tick();
  assert.equal(native.length, 1);
  observed = { ...card, pending: false };
  await tick();
  assert.equal(native.at(-1).approval_hint, false);
  assert.equal(events.length, baseline);
  assert.equal(pushes.length, 1, 'only the final was sent to independent chat');
});

test('delayed final does not clear another approval, and unique concurrent targets are routed separately', async t => {
  const other = approvalSite('gemini', 'https://gemini.google.com/app/other').target;
  const native = [];
  const { send, tick, api, pushes } = harness(t, async target => ({ id: target + '-2', target, pending: true }), r => native.push(r));
  const task = { ...working, thread_id: 'cweb_test', turn_id: 'bench', approval_target: other };
  send({ type: 'connected', runs: { main: { ...working, approval_target: target }, cweb_test: task } });
  await tick();
  await tick();
  assert.equal(native[0].approval_target, other);
  assert.equal(approvalDestination(pushes[0].id), 'gemini:' + target);
  send({ type: 'reply', threadId: 'main', final: true, message: { ...working, turn_id: 'older', id: 'final' } });
  assert.equal(api.getSnapshot().runs.main.approval_card, card.id);
});

test('on restart a verified original approval protects its stale Gemini pickup without sending it again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oweb-approval-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new GeminiStore({ stateDir: dir });
  await store.init();
  const msg = store.addUserMessage({ text: 'test' });
  store.getPendingItems();
  const old = new Date(Date.now() - 34 * 60_000).toISOString();
  msg.picked_up_at = old;
  msg.progress.last_progress_at = old;
  await store.save();
  const checkApproval = async () => ({ id: 'native', target, data: { deny: 'Deny', allow: 'Allow once' },
    binding: { thread: msg.thread_id, turn: msg.turn_id, provider: 'gemini' } });
  const same = new GeminiStore({ stateDir: dir });
  await same.init({ checkApproval });
  assert.equal(same.state.runs.main.turn_id, msg.turn_id);
  assert.equal(same.expireStaleWorking(), 0);
  assert.equal(same.getTaskSnapshot({ threadId: 'main', turnId: msg.turn_id }).status, 'needs_approval');
  const lost = new GeminiStore({ stateDir: dir });
  await lost.init({ checkApproval: async () => { throw new Error('disconnected'); } });
  assert.equal(lost.state.messages[0].turn_status, 'expired');
  assert.equal(lost.state.runs.main, undefined);
  const recovered = new GeminiStore({ stateDir: dir });
  await recovered.init({ checkApproval });
  assert.equal(recovered.state.runs.main.turn_id, msg.turn_id);
  assert.equal(recovered.state.messages[0].turn_status, 'working');
  assert.equal(recovered.state.messages[0].progress.finished_at, undefined);
  assert.equal(recovered.state.messages[0].picked_up_at, old);
  assert.equal(recovered.state.doorbellSeq, store.state.doorbellSeq);
  assert.equal(recovered.state.messages.length, 1);
  assert.equal(recovered.pendingCard(msg), true);
  assert.equal(recovered.pendingCard({ ...msg, turn_id: 'other' }), false);
  assert.doesNotMatch(JSON.stringify(recovered.state), /Allow once/);
});

test('startup never replays a stopped, superseded, ambiguous, or unrelated turn', async () => {
  const store = new GeminiStore({ stateDir: '.' });
  const base = { role: 'user', thread_id: 'main', turn_id: 'turn_gemini_test', picked_up_at: new Date().toISOString(),
    turn_status: 'expired', progress: { phase: 'expired' } };
  const binding = { thread: 'main', turn: base.turn_id, provider: 'gemini' };
  const testCase = async (changes, rest, override) => {
    store.state.messages = [{ ...base, ...changes }, ...rest];
    assert.equal(await store.restoreWebApproval(async () => ({
      id: 'verified', target, data: { deny: 'Deny', allow: 'Allow once' }, binding: { ...binding, ...override },
    })), false);
    assert.ok(!store.pendingCard);
  };
  await testCase({ stopped_at: base.picked_up_at }, [], {});
  await testCase({ turn_status: 'interrupted' }, [], {});
  await testCase({}, [{ ...base, turn_id: 'turn_new' }], {});
  await testCase({}, [{ ...base, role: 'assistant', final: true, turn_status: 'replied' }], {});
  await testCase({}, [], { turn: 'turn_other' });
  await testCase({}, [], { provider: 'dots' });
  await testCase({}, [], { thread: 'other' });
  store.state.interactions = [{ thread_id: 'main', status: 'pending' }];
  await testCase({}, [], {});
});

test('active browser relay owns task notices while the Gemini probe still serves standalone chats', async t => {
  const events = [];
  const other = approvalSite('gemini', 'https://gemini.google.com/app/task').target;
  const { send, tick, pushes } = harness(t, async target => ({
    id: target + '-2', target, pending: true,
  }), r => events.push(r), () => true);
  const task = { ...working, thread_id: 'cweb_task', turn_id: 'flow1', approval_target: other };
  send({ type: 'connected', runs: { main: { ...working, approval_target: target }, cweb_task: task } });
  await tick();
  await tick();
  assert.equal(events.length, 0);
  assert.equal(approvalDestination(pushes[0].id), 'gemini:' + target);
});

test('readGeminiCard discovers version-drifted remy-confirmation-card-v3 with h2 heading', () => {
  const v3Card = {
    localName: 'remy-confirmation-card-v3',
    querySelector: s => s.includes('h2') ? { textContent: 'Cweb Chatgpt ChatGPT Custom MCP Hub' } : null,
    querySelectorAll: () => ['不允许', '允许'].map(textContent => ({
      textContent, disabled: false, getAttribute: () => null, checkVisibility: () => true,
    })),
  };
  let walked = false;
  const doc = {
    location: new URL(task),
    body: {},
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => (walked ? null : (walked = true, v3Card)) }),
  };
  assert.equal(readGeminiCard(doc), 1);
});

test('readGeminiCardMeta extracts opaque container token and generating state without reading innerText', () => {
  const container = { id: '1111111111111111' };
  const makeCard = (c) => ({
    get innerText() { throw new Error('must not read innerText'); },
    closest: sel => sel === '.conversation-container[id]' ? c : null,
    querySelector: s => s === 'h3' ? { textContent: 'Cweb Chatgpt ChatGPT Custom MCP Hub' } : null,
  });
  const c1 = makeCard({ id: '2222222222222222' });
  const c2 = makeCard(container);
  const c3 = makeCard(container);
  let stopVisible = true;
  const doc = {
    querySelectorAll: sel => sel === 'remy-confirmation-card-v2'
      ? [c1, c2, c3]
      : sel === 'button,[role="button"]'
        ? [{ getAttribute: a => a === 'aria-label' ? '停止回答' : null, textContent: '', checkVisibility: () => stopVisible }]
        : [],
    querySelector: () => null,
  };
  assert.deepEqual(readGeminiCardMeta(doc), { token: '1111111111111111-2', generating: true });
  stopVisible = false;
  assert.deepEqual(readGeminiCardMeta(doc), { token: '1111111111111111-2', generating: false });
});

test('probe pins configured conversation path across multiple tabs, uses opaque token IDs, and guards resync reloads by activeViewers', async () => {
  const cloud = {
    cloudBrowserUrl: 'https://browser.test',
    cloudBrowserAdminUrl: 'http://127.0.0.1:18926',
    cloudBrowserAdminToken: 'secret-token',
    cloudBrowserRawCdpPort: 19901,
    cloudBrowserCompanionPaths: { gemini: '/app/scheduled_task' },
  };
  const tabs = [
    { type: 'page', id: 'tab_main_1234', url: task },
    { type: 'page', id: 'tab_other_5678', url: 'https://gemini.google.com/app/other_chat' },
  ];
  let activeViewers = 0;
  const methods = [];
  const sockets = [];
  class Socket {
    constructor(url) { sockets.push(url); queueMicrotask(() => this.onopen()); }
    send(msg) {
      const req = JSON.parse(msg);
      methods.push(req.method);
      if (req.method === 'Page.reload') {
        this.onmessage({ data: JSON.stringify({ id: req.id, result: {} }) });
        return;
      }
      this.onmessage({ data: JSON.stringify({
        id: req.id,
        result: { result: { value: { index: 4, token: '1111111111111111-1', generating: false, ended: false } } },
      }) });
    }
    close() {}
  }
  const probe = createGeminiCardProbe(cloud, {
    Socket,
    fetchImpl: async (url) => {
      if (url.endsWith('/json/list')) return { ok: true, json: async () => tabs };
      if (url.endsWith('/internal/status')) return { ok: true, json: async () => ({ running: true, activeViewers }) };
      throw new Error('unexpected url: ' + url);
    },
  });
  const observed = await probe();
  assert.deepEqual(observed, { target, id: target + '-1111111111111111-1', pending: true, generating: false });
  assert.equal(approvalDestination('approval:turn1:gemini:' + observed.id + ':' + target), 'gemini:' + target);
  assert.deepEqual(sockets, ['ws://127.0.0.1:19901/devtools/page/tab_main_1234']);

  // Viewer active: must NOT reload the tab.
  activeViewers = 1;
  assert.deepEqual(await probe('', '', { resync: true }), { target, resynced: false, viewer_active: true });
  assert.equal(methods.filter(m => m === 'Page.reload').length, 0);

  // No viewer active: reloads only the pinned tab via raw loopback CDP.
  activeViewers = 0;
  assert.deepEqual(await probe('', '', { resync: true }), { target, resynced: true });
  assert.equal(methods.filter(m => m === 'Page.reload').length, 1);
});

test('automatic reload requires an explicit count of zero viewers', async () => {
  const cloud = { cloudBrowserUrl: 'https://browser.test', cloudBrowserAdminUrl: 'http://localhost',
    cloudBrowserAdminToken: 'test', cloudBrowserCompanionPaths: { gemini: '/app/scheduled_task' } };
  let sockets = 0;
  for (const activeViewers of [undefined, null, false, '', '0', 1]) {
    const probe = createGeminiCardProbe(cloud, {
      Socket: class { constructor() { sockets++; throw new Error('Unexpected CDP connection'); } },
      fetchImpl: async url => ({ ok: true, json: async () => url.endsWith('/json/list')
        ? [{ type: 'page', id: 'task_1234', url: task }]
        : { running: true, activeViewers } }),
    });
    assert.equal((await probe('', '', { resync: true })).resynced, false);
  }
  assert.equal(sockets, 0);
});

test('a closed or navigated task tab cannot redirect a probe or reload to a personal chat', async () => {
  const tab = { type: 'page', id: 'task_1234', url: task };
  const other = { ...tab, url: 'https://gemini.google.com/app/unrelated' };
  let tabs = [other];
  const cloud = { cloudBrowserUrl: 'https://browser.test', cloudBrowserAdminUrl: 'http://localhost',
    cloudBrowserAdminToken: 'test', cloudBrowserCompanionPaths: { gemini: '/app/scheduled_task' } };
  const stubs = {
    Socket: class { constructor() { throw new Error('Unexpected CDP connection'); } },
    fetchImpl: async url => {
      if (url.endsWith('/json/list')) return { ok: true, json: async () => tabs };
      tabs = [other];
      return { ok: true, json: async () => ({ running: true, activeViewers: 0 }) };
    },
  };
  const probe = createGeminiCardProbe(cloud, stubs);
  assert.equal(await probe(), null);
  assert.equal(await probe('', '', { resync: true }), null);
  tabs = [tab];
  assert.equal(await probe('', '', { resync: true }), null);
  const unpinned = createGeminiCardProbe({ ...cloud, cloudBrowserCompanionPaths: {} }, stubs);
  assert.equal(await unpinned('', '', { resync: true }), null);
});

test('a visible stop button can repeat its accessible label in its text', () => {
  const button = { textContent: 'Stop generating', getAttribute: () => 'Stop generating' };
  const doc = { querySelectorAll: s => s === 'button,[role="button"]' ? [button] : [] };
  assert.equal(readGeminiCardMeta(doc).generating, true);
});

test('a late resolved observation releases the old card ID without deciding for the next turn', async t => {
  let observed = card;
  const { api, send, tick, pushes } = harness(t, async () => observed);
  send({ type: 'connected', runs: { main: working } });
  await tick();
  send({ type: 'status', run: { ...working, turn_id: 'turn2' } });
  await tick();
  assert.equal(pushes.length, 1, 'a lingering live card stays with its original owner');
  observed = { ...card, pending: false };
  await tick();
  assert.equal(api.getSnapshot().runs.main.approval_hint, false);
  observed = card;
  await tick();
  assert.equal(pushes.length, 2, 'a later request can reuse the legacy ordinal');
  assert.equal(api.getSnapshot().runs.main.turn_id, 'turn2');
});

test('silent frozen Gemini tab auto-resyncs with cooldown and recovers hidden approval card, while resolved card IDs do not block later turns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = Date.parse('2026-12-13T15:14:12.000Z');
  const events = [], pushes = [], calls = [];
  let resynced = false;
  let cardNow = { target, id: target + '-4', pending: false, generating: false };
  const api = createGeminiBridgeHandler({
    config: {},
    cardPollMs: 10,
    staleResyncMs: 45_000,
    resyncCooldownMs: 90_000,
    maxResyncsPerSilence: 2,
    now: () => clock,
    cardProbe: async (tgt, turnId, opts) => {
      calls.push({ tgt, turnId, resync: Boolean(opts?.resync) });
      if (opts?.resync) {
        resynced = true;
        cardNow = { target, id: target + '-1111111111111111-1', pending: true, generating: false };
        return { target, resynced: true };
      }
      return cardNow;
    },
    json: (_, status, data) => data,
    requireAuth: () => true,
    onEvent: ev => events.push(ev),
    companionsHub: { gemini: { enabled: true } },
    pushService: { watch() {}, observe(ev, _, title) {
      if (ev.method === 'turn/completed') pushes.push({ id: ev.params.turn.id, title });
    } },
  });
  t.after(() => api.stopEventRelay());
  const tick = async (ms = 10) => { t.mock.timers.tick(ms); await setImmediate(); };
  const run1 = {
    thread_id: 'main',
    turn_id: 'turn_gemini_wave2a_12345678',
    state: 'working',
    approval_hint: false,
    started_at: '2026-12-13T13:54:33.000Z',
    updated_at: '2026-12-13T15:14:12.000Z',
    progress: { last_progress_at: '2026-12-13T15:14:12.000Z', stamp: 's1' },
  };
  api._handleUpstreamEvent({ type: 'connected', runs: { main: run1 } });
  // At 20s silence (<45s): no resync yet.
  clock += 20_000;
  await tick();
  assert.equal(resynced, false);
  assert.equal(pushes.length, 0);

  // At 50s silence (>=45s) with generating: false -> triggers auto-resync reload!
  clock += 30_000;
  await tick();
  assert.equal(resynced, true);
  assert.equal(calls.filter(c => c.resync).length, 1);

  // Next poll reads the freshly synced DOM and immediately detects & pushes the card!
  await tick();
  assert.equal(api.getSnapshot().runs.main.approval_confirmed, true);
  assert.equal(api.getSnapshot().runs.main.approval_card, target + '-1111111111111111-1');
  assert.equal(pushes.length, 1);

  // Resolve legacy count-only card in turn1, then verify turn2 with the same legacy ID is NOT swallowed.
  cardNow = { target, id: target + '-1111111111111111-1', pending: false, generating: true };
  await tick();
  assert.equal(api.getSnapshot().runs.main.approval_confirmed, false);
  cardNow = { target, id: target + '-4', pending: true, generating: false };
  await tick();
  assert.equal(pushes.length, 2);
  cardNow = { target, id: target + '-4', pending: false, generating: true };
  await tick();
  const run2 = { ...run1, turn_id: 'turn_gemini_wave2b_87654321' };
  api._handleUpstreamEvent({ type: 'status', run: run2 });
  cardNow = { target, id: target + '-4', pending: true, generating: false };
  await tick();
  assert.equal(api.getSnapshot().runs.main.approval_confirmed, true);
  assert.equal(pushes.length, 3);
});

test('geminiFinishedHint still detects completed turn even if a colliding scheduled-failure response follows it', () => {
  const turnId = 'turn_gemini_abc12345_1234abcd';
  const visibleNode = (textContent) => ({
    childElementCount: 0,
    textContent,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ height: 18 }),
    closest: () => null,
  });
  const completedMr = {
    querySelector: sel => sel.includes('status-footer') ? visibleNode('已完成') : null,
    querySelectorAll: sel => sel === 'model-response-content message-content'
      ? [{ querySelectorAll: () => [visibleNode(turnId)] }]
      : [],
  };
  const failedScheduledMr = {
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const doc = {
    location: new URL(task),
    querySelectorAll: sel => sel === 'model-response' ? [completedMr, failedScheduledMr] : [],
  };
  assert.equal(geminiFinishedHint(doc, turnId), true);
  assert.equal(geminiFinishedHint(doc, 'turn_gemini_other000_deadbeef'), false);
});

test('readGeminiCardMeta flags anyPending for native non-CWeb cards and suppresses unnecessary auto-resync', async t => {
  const makeBtn = (textContent, disabled, ariaLabel = null) => ({
    textContent,
    disabled,
    getAttribute: a => a === 'aria-disabled' ? String(disabled) : a === 'aria-label' ? ariaLabel : null,
    checkVisibility: () => true,
  });
  const resolvedWithChevron = {
    querySelector: s => s === 'h3' ? { textContent: '运行命令' } : null,
    querySelectorAll: () => [makeBtn('', false, '展开文字'), makeBtn('不允许', true), makeBtn('允许', true)],
  };
  const activeRunCmd = {
    querySelector: s => s === 'h3' ? { textContent: '运行命令' } : null,
    querySelectorAll: () => [makeBtn('不允许', false), makeBtn('允许', false)],
  };
  const docResolved = { querySelectorAll: sel => sel === 'remy-confirmation-card-v2' ? [resolvedWithChevron] : [], querySelector: () => null };
  assert.deepEqual(readGeminiCardMeta(docResolved), { token: '', generating: false });
  const docActive = { querySelectorAll: sel => sel === 'remy-confirmation-card-v2' ? [resolvedWithChevron, activeRunCmd] : [], querySelector: () => null };
  assert.deepEqual(readGeminiCardMeta(docActive), { token: '', generating: false, anyPending: true });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = Date.parse('2026-12-14T02:19:00.000Z');
  const resyncCalls = [];
  const api = createGeminiBridgeHandler({
    config: {},
    cardPollMs: 10,
    staleResyncMs: 45_000,
    now: () => clock,
    cardProbe: async (_tgt, _turnId, opts) => {
      if (opts?.resync) { resyncCalls.push(true); return { target, resynced: true }; }
      return { target, id: target + '-1111111111111111-1', pending: false, generating: false, any_pending: true };
    },
    json: (_, _s, d) => d,
    requireAuth: () => true,
    companionsHub: { gemini: { enabled: true } },
  });
  t.after(() => api.stopEventRelay());
  api._handleUpstreamEvent({
    type: 'connected',
    runs: {
      main: {
        thread_id: 'main',
        turn_id: 'turn_gemini_runcmd_12345678',
        state: 'working',
        approval_hint: false,
        started_at: '2026-12-14T02:05:56.000Z',
        updated_at: '2026-12-14T02:14:01.000Z',
        progress: { last_progress_at: '2026-12-14T02:14:01.000Z', stamp: 's1' },
      },
    },
  });
  t.mock.timers.tick(10);
  await setImmediate();
  assert.equal(resyncCalls.length, 0, 'visible native Run Command card must not trigger a redundant tab reload');
});

test('Gemini fallback timer clears when auto-allowed card disappears from DOM or reviewHistory is retrying/submitted/cleared', async t => {
  let result = card, state = null;
  const { api, send, tick, pushes } = harness(t, async () => result, null, undefined, {
    unattendedReview: () => true, reviewHistory: { read: () => state },
  });
  send({ type: 'connected', runs: { main: working } });
  await tick();
  assert.equal(pushes.length, 0);
  assert.equal(api.getSnapshot().runs.main.approval_card, card.id);
  // Card disappears cleanly from live DOM (no card.id, no any_pending) before 10s fallback fires
  result = { target, generating: true };
  await tick();
  assert.equal(api.getSnapshot().runs.main.approval_card, '');
  await tick(100);
  assert.equal(pushes.length, 0, 'removed card must clear fallback timer and never push');

  // While reviewHistory is retrying / submitted, fallback timer stays silent; cleared still allows fallback if card persists
  for (const [idx, st] of ['retrying', 'submitted'].entries()) {
    result = { ...card, id: `${target}-st-${idx}` };
    await tick();
    state = { state: st, updated_at: new Date().toISOString(), needs_owner: false };
    await tick(60);
    assert.equal(pushes.length, 0, `fallback must not push while reviewHistory state is ${st}`);
    result = { ...result, pending: false };
    await tick();
  }
  result = { ...card, id: `${target}-still-stuck` };
  await tick();
  state = { state: 'cleared', updated_at: new Date().toISOString(), needs_owner: false };
  await tick(60);
  assert.equal(pushes.length, 1, 'cleared must not silence a card still visibly pending in DOM');
});

test('a stale submitted receipt cannot suppress the fallback for a persistent Gemini card', async t => {
  const state = { state: 'submitted', updated_at: new Date().toISOString(), needs_owner: false };
  const { send, tick, pushes } = harness(t, async () => card, null, undefined, {
    unattendedReview: () => true, reviewHistory: { read: () => state },
  });
  send({ type: 'connected', runs: { main: working } });
  await tick();
  await tick(60);
  assert.equal(pushes.length, 0);
  state.updated_at = new Date(Date.now() - 20000).toISOString();
  await tick(1100);
  await tick(1100);
  assert.equal(pushes.length, 1);
});

test('Gemini end hint is private to the exact task and stale probes cannot cover newer progress', async t => {
  const calls = [];
  let progress;
  const { api, send, tick, events, pushes } = harness(t, async (_, turnId) => {
    progress?.();
    return { target, web_ended: Boolean(turnId) };
  }, undefined, undefined, { signalWebEnd: (...args) => calls.push(args) });
  const run = { ...working, thread_id: 'cweb_example', turn_id: 'active' };
  send({ type: 'connected', runs: { [run.thread_id]: run } });
  const count = events.length;
  progress = () => send({ type: 'status', run: { ...run, status_text: 'Still working' } });
  await tick();
  assert.equal(calls.length, 0);
  progress = null;
  await tick();
  await tick();
  assert.deepEqual(calls, [[run.thread_id, run.turn_id, target]]);
  assert.equal(api.getSnapshot().runs[run.thread_id], undefined);
  assert.equal(events.length, count);
  assert.equal(pushes.length, 0);
});
