import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, readFile, appendFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ExternalAgentBridge,
  extractAgyBackgroundTaskLaunch,
  createAgyLegStreamState,
  normalizeAgyTimerCondition,
  recordAgyAsyncToolWait,
  expireElapsedAgyAsyncWaits,
  isAgyPlanArtifactPath,
  isPlanApprovalConfirmation,
} from '../src/external-agent-bridge.mjs';
import { SharedMcpRelay } from '../src/shared-mcp.mjs';
import {
  AgyAcpSessionPool,
  buildAgyPromptBlocks,
  detectSupportedImageMimeType,
  isSupportedRasterImageFile,
  stripInvalidMediaFromStepPayload,
  sanitizeAgyConversationMedia,
  estimateCronExtraStallMs,
  inferAgyAcpToolIdentity,
  isAgySessionNotFoundError,
} from '../src/agy-acp-client.mjs';

const ONE_BY_ONE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function until(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

async function createMockAcpHarness(t, handlerScriptBody, extraEnv = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-acp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binary = path.join(dir, 'agy');
  const rpcLogFile = path.join(dir, 'rpc-log.jsonl');
  const spawnCountFile = path.join(dir, 'spawn-count.txt');
  await writeFile(spawnCountFile, '0', 'utf8');

  const fullScript = `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

if (process.argv[2] === 'models') {
  process.stdout.write('gemini-4-argon\\tGemini 4 Argon\\nclaude-opus-5-5-high\\tClaude Opus 5.5\\n');
  process.exit(0);
}
if (process.argv[2] === 'usage' || process.argv.includes('/credits')) {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [], remaining_credits: 0 } } }) + '\\n');
  process.exit(0);
}

if (process.argv[2] === 'login') process.exit(2); // Pre-1.5.28 has no top-level login command.
const countPath = ${JSON.stringify(spawnCountFile)};
const rpcLogPath = ${JSON.stringify(rpcLogFile)};
const prevCount = Number(fs.readFileSync(countPath, 'utf8').trim() || '0');
fs.writeFileSync(countPath, String(prevCount + 1), 'utf8');

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + '\\n');
};
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
let nextReqId = 1;
const serverPending = new Map();
const callClient = (method, params) => new Promise((resolve, reject) => {
  const id = 'srv-' + (nextReqId++);
  serverPending.set(id, { resolve, reject });
  send({ jsonrpc: '2.0', id, method, params });
});
const logRpc = (msg) => {
  fs.appendFileSync(rpcLogPath, JSON.stringify({ spawnIndex: prevCount + 1, ...msg }) + '\\n', 'utf8');
};
logRpc({ method: 'test/spawn', args: process.argv.slice(2) });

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

  const codex = { request: async () => ({ thread: { id: 't-acp', cwd: dir, turns: [] } }) };
  const readRpcLog = async () => {
    const raw = await readFile(rpcLogFile, 'utf8').catch(() => '');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const readSpawnCount = async () => Number((await readFile(spawnCountFile, 'utf8')).trim());

  return { dir, binary, bridge, messages, serverRequests, codex, readRpcLog, readSpawnCount };
}

const STANDARD_CAPS_HANDLER = `
const state = {
  sessionId: 'sess-acp-1',
  mode: 'default',
  model: 'gemini-3-flash',
  thoughtLevel: 'low',
  cancelledPrompt: null,
};
const buildStateSnapshot = () => ({
  sessionId: state.sessionId,
  modes: {
    currentModeId: state.mode,
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
      { id: 'accept-edits', name: 'Accept Edits' },
    ],
  },
  configOptions: [
    {
      id: 'model',
      type: 'select',
      currentValue: state.model,
      options: [
        { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
        { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B' },
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      ],
    },
    {
      id: 'thought_level',
      type: 'select',
      currentValue: state.thoughtLevel,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ],
});
`;

test('persistent ACP pool reuses warm worker, maps model/effort/mode/setReadOnly/image/diff/bg-task, and resumes on restart without replay duplication', async (t) => {
  const dirPlaceholder = await mkdtemp(path.join(os.tmpdir(), 'cweb-acp-aux-'));
  t.after(() => rm(dirPlaceholder, { recursive: true, force: true }));
  const bgLogFile = path.join(dirPlaceholder, 'bg.log');
  await writeFile(bgLogFile, 'BG_LINE_1\n', 'utf8');

  const script = `
${STANDARD_CAPS_HANDLER}
let promptIdx = 0;
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: { resume: {}, close: {}, additionalDirectories: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    });
    return;
  }
  if (method === 'session/new') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/resume') {
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HISTORICAL_REPLAY_DO_NOT_EMIT' } },
    });
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode') {
    state.mode = params.modeId;
    reply(id, {});
    return;
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') state.model = params.value;
    if (params.configId === 'thought_level') state.thoughtLevel = params.value;
    reply(id, { configOptions: buildStateSnapshot().configOptions });
    return;
  }
  if (method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    promptIdx += 1;
    const sid = params.sessionId;
    if (promptIdx === 1) {
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking... ' } } });
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-edit-1',
          title: 'edit_file',
          kind: 'edit',
          status: 'in_progress',
          rawInput: { Path: 'foo.txt' },
        },
      });
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-edit-1',
          status: 'completed',
          content: [{ type: 'diff', path: 'foo.txt', oldText: 'old', newText: 'new' }],
        },
      });
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-bg-1',
          title: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { CommandLine: 'sleep 1 && echo done' },
        },
      });
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-bg-1',
          status: 'completed',
          rawOutput: {
            exitCode: 0,
            output: 'Tool is running as a background task with task id: bg-task-1\\nTask logs are available at: file://${bgLogFile.replace(/\\/g, '/')}\\nLog output:\\nBG_LINE_1\\n',
          },
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      fs.appendFileSync(${JSON.stringify(bgLogFile)}, 'BG_LINE_2\\n', 'utf8');
      await new Promise((r) => setTimeout(r, 420));
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn 1 done' } } });
      reply(id, { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } });
      return;
    }
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn 2 done' } } });
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  const imgPath = path.join(harness.dir, 'photo.png');
  await writeFile(imgPath, Buffer.from(ONE_BY_ONE_PNG_B64, 'base64'));

  const relay = new SharedMcpRelay();
  t.after(() => relay.close());
  const readOnlyHistory = [];
  let openedLease = null;
  let openCalls = 0;
  harness.bridge.createSharedMcp = async ({ threadId, readOnly }) => {
    openCalls += 1;
    const lease = await relay.open({ threadId, readOnly, request: async () => ({ data: [] }) });
    const origSetReadOnly = lease.setReadOnly;
    lease.setReadOnly = (nextReadOnly) => {
      readOnlyHistory.push(Boolean(nextReadOnly));
      return origSetReadOnly(nextReadOnly);
    };
    openedLease = lease;
    readOnlyHistory.push(Boolean(readOnly));
    return lease;
  };

  const caps = await harness.bridge.getPlatformCapabilities();
  assert.ok(caps.agy.tools.some((tool) => tool.platform === 'agy' && tool.technical.includes('agy acp --stdio')));

  // Turn 1: plan mode + xhigh clamp + gpt-oss-120b + systemPromptAppend + image attachment
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: {
      model: 'agy/gpt-oss-120b',
      effort: 'xhigh',
      collaborationMode: { mode: 'plan' },
      developerInstructions: 'SYS_APPEND_MARKER',
      input: [
        { type: 'text', text: 'Inspect photo and edit foo' },
        { type: 'image', url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}` },
      ],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  assert.equal(await harness.readSpawnCount(), 1);
  assert.equal(openCalls, 1);
  assert.deepEqual(readOnlyHistory, [true]);
  assert.equal(typeof openedLease.setReadOnly, 'function');

  const turn1Done = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(turn1Done.status, 'completed');
  const fileItem = turn1Done.items.find((it) => it.type === 'fileChange');
  assert.ok(fileItem, 'expected fileChange diff item');
  assert.match(fileItem.changes[0].diff, /--- foo\.txt/);
  const cmdItem = turn1Done.items.find((it) => it.type === 'commandExecution');
  assert.ok(cmdItem, 'expected background command item');
  assert.match(cmdItem.aggregatedOutput || '', /BG_LINE_2/);
  const msg1 = turn1Done.items.find((it) => it.type === 'agentMessage');
  assert.equal(msg1.text, 'Turn 1 done');

  const log1 = await harness.readRpcLog();
  const newReq = log1.find((r) => r.method === 'session/new');
  assert.equal(newReq.params._meta?.antigravity?.systemPrompt?.append, 'SYS_APPEND_MARKER');
  const setModeReq = log1.find((r) => r.method === 'session/set_mode');
  assert.equal(setModeReq.params.modeId, 'plan');
  const modelReq = log1.find((r) => r.method === 'session/set_config_option' && r.params.configId === 'model');
  assert.equal(modelReq.params.value, 'gpt-oss-120b-medium');
  const thoughtReq = log1.find((r) => r.method === 'session/set_config_option' && r.params.configId === 'thought_level');
  assert.equal(thoughtReq.params.value, 'high');
  const prompt1Req = log1.find((r) => r.method === 'session/prompt');
  assert.ok(prompt1Req.params.prompt.some((b) => b.type === 'image' && b.mimeType === 'image/png' && b.data === ONE_BY_ONE_PNG_B64));
  const prompt1Text = prompt1Req.params.prompt.find((b) => b.type === 'text')?.text || '';
  assert.ok(!prompt1Text.includes('附件已保存到本地'));

  // Turn 2: reuse warm ACP process + update lease readOnly(false) + default mode
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: {
      model: 'agy/gpt-oss-120b',
      effort: 'xhigh',
      collaborationMode: { mode: 'default' },
      developerInstructions: 'SYS_APPEND_MARKER',
      input: [{ type: 'text', text: 'Continue in default mode' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  assert.equal(await harness.readSpawnCount(), 1, 'must reuse warm worker process');
  assert.equal(openCalls, 1, 'must reuse existing MCP lease');
  assert.deepEqual(readOnlyHistory, [true, false], 'must toggle existing MCP lease out of readOnly');
  const turn2Done = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(turn2Done.status, 'completed');
  assert.equal(turn2Done.items.find((it) => it.type === 'agentMessage')?.text, 'Turn 2 done');

  // Turn 3: cold restart with new bridge -> session/resume must drop replayed history
  await harness.bridge.prepareShutdown();
  const messages2 = [];
  const bridge2 = new ExternalAgentBridge({
    getStateDir: () => harness.dir,
    env: {
      PATH: process.env.PATH,
      HOME: harness.dir,
      CWEB_AGY_BIN: harness.binary,
      CWEB_AGY_ACP: '1',
      CWEB_EXTERNAL_AGENTS: '1',
    },
    publishNotification: (m) => messages2.push(structuredClone(m)),
  });
  t.after(() => bridge2.prepareShutdown().catch(() => {}));

  await bridge2.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: {
      model: 'agy/gpt-oss-120b',
      effort: 'high',
      input: [{ type: 'text', text: 'After restart' }],
    },
  });
  await until(() => !bridge2.activeRuns.size);

  assert.equal(await harness.readSpawnCount(), 2);
  const logAfter = await harness.readRpcLog();
  const resumeReq = logAfter.find((r) => r.method === 'session/resume');
  assert.equal(resumeReq.params.sessionId, 'sess-acp-1');
  const turn3Done = messages2.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(turn3Done.status, 'completed');
  const allTurn3Text = turn3Done.items.filter((i) => i.type === 'agentMessage').map((i) => i.text).join('\n');
  assert.ok(!allTurn3Text.includes('HISTORICAL_REPLAY_DO_NOT_EMIT'), 'session/resume history replay must not duplicate into new turn');
});

test('interactive permission & elicitation RPCs round-trip answers, honor autonomous/readOnly, and pause stall watchdog while waiting', async (t) => {
  const script = `
${STANDARD_CAPS_HANDLER}
const resultsOutPath = process.env.TEST_RESULTS_OUT;
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    const sid = params.sessionId;
    const permRes = await callClient('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'perm-1', title: 'Run echo test', kind: 'execute', rawInput: { CommandLine: 'echo hi' } },
      options: [
        { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'opt-reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const modePrompt = (params.prompt.find((b) => b.type === 'text')?.text || '').trim();
    let elicitRes = null;
    if (modePrompt.includes('interactive')) {
      elicitRes = await callClient('elicitation/create', {
        sessionId: sid,
        mode: 'form',
        message: 'Provide configuration choices',
        requestedSchema: {
          type: 'object',
          properties: {
            q0: {
              type: 'string',
              title: 'Framework',
              oneOf: [
                { const: 'React', description: 'React UI' },
                { const: 'other', description: 'Custom' },
              ],
            },
            q0_other: { type: 'string', title: 'Custom framework' },
            q1: {
              type: 'array',
              title: 'Features',
              items: {
                type: 'string',
                oneOf: [{ const: 'Alpha' }, { const: 'Beta' }],
              },
            },
          },
        },
      });
    }
    fs.appendFileSync(resultsOutPath, JSON.stringify({ modePrompt, permRes, elicitRes }) + '\\n', 'utf8');
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done: ' + modePrompt } } });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;
  const resultsOut = path.join(os.tmpdir(), `cweb-rpc-res-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  t.after(() => rm(resultsOut, { force: true }));

  const harness = await createMockAcpHarness(t, script, {
    TEST_RESULTS_OUT: resultsOut,
    CWEB_EXTERNAL_STREAM_STALL_MS: '150',
    CWEB_EXTERNAL_TOOL_STALL_MS: '150',
  });

  // 1. Interactive approval + elicitation, delayed 350ms (> 150ms stall threshold!) to verify watchdog pause
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    autonomous: false,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'interactive run' }] },
  });
  await until(() => harness.serverRequests.some((r) => r.method === 'item/commandExecution/requestApproval'));
  const approvalReq = harness.serverRequests.find((r) => r.method === 'item/commandExecution/requestApproval');
  assert.equal(approvalReq.params.command, 'echo hi');
  await new Promise((r) => setTimeout(r, 350));
  harness.bridge.respondToServerRequest(approvalReq.id, { decision: 'acceptForSession' });

  await until(() => harness.serverRequests.some((r) => r.method === 'item/tool/requestUserInput'));
  const elicitReq = harness.serverRequests.find((r) => r.method === 'item/tool/requestUserInput');
  assert.equal(elicitReq.params.questions.length, 2);
  assert.equal(elicitReq.params.questions[1].multiSelect, true);
  await new Promise((r) => setTimeout(r, 350));
  harness.bridge.respondToServerRequest(elicitReq.id, {
    answers: {
      q0: { answers: ['Custom Text'] },
      q1: { answers: ['Alpha', 'Beta'] },
    },
  });

  await until(() => !harness.bridge.activeRuns.size);
  const t1 = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(t1.status, 'completed');

  // 2. autonomous: true -> auto-allow
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    autonomous: true,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'auto run' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);

  // 3. sandboxPolicy readOnly -> auto-reject even if autonomous: true
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    autonomous: true,
    params: {
      model: 'agy/gemini-4-argon',
      sandboxPolicy: { type: 'readOnly' },
      input: [{ type: 'text', text: 'readonly run' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  const recorded = (await readFile(resultsOut, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(recorded[0].permRes.outcome.optionId, 'opt-allow-always');
  assert.deepEqual(recorded[0].elicitRes, {
    action: 'accept',
    content: { q0: 'other', q0_other: 'Custom Text', q1: ['Alpha', 'Beta'] },
  });
  assert.equal(recorded[1].permRes.outcome.optionId, 'opt-allow-always');
  assert.equal(recorded[2].permRes.outcome.optionId, 'opt-reject-once');
});

test('warm turn/interrupt and turn/steer use session/cancel without killing the ACP worker process', async (t) => {
  const script = `
${STANDARD_CAPS_HANDLER}
let activePrompt = null;
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/cancel') {
    if (activePrompt) {
      const done = activePrompt;
      activePrompt = null;
      done('cancelled');
    }
    return;
  }
  if (method === 'session/prompt') {
    const sid = params.sessionId;
    const text = (params.prompt.find((b) => b.type === 'text')?.text || '').trim();
    if (text.includes('BLOCK_UNTIL_CANCEL')) {
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } });
      await new Promise((resolve) => {
        activePrompt = (reason) => {
          reply(id, { stopReason: reason || 'cancelled' });
          resolve();
        };
      });
      return;
    }
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Completed: ' + text } } });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);

  // 1. turn/interrupt leaves process warm
  const started1 = await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'BLOCK_UNTIL_CANCEL 1' }] },
  });
  await until(() => harness.messages.some((m) => m.method === 'item/agentMessage/delta'));
  harness.bridge.interruptTurn('t-acp', started1.turn.id);
  await until(() => !harness.bridge.activeRuns.size);

  const t1 = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(t1.status, 'interrupted');
  assert.equal(await harness.readSpawnCount(), 1);

  // 2. Next turn + mid-turn steer reuse the exact same ACP process
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'BLOCK_UNTIL_CANCEL 2' }] },
  });
  await until(() => {
    const rec = harness.bridge.activeTurn('t-acp');
    return Boolean(rec?.acceptSteer) && harness.messages.filter((m) => m.method === 'item/agentMessage/delta').length >= 2;
  });
  const active = harness.bridge.activeTurn('t-acp');
  assert.equal(
    active.acceptSteer({ entry: { id: 'steer-1', text: 'Follow steered task' } }),
    true,
  );
  await until(() => !harness.bridge.activeRuns.size);

  assert.equal(await harness.readSpawnCount(), 1, 'interrupt + steer must keep spawnCount === 1');
  const t2 = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(t2.status, 'completed');
  const finalTexts = t2.items.filter((i) => i.type === 'agentMessage').map((i) => i.text).join('\n');
  assert.match(finalTexts, /Completed: Follow steered task/);
});

