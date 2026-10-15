import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { DraftStore, SubmissionGate, submissionStorageKey } from '../public/composer-state.js';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function section(start, end) {
  const from = app.indexOf(start), to = app.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing application boundary: ${start}`);
  return app.slice(from, to);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function until(predicate) {
  for (let i = 0; i < 30; i++) { if (predicate()) return; await Promise.resolve(); }
  assert.ok(predicate(), 'expected async boundary was reached');
}

// Execute the actual composer gate, steer handler, RPC acknowledgment and
// delivery functions together. No live gateway or model generation is used.
function harness() {
  const disk = new Map(), storage = { getItem: key => disk.get(key) || null, setItem: (key, value) => disk.set(key, value), removeItem: key => disk.delete(key) };
  const nodes = new Map(), node = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', dataset: {}, attrs: {}, disabled: false,
      setAttribute(key, value) { this.attrs[key] = value; }, removeAttribute(key) { delete this.attrs[key]; } });
    return nodes.get(id);
  };
  const state = { lang: 'zh', currentThread: { id: 'one', turns: [{ id: 'active-turn', status: 'inProgress' }] }, activeTurnId: 'active-turn',
    attachments: [], queuedDirections: 0, steeringBusy: false, webTurnStartAttempts: new Map(), pendingSubmission: null, delivery: null, deliveryLastNoticeAt: 0 };
  const calls = [], optimistic = [], scheduled = [], drafts = new DraftStore(storage), revisions = new Map();
  let sequence = 0, response = null, upload = null, rows = [];
  const c = vm.createContext({ state, $: node, localStorage: storage, submissionStorageKey, submissionGate: new SubmissionGate(), composerDrafts: drafts,
    composerEpoch: 'test-page', composerRevisions: revisions, activeComposerScope: 'scope:one',
    DELIVERY_STORAGE_KEY: 'delivery', DELIVERY_STALE_AFTER_MS: 600_000, DELIVERY_CONFIRM_TIMEOUT_MS: 180_000, DELIVERY_RECONCILE_AFTER_MS: 1_500,
    window: { clearTimeout() {} }, console,
    sameThread: (a, b) => String(a || '') === String(b || ''), scopedStorageKey: key => key,
    composerKey: (id = state.currentThread?.id) => `scope:${id}`, currentAttachmentWorkspace: () => '/fixture',
    hasRequest: () => true, requireWebWrite: () => true, canWebWrite: () => true, localWebTurnActive: () => true,
    makeClientUserMessageId: () => `client-${++sequence}`, updateStatus() {}, renderAttachments() {}, resizePrompt() {}, toast() {}, tr: key => key,
    ensureThreadLoaded: async () => {}, uploadAttachments: async () => { if (upload) await upload.promise; }, buildTurnInput: text => [{ type: 'text', text }],
    ensureAttachmentPreview: item => item,
    optimisticUser() {
      const item = { pending: true, removed: false, classList: { remove() { item.pending = false; } }, removeAttribute() {}, remove() { item.removed = true; }, closest: () => null };
      optimistic.push(item); return item;
    },
    clearComposer() { node('prompt').value = ''; state.attachments = []; },
    flushComposerDraft() { drafts.save(`scope:${state.currentThread.id}`, node('prompt').value); },
    saveComposerDraft() { drafts.save(`scope:${state.currentThread.id}`, node('prompt').value); },
    schedulePendingReconciliation(attempt) { scheduled.push(attempt); },
    maybePromoteWebTurn() { assert.fail('steering must not promote or invent a new turn'); },
    historyPageRows: page => page.data || [], epochMs: value => Number(value) || null, isOfficialActiveStatus: value => value === 'inProgress',
    rpc: async (method, params) => { if (method === 'turn/steer') { calls.push({ method, params }); return response ? response.promise : { turnId: params.expectedTurnId }; } return { data: rows }; },
    sendPrompt: () => c.steerPrompt(node('prompt').value.trim(), state.attachments.slice()),
  });
  const functions = ['deliveryRecord', 'persistPendingSubmission', 'readPendingSubmission', 'forgetPendingSubmissionStorage', 'deliveryComposerMatches',
    'renderDeliveryState', 'removeOptimisticUser', 'markOptimisticUserConfirmed', 'restoreComposerFromAttempt', 'markDeliveryRetryable',
    'clearPendingSubmission', 'confirmWebSubmission', 'isUncertainSendError', 'markWebTurnStartUnknown', 'turnTimestamp', 'turnIsActiveForDelivery',
    'findPendingSubmissionTurn', 'reconcilePendingSubmission', 'restorePendingSubmissionForThread'];
  for (const name of functions) {
    const line = app.split('\n').find(value => value.startsWith(`function ${name}(`) || value.startsWith(`async function ${name}(`));
    assert.ok(line, name); vm.runInContext(line, c);
  }
  vm.runInContext(section('function deliveryDraftUnedited(', '\nfunction '), c);
  vm.runInContext(section('async function steerPrompt(', 'async function sendPrompt('), c);
  vm.runInContext(section('const sendPromptBeforeSubmissionGate=', 'switchComposerDraft();\n'), c);
  return { c, state, node, disk, drafts, calls, optimistic, scheduled,
    fill(text) { node('prompt').value = text; const key = `scope:${state.currentThread.id}`; revisions.set(key, (revisions.get(key) || 0) + 1); drafts.save(key, text); },
    send() { return c.sendPrompt(); },
    response() { return response = deferred(); }, upload() { return upload = deferred(); },
    rows(value) { rows = value; },
    navigate(id) { state.currentThread = { id, turns: [] }; c.activeComposerScope = `scope:${id}`; node('prompt').value = drafts.read(`scope:${id}`); },
  };
}

test('accepted steering clears delivery memory, storage and optimistic state without starting another turn', async () => {
  const h = harness(); h.fill('change direction'); await h.send();
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].method, 'turn/steer');
  assert.equal(h.calls[0].params.expectedTurnId, 'active-turn');
  assert.equal(h.state.pendingSubmission, null); assert.equal(h.state.delivery, null); assert.equal(h.disk.has('delivery:thread:one'), false);
  assert.equal(h.node('deliveryStatus').textContent, ''); assert.equal(h.node('send').disabled, false);
  assert.equal(h.node('send').dataset.deliveryPending, undefined); assert.equal(h.state.activeTurnId, 'active-turn');
  assert.equal(h.optimistic[0].pending, false); assert.equal(h.optimistic[0].removed, false);
});

test('double Enter and click while steering share one request; a later intentional steer gets a new ID', async () => {
  const h = harness(), ack = h.response(); h.fill('first direction');
  const one = h.send(), two = h.send(), three = h.send(); assert.equal(one, two); assert.equal(two, three);
  await until(() => h.calls.length === 1);
  assert.equal(h.state.delivery.status, 'sending'); assert.equal(h.node('send').disabled, true);
  assert.notEqual(h.node('deliveryStatus').textContent, '准备发送…');
  ack.resolve({ turnId: 'active-turn' }); await one;
  h.fill('second direction'); await h.send();
  assert.equal(h.calls.length, 2); assert.notEqual(h.calls[0].params.clientUserMessageId, h.calls[1].params.clientUserMessageId);
  assert.equal(h.state.delivery, null); assert.equal(h.state.activeTurnId, 'active-turn');
});

test('an identical draft typed after dispatch survives an older steering acknowledgment', async () => {
  const h = harness(), ack = h.response(); h.fill('same text'); const sent = h.send();
  await until(() => h.calls.length === 1); h.fill('same text'); ack.resolve({ turnId: 'active-turn' }); await sent;
  assert.equal(h.node('prompt').value, 'same text'); assert.equal(h.drafts.read('scope:one'), 'same text'); assert.equal(h.state.delivery, null);
});

test('a definite steering rejection restores the draft, removes the optimistic item and permits retry', async () => {
  const h = harness(), ack = h.response(); h.fill('keep this'); const sent = h.send();
  await until(() => h.calls.length === 1); ack.reject(Object.assign(new Error('No active turn'), { status: 400 })); await sent;
  assert.equal(h.node('prompt').value, 'keep this'); assert.equal(h.optimistic[0].removed, true);
  assert.equal(h.state.delivery, null); assert.equal(h.state.pendingSubmission, null); assert.equal(h.node('send').disabled, false);
  assert.equal(h.disk.has('delivery:thread:one'), false);
  h.response().resolve({ turnId: 'active-turn' }); await h.send(); assert.equal(h.calls.length, 2);
});

test('upload failure before dispatch releases the preparing state without sending', async () => {
  const h = harness(), upload = h.upload(); h.fill('upload draft'); const sent = h.send();
  await until(() => h.state.preparingSubmission); upload.reject(new Error('upload failed')); await sent;
  assert.equal(h.calls.length, 0); assert.equal(h.node('prompt').value, 'upload draft');
  assert.equal(h.state.delivery, null); assert.equal(h.node('send').disabled, false); assert.equal(h.disk.has('delivery:thread:one'), false);
});

test('a lost steering acknowledgment is confirming, not preparing, and cannot cause a blind second send', async () => {
  const h = harness(), ack = h.response(); h.fill('possibly accepted'); const sent = h.send();
  await until(() => h.calls.length === 1); ack.reject(Object.assign(new Error('Gateway timeout'), { status: 504 })); await sent;
  assert.equal(h.state.delivery.status, 'confirming'); assert.equal(h.state.pendingSubmission.method, 'turn/steer');
  assert.equal(h.node('send').disabled, true); assert.equal(h.optimistic[0].removed, false);
  assert.equal(JSON.parse(h.disk.get('delivery:thread:one')).method, 'turn/steer');
  h.fill('do not duplicate'); await h.send(); assert.equal(h.calls.length, 1);
  h.rows([{ id: 'unrelated-new-turn', status: 'inProgress', clientUserMessageId: h.state.pendingSubmission.clientUserMessageId }]);
  await h.c.reconcilePendingSubmission(); assert.equal(h.state.delivery.status, 'confirming'); assert.equal(h.state.activeTurnId, 'active-turn');
});

test('a malformed steering acknowledgment remains unconfirmed instead of unlocking another send', async () => {
  const h = harness(), ack = h.response(); h.fill('missing acknowledgment'); const sent = h.send();
  await until(() => h.calls.length === 1); ack.resolve({}); await sent;
  assert.equal(h.state.delivery.status, 'confirming'); assert.equal(h.node('send').disabled, true);
});

test('switching conversations before upload completes does not dispatch or clear the new draft', async () => {
  const h = harness(), upload = h.upload(); h.fill('old draft'); const sent = h.send();
  await until(() => h.state.preparingSubmission); h.navigate('two'); h.fill('new draft'); upload.resolve(); await sent;
  assert.equal(h.calls.length, 0); assert.equal(h.node('prompt').value, 'new draft'); assert.equal(h.disk.has('delivery:thread:one'), false);
});

test('late steering success cannot clear a different conversation or a newer delivery record', async () => {
  const h = harness(), ack = h.response(); h.fill('old direction'); const sent = h.send();
  await until(() => h.calls.length === 1); h.navigate('two'); h.fill('old direction');
  const newer = { threadId: 'two', clientUserMessageId: 'newer', status: 'sending' };
  h.state.pendingSubmission = newer; h.state.delivery = { ...newer }; h.c.persistPendingSubmission(newer);
  ack.resolve({ turnId: 'active-turn' }); await sent;
  assert.equal(h.state.pendingSubmission, newer); assert.equal(h.state.delivery.clientUserMessageId, 'newer');
  assert.equal(h.node('prompt').value, 'old direction'); assert.equal(h.disk.has('delivery:thread:one'), false);
  assert.equal(JSON.parse(h.disk.get('delivery:thread:two')).clientUserMessageId, 'newer');
});

test('late failure does not overwrite a new conversation draft or its pending delivery', async () => {
  for (const status of [400, 504]) {
    const h = harness(), ack = h.response(); h.fill('old direction'); const sent = h.send();
    await until(() => h.calls.length === 1); h.navigate('two'); h.fill('new draft');
    const newer = { threadId: 'two', clientUserMessageId: 'newer', status: 'sending' };
    h.state.pendingSubmission = newer; h.state.delivery = { ...newer };
    ack.reject(Object.assign(new Error('steering failed'), { status })); await sent;
    assert.equal(h.state.pendingSubmission, newer); assert.equal(h.state.delivery.clientUserMessageId, 'newer'); assert.equal(h.node('prompt').value, 'new draft');
    assert.equal(h.disk.has('delivery:thread:one'), status === 504, 'only an uncertain request retains its confirmation record');
  }
});

test('a delayed acknowledgment cannot delete newer persisted delivery state for the same thread', () => {
  const h = harness(); h.c.persistPendingSubmission({ threadId: 'one', clientUserMessageId: 'newer' });
  h.c.forgetPendingSubmissionStorage('one', 'older'); assert.equal(JSON.parse(h.disk.get('delivery:thread:one')).clientUserMessageId, 'newer');
  h.c.forgetPendingSubmissionStorage('one', 'newer'); assert.equal(h.disk.has('delivery:thread:one'), false);
});

test('refresh restores unconfirmed steering without inventing a new turn; timeout retains its retry ID', async () => {
  const h = harness(); h.c.persistPendingSubmission({ threadId: 'one', clientUserMessageId: 'uncertain', method: 'turn/steer', expectedTurnId: 'active-turn', text: 'check history first' });
  h.c.restorePendingSubmissionForThread('one'); const attempt = h.state.pendingSubmission;
  assert.equal(h.state.delivery.status, 'confirming'); assert.equal(attempt.expectedTurnId, 'active-turn');
  h.rows([{ id: 'active-turn', status: 'completed' }, { id: 'another-turn', status: 'inProgress' }]);
  await h.c.reconcilePendingSubmission(); assert.equal(h.state.delivery.status, 'confirming');
  attempt.sentAt = Date.now() - 181_000; await h.c.reconcilePendingSubmission();
  assert.equal(h.state.delivery.status, 'retryable'); assert.equal(h.state.delivery.clientUserMessageId, 'uncertain');
  assert.equal(h.state.delivery.method, 'turn/steer'); assert.equal(h.state.activeTurnId, 'active-turn');
});
