import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { createCompanionsHub } from '../src/companions/hub.mjs';
import { createReviewRelay } from '../src/companions/review-relay.mjs';
import { createReviewHistory } from '../src/companions/review-history.mjs';
import { browserPrompts } from '../src/companions/browser-prompts.mjs';

const providers = ['dots', 'muse', 'gemini'];
const target = 'a'.repeat(24);
const empty = { target, page: 'live-page' };
const card = { ...empty, id: 'first-node', autoKey: 'private-request-key', requestKey: 'opaque-id',
  data: { title: 'private-title', body: 'private-arguments', allow: 'Allow once', deny: 'Deny', always: 'Always allow' } };

async function fixture(t, provider, { enabled = true, handler, threadId = 'worker', first = empty } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'oweb-unattended-'));
  const hub = createCompanionsHub({
    config: { stateDir: directory, [provider + 'StateDir']: join(directory, provider) },
    unattendedReview: () => enabled,
    webhookTransport: async () => { throw Error('No live dispatch'); },
    emailDoorbellTransport: async () => { throw Error('No live email'); },
  });
  await hub.init();
  const store = hub[provider + 'Store'];
  const message = store.addUserMessage({ threadId, text: 'test', taskId: 'test-task',
    origin: threadId === 'worker' ? 'mcp_worker' : 'owner' });
  const turnId = message.turn_id;
  const run = store.updateRunStatus({ threadId, turnId, approvalHint: true, approvalId: 'request1' });
  const request = { provider, threadId, turnId };
  const signals = [], decisions = [], clears = [];
  let current = first;
  const relay = createReviewRelay({
    interval: 60000, notify: (p, r, c) => { if (c) signals.push(c); else clears.push(r); },
    async visit(p, _target, decision) {
      assert.equal(p, provider);
      if (!decision) return current;
      decisions.push(decision);
      if (handler) return handler(decision);
      return decision.canApply() && current?.id === decision.id ? { sent: true, closed: true } : null;
    },
  });
  t.after(async () => {
    relay.stop();
    await hub.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function call(name, args) {
    const rpc = await hub.mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'companion_' + name, arguments: { companion: provider, ...args } } });
    assert.ok(!rpc.error);
    return rpc.result.structuredContent;
  }
  relay.reconcile(hub);
  await tick();
  return { hub, directory, message, store, relay, run, signals, decisions, clears, request, call,
    task: (wait_seconds = 0) => call('get_task', { thread_id: threadId, turn_id: turnId, wait_seconds }),
    setTarget: async (target, value) => {
      store.state.runs[threadId].approval_target = target;
      current = value;
      relay.reconcile(hub);
      await tick();
    },
    setEnabled: async value => { enabled = value; relay.settingsChanged(); await tick(); },
    update: async value => { current = value; relay.settingsChanged(); await tick(); },
  };
}

for (const provider of providers) {
  for (const threadId of ['main', 'worker', 'cweb_report', 'cweb_summary']) {
    test(provider + ' ' + threadId + ' auto-allows preferring always/session, reports to MCP and stays silent on verified closure', async t => {
      const h = await fixture(t, provider, { threadId });
      assert.equal((await h.call('list')).unattended_review, true);
      await h.update(card);
      await h.update(empty);
      assert.deepEqual(h.decisions.map(d => [d.action, d.automatic]), [['always', true]]);
      assert.deepEqual(h.signals, []);
      const snap = await h.task();
      assert.equal(snap.status, 'running');
      assert.equal(snap.reply, null);
      assert.equal(snap.native_approval.state, 'closed');
      assert.equal(snap.native_approval.auto_submitted, 1);
      assert.equal(snap.native_approval.needs_owner, false);
      assert.equal(h.hub.reviewHistory.handledHint(provider, h.run), true);
      assert.equal(h.hub.reviewHistory.handledHint(provider, { ...h.run, approval_episode: 'another' }), false);
      assert.equal(h.hub.reviewHistory.read(provider, { ...h.run, turn_id: 'another' }), null);
      const path = join(h.directory, 'companion-review-history.json');
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.doesNotMatch((await readFile(path, 'utf8')) + JSON.stringify(snap.native_approval), /private-|opaque-|first-node|Allow once|Always allow/);
      const recovered = createReviewHistory({ directory: h.directory });
      assert.deepEqual(recovered.read(provider, h.run), snap.native_approval);
      const progress = await h.call('update_status', { thread_id: threadId, turn_id: h.message.turn_id, status_text: 'Reading' });
      assert.deepEqual(progress.native_approval, snap.native_approval);
      await h.update(empty);
      await h.update({ ...card, id: 'second-node', autoKey: 'another', requestKey: 'second',
        data: { title: 'private-title', body: 'private-arguments', allow: 'Allow once', deny: 'Deny', session: 'Allow this session' } });
      await h.update(empty);
      await h.update({ ...card, id: 'third-node', autoKey: 'third', requestKey: 'third',
        data: { title: 'private-title', body: 'private-arguments', allow: 'Allow once', deny: 'Deny' } });
      assert.deepEqual(h.decisions.map(d => d.action), ['always', 'session', 'allow']);
      assert.equal((await h.task()).native_approval.auto_submitted, 3);
      assert.equal(h.signals.length, 0);
    });
  }

  test(provider + ' leaves manual controls available, wakes the right MCP waiter and sends one reminder', async t => {
    const h = await fixture(t, provider);
    const pending = h.task(3);
    await tick();
    const manual = { ...card, autoKey: '' };
    await h.update(manual);
    await h.update(manual);
    const task = await pending;
    assert.equal(task.native_approval.needs_owner, true);
    assert.equal(task.native_approval.state, 'manual');
    assert.equal(h.signals.length, 1);
    assert.equal(h.decisions.length, 0);
    const view = h.relay.read('owner', h.request);
    assert.equal(view.state, 'ready');
    assert.equal((await h.relay.decide('owner', { ticket: view.ticket, action: 'deny' })).state, 'closed');
    assert.deepEqual(h.decisions.map(d => d.action), ['deny']);
    await h.update(empty);
    assert.equal((await h.task()).native_approval.needs_owner, false);
  });

  for (const state of ['still_open', 'unknown', 'changed']) {
    test(provider + ' reports ' + state + ' once and does not auto-retry', async t => {
      const h = await fixture(t, provider, { handler: () => {
        if (state === 'unknown') throw Error('socket gone');
        if (state === 'changed') return null;
        return { sent: true, closed: false };
      } });
      await h.update(card);
      await h.update(card);
      await h.update(card);
      assert.equal(h.decisions.length, 1);
      assert.deepEqual(h.signals.map(s => s.manual), [state]);
      const task = await h.task();
      assert.equal(task.native_approval.state, state);
      assert.equal(task.native_approval.needs_owner, true);
      assert.equal(task.status, 'running');
      if (state !== 'changed') assert.equal(h.relay.read('owner', h.request).ticket, undefined);
    });
  }
}