test('multi-step schedule (DurationSeconds and CronExpression) survive watchdog without premature eviction', async (t) => {
  assert.equal(estimateCronExtraStallMs('* * * * *'), 120_000);
  assert.equal(estimateCronExtraStallMs('*/5 * * * *'), 360_000);
  assert.equal(estimateCronExtraStallMs('0 * * * *'), 3_660_000);

  const script = `
${STANDARD_CAPS_HANDLER}
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    const sid = params.sessionId;
    const text = (params.prompt.find((b) => b.type === 'text')?.text || '').trim();
    if (text.includes('duration-test')) {
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'sched-dur-1',
          title: 'schedule',
          kind: 'other',
          status: 'completed',
          rawInput: { DurationSeconds: 1, Prompt: 'wake up' },
          rawOutput: { output: 'Tool is running as a background task with task id: task-sched-1' },
        },
      });
      for (let i = 1; i <= 3; i += 1) {
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'read-' + i,
            title: 'read_file',
            kind: 'read',
            status: 'completed',
            rawInput: { Path: '/tmp/f' + i },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 420));
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Duration survived' } } });
      reply(id, { stopReason: 'end_turn' });
      return;
    }
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'sched-cron-1',
        title: 'schedule',
        kind: 'other',
        status: 'completed',
        rawInput: { CronExpression: '*/5 * * * *', Prompt: 'periodic check' },
        rawOutput: { output: 'Scheduled recurring job' },
      },
    });
    await new Promise((r) => setTimeout(r, 420));
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cron survived' } } });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;

  const harness = await createMockAcpHarness(t, script, {
    CWEB_EXTERNAL_STREAM_STALL_MS: '120',
    CWEB_EXTERNAL_TOOL_STALL_MS: '120',
  });

  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'duration-test' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);
  const t1 = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(t1.status, 'completed', `duration test failed: ${t1.error?.message}`);

  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'cron-test' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);
  const t2 = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(t2.status, 'completed', `cron test failed: ${t2.error?.message}`);
});

test('real /usr/local/bin/agy acp --stdio control-plane handshake smoke test (zero LLM calls)', async (t) => {
  const realAgy = '/usr/local/bin/agy';
  const realHostGemini = path.join(process.env.HOME || '/root', '.gemini');
  const realTokenFile = path.join(realHostGemini, 'antigravity-cli', 'antigravity-oauth-token');
  if (!fs.existsSync(realAgy) || !fs.existsSync(realTokenFile)) {
    t.skip('Real agy binary or OAuth token not present in this environment');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'cweb-real-agy-acp-'));
  const isolatedHome = path.join(workDir, 'home');
  const isolatedGemini = path.join(isolatedHome, '.gemini');
  fs.mkdirSync(path.join(isolatedGemini, 'antigravity-cli'), { recursive: true, mode: 0o700 });
  fs.copyFileSync(realTokenFile, path.join(isolatedGemini, 'antigravity-cli', 'antigravity-oauth-token'));
  fs.chmodSync(path.join(isolatedGemini, 'antigravity-cli', 'antigravity-oauth-token'), 0o600);
  const isolatedEnv = { ...process.env, HOME: isolatedHome, CWEB_GEMINI_HOME: isolatedGemini };

  const pool = new AgyAcpSessionPool({ env: isolatedEnv });
  t.after(async () => {
    await pool.closeAll();
    await rm(workDir, { recursive: true, force: true });
  });

  const entry = await pool.ensureTurnSession({
    poolKey: `smoke:${workDir}`,
    binary: realAgy,
    cwd: workDir,
    stateDir: workDir,
    hostGemini: isolatedGemini,
    baseEnv: isolatedEnv,
    rawModel: 'gemini-4-carbon',
    effort: 'xhigh',
    mode: 'plan',
    autonomous: false,
    sandboxReadOnly: false,
    systemPromptAppend: 'Control-plane verification only.',
  });

  assert.match(entry.agySessionId, /^[0-9a-f-]{32,}$/i, 'expected UUID sessionId from agy acp');
  assert.equal(entry.currentModeId, 'plan');
  const modelOpt = entry.configOptions.find((o) => o?.id === 'model');
  assert.equal(modelOpt?.currentValue, 'gemini-4-carbon');
  const thoughtOpt = entry.configOptions.find((o) => o?.id === 'thought_level');
  assert.equal(thoughtOpt?.currentValue, 'high');

  // Reusing warm session to switch to another available model from live configOptions succeeds without losing session
  const altModelOption = (Array.isArray(modelOpt?.options) ? modelOpt.options : [])
    .map((o) => String(o?.value || '').trim())
    .find((v) => v && v !== modelOpt.currentValue);
  assert.ok(altModelOption, 'expected at least two available models in agy acp configOptions');
  const entry2 = await pool.ensureTurnSession({
    poolKey: `smoke:${workDir}`,
    binary: realAgy,
    cwd: workDir,
    stateDir: workDir,
    hostGemini: isolatedGemini,
    baseEnv: isolatedEnv,
    desiredSessionId: entry.agySessionId,
    rawModel: altModelOption,
    effort: 'high',
    mode: 'plan',
    autonomous: false,
    sandboxReadOnly: false,
    systemPromptAppend: 'Control-plane verification only.',
  });
  assert.equal(entry2.agySessionId, entry.agySessionId);
  assert.equal(entry2.configOptions.find((o) => o?.id === 'model')?.currentValue, altModelOption);
  assert.equal(fs.existsSync(path.join(isolatedGemini, 'antigravity-cli', 'brain', entry.agySessionId)), true);
  assert.equal(fs.existsSync(path.join(realHostGemini, 'antigravity-cli', 'brain', entry.agySessionId)), false);

  // The permission-restricted worker must be able to resume a real session
  // with the installed CLI, without submitting a prompt or mounting tools.
  const restricted = await pool.ensureTurnSession({
    poolKey: 'smoke:' + workDir, binary: realAgy, cwd: workDir, stateDir: workDir,
    hostGemini: isolatedGemini, baseEnv: isolatedEnv, desiredSessionId: entry.agySessionId,
    rawModel: altModelOption, textOnly: true,
  });
  assert.notEqual(restricted.child, entry.child);
  assert.equal(restricted.agySessionId, entry.agySessionId);
  assert.equal(restricted.mcpSpecFingerprint, '[]');

  const child = entry.child;
  await pool.closeAll();
  assert.ok(entry.closed);
  assert.ok(child.exitCode !== null || child.signalCode !== null || entry.exitOutcome !== null);
});

test('ACP Full access reaches CLI startup and is revoked on manual and read-only transitions (while preserved across plan mode)', async (t) => {
  const harness = await createMockAcpHarness(t, `
${STANDARD_CAPS_HANDLER}
async function handleIncoming({ id, method }) {
  if (method === 'initialize') return reply(id, { protocolVersion: 1 });
  if (method === 'session/new' || method === 'session/resume') return reply(id, buildStateSnapshot());
  return reply(id, {});
}`);
  const pool = new AgyAcpSessionPool();
  t.after(() => pool.closeAll());
  const policies = [
    { autonomous: true },
    { autonomous: false },
    { autonomous: true },
    { autonomous: true, mode: 'plan' },
    { autonomous: true },
    { autonomous: true, sandboxReadOnly: true },
  ];
  let sid = '';
  for (const policy of policies) {
    const entry = await pool.ensureTurnSession({
      poolKey: 'policy', binary: harness.binary, cwd: harness.dir,
      stateDir: harness.dir, hostGemini: harness.dir, baseEnv: { PATH: process.env.PATH },
      rawModel: 'gemini-3-flash', desiredSessionId: sid, ...policy,
    });
    sid = entry.agySessionId;
  }
  const launches = (await harness.readRpcLog()).filter((r) => r.method === 'test/spawn');
  assert.equal(launches.length, 4, 'toggling plan mode keeps the warm worker, while manual/readOnly transitions replace it');
  assert.deepEqual(launches.map((r) => r.args.includes('--dangerously-skip-permissions')),
    [true, false, true, false]);
  assert.ok(launches.at(-1).args.includes('--sandbox'));
});

test('ACP Full access in plan mode auto-approves research commands without popups, declines premature file edits, and unlocks edits after current_mode_update', async (t) => {
  const resultsOut = path.join(os.tmpdir(), `cweb-plan-perm-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  t.after(() => rm(resultsOut, { force: true }));
  const mcpStates = [];

  const script = `
${STANDARD_CAPS_HANDLER}
const resultsOutPath = process.env.TEST_RESULTS_OUT;
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode') {
    state.mode = params.modeId;
    reply(id, {});
    return;
  }
  if (method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    const sid = params.sessionId;
    const opts = [
      { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'opt-reject-once', name: 'Reject', kind: 'reject_once' },
    ];
    const planCmd = await callClient('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'cmd-1', title: 'Run research rg', kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'rg -n foo src' } },
      options: opts,
    });
    const planEdit = await callClient('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'edit-1', title: 'Premature edit in plan mode', kind: 'edit', name: 'edit_file', rawInput: { Path: 'src/a.mjs' } },
      options: opts,
    });
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } });
    await new Promise((r) => setTimeout(r, 20));
    const execEdit = await callClient('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'edit-2', title: 'Approved edit after exit_plan_mode', kind: 'edit', name: 'edit_file', rawInput: { Path: 'src/a.mjs' } },
      options: opts,
    });
    fs.writeFileSync(resultsOutPath, JSON.stringify({ planCmd, planEdit, execEdit }), 'utf8');
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Plan executed' } } });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;
  const harness = await createMockAcpHarness(t, script, { TEST_RESULTS_OUT: resultsOut });
  harness.bridge.createSharedMcp = async ({ readOnly }) => {
    mcpStates.push({ event: 'open', readOnly });
    return {
      env: { CWEB_SHARED_MCP_URL: 'http://127.0.0.1:1', CWEB_SHARED_MCP_LEASE: 'lease-1' },
      setReadOnly(val) { mcpStates.push({ event: 'setReadOnly', readOnly: val }); },
      close() {},
    };
  };

  await harness.bridge.startExternalTurn({
    threadId: 't-acp-plan-auto',
    codex: harness.codex,
    autonomous: true,
    params: {
      model: 'agy/gemini-4-argon',
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'text', text: 'plan and execute' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  assert.equal(
    harness.serverRequests.filter((r) => r.method === 'item/commandExecution/requestApproval').length,
    0,
    'Full access must never emit approval modal popups during plan mode or after exiting plan mode',
  );
  const outcomes = JSON.parse(await readFile(resultsOut, 'utf8'));
  assert.equal(outcomes.planCmd.outcome.optionId, 'opt-allow-always');
  assert.equal(outcomes.planEdit.outcome.optionId, 'opt-reject-once');
  assert.equal(outcomes.execEdit.outcome.optionId, 'opt-allow-always');
  assert.deepEqual(mcpStates, [
    { event: 'open', readOnly: true },
    { event: 'setReadOnly', readOnly: false },
  ]);
});

for (const failure of ['noise', 'exit']) {
  test(`ACP reactive ${failure} cannot leave the turn running or report unfinished work as successful`, async (t) => {
    const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const geminiDir = process.argv[process.argv.indexOf('--gemini-dir') + 1];
const logDir = path.join(geminiDir, 'antigravity-cli', 'brain', state.sessionId, '.system_generated', 'logs');
const appendSteps = (steps) => {
  fs.mkdirSync(logDir, { recursive: true });
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    fs.appendFileSync(path.join(logDir, name), steps.map(s => JSON.stringify(s)).join('\\n') + '\\n');
  }
};
async function handleIncoming({ id, method }) {
  if (method === 'initialize') return reply(id, { protocolVersion: 1 });
  if (method === 'session/new' || method === 'session/resume') return reply(id, buildStateSnapshot());
  if (method !== 'session/prompt') return reply(id, {});
  notify('session/update', { sessionId: state.sessionId, update: {
    sessionUpdate: 'tool_call', toolCallId: 'wait-1', name: 'schedule',
    rawInput: { DurationSeconds: 1 }, status: 'in_progress',
  }});
  notify('session/update', { sessionId: state.sessionId, update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'wait-1', status: 'completed', rawOutput: null,
  }});
  appendSteps([
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'wait then check' },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 1 } }] },
    { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + state.sessionId + '/task-2' },
    { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting.' },
  ]);
  reply(id, { stopReason: 'end_turn' });
  setTimeout(() => {
    appendSteps([
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=' + state.sessionId + '/task-2 priority=MESSAGE_PRIORITY_HIGH content=check now' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'followup-that-never-finishes' } }] },
    ]);
    if (process.env.TEST_REACTIVE_FAILURE === 'exit') return setTimeout(() => process.exit(7), 300);
    setInterval(() => {
      process.stderr.write('background transport telemetry\\n');
      process.stdout.write('unstructured stdout noise\\n');
      notify('session/update', { sessionId: state.sessionId, update: { sessionUpdate: 'usage_update', used: 100 } });
    }, 40);
  }, 200);
}
`;
    const harness = await createMockAcpHarness(t, script, {
      TEST_REACTIVE_FAILURE: failure,
      CWEB_EXTERNAL_STREAM_STALL_MS: '500', CWEB_EXTERNAL_TOOL_STALL_MS: '800',
      CWEB_EXTERNAL_STALL_RETRIES: '0',
    });
    await harness.bridge.startExternalTurn({
      threadId: 't-reactive-failure', codex: harness.codex,
      params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'Wait then check' }] },
    });
    await until(() => !harness.bridge.activeRuns.size, 5000);
    const turns = harness.messages.filter((m) => m.method === 'turn/completed');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].params.turn.status, 'failed');
    assert.match(turns[0].params.turn.error.message, failure === 'noise' ? /stalled/ : /worker exited/);
    const command = turns[0].params.turn.items.find(i => i.type === 'commandExecution');
    assert.ok(command);
    assert.equal(command.status, 'failed');
    assert.notEqual(command.exitCode, 0);
  });
}

