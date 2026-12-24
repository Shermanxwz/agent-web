import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

async function runSyntheticAgy(t, { parentState = 'STATE_RUNNING', childState = 'STATE_RUNNING', failed = false, swarm = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-collab-terminal-'));
  const binary = path.join(dir, 'agy-fixture.mjs');
  const events = [
    ...(swarm ? [{ type: 'init', conversation_id: 'synthetic-session' }] : []),
    { type: 'step_update', step_index: 1, state: parentState,
      subagent_info: { subagents: [{ name: 'child', ...(childState === null ? {} : { state: childState }) }] } },
    { type: 'result', output: 'Synthetic final response', ...(failed ? { finished_reason: 'error' } : {}) },
  ];
  await writeFile(binary, `#!${process.execPath}\nfor (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));\n`, { mode: 0o700 });
  const notifications = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { HOME: dir, CWEB_EXTERNAL_AGENTS: '0', CWEB_AGY_BIN: binary, CWEB_EXTERNAL_STALL_RETRIES: '0' },
    publishNotification: n => notifications.push(structuredClone(n)),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => {
    await bridge.prepareShutdown();
    await rm(dir, { recursive: true, force: true });
  });
  bridge.resolveBinaries = () => ({ agyBin: binary });
  bridge.isAgyAuthenticated = () => true;
  bridge.ensureOfficialAgyModelCatalog = async () => null;
  bridge.createAgyTranscriptTailer = () => ({ sync: async () => null });
  if (swarm) bridge.readAgySwarmSnapshot = async () => ({
    title: 'Synthetic unfinished workers', donePosted: false,
    activitySignature: 'synthetic', renderSignature: 'synthetic',
    agentsStates: { worker: { status: 'running', message: 'No final report yet' } },
  });
  await bridge.startExternalTurn({ threadId: 'synthetic',
    params: { model: 'agy/synthetic', input: [{ type: 'text', text: 'Synthetic test' }] },
    codex: { request: async () => ({ thread: { id: 'synthetic', cwd: dir, turns: [] } }) },
  });
  await bridge.activeTurn('synthetic')?.settlementPromise;
  const final = notifications.find(n => n.method === 'turn/completed')?.params.turn;
  assert.ok(final, 'synthetic engine must settle');
  const persisted = (await bridge.readLedger('synthetic')).externalTurns.at(-1);
  assert.deepEqual(final.items, persisted.items);
  return { notifications, final, item: persisted.items.find(i => i.type === 'collabAgentToolCall') };
}

test('AGY explicit child DONE settles independently of its still-running enclosing step', async t => {
  const { notifications, final, item } = await runSyntheticAgy(t, { childState: 'STATE_DONE' });
  assert.equal(final.status, 'completed');
  const first = notifications.find(n => n.params?.item?.type === 'collabAgentToolCall')?.params.item;
  assert.equal(first?.agentsStates.child.status, 'completed');
  assert.equal(first.status, 'completed');
  assert.equal(item.status, 'completed');
  assert.equal(item.agentsStates.child.status, 'completed');
});

test('AGY completed parent does not invent child success without a child final report', async t => {
  const { final, item } = await runSyntheticAgy(t);
  assert.equal(final.status, 'completed');
  assert.equal(item.status, 'interrupted');
  assert.equal(item.agentsStates.child.status, 'shutdown');
  assert.equal(item.agentsStates.child.completionUnknown, true);
  assert.match(item.agentsStates.child.message, /最终报告.*未知/);
  assert.equal(item.error.code, 'EXTERNAL_CHILD_COMPLETION_UNCONFIRMED');
});

test('AGY spawn step DONE does not prematurely complete an explicitly running child', async t => {
  const { notifications, item } = await runSyntheticAgy(t, { parentState: 'STATE_DONE' });
  const first = notifications.find(n => n.params?.item?.type === 'collabAgentToolCall')?.params.item;
  assert.equal(first?.status, 'inProgress');
  assert.equal(first.agentsStates.child.status, 'running');
  assert.equal(item.status, 'interrupted');
  assert.equal(item.agentsStates.child.status, 'shutdown');
});