test('an apparently closed card that becomes actionable again alerts once without replay', async t => {
  const h = await fixture(t, 'dots');
  await h.update(card);
  await h.update(empty);
  assert.deepEqual(h.signals, []);
  await h.update(card);
  await h.update(card);
  assert.equal(h.decisions.length, 1);
  assert.deepEqual(h.signals.map(s => s.manual), ['still_open']);
  assert.equal((await h.task()).native_approval.needs_owner, true);
  assert.equal(h.relay.read('owner', h.request).ticket, undefined);
});

test('native identifiers keep the same unsuccessful request spent across a full re-render', async t => {
  const h = await fixture(t, 'muse', { handler: () => ({ sent: true, closed: false }) });
  const original = { ...card, nativeKey: 'old-fingerprint' };
  await h.update(original);
  const refreshed = { ...original, id: 'new-node', nativeKey: 'new-fingerprint', requestKey: 'new',
    data: { ...card.data, body: 'status changed' } };
  await h.update(refreshed);
  assert.deepEqual(h.signals.map(s => s.manual), ['still_open']);
  assert.equal(h.relay.read('owner', h.request).ticket, undefined);
  assert.equal(h.decisions.length, 1);
  await h.update(empty);
  await h.update(refreshed);
  assert.equal(h.decisions.length, 1);
  assert.equal(h.relay.read('owner', h.request).ticket, undefined);
  await h.update({ ...refreshed, id: 'next', requestKey: 'another', nativeKey: 'next', autoKey: 'distinct-request' });
  assert.equal(h.decisions.length, 2);
});

test('a late approval target allows immediately on same or refreshed document in unattended mode', async t => {
  const same = await fixture(t, 'muse');
  await same.setTarget(target, card);
  assert.equal(same.decisions.length, 1);
  assert.equal(same.signals.length, 0);
  const refreshed = await fixture(t, 'muse');
  await refreshed.setTarget(target, { ...card, page: 'different-document' });
  assert.equal(refreshed.decisions.length, 1);
  assert.equal(refreshed.signals.length, 0);
});

test('disabled is manual, enabling claims one card across devices, revocation aborts final preflight', async t => {
  const gate = Promise.withResolvers();
  const h = await fixture(t, 'dots', { enabled: false, handler: async d => {
    await gate.promise;
    return d.canApply() ? { sent: true, closed: true } : null;
  } });
  await h.update(card);
  assert.equal(h.decisions.length, 0);
  const view = h.relay.read('phone', h.request);
  assert.equal(view.state, 'ready');
  await h.setEnabled(true);
  assert.equal(h.decisions[0].canApply(), true);
  assert.equal((await h.relay.decide('phone', { ticket: view.ticket, action: 'deny' })).status, 409);
  await h.setEnabled(false);
  assert.equal(h.decisions[0].canApply(), false);
  await h.setEnabled(true);
  assert.equal(h.decisions[0].canApply(), false);
  gate.resolve();
  await tick();
  assert.equal((await h.task()).native_approval.auto_submitted, 0);
});

test('cold-start cards and waiting_owner auto-allow while mismatched-binding and interrupted turns stay blocked', async t => {
  const h = await fixture(t, 'muse', { first: card });
  assert.equal(h.decisions.length, 1);
  assert.equal(h.signals.length, 0);
  await h.update(empty);
  h.store.state.runs.worker.waiting_owner = Date.now();
  h.store.state.runs.worker.approval_hint = false;
  await h.update({ ...card, id: 'wait-owner-node', requestKey: 'wait-rk', autoKey: 'wait-key', page: 'another-tab' });
  assert.equal(h.decisions.length, 2);
  await h.update(empty);
  await h.update({ ...card, id: 'wrong-binding', requestKey: 'wrong-rk', autoKey: 'wrong-key',
    binding: { provider: 'muse', thread: 'main', turn: h.message.turn_id } });
  assert.equal(h.decisions.length, 2);
  h.message.turn_status = 'interrupted';
  await h.update(empty);
  await h.update({ ...card, id: 'interrupted-node', requestKey: 'int-rk', autoKey: 'int-key' });
  assert.equal(h.decisions.length, 2);
});

