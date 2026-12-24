import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import {
  AgyAcpSessionPool,
  buildMultiHunkUnifiedDiff,
  buildEditArgsPreviewDiffs,
  extractAgyAcpToolOutput,
  agyCapabilitiesSupportFork,
  agyCapabilitiesSupportLogout,
} from '../src/agy-acp-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  const tryPort = (attempt) => new Promise((resolve, reject) => {
    const port = 15_000 + Math.floor(Math.random() * 20_000);
    const server = net.createServer();
    server.once('error', (error) => (attempt < 20 ? resolve(tryPort(attempt + 1)) : reject(error)));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });
  return tryPort(0);
}

async function until(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

async function createMockAcpHarness(t, handlerScriptBody, extraEnv = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-1523-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binary = path.join(dir, 'agy');
  const rpcLogFile = path.join(dir, 'rpc-log.jsonl');
  const geminiHome = path.join(dir, '.gemini');
  await mkdir(path.join(geminiHome, 'antigravity-cli'), { recursive: true });
  await writeFile(path.join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ access_token: 'ok' }), 'utf8');

  const fullScript = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

if (process.argv[2] === 'models') {
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\n');
  process.exit(0);
}
if (process.argv[2] === 'usage' || process.argv.includes('/credits')) {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [], remaining_credits: 0 } } }) + '\\n');
  process.exit(0);
}

