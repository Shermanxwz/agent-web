import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalSite } from '../src/companions/approval.mjs';
import { createCloudBrowserHandler } from '../src/cloud-browser.mjs';
import { createCompanionsHub } from '../src/companions/hub.mjs';
import { listGeminiTabs } from '../src/companions/gemini-channels.mjs';
import { uniqueScheduledPath } from '../src/companions/gemini-schedule-pages.mjs';
import { createReviewRelay } from '../src/companions/review-relay.mjs';
import { GeminiStore } from '../src/companions/gemini-store.mjs';
import { createGeminiBridgeHandler } from '../src/gemini-bridge.mjs';

const target = path => approvalSite('gemini', 'https://gemini.google.com' + path).target;
const page = path => ({ title: 'Test', path, target: target(path) });

async function fixture(t, extra = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'oweb-gemini-routes-'));
  const config = { stateDir, geminiStateDir: join(stateDir, 'gm'), geminiResendApiKey: 'fixture',
    geminiDoorbellFrom: 'test@example.test', geminiDoorbellTo: 'owner@example.test',
    geminiAgentMainDoorbellTag: '[CWEB-AGENT-DOORBELL]', cloudBrowserCompanionPaths: { gemini: '/app/shared' } };
  const tabs = [page('/app/first'), page('/u/2/app/second'), page('/app/shared')];
  const mails = [];
  const hub = createCompanionsHub({ config, geminiTabs: async () => tabs, ...extra,
    emailDoorbellTransport: async (_, req) => {
      mails.push(JSON.parse(req.body));
      return { ok: true, json: async () => ({ id: 'fake' }) };
    } });
  await hub.init();
  t.after(async () => { await hub.close(); await rm(stateDir, { recursive: true, force: true }); });
  const post = async body => (await hub.gemini.request('/v1/gemini/channels', { method: 'POST', body })).data;
  return { hub, config, tabs, mails, post, store: hub.geminiStore };
}

test('private page paths stay server-side, selected tabs are rechecked, duplicate and forged bindings fail', async t => {
  const { hub, post, tabs, store, config } = await fixture(t);
  const a = await post({ action: 'create', title: 'First' });
  const b = await post({ action: 'create', title: 'Second' });
  const bind = (channel_id, target) => post({ action: 'bind', channel_id, target, path: '/app/forged' });
  const data = (await hub.gemini.request('/v1/gemini/channels?tabs')).data;
  assert.doesNotMatch(JSON.stringify(data), /\/app\//);
  assert.equal((await bind(a.channelId, data.tabs[0].target)).ok, true);
  assert.equal((await bind(b.channelId, data.tabs[0].target)).error, 'DUPLICATE_CONVERSATION');
  assert.equal((await bind(b.channelId, data.tabs[2].target)).error, 'DUPLICATE_CONVERSATION');
  tabs.splice(1, 1);
  assert.equal((await bind(b.channelId, data.tabs[1].target)).error, 'TAB_CHANGED');
  assert.equal((await bind(b.channelId, 'https://gemini.google.com/app/forged')).error, 'TAB_CHANGED');
  const msg = store.addUserMessage({ threadId: a.threadId, text: 'test' });
  store.getPendingItems({ lane: a.channelId });
  const run = store.updateRunStatus({ threadId: a.threadId, turnId: msg.turn_id, approvalHint: true, approvalUrl: 'https://gemini.google.com/app/forged' });
  assert.equal(run.approval_target, data.tabs[0].target);
  assert.equal(hub.gemini.reviewPath(run.approval_target), '/app/first');
  assert.equal(store.channels.learn(run, { id: 'card', data: { allow: 'yes', deny: 'no' }, ...page('/app/forged'),
    verifiedPath: '/app/forged', binding: { provider: 'gemini', thread: a.threadId, turn: msg.turn_id } }), false);
  await store.flush();
  const loaded = new GeminiStore({ stateDir: config.geminiStateDir, config });
  await loaded.init();
  assert.equal(loaded.state.runs[a.threadId].approval_target, target('/app/first'));
  assert.equal(loaded.channels.forThread(b.threadId).path, '');
  await loaded.flush();
});

test('only raw loopback CDP canonical Gemini conversations are selectable', async () => {
  const tabs = await listGeminiTabs({}, async (url, options) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:19223\/json\/list$/);
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => [
      'https://gemini.google.com/app/page', 'https://gemini.google.com/u/1/app/other',
      'https://gemini.google.com/scheduled', 'https://gemini.google.com/app/page?query=x',
      'https://gemini.google.com/app/another#hash', 'https://gemini.google.com.evil.test/app/bad',
      Object.assign(new URL('https://gemini.google.com/app/bad'), { username: 'account' }).href, 'http://gemini.google.com/app/bad',
    ].map((url, i) => ({ type: 'page', id: 'fixture-' + i, url })) };
  });
  assert.deepEqual(tabs.map(t => t.path), ['/app/page','/u/1/app/other']);
});

