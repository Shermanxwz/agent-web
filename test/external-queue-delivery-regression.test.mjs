import { companionKeyForModel } from '../public/companion-identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { DraftStore, SubmissionGate, submissionStorageKey } from '../public/composer-state.js';

// These are required delivery invariants, enabled in every normal test run.
// All application code is read once per process, so concurrent app.js edits do
// not mix revisions inside a run. No production service or browser is contacted.
const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const sha256 = text => createHash('sha256').update(text).digest('hex');
function section(start, end) {
  const from = app.indexOf(start), to = app.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing application boundary: ${start}`);
  return app.slice(from, to);
}
function oneLine(name) {
  const line = app.split('\n').find(value => value.startsWith(`function ${name}(`));
  assert.ok(line, `missing application function: ${name}`);
  return line;
}
const enqueueSource = section('async function enqueueExternalPrompt(', 'function handleServerModelSettingsEvent(');
const eventSource = section('function handleServerExternalQueueEvent(', 'const connectEventsBeforeSyncAndQueue=');
const sourceIdentity = { appSha256: sha256(app), enqueueSha256: sha256(enqueueSource), eventSha256: sha256(eventSource) };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  // A simulated abort can reject both headers and body, even if only one is
  // awaited. Keep the unused transport half from becoming an unhandled rejection.
  promise.catch(() => {});
  return { promise, resolve, reject };
}
async function until(predicate) {
  for (let i = 0; i < 40; i++) { if (predicate()) return; await Promise.resolve(); }
  assert.ok(predicate(), 'expected fixture async boundary');
}

function element() {
  return {
    value: '', textContent: '', dataset: {}, attrs: {}, className: '', disabled: false, children: [],
    classList: { contains() { return false; } },
    setAttribute(key, value) { this.attrs[key] = value; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    get childElementCount() { return this.children.length; },
    focus() {}, setSelectionRange() {},
  };
}

// Run real API timeout/JSON handling, queue functions, draft restoration,
// queue rendering and the external sendPrompt/steerPrompt routing wrappers.
// Only DOM, transport, upload and unrelated rendering are fixture adapters.
function harness({ disk = new Map(), collection = '' } = {}) {
  const nodes = new Map(), timers = new Map(), calls = [], reads = [], notices = [];
  const storage = { getItem: key => disk.get(key) || null, setItem: (key, value) => disk.set(key, value), removeItem: key => disk.delete(key) };
  const node = id => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); };
  const state = {
    lang: 'zh', currentThread: { id: 'fixture-thread', model: 'dsh/fixture', turns: [] },
    activeTurnId: 'turn-ext-fixture', officialThreadActive: true, threads: [], attachments: [],
    externalPromptQueue: new Map(), localQueuedAttachments: new Map(), threadCache: new Map(),
    pendingExternalEnqueue: null, pendingSubmission: null, delivery: null,
  };
  const drafts = new DraftStore(storage), gate = new SubmissionGate(), revisions = new Map();
  const scope = 'scope:fixture-thread', serverQueue = new Map();
  let timerId = 0, clientId = 0;
  const window = {
    __cwebDirectSteerMode: false,
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const c = vm.createContext({
    companionKeyForModel,
    state, $: node, window, console, AbortController, performance,
    DEFAULT_API_TIMEOUT_MS: 45_000, localStorage: storage,
    composerDrafts: drafts, submissionGate: gate, attachmentDrafts: new Map(), submissionStorageKey,
    activeComposerScope: scope, draftSaveTimer: null, composerRevisions: revisions,
    composerEpoch: 'fixture-epoch', COLLECTION_SCOPED_KEYS: new Set(['cweb_external_enqueue_v1']),
    clearTimeout: id => window.clearTimeout(id),
    crypto: { randomUUID: () => `fixture-${++clientId}` },
    sameThread: (a, b) => String(a || '') === String(b || ''),
    composerKey: (id = state.currentThread?.id) => `scope:${id}`,
    currentAttachmentWorkspace: () => '/fixture',
    collectionScopeFromLocation: () => collection ? { collection } : ({}), collectionScopedPath: path => path,
    localWebTurnActive: () => true, canWebWrite: () => true, requireWebWrite: () => true,
    selectedTurnTier: () => '',
    reasoningVisible: () => false, hasRequestField: () => false,
    uploadAttachments: async () => assert.fail('these fixtures use text only'),
    buildTurnInput: text => [{ type: 'text', text, text_elements: [] }],
    updateStatus() {}, renderSidebarActivity() {}, renderAttachments() {}, resizePrompt() {},
    disposeAttachment() {}, ensureAttachmentPreview: item => item,
    forgetPendingSubmissionStorage() { assert.fail('no native retry state in this fixture'); },
    tr: key => key, toast: (text, kind = '') => notices.push({ text, kind }),
    shortText: (text, length) => String(text).slice(0, length),
    el: (_tag, className, text = '') => Object.assign(element(), { className, textContent: text }),
    sendPrompt: () => assert.fail('running DSH must use the external-queue wrapper'),
    steerPrompt: () => assert.fail('running DSH must not reach native steer in this fixture'),
    fetch(path, options) {
      const url = new URL(path, 'https://fixture.test');
      assert.equal(url.pathname, '/api/external-queue');
      assert.ok(['POST', 'GET'].includes(options.method || 'GET'));
      const headers = deferred(), body = deferred();
      const call = { path, payload: options.body ? JSON.parse(options.body) : null, headers, body, headersSeen: false };
      (options.method === 'POST' ? calls : reads).push(call);
      options.signal.addEventListener('abort', () => {
        const error = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        headers.reject(error); body.reject(error);
      }, { once: true });
      return headers.promise;
    },
  });
  const sources = [
    section('async function api(', 'async function rpc('),
    ...['makeClientUserMessageId', 'clearComposer', 'editComposerRevision', 'deliveryDraftUnedited', 'renderDeliveryState', 'isUncertainSendError'].map(oneLine),
    section('function scopedStorageKey(', 'function appendCollectionScope('),
    section('function saveComposerDraft(', 'function switchComposerDraft('),
    oneLine('flushComposerDraft'),
    section('const clearComposerBeforeDrafts=', 'const sendPromptBeforeSubmissionGate='),
    section('function isCustomModelValue(', 'function hasOfficialContextWindow('),
    section('function externalEnqueueStorageKey(', 'function isExternalTurnRunning('),
    section('function isExternalTurnRunning(', 'async function dispatchQueuedExternalPrompt('),
    section('function restoreQueuedTextToComposer(', 'async function cancelQueuedExternalPrompts('),
    enqueueSource, eventSource,
    section('const renderDeliveryStateBeforeExternalQueue=', 'const updateStatusBeforeExternalQueue='),
    section('function invalidCompanionDraft(', 'const renderThreadBeforeParityBoundary='),
  ];
  for (const source of sources) vm.runInContext(source, c, { filename: 'app.js:external-queue-fixture' });
  node('modelSelect').value = 'dsh/fixture';
  node('effortSelect').value = 'high';
  function entry(index) {
    const payload = calls[index].payload;
    return { ...payload, id: payload.clientUserMessageId, queuedAt: 1 };
  }
  function accept(index) {
    // An explicitly simulated server ledger, not execution of backend code.
    const value = entry(index); serverQueue.set(value.id, value); return value;
  }
  function headers200(index) {
    const call = calls[index]; call.headersSeen = true;
    call.headers.resolve({ ok: true, status: 200, json: () => call.body.promise });
  }
  function snapshot() {
    return {
      prompt: node('prompt').value, savedDraft: drafts.read(c.composerKey()),
      queueIds: Array.from(c.queuedExternalPrompts(), item => item.clientUserMessageId),
      pendingId: c.externalEnqueueAttempt()?.clientUserMessageId || null,
      deliveryStatus: state.delivery?.status || null, sendDisabled: node('send').disabled,
      queueRows: node('deliveryStatus').children.length,
      queueActionsDisabled: node('deliveryStatus').children.flatMap(row => row.children[1]?.children || []).every(button => button.disabled),
      gateBusy: gate.busy(scope), requestIds: calls.map(call => call.payload.clientUserMessageId),
      fixtureServerIds: [...serverQueue.keys()],
    };
  }
  return {
    c, state, calls, reads, notices, timers, scope, gate, disk, drafts, snapshot, accept, headers200,
    fill(text) { node('prompt').value = text; c.editComposerRevision(c.composerKey()); c.flushComposerDraft(); },
    navigate(threadId) { c.flushComposerDraft(); state.currentThread = { id: threadId, model: 'dsh/fixture', turns: [] }; c.activeComposerScope = c.composerKey(threadId); node('prompt').value = drafts.read(c.activeComposerScope); c.renderDeliveryState(); },
    send: () => c.sendPrompt(),
    refresh: () => c.refreshExternalQueue(state.currentThread.id),
    read200(index, { queue = [...serverQueue.values()], delivery = null } = {}) {
      const call = reads[index], threadId = new URL(call.path, 'https://fixture.test').searchParams.get('threadId');
      call.headers.resolve({ ok: true, status: 200, json: () => call.body.promise });
      call.body.resolve({ threadId, queue, delivery });
    },
    event: payload => c.handleServerExternalQueueEvent(payload),
    enqueued(index) {
      const value = accept(index);
      c.handleServerExternalQueueEvent({ threadId: 'fixture-thread', reason: 'enqueued', entry: value, queue: [...serverQueue.values()] });
    },
    http200(index) {
      const value = accept(index); headers200(index);
      calls[index].body.resolve({ ok: true, threadId: 'fixture-thread', entry: value, queue: [...serverQueue.values()] });
    },
    httpReject(index, status = 409, error = 'EXTERNAL_QUEUE_FULL') {
      calls[index].headers.resolve({ ok: false, status, json: async () => ({ error, message: 'Queue rejected before acceptance' }) });
    },
    loseBody(index) { headers200(index); calls[index].body.reject(new SyntaxError('Unexpected end of JSON input')); },
    loseConnection(index) { calls[index].headers.reject(new TypeError('Failed to fetch')); },
    expireHttp() {
      const timer = [...timers.values()].find(item => item.delay === 45_000);
      assert.ok(timer, 'real api() registered its ordinary 45s timeout'); timer.callback();
    },
  };
}

function report(t, scenario, snapshots, notices) {
  t.diagnostic(JSON.stringify({ scenario, mode: 'required-delivery-invariant', ...sourceIdentity, snapshots, notices }));
}

test('external queue: first POST 200 clears draft and preserves one queue ID', async t => {
  const h = harness(); h.fill('change direction'); const sent = h.send();
  await until(() => h.calls.length === 1);
  const dispatched = h.snapshot();
  assert.equal(dispatched.prompt, ''); assert.equal(dispatched.savedDraft, '');
  assert.equal(dispatched.sendDisabled, true); assert.equal(dispatched.gateBusy, true);
  assert.equal(dispatched.queueRows, 1, 'the optimistic queue row stays visible on the first dispatch frame');
  assert.equal(dispatched.queueActionsDisabled, true, 'the pending row offers no blind dispatch/edit/cancel action');
  const duplicate = h.send(); assert.equal(h.calls.length, 1);
  h.http200(0); await Promise.all([sent, duplicate]);
  const completed = h.snapshot();
  assert.equal(completed.prompt, ''); assert.equal(completed.savedDraft, '');
  assert.deepEqual(completed.queueIds, ['web-fixture-1']);
  assert.equal(completed.pendingId, null); assert.equal(completed.sendDisabled, false);
  assert.equal(completed.gateBusy, false); assert.equal(h.timers.size, 0);
  assert.equal(h.notices.some(item => item.kind === 'error'), false);
  report(t, 'first-http-200', { dispatched, completed }, h.notices);
});

for (const failure of ['lost-body-after-200', 'http-timeout', 'network-loss']) {
  test(`external queue: SSE enqueued then ${failure} keeps acceptance and never restores the draft`, async t => {
    const h = harness(); h.fill('accepted direction'); const sent = h.send();
    await until(() => h.calls.length === 1);
    h.enqueued(0); const confirmedBySse = h.snapshot();
    assert.equal(confirmedBySse.pendingId, null);
    assert.deepEqual(confirmedBySse.queueIds, ['web-fixture-1']);
    assert.equal(confirmedBySse.prompt, '');
    if (failure === 'lost-body-after-200') h.loseBody(0);
    else if (failure === 'http-timeout') { h.headers200(0); h.expireHttp(); }
    else h.loseConnection(0);
    await sent;
    const afterHttpError = h.snapshot();
    report(t, `sse-enqueued-${failure}`, { confirmedBySse, afterHttpError }, h.notices);
    assert.equal(h.timers.size, 0);
    assert.equal(afterHttpError.prompt, '', 'an accepted SSE acknowledgment must not restore the draft');
    assert.equal(afterHttpError.savedDraft, '');
    assert.deepEqual(afterHttpError.queueIds, ['web-fixture-1']);
    assert.equal(afterHttpError.pendingId, null); assert.equal(afterHttpError.deliveryStatus, null);
    assert.equal(afterHttpError.sendDisabled, false); assert.equal(afterHttpError.gateBusy, false);
    assert.equal(h.notices.some(item => item.kind === 'error'), false);
  });
}

test('external queue: unconfirmed timeout retains one ID and blocks Enter, button and direct steer resends', async t => {
  const h = harness(); h.fill('possibly accepted direction'); const first = h.send();
  await until(() => h.calls.length === 1);
  h.accept(0); // Server acceptance exists only in this fixture; no SSE was delivered.
  h.headers200(0); h.expireHttp(); await first;
  const afterTimeout = h.snapshot();
  assert.equal(afterTimeout.prompt, '', 'an uncertain result must retain its delivery record, not offer a blind retry');
  assert.equal(afterTimeout.savedDraft, '');
  assert.equal(afterTimeout.pendingId, 'web-fixture-1');
  assert.equal(afterTimeout.deliveryStatus, 'confirming'); assert.equal(afterTimeout.sendDisabled, true);
  assert.equal(afterTimeout.queueRows, 1); assert.equal(afterTimeout.queueActionsDisabled, true);
  assert.deepEqual(afterTimeout.queueIds, ['web-fixture-1']);
  h.fill('the next draft');
  await Promise.all([h.send(), h.send(), h.c.steerPrompt('the next draft', [])]);
  assert.deepEqual(h.snapshot().requestIds, ['web-fixture-1']);
  assert.equal(h.snapshot().prompt, 'the next draft');
  h.enqueued(0);
  assert.equal(h.snapshot().pendingId, null); assert.equal(h.snapshot().deliveryStatus, null);
  assert.equal(h.snapshot().prompt, 'the next draft'); assert.equal(h.snapshot().savedDraft, 'the next draft');
  assert.equal(h.timers.size, 0);
  report(t, 'unconfirmed-timeout-then-late-sse', { afterTimeout, confirmed: h.snapshot() }, h.notices);
});

test('external queue: empty reconciliation queue is inconclusive; a matching consumed receipt settles it', async () => {
  const h = harness(); h.fill('already consumed'); const sent = h.send();
  await until(() => h.calls.length === 1); h.accept(0); h.loseConnection(0); await sent;
  const first = h.refresh(); await until(() => h.reads.length === 1);
  assert.match(h.reads[0].path, /clientUserMessageId=web-fixture-1/);
  h.read200(0, { queue: [], delivery: { id: 'another-message', clientUserMessageId: 'another-message' } }); await first;
  assert.equal(h.snapshot().pendingId, 'web-fixture-1'); assert.equal(h.snapshot().sendDisabled, true);
  assert.deepEqual(h.snapshot().queueIds, ['web-fixture-1']);
  await h.send(); assert.equal(h.calls.length, 1);
  const second = h.refresh(); await until(() => h.reads.length === 2);
  h.read200(1, { queue: [], delivery: { id: 'web-fixture-1', clientUserMessageId: 'web-fixture-1', turnId: 'consumed-turn', steered: true, deliveredAt: 2 } });
  await second;
  assert.equal(h.snapshot().pendingId, null); assert.equal(h.snapshot().deliveryStatus, null);
  assert.equal(h.snapshot().sendDisabled, false); assert.deepEqual(h.snapshot().queueIds, []);
  assert.equal(h.snapshot().prompt, ''); assert.equal(h.calls.length, 1); assert.equal(h.timers.size, 0);
});

test('external queue: refresh restores the unresolved ID and uses its receipt rather than reposting', async () => {
  const h = harness(); h.fill('survive page reload'); const sent = h.send();
  await until(() => h.calls.length === 1); h.loseBody(0); await sent;
  const reloaded = harness({ disk: h.disk }); reloaded.c.renderDeliveryState();
  assert.equal(reloaded.snapshot().pendingId, 'web-fixture-1'); assert.equal(reloaded.snapshot().sendDisabled, true);
  reloaded.fill('next draft after refresh'); await reloaded.send(); assert.equal(reloaded.calls.length, 0);
  const read = reloaded.refresh(); await until(() => reloaded.reads.length === 1);
  reloaded.read200(0, { queue: [], delivery: { id: 'web-fixture-1', clientUserMessageId: 'web-fixture-1', turnId: 'completed-turn', deliveredAt: 2 } }); await read;
  assert.equal(reloaded.snapshot().pendingId, null); assert.equal(reloaded.snapshot().prompt, 'next draft after refresh');
  assert.equal([...h.disk.keys()].some(key => key.includes('cweb_external_enqueue_v1')), false);
});

for (const sameText of [false, true]) test(`external queue: acknowledgment preserves the ${sameText ? 'identical' : 'different'} next draft`, async () => {
  const h = harness(); h.fill('first direction'); const sent = h.send();
  await until(() => h.calls.length === 1); const next = sameText ? 'first direction' : 'another direction'; h.fill(next);
  h.enqueued(0); assert.equal(h.snapshot().prompt, next); h.http200(0); await sent;
  assert.equal(h.snapshot().prompt, next); assert.equal(h.snapshot().savedDraft, next);
});

test('external queue: immediate SSE dispatch cannot be rolled back by a lost HTTP body', async () => {
  const h = harness(); h.fill('immediately consumed'); const sent = h.send();
  await until(() => h.calls.length === 1);
  h.event({ threadId: 'fixture-thread', reason: 'dispatched', queue: [], clientUserMessageId: 'web-fixture-1', dispatchedId: 'web-fixture-1' });
  h.loseBody(0); await sent;
  assert.equal(h.snapshot().pendingId, null); assert.equal(h.snapshot().prompt, ''); assert.deepEqual(h.snapshot().queueIds, []);
  assert.equal(h.notices.some(item => item.kind === 'error'), false);
});

test('external queue: another thread acknowledgment does not confirm this attempt', async () => {
  const h = harness(); h.fill('thread specific'); const sent = h.send();
  await until(() => h.calls.length === 1);
  h.event({ threadId: 'other-thread', reason: 'enqueued', entry: { id: 'web-fixture-1' }, queue: [{ id: 'web-fixture-1' }] });
  assert.equal(h.snapshot().pendingId, 'web-fixture-1');
  h.loseConnection(0); await sent; assert.equal(h.snapshot().deliveryStatus, 'confirming');
});

test('external queue: definite rejection restores the editable draft and permits a new intentional send', async () => {
  const h = harness(); h.fill('rejected direction'); const sent = h.send();
  await until(() => h.calls.length === 1); h.httpReject(0); await sent;
  assert.equal(h.snapshot().prompt, 'rejected direction'); assert.equal(h.snapshot().savedDraft, 'rejected direction');
  assert.equal(h.snapshot().pendingId, null); assert.equal(h.snapshot().sendDisabled, false); assert.deepEqual(h.snapshot().queueIds, []);
  const retry = h.send(); await until(() => h.calls.length === 2); h.http200(1); await retry;
  assert.deepEqual(h.snapshot().requestIds, ['web-fixture-1', 'web-fixture-2']);
});

test('external queue: late acceptance preserves the other conversation draft', async () => {
  const h = harness(); h.fill('thread A direction'); const sent = h.send();
  await until(() => h.calls.length === 1); h.navigate('thread-B'); h.fill('thread B unsent');
  h.enqueued(0); h.loseConnection(0); await sent;
  assert.equal(h.snapshot().prompt, 'thread B unsent'); assert.equal(h.snapshot().savedDraft, 'thread B unsent');
  assert.equal(h.c.externalEnqueueAttempt('fixture-thread'), null);
});

test('external queue: definite rejection after navigation restores only its own thread draft', async () => {
  const h = harness(); h.fill('thread A rejected'); const sent = h.send();
  await until(() => h.calls.length === 1); h.navigate('thread-B'); h.fill('thread B unsent');
  h.httpReject(0); await sent;
  assert.equal(h.snapshot().prompt, 'thread B unsent'); assert.equal(h.snapshot().savedDraft, 'thread B unsent');
  assert.equal(h.drafts.read(h.scope), 'thread A rejected');
  h.navigate('fixture-thread'); assert.equal(h.snapshot().prompt, 'thread A rejected'); assert.equal(h.snapshot().pendingId, null);
});

test('external queue: stale queue GET cannot resurrect a message consumed by newer SSE', async () => {
  const h = harness(); h.fill('consumed after query'); const sent = h.send();
  await until(() => h.calls.length === 1); h.loseConnection(0); await sent;
  const reading = h.refresh(); await until(() => h.reads.length === 1);
  h.enqueued(0);
  h.event({ threadId: 'fixture-thread', reason: 'dispatched', queue: [], clientUserMessageId: 'web-fixture-1' });
  h.read200(0, { queue: [{ id: 'web-fixture-1', clientUserMessageId: 'web-fixture-1', text: 'stale queue snapshot' }] }); await reading;
  assert.deepEqual(h.snapshot().queueIds, []); assert.equal(h.snapshot().pendingId, null); assert.equal(h.snapshot().prompt, '');
});

test('external queue: an older receipt cannot delete a newer pending attempt or its stored ID', async () => {
  const h = harness(); h.fill('first uncertain'); const first = h.send();
  await until(() => h.calls.length === 1); h.loseConnection(0); await first;
  const reading = h.refresh(); await until(() => h.reads.length === 1);
  h.enqueued(0); h.fill('second pending'); const second = h.send(); await until(() => h.calls.length === 2);
  h.read200(0, { queue: [], delivery: { id: 'web-fixture-1', clientUserMessageId: 'web-fixture-1', turnId: 'older-turn' } }); await reading;
  assert.equal(h.snapshot().pendingId, 'web-fixture-2'); assert.equal(h.snapshot().deliveryStatus, 'sending');
  assert.equal(JSON.parse(h.disk.get(h.c.externalEnqueueStorageKey('fixture-thread'))).clientUserMessageId, 'web-fixture-2');
  h.http200(1); await second; assert.equal(h.snapshot().pendingId, null);
});

test('external queue: uncertain storage is isolated between managed collections', async () => {
  const a = harness({ collection: 'collection-A' }); a.fill('private collection direction'); const sent = a.send();
  await until(() => a.calls.length === 1); a.loseConnection(0); await sent;
  const b = harness({ disk: a.disk, collection: 'collection-B' }); b.c.renderDeliveryState();
  assert.equal(b.snapshot().pendingId, null); assert.equal(b.snapshot().sendDisabled, false);
  const restoredA = harness({ disk: a.disk, collection: 'collection-A' }); restoredA.c.renderDeliveryState();
  assert.equal(restoredA.snapshot().pendingId, 'web-fixture-1'); assert.equal(restoredA.snapshot().sendDisabled, true);
});

test('external queue: routing to a running thread does not bypass an unresolved native submission', async () => {
  const h = harness(), native = { threadId: 'fixture-thread', clientUserMessageId: 'native-pending', status: 'confirming', method: 'turn/steer' };
  h.state.pendingSubmission = native; h.state.delivery = { ...native };
  h.fill('do not blindly resend the native attempt');
  await Promise.all([h.send(), h.c.steerPrompt('do not blindly resend the native attempt', [])]);
  assert.equal(h.calls.length, 0); assert.equal(h.state.pendingSubmission, native);
  assert.equal(h.snapshot().sendDisabled, true); assert.equal(h.snapshot().deliveryStatus, 'confirming');
  assert.equal(h.snapshot().prompt, 'do not blindly resend the native attempt');
});
