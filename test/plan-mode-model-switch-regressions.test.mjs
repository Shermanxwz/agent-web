import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRecordedRolloutCollaborationMode, SharedMcpRelay } from '../src/shared-mcp.mjs';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { extractPlanModeState, buildCollaborationMode } from '../public/plan-mode-state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

function freePort() {
  const tryPort = (attempt) => new Promise((resolve, reject) => {
    const port = 18_000 + Math.floor(Math.random() * 20_000);
    const server = net.createServer();
    server.once('error', (error) => (attempt < 20 ? resolve(tryPort(attempt + 1)) : reject(error)));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });
  return tryPort(0);
}

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Missing expected slice between ${startMarker} and ${endMarker}`);
  return source.slice(start, end);
}

test('readRecordedRolloutCollaborationMode prefers latest event_msg or turn_context and clears on default', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-rollout-collab-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const planRollout = path.join(dir, 'plan.jsonl');
  await writeFile(planRollout, [
    JSON.stringify({ type: 'turn_context', payload: { collaboration_mode: { mode: 'default', settings: { model: 'gpt-5.4' } } } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.4', collaboration_mode: { mode: 'plan', settings: { model: 'gpt-5.4', reasoning_effort: 'high' } } } } }),
  ].join('\n') + '\n', 'utf8');

  assert.deepEqual(await readRecordedRolloutCollaborationMode(planRollout), {
    mode: 'plan',
    settings: { model: 'gpt-5.4', reasoning_effort: 'high', developer_instructions: null },
  });

  const exitedRollout = path.join(dir, 'exited.jsonl');
  await writeFile(exitedRollout, [
    JSON.stringify({ type: 'turn_context', payload: { collaboration_mode: { mode: 'plan', settings: { model: 'gpt-5.4' } } } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.4', collaboration_mode: { mode: 'default', settings: { model: 'gpt-5.4' } } } } }),
  ].join('\n') + '\n', 'utf8');

  assert.deepEqual(await readRecordedRolloutCollaborationMode(exitedRollout), {
    mode: 'default',
    settings: { model: 'gpt-5.4', reasoning_effort: null, developer_instructions: null },
  });
  assert.equal(await readRecordedRolloutCollaborationMode(path.join(dir, 'missing.jsonl')), null);
});

test('UI helpers resolve saved model over stale collaborationMode, allow native review/start, and clear stale localStorage Plan flag on renderThread', () => {
  const resolveSnippet = sliceBetween(APP_SOURCE, 'function resolveThreadModelChoice(thread){', '\nfunction renderEfforts(');
  const paritySnippet = sliceBetween(APP_SOURCE, 'const rpcBeforeParityBoundary=rpc;', '\n/* Sealed Plan-mode boundary.');
  const selectValues = { modelSelect: 'gpt-5.4', effortSelect: 'high' };
  const upstreamCalls = [];
  const state = {
    serverModelSettings: {
      scopes: { default: { model: 'gpt-5.4', effort: 'high', updatedAt: 1000 } },
      threads: {
        t1: { model: 'gpt-5.4', effort: 'high', updatedAt: 2000 },
      },
    },
    currentThread: {
      id: 't1',
      model: 'gpt-5.4',
      collaborationMode: { mode: 'default', settings: { model: 'custom/gateway/gpt-6-astra', reasoning_effort: 'max' } },
    },
    threads: [{ id: 't1', model: 'gpt-5.4' }],
  };

  const ctx = {
    state,
    $: (id) => (Object.hasOwn(selectValues, id) ? { value: selectValues[id] } : null),
    effortValue: (v) => String(v || '').trim(),
    resolveScopeDefaultModelChoice: () => ({ model: 'gpt-5.4', effort: 'high' }),
    isExternalModelValue: (m) => /^(?:agy|dsh|custom)\//i.test(String(m || '')),
    sameThread: (a, b) => String(a || '') === String(b || ''),
    tr: (k) => k,
    rpc: async (method, params) => {
      upstreamCalls.push({ method, params });
      return { ok: true };
    },
  };
  vm.runInNewContext(`${resolveSnippet}\n${paritySnippet}`, ctx);

  // Saved model newer than thread.updatedAt must beat stale collaborationMode.settings.model
  const resolved = ctx.resolveThreadModelChoice({
    id: 't1',
    updatedAt: 1.5, // seconds (< saved updatedAt 2000ms)
    model: 'custom/gateway/gpt-6-astra',
    collaborationMode: { mode: 'default', settings: { model: 'custom/gateway/gpt-6-astra', reasoning_effort: 'max' } },
  });
  assert.equal(resolved.model, 'gpt-5.4');
  assert.equal(resolved.effort, 'high');

  // Stale mode=default collaborationMode must not block review/start when selected model is native Codex
  assert.doesNotReject(() => ctx.rpc('review/start', { threadId: 't1' }));

  // Plan mode with external model selected or active MUST still block review/start
  state.currentThread.collaborationMode = { mode: 'plan', settings: { model: 'agy/gemini-4-argon' } };
  assert.rejects(() => ctx.rpc('review/start', { threadId: 't1' }), { code: 'EXTERNAL_REVIEW_UNSUPPORTED' });

  // Stale localStorage Plan flag must clear on renderThread when thread has no collaborationMode and isn't loading
  assert.equal(extractPlanModeState({ thread: { id: 't1', collaborationMode: { mode: 'plan' } } })?.enabled, true);
  assert.equal(extractPlanModeState({ thread: { id: 't1', collaborationMode: null } })?.enabled, false);
});

test('ExternalAgentBridge clears stale default externalCollaborationMode and falls back to stored plan mode on turn/start', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-bridge-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bridge = new ExternalAgentBridge({ getStateDir: () => dir });
  t.after(() => bridge.prepareShutdown().catch(() => {}));

  const tid = 'user-stale-collab';
  await bridge.updateLedger(tid, dir, (ledger) => {
    ledger.lastModel = 'custom/gateway/gpt-6-astra';
    ledger.externalCollaborationMode = {
      mode: 'default',
      settings: { model: 'custom/gateway/gpt-6-astra', reasoning_effort: 'max', developer_instructions: null },
    };
  });

  // augmentThreadReadResult must not surface stale non-plan externalCollaborationMode
  const aug = await bridge.augmentThreadReadResult(tid, { thread: { id: tid, model: 'gpt-5.4', turns: [] } }, true);
  assert.equal(aug.thread.collaborationMode, null);

  // Switching away with preservePlanMode: false clears stale externalCollaborationMode
  await bridge.setExternalThreadModel(tid, 'gpt-5.4', 'high', dir, { preservePlanMode: false });
  const ledgerAfterSwitch = await bridge.readLedger(tid, dir);
  assert.equal(ledgerAfterSwitch.externalCollaborationMode, null);

  // Switching while preserving plan mode updates externalCollaborationMode settings
  await bridge.setExternalCollaborationMode(tid, { mode: 'plan', settings: { model: 'agy/gemini-4-argon', reasoning_effort: 'high' } }, dir);
  await bridge.setExternalThreadModel(tid, 'custom/gateway/gpt-6-astra', 'max', dir, { preservePlanMode: true });
  const ledgerPreserved = await bridge.readLedger(tid, dir);
  assert.equal(ledgerPreserved.externalCollaborationMode?.mode, 'plan');
  assert.equal(ledgerPreserved.externalCollaborationMode?.settings?.model, 'custom/gateway/gpt-6-astra');

});

test('DSH plan mode fails loudly if /plan fails and clears plan state + MCP readOnly upon plan-review Approve', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-plan-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const makeMockDsh = async (name, failPlan) => {
    const file = path.join(dir, name);
    const wireLog = path.join(dir, `${name}.wire.jsonl`);
    await writeFile(file, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
let counter = 0;
let pendingApprovalResolve = null;
const log = (dir, x) => fs.appendFileSync(${JSON.stringify(wireLog)}, JSON.stringify({ dir, x }) + '\\n');
const send = (x) => { const msg = { jsonrpc: '2.0', ...x }; log('out', msg); process.stdout.write(JSON.stringify(msg) + '\\n'); };
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  log('in', m);
  if (m.id !== undefined && m.method === undefined && pendingApprovalResolve) {
    const fn = pendingApprovalResolve;
    pendingApprovalResolve = null;
    fn(m.result);
    return;
  }
  if (m.method === 'initialize' || m.method === 'session/start' || m.method === 'session/resume' || m.method === 'session/wait') {
    return send({ id: m.id, result: { sessionId: 'dsh-plan-sess' } });
  }
  if (m.method === 'session/query') {
    const text = m.params.contentBlocks.find((x) => x.type === 'text')?.text || '';
    const commandId = 'cmd-' + (++counter);
    if (text.startsWith('/permission ')) {
      send({ method: 'session.query.completed', params: { sessionId: m.params.sessionId, commandId, finishReason: 'completed', finalResponse: 'ok' } });
      return send({ id: m.id, result: { kind: 'command', execution: { commandId, result: { kind: 'success', text: 'ok' } } } });
    }
    if (text === '/plan') {
      const failed = ${JSON.stringify(failPlan)};
      send({ method: 'session.query.completed', params: { sessionId: m.params.sessionId, commandId, finishReason: failed ? 'error' : 'completed', finalResponse: failed ? 'Plan command unavailable' : 'Plan mode enabled' } });
      return send({ id: m.id, result: { kind: 'command', execution: { commandId, result: { kind: failed ? 'error' : 'success', text: failed ? 'Plan command unavailable' : 'Plan mode enabled' } } } });
    }
    const approval = new Promise((resolve) => { pendingApprovalResolve = resolve; });
    send({
      id: 'srv-plan-review-1',
      method: 'user-question/ask',
      params: {
        questions: [{
          id: 'plan-review',
          header: 'Plan review',
          question: 'Approve this plan?',
          intent: { kind: 'plan-review', approve: 'Approve' },
          options: [{ label: 'Approve', description: 'Run implementation' }, { label: 'Revise', description: 'Keep planning' }],
        }],
      },
    });
    await approval;
    send({ method: 'session.query.completed', params: { sessionId: m.params.sessionId, commandId, finishReason: 'completed', finalResponse: 'Plan approved and executed' } });
    return send({ id: m.id, result: { kind: 'command', execution: { commandId, result: { kind: 'success', text: 'Plan approved and executed' } } } });
  }
  if (m.method === 'shutdown') { send({ id: m.id, result: {} }); process.exit(0); }
});
`, { mode: 0o755 });
    return file;
  };

  const failDsh = await makeMockDsh('dsh-fail.mjs', true);
  const okDsh = await makeMockDsh('dsh-ok.mjs', false);

  // 1. Failing /plan must fail the turn rather than running the user prompt in default mode
  {
    const notes = [];
    const bridge = new ExternalAgentBridge({
      getStateDir: () => dir,
      env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh1'), CWEB_DSH_BIN: failDsh, CWEB_EXTERNAL_STALL_RETRIES: '0' },
      fetchImpl: async () => new Response('{}', { status: 200 }),
      publishNotification: (n) => notes.push(n),
      createSharedMcp: async () => ({ env: {}, setReadOnly() {}, close() {} }),
    });
    t.after(() => bridge.prepareShutdown().catch(() => {}));
    await bridge.customProviders.save({ id: 'local', name: 'Local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test-only', models: [{ id: 'probe', contextWindow: 32768 }] });
    await bridge.startExternalTurn({
      threadId: 'dsh-fail-plan',
      params: { threadId: 'dsh-fail-plan', model: 'custom/local/probe', collaborationMode: { mode: 'plan' }, input: [{ type: 'text', text: 'Do not run if plan fails' }] },
      codex: { request: async () => ({ thread: { id: 'dsh-fail-plan', cwd: dir, turns: [] } }) },
      stateDir: dir,
    });
    for (let i = 0; i < 150 && !notes.some((n) => n.method === 'turn/completed'); i += 1) await new Promise((r) => setTimeout(r, 20));
    const done = notes.find((n) => n.method === 'turn/completed')?.params?.turn;
    assert.equal(done?.status, 'failed');
    assert.match(String(done?.error?.message || ''), /Plan command unavailable|plan mode/i);
    assert.equal((await bridge.readLedger('dsh-fail-plan')).dshSessionId, null);
  }

  // 2. Working /plan + plan-review approval clears externalCollaborationMode, unlocks readOnly, and emits thread/settings/updated
  {
    const notes = [];
    const requests = [];
    const readOnlyHistory = [];
    const relay = new SharedMcpRelay();
    t.after(() => relay.close());
    const bridge = new ExternalAgentBridge({
      getStateDir: () => dir,
      env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh2'), CWEB_DSH_BIN: okDsh, CWEB_EXTERNAL_STALL_RETRIES: '0' },
      fetchImpl: async () => new Response('{}', { status: 200 }),
      publishNotification: (n) => notes.push(n),
      publishServerRequest: (r) => requests.push(r),
      createSharedMcp: async ({ threadId, readOnly }) => {
        const lease = await relay.open({ threadId, readOnly, request: async () => ({ data: [] }) });
        const orig = lease.setReadOnly;
        lease.setReadOnly = (next) => { readOnlyHistory.push(Boolean(next)); return orig(next); };
        readOnlyHistory.push(Boolean(readOnly));
        return lease;
      },
    });
    t.after(() => bridge.prepareShutdown().catch(() => {}));
    await bridge.customProviders.save({ id: 'local', name: 'Local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test-only', models: [{ id: 'probe', contextWindow: 32768 }] });
    await bridge.startExternalTurn({
      threadId: 'dsh-ok-plan',
      params: { threadId: 'dsh-ok-plan', model: 'custom/local/probe', collaborationMode: { mode: 'plan', settings: { model: 'custom/local/probe' } }, input: [{ type: 'text', text: 'Plan and ask for approval' }] },
      codex: { request: async () => ({ thread: { id: 'dsh-ok-plan', cwd: dir, turns: [] } }) },
      stateDir: dir,
    });
    for (let i = 0; i < 150 && requests.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(requests.length, 1);
    bridge.respondToServerRequest(requests[0].id, { answers: { 'plan-review': { answers: ['Approve'] } } });
    for (let i = 0; i < 150 && !notes.some((n) => n.method === 'turn/completed'); i += 1) await new Promise((r) => setTimeout(r, 20));
    const done = notes.find((n) => n.method === 'turn/completed')?.params?.turn;
    if (!done) {
      assert.fail(`Missing turn/completed: notes=${JSON.stringify(notes.map((n) => n.method))}, req=${JSON.stringify(requests)}, wire=${fs.readFileSync(path.join(dir, 'dsh-ok.mjs.wire.jsonl'), 'utf8')}`);
    }
    assert.equal(done.status, 'completed');
    assert.deepEqual(readOnlyHistory, [true, false]);
    const exitNotif = notes.find((n) => n.method === 'thread/settings/updated' && n.params?.threadId === 'dsh-ok-plan' && n.params?.collaborationMode?.mode === 'default');
    assert.ok(exitNotif, 'must notify thread/settings/updated(default) on plan-review approval');
    const ledgerAfter = await bridge.readLedger('dsh-ok-plan', dir);
    assert.equal(ledgerAfter.externalCollaborationMode, null);
  }
});

