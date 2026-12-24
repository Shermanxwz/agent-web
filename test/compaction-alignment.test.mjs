import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { tierLedgerFile } from '../src/cold-turn-archive.mjs';
import { buildDshCompactionConfig } from '../src/custom-providers.mjs';

async function until(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

async function createBridgeHarness(t, { scriptBody = '', policy = { enabled: false, thresholdTokens: 200_000 }, extraEnv = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-compact-align-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'agent.mjs');
  const logFile = path.join(dir, 'invocations.jsonl');
  const fullScript = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');
record({ kind: 'spawn', argv: process.argv.slice(2) });
${scriptBody}
`;
  await writeFile(bin, fullScript, { mode: 0o755 });

  let currentPolicy = { ...policy };
  const messages = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    getContextPolicy: () => currentPolicy,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_AGY_BIN: bin,
      CWEB_DSH_BIN: bin,
      CWEB_AGY_AUTH: '1',
      ...extraEnv,
    },
    publishNotification: (msg) => messages.push(structuredClone(msg)),
  });
  await bridge.customProviders.save({ id: 'deepseek', preset: 'deepseek', apiKey: 'fixture-key', models: [{ id: 'deepseek-flash', contextWindow: 1048576 }, { id: 'deepseek-v4-pro', contextWindow: 1048576 }] });
  t.after(async () => { await bridge.prepareShutdown(); });

  const readLog = async () => {
    try {
      const raw = await readFile(logFile, 'utf8');
      return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  return {
    dir,
    bin,
    bridge,
    messages,
    readLog,
    setPolicy: (next) => { currentPolicy = { ...next }; },
  };
}

const AGY_ACP_HANDLER = `
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  let sid = 'agy-acp-s1';
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    record({ kind: 'agy_acp', method: msg.method, params: msg.params });
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/resume') {
      if (msg.params?.sessionId) sid = msg.params.sessionId;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: sid,
          models: { currentModelId: 'gemini-4-hydrogen', availableModels: [{ modelId: 'gemini-4-hydrogen' }, { modelId: 'claude-opus-4-6' }] },
          modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] },
        },
      });
      return;
    }
    if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option' || msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'session/prompt') {
      const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const tf = path.join(logsDir, 'transcript.jsonl');
      if (process.env.TEST_WRITE_ACP_CHECKPOINT === '1') {
        fs.appendFileSync(tf, JSON.stringify({ step_index: 5, type: 'CHECKPOINT', status: 'DONE' }) + '\\n', 'utf8');
      } else {
        fs.appendFileSync(tf, JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 900, output_tokens: 100, total_tokens: 1000 }) + '\\n', 'utf8');
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy reply' } } },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });
`;

const AGY_DUAL_SCRIPT = `
const args = process.argv.slice(2);
const gIdx = args.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? args[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
if (args[0] === 'acp') {
${AGY_ACP_HANDLER}
} else {
  const pIdx = args.indexOf('-p');
  const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
  const cIdx = args.indexOf('--conversation');
  const convId = cIdx >= 0 ? args[cIdx + 1] : 'agy-cli-s1';
  if (prompt === '/compact') {
    console.log(JSON.stringify({ type: 'step_update', step_index: 1, state: 'STATE_DONE', compaction_info: { compacted_at_step_indices: [0, 1] } }));
    console.log(JSON.stringify({ type: 'result', conversation_id: convId, output: 'Compacted' }));
    process.exit(0);
  }
  console.log(JSON.stringify({ type: 'init', conversation_id: convId }));
  console.log(JSON.stringify({ type: 'result', conversation_id: convId, output: 'done' }));
  process.exit(0);
}
`;

test('AGY native compaction aligns: preserves same-model session at 80% when policy off, runs official /compact on downshift & caught-up mixed threads, and detects live CHECKPOINT in ACP', async (t) => {
  const { dir, bridge, messages, readLog } = await createBridgeHarness(t, {
    scriptBody: AGY_DUAL_SCRIPT,
    policy: { enabled: false, thresholdTokens: 200_000 },
  });
  bridge.ensureOfficialAgyModelCatalog = async () => null;
  bridge.resolveOfficialAgyContextWindow = (model) => (String(model).includes('claude') ? 200_000 : 1_048_576);
  const codex = { request: async () => ({ thread: { id: 't-agy', cwd: dir, turns: [{ id: 'codex-t1', items: [{ id: 'cm1', type: 'agentMessage', text: 'codex turn' }] }] } }) };

  const writeAgyTranscript = async (sid, inputTokens) => {
    const logsDir = path.join(dir, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: inputTokens, output_tokens: 100, total_tokens: inputTokens + 100 })}\n`,
      'utf8',
    );
  };

  // 1) Caught-up mixed session (Codex Turn 1 -> AGY Turn 2 with lastAgySyncedTurnCount=2)
  //    Same-model continuation at 850k/1M (~81%) with policy.enabled=false MUST NOT trigger Web reset or /compact
  await writeAgyTranscript('agy-mixed-1', 850_000);
  await bridge.writeLedger('t-agy', {
    ...bridge.defaultLedger(),
    lastModel: 'agy/gemini-4-hydrogen',
    agySessionId: 'agy-mixed-1',
    lastAgySyncedTurnCount: 2,
    estimatedInputTokens: 850_000,
    externalTurns: [{
      id: 'agy-t2', turnId: 'agy-t2', engine: 'agy', model: 'agy/gemini-4-hydrogen', status: 'completed',
      items: [{ id: 'au2', type: 'userMessage', content: [{ type: 'text', text: 'agy step' }] }],
    }],
  }, dir);

  await bridge.startExternalTurn({
    threadId: 't-agy',
    codex,
    stateDir: dir,
    params: { threadId: 't-agy', model: 'agy/gemini-4-hydrogen', input: [{ type: 'text', text: 'keep going' }] },
  });
  await until(() => messages.some((m) => m.method === 'turn/completed'));
  let logs = await readLog();
  assert.equal(logs.some((e) => e.kind === 'spawn' && e.argv.includes('/compact')), false);
  assert.equal((await bridge.readLedger('t-agy', dir)).agySessionId, 'agy-mixed-1');

  // 2) Manual compact on a mixed Codex + AGY thread builds unified compactedSummary covering both engines,
  //    while manual compact on a pure AGY thread runs official agy -p "/compact" & preserves agySessionId
  messages.length = 0;
  await bridge.writeLedger('t-agy-pure', {
    ...bridge.defaultLedger(),
    lastModel: 'agy/gemini-4-hydrogen',
    agySessionId: 'agy-pure-1',
    lastAgySyncedTurnCount: 1,
    estimatedInputTokens: 300_000,
    externalTurns: [{
      id: 'agy-p1', turnId: 'agy-p1', engine: 'agy', model: 'agy/gemini-4-hydrogen', status: 'completed',
      items: [{ id: 'apu1', type: 'userMessage', content: [{ type: 'text', text: 'pure agy step' }] }],
    }],
  }, dir);
  const pureCodex = { request: async () => ({ thread: { id: 't-agy-pure', cwd: dir, turns: [] } }) };
  await bridge.compactThread({ threadId: 't-agy-pure', params: { threadId: 't-agy-pure' }, codex: pureCodex, stateDir: dir });
  logs = await readLog();
  assert.ok(logs.some((e) => e.kind === 'spawn' && e.argv.includes('/compact') && e.argv.includes('agy-pure-1')));
  assert.equal((await bridge.readLedger('t-agy-pure', dir)).agySessionId, 'agy-pure-1');
  assert.equal((await bridge.readLedger('t-agy-pure', dir)).compactedSummary, null);

  // 3) Intra-AGY downshift: even on the mixed Codex+AGY thread, switching 1M Gemini (300k tokens) -> 200k Claude
  //    proactively triggers official agy -p /compact in-place while preserving agySessionId and mixed context
  messages.length = 0;
  await writeAgyTranscript('agy-mixed-1', 300_000);
  await bridge.updateLedger('t-agy', dir, (l) => {
    l.lastAgySyncedTurnCount = 3;
    l.lastModel = 'agy/gemini-4-hydrogen';
  });
  // The browser persists the target model before sending the next message.
  await bridge.setExternalThreadModel('t-agy', 'agy/claude-opus-4-6', 'high', dir);
  await bridge.startExternalTurn({
    threadId: 't-agy',
    codex,
    stateDir: dir,
    params: { threadId: 't-agy', model: 'agy/claude-opus-4-6', input: [{ type: 'text', text: 'run on claude' }] },
  });
  await until(() => messages.some((m) => m.method === 'turn/completed'));
  logs = await readLog();
  assert.ok(logs.some((e) => e.kind === 'spawn' && e.argv.includes('/compact') && e.argv.includes('agy-mixed-1')));
  assert.equal((await bridge.readLedger('t-agy', dir)).agySessionId, 'agy-mixed-1');
  assert.equal((await bridge.readLedger('t-agy', dir)).compactedSummary, null);

  // Manual compact on the mixed Codex + AGY thread unifies both engines cleanly
  await bridge.compactThread({ threadId: 't-agy', params: { threadId: 't-agy' }, codex, stateDir: dir });
  const mixedAfter = await bridge.readLedger('t-agy', dir);
  assert.equal(mixedAfter.agySessionId, null);
  assert.ok(mixedAfter.compactedSummary.includes('agy step'));

  // 4) Live agy acp CHECKPOINT detection without token usage fields emits contextCompaction, thread/compacted, and cleared usage
  const cpHarness = await createBridgeHarness(t, {
    scriptBody: AGY_DUAL_SCRIPT,
    extraEnv: { CWEB_AGY_ACP: '1', TEST_WRITE_ACP_CHECKPOINT: '1' },
  });
  const cpCodex = { request: async () => ({ thread: { id: 't-acp-cp', cwd: cpHarness.dir, turns: [] } }) };
  await cpHarness.bridge.startExternalTurn({
    threadId: 't-acp-cp',
    codex: cpCodex,
    stateDir: cpHarness.dir,
    params: { threadId: 't-acp-cp', model: 'agy/gemini-4-hydrogen', input: [{ type: 'text', text: 'long task' }] },
  });
  await until(() => cpHarness.messages.some((m) => m.method === 'turn/completed'));
  assert.ok(cpHarness.messages.some((m) => m.method === 'thread/compacted'));
  assert.ok(cpHarness.messages.some((m) => m.method === 'item/completed' && m.params?.item?.type === 'contextCompaction'));
  assert.ok(cpHarness.messages.some((m) => m.method === 'thread/tokenUsage/updated' && m.params?.tokenUsage?.cleared === true));
});

