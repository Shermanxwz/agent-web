import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { createReviewRelay, candidates } from '../src/companions/review-relay.mjs';
import { notifyOwnerWait } from '../src/companions/approval.mjs';
import { createCloudBrowserHandler, viewerFrameOrigin } from '../src/cloud-browser.mjs';

const target = '1'.repeat(24);
const request = { provider: 'dots', threadId: 'main', turnId: 'one' };
const data = { title: 'Cweb Chatgpt', body: 'Check a document', allow: 'Allow', deny: 'Deny' };
const card = { page: 'page', id: 'one-click', target, data };

function context(provider = 'dots') {
  const run = { thread_id: 'main', turn_id: 'one', approval_target: target,
    ...(provider === 'muse' ? { status: 'running' } : { state: 'working' }) };
  const state = { runs: { main: run }, interactions: [], messages: [] };
  const hub = { [provider]: { enabled: true, subscribe: () => () => {} }, [provider + 'Store']: { state } };
  return { hub, run, state };
}

function harness(t, { provider, handler, clock } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ctx = context(provider);
  const signals = [], decisions = [], cleared = [];
  let current = card;
  const relay = createReviewRelay({ now: clock, interval: 500, notify: (p, r, value) => { signals.push(value); if (!value) cleared.push(r?.thread_id); },
    async visit(p, key, decision) {
      if (!decision) return current;
      decisions.push(decision);
      if (handler) return handler(decision);
      if (current?.id !== decision.id || !decision.canApply()) return null;
      return { sent: true, closed: true };
    },
  });
  t.after(relay.stop);
  return { ...ctx, relay, decisions, signals, cleared,
    start: async () => { relay.reconcile(ctx.hub); await tick(); },
    update: async value => { current = value; t.mock.timers.tick(500); await tick(); },
  };
}

test('one user choice consumes all concurrent owner-device tickets and cannot be replayed', async t => {
  const gate = Promise.withResolvers();
  const h = harness(t, { handler: async decision => { await gate.promise; return { sent: decision.canApply(), closed: true }; } });
  await h.start();
  const one = h.relay.read('phone', request);
  const two = h.relay.read('laptop', request);
  assert.notEqual(one.ticket, two.ticket);
  assert.deepEqual(one.card, data);
  assert.ok(!JSON.stringify(one).includes('one-click'));
  for (const args of [['wrong', one.ticket, 'allow'], ['phone', one.ticket, 'always'], ['phone', 'raw-selector', 'deny']]) {
    const [session, ticket, action] = args;
    assert.equal((await h.relay.decide(session, { ticket, action })).status, 409);
  }
  assert.equal(h.decisions.length, 0);
  const send = h.relay.decide('phone', { ticket: one.ticket, action: 'deny' });
  assert.equal((await h.relay.decide('laptop', { ticket: two.ticket, action: 'allow' })).status, 409);
  assert.equal(h.relay.read('phone', request).state, 'unavailable');
  gate.resolve();
  assert.equal((await send).state, 'closed');
  await h.update(card);
  assert.equal(h.relay.read('phone', request).state, 'unavailable');
  assert.deepEqual(h.decisions.map(d => d.action), ['deny']);
});

test('a verified request survives document reload, but the old decision ticket does not', async t => {
  const h = harness(t);
  delete h.run.approval_target;
  await h.start();
  await h.update({ page: card.page });
  const current = { ...card, data: { ...data, allow: 'Allow once', always: 'Always allow' }, continuity: 'verified' };
  await h.update(current);
  const before = h.relay.read('phone', request);
  assert.ok(before.ticket);
  await h.update(null);
  assert.equal(h.relay.read('phone', request).state, 'unavailable');
  await h.update({ ...current, page: 'new-document', id: 'new-buttons' });
  const after = h.relay.read('phone', request);
  assert.equal(after.state, 'ready');
  assert.notEqual(after.ticket, before.ticket);
  assert.equal((await h.relay.decide('phone', { ticket: before.ticket, action: 'always' })).status, 409);
  assert.equal(h.decisions.length, 0);
  await h.update({ ...current, page: 'another-document', id: 'other', continuity: 'different' });
  assert.equal(h.relay.read('phone', request).reason, 'unverified');
  await h.update({ ...current, page: 'another-document', id: 'new' });
  assert.equal(h.relay.read('phone', request).reason, 'unverified');
});