const rpcLogPath = ${JSON.stringify(rpcLogFile)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
let nextReqId = 1;
const serverPending = new Map();
const callClient = (method, params) => new Promise((resolve, reject) => {
  const id = 'srv-' + (nextReqId++);
  serverPending.set(id, { resolve, reject });
  send({ jsonrpc: '2.0', id, method, params });
});
const logRpc = (msg) => {
  fs.appendFileSync(rpcLogPath, JSON.stringify({ pid: process.pid, ...msg }) + '\\n', 'utf8');
};

${handlerScriptBody}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && msg.method === undefined) {
    const p = serverPending.get(msg.id);
    if (p) {
      serverPending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
    return;
  }
  logRpc(msg);
  await handleIncoming(msg);
});
`;
  await writeFile(binary, fullScript, { mode: 0o755 });

  const messages = [];
  const serverRequests = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_GEMINI_HOME: geminiHome,
      CWEB_AGY_BIN: binary,
      CWEB_AGY_ACP: '1',
      CWEB_EXTERNAL_AGENTS: '1',
      ...extraEnv,
    },
    publishNotification: (message) => messages.push(structuredClone(message)),
    publishServerRequest: (req) => serverRequests.push(structuredClone(req)),
  });
  t.after(async () => {
    await bridge.prepareShutdown().catch(() => {});
  });

  const readRpcLog = async () => {
    const raw = await readFile(rpcLogFile, 'utf8').catch(() => '');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  return { dir, geminiHome, binary, bridge, messages, serverRequests, readRpcLog };
}

test('unit: AGY 1.5.22/1.5.23 helpers merge multi-hunk diffs, parse Edits arrays, and inspect capabilities', () => {
  assert.equal(agyCapabilitiesSupportFork({ sessionCapabilities: { fork: {} } }), true);
  assert.equal(agyCapabilitiesSupportFork({ session_capabilities: { fork: {} } }), true);
  assert.equal(agyCapabilitiesSupportFork({ sessionCapabilities: { resume: {} } }), false);
  assert.equal(agyCapabilitiesSupportLogout({ auth: { logout: {} } }), true);
  assert.equal(agyCapabilitiesSupportLogout({ auth: {} }), false);

  const merged = buildMultiHunkUnifiedDiff('/app/a.js', [
    { oldText: 'const a = 1;', newText: 'const a = 2;' },
    { oldText: 'const b = 10;', newText: 'const b = 20;' },
  ]);
  assert.equal(merged.match(/^--- \/app\/a\.js/gm)?.length, 1, 'single file header for multi-hunk diff');
  assert.ok(merged.includes('-const a = 1;\n+const a = 2;'));
  assert.ok(merged.includes('-const b = 10;\n+const b = 20;'));

  const extracted = extractAgyAcpToolOutput({
    kind: 'edit',
    content: [
      { type: 'diff', path: '/app/a.js', oldText: 'line1\noldA\nline3', newText: 'line1\nnewA\nline3' },
      { type: 'diff', path: '/app/a.js', oldText: 'line8\noldB\nline10', newText: 'line8\nnewB\nline10' },
      { type: 'diff', path: '/app/b.js', oldText: '', newText: 'brand new file' },
    ],
  });
  assert.equal(extracted.diffs.length, 2, 'same-file hunks must consolidate into 1 file entry');
  assert.equal(extracted.diffs[0].path, '/app/a.js');
  assert.equal(extracted.diffs[0].hunkCount, 2);
  assert.equal(extracted.diffs[0].kind.type, 'update');
  assert.ok(extracted.diffs[0].diff.includes('-oldA\n+newA'));
  assert.ok(extracted.diffs[0].diff.includes('-oldB\n+newB'));
  assert.equal(extracted.diffs[1].path, '/app/b.js');
  assert.equal(extracted.diffs[1].kind.type, 'add');
  assert.equal(extracted.diffs[1].hunkCount, undefined);

  const fromArgs = buildEditArgsPreviewDiffs({
    Path: '/app/c.js',
    Edits: [
      { Target: 'foo()', Replacement: 'bar()' },
      { Target: 'baz()', Replacement: 'qux()' },
    ],
  }, { toolName: 'edit_file', kind: 'edit' });
  assert.equal(fromArgs.length, 1);
  assert.equal(fromArgs[0].path, '/app/c.js');
  assert.equal(fromArgs[0].hunkCount, 2);
  assert.ok(fromArgs[0].diff.includes('-foo()\n+bar()'));
  assert.ok(fromArgs[0].diff.includes('-baz()\n+qux()'));
});

test('AGY 1.5.22 interactive edit_file permission emits item/fileChange/requestApproval with consolidated multi-hunk diff preview', async (t) => {
  const script = `
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, fork: {} }, auth: { logout: {} } },
    });
  } else if (method === 'session/new') {
    reply(id, {
      sessionId: 'sess-perm-diff',
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }] },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
    });
  } else if (method === 'session/prompt') {
    const tc = {
      toolCallId: 'tc-edit-1',
      title: 'edit_file /repo/src/demo.js',
      kind: 'edit',
      rawInput: {
        Path: '/repo/src/demo.js',
        Edits: [
          { Target: 'const x = 1;', Replacement: 'const x = 2;' },
          { Target: 'const y = 3;', Replacement: 'const y = 4;' },
        ],
      },
      content: [
        { type: 'diff', path: '/repo/src/demo.js', oldText: 'const x = 1;', newText: 'const x = 2;' },
        { type: 'diff', path: '/repo/src/demo.js', oldText: 'const y = 3;', newText: 'const y = 4;' },
      ],
    };
    const permRes = await callClient('session/request_permission', {
      sessionId: params.sessionId,
      toolCall: tc,
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    });
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'tool_call', ...tc, status: 'completed' },
    });
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM=' + JSON.stringify(permRes) } },
    });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;
  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.startExternalTurn({
    threadId: 't-perm-diff',
    autonomous: false,
    codex: { request: async () => ({ thread: { id: 't-perm-diff', cwd: harness.dir, turns: [] } }) },
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: 'Apply two edits' }] },
  });

  await until(() => harness.serverRequests.length === 1);
  const req = harness.serverRequests[0];
  assert.equal(req.method, 'item/fileChange/requestApproval');
  assert.equal(req.params.grantRoot, '/repo/src/demo.js');
  assert.equal(req.params.changes.length, 1);
  assert.equal(req.params.changes[0].hunkCount, 2);
  assert.ok(req.params.changes[0].diff.includes('-const x = 1;\n+const x = 2;'));
  assert.ok(req.params.changes[0].diff.includes('-const y = 3;\n+const y = 4;'));

  harness.bridge.respondToServerRequest(req.id, { decision: 'accept' });
  await until(() => !harness.bridge.activeRuns.size);

  const completed = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(completed?.status, 'completed');
  const fc = (completed.items || []).find((it) => it.type === 'fileChange');
  assert.ok(fc, 'expected fileChange item');
  assert.equal(fc.changes.length, 1, 'multi-hunk edit on same file renders as 1 changed file');
  assert.equal(fc.changes[0].hunkCount, 2);
  const replyText = (completed.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(replyText.includes('allow_once'));
});