test('DSH honors contextPolicy threshold in plugin config and falls back to unified summary when mixed turns are unsynced', async (t) => {
  const cfgDefault = buildDshCompactionConfig({
    cwx_p1: { api: 'openai-completions', models: [{ id: 'm1', contextWindow: 131_072, maxTokens: 16_384 }] },
  });
  const cfgCapped = buildDshCompactionConfig({
    cwx_p1: { api: 'openai-completions', models: [{ id: 'm1', contextWindow: 131_072, maxTokens: 16_384 }] },
  }, { enabled: true, thresholdTokens: 48_000 });
  assert.ok(cfgCapped.modelPolicies[0].thresholdRatio < cfgDefault.modelPolicies[0].thresholdRatio);
  assert.ok(Math.abs(cfgCapped.modelPolicies[0].thresholdRatio - (48_000 / 131_072)) < 0.002);
  assert.ok(cfgCapped.thresholdRatio < cfgDefault.thresholdRatio);

  // Mixed turns: Turn 1 DSH -> Turn 2 AGY (unsynced to DSH), user switched back to custom/... and manually compacted
  const { dir, bridge, messages } = await createBridgeHarness(t);
  await bridge.writeLedger('t-dsh-mixed', {
    ...bridge.defaultLedger(),
    lastModel: 'custom/p1/m1',
    dshSessionId: 'dsh-stale-1',
    agySessionId: 'agy-latest-2',
    lastDshSyncedTurnCount: 1,
    externalTurns: [
      { id: 'd1', turnId: 'd1', engine: 'dsh', model: 'custom/p1/m1', status: 'completed', items: [{ id: 'du1', type: 'userMessage', content: [{ type: 'text', text: 'dsh task' }] }] },
      { id: 'a2', turnId: 'a2', engine: 'agy', model: 'agy/gemini-4-hydrogen', status: 'completed', items: [{ id: 'au2', type: 'userMessage', content: [{ type: 'text', text: 'agy task' }] }, { id: 'aa2', type: 'agentMessage', text: 'agy outcome' }] },
    ],
  }, dir);
  const codex = { request: async () => ({ thread: { id: 't-dsh-mixed', cwd: dir, turns: [] } }) };
  await bridge.compactThread({ threadId: 't-dsh-mixed', params: { threadId: 't-dsh-mixed' }, codex, stateDir: dir });
  const after = await bridge.readLedger('t-dsh-mixed', dir);
  assert.equal(after.dshSessionId, null);
  assert.ok(after.compactedSummary.includes('agy outcome'), 'unified summary preserves newer unsynced AGY turn');
  assert.ok(messages.some((m) => m.method === 'thread/compacted'));
});