test('a long disconnect does not bind an old approval to the current turn', async t => {
  let now = 100;
  const h = harness(t, { clock: () => now });
  delete h.run.approval_target;
  await h.start();
  await h.update({ page: card.page });
  await h.update({ ...card, continuity: 'key' });
  assert.ok(h.relay.read('phone', request).ticket);
  await h.update(null);
  now += 70000;
  await h.update({ ...card, page: 'fresh', id: 'other', continuity: 'key' });
  assert.equal(h.relay.read('phone', request).reason, 'unverified');
});

test('old unbound pages, different pages, overlapping runs, and local interaction cards cannot acquire decisions', async t => {
  const h = harness(t);
  delete h.run.approval_target;
  await h.start();
  const read = () => h.relay.read('p', request);
  assert.deepEqual(read(), { status: 200, state: 'manual', reason: 'unverified', evidence: 'review' });
  await h.update({ page: 'someone-else' });
  await h.update(card);
  assert.equal(read().reason, 'unverified');
  await h.update({ page: card.page });
  await h.update(card);
  const { ticket } = read();
  assert.ok(ticket);
  h.state.parkedRuns = { hidden: { ...h.run, turn_id: 'two' } };
  assert.equal(read().state, 'unavailable');
  assert.equal((await h.relay.decide('p', { ticket, action: 'allow' })).status, 409);
  assert.equal(h.decisions.length, 0);
  delete h.state.parkedRuns;
  h.state.interactions.push({ thread_id: 'main', turn_id: 'one', status: 'pending' });
  assert.equal(read().state, 'unavailable');
  h.state.interactions.length = 0;
  h.run.turn_id = 'next';
  await h.start();
  assert.equal(h.relay.read('p', { ...request, turnId: 'next' }).state, 'unavailable');
});

test('two tasks qualify only with unique targets, and terminal runs never qualify', () => {
  const { hub, state } = context('gemini');
  state.runs.cweb_summary = { ...state.runs.main, thread_id: 'cweb_summary', turn_id: 'flow' };
  assert.equal(candidates(hub, 'gemini').length, 0);
  state.runs.cweb_summary.approval_target = 'b'.repeat(24);
  assert.equal(candidates(hub, 'gemini').length, 2);
  state.runs.main.state = 'done';
  assert.deepEqual(candidates(hub, 'gemini'), [state.runs.cweb_summary]);
  state.runs.cweb_summary.state = 'dispatched';
  assert.deepEqual(candidates(hub, 'gemini'), []);
});

test('changed page, expired ticket, and a turn ending during lookup cannot approve', async t => {
  let now = 1000;
  const gate = Promise.withResolvers();
  const h = harness(t, { clock: () => now, handler: async decision => {
    await gate.promise;
    return decision.canApply() ? { sent: true } : null;
  } });
  await h.start();
  const first = h.relay.read('a', request);
  now += 61000;
  assert.equal((await h.relay.decide('a', { ticket: first.ticket, action: 'allow' })).status, 409);
  await h.update(card);
  const two = h.relay.read('a', request);
  await h.update({ ...card, id: 'replacement' });
  assert.equal((await h.relay.decide('a', { ticket: two.ticket, action: 'deny' })).status, 409);
  const { ticket } = h.relay.read('a', request);
  const outcome = h.relay.decide('a', { ticket, action: 'allow' });
  h.run.state = 'done';
  gate.resolve();
  assert.equal((await outcome).status, 409);
});

test('an OWeb session revoked while the browser is being checked cannot submit', async t => {
  const gate = Promise.withResolvers();
  let active = true;
  const h = harness(t, { handler: async decision => {
    await gate.promise;
    return decision.canApply() ? { sent: true } : null;
  } });
  await h.start();
  const { ticket } = h.relay.read('a', request);
  const pending = h.relay.decide('a', { ticket, action: 'allow' }, () => active);
  active = false;
  gate.resolve();
  assert.equal((await pending).state, 'changed');
  await h.update(card);
  const fresh = h.relay.read('a', request);
  assert.ok(fresh.ticket && fresh.ticket !== ticket);
  assert.equal(fresh.recentDecision, undefined);
  assert.equal((await h.relay.decide('a', { ticket, action: 'allow' })).status, 409);
  assert.equal((await h.relay.decide('a', { ticket: fresh.ticket, action: 'deny' })).state, 'submitted');
});

