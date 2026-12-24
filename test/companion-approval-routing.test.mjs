import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createECDH, randomBytes } from 'node:crypto';
import { approvalDelay, approvalDestination, approvalSite, approvalTurn, markApproval } from '../src/companions/approval.mjs';
import { createCloudBrowserHandler } from '../src/cloud-browser.mjs';
import { reviewDestination } from '../src/companions/approval-tabs.mjs';
import { PushStore, pushLocation } from '../src/push-store.mjs';
import { PushService } from '../src/push-service.mjs';

const task = 'https://gemini.google.com/app/secret-thread';
const tab = (id, url, title = id) => ({ type: 'page', id, url, title });
const target = approvalSite('gemini', task).target;

test('recovery uses only a canonical companion chat or its matching configured destination', () => {
  const paths = { gemini: '/app/secret-thread', dots: '/dots/work~abc' };
  assert.equal(reviewDestination('gemini', paths, target), task);
  assert.equal(reviewDestination('dots', paths, ''), 'https://chatgpt.com/dots/work~abc');
  assert.equal(reviewDestination('muse', paths, ''), 'https://muse.ai/');
  assert.equal(reviewDestination('other', paths, ''), '');
  assert.equal(reviewDestination('gemini', undefined, target, task), '');
  assert.equal(reviewDestination('gemini', paths, 'a'.repeat(24)), '');
  assert.equal(reviewDestination('gemini', { gemini: '/scheduled' }, ''), '');
  for (const [provider, url] of [
    ['muse', 'https://muse.ai/chats/thread'],
    ['dots', 'https://chatgpt.com/dots/work~other'],
    ['gemini', 'https://gemini.google.com/u/1/app/secondary'],
  ]) {
    const hash = approvalSite(provider, url).target;
    assert.equal(reviewDestination(provider, paths, hash, url), url);
    for (const tail of ['?secret=x', '#fragment', '?', '#']) {
      assert.equal(reviewDestination(provider, paths, hash, url + tail), '');
    }
  }
  for (const [provider, url] of [
    ['dots', 'https://chatgpt.com/c/work'], ['gemini', 'https://gemini.google.com/scheduled'],
    ['muse', 'https://muse.ai/login'], ['gemini', 'https://foreign.example/app/foo'],
    ['gemini', Object.assign(new URL('https://gemini.google.com/app/foo'), { username: 'username' }).href], ['dots', 'https://chatgpt.com/a/../dots/work~abc'],
  ]) assert.equal(reviewDestination(provider, {}, approvalSite(provider, url)?.target || target, url), '');
});

function browser(tabs, cdpUrl = 'http://127.0.0.1:12345', cloudBrowserCompanionPaths = {}) {
  const calls = [];
  const handler = createCloudBrowserHandler({
    config: { cloudBrowserUrl: 'https://browser.example/', cloudBrowserCdpUrl: cdpUrl, cloudBrowserCompanionPaths },
    requireAuth: req => req.auth,
    requireOrigin: req => req.local,
    json: (_, code, body) => ({ code, ...body }),
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, 'error');
      const endpoint = new URL(url);
      assert.equal(endpoint.origin, cdpUrl);
      calls.push(opts.method + ' ' + endpoint.pathname + endpoint.search);
      return Response.json(endpoint.pathname === '/json/list' ? tabs : {});
    },
  });
  const post = (params = {}, overrides = {}) => {
    const url = new URL('/api/cloud-browser/approval', 'https://codex.example');
    url.search = new URLSearchParams({ provider: 'gemini', ...params }).toString();
    return handler({ method: 'POST', auth: true, local: true, ...overrides }, {}, url);
  };
  return { post, calls };
}

test('approval tab lookup requires authenticated same-origin POST and local CDP', async () => {
  const { post, calls } = browser([]);
  assert.equal(await post({}, { auth: false }), undefined);
  assert.equal(await post({}, { local: false }), undefined);
  assert.equal((await post({}, { method: 'GET' })).code, 405);
  assert.equal((await post({ provider: '__proto__' })).code, 400);
  assert.equal((await post({ target: task })).code, 400);
  assert.deepEqual(calls, []);
  const nonlocal = browser([], 'https://elsewhere.example');
  assert.equal((await nonlocal.post()).code, 502);
  assert.deepEqual(nonlocal.calls, []);
});

