import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GeminiStore } from '../src/companions/gemini-store.mjs';
import { DotsStore } from '../src/companions/dots-store.mjs';
import { MuseStore } from '../src/companions/muse-store.mjs';
import { createUnifiedMcpHandler } from '../src/companions/mcp.mjs';
import { createCloudBrowserHandler } from '../src/cloud-browser.mjs';

const stores = { dots: DotsStore, muse: MuseStore, gemini: GeminiStore };
async function fixture(t, companion) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'oweb-turn-'));
  const Store = stores[companion];
  const store = new Store({ stateDir });
  await store.init();
  const listeners = new Set();
  const publish = event => { for (const listener of listeners) listener(event); };
  const mcp = createUnifiedMcpHandler({
    [companion + 'Store']: store, emitDotsEvent: publish, emitMuseEvent: publish, emitGeminiEvent: publish,
    webhookTransport: async () => { throw Error('Live webhook disabled'); },
  });
  const gateway = createCloudBrowserHandler({
    config: { cloudBrowserUrl: 'https://test.invalid', cloudBrowserAdminUrl: 'https://test.invalid', cloudBrowserAdminToken: 'test' },
    requireAuth: () => true, json: (res, code, data) => data,
    fetchImpl: async () => ({ ok: true, json: async () => ({ running: true }) }),
  });
  gateway.monitorCompanions({
    [companion]: { enabled: true, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
    [companion + 'Store']: store,
  });
  t.after(async () => {
    gateway.stopMonitoring();
    await store.flush();
    await rm(stateDir, { recursive: true, force: true });
  });
  async function call(name, args) {
    const result = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'companion_' + name, arguments: { companion, thread_id: 'main', ...args } } });
    assert.ok(!result.error, result.error?.message);
    return result.result.structuredContent;
  }
  return {
    store, call,
    async reload() {
      await store.flush();
      const reloaded = new Store({ stateDir });
      await reloaded.init();
      await reloaded.flush();
      return reloaded;
    },
    async awake() { return (await gateway({ method: 'GET' }, {}, { pathname: '/api/cloud-browser/config' })).keptAwakeBy; },
    question: (text, threadId = 'main') => store.addUserMessage({ text, threadId }),
    snapshot: q => store.getTaskSnapshot({ threadId: q.thread_id, turnId: q.turn_id }),
    pickup: () => companion === 'dots' ? null : call('check_pending', { wait_seconds: 0 }),
    progress: (q, args = {}) => call('update_status', { turn_id: q.turn_id, status_text: 'parsing', state: 'working', ...args }),
    reply: (q, args = {}) => call('post_reply', { turn_id: q.turn_id, content: 'only ' + q.content, ...args }),
  };
}