test('inferAgyAcpToolIdentity merges tc.args and unwraps eager cweb_chatgpt MCP tool names', () => {
  const sched = inferAgyAcpToolIdentity({
    name: 'schedule',
    kind: 'other',
    title: 'Run schedule',
    args: { DurationSeconds: 300, Prompt: 'review CI' },
    rawInput: {},
  });
  assert.equal(sched.rawName, 'schedule');
  assert.deepEqual(sched.args, { DurationSeconds: 300, Prompt: 'review CI' });

  const cweb = inferAgyAcpToolIdentity({
    name: 'mcp_cweb_chatgpt_call_tool',
    rawInput: { name: 'memorybridge_mcp_credential_use', arguments: { alias: 'host1' } },
  });
  assert.equal(cweb.serverName, 'cweb_chatgpt');
  assert.equal(cweb.rawName, 'call_tool');
  assert.equal(cweb.args.name, 'memorybridge_mcp_credential_use');
});

for (const mode of ['catchup_with_echo', 'catchup_without_echo', 'direct_live_no_echo']) {
test(`autonomous schedule reactive wakeup streams live progress & completion, and preserves Turn 2 live updates (${mode})`, async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

let promptCount = 0;
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    promptCount += 1;
    if (promptCount === 1) {
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Wait 1s and run ci check' } } });
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-sched-wake',
          name: 'schedule',
          args: { DurationSeconds: 1, Prompt: 'Run review' },
          status: 'in_progress',
          kind: 'other',
          title: 'Run schedule',
          rawInput: {},
        },
      });
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Timer armed' } } });
      appendSteps([
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Wait 1s and run ci check' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 1, Prompt: 'Run review' } }] },
        { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-14T16:00:00+08:00\\nTool is running as a background task with task id: ' + sid + '/task-2\\nTask Description: Timer: 1s' },
        { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Timer armed' },
      ]);
      reply(id, { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 } });
      setTimeout(() => {
        appendSteps([
          { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=' + sid + '/task-2 priority=MESSAGE_PRIORITY_HIGH content=Run review' },
          { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ci_green', Cwd: '/tmp' } }] },
          { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-14T16:00:01+08:00\\nCompleted At: 2026-11-14T16:00:01+08:00\\nCommand exited with code 0.\\n\\nCommand output:\\nci_green' },
          { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'AUTO_REVIEW_OK', input_tokens: 100, output_tokens: 12 },
        ]);
      }, 300);
      return;
    }

    // Turn 2: simulate catch-up replay with/without user_message_chunk echo, or agy 1.5.10 direct live updates with no echo.
    if (${JSON.stringify(mode)} !== 'direct_live_no_echo') {
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AUTO_REVIEW_OK' } } });
    }
    if (${JSON.stringify(mode)} === 'catchup_with_echo') {
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Follow up' } } });
    }
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking live state...' } } });
    if (${JSON.stringify(mode)} === 'direct_live_no_echo') {
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-t2-mcp',
          title: 'mcp_cweb_chatgpt_call_tool',
          kind: 'other',
          rawInput: { name: 'ssh_exec' },
          status: 'completed',
          rawOutput: 'ok',
        },
      });
    }
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-t2-read',
        title: 'read_file',
        kind: 'read',
        rawInput: { Path: '/tmp/check.txt' },
        status: 'completed',
        rawOutput: 'ok',
      },
    });
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN_2_REPLY' } } });
    appendSteps([
      { step_index: 8, type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: params.prompt.at(-1).text },
      { step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN_2_REPLY' },
    ]);
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 110, outputTokens: 10, totalTokens: 120 } });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);

  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-3.8-flash', input: [{ type: 'text', text: 'Wait 1s and run ci check' }] },
  });

  // Turn 1 must remain open during the reactive wait and emit background progress feedback
  await until(() => harness.messages.some((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background'));
  assert.equal(harness.bridge.activeRuns.size, 1, 'turn must remain active until reactive wakeup finishes');
  const progressEvt = harness.messages.find((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background');
  assert.equal(progressEvt.params.progress.children, 0);
  assert.equal(progressEvt.params.progress.jobs, 1);

  // Wait for Turn 1 to finish autonomously with zero user intervention
  await until(() => !harness.bridge.activeRuns.size);

  const turn1Done = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(turn1Done.status, 'completed');
  const clearedProgress = harness.messages.findLast((m) => m.method === 'turn/progress');
  assert.equal(clearedProgress?.params?.progress, null);

  const schedItem = turn1Done.items.find((it) => it.type === 'dynamicToolCall' && it.tool === 'schedule');
  assert.ok(schedItem, 'expected schedule dynamicToolCall item');
  assert.equal(schedItem.status, 'completed');
  assert.equal(schedItem.arguments?.DurationSeconds, 1);

  const cmdItem = turn1Done.items.find((it) => it.type === 'commandExecution');
  assert.ok(cmdItem, 'expected commandExecution streamed from reactive wakeup');
  assert.equal(cmdItem.command, 'echo ci_green');
  assert.equal(cmdItem.status, 'completed');
  assert.equal(cmdItem.exitCode, 0);
  assert.match(cmdItem.aggregatedOutput || '', /ci_green/);

  const msgTexts1 = turn1Done.items.filter((it) => it.type === 'agentMessage').map((it) => it.text);
  assert.ok(msgTexts1.some((txt) => txt.includes('Timer armed')));
  assert.ok(msgTexts1.some((txt) => txt.includes('AUTO_REVIEW_OK')), 'must stream autonomous wakeup reply automatically');

  // Turn 2 on same warm worker must not duplicate wakeup catch-up replay and must keep all Turn 2 live items
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-3.8-flash', input: [{ type: 'text', text: 'Follow up' }] },
  });
  await until(() => !harness.bridge.activeRuns.size);

  assert.equal(await harness.readSpawnCount(), 1, 'must reuse warm worker across Turn 1 wakeup and Turn 2');
  const turn2Done = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(turn2Done.status, 'completed');
  const turn2Msgs = turn2Done.items.filter((it) => it.type === 'agentMessage').map((it) => it.text);
  assert.deepEqual(turn2Msgs, ['TURN_2_REPLY'], 'must preserve Turn 2 reply without duplicating wakeup reply');
  const turn2Reasoning = turn2Done.items.filter((it) => it.type === 'reasoning').map((it) => it.summary?.[0] || '');
  assert.ok(turn2Reasoning.some((txt) => txt.includes('Checking live state...')), 'must preserve Turn 2 live reasoning');
  const turn2Tools = turn2Done.items.filter((it) => it.type === 'dynamicToolCall' || it.type === 'mcpToolCall');
  assert.ok(turn2Tools.some((it) => it.tool === 'read_file'), 'must preserve Turn 2 live tool calls');
  if (mode === 'direct_live_no_echo') {
    assert.ok(turn2Tools.some((it) => it.type === 'mcpToolCall' && it.server === 'cweb_chatgpt'), 'must preserve Turn 2 MCP tool call');
  }
});
}

test('ACP end_turn recovers a missing reply from the current native prompt (including <CONTEXT_SUMMARY> prefix) and fails empty silent turns without reusing past replies', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', state.sessionId, '.system_generated', 'logs');
let promptCount = 0;
async function handleIncoming({ id, method, params }) {
  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new' || method === 'session/resume') return reply(id, buildStateSnapshot());
  if (method !== 'session/prompt') return reply(id, {});
  if (++promptCount === 1 && prevCount === 0) {
    const prompt = params.prompt.at(-1).text;
    const rows = [
      { type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(),
        content: '<CONTEXT_SUMMARY>\\nEarlier context summary\\n</CONTEXT_SUMMARY>\\n<USER_REQUEST>\\n' + prompt + '\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\nclock\\n</ADDITIONAL_METADATA>' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Recovered native answer' },
      { type: 'CHECKPOINT', status: 'DONE', content: 'checkpoint' },
    ];
    fs.mkdirSync(logsDir, { recursive: true });
    fs.appendFileSync(path.join(logsDir, 'transcript_full.jsonl'), rows.map(row => JSON.stringify(row) + '\\n').join(''));
  }
  reply(id, { stopReason: 'end_turn' });
}
`;
  const harness = await createMockAcpHarness(t, script);
  const send = async () => {
    await harness.bridge.startExternalTurn({
      threadId: 't-acp',
      codex: harness.codex,
      params: { model: 'agy/gemini-3.8-flash', input: [{ type: 'text', text: 'Check my review settings' }] },
    });
    await until(() => !harness.bridge.activeRuns.size);
    return (await harness.bridge.readLedger('t-acp')).externalTurns.at(-1);
  };

  const recovered = await send();
  assert.equal(recovered.status, 'completed');
  assert.deepEqual(recovered.items.filter((item) => item.type === 'agentMessage').map((item) => [item.phase, item.text]), [
    ['final_answer', 'Recovered native answer'],
  ]);
  assert.equal(harness.messages.filter((message) => message.method === 'item/agentMessage/delta').length, 1);

  const missing = await send();
  assert.equal(missing.status, 'failed');
  assert.equal(missing.error?.code, 'AGY_FINAL_REPLY_MISSING');
  assert.doesNotMatch(JSON.stringify(missing.items), /Recovered native answer/);
  assert.equal((await harness.readRpcLog()).filter((row) => row.method === 'session/prompt').length, 3);
});

test('ACP blank answer after tool work resumes once in a restricted worker, preserves steps and restores normal access', async t => {
  const harness = await createMockAcpHarness(t, `
${STANDARD_CAPS_HANDLER}
async function handleIncoming({id, method, params}) {
  const update = data => notify('session/update', { sessionId:state.sessionId, update:data });
  const say = text => update({sessionUpdate:'agent_message_chunk', content:{type:'text',text}});
  if (method === 'initialize') return reply(id, {protocolVersion:1,agentCapabilities:{loadSession:true}});
  if (method === 'session/new') return reply(id, buildStateSnapshot());
  if (method === 'session/resume') {
    say('history must not replay');
    return reply(id,buildStateSnapshot());
  }
  if (method !== 'session/prompt') return reply(id,{});
  if (prevCount === 0) {
    say('Progress only');
    update({ sessionUpdate:'tool_call',toolCallId:'one',title:'run_command',kind:'execute',status:'in_progress',
      rawInput:{CommandLine:'echo one'} });
    update({ sessionUpdate:'tool_call_update',toolCallId:'one',status:'completed',rawOutput:{exitCode:0,output:'one'} });
    say('  \\n');
  } else if (prevCount === 1) {
    const res = await callClient('session/request_permission', {options:[{optionId:'yes',kind:'allow_once'}]});
    logRpc({method:'test/permission',outcome:res.outcome.outcome});
    say('Recovered '); say('once.');
  } else say('Next turn');
  reply(id,{stopReason:'end_turn'});
}`);
  const send = async text => {
    await harness.bridge.startExternalTurn({ threadId: 't-acp', codex: harness.codex,
      params: { model: 'agy/gemini-3-flash', approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, input: [{ type: 'text', text }] } });
    await until(() => !harness.bridge.activeRuns.size);
    return (await harness.bridge.readLedger('t-acp')).externalTurns.at(-1);
  };
  const first = await send('Perform the original operation');
  assert.equal(first.status, 'completed', first.error?.message);
  assert.equal(first.items.filter(it => it.type === 'commandExecution' && it.status === 'completed').length, 1);
  assert.deepEqual(first.items.filter(it => it.type === 'agentMessage').map(it => [it.phase, it.text]),
    [['commentary','Progress only'],['final_answer','Recovered once.']]);
  assert.equal(harness.serverRequests.length, 0);
  const next = await send('Next question');
  assert.equal(next.status,'completed');
  const log = await harness.readRpcLog();
  const spawns = log.filter(r => r.method === 'test/spawn');
  assert.equal(spawns.length, 3);
  const flags = spawns[1].args;
  assert.equal(flags[0], '--settings');
  assert.ok(JSON.parse(flags[1]).permissions.deny.includes('mcp(*)'));
  assert.ok(JSON.parse(flags[1]).permissions.deny.includes('command(*)'));
  assert.ok(flags.includes('--sandbox'));
  assert.ok(!flags.includes('--dangerously-skip-permissions'));
  assert.deepEqual(spawns[2].args,spawns[0].args);
  const attempts = log.filter(r => r.method === 'session/prompt');
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts.map(r => r.params.sessionId), Array(3).fill('sess-acp-1'));
  assert.equal(attempts[1].params.prompt.length, 1);
  assert.doesNotMatch(attempts[1].params.prompt[0].text,/Perform the original operation/);
  assert.match(attempts[1].params.prompt[0].text,/禁止调用工具/);
  assert.deepEqual(log.find(r => r.method === 'session/resume').params.mcpServers, []);
  assert.equal(log.find(r => r.method === 'test/permission').outcome, 'cancelled');
});

test('ACP failed recovery keeps completed work and does not accept an attempted second execution as an answer', async t => {
  const harness = await createMockAcpHarness(t, `
${STANDARD_CAPS_HANDLER}
let receivedCancel;
const cancelled = new Promise(resolve => { receivedCancel = resolve; });
async function handleIncoming({id,method}) {
  if (method === 'session/cancel') { receivedCancel(); return; }
  const update = data => notify('session/update',{sessionId:state.sessionId,update:data});
  if (method === 'initialize') return reply(id,{protocolVersion:1});
  if (method === 'session/new' || method === 'session/resume') return reply(id,buildStateSnapshot());
  if (method !== 'session/prompt') return id === undefined ? undefined : reply(id,{});
  update({sessionUpdate:'tool_call',toolCallId:'exec',title:'run_command',kind:'execute',status:'in_progress',rawInput:{CommandLine:'echo hello'}});
  update({sessionUpdate:'tool_call_update',toolCallId:'exec',status:'completed',rawOutput:{exitCode:0,output:'hello'}});
  // Keep the recovery worker alive until its cancellation reaches the transport.
  // It still responds with invalid duplicate text to exercise the rejection path.
  if (prevCount) await cancelled;
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:prevCount?'invalid duplicate':'\\n'}});
  reply(id,{stopReason:'end_turn'});
}`);
  await harness.bridge.startExternalTurn({
    threadId:'t-acp', codex:harness.codex,
    params:{model:'agy/gemini-3-flash',input:[{type:'text',text:'Check'}]},
  });
  await until(() => !harness.bridge.activeRuns.size);
  const turn = (await harness.bridge.readLedger('t-acp')).externalTurns.at(-1);
  assert.equal(turn.status, 'failed');
  assert.equal(turn.error?.code, 'AGY_FINAL_REPLY_MISSING');
  assert.equal(turn.items.filter(it => it.type === 'commandExecution' && it.status === 'completed').length, 1);
  assert.doesNotMatch(JSON.stringify(turn.items), /invalid duplicate/);
  const log = await harness.readRpcLog();
  assert.equal(log.filter(r => r.method === 'session/prompt').length, 2);
  assert.equal(log.filter(r => r.method === 'session/cancel').length, 1);
});

test('ACP recovery never starts a replacement conversation or executes tools on a missing session', async t => {
  const harness = await createMockAcpHarness(t, `
${STANDARD_CAPS_HANDLER}
async function handleIncoming({id,method}) {
  if (method === 'initialize') return reply(id, {protocolVersion:1,agentCapabilities:{loadSession:true}});
  if (method === 'session/new') return reply(id, buildStateSnapshot());
  if (method === 'session/resume') return send({jsonrpc:'2.0',id,error:{code:-32002,message:'session not found'}});
  reply(id, method === 'session/prompt' ? {stopReason:'end_turn'} : {});
}`);
  await harness.bridge.startExternalTurn({ threadId:'t-acp', codex:harness.codex,
    params:{model:'agy/gemini-3-flash',input:[{type:'text',text:'Check'}]} });
  await until(() => !harness.bridge.activeRuns.size);
  const turn = (await harness.bridge.readLedger('t-acp')).externalTurns.at(-1);
  assert.equal(turn.error?.code, 'AGY_FINAL_REPLY_MISSING');
  const log = await harness.readRpcLog();
  assert.equal(log.filter(r => r.method === 'session/new').length, 1);
  assert.equal(log.filter(r => r.method === 'session/prompt').length, 1);
  assert.equal(log.filter(r => r.method === 'session/resume').length, 1);
});

test('ACP slash and cancelled turns must not request an automatic final answer', async t => {
  const harness = await createMockAcpHarness(t, `
