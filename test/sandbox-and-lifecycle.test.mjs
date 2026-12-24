import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ConversationStore } from '../src/conversation-store.mjs';
import { HistoryAssets } from '../src/history-assets.mjs';
import {
  SummaryGate,
  truncateToolString,
  slimTurnItemDict,
  purgeThreadArtifacts,
  runCodexWebLifecycleMaintenance,
} from '../src/lifecycle-maintenance.mjs';
import {
  SandboxSessionStore,
  redactSensitiveText,
  extractSandboxDialogue,
  distillSandboxConversation,
  purgePendingSpoolForSessions,
} from '../src/sandbox-sessions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function fakeSandboxCodex(dir, { stateFile, rpcLogFile, omitZeroTurnThreads = false }) {
  const file = path.join(dir, 'codex');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
const STATE = ${JSON.stringify(stateFile)};
const LOG = ${JSON.stringify(rpcLogFile)};
const OMIT_ZERO_TURN_LIST = ${JSON.stringify(Boolean(omitZeroTurnThreads))};
function load() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); }
  catch { return { seq: 0, threads: {} }; }
}
function save(data) {
  fs.writeFileSync(STATE, JSON.stringify(data));
}
if (args[0] === '--version') { console.log('codex-cli 9.9.9-sandbox-test'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const v = (m, ref) => ({ title: m, properties: { id: {}, method: { enum: [m] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const props = (keys) => Object.fromEntries(keys.map(k => [k, {}]));
  const req = {
    definitions: {
      InitializeParams: { type: 'object' },
      ThreadStartParams: { type: 'object', properties: props(['cwd', 'model', 'config', 'approvalPolicy', 'sandbox']) },
      ThreadResumeParams: { type: 'object', properties: props(['threadId', 'config', 'excludeTurns', 'approvalPolicy', 'sandbox']) },
      ThreadListParams: { type: 'object', properties: props(['limit', 'cursor', 'archived', 'sortKey', 'sortDirection', 'searchTerm', 'includedThreadIds', 'currentAccountOnly', 'projectId']) },
      ThreadTurnsListParams: { type: 'object', properties: props(['threadId', 'itemsView', 'sortDirection', 'limit', 'cursor']) },
      ThreadReadParams: { type: 'object', properties: props(['threadId', 'includeTurns']) },
      ThreadNameSetParams: { type: 'object', properties: props(['threadId', 'name']) },
      ThreadDeleteParams: { type: 'object', properties: props(['threadId']) },
      TurnStartParams: { type: 'object', properties: props(['threadId', 'input', 'model', 'effort', 'approvalPolicy', 'sandboxPolicy']) },
      FsCreateDirectoryParams: { type: 'object', properties: props(['path', 'recursive']) },
      FsWriteFileParams: { type: 'object', properties: props(['path', 'dataBase64']) },
      ModelListParams: { type: 'object', properties: props(['cursor', 'limit']) },
    },
    oneOf: [
      v('initialize', 'InitializeParams'),
      v('thread/start', 'ThreadStartParams'),
      v('thread/resume', 'ThreadResumeParams'),
      v('thread/list', 'ThreadListParams'),
      v('thread/read', 'ThreadReadParams'),
      v('thread/turns/list', 'ThreadTurnsListParams'),
      v('thread/name/set', 'ThreadNameSetParams'),
      v('thread/delete', 'ThreadDeleteParams'),
      v('turn/start', 'TurnStartParams'),
      v('fs/createDirectory', 'FsCreateDirectoryParams'),
      v('fs/writeFile', 'FsWriteFileParams'),
      v('model/list', 'ModelListParams'),
    ],
  };
  const empty = { definitions: {}, oneOf: [] };
  for (const [n, d] of [['ClientRequest.json', req], ['ClientNotification.json', empty], ['ServerRequest.json', empty], ['ServerNotification.json', empty]]) {
    fs.writeFileSync(path.join(out, n), JSON.stringify(d));
  }
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const methods = ['initialize', 'thread/start', 'thread/resume', 'thread/list', 'thread/read', 'thread/turns/list', 'thread/name/set', 'thread/delete', 'turn/start', 'fs/createDirectory', 'fs/writeFile', 'model/list'];
  fs.writeFileSync(path.join(out, 'ClientRequest.ts'), 'export type ClientRequest = ' + methods.map(m => '{ "method": ' + JSON.stringify(m) + ' }').join(' | ') + ';');
  for (const n of ['ClientNotification.ts', 'ServerRequest.ts', 'ServerNotification.ts']) fs.writeFileSync(path.join(out, n), 'export type Empty = never;');
  process.exit(0);
}
if (args[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method && m.method !== 'initialized') fs.appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params || {} }) + '\\n');
    if (m.method === 'initialize') return console.log(JSON.stringify({ id: m.id, result: { codexHome: process.env.CODEX_HOME || '/fake', platformFamily: 'unix', platformOs: 'linux' } }));
    if (m.method === 'initialized') return;
    if (m.method === 'model/list') return console.log(JSON.stringify({ id: m.id, result: { data: [{ id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6 Astra', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'ultra' }] }] } }));
    if (m.method === 'fs/createDirectory') { fs.mkdirSync(m.params.path, { recursive: true }); return console.log(JSON.stringify({ id: m.id, result: {} })); }
    if (m.method === 'fs/writeFile') { fs.mkdirSync(path.dirname(m.params.path), { recursive: true }); fs.writeFileSync(m.params.path, Buffer.from(m.params.dataBase64, 'base64')); return console.log(JSON.stringify({ id: m.id, result: {} })); }
    const st = load();
    if (m.method === 'thread/start') {
      st.seq += 1;
      const tid = 'sandbox-tid-' + st.seq;
      const nowSec = Math.floor(Date.now() / 1000);
      const t = { id: tid, cwd: m.params.cwd || '/tmp', model: m.params.model || 'gpt-6-astra', name: null, createdAt: nowSec, updatedAt: nowSec, status: { type: 'idle' }, turns: [] };
      st.threads[tid] = t;
      save(st);
      return console.log(JSON.stringify({ id: m.id, result: { thread: t } }));
    }
    if (m.method === 'thread/name/set') {
      if (st.threads[m.params.threadId]) { st.threads[m.params.threadId].name = m.params.name; save(st); }
      return console.log(JSON.stringify({ id: m.id, result: {} }));
    }
    if (m.method === 'thread/list') {
      if (m.params?.cursor) return console.log(JSON.stringify({ id: m.id, result: { data: [], nextCursor: null } }));
      let data = Object.values(st.threads).filter((t) => Boolean(t.archived) === Boolean(m.params?.archived));
      if (OMIT_ZERO_TURN_LIST) data = data.filter((t) => Array.isArray(t.turns) && t.turns.length > 0);
      // Mirrors the installed runtime that accepts includedThreadIds but can return unrelated rows.
      if (typeof m.params?.searchTerm === 'string' && m.params.searchTerm.trim()) {
        const q = m.params.searchTerm.trim().toLowerCase();
        data = data.filter((t) => String(t.name || t.id || '').toLowerCase().includes(q));
      }
      return console.log(JSON.stringify({ id: m.id, result: { data } }));
    }
    if (m.method === 'thread/turns/list') { return console.log(JSON.stringify({ id: m.id, result: { data: st.threads[m.params.threadId]?.turns || [], nextCursor: null } })); }
    if (m.method === 'thread/read') {
      const t = st.threads[m.params.threadId];
      if (!t) return console.log(JSON.stringify({ id: m.id, error: { code: -32600, message: 'thread rollout not found' } }));
      return console.log(JSON.stringify({ id: m.id, result: { thread: m.params.includeTurns === false ? { ...t, turns: [] } : t } }));
    }
    if (m.method === 'thread/resume') {
      const t = st.threads[m.params.threadId];
      return console.log(JSON.stringify({ id: m.id, result: { thread: t || { id: m.params.threadId, turns: [] } } }));
    }
    if (m.method === 'thread/delete') {
      if (st.failDelete === m.params.threadId) return console.log(JSON.stringify({id:m.id,error:{code:-32603,message:'injected delete failure'}}));
      delete st.threads[m.params.threadId];
      save(st);
      return console.log(JSON.stringify({ id: m.id, result: {} }));
    }
    if (m.method === 'turn/start') {
      const t = st.threads[m.params.threadId];
      const turnId = 'turn-codex-' + Date.now();
      if (t) {
        t.turns.push({ id: turnId, status: 'completed', items: [{ id: 'u-' + turnId, type: 'userMessage', content: m.params.input || [] }, { id: 'a-' + turnId, type: 'agentMessage', text: 'Codex sandbox answer' }] });
        save(st);
      }
      return console.log(JSON.stringify({ id: m.id, result: { turn: { id: turnId, status: 'completed' } } }));
    }
    if (m.id !== undefined) return console.log(JSON.stringify({ id: m.id, result: {} }));
  });
  return;
}
process.exit(2);
`,
    { mode: 0o755 },
  );
  return file;
}

function fakeDshBin(dir, capturedPluginsFile) {
  const file = path.join(dir, 'dsh');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('dsh 1.0.0-test'); process.exit(0); }
const patchIdx = args.indexOf('--patch');
const captured = [];
if (patchIdx >= 0 && args[patchIdx + 1]) {
  try {
    const patch = JSON.parse(fs.readFileSync(args[patchIdx + 1], 'utf8'));
    for (const op of patch) {
      for (const row of op.insert || []) {
        if (row && typeof row.name === 'string' && fs.existsSync(row.name)) {
          captured.push({ name: row.name, code: fs.readFileSync(row.name, 'utf8') });
        }
      }
    }
  } catch {}
}
fs.appendFileSync(${JSON.stringify(capturedPluginsFile)}, JSON.stringify({ args, captured }) + '\\n');
let counter = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const send = (x) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\\n');
  if (m.method === 'initialize' || m.method === 'session/resume' || m.method === 'session/wait') {
    return send({ id: m.id, result: {} });
  }
  if (m.method === 'session/query') {
    const commandId = 'cmd-' + (++counter);
    send({ method: 'session.query.completed', params: { sessionId: m.params.sessionId, commandId, finishReason: 'completed', finalResponse: 'DSH fixture answer' } });
    return send({ id: m.id, result: { kind: 'command', execution: { commandId, result: { kind: 'success', text: 'DSH fixture answer' } } } });
  }
  if (m.method === 'shutdown') {
    send({ id: m.id, result: {} });
    process.exit(0);
  }
});
`,
    { mode: 0o755 },
  );
  return file;
}

async function waitReady(url, child) {
  let logs = '';
  child.stderr?.on('data', (d) => { logs += d; });
  child.stdout?.on('data', (d) => { logs += d; });
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}\n${logs}`);
    try {
      const r = await fetch(`${url}/readyz`);
      if (r.status === 200) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server did not become ready\n${logs}`);
}

function sseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next() {
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (data) return JSON.parse(data);
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel() {
      return reader.cancel();
    },
  };
}

async function nextMatchingEvent(reader, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const ev = await Promise.race([
      reader.next(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), remaining)),
    ]);
    if (!ev) throw new Error('SSE stream closed early');
    if (predicate(ev)) return ev;
  }
  throw new Error('SSE event not observed before timeout');
}

