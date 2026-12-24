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

test('switching threads before confirmation still prunes submitted attachments from draft storage', async () => {
  const h = harness(), ack = h.response();
  const sentImg = { id: 'att-1', uploadId: 'file-1', name: 'image.png', type: 'image/png', size: 239000, isImage: true, remotePath: '/home/tester/.cweb-uploads/u1/image.png' };
  const otherImg = { id: 'att-2', uploadId: 'file-2', name: 'other.png', type: 'image/png', size: 12000, isImage: true, remotePath: '/home/tester/.cweb-uploads/u2/other.png' };
  h.state.attachments = [sentImg];
  h.drafts.saveAttachments('scope:one', [sentImg]);
  h.fill('这个不是成功了吗 为何说失败');
  const sent = h.send();
  await until(() => h.calls.length === 1);
  // User immediately switches to another thread before RPC confirms
  h.navigate('two');
  h.state.attachments = [otherImg];
  h.drafts.saveAttachments('scope:two', [otherImg]);
  ack.resolve({ turnId: 'active-turn' });
  await sent;
  // Original thread draft text & attachment are both cleared; other thread attachment stays intact
  assert.equal(h.drafts.read('scope:one'), '');
  assert.deepEqual(h.drafts.readAttachments('scope:one'), []);
  assert.deepEqual(h.drafts.readAttachments('scope:two').map(item => item.id), ['att-2']);
});

test('editing composer and adding a second file while first attachment uploads preserves the second draft', async () => {
  const h = harness(), uploading = h.upload();
  const file1 = { id: 'att-1', name: 'first.txt', type: 'text/plain', size: 10 };
  const file2 = { id: 'att-2', name: 'second.txt', type: 'text/plain', size: 20 };
  h.state.attachments = [file1];
  h.fill('first message');
  const sent = h.send();
  await Promise.resolve();
  await Promise.resolve();
  // While file1 is uploading, user types a second message and attaches file2
  h.fill('second message');
  h.state.attachments.push(file2);
  file1.uploadId = 'upl-1';
  file1.remotePath = '/uploads/first.txt';
  uploading.resolve();
  await sent;
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].params.input[0].text, 'first message');
  assert.equal(h.node('prompt').value, 'second message', 'second draft text must not be cleared');
  assert.deepEqual(h.state.attachments.map(item => item.id), ['att-2'], 'only uploaded first attachment is removed');
});

test('slow reconciliation returning after switching to thread B never fills thread B empty composer with thread A text', async () => {
  const h = harness();
  const slowList = deferred();
  const origRpc = h.c.rpc;
  h.c.rpc = async (method, params) => {
    if (method === 'thread/turns/list') return slowList.promise;
    return origRpc(method, params);
  };
  const attempt = {
    threadId: 'one', scopeKey: 'scope:one', clientUserMessageId: 'web-a', method: 'turn/start',
    text: 'draft belonging to thread A', attachments: [], attachmentsCount: 0,
    status: 'unknown', sentAt: Date.now() - 5_100, knownTurnIds: new Set(['active-turn']),
    startedIds: new Set(), reconcilePolls: 1,
  };
  h.state.pendingSubmission = attempt;
  h.state.delivery = { status: 'confirming', threadId: 'one', clientUserMessageId: 'web-a' };
  const reconciling = h.c.reconcilePendingSubmission(attempt);
  // User switches to thread B with an empty composer while thread A lookup is still in flight
  h.navigate('two');
  assert.equal(h.node('prompt').value, '');
  slowList.resolve({ data: [{ id: 'active-turn', status: 'completed' }] });
  await reconciling;
  assert.equal(h.node('prompt').value, '', 'thread B empty composer must stay empty');
  // Even direct restoreComposerFromAttempt must guard against cross-thread fill
  h.c.restoreComposerFromAttempt(attempt);
  assert.equal(h.node('prompt').value, '');
});

test('a turn submitted by another client (different cwebSubmittedInputs receipt) never clears our pending submission', () => {
  const h = harness();
  const attempt = {
    threadId: 'one', clientUserMessageId: 'web-mine', method: 'turn/start',
    sentAt: Date.now(), knownTurnIds: new Set(['turn-0']),
  };
  const pageWithOtherClient = {
    data: [
      { id: 'turn-0', status: 'completed' },
      { id: 'turn-other', status: 'inProgress', cwebSubmittedInputs: [{ clientUserMessageId: 'web-other-device', method: 'turn/start', input: [] }] },
    ],
  };
  assert.equal(h.c.findPendingSubmissionTurn(pageWithOtherClient, attempt), null, 'other client receipt must not match our attempt');
  const pageWithMine = {
    data: [
      { id: 'turn-0', status: 'completed' },
      { id: 'turn-mine', status: 'inProgress', cwebSubmittedInputs: [{ clientUserMessageId: 'web-mine', method: 'turn/start', input: [] }] },
    ],
  };
  assert.equal(h.c.findPendingSubmissionTurn(pageWithMine, attempt)?.id, 'turn-mine');
});