test('independent interaction responses cannot wake or be consumed by a shared waiter', async t => {
  const { hub, store, post } = await fixture(t);
  const a = await post({ action: 'create', title: 'A' });
  const msg = store.addUserMessage({ threadId: a.threadId, text: 'hello' });
  store.getPendingItems({ lane: a.channelId });
  const card = store.createInteraction({ threadId: a.threadId, turnId: msg.turn_id, title: 'test' });
  const poll = async args => (await hub.mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'companion_check_pending', arguments: { companion: 'gemini', wait_seconds: 2, after_seq: msg.doorbell_seq, ...args } } })).result.structuredContent;
  const shared = poll({});
  const single = poll({ channel_id: a.channelId });
  for (let n = 0; n < 100 && hub.gemini.getSidebarState().doorbell.activeWaiters < 2; n++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(hub.gemini.getSidebarState().doorbell.activeWaiters, 2);
  const res = await hub.gemini.request('/v1/gemini/interact', { method: 'POST', body: { interaction_id: card.id, action_id: 'approve' } });
  assert.equal(res.data.delivery.wokenWaiters, 1);
  assert.equal((await single).interaction_responses[0].id, card.id);
  assert.equal(hub.gemini.getSidebarState().doorbell.lanes.scheduled.activeWaiters, 1);
  await hub.gemini.sendScheduled({ threadId: 'shared', text: 'wake shared' });
  assert.deepEqual((await shared).interaction_responses, []);
});


test('restart checks both pinned pages and retains exactly the two verified pickups without mail replay', async t => {
  const { store, config, mails } = await fixture(t);
  const cards = new Map();
  for (const name of ['first', 'second']) {
    const r = store.channels.add({ title: name });
    store.channels.bind(r.id, '/app/' + name);
    const msg = store.addUserMessage({ threadId: r.threadId, text: 'queued' });
    store.getPendingItems({ lane: r.id });
    const target = store.channels.forThread(r.threadId).target;
    cards.set(target, { id: name, target, data: { deny: 'no', allow: 'yes' },
      binding: { provider: 'gemini', thread: r.threadId, turn: msg.turn_id } });
  }
  for (const msg of store.state.messages) msg.progress.last_progress_at = msg.picked_up_at = new Date(Date.now() - 35 * 60000).toISOString();
  await store.save();
  const loaded = new GeminiStore({ stateDir: config.geminiStateDir, config });
  await loaded.init({ checkApproval: async key => cards.get(key) });
  assert.equal(Object.keys(loaded.state.runs).length, 2);
  for (const m of loaded.state.messages) assert.ok(loaded.pendingCard(m));
  assert.equal(mails.length, 0);
  await loaded.flush();
});