test('no approval result is invented or retried after loss of the website connection', async t => {
  const h = harness(t, { handler: () => { throw new Error('offline'); } });
  await h.start();
  const { ticket } = h.relay.read('phone', request);
  assert.equal((await h.relay.decide('phone', { ticket, action: 'allow' })).state, 'unknown');
  await h.update(card);
  assert.equal(h.decisions.length, 1);
  assert.equal(h.relay.read('phone', request).state, 'unavailable');
  assert.equal(h.relay.read('phone', request).recentDecision.state, 'unknown');
  assert.equal(h.relay.read('different-session', request).recentDecision, undefined);
});

test('missed delivery response survives a reload, while the same native request cannot be handled again', async t => {
  let now = 300;
  const h = harness(t, { clock: () => now });
  await h.start();
  await h.update({ ...card, nativeKey: 'same-request' });
  const { ticket, receiptRefs } = h.relay.read('owner', request);
  const receiptRef = receiptRefs.allow;
  assert.deepEqual(Object.keys(receiptRefs).sort(), ['allow', 'deny']);
  assert.notEqual(receiptRef, h.relay.read('owner', request).receiptRefs.deny);
  assert.ok(receiptRef && receiptRef !== ticket);
  assert.equal((await h.relay.decide('owner', { ticket: receiptRef, action: 'deny' })).status, 409);
  assert.equal((await h.relay.decide('owner', { ticket, action: 'allow' })).state, 'closed');
  await h.update({ ...card, id: 'new-node', page: 'new-document', nativeKey: 'same-request' });
  const restored = h.relay.read('owner', request);
  assert.equal(restored.ticket, undefined);
  assert.deepEqual(restored.recentDecision, { state: 'closed', website: false, ref: receiptRef });
  assert.equal(h.relay.read('another', request).recentDecision, undefined);
  assert.equal(h.relay.read('another', request).ticket, undefined);
  await h.update({ ...card, id: 'next', nativeKey: 'other-request' });
  assert.ok(h.relay.read('owner', request).ticket);
  assert.equal(h.decisions.length, 1);
  now += 120001;
  assert.equal(h.relay.read('owner', request).recentDecision, undefined);
});

test('closing a tab only offers reconnection, never a permission or an approval notification', async t => {
  for (const provider of ['dots', 'gemini', 'muse']) await t.test(provider, async t => {
    const h = harness(t, { provider, handler: decision => ({ navigated: decision.canApply() }) });
    const get = () => h.relay.read('phone', { ...request, provider });
    await h.start();
    const previous = get().ticket;
    await h.update({ target, id: 'missing', connectionOnly: true, manual: 'disconnected',
      navigation: { reconnect: { label: '重新连接原会话' } } });
    const current = get();
    assert.equal(current.reason, 'disconnected');
    assert.equal(current.card, undefined);
    assert.equal(h.signals.some(s => s?.id === 'missing'), false);
    for (const ticket of [previous, current.ticket]) assert.equal((await h.relay.decide('phone', { ticket, action: 'allow' })).status, 409);
    const connect = () => h.relay.navigate('phone', { ticket: current.ticket, action: 'reconnect' });
    assert.equal((await connect()).state, 'navigated');
    assert.equal((await connect()).status, 409);
    assert.deepEqual(h.decisions.map(d => d.action), ['reconnect']);
  });
});

test('Muse owner handoff matches the doorbell sequence and does not expose text or a decision', async t => {
  const h = harness(t, { provider: 'muse' });
  const owner = { id: 'notice', page: 'muse', target: '', manual: 'owner', seq: 72 };
  const msg = { thread_id: 'main', turn_id: 'one', role: 'user', doorbell_seq: 71 };
  h.state.messages.push(msg);
  delete h.run.approval_target;
  await h.start();
  const read = () => h.relay.read('owner', { ...request, provider: 'muse' });
  await h.update(owner);
  assert.equal(read().state, 'unavailable');
  msg.doorbell_seq = 72;
  await h.update(owner);
  assert.deepEqual(read(), { status: 200, state: 'manual', reason: 'owner', target: '' });
  assert.equal(h.signals.length, 1);
  assert.equal(h.signals[0].manual, 'owner');
  await h.update({ ...owner, id: 'different', manual: 'blocked', seq: 73 });
  assert.equal(read().state, 'unavailable');
  await h.update({ ...owner, id: 'declined', manual: 'blocked' });
  assert.deepEqual(read(), { status: 200, state: 'manual', reason: 'blocked', target: '' });
  assert.equal(h.decisions.length, 0);
  await h.update({ page: 'muse' });
  assert.equal(read().state, 'unavailable');
});