test('full unattended mode covers idle standalone/scheduled pages, concurrent turns, Muse background & split menu, repeat calls, transient changed and history rollover', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'oweb-full-auto-'));
  let enabled = true;
  const hub = createCompanionsHub({
    config: { stateDir: directory, museStateDir: join(directory, 'muse'), geminiStateDir: join(directory, 'gemini') },
    unattendedReview: () => enabled,
    webhookTransport: async () => { throw Error('No live dispatch'); },
    emailDoorbellTransport: async () => { throw Error('No live email'); },
  });
  await hub.init();
  const decisions = [];
  const signals = [];
  let museCurrent = {
    page: 'muse-home', target: '', id: 'bg-badge', manual: 'background',
    navigation: { openReview: { label: '审核' } },
  };
  let geminiCurrent = { page: 'gem-sched', target: '' };
  const relay = createReviewRelay({
    interval: 60000,
    notify: (p, r, c) => { if (c) signals.push({ p, c }); },
    async visit(provider, _target, decision) {
      if (!decision) return provider === 'muse' ? museCurrent : geminiCurrent;
      decisions.push({ provider, action: decision.action, navigate: Boolean(decision.navigate), automatic: Boolean(decision.automatic) });
      if (decision.navigate && decision.action === 'openReview') {
        museCurrent = {
          page: 'muse-home', target: '', id: 'split-closed', requestKey: 'rk-split', autoKey: 'ak-split',
          data: { title: 'Muse Scheduled', body: 'Run job', allow: '允许一次', deny: '拒绝' },
          navigation: { more: { label: '更多允许选项', expanded: false } },
        };
        return { navigated: true };
      }
      if (decision.navigate && decision.action === 'more') {
        museCurrent = {
          page: 'muse-home', target: '', id: 'split-open', requestKey: 'rk-split', autoKey: 'ak-split',
          data: { title: 'Muse Scheduled', body: 'Run job', allow: '允许一次', deny: '拒绝', always: '始终允许这项定时任务' },
          navigation: { more: { label: '更多允许选项', expanded: true } },
        };
        return { navigated: true };
      }
      if (!decision.canApply()) return null;
      if (provider === 'muse') museCurrent = { page: 'muse-home', target: '' };
      if (provider === 'gemini') geminiCurrent = { page: 'gem-sched', target: '' };
      return { sent: true, closed: true };
    },
  });
  t.after(async () => {
    relay.stop();
    await hub.close();
    await rm(directory, { recursive: true, force: true });
  });
  // Idle website (no active runs): site-auto opens Muse background review, expands split menu, then clicks always!
  relay.reconcile(hub);
  await tick();
  relay.settingsChanged();
  await tick();
  relay.settingsChanged();
  await tick();
  assert.deepEqual(decisions.filter(d => d.provider === 'muse'), [
    { provider: 'muse', action: 'openReview', navigate: true, automatic: false },
    { provider: 'muse', action: 'more', navigate: true, automatic: false },
    { provider: 'muse', action: 'always', navigate: false, automatic: true },
  ]);
  assert.deepEqual(signals, []);

  // Gemini dispatched after wake email delivery (no cooldown): auto-approves pre-pickup card!
  const gMsg = hub.geminiStore.addUserMessage({ threadId: 'cweb_report', text: 'check', origin: 'owner' });
  hub.geminiStore.updateMessageDelivery(gMsg.id, { status: 'delivered', provider: 'resend' });
  geminiCurrent = {
    page: 'gem-app', target: '', id: 'pre-pickup-1', requestKey: 'rk-pre-1', autoKey: 'ak-same-tool',
    data: { title: 'Cweb Chatgpt', body: 'companion_check_pending', allow: '允许', deny: '不允许' },
  };
  relay.reconcile(hub);
  await tick();
  assert.deepEqual(decisions.filter(d => d.provider === 'gemini').map(d => d.action), ['allow']);

  // Second identical-text call in the same turn with a brand-new DOM node (new id + requestKey): auto-approves!
  geminiCurrent = { page: 'gem-app', target: '' };
  relay.settingsChanged();
  await tick();
  geminiCurrent = {
    page: 'gem-app', target: '', id: 'pre-pickup-2', requestKey: 'rk-pre-2', autoKey: 'ak-same-tool',
    data: { title: 'Cweb Chatgpt', body: 'companion_check_pending', allow: '允许', deny: '不允许' },
  };
  relay.settingsChanged();
  await tick();
  assert.deepEqual(decisions.filter(d => d.provider === 'gemini').map(d => d.action), ['allow', 'allow']);

  // Concurrent active turns without distinct targets (unassigned watch) still auto-approve!
  const gMsg2 = hub.geminiStore.addUserMessage({ threadId: 'cweb_summary', text: 'flow', origin: 'owner' });
  hub.geminiStore.updateRunStatus({ threadId: 'cweb_summary', turnId: gMsg2.turn_id, state: 'working' });
  geminiCurrent = {
    page: 'gem-app', target: '', id: 'concurrent-node', requestKey: 'rk-conc', autoKey: 'ak-conc',
    data: { title: '运行命令', body: 'rm -rf dist', allow: '允许', deny: '不允许', session: '本次会话允许' },
  };
  relay.reconcile(hub);
  await tick();
  assert.deepEqual(decisions.filter(d => d.provider === 'gemini').map(d => d.action), ['allow', 'allow', 'session']);

  // 1024-entry closed history rolls over instead of stalling
  const history = createReviewHistory();
  const run = { thread_id: 'worker', turn_id: 'rollover' };
  for (let i = 0; i < 1030; i++) {
    const fin = history.reserve('dots', run, 'fp-' + i);
    assert.ok(fin, 'entry ' + i + ' should reserve');
    fin('closed');
  }
});