test('cross-model switch never falsely compacts prior engine session and preserves lossless two-tier handoff beyond 10 turns', async (t) => {
  // 1) AGY at 350k tokens -> switch to DSH (dshSessionId=null) -> back to AGY preserves agySessionId cleanly
  const { dir, bridge, messages, readLog } = await createBridgeHarness(t, {
    scriptBody: `
const args = process.argv.slice(2);
const gIdx = args.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? args[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
if (args[0] === 'acp') {
${AGY_ACP_HANDLER}
} else {
  const send = obj => console.log(JSON.stringify({jsonrpc:'2.0',...obj}));
  readline.createInterface({input:process.stdin}).on('line',line=>{
    const m=JSON.parse(line);
    if(m.method==='session/query') {
      const sessionId=m.params.sessionId;
      if(m.params.contentBlocks[0]?.text?.startsWith('/'))return send({id:m.id,result:{kind:'command',execution:{result:{kind:'success'}}}});
      send({method:'session.event',params:{sessionId,event:{type:'assistant/message',data:{message:{content:[{type:'text',text:'dsh done'}]}}}}});
      return send({id:m.id,result:{kind:'turn'}});
    }
    if(m.method==='session/wait')send({method:'session.event',params:{sessionId:m.params.sessionId,event:{type:'turn/end',data:{reason:{kind:'completed'}}}}});
    if(m.id!==undefined)send({id:m.id,result:{}});
    if(m.method==='shutdown')process.exit(0);
  });
}
`,
    policy: { enabled: true, thresholdTokens: 200_000 },
    extraEnv: { CWEB_AGY_ACP: '1' },
  });
  const codex = { request: async () => ({ thread: { id: 't-switch', cwd: dir, turns: [] } }) };
  await bridge.writeLedger('t-switch', {
    ...bridge.defaultLedger(),
    lastModel: 'agy/gemini-4-hydrogen',
    agySessionId: 'agy-preserve-on-switch',
    lastAgySyncedTurnCount: 1,
    estimatedInputTokens: 350_000,
    lastTokenUsage: { engine: 'agy', model: 'agy/gemini-4-hydrogen', last: { inputTokens: 350_000 } },
    externalTurns: [{
      id: 'agy-1', turnId: 'agy-1', engine: 'agy', model: 'agy/gemini-4-hydrogen', status: 'completed',
      items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'first agy question' }] }, { id: 'a1', type: 'agentMessage', text: 'first agy answer' }],
    }],
  }, dir);

  await bridge.startExternalTurn({
    threadId: 't-switch',
    codex,
    stateDir: dir,
    params: { threadId: 't-switch', model: 'dsh/deepseek-flash', input: [{ type: 'text', text: 'ask harness next' }] },
  });
  await until(() => messages.some((m) => m.method === 'turn/completed'));

  const midLedger = await bridge.readLedger('t-switch', dir);
  assert.equal(midLedger.agySessionId, 'agy-preserve-on-switch', 'switching to DSH must NOT wipe high-token agySessionId');
  assert.ok(midLedger.dshSessionId);
  assert.equal(midLedger.compactedSummary, null);

  // Switch back to AGY: resumes existing agy-preserve-on-switch and injects only the DSH delta
  messages.length = 0;
  await bridge.startExternalTurn({
    threadId: 't-switch',
    codex,
    stateDir: dir,
    params: { threadId: 't-switch', model: 'agy/gemini-4-hydrogen', input: [{ type: 'text', text: 'back to agy' }] },
  });
  await until(() => messages.some((m) => m.method === 'turn/completed'));
  const logs = await readLog();
  const resumeReq = logs.find((e) => e.kind === 'agy_acp' && e.method === 'session/resume');
  assert.equal(resumeReq?.params?.sessionId, 'agy-preserve-on-switch');
  const promptReq = logs.find((e) => e.kind === 'agy_acp' && e.method === 'session/prompt');
  const sentText = promptReq.params.prompt.map((b) => b.text).join('\n');
  assert.match(sentText, /ask harness next/);
  assert.match(sentText, /dsh done/);
  assert.doesNotMatch(sentText, /first agy answer/, 'does not replay already-in-session AGY turn');

  // 2) Two-tier lossless bounded handoff when >12 unsynced turns exist (both buildIncrementalPromptForEngine & prepareCodexTurnHandoff)
  const manyTurns = Array.from({ length: 14 }, (_, idx) => ({
    id: `ext-${idx}`,
    turnId: `ext-${idx}`,
    engine: 'agy',
    model: 'agy/gemini-4-argon',
    status: 'completed',
    items: [
      { id: `u-${idx}`, type: 'userMessage', content: [{ type: 'text', text: `User milestone ${idx}` }] },
      { id: `a-${idx}`, type: 'agentMessage', text: `Answer detail ${idx}` },
    ],
  }));
  const bigLedger = {
    ...bridge.defaultLedger(),
    lastModel: 'agy/gemini-4-argon',
    lastSyncedTurnIndex: 0,
    lastDshSyncedTurnCount: 0,
    externalTurns: manyTurns,
  };
  await bridge.writeLedger('t-many', bigLedger, dir);

  const dshPrompt = bridge.buildIncrementalPromptForEngine({
    engine: 'dsh',
    officialTurns: [],
    ledger: bigLedger,
    userPrompt: 'continue work',
  }).prompt;
  assert.match(dshPrompt, /\[较早未同步跨模型轮次精简摘要：/);
  assert.match(dshPrompt, /User milestone 0/);
  assert.match(dshPrompt, /Answer detail 13/);

  const codexPrepared = await bridge.prepareCodexTurnHandoff('t-many', {
    threadId: 't-many',
    input: [{ type: 'text', text: 'back to codex' }],
  }, dir);
  const codexText = codexPrepared.input[0].text;
  assert.match(codexText, /\[较早未同步跨模型轮次精简摘要：/);
  assert.match(codexText, /User milestone 0/);
  assert.match(codexText, /Answer detail 13/);
});