test('AGY failed parent turn does not persist a running collab child', async t => {
  const { final, item } = await runSyntheticAgy(t, { failed: true });
  assert.equal(final.status, 'failed');
  assert.equal(item.status, 'failed');
  assert.equal(item.agentsStates.child.status, 'shutdown');
  assert.equal(item.agentsStates.child.completionUnknown, true);
});

for (const childState of [null, 'STATE_UNKNOWN', 'STATE_UNSPECIFIED', 'ACTIVE']) {
  test(`AGY enclosing DONE is not a child final report for ${childState ?? 'missing state'}`, async t => {
    const { notifications, item } = await runSyntheticAgy(t, { parentState: 'STATE_DONE', childState });
    const first = notifications.find(n => n.params?.item?.type === 'collabAgentToolCall')?.params.item;
    assert.equal(first.agentsStates.child.status, 'running');
    assert.equal(item.agentsStates.child.status, 'shutdown');
    assert.equal(item.agentsStates.child.completionUnknown, true);
  });
}

test('AGY terminal cleanup preserves an explicitly failed child outcome', async t => {
  const { final, item } = await runSyntheticAgy(t, { childState: 'STATE_ERROR' });
  assert.equal(final.status, 'completed');
  assert.equal(item.status, 'completed');
  assert.equal(item.agentsStates.child.status, 'failed');
});

test('terminal historical collab states are reconstructed without rewriting the ledger', async () => {
  const bridge = new ExternalAgentBridge({ getStateDir: () => '/synthetic', env: { CWEB_EXTERNAL_AGENTS: '0' } });
  for (const status of ['completed', 'failed', 'interrupted']) {
    const ledger = { ...bridge.defaultLedger(), externalTurns: [{ id: 'old', status, items: [{
      id: 'old:child', type: 'collabAgentToolCall', status: 'inProgress',
      agentsStates: { child: { status: 'running' }, failed: { status: 'failed' }, cancelled: { status: 'cancelled' } },
    }] }] };
    bridge.readLedger = async () => ledger;
    bridge.writeLedger = async () => assert.fail('history projection must remain read-only');
    const turns = await bridge.listMergedTurns({ threadId: 'synthetic', params: { itemsView: 'full' },
      codex: { request: async () => ({ data: [], nextCursor: null }) } });
    const page = await bridge.listMergedItems({ threadId: 'synthetic', params: { turnId: 'old' } });
    const expectedStatus = status === 'failed' ? 'failed' : 'interrupted';
    for (const item of [turns.data[0].items[0], page.data[0].item]) {
      assert.equal(item.status, expectedStatus);
      assert.equal(item.agentsStates.child.status, status === 'interrupted' ? 'cancelled' : 'shutdown');
      assert.equal(item.agentsStates.child.completionUnknown, true);
      assert.equal(item.error.code, 'EXTERNAL_CHILD_COMPLETION_UNCONFIRMED');
      assert.equal(item.agentsStates.failed.status, 'failed');
      assert.equal(item.agentsStates.cancelled.status, 'cancelled');
    }
    assert.equal(ledger.externalTurns[0].items[0].status, 'inProgress', 'original persisted snapshot is not mutated');
    assert.equal(ledger.externalTurns[0].items[0].agentsStates.child.status, 'running');
  }
});

test('AGY process exit is not a successful swarm completion report', async t => {
  const { final } = await runSyntheticAgy(t, { swarm: true });
  assert.equal(final.status, 'completed');
  const item = final.items.find(i => i.type === 'collabAgentToolCall' && i.tool === 'swarm');
  assert.ok(item, 'synthetic swarm snapshot is visible');
  assert.equal(item.status, 'interrupted');
  assert.equal(item.agentsStates.worker.status, 'shutdown');
  assert.equal(item.agentsStates.worker.completionUnknown, true);
  assert.match(item.agentsStates.worker.message, /No final report yet/);
});