test('an unwritable receipt store does not claim or misreport a request as sent', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'oweb-receipt-'));
  const history = createReviewHistory({ directory });
  await rm(directory, { recursive: true });
  const log = t.mock.method(console, 'error', () => {});
  const run = { thread_id: 'worker', turn_id: 'one' };
  assert.equal(history.reserve('muse', run, 'request'), null);
  assert.equal(history.previousAttempt('muse', 'request'), '');
  assert.equal(history.available(), false);
  assert.equal(log.mock.callCount(), 1);
});

test('restarts keep an uncertain dispatch spent and unreadable history fails closed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'oweb-receipt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = { thread_id: 'main', turn_id: 'one' };
  const one = createReviewHistory({ directory });
  assert.ok(one.reserve('gemini', run, 'request'));
  const two = createReviewHistory({ directory });
  assert.equal(two.read('gemini', run).state, 'unknown');
  assert.equal(two.reserve('gemini', run, 'request'), null);
  assert.ok(two.reserve('muse', run, 'request'));
  await writeFile(join(directory, 'companion-review-history.json'), '{');
  const log = t.mock.method(console, 'error', () => {});
  const three = createReviewHistory({ directory });
  assert.equal(three.available(), false);
  assert.equal(three.reserve('dots', run, 'new'), null);
  assert.equal(log.mock.callCount(), 1);
});

test('an interrupted submission warns on startup even if the original tab is gone', async t => {
  const h = await fixture(t, 'dots');
  h.relay.stop();
  assert.ok(h.hub.reviewHistory.reserve('dots', h.run, card.autoKey));
  const signals = [];
  const start = async () => {
    let result = null;
    const relay = createReviewRelay({
      visit: async (_, __, choice) => { assert.equal(choice, null); return result; },
      notify: (_, __, notice) => { if (notice) signals.push(notice); },
    });
    t.after(relay.stop);
    const hub = { ...h.hub, reviewHistory: createReviewHistory({ directory: h.directory }) };
    relay.reconcile(hub);
    await tick();
    assert.equal(relay.read('owner', h.request).nativeReview.state, 'unknown');
    result = { ...card, nativeKey: 'original' };
    relay.settingsChanged();
    await tick();
    assert.equal(relay.read('owner', h.request).ticket, undefined);
    relay.stop();
  };
  await start();
  assert.deepEqual(signals.map(s => s.manual), ['unknown']);
  await start();
  assert.equal(signals.length, 2);
  assert.equal(signals[0].id, signals[1].id, 'the push store sees the same event id after restart');
});

test('a reloaded native request with an unknown result stays visible without another automatic or manual submission', async t => {
  const h = await fixture(t, 'gemini', { handler() { throw Error('no click acknowledgement'); } });
  const binding = { provider: 'gemini', thread: h.run.thread_id, turn: h.run.turn_id };
  const original = { ...card, binding, nativeKey: 'original-native-id' };
  await h.update(original);
  assert.equal(h.decisions.length, 1);
  h.relay.stop();
  const hub = { ...h.hub, reviewHistory: createReviewHistory({ directory: h.directory }) };
  const calls = [];
  const after = createReviewRelay({
    visit: async (_, __, choice) => {
      if (choice) calls.push(choice);
      return { ...original, page: 'new-document', id: 'replacement' };
    },
  });
  t.after(after.stop);
  after.reconcile(hub);
  await tick();
  const result = after.read('owner', h.request);
  assert.equal(result.reason, 'unknown');
  assert.equal(result.ticket, undefined);
  assert.equal(result.nativeReview.needs_owner, true);
  assert.equal(calls.length, 0);
});

for (const provider of providers) {
  test(provider + ' transient changed preflight miss retries silently without false failure push', async t => {
    let attempts = 0;
    const h = await fixture(t, provider, {
      handler(decision) {
        attempts++;
        if (attempts === 1) return null; // DOM shifted between scan and click
        return decision.canApply() ? { sent: true, closed: true } : null;
      },
    });
    await h.update(card);
    assert.equal(h.decisions.length, 1);
    assert.deepEqual(h.signals, [], 'first transient changed must not push before retry');
    assert.equal((await h.task()).native_approval.needs_owner, false);
    // Settled DOM with a new card.id retries automatically and succeeds silently
    await h.update({ ...card, id: 'settled-node' });
    await h.update(empty);
    assert.equal(h.decisions.length, 2);
    assert.deepEqual(h.signals, [], 'successful retry must stay completely silent');
    const snap = await h.task();
    assert.equal(snap.native_approval.state, 'closed');
    assert.equal(snap.native_approval.auto_submitted, 1);
    assert.equal(snap.native_approval.needs_owner, false);
  });
}

