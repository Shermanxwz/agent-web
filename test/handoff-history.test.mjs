import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExternalAgentBridge, CWEB_HANDOFF_START as START, CWEB_HANDOFF_END as END, stripHandoffBlocks } from '../src/external-agent-bridge.mjs';
import { buildCompactedContextSummary, extractTurnConversationSummary, stripHandoffSnippet } from '../src/handoff-context.mjs';
import { createHandoffReader, readHandoffTurn, readRolloverExternalTurns, readRolloverTurns } from '../src/handoff-history.mjs';
import { buildRolloverCarryoverSummary } from '../src/thread-rollover.mjs';

const text = value => ({ type: 'text', text: value, text_elements: [] });
const user = value => ({ type: 'userMessage', content: [text(value)] });
const answer = (value, phase = 'final_answer') => ({ type: 'agentMessage', phase, text: value });
const command = (value, exitCode = 0) => ({ type: 'commandExecution', command: value, exitCode, aggregatedOutput: 'PRIVATE_OUTPUT' });
const turn = (id, startedAt, items = [user('ask-' + id), answer('done-' + id)], engine = 'agy') => ({
  id, startedAt, engine, status: 'completed', model: engine + '/fixture', items,
});
const native = (id, startedAt) => turn(id, startedAt, undefined, 'codex');

async function setup(t, { fakeCli = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-handoff-'));
  const env = { HOME: dir, PATH: process.env.PATH, CWEB_EXTERNAL_AGENTS: '0' };
  if (fakeCli) {
    const bin = path.join(dir, 'agy.mjs');
    await writeFile(bin, `#!${process.execPath}
const p = process.argv[process.argv.indexOf('-p') + 1];
console.log(JSON.stringify({ type:'result', conversation_id:'sid', output:p }));`, { mode: 0o700 });
    Object.assign(env, { CWEB_EXTERNAL_AGENTS: '1', CWEB_AGY_BIN: bin, CWEB_AGY_AUTH: '1', CWEB_AGY_ACP: '0' });
  }
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir, env });
  bridge.ensureOfficialAgyModelCatalog = async () => null;
  t.after(async () => {
    await bridge.prepareShutdown();
    await rm(dir, { recursive: true, force: true });
  });
  return bridge;
}

function pageClient(t, pieces) {
  const calls = [];
  const client = {
    calls,
    async request(method, options) {
      if (method === 'thread/read') return { thread: { id: 't', historyMode: 'paginated', turns: [], cwd: os.tmpdir() } };
      if (method === 'thread/turns/list') return { data: [t] };
      assert.equal(method, 'thread/items/list');
      assert.equal(options.turnId, t.id);
      assert.equal(options.sortDirection, 'asc');
      calls.push(options);
      const i = Number(options.cursor || 0);
      return { data: pieces[i].map(item => ({ item, turnId: t.id })), nextCursor: pieces[i + 1] ? String(i + 1) : null };
    },
  };
  return client;
}

test('bounded summaries preserve fixes, final verdicts, verification, paths, and redact before truncation', () => {
  const result = extractTurnConversationSummary(turn('x', 1, [
    user('first ' + 'a'.repeat(800)), answer('progress'.repeat(150), 'commentary'),
    user('only touch the parser'), command('check-old', 27),
    { type: 'fileChange', changes: [{ path: 'src/parser.ts', diff: 'SECRET_DIFF' }] },
    command('check-new token=FAKE_TEST_SECRET'), ...Array.from({ length: 6 }, () => ({ type: 'dynamicToolCall', tool: 'observe' })),
    answer('verdict-' + '🙂'.repeat(650) + '-tests passed'),
  ]));
  assert.match(result.userText, /^first .*only touch the parser$/s);
  assert.match(result.agentText, /^verdict-.*-tests passed$/s);
  assert.match(result.toolText, /check-new.*exit=0/);
  assert.match(result.toolText, /check-old.*exit=27/);
  assert.match(result.toolText, /src\/parser.ts/);
  assert.doesNotMatch(JSON.stringify(result), /SECRET_DIFF|FAKE_TEST_SECRET|PRIVATE_OUTPUT|progress/);
  assert.ok(result.userText.length <= 600 && result.agentText.length <= 900 && result.toolText.length <= 320);
  assert.ok(result.agentText.isWellFormed());
});

