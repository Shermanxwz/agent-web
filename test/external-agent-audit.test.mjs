import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, mkdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { SharedMcpRelay } from '../src/shared-mcp.mjs';

async function setup(t, script = '') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agent-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'agent');
  await writeFile(binary, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const messages = [];
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: binary },
    publishNotification: message => messages.push(structuredClone(message)) });
  t.after(() => { for (const run of bridge.activeRuns.values()) run.child?.kill('SIGKILL'); });
  const codex = { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) };
  const start = (params = {}, extra = {}) => bridge.startExternalTurn({ threadId: 't', codex,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'hello' }], ...params }, ...extra });
  return { dir, bridge, messages, start, codex };
}
async function until(predicate) {
  for (let i = 0; i < 300; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Timed out');
}

test('conversation metadata never waits for AGY cloud discovery and legacy history stays pageable', async t => {
  const {bridge,dir}=await setup(t);
  const ledger=bridge.defaultLedger();ledger.lastModel='agy/gemini-4-argon';
  ledger.lastTokenUsage={model:ledger.lastModel,modelContextWindow:1048576,last:{inputTokens:100},estimated:false};
  await bridge.writeLedger('t',ledger);
  let release;const stalled=new Promise(resolve=>{release=resolve});
  bridge.ensureOfficialAgyModelCatalog=()=>stalled;
  t.after(()=>release(null));
  const result=await Promise.race([
    bridge.augmentThreadReadResult('t',{thread:{id:'t',historyMode:'legacy'}},false,dir),
    new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('history blocked on cloud catalog')),500);timer.unref()})
  ]);
  assert.equal(result.thread.cwebHistoryPaging,true);
  assert.equal(result.thread.tokenUsage.modelContextWindow,1048576);
});

test('historical cache counters retain their measured model after switching external models', async t => {
  const { bridge, dir } = await setup(t);
  bridge.ensureOfficialAgyModelCatalog = async () => null;
  bridge.resolveOfficialAgyContextWindow = bridge.resolveDshContextWindow = bridge.resolveCustomContextWindow = () => 262144;
  for (const engine of ['agy', 'dsh', 'custom']) {
    const ledger = bridge.defaultLedger();
    ledger.lastModel = `${engine}/test/selected`;
    ledger.lastTokenUsage = { engine, model: `${engine}/test/measured`, modelContextWindow: 131072, estimated: false,
      last: { inputTokens: 100, cachedInputTokens: 80 } };
    await bridge.writeLedger('t', ledger);
    const result = await bridge.augmentThreadReadResult('t', { thread: { id: 't' } }, false, dir);
    const usage = result.thread.tokenUsage;
    assert.equal(usage.model, ledger.lastTokenUsage.model, 'old counts must remain bound to the measured model');
    assert.equal(usage.reportedModel, ledger.lastTokenUsage.model, 'cache statistics must follow the measured model');
    assert.equal(usage.last.cachedInputTokens, 80);
    assert.equal(usage.modelContextWindow, 131072, 'a model switch must not relabel the measured window');
    ledger.lastTokenUsage.reportedModel = `${engine}/test/original`;
    await bridge.writeLedger('t', ledger);
    const reread = await bridge.augmentThreadReadResult('t', { thread: { id: 't' } }, false, dir);
    assert.equal(reread.thread.tokenUsage.reportedModel, ledger.lastTokenUsage.reportedModel);
    if (engine === 'agy') {
      ledger.agySessionId = 'native-session';
      bridge.readAgyTranscriptUsage = async () => ({ hasSteps: true, cumulativeTokens: 100,
        activeWindowStep: { usage: ledger.lastTokenUsage.last } });
      await bridge.writeLedger('t', ledger);
      const transcript = await bridge.augmentThreadReadResult('t', { thread: { id: 't' } }, false, dir);
      assert.equal(transcript.thread.tokenUsage.reportedModel, ledger.lastTokenUsage.reportedModel);
    }
  }
});

test('failed native AGY compaction preserves the session instead of silently replacing it with a Web excerpt', async t => {
  const {bridge,dir,messages,codex}=await setup(t,`console.log(JSON.stringify({type:'result',finished_reason:'error'}));`);
  bridge.isAgyAuthenticated=()=>true;
  const ledger=bridge.defaultLedger();ledger.lastModel='agy/gemini-4-argon';ledger.agySessionId='keep-session';
  ledger.externalTurns=[{id:'previous',engine:'agy',model:ledger.lastModel,status:'completed',items:[{id:'tool',type:'commandExecution',aggregatedOutput:'keep original'}]}];
  await bridge.writeLedger('t',ledger);
  await assert.rejects(bridge.compactThread({threadId:'t',params:{threadId:'t'},codex,stateDir:dir}),{code:'EXTERNAL_NATIVE_COMPACTION_FAILED'});
  const after=await bridge.readLedger('t');
  assert.equal(after.agySessionId,'keep-session');assert.equal(after.compactedSummary,null);
  assert.equal(after.externalTurns[0].items[0].aggregatedOutput,'keep original');
  assert.equal(messages.some(n=>n.method==='thread/compacted'||n.method==='item/started'),false);
});

test('paged mixed history formats only the requested external turns and preserves all pages', async t => {
  const {bridge}=await setup(t);let inspected=0;
  const externalTurns=Array.from({length:500},(_,i)=>({id:`e-${i}`,startedAt:i+1,status:'completed',
    get items(){inspected++;return [{id:`answer-${i}`,type:'agentMessage',text:`answer ${i}`}];}}));
  bridge.readLedger=async()=>({...bridge.defaultLedger(),externalTurns});
  const codex={request:async()=>({data:[],nextCursor:null})};
  let cursor;const ids=[];
  do{
    inspected=0;
    const page=await bridge.listMergedTurns({threadId:'t',params:{threadId:'t',limit:10,cursor,itemsView:'summary'},codex});
    ids.push(...page.data.map(turn=>turn.id));cursor=page.nextCursor;
    assert.ok(inspected<=40,`visited ${inspected} item lists for a 10-turn page`);
  }while(cursor);
  assert.equal(new Set(ids).size,500);assert.equal(ids[0],'e-499');assert.equal(ids.at(-1),'e-0');
});

test('official unmaterialized first-message response is an empty base, not a history failure', async t => {
  const { bridge } = await setup(t); const methods = [];
  const codex = { request: async (method, p) => {
    methods.push(method); assert.equal(method, 'thread/read');
    if (p.includeTurns) throw Error('thread fresh is not materialized yet; includeTurns is unavailable before first user message');
    return { thread: { id: 'fresh', cwd: '/workspace', status: { type: 'idle' }, turns: [] } };
  } };
  const thread = await bridge.readNativeContext(codex, 'fresh'); assert.deepEqual(thread.turns, []);
  assert.deepEqual(methods, ['thread/read', 'thread/read']);
});

test('external-only first conversation remains visible and searchable before native materialization', async t => {
  const { bridge } = await setup(t);
  const ledger = bridge.defaultLedger();
  ledger.externalTurns = [{ id: 'e', items: [{ id: 'answer', type: 'agentMessage', text: 'memory connected' }] }];
  await bridge.writeLedger('fresh', ledger);
  const codex = { request: async method => { throw Error(`thread fresh is not materialized yet; ${method} is unavailable before first user message`); } };
  const page = await bridge.listMergedTurns({ threadId: 'fresh', params: { threadId: 'fresh', itemsView: 'summary' }, codex });
  assert.equal(page.data[0].id, 'e'); assert.equal(page.nextCursor, null);
  const hits = await bridge.searchMergedOccurrences({ threadId: 'fresh', params: { threadId: 'fresh', searchTerm: 'memory' }, codex });
  assert.equal(hits.data[0].itemId, 'answer');
  await assert.rejects(bridge.listMergedTurns({ threadId: 'fresh', params: {}, codex: { request: async () => { throw Error('timeout'); } } }), /timeout/);
});

{
  const model = 'agy/gemini-test';
  test(`${model}: task-scoped shared MCP reaches the CLI and is revoked after completion`, async t => {
    const { bridge, dir, start, messages } = await setup(t, `(async()=>{ const r=await fetch(process.env.CWEB_SHARED_MCP_URL,{method:'POST',headers:{authorization:'Bearer '+process.env.CWEB_SHARED_MCP_LEASE},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}); const data=await r.json(); const text=JSON.stringify({tools:data.result.tools.map(t=>t.name),args:process.argv.slice(2)}); console.log(JSON.stringify({type:'result',output:text})); })();`);
    const relay = new SharedMcpRelay(); t.after(() => relay.close()); let lease;
    bridge.createSharedMcp = async ({ threadId, collectionScope }) => {
      assert.equal(threadId, 't'); assert.deepEqual(collectionScope.collection.accountApps, ['memory']);
      return lease = await relay.open({ threadId, request: async () => { throw Error('No catalog request expected'); } });
    };
    await start({ model }, { collectionScope: { collection: { id: 'c', mcpServers: [], accountApps: ['memory'] }, client: { collectionPaths: { home: dir } } } });
    await until(() => !bridge.activeRuns.size);
    const result = messages.find(m => m.method === 'turn/completed').params.turn;
    assert.equal(result.status, 'completed');
    const answer = JSON.parse(result.items.find(i => i.type === 'agentMessage').text);
    assert.deepEqual(answer.tools, ['search_tools', 'call_tool']);
    assert.ok(!answer.args.includes('--settings'), 'MCP servers are not Antigravity settings.json keys');
    const configFile = path.join(dir, '.gemini/config/mcp_config.json');
    const config = await readFile(configFile, 'utf8'); assert.ok(config.includes('cweb_chatgpt')); assert.ok(!config.includes(lease.env.CWEB_SHARED_MCP_LEASE));
    assert.equal(relay.leases.size, 0);
  });
}

test('shared MCP is revoked on interrupt and failed CLI startup', async t => {
  const { bridge, start, messages } = await setup(t, `console.log(JSON.stringify({type:'step_update',text_delta:'waiting'})); setInterval(()=>{},1000);`);
  let closed = 0;
  bridge.createSharedMcp = async () => { let done=false; return { env: { CWEB_SHARED_MCP_LEASE: 'test-only' }, close: () => { if(!done){closed++;done=true;} } }; };
  const turn = await start(); await until(() => messages.some(m => m.method === 'item/agentMessage/delta'));
  bridge.interruptTurn('t', turn.turn.id); assert.equal(closed, 1);
  await until(() => !bridge.activeRuns.size);
  bridge.createSharedMcp = async () => { await rm(bridge.env.CWEB_AGY_BIN); return { env: {}, close: () => {closed++;} }; };
  await start(); await until(() => !bridge.activeRuns.size);
  assert.equal(closed, 2); assert.equal(messages.at(-1).params.turn.status, 'failed');
});

test('mixed history pages preserve requested views, all records and upstream errors without scanning full work', async t => {
  const { bridge } = await setup(t);
  const official = Array.from({ length: 2605 }, (_, i) => ({ id: `n${i}`, startedAt: i * 2 + 1, items: [] }));
  const ledger = bridge.defaultLedger();
  ledger.externalTurns = [2, 2500, 5208].map(n => ({ id: `e${n}`, startedAt: n, items: [], status: 'completed' }));
  await bridge.writeLedger('t', ledger);
  for (const direction of ['asc', 'desc']) {
    const calls = [];
    const codex = { request: async (method, p) => {
      calls.push(p); assert.equal(method, 'thread/turns/list'); assert.equal(p.itemsView, 'summary'); assert.ok(p.limit <= 100);
      const rows = direction === 'asc' ? official : official.slice().reverse();
      const offset = p.cursor ? Number(p.cursor) : 0;
      return { data: rows.slice(offset, offset + p.limit), nextCursor: offset + p.limit < rows.length ? String(offset + p.limit) : null };
    } };
    const all = []; let cursor;
    do {
      const page = await bridge.listMergedTurns({ threadId: 't', params: { threadId: 't', itemsView: 'summary', sortDirection: direction, limit: 37, cursor }, codex });
      assert.ok(page.data.length <= 37); all.push(...page.data); cursor = page.nextCursor;
      if (all.length === 37) assert.equal(calls.length, 1, 'first page never scans the full native history');
    } while (cursor);
    assert.equal(all.length, 2608); assert.equal(new Set(all.map(turn => turn.id)).size, all.length);
    const stamps = all.map(turn => turn.startedAt); assert.deepEqual(stamps, stamps.slice().sort((a, b) => direction === 'asc' ? a - b : b - a));
  }
  await assert.rejects(bridge.listMergedTurns({ threadId: 't', params: {}, codex: { request: async () => { throw Error('upstream timeout'); } } }), /upstream timeout/);
});

test('search continues native cursor before external hits without dropping either page', async t => {
  const { bridge } = await setup(t); const ledger = bridge.defaultLedger();
  ledger.externalTurns = [{ id: 'e', items: [{ id: 'ea', type: 'agentMessage', text: 'needle external' }] }];
  await bridge.writeLedger('t', ledger);
  const codex = { request: async (_, p) => p.cursor ? { data: [{ itemId: 'b', snippet: 'needle b' }], nextCursor: null } : { data: [{ itemId: 'a', snippet: 'needle a' }], nextCursor: 'native-2' } };
  const ids = []; let cursor;
  do { const page = await bridge.searchMergedOccurrences({ threadId: 't', params: { searchTerm: 'needle', limit: 1, cursor }, codex }); ids.push(...page.data.map(r => r.itemId)); cursor = page.nextCursor; } while (cursor);
  assert.deepEqual(ids, ['a', 'b', 'ea']);
});

test('failed native send retains handoff until the next accepted turn', async t => {
  const { bridge } = await setup(t); const ledger = bridge.defaultLedger();
  ledger.externalTurns = [{ id: 'e', model: 'dsh/test', items: [{ type: 'agentMessage', text: 'do not lose this' }] }];
  ledger.externalCollaborationMode = { mode: 'plan', settings: { model: 'agy/test' } };
  await bridge.writeLedger('t', ledger);
  const args = { threadId: 't', params: { input: [{ type: 'text', text: 'next' }] } };
  await assert.rejects(bridge.sendCodexTurn({ ...args, send: async () => { throw Error('rejected'); } }), /rejected/);
  assert.equal((await bridge.readLedger('t')).lastSyncedTurnIndex, 0);
  await bridge.sendCodexTurn({ ...args, send: async p => { assert.match(p.input[0].text, /do not lose this/); return { turn: { id: 'n' } }; } });
  assert.equal((await bridge.readLedger('t')).lastSyncedTurnIndex, 1);
  assert.equal((await bridge.readLedger('t')).externalCollaborationMode, null);
  assert.equal((await bridge.augmentThreadReadResult('t', {thread:{id:'t',collaborationMode:{mode:'default'}}}, false)).thread.collaborationMode.mode, 'default');
});

test('startup failure publishes terminal state and releases reservation', async t => {
  const { bridge, start, messages, dir } = await setup(t);
  const result = await start({ cwd: path.join(dir, 'missing') });
  await until(() => messages.some(m => m.method === 'turn/completed'));
  assert.equal(messages.at(-1).params.turn.status, 'failed');
  assert.equal(bridge.activeTurn('t'), undefined);
  assert.equal((await bridge.readLedger('t')).externalTurns[0].status, 'failed');
  assert.equal(result.turn.id, messages.at(-1).params.turn.id);
});

test('concurrent starts are rejected before async preparation; old/scope-mismatched interrupts do not kill current work', async t => {
  const { bridge, start, messages, dir } = await setup(t, `console.log(JSON.stringify({type:'step_update',text_delta:'running'})); setInterval(()=>{},1000);`);
  const pending = start();
  await assert.rejects(start(), { code: 'EXTERNAL_AGENT_BUSY' });
  const result = await pending;
  await until(() => messages.some(m => m.method === 'item/agentMessage/delta'));
  assert.equal(bridge.interruptTurn('t', 'old-turn'), null);
  assert.equal(bridge.interruptTurn('t', result.turn.id, path.join(dir, 'other-scope')), null);
  const page = await bridge.listMergedItems({ threadId: 't', params: { turnId: result.turn.id } });
  assert.equal(page.data.at(-1).item.text, 'running', 'reload sees current output before process exits');
  const snapshot = await bridge.augmentThreadReadResult('t', { thread: { id: 't', status: { type: 'idle' } } }, false);
  assert.equal(snapshot.thread.status.type, 'active');
  bridge.interruptTurn('t', result.turn.id);
  await until(() => messages.some(m => m.method === 'turn/completed'));
  assert.equal(messages.at(-1).params.turn.status, 'interrupted');
});

