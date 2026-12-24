import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

// All durable writes belong to this disposable synthetic fixture. No engine
// process, upstream request, production ledger or real auth flow is involved.
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-ledger-retention-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const notifications = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { HOME: dir, CWEB_EXTERNAL_AGENTS: '0', MEMORYBRIDGE_SPOOL_DIR: path.join(dir, 'spool') },
    publishNotification: message => notifications.push(structuredClone(message)),
  });
  return { bridge, dir, notifications };
}

function workTurn(id = 'work') {
  return {
    id,
    status: 'completed',
    startedAt: 1700000000,
    completedAt: 1700000001,
    engine: 'dsh',
    model: 'dsh/synthetic',
    items: [
      { id: `${id}:user`, type: 'userMessage', content: [{ type: 'text', text: 'Synthetic task' }] },
      ...Array.from({ length: 26 }, (_, i) => [
        { id: `${id}:reason:${i}`, type: 'reasoning', summary: [`Work step ${i}`] },
        { id: `${id}:tool:${i}`, type: 'commandExecution', status: 'completed', command: `synthetic-${i}`, aggregatedOutput: `BEGIN-${i}\n${'x'.repeat(12000)}\nEND-${i}`, exitCode: 0 },
      ]).flat(),
      { id: `${id}:answer`, type: 'agentMessage', text: 'Synthetic result', phase: 'final_answer' },
    ],
  };
}

test('ledger writes preserve complete historical work beyond twenty turns', async t => {
  const { bridge } = await fixture(t);
  const turns = [workTurn(), ...Array.from({ length: 21 }, (_, i) => ({
    id: `later-${i}`, status: 'completed', startedAt: 1700000002 + i, items: [],
  }))];
  const original = structuredClone(turns);
  await bridge.writeLedger('history', { ...bridge.defaultLedger(), compactedAtTurnCount: 2, externalTurns: turns });
  const saved = await bridge.readLedger('history');
  assert.equal(saved.externalTurns[0].items.length, original[0].items.length, 'all work items survive persistence');
  assert.deepEqual(saved.externalTurns, original, 'writing history must not replace full work items with archive placeholders');
  const page = await bridge.listMergedItems({ threadId: 'history', params: { turnId: 'work', limit: 100 } });
  assert.deepEqual(page.data.map(row => row.item), original[0].items, 'refresh item pagination must return all original work');
});

test('native context compaction does not destroy even a two-turn Web ledger', async t => {
  const { bridge } = await fixture(t);
  const turns = [workTurn(), {
    id: 'compact', status: 'completed', items: [{ id: 'native-compact', type: 'contextCompaction' }],
  }];
  const original = structuredClone(turns);
  await bridge.writeLedger('history', { ...bridge.defaultLedger(), externalTurns: turns });
  const saved = await bridge.readLedger('history');
  assert.equal(saved.externalTurns[0].items.length, original[0].items.length);
  assert.deepEqual(saved.externalTurns, original);
});

test('explicit mixed-engine compaction changes model context but retains all Web history', async t => {
  const { bridge } = await fixture(t);
  let ledger = {
    ...bridge.defaultLedger(), lastModel: 'dsh/synthetic',
    externalTurns: [workTurn(), ...Array.from({ length: 16 }, (_, i) => ({
      id: `later-${i}`, status: 'completed', startedAt: 1700000002 + i,
      items: [{ id: `answer-${i}`, type: 'agentMessage', text: `Synthetic answer ${i}` }],
    }))],
  };
  const original = structuredClone(ledger.externalTurns);
  bridge.readLedger = async () => structuredClone(ledger);
  bridge.updateLedger = async (_id, _dir, mutator) => {
    const next = structuredClone(ledger);
    await mutator(next);
    ledger = next;
    return structuredClone(next);
  };
  bridge.readNativeContext = async () => ({ turns: [] });
  await bridge.compactThread({ threadId: 'history', codex: { request: async () => assert.fail('unexpected native request') } });
  assert.ok(ledger.compactedSummary, 'model context still receives its compact summary');
  assert.equal(ledger.externalTurns[0].items.length, original[0].items.length);
  assert.deepEqual(ledger.externalTurns.slice(0, -1), original.slice(0, -1));
  assert.deepEqual(ledger.externalTurns.at(-1).items.slice(0, -1), original.at(-1).items);
  assert.equal(ledger.externalTurns.at(-1).items.at(-1).type, 'contextCompaction');
});

test('synthetic authentication settlement preserves its emitted answer and never spools auth input', async t => {
  const { bridge, dir, notifications } = await fixture(t);
  bridge.resolveBinaries = () => ({ dshBin: '/synthetic/never-executed-dsh' });
  bridge.isDshAuthenticated = () => false;
  const result = await bridge.startExternalTurn({
    threadId: 'auth',
    params: { model: 'dsh/synthetic', input: [{ type: 'text', text: '/login sk-' + 'synthetic-fixture-12345' }] },
  });
  await bridge.activeTurn('auth')?.settlementPromise;
  assert.equal(bridge.isDshAuthenticated(), false);
  const emittedAnswer = notifications.find(n => n.method === 'item/completed' && n.params.item.type === 'agentMessage')?.params.item;
  assert.ok(emittedAnswer?.text);
  const terminal = notifications.find(n => n.method === 'turn/completed')?.params.turn;
  assert.equal(terminal?.status, 'completed');
  assert.equal(terminal.error, null);
  assert.ok(terminal.items.some(item => item.id === emittedAnswer.id && item.text === emittedAnswer.text));
  const persisted = JSON.parse(await readFile(bridge.ledgerPath('auth'), 'utf8'));
  assert.equal(persisted.externalTurns.at(-1).id, result.turn.id);
  assert.ok(!JSON.stringify(persisted).includes('sk-' + 'synthetic-fixture-12345'));
  assert.deepEqual(persisted.externalTurns.at(-1).items, terminal.items);
  assert.equal(persisted.externalTurns.at(-1).status, 'completed');
  await assert.rejects(stat(path.join(dir, 'spool')), { code: 'ENOENT' });
  assert.equal(bridge.activeTurn('auth'), undefined);
});