test('cross-engine sync cursors stay aligned after cold-turn tiering in both directions and during compaction', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-cold-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridge = new ExternalAgentBridge({
    stateDir: dir,
    publishNotification: () => {},
  });
  t.after(() => bridge.closeColdArchives());

  const makeExtTurn = (idx, { engine = 'agy', model = 'agy/gemini-3-pro', tsBase = 1_700_000_000 } = {}) => ({
    id: `ext-${idx}`,
    turnId: `ext-${idx}`,
    engine,
    model,
    status: 'completed',
    startedAt: tsBase + idx * 10,
    completedAt: tsBase + idx * 10 + 5,
    items: [
      { id: `u-${idx}`, type: 'userMessage', content: [{ type: 'text', text: `External prompt #${idx}` }] },
      { id: `a-${idx}`, type: 'agentMessage', text: `External answer #${idx}` },
    ],
  });

  const initialTurns = Array.from({ length: 26 }, (_, idx) => makeExtTurn(idx));
  await bridge.writeLedger('t-cold', {
    ...bridge.defaultLedger(),
    agySessionId: 'sid-agy-cold',
    lastModel: 'agy/gemini-3-pro',
    lastSyncedTurnIndex: 26,
    lastAgySyncedTurnCount: 28,
    externalTurns: initialTurns,
  }, dir);

  const ledgerFile = bridge.ledgerPath('t-cold', dir);
  const tiered = tierLedgerFile({
    ledgerFile,
    stateDir: dir,
    threadId: 't-cold',
    keepHotTurns: 16,
    minTurns: 24,
    minBytes: 1,
  });
  assert.equal(tiered.tiered, true);
  assert.equal(tiered.turnsArchived, 10);
  assert.equal(tiered.hotTurnsRemaining, 16);

  // 1) Caught-up thread right after cold tiering must NOT drop or reset lastSyncedTurnIndex back to 16.
  const noOpPrepared = await bridge.prepareCodexTurnHandoff('t-cold', {
    threadId: 't-cold',
    input: [{ type: 'text', text: 'check caught up' }],
  }, dir);
  assert.equal(noOpPrepared.input[0].text, 'check caught up');
  assert.equal((await bridge.readLedger('t-cold', dir)).lastSyncedTurnIndex, 26);

  // 2) Two new external turns after tiering must be handed off to Codex (not sliced away as []).
  await bridge.updateLedger('t-cold', dir, (latest) => {
    latest.externalTurns.push(makeExtTurn(26), makeExtTurn(27));
  });
  let sentToCodex = null;
  await bridge.sendCodexTurn({
    threadId: 't-cold',
    stateDir: dir,
    params: { threadId: 't-cold', input: [{ type: 'text', text: 'continue in codex' }] },
    send: async (p) => { sentToCodex = p.input[0].text; return { turn: { id: 'codex-28' } }; },
  });
  assert.match(sentToCodex, /External prompt #26/);
  assert.match(sentToCodex, /External answer #27/);
  assert.doesNotMatch(sentToCodex, /External prompt #25/);
  assert.equal((await bridge.readLedger('t-cold', dir)).lastSyncedTurnIndex, 28);

  // 3) Returning from Codex to AGY after cold tiering must deliver the new Codex turn and advance absolute nextSyncedCount.
  const ledgerAfterCodex = await bridge.readLedger('t-cold', dir);
  const officialTurns = [
    {
      id: 'codex-old-1',
      status: 'completed',
      startedAt: 1_699_999_900,
      items: [
        { id: 'cu-0', type: 'userMessage', content: [{ type: 'text', text: 'Old codex 1' }] },
        { id: 'ca-0', type: 'agentMessage', text: 'Old codex reply 1' },
      ],
    },
    {
      id: 'codex-old-2',
      status: 'completed',
      startedAt: 1_699_999_950,
      items: [
        { id: 'cu-1', type: 'userMessage', content: [{ type: 'text', text: 'Old codex 2' }] },
        { id: 'ca-1', type: 'agentMessage', text: 'Old codex reply 2' },
      ],
    },
    {
      id: 'codex-new-28',
      status: 'completed',
      startedAt: 1_700_000_999,
      items: [
        { id: 'cu-28', type: 'userMessage', content: [{ type: 'text', text: 'continue in codex' }] },
        { id: 'ca-28', type: 'agentMessage', text: 'Codex finished schema migration' },
      ],
    },
  ];
  // 2 old official + 26 initial external = 28 synced; +2 new external (26,27) + 1 new codex (28) = 31 total chronological (10 cold + 21 hot/official).
  const agyBuilt = bridge.buildIncrementalPromptForEngine({
    engine: 'agy',
    officialTurns,
    ledger: ledgerAfterCodex,
    userPrompt: 'verify migration in agy',
  });
  assert.match(agyBuilt.prompt, /Codex finished schema migration/);
  assert.doesNotMatch(agyBuilt.prompt, /Old codex reply 1/);
  assert.doesNotMatch(agyBuilt.prompt, /External prompt #26/, 'own-engine turns already in session are excluded');
  assert.equal(agyBuilt.nextSyncedCount, 32);

  // 4) First-ever switch to Codex when lastSyncedTurnIndex < coldTurnCount pulls unsynced cold turns too.
  await bridge.updateLedger('t-cold', dir, (latest) => {
    latest.lastSyncedTurnIndex = 0;
  });
  const firstCodexPrepared = await bridge.prepareCodexTurnHandoff('t-cold', {
    threadId: 't-cold',
    input: [{ type: 'text', text: 'first codex read' }],
  }, dir);
  assert.match(firstCodexPrepared.input[0].text, /External prompt #0/);
  assert.match(firstCodexPrepared.input[0].text, /External answer #27/);

  // 5) Fallback compaction on a cold-tiered thread preserves absolute coordinates.
  await bridge.updateLedger('t-cold', dir, (latest) => {
    latest.compactedAtTurnCount = 28;
    latest.agySessionId = null;
  });
  const fakeCodex = {
    request: async (method) => {
      if (method === 'thread/read') return { thread: { id: 't-cold', cwd: dir, turns: officialTurns } };
      return {};
    },
  };
  await bridge.compactThread({ codex: fakeCodex, threadId: 't-cold', stateDir: dir });
  const compactedLedger = await bridge.readLedger('t-cold', dir);
  assert.match(compactedLedger.compactedSummary, /Codex finished schema migration/);
  assert.doesNotMatch(compactedLedger.compactedSummary, /Old codex reply 1/);
  assert.equal(compactedLedger.compactedAtTurnCount, 31);
  assert.equal(compactedLedger.lastAgySyncedTurnCount, 31);
  assert.equal(compactedLedger.lastSyncedTurnIndex, 28);
});

test('cross-engine handoff and compacted summaries preserve failed/interrupted status and error messages', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-fail-handoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridge = new ExternalAgentBridge({
    stateDir: dir,
    publishNotification: () => {},
  });

  // 1) Failed + interrupted external turns handed off to Codex must show error/status, never "(已完成操作)".
  const extTurns = [
    ...Array.from({ length: 11 }, (_, idx) => ({
      id: `ext-old-${idx}`,
      turnId: `ext-old-${idx}`,
      engine: 'agy',
      model: 'agy/gemini-3-pro',
      status: idx === 0 ? 'failed' : 'completed',
      error: idx === 0 ? { message: 'older upstream boom 502' } : null,
      items: [
        { id: `u-${idx}`, type: 'userMessage', content: [{ type: 'text', text: `Task ${idx}` }] },
        ...(idx === 0 ? [] : [{ id: `a-${idx}`, type: 'agentMessage', text: `Done ${idx}` }]),
      ],
    })),
    {
      id: 'ext-fail',
      turnId: 'ext-fail',
      engine: 'agy',
      model: 'agy/gemini-3-pro',
      status: 'failed',
      error: { message: 'HTTP 429 Too Many Requests' },
      items: [
        { id: 'uf', type: 'userMessage', content: [{ type: 'text', text: 'Deploy hotfix' }] },
      ],
    },
    {
      id: 'ext-int',
      turnId: 'ext-int',
      engine: 'dsh',
      model: 'dsh/deepseek-v4-pro',
      status: 'interrupted',
      error: { message: '服务重启后任务已停止，请确认工作进度后继续。' },
      items: [
        { id: 'ui', type: 'userMessage', content: [{ type: 'text', text: 'Run full migration' }] },
      ],
    },
  ];
  await bridge.writeLedger('t-err', {
    ...bridge.defaultLedger(),
    lastModel: 'dsh/deepseek-v4-pro',
    lastSyncedTurnIndex: 0,
    externalTurns: extTurns,
  }, dir);

  const codexPrepared = await bridge.prepareCodexTurnHandoff('t-err', {
    threadId: 't-err',
    input: [{ type: 'text', text: 'pick up from codex' }],
  }, dir);
  const codexText = codexPrepared.input[0].text;
  assert.match(codexText, /失败: older upstream boom 502/);
  assert.match(codexText, /状态：执行失败/);
  assert.match(codexText, /报错：HTTP 429 Too Many Requests/);
  assert.match(codexText, /状态：已中断/);
  assert.match(codexText, /中断原因：服务重启后任务已停止/);
  assert.doesNotMatch(codexText, /Deploy hotfix[\s\S]{0,120}\(已完成操作\)/);
  assert.doesNotMatch(codexText, /Run full migration[\s\S]{0,120}\(已完成操作\)/);

  // 2) Failed Codex turn handed off to an external engine must also preserve status and error details.
  const built = bridge.buildIncrementalPromptForEngine({
    engine: 'agy',
    officialTurns: [
      {
        id: 'codex-fail-1',
        status: 'failed',
        error: { message: 'Context window exceeded', additionalDetails: '200k limit' },
        items: [
          { id: 'cu-f', type: 'userMessage', content: [{ type: 'text', text: 'Analyze huge dump' }] },
        ],
      },
    ],
    ledger: {
      ...bridge.defaultLedger(),
      agySessionId: 'sid-agy-err',
      lastAgySyncedTurnCount: 0,
    },
    userPrompt: 'retry in agy',
  });
  assert.match(built.prompt, /状态：执行失败/);
  assert.match(built.prompt, /报错：Context window exceeded \(200k limit\)/);
  assert.doesNotMatch(built.prompt, /\(已完成操作\)/);
});