test('split UTF-8 streaming and completed snapshots never duplicate first/final text', async t => {
  const script = `const line=Buffer.from(JSON.stringify({type:'step_update',text_delta:'你好🙂'})+'\\n'); const split=line.indexOf(Buffer.from('你'))+1; process.stdout.write(line.subarray(0,split)); setTimeout(()=>{process.stdout.write(line.subarray(split)); console.log(JSON.stringify({type:'result',output:'你好🙂！'}));},20);`;
  const { start, messages } = await setup(t, script); await start();
  await until(() => messages.some(m => m.method === 'turn/completed'));
  let text = '';
  for (const m of messages) {
    if (m.params.item?.type === 'agentMessage') text = m.params.item.text;
    if (m.method === 'item/agentMessage/delta') text += m.params.delta;
    assert.ok(!text.includes('�')); assert.ok('你好🙂！'.startsWith(text));
  }
  assert.equal(text, '你好🙂！');
});

test('native-only compaction is passed through, including failure, without synthetic success', async t => {
  const { bridge, messages } = await setup(t);
  await assert.rejects(bridge.compactThread({ threadId: 't', params: { threadId: 't' }, codex: { request: async method => { assert.equal(method, 'thread/compact/start'); throw Error('compact failed'); } } }), /compact failed/);
  assert.equal(messages.length, 0);
});

test('restart recovers stranded external status; a fresh CLI session receives previous turns and full user input', async t => {
  const { bridge } = await setup(t); const ledger = bridge.defaultLedger();
  ledger.externalTurns = [{ id: 'e', status: 'inProgress', model: 'agy/test', items: [{ type: 'agentMessage', text: 'previous work' }] }];
  ledger.lastAgySyncedTurnCount = 1; await bridge.writeLedger('t', ledger);
  const restored = await bridge.readLedger('t'); assert.equal(restored.externalTurns[0].status, 'interrupted');
  const input = '很长的消息'.repeat(6000); const value = bridge.buildIncrementalPromptForEngine({ engine: 'agy', ledger: restored, userPrompt: input });
  assert.match(value.prompt, /previous work/); assert.ok(value.prompt.endsWith(input));
});

test('external capabilities never advertise Codex-only MCP as mounted', async t => {
  const { bridge, dir } = await setup(t);
  const caps = await bridge.getPlatformCapabilities({ codexHome: path.join(dir, '.codex') });
  assert.deepEqual(caps.agy.mcp, []);
});

test('settings boot does not delete pending sends on an unrelated 15-second timer', async () => {
  const source = await readFile(new URL('../public/context-preferences.js', import.meta.url), 'utf8');
  assert.ok(!source.includes('cweb_pending_submission_v1'));
});