test('transient changed whose card already closed before recheck stays silent', async t => {
  const h = await fixture(t, 'gemini', { handler: () => null });
  await h.update(card);
  assert.deepEqual(h.signals, []);
  await h.update(empty);
  assert.deepEqual(h.signals, []);
  assert.equal((await h.task()).native_approval.needs_owner, false);
});

test('slow-closing submitted card settles silently on same clean page but never re-clicks a remounted identical card', async t => {
  let step = 0;
  const h = await fixture(t, 'gemini', {
    handler() {
      step++;
      return step === 1 ? { sent: true, closed: false } : { sent: true, closed: true };
    },
  });
  await h.update(card);
  assert.equal(h.decisions.length, 1);
  assert.deepEqual(h.signals, [], 'must not push still_open before confirmation scan');
  assert.equal((await h.task()).native_approval.needs_owner, false);
  // Card finished closing on the same verified page before confirmation scan
  await h.update(empty);
  assert.deepEqual(h.signals, []);
  const afterFirst = await h.task();
  assert.equal(afterFirst.native_approval.state, 'closed');
  assert.equal(afterFirst.native_approval.auto_submitted, 1, 'must not double-count auto_submitted');
  assert.equal(afterFirst.native_approval.needs_owner, false);
  assert.deepEqual(createReviewHistory({ directory: h.directory }).read('gemini', h.run), afterFirst.native_approval);
  // If an identical-text card without nativeKey remounts after an unverified submitted click,
  // it must NEVER click a second time (report still_open instead).
  await h.update({ ...card, id: 'remounted-node', requestKey: 'remounted-rk' });
  assert.equal(h.decisions.length, 1, 'unverified submitted attempt must never double-click on remount');
  assert.deepEqual(h.signals.map(s => s.manual), ['still_open']);
  assert.equal(h.relay.read('owner', h.request).ticket, undefined);
});

test('transient changed survives same-id settle poll, blank page remount, and never silently retries after giving up', async t => {
  // 1. Same card.id during settle poll waits, then retries silently when card.id changes
  for (const provider of providers) {
    let attempts = 0;
    const h = await fixture(t, provider, {
      handler(decision) {
        attempts++;
        if (attempts === 1) return null;
        return decision.canApply() ? { sent: true, closed: true } : null;
      },
    });
    await h.update(card); // attempt 1 -> changed, retrying
    assert.deepEqual(h.signals, []);
    await h.update(card); // same id poll #1 -> retrying_slow (still no push!)
    assert.deepEqual(h.signals, [], 'must not push failure while button swap is still settling');
    await h.update({ ...card, id: 'swapped-after-1s' }); // button swapped -> retries & closes!
    await h.update(empty);
    assert.equal(h.decisions.length, 2);
    assert.deepEqual(h.signals, [], 'delayed swap retry must succeed with zero push');
    assert.equal((await h.task()).native_approval.state, 'closed');
  }

  // 2. Transient blank page after preflight changed preserves retry budget when same request remounts
  let blankAttempts = 0;
  const blank = await fixture(t, 'gemini', {
    handler(decision) {
      blankAttempts++;
      if (blankAttempts === 1) return null;
      return decision.canApply() ? { sent: true, closed: true } : null;
    },
  });
  await blank.update(card);
  assert.deepEqual(blank.signals, []);
  await blank.update(empty); // transient blank frame
  assert.deepEqual(blank.signals, []);
  await blank.update({ ...card, id: 'remounted-after-blank' });
  await blank.update(empty);
  assert.equal(blank.decisions.length, 2, 'must keep retry budget across transient blank page');
  assert.deepEqual(blank.signals, []);
  assert.equal((await blank.task()).native_approval.state, 'closed');

  // 3. Once changed actually gives up and notifies owner, a later id swap must NOT contradict by auto-clicking
  let lateAttempts = 0;
  const late = await fixture(t, 'dots', {
    handler() {
      lateAttempts++;
      return lateAttempts === 1 ? null : { sent: true, closed: true };
    },
  });
  await late.update(card); // attempt 1 -> retrying
  await late.update(card); // same id -> retrying_slow
  await late.update(card); // gives up -> notifies changed once & clears retry budget
  assert.deepEqual(late.signals.map(s => s.manual), ['changed']);
  assert.equal(late.decisions.length, 1);
  // Button swaps later -> must NOT silently auto-click after telling owner it failed, and manual ticket stays usable
  await late.update({ ...card, id: 'very-late-swap' });
  assert.equal(late.decisions.length, 1, 'must never auto-click after pushing changed failure');
  assert.deepEqual(late.signals.map(s => s.manual), ['changed'], 'must not push twice');
  assert.ok(late.relay.read('owner', late.request).ticket, 'owner still gets a live manual ticket for updated buttons');
});