for (const companion of Object.keys(stores)) {
  test(companion + ' pauses drafts on done without a final and expires only missing receipts', async t => {
    const h = await fixture(t, companion);
    const a = h.question('A');
    await h.reply(a, { final: false, content: 'partial' });
    await h.progress(a, { state: 'done' });
    const draft = h.store.state.messages.find(m => m.role === 'assistant');
    assert.equal(h.snapshot(a).status, 'awaiting_reply');
    assert.equal(h.snapshot(a).reply, null);
    assert.equal(draft.turn_status, 'awaiting_reply');
    assert.equal(draft.streaming, false);
    assert.equal(draft.final, false);
    const fresh = h.question('B');
    await h.progress(fresh);
    a.progress.last_progress_at = '2020-01-01T00:00:00Z';
    const expired = [];
    h.store.onTurnExpired = m => expired.push(m.turn_id);
    assert.equal(h.store.expireStaleWorking(), 1);
    assert.equal(h.store.expireStaleWorking(), 0);
    assert.deepEqual(expired, [a.turn_id]);
    assert.equal(h.snapshot(a).status, 'unconfirmed');
    assert.equal(h.snapshot(a).draft, 'partial');
    assert.equal(h.snapshot(fresh).status, 'running');
    await h.reply(a);
    assert.equal(h.snapshot(a).status, 'completed');
    assert.equal(h.snapshot(fresh).status, 'running');
  });

  test(companion + ' late final preserves the new turn, approval and browser lease', async t => {
    const h = await fixture(t, companion);
    const a = h.question('A'), b = h.question('B');
    await h.pickup();
    await h.progress(b, { approval_hint: true });
    const id = h.snapshot(b).run.approval_episode;
    assert.ok(id);
    await h.reply(a);
    assert.equal(h.snapshot(a).status, 'completed');
    assert.equal(h.snapshot(b).run?.turn_id, b.turn_id);
    assert.equal(h.snapshot(b).run.approval_episode, id);
    assert.deepEqual(await h.awake(), [companion]);
    assert.equal((await h.progress(a)).ignored, true);
    await h.reply(b);
    assert.deepEqual(await h.awake(), []);
  });

  test(companion + ' reverse finals restore the unfinished run across reload and do not resurrect completed work', async t => {
    const h = await fixture(t, companion);
    const a = h.question('A');
    await h.pickup();
    await h.progress(a);
    const b = h.question('B');
    await h.pickup();
    await h.progress(b);
    await h.reply(b);
    assert.equal(h.snapshot(a).status, 'running');
    assert.equal(h.snapshot(a).run?.turn_id, a.turn_id);
    assert.equal(h.snapshot(a).reply, null);
    assert.deepEqual(await h.awake(), [companion]);
    const reloaded = await h.reload();
    assert.equal(reloaded.state.runs.main?.turn_id, a.turn_id);
    await h.reply(a);
    assert.equal(h.store.state.runs.main, undefined);
    assert.deepEqual(await h.awake(), []);
  });

  if (companion !== 'dots') test(companion + ' a batched pickup is not a batched reply', async t => {
    const h = await fixture(t, companion);
    const a = h.question('A'), b = h.question('B');
    await h.pickup();
    await h.reply(a);
    assert.equal(b.turn_status, 'working');
    assert.equal(h.snapshot(b).run?.turn_id, b.turn_id);
    assert.equal(h.snapshot(b).reply, null);
    assert.deepEqual(await h.awake(), [companion]);
    await h.reply(b);
    assert.deepEqual(await h.awake(), []);
  });
}

test('Gemini keeps expired drafts readable but never counts them as a final answer', async t => {
  const h = await fixture(t, 'gemini');
  const a = h.question('A');
  await h.pickup();
  await h.reply(a, { final: false, content: 'partial' });
  a.progress.last_progress_at = a.picked_up_at = h.store.state.runs.main.updated_at = '2020-01-01T00:00:00Z';
  h.store.expireStaleWorking();
  assert.equal(h.snapshot(a).status, 'unconfirmed');
  assert.equal(h.snapshot(a).reply, null);
  const draft = h.store.state.messages.at(-1);
  assert.equal(draft.streaming, false);
  assert.equal(draft.final, false);
  const reloaded = await h.reload();
  assert.equal(reloaded.getTaskSnapshot({ turnId: a.turn_id }).status, 'unconfirmed');
  assert.equal(reloaded.state.messages.at(-1).content, 'partial');
  await h.reply(a);
  assert.equal(h.snapshot(a).status, 'completed');
  assert.equal(h.snapshot(a).reply, 'only A');
});

test('Muse startup reconciles orphaned working messages without replaying them', async t => {
  const h = await fixture(t, 'muse');
  const a = h.question('A');
  const b = h.question('B');
  await h.pickup();
  b.picked_up_at = a.picked_up_at = '2020-01-01T00:00:00Z';
  // Pre-upgrade stores have neither progress observations nor parked runs.
  delete a.progress;
  delete b.progress;
  delete h.store.state.parkedRuns;
  delete h.store.state.runs.main;
  await h.store.save();
  const reloaded = await h.reload();
  assert.equal(reloaded.getTaskSnapshot({ turnId: a.turn_id }).status, 'unconfirmed');
  assert.equal(reloaded.getTaskSnapshot({ turnId: b.turn_id }).status, 'unconfirmed');
  assert.equal(reloaded.countPending(), 0);
  assert.equal(reloaded.state.runs.main, undefined);
});