test('matches a single task without publishing its URL, query or title', async () => {
  assert.equal(approvalSite('gemini', task + '/?token=hidden#details').target, target);
  for (const url of ['http://gemini.google.com/', 'https://gemini.google.com:8080/', 'https://gemini.google.com.invalid/', Object.assign(new URL('https://gemini.google.com/'), { username: 'name' }).href, 'https://muse.ai/']) {
    assert.equal(approvalSite('gemini', url), null);
  }
  const { post, calls } = browser([
    tab('other-ID', 'https://gemini.google.com/app/other'),
    tab('valid-ID', task + '?token=hidden', 'private title'),
    { ...tab('worker-ID', task), type: 'service_worker' },
  ]);
  assert.deepEqual(await post({ target }), { code: 200, ok: true, mode: 'activated', url: 'https://browser.example' });
  assert.deepEqual(calls, ['GET /json/list', 'GET /json/activate/valid-ID']);
});

test('ambiguous tabs require a choice and a fresh provider check before activation', async () => {
  const tabs = [
    tab('first-id', task, 'First'),
    tab('other-id', 'https://gemini.google.com/app/other', 'Other'),
    tab('unrelated', 'https://elsewhere.example'),
  ];
  const { post, calls } = browser(tabs);
  const res = await post();
  assert.equal(res.mode, 'choose');
  assert.deepEqual(res.tabs, [{ id: 'first-id', title: 'First' }, { id: 'other-id', title: 'Other' }]);
  assert.deepEqual(calls, ['GET /json/list']);
  tabs[0].url = 'https://muse.ai/';
  assert.equal((await post({ choice: 'first-id' })).code, 409);
  assert.equal((await post({ target })).mode, 'choose');
  assert.equal((await post({ choice: 'other-id' })).mode, 'activated');
  assert.deepEqual(calls.filter(x => x.includes('activate')), ['GET /json/activate/other-id']);
});

test('an embedded viewer selection expires when its tab changes tasks on the same provider', async () => {
  const tabs = [tab('first-id', task), tab('other-id', 'https://gemini.google.com/app/other')];
  const { post, calls } = browser(tabs);
  const { tabs: choices } = await post({ view: 'inline' });
  assert.equal(choices.length, 2);
  assert.match(choices[0].binding, /^[a-f0-9]{24}$/);
  const params = { view: 'inline', choice: choices[0].id, binding: choices[0].binding };
  tabs[0].url = 'https://gemini.google.com/app/different';
  assert.equal((await post(params)).code, 409);
  assert.ok(!calls.some(s => s.includes('activate')));
  tabs[0].url = task;
  assert.equal((await post(params)).mode, 'activated');
});

test('a unique companion tab is focused, otherwise only the fixed provider page opens', async () => {
  for (const [provider, home] of Object.entries({ gemini: 'https://gemini.google.com/app', dots: 'https://chatgpt.com/dots', muse: 'https://muse.ai/' })) {
    const tabs = [];
    const { post, calls } = browser(tabs);
    assert.equal((await post({ provider })).mode, 'opened');
    tabs.push(tab('unique-id', home));
    assert.equal((await post({ provider })).mode, 'activated');
    assert.deepEqual(calls, [
      'GET /json/list', 'PUT /json/new?' + encodeURIComponent(home), 'GET /json/list', 'GET /json/activate/unique-id',
    ]);
  }
});