test('ConversationStore manages .sandbox directories and safely cleans empty ordinary dirs on delete', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-conv-sandbox-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const stateDir = path.join(base, 'state');
  const root = path.join(base, 'conversations');
  fs.mkdirSync(stateDir, { recursive: true });

  const store = new ConversationStore({ stateDir, defaultRoot: root });
  await store.init();

  const sb1 = await store.createSandboxDirectory();
  assert.equal(path.dirname(sb1.path), path.join(root, '.sandbox'));
  assert.match(path.basename(sb1.path), /^sandbox-/);
  assert.equal(fs.statSync(sb1.path).mode & 0o777, 0o700);
  fs.writeFileSync(path.join(sb1.path, 'scratch.txt'), 'temp data');
  assert.equal(await store.removeSandboxDirectory(sb1.path), true);
  assert.equal(fs.existsSync(sb1.path), false);

  const ordinary1 = await store.createDirectory();
  assert.equal(await store.removeSandboxDirectory(ordinary1.path), false);
  assert.equal(fs.existsSync(ordinary1.path), true);

  assert.equal(await store.cleanupOrdinaryDirectoryOnDelete(ordinary1.path), true);
  assert.equal(fs.existsSync(ordinary1.path), false);

  const ordinary2 = await store.createDirectory();
  fs.writeFileSync(path.join(ordinary2.path, 'keep.txt'), 'important user work');
  assert.equal(await store.cleanupOrdinaryDirectoryOnDelete(ordinary2.path), false);
  assert.equal(fs.existsSync(ordinary2.path), true);

  const gitDir = path.join(root, 'conversation-withgit');
  fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
  assert.equal(await store.cleanupOrdinaryDirectoryOnDelete(gitDir), false);
  assert.equal(fs.existsSync(gitDir), true);

  const linkDir = path.join(root, 'conversation-symlink');
  fs.symlinkSync(ordinary2.path, linkDir);
  assert.equal(await store.cleanupOrdinaryDirectoryOnDelete(linkDir), false);
});