test('spare detail budget restores the newest final answer without evicting history or exposing tool inputs', async t => {
  const b = await setup(t);
  const older = Array.from({ length: 9 }, (_, i) => turn('old-' + i, i + 1));
  const latest = turn('recent', 10, [user('last request'), answer('throwaway', 'commentary'),
    answer('begin-' + 'a'.repeat(1000) + '-middle- token=TEST_SECRET ' + 'b'.repeat(1000) + '-verdict')]);
  const ledger = { ...b.defaultLedger(), externalTurns: [...older, latest] };
  const build = () => b.buildIncrementalPromptForEngine({ engine: 'dsh', ledger, userPrompt: 'next' }).prompt;
  const one = build();
  assert.match(one, /done-old-0.*done-old-8.*begin-.*-middle-.*-verdict.*next$/s);
  assert.doesNotMatch(one, /throwaway|TEST_SECRET/);
  latest.items.push(answer('head' + '🙂'.repeat(25000) + 'tail'));
  const huge = build();
  assert.match(huge, /done-old-0.*done-old-8.*head.*….*tail.*next$/s);
  assert.ok(huge.length <= 12_000 + '\n\nnext'.length);
  assert.ok(huge.isWellFormed());
  await b.writeLedger('t', ledger);
  const params = await b.prepareCodexTurnHandoff('t', { input: [text('next')] });
  assert.equal(stripHandoffBlocks(params.input[0].text), 'next');
  assert.match(params.input[0].text, /head.*….*tail/s);
});

test('search and child activity are summarized without prompts, URLs, paths or opaque results', async () => {
  const source = turn('activity', 1, [user('report'), command('verify', 1),
    { type: 'fileChange', changes: [{ path: 'src/service.mjs' }] },
    ...Array.from({ length: 8 }, () => ({ type: 'webSearch', query: 'PRIVATE_QUERY', results: ['PRIVATE_RESULTS'] })),
    { type: 'subAgentActivity', kind: 'started', agentThreadId: 'PRIVATE_ID', agentPath: 'PRIVATE_PATH' },
    { type: 'subAgentActivity', kind: 'interrupted' },
    { type: 'subAgentActivity', kind: 'PRIVATE_KIND' },
    answer('done')]);
  const entry = { ...source, itemsView: 'summary' };
  const projected = await readHandoffTurn(pageClient(entry, [entry.items]), 't', entry);
  for (const row of [source, projected]) {
    const summary = extractTurnConversationSummary(row);
    assert.match(summary.toolText, /verify.*exit=1.*service.mjs.*网页搜索 × 8.*子代理启动.*子代理中断/);
    assert.doesNotMatch(summary.toolText, /PRIVATE/);
    assert.ok(summary.toolText.length <= 320);
  }
});

test('paginated native handoff recovers mid-turn steering from later pages only for the selected window', async t => {
  const b = await setup(t);
  const t1 = { ...native('n1', 1), itemsView: 'summary' };
  const t2 = { ...native('n2', 3), itemsView: 'summary' };
  const codex = pageClient(t2, [
    [user('start'), answer('long progress '.repeat(80), 'commentary'), command('build', 1)],
    [user('fix only B'), { type: 'mcpToolCall', tool: 'check', server: 'ci', result: { content: 'PRIVATE_RESULT' } }, answer('conclusion')],
  ]);
  const ledger = { ...b.defaultLedger(), agySessionId: 'sid', externalTurns: [turn('e1', 2)], lastAgySyncedTurnCount: 2 };
  const options = { threadId: 't', engine: 'agy', officialTurns: [t1, t2], ledger, codex, userPrompt: 'current' };
  const result = await b.prepareEngineHandoff(options);
  assert.equal(codex.calls.length, 2);
  assert.match(result.prompt, /start\nfix only B.*exit=1.*ci\/check.*conclusion.*current$/s);
  assert.doesNotMatch(result.prompt, /PRIVATE|long progress|done-n1|done-e1/);
  assert.equal(t2.itemsView, 'summary');
  const updated = { ...ledger, lastAgySyncedTurnCount: result.nextSyncedCount, externalTurns: [...ledger.externalTurns, turn('e2', 4)],
    handoffPositions: { agy: { ...result.position, count: result.nextSyncedCount, sessionId: 'sid', externalId: 'e2' } } };
  assert.equal((await b.prepareEngineHandoff({ ...options, ledger: updated })).prompt, 'current');
  assert.equal(codex.calls.length, 2);
});