test('cweb_chatgpt UI badges are driven by live /api/mcp/chatgpt/status without frontend connector rules', async () => {
  const source = await readFile(new URL('../public/context-preferences.js', import.meta.url), 'utf8');
  assert.ok(!source.includes('asdk_app_'));
  assert.doesNotMatch(source, /connector_[a-f0-9]{32}/i);
  assert.ok(source.includes('/api/mcp/chatgpt/status'));
  assert.match(source, /function loadCwebChatgptStatus\(/);
  assert.match(source, /function syncCwebSharedAppBadges\(/);
  assert.match(source, /\.capability-state\.ready/);
});

test('capability drawer wraps chips flush-left, avoids hardcoded platform/count labels, and routes shared sub-MCPs accurately', async () => {
  const [css, js, bridgeSrc] = await Promise.all([
    readFile(new URL('../public/product.css', import.meta.url), 'utf8'),
    readFile(new URL('../public/context-preferences.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/external-agent-bridge.mjs', import.meta.url), 'utf8'),
  ]);
  assert.match(js, /function ensureCapabilityTitleSpan\(/);
  assert.match(js, /capability-title-text/);
  assert.match(js, /function renderDynamicPlatformTabs\(/);
  assert.match(js, /function rowMatchesPlatform\(/);
  assert.ok(!js.includes("sub.direct?'agy':'codex'"), 'shared direct sub-MCPs must never be mislabeled as agy');
  assert.ok(!js.includes('四平台全部'), 'platform count summary must be computed dynamically');
  assert.ok(!bridgeSrc.includes('8 个自研与外部 MCP'), 'backend must not hardcode sub-MCP counts or Gmail/Outlook names');
  assert.match(css, /\.capability-row-name\s*\{[\s\S]*flex-wrap:\s*wrap/);
  assert.match(css, /\.capability-chip\s*\{/);
});

test('external model preferences persist independently of native model configuration', async () => {
  const { readExternalModelChoice, saveExternalModelChoice } = await import('../public/external-model-settings.js');
  const entries = new Map(); const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key) };
  for (const m of ['agy/model', 'dsh/deepseek-reasoner', 'custom/gateway/gemini-4-carbon']) {
    assert.equal(saveExternalModelChoice(storage, m, 'high'), true);
    assert.deepEqual(readExternalModelChoice(storage), { model: m, effort: 'high' });
  }
  assert.equal(saveExternalModelChoice(storage, 'gpt-native', 'high'), false);
  assert.equal(readExternalModelChoice(storage), null);
});

test('live checkpoints preserve partial output and session id before a crash', async t => {
  const { bridge, dir, start, messages } = await setup(t, `console.log(JSON.stringify({type:'init',conversation_id:'resume-me'})); console.log(JSON.stringify({type:'step_update',text_delta:'saved progress'})); setInterval(()=>{},1000);`);
  const result = await start();
  await until(async () => {
    const saved = JSON.parse(await readFile(bridge.ledgerPath('t'), 'utf8'));
    return saved.agySessionId === 'resume-me' && saved.externalTurns[0].items.some(i => i.text === 'saved progress');
  });
  const recovered = new ExternalAgentBridge({ getStateDir: () => dir });
  const saved = await recovered.readLedger('t');
  assert.equal(saved.agySessionId, 'resume-me'); assert.equal(saved.externalTurns[0].status, 'interrupted');
  bridge.interruptTurn('t', result.turn.id); await until(() => messages.some(m => m.method === 'turn/completed'));
});

test('Antigravity supports official --mode plan with read-only SharedMcp', async t => {
  let lastSharedMcpOpts = null;
  const { bridge, dir, messages } = await setup(t, `console.log(JSON.stringify({type:'result',output:JSON.stringify(process.argv.slice(2))}));`);
  bridge.createSharedMcp = async (opts) => {
    lastSharedMcpOpts = opts;
    return { env: {}, close() {} };
  };
  const codex = { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) };
  await bridge.startExternalTurn({
    threadId: 't',
    params: { threadId: 't', model: 'agy/gemini-4-argon', effort: 'medium', collaborationMode: { mode: 'plan' }, input: [{ type: 'text', text: 'plan agy' }] },
    codex,
    stateDir: dir,
    autonomous: true,
  });
  await until(() => messages.some(m => m.method === 'turn/completed'));
  assert.equal(lastSharedMcpOpts?.readOnly, true);
  const final = messages.find(m => m.method === 'turn/completed').params.turn;
  const args = JSON.parse(final.items.find(i => i.type === 'agentMessage').text);
  assert.equal(args[args.indexOf('--mode') + 1], 'plan');
  assert.equal(args[args.indexOf('--effort') + 1], 'medium');
  assert.equal(args.includes('--dangerously-skip-permissions'), true, 'Full access stays active alongside --mode plan');
  const page = await bridge.listMergedTurns({ threadId: 't', params: { itemsView: 'summary' }, codex: { request: async () => ({ data: [], nextCursor: null }) } });
  assert.equal(page.data[0].effort, 'medium');

  messages.length = 0;
  await bridge.startExternalTurn({
    threadId: 't',
    params: { threadId: 't', model: 'agy/gemini-4-argon', effort: 'medium', collaborationMode: { mode: 'plan' }, input: [{ type: 'text', text: 'manual plan agy' }] },
    codex,
    stateDir: dir,
    autonomous: false,
  });
  await until(() => messages.some(m => m.method === 'turn/completed'));
  assert.equal(lastSharedMcpOpts?.readOnly, true);
  const manualArgs = JSON.parse(messages.find(m => m.method === 'turn/completed').params.turn.items.find(i => i.type === 'agentMessage').text);
  assert.equal(manualArgs[manualArgs.indexOf('--mode') + 1], 'plan');
  assert.equal(manualArgs.includes('--dangerously-skip-permissions'), false, 'Manual mode must not bypass permissions in plan mode');

  messages.length = 0;
  await bridge.startExternalTurn({
    threadId: 't',
    params: { threadId: 't', model: 'agy/gemini-4-argon', effort: 'medium', sandboxPolicy: { type: 'readOnly' }, collaborationMode: { mode: 'plan' }, input: [{ type: 'text', text: 'readonly plan agy' }] },
    codex,
    stateDir: dir,
    autonomous: true,
  });
  await until(() => messages.some(m => m.method === 'turn/completed'));
  const readOnlyArgs = JSON.parse(messages.find(m => m.method === 'turn/completed').params.turn.items.find(i => i.type === 'agentMessage').text);
  assert.equal(readOnlyArgs.includes('--sandbox'), true, 'readOnly sandbox must force --sandbox');
  assert.equal(readOnlyArgs.includes('--dangerously-skip-permissions'), false, 'readOnly sandbox must override Full access');
  assert.equal(bridge.activeTurn('t', dir), undefined);
});

test('Antigravity forwards official stdout usage without fake contextWindow, classifies tools cleanly, and supports official /compact + compaction_info', async t => {
  const { bridge, dir, messages } = await setup(t, `
    const args = process.argv.slice(2);
    const pIdx = args.indexOf('-p');
    const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
    if (prompt === '/compact') {
      console.log(JSON.stringify({type:'step_update',step_index:1,state:'STATE_DONE',compaction_info:{compacted_at_step_indices:[1,2]}}));
      console.log(JSON.stringify({type:'result',conversation_id:'agy-u1',output:'Compacted conversation'}));
      process.exit(0);
    }
    console.log(JSON.stringify({type:'init',conversation_id:'agy-u1'}));
    console.log(JSON.stringify({type:'step_update',step_index:1,state:'STATE_DONE',usage:{input_tokens:2100,cache_read_tokens:40000,cache_creation_input_tokens:500,output_tokens:320,thinking_tokens:100},run_command:{submitted_command_line:'git status -sb',combined_output:{full:'## main\\n'},exit_code:0}}));
    console.log(JSON.stringify({type:'step_update',step_index:2,state:'STATE_DONE',tool_info:{name:'read_file',parameters:{Path:'/tmp/a.txt'},output:'hello'}}));
    console.log(JSON.stringify({type:'step_update',step_index:3,state:'STATE_DONE',tool_info:{name:'call_mcp_tool',parameters:{ServerName:'cweb_chatgpt',ToolName:'call_tool',Arguments:{name:'MemoryBridge__memory_status',arguments:{scope:'user'}}},output:'ok'}}));
    console.log(JSON.stringify({type:'step_update',step_index:4,state:'STATE_DONE',tool_info:{name:'edit_file',parameters:{Path:'/tmp/a.txt',Target:'old',Replacement:'new'},output:'edited'}}));
    console.log(JSON.stringify({type:'step_update',step_index:5,state:'STATE_DONE',tool_info:{name:'search_web',parameters:{query:'codex app server'},output:'results'}}));
    console.log(JSON.stringify({type:'step_update',step_index:6,state:'STATE_DONE',compaction_info:{compacted_at_step_indices:[1]},usage:{input_tokens:2800,cache_read_tokens:42000,cache_creation_input_tokens:0,output_tokens:450},text:'All checks done'}));
    console.log(JSON.stringify({type:'result',conversation_id:'agy-u1',num_turns:2,usage:{input_tokens:4900,cache_read_tokens:82000,cache_creation_input_tokens:500,output_tokens:770,total_tokens:88270},output:'All checks done'}));
  `);
  const codex = { request: async () => ({ thread: { id: 't-usage', cwd: dir, turns: [] } }) };
  await bridge.startExternalTurn({
    threadId: 't-usage',
    params: { threadId: 't-usage', model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'check usage and tools' }] },
    codex,
    stateDir: dir,
  });
  await until(() => messages.some(m => m.method === 'turn/completed'));
  const usageNotifs = messages.filter(m => m.method === 'thread/tokenUsage/updated').map(m => m.params.tokenUsage);
  assert.ok(usageNotifs.length >= 2, 'emits live step usage and final turn usage from CLI stdout');
  const finalUsage = usageNotifs.at(-1);
  assert.equal(finalUsage.estimated, false);
  assert.equal(finalUsage.modelContextWindow, null, 'external models without official window percentage must keep modelContextWindow null');
  assert.equal(finalUsage.last.inputTokens, 44_800);
  assert.equal(finalUsage.last.outputTokens, 450);
  assert.equal(finalUsage.total.totalTokens, 88_270);
  assert.ok(messages.some(m => m.method === 'thread/compacted'), 'mid-turn agy compaction_info emits thread/compacted');

  const completedItems = messages.find(m => m.method === 'turn/completed').params.turn.items;
  assert.ok(completedItems.some(i => i.type === 'contextCompaction'), 'mid-turn agy compaction_info emits contextCompaction item');
  const cmdItem = completedItems.find(i => i.type === 'commandExecution');
  assert.equal(cmdItem.command, 'git status -sb');
  assert.equal(cmdItem.aggregatedOutput, '## main\n');
  const dynRead = completedItems.find(i => i.type === 'dynamicToolCall' && i.tool === 'read_file');
  assert.equal(dynRead.namespace, 'antigravity');
  const unwrappedMcp = completedItems.find(i => i.type === 'mcpToolCall');
  assert.equal(unwrappedMcp.server, 'cweb_chatgpt');
  assert.equal(unwrappedMcp.tool, 'MemoryBridge__memory_status');
  const fileChange = completedItems.find(i => i.type === 'fileChange');
  assert.equal(fileChange.changes[0].path, '/tmp/a.txt');
  assert.match(fileChange.changes[0].diff, /\+new/);
  const webSearch = completedItems.find(i => i.type === 'webSearch');
  assert.equal(webSearch.query, 'codex app server');

  const readThread = await bridge.augmentThreadReadResult('t-usage', { thread: { id: 't-usage', preview: '', turns: [] } }, false, dir);
  assert.equal(readThread.thread.tokenUsage, undefined, 'augmentThreadReadResult does not inject windowless external tokenUsage');
  assert.equal(readThread.thread.preview, 'check usage and tools');

  // Verify manual compactThread on pure resumable agy session runs official agy -p "/compact" and preserves agySessionId
  messages.length = 0;
  await bridge.compactThread({ threadId: 't-usage', params: { threadId: 't-usage' }, codex, stateDir: dir });
  const afterOfficialCompact = await bridge.readLedger('t-usage', dir);
  assert.equal(afterOfficialCompact.agySessionId, 'agy-u1', 'official agy /compact preserves native conversation id');
  assert.ok(messages.some(m => m.method === 'item/started' && m.params?.item?.type === 'contextCompaction'));
  assert.ok(messages.some(m => m.method === 'item/completed' && m.params?.item?.type === 'contextCompaction'));
  assert.ok(messages.some(m => m.method === 'thread/compacted'));
});

test('SharedMcpRelay filters and blocks non-read-only tools when opened with readOnly=true', async () => {
  const { SharedMcpRelay, sharedToolName } = await import('../src/shared-mcp.mjs');
  const relay = new SharedMcpRelay();
  const searchToolExposed = sharedToolName('demo', 'search_docs');
  const deleteToolExposed = sharedToolName('demo', 'delete_repo');
  const lease = await relay.open({
    threadId: 't-ro',
    readOnly: true,
    policy: async () => ({}),
    writable: () => true,
    request: async (method, params) => {
      if (method === 'mcpServerStatus/list') {
        return {
          data: [{
            name: 'demo',
            authStatus: 'authenticated',
            tools: {
              search_docs: { description: 'search', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
              delete_repo: { description: 'mutate', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } },
            },
          }],
        };
      }
      if (method === 'mcpServer/tool/call') {
        return { content: [{ type: 'text', text: `called:${params.tool}` }], isError: false };
      }
      return {};
    },
  });
  try {
    const internalLease = relay.leases.get(lease.env.CWEB_SHARED_MCP_LEASE);
    const catalog = await relay.catalog(internalLease);
    assert.deepEqual([...catalog.tools.keys()], [searchToolExposed]);
    const searchRes = await relay.dispatch(internalLease, 'tools/call', {
      name: 'search_tools',
      arguments: { query: 'demo' },
    });
    assert.deepEqual(searchRes.structuredContent.tools.map(t => t.name), [searchToolExposed]);
    const okCall = await relay.dispatch(internalLease, 'tools/call', {
      name: 'call_tool',
      arguments: { name: searchToolExposed, arguments: {} },
    });
    assert.equal(okCall.content[0].text, 'called:search_docs');
    await assert.rejects(
      () => relay.dispatch(internalLease, 'tools/call', {
        name: 'call_tool',
        arguments: { name: deleteToolExposed, arguments: {} },
      }),
      /计划模式（只读）/,
    );
  } finally {
    lease.close();
    relay.close();
  }
});

test('corrupt external history is reported without overwriting the original file', async t => {
  const { bridge } = await setup(t); await mkdir(bridge.ledgerDir(), { recursive: true });
  await writeFile(bridge.ledgerPath('t'), '{partial');
  await assert.rejects(bridge.readLedger('t'), { code: 'EXTERNAL_HISTORY_UNAVAILABLE' });
  assert.equal(await readFile(bridge.ledgerPath('t'), 'utf8'), '{partial');
});


test('mixed compaction failures keep resumable sessions and do not report completion', async t => {
  const { bridge, messages } = await setup(t);
  const ledger = bridge.defaultLedger();
  ledger.agySessionId = 'resume-me';
  ledger.externalTurns = [{id:'e',items:[],status:'completed'}];
  await bridge.writeLedger('t', ledger);
  const codex = { request: async method => {
    if (method === 'thread/read') return {thread:{id:'t',turns:[{id:'n',items:[]}]}};
    throw Error('native compact failed');
  }};
  await assert.rejects(bridge.compactThread({threadId:'t',codex}), /native compact failed/);
  assert.equal((await bridge.readLedger('t')).agySessionId, 'resume-me');
  assert.equal(messages.length, 0);
});

test('failed external continuation keeps the context handoff pending', async t => {
  const { bridge, start } = await setup(t, "process.exit(1)");
  const ledger = bridge.defaultLedger(); ledger.agySessionId = 'existing';
  await bridge.writeLedger('t', ledger);
  const codex = {request: async () => ({thread:{id:'t',cwd:os.tmpdir(),turns:[{id:'n',items:[{id:'a',type:'agentMessage',text:'Pending context from Codex'}]}]}})};
  await start({}, {codex}); await until(() => !bridge.activeTurn('t'));
  const after = await bridge.readLedger('t'); assert.equal(after.lastAgySyncedTurnCount, 0);
  assert.match(bridge.buildIncrementalPromptForEngine({engine:'agy',ledger:after,officialTurns:(await codex.request()).thread.turns,userPrompt:'retry'}).prompt, /Pending context from Codex/);
});


test('native history failures do not start an external task with an empty handoff or fallback cwd', async t => {
  const {bridge,start}=await setup(t);
  await assert.rejects(start({}, {codex:{request:async()=>{throw Error('unavailable')}}}), {code:'EXTERNAL_CONTEXT_UNAVAILABLE'});
  assert.equal(bridge.activeTurn('t'),undefined);
  assert.equal((await bridge.readLedger('t')).externalTurns.length,0);
  await assert.rejects(start({}, {codex:{request:async()=>({thread:{id:'t',turns:[]}})}}),{code:'EXTERNAL_WORKSPACE_UNAVAILABLE'});
});

test('large native context uses all summary pages and detects nonadvancing cursors', async t => {
  const {bridge,dir}=await setup(t); const calls=[];
  const codex={request:async(method,p)=>{
    calls.push({method,...p});
    if(method==='thread/read') {if(p.includeTurns)throw Error('frame too large');return {thread:{id:'t',cwd:dir}};}
    return {data:[{id:p.cursor?'second':'first',items:[]}],nextCursor:p.cursor?null:'next'};
  }};
  const context=await bridge.readNativeContext(codex,'t');assert.deepEqual(context.turns.map(t=>t.id),['first','second']);assert.equal(context.cwd,dir);
  assert.ok(calls.filter(c=>c.method==='thread/turns/list').every(c=>c.itemsView==='summary'&&c.limit===100));
  await assert.rejects(bridge.readNativeContext({request:async(method,p)=>method==='thread/read'?{thread:{id:'t',historyMode:'paginated',turns:[]}}:{data:[],nextCursor:'same'}},'t'),{code:'EXTERNAL_CONTEXT_UNAVAILABLE'});
});

test('Antigravity reads official `agy models` catalog + live single-step transcript.jsonl usage without private HTTP calls or multi-step inflation', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-official-ctx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const geminiHome = path.join(dir, '.gemini');
  const agyCliDir = path.join(geminiHome, 'antigravity-cli');
  await mkdir(agyCliDir, { recursive: true });
  await writeFile(path.join(agyCliDir, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'test-agy-access-token' },
    id_token_email: 'user@example.com',
  }), { mode: 0o600 });

  const binDir = path.join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  const agyScript = path.join(binDir, 'agy');

  await writeFile(agyScript, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'login') process.exit(2);
if (args[0] === 'models') {
  console.log([
    'gemini-4-argon-high\\tGemini 4 Argon (High)',
    'gemini-3.8-flash-high\\tGemini 3.8 Flash (High)',
    'claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)',
    'claude-opus-5-5-high\\tClaude Opus 5.5 (High)',
    'gpt-oss-120b-medium\\tGPT-OSS 120B (Medium)',
  ].join('\\n'));
  process.exit(0);
}
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'agy-live-session-1';
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
const geminiHome = process.env.CWEB_GEMINI_HOME || path.join(process.env.HOME, '.gemini');
const logDir = path.join(geminiHome, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
fs.mkdirSync(logDir, { recursive: true });
const tf = path.join(logDir, 'transcript.jsonl');

console.log(JSON.stringify({ type: 'init', conversation_id: convId }));
if (prompt === '/compact') {
  fs.appendFileSync(tf, JSON.stringify({ step_index: 10, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', input_tokens: 210000, cache_read_tokens: 0, output_tokens: 4200 }) + '\\n');
  console.log(JSON.stringify({ type: 'step_update', step_index: 10, state: 'STATE_DONE', compaction_info: { compacted_at_step_indices: [1, 2, 3] } }));
  console.log(JSON.stringify({ type: 'result', conversation_id: convId, output: 'Compacted' }));
  process.exit(0);
}
if (convIdx < 0) {
  fs.appendFileSync(tf, JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 14858, cache_read_tokens: 90000, output_tokens: 500 }) + '\\n');
  console.log(JSON.stringify({ type: 'step_update', step_index: 1, state: 'STATE_DONE', tool_info: { name: 'read_file', parameters: { Path: '/tmp/x' }, output: 'ok' } }));
  setTimeout(() => {
    fs.appendFileSync(tf, JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 4858, cache_read_tokens: 204857, output_tokens: 600 }) + '\\n');
    console.log(JSON.stringify({ type: 'step_update', step_index: 2, state: 'STATE_DONE', text: 'Turn 1 answer' }));
    // Deliberately emit inflated multi-step turn sum in result.usage like real agy CLI does!
    console.log(JSON.stringify({ type: 'result', conversation_id: convId, num_turns: 1, usage: { input_tokens: 19716, cache_read_tokens: 294857, output_tokens: 1100, total_tokens: 315673 }, output: 'Turn 1 answer' }));
  }, 450);
} else {
  fs.appendFileSync(tf, JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 5000, cache_read_tokens: 205000, output_tokens: 400 }) + '\\n');
  console.log(JSON.stringify({ type: 'step_update', step_index: 3, state: 'STATE_DONE', text: 'Turn 2 answer' }));
  console.log(JSON.stringify({ type: 'result', conversation_id: convId, num_turns: 1, usage: { input_tokens: 5000, cache_read_tokens: 205000, output_tokens: 400, total_tokens: 210400 }, output: 'Turn 2 answer' }));
}
`, { mode: 0o755 });

  let fetchCalls = 0;
  const mockFetch = async (url) => {
    fetchCalls += 1;
    throw new Error(`Unexpected private HTTP call for Antigravity: ${url}`);
  };

  const messages = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    publishNotification: (msg) => messages.push(msg),
    fetchImpl: mockFetch,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_GEMINI_HOME: geminiHome,
      CWEB_AGY_BIN: agyScript,
    },
  });

  // 1. listModelsAsync populates official CLI catalog for Antigravity with zero private HTTP fetches
  const catalog = await bridge.listModelsAsync();
  assert.equal(fetchCalls, 0);
  assert.equal(catalog.find((m) => m.id === 'agy/gemini-4-argon')?.contextWindow, 1_048_576);
  assert.equal(catalog.find((m) => m.id === 'agy/claude-sonnet-5-5')?.contextWindow, 1_000_000);
  assert.equal(catalog.find((m) => m.id === 'agy/gpt-oss-120b')?.contextWindow, 131_072);

  // 2. Turn 1: live per-step transcript.jsonl updates without multi-step result.usage inflation
  const codex = { request: async () => ({ thread: { id: 't-agy-ctx', cwd: dir, turns: [] } }) };
  await bridge.startExternalTurn({
    threadId: 't-agy-ctx',
    params: { threadId: 't-agy-ctx', model: 'agy/gemini-4-argon', effort: 'high', input: [{ type: 'text', text: 'hello agy' }] },
    codex,
    stateDir: dir,
  });
  await until(() => messages.some((m) => m.method === 'turn/completed'));
  const turn1Usages = messages.filter((m) => m.method === 'thread/tokenUsage/updated').map((m) => m.params.tokenUsage);
  assert.ok(turn1Usages.some((u) => u.last.inputTokens === 104_858 && u.modelContextWindow === 1_048_576 && u.engine === 'agy'), 'emits step 1 single-step inputTokens (14858 + 90000)');
  const turn1Final = turn1Usages.at(-1);
  assert.equal(turn1Final.last.inputTokens, 209_715, 'must use step 2 single-step inputTokens (4858 + 204857), never multi-step result.usage sum (314573)');
  assert.equal(turn1Final.total.totalTokens, 105_358 + 210_315, 'cumulative total equals exact sum of steps 1 and 2');
  assert.equal(turn1Final.modelContextWindow, 1_048_576);
  assert.equal(turn1Final.estimated, false);

  // 3. Turn 2 (resumed conversation): does NOT double-count Turn 1 cumulative tokens
  messages.length = 0;
  await bridge.startExternalTurn({
    threadId: 't-agy-ctx',
    params: { threadId: 't-agy-ctx', model: 'agy/gemini-4-argon', effort: 'high', input: [{ type: 'text', text: 'turn 2' }] },
    codex,
    stateDir: dir,
  });
  await until(() => messages.some((m) => m.method === 'turn/completed'));
  const turn2Final = messages.filter((m) => m.method === 'thread/tokenUsage/updated').map((m) => m.params.tokenUsage).at(-1);
  assert.equal(turn2Final.last.inputTokens, 210_000);
  assert.equal(turn2Final.total.totalTokens, 105_358 + 210_315 + 210_400, 'resumed turn never double-counts prior transcript steps');

  // 4. Cold-boot / thread/read hydration reconstructs exact official tokenUsage from transcript.jsonl + fetchAvailableModels
  const restartedBridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    fetchImpl: mockFetch,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_GEMINI_HOME: geminiHome, CWEB_AGY_BIN: agyScript },
  });
  const hydrated = await restartedBridge.augmentThreadReadResult('t-agy-ctx', { thread: { id: 't-agy-ctx', turns: [] } }, false, dir);
  assert.equal(hydrated.thread.tokenUsage?.last?.inputTokens, 210_000);
  assert.equal(hydrated.thread.tokenUsage?.modelContextWindow, 1_048_576);
  assert.equal(hydrated.thread.tokenUsage?.engine, 'agy');

  // 5. Manual /compact ending on CHECKPOINT clears stale pre-compaction window until next step
  messages.length = 0;
  await bridge.compactThread({ threadId: 't-agy-ctx', params: { threadId: 't-agy-ctx' }, codex, stateDir: dir });
  const compactClear = messages.find((m) => m.method === 'thread/tokenUsage/updated')?.params?.tokenUsage;
  assert.equal(compactClear?.cleared, true);
  assert.equal(compactClear?.engine, 'agy');
  const afterCompactRead = await bridge.augmentThreadReadResult('t-agy-ctx', { thread: { id: 't-agy-ctx', turns: [] } }, false, dir);
  assert.equal(afterCompactRead.thread.tokenUsage, undefined, 'does not surface stale pre-compaction step after CHECKPOINT');

});

test('streaming checkpoint writes never clobber concurrent queuedPrompts on disk across refresh or devices', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-queue-checkpoint-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agyScript = path.join(dir, 'agy-stream');
  await writeFile(agyScript, `#!${process.execPath}