test('AGY 1.5.23 warm-session JSON-RPC -32002 on session/set_config_option and session/prompt auto-recovers with ledger hydration', async (t) => {
  const script = `
let activeSid = '';
let newCount = 0;
let failNextConfigWith32002 = false;
let failNextPromptWith32002 = false;
let armedConfigOnce = false;
let armedPromptOnce = false;

async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, fork: {} }, auth: { logout: {} } },
    });
  } else if (method === 'session/new') {
    newCount += 1;
    activeSid = 'sess-hot-' + newCount;
    reply(id, {
      sessionId: activeSid,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      configOptions: [
        { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] },
        { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
      ],
    });
  } else if (method === 'session/set_config_option') {
    if (failNextConfigWith32002) {
      failNextConfigWith32002 = false;
      replyError(id, -32002, 'Unknown sessionId on set_config_option: ' + params.sessionId);
      return;
    }
    reply(id, {
      configOptions: [
        { id: 'model', currentValue: params.configId === 'model' ? params.value : 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] },
        { id: 'thought_level', currentValue: params.configId === 'thought_level' ? params.value : 'high', options: [{ value: 'low' }, { value: 'high' }] },
      ],
    });
  } else if (method === 'session/close') {
    reply(id, {});
  } else if (method === 'session/prompt') {
    const text = (params.prompt || []).map((b) => b.text || '').join('\\n');
    if (failNextPromptWith32002) {
      failNextPromptWith32002 = false;
      replyError(id, -32002, 'Unknown sessionId on prompt: ' + params.sessionId);
      return;
    }
    if (!armedConfigOnce && text.includes('ARM_CONFIG_32002')) { armedConfigOnce = true; failNextConfigWith32002 = true; }
    if (!armedPromptOnce && text.includes('ARM_PROMPT_32002')) { armedPromptOnce = true; failNextPromptWith32002 = true; }
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SID=' + params.sessionId + ' PROMPT=' + text } },
    });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;
  const harness = await createMockAcpHarness(t, script);
  const codex = { request: async () => ({ thread: { id: 't-hot-32002', cwd: harness.dir, turns: [] } }) };

  // Turn 1: establishes warm session sess-hot-1 and arms -32002 for next set_config_option
  await harness.bridge.startExternalTurn({
    threadId: 't-hot-32002',
    codex,
    params: { model: 'agy/gemini-4-neon', effort: 'high', input: [{ type: 'text', text: 'Remember CODEWORD-ZETA9 ARM_CONFIG_32002' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);
  assert.equal((await harness.bridge.readLedger('t-hot-32002')).agySessionId, 'sess-hot-1');

  // Turn 2: switches model on same warm worker -> hits -32002 in session/set_config_option -> auto-creates sess-hot-2 with ledger hydration
  await harness.bridge.startExternalTurn({
    threadId: 't-hot-32002',
    codex,
    params: { model: 'agy/gemini-4-carbon', effort: 'high', input: [{ type: 'text', text: 'Switch model and ARM_PROMPT_32002' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);
  const turn2 = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(turn2?.status, 'completed');
  const turn2Reply = (turn2.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(turn2Reply.includes('SID=sess-hot-2'), `expected recovered session sess-hot-2, got: ${turn2Reply}`);
  assert.ok(turn2Reply.includes('CODEWORD-ZETA9'), 'must re-hydrate ledger context after set_config_option -32002');

  // Turn 3: same model/effort/mode -> hits -32002 directly in session/prompt -> resets and retries on sess-hot-3 with ledger hydration
  await harness.bridge.startExternalTurn({
    threadId: 't-hot-32002',
    codex,
    params: { model: 'agy/gemini-4-carbon', effort: 'high', input: [{ type: 'text', text: 'Final check after prompt 32002' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);
  const turn3 = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(turn3?.status, 'completed');
  const turn3Reply = (turn3.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(turn3Reply.includes('SID=sess-hot-3'), `expected recovered session sess-hot-3, got: ${turn3Reply}`);
  assert.ok(turn3Reply.includes('CODEWORD-ZETA9'), 'must re-hydrate ledger context after session/prompt -32002');
  assert.equal((await harness.bridge.readLedger('t-hot-32002')).agySessionId, 'sess-hot-3');
});

test('AGY 1.5.21/1.5.23 logout closes warm ACP pool, calls official ACP logout RPC, clears cached metadata, and keeps pool usable', async (t) => {
  const script = `
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, fork: {} }, auth: { logout: {} } },
    });
  } else if (method === 'session/new') {
    reply(id, {
      sessionId: 'sess-before-logout',
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
    });
  } else if (method === 'session/prompt') {
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Logged in turn ok' } },
    });
    reply(id, { stopReason: 'end_turn' });
  } else if (method === 'session/close') {
    reply(id, {});
  } else if (method === 'logout') {
    const gemIdx = process.argv.indexOf('--gemini-dir');
    const gemDir = gemIdx >= 0 ? process.argv[gemIdx + 1] : path.join(process.env.HOME || '', '.gemini');
    try { fs.rmSync(path.join(gemDir, 'antigravity-cli', 'antigravity-oauth-token'), { force: true }); } catch {}
    try { fs.rmSync(path.join(gemDir, 'antigravity-cli', 'cached-account-meta.json'), { force: true }); } catch {}
    reply(id, {});
  }
}
`;
  const harness = await createMockAcpHarness(t, script);
  const cachedMetaFile = path.join(harness.geminiHome, 'antigravity-cli', 'cached-account-meta.json');
  await writeFile(cachedMetaFile, JSON.stringify({ email: 'old@example.com' }), 'utf8');

  await harness.bridge.startExternalTurn({
    threadId: 't-logout',
    codex: { request: async () => ({ thread: { id: 't-logout', cwd: harness.dir, turns: [] } }) },
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: 'Hello before logout' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);
  assert.equal(harness.bridge.agyAcpPool.entries.size, 1, 'warm ACP session should be cached before logout');

  const logoutRes = await harness.bridge.logoutExternalEngine({ engine: 'agy' });
  assert.equal(logoutRes.ok, true);
  assert.equal(logoutRes.usedOfficialLogout, true);
  assert.equal(logoutRes.authenticated, false);
  assert.equal(harness.bridge.agyAcpPool.entries.size, 0, 'warm ACP pool must be emptied on logout');
  assert.equal(harness.bridge.agyAcpPool.closing, false, 'pool must remain reusable after logout');
  assert.equal(fs.existsSync(cachedMetaFile), false, 'official ACP logout RPC must clear cached account metadata');

  const rpcLog = await harness.readRpcLog();
  assert.ok(rpcLog.some((r) => r.method === 'session/close' && r.params?.sessionId === 'sess-before-logout'));
  assert.ok(rpcLog.some((r) => r.method === 'logout'));
});

test('AGY 1.5.23 gateway /api/rpc thread/fork supports pure AGY threads via ACP session/fork and rejects mid-turn/unsupported forks fail-closed', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-fork-gw-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const workspaceDir = path.join(dir, 'workspace');
  const stateDir = path.join(dir, 'state');
  const configDir = path.join(dir, 'config');
  const geminiHome = path.join(dir, '.gemini');
  const binDir = path.join(dir, 'bin');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(path.join(geminiHome, 'antigravity-cli'), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(path.join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ access_token: 'ok' }), 'utf8');

  const flagNoFork = path.join(dir, 'disable-fork.flag');
  const rpcLogFile = path.join(dir, 'agy-fork-rpc.jsonl');
  const mockAgy = path.join(binDir, 'agy');
  await writeFile(mockAgy, `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