test('a single unrelated or undated historical row cannot acknowledge a send', () => {
  const { c } = harness(), sentAt = Date.now();
  const attempt = { method: 'turn/start', clientUserMessageId: 'request', sentAt, knownTurnIds: new Set() };
  const match = row => c.findPendingSubmissionTurn({ data: [row] }, attempt);
  for (const status of ['inProgress', 'completed']) {
    assert.equal(match({ id: 'old', status, startedAt: sentAt - 86_400_000 }), null);
    assert.equal(match({ id: 'unknown', status }), null);
  }
  assert.equal(match({ id: 'receipt', clientUserMessageId: 'request' }).id, 'receipt');
  assert.equal(match({ id: 'recent', startedAt: sentAt }).id, 'recent');
});

test('an attachment receipt clears the restored composer before removing the submitted files', () => {
  const h = harness();
  const file = { id: 'one', uploadId: 'upload', name: 'one.txt', remotePath: '/fixture/one.txt' };
  h.fill('sent'); h.state.attachments = [file]; h.drafts.saveAttachments('scope:one', [file]);
  const attempt = { threadId: 'one', scopeKey: 'scope:one', clientUserMessageId: 'request', text: 'sent',
    attachmentsCount: 1, attachmentIds: ['upload'], composerEpoch: 'test-page', composerRevision: 1 };
  h.state.pendingSubmission = attempt;
  h.c.confirmWebSubmission(attempt, 'done');
  assert.equal(h.node('prompt').value, '');
  assert.equal(h.state.attachments.length, 0);
  assert.equal(h.drafts.read('scope:one'), '');
  assert.deepEqual(h.drafts.readAttachments('scope:one'), []);
});

test('reconciliation follows the current pending thread when a previous request returns', async () => {
  const h = harness(), pending = deferred();
  h.c.rpc = () => pending.promise;
  const first = { threadId: 'one', sentAt: Date.now() }, next = { threadId: 'two', sentAt: Date.now() };
  h.state.pendingSubmission = first;
  const query = h.c.reconcilePendingSubmission(first);
  h.navigate('two'); h.state.pendingSubmission = next;
  await h.c.reconcilePendingSubmission(next);
  pending.resolve({ data: [] }); await query;
  assert.equal(h.state.deliveryReconcileInFlight, false);
  assert.equal(h.scheduled.at(-1), next);
});

test('a late confirmation cannot clear a newer active turn in the same thread', async () => {
  const h = harness(), pending = deferred();
  const attempt = { threadId: 'one', sentAt: Date.now(), clientUserMessageId: 'request', startedIds: new Set() };
  h.c.rpc = () => pending.promise;
  h.state.pendingSubmission = attempt;
  const query = h.c.reconcilePendingSubmission(attempt);
  h.state.officialActiveTurnId = h.state.activeTurnId = 'new';
  pending.resolve({ data: [{ id: 'old', status: 'completed', clientUserMessageId: 'request' }] });
  await query;
  assert.equal(attempt.status, 'confirmed');
  assert.equal(h.state.officialActiveTurnId, 'new');
  assert.equal(h.state.activeTurnId, 'new');
});

test('changing files on a retry with the same text gets a new request ID', async () => {
  const h = harness();
  h.c.persistPendingSubmission({ threadId: 'one', clientUserMessageId: 'existing', text: 'same',
    method: 'turn/steer', attachmentsCount: 1, attachmentIds: ['old-file'] }, 'retryable');
  h.fill('same');
  h.state.attachments = [{ uploadId: 'new-file' }];
  await h.send();
  assert.equal(h.calls.length, 1);
  assert.notEqual(h.calls[0].params.clientUserMessageId, 'existing');
});

test('an unchanged tab flushing on page hide leaves newer text and attachments intact', () => {
  const h = harness();
  vm.runInContext('const attachmentDrafts=new Map(); let draftSaveTimer=null;' +
    section('function saveComposerDraft()', "$('prompt').addEventListener('input',()=>{editComposerRevision()"), h.c);
  const other = new DraftStore(h.c.localStorage);
  h.node('prompt').value = 'first';
  h.state.attachments = [{ id: 'one', name: 'one.txt', remotePath: '/fixture/one.txt' }];
  h.c.flushComposerDraft();
  other.save('scope:one', 'new');
  other.saveAttachments('scope:one', [{ id: 'two', name: 'two.txt', remotePath: '/fixture/two.txt' }]);
  h.c.flushComposerDraft();
  assert.equal(other.read('scope:one'), 'new');
  assert.equal(other.readAttachments('scope:one')[0].id, 'two');
  h.node('prompt').value = '';
  h.c.flushComposerDraft();
  assert.equal(other.read('scope:one'), '');
  assert.equal(other.readAttachments('scope:one')[0].id, 'two');
});

test('confirming a send preserves another tab’s newly attached draft', async () => {
  const h = harness(), request = h.response(), other = new DraftStore(h.c.localStorage);
  h.fill('sent'); const send = h.send();
  await until(() => h.calls.length === 1);
  other.save('scope:one', 'edited in another tab');
  other.saveAttachments('scope:one', [{ id: 'new', name: 'other.txt', remotePath: '/fixture/other.txt' }]);
  request.resolve({ turnId: 'active-turn' }); await send;
  assert.equal(other.read('scope:one'), 'edited in another tab');
  assert.equal(other.readAttachments('scope:one')[0]?.id, 'new');
});