${STANDARD_CAPS_HANDLER}
async function handleIncoming({id,method,params}) {
  if (method === 'initialize') return reply(id,{protocolVersion:1});
  if (method === 'session/new' || method === 'session/resume') return reply(id,buildStateSnapshot());
  if (method === 'session/prompt') return reply(id,{stopReason:params.prompt.at(-1).text.includes('cancel-me')?'cancelled':'end_turn'});
  reply(id,{});
}`);
  for (const text of ['/help','cancel-me']) {
    await harness.bridge.startExternalTurn({ threadId:'t-acp',codex:harness.codex,
      params:{model:'agy/gemini-3-flash',input:[{type:'text',text}]} });
    await until(() => !harness.bridge.activeRuns.size);
  }
  const log = await harness.readRpcLog();
  assert.equal(log.filter(r => r.method === 'session/prompt').length, 2);
  assert.equal(await harness.readSpawnCount(), 1);
});

test('ACP reactive wakeup survives upstream stream-interrupted empty PLANNER_RESPONSE + ERROR_MESSAGE and delivers final answer', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

async function handleIncoming(msg) {
  const { id, method } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Run sync and report' } } });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-sched-stream',
        name: 'schedule',
        args: { DurationSeconds: 1, Prompt: 'Check sync' },
        status: 'in_progress',
        kind: 'other',
        title: 'Run schedule',
        rawInput: {},
      },
    });
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting' } } });
    appendSteps([
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run sync and report' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 1, Prompt: 'Check sync' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + sid + '/task-10\\nTask Description: Timer: 1s' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting' },
    ]);
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 } });
    setTimeout(() => {
      appendSteps([
        { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=' + sid + '/task-10 priority=MESSAGE_PRIORITY_HIGH content=Check sync' },
        { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: '' },
      ]);
      setTimeout(() => {
        appendSteps([
          { step_index: 6, type: 'ERROR_MESSAGE', status: 'DONE', content: 'Error: The stream was interrupted. Please continue the task you were working on.', error: 'The stream was interrupted. Please continue the task you were working on.' },
        ]);
        setTimeout(() => {
          appendSteps([
            { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo recovered_ok', Cwd: '/tmp' } }] },
            { step_index: 8, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\\n\\nCommand output:\\nrecovered_ok' },
            { step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'STREAM_RECOVERED_FINAL_FEEDBACK', input_tokens: 90, output_tokens: 18 },
          ]);
        }, 250);
      }, 250);
    }, 200);
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.startExternalTurn({
    threadId: 't-acp-stream-recover',
    codex: harness.codex,
    params: { model: 'agy/gemini-3.8-flash', input: [{ type: 'text', text: 'Run sync and report' }] },
  });

  await until(() => !harness.bridge.activeRuns.size);

  const completions = harness.messages.filter((m) => m.method === 'turn/completed');
  assert.equal(completions.length, 1, 'must emit turn/completed exactly once after stream recovery');
  const turn = completions[0].params.turn;
  assert.equal(turn.status, 'completed');
  const msgTexts = turn.items.filter((it) => it.type === 'agentMessage').map((it) => it.text);
  assert.ok(msgTexts.some((txt) => txt.includes('STREAM_RECOVERED_FINAL_FEEDBACK')), 'must include final feedback after stream recovery');
});

test('ACP plan mode recovers from set_config_option mode drift, syncs current_mode_update exit, and re-applies on cold resume', async (t) => {
  const script = `
let promptIdx = 0;
let modelSetCount = 0;
const state = { sessionId: 'acp-plan-drift-1', mode: 'default', model: 'gemini-3-flash', thoughtLevel: 'low' };
const snapshot = () => ({
  sessionId: state.sessionId,
  modes: {
    availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }],
    currentModeId: state.mode,
  },
  configOptions: [
    { id: 'mode', category: 'mode', type: 'select', currentValue: state.mode, options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
    { id: 'model', type: 'select', currentValue: state.model, options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }, { value: 'gemini-4-argon', name: 'Gemini 4 Argon' }] },
    { id: 'thought_level', type: 'select', currentValue: state.thoughtLevel, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ],
});
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
    });
  }
  if (method === 'session/new') { state.mode = 'default'; return reply(id, snapshot()); }
  if (method === 'session/resume') { state.mode = 'default'; return reply(id, snapshot()); }
  if (method === 'session/set_mode') { state.mode = params.modeId; return reply(id, {}); }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') {
      state.model = params.value;
      modelSetCount += 1;
      if (modelSetCount === 1) state.mode = 'default'; // simulate AGY mode reset on model switch
    }
    if (params.configId === 'thought_level') state.thoughtLevel = params.value;
    return reply(id, { configOptions: snapshot().configOptions });
  }
  if (method === 'session/close') return reply(id, {});
  if (method === 'session/prompt') {
    promptIdx += 1;
    const sid = params.sessionId;
    if (promptIdx === 1) {
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Create plan and exit' } } });
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } });
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Plan approved and exited' } } });
      return reply(id, { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 } });
    }
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Resume plan check' } } });
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'COLD_RESUME_PLAN_OK' } } });
    return reply(id, { stopReason: 'end_turn', usage: { inputTokens: 70, outputTokens: 10, totalTokens: 80 } });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  const relay = new SharedMcpRelay();
  t.after(() => relay.close());
  const readOnlyHistory = [];
  harness.bridge.createSharedMcp = async ({ threadId, readOnly }) => {
    const lease = await relay.open({ threadId, readOnly, request: async () => ({ data: [] }) });
    const origSetReadOnly = lease.setReadOnly;
    lease.setReadOnly = (nextReadOnly) => {
      readOnlyHistory.push(Boolean(nextReadOnly));
      return origSetReadOnly(nextReadOnly);
    };
    readOnlyHistory.push(Boolean(readOnly));
    return lease;
  };

  await harness.bridge.startExternalTurn({
    threadId: 't-plan-acp',
    codex: harness.codex,
    params: {
      model: 'agy/gemini-4-argon',
      effort: 'high',
      collaborationMode: { mode: 'plan', settings: { model: 'agy/gemini-4-argon' } },
      input: [{ type: 'text', text: 'Create plan and exit' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  const log1 = await harness.readRpcLog();
  const promptIdx1 = log1.findIndex((r) => r.method === 'session/prompt');
  const setModelIdx1 = log1.findIndex((r) => r.method === 'session/set_config_option' && r.params?.configId === 'model');
  assert.ok(setModelIdx1 >= 0 && promptIdx1 > setModelIdx1, `expected model config update before prompt, got: ${JSON.stringify(log1.map((r) => r.method))}`);
  const rePinnedModeCall = log1.slice(setModelIdx1 + 1, promptIdx1).find((r) => r.method === 'session/set_mode' && r.params?.modeId === 'plan');
  assert.ok(rePinnedModeCall, 'must re-apply session/set_mode(plan) when set_config_option(model) resets mode to default');

  assert.deepEqual(readOnlyHistory, [true, false], 'current_mode_update -> default must unlock sharedMcp lease readOnly');
  const exitNotif = harness.messages.find((m) => m.method === 'thread/settings/updated' && m.params?.threadId === 't-plan-acp' && (m.params?.collaborationMode === null || m.params?.collaborationMode?.mode === 'default'));
  assert.ok(exitNotif, 'current_mode_update -> default must notify thread/settings/updated');
  const ledgerAfterExit = JSON.parse(await readFile(path.join(harness.dir, 'external-turns', 't-plan-acp.json'), 'utf8'));
  assert.equal(ledgerAfterExit.externalCollaborationMode, null, 'must clear externalCollaborationMode after current_mode_update exit');

  // Shut down and cold-resume into plan mode on a fresh bridge; session/resume returns mode: default
  await harness.bridge.prepareShutdown();
  const messages2 = [];
  const bridge2 = new ExternalAgentBridge({
    getStateDir: () => harness.dir,
    env: {
      PATH: process.env.PATH,
      HOME: harness.dir,
      CWEB_AGY_BIN: harness.binary,
      CWEB_AGY_ACP: '1',
      CWEB_EXTERNAL_AGENTS: '1',
    },
    publishNotification: (message) => messages2.push(structuredClone(message)),
  });
  t.after(() => bridge2.prepareShutdown().catch(() => {}));

  await bridge2.startExternalTurn({
    threadId: 't-plan-acp',
    codex: harness.codex,
    params: {
      model: 'agy/gemini-4-argon',
      effort: 'high',
      collaborationMode: { mode: 'plan', settings: { model: 'agy/gemini-4-argon' } },
      input: [{ type: 'text', text: 'Resume plan check' }],
    },
  });
  await until(() => !bridge2.activeRuns.size);

  const log2 = (await harness.readRpcLog()).filter((r) => r.spawnIndex === 2);
  const resumeIdx = log2.findIndex((r) => r.method === 'session/resume');
  const resumePromptIdx = log2.findIndex((r) => r.method === 'session/prompt');
  assert.ok(resumeIdx >= 0, 'expected cold session/resume');
  assert.ok(log2.slice(resumeIdx + 1, resumePromptIdx).some((r) => r.method === 'session/set_mode' && r.params?.modeId === 'plan'), 'must call session/set_mode(plan) after session/resume reports default');
});

test('ACP run_command transitioning to background with empty rawOutput holds reactive wait, reopens card, approves wakeup permission, and completes once', async (t) => {
  const resultsOut = path.join(os.tmpdir(), `cweb-bg-cmd-wakeup-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  t.after(() => rm(resultsOut, { force: true }));

  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const resultsOutPath = process.env.TEST_RESULTS_OUT;
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const bgLogPath = path.join(geminiDir, 'cweb-bg-cmd-' + sid + '.log');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    // Replicate real /usr/local/bin/agy acp behavior:
    // Emit another parallel finished tool first so baselineToolsQueue must match by shell command,
    // and emit run_command tool_call_update(status: completed, rawOutput: null) when backgrounded.
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_read_parallel',
        name: 'read_file',
        kind: 'other',
        title: 'Read sample',
        rawInput: { Path: '/tmp/sample.txt' },
        status: 'in_progress',
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_bg_9196',
        name: 'run_command',
        kind: 'execute',
        title: 'node --test test/e2e/sample.test.mjs',
        rawInput: { CommandLine: 'node --test test/e2e/sample.test.mjs', Cwd: '/tmp' },
        status: 'in_progress',
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_bg_9196',
        status: 'completed',
        rawOutput: null,
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_read_parallel',
        status: 'completed',
        rawOutput: { output: 'SAMPLE_OK' },
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started long test in background.' } },
    });

    // Note: GENERIC for run_command (step 2) arrives BEFORE read_file DONE (step 3) in transcript!
    appendSteps([
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run long test in background' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: '/tmp/sample.txt' } },
          { name: 'run_command', args: { CommandLine: 'node --test test/e2e/sample.test.mjs', Cwd: '/tmp' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Created At: 2026-11-15T01:04:58+08:00\\nTool is running as a background task with task id: ' + sid + '/task-643\\nTask Description: node --test test/e2e/sample.test.mjs\\nTask logs are available at: file://' + bgLogPath,
      },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'SAMPLE_OK' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Started long test in background.' },
    ]);
    fs.writeFileSync(bgLogPath, 'BG_TEST_RUNNING\\n', 'utf8');

    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } });

    setTimeout(async () => {
      fs.appendFileSync(bgLogPath, 'BG_TEST_FINISHED\\n', 'utf8');
      appendSteps([
        {
          step_index: 5,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '[Message] sender=' + sid + '/task-643\\nTask id "' + sid + '/task-643" finished with result:\\n\\nCommand exited with code 0.\\n\\nCommand output:\\nALL_E2E_GREEN',
        },
        {
          step_index: 6,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo WAKEUP_FOLLOWUP_OK', Cwd: '/tmp' } }],
        },
      ]);
      const permRes = await callClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'wakeup-perm-1', title: 'Run echo WAKEUP_FOLLOWUP_OK', kind: 'execute', rawInput: { CommandLine: 'echo WAKEUP_FOLLOWUP_OK' } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      fs.appendFileSync(resultsOutPath, JSON.stringify({ permRes }) + '\\n', 'utf8');
      if (permRes?.outcome?.outcome !== 'selected') {
        appendSteps([
          { step_index: 7, type: 'GENERIC', status: 'ERROR', content: 'Tool execution was canceled' },
          { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'FAILED_CANCELLED' },
        ]);
        return;
      }
      appendSteps([
        { step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\\n\\nCommand output:\\nWAKEUP_FOLLOWUP_OK' },
        { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAKEUP_VERIFIED_DONE', input_tokens: 120, output_tokens: 15 },
      ]);
    }, 250);
  }
}
`;

  const harness = await createMockAcpHarness(t, script, { TEST_RESULTS_OUT: resultsOut });

  await harness.bridge.startExternalTurn({
    threadId: 't-bg-cmd',
    codex: harness.codex,
    autonomous: false,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'Run long test in background' }] },
  });

  // Turn must stay open with background progress while task-643 runs
  await until(() => harness.messages.some((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background'));
  assert.equal(harness.bridge.activeRuns.size, 1, 'turn must remain open after run_command completes ACP update with null rawOutput');
  assert.equal(harness.messages.filter((m) => m.method === 'turn/completed').length, 0, 'must not emit turn/completed before background task-643 finishes');

  // Approve wakeup follow-up command permission during reactive hold
  await until(() => harness.serverRequests.some((r) => r.method === 'item/commandExecution/requestApproval' && r.params?.command?.includes('WAKEUP_FOLLOWUP_OK')));
  const wakeupPermReq = harness.serverRequests.findLast((r) => r.method === 'item/commandExecution/requestApproval');
  harness.bridge.respondToServerRequest(wakeupPermReq.id, { decision: 'acceptForSession' });

  await until(() => !harness.bridge.activeRuns.size);

  const permLog = (await readFile(resultsOut, 'utf8')).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(permLog[0]?.permRes?.outcome?.outcome, 'selected', 'wakeup session/request_permission must be approved, not cancelled');

  const completedTurns = harness.messages.filter((m) => m.method === 'turn/completed');
  assert.equal(completedTurns.length, 1, 'must complete turn/completed exactly once after wakeup finishes');
  const turnItems = completedTurns[0].params.turn.items;
  const bgCmd = turnItems.find((it) => it.type === 'commandExecution' && it.command.includes('sample.test.mjs'));
  assert.ok(bgCmd, 'expected original backgrounded commandExecution item');
  assert.equal(bgCmd.status, 'completed');
  assert.equal(bgCmd.exitCode, 0);
  assert.match(bgCmd.aggregatedOutput || '', /BG_TEST_FINISHED/);

  const wakeupCmd = turnItems.find((it) => it.type === 'commandExecution' && it.command.includes('WAKEUP_FOLLOWUP_OK'));
  assert.ok(wakeupCmd, 'expected wakeup follow-up commandExecution item');
  assert.equal(wakeupCmd.status, 'completed');

  const finalTexts = turnItems.filter((it) => it.type === 'agentMessage').map((it) => it.text);
  assert.ok(finalTexts.some((txt) => txt.includes('WAKEUP_VERIFIED_DONE')), 'expected autonomous wakeup reply after background command');
});

test('synchronous run_command emitting historical background-task text does not trigger background mode', async (t) => {
  const bgBannerPrefix = 'Tool is running as a background ' + 'task with task id:';

  assert.equal(
    extractAgyBackgroundTaskLaunch(`${bgBannerPrefix} real-bg-42\nWait for notification.`),
    'real-bg-42',
  );
  assert.equal(
    extractAgyBackgroundTaskLaunch(
      `Created At: 2026-11-15T04:50:00Z\nCompleted At: 2026-11-15T04:50:01Z\nCommand exited with code 0.\n\nCommand output:\n1007: ${bgBannerPrefix} stale-123\n`,
    ),
    null,
  );

  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};
const bgPrefix = 'Tool is running as a background ' + 'task with task id:';

async function handleIncoming(msg) {
  const { id, method } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    const outputText =
      'Created At: 2026-11-15T04:50:00Z\\n' +
      'Completed At: 2026-11-15T04:50:01Z\\n' +
      'Command exited with code 0.\\n\\nCommand output:\\n' +
      '1007: "content": "' + bgPrefix + ' stale-task-999"\\n';
    appendSteps([
      { step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-15T04:49:59Z', content: 'Inspect transcript' },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-11-15T04:50:00Z', completed_at: '2026-11-15T04:50:01Z', content: outputText },
    ]);
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sync_hist',
        name: 'run_command',
        kind: 'execute',
        title: 'rg transcript.jsonl',
        rawInput: { CommandLine: 'rg transcript.jsonl', WaitMsBeforeAsync: 5000 },
        status: 'in_progress',
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_sync_hist',
        status: 'completed',
        rawOutput: { output: outputText },
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished synchronous inspection.' } },
    });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'Inspect transcript' }] },
  });

  await until(() => !harness.bridge.activeRuns.size);

  const bgProgress = harness.messages.filter((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background');
  assert.equal(bgProgress.length, 0, 'synchronous completed run_command must never emit background progress');

  const completedTurns = harness.messages.filter((m) => m.method === 'turn/completed');
  assert.equal(completedTurns.length, 1);
  const turn = completedTurns[0].params.turn;
  assert.equal(turn.status, 'completed');
  const cmd = turn.items.find((it) => it.type === 'commandExecution');
  assert.ok(cmd);
  assert.equal(cmd.status, 'completed');
  assert.equal(cmd.exitCode, 0);
  const texts = turn.items.filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.match(texts, /Finished synchronous inspection\./);
});