for (const [provider, root, conversation, other, setup, home] of [
  ['gemini', 'https://gemini.google.com', '/u/1/app/active-task', '/u/0/app/active-task', '/scheduled', '/app'],
  ['dots', 'https://chatgpt.com', '/dots/bot~owner', '/dots/bot~another', '/', '/dots/home'],
]) {
  test(provider + ' opens the bound conversation when only setup, home or unrelated tabs exist, then reuses it', async () => {
    const tabs = [tab('setup-id', root + setup), tab('homepage', root + home), tab('other-id', root + other)];
    const { post, calls } = browser(tabs, undefined, { [provider]: conversation });
    const original = root + conversation;
    const explicit = approvalSite(provider, original).target;
    const opened = await post({ provider, view: 'inline', conversationPath: other, url: 'https://other.example' });
    assert.deepEqual(opened, { code: 200, ok: true, mode: 'opened', conversation: true, url: 'https://browser.example' });
    assert.deepEqual(calls, ['GET /json/list', 'PUT /json/new?' + encodeURIComponent(original)]);
    tabs.push(tab('bound-id', original + '/?private=1#fragment', 'Unpublished title'));
    assert.equal((await post({ provider })).mode, 'activated');
    assert.equal(calls.at(-1), 'GET /json/activate/bound-id');
    assert.equal((await post({ provider, target: explicit })).mode, 'activated');
    assert.equal(calls.at(-1), 'GET /json/activate/bound-id');
    assert.equal((await post({ provider, choice: 'other-id' })).code, 409);
    assert.equal((await post({ provider, target: approvalSite(provider, root + other).target })).mode, 'activated');
    assert.equal(calls.at(-1), 'GET /json/activate/other-id');
    tabs.splice(0);
    const results = await Promise.all([post({ provider, target: explicit }), post({ provider, view: 'inline' })]);
    assert.ok(results.every(r => r.conversation && r.mode === 'opened'));
    assert.equal(calls.filter(s => s.startsWith('PUT ')).length, 2);
    assert.equal(calls.at(-1), 'PUT /json/new?' + encodeURIComponent(original));
  });

  test(provider + ' never infers the original conversation from a dashboard or client-supplied URL', async () => {
    for (const invalid of ['', '//external.test/app/chat', 'https://other.example', setup, home, '/app/../x', conversation + '?a=1',
      conversation + '#task', conversation + '/settings', provider === 'dots' ? '/app/chat' : '/dots/a~b']) {
      const { post, calls } = browser([tab('setup-id', root + setup)], undefined, { [provider]: invalid });
      const result = await post({ provider, conversationPath: conversation });
      assert.equal(result.mode, 'opened');
      assert.equal(result.conversation, undefined);
      assert.equal(calls.at(-1), 'PUT /json/new?' + encodeURIComponent(root + (provider === 'dots' ? '/dots' : '/app')));
    }
    const tabs = [tab('setup-id', root + setup), tab('homepage', root + home), tab('valid-id', root + conversation)];
    if (provider === 'dots') tabs.unshift(tab('chatgpt-id', root + '/c/ordinary'));
    const { post, calls } = browser(tabs);
    await post({ provider });
    assert.equal(calls.at(-1), 'GET /json/activate/valid-id');
  });

  test(provider + ' refuses to auto-select a different conversation for an unknown approval target', async () => {
    const { post, calls } = browser([tab('bound-id', root + conversation)], undefined, { [provider]: conversation });
    const result = await post({ provider, target: approvalSite(provider, root + other).target, view: 'inline' });
    assert.equal(result.mode, 'choose');
    assert.equal(result.targetMissing, true);
    assert.deepEqual(calls, ['GET /json/list']);
  });
}

test('10s window ignores identical heartbeats, respects real progress and distinguishes later approvals', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const hint = (prev, text, id = 'action1') => markApproval({
    turn_id: 'turn-1', status_text: text, approval_hint: true,
  }, prev, 'gemini', { approvalId: id, approvalUrl: task });
  const first = hint(null, 'Checking');
  t.mock.timers.tick(7500);
  const beat = hint(first, 'Checking');
  assert.equal(approvalDelay(beat, 10000), 2500);
  assert.equal(approvalTurn('gemini', beat), approvalTurn('gemini', first));
  const progress = hint(beat, 'Checking next step');
  assert.equal(approvalDelay(progress, 10000), 10000);
  t.mock.timers.tick(10000);
  assert.equal(approvalDelay(progress, 10000), 0);
  const confirmed = hint({ ...progress, approval_confirmed: true }, 'Checking next step');
  assert.equal(confirmed.approval_confirmed, true);
  assert.equal(confirmed.approval_episode, first.approval_episode);
  assert.notEqual(hint(confirmed, 'Checking', 'action2').approval_episode, first.approval_episode);
  assert.notEqual(hint({ ...confirmed, approval_hint: false }, 'Checking').approval_episode, first.approval_episode);
});