test('browser review API requires authenticated same-origin JSON, a writable session and no query parameters', async t => {
  const { hub } = context();
  let writable = true;
  const api = createCloudBrowserHandler({
    config: { requireAuth: true, cloudBrowserUrl: 'https://viewer.test', cloudBrowserAdminUrl: 'https://admin.test',
      cloudBrowserAdminToken: 'temp' },
    json: (_, status, data) => ({ status, ...data }), requireAuth: req => req.authorized, requireOrigin: req => req.local,
    canReview: () => writable, reviewSurface: async () => card, fetchImpl: async () => Response.json({ running: true }),
  });
  api.monitorCompanions(hub);
  t.after(api.stopMonitoring);
  await tick();
  function check(options = {}, input = request) {
    const req = Readable.from([Buffer.from(JSON.stringify(input))]);
    Object.assign(req, { method: 'POST', authorized: true, local: true, ...options });
    req.headers = { 'content-type': 'application/json', cookie: 'cweb_session=fixture',
      'sec-fetch-site': 'same-origin', 'x-oweb-review': '1', ...options.headers };
    return api(req, {}, new URL('/api/cloud-browser/review' + (options.query || ''), 'https://oweb.test'));
  }
  assert.equal((await check()).state, 'ready');
  for (const invalid of [{ ...request, url: 'foo' }, { ...request, threadId: ['main'] }, { provider: 'muse' }, null]) {
    assert.equal((await check({}, invalid)).status, 400);
  }
  assert.equal(await check({ authorized: false }), undefined);
  assert.equal(await check({ local: false }), undefined);
  assert.equal((await check({ method: 'GET' })).status, 405);
  for (const headers of [{ cookie: '' }, { 'x-oweb-review': '' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await check({ headers })).status, 403);
  }
  assert.equal((await check({ query: '?id=1' })).status, 403);
  writable = false;
  assert.equal((await check()).status, 403);
  for (const url of ['http://viewer.test', 'https://*.test', Object.assign(new URL('https://viewer.test/'), { username: 'user' }).href, 'javascript:alert(0)']) {
    assert.equal(viewerFrameOrigin(url), '');
  }
  assert.equal(viewerFrameOrigin('https://viewer.test:444/path?x=2'), 'https://viewer.test:444');
});

test('an explicit owner wait without an OWeb interaction emits one private reminder per episode', () => {
  const ids = new Set(), pushes = [];
  const push = { watch() {}, observeRequest: (...args) => pushes.push(args) };
  const send = (run, pending = []) => notifyOwnerWait('dots', run, pending, push, id => {
    if (ids.has(id)) return false;
    ids.add(id);
    return true;
  });
  const run = { thread_id: 'main', turn_id: 'one', state: 'waiting_human', status_text: 'private' };
  send(run, [{ thread_id: 'main', turn_id: 'one', status: 'pending' }]);
  send({ ...run, approval_hint: true });
  send({ ...run, state: 'working' });
  send({ ...run, thread_id: 'cweb_worker' });
  assert.equal(pushes.length, 0);
  send(run);
  send(run);
  assert.equal(pushes.length, 1);
  assert.doesNotMatch(JSON.stringify(pushes), /private/);
  send({ ...run, waiting_owner: 2 });
  assert.equal(pushes.length, 2);
});

test('one personal choice can select a lasting grant, never an absent option or a second device', async t => {
  const h = harness(t);
  await h.start();
  await h.update({ ...card, data: { ...data, allow: 'Allow once', always: 'Always allow' } });
  const { ticket } = h.relay.read('phone', request);
  const desktop = h.relay.read('desktop', request).ticket;
  const submit = (id, action, device = 'phone') => h.relay.decide(device, { ticket: id, action });
  for (const action of ['prepareAlways', 'session', 'option_1', 'body', '__proto__']) {
    assert.equal((await submit(ticket, action)).status, 409);
  }
  assert.deepEqual(h.decisions, []);
  assert.equal((await submit(ticket, 'always')).state, 'closed');
  assert.equal((await submit(desktop, 'always', 'desktop')).status, 409);
  assert.equal((await submit(ticket, 'always')).status, 409);
  assert.deepEqual(h.decisions.map(d => d.action), ['always']);
});