test('steering while parked in reactive wait resets ACP session cleanly and survives past 4.3s without cancelFallbackTimer kill', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

let promptCount = 0;
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    promptCount += 1;
    const text = (params.prompt.find((b) => b.type === 'text')?.text || '').trim();
    if (promptCount === 1) {
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_sched_bg',
          name: 'schedule',
          kind: 'other',
          title: 'Wait 15s',
          rawInput: { DurationSeconds: 15, Prompt: 'delayed task' },
          status: 'in_progress',
        },
      });
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_sched_bg',
          status: 'completed',
          rawOutput: { Scheduled: true },
        },
      });
      appendSteps([
        { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: text },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Timer armed for 15s.' },
      ]);
      notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Timer armed for 15s.' } },
      });
      reply(id, { stopReason: 'end_turn' });
      return;
    }

    // Leg 2 after reactive-hold steer: run longer than the 4000ms cancelFallbackTimer window.
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working after steer... ' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 4350));
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED_SURVIVED_4300MS' } },
    });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-argon', input: [{ type: 'text', text: 'Start 15s timer' }] },
  });

  await until(() => harness.messages.some((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background'));
  assert.equal(harness.bridge.activeRuns.size, 1, 'turn must remain open in reactive hold');

  const active = harness.bridge.activeTurn('t-acp');
  assert.ok(active?.acceptSteer, 'active turn must accept steer while in reactive hold');
  assert.equal(active.acceptSteer({ entry: { id: 'steer-reactive-1', text: 'STEER_OVER_4300MS' } }), true);

  await until(() => !harness.bridge.activeRuns.size, 10000);

  assert.equal(await harness.readSpawnCount(), 1, 'reactive-hold steer must reuse warm worker via session/close + session/resume');

  const rpc = await harness.readRpcLog();
  const closeIdx = rpc.findIndex((m) => m.method === 'session/close');
  const secondPromptIdx = rpc.findLastIndex((m) => m.method === 'session/prompt');
  const resumeIdx = rpc.findIndex((m, idx) => idx > closeIdx && m.method === 'session/resume');
  assert.ok(closeIdx >= 0, 'expected session/close barrier when steering out of reactive hold');
  assert.ok(resumeIdx > closeIdx && resumeIdx < secondPromptIdx, 'expected session/resume after session/close and before steered session/prompt');

  const completedTurns = harness.messages.filter((m) => m.method === 'turn/completed');
  assert.equal(completedTurns.length, 1);
  const turn = completedTurns[0].params.turn;
  assert.equal(turn.status, 'completed', `expected completed turn, got ${turn.status}: ${turn.error?.message || ''}`);
  const finalTexts = turn.items.filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.match(finalTexts, /STEERED_SURVIVED_4300MS/);
});

test('non-image attachments are never misclassified as PNG vision blocks while valid raster images pass magic-byte validation', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-img-magic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const xlsxBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mock-xlsx-payload')]);
  const pdfBuf = Buffer.from('%PDF-1.7\n%mock-pdf\n');
  const csvBuf = Buffer.from('sku,qty\nA001,42\n');
  const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
  const pngBuf = Buffer.from(ONE_BY_ONE_PNG_B64, 'base64');
  const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const webpBuf = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  const gifBuf = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;');

  assert.equal(detectSupportedImageMimeType(xlsxBuf), null);
  assert.equal(detectSupportedImageMimeType(pdfBuf), null);
  assert.equal(detectSupportedImageMimeType(csvBuf), null);
  assert.equal(detectSupportedImageMimeType(svgBuf), null);
  assert.equal(detectSupportedImageMimeType(pngBuf), 'image/png');
  assert.equal(detectSupportedImageMimeType(jpgBuf), 'image/jpeg');
  assert.equal(detectSupportedImageMimeType(webpBuf), 'image/webp');
  assert.equal(detectSupportedImageMimeType(gifBuf), 'image/gif');

  const xlsxPath = path.join(dir, '周转总表11-15.xlsx');
  const pdfPath = path.join(dir, 'report.pdf');
  const csvPath = path.join(dir, 'data.csv');
  const svgPath = path.join(dir, 'diagram.svg');
  const fakePngPath = path.join(dir, 'fake.png');
  const validPngPath = path.join(dir, 'chart.png');

  await writeFile(xlsxPath, xlsxBuf);
  await writeFile(pdfPath, pdfBuf);
  await writeFile(csvPath, csvBuf);
  await writeFile(svgPath, svgBuf);
  await writeFile(fakePngPath, xlsxBuf);
  await writeFile(validPngPath, pngBuf);

  assert.equal(isSupportedRasterImageFile(xlsxPath), false);
  assert.equal(isSupportedRasterImageFile(pdfPath), false);
  assert.equal(isSupportedRasterImageFile(csvPath), false);
  assert.equal(isSupportedRasterImageFile(svgPath), false);
  assert.equal(isSupportedRasterImageFile(fakePngPath), false);
  assert.equal(isSupportedRasterImageFile(validPngPath), true);

  const nonImageOnlyBlocks = await buildAgyPromptBlocks('Analyze spreadsheet', [xlsxPath, pdfPath, csvPath, svgPath, fakePngPath]);
  assert.deepEqual(nonImageOnlyBlocks, [{ type: 'text', text: 'Analyze spreadsheet' }]);

  const mixedBlocks = await buildAgyPromptBlocks('Analyze spreadsheet and chart', [xlsxPath, validPngPath]);
  assert.equal(mixedBlocks.length, 2);
  assert.equal(mixedBlocks[0].type, 'image');
  assert.equal(mixedBlocks[0].mimeType, 'image/png');
  assert.equal(mixedBlocks[0].data, ONE_BY_ONE_PNG_B64);
  assert.deepEqual(mixedBlocks[1], { type: 'text', text: 'Analyze spreadsheet and chart' });
});

test('AGY ACP handles .xlsx workspace attachments without image blocks while still granting additionalDirectories access', async (t) => {
  const extDir = await mkdtemp(path.join(os.tmpdir(), 'cweb-ext-uploads-'));
  t.after(() => rm(extDir, { recursive: true, force: true }));

  const xlsxPath = path.join(extDir, '周转总表11-15.xlsx');
  await writeFile(xlsxPath, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('xlsx-inventory-bytes')]));

  const script = `
${STANDARD_CAPS_HANDLER}
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: { resume: {}, close: {}, additionalDirectories: {} },
      },
    });
    return;
  }
  if (method === 'session/new') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode') {
    state.mode = params.modeId;
    reply(id, {});
    return;
  }
  if (method === 'session/set_config_option') {
    reply(id, { configOptions: buildStateSnapshot().configOptions });
    return;
  }
  if (method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
    for (const block of blocks) {
      if (block?.type === 'image') {
        const b = Buffer.from(String(block.data || ''), 'base64');
        const isPng = b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
        const isJpg = b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
        const isWebp = b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP';
        const isGif = b.length >= 6 && (b.subarray(0, 6).toString('ascii') === 'GIF87a' || b.subarray(0, 6).toString('ascii') === 'GIF89a');
        if (!isPng && !isJpg && !isWebp && !isGif) {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'INVALID_ARGUMENT (code 400): Unable to process input image' } });
          return;
        }
      }
    }
    const imageCount = blocks.filter((b) => b?.type === 'image').length;
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'READ_OK images=' + imageCount } },
    });
    reply(id, { stopReason: 'end_turn' });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);

  // Turn 1: .xlsx attachment only (prompt references outside-cwd attachment path).
  const xlsxPrompt = `每周自动生成补货表\n\n附件已保存到当前工作区（保留 7 天），请读取以下路径：\n- ${xlsxPath}`;
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: {
      model: 'agy/gemini-4-hydrogen',
      input: [{ type: 'text', text: xlsxPrompt, text_elements: [] }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  let completedTurns = harness.messages.filter((m) => m.method === 'turn/completed');
  assert.equal(completedTurns.length, 1);
  assert.equal(completedTurns[0].params.turn.status, 'completed', completedTurns[0].params.turn.error?.message || '');

  // Turn 2: Mixed .xlsx path in prompt + inline data:image PNG in input.
  // Non-image .xlsx path must NOT suppress the inline PNG image, and .xlsx must still not be sent as an image block.
  await harness.bridge.startExternalTurn({
    threadId: 't-acp',
    codex: harness.codex,
    params: {
      model: 'agy/gemini-4-hydrogen',
      input: [
        { type: 'text', text: `对照图和表\n\n附件已保存到当前工作区（保留 7 天），请读取以下路径：\n- ${xlsxPath}`, text_elements: [] },
        { type: 'image', url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}`, detail: 'auto' },
      ],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  completedTurns = harness.messages.filter((m) => m.method === 'turn/completed');
  assert.equal(completedTurns.length, 2);
  assert.equal(completedTurns[1].params.turn.status, 'completed', completedTurns[1].params.turn.error?.message || '');

  const rpc = await harness.readRpcLog();
  const sessionNew = rpc.find((m) => m.method === 'session/new');
  assert.ok(sessionNew?.params?.additionalDirectories?.includes(extDir), 'expected additionalDirectories to grant access to external .xlsx parent dir');

  const promptCalls = rpc.filter((m) => m.method === 'session/prompt');
  assert.equal(promptCalls.length, 2);

  const turn1Blocks = promptCalls[0].params.prompt;
  assert.equal(turn1Blocks.filter((b) => b.type === 'image').length, 0, '.xlsx attachment must not become an ACP image block');
  assert.equal(turn1Blocks.filter((b) => b.type === 'text').length, 1);
  assert.ok(turn1Blocks[0].text.includes(xlsxPath));

  const turn2Blocks = promptCalls[1].params.prompt;
  const turn2Images = turn2Blocks.filter((b) => b.type === 'image');
  assert.equal(turn2Images.length, 1, 'inline PNG image must not be suppressed by non-image .xlsx attachment');
  assert.equal(turn2Images[0].mimeType, 'image/png');
  assert.equal(turn2Images[0].data, ONE_BY_ONE_PNG_B64);
});