test('SandboxSessionStore, redaction, distillation, deferred LLM safety, and pending spool purge', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-sb-distill-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const storeFile = path.join(base, 'sandbox-sessions.json');
  const spoolDir = path.join(base, 'spool');
  fs.mkdirSync(path.join(spoolDir, 'pending'), { recursive: true });

  const red = redactSensitiveText(
    'token=abc12345 sk-' + 'proj-ABCDEFGHIJKLMNOPQRSTUV ghp_123456789012345678901234 ' + ['xoxb', '1'.repeat(12), '2'.repeat(13), 'abcdef'].join('-'),
  );
  assert.doesNotMatch(red, /abc12345|sk-proj-|ghp_|xoxb-/);

  const store = new SandboxSessionStore(storeFile, { idleMs: 60_000 });
  const created = store.register('tid-a', { mode: 'ephemeral', cwd: '/tmp/sb-a', sandboxDir: '/tmp/sb-a', createdAt: 1000, lastActiveAt: 1000 });
  assert.equal(created.mode, 'ephemeral');
  assert.equal((fs.statSync(storeFile).mode & 0o777), 0o600);
  store.touch('tid-a', 2000, { force: true });
  assert.equal(store.get('tid-a').lastActiveAt, 2000);
  store.replace('tid-a', 'tid-b', { mode: 'cycle', cycleTitle: 'User' });
  assert.equal(store.has('tid-a'), false);
  assert.equal(store.get('tid-b').cycleTitle, 'User');

  let mode = 'worth_saving';
  let lastRequest = null;
  const mockLlm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    lastRequest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (mode === 'down') {
      res.writeHead(503);
      return res.end('down');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (mode === 'empty') {
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ worth_saving: false, memories: [] }) } }] }));
    }
    return res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            worth_saving: true,
            memories: ['Service port 11434 serves local qwen3:4b-instruct summarizer.', 'Prefer Chinese UI labels.'],
          }),
        },
      }],
    }));
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  t.after(() => mockLlm.close());
  const endpoint = `http://127.0.0.1:${mockLlm.address().port}/v1/chat/completions`;

  const dialogueTurns = [{
    id: 't1',
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: '记住服务端口是 11434，API key sk-' + 'proj-SecretKeyValue123456 别泄漏。' }] },
      { type: 'agentMessage', text: '已确认，11434 端口运行本地摘要代理，已记录配置。' },
    ],
  }];

  mode = 'down';
  const deferred = await distillSandboxConversation({
    threadId: 'tid-distill-1',
    title: 'Sandbox Test',
    cwd: '/root',
    codexTurns: dialogueTurns,
    spoolDir,
    endpoints: [endpoint],
  });
  assert.equal(deferred.status, 'deferred_llm_unavailable');
  assert.equal(deferred.wrote, false);
  assert.equal(fs.readdirSync(path.join(spoolDir, 'pending')).length, 0);

  mode = 'empty';
  const trivial = await distillSandboxConversation({
    threadId: 'tid-distill-2',
    codexTurns: dialogueTurns,
    spoolDir,
    endpoints: [endpoint],
  });
  assert.equal(trivial.status, 'not_worth_saving');
  assert.equal(trivial.wrote, false);
  assert.equal(fs.readdirSync(path.join(spoolDir, 'pending')).length, 0);

  mode = 'worth_saving';
  const saved = await distillSandboxConversation({
    threadId: 'tid-distill-3',
    title: 'Infra Check',
    cwd: '/home/tester/proj',
    codexTurns: dialogueTurns,
    spoolDir,
    endpoints: [endpoint],
  });
  assert.equal(saved.status, 'distilled');
  assert.equal(saved.wrote, true);
  assert.equal(saved.memories.length, 2);
  const sentPrompt = JSON.stringify(lastRequest.messages);
  assert.doesNotMatch(sentPrompt, /sk-proj-SecretKeyValue/);
  assert.match(sentPrompt, /REDACTED_API_KEY/);

  const pendingFiles = fs.readdirSync(path.join(spoolDir, 'pending')).filter((n) => n.endsWith('.json'));
  assert.equal(pendingFiles.length, 1);
  const spoolRecord = JSON.parse(fs.readFileSync(path.join(spoolDir, 'pending', pendingFiles[0]), 'utf8'));
  assert.equal(spoolRecord.source_agent, 'codex-web-sandbox');
  assert.equal(spoolRecord.session_id, 'tid-distill-3');
  assert.match(spoolRecord.content, /11434/);
  assert.equal(spoolRecord.role, 'memory');
  // Legacy distilled entries used assistant role; metadata still protects them.
  fs.writeFileSync(path.join(spoolDir, 'pending', pendingFiles[0]), JSON.stringify({...spoolRecord, role:'assistant'}));

  // Create unrelated and matching spool records, verify purgePendingSpoolForSessions
  fs.writeFileSync(path.join(spoolDir, 'pending', 'keep-other.json'), JSON.stringify({ session_id: 'other-thread', content: 'keep me' }));
  fs.writeFileSync(path.join(spoolDir, 'pending', 'drop-agy.json'), JSON.stringify({ session_id: 'agy-del-1', role: 'assistant', content: 'drop me' }));
  fs.writeFileSync(path.join(spoolDir, 'pending', 'drop-meta.json'), JSON.stringify({ metadata: { thread_id: 'tid-distill-3' }, role: 'user', content: 'drop meta' }));
  const removedCount = purgePendingSpoolForSessions(['tid-distill-3', 'agy-del-1'], { spoolDir });
  assert.equal(removedCount, 2);
  assert.deepEqual(fs.readdirSync(path.join(spoolDir, 'pending')).sort(), ['keep-other.json', ...pendingFiles].sort(), 'durable long-term memories must survive deletion even before indexing');

  // Live local qwen3:4b-instruct smoke test when 127.0.0.1:11434 is reachable
  let liveUp = false;
  try {
    const probe = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1500) });
    liveUp = probe.ok && (await probe.json()).models.some(m => m.name === 'qwen3:4b-instruct');
  } catch { /* not running in remote sandbox without model */ }
  if (liveUp) {
    const liveRes = await distillSandboxConversation({
      threadId: 'tid-live-qwen3',
      title: 'Live Qwen3 Smoke',
      cwd: '/root',
      codexTurns: [{
        id: 'live-1',
        items: [
          { type: 'userMessage', content: [{ type: 'text', text: '以后所有 Node 测试都禁止添加 npm 外部依赖，仅用内置 node:test。' }] },
          { type: 'agentMessage', text: '明白，后续 Codex Web 测试统一使用 Node 内置模块。' },
        ],
      }],
      spoolDir,
      env: {},
    });
    assert.ok(['distilled', 'not_worth_saving'].includes(liveRes.status), liveRes.status);
  }
});