test('gateway server: fixes User model switch + review/start, hydrates Plan mode on thread/read & rollout, transfers across engines, and preserves queued plan turns', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cweb-gw-plan-switch-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'workspace');
  const geminiHome = path.join(tmpDir, '.gemini');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(path.join(geminiHome, 'antigravity-cli'), { recursive: true });
  await writeFile(path.join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'tok' } }));

  const rolloutPath = path.join(tmpDir, 'rollout-notloaded.jsonl');
  await writeFile(rolloutPath, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.4', collaboration_mode: { mode: 'plan', settings: { model: 'gpt-5.4', reasoning_effort: 'high' } } } } }),
  ].join('\n') + '\n', 'utf8');

  const codexLog = path.join(tmpDir, 'codex-rpc.jsonl');
  const codexBin = path.join(tmpDir, 'codex');
  await writeFile(codexBin, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.169.0-plan-test'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const request = (method, ref) => ({ title: method, properties: { id: {}, method: { enum: [method] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const req = {
    definitions: {
      InitializeParams: { type: 'object' },
      ModelListParams: { type: 'object' },
      ThreadStartParams: { type: 'object', properties: { approvalPolicy: { type: 'string' }, sandbox: { type: 'string' }, permissions: {} } },
      ThreadReadParams: { type: 'object', properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } }, required: ['threadId'] },
      ThreadResumeParams: { type: 'object', properties: { threadId: { type: 'string' }, excludeTurns: { type: 'boolean' } }, required: ['threadId'] },
      ThreadListParams: { type: 'object' },
      ThreadTurnsListParams: { type: 'object' },
      ThreadItemsListParams: { type: 'object' },
      ThreadSettingsUpdateParams: { type: 'object', properties: { threadId: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, collaborationMode: {}, approvalPolicy: { type: 'string' }, sandboxPolicy: {}, permissions: {} }, required: ['threadId'] },
      ReviewStartParams: { type: 'object', properties: { threadId: { type: 'string' }, delivery: { type: 'string' }, target: { type: 'object' } }, required: ['threadId'] },
      TurnStartParams: { type: 'object', properties: { threadId: { type: 'string' }, input: { type: 'array' }, model: { type: 'string' }, effort: { type: 'string' }, collaborationMode: {}, approvalPolicy: { type: 'string' }, sandboxPolicy: {}, permissions: {}, clientUserMessageId: { type: ['string', 'null'] } }, required: ['threadId', 'input'] },
      McpServerStatusListParams: { type: 'object' },
      McpServerResourceReadParams: { type: 'object' },
      McpServerToolCallParams: { type: 'object' },
      ConfigBatchWriteParams: { type: 'object' },
      ConfigValueWriteParams: { type: 'object' },
    },
    oneOf: [
      request('initialize', 'InitializeParams'),
      request('model/list', 'ModelListParams'),
      request('thread/start', 'ThreadStartParams'),
      request('thread/read', 'ThreadReadParams'),
      request('thread/resume', 'ThreadResumeParams'),
      request('thread/list', 'ThreadListParams'),
      request('thread/turns/list', 'ThreadTurnsListParams'),
      request('thread/items/list', 'ThreadItemsListParams'),
      request('thread/settings/update', 'ThreadSettingsUpdateParams'),
      request('review/start', 'ReviewStartParams'),
      request('turn/start', 'TurnStartParams'),
      request('mcpServerStatus/list', 'McpServerStatusListParams'),
      request('mcpServer/resource/read', 'McpServerResourceReadParams'),
      request('mcpServer/tool/call', 'McpServerToolCallParams'),
      request('config/batchWrite', 'ConfigBatchWriteParams'),
      request('config/value/write', 'ConfigValueWriteParams'),
    ],
  };
  const snote = {
    definitions: {},
    oneOf: [
      { title: 'Turn/started', properties: { method: { enum: ['turn/started'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Turn/completed', properties: { method: { enum: ['turn/completed'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Thread/settings/updated', properties: { method: { enum: ['thread/settings/updated'] }, params: { type: 'object' } }, required: ['method', 'params'] },
    ],
  };
  for (const [n, d] of [['ClientRequest.json', req], ['ClientNotification.json', { definitions: {}, oneOf: [] }], ['ServerRequest.json', { definitions: {}, oneOf: [] }], ['ServerNotification.json', snote]]) {
    fs.writeFileSync(path.join(out, n), JSON.stringify(d));
  }
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const methods = ['initialize', 'model/list', 'thread/start', 'thread/read', 'thread/resume', 'thread/list', 'thread/turns/list', 'thread/items/list', 'thread/settings/update', 'review/start', 'turn/start', 'mcpServerStatus/list', 'mcpServer/resource/read', 'mcpServer/tool/call', 'config/batchWrite', 'config/value/write'];
  fs.writeFileSync(path.join(out, 'ClientRequest.ts'), 'export type ClientRequest = ' + methods.map(m => '{ "method": "' + m + '" }').join(' | ') + ';');
  for (const n of ['ClientNotification.ts', 'ServerRequest.ts']) fs.writeFileSync(path.join(out, n), 'export type Empty = never;');
  fs.writeFileSync(path.join(out, 'ServerNotification.ts'), 'export type ServerNotification = { "method": "turn/started" } | { "method": "turn/completed" } | { "method": "thread/settings/updated" };');
  process.exit(0);
}
const collabMap = new Map([['t-native-plan', { mode: 'plan', settings: { model: 'gpt-5.4', reasoning_effort: 'high', developer_instructions: null } }]]);
const modelMap = new Map([['User', 'gpt-5.4'], ['t-native-plan', 'gpt-5.4'], ['t-rollout', 'gpt-5.4'], ['t-ext-only', 'agy/gemini-4-argon']]);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnSeq = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ method: m.method, params: m.params || {} }) + '\\n');
  if (m.method === 'initialize') return send({ id: m.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'linux' } });
  if (m.method === 'initialized') return;
  if (m.method === 'model/list') return send({ id: m.id, result: { data: [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } });
  if (m.method === 'thread/list') return send({ id: m.id, result: { data: [] } });
  if (m.method === 'thread/start') {
    return send({ id: m.id, result: { thread: { id: 't-ext-unmaterialized', cwd: ${JSON.stringify(workspaceDir)}, model: m.params?.model || 'gpt-5.4', status: { type: 'idle' }, createdAt: 1700000000, updatedAt: 1700000000, turns: [] } } });
  }
  if (m.method === 'thread/read') {
    const tid = m.params.threadId;
    if (tid === 't-ext-unmaterialized') return send({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id ' + tid } });
    if (tid === 't-rollout') return send({ id: m.id, result: { thread: { id: tid, cwd: ${JSON.stringify(workspaceDir)}, path: ${JSON.stringify(rolloutPath)}, model: 'gpt-5.4', status: { type: 'notLoaded' }, createdAt: 1700000000, updatedAt: 1700000000, turns: [] } } });
    // Real codex app-server thread/read NEVER returns collaborationMode
    return send({ id: m.id, result: { thread: { id: tid, cwd: ${JSON.stringify(workspaceDir)}, path: ${JSON.stringify(path.join(tmpDir, 'rollout-loaded.jsonl'))}, model: modelMap.get(tid) || 'gpt-5.4', status: { type: 'idle' }, createdAt: 1700000000, updatedAt: 1700000000, turns: [] } } });
  }
  if (m.method === 'thread/resume') {
    const tid = m.params.threadId;
    if (tid === 't-ext-only' || tid === 't-ext-unmaterialized') return send({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id ' + tid } });
    return send({
      id: m.id,
      result: {
        thread: { id: tid, cwd: ${JSON.stringify(workspaceDir)}, model: modelMap.get(tid) || 'gpt-5.4', status: { type: 'idle' }, createdAt: 1700000000, updatedAt: 1700000000, turns: [] },
        collaborationMode: collabMap.get(tid) || null,
        model: modelMap.get(tid) || 'gpt-5.4',
      },
    });
  }
  if (m.method === 'thread/settings/update') {
    const tid = m.params.threadId;
    if (tid === 't-ext-unmaterialized') return send({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id ' + tid } });
    if ('collaborationMode' in m.params) {
      collabMap.set(tid, m.params.collaborationMode?.mode === 'plan' ? m.params.collaborationMode : null);
    }
    if (m.params.model) {
      modelMap.set(tid, m.params.model);
      const existing = collabMap.get(tid);
      if (existing?.mode === 'plan') {
        collabMap.set(tid, { ...existing, settings: { ...(existing.settings || {}), model: m.params.model } });
      }
    }
    send({ method: 'thread/settings/updated', params: { threadId: tid, collaborationMode: collabMap.get(tid) || { mode: 'default', settings: { model: modelMap.get(tid) || 'gpt-5.4' } }, threadSettings: { threadId: tid, model: modelMap.get(tid) || 'gpt-5.4', collaborationMode: collabMap.get(tid) || null } } });
    return send({ id: m.id, result: {} });
  }
  if (m.method === 'review/start') {
    const turn = { id: 'review-' + (++turnSeq), status: 'completed', items: [] };
    return send({ id: m.id, result: { turn, reviewThreadId: m.params.threadId } });
  }
  if (m.method === 'turn/start') {
    const turn = { id: 'turn-' + (++turnSeq), status: 'inProgress', items: [] };
    send({ id: m.id, result: { turn } });
    setTimeout(() => send({ method: 'turn/completed', params: { threadId: m.params.threadId, turn: { ...turn, status: 'completed' } } }), 15);
    return;
  }
  send({ id: m.id, result: {} });
});
`, { mode: 0o755 });

  const agyBin = path.join(tmpDir, 'agy');
  const agyLog = path.join(tmpDir, 'agy-calls.jsonl');
  await writeFile(agyBin, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.5.9'); process.exit(0); }
// This older CLI has no login status command. Match its rejection instead of
// logging the account probe as an extra model invocation.
if (args[0] === 'login' && args[1] === '--status') { console.error('unknown flag: --status'); process.exit(1); }
if (args[0] === 'models') { console.log('gemini-4-argon\\tGemini 4 Argon'); process.exit(0); }
if (args[0] === 'usage' || args.includes('/credits')) { console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [], remaining_credits: 0 } } })); process.exit(0); }
fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify(args) + '\\n');
setTimeout(() => {
  console.log(JSON.stringify({ type: 'result', conversation_id: 'agy-conv-gw-1', response: 'agy plan reply', finished_reason: 'stop' }));
  process.exit(0);
}, 120);
`, { mode: 0o755 });

  // Pre-seed User stale ledger matching the production bug
  await mkdir(path.join(stateDir, 'external-turns'), { recursive: true });
  await writeFile(path.join(stateDir, 'external-turns', 'User.json'), JSON.stringify({
    version: 1,
    threadId: 'User',
    externalCollaborationMode: {
      mode: 'default',
      settings: { model: 'custom/gateway/gpt-6-astra', reasoning_effort: 'max', developer_instructions: null },
    },
    externalTurns: [],
  }));
  await writeFile(path.join(stateDir, 'external-turns', 't-ext-only.json'), JSON.stringify({
    version: 1,
    threadId: 't-ext-only',
    lastModel: 'agy/gemini-4-argon',
    lastEffort: 'high',
    externalTurns: [{ turnId: 'ext-1', status: 'completed', engine: 'agy', model: 'agy/gemini-4-argon', items: [] }],
  }));

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const serverProc = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '0',
      CWEB_CODEX_BIN: codexBin,
      CWEB_STATE_DIR: stateDir,
      CWEB_WORKSPACE: workspaceDir,
      CWEB_CONVERSATION_ROOT: path.join(tmpDir, 'conversations'),
      CWEB_COLLECTION_ROOT: path.join(tmpDir, 'collections'),
      CWEB_EXTERNAL_AGENTS: '1',
      CWEB_AGY_BIN: agyBin,
      CWEB_AGY_ACP: '0',
      CWEB_GEMINI_HOME: geminiHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (serverProc.exitCode === null) serverProc.kill('SIGTERM'); });

  let stderrBuf = '';
  serverProc.stderr.on('data', (c) => { stderrBuf = (stderrBuf + c).slice(-4000); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server start timeout: ${stderrBuf}`)), 15_000);
    serverProc.stdout.on('data', (c) => {
      if (String(c).includes('listening on')) { clearTimeout(timer); resolve(); }
    });
    serverProc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${stderrBuf}`)); });
  });

  const rpc = async (method, params = {}) => {
    const res = await fetch(`${origin}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ method, params }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, `${method} failed (${res.status}): ${JSON.stringify(body)}`);
    return body.result;
  };

  const putModelSettings = async (threadId, model, effort = 'high') => {
    const res = await fetch(`${origin}/api/model-settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ scopeKey: 'default', threadId, model, effort }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `PUT /api/model-settings failed (${res.status}): ${text}`);
    return JSON.parse(text);
  };

  // 1. User bug repro: PUT /api/model-settings -> gpt-5.4 clears stale externalCollaborationMode & unblocks review/start
  await putModelSettings('User', 'gpt-5.4', 'high');
  const userRead = await rpc('thread/read', { threadId: 'User', includeTurns: false });
  assert.equal(userRead.thread.model, 'gpt-5.4');
  assert.equal(userRead.thread.collaborationMode, null);
  const userLedger = JSON.parse(await readFile(path.join(stateDir, 'external-turns', 'User.json'), 'utf8'));
  assert.equal(userLedger.externalCollaborationMode, null);
  const revRes = await rpc('review/start', { threadId: 'User', delivery: 'inline', target: { type: 'uncommittedChanges' } });
  assert.ok(revRes.turn?.id);

  // 2. Native plan mode hydrates via thread/read even though upstream thread/read omits collaborationMode
  const nativeRead = await rpc('thread/read', { threadId: 't-native-plan', includeTurns: false });
  assert.equal(nativeRead.thread.collaborationMode?.mode, 'plan');
  // Reopening must follow the latest official write, never the cached first resume.
  await rpc('thread/settings/update', { threadId:'t-native-plan', collaborationMode:buildCollaborationMode('default','gpt-5.4','high') });
  for(let i=0;i<2;i++)assert.equal((await rpc('thread/read',{threadId:'t-native-plan',includeTurns:false})).thread.collaborationMode,null);
  await rpc('thread/settings/update', { threadId:'t-native-plan', collaborationMode:buildCollaborationMode('plan','gpt-5.4','high') });
  for(let i=0;i<2;i++)assert.equal((await rpc('thread/read',{threadId:'t-native-plan',includeTurns:false})).thread.collaborationMode?.mode,'plan');


  // 3. notLoaded rollout fallback hydrates Plan mode from JSONL without thread/resume
  const rolloutRead = await rpc('thread/read', { threadId: 't-rollout', includeTurns: false });
  assert.equal(rolloutRead.thread.collaborationMode?.mode, 'plan');

  // 4. Switching t-native-plan -> agy transfers Plan mode to external ledger;
  //    PUT /api/model-settings -> gpt-5.4 must keep the model choice,
  //    must transfer Plan mode & clear external ledger immediately, and subsequent thread/settings/update forwards plan mode to Codex
  await rpc('thread/settings/update', { threadId: 't-native-plan', model: 'agy/gemini-4-argon', effort: 'high' });
  const extPlanRead = await rpc('thread/read', { threadId: 't-native-plan', includeTurns: false });
  assert.equal(extPlanRead.thread.collaborationMode?.mode, 'plan');
  assert.equal(extPlanRead.thread.collaborationMode?.settings?.model, 'agy/gemini-4-argon');

  await putModelSettings('t-native-plan', 'gpt-5.4', 'high');
  const postPutNativeRead = await rpc('thread/read', { threadId: 't-native-plan', includeTurns: false });
  assert.equal(postPutNativeRead.thread.model, 'gpt-5.4');
  assert.equal(postPutNativeRead.thread.collaborationMode?.mode, 'plan');
  assert.equal(postPutNativeRead.thread.collaborationMode?.settings?.model, 'gpt-5.4');
  const nativeLedgerCleared = JSON.parse(await readFile(path.join(stateDir, 'external-turns', 't-native-plan.json'), 'utf8'));
  assert.equal(nativeLedgerCleared.externalCollaborationMode, null);
  assert.equal(nativeLedgerCleared.lastModel, null);
  const immediateReview = await rpc('review/start', { threadId: 't-native-plan', delivery: 'inline', target: { type: 'uncommittedChanges' } });
  assert.ok(immediateReview.turn?.id);

  await rpc('thread/settings/update', { threadId: 't-native-plan', model: 'gpt-5.4', effort: 'high' });
  const backCodexRead = await rpc('thread/read', { threadId: 't-native-plan', includeTurns: false });
  assert.equal(backCodexRead.thread.collaborationMode?.mode, 'plan');
  const codexCalls = (await readFile(codexLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(codexCalls.some((c) => c.method === 'thread/settings/update' && c.params?.threadId === 't-native-plan' && c.params?.collaborationMode?.mode === 'plan'));

  // 5. Unmaterialized external thread thread/resume falls back cleanly on Codex "no rollout found"
  const resumedExt = await rpc('thread/resume', { threadId: 't-ext-only' });
  assert.equal(resumedExt.thread?.id, 't-ext-only');

  // 6. Full-access toggle on external-only thread succeeds, and queued external prompt preserves active Plan mode + --dangerously-skip-permissions on auto-dispatch
  const autoRes = await fetch(`${origin}/api/control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ autonomousMode: true }),
  });
  assert.equal(autoRes.status, 200);
  const autoJson = await autoRes.json();
  assert.equal(autoJson.control?.effectiveAutonomousMode, true);
  await rpc('thread/settings/update', {
    threadId: 't-ext-only',
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'dangerFullAccess' },
    permissions: null,
  });
  await rpc('thread/settings/update', {
    threadId: 't-ext-only',
    collaborationMode: buildCollaborationMode('plan', 'agy/gemini-4-argon', 'high'),
  });
  await rpc('turn/start', {
    threadId: 't-ext-only',
    model: 'agy/gemini-4-argon',
    effort: 'high',
    collaborationMode: { mode: 'plan', settings: { model: 'agy/gemini-4-argon' } },
    clientUserMessageId: 'turn-1-active',
    input: [{ type: 'text', text: 'First plan turn' }],
  });
  const qRes = await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      threadId: 't-ext-only',
      clientUserMessageId: 'turn-2-queued-plan',
      text: 'Second queued plan turn',
      input: [{ type: 'text', text: 'Second queued plan turn' }],
      model: 'agy/gemini-4-argon',
      effort: 'high',
      collaborationMode: buildCollaborationMode('plan', 'agy/gemini-4-argon', 'high'),
    }),
  });
  assert.equal(qRes.status, 200);
  for (let i = 0; i < 150; i += 1) {
    const extLedger = JSON.parse(await readFile(path.join(stateDir, 'external-turns', 't-ext-only.json'), 'utf8'));
    if (extLedger.externalTurns.some((turn) => turn.clientUserMessageId === 'turn-2-queued-plan' && turn.status === 'completed')) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  const agyInvocations = (await readFile(agyLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(agyInvocations.length, 2, 'expected both initial and auto-dispatched queued turn to run');
  for (const argv of agyInvocations) {
    assert.ok(argv.includes('--mode') && argv[argv.indexOf('--mode') + 1] === 'plan', `expected --mode plan in ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('--dangerously-skip-permissions'), `expected --dangerously-skip-permissions alongside --mode plan in ${JSON.stringify(argv)}`);
  }

  // 7. Cross-engine PUT /api/model-settings transitions while Plan mode is active:
  //    agy/* -> custom/* -> dsh/* preserves Plan mode
  await rpc('thread/settings/update', {
    threadId: 't-ext-only',
    collaborationMode: buildCollaborationMode('plan', 'agy/gemini-4-argon', 'high'),
  });
  await putModelSettings('t-ext-only', 'custom/gateway/gpt-6-astra', 'max');
  const customPlanRead = await rpc('thread/read', { threadId: 't-ext-only', includeTurns: false });
  assert.equal(customPlanRead.thread.model, 'custom/gateway/gpt-6-astra');
  assert.equal(customPlanRead.thread.collaborationMode?.mode, 'plan');

  await putModelSettings('t-ext-only', 'dsh/deepseek-v4-pro', 'high');
  const dshPlanRead = await rpc('thread/read', { threadId: 't-ext-only', includeTurns: false });
  assert.equal(dshPlanRead.thread.model, 'dsh/deepseek-v4-pro');
  assert.equal(dshPlanRead.thread.collaborationMode?.mode, 'plan');

  // 8. Brand-new empty AGY-started neutral thread (no Codex rollout yet): apply full-access settings -> enable Plan -> switch to Codex -> read/toggle OFF/resume
  const startedExt = await rpc('thread/start', { cwd: workspaceDir, model: 'agy/gemini-4-argon', historyMode: 'paginated' });
  const extTid = startedExt.thread?.id;
  assert.ok(extTid, 'AGY-started thread receives a platform-neutral id');
  assert.equal(startedExt.thread?.origin, 'neutral');
  await rpc('thread/settings/update', {
    threadId: extTid,
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'dangerFullAccess' },
    permissions: null,
  });
  await rpc('thread/settings/update', {
    threadId: extTid,
    collaborationMode: buildCollaborationMode('plan', 'agy/gemini-4-argon', 'high'),
  });
  await putModelSettings(extTid, 'gpt-5.4', 'high');
  await rpc('thread/settings/update', { threadId: extTid, model: 'gpt-5.4', effort: 'high' });
  const unmatPlanRead = await rpc('thread/read', { threadId: extTid, includeTurns: false });
  assert.equal(unmatPlanRead.thread.model, 'gpt-5.4');
  assert.equal(unmatPlanRead.thread.collaborationMode?.mode, 'plan');

  await rpc('thread/settings/update', { threadId: extTid, collaborationMode: null });
  const unmatClearedRead = await rpc('thread/read', { threadId: extTid, includeTurns: false });
  assert.equal(unmatClearedRead.thread.model, 'gpt-5.4');
  assert.equal(unmatClearedRead.thread.collaborationMode, undefined);
  const unmatResumed = await rpc('thread/resume', { threadId: extTid });
  assert.equal(unmatResumed.thread?.id, extTid);
  assert.equal(unmatResumed.thread?.model, 'gpt-5.4');
});