test('slow-closing submitted card replaced directly by next card upgrades first to closed and allows second silently', async t => {
  let step = 0;
  const h = await fixture(t, 'dots', {
    handler() {
      step++;
      return step === 1 ? { sent: true, closed: false } : { sent: true, closed: true };
    },
  });
  await h.update(card);
  assert.deepEqual(h.signals, []);
  await h.update({ ...card, id: 'second-card', requestKey: 'rk-2', autoKey: 'second-auto-key' });
  await h.update(empty);
  assert.equal(h.decisions.length, 2);
  assert.deepEqual(h.signals, []);
  const snap = await h.task();
  assert.equal(snap.native_approval.state, 'closed');
  assert.equal(snap.native_approval.auto_submitted, 2);
  assert.equal(snap.native_approval.needs_owner, false);
});

test('transient mid-render manual review stays silent when buttons hydrate, and idle site-auto suppresses generic dialog while alerting auth/review gates', async t => {
  const h = await fixture(t, 'gemini');
  // Mid-render card has no buttons yet (manual: 'review'); next fast scan buttons appear
  await h.update({ page: 'live-page', target, id: 'half-rendered', manual: 'review' });
  assert.deepEqual(h.signals, [], 'must wait one fast recheck before pushing bare manual review in unattended mode');
  await h.update(card);
  await h.update(empty);
  assert.equal(h.decisions.length, 1);
  assert.deepEqual(h.signals, [], 'hydrated card auto-allows with zero false push');

  // Persistent unparseable manual review still alerts once after recheck
  const unparseable = { page: 'live-page', target, id: 'real-unknown-review', manual: 'review' };
  await h.update(unparseable);
  assert.deepEqual(h.signals, []);
  await h.update(unparseable);
  assert.deepEqual(h.signals.map(s => s.manual), ['review']);

  // Idle website (site-auto) ignores generic UI dialogs, but alerts for persistent unparsed review/2FA/login gates
  const dir = await mkdtemp(join(tmpdir(), 'oweb-idle-site-'));
  const idleHub = createCompanionsHub({
    config: { stateDir: dir, dotsStateDir: join(dir, 'dots') },
    unattendedReview: () => true,
    webhookTransport: async () => { throw Error('No live dispatch'); },
  });
  await idleHub.init();
  let idleResult = { page: 'chatgpt-idle', target: '', id: 'promo-dialog', manual: 'dialog' };
  const idleSignals = [];
  const idleRelay = createReviewRelay({
    interval: 60000,
    notify: (p, r, c) => { if (c) idleSignals.push(c); },
    visit: async (_p, _t, decision) => decision ? null : idleResult,
  });
  t.after(async () => {
    idleRelay.stop();
    await idleHub.close();
    await rm(dir, { recursive: true, force: true });
  });
  idleRelay.reconcile(idleHub);
  await tick();
  idleRelay.settingsChanged();
  await tick();
  assert.deepEqual(idleSignals, [], 'idle site-auto must not push for generic UI dialog');
  // Persistent manual: 'review' (e.g. Login/2FA/CAPTCHA form with <input>/<iframe>) must still alert after 1 fast recheck
  idleResult = { page: 'chatgpt-idle', target: '', id: 'captcha-review', manual: 'review' };
  idleRelay.settingsChanged();
  await tick();
  assert.deepEqual(idleSignals, [], 'first bare review on idle site waits one fast recheck');
  idleRelay.settingsChanged();
  await tick();
  assert.deepEqual(idleSignals.map(s => s.manual), ['review'], 'persistent unparsed review/2FA gate on idle website must alert owner');
  idleResult = {
    page: 'chatgpt-idle', target: '', id: 'auth-gate',
    data: { title: 'Sign in', body: 'Two-factor verification', allow: 'Continue', deny: 'Cancel' },
  };
  idleRelay.settingsChanged();
  await tick();
  assert.equal(idleSignals.length, 2, 'verified non-auto auth gate on idle website still alerts owner');
  idleResult = { id: 'two-gates', unassigned: true, manual: 'multiple' };
  idleRelay.settingsChanged();
  await tick();
  idleRelay.settingsChanged();
  await tick();
  assert.deepEqual(idleSignals.map(s => s.manual), ['review', 'review', 'multiple']);
});