test('DSH / custom provider turns exclude .xlsx attachments from image contentBlocks while keeping real PNGs', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-attach-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const script = path.join(dir, 'mock-dsh.mjs');
  const logFile = path.join(dir, 'dsh-calls.jsonl');
  const xlsxPath = path.join(dir, '周转总表11-15.xlsx');
  const pngPath = path.join(dir, 'screenshot.png');

  await writeFile(xlsxPath, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mock-xlsx')]));
  await writeFile(pngPath, Buffer.from(ONE_BY_ONE_PNG_B64, 'base64'));

  await writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const logFile = ${JSON.stringify(logFile)};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let sid = '';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify(m) + '\\n');
  const reply = (result) => send({ id: m.id, result });
  if (m.method === 'session/query') {
    sid = m.params.sessionId;
    const blocks = m.params.contentBlocks || [];
    const lastText = blocks.at(-1)?.text || '';
    if (lastText.startsWith('/')) return reply({ kind: 'command', execution: { result: { kind: 'success' } } });
    for (const block of blocks) {
      if (block.type === 'image') {
        const b = Buffer.from(String(block.data || ''), 'base64');
        const isPng = b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
        if (!isPng) {
          send({ id: m.id, error: { code: -32602, message: 'INVALID_ARGUMENT: Unable to process input image' } });
          return;
        }
      }
    }
    return reply({ kind: 'turn' });
  }
  if (m.method === 'session/wait') {
    send({ method: 'session.event', params: { sessionId: sid, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } });
  }
  reply({});
  if (m.method === 'shutdown') setTimeout(() => process.exit(0), 10);
});
`, { mode: 0o755 });

  const notes = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CWEB_DSH_HOME: path.join(dir, '.dsh'),
      CWEB_DSH_BIN: script,
      CWEB_DSH_RPC_TIMEOUT_MS: '1000',
      CWEB_DSH_INITIALIZE_TIMEOUT_MS: '2000',
      CWEB_EXTERNAL_STREAM_STALL_MS: '5000',
      CWEB_EXTERNAL_PROGRESS_STALL_MS: '10000',
      CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '100',
    },
    fetchImpl: async () => new Response('{}'),
    publishNotification: (n) => notes.push(n),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => { await bridge.prepareShutdown().catch(() => {}); });

  await bridge.customProviders.save({
    id: 'fixture',
    name: 'Fixture',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'fixture',
    models: [{ id: 'model' }],
  });

  const codex = { request: async () => ({ thread: { id: 't-dsh', cwd: dir, turns: [] } }) };

  // Turn 1: .xlsx only
  await bridge.startExternalTurn({
    threadId: 't-dsh',
    codex,
    stateDir: dir,
    params: {
      model: 'custom/fixture/model',
      input: [{ type: 'text', text: `请读取\n\n附件已保存到当前工作区（保留 7 天），请读取以下路径：\n- ${xlsxPath}` }],
    },
  });
  await until(() => notes.filter((n) => n.method === 'turn/completed').length === 1, 8000);
  assert.equal(notes.filter((n) => n.method === 'turn/completed')[0].params.turn.status, 'completed');

  // Turn 2: mixed .xlsx + .png
  await bridge.startExternalTurn({
    threadId: 't-dsh',
    codex,
    stateDir: dir,
    params: {
      model: 'custom/fixture/model',
      input: [{ type: 'text', text: `请结合表和图\n\n附件已保存到当前工作区（保留 7 天），请读取以下路径：\n- ${xlsxPath}\n- ${pngPath}` }],
    },
  });
  await until(() => notes.filter((n) => n.method === 'turn/completed').length === 2, 8000);
  assert.equal(notes.filter((n) => n.method === 'turn/completed')[1].params.turn.status, 'completed');

  const calls = (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  const queries = calls.filter((c) => c.method === 'session/query' && !c.params.contentBlocks.at(-1).text.startsWith('/'));
  assert.equal(queries.length, 2);

  assert.equal(queries[0].params.contentBlocks.filter((b) => b.type === 'image').length, 0);
  assert.equal(queries[0].params.contentBlocks.filter((b) => b.type === 'text').length, 1);

  const turn2Imgs = queries[1].params.contentBlocks.filter((b) => b.type === 'image');
  assert.equal(turn2Imgs.length, 1);
  assert.equal(turn2Imgs[0].mimeType, 'image/png');
  assert.equal(turn2Imgs[0].data, ONE_BY_ONE_PNG_B64);
});

function pbVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbTag(fieldNumber, wireType) {
  return pbVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
}

function pbVarintField(fieldNumber, value) {
  return Buffer.concat([pbTag(fieldNumber, 0), pbVarint(value)]);
}

function pbBytesField(fieldNumber, bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([pbTag(fieldNumber, 2), pbVarint(buf.length), buf]);
}

function buildSyntheticAgyUserStepPayload({ promptText, metadata = 'meta-bytes', mediaEntries = [] }) {
  const userInputParts = [pbBytesField(2, promptText)];
  for (const m of mediaEntries) {
    const mediaParts = [pbBytesField(1, m.mimeType || 'image/png')];
    if (m.data) mediaParts.push(pbBytesField(2, m.data));
    if (m.uri) mediaParts.push(pbBytesField(5, m.uri));
    userInputParts.push(pbBytesField(9, Buffer.concat(mediaParts)));
  }
  return Buffer.concat([
    pbVarintField(1, 14),
    pbVarintField(4, 3),
    pbBytesField(5, metadata),
    pbBytesField(19, Buffer.concat(userInputParts)),
  ]);
}

test('sanitizeAgyConversationMedia strips non-raster media historically and corrupt raster media on stripLatestUserMedia while preserving valid screenshots and metadata', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-sanitize-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = 'sess-sanitize-unit';
  const geminiHome = path.join(dir, '.gemini');
  const convDir = path.join(geminiHome, 'antigravity-cli', 'conversations');
  const uploadDir = path.join(geminiHome, 'antigravity-cli', 'brain', sid, '.user_uploaded');
  await mkdir(convDir, { recursive: true });
  await mkdir(uploadDir, { recursive: true });

  const fakePngPath = path.join(uploadDir, 'fake.png');
  const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, ...Buffer.from('xl/workbook.xml')]);
  await writeFile(fakePngPath, xlsxBytes);

  const validPngBytes = Buffer.from(ONE_BY_ONE_PNG_B64, 'base64');
  const corruptPngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('CORRUPT_BODY_DATA'),
  ]);

  const step0Payload = buildSyntheticAgyUserStepPayload({
    promptText: 'step 0 valid png',
    mediaEntries: [{ mimeType: 'image/png', data: validPngBytes }],
  });
  const step1Payload = buildSyntheticAgyUserStepPayload({
    promptText: 'step 1 xlsx',
    mediaEntries: [{ mimeType: 'image/png', data: xlsxBytes, uri: fakePngPath }],
  });
  const step2Payload = buildSyntheticAgyUserStepPayload({
    promptText: 'step 2 corrupt png',
    mediaEntries: [{ mimeType: 'image/png', data: corruptPngBytes }],
  });

  const dbPath = path.join(convDir, `${sid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const ins = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  ins.run(0, 14, step0Payload);
  ins.run(1, 14, step1Payload);
  ins.run(2, 14, step2Payload);
  db.close();

  const directCorruptCheck = stripInvalidMediaFromStepPayload(step2Payload, { stripAllMedia: false });
  assert.equal(directCorruptCheck.changed, false);
  assert.equal(directCorruptCheck.remainingMediaCount, 1);

  const passA = await sanitizeAgyConversationMedia(sid, { geminiHomes: [geminiHome], stripLatestUserMedia: false });
  assert.equal(passA.inspectedDbs, 1);
  assert.equal(passA.modifiedSteps, 1);
  assert.equal(fs.existsSync(fakePngPath), false);

  const dbAfterA = new DatabaseSync(dbPath);
  const rowsA = dbAfterA.prepare('SELECT idx, step_payload FROM steps ORDER BY idx ASC').all();
  dbAfterA.close();
  assert.equal(Buffer.compare(Buffer.from(rowsA[0].step_payload), step0Payload), 0);
  assert.equal(Buffer.from(rowsA[1].step_payload).includes(Buffer.from('step 1 xlsx')), true);
  assert.equal(Buffer.from(rowsA[1].step_payload).includes(Buffer.from('meta-bytes')), true);
  assert.equal(Buffer.from(rowsA[1].step_payload).includes(Buffer.from('PK\x03\x04')), false);
  assert.equal(Buffer.compare(Buffer.from(rowsA[2].step_payload), step2Payload), 0);

  const passB = await sanitizeAgyConversationMedia(sid, { geminiHomes: [geminiHome], stripLatestUserMedia: true });
  assert.equal(passB.modifiedSteps, 1);

  const dbAfterB = new DatabaseSync(dbPath);
  const rowsB = dbAfterB.prepare('SELECT idx, step_payload FROM steps ORDER BY idx ASC').all();
  dbAfterB.close();
  assert.equal(Buffer.compare(Buffer.from(rowsB[0].step_payload), step0Payload), 0);
  assert.equal(Buffer.from(rowsB[2].step_payload).includes(Buffer.from('step 2 corrupt png')), true);
  assert.equal(Buffer.from(rowsB[2].step_payload).includes(Buffer.from('meta-bytes')), true);
  assert.equal(Buffer.from(rowsB[2].step_payload).includes(Buffer.from('CORRUPT_BODY_DATA')), false);
});

test('ExternalAgentBridge proactively heals poisoned AGY SQLite DB before ACP session/resume', async (t) => {
  const sid = 'project-poisoned-sid';
  const { dir, bridge, messages, codex, readRpcLog, readSpawnCount } = await createMockAcpHarness(t, `
${STANDARD_CAPS_HANDLER}
const { DatabaseSync } = await import('node:sqlite');
const path = await import('node:path');
const dbPath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations', '${sid}.db');
state.sessionId = '${sid}';

async function handleIncoming(msg) {
  if (msg.method === 'initialize') {
    reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    return;
  }
  if (msg.method === 'session/resume') {
    state.sessionId = msg.params?.sessionId || '${sid}';
    reply(msg.id, buildStateSnapshot());
    return;
  }
  if (msg.method === 'session/set_mode') {
    state.mode = msg.params?.modeId || state.mode;
    reply(msg.id, {});
    return;
  }
  if (msg.method === 'session/set_config_option') {
    reply(msg.id, buildStateSnapshot());
    return;
  }
  if (msg.method === 'session/prompt') {
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14').all();
    db.close();
    const hasPoison = rows.some((r) => Buffer.from(r.step_payload).includes(Buffer.from([0x50, 0x4b, 0x03, 0x04])));
    const text = hasPoison
      ? '⚠ INVALID_ARGUMENT (code 400): Unable to process input image. Please retry'
      : 'Project库存补货表已正常读取并生成方案';
    notify('session/update', {
      sessionId: state.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });
    reply(msg.id, { stopReason: 'end_turn' });
  }
}
`);

  const convDir = path.join(dir, '.gemini', 'antigravity-cli', 'conversations');
  await mkdir(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${sid}.db`);
  const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, ...Buffer.from('xlsx-poison')]);
  const poisonedPayload = buildSyntheticAgyUserStepPayload({
    promptText: 'old poisoned xlsx turn',
    mediaEntries: [{ mimeType: 'image/png', data: xlsxBytes }],
  });
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(2163, 14, poisonedPayload);
  db.close();

  await bridge.updateLedger('t-acp', dir, (ledger) => {
    ledger.agySessionId = sid;
  });

  await bridge.startExternalTurn({
    threadId: 't-acp',
    codex,
    stateDir: dir,
    params: {
      model: 'agy/gemini-3-flash',
      input: [{ type: 'text', text: '继续分析库存补货表' }],
    },
  });

  await until(() => messages.some((m) => m.method === 'turn/completed'), 8000);
  const completed = messages.find((m) => m.method === 'turn/completed');
  assert.equal(completed.params.turn.status, 'completed');
  const agentTexts = completed.params.turn.items
    .filter((it) => it.type === 'agentMessage')
    .map((it) => it.text)
    .join('\n');
  assert.equal(agentTexts.includes('Project库存补货表已正常读取并生成方案'), true);
  assert.equal(agentTexts.includes('INVALID_ARGUMENT'), false);
  assert.equal(await readSpawnCount(), 1);
  const rpcLog = await readRpcLog();
  assert.equal(rpcLog.some((r) => r.method === 'session/resume' && r.params?.sessionId === sid), true);
});

test('ExternalAgentBridge reactively self-heals when corrupt raster header image fails with INVALID_ARGUMENT Unable to process input image', async (t) => {
  const sid = 'reactive-heal-sid';
  const { dir, bridge, messages, codex, readSpawnCount } = await createMockAcpHarness(t, `
${STANDARD_CAPS_HANDLER}
const { DatabaseSync } = await import('node:sqlite');
const path = await import('node:path');
const convDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations');
const dbPath = path.join(convDir, '${sid}.db');
state.sessionId = '${sid}';

function pbVarint(n) {
  let v = BigInt(n);
  const out = [];
  while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
}
function pbField(num, wire, payloadBuf) {
  return Buffer.concat([pbVarint((BigInt(num) << 3n) | BigInt(wire)), pbVarint(payloadBuf.length), payloadBuf]);
}

async function handleIncoming(msg) {
  if (msg.method === 'initialize') {
    reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    state.sessionId = '${sid}';
    reply(msg.id, buildStateSnapshot());
    return;
  }
  if (msg.method === 'session/set_mode') {
    state.mode = msg.params?.modeId || state.mode;
    reply(msg.id, {});
    return;
  }
  if (msg.method === 'session/set_config_option') {
    reply(msg.id, buildStateSnapshot());
    return;
  }
  if (msg.method === 'session/prompt') {
    fs.mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const textPart = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\\n') || 'Continue';
    const uiParts = [pbField(2, 2, Buffer.from(textPart, 'utf8'))];
    for (const b of blocks) {
      if (b.type === 'image') {
        const mediaBody = Buffer.concat([
          pbField(1, 2, Buffer.from(b.mimeType || 'image/png', 'utf8')),
          pbField(2, 2, Buffer.from(String(b.data || ''), 'base64')),
        ]);
        uiParts.push(pbField(9, 2, mediaBody));
      }
    }
    const stepPayload = Buffer.concat([
      pbVarint((1n << 3n) | 0n), pbVarint(14),
      pbField(19, 2, Buffer.concat(uiParts)),
    ]);
    const maxRow = db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM steps').get();
    db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(Number(maxRow.m) + 1, 14, stepPayload);
    const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14').all();
    db.close();

    const hasCorrupt = rows.some((r) => Buffer.from(r.step_payload).includes(Buffer.from('CORRUPT_STREAM')));
    const text = hasCorrupt
      ? '⚠ INVALID_ARGUMENT (code 400): Unable to process input image. Please retry'
      : '已自动忽略损坏图片并按文本继续处理';
    notify('session/update', {
      sessionId: state.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });
    reply(msg.id, { stopReason: 'end_turn' });
  }
}
`);

  const corruptPngPath = path.join(dir, 'corrupt-chart.png');
  await writeFile(corruptPngPath, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('CORRUPT_STREAM_PAYLOAD'),
  ]));

  await bridge.startExternalTurn({
    threadId: 't-acp',
    codex,
    stateDir: dir,
    params: {
      model: 'agy/gemini-3-flash',
      input: [
        { type: 'localImage', path: corruptPngPath },
        { type: 'text', text: '分析这张图表并给出结论' },
      ],
    },
  });

  await until(() => messages.some((m) => m.method === 'turn/completed'), 10000);
  const completed = messages.find((m) => m.method === 'turn/completed');
  assert.equal(completed.params.turn.status, 'completed');
  assert.equal(await readSpawnCount(), 2);
  const agentTexts = completed.params.turn.items
    .filter((it) => it.type === 'agentMessage')
    .map((it) => it.text)
    .join('\n');
  assert.equal(agentTexts.includes('已自动忽略损坏图片并按文本继续处理'), true);
  assert.equal(agentTexts.includes('INVALID_ARGUMENT'), false);
});

test('multiple in-prompt schedule timers with task log paths do not spawn fake bg-cmd items or stall turn completion', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const tasksDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'tasks');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

async function handleIncoming(msg) {
  const { id, method } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    // Replicate real agy acp where multiple schedule wakeups finish inside one session/prompt,
    // ACP emits schedule tool_call with empty rawOutput (no taskId), and transcript records
    // "Task logs are available at: file://.../task-N.log" on each RUNNING schedule step.
    const steps = [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Monitor long job until finished' }];
    let step = 1;
    for (let i = 1; i <= 3; i += 1) {
      const taskId = sid + '/task-' + (step + 1);
      const logPath = path.join(tasksDir, 'task-' + (step + 1) + '.log');
      fs.mkdirSync(tasksDir, { recursive: true });
      fs.writeFileSync(logPath, '', 'utf8');
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_sched_' + i,
          name: 'schedule',
          kind: 'other',
          title: 'Run schedule',
          rawInput: { DurationSeconds: 60, Prompt: 'Check round ' + i },
          status: 'completed',
          rawOutput: null,
        },
      });
      steps.push(
        { step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Check round ' + i } }] },
        {
          step_index: step++,
          type: 'GENERIC',
          status: 'RUNNING',
          content: 'Created At: 2026-11-27T13:50:0' + i + '+08:00\\nTool is running as a background task with task id: ' + taskId + '\\nTask Description: Timer: 1m, Prompt: Check round ' + i + '\\nTask logs are available at: file://' + logPath,
        },
        { step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Scheduled round ' + i },
        { step_index: step++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] timestamp=2026-11-27T05:51:0' + i + 'Z sender=' + taskId + ' priority=MESSAGE_PRIORITY_HIGH content=Check round ' + i },
      );
    }
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ALL_ROUNDS_VERIFIED_DONE' } } });
    steps.push({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ALL_ROUNDS_VERIFIED_DONE' });
    appendSteps(steps);
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 } });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  const startedAt = Date.now();
  await harness.bridge.startExternalTurn({
    threadId: 't-multi-sched-inprompt',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: 'Monitor long job until finished' }] },
  });

  await until(() => !harness.bridge.activeRuns.size, 3000);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 3000, `completed multi-schedule turn must settle immediately, took ${elapsedMs}ms`);

  const completed = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(completed?.status, 'completed');

  const fakeBgCmds = (completed.items || []).filter((it) => it.type === 'commandExecution');
  assert.equal(fakeBgCmds.length, 0, `schedule timers must never spawn fake commandExecution items: ${JSON.stringify(fakeBgCmds.map((c) => c.id))}`);

  const bgProgress = harness.messages.filter((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background');
  assert.equal(bgProgress.length, 0, 'already-triggered in-prompt schedule timers must not emit stale background progress');

  const schedItems = (completed.items || []).filter((it) => it.type === 'dynamicToolCall' && it.tool === 'schedule');
  assert.equal(schedItems.length, 3);
  assert.ok(schedItems.every((it) => it.status === 'completed'));

  const texts = (completed.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(texts.includes('ALL_ROUNDS_VERIFIED_DONE'));
});

test('in-prompt completed schedule plus trailing pending schedule with task log path holds wait once and completes cleanly', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const tasksDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'tasks');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

async function handleIncoming(msg) {
  const { id, method } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    fs.mkdirSync(tasksDir, { recursive: true });
    const log1 = path.join(tasksDir, 'task-2.log');
    const log2 = path.join(tasksDir, 'task-7.log');
    fs.writeFileSync(log1, '', 'utf8');
    fs.writeFileSync(log2, '', 'utf8');
    // Timer 1 already fired inside session/prompt; parallel run_command + Timer 2 still pending at end_turn.
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sched_old',
        name: 'schedule',
        kind: 'other',
        title: 'Run schedule',
        rawInput: { DurationSeconds: 1, Prompt: 'Round 1 check' },
        status: 'completed',
        rawOutput: null,
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_cmd_sync',
        name: 'run_command',
        kind: 'execute',
        title: 'echo sync_ok',
        rawInput: { CommandLine: 'echo sync_ok', Cwd: '/tmp' },
        status: 'completed',
        rawOutput: { output: 'sync_ok' },
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sched_pending',
        name: 'schedule',
        kind: 'other',
        title: 'Run schedule',
        rawInput: { DurationSeconds: 1, Prompt: 'Round 2 final check' },
        status: 'in_progress',
        rawOutput: null,
      },
    });
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting on final timer' } } });
    appendSteps([
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run multi-round check' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 1, Prompt: 'Round 1 check' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-27T13:50:00+08:00\\nTool is running as a background task with task id: ' + sid + '/task-2\\nTask Description: Timer: 1s, Prompt: Round 1 check\\nTask logs are available at: file://' + log1 },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Round 1 armed' },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=' + sid + '/task-2 priority=MESSAGE_PRIORITY_HIGH content=Round 1 check' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'echo sync_ok', Cwd: '/tmp' } },
          { name: 'schedule', args: { DurationSeconds: 1, Prompt: 'Round 2 final check' } },
        ],
      },
      // Schedule GENERIC arrives BEFORE sync run_command GENERIC in transcript to verify queue matching too
      { step_index: 6, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-27T13:50:02+08:00\\nTool is running as a background task with task id: ' + sid + '/task-7\\nTask Description: Timer: 1s, Prompt: Round 2 final check\\nTask logs are available at: file://' + log2 },
      { step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-27T13:50:01+08:00\\nCompleted At: 2026-11-27T13:50:02+08:00\\nCommand exited with code 0.\\n\\nCommand output:\\nsync_ok' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting on final timer' },
    ]);
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 15, totalTokens: 105 } });
    setTimeout(() => {
      appendSteps([
        { step_index: 9, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=' + sid + '/task-7 priority=MESSAGE_PRIORITY_HIGH content=Round 2 final check' },
        { step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'FINAL_PENDING_TIMER_DONE' },
      ]);
    }, 300);
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.startExternalTurn({
    threadId: 't-mixed-sched',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: 'Run multi-round check' }] },
  });

  await until(() => harness.messages.some((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background'));
  const prog = harness.messages.find((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background');
  assert.equal(prog.params.progress.jobs, 1, 'only the 1 still-pending schedule timer should be reported as active');
  assert.equal(prog.params.progress.children, 0);

  await until(() => !harness.bridge.activeRuns.size, 5000);
  const completed = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(completed?.status, 'completed');

  const cmdItems = (completed.items || []).filter((it) => it.type === 'commandExecution');
  assert.equal(cmdItems.length, 1, 'only the real sync run_command should appear as commandExecution, never schedule timers');
  assert.equal(cmdItems[0].command, 'echo sync_ok');
  assert.equal(cmdItems[0].status, 'completed');

  const pendingCard = (completed.items || []).find((it) => it.type === 'dynamicToolCall' && it.tool === 'schedule' && it.arguments?.Prompt === 'Round 2 final check');
  assert.ok(pendingCard, 'expected pending schedule card');
  assert.equal(pendingCard.status, 'completed');

  const texts = (completed.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(texts.includes('FINAL_PENDING_TIMER_DONE'));
});

test('ACP session/resume JSON-RPC -32002 (AGY 1.5.20 missing/non-CLI session) seamlessly falls back to session/new with ledger hydration', async (t) => {
  assert.equal(isAgySessionNotFoundError(Object.assign(new Error('not found'), { rpcCode: -32002 })), true);
  assert.equal(isAgySessionNotFoundError(new Error('non-CLI conversation cannot be resumed')), true);
  assert.equal(isAgySessionNotFoundError(Object.assign(new Error('internal error'), { rpcCode: -32603 })), false);

  const script = `
let receivedPrompt = '';
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, serverInfo: { name: 'mock-agy-1.5.20', version: '1.5.20' } });
  } else if (method === 'session/resume') {
    send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found or non-CLI session: ' + params.sessionId } });
  } else if (method === 'session/new') {
    reply(id, {
      sessionId: 'agy-fresh-after-32002',
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
    });
  } else if (method === 'session/prompt') {
    receivedPrompt = (params.prompt || []).map((b) => b.text || '').join('\\n');
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RECOVERED_PROMPT=' + receivedPrompt } },
    });
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 } });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.writeLedger('t-32002', {
    ...harness.bridge.defaultLedger(),
    agySessionId: 'stale-missing-cli-sid',
    lastAgySyncedTurnCount: 1,
    externalTurns: [
      {
        turnId: 'prev-turn-1',
        engine: 'agy',
        model: 'agy/gemini-4-neon',
        status: 'completed',
        startedAt: 1700000000,
        completedAt: 1700000005,
        items: [
          { type: 'userMessage', id: 'u-prev', content: [{ type: 'text', text: 'Remember secret token ALPHA-42' }] },
          { type: 'agentMessage', id: 'a-prev', text: 'Understood, I remembered ALPHA-42.' },
        ],
      },
    ],
  });

  await harness.bridge.startExternalTurn({
    threadId: 't-32002',
    codex: { request: async () => ({ thread: { id: 't-32002', cwd: harness.dir, turns: [] } }) },
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: 'What token did I tell you?' }] },
  });

  await until(() => !harness.bridge.activeRuns.size, 5000);
  const completed = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(completed?.status, 'completed');

  const rpcLog = await harness.readRpcLog();
  const methods = rpcLog.map((r) => r.method);
  const resumeIdx = methods.indexOf('session/resume');
  const newIdx = methods.indexOf('session/new');
  const promptIdx = methods.indexOf('session/prompt');
  assert.ok(resumeIdx >= 0 && newIdx > resumeIdx && promptIdx > newIdx, `expected resume -> new -> prompt sequence, got ${methods.join(' -> ')}`);

  const replyText = (completed.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(replyText.includes('ALPHA-42'), 'rebuilt prompt after -32002 fallback must re-hydrate prior conversation context');
  assert.ok(replyText.includes('What token did I tell you?'));

  const ledgerAfter = await harness.bridge.readLedger('t-32002');
  assert.equal(ledgerAfter.agySessionId, 'agy-fresh-after-32002');
});