console.log(JSON.stringify({ type: 'init', conversation_id: 'agy-race-s1' }));
let tick = 0;
const timer = setInterval(() => {
  tick += 1;
  console.log(JSON.stringify({type:'step_update',step_type:'thinking', thinking_delta:'chunk-' + tick + '-' + 'x'.repeat(2048)}));
  if (tick >= 14) {
    clearInterval(timer);
    console.log(JSON.stringify({ type:'result', conversation_id:'agy-race-s1', output:'done-'+tick }));
  }
}, 160);
`, { mode: 0o755 });

  const messages = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: agyScript, CWEB_AGY_AUTH: '1' },
    publishNotification: (msg) => messages.push(structuredClone(msg)),
  });
  t.after(() => { for (const run of bridge.activeRuns.values()) run.child?.kill('SIGKILL'); });

  const threadId = 't-checkpoint-queue';
  // Pre-seed a realistic large ledger so readFile/writeFile have real I/O overlap with 1s checkpoints
  const seed = bridge.defaultLedger();
  seed.externalTurns = Array.from({ length: 12 }, (_, idx) => ({
    id: `turn-seed-${idx}`,
    turnId: `turn-seed-${idx}`,
    model: 'agy/gemini-4-argon',
    engine: 'agy',
    status: 'completed',
    items: [{ id: `seed-msg-${idx}`, type: 'agentMessage', text: 'history-'.repeat(4096) }],
  }));
  await bridge.writeLedger(threadId, seed, dir);

  const codex = { request: async () => ({ thread: { id: threadId, cwd: dir, turns: [] } }) };
  await bridge.startExternalTurn({
    threadId,
    params: { threadId, model: 'agy/gemini-4-argon', effort: 'high', input: [{ type: 'text', text: 'stream now' }] },
    codex,
    stateDir: dir,
  });

  // Enqueue prompts right around the 1000ms and 2000ms checkpoint windows while streaming is active
  await new Promise((r) => setTimeout(r, 985));
  await bridge.enqueuePrompt(threadId, {
    clientUserMessageId: 'q-race-1',
    text: 'Queued across checkpoint 1',
    input: [{ type: 'text', text: 'Queued across checkpoint 1' }],
    model: 'agy/gemini-4-argon',
  }, dir);
  await new Promise((r) => setTimeout(r, 1015));
  await bridge.enqueuePrompt(threadId, {
    clientUserMessageId: 'q-race-2',
    text: 'Queued across checkpoint 2',
    input: [{ type: 'text', text: 'Queued across checkpoint 2' }],
    model: 'agy/gemini-4-argon',
  }, dir);

  // Verify mid-stream thread/read, thread/list, and GET /api/external-queue equivalent all see both queued items
  const midQueue = await bridge.getQueuedPrompts(threadId, dir);
  assert.deepEqual(midQueue.map((q) => q.text), ['Queued across checkpoint 1', 'Queued across checkpoint 2']);
  const midRead = await bridge.augmentThreadReadResult(threadId, { thread: { id: threadId, turns: [] } }, false, dir);
  assert.deepEqual(midRead.thread.externalQueue.map((q) => q.text), ['Queued across checkpoint 1', 'Queued across checkpoint 2']);
  const midList = await bridge.enrichThreadListResult({ data: [{ id: threadId, preview: 'stream' }] }, {}, dir);
  assert.equal(midList.data[0].queuedCount, 2);
  const startedAt=messages.find(m=>m.method==='turn/started').params.turn.startedAt;
  assert.ok(midRead.thread.updatedAt>startedAt,'streaming work advances external recency before completion');
  assert.ok(midList.data[0].updatedAt>=midRead.thread.updatedAt);
  const persisted=JSON.parse(await readFile(bridge.ledgerPath(threadId,dir),'utf8'));
  assert.ok(persisted.externalTurns.at(-1).lastActivityAt>=startedAt,'activity survives the checkpoint');

  await until(() => messages.some((m) => m.method === 'turn/completed'));
  // Even after final turn completion ledger write, queuedPrompts remain intact on disk ready for shiftQueuedPrompt
  const afterCompleteQueue = await bridge.getQueuedPrompts(threadId, dir);
  assert.deepEqual(afterCompleteQueue.map((q) => q.text), ['Queued across checkpoint 1', 'Queued across checkpoint 2']);
  const shifted1 = await bridge.shiftQueuedPrompt(threadId, dir);
  assert.equal(shifted1.next?.text, 'Queued across checkpoint 1');
  assert.equal(shifted1.queue.length, 1);
});

test('crashed inProgress turn preserves queuedPrompts on restart, large ledgerCache stays coherent, and summary turns omit empty work bars', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-ext-crash-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir },
    publishNotification: () => {},
  });

  const threadId = 't-crash-recovery';
  const crashedLedger = bridge.defaultLedger();
  crashedLedger.externalTurns = [
    {
      id: 'turn-ext-compaction-only',
      turnId: 'turn-ext-compaction-only',
      model: 'agy/gemini-3-flash',
      engine: 'agy',
      status: 'completed',
      createdAt: 1700000010,
      items: [{ id: 'compact-1', type: 'contextCompaction', completed: true }],
    },
    {
      id: 'turn-ext-crashed',
      turnId: 'turn-ext-crashed',
      model: 'agy/gemini-3-flash',
      engine: 'agy',
      status: 'inProgress',
      createdAt: 1700000020,
      items: [
        { id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'Run task before restart' }] },
        { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'completed', aggregatedOutput: 'x'.repeat(40000) },
        { id: 'a-1', type: 'agentMessage', text: 'Partial answer before service restart' },
      ],
    },
  ];
  crashedLedger.queuedPrompts = [
    {
      id: 'q-survive-1',
      clientUserMessageId: 'q-survive-1',
      text: 'Must survive mid-turn service restart',
      input: [{ type: 'text', text: 'Must survive mid-turn service restart' }],
      model: 'agy/gemini-3-flash',
      queuedAt: 1700000025000,
    },
  ];
  await bridge.writeLedger(threadId, crashedLedger, dir);

  // Simulate fresh server boot reading ledger when no active run exists for turn-ext-crashed
  const queueAfterCrash = await bridge.getQueuedPrompts(threadId, dir);
  assert.equal(queueAfterCrash.length, 1, 'queuedPrompts must never be wiped when an inProgress turn crashed/restarted');
  assert.equal(queueAfterCrash[0].text, 'Must survive mid-turn service restart');

  const augmented = await bridge.augmentThreadReadResult(
    threadId,
    { thread: { id: threadId, cwd: dir, turns: [] } },
    true,
    dir,
  );
  assert.equal(augmented.thread.turns.at(-1).status, 'interrupted', 'orphaned inProgress turn settles to interrupted');
  assert.equal(augmented.thread.externalQueue.length, 1, 'thread/read exposes surviving externalQueue');

  const listed = await bridge.enrichThreadListResult({ data: [{ id: threadId, preview: 'restart' }] }, {}, dir);
  assert.equal(listed.data[0].queuedCount, 1, 'thread/list exposes surviving queuedCount');

  // Verify large (>32 KB) ledgerCache invalidates immediately on enqueue & shift.
  // Settling the orphaned turn may persist the ledger in the background, which
  // (correctly) drops the cache entry; wait for it, then read once more.
  await Promise.all([...bridge.writeQueues.values()]);
  await bridge.readLedger(threadId, dir);
  assert.ok(bridge.ledgerDocuments.entries.has(bridge.ledgerPath(threadId, dir)), 'ledger version is shared without strongly retaining large history');
  await bridge.enqueuePrompt(threadId, {
    clientUserMessageId: 'q-survive-2',
    text: 'Second queued prompt',
    input: [{ type: 'text', text: 'Second queued prompt' }],
    model: 'agy/gemini-3-flash',
  }, dir);
  const queueAfterSecond = await bridge.getQueuedPrompts(threadId, dir);
  assert.deepEqual(queueAfterSecond.map((q) => q.text), [
    'Must survive mid-turn service restart',
    'Second queued prompt',
  ]);
  const shifted = await bridge.shiftQueuedPrompt(threadId, dir);
  assert.equal(shifted.next?.text, 'Must survive mid-turn service restart');
  assert.deepEqual((await bridge.getQueuedPrompts(threadId, dir)).map((q) => q.text), ['Second queued prompt']);

  // Verify summary turn view marks authoritative external turns without hidden work items as 'full' while keeping work-bearing turns & official Codex summary turns as 'summary'
  const mergedSummary = await bridge.listMergedTurns({
    threadId,
    params: { threadId, limit: 10, sortDirection: 'desc', itemsView: 'summary' },
    codex: {
      request: async () => ({
        data: [
          {
            id: 'codex-summary-turn',
            status: 'completed',
            createdAt: 1700000005,
            items: [
              { id: 'cu-1', type: 'userMessage', content: [{ type: 'text', text: 'official' }] },
              { id: 'ca-1', type: 'agentMessage', text: 'official reply' },
            ],
          },
        ],
        nextCursor: null,
      }),
    },
    stateDir: dir,
  });
  const byId = new Map(mergedSummary.data.map((turn) => [turn.id, turn]));
  assert.equal(byId.get('turn-ext-compaction-only')?.itemsView, 'full', 'external compaction-only turn has no hidden work items so itemsView is full');
  assert.equal(byId.get('turn-ext-crashed')?.itemsView, 'summary', 'external turn with omitted commandExecution stays summary');
  assert.equal(byId.get('codex-summary-turn')?.itemsView, 'summary', 'official Codex turn from summary endpoint stays summary because Rust stripped work items');
});

test('transactional queue claim survives pre-commit setup failure, commits atomically with initial turn ledger write, and classifies startup recovery accurately', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-tx-queue-claim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agyScript = path.join(dir, 'agy-ok');
  const spawnMarker = path.join(dir, 'agy-spawned');
  await writeFile(agyScript, `#!${process.execPath}
if(process.argv[2] === 'models') process.exit(0);
require('node:fs').appendFileSync(${JSON.stringify(spawnMarker)}, 'spawn\\n');
console.log(JSON.stringify({ type:'init', conversation_id:'agy-tx-1' }));
console.log(JSON.stringify({ type:'result', conversation_id:'agy-tx-1', output:'Committed turn ok' }));
`, { mode: 0o755 });

  let failSharedMcp = true;
  const committedEvents = [];
  const messages = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: agyScript, CWEB_AGY_AUTH: '1' },
    publishNotification: (msg) => messages.push(msg),
    onQueueCommitted: (info) => committedEvents.push(info),
    createSharedMcp: async () => {
      if (failSharedMcp) {
        throw new Error('Simulated SIGTERM during SharedMcp pre-commit setup');
      }
      return { env: {}, close() {} };
    },
  });

  const threadId = 't-tx-claim';
  const seed = bridge.defaultLedger();
  seed.externalTurns = [{
    id: 'turn-prev-ok',
    turnId: 'turn-prev-ok',
    model: 'agy/gemini-4-argon',
    engine: 'agy',
    status: 'completed',
    items: [{ id: 'a0', type: 'agentMessage', text: 'Done' }],
  }];
  await bridge.writeLedger(threadId, seed, dir);

  await bridge.enqueuePrompt(threadId, {
    clientUserMessageId: 'q-tx-1',
    text: 'First transactional prompt',
    input: [{ type: 'text', text: 'First transactional prompt' }],
    model: 'agy/gemini-4-argon',
  }, dir);
  await bridge.enqueuePrompt(threadId, {
    clientUserMessageId: 'q-tx-2',
    text: 'Second transactional prompt',
    input: [{ type: 'text', text: 'Second transactional prompt' }],
    model: 'agy/gemini-4-argon',
  }, dir);

  // Also seed a second thread whose manual predecessor turn crashed mid-flight with a queued item
  const pausedThreadId = 't-tx-paused';
  const pausedSeed = bridge.defaultLedger();
  pausedSeed.externalTurns = [{
    id: 'turn-manual-crash',
    turnId: 'turn-manual-crash',
    model: 'agy/gemini-4-argon',
    engine: 'agy',
    status: 'inProgress',
    items: [{ id: 'u0', type: 'userMessage', content: [{ type: 'text', text: 'Manual task' }] }],
  }];
  pausedSeed.queuedPrompts = [{
    id: 'q-paused-1',
    clientUserMessageId: 'q-paused-1',
    text: 'Keep paused until user confirms',
    input: [{ type: 'text', text: 'Keep paused until user confirms' }],
    model: 'agy/gemini-4-argon',
    queuedAt: Date.now(),
  }];
  await bridge.writeLedger(pausedThreadId, pausedSeed, dir);

  // 1. Claim q-tx-1: remains on disk with dispatchingAt > 0
  const claim1 = await bridge.claimQueuedPrompt(threadId, dir);
  assert.equal(claim1.next?.id, 'q-tx-1');
  const rawDuringClaim = JSON.parse(await readFile(bridge.ledgerPath(threadId, dir), 'utf8'));
  assert.equal(rawDuringClaim.queuedPrompts.length, 2, 'claimQueuedPrompt never deletes from disk before turn commits');
  assert.ok(Number(rawDuringClaim.queuedPrompts[0].dispatchingAt) > 0);

  // 2. Pre-commit setup failure (like the 23:44:49 restart during 5s SharedMcp setup) leaves both queued items intact!
  const codex = { request: async () => ({ thread: { id: threadId, cwd: dir, turns: [] } }) };
  await assert.rejects(
    bridge.startExternalTurn({
      threadId,
      params: {
        threadId,
        clientUserMessageId: claim1.next.clientUserMessageId,
        model: 'agy/gemini-4-argon',
        input: claim1.next.input,
      },
      codex,
      stateDir: dir,
    }),
    /Simulated SIGTERM during SharedMcp pre-commit setup/,
  );
  assert.equal(committedEvents.length, 0);

  // 3. A fresh process cannot prove a persisted attempt was never accepted.
  // Both an unresolved claim and a crashed manual predecessor must stay paused.
  const bootBridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: agyScript, CWEB_AGY_AUTH: '1' },
    publishNotification: (msg) => messages.push(msg),
    onQueueCommitted: (info) => committedEvents.push(info),
  });
  const recovery = await bootBridge.recoverStartupQueues(dir);
  assert.deepEqual(recovery.autoDispatchThreadIds, []);
  assert.deepEqual([...recovery.pausedThreadIds].sort(), [threadId, pausedThreadId].sort());
  const recoveredQueue = await bootBridge.getQueuedPrompts(threadId, dir);
  assert.deepEqual(recoveredQueue.map((q) => q.id), ['q-tx-1', 'q-tx-2']);
  assert.equal(recoveredQueue[0].deliveryStatus, 'unknown');
  assert.deepEqual((await bootBridge.getQueuedPrompts(pausedThreadId, dir)).map((q) => q.id), ['q-paused-1']);
  await assert.rejects(bootBridge.claimQueuedPrompt(threadId, dir), (error) => error.status === 503 && error.code === 'QUEUE_DELIVERY_UNCONFIRMED');
  assert.equal(committedEvents.length, 0, 'an unresolved claim is never committed or resent');
  await assert.rejects(readFile(spawnMarker, 'utf8'), { code: 'ENOENT' }, 'recovery/reclaim never launches the agent');

  // 4. Keep the atomic-commit success coverage on a separate, never-attempted
  // queue. Do not clear the uncertain marker merely to make this path retryable.
  const cleanThreadId = 't-tx-clean';
  for (const index of [1, 2]) await bootBridge.enqueuePrompt(cleanThreadId, {
    clientUserMessageId: `q-clean-${index}`,
    text: `Fresh transactional prompt ${index}`,
    input: [{ type: 'text', text: `Fresh transactional prompt ${index}` }],
    model: 'agy/gemini-4-argon',
  }, dir);
  const claim2 = await bootBridge.claimQueuedPrompt(cleanThreadId, dir);
  assert.equal(claim2.next?.id, 'q-clean-1');
  await bootBridge.startExternalTurn({
    threadId: cleanThreadId,
    params: {
      threadId: cleanThreadId,
      clientUserMessageId: claim2.next.clientUserMessageId,
      model: 'agy/gemini-4-argon',
      input: claim2.next.input,
    },
    codex: { request: async () => ({ thread: { id: cleanThreadId, cwd: dir, turns: [] } }) },
    stateDir: dir,
  });
  assert.equal(committedEvents.length, 1);
  assert.equal(committedEvents[0].dispatchedId, 'q-clean-1');
  assert.deepEqual(committedEvents[0].queue.map((q) => q.id), ['q-clean-2']);
  await until(() => messages.some((m) => m.method === 'turn/completed'));
  assert.equal(await readFile(spawnMarker, 'utf8'), 'spawn\n', 'only the clean fixture launches one agent');
  assert.deepEqual((await bootBridge.getQueuedPrompts(cleanThreadId, dir)).map((q) => q.id), ['q-clean-2']);
  const stillUnconfirmed = await bootBridge.getQueuedPrompts(threadId, dir);
  assert.deepEqual(stillUnconfirmed.map((q) => q.id), ['q-tx-1', 'q-tx-2']);
  assert.equal(stillUnconfirmed[0].deliveryStatus, 'unknown', 'the old claim remains untouched after the independent success path');
});

test('prepareShutdown requeues active auto-dispatched turns and rescues cgroup child-first SIGTERM races without losing queuedPrompts', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-shutdown-requeue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const hangScript = path.join(dir, 'agy-hang');
  await writeFile(hangScript, `#!${process.execPath}