test('binding saves verified tab title and downgrading returns a personal topic to shared without losing history', async t => {
  const { hub, post, store, tabs } = await fixture(t);
  tabs[0].title = 'Gemini Ops Chat';
  const created = await post({ action: 'create', title: 'Research' });
  store.upsertAssistantReply({ threadId: created.threadId, content: 'keep me', proactive: true, final: true });
  const bound = await post({ action: 'bind', channel_id: created.channelId, target: tabs[0].target });
  assert.equal(bound.ok, true);
  const listed = (await hub.gemini.request('/v1/gemini/channels')).data;
  assert.equal(listed.routes.find(r => r.id === created.channelId)?.tabTitle, 'Gemini Ops Chat');
  const downgraded = await post({ action: 'downgrade', thread_id: created.threadId });
  assert.equal(downgraded.ok, true);
  assert.equal(downgraded.channelId, 'scheduled');
  assert.equal(store.channels.forThread(created.threadId).id, 'scheduled');
  assert.equal(store.getMessages(created.threadId).length, 1);
  assert.equal(store.state.channelTabTitles?.[created.channelId], undefined);
});

test('unbound multi-channel Gemini viewer never hijacks to CWEB_GEMINI_CONVERSATION_PATH, while bound channels open their own page', async t => {
  const { hub, post, store, tabs } = await fixture(t);
  const sharedTarget = target('/app/shared');
  const firstTarget = target('/app/first');
  const agentTab = { type: 'page', id: 'agent-tab-id', url: 'https://gemini.google.com/app/agent-live', title: 'Gemini Agent' };
  const sharedTab = { type: 'page', id: 'shared-tab-id', url: 'https://gemini.google.com/app/shared', title: 'Shared Ops' };
  const cdpTabs = [agentTab];
  const cdpCalls = [];
  const cloud = createCloudBrowserHandler({
    config: {
      requireAuth: true,
      cloudBrowserUrl: 'https://browser.example',
      cloudBrowserAdminUrl: 'http://127.0.0.1:1',
      cloudBrowserAdminToken: 'tok',
      cloudBrowserCdpUrl: 'http://127.0.0.1:12345',
      cloudBrowserCompanionPaths: { gemini: '/app/shared' },
    },
    requireAuth: () => true,
    requireOrigin: () => true,
    json: (_, code, body) => ({ code, ...body }),
    reviewSurface: async () => null,
    fetchImpl: async (url, opts = {}) => {
      const parsed = new URL(url);
      if (parsed.port === '1') return Response.json({ running: true });
      cdpCalls.push((opts.method || 'GET') + ' ' + parsed.pathname + parsed.search);
      return Response.json(parsed.pathname === '/json/list' ? cdpTabs : {});
    },
  });
  cloud.monitorCompanions(hub);
  t.after(() => cloud.stopMonitoring());
  const openApproval = (targetParam = '') => {
    const url = new URL('/api/cloud-browser/approval', 'https://codex.example');
    url.search = new URLSearchParams({ provider: 'gemini', target: targetParam, view: 'inline' }).toString();
    return cloud({ method: 'POST' }, {}, url);
  };
  // Unbound agent/independent request (empty target) focuses the lone open agent tab instead of opening /app/shared.
  assert.equal(hub.gemini.reviewPath(''), '');
  assert.equal((await openApproval('')).mode, 'activated');
  assert.equal(cdpCalls.at(-1), 'GET /json/activate/agent-tab-id');
  // Claimed pages (including account-prefixed aliases) cannot be suggested to another channel.
  cdpTabs.push(sharedTab);
  assert.equal((await openApproval('')).mode, 'activated');
  assert.equal(cdpCalls.at(-1), 'GET /json/activate/agent-tab-id');
  cdpTabs.shift();
  cdpTabs.push({ ...sharedTab, id: 'alias-tab-id', url: 'https://gemini.google.com/u/0/app/shared' });
  assert.equal((await openApproval('')).mode, 'opened');
  assert.equal(cdpCalls.at(-1), 'PUT /json/new?' + encodeURIComponent('https://gemini.google.com/app'));
  cdpTabs.push(agentTab, { ...agentTab, id: 'free-tab-id', url: 'https://gemini.google.com/app/free' });
  const choose = await openApproval('');
  assert.equal(choose.mode, 'choose');
  assert.deepEqual(choose.tabs.map(t => t.id), ['agent-tab-id', 'free-tab-id']);
  // Explicit bound target for shared activates sharedTab; explicit bound target for an independent channel opens its own path.
  assert.equal((await openApproval(sharedTarget)).mode, 'activated');
  assert.equal(cdpCalls.at(-1), 'GET /json/activate/shared-tab-id');
  const created = await post({ action: 'create', title: 'Solo' });
  await post({ action: 'bind', channel_id: created.channelId, target: tabs[0].target });
  assert.equal(hub.gemini.reviewPath(firstTarget), '/app/first');
  const opened = await openApproval(firstTarget);
  assert.equal(opened.mode, 'opened');
  assert.equal(opened.conversation, true);
  assert.equal(cdpCalls.at(-1), 'PUT /json/new?' + encodeURIComponent('https://gemini.google.com/app/first'));
  // With no Gemini tabs open, empty target opens generic Gemini home rather than /app/shared.
  cdpTabs.splice(0);
  const homeOpened = await openApproval('');
  assert.equal(homeOpened.mode, 'opened');
  assert.equal(homeOpened.conversation, undefined);
  assert.equal(cdpCalls.at(-1), 'PUT /json/new?' + encodeURIComponent('https://gemini.google.com/app'));
  // Live bind while a run is active updates approval_target immediately and streaming drafts preserve it.
  const events = [];
  const bridge = createGeminiBridgeHandler({
    config: { geminiLabel: 'Gemini' },
    json: (_, code, body) => ({ code, ...body }),
    readJson: async () => ({}),
    requireAuth: () => true,
    requireOrigin: () => true,
    companionsHub: hub,
    cardProbe: null,
    onEvent: ev => events.push(ev),
  });
  bridge.startEventRelay();
  t.after(() => bridge.stopEventRelay());
  const msg = store.addUserMessage({ threadId: 'main', text: 'agent live' });
  store.getPendingItems({ lane: 'agent' });
  assert.equal(store.state.runs.main.approval_target, undefined);
  await post({ action: 'bind', channel_id: 'agent', target: tabs[1].target });
  const agentTarget = target('/u/2/app/second');
  assert.equal(store.state.runs.main.approval_target, agentTarget);
  assert.equal(bridge.getSnapshot().runs.main.approval_target, agentTarget);
  assert.ok(events.some(e => e.type === 'status' && e.threadId === 'main' && e.run?.approval_target === agentTarget));
  bridge._handleUpstreamEvent({
    type: 'reply_chunk',
    message: { thread_id: 'main', turn_id: msg.turn_id, updated_at: new Date().toISOString() },
    run: { thread_id: 'main', turn_id: msg.turn_id, approval_target: agentTarget },
  });
  assert.equal(bridge.getSnapshot().runs.main.approval_target, agentTarget);
});