test('a new provider label has its own receipt and requires an unexpired, matching ticket', async t => {
  let now = 0;
  const h = harness(t, { clock: () => now });
  const item = { ...card, data: { ...data, option_2: 'Allow on this device' } };
  await h.start();
  await h.update(item);
  const read = () => h.relay.read('phone', request);
  const { ticket } = read();
  now = 60001;
  await h.update(item);
  assert.equal((await h.relay.decide('phone', { ticket, action: 'option_2' })).status, 409);
  const fresh = read();
  assert.notEqual(fresh.ticket, ticket);
  assert.ok(fresh.receiptRefs.option_2);
  assert.equal((await h.relay.decide('phone', { ticket: fresh.ticket, action: 'option_2' })).state, 'closed');
  assert.equal(read().recentDecision.ref, fresh.receiptRefs.option_2);
  assert.deepEqual(h.decisions.map(d => d.action), ['option_2']);
});

test('closing a menu cannot re-arm the same submitted item, and the next item requires its own gesture', async t => {
  const h = harness(t);
  await h.start();
  const read = () => h.relay.read('phone', request);
  const item = { ...card, id: 'expanded', requestKey: 'first' };
  await h.update(item);
  const first = read().ticket;
  assert.equal((await h.relay.decide('phone', { ticket: first, action: 'allow' })).state, 'closed');
  await h.update({ ...item, id: 'collapsed' });
  assert.equal(read().state, 'unavailable');
  await h.update({ ...item, id: 'successor', requestKey: 'second' });
  assert.equal(read().state, 'ready');
  assert.notEqual(read().ticket, first);
  assert.equal((await h.relay.decide('phone', { ticket: first, action: 'deny' })).status, 409);
  assert.deepEqual(h.decisions.map(d => d.action), ['allow']);
});

test('structured reply arguments recover the exact active turn but never transfer it', async t => {
  const h = harness(t, { provider: 'gemini' });
  delete h.run.approval_target;
  const binding = { provider: 'gemini', thread: 'main', turn: 'one' };
  await h.start();
  const read = () => h.relay.read('owner', { ...request, provider: 'gemini' });
  assert.equal(read().reason, 'unverified');
  for (const invalid of [{ thread: 'another' }, { turn: 'another' }, { provider: 'dots' }]) {
    await h.update({ ...card, binding: { ...binding, ...invalid } });
    assert.equal(read().state, 'unavailable');
  }
  await h.update({ ...card, binding });
  assert.equal(read().state, 'ready');
  assert.equal((await h.relay.readWebsite('owner', 'gemini')).state, 'unavailable');
});

test('a masked Gemini reply keeps its actions and changes to hidden values revoke both devices', async t => {
  const h = harness(t, { provider: 'gemini' });
  delete h.run.approval_target;
  const binding = { provider: 'gemini', thread: 'main', turn: 'one' };
  const read = device => h.relay.read(device, { ...request, provider: 'gemini' });
  await h.start();
  await h.update({ ...card, binding });
  const devices = ['phone', 'desktop'].map(device => [device, read(device).ticket]);
  await h.update({ ...card, id: 'masked', data: { ...data, redacted: true, body: 'token=…' }, binding });
  for (const [device, ticket] of devices) {
    assert.ok(ticket);
    assert.equal(read(device).state, 'ready');
    assert.equal(read(device).card.body, 'token=…');
    assert.equal((await h.relay.decide(device, { ticket, action: 'allow' })).status, 409);
  }
  assert.deepEqual(h.signals, []); // Gemini's card observer owns the standalone notification.
  await h.update({ ...card, binding, id: 'new-request' });
  for (const [device, ticket] of devices) {
    assert.equal(read(device).state, 'ready');
    assert.notEqual(read(device).ticket, ticket);
  }
  assert.deepEqual(h.decisions, []);
});