console.log(JSON.stringify({ type: 'init', conversation_id: 'agy-hang-s1' }));
setInterval(() => {}, 1000);
`, { mode: 0o755 });

  // Case A: Node receives SIGTERM and calls prepareShutdown() while auto-dispatched turn is active
  const bridgeA = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: hangScript, CWEB_AGY_AUTH: '1' },
    publishNotification: () => {},
  });
  const tidA = 't-shutdown-active';
  await bridgeA.enqueuePrompt(tidA, {
    clientUserMessageId: 'q-auto-a1',
    text: 'Auto-dispatched A1',
    input: [{ type: 'text', text: 'Auto-dispatched A1' }],
    model: 'agy/gemini-4-argon',
  }, dir);
  await bridgeA.enqueuePrompt(tidA, {
    clientUserMessageId: 'q-auto-a2',
    text: 'Waiting behind A1',
    input: [{ type: 'text', text: 'Waiting behind A1' }],
    model: 'agy/gemini-4-argon',
  }, dir);
  const claimA = await bridgeA.claimQueuedPrompt(tidA, dir);
  await bridgeA.startExternalTurn({
    threadId: tidA,
    params: { threadId: tidA, clientUserMessageId: claimA.next.clientUserMessageId, model: 'agy/gemini-4-argon', input: claimA.next.input },
    codex: { request: async () => ({ thread: { id: tidA, cwd: dir, turns: [] } }) },
    stateDir: dir,
  });
  await new Promise((r) => setTimeout(r, 80));
  await bridgeA.prepareShutdown();

  const rawAfterA = JSON.parse(await readFile(bridgeA.ledgerPath(tidA, dir), 'utf8'));
  assert.deepEqual(rawAfterA.queuedPrompts.map((q) => q.id), ['q-auto-a1', 'q-auto-a2'], 'active auto-dispatched turn is requeued at head on graceful shutdown');
  assert.equal(rawAfterA.autoResumeOnBoot, true);
  assert.equal(rawAfterA.externalTurns.length, 0, 'empty aborted auto-dispatched turn leaves no ghost turn entry');

  // Case B: Linux systemd cgroup delivers SIGTERM to child process 30ms BEFORE Node's prepareShutdown() runs
  const bridgeB = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: hangScript, CWEB_AGY_AUTH: '1' },
    publishNotification: () => {},
  });
  const tidB = 't-shutdown-cgroup-race';
  await bridgeB.enqueuePrompt(tidB, {
    clientUserMessageId: 'q-cgroup-b1',
    text: 'Auto-dispatched cgroup race B1',
    input: [{ type: 'text', text: 'Auto-dispatched cgroup race B1' }],
    model: 'agy/gemini-4-argon',
  }, dir);
  const claimB = await bridgeB.claimQueuedPrompt(tidB, dir);
  await bridgeB.startExternalTurn({
    threadId: tidB,
    params: { threadId: tidB, clientUserMessageId: claimB.next.clientUserMessageId, model: 'agy/gemini-4-argon', input: claimB.next.input },
    codex: { request: async () => ({ thread: { id: tidB, cwd: dir, turns: [] } }) },
    stateDir: dir,
  });
  await until(() => Boolean(bridgeB.activeRuns.get(bridgeB.runKey(tidB, dir))?.child));
  const recB = bridgeB.activeRuns.get(bridgeB.runKey(tidB, dir));
  recB.child.kill('SIGTERM');
  await until(() => !bridgeB.activeTurn(tidB, dir));
  // Now Node receives SIGTERM a moment later and runs prepareShutdown()
  await bridgeB.prepareShutdown();

  const bootAfterB = new ExternalAgentBridge({ getStateDir: () => dir, env: { PATH: process.env.PATH, HOME: dir } });
  const recovB = await bootAfterB.recoverStartupQueues(dir);
  assert.ok(recovB.autoDispatchThreadIds.includes(tidA));
  assert.ok(recovB.autoDispatchThreadIds.includes(tidB));
  assert.deepEqual((await bootAfterB.getQueuedPrompts(tidB, dir)).map((q) => q.id), ['q-cgroup-b1'], 'cgroup child-first SIGTERM race rescues auto-dispatched prompt');

  // Case C: Direct user-submitted active turn (no prior queuedPrompts) with partial assistant work auto-resumes on restart
  const partialScript = path.join(dir, 'agy-partial-hang');
  await writeFile(partialScript, `#!${process.execPath}
console.log(JSON.stringify({ type: 'init', conversation_id: 'agy-direct-s1' }));
console.log(JSON.stringify({ type: 'step_update', step_type: 'thinking', thinking_delta: 'Halfway done...' }));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const bridgeC = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: partialScript, CWEB_AGY_AUTH: '1' },
    publishNotification: () => {},
  });
  const tidC = 't-shutdown-direct-partial';
  await bridgeC.startExternalTurn({
    threadId: tidC,
    params: { threadId: tidC, clientUserMessageId: 'u-direct-c1', model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'Run multi-step audit' }] },
    codex: { request: async () => ({ thread: { id: tidC, cwd: dir, turns: [] } }) },
    stateDir: dir,
  });
  await until(() => (bridgeC.activeRuns.get(bridgeC.runKey(tidC, dir))?.snapshot?.items?.length || 0) >= 2);
  await bridgeC.prepareShutdown();

  const bootAfterC = new ExternalAgentBridge({ getStateDir: () => dir, env: { PATH: process.env.PATH, HOME: dir } });
  const recovC = await bootAfterC.recoverStartupQueues(dir);
  assert.ok(recovC.autoDispatchThreadIds.includes(tidC), 'direct interrupted turn with partial work is auto-dispatched on startup');
  const queueC = await bootAfterC.getQueuedPrompts(tidC, dir);
  assert.equal(queueC.length, 1);
  assert.match(queueC[0].id, /^resume-turn-ext-/);
  assert.equal(queueC[0].model, 'agy/gemini-4-argon');
});

test('getPlatformUsageSummary reads strictly official cloud quota endpoints and never fabricates non-API token ledgers', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-3plat-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const geminiHome = path.join(dir, '.gemini');
  const agyCliDir = path.join(geminiHome, 'antigravity-cli');
  await mkdir(agyCliDir, { recursive: true });
  await writeFile(path.join(agyCliDir, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'agy-tok-1' },
    id_token_email: 'dev@example.com',
  }), { mode: 0o600 });

  const agyCountFile = path.join(dir, 'agy-usage-count.txt');
  await writeFile(agyCountFile, '0');
  const resetIso = new Date(Date.now() + 7_200_000).toISOString();
  const fakeAgy = path.join(dir, 'fake-agy');
  await writeFile(fakeAgy, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'usage' && args[1] === '--json') {
  const n = Number(fs.readFileSync(${JSON.stringify(agyCountFile)}, 'utf8').trim() || '0') + 1;
  fs.writeFileSync(${JSON.stringify(agyCountFile)}, String(n));
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.88, reset_time: ${JSON.stringify(resetIso)} },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: ${JSON.stringify(resetIso)} },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 0.64, reset_time: ${JSON.stringify(resetIso)} },
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.91, reset_time: ${JSON.stringify(resetIso)} },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}
if (args[0] === '-p' && args[1] === '/credits') {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 100 } } }));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_GEMINI_HOME: geminiHome, CWEB_AGY_BIN: fakeAgy },
  });

  const first = await bridge.getPlatformUsageSummary(dir);
  assert.equal(Number(await readFile(agyCountFile, 'utf8')), 1);
  assert.ok(first.agy.windows.length >= 2);
  assert.equal(first.agy.tokenUsage, undefined, 'Google Antigravity has no official cloud token-history API so tokenUsage stays omitted');

  const forced = await bridge.getPlatformUsageSummary(dir, { force: true });
  assert.equal(Number(await readFile(agyCountFile, 'utf8')), 2, 'force: true bypasses 30s official CLI quota cache');
  assert.equal(forced.agy.tokenUsage, undefined);
});

test('Antigravity segments intermediate commentary chronologically across tools and clears recovered mid-turn step errors', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-seg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agyScript = path.join(dir, 'agy-multi-step');
  await writeFile(agyScript, `#!${process.execPath}
const emit = (obj) => console.log(JSON.stringify(obj));
emit({ conversation_id: 'conv-seg-1', type: 'thinking_delta', sequence: 1, delta: '先规划步骤' });
emit({ conversation_id: 'conv-seg-1', type: 'text_delta', sequence: 2, delta: '我先检查' });
emit({ conversation_id: 'conv-seg-1', type: 'text_delta', sequence: 3, delta: '所有仓库分支。' });
emit({ conversation_id: 'conv-seg-1', step_update: { step_index: 1, state: 'STATE_DONE', thinking: '先规划步骤', text: '我先检查所有仓库分支。' } });
emit({ conversation_id: 'conv-seg-1', step_update: { step_index: 2, state: 'STATE_ERROR', tool_info: { name: 'read_resource', parameters: { uri: 'bad://x' } }, error_message: 'resource missing' } });
emit({ conversation_id: 'conv-seg-1', step_update: { step_index: 3, state: 'STATE_DONE', thinking: '切换脚本重试', text: '首个资源不存在，改用备用脚本继续核对。' } });
emit({ conversation_id: 'conv-seg-1', step_update: { step_index: 4, state: 'STATE_DONE', run_command: { command_line: 'git branch -r', combined_output: { full: 'origin/main\\n' }, exit_code: 0 } } });
emit({ conversation_id: 'conv-seg-1', type: 'text_delta', sequence: 9, delta: '全部 28 个仓库已对齐。' });
emit({ conversation_id: 'conv-seg-1', type: 'result', finished_reason: 'stop', output: '全部 28 个仓库已对齐。' });
`, { mode: 0o755 });

  const notifications = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_GEMINI_HOME: path.join(dir, '.gemini'),
      CWEB_AGY_BIN: agyScript,
      CWEB_AGY_AUTH: '1',
    },
    publishNotification: (msg) => notifications.push(msg),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });

  await bridge.startExternalTurn({
    threadId: 't-agy-seg',
    params: {
      threadId: 't-agy-seg',
      model: 'agy/gemini-3-flash',
      input: [{ type: 'text', text: '检查分支' }],
    },
    codex: { request: async () => ({ thread: { id: 't-agy-seg', cwd: dir, turns: [] } }) },
    stateDir: dir,
  });

  await until(() => notifications.some((n) => n.method === 'turn/completed'));
  const ledger = await bridge.readLedger('t-agy-seg', dir);
  const turn = ledger.externalTurns.at(-1);
  assert.equal(turn.status, 'completed', 'recovered mid-turn tool STATE_ERROR must not fail a turn whose final result succeeded');
  assert.equal(turn.error, null);

  const typesAndTexts = turn.items.map((it) => (
    it.type === 'agentMessage'
      ? `${it.type}:${it.phase}:${it.text}`
      : `${it.type}:${it.status || 'ok'}`
  ));
  assert.deepEqual(typesAndTexts, [
    'userMessage:ok',
    'reasoning:ok',
    'agentMessage:commentary:我先检查所有仓库分支。',
    'dynamicToolCall:failed',
    'reasoning:ok',
    'agentMessage:commentary:首个资源不存在，改用备用脚本继续核对。',
    'commandExecution:completed',
    'agentMessage:final_answer:全部 28 个仓库已对齐。',
  ]);

  const deltasByItem = new Map();
  for (const n of notifications) {
    if (n.method === 'item/agentMessage/delta') {
      deltasByItem.set(n.params.itemId, (deltasByItem.get(n.params.itemId) || '') + n.params.delta);
    }
  }
  const msgItems = turn.items.filter((it) => it.type === 'agentMessage');
  assert.equal(msgItems.length, 3);
  for (const msg of msgItems) {
    assert.equal(deltasByItem.get(msg.id), msg.text, `live deltas for ${msg.id} must match stored segment text without loss or duplication`);
  }
});

test('watchdog auto-resumes hung upstream SSE streams, drains lingering post-result processes, and surfaces clean failure when retries exhaust', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-watchdog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const countFile = path.join(dir, 'invocations.json');
  await writeFile(countFile, '[]');
  const agyScript = path.join(dir, 'agy-watchdog-mock');
  await writeFile(agyScript, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('gemini-3-flash');
  process.exit(0);
}
const logPath = ${JSON.stringify(countFile)};
const mode = process.env.MOCK_WATCHDOG_MODE || 'recover';
const calls = JSON.parse(fs.readFileSync(logPath, 'utf8'));
calls.push(args);
fs.writeFileSync(logPath, JSON.stringify(calls));

const emit = (obj) => console.log(JSON.stringify(obj));
if (mode === 'post_result_hang') {
  emit({ conversation_id: 'conv-post-1', type: 'result', finished_reason: 'stop', output: '已完成，但子进程未退出' });
  setInterval(() => {}, 10000);
} else if (mode === 'recover') {
  if (calls.length === 1) {
    emit({ conversation_id: 'conv-hang-1', step_update: { step_index: 1, state: 'STATE_DONE', text: '正在执行第一阶段检查…' } });
    emit({ conversation_id: 'conv-hang-1', step_update: { step_index: 2, state: 'STATE_DONE', run_command: { command_line: 'echo ok', combined_output: { full: 'ok\\n' }, exit_code: 0 } } });
    setInterval(() => {}, 10000);
  } else {
    emit({ conversation_id: 'conv-hang-1', type: 'result', finished_reason: 'stop', output: '自动重连后已完成全部检查。' });
  }
} else if (mode === 'exhaust') {
  emit({ conversation_id: 'conv-exhaust-1', step_update: { step_index: 1, state: 'STATE_DONE', text: '卡死前的前序进度提示' } });
  setInterval(() => {}, 10000);
}
`, { mode: 0o755 });

  // 1. Post-result lingering child is reaped cleanly as completed without shutdown requeue
  {
    const notes = [];
    const bridge = new ExternalAgentBridge({
      getStateDir: () => dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CWEB_GEMINI_HOME: path.join(dir, '.gemini'),
        CWEB_AGY_BIN: agyScript,
        CWEB_AGY_AUTH: '1',
        MOCK_WATCHDOG_MODE: 'post_result_hang',
        CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '120',
      },
      publishNotification: (m) => notes.push(m),
      createSharedMcp: async () => ({ env: {}, close() {} }),
    });
    await bridge.startExternalTurn({
      threadId: 't-post-hang',
      params: {
        threadId: 't-post-hang',
        model: 'agy/gemini-3-flash',
        input: [{ type: 'text', text: 'run post hang' }],
      },
      codex: { request: async () => ({ thread: { id: 't-post-hang', cwd: dir, turns: [] } }) },
      stateDir: dir,
    });
    await until(() => notes.some((n) => n.method === 'turn/completed'));
    const ledger = await bridge.readLedger('t-post-hang', dir);
    assert.equal(ledger.externalTurns.at(-1).status, 'completed');
    assert.equal(ledger.queuedPrompts.length, 0, 'post-result reap must not trigger external SIGTERM requeue');
  }

  // 2. Hung SSE stream auto-recovers on resumed conversation leg
  await writeFile(countFile, '[]');
  {
    const notes = [];
    const bridge = new ExternalAgentBridge({
      getStateDir: () => dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CWEB_GEMINI_HOME: path.join(dir, '.gemini'),
        CWEB_AGY_BIN: agyScript,
        CWEB_AGY_AUTH: '1',
        MOCK_WATCHDOG_MODE: 'recover',
        // Full-suite process contention can delay the resumed Node child by
        // more than 180ms. Still expire a genuinely silent leg, but allow the
        // successful leg to start and deliver its terminal event.
        CWEB_EXTERNAL_STREAM_STALL_MS: '1000',
        CWEB_EXTERNAL_STALL_RETRIES: '1',
      },
      publishNotification: (m) => notes.push(m),
      createSharedMcp: async () => ({ env: {}, close() {} }),
    });
    await bridge.startExternalTurn({
      threadId: 't-sse-recover',
      params: {
        threadId: 't-sse-recover',
        model: 'agy/gemini-3-flash',
        input: [{ type: 'text', text: 'run sse recover' }],
      },
      codex: { request: async () => ({ thread: { id: 't-sse-recover', cwd: dir, turns: [] } }) },
      stateDir: dir,
    });
    await until(() => notes.some((n) => n.method === 'turn/completed'));
    const calls = JSON.parse(await readFile(countFile, 'utf8'));
    assert.equal(calls.length, 2, 'watchdog must respawn a second leg on session hang');
    assert.ok(calls[1].includes('--resume') || calls[1].includes('conv-hang-1'), 'second leg must resume conv-hang-1');
    const ledger = await bridge.readLedger('t-sse-recover', dir);
    const turn = ledger.externalTurns.at(-1);
    assert.equal(turn.status, 'completed');
    const msgs = turn.items.filter((i) => i.type === 'agentMessage');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].phase, 'commentary');
    assert.equal(msgs[0].text, '正在执行第一阶段检查…');
    assert.equal(msgs[1].phase, 'final_answer');
    assert.equal(msgs[1].text, '自动重连后已完成全部检查。');
    assert.equal(ledger.queuedPrompts.length, 0);
  }

  // 3. Exhausted stall retries fail cleanly and append final error bubble despite earlier commentary
  await writeFile(countFile, '[]');
  {
    const notes = [];
    const bridge = new ExternalAgentBridge({
      getStateDir: () => dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CWEB_GEMINI_HOME: path.join(dir, '.gemini'),
        CWEB_AGY_BIN: agyScript,
        CWEB_AGY_AUTH: '1',
        MOCK_WATCHDOG_MODE: 'exhaust',
        CWEB_EXTERNAL_STREAM_STALL_MS: '1000',
        CWEB_EXTERNAL_STALL_RETRIES: '0',
      },
      publishNotification: (m) => notes.push(m),
      createSharedMcp: async () => ({ env: {}, close() {} }),
    });
    await bridge.startExternalTurn({
      threadId: 't-sse-exhaust',
      params: {
        threadId: 't-sse-exhaust',
        model: 'agy/gemini-3-flash',
        input: [{ type: 'text', text: 'run sse exhaust' }],
      },
      codex: { request: async () => ({ thread: { id: 't-sse-exhaust', cwd: dir, turns: [] } }) },
      stateDir: dir,
    });
    await until(() => notes.some((n) => n.method === 'turn/completed'));
    const ledger = await bridge.readLedger('t-sse-exhaust', dir);
    const turn = ledger.externalTurns.at(-1);
    assert.equal(turn.status, 'failed');
    assert.equal(ledger.queuedPrompts.length, 0, 'exhausted stall retries must not enqueue shutdown auto-resume');
    const msgs = turn.items.filter((i) => i.type === 'agentMessage');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].phase, 'commentary');
    assert.match(msgs[1].text, /stalled with no activity/);
    assert.equal(msgs[1].phase, 'final_answer');
  }
});

test('Antigravity background task (task-*) streams live task log outputDelta, stays inProgress while parked, and completes on wakeup', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-bgtask-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const taskLogPath = path.join(dir, 'task-1688.log');
  await writeFile(taskLogPath, '=== 1. Check /etc/example/oauth.json ===\nline2\n', 'utf8');

  const agyScript = path.join(dir, 'mock-agy-bgtask.mjs');
  await writeFile(
    agyScript,
    `#!/usr/bin/env node
import fs from 'node:fs';
const logPath = ${JSON.stringify(taskLogPath)};
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'session_init', conversation_id: 'conv-bg-1688' });
emit({
  type: 'step_update',
  step_index: 1688,
  state: 'STATE_RUNNING',
  run_command: { command_line: 'python3 verify_non_git_alignment.py', cwd: process.cwd() },
});
setTimeout(() => {
  // WaitMsBeforeAsync expires: agy backgrounds the command into task-1688 and emits STATE_DONE on step 1688
  emit({
    type: 'step_update',
    step_index: 1688,
    state: 'STATE_DONE',
    run_command: {
      command_line: 'python3 verify_non_git_alignment.py',
      cwd: process.cwd(),
      combined_output: {
        full: 'Created At: 2026-11-08T01:15:14+08:00\\nTool is running as a background task with task id: conv-bg-1688/task-1688\\nTask Description: Verify non-Git files\\nTask logs are available at: file://' + logPath + '\\n\\nPartial output (2 lines):\\n=== 1. Check /etc/example/oauth.json ===\\nline2\\n',
      },
    },
  });
  // Step 1689: commentary step where agy parks waiting for task-1688 completion
  emit({
    type: 'step_update',
    step_index: 1689,
    state: 'STATE_DONE',
    text: '正在等待后台哈希比对任务完成…',
  });
}, 40);