if (process.argv[2] === 'models') {
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n');
  process.exit(0);
}
if (process.argv[2] === 'usage' || process.argv.includes('/credits')) {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [], remaining_credits: 0 } } }) + '\\n');
  process.exit(0);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const log = (m) => fs.appendFileSync(${JSON.stringify(rpcLogFile)}, JSON.stringify(m) + '\\n', 'utf8');
let forkSeq = 0;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  log(msg);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const forkCap = fs.existsSync(${JSON.stringify(flagNoFork)}) ? {} : { fork: {} };
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, ...forkCap }, auth: { logout: {} } },
    });
  } else if (method === 'session/new') {
    reply(id, {
      sessionId: 'agy-orig-sess-1',
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
    });
  } else if (method === 'session/fork') {
    forkSeq += 1;
    reply(id, {
      sessionId: 'agy-fork-sess-' + forkSeq + '-' + params.sessionId,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
    });
  } else if (method === 'session/resume') {
    reply(id, {
      sessionId: params.sessionId,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
    });
  } else if (method === 'session/close') {
    reply(id, {});
  } else if (method === 'session/prompt') {
    const txt = (params.prompt || []).map((b) => b.text || '').join('\\n');
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK[' + params.sessionId + ']:' + txt } },
    });
    reply(id, { stopReason: 'end_turn' });
  }
});
`, { mode: 0o755 });

  // Minimal mock codex binary for schema export + disabled or idle app-server
  const mockCodex = path.join(binDir, 'codex');
  await writeFile(mockCodex, `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.172.0'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const outIdx = args.indexOf('--out');
  const outDir = args[outIdx + 1];
  fs.mkdirSync(outDir, { recursive: true });
  const req = (m, p) => ({ title: m, type: 'object', required: ['method', 'params'], properties: { method: { enum: [m] }, params: { $ref: '#/definitions/' + p } } });
  const empty = { type: 'object', properties: {} };
  const schema = {
    oneOf: [
      req('initialize', 'Empty'),
      req('model/list', 'Empty'),
      req('thread/start', 'ThreadStart'),
      req('thread/read', 'ThreadRead'),
      req('thread/list', 'Empty'),
      req('thread/fork', 'ThreadFork'),
      req('thread/delete', 'ThreadDelete'),
      req('turn/start', 'TurnStart'),
      req('mcpServerStatus/list', 'Empty'),
      req('mcpServer/resource/read', 'Empty'),
      req('mcpServer/tool/call', 'Empty'),
    ],
    definitions: {
      Empty: empty,
      ThreadStart: { type: 'object', properties: { cwd: { type: 'string' }, model: { type: 'string' }, name: { type: 'string' } } },
      ThreadRead: { type: 'object', required: ['threadId'], properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } } },
      ThreadFork: { type: 'object', required: ['threadId'], properties: { threadId: { type: 'string' }, lastTurnId: { type: 'string' }, cwd: { type: 'string' }, name: { type: 'string' } } },
      ThreadDelete: { type: 'object', required: ['threadId'], properties: { threadId: { type: 'string' } } },
      TurnStart: { type: 'object', required: ['threadId', 'input'], properties: { threadId: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, input: { type: 'array' } } },
    },
  };
  fs.writeFileSync(path.join(outDir, 'ClientRequest.json'), JSON.stringify(schema));
  fs.writeFileSync(path.join(outDir, 'ClientNotification.json'), JSON.stringify({ oneOf: [] }));
  fs.writeFileSync(path.join(outDir, 'ServerRequest.json'), JSON.stringify({ oneOf: [] }));
  fs.writeFileSync(path.join(outDir, 'ServerNotification.json'), JSON.stringify({ oneOf: [] }));
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const outIdx = args.indexOf('--out');
  const outDir = args[outIdx + 1];
  fs.mkdirSync(outDir, { recursive: true });
  const methods = ['initialize', 'model/list', 'thread/start', 'thread/read', 'thread/list', 'thread/fork', 'thread/delete', 'turn/start', 'mcpServerStatus/list', 'mcpServer/resource/read', 'mcpServer/tool/call'];
  fs.writeFileSync(path.join(outDir, 'ClientRequest.ts'), 'export type ClientRequest = ' + methods.map((m) => '{ "method": "' + m + '" }').join(' | ') + ';\\n');
  fs.writeFileSync(path.join(outDir, 'ClientNotification.ts'), 'export type ClientNotification = never;\\n');
  fs.writeFileSync(path.join(outDir, 'ServerRequest.ts'), 'export type ServerRequest = never;\\n');
  fs.writeFileSync(path.join(outDir, 'ServerNotification.ts'), 'export type ServerNotification = never;\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ id: m.id, result: { userAgent: 'mock' } }) + '\\n');
  else if (m.method === 'model/list') process.stdout.write(JSON.stringify({ id: m.id, result: { data: [] } }) + '\\n');
  else if (m.method === 'thread/list') process.stdout.write(JSON.stringify({ id: m.id, result: { data: [] } }) + '\\n');
  else if (m.id !== undefined) process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n');
});
`, { mode: 0o755 });

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(ROOT, 'src/server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: dir,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '0',
      CWEB_WORKSPACE: workspaceDir,
      CWEB_STATE_DIR: stateDir,
      CWEB_CONFIG_DIR: configDir,
      CWEB_CODEX_BIN: mockCodex,
      CWEB_CODEX_TRANSPORT: 'stdio',
      CWEB_GEMINI_HOME: geminiHome,
      CWEB_AGY_BIN: mockAgy,
      CWEB_AGY_ACP: '1',
      CWEB_EXTERNAL_AGENTS: '1',
      CWEB_DSH_BIN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverOut = '';
  let serverErr = '';
  server.stdout.on('data', (c) => { serverOut += c.toString('utf8'); });
  server.stderr.on('data', (c) => { serverErr += c.toString('utf8'); });
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([
        new Promise((r) => server.once('exit', r)),
        new Promise((r) => setTimeout(() => { try { server.kill('SIGKILL'); } catch {} r(); }, 2000)),
      ]);
    }
  });

  await until(async () => {
    try {
      const r = await fetch(`${origin}/api/meta`);
      return r.ok;
    } catch { return false; }
  }, 10_000).catch((e) => {
    throw new Error(`Gateway failed to boot: ${e.message}\n${serverErr}`);
  });

  const rpc = async (method, params = {}) => {
    const res = await fetch(`${origin}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ method, params }),
    });
    const body = await res.json();
    return { status: res.status, body };
  };

  // 1. Start pure AGY neutral thread and complete 1 turn
  const started = await rpc('thread/start', { cwd: workspaceDir, model: 'agy/gemini-4-neon', name: 'AGY 主会话' });
  assert.equal(started.status, 200);
  const srcId = started.body.result.thread.id;

  const t1 = await rpc('turn/start', {
    threadId: srcId,
    model: 'agy/gemini-4-neon',
    effort: 'high',
    input: [{ type: 'text', text: 'First AGY prompt' }],
  });
  assert.equal(t1.status, 200);

  await until(async () => {
    const r = await rpc('thread/read', { threadId: srcId, includeTurns: true });
    return r.body.result?.thread?.turns?.some((t) => t.status === 'completed');
  });
  const srcBefore = (await rpc('thread/read', { threadId: srcId, includeTurns: true })).body.result.thread;
  assert.equal(srcBefore.turns.length, 1);

  // 2. Mid-turn fork with lastTurnId must be rejected cleanly with 409
  const midFork = await rpc('thread/fork', { threadId: srcId, lastTurnId: srcBefore.turns[0].id });
  assert.equal(midFork.status, 409, JSON.stringify(midFork.body));
  assert.equal(midFork.body.error, 'EXTERNAL_HISTORY_OPERATION_UNSUPPORTED');

  // 3. When AGY lacks sessionCapabilities.fork, fork must fail-closed with 409 and create no orphan thread
  await writeFile(flagNoFork, '1', 'utf8');
  const listBeforeFail = (await rpc('thread/list', {})).body.result.data.length;
  const unsupportedFork = await rpc('thread/fork', { threadId: srcId });
  assert.equal(unsupportedFork.status, 409);
  assert.equal(unsupportedFork.body.error, 'AGY_ACP_FORK_UNSUPPORTED');
  const listAfterFail = (await rpc('thread/list', {})).body.result.data.length;
  assert.equal(listAfterFail, listBeforeFail, 'failed fork must not leave an orphan neutral thread');
  await rm(flagNoFork, { force: true });

  // 4. Full-thread pure AGY fork succeeds via official ACP session/fork
  const forked = await rpc('thread/fork', { threadId: srcId });
  assert.equal(forked.status, 200, JSON.stringify(forked.body));
  const forkId = forked.body.result.thread.id;
  assert.notEqual(forkId, srcId);
  assert.equal(forked.body.result.thread.name, 'AGY 主会话 (分支)');
  assert.equal(forked.body.result.thread.model, 'agy/gemini-4-neon');

  const forkRead = (await rpc('thread/read', { threadId: forkId, includeTurns: true })).body.result.thread;
  assert.equal(forkRead.turns.length, 1, 'forked thread must preserve full display history');
  assert.notEqual(forkRead.turns[0].id, srcBefore.turns[0].id, 'cloned turn ids must not collide with source thread');

  // 5. Follow-up turn on forked thread runs directly on the forked AGY session without duplicating history
  const t2 = await rpc('turn/start', {
    threadId: forkId,
    model: 'agy/gemini-4-neon',
    effort: 'high',
    input: [{ type: 'text', text: 'Branch-only prompt' }],
  });
  assert.equal(t2.status, 200);
  await until(async () => {
    const r = await rpc('thread/read', { threadId: forkId, includeTurns: true });
    return r.body.result?.thread?.turns?.length === 2 && r.body.result.thread.turns[1].status === 'completed';
  });
  const forkAfter = (await rpc('thread/read', { threadId: forkId, includeTurns: true })).body.result.thread;
  const branchReply = forkAfter.turns[1].items.filter((i) => i.type === 'agentMessage').map((i) => i.text).join('\n');
  assert.ok(branchReply.includes('agy-fork-sess-1-agy-orig-sess-1'), `expected forked session id in reply, got: ${branchReply}`);
  assert.ok(!branchReply.includes('First AGY prompt'), 'forked ACP session already inherits history and must not replay prior turns');

  // Original thread stays untouched with 1 turn
  const srcAfter = (await rpc('thread/read', { threadId: srcId, includeTurns: true })).body.result.thread;
  assert.equal(srcAfter.turns.length, 1);

  // Deleting forked thread must leave source thread and its turns completely intact
  const delFork = await rpc('thread/delete', { threadId: forkId });
  assert.equal(delFork.status, 200);
  const srcAfterDelete = (await rpc('thread/read', { threadId: srcId, includeTurns: true })).body.result.thread;
  assert.equal(srcAfterDelete.turns.length, 1);

  const rpcLog = (await readFile(rpcLogFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rpcLog.some((r) => r.method === 'session/fork' && r.params?.sessionId === 'agy-orig-sess-1'));
});