for (const companion of Object.keys(stores)) {
  test(companion + ' requires exact identity, explicit combined owner replies and preserves isolation', async t => {
    const h = await fixture(t, companion);
    const a = h.question('A'), b = h.question('B'), c = h.question('C', 'separate');
    assert.equal((await h.call('post_reply', { content: 'ambiguous' })).error, 'TURN_ID_REQUIRED');
    assert.equal((await h.reply(a, { proactive: true })).error, 'TURN_IN_USE');
    for (const ids of [[a.turn_id], [b.turn_id, b.turn_id], [c.turn_id], ['unknown']]) {
      assert.equal((await h.reply(a, { covered_turn_ids: ids })).error, 'INVALID_COVERAGE');
    }
    assert.equal((await h.reply(a, { final: false, covered_turn_ids: [b.turn_id] })).error, 'INVALID_COVERAGE');
    await h.reply(a, { content: 'A and B', covered_turn_ids: [b.turn_id] });
    assert.equal(h.snapshot(b).status, 'completed');
    assert.equal(h.snapshot(b).reply, 'A and B');
    assert.equal(h.snapshot(b).covered_by_turn_id, a.turn_id);
    assert.equal((await h.reply(b)).ignored, true);
    assert.equal(h.snapshot(c).reply, null);
  });

  test(companion + ' progress distinguishes pickup, first status, first body, final and longest silence', async t => {
    const h = await fixture(t, companion);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const a = h.question('A');
    t.mock.timers.tick(220);
    await h.pickup();
    t.mock.timers.tick(300);
    await h.progress(a);
    const first = h.snapshot(a).progress.first_progress_at;
    t.mock.timers.tick(600);
    await h.progress(a);
    assert.equal(h.snapshot(a).progress.last_progress_at, first);
    t.mock.timers.tick(800);
    await h.reply(a, { final: false, content: 'first' });
    const body = h.snapshot(a).progress.first_body_at;
    assert.equal(Date.parse(body) - Date.parse(first), 1400);
    t.mock.timers.tick(300);
    await h.reply(a, { final: false, content: 'first' });
    await h.reply(a, { final: false, content: 'second' });
    await h.reply(a);
    const p = h.snapshot(a).progress;
    assert.ok(p.picked_up_at);
    assert.equal(p.max_silence_ms, 1400);
    assert.equal(p.draft_updates, 2);
    assert.equal(p.first_body_at, body);
    assert.equal(p.phase, 'final');
    assert.ok(p.finished_at);
  });
}

for (const companion of Object.keys(stores)) {
  test(companion + ' maintenance preserves live siblings, closes stale drafts, and cannot requeue closed work', async t => {
    const h = await fixture(t, companion);
    const a = h.question('stale');
    await h.reply(a, { final: false, content: 'work so far' });
    const b = h.question('still active');
    await h.progress(b);
    const events = [];
    h.store.onTurnExpired = m => events.push(m.turn_id);
    const before = h.store.state.runs.main;
    const stale = Object.values(h.store.state.parkedRuns).find(r => r.turn_id === a.turn_id);
    stale.updated_at = new Date(Date.now() - 48 * 60 * 60_000).toISOString();
    const stats = await h.store.runMaintenance({ dryRun: true });
    assert.equal(stats.stale_runs_cleared, 1);
    assert.equal(h.snapshot(a).status, 'running');
    assert.deepEqual(events, []);
    const applied = await h.store.runMaintenance();
    assert.equal(applied.stale_runs_cleared, 1);
    assert.deepEqual(events, [a.turn_id]);
    assert.equal(h.snapshot(a).status, 'unconfirmed');
    assert.equal(h.snapshot(a).draft, 'work so far');
    assert.equal(h.snapshot(a).reply, null);
    assert.equal(h.store.state.runs.main.turn_id, before.turn_id);
    assert.equal(h.snapshot(b).status, 'running');
    assert.equal((await h.store.runMaintenance()).stale_runs_cleared, 0);
    const reloaded = await h.reload();
    assert.equal(reloaded.getTaskSnapshot({ turnId: a.turn_id }).status, 'unconfirmed');
    assert.deepEqual(events, [a.turn_id]);
  });
}