test('recordAgyAsyncToolWait bounds one-shot DurationSeconds expiry without 15m inflation and preserves TimerCondition', () => {
  assert.equal(normalizeAgyTimerCondition('ANY'), 'any');
  assert.equal(normalizeAgyTimerCondition('Never'), 'never');
  assert.equal(normalizeAgyTimerCondition('"sid-1/task-480"'), 'sid-1/task-480');
  assert.equal(normalizeAgyTimerCondition(''), '');

  const state = createAgyLegStreamState();
  const t0 = 1_700_000_000_000;
  recordAgyAsyncToolWait(state, {
    toolId: 'call-sched-90',
    rawName: 'schedule',
    rawArgs: { DurationSeconds: 90, Prompt: 'fallback check', TimerCondition: 'sid-1/task-480' },
    defaultToolStallMs: 900_000,
    now: t0,
  });
  const wait = state.activeAsyncWaits.get('call-sched-90');
  assert.ok(wait);
  assert.equal(wait.timerCondition, 'sid-1/task-480');
  assert.equal(wait.isOneShotSchedule, true);
  assert.equal(wait.extraStallMs, 150_000);
  assert.equal(wait.expiresAtMs, t0 + 150_000, 'one-shot 90s timer must expire at 90s + 60s grace, not 15m + 60s');

  // Subsequent tool_call_update without rawArgs must preserve createdAtMs, timerCondition, and bounded expiresAtMs.
  recordAgyAsyncToolWait(state, {
    toolId: 'call-sched-90',
    rawName: 'schedule',
    rawArgs: {},
    rawOutStr: 'Tool is running as a background task with task id: sid-1/task-498',
    defaultToolStallMs: 900_000,
    now: t0 + 2_000,
  });
  const updated = state.activeAsyncWaits.get('call-sched-90');
  assert.equal(updated.taskId, 'sid-1/task-498');
  assert.equal(updated.timerCondition, 'sid-1/task-480');
  assert.equal(updated.expiresAtMs, t0 + 150_000);

  // Cron schedule keeps the default stall window floor.
  recordAgyAsyncToolWait(state, {
    toolId: 'call-cron',
    rawName: 'schedule',
    rawArgs: { CronExpression: '*/5 * * * *', Prompt: 'poll' },
    defaultToolStallMs: 900_000,
    now: t0,
  });
  const cronWait = state.activeAsyncWaits.get('call-cron');
  assert.equal(cronWait.isOneShotSchedule, false);
  assert.equal(cronWait.expiresAtMs, t0 + 960_000);

  // Expiring invokes callback cleanly once past expiresAtMs.
  const expiredIds = [];
  expireElapsedAgyAsyncWaits(state, t0 + 149_999, (id) => expiredIds.push(id));
  assert.deepEqual(expiredIds, []);
  assert.equal(state.activeAsyncWaits.has('call-sched-90'), true);
  expireElapsedAgyAsyncWaits(state, t0 + 150_000, (id) => expiredIds.push(id));
  assert.deepEqual(expiredIds, ['call-sched-90']);
  assert.equal(state.activeAsyncWaits.has('call-sched-90'), false);
  assert.equal(state.activeAsyncWaits.has('call-cron'), true);
});

test('schedule cancelled silently via TimerCondition sender match inside prompt settles turn immediately', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const tasksDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'tasks');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

async function handleIncoming(msg) {
  const { id, method } = msg;
  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new' || method === 'session/resume') return reply(id, buildStateSnapshot());
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') return reply(id, {});
  if (method === 'session/prompt') {
    fs.mkdirSync(tasksDir, { recursive: true });
    const bgTaskId = sid + '/task-2';
    const timerTaskId = sid + '/task-4';
    const bgLog = path.join(tasksDir, 'task-2.log');
    const timerLog = path.join(tasksDir, 'task-4.log');
    fs.writeFileSync(bgLog, 'cleanup done\\n', 'utf8');
    fs.writeFileSync(timerLog, '', 'utf8');

    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_bg_cmd',
        name: 'run_command',
        kind: 'execute',
        title: 'systemctl start log-cleanup',
        rawInput: { CommandLine: 'systemctl start log-cleanup', Cwd: '/root' },
        status: 'completed',
        rawOutput: null,
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sched_cond',
        name: 'schedule',
        kind: 'other',
        title: 'Run schedule',
        rawInput: { DurationSeconds: 90, Prompt: 'Check log-cleanup', TimerCondition: bgTaskId },
        status: 'in_progress',
        rawOutput: null,
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ALL_CLEANUP_VERIFIED_DONE' } },
    });

    // Real AGY CLI behavior: task-2 finishes early, silently cancelling task-4 via TimerCondition
    // WITHOUT writing a separate "Task task-4 cancelled" step.
    appendSteps([
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run cleanup and report' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'systemctl start log-cleanup', Cwd: '/root' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-12-07T01:58:00+08:00\\nTool is running as a background task with task id: ' + bgTaskId + '\\nTask Description: systemctl start log-cleanup\\nTask logs are available at: file://' + bgLog },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 90, Prompt: 'Check log-cleanup', TimerCondition: bgTaskId } }] },
      { step_index: 4, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-12-07T01:59:10+08:00\\nTool is running as a background task with task id: ' + timerTaskId + '\\nTask Description: Timer: 1m30s, Prompt: Check log-cleanup\\nTask logs are available at: file://' + timerLog },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for cleanup.' },
      { step_index: 6, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] timestamp=2026-12-06T18:00:33Z sender=' + bgTaskId + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + bgTaskId + '" finished with result: Command exited with code 0.' },
      { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ALL_CLEANUP_VERIFIED_DONE' },
    ]);
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } });
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  const startedAt = Date.now();
  await harness.bridge.startExternalTurn({
    threadId: 't-sched-timer-cond-inprompt',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: 'Run cleanup and report' }] },
  });

  await until(() => !harness.bridge.activeRuns.size, 3000);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 3000, `turn with TimerCondition-cancelled timer must settle immediately, took ${elapsedMs}ms`);

  const completed = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(completed?.status, 'completed');

  const bgProgress = harness.messages.filter((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background');
  assert.equal(bgProgress.length, 0, 'silently cancelled TimerCondition timer must not leave stale background progress');

  const schedCard = (completed.items || []).find((it) => it.type === 'dynamicToolCall' && it.tool === 'schedule');
  assert.ok(schedCard, 'expected schedule dynamicToolCall item');
  assert.equal(schedCard.status, 'completed');

  const texts = (completed.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(texts.includes('ALL_CLEANUP_VERIFIED_DONE'));
});

test('TimerCondition="any" respects baseline chronology and cancels cleanly on later live message', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const tasksDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'tasks');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};