test('standalone and worker routes survive PushStore delivery, deduplicate and open only local review pages', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-approval-'));
  let now = Date.now();
  const store = new PushStore(folder, { now: () => now });
  const origin = 'https://codex.example';
  const sent = [];
  const service = new PushService({ store, origin, send: async (_, payload) => sent.push(payload) });
  t.after(async () => { await service.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const dh = createECDH('prime256v1');
  store.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/offline', keys: {
    p256dh: dh.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url'),
  } });
  const ref = approvalTurn('gemini', markApproval({ turn_id: 't-1', approval_hint: true }, null, 'gemini', { approvalUrl: task }));
  const dest = '/companion-approval.html#gemini:' + target;
  assert.equal(approvalDestination(ref), 'gemini:' + target);
  assert.equal(pushLocation('', 'thread', 'approval:legacy:1234'), '/?notificationThread=thread');
  service.watch('', 'gemini:main', 'Gemini', 'gemini');
  service.watch('', 'worker', 'Review', 'codex');
  for (let i = 0; i < 2; i++) {
    service.observe({ method: 'turn/completed', params: { threadId: 'gemini:main', turn: { id: ref, status: 'completed' } } }, '');
    service.observeRequest({ method: 'item/tool/requestUserInput', id: 'ext-comp-hint-worker-1',
      params: { threadId: 'worker', turnId: 'local-1', companionApproval: { ref } } }, '');
  }
  now += 2100;
  await service.tick();
  assert.deepEqual(sent.map(e => e.url).sort(), ['/?notificationThread=gemini%3Amain', '/?notificationThread=worker']);
  assert.doesNotMatch(JSON.stringify(sent), /secret-thread/);
  const handlers = {}, opened = [];
  let shown, done;
  const self = {
    location: { origin },
    registration: { showNotification: async (_, opts) => { shown = opts; } },
    clients: { openWindow: async url => opened.push(url) },
    addEventListener: (k, fn) => { handlers[k] = fn; },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/notifications-sw.js', import.meta.url), 'utf8'), { self, URL });
  const waitUntil = p => { done = p; };
  handlers.push({ data: { json: () => sent[0] }, waitUntil });
  await done;
  assert.equal(shown.data.url, sent[0].url);
  assert.equal(pushLocation('', '', ref), dest);
  for (const url of [dest, 'https://other.example' + dest, dest + '!', '/companion-approval.html?x=y#dots']) {
    handlers.notificationclick({ notification: { data: { url }, close() {} }, waitUntil });
    await done;
  }
  assert.deepEqual(opened, [origin + dest]);
});

test('the viewer focuses one copy of a conversation and does not equate ordinary ChatGPT with Dots', async () => {
  for (const [provider, url, secondary] of [
    ['dots', 'https://chatgpt.com/dots/abc~def', 'https://chatgpt.com/c/other'],
    ['gemini', 'https://gemini.google.com/u/1/app/abc', 'https://gemini.google.com/u/1/scheduled'],
    ['muse', 'https://muse.ai/chats/abc', ''],
  ]) {
    const tabs = [tab('first-id', url, 'Same'), tab('other-id', url, 'Same')];
    if (secondary) tabs.unshift(tab('setup-id', secondary, 'Setup'));
    const { post, calls } = browser(tabs);
    assert.equal((await post({ provider, view: 'inline' })).mode, 'activated');
    assert.deepEqual(calls, ['GET /json/list', 'GET /json/activate/first-id']);
    if (secondary) {
      const explicit = approvalSite(provider, secondary).target;
      assert.equal((await post({ provider, target: explicit })).mode, 'activated');
      assert.equal(calls.at(-1), 'GET /json/activate/setup-id');
    }
    tabs.at(-1).url += '?account=private';
    const alternatives = await post({ provider, view: 'inline' });
    assert.equal(alternatives.mode, 'choose');
    assert.deepEqual(alternatives.tabs.map(t => t.ordinal), [1, 2]);
    assert.doesNotMatch(JSON.stringify(alternatives), /private|https:\/\/(?:chatgpt|muse|gemini)/);
  }
});

test('same titles at different addresses and stateful home pages stay separate', async () => {
  for (const [provider, a, b] of [
    ['dots', 'https://chatgpt.com/dots/abc~def', 'https://chatgpt.com/dots/abc~xyz'],
    ['gemini', task, 'https://gemini.google.com/app/another'],
    ['muse', 'https://muse.ai/', 'https://muse.ai/'],
  ]) {
    const { post, calls } = browser([tab('first-id', a, 'Same'), tab('other-id', b, 'Same')]);
    const result = await post({ provider, view: 'inline' });
    assert.equal(result.mode, 'choose');
    assert.equal(result.tabs.length, 2);
    assert.deepEqual(result.tabs.map(t => t.ordinal), [1, 2]);
    assert.deepEqual(calls, ['GET /json/list']);
  }
});

test('simultaneous requests to open a missing provider page create only one tab', async () => {
  for (const provider of ['dots', 'gemini', 'muse']) {
    const { post, calls } = browser([]);
    const results = await Promise.all([post({ provider }), post({ provider, view: 'inline' })]);
    assert.deepEqual(results.map(r => r.mode), ['opened', 'opened']);
    assert.equal(calls.filter(x => x === 'GET /json/list').length, 1);
    assert.equal(calls.filter(x => x.startsWith('PUT /json/new')).length, 1);
  }
});