test('malformed, empty, mismatched and looping item pages cannot acknowledge a pending sync', async t => {
  const b = await setup(t);
  const entry = { ...native('n', 1), itemsView: 'summary' };
  for (const page of [{}, { data: [] }, { data: [{ turnId: 'different', item: user('wrong') }] },
    { data: [{ item: user('echo') }], nextCursor: 'same' }]) {
    await assert.rejects(readHandoffTurn({ request: async () => page }, 't', entry), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
  }
  const codex = pageClient(entry, [[]]);
  await b.writeLedger('t', { ...b.defaultLedger(), agySessionId: 'sid', externalTurns: [turn('e', 2)] });
  await assert.rejects(b.compactThread({ threadId: 't', codex }), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
  const ledger = await b.readLedger('t');
  assert.equal(ledger.agySessionId, 'sid');
  assert.equal(ledger.compactedSummary, null);
  assert.equal(ledger.lastSyncedTurnIndex, 0);
});

test('legacy rollover restores steering on every page but only keeps recent tools for the model', async () => {
  const calls = [];
  const summaries = ['a', 'b', 'c'].map((id, i) => ({ ...native(id, i + 1), itemsView: 'summary' }));
  const complete = summaries.map(t => ({ ...t, itemsView: 'full', items: [
    t.items[0], user('direction-' + t.id), command('verify-' + t.id), t.items[1],
  ] }));
  const codex = { async request(method, params) {
    assert.equal(method, 'thread/turns/list');
    assert.equal(params.threadId, 'thread-alias');
    assert.equal(params.sortDirection, 'desc');
    assert.equal(params.itemsView, 'full');
    calls.push([params.limit, params.cursor]);
    return params.cursor ? { data: [complete[0]] } : { data: [complete[2], complete[1]], nextCursor: 'prior' };
  } };
  const recovered = await readRolloverTurns(codex, 'thread-alias', summaries, new Set(summaries.slice(1)));
  const projected = summaries.map(t => recovered.get(t));
  assert.deepEqual(calls, [[3, undefined], [1, 'prior']]);
  assert.equal(summaries[0].items.length, 2);
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_OUTPUT/);
  const summary = buildRolloverCarryoverSummary({ turns: projected });
  assert.match(summary, /direction-a.*done-a.*direction-b.*verify-b.*done-b.*direction-c.*done-c/s);
  assert.doesNotMatch(summary, /verify-a/);
});

test('rollover retains all earlier dialogue even outside six recent turns and bounds page size', async () => {
  const index = Array.from({ length: 13 }, (_, i) => native(String(i), i + 1));
  const limits = [];
  const codex = { async request(method, params) {
    assert.equal(method, 'thread/turns/list');
    const offset = Number(params.cursor || 0);
    limits.push(params.limit);
    const end = offset + params.limit;
    const data = index.toReversed().slice(offset, end).map(t => ({ ...t, itemsView: 'full',
      items: [t.items[0], user('extra-' + t.id), command('check'), t.items[1]] }));
    return { data, nextCursor: end < index.length ? String(end) : null };
  } };
  const turns = await readRolloverTurns(codex, 't', index, new Set(index.slice(-6)));
  assert.deepEqual(limits, [6, 6, 1]);
  for (const [i, t] of index.entries()) {
    const items = turns.get(t).items;
    assert.equal(items[1].content[0], 'extra-' + i);
    assert.equal(items.some(item => item.type === 'commandExecution'), i >= 7);
  }
});

test('rollover verifies all cold payloads, including older uncounted archives and hot overlap', () => {
  const old = turn('old', 1), hot = turn('hot', 2);
  const ledger = { coldTurnCount: 1, externalTurns: [hot] };
  const restore = (rows, data = ledger) => readRolloverExternalTurns({ listMetadata: () => rows }, 't', data);
  const valid = [{ id: 'old', source: old }, { id: 'hot', get source() { throw Error('superseded'); } }];
  assert.deepEqual(restore(valid), [old, hot]);
  assert.deepEqual(restore(valid, { externalTurns: [hot] }), [old, hot]);
  for (const rows of [[], [{ id: 'old', source: null }], [{ id: 'old', source: hot }],
    [{ id: 'old', get source() { throw Error('bad gzip'); } }]]) {
    assert.throws(() => restore(rows), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE', status: 503 });
  }
});

test('unsupported item RPC falls back once per delivery, even with a public thread id', async () => {
  const calls = [];
  const entries = ['a', 'b'].map((id, i) => ({ ...native(id, i + 1), itemsView: 'summary' }));
  const codex = { async request(method, params) {
    calls.push(method);
    if (method === 'thread/items/list') throw Object.assign(new Error('unsupported'), { rpc: { code: -32601 } });
    assert.deepEqual(params, { threadId: 'thread-alias', includeTurns: true });
    return { thread: { id: 'native', turns: entries.map(t => ({ ...t, itemsView: 'full', items: [
      t.items[0], command('work'), { type: 'reasoning', text: 'never capture' }, t.items[1],
    ] })) } };
  } };
  const read = createHandoffReader({ ...codex, nativeThreadId: 'native' }, 'thread-alias');
  for (const entry of entries) {
    const detail = await read(entry);
    assert.match(extractTurnConversationSummary(detail).toolText, /work.*exit=0/);
    assert.doesNotMatch(JSON.stringify(detail), /PRIVATE_OUTPUT|never capture/);
  }
  assert.deepEqual(calls, ['thread/items/list', 'thread/read']);
});

test('partial, stale, ambiguous or unavailable history blocks rollover without masking transport errors', async () => {
  const summary = { ...native('n', 1), itemsView: 'summary' };
  const full = { ...summary, itemsView: 'full' };
  for (const data of [[], [native('other', 1)], [summary], [{ ...full, items: [] }],
    [{ ...full, items: [user(''), answer('response')] }],
    [{ ...full, status: 'inProgress' }], [{ ...full, items: [user('new'), answer('')] }],
    [{ ...full, items: [user('only')] }], [{ ...full, items: [answer('only')] }],
    [{ ...full, items: [{ turnId: 'other', item: user('wrong') }, answer('final')] }], [full, full]]) {
    const codex = { async request(method) {
      if (method === 'thread/items/list') throw Object.assign(new Error('unsupported'), { code: -32601 });
      return { thread: { id: 't', turns: data } };
    } };
    await assert.rejects(readHandoffTurn(codex, 't', summary), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE', status: 503 });
  }
  for (const partial of [true, false]) {
    const calls = [];
    const codex = { async request(method, params) {
      calls.push(method);
      if (partial && !params.cursor) return { data: [user('first')], nextCursor: 'next' };
      throw Object.assign(new Error('read failed'), { rpc: { code: partial ? -32601 : -32000 } });
    } };
    await assert.rejects(readHandoffTurn(codex, 't', summary), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
    assert.deepEqual(calls, Array(partial ? 2 : 1).fill('thread/items/list'));
  }
});

test('legacy paging rejects a changed snapshot, short pages and looping cursors before archive', async () => {
  const summary = { ...native('a', 1), itemsView: 'summary' };
  const full = { ...summary, itemsView: 'full' };
  for (const pages of [
    [{ data: [full] }],
    [{ data: [], nextCursor: 'lost' }],
    [{ data: [full, full] }],
    [{ data: [full], nextCursor: 'x' }, { data: [native('b', 2)], nextCursor: 'x' }],
    [{ data: [full], nextCursor: 'x' }, { code: -32601 }],
  ]) {
    const calls = [];
    const codex = { async request(method) {
      calls.push(method);
      const page = pages.shift();
      if (page.code) throw page;
      return page;
    } };
    await assert.rejects(readRolloverTurns(codex, 't', [summary, native('b', 2)], new Set([summary])),
      { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
    assert.ok(calls.every(m => m === 'thread/turns/list'));
  }
  for (const id of ['t', 'different']) {
    const codex = { async request(method) {
      if (method === 'thread/turns/list') throw Object.assign(new Error('unsupported'), { rpc: { code: -32601 } });
      return { thread: { id, turns: [full] } };
    } };
    const read = readRolloverTurns(codex, 't', [summary], new Set([summary]));
    if (id === 't') assert.equal((await read).get(summary).itemsView, 'handoff');
    else await assert.rejects(read, { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
  }
});

test('plans, pending actions and failed work are never summarized as successful execution', async t => {
  const b = await setup(t);
  const plan = turn('plan', 1, [user('design'), { type: 'plan', text: 'propose a migration' }]);
  const waiting = turn('pending', 2, [user('check'), command('inspect', null)]);
  const error = { ...turn('error', 3), status: 'failed', error: { message: 'missing data token=FAKE_SECRET' } };
  const ledger = { ...b.defaultLedger(), externalTurns: [plan, waiting, error] };
  const { prompt } = b.buildIncrementalPromptForEngine({ ledger, engine: 'dsh' });
  assert.match(prompt, /计划：propose a migration/);
  assert.match(prompt, /退出码未知/);
  assert.match(prompt, /执行失败.*missing data/s);
  assert.doesNotMatch(prompt, /已完成操作|FAKE_SECRET/);
  const digest = buildCompactedContextSummary(ledger.externalTurns.map(t => extractTurnConversationSummary(t)));
  assert.match(digest, /propose a migration.*missing data/s);
  assert.doesNotMatch(digest, /FAKE_SECRET|已完成/);
});

test('literal delimiters survive, nested old envelopes are removed and generated examples cannot nest', async t => {
  const b = await setup(t);
  const literal = 'before ' + START + 'example' + END + ' after';
  const historic = START + '[前序轮次（由 agy 在同一工作区执行）摘要：\n助手：' + literal + ' debris]\n' + END + '\n\n';
  assert.equal(stripHandoffBlocks(historic + literal), literal);
  assert.equal(stripHandoffBlocks(START + 'example' + END), START + 'example' + END);
  await b.writeLedger('t', { ...b.defaultLedger(), externalTurns: [turn('e', 1, [user('test'), answer(literal)])] });
  const params = { input: [text('real question ' + START)] };
  const once = await b.prepareCodexTurnHandoff('t', params);
  const again = await b.prepareCodexTurnHandoff('t', once);
  assert.deepEqual(once, again);
  assert.match(once.input[0].text, /example/);
  assert.equal(stripHandoffBlocks(once.input[0].text), params.input[0].text);
  assert.equal((await b.readLedger('t')).lastSyncedTurnIndex, 0);
});


test('the native receipt covers the prepared snapshot only, including concurrent append and compact changes', async t => {
  const b = await setup(t);
  const dir = b.getStateDir();
  await b.writeLedger('t', { ...b.defaultLedger(), externalTurns: [turn('first', 1)] });
  const args = { threadId: 't', params: { input: [text('next')] } };
  await b.sendCodexTurn({ ...args, send: async p => {
    assert.match(p.input[0].text, /done-first/);
    await b.updateLedger('t', dir, l => { l.externalTurns.push(turn('second', 2)); });
  } });
  assert.equal((await b.readLedger('t')).lastSyncedTurnIndex, 1);
  await b.sendCodexTurn({ ...args, send: async p => {
    assert.doesNotMatch(p.input[0].text, /done-first/);
    assert.match(p.input[0].text, /done-second/);
    await b.updateLedger('t', dir, l => { l.pendingCodexCompactSummary = 'new summary'; });
  } });
  assert.equal((await b.readLedger('t')).pendingCodexCompactSummary, 'new summary');
});

test('pending native turns do not hide later results and are handed off once when complete', async t => {
  const b = await setup(t);
  const a = native('early', 1), c = native('late', 3);
  const e = turn('e', 2);
  const ledger = { ...b.defaultLedger(), agySessionId: 'sid', externalTurns: [e] };
  const build = (turns, l) => b.buildIncrementalPromptForEngine({ engine: 'agy', officialTurns: turns, ledger: l, userPrompt: 'now' });
  const one = build([{ ...a, status: 'inProgress' }, c], ledger);
  assert.match(one.prompt, /done-late/);
  assert.doesNotMatch(one.prompt, /done-early/);
  assert.deepEqual(one.position.pendingIds, ['early']);
  function settle(result, index) {
    const next = turn('next' + index, 3 + index);
    ledger.externalTurns.push(next);
    ledger.lastAgySyncedTurnCount = result.nextSyncedCount;
    ledger.handoffPositions.agy = { ...result.position, sessionId: 'sid', count: result.nextSyncedCount, externalId: next.id };
  }
  settle(one, 1);
  const two = build([a, c], ledger);
  assert.match(two.prompt, /done-early/);
  assert.doesNotMatch(two.prompt, /done-late/);
  settle(two, 2);
  assert.equal(build([a, c], ledger).prompt, 'now');
  assert.match(build([a, c, native('same-second', 5)], ledger).prompt, /done-same-second/);
  const legacy = { ...b.defaultLedger(), agySessionId: 'sid', externalTurns: [e], lastAgySyncedTurnCount: 1 };
  assert.match(build([native('tied', 2)], legacy).prompt, /done-tied/);
});

test('interleaved cold and native history use the same absolute boundary during return and compact', async t => {
  const b = await setup(t);
  const past = native('past', 1), cold = turn('cold', 2), hot = turn('hot', 3);
  const ledger = { ...b.defaultLedger(), externalTurns: [hot], coldTurnCount: 1, compactedAtTurnCount: 1, compactedSummary: 'before' };
  b.getColdArchive().saveTurns('t', [cold]);
  await b.writeLedger('t', ledger);
  const result = b.buildIncrementalPromptForEngine({ engine: 'dsh', ledger: await b.readLedger('t'), officialTurns: [past] });
  assert.match(result.prompt, /before.*done-cold.*done-hot/s);
  assert.doesNotMatch(result.prompt, /done-past/);
  assert.equal(result.nextSyncedCount, 4);
  const codex = { request: async method => method === 'thread/read' ? { thread: { turns: [past] } } : {} };
  await b.compactThread({ threadId: 't', codex });
  const updated = await b.readLedger('t');
  assert.equal(updated.compactedAtTurnCount, 3);
  assert.match(updated.compactedSummary, /before.*done-cold.*done-hot/s);
  assert.doesNotMatch(updated.compactedSummary, /done-past/);
  const seeded = b.buildIncrementalPromptForEngine({ engine: 'agy', ledger: updated, officialTurns: [past, native('later', 3)] });
  assert.match(seeded.prompt, /done-later/);
  assert.equal(seeded.prompt.split('done-cold').length, 2);
});

test('a missing cold page does not start a partial native send or discard pending history', async t => {
  const b = await setup(t);
  await b.writeLedger('t', { ...b.defaultLedger(), externalTurns: [turn('hot', 2)], coldTurnCount: 1, pendingCodexCompactSummary: 'seed' });
  let deliveries = 0;
  const send = async p => { deliveries++; return p.input[0].text; };
  const options = { threadId: 't', params: { input: [text('verify')] }, send };
  await assert.rejects(b.sendCodexTurn(options), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
  assert.equal(deliveries, 0);
  const before = await b.readLedger('t');
  assert.equal(before.lastSyncedTurnIndex, 0);
  assert.equal(before.pendingCodexCompactSummary, 'seed');
  b.getColdArchive().saveTurns('t', [turn('cold', 1)]);
  assert.match(await b.sendCodexTurn(options), /seed.*done-cold.*done-hot/s);
  assert.equal(await b.sendCodexTurn(options), 'verify');
  assert.equal((await b.readLedger('t')).lastSyncedTurnIndex, 2);
});

test('cold metadata is merged lazily and a corrupt requested payload stops delivery', async t => {
  const b = await setup(t);
  const archive = b.getColdArchive();
  const rows = Array.from({ length: 50 }, (_, i) => turn('c' + i, i + 1, [user('x'.repeat(600)), answer('y'.repeat(900))]));
  archive.saveTurns('t', rows);
  const get = archive.getTurn.bind(archive);
  let reads = 0;
  archive.getTurn = (...args) => { reads++; return get(...args); };
  const ledger = { ...b.defaultLedger(), coldTurnCount: 50, externalTurns: [] };
  const options = { threadId: 't', engine: 'dsh', ledger };
  const result = await b.prepareEngineHandoff(options);
  assert.ok(reads > 0 && reads < 20);
  assert.ok(result.prompt.length < 14600);
  archive.getTurn = () => null;
  await assert.rejects(b.prepareEngineHandoff(options), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
});

test('rollover prioritizes latest user and final with small budgets and strips transport data', () => {
  const rows = Array.from({ length: 6 }, (_, i) => turn('e' + i, i + 1, [
    user('task' + i + 'a'.repeat(380)), user('update-' + i), command('test' + i, 1),
    answer('progress'.repeat(120), 'commentary'), answer('PASS-' + i + 'b'.repeat(580) + ' TOKEN=DEMO_SECRET'),
  ]));
  for (const maxChars of [1200, 6000]) {
    const summary = buildRolloverCarryoverSummary({ turns: rows, existingSummary: 'z'.repeat(5000), maxChars });
    assert.ok(summary.length <= maxChars);
    assert.match(summary, /update-5.*test5.*exit=1.*PASS-5/s);
    assert.doesNotMatch(summary, /DEMO_SECRET|progress/);
  }
});

test('a local board command leaves the pending handoff for a real external turn', async t => {
  const b = await setup(t, { fakeCli: true });
  const entry = { ...native('n1', 2), itemsView: 'summary' };
  const codex = pageClient(entry, [[user('start'), command('lint', 2)], [user('steer'), answer('last answer')]]);
  await b.writeLedger('t', {
    ...b.defaultLedger(), agySessionId: 'sid', lastAgySyncedTurnCount: 1,
    externalTurns: [turn('old', 1)], compactedSummary: 'seed',
  });
  const run = async prompt => {
    await b.startExternalTurn({
      threadId: 't', codex, suppressRawMemorySpool: true,
      params: { model: 'agy/gemini-4-hydrogen', input: [text(prompt)] },
    });
    const until = Date.now() + 5000;
    while (b.activeTurn('t') && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    const ledger = await b.readLedger('t');
    assert.equal(ledger.externalTurns.at(-1).status, 'completed');
    return ledger;
  };
  const board = await run('/swarm board');
  assert.equal(board.lastAgySyncedTurnCount, 1);
  assert.equal(codex.calls.length, 0);
  const delivered = await run('continue');
  assert.equal(codex.calls.length, 2);
  const reply = delivered.externalTurns.at(-1).items.findLast(i => i.type === 'agentMessage')?.text;
  assert.match(reply, /seed.*start.*steer.*lint.*exit=2.*last answer.*continue/s);
  assert.doesNotMatch(reply, /swarm board/);
  assert.equal(delivered.handoffPositions.agy.nativeId, 'n1');
  assert.equal(delivered.handoffPositions.agy.sessionId, 'sid');
  const next = await run('next request');
  assert.equal(codex.calls.length, 2);
  assert.doesNotMatch(next.externalTurns.at(-1).items.findLast(i => i.type === 'agentMessage')?.text, /last answer/);
});

test('a committed hot checkpoint does not read the cold archive or project prior pages', async t => {
  const b = await setup(t);
  const ledger = {
    ...b.defaultLedger(), agySessionId: 's', coldTurnCount: 1250,
    externalTurns: [turn('recent', 2)], lastAgySyncedTurnCount: 1252,
    handoffPositions: { agy: { nativeId: 'old', externalId: 'recent', count: 1252, sessionId: 's' } },
  };
  b.getColdArchive = () => { throw Error('archive should stay closed'); };
  const opts = {
    ledger, threadId: 't', engine: 'agy', userPrompt: 'now',
    officialTurns: [{ ...native('old', 1), itemsView: 'summary' }],
    codex: { request: async () => { throw Error('unexpected item read'); } },
  };
  const same = await b.prepareEngineHandoff(opts);
  assert.equal(same.prompt, 'now');
  assert.equal(same.nextSyncedCount, 1253);
  const next = await b.prepareEngineHandoff({ ...opts, officialTurns: [...opts.officialTurns, native('new', 2)] });
  assert.match(next.prompt, /done-new/);
  assert.equal(next.nextSyncedCount, 1254);
});

test('long commands leave space for the most recent edited path and strip credential arguments before slicing', () => {
  const summary = extractTurnConversationSummary(turn('e', 1, [
    user('inspect'),
    command('verify UPSTREAM_API_KEY="SENSITIVE alpha" ' + 'a'.repeat(155), 1),
    { type: 'fileChange', changes: [{ path: 'source/' + 'b'.repeat(125) + '/patch.mjs' }] },
    command('verify --token SENSITIVE ' + Object.assign(new URL('https://example.test'), { username: 'user', password: 'SENSITIVE' }).href + ' ' + 'q'.repeat(160)),
    answer('done'),
  ]));
  assert.ok(summary.toolText.length <= 320);
  assert.doesNotMatch(summary.toolText, /SENSITIVE/);
  assert.match(summary.toolText, /exit=1.*patch\.mjs.*exit=0/);
});

test('a page that loses the final answer cannot silently replace a known native summary', async () => {
  const t = { ...native('n', 1), itemsView: 'summary' };
  const codex = pageClient(t, [[user('start'), answer('only progress', 'commentary')]]);
  await assert.rejects(readHandoffTurn(codex, 't', t), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE' });
});

test('PascalCase tool items, consecutive/mid-snippet handoff envelopes, and pending plans on long replies are preserved', async () => {
  const pascalTurn = {
    id: 'p1', status: 'completed', model: 'gpt-6', itemsView: 'summary',
    planChecklist: [{ step: '重启服务并复验线上健康', status: 'pending' }],
    items: [
      { type: 'UserMessage', content: [text('fix handoff')] },
      { type: 'CommandExecution', command: 'npm test', exitCode: 1 },
      { type: 'FileChange', changes: [{ path: 'src/handoff-context.mjs' }] },
      { type: 'AgentMessage', phase: 'final_answer', text: '结论开头。' + 'x'.repeat(1200) + '结论结尾。' },
    ],
  };
  const projected = await readHandoffTurn(pageClient(pascalTurn, [pascalTurn.items]), 't', pascalTurn);
  const summary = extractTurnConversationSummary(projected);
  assert.match(summary.toolText, /npm test \(exit=1\)/);
  assert.match(summary.toolText, /src\/handoff-context\.mjs/);
  assert.ok(summary.agentText.length <= 900);
  assert.match(summary.agentText, /结论开头/);
  assert.match(summary.agentText, /结论结尾/);
  assert.match(summary.agentText, /未完成计划：重启服务并复验线上健康/);

  const block1 = START + '[前序轮次（由 agy 在同一工作区执行）摘要：\n用户：a\n助手：b]\n' + END + '\n\n';
  const block2 = START + '[前序轮次（由 dsh 在同一工作区执行）摘要：\n用户：c\n助手：d]\n' + END + '\n\n';
  assert.equal(stripHandoffBlocks(block1 + block2 + '真实提问'), '真实提问');
  assert.equal(stripHandoffSnippet('...前文 ' + block1 + '真实命中'), '...前文 真实命中');
  assert.equal(stripHandoffSnippet('用户引用 ' + START + 'literal' + END), '用户引用 ' + START + 'literal' + END);
});