test('website-only requests stay separate and lose the ticket if a real turn starts', async t => {
  const h = harness(t, { provider: 'muse' });
  delete h.state.runs.main;
  await h.start();
  const r = await h.relay.readWebsite('owner', 'muse');
  assert.ok(r.ticket && r.website);
  assert.equal((await h.relay.readWebsite('owner', 'dots')).state, 'unavailable');
  h.state.runs.main = h.run;
  assert.equal((await h.relay.decide('owner', { ticket: r.ticket, action: 'allow' })).status, 409);
  assert.deepEqual(h.signals, []);
  assert.deepEqual(h.decisions, []);
});

test('a provider can report an unassigned popup across overlapping tasks without attaching any payload or ticket', async t => {
  const h = harness(t, { provider: 'muse' });
  h.state.runs.other = { ...h.run, thread_id: 'other', turn_id: 'two' };
  const read = (threadId = 'main', turnId = 'one') => h.relay.read('p', { provider: 'muse', threadId, turnId });
  await h.start();
  const presence = { status: 200, state: 'manual', reason: 'unverified', evidence: 'review' };
  assert.deepEqual(read(), presence);
  assert.deepEqual(read('other', 'two'), presence);
  assert.equal(read('other', 'one').state, 'unavailable');
  assert.deepEqual(await h.relay.readWebsite('p', 'muse'), presence);
  assert.deepEqual(h.signals, [{ id: card.id, manual: 'review', unassigned: true }]);
  const modal = { id: 'window', manual: 'native', page: 'unbound', target };
  await h.update(modal);
  await h.update(modal);
  assert.deepEqual(h.signals.slice(1), [null, { id: modal.id, manual: 'native', unassigned: true }]);
  assert.deepEqual(read(), { ...presence, evidence: 'native' });
  await h.update(null);
  assert.deepEqual(h.cleared, ['__site__', '__site__']);
  assert.equal(read().state, 'unavailable');
  await h.update({ ...card, binding: { provider: 'muse', thread: 'another', turn: 'another' } });
  assert.equal(read().state, 'unavailable');
  await h.update({ ...card, data: undefined, manual: 'owner', seq: 72 });
  assert.equal(read().state, 'unavailable');
  assert.deepEqual(h.decisions, []);
});

test('a cold prompt without a text hint still gets an independent website check outside the turn', async t => {
  const h = harness(t, { provider: 'muse' });
  delete h.run.approval_target;
  const read = () => h.relay.read('phone', { ...request, provider: 'muse' });
  const site = () => h.relay.readWebsite('phone', 'muse');
  await h.start();
  assert.equal(read().websiteAvailable, true);
  assert.equal(read().ticket, undefined);
  const independent = await site();
  assert.ok(independent.website && independent.ticket);
  assert.deepEqual(h.signals, []);
  await h.update(card);
  assert.deepEqual(h.signals, [{ id: card.id, unassigned: true, manual: 'review' }]);
  await h.update(card);
  assert.equal(h.run.approval_hint, undefined);
  assert.equal(h.signals.length, 1);
  assert.equal(read().websiteAvailable, true);
  assert.equal(read().ticket, undefined);
  assert.equal(read().card, undefined);
  const web = await site();
  assert.ok(web.website && web.ticket);
  assert.equal(web.card, data);
  assert.equal((await h.relay.navigate('phone', { ticket: web.ticket, action: 'more' })).status, 409);
  h.state.parkedRuns = { other: { ...h.run, turn_id: 'parallel' } };
  assert.equal((await h.relay.decide('phone', { ticket: web.ticket, action: 'deny' })).status, 409);
  assert.equal((await site()).ticket, undefined);
  assert.equal(h.decisions.length, 0);
  delete h.state.parkedRuns;
  await h.update({ ...card, id: 'new-card' });
  assert.equal((await h.relay.decide('phone', { ticket: web.ticket, action: 'allow' })).status, 409);
  const next = await site();
  assert.notEqual(next.ticket, web.ticket);
  assert.equal((await h.relay.decide('phone', { ticket: next.ticket, action: 'deny' })).state, 'closed');
  assert.deepEqual(h.decisions.map(d => d.action), ['deny']);
});