// Append live progress to task-1688.log while agy is parked (longer than streamStallMs=220ms)
setTimeout(() => {
  fs.appendFileSync(logPath, '=== 2. Check /opt/example/memory ===\\n');
}, 150);
setTimeout(() => {
  fs.appendFileSync(logPath, '=== 3. ALL_DONE ===\\n');
}, 320);

// Step 1690: wakeup step after task-1688 finishes
setTimeout(() => {
  emit({
    type: 'step_update',
    step_index: 1690,
    state: 'STATE_DONE',
    text: '全部节点非 Git 目录逐文件比对已完成，100% 一致。',
  });
  emit({
    type: 'result',
    conversation_id: 'conv-bg-1688',
    finished_reason: 'stop',
    output: '全部节点非 Git 目录逐文件比对已完成，100% 一致。',
  });
  process.exit(0);
}, 520);
`,
    { mode: 0o755 },
  );

  const notes = [];
  let sawInProgressWhileParked = false;
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_GEMINI_HOME: path.join(dir, '.gemini'),
      CWEB_AGY_BIN: agyScript,
      CWEB_AGY_AUTH: '1',
      // Set streamStallMs=220ms so it would fail if background task wasn't tracked as active tool
      CWEB_EXTERNAL_STREAM_STALL_MS: '220',
      CWEB_EXTERNAL_TOOL_STALL_MS: '5000',
    },
    publishNotification: (m) => {
      notes.push(structuredClone(m));
      if (m.method === 'item/started' && m.params?.item?.id?.endsWith(':message')) {
        const active = bridge.activeTurn('t-bg-1688', dir);
        const cmd = active?.snapshot?.items?.find((i) => i.type === 'commandExecution');
        if (cmd?.status === 'inProgress') sawInProgressWhileParked = true;
      }
    },
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });

  await bridge.startExternalTurn({
    threadId: 't-bg-1688',
    params: {
      threadId: 't-bg-1688',
      model: 'agy/gemini-4-argon',
      input: [{ type: 'text', text: 'verify non-git alignment' }],
    },
    codex: { request: async () => ({ thread: { id: 't-bg-1688', cwd: dir, turns: [] } }) },
    stateDir: dir,
  });

  await until(() => notes.some((n) => n.method === 'turn/completed'));
  assert.equal(sawInProgressWhileParked, true, 'backgrounded commandExecution must stay inProgress while agy is parked on step 1689');

  const outputDeltas = notes
    .filter((n) => n.method === 'item/commandExecution/outputDelta')
    .map((n) => n.params?.delta || '')
    .join('');
  assert.match(outputDeltas, /=== 2\. Check \/opt\/example\/memory ===/);
  assert.match(outputDeltas, /=== 3\. ALL_DONE ===/);

  const ledger = await bridge.readLedger('t-bg-1688', dir);
  const turn = ledger.externalTurns.at(-1);
  assert.equal(turn.status, 'completed');
  const cmdItem = turn.items.find((i) => i.type === 'commandExecution');
  assert.equal(cmdItem.status, 'completed');
  assert.equal(cmdItem.exitCode, 0);
  assert.match(cmdItem.aggregatedOutput, /=== 1\. Check \/etc\/example\/oauth\.json ===/);
  assert.match(cmdItem.aggregatedOutput, /=== 2\. Check \/opt\/example\/memory ===/);
  assert.match(cmdItem.aggregatedOutput, /=== 3\. ALL_DONE ===/);
});

test('Official CLI flags pass-through: outputSchema (--json-schema), and sandboxReadOnly (--sandbox)', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-official-flags-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agyArgsFile = path.join(dir, 'agy-args.json');
  const agyScript = path.join(dir, 'mock-agy-flags.mjs');

  await writeFile(
    agyScript,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(agyArgsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ type: 'result', conversation_id: 'conv-flags', finished_reason: 'stop', output: '{"ok":true}' }) + '\\n');
`,
    { mode: 0o755 },
  );

  let lastMcpReadOnly = null;
  const notes = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_GEMINI_HOME: path.join(dir, '.gemini'),
      CWEB_AGY_BIN: agyScript,
      CWEB_AGY_AUTH: '1',
    },
    publishNotification: (m) => notes.push(m),
    createSharedMcp: async (opts) => {
      lastMcpReadOnly = opts.readOnly;
      return { env: {}, close() {} };
    },
  });

  const schemaObj = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  await bridge.startExternalTurn({
    threadId: 't-flags-agy',
    params: {
      threadId: 't-flags-agy',
      model: 'agy/gemini-4-argon',
      outputSchema: schemaObj,
      sandboxPolicy: { type: 'readOnly' },
      input: [{ type: 'text', text: 'check flags' }],
    },
    autonomous: true,
    codex: { request: async () => ({ thread: { id: 't-flags-agy', cwd: dir, turns: [] } }) },
    stateDir: dir,
  });
  await until(() => notes.some((n) => n.method === 'turn/completed' && n.params?.threadId === 't-flags-agy'));
  const agyArgs = JSON.parse(await readFile(agyArgsFile, 'utf8'));
  assert.ok(agyArgs.includes('--sandbox'), 'readOnly sandboxPolicy must pass --sandbox to agy');
  assert.ok(!agyArgs.includes('--dangerously-skip-permissions'), 'readOnly sandboxPolicy must not skip permissions');
  const jsonSchemaIdx = agyArgs.indexOf('--json-schema');
  assert.ok(jsonSchemaIdx >= 0, 'outputSchema must pass --json-schema to agy');
  assert.deepEqual(JSON.parse(agyArgs[jsonSchemaIdx + 1]), schemaObj);
  assert.equal(lastMcpReadOnly, true);
});

test('external-only conversations (like Project) omitted by official thread/list are discovered, hydrated, pinned, and paginated cleanly', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-project-thread-list-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { ModelSettingsStore } = await import('../src/model-settings.mjs');
  const settingsStore = new ModelSettingsStore(path.join(dir, 'model-settings.json'));

  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir },
    publishNotification: () => {},
  });

  const projectId = '01a00000-0000-7000-8000-000000000102';
  const ledger = bridge.defaultLedger();
  ledger.externalTurns = [
    {
      id: 'turn-ext-project-1',
      turnId: 'turn-ext-project-1',
      model: 'agy/gemini-4-argon',
      engine: 'agy',
      status: 'completed',
      createdAt: 1793961910,
      completedAt: 1793962000,
      items: [
        { id: 'u-project-1', type: 'userMessage', content: [{ type: 'text', text: 'Project demo check' }] },
        { id: 'a-project-1', type: 'agentMessage', text: 'Project demo status is healthy.' },
      ],
    },
  ];
  await bridge.writeLedger(projectId, ledger, dir);

  let readCalls = 0;
  const codex = {
    request: async (method, params) => {
      if (method === 'thread/read' && params?.threadId === projectId) {
        readCalls += 1;
        return {
          thread: {
            id: projectId,
            name: 'Project',
            cwd: dir,
            createdAt: 1793961909,
            updatedAt: 1793961923,
            archived: false,
            historyMode: 'legacy',
            turns: [],
          },
        };
      }
      if (method === 'thread/turns/list') {
        throw new Error('thread history mode is legacy');
      }
      if (method === 'thread/searchOccurrences') {
        throw Object.assign(new Error('thread/searchOccurrences is not supported yet'), {
          rpc: { code: -32601, message: 'thread/searchOccurrences is not supported yet' },
        });
      }
      return {};
    },
  };

  // Official thread/list omits projectId because it has 0 native OpenAI turns (first_user_message == '')
  const officialList = {
    data: [
      { id: 'native-1', name: 'Native Thread', preview: 'hello', cwd: '/root', createdAt: 1793960000, updatedAt: 1793961000, archived: false },
    ],
    nextCursor: null,
  };

  const enriched1 = await bridge.enrichThreadListResult(officialList, {}, dir, { codex });
  assert.equal(enriched1.data.length, 2, 'external-only Project thread must be included in thread/list');
  assert.equal(enriched1.data[0].id, projectId, 'newer Project thread sorts ahead of older native thread');
  assert.equal(enriched1.data[0].name, 'Project', 'hydrates official thread title from thread/read');
  assert.equal(enriched1.data[0].model, 'agy/gemini-4-argon');
  assert.equal(readCalls, 1);

  // Subsequent thread/list uses cached ledger metadata without extra thread/read RPC
  const enriched2 = await bridge.enrichThreadListResult(officialList, {}, dir, { codex });
  assert.equal(enriched2.data.find((item) => item.id === projectId)?.name, 'Project');
  assert.equal(readCalls, 1, 'cached threadName in ledger avoids redundant thread/read calls on refresh');

  // Verify augmentThreadReadResult upgrades legacy historyMode to paginated for external threads and merges external turns
  const readResult = await bridge.augmentThreadReadResult(
    projectId,
    await codex.request('thread/read', { threadId: projectId }),
    true,
    dir,
  );
  assert.equal(readResult.thread.turns.length, 1);
  assert.equal(readResult.thread.historyMode, 'paginated');

  // Verify listMergedTurns falls back gracefully when official thread/turns/list rejects legacy threads
  const pagedTurns = await bridge.listMergedTurns({
    threadId: projectId,
    params: { threadId: projectId, limit: 6, sortDirection: 'desc', itemsView: 'summary' },
    codex,
    stateDir: dir,
  });
  assert.equal(pagedTurns.data.length, 1);
  assert.equal(pagedTurns.data[0].id, 'turn-ext-project-1');

  // Verify searchMergedOccurrences falls back gracefully when official thread/searchOccurrences rejects legacy threads
  const searchResult = await bridge.searchMergedOccurrences({
    threadId: projectId,
    params: { threadId: projectId, searchTerm: 'Project', limit: 10 },
    codex,
    stateDir: dir,
  });
  assert.ok(searchResult.data.length >= 1, 'external turn occurrence must be returned even when official thread/searchOccurrences rejects legacy thread');
  assert.equal(searchResult.data[0].turnId, 'turn-ext-project-1');

  // Verify ModelSettingsStore pin persistence and model update preservation
  const pinSnap1 = await settingsStore.setPinned(projectId, true);
  assert.equal(pinSnap1.threads[projectId]?.pinned, true);
  assert.ok(pinSnap1.threads[projectId]?.pinnedAt > 0);

  const modelSnap = await settingsStore.update({ threadId: projectId, model: 'agy/gemini-4-argon', effort: 'high' });
  assert.equal(modelSnap.threads[projectId]?.pinned, true, 'updating model must preserve pinned state');
  assert.equal(modelSnap.threads[projectId]?.model, 'agy/gemini-4-argon');

  const unpinSnap = await settingsStore.setPinned(projectId, false);
  assert.equal(Boolean(unpinSnap.threads[projectId]?.pinned), false);
  assert.equal(unpinSnap.threads[projectId]?.model, 'agy/gemini-4-argon', 'unpinning must preserve saved model');

  // Verify multi-step agy result.output (concatenation of step 1 + step 2) never emits a duplicate 3rd reply
  const agyDupScript = path.join(dir, 'agy-multistep-result');
  await writeFile(agyDupScript, `#!${process.execPath}
console.log(JSON.stringify({ type: 'init', conversation_id: 'agy-dup-conv' }));
console.log(JSON.stringify({ type: 'step_update', step_index: 1, state: 'STATE_DONE', text: '正在执行单元测试，完成后立即汇报。\\n' }));
console.log(JSON.stringify({ type: 'step_update', step_index: 2, state: 'STATE_DONE', run_command: { command_line: 'echo ok', output: 'ok', exit_code: 0 } }));
console.log(JSON.stringify({ type: 'step_update', step_index: 3, state: 'STATE_DONE', text: '已完成全部修复并通过验证。' }));
console.log(JSON.stringify({ type: 'result', conversation_id: 'agy-dup-conv', output: '正在执行单元测试，完成后立即汇报。\\n已完成全部修复并通过验证。' }));
`, { mode: 0o755 });
  const dupNotes = [];
  const dupBridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: agyDupScript },
    publishNotification: (msg) => dupNotes.push(msg),
  });
  await dupBridge.startExternalTurn({
    threadId: projectId,
    params: { threadId: projectId, model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'test multi-step result' }] },
    codex,
    stateDir: dir,
  });
  await until(() => dupNotes.some((n) => n.method === 'turn/completed'));
  const completedTurn = dupNotes.find((n) => n.method === 'turn/completed')?.params?.turn;
  const agentMsgs = (completedTurn?.items || []).filter((item) => item.type === 'agentMessage');
  assert.equal(agentMsgs.length, 2, 'must only have step 1 commentary + step 3 final_answer, never a 3rd concatenated result dump');
  assert.equal(agentMsgs[0].text.trim(), '正在执行单元测试，完成后立即汇报。');
  assert.equal(agentMsgs[0].phase, 'commentary');
  assert.equal(agentMsgs[1].text.trim(), '已完成全部修复并通过验证。');
  assert.equal(agentMsgs[1].phase, 'final_answer');
});