test('HTTP sandbox lifecycle: Codex config.features.hooks=false, DSH hook suppression, 24h cycle & ephemeral sweep, scorched-earth delete', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-sandbox-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDir = path.join(dir, 'state');
  const convRoot = path.join(dir, 'conversations');
  const workspace = path.join(dir, 'workspace');
  const codexHome = path.join(dir, 'codex-home');
  const geminiHome = path.join(dir, 'gemini-home');
  const dshHome = path.join(dir, 'dsh-home');
  const spoolDir = path.join(dir, 'memorybridge-spool');
  for (const p of [stateDir, convRoot, workspace, codexHome, geminiHome, dshHome, path.join(spoolDir, 'pending')]) {
    fs.mkdirSync(p, { recursive: true });
  }
  const rpcLogFile = path.join(dir, 'codex-rpc.jsonl');
  const fakeStateFile = path.join(dir, 'codex-state.json');
  const dshCapturedFile = path.join(dir, 'dsh-captured.jsonl');
  const fakeCodex = fakeSandboxCodex(dir, { stateFile: fakeStateFile, rpcLogFile });
  const fakeDsh = fakeDshBin(dir, dshCapturedFile);

  let llmCalls = 0;
  const mockDistiller = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    llmCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            worth_saving: true,
            memories: [`Distilled takeaway #${llmCalls}`],
          }),
        },
      }],
    }));
  });
  await new Promise((r) => mockDistiller.listen(0, '127.0.0.1', r));
  t.after(() => mockDistiller.close());
  const summaryUrl = `http://127.0.0.1:${mockDistiller.address().port}/v1/chat/completions`;

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = 'sandbox-http-secret';
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: dir,
      CODEX_HOME: codexHome,
      CWEB_GEMINI_HOME: geminiHome,
      CWEB_DSH_HOME: dshHome,
      CWEB_CODEX_BIN: fakeCodex,
      CWEB_DSH_BIN: fakeDsh,
      CWEB_CUSTOM_PROVIDERS_FILE: path.join(stateDir, 'custom-providers.json'),
      CWEB_STATE_DIR: stateDir,
      CWEB_COLLECTION_ROOT: path.join(dir, 'collections'),
      CWEB_WORKSPACE: workspace,
      CWEB_CONVERSATION_ROOT: convRoot,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '1',
      CWEB_TOKEN: token,
      CWEB_MCP_APPS: '0',
      CWEB_SHARED_MCP: '0',
      CWEB_SANDBOX_IDLE_MS: String(24 * 3600 * 1000),
      CWEB_SANDBOX_SUMMARY_URL: summaryUrl,
      MEMORYBRIDGE_SPOOL_DIR: spoolDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  });
  await waitReady(baseUrl, child);

  // Run the mock Harness with the same credential source as a direct turn.
  fs.writeFileSync(
    path.join(stateDir, 'custom-providers.json'),
    JSON.stringify({ version: 2, providers: [{ id: 'deepseek', preset: 'deepseek', apiKey: 'fixture-key', models: [{ id: 'deepseek-chat' }] }] }), { mode: 0o600 },
  );

  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200, logs);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const headers = { 'content-type': 'application/json', origin: baseUrl, cookie };

  const eventsResp = await fetch(`${baseUrl}/api/events`, { headers: { cookie } });
  const events = sseReader(eventsResp);
  t.after(() => events.cancel().catch(() => {}));
  assert.equal((await events.next()).type, 'connected');

  // 1) Create ephemeral sandbox via API
  const createRes = await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'create', params: { model: 'gpt-6-astra' } }),
  });
  assert.equal(createRes.status, 200, logs);
  const createdThread = (await createRes.json()).result.thread;
  const sbTid1 = createdThread.id;
  assert.equal(path.dirname(createdThread.cwd), path.join(convRoot, '.sandbox'));
  assert.equal(createdThread.sandbox.mode, 'ephemeral');
  assert.equal(createdThread.sandbox.idleMs, 24 * 3600 * 1000);

  // Verify official thread/start received config.features.hooks = false
  const rpcLogs1 = fs.readFileSync(rpcLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const startCall = rpcLogs1.findLast((r) => r.method === 'thread/start');
  assert.equal(startCall.params.config?.features?.hooks, false);

  // Verify thread/resume also injects config.features.hooks = false for sandbox thread
  const resumeRes = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method: 'thread/resume', params: { threadId: sbTid1 } }),
  });
  assert.equal(resumeRes.status, 200, logs);
  const rpcLogs2 = fs.readFileSync(rpcLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const resumeCall = rpcLogs2.findLast((r) => r.method === 'thread/resume');
  assert.equal(resumeCall.params.config?.features?.hooks, false);

  // Verify attachment upload with X-CWEB-Thread-Id gets tracked on sandbox session and inside .sandbox cwd
  const uploadRes = await fetch(`${baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      origin: baseUrl,
      cookie,
      'content-type': 'image/png',
      'X-CWEB-Workspace': encodeURIComponent(createdThread.cwd),
      'X-CWEB-Batch': 'upload-sandbox1',
      'X-CWEB-File': 'file-sandbox1',
      'X-CWEB-Filename': 'sb.png',
      'X-CWEB-Thread-Id': encodeURIComponent(sbTid1),
    },
    body: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  });
  assert.equal(uploadRes.status, 200, logs);
  const uploadedPath = (await uploadRes.json()).attachment.path;
  assert.equal(fs.existsSync(uploadedPath), true);

  // Verify DSH suppressRawMemorySpool: sandbox DSH turn omits attachDshCordisMemoryHook, ordinary thread includes it
  const ordCreate = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method: 'thread/start', params: { cwd: workspace, model: 'gpt-6-astra' } }),
  });
  assert.equal(ordCreate.status, 200, logs);
  const ordTid = (await ordCreate.json()).result.thread.id;
  const sbDshRes = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      method: 'turn/start',
      params: { threadId: sbTid1, model: 'dsh/deepseek-chat', input: [{ type: 'text', text: 'Sandbox DSH hello' }] },
    }),
  });
  assert.equal(sbDshRes.status, 200, logs);
  for (let i = 0; i < 60; i += 1) {
    if (fs.existsSync(dshCapturedFile) && fs.readFileSync(dshCapturedFile, 'utf8').trim().split('\n').length >= 1) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const ordDshRes = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      method: 'turn/start',
      params: { threadId: ordTid, model: 'dsh/deepseek-chat', input: [{ type: 'text', text: 'Ordinary DSH hello' }] },
    }),
  });
  assert.equal(ordDshRes.status, 200, logs);
  for (let i = 0; i < 60; i += 1) {
    if (fs.existsSync(dshCapturedFile) && fs.readFileSync(dshCapturedFile, 'utf8').trim().split('\n').length >= 2) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const dshLines = fs.readFileSync(dshCapturedFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(dshLines.length, 2);
  assert.doesNotMatch(dshLines[0].captured[0].code, /attachDshCordisMemoryHook/);
  assert.match(dshLines[1].captured[0].code, /attachDshCordisMemoryHook/);

  // Wait for both DSH turns to finish settling before sweep
  for (let i = 0; i < 60; i += 1) {
    const r = await fetch(`${baseUrl}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ method: 'thread/read', params: { threadId: sbTid1, includeTurns: true } }) });
    const d = await r.json();
    if (d.result.thread.status?.type === 'idle' && d.result.thread.turns?.length >= 1) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  // Write disposable scratch file inside sbTid1's .sandbox dir AND real deliverable in project workspace
  const sbScratchFile = path.join(createdThread.cwd, 'scratch-temp.sh');
  fs.writeFileSync(sbScratchFile, '#!/bin/sh\necho temp\n');
  const projectDeliverable = path.join(workspace, 'project-deliverable.md');
  fs.writeFileSync(projectDeliverable, '# Real Project Outcome\n');

  // 2) Simulate 24h idle on sbTid1 via enroll and trigger sweep -> ephemeral scratch wipe + clean .sandbox rotation
  await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'enroll',
      threadId: sbTid1,
      mode: 'ephemeral',
      cwd: createdThread.cwd,
      lastActiveAt: Date.now() - 25 * 3600 * 1000,
    }),
  });
  // Re-attach the attachment path into sandbox store (upload already did, preserve via normal touch/sweep)
  const sweepEphemeralRes = await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'sweep' }),
  });
  assert.equal(sweepEphemeralRes.status, 200, logs);
  const sweepEphemeral = await sweepEphemeralRes.json();
  assert.equal(sweepEphemeral.results.find((r) => r.threadId === sbTid1)?.action, 'cycled');
  assert.equal(sweepEphemeral.results.find((r) => r.threadId === sbTid1)?.wroteMemory, false);
  assert.equal(fs.existsSync(sbScratchFile), false, 'daily cleanup wipes temporary scratch file inside .sandbox');
  assert.equal(fs.existsSync(createdThread.cwd), false, 'daily cleanup wipes old .sandbox/sandbox-* scratch dir');
  assert.equal(fs.existsSync(projectDeliverable), true, 'daily cleanup preserves real project deliverables');
  const cycledSb1Ev = await nextMatchingEvent(events, (e) => e.type === 'sandboxSessionCycled' && e.payload?.oldThreadId === sbTid1);
  assert.notEqual(cycledSb1Ev.payload.thread.cwd, createdThread.cwd);
  assert.equal(path.dirname(cycledSb1Ev.payload.thread.cwd), path.join(convRoot, '.sandbox'));
  assert.deepEqual(fs.readdirSync(cycledSb1Ev.payload.thread.cwd), [], 'replacement .sandbox dir starts empty');
  assert.equal(llmCalls, 0, 'daily cleanup does not invoke a duplicate local summarizer');

  // 3) Cycle mode (like "User"): distill + create clean replacement preserving title/cwd/model/effort/pinned + wipe old artifacts
  const cycleStart = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method: 'thread/start', params: { cwd: workspace, model: 'gpt-6-astra' } }),
  });
  const cycleOldTid = (await cycleStart.json()).result.thread.id;
  await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method: 'thread/name/set', params: { threadId: cycleOldTid, name: 'User' } }),
  });
  await fetch(`${baseUrl}/api/model-settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ threadId: cycleOldTid, model: 'agy/gemini-4-hydrogen', effort: 'ultra', pinned: true }),
  });
  // Populate old conversation ledger + sqlite + shell snapshot + AGY/DSH dirs to assert full wipe on cycle
  const oldLedgerFile = path.join(stateDir, 'external-turns', `${cycleOldTid}.json`);
  fs.mkdirSync(path.dirname(oldLedgerFile), { recursive: true });
  fs.writeFileSync(oldLedgerFile, JSON.stringify({
    threadId: cycleOldTid,
    threadName: 'User',
    cwd: workspace,
    lastModel: 'agy/gemini-4-hydrogen',
    lastEffort: 'ultra',
    agySessionId: 'agy-cycle-old',
    dshSessionId: 'dsh-cycle-old',
    externalTurns: [{
      id: 'ext-c1',
      turnId: 'ext-c1',
      engine: 'agy',
      model: 'agy/gemini-4-hydrogen',
      status: 'completed',
      items: [
        { type: 'userMessage', content: [{ type: 'text', text: '记住 User 会话循环使用 /root 工作区。' }] },
        { type: 'agentMessage', text: '已记录 /root 工作区偏好。' },
      ],
    }],
  }));
  const snapOld = path.join(codexHome, 'shell_snapshots', `${cycleOldTid}.sh`);
  fs.mkdirSync(path.dirname(snapOld), { recursive: true });
  fs.writeFileSync(snapOld, 'echo old snapshot');
  const histDbPath = path.join(codexHome, 'thread_history_1.sqlite');
  const hdb = new DatabaseSync(histDbPath);
  hdb.exec('CREATE TABLE thread_turns (thread_id TEXT, id TEXT); INSERT INTO thread_turns VALUES (?, ?);', );
  hdb.prepare('INSERT INTO thread_turns VALUES (?, ?)').run(cycleOldTid, 't1');
  hdb.prepare('INSERT INTO thread_turns VALUES (?, ?)').run(ordTid, 't-keep');
  hdb.close();
  const agyOldBrain = path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-cycle-old');
  fs.mkdirSync(agyOldBrain, { recursive: true });
  fs.writeFileSync(path.join(agyOldBrain, 'log.txt'), 'old agy');

  await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'enroll',
      threadId: cycleOldTid,
      mode: 'cycle',
      title: 'User',
      cwd: workspace,
      lastActiveAt: Date.now() - 25 * 3600 * 1000,
    }),
  });
  // Failure after creating a replacement must retain both the old source
  // and the retry intent; the next sweep must reuse that replacement.
  const failedState = JSON.parse(fs.readFileSync(fakeStateFile, 'utf8'));
  failedState.failDelete = cycleOldTid; fs.writeFileSync(fakeStateFile, JSON.stringify(failedState));
  const failedSweep = await (await fetch(`${baseUrl}/api/sandbox-sessions`, {method:'POST',headers,body:JSON.stringify({action:'sweep'})})).json();
  assert.equal(failedSweep.results.find(row=>row.threadId===cycleOldTid)?.action,'deferred');
  const retryStore = new SandboxSessionStore(path.join(stateDir,'sandbox-sessions.json'));
  const pendingReplacement = retryStore.get(cycleOldTid).cleanup.newThreadId;
  assert.ok(pendingReplacement);
  const blockedQueue = await fetch(`${baseUrl}/api/external-queue`, {method:'POST',headers,body:JSON.stringify({threadId:cycleOldTid,text:'must retain draft, not enqueue during cleanup'})});
  assert.equal(blockedQueue.status,409);
  assert.match(JSON.stringify(await blockedQueue.json()),/SANDBOX_CLEANING/);
  const retryState=JSON.parse(fs.readFileSync(fakeStateFile,'utf8'));
  const retryNeutral=JSON.parse(fs.readFileSync(path.join(stateDir,'neutral-threads.json'),'utf8'));
  assert.ok(retryState.threads[cycleOldTid]);assert.ok(retryNeutral.threads[pendingReplacement]);
  assert.equal(Boolean(retryState.threads[pendingReplacement]),false,'external replacement is stored natively in neutral-threads.json without a Codex shell');
  delete retryState.failDelete;fs.writeFileSync(fakeStateFile,JSON.stringify(retryState));
  const beforeRetryLlm = llmCalls;
  const sweepCycleRes = await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'sweep' }),
  });
  const sweepCycle = (await sweepCycleRes.json()).results.find((r) => r.threadId === cycleOldTid);
  assert.equal(sweepCycle?.action, 'cycled');
  assert.equal(sweepCycle?.wroteMemory, false);
  const cycleNewTid = sweepCycle.newThreadId;
  assert.equal(cycleNewTid,pendingReplacement);assert.equal(llmCalls,beforeRetryLlm);
  assert.ok(cycleNewTid && cycleNewTid !== cycleOldTid);
  const cycledEv = await nextMatchingEvent(events, (e) => e.type === 'sandboxSessionCycled' && e.payload?.oldThreadId === cycleOldTid);
  assert.equal(cycledEv.payload.newThreadId, cycleNewTid);
  assert.equal(cycledEv.payload.thread.name, 'User');
  assert.equal(cycledEv.payload.thread.cwd, workspace);
  assert.equal(fs.existsSync(projectDeliverable), true, 'User cycle preserves real project deliverables untouched');
  assert.equal(cycledEv.payload.thread.pinned, true);
  assert.equal(cycledEv.payload.thread.model, 'agy/gemini-4-hydrogen');
  assert.equal(cycledEv.payload.thread.reasoningEffort, 'ultra');
  assert.equal(cycledEv.payload.thread.sandbox.mode, 'cycle');
  assert.equal(fs.existsSync(snapOld), false);
  assert.equal(fs.existsSync(oldLedgerFile), false);
  assert.equal(fs.existsSync(agyOldBrain), false);
  const hdbCheck = new DatabaseSync(histDbPath);
  assert.equal(hdbCheck.prepare('SELECT COUNT(*) AS c FROM thread_turns WHERE thread_id = ?').get(cycleOldTid).c, 1, 'gateway must leave native indexes to official thread/delete');
  assert.equal(hdbCheck.prepare('SELECT COUNT(*) AS c FROM thread_turns WHERE thread_id = ?').get(ordTid).c, 1);
  hdbCheck.close();
  const archivedHistory = await (await fetch(`${baseUrl}/api/rpc`, {method:'POST',headers,body:JSON.stringify({method:'thread/turns/list',params:{threadId:cycleNewTid,itemsView:'full',sortDirection:'asc',limit:10}})})).json();
  assert.match(JSON.stringify(archivedHistory.result.data), /已记录 \/root 工作区偏好/);
  assert.equal(Boolean(JSON.parse(fs.readFileSync(fakeStateFile,'utf8')).threads[cycleNewTid]),false,'retained text does not repopulate model context or allocate a Codex shell');

  // Backdating clean replacement cycle thread (0 turns) -> noop_clean_cycle!
  await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'enroll', threadId: cycleNewTid, mode: 'cycle', title: 'User', cwd: workspace, lastActiveAt: Date.now() - 25 * 3600 * 1000 }),
  });
  const noopRes = await (await fetch(`${baseUrl}/api/sandbox-sessions`, { method: 'POST', headers, body: JSON.stringify({ action: 'sweep' }) })).json();
  assert.equal(noopRes.results.find((r) => r.threadId === cycleNewTid)?.action, 'noop_clean_cycle');

  // 4) Manual scorched-earth delete of a sandbox session removes EVERYTHING including pending spool & external artifacts
  const sb2Res = await (await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'create', params: { model: 'gpt-6-astra' } }),
  })).json();
  const sb2 = sb2Res.result.thread;
  const sb2SpoolPending = path.join(spoolDir, 'pending', 'sb2-pending.json');
  fs.writeFileSync(sb2SpoolPending, JSON.stringify({ session_id: sb2.id, role: 'user', content: 'pending raw spool' }));
  const sb2KeepPending = path.join(spoolDir, 'pending', 'keep-other-2.json');
  fs.writeFileSync(sb2KeepPending, JSON.stringify({ session_id: ordTid, content: 'ordinary keep' }));
  const sb2Snap = path.join(codexHome, 'shell_snapshots', `${sb2.id}.sh`);
  fs.writeFileSync(sb2Snap, 'snap');
  fs.writeFileSync(path.join(stateDir, 'external-turns', `${sb2.id}.json`), JSON.stringify({
    threadId: sb2.id,
    agySessionId: 'agy-manual-del',
    dshSessionId: 'dsh-manual-del',
    externalTurns: [{ id: 'turn-m1', turnId: 'turn-m1', engine: 'dsh', sessionId: 'dsh-manual-del', items: [] }],
  }));
  const sb2ExtImg = path.join(stateDir, 'external-images', 'turn-m1-img.png');
  fs.mkdirSync(path.dirname(sb2ExtImg), { recursive: true });
  fs.writeFileSync(sb2ExtImg, 'png');
  const sb2AgyDir = path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-manual-del');
  fs.mkdirSync(sb2AgyDir, { recursive: true });
  fs.writeFileSync(path.join(sb2AgyDir, 'a.txt'), 'agy');

  const delRes = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method: 'thread/delete', params: { threadId: sb2.id } }),
  });
  assert.equal(delRes.status, 200, logs);
  await nextMatchingEvent(events, (e) => e.type === 'sandboxSessionPurged' && e.payload?.threadId === sb2.id && e.payload?.manual === true);
  assert.equal(fs.existsSync(sb2.cwd), false);
  assert.equal(fs.existsSync(sb2SpoolPending), false);
  assert.equal(fs.existsSync(sb2KeepPending), true);
  assert.equal(fs.existsSync(sb2Snap), false);
  assert.equal(fs.existsSync(sb2ExtImg), false);
  assert.equal(fs.existsSync(sb2AgyDir), false);
  const sessionsAfter = await (await fetch(`${baseUrl}/api/sandbox-sessions`, { headers: { cookie } })).json();
  assert.equal(Object.hasOwn(sessionsAfter.sessions, sb2.id), false);
});

test('runCodexWebLifecycleMaintenance cleans online caches, sqlite logs, SummaryGate-protected orphans, and old ledger items', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-lifecycle-gc-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const nowMs = Date.now();
  const oldTimeSec = (nowMs / 1000) - 20 * 86400;
  const oldDate = new Date(oldTimeSec * 1000);
  const recentSec = (nowMs / 1000) - 3600;

  const stateDir = path.join(base, 'state');
  const codexHome = path.join(base, 'codex');
  const geminiHome = path.join(base, 'gemini');
  const dshHome = path.join(base, 'dsh');
  const ledgerDir = path.join(stateDir, 'external-turns');
  const histCacheDir = path.join(stateDir, 'history-assets', 'a'.repeat(24));
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(histCacheDir, { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'sessions', 'ns1', 'dsh-orphan-1'), { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'sessions', 'ns1', 'dsh-live-1'), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-orphan-1'), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-live-1'), { recursive: true });

  // Cache files & old patch
  const stalePng = path.join(histCacheDir, `${'b'.repeat(64)}.png`);
  fs.writeFileSync(stalePng, 'cached');
  fs.utimesSync(stalePng, oldDate, oldDate);

  const stalePatch = path.join(dshHome, 'patches', 'old.mjs');
  fs.writeFileSync(stalePatch, 'patch');
  fs.utimesSync(stalePatch, oldDate, oldDate);

  // logs_2.sqlite old rows pruned while fresh rows kept
  const logsDbPath = path.join(codexHome, 'logs_2.sqlite');
  fs.mkdirSync(codexHome, { recursive: true });
  const ldb = new DatabaseSync(logsDbPath);
  ldb.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, feedback_log_body TEXT)');
  ldb.prepare('INSERT INTO logs (ts, feedback_log_body) VALUES (?, ?)').run(Math.floor(oldTimeSec), 'old log');
  ldb.prepare('INSERT INTO logs (ts, feedback_log_body) VALUES (?, ?)').run(Math.floor(recentSec), 'fresh log');
  ldb.close();

  // Ledger slimming: >14d turn tool output & inline image trimmed, recent turn untouched, references live AGY/DSH sessions
  const liveLedgerPath = path.join(ledgerDir, 'tid-live.json');
  const bigOutput = 'START-' + 'X'.repeat(8000) + '-END';
  const bigImg = `data:image/png;base64,${'A'.repeat(20_000)}`;
  const turns = [];
  for (let i = 0; i < 22; i += 1) {
    const old = i === 0;
    turns.push({
      id: `turn-${i}`,
      turnId: `turn-${i}`,
      engine: 'agy',
      status: 'completed',
      completedAt: Math.floor((old ? oldTimeSec : recentSec) * 1000),
      items: [
        { type: 'userMessage', content: [{ type: 'text', text: `Question ${i}` }, ...(old ? [{ type: 'image', url: bigImg }] : [])] },
        ...(old ? [{ type: 'commandExecution', aggregatedOutput: bigOutput }] : []),
        { type: 'agentMessage', text: `Answer ${i}` },
      ],
    });
  }
  fs.writeFileSync(liveLedgerPath, JSON.stringify({
    threadId: 'tid-live',
    agySessionId: 'agy-live-1',
    dshSessionId: 'dsh-live-1',
    externalTurns: turns,
  }));
  fs.utimesSync(liveLedgerPath, oldDate, oldDate);

  // Orphan session files older than cutoff
  const agyOrphanFile = path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-orphan-1', 'trace.txt');
  fs.writeFileSync(agyOrphanFile, 'orphan');
  fs.utimesSync(agyOrphanFile, oldDate, oldDate);
  fs.utimesSync(path.dirname(agyOrphanFile), oldDate, oldDate);

  const dshOrphanFile = path.join(dshHome, 'sessions', 'ns1', 'dsh-orphan-1', 'events.jsonl');
  fs.writeFileSync(dshOrphanFile, 'orphan');
  fs.utimesSync(dshOrphanFile, oldDate, oldDate);
  fs.utimesSync(path.dirname(dshOrphanFile), oldDate, oldDate);


  // SummaryGate blocked -> orphans must be preserved!
  const missingGatePath = path.join(base, 'missing-summary-state.json');
  const blockedRes = await runCodexWebLifecycleMaintenance({
    stateDir,
    codexHomes: [codexHome],
    geminiHomes: [geminiHome],
    dshHomes: [dshHome],
    summaryStatePath: missingGatePath,
    nowMs,
  });
  assert.ok(blockedRes.deferred.includes('orphan_gc:summary_state_unavailable'));
  assert.equal(blockedRes.sqliteLogsDeleted, 1);
  assert.equal(fs.existsSync(stalePng), false);
  assert.equal(fs.existsSync(stalePatch), false);
  assert.equal(fs.existsSync(path.dirname(agyOrphanFile)), true);

  // SummaryGate satisfied -> orphans removed while referenced live sessions stay intact
  const completedDay = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(oldDate);
  const validGatePath = path.join(base, 'valid-summary-state.json');
  fs.writeFileSync(validGatePath, JSON.stringify({
    completed: Object.fromEntries(['antigravity:agy-orphan-1','dsh:dsh-orphan-1'].map(id=>[`${completedDay}:${id}`,{completed_at:new Date().toISOString()}])),
  }));
  const fullRes = await runCodexWebLifecycleMaintenance({
    stateDir,
    codexHomes: [codexHome],
    geminiHomes: [geminiHome],
    dshHomes: [dshHome],
    summaryStatePath: validGatePath,
    nowMs,
  });
  assert.equal(fullRes.orphanBrainRemoved, 1);
  assert.equal(fullRes.orphanDshRemoved, 1);
  assert.equal(fullRes.ledgerFilesSlimmed, 0, `blockedRes=${JSON.stringify(blockedRes)} fullRes=${JSON.stringify(fullRes)}`);

  assert.equal(fs.existsSync(path.dirname(agyOrphanFile)), false);
  assert.equal(fs.existsSync(path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-live-1')), true);
  assert.equal(fs.existsSync(path.dirname(dshOrphanFile)), false);
  assert.equal(fs.existsSync(path.join(dshHome, 'sessions', 'ns1', 'dsh-live-1')), true);

  const ldbAfter = new DatabaseSync(logsDbPath);
  assert.equal(ldbAfter.prepare('SELECT COUNT(*) AS c FROM logs').get().c, 1);
  ldbAfter.close();

  const slimmedDoc = JSON.parse(fs.readFileSync(liveLedgerPath, 'utf8'));
  assert.deepEqual(slimmedDoc.externalTurns, turns, 'ordinary history is not a disposable cache');
  assert.equal(slimmedDoc.externalTurns[0].items[1].aggregatedOutput, bigOutput);
  assert.equal(slimmedDoc.externalTurns[0].items[2].text, 'Answer 0');

  // Verify utility unit checks too
  assert.equal(SummaryGate.load(validGatePath).enabled, true);
  const tr = truncateToolString('A'.repeat(6000), 1024, 128);
  assert.equal(tr.changed, true);
  assert.equal(slimTurnItemDict({ type: 'userMessage', text: 'prose stays' }).changed, false);

  // HistoryAssets.removeLocalImage cleans local-<sha>.json reference and content-addressed asset
  const ha = new HistoryAssets(path.join(stateDir, 'history-assets'));
  const imgFile = path.join(base, 'local-pic.png');
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  fs.writeFileSync(imgFile, pngBytes);
  const regName = await ha.registerLocalImage(imgFile, pngBytes);
  assert.ok(typeof regName === 'string' && regName.endsWith('.png'));
  assert.ok(await ha.read(regName));
  assert.equal(await ha.removeLocalImage(imgFile), true);
  assert.equal(await ha.read(regName), null);
});

test('runCodexWebLifecycleMaintenance scans collection additionalStateDirs, protects collection-referenced engines, and cleans 30d .codex/cache safely', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-lifecycle-col-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const nowMs = Date.now();
  const nowSec = nowMs / 1000;
  const old20Date = new Date((nowSec - 20 * 86400) * 1000);
  const old35Date = new Date((nowSec - 35 * 86400) * 1000);
  const old5Date = new Date((nowSec - 5 * 86400) * 1000);
  const old3hDate = new Date((nowSec - 3 * 3600) * 1000);
  const fresh1hDate = new Date((nowSec - 3600) * 1000);

  const hostState = path.join(base, 'host-state');
  const colState = path.join(base, 'collection', '.gateway');
  const codexHome = path.join(base, 'codex-home');
  const geminiHome = path.join(base, 'gemini-home');
  const dshHome = path.join(base, 'dsh-home');
  fs.mkdirSync(path.join(hostState, 'external-turns'), { recursive: true });
  fs.mkdirSync(path.join(colState, 'external-turns'), { recursive: true });
  fs.mkdirSync(path.join(colState, 'external-images'), { recursive: true });
  fs.mkdirSync(path.join(colState, 'history-assets', 'b'.repeat(24)), { recursive: true });

  // Collection ledger references sessions that live in host homes
  fs.writeFileSync(path.join(colState, 'external-turns', 'col-tid-1.json'), JSON.stringify({
    threadId: 'col-tid-1',
    agySessionId: 'agy-col-live',
    dshSessionId: 'dsh-col-live',
    externalTurns: [{ id: 'ct1', engine: 'agy', sessionId: 'agy-col-live', status: 'completed', items: [] }],
  }));

  // Disposable caches inside collection .gateway
  const colTmpLedger = path.join(colState, 'external-turns', 'col-tid-1.json.99.tmp1.tmp');
  fs.writeFileSync(colTmpLedger, 'stale tmp');
  fs.utimesSync(colTmpLedger, old3hDate, old3hDate);

  const colOldExtImg = path.join(colState, 'external-images', 'old.png');
  fs.writeFileSync(colOldExtImg, 'extimg');
  fs.utimesSync(colOldExtImg, old20Date, old20Date);

  const colOldHistAsset = path.join(colState, 'history-assets', 'b'.repeat(24), `${'c'.repeat(64)}.png`);
  fs.writeFileSync(colOldHistAsset, 'hist');
  fs.utimesSync(colOldHistAsset, old20Date, old20Date);

  // Referenced collection engine dirs vs true orphan engine dirs
  const makeAgy = (sid) => {
    const d = path.join(geminiHome, 'antigravity-cli', 'brain', sid);
    fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, 'trace.txt');
    fs.writeFileSync(f, 'x');
    fs.utimesSync(f, old20Date, old20Date);
    fs.utimesSync(d, old20Date, old20Date);
    return d;
  };
  const makeDsh = (sid) => {
    const d = path.join(dshHome, 'sessions', 'ns', sid);
    fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, 'events.jsonl');
    fs.writeFileSync(f, '{}');
    fs.utimesSync(f, old20Date, old20Date);
    fs.utimesSync(d, old20Date, old20Date);
    return d;
  };
  const agyColLiveDir = makeAgy('agy-col-live');
  const agyOrphanDir = makeAgy('agy-true-orphan');
  const dshColLiveDir = makeDsh('dsh-col-live');
  const dshOrphanDir = makeDsh('dsh-true-orphan');

  // General .codex/cache 30d mtime + atime retention tests
  const cacheRoot = path.join(codexHome, 'cache');
  const agedSubDir = path.join(cacheRoot, 'sub', 'aged');
  const agedCacheFile = path.join(agedSubDir, 'old.bin');
  const freshAtimeDir = path.join(cacheRoot, 'fresh-atime');
  const freshAtimeFile = path.join(freshAtimeDir, 'read-recently.bin');
  const lockDir = path.join(cacheRoot, 'locked');
  const lockFile = path.join(lockDir, 'keep.lock');
  const linkedDir = path.join(cacheRoot, 'linked');
  const linkedInside = path.join(linkedDir, 'hardlink.bin');
  const linkedOutside = path.join(base, 'linked-outside.bin');
  const emptyOldDir = path.join(cacheRoot, 'empty-old');
  const emptyNewDir = path.join(cacheRoot, 'empty-new');
  const pluginCatDir = path.join(cacheRoot, 'remote_plugin_catalog');
  const pluginCatOld = path.join(pluginCatDir, 'catalog.json');
  for (const d of [agedSubDir, freshAtimeDir, lockDir, linkedDir, emptyOldDir, emptyNewDir, pluginCatDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(agedCacheFile, 'expired-35d');
  fs.utimesSync(agedCacheFile, old35Date, old35Date);
  fs.utimesSync(agedSubDir, old35Date, old35Date);
  fs.utimesSync(path.dirname(agedSubDir), old35Date, old35Date);
  fs.utimesSync(emptyOldDir, old35Date, old35Date);

  fs.writeFileSync(freshAtimeFile, 'read-recently');
  fs.utimesSync(freshAtimeFile, fresh1hDate, old35Date);

  fs.writeFileSync(lockFile, 'locked');
  fs.utimesSync(lockFile, old35Date, old35Date);

  fs.writeFileSync(linkedInside, 'hardlink');
  fs.linkSync(linkedInside, linkedOutside);
  fs.utimesSync(linkedInside, old35Date, old35Date);

  fs.writeFileSync(pluginCatOld, '{}');
  fs.utimesSync(pluginCatOld, old5Date, old5Date);

  const completedDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(old20Date);
  const validGatePath = path.join(base, 'summary-state.json');
  fs.writeFileSync(validGatePath, JSON.stringify({
    completed: Object.fromEntries([
      'antigravity:agy-col-live', 'antigravity:agy-true-orphan',
      'dsh:dsh-col-live', 'dsh:dsh-true-orphan',
    ].map((id) => [`${completedDay}:${id}`, { completed_at: new Date().toISOString() }])),
  }));

  // 1) Incomplete reference graph -> dry-run / incomplete defers orphan GC, while Phase 1 dryRun does not double count catalog
  const dryIncomplete = await runCodexWebLifecycleMaintenance({
    stateDir: hostState,
    additionalStateDirs: [colState],
    codexHomes: [codexHome],
    geminiHomes: [geminiHome],
    dshHomes: [dshHome],
    summaryStatePath: validGatePath,
    referenceGraphComplete: false,
    dryRun: true,
    nowMs,
  });
  assert.ok(dryIncomplete.deferred.includes('orphan_gc:incomplete_reference_graph'));
  assert.equal(dryIncomplete.historyCacheRemoved, 3, '1 collection history-asset + 1 remote_plugin_catalog + 1 aged cache file without double counting');
  assert.equal(dryIncomplete.ephemeralRemoved, 2, '1 collection ledger tmp + 1 collection external-image');
  assert.equal(fs.existsSync(agedCacheFile), true);
  assert.equal(fs.existsSync(agyOrphanDir), true);

  // 2) Complete reference graph + apply -> cleans collection caches, 30d .codex/cache, true orphans; keeps collection-referenced sessions
  const applied = await runCodexWebLifecycleMaintenance({
    stateDir: hostState,
    additionalStateDirs: [colState],
    codexHomes: [codexHome],
    geminiHomes: [geminiHome],
    dshHomes: [dshHome],
    summaryStatePath: validGatePath,
    referenceGraphComplete: true,
    dryRun: false,
    nowMs,
  });
  assert.equal(applied.scopesScanned, 2);
  assert.equal(applied.orphanBrainRemoved, 1);
  assert.equal(applied.orphanDshRemoved, 1);

  assert.equal(fs.existsSync(colTmpLedger), false);
  assert.equal(fs.existsSync(colOldExtImg), false);
  assert.equal(fs.existsSync(colOldHistAsset), false);

  assert.equal(fs.existsSync(agyColLiveDir), true, 'AGY session referenced only in collection ledger must be kept');
  assert.equal(fs.existsSync(dshColLiveDir), true, 'DSH session referenced only in collection ledger must be kept');
  assert.equal(fs.existsSync(agyOrphanDir), false);
  assert.equal(fs.existsSync(dshOrphanDir), false);

  assert.equal(fs.existsSync(agedCacheFile), false);
  assert.equal(fs.existsSync(emptyOldDir), false, 'already-empty aged subdir inside .codex/cache pruned');
  assert.equal(fs.existsSync(emptyNewDir), true, 'fresh empty subdir inside .codex/cache kept');
  assert.equal(fs.existsSync(cacheRoot), true, '.codex/cache root itself preserved');
  assert.equal(fs.existsSync(freshAtimeFile), true, 'recently read .codex/cache file kept by atime check');
  assert.equal(fs.existsSync(lockFile), true, '.lock file in .codex/cache kept');
  assert.equal(fs.existsSync(linkedInside), true, 'hardlinked file in .codex/cache kept');
  assert.equal(fs.existsSync(pluginCatOld), false);
});

test('thread/list restores 0-turn cycle and ephemeral sandbox sessions when official Codex omits them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-sandbox-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDir = path.join(dir, 'state');
  const convRoot = path.join(dir, 'conversations');
  const workspace = path.join(dir, 'workspace');
  const codexHome = path.join(dir, 'codex-home');
  const geminiHome = path.join(dir, 'gemini-home');
  const dshHome = path.join(dir, 'dsh-home');
  for (const p of [stateDir, convRoot, workspace, codexHome, geminiHome, dshHome]) {
    fs.mkdirSync(p, { recursive: true });
  }
  const rpcLogFile = path.join(dir, 'codex-rpc.jsonl');
  const fakeStateFile = path.join(dir, 'codex-state.json');
  const fakeCodex = fakeSandboxCodex(dir, { stateFile: fakeStateFile, rpcLogFile, omitZeroTurnThreads: true });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = 'sandbox-list-secret';
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: dir,
      CODEX_HOME: codexHome,
      CWEB_GEMINI_HOME: geminiHome,
      CWEB_DSH_HOME: dshHome,
      CWEB_CODEX_BIN: fakeCodex,
      CWEB_STATE_DIR: stateDir,
      CWEB_COLLECTION_ROOT: path.join(dir, 'collections'),
      CWEB_WORKSPACE: workspace,
      CWEB_CONVERSATION_ROOT: convRoot,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '1',
      CWEB_TOKEN: token,
      CWEB_MCP_APPS: '0',
      CWEB_SHARED_MCP: '0',
      CWEB_SANDBOX_IDLE_MS: String(24 * 3600 * 1000),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  });
  await waitReady(baseUrl, child);

  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200, logs);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const headers = { 'content-type': 'application/json', origin: baseUrl, cookie };
  const rpc = async (method, params = {}) => {
    const res = await fetch(`${baseUrl}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, params }) });
    const body = await res.json();
    assert.equal(res.status, 200, `${method}: ${JSON.stringify(body)} | ${logs}`);
    return body.result;
  };

  // Ordinary thread with 1 turn (appears natively) vs ordinary 0-turn thread (stays omitted).
  const activeOrd = (await rpc('thread/start', { cwd: workspace, model: 'gpt-6-astra' })).thread.id;
  await rpc('thread/name/set', { threadId: activeOrd, name: 'Active Work' });
  await rpc('turn/start', { threadId: activeOrd, input: [{ type: 'text', text: 'hello' }] });
  const emptyOrd = (await rpc('thread/start', { cwd: workspace, model: 'gpt-6-astra' })).thread.id;
  await rpc('thread/name/set', { threadId: emptyOrd, name: 'Unused Draft' });

  // Fresh 0-turn ephemeral sandbox should stay listed across reloads.
  const sbCreate = await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'create', params: { model: 'gpt-6-astra' } }),
  });
  assert.equal(sbCreate.status, 200, logs);
  const sbEphId = (await sbCreate.json()).result.thread.id;

  // Cycle sandbox ("User", pinned, external model) rotated from old turns.
  const cycleOldId = (await rpc('thread/start', { cwd: workspace, model: 'agy/gemini-4-hydrogen' })).thread.id;
  await rpc('thread/name/set', { threadId: cycleOldId, name: 'User' });
  await fetch(`${baseUrl}/api/model-settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ threadId: cycleOldId, model: 'agy/gemini-4-hydrogen', effort: 'ultra', pinned: true }),
  });
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'external-turns', `${cycleOldId}.json`), JSON.stringify({
    threadId: cycleOldId,
    threadName: 'User',
    cwd: workspace,
    lastModel: 'agy/gemini-4-hydrogen',
    lastEffort: 'ultra',
    externalTurns: [{
      id: 'ext-list-1',
      turnId: 'ext-list-1',
      engine: 'agy',
      model: 'agy/gemini-4-hydrogen',
      status: 'completed',
      startedAt: Math.floor(Date.now() / 1000) - 60,
      completedAt: Math.floor(Date.now() / 1000) - 55,
      items: [
        { type: 'userMessage', content: [{ type: 'text', text: 'remember /root preference' }] },
        { type: 'agentMessage', text: 'noted' },
      ],
    }],
  }));
  await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'enroll',
      threadId: cycleOldId,
      mode: 'cycle',
      title: 'User',
      cwd: workspace,
      lastActiveAt: Date.now() - 25 * 3600 * 1000,
    }),
  });
  const sweepRes = await fetch(`${baseUrl}/api/sandbox-sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'sweep' }),
  });
  const sweepJson = await sweepRes.json();
  const cycledCycle = sweepJson.results.find((r) => r.threadId === cycleOldId);
  assert.equal(cycledCycle?.action, 'cycled');
  const cycleNewId = cycledCycle.newThreadId;
  assert.ok(cycleNewId && cycleNewId !== cycleOldId);

  // Simulate page reload querying thread/list: cycled 0-turn User sits pinned at top,
  // fresh 0-turn ephemeral sandbox stays visible, empty ordinary draft stays omitted.
  const listed = await rpc('thread/list', { limit: 100, archived: false, sortKey: 'updated_at', sortDirection: 'desc' });
  const ids = listed.data.map((row) => row.id);
  assert.equal(ids.includes(activeOrd), true);
  assert.equal(ids.includes(emptyOrd), false);
  assert.equal(ids.includes(sbEphId), true);
  assert.equal(ids.includes(cycleNewId), true);
  assert.equal(ids.includes(cycleOldId), false);
  assert.equal(listed.data[0].id, cycleNewId, 'pinned cycle session sorts to top');
  assert.equal(listed.data[0].name, 'User');
  assert.equal(listed.data[0].pinned, true);
  assert.equal(listed.data[0].sandbox?.mode, 'cycle');
  assert.equal(listed.data[0].model, 'agy/gemini-4-hydrogen');
  assert.equal(listed.data[0].reasoningEffort, 'ultra');

  // Archived turns remain accessible via thread/turns/list on the new cycled thread ID.
  const turnsRes = await rpc('thread/turns/list', { threadId: cycleNewId, limit: 20 });
  assert.equal(turnsRes.data.length, 1);
  assert.match(turnsRes.data[0].id, /^sb-[0-9a-f]+$/);
  assert.match(JSON.stringify(turnsRes.data[0]), /remember \/root preference/);

  // Archived partition, searchTerm filter, and cursor pagination behave consistently.
  const archivedList = await rpc('thread/list', { limit: 100, archived: true });
  assert.equal(archivedList.data.some((row) => row.id === cycleNewId || row.id === sbEphId), false);
  const page2 = await rpc('thread/list', { limit: 100, archived: false, cursor: 'page-2' });
  assert.equal(page2.data.length, 0);
  const filtered = await rpc('thread/list', { limit: 100, archived: false, searchTerm: 'User' });
  assert.deepEqual(filtered.data.map((row) => row.id), [cycleNewId]);
  const cwdSearch = await rpc('thread/list', { searchTerm: workspace });
  assert.equal(cwdSearch.data.length, 0);
  // An external-only turn is visible in the sidebar, but must respect native list scopes too.
  fs.writeFileSync(path.join(stateDir, 'external-turns', emptyOrd + '.json'), JSON.stringify({
    threadId: emptyOrd, threadName: 'External draft', cwd: workspace, createdAt: 1,
    externalTurns: [{ id: 'external-only', engine: 'agy', status: 'completed', startedAt: 1, completedAt: 2, items: [] }],
  }));
  assert.ok((await rpc('thread/list')).data.some(row => row.id === emptyOrd));
  const emptySelection = await rpc('thread/list', { includedThreadIds: [] });
  assert.deepEqual(emptySelection.data, []);
  assert.equal(emptySelection.nextCursor, null);
  const unrelated = await rpc('thread/list', { includedThreadIds: [emptyOrd] });
  assert.deepEqual(unrelated.data, []);
  for (const scope of [{ currentAccountOnly: true }, { projectId: null }, { includedThreadIds: [activeOrd] }]) {
    const scopedList = await rpc('thread/list', scope);
    assert.deepEqual(scopedList.data.map((row) => row.id), [activeOrd]);
  }
});
