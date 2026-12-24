import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { companionKeyForModel } from '../public/companion-identity.js';
import { mergeTurnItems, turnItemAliases } from '../public/turn-items.js';
import { readHistoryItems } from '../public/history-items.js';
import { classifyOfficialActivity, inferOfficialActiveTurnId, isActiveOfficialStatus, statusKey } from '../public/live-activity.js';
import { turnStatusForDisplay } from '../public/turn-status.js';

// Execute the actual boundaries with deferred, in-memory RPCs. These tests
// neither start a gateway nor send messages to an existing conversation.
const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function load(name, context) {
  const lines = source.split('\n'), index = lines.findIndex(line =>
    line.startsWith(`function ${name}(`) || line.startsWith(`async function ${name}(`));
  assert.ok(index >= 0, `missing function ${name}`);
  const line = lines[index];
  const code = line.endsWith('}') ? line : lines.slice(index, lines.indexOf('}', index) + 1).join('\n');
  vm.runInContext(code, context);
}
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
const user = { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Keep this prompt' }] };
const work = { id: 'work', type: 'commandExecution', status: 'completed' };
const final = { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Durable final answer' };

function hydrationFixture(read) {
  const turn = { id: 'turn', status: 'inProgress', itemsView: 'summary', items: [user, work] };
  const state = { currentThread: { id: 'thread', turns: [turn] }, historyItemsInFlight: new Map(),
    historyItemReads: new Map(), historyTurnItemVersions: new Map(), historyTurnItemsCache: new Map(),
    historyHydratedTurns: new Set(), liveTurnItems: new Map() };
  const group = { open: false, dataset: { userCollapsed: '1' } };
  const block = { querySelector: () => null, querySelectorAll: () => [group], classList: { add() {}, remove() {} } };
  const calls = [], rendered = [];
  const context = vm.createContext({ state, mergeTurnItems, turnItemAliases, AbortController, CSS: { escape: value => value },
    MAX_HISTORY_ITEM_VERSIONS: 512, MAX_HISTORY_HYDRATED_TURNS: 256,
    SEALED_TERMINAL_TURN_STATUSES: new Set(['completed']), statusKey, isActiveOfficialStatus,
    $: () => ({ querySelector: () => block }), tr: value => value,
    historyThreadPagingAvailable: () => true, sealedHistoryOwnsActiveTurn: () => false,
    sealedReadTurnItems: async (_threadId, _turnId, options) => { calls.push(options); return read(options); },
    sealedResetHistoryPlaceholder() {}, rememberThreadResponse() {}, renderHistoryPager() {}, sealedWatchHistoryBlocks() {},
    sealedReplaceTurnBlock: value => rendered.push(value.items.map(item => item.id)),
    renderPendingWorkItems: value => { value.rendered = true; },
    isUnsupportedOfficialMethodError: () => false,
  });
  for (const name of ['liveTurnKey', 'captureLiveTurnSnapshot', 'reconcileLiveTurnSnapshot', 'sealedHistorySummaryTurn', 'sealedHistoryTurn', 'sealedHistoryTurnKey',
    'sealedHistoryTurnVersion', 'sealedInvalidateTurnItemCache', 'sealedCachedTurnItems', 'sealedRememberTurnItems',
    'sealedRememberHydratedTurn', 'mergeLiveItemsIntoTurn', 'mergePreservedTurn', 'sealedRestoreCachedTurn', 'sealedExpandHistoryWork', 'sealedApplyTurnItems', 'sealedHydrateHistoryTurn']) load(name, context);
  return { state, turn, context, calls, rendered, group,
    hydrate: options => context.sealedHydrateHistoryTurn(turn, block, { force: true, ...options }),
    refreshTail: () => context.sealedHydrateHistoryTurn({ ...turn, itemsView: 'notLoaded' }, block, { force: true, allowActive: true, maxPages: 1 }) };
}

for (const partial of [false, true]) {
  test(`superseded ${partial ? 'partial hydration remains retryable' : 'EOF hydration finishes once'} without losing the terminal answer`, async () => {
    const old = deferred(); let first = true;
    const h = hydrationFixture(() => { if (first) { first = false; return old.promise; } return { items: [user, work, final], partial: false }; });
    const pending = h.hydrate({ maxPages: 1 });
    h.turn.status = 'completed'; h.turn.items = [user, work, final];
    h.context.sealedInvalidateTurnItemCache('thread', 'turn');
    old.resolve({ items: [user, work], partial });
    await pending;
    assert.deepEqual(Array.from(h.turn.items, item => item.id), ['user', 'work', 'final']);
    assert.equal(h.turn.itemsView, partial ? 'summary' : 'full');
    assert.equal(h.state.historyHydratedTurns.has('thread:turn'), !partial);
    assert.equal(h.state.historyTurnItemsCache.has('thread:turn'), false);
    assert.equal(h.state.historyItemReads.has('thread:turn'), false);
    assert.equal(h.state.historyItemsInFlight.size, 0);
    assert.equal(h.calls.length, 1, 'merging a stale page must not start an unbounded retry loop');
    assert.equal(h.calls[0].maxPages, 1);
    await h.hydrate();
    if (!partial) {
      assert.equal(h.calls.length, 1, 'an EOF result needs no second full-load action despite live invalidation');
      assert.equal(h.turn.cwebHistoryLoadedThroughId, 'work');
      assert.equal(h.state.historyTurnItemsCache.has('thread:turn'), false, 'complete UI state is independent of stale cache eligibility');
      return;
    }
    assert.equal(h.calls[1].checkpoint.version, 1);
    assert.equal(h.calls[1].checkpoint.cursor, undefined);
    assert.equal(h.turn.itemsView, 'full');
    assert.equal(h.state.historyHydratedTurns.has('thread:turn'), true);
    assert.deepEqual(Array.from(h.state.historyTurnItemsCache.get('thread:turn'), item => item.id), ['user', 'work', 'final']);
  });
}

test('live invalidation does not starve explicit work loading or overwrite newer fields', async () => {
  const old = deferred(), h = hydrationFixture(() => old.promise);
  const pending = h.hydrate({ announce: true });
  h.turn.items = [user, { ...work, aggregatedOutput: 'Newest tool output' }, final];
  h.context.sealedInvalidateTurnItemCache('thread', 'turn');
  old.resolve({ items: [user, { id: 'older-work', type: 'commandExecution' }, { ...work, aggregatedOutput: 'Old output' }, { ...final, text: 'Truncated old text' }], partial: false });
  await pending;
  assert.deepEqual(Array.from(h.turn.items, item => item.id), ['user', 'older-work', 'work', 'final']);
  assert.equal(h.turn.items.find(item => item.id === 'work').aggregatedOutput, 'Newest tool output');
  assert.equal(h.turn.items.find(item => item.id === 'final').text, final.text);
  assert.equal(h.turn.itemsView, 'full'); assert.equal(h.state.historyTurnItemsCache.size, 0);
  assert.equal(h.group.open, false); assert.equal(h.group.dataset.userCollapsed, '1');
  assert.equal(h.state.workGroupUserExpanded?.has('turn#0') || false, false, 'loading never invents a manual expansion preference');
});

test('complete EOF history survives live invalidation and a forced summary refresh without reusing stale cache', async () => {
  const h = hydrationFixture(() => ({ items: [user, work, final], partial: false }));
  await h.hydrate();
  h.context.sealedInvalidateTurnItemCache('thread', 'turn');
  h.state.historyBypassItemCacheThread = 'thread';
  const incoming = { id: 'turn', status: 'completed', itemsView: 'summary', items: [user, { ...final, text: 'New authoritative final' }] };
  const restored = h.context.sealedRestoreCachedTurn('thread', incoming);
  assert.equal(restored.itemsView, 'full');
  assert.deepEqual(Array.from(restored.items, item => item.id), ['user', 'work', 'final']);
  assert.equal(restored.items.at(-1).text, 'New authoritative final');
  assert.equal(restored.cwebHistoryLoadedThroughId, 'final');
  assert.equal(h.state.historyTurnItemsCache.size, 0);
  assert.equal(h.context.sealedRestoreCachedTurn('other-thread', incoming).itemsView, 'summary', 'a different thread never inherits completeness from the selected thread');
});

test('a forced summary refresh schedules a complete-prefix tail check even without any new SSE', async () => {
  const h = hydrationFixture(() => ({ items: [user, work, final], partial: false }));
  await h.hydrate();
  assert.equal(h.state.historyHydratedTurns.has('thread:turn'), true);
  h.state.historyBypassItemCacheThread = 'thread';
  const restored = h.context.sealedRestoreCachedTurn('thread', { id: 'turn', itemsView: 'summary', status: 'completed', items: [user, final] });
  load('sealedQuickTurnNeedsHydration', h.context);
  assert.equal(restored.itemsView, 'full');
  assert.equal(h.state.historyHydratedTurns.has('thread:turn'), false);
  assert.equal(h.context.sealedQuickTurnNeedsHydration('thread', restored), true, 'known full coverage needs a new suffix check, not another manual full load');
});

test('work-group choices follow overlapping native item IDs when earlier groups are inserted', () => {
  const context = vm.createContext({});
  load('matchWorkGroupChoices', context); load('workGroupItemIds', context); load('workGroupChoiceKey', context);
  const ids = (from, to) => Array.from({ length: to - from }, (_, index) => `work-${from + index}`);
  const old = { ids: ids(38, 70), open: true, userExpanded: '1' };
  const matched = context.matchWorkGroupChoices([old], [ids(0, 35), ids(35, 70)]);
  assert.equal(matched[0], null, 'new early work never inherits the old tail preference');
  assert.equal(matched[1], old);
  const key = context.workGroupChoiceKey({ dataset: { workItemId: 'work-35' }, closest: () => ({ dataset: { turnId: 'turn' } }) });
  assert.equal(key, 'turn#item:work-35');
});

test('authoritative snapshots retire old live text but preserve SSE received after the read began', () => {
  for (const newerEvent of [false, true]) {
    const old = { ...final, phase: 'commentary', text: 'Old retained live text' };
    const live = new Map([['final', old]]), state = { liveTurnItems: new Map([['thread:turn', live]]), liveItemRecords: new Map([['final', old]]) };
    const context = vm.createContext({ state, mergeTurnItems, turnItemAliases, SEALED_TERMINAL_TURN_STATUSES: new Set(['completed']), statusKey });
    for (const name of ['liveTurnKey', 'captureLiveTurnSnapshot', 'reconcileLiveTurnSnapshot', 'sealedHistorySummaryTurn', 'mergeLiveItemsIntoTurn']) load(name, context);
    const atStart = context.captureLiveTurnSnapshot('thread');
    const newest = { ...final, text: 'SSE newer than the requested snapshot' };
    if (newerEvent) { live.set('final', newest); state.liveItemRecords.set('final', newest); }
    const incoming = { id: 'turn', status: 'completed', itemsView: 'summary', items: [final] };
    context.reconcileLiveTurnSnapshot('thread', [incoming], atStart);
    const result = context.mergeLiveItemsIntoTurn('thread', incoming);
    assert.equal(result.items[0].text, newerEvent ? newest.text : final.text);
    assert.equal(result.items[0].phase, 'final_answer');
    assert.equal(state.liveItemRecords.has('final'), newerEvent);
  }
});

for (const alreadyComplete of [false, true]) test(`${alreadyComplete ? 'summary enrichment' : 'first EOF snapshot'} anchors old live tool updates without moving newer messages`, () => {
  const olderWork = { id: 'older-work', type: 'commandExecution' }, newerMessage = { id: 'newer-message', type: 'agentMessage', text: 'After the tool' };
  const current = { id: 'turn', itemsView: alreadyComplete ? 'full' : 'summary', status: 'inProgress', items: [user, olderWork, newerMessage] };
  const update = { ...olderWork, aggregatedOutput: 'Updated older output' }, newWork = { id: 'new-work', type: 'commandExecution' };
  const state = { currentThread: { id: 'thread', turns: [current] }, liveTurnItems: new Map([['thread:turn', new Map([[update.id, update], [newWork.id, newWork]])]]) };
  const context = vm.createContext({ state, mergeTurnItems, turnItemAliases, SEALED_TERMINAL_TURN_STATUSES: new Set(['completed']), statusKey });
  for (const name of ['liveTurnKey', 'sealedHistorySummaryTurn', 'mergePreservedTurn', 'mergeLiveItemsIntoTurn']) load(name, context);
  const result = context.mergeLiveItemsIntoTurn('thread', { ...current, itemsView: alreadyComplete ? 'summary' : 'full', items: alreadyComplete ? [user, newerMessage] : current.items });
  assert.deepEqual(Array.from(result.items, item => item.id), ['user', 'older-work', 'newer-message', 'new-work']);
  assert.equal(result.items[1].aggregatedOutput, update.aggregatedOutput);
  assert.equal(result.itemsView, alreadyComplete ? 'summary' : 'full', 'a summary still schedules its suffix check; a newly read EOF is already full');
});

for (const duringRead of [false, true]) test(`item hydration replaces pre-read live work while preserving ${duringRead ? 'new SSE received during the read' : 'authoritative failed status and exit code'}`, async () => {
  const response = deferred(), h = hydrationFixture(() => response.promise);
  const stale = { ...work, status: 'inProgress', exitCode: null, aggregatedOutput: 'Old live partial output' };
  h.turn.items = [user, stale]; h.state.liveTurnItems.set('thread:turn', new Map([[work.id, stale]]));
  const pending = h.hydrate();
  if (duringRead) {
    h.state.liveTurnItems.get('thread:turn').set(work.id, { ...work, status: 'completed', exitCode: 0, aggregatedOutput: 'New SSE after read started' });
    h.context.sealedInvalidateTurnItemCache('thread', 'turn');
  }
  response.resolve({ items: [user, { ...work, status: 'failed', exitCode: 7, aggregatedOutput: 'Fresh snapshot failure' }], partial: false });
  await pending;
  const actual = h.turn.items.find(item => item.id === work.id);
  assert.equal(actual.status, duringRead ? 'completed' : 'failed');
  assert.equal(actual.exitCode, duringRead ? 0 : 7);
  assert.equal(actual.aggregatedOutput, duringRead ? 'New SSE after read started' : 'Fresh snapshot failure');
});

test('reconnect reads through unfinished work older than the full-history coverage anchor', async () => {
  const active = { ...work, status: 'inProgress' }, middle = { id: 'middle', type: 'commandExecution', status: 'completed' };
  const h = hydrationFixture(() => ({ items: [user, active, middle, final], partial: false }));
  await h.hydrate();
  assert.equal(h.turn.cwebHistoryLoadedThroughId, final.id);
  h.context.sealedReadTurnItems = async (_threadId, _turnId, options) => {
    h.calls.push(options);
    assert.equal(options.stopAtItemId, work.id, 'tail lookup must pass the last loaded item to refresh older nonterminal work');
    return { items: [{ ...work, status: 'failed', exitCode: 7 }, middle, final], partial: true, coveredBoundary: true };
  };
  await h.refreshTail();
  assert.deepEqual(Array.from(h.turn.items, item => item.id), ['user', 'work', 'middle', 'final']);
  assert.equal(h.turn.items.find(item => item.id === work.id).status, 'failed');
  assert.equal(h.turn.itemsView, 'full');
});

test('a reconnect with no SSE reconciles new summary numbers against the incremental page', async () => {
  const input = {...user,id:'item-955'}, prior = {...final,id:'item-956',phase:'commentary',text:'Earlier'};
  const latest = {...prior,id:'item-958',text:'New progress'};
  const h = hydrationFixture(() => ({items:[input,prior],partial:false}));
  await h.hydrate();
  h.state.historyBypassItemCacheThread='thread';
  const summary = {id:'turn',status:'inProgress',itemsView:'summary',items:[{...input,id:'item-1'},{...latest,id:'item-4'}]};
  const restored = h.context.sealedRestoreCachedTurn('thread',summary);
  h.state.currentThread.turns=[restored];
  assert.deepEqual(Array.from(restored.items,item=>item.id),['item-955','item-956','item-4']);
  h.context.sealedReadTurnItems = async (_threadId,_turnId,options) => {
    assert.equal(options.stopAtItemId,prior.id);
    return {items:[prior,work,latest],partial:true,coveredBoundary:true};
  };
  await h.refreshTail();
  assert.deepEqual(Array.from(restored.items,item=>item.id),['item-955','item-956','work','item-958']);
  assert.equal(restored.cwebHistoryLoadedThroughId,latest.id);
});

test('reconnect tail hydration fills every offline gap through the last complete boundary, not the newest live item', async () => {
  const prefix = [user, ...Array.from({ length: 10 }, (_, i) => ({ id: `old-${i}`, type: 'commandExecution' })), work];
  let snapshot = prefix, h;
  const requests = [];
  h = hydrationFixture(options => readHistoryItems({ ...options, threadId: 'thread', turnId: 'turn', limit: 3,
    rows: page => page.data, nextCursor: page => page.nextCursor,
    readPage: async params => {
      requests.push(params);
      const from = Number(params.cursor || 0), to = from + params.limit, reverse = snapshot.slice().reverse();
      return { data: reverse.slice(from, to), nextCursor: to < reverse.length ? String(to) : null };
    },
  }));
  await h.hydrate();
  assert.equal(h.turn.cwebHistoryLoadedThroughId, 'work');
  const missed = Array.from({ length: 7 }, (_, i) => ({ id: `offline-${i}`, type: 'commandExecution' }));
  const live = { id: 'post-reconnect-live', type: 'agentMessage', text: 'Received live after the gap' };
  snapshot = [...prefix, ...missed, live];
  h.turn.items.push(live);
  h.context.sealedInvalidateTurnItemCache('thread', 'turn');
  const before = requests.length;
  await h.refreshTail();
  assert.equal(requests.length - before, 3, 'read enough fixed-snapshot pages to cross the actual saved boundary, then stop');
  assert.ok(requests.every(request => request.sortDirection === 'desc'));
  assert.equal(h.calls.at(-1).stopAtItemId, 'work');
  assert.equal(h.calls.at(-1).maxPages, Infinity, 'a one-page preview budget must not truncate an offline gap');
  assert.equal(h.turn.itemsView, 'full');
  assert.equal(h.turn.cwebHistoryLoadedThroughId, live.id);
  assert.deepEqual(Array.from(h.turn.items, item => item.id), snapshot.map(item => item.id));
  assert.equal(h.state.historyItemReads.size, 0);
  assert.equal(h.state.historyTurnItemsCache.size, 0, 'an incremental suffix is not stored as a standalone full-history cache');
});

test('a missing saved boundary reads to real EOF rather than declaring unseen pages complete', async () => {
  const h = hydrationFixture(() => ({ items: [user, work], partial: false }));
  await h.hydrate();
  const pages = [];
  const result = await readHistoryItems({ threadId: 'thread', turnId: 'turn', limit: 1, stopAtItemId: 'removed-boundary',
    rows: page => page.data, nextCursor: page => page.nextCursor,
    readPage: async params => { pages.push(params.cursor || null); return params.cursor ? { data: [user], nextCursor: null } : { data: [final], nextCursor: 'older' }; },
  });
  assert.deepEqual(pages, [null, 'older']);
  assert.equal(result.partial, false); assert.equal(result.coveredBoundary, false);
});

test('explicit full loading joins a bounded preview then continues instead of inheriting its one-page limit', async () => {
  const first = deferred(); let count = 0;
  const h = hydrationFixture(options => {
    if (!count++) { options.checkpoint.cursor = 'next-page'; return first.promise; }
    return { items: [user, work, final], partial: false };
  });
  const preview = h.hydrate({ maxPages: 1 }), explicit = h.hydrate({ announce: true });
  first.resolve({ items: [work], partial: true });
  await Promise.all([preview, explicit]);
  assert.equal(h.calls.length, 2); assert.equal(h.calls[0].maxPages, 1); assert.equal(h.calls[1].maxPages, Infinity);
  assert.equal(h.calls[1].checkpoint.cursor, 'next-page');
  assert.equal(h.turn.itemsView, 'full'); assert.equal(h.group.open, false, 'full data loading keeps work folded by default');
});

test('resuming hydration discards a checkpoint invalidated before the new read', async () => {
  const h = hydrationFixture(() => ({ items: [user, work, final], partial: false }));
  h.state.historyItemReads.set('thread:turn', { version: 0, cursor: 'old-cursor', items: [work], pages: 1 });
  h.context.sealedInvalidateTurnItemCache('thread', 'turn');
  await h.hydrate();
  assert.equal(h.calls[0].checkpoint.cursor, undefined);
  assert.equal(h.calls[0].checkpoint.version, 1);
  assert.deepEqual(Array.from(h.turn.items, item => item.id), ['user', 'work', 'final']);
});

test('item cache restoration merges new authoritative summary messages instead of replacing them', () => {
  const cached = [user, work, { ...final, text: 'Old text' }], incoming = { id: 'turn', status: 'completed',
    itemsView: 'summary', items: [user, final, { id: 'later', type: 'agentMessage', text: 'New official text' }] };
  const context = vm.createContext({ state: {}, mergeTurnItems, sealedCachedTurnItems: () => cached,
    sealedRememberHydratedTurn() {}, mergeLiveItemsIntoTurn: (_threadId, turn) => turn });
  for (const name of ['sealedHistorySummaryTurn', 'sealedHistoryTurnKey', 'mergePreservedTurn', 'sealedRestoreCachedTurn']) load(name, context);
  const result = context.sealedRestoreCachedTurn('thread', incoming);
  assert.deepEqual(Array.from(result.items, item => item.id), ['user', 'work', 'final', 'later']);
  assert.equal(result.items.find(item => item.id === 'final').text, final.text);
  assert.equal(cached.at(-1).text, 'Old text');
  assert.equal(incoming.items.length, 3);
  const prefixOnly = vm.createContext({ state: {}, mergeTurnItems, sealedCachedTurnItems: () => [user, work],
    sealedRememberHydratedTurn() {}, mergeLiveItemsIntoTurn: (_threadId, turn) => turn });
  for (const name of ['sealedHistorySummaryTurn', 'sealedHistoryTurnKey', 'mergePreservedTurn', 'sealedRestoreCachedTurn']) load(name, prefixOnly);
  assert.deepEqual(Array.from(prefixOnly.sealedRestoreCachedTurn('thread', { ...incoming, items: [user, final] }).items, item => item.id), ['user', 'work', 'final']);
});

test('late active snapshots do not roll back terminal status or timing', () => {
  const context = vm.createContext({ mergeTurnItems }); load('mergePreservedTurn', context);
  for (const terminal of ['completed', 'failed', 'interrupted', 'cancelled', { type: 'completed' }]) {
    for (const active of ['inProgress', { type: 'in_progress' }]) {
      const error = terminal === 'failed' ? { message: 'real failure' } : null;
      const current = { id: 'turn', status: terminal, completedAt: 20, durationMs: 10, error, itemsView: 'full', items: [user, work, final] };
      const result = context.mergePreservedTurn(current, { id: 'turn', status: active, completedAt: null, durationMs: null, error: null, itemsView: 'summary', items: [user] });
      assert.equal(result.status, terminal); assert.equal(result.completedAt, 20); assert.equal(result.durationMs, 10); assert.equal(result.error, error);
      assert.deepEqual(Array.from(result.items, item => item.id), ['user', 'work', 'final']);
      assert.notEqual(turnStatusForDisplay(result, true), 'inprogress');
    }
  }
  const current = { id: 'turn', status: 'completed', itemsView: 'full', items: [user, work, final] };
  for (const itemsView of ['summary', 'full']) {
    const result = context.mergePreservedTurn(current, { id: 'turn', status: 'inProgress', itemsView, items: [user, { ...final, text: 'Old truncated answer' }] });
    assert.deepEqual(Array.from(result.items, item => item.id), ['user', 'work', 'final']);
    assert.equal(result.items.at(-1).text, final.text);
  }
});

test('runtime turn-start timing does not mutate completed history and records a distinct new turn', () => {
  const old = { id: 'old', status: 'completed', completedAt: 5 }, current = { id: 'turn', status: 'completed', completedAt: 20, durationMs: 10, error: { message: 'old' } };
  const state = { currentThread: { id: 'thread', turns: [old, current] }, turnTimings: new Map() };
  const context = vm.createContext({ state, runtimeClock: { now: () => 100 },
    saveTurnTiming: (threadId, turnId, value) => state.turnTimings.set(`${threadId}:${turnId}`, value) });
  for (const name of ['finiteMs', 'epochMs', 'timingKey', 'observeTurnStarted', 'observeOfficialTurnEvent']) load(name, context);
  // app.js replaces the initial timing helper later; test the effective code,
  // not an earlier declaration that is no longer called in the browser.
  vm.runInContext(source.split('\n').find(line => line.startsWith('observeTurnStarted=')), context);
  context.observeOfficialTurnEvent({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn', status: 'inProgress', startedAt: 30 } } });
  assert.equal(current.status, 'completed'); assert.equal(current.completedAt, 20); assert.equal(current.durationMs, 10);
  context.observeOfficialTurnEvent({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'new-turn', status: 'inProgress', startedAt: 30 } } });
  assert.equal(state.turnTimings.get('thread:new-turn').startedAtMs, 30_000);
  assert.equal(old.status, 'completed'); assert.equal(old.completedAt, 5);
  context.observeOfficialTurnEvent({ method: 'turn/started', params: { threadId: 'other', turn: { id: 'old' } } });
  assert.equal(old.status, 'completed');
});

test('active thread metadata keeps the global indicator without reopening the last completed turn', () => {
  const state = { currentThread: { id: 'thread', status: 'idle', turns: [{ id: 'old', status: 'completed' }] }, threads: [], officialActiveTurnId: null, officialThreadActive: false };
  const context = vm.createContext({ state, classifyOfficialActivity, statusKey, inferActiveTurnId: inferOfficialActiveTurnId,
    localWebTurnActive: () => false, sameThread: (a, b) => a === b, renderThreads() {} });
  load('officialActivityMessageInfo', context);
  context.officialActivityMessageInfo({ method: 'thread/status/changed', params: { threadId: 'thread', status: { type: 'active' } } });
  assert.equal(state.officialThreadActive, true); assert.equal(state.officialActiveTurnId, null);
  assert.equal(turnStatusForDisplay(state.currentThread.turns[0], true), 'completed');
  state.currentThread.turns.push({ id: 'new', status: 'inProgress' });
  context.officialActivityMessageInfo({ method: 'thread/status/changed', params: { threadId: 'thread', status: { type: 'active' } } });
  assert.equal(state.officialActiveTurnId, 'new');
  assert.equal(isActiveOfficialStatus(state.currentThread.status), true);
});

function apiFixture(fetch, window = { setTimeout, clearTimeout }) {
  const context = vm.createContext({ AbortController, DEFAULT_API_TIMEOUT_MS: 45_000, window, performance,
    collectionScopedPath: path => path, collectionScopeFromLocation: () => ({}), runtimeClock: { observeResponse() {} }, fetch });
  load('api', context); load('isUncertainSendError', context);
  return context;
}

test('typed gateway rejections retain their error code; unknown server/network outcomes remain uncertain', async () => {
  for (const code of ['CODEX_CLIENT_BUSY', 'OFFICIAL_METHOD_NOT_FOUND', 'THREAD_READ_ONLY', 'UNKNOWN_UPSTREAM_FAILURE']) {
    const c = apiFixture(async () => ({ ok: false, status: 503, json: async () => ({ error: code, message: 'gateway result' }) }));
    await assert.rejects(c.api('/api/rpc'), error => {
      assert.equal(error.code, code); assert.equal(error.status, 503);
      assert.equal(c.isUncertainSendError(error), code === 'UNKNOWN_UPSTREAM_FAILURE');
      return true;
    });
  }
  const c = apiFixture(async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(c.api('/api/rpc'), error => c.isUncertainSendError(error));
});

test('the API deadline aborts a pending POST upload and keeps its send outcome uncertain', async () => {
  const timers = []; let uploadSignal;
  const c = apiFixture(async (_path, options) => {
    uploadSignal = options.signal;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  }, { setTimeout: (run, delay) => { timers.push({ run, delay }); return 1; }, clearTimeout() {} });
  const pending = c.api('/api/rpc', { method: 'POST', body: '{"method":"turn/start"}' });
  assert.equal(timers[0].delay, 45_000);
  timers[0].run(); assert.equal(uploadSignal.aborted, true);
  await assert.rejects(pending, error => error.code === 'CWEB_HTTP_TIMEOUT' && error.status === 504 && c.isUncertainSendError(error));
});

test('uploaded native images use schema-gated local paths without changing previews or external inputs', () => {
  const state = { meta: { capabilities: { fileUploads: { localImageInput: true } } } };
  const c = vm.createContext({ state, collectionScopeFromLocation: () => ({}), tr: value => value,
    isExternalModelValue: value => /^(agy|dsh|custom)\//.test(value) });
  for (const name of ['isImageAttachment', 'attachmentPromptText', 'buildTurnInput']) load(name, c);
  const dataUrl = `data:image/png;base64,${'A'.repeat(1_000_000)}`;
  const images = [1, 2, 3].map(index => ({ isImage: true, type: 'image/png', remotePath: `/fixture/image-${index}.png`, localImagePreviewReady: true, dataUrl }));
  const native = c.buildTurnInput('Inspect all three images', images, { model: 'gpt-5' });
  assert.deepEqual(Array.from(native.slice(1), item => item.type), ['localImage', 'localImage', 'localImage']);
  assert.equal(native[1].path, images[0].remotePath); assert.equal(native[1].url, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(native)) < 1024);
  assert.equal(images[0].dataUrl, dataUrl, 'UI previews remain intact');
  for (const model of ['agy/test', 'dsh/test', 'custom/test/model']) {
    const input = c.buildTurnInput('', images, { model });
    assert.deepEqual(Array.from(input.slice(1), item => item.type), ['image', 'image', 'image']);
    assert.ok(Buffer.byteLength(JSON.stringify(input)) > 3_000_000);
  }
  const notUploaded = c.buildTurnInput('', [{ ...images[0], remotePath: '' }], { model: 'gpt-5' });
  assert.equal(notUploaded[0].type, 'image');
  const restored = c.buildTurnInput('', [{ ...images[0], dataUrl: '' }], { model: 'gpt-5' });
  assert.equal(restored[1].type, 'localImage');
  for (const ready of [false, undefined]) {
    assert.equal(c.buildTurnInput('', [{ ...images[0], localImagePreviewReady: ready }], { model: 'gpt-5' })[1].type, 'image', 'cache failures and pre-upgrade uploads retain inline image history');
  }
  delete state.meta.capabilities.fileUploads.localImageInput;
  assert.equal(c.buildTurnInput('', images, { model: 'gpt-5' })[1].type, 'image');
});

test('a saved Dots selection after unbinding keeps the draft and cannot send to another model', async () => {
  const nodes = { prompt: { value: 'do not reroute' }, modelSelect: { value: 'dots/openai-dot' } };
  const warnings = [];
  const c = vm.createContext({
    state: { lang: 'zh' }, $: id => nodes[id], companionKeyForModel,
    dotsSubscriptions: { bound: false }, toast: text => warnings.push(text),
  });
  load('sendPrompt', c);
  await c.sendPrompt();
  assert.match(warnings[0], /Dots 未绑定/);
  assert.equal(nodes.prompt.value, 'do not reroute');
});

test('resume failures before dispatch restore the draft without inventing an uncertain send', async () => {
  for (const error of [Object.assign(new Error('resume timeout'), { status: 504 }), Object.assign(new Error('busy'), { status: 503, body: { error: 'CODEX_CLIENT_BUSY' } }), new TypeError('Failed to fetch')]) {
    const state = { currentThread: { id: 'thread', turns: [] }, attachments: [], webTurnStartAttempts: new Map(), navigationGeneration: 1, pendingSubmission: null, delivery: null };
    const nodes = { prompt: { value: 'unsent draft' }, send: { disabled: false }, modelSelect: { value: 'codex-model' }, effortSelect: { value: 'high' } };
    const calls = []; let unknown = 0;
    const c = vm.createContext({ state, selectedTurnTier: () => '', $: id => nodes[id], window: { clearTimeout() {} },
      companionKeyForModel, dotsSubscriptions: { bound: false },
      sameThread: (a, b) => a === b, localWebTurnActive: () => false, composerKey: () => 'scope', currentAttachmentWorkspace: () => '/fixture',
      makeClientUserMessageId: () => 'cid', isExternalModelValue: () => false, qwenColabMode: () => false,
      hasRequest: method => ['thread/loaded/list', 'thread/resume'].includes(method), hasRequestField: () => true, autonomousParams: (_method, params) => params,
      loadedIds: () => [], rpc: async method => { calls.push(method); if (method === 'thread/loaded/list') return { data: [] }; throw error; },
      beginWebTurnStart: (threadId, meta) => { const attempt = { threadId, ...meta, status: 'preparing' }; state.pendingSubmission = attempt; state.webTurnStartAttempts.set(threadId, attempt); return attempt; },
      optimisticUser: () => ({}), clearComposer: () => { nodes.prompt.value = ''; }, removeOptimisticUser() {},
      clearWebTurnStartAttempt: id => state.webTurnStartAttempts.delete(id), clearPendingSubmission: () => { state.pendingSubmission = null; state.delivery = null; },
      restoreComposerFromAttempt: attempt => { nodes.prompt.value = attempt.text; }, renderDeliveryState() {}, markWebTurnStartUnknown: () => { unknown++; }, toast() {}, tr: key => key,
    });
    for (const name of ['ensureThreadLoaded', 'isUncertainSendError', 'sendPrompt']) load(name, c);
    await c.sendPrompt();
    assert.deepEqual(calls, ['thread/loaded/list', 'thread/resume']);
    assert.equal(unknown, 0); assert.equal(state.pendingSubmission, null); assert.equal(state.webTurnStartAttempts.size, 0);
    assert.equal(nodes.prompt.value, 'unsent draft'); assert.equal(nodes.send.disabled, false);
  }
});

test('lost thread response clears only current stale activity and retains uncertain sends', async () => {
  const state = { currentThread: { id: 'gone', status: { type: 'active' } }, threads: [{ id: 'gone' }, { id: 'other' }],
    navigationGeneration: 2, activeTurnId: 'turn', officialActiveTurnId: 'turn', officialThreadActive: true,
    localTurnId: 'turn', queuedDirections: 1, threadReadOnly: true, threadReadOnlyThreadId: 'gone',
    pendingSubmission: { clientUserMessageId: 'ambiguous', status: 'unknown' } };
  const unavailable = id => Object.assign(new Error('raw error'), { status: 404, code: 'THREAD_UNAVAILABLE', body: { threadId: id } });
  const pending = state.pendingSubmission;
  const updated = [];
  let reply = async () => { throw unavailable('gone'); };
  const context = vm.createContext({ state, api: (...args) => reply(...args),
    hasRequestField: () => false, sameThread: (left, right) => left === right, tr: key => 'localized:' + key,
    forgetLocalTurn: id => { updated.push(id); state.localTurnId = null; },
    resetContextCompaction: () => { state.compacting = false; },
    renderThreads: () => {}, renderWriteControls: () => {}, updateStatus: () => {} });
  load('rpc', context);
  load('markCurrentThreadUnavailable', context);

  await assert.rejects(context.rpc('turn/steer', { threadId: 'gone' }), { message: 'localized:threadUnavailable' });
  assert.deepEqual(updated, ['gone']);
  assert.equal(state.activeTurnId, null);
  assert.equal(state.officialActiveTurnId, null);
  assert.equal(state.officialThreadActive, false);
  assert.equal(state.queuedDirections, 0);
  assert.equal(state.threadReadOnly, false);
  assert.equal(state.unavailableThreadId, 'gone');
  assert.equal(state.currentThread.status.type, 'notLoaded');
  assert.equal(state.threads[0].status.type, 'notLoaded');
  assert.equal(state.threads[1].status, undefined);
  assert.equal(state.pendingSubmission, pending);

  reply = async () => ({ result: { thread: { id: 'gone' } } });
  await context.rpc('thread/read', { threadId: 'gone' });
  assert.equal(state.unavailableThreadId, '');

  const open = deferred();
  reply = async () => open.promise;
  const oldRequest = context.rpc('turn/interrupt', { threadId: 'gone' });
  state.navigationGeneration++;
  state.currentThread = { id: 'gone' }; // A newer visit to the same route.
  state.activeTurnId = 'new';
  open.resolve(Promise.reject(unavailable('gone')));
  await assert.rejects(oldRequest, { message: 'localized:threadUnavailable' });
  assert.equal(state.activeTurnId, 'new');
  assert.deepEqual(updated, ['gone']);

  const sameVisit = deferred();
  reply = async () => sameVisit.promise;
  const delayedRead = context.rpc('thread/read', { threadId: 'gone', includeTurns: true });
  state.officialActiveTurnId = 'newer-turn';
  sameVisit.resolve(Promise.reject(unavailable('gone')));
  await assert.rejects(delayedRead, { message: 'localized:threadUnavailable' });
  assert.equal(state.officialActiveTurnId, 'newer-turn');
  assert.deepEqual(updated, ['gone']);

  reply = async () => { throw unavailable('foreign'); };
  await assert.rejects(context.rpc('turn/interrupt', { threadId: 'gone' }), { message: 'raw error' });
  assert.equal(state.activeTurnId, 'new');
});