test('MemoryBridge MCP false-failed turn fix: intermediate tool error and sticky result.is_error=true do not mark turn failed when valid assistant answer was produced', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-false-failed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agyScript = path.join(dir, 'mock-agy-false-failed.mjs');
  await writeFile(
    agyScript,
    `#!/usr/bin/env node
const prompt = process.argv.at(-1) || '';
if (prompt.includes('true-fatal')) {
  console.log(JSON.stringify({ type: 'init', conversation_id: 'conv-fatal' }));
  console.log(JSON.stringify({ type: 'result', conversation_id: 'conv-fatal', is_error: true, error: 'Authentication expired' }));
} else {
  console.log(JSON.stringify({ type: 'init', conversation_id: 'conv-mb-mcp' }));
  console.log(JSON.stringify({
    type: 'step_update',
    step_index: 5,
    state: 'STATE_ERROR',
    error: 'Encountered error in tool execution: file does not exist',
    view_file_outline: { AbsolutePath: '/opt/example/memory/missing.py' },
  }));
  console.log(JSON.stringify({
    type: 'step_update',
    step_index: 6,
    state: 'STATE_DONE',
    text: '已定位并修复 MemoryBridge MCP 的全部问题，线上验证通过。',
  }));
  console.log(JSON.stringify({
    type: 'result',
    conversation_id: 'conv-mb-mcp',
    is_error: true,
    error: 'Encountered error in tool execution: file does not exist',
    output: '已定位并修复 MemoryBridge MCP 的全部问题，线上验证通过。',
  }));
}
`,
    { mode: 0o755 },
  );

  const notes = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_AGY_BIN: agyScript,
      CWEB_AGY_AUTH: '1',
    },
    publishNotification: (m) => notes.push(m),
  });

  const codex = { request: async () => ({ thread: { id: 't-mb-mcp', cwd: dir, turns: [] } }) };
  await bridge.startExternalTurn({
    threadId: 't-mb-mcp',
    params: {
      threadId: 't-mb-mcp',
      model: 'agy/claude-opus-5-5',
      input: [{ type: 'text', text: 'check memorybridge' }],
    },
    codex,
    stateDir: dir,
  });
  await until(() => notes.some((n) => n.method === 'turn/completed' && n.params?.threadId === 't-mb-mcp'));
  const completedTurn = notes.find((n) => n.method === 'turn/completed' && n.params?.threadId === 't-mb-mcp')?.params?.turn;
  assert.equal(completedTurn.status, 'completed', 'turn with valid assistant answer must be marked completed even if intermediate tool error set result.is_error=true');
  assert.equal(completedTurn.error, null);
  const ledger = await bridge.readLedger('t-mb-mcp', dir);
  assert.equal(ledger.externalTurns.at(-1).status, 'completed');
  assert.equal(ledger.externalTurns.at(-1).error, null);

  // True fatal error without any assistant answer must still be marked failed
  await bridge.startExternalTurn({
    threadId: 't-mb-fatal',
    params: {
      threadId: 't-mb-fatal',
      model: 'agy/claude-opus-5-5',
      input: [{ type: 'text', text: 'true-fatal' }],
    },
    codex: { request: async () => ({ thread: { id: 't-mb-fatal', cwd: dir, turns: [] } }) },
    stateDir: dir,
  });
  await until(() => notes.some((n) => n.method === 'turn/completed' && n.params?.threadId === 't-mb-fatal'));
  const fatalTurn = notes.find((n) => n.method === 'turn/completed' && n.params?.threadId === 't-mb-fatal')?.params?.turn;
  assert.equal(fatalTurn.status, 'failed');
  assert.match(fatalTurn.error?.message || '', /Authentication expired/);
});

test('DeepSeek Harness (dsh) native and custom provider runner: official SDK JSON-RPC protocol, streaming, plan mode, user-question/ask, approval/request, and API key auth', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-sdk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const capturedFile = path.join(dir, 'dsh-captured.json');
  const dshScript = path.join(dir, 'mock-dsh-sdk.mjs');
  await writeFile(
    dshScript,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const patchIdx = args.indexOf('--patch');
const patchPath = patchIdx >= 0 ? args[patchIdx + 1] : '';
const patchContent = patchPath && fs.existsSync(patchPath) ? JSON.parse(fs.readFileSync(patchPath, 'utf8')) : null;
const captured = { args, patchContent, requests: [], envHasCustomKey: Boolean(process.env.CWEB_CUSTOM_API_KEY_NAPI) };

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let activeSessionId = 'dsh-sess-1';
let pendingWaitId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  captured.requests.push(msg);

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.2.2-rc.1' } } });
    return;
  }
  if (msg.method === 'session/resume') {
    activeSessionId = msg.params.sessionId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/query') {
    activeSessionId = msg.params.sessionId;
    const textBlock = (msg.params.contentBlocks || []).find((b) => b.type === 'text');
    const text = textBlock ? textBlock.text : '';
    if (text.startsWith('/plan') || text.startsWith('/permission')) {
      send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'command', execution: { commandId: 'cmd-plan', result: { kind: 'success', text: 'Plan mode updated' } } } });
      send({ jsonrpc: '2.0', method: 'session.query.completed', params: { sessionId: activeSessionId, commandId: 'cmd-plan', finishReason: 'completed', finalResponse: '' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'prompt', messageId: 'msg-1' } });
    // Stream reasoning and text
    send({ jsonrpc: '2.0', method: 'session.stream', params: { sessionId: activeSessionId, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '先思考方案...' } } } });
    send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: activeSessionId, event: { seq: 1, type: 'tool/call', data: { callId: 'call_plan_1', name: 'exit_plan_mode', arguments: { plan: '# 实施计划\\n1. 集成 DeepSeek Harness\\n2. 验证四平台统一能力' } } } } });
    send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: activeSessionId, event: { seq: 2, type: 'tool/result', data: { callId: 'call_plan_1', toolName: 'exit_plan_mode', message: { toolCallId: 'call_plan_1', content: [{ type: 'text', text: 'Plan approved' }] } } } } });
    // Ask user question via bidirectional JSON-RPC
    send({
      jsonrpc: '2.0',
      id: 901,
      method: 'user-question/ask',
      params: {
        requestId: 'req-q-1',
        sessionId: activeSessionId,
        questions: [
          {
            id: 'plan-review',
            header: '计划审批',
            question: '是否批准该方案？',
            multiSelect: false,
            options: [
              { label: '批准执行', description: '按计划实施' },
              { label: '继续修改', description: '补充细节' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.id === 901 && msg.result) {
    // Received answer to user-question/ask! Now finish the turn
    send({ jsonrpc: '2.0', method: 'session.stream', params: { sessionId: activeSessionId, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'DeepSeek Harness 已收到确认：' + JSON.stringify(msg.result.answers) } } } });
    send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: activeSessionId, event: { seq: 3, type: 'assistant/message', data: { step: 1, usage: { input_tokens: 1200, output_tokens: 300, total_tokens: 1500 }, message: { content: [{ type: 'text', text: 'DeepSeek Harness 已收到确认：' + JSON.stringify(msg.result.answers) }] } } } } });
    send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: activeSessionId, event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } } });
    if (pendingWaitId !== null) {
      send({ jsonrpc: '2.0', id: pendingWaitId, result: {} });
      pendingWaitId = null;
    }
    return;
  }
  if (msg.method === 'session/wait') {
    pendingWaitId = msg.id;
    return;
  }
  if (msg.method === 'shutdown') {
    fs.writeFileSync(${JSON.stringify(capturedFile)}, JSON.stringify(captured, null, 2));
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    setTimeout(() => process.exit(0), 10);
  }
});
`,
    { mode: 0o755 },
  );

  const notes = [];
  const serverRequests = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_DSH_HOME: path.join(dir, '.dsh'),
      CWEB_DSH_BIN: dshScript,
    },
    publishNotification: (m) => notes.push(m),
    publishServerRequest: (req) => serverRequests.push(req),
  });
  t.after(() => bridge.prepareShutdown?.().catch(() => {}));

  // Verify DeepSeek API key management
  assert.equal(bridge.getExternalAuthStatus().dsh.authenticated, false);
  await bridge.customProviders.save({id:'deepseek',preset:'deepseek',apiKey:'example-key',models:[{id:'deepseek-flash'}]});
  assert.equal(bridge.getExternalAuthStatus().dsh.authenticated, true);

  // Save a custom provider and run custom/napi/gpt-5.5 through DeepSeek Harness
  await bridge.customProviders.save({
    id: 'napi',
    name: 'Fixture API',
    baseUrl: 'http://127.0.0.1:18812/v1',
    apiKey: 'sk-napi-secret',
    defaultEfforts: ['low', 'high'],
    models: [{ id: 'gpt-5.5', efforts: ['low', 'high'], contextWindow: 200000 }],
  });

  const caps = await bridge.getPlatformCapabilities();
  assert.ok(caps.dsh, 'getPlatformCapabilities must include dsh platform');
  assert.equal(caps.dsh.installed, true);
  assert.equal(caps.dsh.authenticated, true);
  assert.ok(Array.isArray(caps.dsh.tools) && caps.dsh.tools.some((t) => t.technical.includes('custom/napi/gpt-5.5')));

  const codex = { request: async () => ({ thread: { id: 't-dsh-1', cwd: dir, turns: [] } }) };
  await bridge.startExternalTurn({
    threadId: 't-dsh-1',
    params: {
      threadId: 't-dsh-1',
      model: 'custom/napi/gpt-5.5',
      effort: 'high',
      mode: 'plan',
      developerInstructions: 'Follow architecture standards.',
      input: [{ type: 'text', text: '请制定集成方案' }],
    },
    autonomous: true,
    codex,
    stateDir: dir,
  });

  // Wait for user-question/ask server request to be published
  await until(() => serverRequests.length > 0);
  const askReq = serverRequests[0];
  assert.equal(askReq.method, 'item/tool/requestUserInput');
  assert.equal(askReq.params.questions[0].id, 'plan-review');
  assert.match(askReq.params.questions[0].detail, /# 实施计划/, 'plan-review question must auto-attach exit_plan_mode markdown detail');
  assert.equal(bridge.pendingServerRequests({ threadId: 't-dsh-1' }).length, 1);

  // Respond with selected option + custom note
  bridge.respondToServerRequest(askReq.id, {
    answers: {
      'plan-review': {
        answers: ['批准执行'],
        custom: '注意移动端适配',
      },
    },
  });

  await until(() => notes.some((n) => n.method === 'turn/completed' && n.params?.threadId === 't-dsh-1'));
  const completed = notes.find((n) => n.method === 'turn/completed' && n.params?.threadId === 't-dsh-1')?.params?.turn;
  assert.equal(completed.status, 'completed');
  const finalMsg = completed.items.find((i) => i.type === 'agentMessage');
  assert.match(finalMsg.text, /批准执行/);
  assert.match(finalMsg.text, /注意移动端适配/);

  const captured = JSON.parse(await readFile(capturedFile, 'utf8'));
  assert.equal(captured.envHasCustomKey, true);
  const initReq = captured.requests.find((r) => r.method === 'initialize');
  assert.equal(initReq.params.provider, 'cwx_napi');
  assert.equal(initReq.params.model, 'gpt-5.5');
  assert.equal(initReq.params.reasoningEffort, 'high');
  assert.equal(initReq.params.capabilities?.userQuestions, true);

  const planNote = notes.find((n) => n.method === 'turn/plan/updated' && n.params?.threadId === 't-dsh-1');
  assert.ok(planNote, 'exit_plan_mode must emit turn/plan/updated notification');
  assert.equal(planNote.params.plan.length, 2);

  await bridge.customProviders.remove('deepseek');
  assert.equal(bridge.getExternalAuthStatus().dsh.authenticated, false);
});

test('dsh custom provider recovery waits for upstream /models readiness and resets stall retry counter after multi-step progress', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-progress-reset-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const stateFile = path.join(dir, 'leg-state.json');
  await writeFile(stateFile, JSON.stringify({ leg: 0 }));

  const dshScript = path.join(dir, 'mock-dsh-resilience.mjs');
  await writeFile(
    dshScript,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const stateFile = ${JSON.stringify(stateFile)};
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const leg = st.leg;
st.leg += 1;
fs.writeFileSync(stateFile, JSON.stringify(st));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'session/resume') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'session/query') {
    const txt = msg.params?.contentBlocks?.find((b) => b.type === 'text')?.text || '';
    if (txt.startsWith('/plan') || txt.startsWith('/permission')) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { kind: 'command', execution: { commandId: 'c1', result: { kind: 'success' } } } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { kind: 'turn' } }) + '\\n');
  } else if (msg.method === 'session/wait') {
    if (leg === 0) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: msg.params.sessionId, event: { seq: 1, type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'Connection error.' } } } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
    } else if (leg === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: msg.params.sessionId, event: { seq: 2, type: 'step/end', data: { step: 1 } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: msg.params.sessionId, event: { seq: 3, type: 'step/end', data: { step: 2 } } } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.stream', params: { sessionId: msg.params.sessionId, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'RESILIENCE_ALL_RECOVERED' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: msg.params.sessionId, event: { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
    }
  } else if (msg.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    process.exit(0);
  }
});
`,
    { mode: 0o755 },
  );

  let probeCalls = 0;
  const notes = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/models')) {
        probeCalls += 1;
        if (probeCalls === 2) throw new Error('connect ECONNREFUSED 127.0.0.1:18812');
        return new Response(JSON.stringify({ data: [{ id: 'gemini-4-argon' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error('unexpected url ' + url);
    },
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_DSH_HOME: path.join(dir, '.dsh'),
      CWEB_DSH_BIN: dshScript,
      CWEB_EXTERNAL_STALL_RETRIES: '1',
      CWEB_EXTERNAL_STREAM_STALL_MS: '800',
      CWEB_EXTERNAL_TRANSPORT_BACKOFF_MS: '40',
      CWEB_EXTERNAL_UPSTREAM_PROBE_MAX_MS: '6000',
      CWEB_EXTERNAL_UPSTREAM_PROBE_INTERVAL_MS: '60',
    },
    publishNotification: (m) => notes.push(m),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(() => bridge.prepareShutdown?.().catch(() => {}));

  await bridge.customProviders.save({
    id: 'gateway',
    name: 'Fixture API',
    baseUrl: 'http://127.0.0.1:18812/v1',
    apiKey: 'test-gateway',
  });
  await bridge.customProviders.discover('gateway');

  await bridge.startExternalTurn({
    threadId: 't-dsh-resilience',
    params: {
      threadId: 't-dsh-resilience',
      model: 'custom/gateway/gemini-4-argon',
      input: [{ type: 'text', text: 'run multi-step audit' }],
    },
    codex: { request: async () => ({ thread: { id: 't-dsh-resilience', cwd: dir, turns: [] } }) },
    stateDir: dir,
  });

  await until(() => notes.some((n) => n.method === 'turn/completed' && n.params?.threadId === 't-dsh-resilience'), 15000);
  assert.ok(probeCalls >= 3, 'recovery must poll upstream /models until tunnel responds');
  const ledger = await bridge.readLedger('t-dsh-resilience', dir);
  const finalTurn = ledger.externalTurns.at(-1);
  assert.equal(finalTurn.status, 'completed', 'turn must complete because stallRecoveryCount reset after multi-step progress');
  assert.ok(finalTurn.items.some((i) => i.type === 'agentMessage' && i.text.includes('RESILIENCE_ALL_RECOVERED')));
});


test('Antigravity /swarm keeps slash command at index 0, streams live swarm board into collabAgentToolCall, and supports zero-token /swarm board', async t => {
  const agentScript = `
    import fs from 'node:fs';
    import path from 'node:path';
    const prompt = process.argv.at(-1) || '';
    const sid = '11111111-2222-3333-4444-555555555555';
    const swarmDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({
      title: 'Auth & Billing Refactor',
      members: {
        auth: { conversation_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', model: 'gemini-4-carbon', role: 'worker', wait_since: 0, last_read_seq: 1, killed: false },
        verifier: { conversation_id: 'ffffffff-1111-2222-3333-444444444444', model: 'gemini-4-argon', role: 'verifier', wait_since: 1, last_read_seq: 1, killed: false },
      },
    }));
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), [
      JSON.stringify({ seq: 1, agent: 'coordinator', text: '@auth refactor login @verifier wait for diff' }),
      JSON.stringify({ seq: 2, agent: 'auth', text: '@verifier auth diff ready, unit tests green' }),
      JSON.stringify({ seq: 3, agent: 'coordinator', text: '[done] All workers and verifier passed' }),
    ].join('\\n') + '\\n');
    console.log(JSON.stringify({ event: 'init', conversation_id: sid, init: { cwd: process.cwd() } }));
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: sid, step_index: 1, state: 'DONE', step_type: 'subagent',
        subagent_info: { description: 'Spawned browser verifier', subagents: [{ role: 'ui-checker', type_name: 'browser', conversation_id: 'sub-1', state: 'DONE' }] },
      },
    }));
    await new Promise((r) => setTimeout(r, 450));
    console.log(JSON.stringify({
      event: 'result', conversation_id: sid,
      result: { conversation_id: sid, status: 'SUCCESS', response: 'HEAD=' + JSON.stringify(prompt.slice(0, 18)) + ' RULE=' + prompt.includes('swarm_wait') },
    }));
  `;
  const { bridge, dir, messages } = await setup(t, agentScript);
  await mkdir(path.join(dir, '.gemini', 'antigravity-cli'), { recursive: true });
  await writeFile(path.join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'tok' } }));
  const codex = {
    request: async () => ({
      thread: { id: 't', cwd: dir, turns: [{ id: 'n1', startedAt: 1, items: [{ type: 'userMessage', content: [{ type: 'text', text: 'prior' }] }, { type: 'agentMessage', text: 'ans' }] }] },
    }),
  };
  await bridge.startExternalTurn({
    threadId: 't', codex,
    params: { model: 'agy/gemini-4-carbon', effort: 'high', developerInstructions: 'Follow repo rules.', input: [{ type: 'text', text: '/swarm Split auth and billing tests' }] },
  });
  await until(() => !bridge.activeRuns.size);
  const doneTurn = messages.filter((m) => m.method === 'turn/completed').at(-1).params.turn;
  assert.equal(doneTurn.status, 'completed');
  const ans = doneTurn.items.find((i) => i.type === 'agentMessage').text;
  assert.match(ans, /HEAD="\/swarm Split auth "/);
  assert.match(ans, /RULE=true/);
  const swarmItem = doneTurn.items.find((i) => i.type === 'collabAgentToolCall' && i.tool === 'swarm');
  assert.ok(swarmItem && swarmItem.agentsStates.auth && swarmItem.agentsStates.verifier);
  assert.equal(swarmItem.status, 'completed');
  const subItem = doneTurn.items.find((i) => i.type === 'collabAgentToolCall' && i.tool === 'invoke_subagent');
  assert.ok(subItem && subItem.agentsStates['ui-checker']);

  await writeFile(bridge.env.CWEB_AGY_BIN, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  await bridge.startExternalTurn({
    threadId: 't', codex,
    params: { model: 'agy/gemini-4-carbon', input: [{ type: 'text', text: '/swarm board' }] },
  });
  await until(() => !bridge.activeRuns.size);
  const boardTurn = messages.filter((m) => m.method === 'turn/completed').at(-1).params.turn;
  assert.equal(boardTurn.status, 'completed');
  assert.match(boardTurn.items.find((i) => i.type === 'agentMessage').text, /Swarm 协同看板：Auth & Billing Refactor/);
});