test('a changed, bound or ambiguous website card cannot be substituted after the first observation', async t => {
  const { run, hub } = context('gemini');
  delete run.approval_target;
  run.approval_hint = true;
  const initial = { ...card, source: 'gemini' };
  let result = initial;
  let now = 1000;
  const relay = createReviewRelay({ now: () => now, visit: async () => result });
  t.after(relay.stop);
  relay.reconcile(hub);
  await tick();
  const read = () => relay.read('phone', { ...request, provider: 'gemini' });
  assert.equal(read().websiteAvailable, true);
  for (const change of [{ id: 'different' }, { binding: { provider: 'gemini', thread: 'main', turn: 'two' } },
    { unassigned: true, manual: 'multiple' }]) {
    now += 1600;
    result = { ...initial, ...change };
    assert.equal((await relay.readWebsite('phone', 'gemini')).state, 'unavailable');
    assert.equal(read().card, undefined);
  }
});

test('Muse background navigation cannot grant permission, move disabled controls or reuse old tickets', async t => {
  const h = harness(t, { provider: 'muse', handler: d => ({ navigated: d.navigate && d.canApply() }) });
  const read = () => h.relay.read('phone', { ...request, provider: 'muse' });
  const move = (ticket, action, client = 'phone') => h.relay.navigate(client, { ticket, action });
  await h.start();
  const first = read();
  const badge = { page: 'page', target, id: 'badge', manual: 'background', navigation: { openReview: { label: 'Review' } } };
  await h.update(badge);
  const { ticket, reason } = read();
  assert.equal(reason, 'background');
  assert.ok(ticket);
  assert.equal((await move(first.ticket, 'openReview')).status, 409);
  assert.equal((await move(ticket, 'openReview', 'laptop')).status, 409);
  for (const action of ['deny', 'allow', 'always', 'prepareAlways', 'openReview']) {
    assert.equal((await h.relay.decide('phone', { ticket, action })).status, 409);
  }
  assert.equal((await move(ticket, 'next')).status, 409);
  assert.equal((await move(ticket, 'allow')).status, 409);
  assert.equal((await move(ticket, 'openReview')).state, 'navigated');
  assert.equal((await move(ticket, 'openReview')).status, 409);
  await h.update({ ...card, id: 'deck', navigation: { previous: { label: 'Previous', disabled: true }, next: { label: 'Next' } } });
  const item = read().ticket;
  assert.ok(item);
  assert.equal((await move(item, 'previous')).status, 409);
  assert.equal((await move(item, 'next')).state, 'navigated');
  assert.equal((await h.relay.decide('phone', { ticket: item, action: 'allow' })).status, 409);
  assert.deepEqual(h.decisions.map(d => d.action), ['openReview', 'next']);
});

test('task follows a notice with the verified Gemini CWeb card when the overlapping dialog closes', async t => {
  for (const threadId of ['cweb_report', 'cweb_summary']) await t.test(threadId, async t => {
    const h = harness(t, { provider: 'gemini' });
    delete h.state.runs.main;
    h.run.thread_id = threadId;
    h.state.runs[threadId] = h.run;
    const read = () => h.relay.read('owner', { provider: 'gemini', threadId, turnId: 'one' });
    await h.start();
    const first = read();
    assert.ok(first.ticket);
    await h.update({ page: 'page', id: 'obscured', target, manual: 'review' });
    assert.equal(read().state, 'manual');
    assert.equal(read().ticket, undefined);
    assert.equal((await h.relay.decide('owner', { ticket: first.ticket, action: 'allow' })).status, 409);
    await h.update({ ...card, id: 'next' });
    await h.update({ ...card, id: 'next' });
    assert.deepEqual(h.signals.map(s => s?.id || null), ['one-click', null, 'obscured', null, 'next']);
    assert.ok(read().ticket);
    assert.notEqual(first.ticket, read().ticket);
    assert.equal(h.decisions.length, 0);
    await h.update({ page: 'page', target });
    assert.equal(h.signals.at(-1), null);
  });
});

test('browser idleness accounts for pending website prompts without taking an action', async t => {
  const h = harness(t);
  h.relay.reconcile(h.hub);
  await tick();
  assert.equal(h.relay.hasOpenPrompt('dots'), true);
  assert.equal(h.relay.hasOpenPrompt('muse'), false);
  h.relay.stop();
  assert.equal(h.relay.hasOpenPrompt('dots'), false);
  assert.equal(h.decisions.length, 0);
});