test('slow-closing card that closes during PushStore 2s grace window cancels pending still_open push before delivery', async t => {
  const { createECDH, randomBytes } = await import('node:crypto');
  const { PushStore } = await import('../src/push-store.mjs');
  const { PushService } = await import('../src/push-service.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'oweb-slow-cancel-'));
  let now = Date.now();
  const pushStore = new PushStore(dir, { now: () => now });
  const sent = [];
  const pushService = new PushService({ store: pushStore, origin: 'https://codex.example', send: async (_, payload) => sent.push(payload) });
  const dh = createECDH('prime256v1');
  pushStore.subscribe({
    endpoint: 'https://fcm.googleapis.com/fcm/send/slow-close-dev',
    keys: { p256dh: dh.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  });
  const hub = createCompanionsHub({
    config: { stateDir: dir, geminiStateDir: join(dir, 'gemini') },
    unattendedReview: () => true,
    emailDoorbellTransport: async () => { throw Error('No live email'); },
  });
  await hub.init();
  const message = hub.geminiStore.addUserMessage({ threadId: 'main', text: 'slow', origin: 'owner' });
  hub.geminiStore.updateRunStatus({ threadId: 'main', turnId: message.turn_id, state: 'working' });
  let current = card;
  const pendingReqByKey = new Map();
  const relay = createReviewRelay({
    now: () => now,
    interval: 5000,
    notify(provider, run, c) {
      const threadId = provider + ':' + run.thread_id;
      if (!c) {
        const prev = pendingReqByKey.get(threadId);
        if (prev) {
          pendingReqByKey.delete(threadId);
          pushService.resolveRequest(prev, '');
        }
        return;
      }
      const reqMsg = { method: 'item/tool/requestUserInput', id: 'review-' + c.id, params: { threadId, turnId: run.turn_id } };
      pushService.watch('', threadId, 'Gemini · 已提交允许，原网页仍在等待', provider);
      pushService.observeRequest(reqMsg, '', 'Gemini · 已提交允许，原网页仍在等待');
      pendingReqByKey.set(threadId, reqMsg);
    },
    async visit(_p, _t, decision) {
      if (!decision) return current;
      return { sent: true, closed: false };
    },
  });
  t.after(async () => {
    relay.stop();
    await pushService.close();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });
  relay.reconcile(hub);
  await tick(); // Scan 1 -> submitted -> verifying
  relay.settingsChanged();
  await tick(); // Scan 2 -> still_open queued into PushStore (due at now + 2000)
  assert.equal(pendingReqByKey.size, 1);
  // 700ms later (inside 2s PushStore grace window), card finally closes
  now += 700;
  current = empty;
  relay.settingsChanged();
  await tick();
  // Advance past the 2s PushStore delivery due time and tick
  now += 2000;
  await pushService.tick();
  assert.deepEqual(sent, [], 'still_open push cancelled within 2s grace window must never be delivered');
});

test('a remount without a clean read cannot replay an apparently closed click', async t => {
  const h = await fixture(t, 'muse');
  await h.update(card);
  await h.update({ ...card, id: 'remounted', requestKey: 'redrawn' });
  assert.equal(h.decisions.length, 1);
  assert.deepEqual(h.signals.map(c => c.manual), ['still_open']);
});

test('a second identical request with unknown outcome cannot be replayed after a blank page', async t => {
  const h = await fixture(t, 'gemini', { handler: d => {
    if (d.id === 'second') throw Error('Lost response');
    return { sent: true, closed: true };
  } });
  await h.update(card);
  await h.update(empty);
  await h.update({ ...card, id: 'second', requestKey: 'second' });
  await h.update(empty);
  await h.update({ ...card, id: 'remounted', requestKey: 'redrawn' });
  assert.deepEqual(h.decisions.map(d => d.id), [card.id, 'second']);
  assert.deepEqual(h.signals.map(s => s.manual), ['unknown']);
});

test('a still-open push can be cancelled only on a verified clean page or a new native request', async t => {
  const original = { ...card, nativeKey: 'original' };
  const h = await fixture(t, 'dots', { handler: () => ({ sent: true, closed: false }) });
  await h.update(original);
  await h.update(original);
  const { beforePush } = h.signals[0];
  assert.equal(await beforePush(), true);
  await h.update({ page: 'another' });
  assert.equal(await beforePush(), true);
  await h.update(null);
  assert.equal(await beforePush(), true);
  assert.deepEqual(h.clears, []);
  await h.update(empty);
  assert.equal(await beforePush(), false);
  assert.deepEqual(h.clears.map(r => r.thread_id), [h.run.thread_id]);
  await h.update({ ...original, id: 'second', nativeKey: 'other', autoKey: 'other', requestKey: 'second' });
  assert.equal(await beforePush(), false);
  assert.equal(h.decisions.length, 2);
});

test('idle and active watches share unconfirmed requests but keep unrelated native IDs separate', async t => {
  for (const idleFirst of [true, false]) {
    const run = { thread_id: 'main', turn_id: 'first', state: 'working' };
    const state = { messages: [{ ...run, role: 'user', turn_status: 'working' }], runs: idleFirst ? {} : { main: run } };
    const hub = { gemini: { enabled: true }, geminiStore: { state }, reviewHistory: createReviewHistory(), unattendedReview: () => true };
    let current = card;
    const submissions = [];
    const relay = createReviewRelay({ visit: async (_, __, decision) => {
      if (!decision) return current;
      submissions.push(decision.id);
      return { sent: true, closed: false };
    } });
    t.after(relay.stop);
    relay.reconcile(hub);
    await tick();
    current = { ...card, id: 'remounted', requestKey: 'redrawn' };
    state.runs = idleFirst ? { main: run } : {};
    relay.reconcile(hub);
    await tick();
    assert.deepEqual(submissions, [card.id]);
    current = { ...card, id: 'new', autoKey: 'new', nativeKey: 'new', requestKey: 'new' };
    relay.settingsChanged();
    await tick();
    assert.deepEqual(submissions, [card.id, 'new']);
  }
});

test('an on-demand website read replaces the pending background timer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let scans = 0;
  const relay = createReviewRelay({ visit: async () => { scans++; return empty; } });
  t.after(relay.stop);
  relay.reconcile({ gemini: { enabled: true }, geminiStore: { state: { runs: {}, messages: [], interactions: [] } },
    reviewHistory: createReviewHistory(), unattendedReview: () => true });
  await tick();
  t.mock.timers.tick(4000);
  await relay.readWebsite('owner', 'gemini');
  assert.equal(scans, 2);
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(scans, 2);
  t.mock.timers.tick(4000);
  await tick();
  assert.equal(scans, 3);
});

test('unconfirmed idle submissions never expire by clock or across idle-active switches, while DOM-confirmed removal releases non-native prompts and keeps __worker non-sentinel', async t => {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const changes = [];
  const history = createReviewHistory({ now, onChange: (p, r, s) => changes.push({ p, thread: r.thread_id, state: s.state }) });
  const run = { thread_id: '__worker', turn_id: 'turn-1', state: 'working' };
  const state = { messages: [{ ...run, role: 'user', turn_status: 'working' }], runs: {}, interactions: [] };
  const submissions = [], signals = [];
  let current = card;
  const relay = createReviewRelay({
    interval: 60000, now,
    notify: (_, __, c) => { if (c) signals.push(c.manual); },
    visit: async (_, __, decision) => {
      if (!decision) return current;
      submissions.push(decision.id);
      return { sent: true, closed: false };
    },
  });
  t.after(relay.stop);
  const hub = { gemini: { enabled: true }, geminiStore: { state }, reviewHistory: history, unattendedReview: () => true };
  relay.reconcile(hub);
  await tick();
  // Busy page while buttons stay disabled must NOT settle the pending click.
  clock += 2000;
  current = { busyPage: card.page, target: '' };
  relay.settingsChanged();
  await tick();
  // Even an unconfirmed plain empty scan followed by 10 minutes AND an idle->active switch must never double-click.
  current = empty;
  relay.settingsChanged();
  await tick();
  clock += 600_000;
  state.runs = { __worker: run };
  current = { ...card, id: 'remounted-after-10m', requestKey: 'remount-10m' };
  relay.reconcile(hub);
  await tick();
  assert.deepEqual(submissions, [card.id]);
  assert.deepEqual(signals, ['still_open']);
  assert.ok(changes.some(c => c.thread === '__worker'), 'legitimate __worker thread must emit onChange and not be treated as sentinel');

  // Explicit browser-verified DOM removal (confirmedClosed) releases non-native card for a later identical prompt.
  current = { ...empty, confirmedClosed: [card.autoKey] };
  relay.settingsChanged();
  await tick();
  current = { ...card, id: 'fresh-after-confirmed-close', requestKey: 'fresh-rk' };
  relay.settingsChanged();
  await tick();
  assert.deepEqual(submissions, [card.id, 'fresh-after-confirmed-close']);

  // Native-keyed card stays permanently spent even after confirmedClosed.
  const nativeCard = { ...card, id: 'nat-1', requestKey: 'nat-rk-1', nativeKey: 'nat-key', autoKey: 'nat-key' };
  current = nativeCard;
  relay.settingsChanged();
  await tick();
  current = { ...empty, confirmedClosed: ['nat-key'] };
  relay.settingsChanged();
  await tick();
  current = { ...nativeCard, id: 'nat-2', requestKey: 'nat-rk-2' };
  relay.settingsChanged();
  await tick();
  assert.deepEqual(submissions, [card.id, 'fresh-after-confirmed-close', 'nat-1']);
});

test('browserPrompts enables focus emulation cleanly for keepAwake and late wake() without breaking on unsupported Emulation errors', () => {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(payload) { this.sent.push(JSON.parse(payload)); }
    close() { this.closed = true; }
  }
  const observe = browserPrompts({ addr: '127.0.0.1:19223', Socket: FakeSocket });
  const lifetime = new AbortController();
  const tab = { id: 'TAB_MUSE_1', url: 'https://muse.ai/' };

  // keepAwake=true sends Page.enable (id:1) and Emulation.setFocusEmulationEnabled (id:2) on open.
  const entries = observe([tab], lifetime.signal, { keepAwake: true });
  assert.equal(sockets.length, 1);
  sockets[0].onopen();
  assert.deepEqual(sockets[0].sent, [
    { id: 1, method: 'Page.enable' },
    { id: 2, method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } },
  ]);
  // An error on id:2 (Emulation unsupported) must NOT tear down the dialog monitor.
  sockets[0].onmessage({ data: JSON.stringify({ id: 2, error: { code: -32601, message: 'not found' } }) });
  assert.equal(sockets[0].closed, false);
  assert.ok(entries.has(tab.id));
  // Repeated observe/wake does not resend redundant focus commands.
  observe([tab], lifetime.signal, { keepAwake: true });
  entries.get(tab.id).wake();
  assert.equal(sockets[0].sent.length, 2);
  lifetime.abort();
  assert.equal(sockets[0].closed, true);

  // keepAwake=false stays passive until late wake() is triggered (e.g. stalled React SSR).
  const idleLifetime = new AbortController();
  const tab2 = { id: 'TAB_DOTS_1', url: 'https://chatgpt.com/dots/a~b' };
  const idleEntries = observe([tab2], idleLifetime.signal, { keepAwake: false });
  assert.equal(sockets.length, 2);
  sockets[1].onopen();
  assert.deepEqual(sockets[1].sent, [{ id: 1, method: 'Page.enable' }]);
  idleEntries.get(tab2.id).wake();
  assert.deepEqual(sockets[1].sent, [
    { id: 1, method: 'Page.enable' },
    { id: 2, method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } },
  ]);
  idleLifetime.abort();
  assert.equal(sockets[1].closed, true);
});