test('dsh custom provider 429 Resource exhausted triggers rate-limit cooldown and resumes session cleanly', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-429-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const stateFile = path.join(dir, 'leg-429.json');
  await writeFile(stateFile, JSON.stringify({ leg: 0 }));
  const dshScript = path.join(dir, 'mock-dsh-429.mjs');
  await writeFile(
    dshScript,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const leg = st.leg++;
fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize' || msg.method === 'session/resume') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'session/query') {
    const txt = msg.params?.contentBlocks?.find((b) => b.type === 'text')?.text || '';
    if (txt.startsWith('/plan') || txt.startsWith('/permission')) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { kind: 'command', execution: { commandId: 'c1', result: { kind: 'success' } } } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { kind: 'turn' } }) + '\\n');
  } else if (msg.method === 'session/wait') {
    if (leg === 0) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: msg.params.sessionId, event: { seq: 1, type: 'turn/end', data: { reason: { kind: 'error', error: { message: '429: {"message":"Resource exhausted. Please try again later.","code":429}' } } } } } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.stream', params: { sessionId: msg.params.sessionId, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'RECOVERED_AFTER_429' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: msg.params.sessionId, event: { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } } } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    process.exit(0);
  }
});
`,
    { mode: 0o755 },
  );
  const notes = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'gemini-4-carbon', context_window: 1048576 }] }), { status: 200, headers: { 'content-type': 'application/json' } }),
    env: {
      PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'),
      CWEB_DSH_BIN: dshScript, CWEB_EXTERNAL_STALL_RETRIES: '2', CWEB_EXTERNAL_RATELIMIT_BACKOFF_MS: '60',
    },
    publishNotification: (m) => notes.push(m),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(() => bridge.prepareShutdown?.().catch(() => {}));
  await bridge.customProviders.save({ id: 'gateway', name: 'Harness', baseUrl: 'http://127.0.0.1:18812/v1', apiKey: 'sk-test-429-key' });
  await bridge.customProviders.discover('gateway');
  assert.equal(bridge.resolveCustomContextWindow('custom/gateway/gemini-4-carbon'), 1048576);
  await bridge.startExternalTurn({
    threadId: 't-429', stateDir: dir,
    params: { threadId: 't-429', model: 'custom/gateway/gemini-4-carbon', input: [{ type: 'text', text: 'ok continue' }] },
    codex: { request: async () => ({ thread: { id: 't-429', cwd: dir, turns: [] } }) },
  });
  await until(() => notes.some((n) => n.method === 'turn/completed' && n.params?.threadId === 't-429'));
  const finalTurn = (await bridge.readLedger('t-429', dir)).externalTurns.at(-1);
  assert.equal(finalTurn.status, 'completed');
  assert.ok(finalTurn.items.some((i) => i.type === 'agentMessage' && i.text.includes('RECOVERED_AFTER_429')));
});

test('Antigravity /swarm models subcommand preserves index 0 without worker-launch coordinator note', () => {
  const bridge = new ExternalAgentBridge({ getStateDir: () => '/tmp' });
  const modelsBuilt = bridge.buildIncrementalPromptForEngine({
    ledger: { externalTurns: [], agySyncedTurnCount: 0, compactedSummary: 'seed' },
    officialTurns: [],
    userPrompt: '  /swarm models',
    engine: 'agy',
  });
  assert.ok(modelsBuilt.prompt.startsWith('/swarm models'));
  assert.doesNotMatch(modelsBuilt.prompt, /Headless stream-json host execution rule/);
});

test('external activity sorts and reads consistently, honors direction, and ignores metadata-only writes',async t=>{
  const {bridge,dir}=await setup(t);
  const ledger=bridge.defaultLedger();ledger.cwd=dir;ledger.createdAt=1700000000;ledger.lastModel='dsh/test';
  ledger.externalTurns=[{id:'external-turn',startedAt:1700000000,lastActivityAt:1700000010,status:'completed',completedAt:1700000009,items:[]}];
  await bridge.writeLedger('external',ledger);
  const original={data:[{id:'native',updatedAt:1700000005000,createdAt:1700000002},{id:'external',updatedAt:1700000000000,createdAt:1700000000}]};
  assert.deepEqual((await bridge.enrichThreadListResult(original,{},dir)).data.map(x=>x.id),['external','native']);
  assert.deepEqual((await bridge.enrichThreadListResult(original,{sortDirection:'asc'},dir)).data.map(x=>x.id),['native','external']);
  assert.deepEqual((await bridge.enrichThreadListResult(original,{sortKey:'created_at',sortDirection:'asc'},dir)).data.map(x=>x.id),['external','native']);
  await bridge.recordThreadMetadata('external',{threadName:'renamed'},dir);
  assert.equal((await bridge.augmentThreadReadResult('external',{thread:original.data[1]},false,dir)).thread.updatedAt,1700000010);
});
test('orphaned external turns retain one interruption time across repeated metadata reads',async t=>{
  const {bridge,dir}=await setup(t);
  const ledger=bridge.defaultLedger();ledger.externalTurns=[{id:'orphan',startedAt:1700000000,lastActivityAt:1700000020,status:'inProgress',items:[]}];
  await bridge.writeLedger('orphan',ledger);
  const first=await bridge.readLedger('orphan',dir,{readonly:true});
  t.mock.method(Date,'now',()=>1900000000000);
  const second=await bridge.readLedger('orphan',dir,{readonly:true});
  assert.equal(first.externalTurns[0].completedAt,1700000020);
  assert.equal(second.externalTurns[0].completedAt,first.externalTurns[0].completedAt);
});

test('AGY generic terminal result does not erase the preceding upstream failure', async t => {
  const { bridge, messages, start } = await setup(t, `
console.log(JSON.stringify({type:'step',step_index:1,step_update:{state:'STATE_ERROR',error_message:'RESOURCE_EXHAUSTED (code 429): Individual quota reached.'}}));
console.log(JSON.stringify({type:'result',finished_reason:'error'}));
`);
  await start();
  await until(() => messages.some(n => n.method === 'turn/completed'));
  const final = messages.find(n => n.method === 'turn/completed').params.turn;
  assert.equal(final.status, 'failed');
  assert.match(final.error.message, /429.*Individual quota/);
});

test('active external turns expose their identity in both native and external-only thread lists', async t => {
  const { bridge, dir } = await setup(t);
  const ledger = bridge.defaultLedger(); ledger.lastModel = 'custom/test/model'; ledger.cwd = dir;
  ledger.externalTurns = [{ id: 'turn-ext-live', status: 'inProgress', startedAt: 1, items: [] }];
  await bridge.writeLedger('t', ledger);
  bridge.activeRuns.set(bridge.runKey('t', dir), { turnId: 'turn-ext-live', snapshot: { startedAt: 1794512488 } });
  for (const data of [[], [{ id: 't', status: { type: 'idle' } }]]) {
    const result = await bridge.enrichThreadListResult({ data }, {}, dir);
    const row = result.data.find(t => t.id === 't');
    assert.equal(row.status.type, 'active'); assert.equal(row.activeTurnId, 'turn-ext-live');
    assert.equal(row.activeTurnStartedAt, 1794512488);
  }
});

test('AGY official per-process log exposes terminal quota failure without leaking startup noise', async t => {
  const { messages, start } = await setup(t, `
const logIndex=process.argv.indexOf('--log-file');
if(process.platform!=='win32' && process.argv[logIndex+1]!=='/dev/stderr') throw Error('missing official log option');
process.stderr.write('Startup transient auth warning\\n'+'x'.repeat(18000)+'\\n');
console.log(JSON.stringify({type:'result',finished_reason:'error'}));
setTimeout(()=>process.stderr.write('Print mode: run ended with error and no response: RESOURCE_EXHAUSTED (code 429): Individual quota reached.\\n'),10);
`);
  await start(); await until(() => messages.some(n => n.method === 'turn/completed'));
  const final = messages.find(n => n.method === 'turn/completed').params.turn;
  assert.equal(final.status, 'failed');
  assert.equal(final.error.message, 'RESOURCE_EXHAUSTED (code 429): Individual quota reached.');
});

test('getPlatformCapabilities probes disk bundles and createSharedMcp without hardcoded plugin lists', async (t) => {
  const bridgeSrc = await readFile(new URL('../src/external-agent-bridge.mjs', import.meta.url), 'utf8');
  assert.ok(!bridgeSrc.includes("'Plugin: @deepseek-ai/"), 'must not hardcode DeepSeek plugin entries');

  const root = await mkdtemp(path.join(os.tmpdir(), 'cweb-caps-disk-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const binDir = path.join(root, 'bin');
  const dshPkgDir = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  const dshHome = path.join(root, '.dsh');
  await mkdir(binDir, { recursive: true });
  await mkdir(path.join(dshPkgDir, 'lib'), { recursive: true });
  await mkdir(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client'), { recursive: true });
  await mkdir(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-base'), { recursive: true });
  await mkdir(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-plan-mode'), { recursive: true });
  await mkdir(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek', 'lib'), { recursive: true });
  await mkdir(path.join(dshHome, 'profiles', 'sdk'), { recursive: true });
  await mkdir(path.join(root, 'custom-metrics'), { recursive: true });

  const dshBin = path.join(dshPkgDir, 'lib', 'bin.js');
  await writeFile(dshBin, '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(path.join(dshPkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-test' }));
  await writeFile(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-mcp-client', version: '0.2.2-test' }));
  await writeFile(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-plan-mode', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-plan-mode',
    version: '0.2.2-test',
    description: 'Real plan mode package from disk',
  }));
  await writeFile(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-base', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-base',
    version: '0.2.2-test',
    dependencies: { '@deepseek-ai/dsh-plan-mode': '0.2.2-test' },
  }));
  await writeFile(path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek', 'lib', 'index.js'), `const DEFAULT_MODELS = [{ id: "deepseek-disk-pro", name: "DeepSeek-Disk-Pro", description: "Disk official model" }];`);
  await writeFile(path.join(root, 'custom-metrics', 'package.json'), JSON.stringify({
    name: 'sample-metrics',
    version: '1.0.0-disk',
    description: 'Disk linked bundle',
  }));
  await writeFile(path.join(dshHome, 'profiles', 'sdk', 'package.json'), JSON.stringify({
    name: 'dsh-profile-sdk',
    dependencies: { 'sample-metrics': 'link:../../../custom-metrics' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'sample-metrics'] } },
  }));

  const unauthedBridge = new ExternalAgentBridge({
    getStateDir: () => root,
    customProvidersFile: path.join(root, 'custom-providers.json'),
    createSharedMcp: null,
    env: { HOME: root, PATH: process.env.PATH, CWEB_DSH_HOME: path.join(root, 'empty-dsh'), CWEB_DSH_BIN: path.join(binDir, 'fake-dsh'), CWEB_AGY_BIN: path.join(binDir, 'missing-agy') },
  });
  await writeFile(path.join(binDir, 'fake-dsh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const unauthedCaps = await unauthedBridge.getPlatformCapabilities();
  assert.deepEqual(unauthedCaps.dsh.mcp, []);
  assert.deepEqual(unauthedCaps.dsh.tools, []);

  const liveBridge = new ExternalAgentBridge({
    getStateDir: () => root,
    customProvidersFile: path.join(root, 'custom-providers.json'),
    createSharedMcp: async () => ({}),
    env: { HOME: root, PATH: process.env.PATH, CWEB_DSH_HOME: dshHome, CWEB_DSH_BIN: dshBin, CWEB_AGY_BIN: path.join(binDir, 'missing-agy') },
  });
  const liveCaps = await liveBridge.getPlatformCapabilities();
  assert.equal(liveCaps.dsh.mcp.length, 1);
  assert.equal(liveCaps.dsh.mcp[0].id, 'cweb_chatgpt');
  assert.match(liveCaps.dsh.mcp[0].technical, /@deepseek-ai\/dsh-mcp-client@0\.2\.2-test/);
  assert.ok(liveCaps.dsh.tools.some((tool) => tool.name === 'Plugin: @deepseek-ai/dsh-plan-mode' && tool.description === 'Real plan mode package from disk'));
  assert.ok(liveCaps.dsh.tools.some((tool) => tool.name === 'Plugin: sample-metrics' && tool.description === 'Disk linked bundle'));
  assert.ok(!liveCaps.dsh.tools.some((tool) => tool.technical.includes('deepseek-official/')));
});