test('real /usr/local/bin/agy 1.5.23 ACP session/fork smoke test in isolated tmp home (zero LLM calls)', async (t) => {
  const realAgy = '/usr/local/bin/agy';
  const realHostGemini = path.join(process.env.HOME || '/root', '.gemini');
  const realTokenFile = path.join(realHostGemini, 'antigravity-cli', 'antigravity-oauth-token');
  if (!fs.existsSync(realAgy) || !fs.existsSync(realTokenFile)) {
    t.skip('Real agy binary or OAuth token not present in this environment');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'cweb-real-agy-fork-'));
  const isolatedHome = path.join(workDir, 'home');
  const isolatedGemini = path.join(isolatedHome, '.gemini');
  fs.mkdirSync(path.join(isolatedGemini, 'antigravity-cli'), { recursive: true, mode: 0o700 });
  fs.copyFileSync(realTokenFile, path.join(isolatedGemini, 'antigravity-cli', 'antigravity-oauth-token'));
  fs.chmodSync(path.join(isolatedGemini, 'antigravity-cli', 'antigravity-oauth-token'), 0o600);
  const isolatedEnv = { ...process.env, HOME: isolatedHome, CWEB_GEMINI_HOME: isolatedGemini };

  const pool = new AgyAcpSessionPool({ env: isolatedEnv });
  t.after(async () => {
    await pool.closeAll().catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  const srcEntry = await pool.ensureTurnSession({
    poolKey: `${workDir}:src`,
    binary: realAgy,
    cwd: workDir,
    stateDir: workDir,
    hostGemini: isolatedGemini,
    baseEnv: isolatedEnv,
    rawModel: 'gemini-4-neon',
    effort: 'high',
    autonomous: true,
  });
  assert.ok(srcEntry.agySessionId, 'real agy must return source sessionId');
  assert.equal(agyCapabilitiesSupportFork(srcEntry.agentCapabilities), true, 'agy 1.5.23 must advertise sessionCapabilities.fork');
  assert.equal(agyCapabilitiesSupportLogout(srcEntry.agentCapabilities), true, 'agy 1.5.23 must advertise auth.logout');

  const forked = await pool.forkSession({
    poolKey: `${workDir}:fork`,
    binary: realAgy,
    cwd: workDir,
    stateDir: workDir,
    hostGemini: isolatedGemini,
    baseEnv: isolatedEnv,
    sourceSessionId: srcEntry.agySessionId,
    autonomous: true,
  });
  assert.ok(forked.sessionId && forked.sessionId !== srcEntry.agySessionId, 'session/fork must return a distinct forked sessionId');
  assert.ok(
    fs.existsSync(path.join(isolatedGemini, 'antigravity-cli', 'conversations', `${forked.sessionId}.db`)),
    'forked session must materialize its own independent SQLite DB',
  );
});