test('schedule matching uses one exact beacon and a unique canonical Gemini page, never a client path', async t => {
  const tag = '[CWEB-AGENT-DOORBELL]';
  const row = { tag, url: 'https://gemini.google.com/app/agent' };
  const rows = [row, { tag, url: 'https://gemini.google.com/app/second' }];
  const { hub, store, post, tabs, config } = await fixture(t, { geminiSchedules: async () => rows });
  const match = () => post({ action: 'match', channel_id: 'agent', path: '/app/forged', tag: 'other' });
  assert.equal((await match()).error, 'SCHEDULE_NOT_FOUND');
  for (const url of ['https://gemini.google.com/scheduled', row.url + '?q=foo', row.url + '#frag',
    'https://gemini.google.com.invalid/app/agent', Object.assign(new URL('https://gemini.google.com/app/agent'), { username: 'user' }).href]) {
    assert.equal(uniqueScheduledPath([{ tag, url }], tag), '');
  }
  rows[1] = { tag: 'other', url: 'https://gemini.google.com/u/0/app/agent' };
  assert.equal((await match()).error, 'SCHEDULE_NOT_FOUND');
  rows.pop();
  assert.equal((await match()).ok, true);
  assert.equal(store.channels.forThread('main').path, '/app/agent');
  assert.equal((await match()).error, 'CONVERSATION_ALREADY_BOUND');
  assert.equal((await post({ action: 'bind', channel_id: 'agent', previousTarget: '', target: tabs[0].target })).error, 'TAB_CHANGED');
  tabs.push(page('/u/1/app/agent'));
  const data = (await hub.gemini.request('/v1/gemini/channels?tabs')).data;
  assert.deepEqual(data.tabs.map(t => t.claimed), [false, false, true, true]);
  assert.doesNotMatch(JSON.stringify(data), /\/app\//);
  const restart = new GeminiStore({ stateDir: config.geminiStateDir, config });
  await restart.init();
  assert.equal(restart.channels.forThread('main').target, target('/app/agent'));
  assert.equal(restart.channels.forThread('some-topic').target, target('/app/shared'));
});

test('a concurrent manual binding wins over a slower lookup and a stopped turn cannot acquire a page', async t => {
  const lookup = Promise.withResolvers();
  const { hub, store, post, tabs } = await fixture(t, { geminiSchedules: () => lookup.promise });
  const pending = post({ action: 'match', channel_id: 'agent' });
  const extra = store.channels.add({ title: 'Other' });
  let live = true;
  const auto = hub.gemini.matchReviewPath({ thread_id: extra.threadId }, () => live);
  live = false;
  assert.equal((await post({ action: 'bind', channel_id: 'agent', target: tabs[0].target })).ok, true);
  lookup.resolve([{ tag: '[CWEB-AGENT-DOORBELL]', url: 'https://gemini.google.com/app/late' },
    { tag: extra.tag, url: 'https://gemini.google.com/app/extra' }]);
  await assert.rejects(auto, /TAB_CHANGED/);
  assert.equal((await pending).error, 'CONVERSATION_ALREADY_BOUND');
  assert.equal(store.channels.forThread('main').target, tabs[0].target);
  assert.equal(store.channels.forThread(extra.threadId).target, '');
});

test('live unlinked channels discover closed scheduled chats together and broadcast the correct targets without a card', async t => {
  let reads = 0;
  const rows = [{ tag: '[CWEB-AGENT-DOORBELL]', url: 'https://gemini.google.com/app/agent' }];
  const { hub, store } = await fixture(t, { geminiSchedules: async () => { reads++; return rows; } });
  const extra = store.channels.add({ title: 'Other' });
  rows.push({ tag: extra.tag, url: 'https://gemini.google.com/app/extra' });
  for (const [threadId, lane] of [['main', 'agent'], [extra.threadId, extra.id]]) {
    store.addUserMessage({ threadId, text: 'test' });
    store.getPendingItems({ lane });
  }
  const events = new Map();
  const relay = createReviewRelay({ visit: async () => null, interval: 25 });
  const unsub = hub.gemini.subscribe(ev => {
    if (ev.type === 'status') events.set(ev.threadId, ev.run.approval_target);
    relay.reconcile(hub);
  });
  t.after(() => { unsub(); relay.stop(); });
  for (let i = 0; i < 100 && events.size < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(reads, 1);
  assert.equal(events.get('main'), target('/app/agent'));
  assert.equal(events.get(extra.threadId), target('/app/extra'));
  assert.equal(hub.gemini.reviewPath(events.get(extra.threadId)), '/app/extra');
});