async function handleIncoming(msg) {
  const { id, method } = msg;
  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new' || method === 'session/resume') return reply(id, buildStateSnapshot());
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') return reply(id, {});
  if (method === 'session/prompt') {
    fs.mkdirSync(tasksDir, { recursive: true });
    const earlyBgId = sid + '/task-2';
    const liveBgId = sid + '/task-6';
    const timerId = sid + '/task-7';
    const log2 = path.join(tasksDir, 'task-2.log');
    const log6 = path.join(tasksDir, 'task-6.log');
    const log7 = path.join(tasksDir, 'task-7.log');
    fs.writeFileSync(log2, 'phase1 ok\\n', 'utf8');
    fs.writeFileSync(log6, 'phase2 running\\n', 'utf8');
    fs.writeFileSync(log7, '', 'utf8');

    notify('session/update', {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sched_any',
        name: 'schedule',
        kind: 'other',
        title: 'Run schedule',
        rawInput: { DurationSeconds: 120, Prompt: 'Wait for phase 2', TimerCondition: 'any' },
        status: 'in_progress',
        rawOutput: null,
      },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting on phase 2.' } },
    });

    // Step 3 finishes earlyBgId BEFORE schedule(TimerCondition='any') is even launched at step 7.
    // Baseline replay must NOT let step 3 cancel step 7's future timer.
    appendSteps([
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run two phases' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo phase1', Cwd: '/tmp' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-12-07T02:00:00+08:00\\nTool is running as a background task with task id: ' + earlyBgId + '\\nTask Description: echo phase1\\nTask logs are available at: file://' + log2 },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] timestamp=2026-12-06T18:00:05Z sender=' + earlyBgId + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + earlyBgId + '" finished with result: Command exited with code 0.' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'echo phase2', Cwd: '/tmp' } },
          { name: 'schedule', args: { DurationSeconds: 120, Prompt: 'Wait for phase 2', TimerCondition: 'any' } },
        ],
      },
      { step_index: 5, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-12-07T02:00:06+08:00\\nTool is running as a background task with task id: ' + liveBgId + '\\nTask Description: echo phase2\\nTask logs are available at: file://' + log6 },
      { step_index: 6, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-12-07T02:00:06+08:00\\nTool is running as a background task with task id: ' + timerId + '\\nTask Description: Timer: 2m, Prompt: Wait for phase 2\\nTask logs are available at: file://' + log7 },
      { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting on phase 2.' },
    ]);
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 } });

    setTimeout(() => {
      fs.writeFileSync(log6, 'phase2 done\\n', 'utf8');
      appendSteps([
        { step_index: 8, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] timestamp=2026-12-06T18:00:10Z sender=' + liveBgId + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + liveBgId + '" finished with result: Command exited with code 0.' },
        { step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'LIVE_TIMER_COND_ANY_DONE' },
      ]);
    }, 300);
  }
}
`;

  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.startExternalTurn({
    threadId: 't-sched-timer-cond-any-live',
    codex: harness.codex,
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: 'Run two phases' }] },
  });

  // Must enter background reactive wait (not prematurely cancelled by step 3's earlier SYSTEM_MESSAGE).
  await until(() => harness.messages.some((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background'), 2500);
  const prog = harness.messages.find((m) => m.method === 'turn/progress' && m.params?.progress?.kind === 'background');
  assert.equal(prog.params.progress.jobs, 2, 'both phase2 command and TimerCondition=any timer must remain active before live wakeup');

  await until(() => !harness.bridge.activeRuns.size, 4000);
  const completed = harness.messages.filter((m) => m.method === 'turn/completed').at(-1)?.params?.turn;
  assert.equal(completed?.status, 'completed');

  const schedCard = (completed.items || []).find((it) => it.type === 'dynamicToolCall' && it.tool === 'schedule');
  assert.ok(schedCard, 'expected schedule card');
  assert.equal(schedCard.status, 'completed');

  const texts = (completed.items || []).filter((it) => it.type === 'agentMessage').map((it) => it.text).join('\n');
  assert.ok(texts.includes('LIVE_TIMER_COND_ANY_DONE'));
});

test('isAgyPlanArtifactPath and isPlanApprovalConfirmation classify plan artifacts and confirmations accurately', () => {
  assert.equal(isAgyPlanArtifactPath('/home/tester/.gemini/antigravity-cli/brain/abc-123/implementation_plan.md', '/home/tester/.gemini'), true);
  assert.equal(isAgyPlanArtifactPath('../../home/tester/.gemini/antigravity-cli/brain/abc-123/implementation_plan.md'), true);
  assert.equal(isAgyPlanArtifactPath('/home/tester/project/src/server.mjs', '/home/tester/.gemini'), false);

  for (const yes of [
    '好，同意计划，直接开始执行',
    'okok 全做了吧',
    '同意，按计划直接执行并验证',
    '可以，开始吧',
    'approve and execute',
    'proceed',
    '[Workspace Snapshot · Live Read-Only Context]\ncwd: /tmp\n\n好，直接执行',
  ]) {
    assert.equal(isPlanApprovalConfirmation(yes), true, `expected confirmation for: ${yes}`);
  }
  for (const no of [
    '先别执行，第 2 步改一下',
    '不要执行',
    '修改一下计划',
    '为什么这样改？',
    '帮我查一下日志',
    '/compact',
    'wait, change step 2 first',
  ]) {
    assert.equal(isPlanApprovalConfirmation(no), false, `expected non-confirmation for: ${no}`);
  }
});

test('AGY Plan Mode fuses cleanly into execution: allows plan artifact writes, emits cweb/planReady, auto-exits plan & unlocks MCP on approval or mid-turn workspace edit', async (t) => {
  const resultsOut = path.join(os.tmpdir(), `cweb-plan-fusion-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  t.after(() => rm(resultsOut, { force: true }));
  const mcpStates = [];

  const script = `
${STANDARD_CAPS_HANDLER}
const resultsOutPath = process.env.TEST_RESULTS_OUT;
const observed = { promptModes: [], planArtifactPerm: null };
let promptCount = 0;
async function handleIncoming(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, buildStateSnapshot());
    return;
  }
  if (method === 'session/set_mode') {
    state.mode = params.modeId;
    reply(id, {});
    return;
  }
  if (method === 'session/set_config_option' || method === 'session/close') {
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    promptCount += 1;
    const sid = params.sessionId;
    observed.promptModes.push(state.mode);
    const planPath = '/home/tester/.gemini/antigravity-cli/brain/' + sid + '/implementation_plan.md';
    if (promptCount === 1 || promptCount === 3) {
      // Turn 1 / Turn 3 (plan turns): AGY writes implementation_plan.md (no current_mode_update exit).
      if (promptCount === 1) {
        observed.planArtifactPerm = await callClient('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'plan-art-1', title: 'Write plan artifact', kind: 'edit', name: 'write_file', rawInput: { Path: planPath } },
          options: [
            { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        });
      }
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'art-' + promptCount,
          title: 'File ' + planPath,
          kind: 'edit',
          status: 'completed',
          rawInput: { Path: planPath, ArtifactMetadata: { RequestFeedback: true, Summary: 'Ready plan ' + promptCount, UserFacing: true } },
        },
      });
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Plan ready ' + promptCount } } });
      fs.writeFileSync(resultsOutPath, JSON.stringify(observed), 'utf8');
      return reply(id, { stopReason: 'end_turn' });
    }
    if (promptCount === 4) {
      // Mid-turn fallback: custom nuanced approval left mode=plan, then AGY edits workspace file without current_mode_update.
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'ws-edit-4',
          title: 'Edit src/app.py',
          kind: 'edit',
          status: 'in_progress',
          rawInput: { Path: '/tmp/workspace/src/app.py' },
        },
      });
    }
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Executed ' + promptCount } } });
    fs.writeFileSync(resultsOutPath, JSON.stringify(observed), 'utf8');
    return reply(id, { stopReason: 'end_turn' });
  }
}
`;

  const harness = await createMockAcpHarness(t, script, { TEST_RESULTS_OUT: resultsOut });
  harness.bridge.createSharedMcp = async ({ readOnly }) => {
    mcpStates.push({ event: 'open', readOnly });
    return {
      env: { CWEB_SHARED_MCP_URL: 'http://127.0.0.1:1', CWEB_SHARED_MCP_LEASE: 'lease-fusion' },
      setReadOnly(val) { mcpStates.push({ event: 'setReadOnly', readOnly: val }); },
      close() {},
    };
  };

  // Turn 1: plan mode writes implementation_plan.md (allowed even with request_permission) and emits cweb/planReady.
  await harness.bridge.startExternalTurn({
    threadId: 't-acp-plan-fusion',
    codex: harness.codex,
    autonomous: true,
    params: {
      model: 'agy/gemini-4-neon',
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'text', text: '制定迁移计划' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  const planReady1 = harness.messages.find((m) => m.method === 'cweb/planReady' && m.params?.threadId === 't-acp-plan-fusion');
  assert.ok(planReady1, 'must emit cweb/planReady when AGY plan turn writes a RequestFeedback plan artifact');
  const ledgerAfter1 = JSON.parse(await readFile(path.join(harness.dir, 'external-turns', 't-acp-plan-fusion.json'), 'utf8'));
  assert.equal(ledgerAfter1.agyPlanAwaitingApproval, true);
  assert.equal(ledgerAfter1.externalCollaborationMode?.mode, 'plan');

  // Turn 2: web client STILL passes mode=plan, user replies confirmation -> auto-exits plan & unlocks MCP BEFORE AGY runs!
  await harness.bridge.startExternalTurn({
    threadId: 't-acp-plan-fusion',
    codex: harness.codex,
    autonomous: true,
    params: {
      model: 'agy/gemini-4-neon',
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'text', text: '好，同意计划，直接开始执行' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  const ledgerAfter2 = JSON.parse(await readFile(path.join(harness.dir, 'external-turns', 't-acp-plan-fusion.json'), 'utf8'));
  assert.equal(ledgerAfter2.externalCollaborationMode, null, 'Turn 2 approval must clear externalCollaborationMode');
  assert.equal(ledgerAfter2.agyPlanAwaitingApproval, false, 'Turn 2 approval must clear agyPlanAwaitingApproval');
  assert.ok(
    harness.messages.some((m) => m.method === 'thread/settings/updated' && m.params?.threadId === 't-acp-plan-fusion' && m.params?.collaborationMode?.mode === 'default'),
    'Turn 2 approval must broadcast thread/settings/updated(default)',
  );

  // Turn 3 -> Turn 4: nuanced custom follow-up (not auto-switched upfront) -> mid-turn workspace edit unlocks MCP & exits plan!
  await harness.bridge.startExternalTurn({
    threadId: 't-acp-plan-fusion',
    codex: harness.codex,
    autonomous: true,
    params: {
      model: 'agy/gemini-4-neon',
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'text', text: '再规划第二阶段' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  const settingsCountBefore4 = harness.messages.filter((m) => m.method === 'thread/settings/updated' && m.params?.collaborationMode?.mode === 'default').length;
  await harness.bridge.startExternalTurn({
    threadId: 't-acp-plan-fusion',
    codex: harness.codex,
    autonomous: true,
    params: {
      model: 'agy/gemini-4-neon',
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'text', text: '第 2 步改用 Python 写，保留原日志格式，按其余步骤直接落盘执行并验证吧' }],
    },
  });
  await until(() => !harness.bridge.activeRuns.size);

  const ledgerAfter4 = JSON.parse(await readFile(path.join(harness.dir, 'external-turns', 't-acp-plan-fusion.json'), 'utf8'));
  assert.equal(ledgerAfter4.externalCollaborationMode, null, 'mid-turn workspace edit after plan must clear externalCollaborationMode');
  assert.equal(ledgerAfter4.agyPlanAwaitingApproval, false);
  const settingsCountAfter4 = harness.messages.filter((m) => m.method === 'thread/settings/updated' && m.params?.collaborationMode?.mode === 'default').length;
  assert.ok(settingsCountAfter4 > settingsCountBefore4, 'mid-turn workspace edit must broadcast thread/settings/updated(default)');

  const obs = JSON.parse(await readFile(resultsOut, 'utf8'));
  assert.equal(obs.planArtifactPerm?.outcome?.optionId, 'opt-allow-once', 'brain plan artifact write must be allowed in plan mode');
  assert.equal(obs.promptModes[0], 'plan');
  assert.notEqual(obs.promptModes[1], 'plan', 'Turn 2 must switch AGY mode out of plan before running');
  assert.equal(mcpStates.at(-1)?.readOnly, false, 'sharedMcpLease must end unlocked after Turn 4 execution');
});


test('in-turn background command killed via manage_task or finished before end_turn never stalls post-prompt wakeup or resurrects bg-cmd', async (t) => {
  const script = `
import path from 'node:path';
${STANDARD_CAPS_HANDLER}
const gIdx = process.argv.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? process.argv[gIdx + 1] : path.join(process.env.HOME || '/tmp', '.gemini');
const sid = state.sessionId;
const logsDir = path.join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
const fullLog = path.join(logsDir, 'transcript_full.jsonl');
const compactLog = path.join(logsDir, 'transcript.jsonl');
const bgLog1 = path.join(geminiDir, 'task-624.log');
const bgLog2 = path.join(geminiDir, 'task-637.log');
const appendSteps = (steps) => {
  fs.mkdirSync(logsDir, { recursive: true });
  const serialized = steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n';
  fs.appendFileSync(fullLog, serialized, 'utf8');
  fs.appendFileSync(compactLog, serialized, 'utf8');
};
async function handleIncoming({ id, method }) {
  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new' || method === 'session/resume') return reply(id, buildStateSnapshot());
  if (method === 'session/prompt') {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(bgLog1, 'done log\\n', 'utf8');
    fs.writeFileSync(bgLog2, 'partial log\\n', 'utf8');
    const task1 = sid + '/task-624';
    const task2 = sid + '/task-637';
    appendSteps([
      { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: '定时任务没问题吧' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'run_command', args: { CommandLine: '"echo task-one"' } },
      ] },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-12-15T03:51:50+08:00\\nTool is running as a background task with task id: ' + task1 + '\\nTask Description: echo task-one\\nTask logs are available at: file://' + bgLog1 },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=' + task1 + ' content=Task id "' + task1 + '" finished with result:\\nCommand exited with code 0.' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'run_command', args: { CommandLine: '"echo task-two"' } },
      ] },
      { step_index: 6, type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-12-15T03:51:57+08:00\\nTool is running as a background task with task id: ' + task2 + '\\nTask Description: echo task-two\\nTask logs are available at: file://' + bgLog2 },
      { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'manage_task', args: { Action: '"kill"', TaskId: '"' + task2 + '"' } },
      ] },
      { step_index: 8, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-15T03:52:35+08:00\\nCompleted At: 2026-12-15T03:52:35+08:00\\nTask "' + task2 + '" cancelled.' },
      { step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', content: '全套定时任务都正常。' },
    ]);
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'tool_call', toolCallId: 'call_bg_2', title: 'echo task-two', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'echo task-two' } },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_bg_2', status: 'failed', rawOutput: 'backgrounded' },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'tool_call', toolCallId: 'call_kill_2', title: 'manage_task', kind: 'other', status: 'in_progress', rawInput: { Action: 'kill', TaskId: task2 } },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_kill_2', status: 'completed', rawOutput: 'Task "' + task2 + '" cancelled.' },
    });
    notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '全套定时任务都正常。' } },
    });
    return reply(id, { stopReason: 'end_turn' });
  }
  return reply(id, {});
}
`;
  const harness = await createMockAcpHarness(t, script);
  await harness.bridge.startExternalTurn({
    threadId: 't-acp-killed-bg',
    codex: harness.codex,
    autonomous: true,
    params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text: '定时任务没问题吧' }] },
  });
  await until(() => !harness.bridge.activeRuns.size, 4000);

  const ledger = JSON.parse(await readFile(path.join(harness.dir, 'external-turns', 't-acp-killed-bg.json'), 'utf8'));
  const turn = ledger.externalTurns.at(-1);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.items.some((it) => it.status === 'inProgress'), false, 'no item should remain inProgress');
  assert.equal(turn.items.some((it) => String(it.id || '').includes(':bg-cmd:')), false, 'terminated baseline tasks must not resurrect bg-cmd items after final reply');
  assert.equal(turn.items.at(-1)?.type, 'agentMessage');
  assert.match(String(turn.items.at(-1)?.text || ''), /全套定时任务都正常/);
});

test('missing AGY session followed by rejected prompts still seeds compact and original history exactly once', async t => {
  const harness = await createMockAcpHarness(t, `
async function handleIncoming({ id, method, params }) {
  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
  if (method === 'session/resume' && params.sessionId === 'lost') {
    return send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
  }
  if (method === 'session/new' || method === 'session/resume') return reply(id, {
    sessionId: 'fresh',
    configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
  });
  if (method === 'session/prompt') {
    const prompt = params.prompt.map(p => p.text || '').join(' ');
    if (prompt.includes('fixture-reject')) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'rejected before acceptance' } });
    notify('session/update', { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' },
    } });
    return reply(id, { stopReason: 'end_turn' });
  }
  return reply(id, {});
}`);
  const { bridge, dir } = harness;
  const prior = (id, startedAt) => ({ id, turnId: id, startedAt, engine: 'agy', model: 'agy/gemini-4-neon', status: 'completed',
    items: [{ type: 'agentMessage', text: 'saved-' + id }] });
  await bridge.writeLedger('retry', {
    ...bridge.defaultLedger(), agySessionId: 'lost', lastAgySyncedTurnCount: 2,
    agySeededWithCompactSummary: true, compactedSummary: 'preserved-summary', compactedAtTurnCount: 1,
    externalTurns: [prior('early', 1), prior('recent', 2)],
  });
  const codex = { request: async () => ({ thread: { cwd: dir, turns: [
    { id: 'native', startedAt: 3, status: 'completed', items: [{ type: 'agentMessage', text: 'native-result' }] },
  ] } }) };
  const run = async text => {
    await bridge.startExternalTurn({ threadId: 'retry', codex, params: { model: 'agy/gemini-4-neon', input: [{ type: 'text', text }] } });
    await until(() => !bridge.activeRuns.size, 5000);
    return bridge.readLedger('retry');
  };
  for (const text of ['fixture-reject-1', 'fixture-reject-2']) {
    const failed = await run(text);
    assert.equal(failed.externalTurns.at(-1).status, 'failed');
    assert.equal(failed.lastAgySyncedTurnCount, 0);
    assert.equal(failed.agySeededWithCompactSummary, false);
  }
  const ok = await run('retry-now');
  assert.equal(ok.externalTurns.at(-1).status, 'completed');
  assert.equal(ok.agySeededWithCompactSummary, true);
  assert.equal(ok.handoffPositions.agy.sessionId, 'fresh');
  await run('keep-going');
  const prompts = (await harness.readRpcLog()).filter(m => m.method === 'session/prompt')
    .map(m => m.params.prompt.map(p => p.text || '').join(' '));
  assert.equal(prompts.length, 4);
  assert.match(prompts[2], /preserved-summary.*saved-recent.*native-result.*retry-now/s);
  assert.doesNotMatch(prompts[2], /saved-early|fixture-reject/);
  assert.doesNotMatch(prompts[3], /preserved-summary|saved-recent|native-result/);
});
