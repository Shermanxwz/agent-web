import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CWEB_HANDOFF_END,
  CWEB_HANDOFF_START,
  ExternalAgentBridge,
  mergeChronologicalTurns,
  dehydrateCompactedExternalTurns,
  parseAgyModelsCliOutput,
  stripHandoffBlocks,
  stripHandoffFromTurn,
} from '../src/external-agent-bridge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeBin = process.execPath;

function freePort() {
  const tryPort = (attempt) => new Promise((resolve, reject) => {
    const port = 15_000 + Math.floor(Math.random() * 20_000);
    const server = net.createServer();
    server.once('error', (error) => (attempt < 20 ? resolve(tryPort(attempt + 1)) : reject(error)));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });
  return tryPort(0);
}

function makeFakeClis(dir) {
  const agyPath = path.join(dir, 'agy');
  const logFile = path.join(dir, 'cli-invocations.jsonl');

  fs.writeFileSync(agyPath, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === 'login') process.exit(2);
if (args.includes('--version')) { console.log('1.5.0'); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-4-argon\\tGemini 4 Argon\\nclaude-sonnet-5-5-high\\tClaude Sonnet 5.5'); process.exit(0); }
if (args[0] === 'usage' || args.includes('/credits')) { console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [], remaining_credits: 0 } } })); process.exit(0); }
if (args[0] === 'acp' && args.includes('--login')) {
  console.log('Open this link in a browser to log in with Google:');
  console.log('  https://accounts.google.com/o/oauth2/auth?client_id=test-agy&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=teststate');
  console.log('Then paste the authorization code, or the full URL of the page you land on, and press Enter:');
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', (line) => {
    const trimmed = String(line || '').trim();
    if (trimmed.includes('code=') || trimmed.startsWith('4/')) {
      const geminiHome = process.env.CWEB_GEMINI_HOME || path.join(process.env.HOME || '/tmp', '.gemini');
      const tokenDir = path.join(geminiHome, 'antigravity-cli');
      fs.mkdirSync(tokenDir, { recursive: true });
      fs.writeFileSync(path.join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'agy-oauth-ok', code: trimmed }));
      console.log('Authentication successful.');
      process.exit(0);
    } else {
      console.error('Invalid authorization code.');
      process.exit(1);
    }
  });
  return;
}
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-argon';
const effortIdx = args.indexOf('--effort');
const effort = effortIdx >= 0 ? args[effortIdx + 1] : 'high';
const convIdx = args.indexOf('--conversation');
const conv = convIdx >= 0 ? args[convIdx + 1] : null;
const settingsIdx = args.indexOf('--settings');
const settings = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
const skipPerms = args.includes('--dangerously-skip-permissions');
const prompt = args[args.length - 1] || '';

fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ engine: 'agy', model, effort, conv, settings, skipPerms, prompt, cwd: process.cwd() }) + '\\n');

if (prompt.includes('SLOW_INTERRUPT_TEST') && !prompt.includes('STEER_REDIRECT_NOW')) {
  console.log(JSON.stringify({ type: 'init', conversation_id: 'agy-conv-interrupt' }));
  console.log(JSON.stringify({ type: 'step_update', step_type: 'thinking', thinking_delta: 'Thinking slowly...' }));
  setTimeout(() => process.exit(0), 30000);
  return;
}
if (prompt.includes('DELAYED_QUEUE_TURN_1')) {
  const sessionId = conv || 'agy-session-101';
  console.log(JSON.stringify({ type: 'init', conversation_id: sessionId }));
  console.log(JSON.stringify({ type: 'step_update', step_type: 'thinking', thinking_delta: 'Running delayed turn 1...' }));
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'result', conversation_id: sessionId, output: 'Completed delayed turn 1' }));
    process.exit(0);
  }, 350);
  return;
}

const sessionId = conv || 'agy-session-101';
console.log(JSON.stringify({ type: 'init', conversation_id: sessionId }));
console.log(JSON.stringify({ type: 'step_update', step_type: 'thinking', thinking_delta: 'Analyzing with ' + model }));
console.log(JSON.stringify({
  type: 'step_update',
  step_index: 1,
  state: 'STATE_DONE',
  run_command: { command_line: 'echo agy-tool', output: 'agy-tool-ok\\n', exit_code: 0 }
}));
console.log(JSON.stringify({
  type: 'step_update',
  plan: [{ step: 'Verify workspace', status: 'completed' }],
  explanation: 'Plan updated by Antigravity'
}));
console.log(JSON.stringify({ type: 'step_update', text_delta: 'Reply from ' + model + ': ' }));
console.log(JSON.stringify({ type: 'step_update', text_delta: 'processed prompt [' + prompt.split('\\n').pop() + ']' }));
console.log(JSON.stringify({ type: 'result', conversation_id: sessionId, output: 'Reply from ' + model + ': processed prompt [' + prompt.split('\\n').pop() + ']' }));
`, { mode: 0o755 });

  return { agyPath, logFile };
}

function makeFakeMultiEngineCodex(dir) {
  const file = path.join(dir, 'codex');
  const codexLog = path.join(dir, 'codex-invocations.jsonl');
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.162.1-multi-engine-test'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const request = (method, ref) => ({ title: method, properties: { id: {}, method: { enum: [method] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const req = {
    definitions: {
      InitializeParams: { type: 'object', properties: { clientInfo: { type: 'object' } } },
      ModelListParams: { type: 'object', properties: { cursor: { type: ['string', 'null'] } } },
      ThreadStartParams: { type: 'object', properties: { cwd: { type: 'string' }, model: { type: 'string' }, approvalPolicy: { type: 'string' }, sandbox: { type: 'string' } } },
      ThreadReadParams: { type: 'object', properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } }, required: ['threadId'] },
      ThreadListParams: { type: 'object', properties: { limit: { type: 'integer' } } },
      ThreadTurnsListParams: { type: 'object', properties: { threadId: { type: 'string' }, cursor: { type: ['string', 'null'] }, limit: { type: 'integer' }, sortDirection: { type: 'string' }, itemsView: { type: 'string' } }, required: ['threadId'] },
      ThreadItemsListParams: { type: 'object', properties: { threadId: { type: 'string' }, turnId: { type: 'string' }, cursor: {}, limit: { type: 'integer' }, sortDirection: { type: 'string' } }, required: ['threadId'] },
      ThreadSearchOccurrencesParams: { type: 'object', properties: { threadId: { type: 'string' }, searchTerm: { type: 'string' }, cursor: { type: ['string', 'null'] }, limit: { type: 'integer' } }, required: ['threadId', 'searchTerm'] },
      ThreadCompactStartParams: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] },
      ThreadForkParams: {type:'object',properties:{threadId:{type:'string'},lastTurnId:{type:'string'}},required:['threadId']},
      ThreadRevertParams: {type:'object',properties:{threadId:{type:'string'},beforeTurnId:{type:'string'}},required:['threadId']},
      ThreadSettingsUpdateParams: {type:'object',properties:{threadId:{type:'string'},collaborationMode:{}},required:['threadId']},
      ThreadDeleteParams: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] },
      ReviewStartParams: { type: 'object', properties: { threadId: { type: 'string' }, delivery: { type: 'string' }, target: { type: 'object' } }, required: ['threadId'] },
      TurnStartParams: { type: 'object', properties: { threadId: { type: 'string' }, input: { type: 'array' }, model: { type: 'string' }, effort: { type: 'string' }, clientUserMessageId: { type: ['string', 'null'] }, approvalPolicy: { type: 'string' }, sandboxPolicy: { type: 'object' } }, required: ['threadId', 'input'] },
      TurnSteerParams: {type:'object',properties:{threadId:{type:'string'},expectedTurnId:{type:'string'},input:{type:'array'},clientUserMessageId:{type:'string'}},required:['threadId','input','expectedTurnId']},
      TurnInterruptParams: { type: 'object', properties: { threadId: { type: 'string' }, turnId: { type: 'string' } }, required: ['threadId', 'turnId'] },
      McpServerStatusListParams: { type: 'object', properties: {} },
      McpServerResourceReadParams: { type: 'object', properties: {} },
      McpServerToolCallParams: { type: 'object', properties: {} },
    },
    oneOf: [
      request('initialize', 'InitializeParams'),
      request('model/list', 'ModelListParams'),
      request('thread/start', 'ThreadStartParams'),
      request('thread/read', 'ThreadReadParams'),
      request('thread/list', 'ThreadListParams'),
      request('thread/turns/list', 'ThreadTurnsListParams'),
      request('thread/items/list', 'ThreadItemsListParams'),
      request('thread/searchOccurrences', 'ThreadSearchOccurrencesParams'),
      request('thread/compact/start', 'ThreadCompactStartParams'),
      request('thread/delete', 'ThreadDeleteParams'),
      request('thread/fork', 'ThreadForkParams'),
      request('thread/revert', 'ThreadRevertParams'),
      request('thread/settings/update', 'ThreadSettingsUpdateParams'),
      request('review/start', 'ReviewStartParams'),
      request('turn/start', 'TurnStartParams'),
      request('turn/interrupt', 'TurnInterruptParams'),
      request('turn/steer', 'TurnSteerParams'),
      request('mcpServerStatus/list', 'McpServerStatusListParams'),
      request('mcpServer/resource/read', 'McpServerResourceReadParams'),
      request('mcpServer/tool/call', 'McpServerToolCallParams'),
    ],
  };
  const empty = { definitions: {}, oneOf: [] };
  const snote = {
    definitions: {},
    oneOf: [
      { title: 'Turn/started', properties: { method: { enum: ['turn/started'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Turn/completed', properties: { method: { enum: ['turn/completed'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Turn/plan/updated', properties: { method: { enum: ['turn/plan/updated'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Thread/compacted', properties: { method: { enum: ['thread/compacted'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Thread/tokenUsage/updated', properties: { method: { enum: ['thread/tokenUsage/updated'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Item/started', properties: { method: { enum: ['item/started'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Item/completed', properties: { method: { enum: ['item/completed'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Item/agentMessage/delta', properties: { method: { enum: ['item/agentMessage/delta'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Item/reasoning/summaryTextDelta', properties: { method: { enum: ['item/reasoning/summaryTextDelta'] }, params: { type: 'object' } }, required: ['method', 'params'] },
      { title: 'Item/commandExecution/outputDelta', properties: { method: { enum: ['item/commandExecution/outputDelta'] }, params: { type: 'object' } }, required: ['method', 'params'] },
    ],
  };
  for (const [name, data] of [['ClientRequest.json', req], ['ClientNotification.json', empty], ['ServerRequest.json', empty], ['ServerNotification.json', snote]]) {
    fs.writeFileSync(path.join(out, name), JSON.stringify(data));
  }
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const methods = ['initialize', 'model/list', 'thread/start', 'thread/read', 'thread/list', 'thread/turns/list', 'thread/items/list', 'thread/searchOccurrences', 'thread/compact/start', 'thread/delete', 'thread/fork', 'thread/revert', 'thread/settings/update', 'review/start', 'turn/start', 'turn/steer', 'turn/interrupt', 'mcpServerStatus/list', 'mcpServer/resource/read', 'mcpServer/tool/call'];
  fs.writeFileSync(path.join(out, 'ClientRequest.ts'), 'export type ClientRequest = ' + methods.map(m => '{ "method": "' + m + '" }').join(' | ') + ';');
  for (const name of ['ClientNotification.ts', 'ServerRequest.ts']) fs.writeFileSync(path.join(out, name), 'export type Empty = never;');
  const snotes = ['turn/started', 'turn/completed', 'turn/plan/updated', 'thread/compacted', 'thread/tokenUsage/updated', 'item/started', 'item/completed', 'item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'item/commandExecution/outputDelta'];
  fs.writeFileSync(path.join(out, 'ServerNotification.ts'), 'export type ServerNotification = ' + snotes.map(m => '{ "method": "' + m + '" }').join(' | ') + ';');
  process.exit(0);
}
if (args[0] === 'app-server') {
  const threads = new Map();
  let turnCounter = 0, threadCounter = 0;
  const rl = readline.createInterface({ input: process.stdin });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  rl.on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'initialize') return send({ id: m.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'linux' } });
    if (m.method === 'initialized') return;
    if (m.method === 'model/list') {
      return send({
        id: m.id,
        result: {
          data: [
            { id: 'gpt-6.1-terra', model: 'gpt-6.1-terra', displayName: 'GPT 6.1 Terra', isDefault: true, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'high' }], defaultReasoningEffort: 'high' },
          ],
          nextCursor: null,
        },
      });
    }
    if (m.method === 'thread/start') {
      const id = 'thread-multi-' + (++threadCounter);
      const thread = { id, cwd: m.params.cwd || ${JSON.stringify(dir)}, preview: 'initial preview', turns: [] };
      threads.set(id, thread);
      fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ method: 'thread/start', params: m.params }) + '\\n');
      return send({ id: m.id, result: { thread } });
    }
    if (m.method === 'thread/list') return send({id:m.id,result:{data:[...threads.values()]}});
    if (m.method === 'turn/start') {
      fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ method: 'turn/start', params: m.params }) + '\\n');
      const thread = threads.get(m.params.threadId) || { id: m.params.threadId, cwd: ${JSON.stringify(dir)}, turns: [] };
      threads.set(thread.id, thread);
      const turnId = 'turn-gpt-' + (++turnCounter);
      const nowSec = Math.floor(Date.now() / 1000);
      const userItem = { id: turnId + '-u', type: 'userMessage', clientId: m.params.clientUserMessageId || null, content: m.params.input };
      const agentItem = { id: turnId + '-a', type: 'agentMessage', text: 'GPT reply ' + turnCounter, phase: 'final_answer' };
      const turn = { id: turnId, rootTurnId: turnId, items: [userItem, agentItem], itemsView: 'full', status: 'completed', error: null, startedAt: nowSec, completedAt: nowSec, durationMs: 10 };
      thread.turns.push(turn);
      thread.preview = m.params.input?.[0]?.text || '';
      if (m.params.clientUserMessageId === 'msg-native-steer-root') {
        turn.status = 'inProgress';
        turn.completedAt = null;
        send({ method: 'turn/started', params: { threadId: thread.id, turn } });
      }
      return send({ id: m.id, result: { turn } });
    }
    if (m.method === 'turn/steer') {
      const { threadId, expectedTurnId } = m.params;
      const turn = threads.get(threadId)?.turns.at(-1);
      if (!turn) return send({ id: m.id, error: { code: -32602, message: 'thread not found: ' + threadId } });
      if (turn.id !== expectedTurnId || turn.status !== 'inProgress') {
        return send({ id: m.id, error: { code: -32602, message: 'stale turn' } });
      }
      fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(m) + '\\n');
      send({ id: m.id, result: { turnId: turn.id } });
      turn.status = 'completed';
      turn.completedAt = Math.floor(Date.now() / 1000);
      return send({ method: 'turn/completed', params: { threadId, turn } });
    }
    if (m.method === 'thread/compact/start') {
      fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ method: 'thread/compact/start', params: m.params }) + '\\n');
      return send({ id: m.id, result: { compacted: true } });
    }
    if (m.method === 'thread/read') {
      const thread = threads.get(m.params.threadId) || { id: m.params.threadId, cwd: ${JSON.stringify(dir)}, turns: [] };
      const status = thread.turns.at(-1)?.status === 'inProgress' ? { type: 'active', activeFlags: [] } : { type: 'idle' };
      return send({ id: m.id, result: { thread: { ...thread, status, turns: m.params.includeTurns === false ? [] : thread.turns } } });
    }
    if (m.method === 'thread/turns/list') {
      const thread = threads.get(m.params.threadId) || { id: m.params.threadId, cwd: ${JSON.stringify(dir)}, turns: [] };
      const turns = m.params.sortDirection === 'asc' ? [...thread.turns] : [...thread.turns].reverse();
      return send({ id: m.id, result: { data: turns, nextCursor: null, backwardsCursor: null } });
    }
    if (m.method === 'thread/items/list') {
      const thread = threads.get(m.params.threadId) || { id: m.params.threadId, cwd: ${JSON.stringify(dir)}, turns: [] };
      const turn = thread.turns.find(t => t.id === m.params.turnId);
      const items = (turn?.items || []).map(item => ({ turnId: turn.id, item, startedAtMs: 1000, completedAtMs: 1010 }));
      return send({ id: m.id, result: { data: m.params.sortDirection === 'desc' ? items.reverse() : items, nextCursor: null, backwardsCursor: null } });
    }
    if (m.method === 'thread/searchOccurrences') {
      const thread = threads.get(m.params.threadId) || { id: m.params.threadId, cwd: ${JSON.stringify(dir)}, turns: [] };
      const q = String(m.params.searchTerm || '').toLowerCase();
      const data = [];
      for (const t of thread.turns) {
        for (const item of t.items || []) {
          const text = item.text || item.content?.[0]?.text || '';
          if (text.toLowerCase().includes(q)) {
            data.push({ turnId: t.id, itemId: item.id, snippet: text, snippetMatchRange: { start: 0, end: q.length }, turnCursor: t.id });
          }
        }
      }
      return send({ id: m.id, result: { data, nextCursor: null } });
    }
    if (m.method === 'thread/fork') {
      const src = threads.get(m.params.threadId) || { id: m.params.threadId, cwd: ${JSON.stringify(dir)}, turns: [] };
      const forkId = 'fork-' + m.params.threadId;
      let kept = [...(src.turns || [])];
      if (m.params.lastTurnId) {
        const idx = kept.findIndex(t => t.id === m.params.lastTurnId);
        if (idx >= 0) kept = kept.slice(0, idx + 1);
      }
      const forked = { id: forkId, cwd: src.cwd || ${JSON.stringify(dir)}, preview: src.preview || '', turns: JSON.parse(JSON.stringify(kept)) };
      threads.set(forkId, forked);
      return send({ id: m.id, result: { thread: forked } });
    }
    if (m.method === 'thread/revert') {
      const target = threads.get(m.params.threadId) || { id: m.params.threadId, cwd: ${JSON.stringify(dir)}, turns: [] };
      if (m.params.beforeTurnId) {
        const idx = target.turns.findIndex(t => t.id === m.params.beforeTurnId);
        if (idx >= 0) target.turns = target.turns.slice(0, idx);
      } else {
        target.turns = [];
      }
      return send({ id: m.id, result: { thread: target } });
    }
    if (m.method === 'thread/delete') {
      threads.delete(m.params.threadId);
      return send({ id: m.id, result: { deleted: true } });
    }
    if (m.id !== undefined) return send({ id: m.id, result: {} });
  });
  return;
}
process.exit(2);
`, { mode: 0o755 });
  return { file, codexLog };
}

test('unit: stripHandoffBlocks and mergeChronologicalTurns preserve clean user text and order', () => {
  const raw = `${CWEB_HANDOFF_START}[前序轮次（由 agy/gemini-4-argon 在同一工作区执行）摘要：\n用户：hello\n助手：world]\n${CWEB_HANDOFF_END}\n\nReal user question`;
  assert.equal(stripHandoffBlocks(raw), 'Real user question');

  const turnWithShim = {
    id: 't1',
    startedAt: 100,
    items: [
      { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: raw }] },
      { id: 'a1', type: 'agentMessage', text: 'GPT answer' },
    ],
  };
  const stripped = stripHandoffFromTurn(turnWithShim);
  assert.equal(stripped.items[0].content[0].text, 'Real user question');

  const extTurn = {
    turnId: 't2',
    startedAt: 200,
    status: 'completed',
    items: [
      { id: 'u2', type: 'userMessage', content: [{ type: 'text', text: 'Follow up for Gemini' }] },
      { id: 'r2', type: 'reasoning', summary: ['thinking...'], content: [] },
      { id: 'a2', type: 'agentMessage', text: 'Gemini answer' },
    ],
  };

  const mergedFull = mergeChronologicalTurns([turnWithShim], [extTurn], 'full');
  assert.deepEqual(mergedFull.map((t) => t.id), ['t1', 't2']);
  assert.equal(mergedFull[0].items[0].content[0].text, 'Real user question');
  assert.equal(mergedFull[1].items.length, 3);

  const mergedSummary = mergeChronologicalTurns([turnWithShim], [extTurn], 'summary');
  assert.equal(mergedSummary[1].itemsView, 'summary');
  assert.deepEqual(mergedSummary[1].items.map((i) => i.type), ['userMessage', 'agentMessage']);
});

test('integration: unauthenticated · 未登录 display, in-chat OAuth login for Antigravity, 3-way switching, context sharing, compact, SSE deltas, interrupt, and thread/delete cleanup', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-multi-engine-int-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { agyPath, logFile } = makeFakeClis(tmpDir);
  const { file: codexBin, codexLog } = makeFakeMultiEngineCodex(tmpDir);
  const dshPath = path.join(tmpDir,'dsh.mjs');
  fs.writeFileSync(dshPath, `#!/usr/bin/env node
import readline from 'node:readline';
import fs from 'node:fs';
const send = value => console.log(JSON.stringify({jsonrpc:'2.0',...value}));
let sid;
readline.createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);
  if(m.method==='session/query'){
    sid=m.params.sessionId;
    const prompt = m.params.contentBlocks.map(b=>b.text||'').join(' ');
    if(prompt.startsWith('/'))return send({id:m.id,result:{kind:'command',execution:{result:{kind:'success'}}}});
    fs.appendFileSync(${JSON.stringify(logFile)},JSON.stringify({engine:'dsh',model:'deepseek-flash',prompt})+'\\n');
    send({method:'session.event',params:{sessionId:sid,event:{type:'assistant/message',data:{message:{content:[{type:'text',text:'Harness test response'}]}}}}});
    return send({id:m.id,result:m.params.contentBlocks.at(-1).text.startsWith('/')?{kind:'command',execution:{result:{kind:'success'}}}:{kind:'turn'}});
  }
  if(m.method==='session/wait')send({method:'session.event',params:{sessionId:sid,event:{type:'turn/end',data:{reason:{kind:'completed'}}}}});
  if(m.id!==undefined)send({id:m.id,result:{}});
  if(m.method==='shutdown')process.exit(0);
});`,{mode:0o755});
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'workspace');
  const geminiHome = path.join(tmpDir, '.gemini');
  fs.mkdirSync(workspaceDir, { recursive: true });

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;

  fs.mkdirSync(stateDir,{recursive:true});
  fs.writeFileSync(path.join(stateDir,'custom-providers.json'),JSON.stringify({version:2,providers:[{
    id:'deepseek',preset:'deepseek',apiKey:'fixture-key',models:[{id:'deepseek-flash'},{id:'deepseek-chat'}]
  }]}),{mode:0o600});
  const serverProc = spawn(nodeBin, ['src/server.mjs'], {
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
      CWEB_DSH_BIN: dshPath, CWEB_DSH_HOME: path.join(tmpDir,'.dsh'),
      CWEB_AGY_BIN: agyPath,
      CWEB_GEMINI_HOME: geminiHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (serverProc.exitCode === null) serverProc.kill('SIGTERM');
  });

  let startupError = '';
  serverProc.stderr.on('data', chunk => { startupError = (startupError + chunk).slice(-5000); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server start timeout')), 15000);
    serverProc.stdout.on('data', (chunk) => {
      if (String(chunk).includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    serverProc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early: ${code}: ${startupError}`));
    });
  });

  const rpc = async (method, params = {}, clientRequestId = undefined) => {
    const res = await fetch(`${origin}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ method, params, ...(clientRequestId ? { clientRequestId } : {}) }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, `RPC ${method} failed: ${JSON.stringify(body)}`);
    return body.result;
  };

  const sseEvents = [];
  const sseController = new AbortController();
  t.after(() => sseController.abort());
  const sseRes = await fetch(`${origin}/api/events`, { signal: sseController.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        for (;;) {
          const idx = sseBuffer.indexOf('\n\n');
          if (idx < 0) break;
          const chunk = sseBuffer.slice(0, idx);
          sseBuffer = sseBuffer.slice(idx + 2);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            sseEvents.push(JSON.parse(dataLine.slice(6)));
          }
        }
      }
    } catch {
      // aborted on cleanup
    }
  })();

  const waitForTurnCompleted = async (turnId) => {
    for (let i = 0; i < 60; i++) {
      if (sseEvents.some((e) => e.type === 'notification' && e.payload?.method === 'turn/completed' && e.payload?.params?.turnId === turnId)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  // 0. Verify /api/external-auth Settings 3-platform status & login/logout API
  const extAuthInit = await (await fetch(`${origin}/api/external-auth`)).json();
  assert.equal(extAuthInit.agy.installed, true);
  assert.equal(extAuthInit.agy.authenticated, false);

  const agyStartApi = await (await fetch(`${origin}/api/external-auth`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ action: "agy-login" }),
  })).json();
  assert.equal(agyStartApi.agy.pendingLogin, true);
  assert.ok(agyStartApi.agy.authUrl.includes("https://accounts.google.com/o/oauth2/auth"));

  const agySubmitApi = await (await fetch(`${origin}/api/external-auth`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ action: "agy-submit-code", code: "https://antigravity.google/oauth-callback?code=4/0AVGzSettingsTest" }),
  })).json();
  assert.equal(agySubmitApi.agy.authenticated, true);

  const agyLogoutApi = await (await fetch(`${origin}/api/external-auth`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ action: "agy-logout" }),
  })).json();
  assert.equal(agyLogoutApi.agy.authenticated, false);

  // 1. Before OAuth login, model/list marks Antigravity models with " · 未登录"
  const modelListBefore = await rpc('model/list', {});
  const agyEntryBefore = modelListBefore.data.find((m) => m.model === 'agy/gemini-4-argon');
  assert.equal(agyEntryBefore.displayName, 'Gemini 4 Argon (Antigravity · 未登录)');

  const startRes = await rpc('thread/start', { cwd: workspaceDir, model: 'agy/gemini-4-argon' });
  const threadId = startRes.thread.id;
  assert.equal(startRes.thread.origin, 'neutral');
  assert.match(threadId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

  // A stale steer must never allocate a backing thread or start a new turn.
  const unattached = await fetch(origin + '/api/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ method: 'turn/steer', params: {
      threadId, expectedTurnId: 'missing', input: [{ type: 'text', text: 'stale' }],
    } }),
  });
  assert.equal(unattached.status, 409);
  assert.equal((await unattached.json()).error, 'CODEX_STEER_UNAVAILABLE');

  // 2. Sending a message to unauthenticated agy/* triggers in-chat Google OAuth link
  const agyLoginStartTurn = await rpc('turn/start', {
    threadId,
    model: 'agy/gemini-4-argon',
    effort: 'high',
    clientUserMessageId: 'msg-agy-oauth-start',
    input: [{ type: 'text', text: 'Hello Gemini before login', text_elements: [] }],
  });
  await waitForTurnCompleted(agyLoginStartTurn.turn.id);
  const agyLoginStartDeltas = sseEvents
    .filter((e) => e.type === 'notification' && e.payload?.method === 'item/agentMessage/delta' && e.payload?.params?.turnId === agyLoginStartTurn.turn.id)
    .map((e) => e.payload.params.delta)
    .join('');
  assert.ok(agyLoginStartDeltas.includes('https://accounts.google.com/o/oauth2/auth'));
  assert.ok(agyLoginStartDeltas.includes('Google Antigravity'));

  // 3. Pasting callback URL completes Antigravity OAuth login in chat
  const agyLoginCompleteTurn = await rpc('turn/start', {
    threadId,
    model: 'agy/gemini-4-argon',
    effort: 'high',
    clientUserMessageId: 'msg-agy-oauth-code',
    input: [{ type: 'text', text: 'https://antigravity.google/oauth-callback?code=4/0AVGzR1234567890abcdef&state=teststate', text_elements: [] }],
  });
  await waitForTurnCompleted(agyLoginCompleteTurn.turn.id);
  const agyLoginCompleteDeltas = sseEvents
    .filter((e) => e.type === 'notification' && e.payload?.method === 'item/agentMessage/delta' && e.payload?.params?.turnId === agyLoginCompleteTurn.turn.id)
    .map((e) => e.payload.params.delta)
    .join('');
  assert.ok(agyLoginCompleteDeltas.includes('Google Antigravity OAuth 登录成功'));

  // 5. After OAuth login succeeds, model/list removes " · 未登录"
  const modelListAfter = await rpc('model/list', {});
  const agyEntryAfter = modelListAfter.data.find((m) => m.model === 'agy/gemini-4-argon');
  assert.equal(agyEntryAfter.displayName, 'Gemini 4 Argon (Antigravity)');

  // 6. Now run 4-way model switching & context sharing; verify OAuth turns were NOT leaked into model prompts
  const gptTurn1 = await rpc('turn/start', {
    threadId,
    model: 'gpt-6.1-terra',
    effort: 'high',
    clientUserMessageId: 'msg-gpt-1',
    input: [{ type: 'text', text: 'Step 1 on GPT', text_elements: [] }],
  });
  assert.equal(gptTurn1.turn.id, 'turn-gpt-1');

  await new Promise((r) => setTimeout(r, 1100));

  const agyTurn = await rpc('turn/start', {
    threadId,
    model: 'agy/claude-sonnet-5.5',
    effort: 'medium',
    clientUserMessageId: 'msg-agy-2',
    input: [{ type: 'text', text: 'Step 2 on Claude 5.5', text_elements: [] }],
  });
  assert.ok(agyTurn.turn.id.startsWith('turn-ext-'));

  const agyTurnRetry = await rpc('turn/start', {
    threadId,
    model: 'agy/claude-sonnet-5.5',
    effort: 'medium',
    clientUserMessageId: 'msg-agy-2',
    input: [{ type: 'text', text: 'Step 2 on Claude 5.5', text_elements: [] }],
  });
  assert.equal(agyTurnRetry.turn.id, agyTurn.turn.id);

  await waitForTurnCompleted(agyTurn.turn.id);

  const agyNotifs = sseEvents.filter((e) => e.type === 'notification' && e.payload?.params?.turnId === agyTurn.turn.id).map((e) => e.payload.method);
  assert.ok(agyNotifs.includes('turn/started'));
  assert.ok(agyNotifs.includes('item/reasoning/summaryTextDelta'));
  assert.ok(agyNotifs.includes('item/commandExecution/outputDelta'));
  assert.ok(agyNotifs.includes('turn/plan/updated'));
  assert.ok(agyNotifs.includes('item/agentMessage/delta'));
  assert.equal(agyNotifs.includes('thread/tokenUsage/updated'), false, 'no fake estimated tokenUsage emitted without CLI usage');
  assert.ok(agyNotifs.includes('turn/completed'));

  await new Promise((r) => setTimeout(r, 1100));

  const dshTurn = await rpc('turn/start', {
    threadId,
    model: 'dsh/deepseek-flash',
    effort: 'high',
    clientUserMessageId: 'msg-dsh-3',
    input: [{ type: 'text', text: 'Step 3 on Harness test', text_elements: [] }],
  });
  await waitForTurnCompleted(dshTurn.turn.id);

  const cliCalls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(cliCalls.length, 2);
  assert.equal(cliCalls[0].engine, 'agy');
  assert.equal(cliCalls[0].model, 'claude-sonnet-5-5');
  assert.ok(cliCalls[0].prompt.includes('Step 1 on GPT'));
  assert.ok(cliCalls[0].prompt.includes('GPT reply 1'));
  assert.ok(cliCalls[0].prompt.includes('Step 2 on Claude 5.5'));
  assert.ok(!cliCalls[0].prompt.includes('oauth-callback'));
  assert.ok(!cliCalls[0].prompt.includes('Hello Gemini before login'));

  assert.equal(cliCalls[1].engine, 'dsh');
  assert.equal(cliCalls[1].model, 'deepseek-flash');
  assert.ok(cliCalls[1].prompt.includes('Step 1 on GPT'));
  assert.ok(cliCalls[1].prompt.includes('Step 2 on Claude 5.5'));
  assert.ok(cliCalls[1].prompt.includes('命令: echo agy-tool'));
  assert.ok(cliCalls[1].prompt.includes('Step 3 on Harness test'));

  // Test thread/compact/start across multi-engine history
  const compactRes = await rpc('thread/compact/start', { threadId });
  assert.equal(compactRes.compacted, true);
  for (let i = 0; i < 40; i++) {
    if (sseEvents.some((e) => e.type === 'notification' && e.payload?.method === 'thread/compacted')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const compactNotifs = sseEvents.filter((e) => e.type === 'notification').map((e) => e.payload?.method);
  assert.ok(compactNotifs.includes('thread/compacted'));

  const ledgerAfterCompact = JSON.parse(fs.readFileSync(path.join(stateDir, 'external-turns', `${threadId}.json`), 'utf8'));
  assert.equal(ledgerAfterCompact.agySessionId, null);
  assert.equal(ledgerAfterCompact.dshSessionId, null);
  assert.ok(ledgerAfterCompact.compactedSummary.includes('Step 1 on GPT'));
  assert.ok(ledgerAfterCompact.compactedSummary.includes('Step 2 on Claude 5.5'));
  assert.ok(ledgerAfterCompact.compactedSummary.includes('Step 3 on Harness test'));

  // After compact, next agy turn starts fresh session (conv === null) with compacted summary
  await new Promise((r) => setTimeout(r, 1100));
  const agyAfterCompact = await rpc('turn/start', {
    threadId,
    model: 'agy/gemini-4-argon',
    effort: 'high',
    clientUserMessageId: 'msg-agy-after-compact',
    input: [{ type: 'text', text: 'Step 3b after compact on Gemini', text_elements: [] }],
  });
  await waitForTurnCompleted(agyAfterCompact.turn.id);
  const cliCallsAfterCompact = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(cliCallsAfterCompact[2].conv, null);
  assert.ok(cliCallsAfterCompact[2].prompt.includes('已压缩的前序会话摘要（Compacted Context）'));
  assert.ok(cliCallsAfterCompact[2].prompt.includes('Step 3b after compact on Gemini'));

  await new Promise((r) => setTimeout(r, 1100));

  const gptTurn2 = await rpc('turn/start', {
    threadId,
    model: 'gpt-6.1-terra',
    effort: 'high',
    clientUserMessageId: 'msg-gpt-4',
    input: [{ type: 'text', text: 'Step 4 back on GPT', text_elements: [] }],
  });
  assert.equal(gptTurn2.turn.id, 'turn-gpt-2');

  const codexCalls = fs.readFileSync(codexLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const secondGptCall = codexCalls.filter((c) => c.method === 'turn/start')[1];
  const sentInputText = secondGptCall.params.input[0].text;
  assert.ok(sentInputText.includes(CWEB_HANDOFF_START));
  assert.ok(sentInputText.includes('已压缩的前序多模型会话摘要'));
  assert.ok(sentInputText.includes('agy/gemini-4-argon'));
  assert.ok(sentInputText.endsWith('Step 4 back on GPT'));

  const readRes = await rpc('thread/read', { threadId, includeTurns: true });
  assert.equal(readRes.thread.turns.length, 7);
  const gpt2UserText = readRes.thread.turns.at(-1).items[0].content[0].text;
  assert.equal(gpt2UserText, 'Step 4 back on GPT');
  assert.ok(!gpt2UserText.includes(CWEB_HANDOFF_START));

  const searchRes = await rpc('thread/searchOccurrences', { threadId, searchTerm: 'Harness test response' });
  assert.equal(searchRes.data.length, 1);
  assert.equal(searchRes.data[0].turnId, dshTurn.turn.id);
  assert.equal(readRes.thread.model, 'gpt-6.1-terra', 'follow-thread reports last-used Codex model after switching back');

  // 6b. Server-synced model settings: main workspace vs collection scopes stay independent and broadcast SSE
  const putMainModel = await (await fetch(`${origin}/api/model-settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ model: 'agy/gemini-4-argon', effort: 'high' }),
  })).json();
  assert.equal(putMainModel.scopes.default.model, 'agy/gemini-4-argon');

  const putColModel = await (await fetch(`${origin}/api/model-settings?collection=col-independent`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ model: 'dsh/deepseek-flash', effort: 'medium' }),
  })).json();
  assert.equal(putColModel.scopes.default.model, 'agy/gemini-4-argon', 'collection update never overwrites main workspace model');
  assert.equal(putColModel.scopes['collection:col-independent'].model, 'dsh/deepseek-flash');
  for (let i = 0; i < 20; i++) {
    if (sseEvents.some((e) => e.type === 'modelSettingsChanged' && e.payload?.scopes?.['collection:col-independent']?.model === 'dsh/deepseek-flash')) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(sseEvents.some((e) => e.type === 'modelSettingsChanged' && e.payload?.scopes?.['collection:col-independent']?.model === 'dsh/deepseek-flash'));

  // 6c. Server-side external queue: persists on server, supports per-item cancel, and auto-dispatches on turn completion with zero client action
  const delayedTurn1 = await rpc('turn/start', {
    threadId,
    model: 'agy/gemini-4-argon',
    clientUserMessageId: 'msg-delayed-q1',
    input: [{ type: 'text', text: 'DELAYED_QUEUE_TURN_1', text_elements: [] }],
  });
  const enqueue1 = await (await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      threadId,
      clientUserMessageId: 'msg-server-queued-2',
      text: 'Server auto-dispatched queued turn',
      input: [{ type: 'text', text: 'Server auto-dispatched queued turn', text_elements: [] }],
      model: 'agy/gemini-4-argon',
      effort: 'high',
    }),
  })).json();
  assert.equal(enqueue1.queue.length, 1);
  const enqueueCancelMe = await (await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      threadId,
      clientUserMessageId: 'msg-server-queued-cancel',
      text: 'Cancel before dispatch',
      input: [{ type: 'text', text: 'Cancel before dispatch', text_elements: [] }],
      model: 'agy/gemini-4-argon',
    }),
  })).json();
  assert.equal(enqueueCancelMe.queue.length, 2);
  const midRead = await rpc('thread/read', { threadId, includeTurns: false });
  assert.equal(midRead.thread.externalQueue.length, 2);

  const cancelSecond = await (await fetch(`${origin}/api/external-queue?threadId=${encodeURIComponent(threadId)}&id=${encodeURIComponent(enqueueCancelMe.entry.id)}`, {
    method: 'DELETE',
    headers: { origin },
  })).json();
  assert.equal(cancelSecond.queue.length, 1);
  assert.equal(cancelSecond.queue[0].text, 'Server auto-dispatched queued turn');

  // Wait for delayedTurn1 AND server-dispatched queued turn to complete with no browser trigger
  await waitForTurnCompleted(delayedTurn1.turn.id);
  for (let i = 0; i < 80; i++) {
    const completedExt = sseEvents.filter((e) => e.type === 'notification' && e.payload?.method === 'turn/completed');
    if (completedExt.some((e) => e.payload?.params?.turn?.items?.some?.((it) => it.text?.includes('Server auto-dispatched queued turn')))) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const afterQueueRead = await rpc('thread/read', { threadId, includeTurns: true });
  assert.equal(afterQueueRead.thread.externalQueue.length, 0);
  assert.equal(afterQueueRead.thread.model, 'agy/gemini-4-argon');
  assert.ok(afterQueueRead.thread.turns.some((t) => t.items?.some((it) => it.type === 'agentMessage' && it.text?.includes('Server auto-dispatched queued turn'))));
  assert.ok(sseEvents.some((e) => e.type === 'externalQueueChanged' && e.payload?.reason === 'dispatched'));

  // 7. External active turn rejects turn/steer (EXTERNAL_STEER_UNSUPPORTED) and overlapping turn/start, while turn/interrupt stops cleanly and drains server queue
  const slowTurn = await rpc('turn/start', {
    threadId,
    model: 'agy/gemini-4-argon',
    clientUserMessageId: 'msg-slow-5',
    input: [{ type: 'text', text: 'SLOW_INTERRUPT_TEST', text_elements: [] }],
  });
  await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      threadId,
      clientUserMessageId: 'msg-queued-during-interrupt',
      text: 'Restore me on interrupt',
      input: [{ type: 'text', text: 'Restore me on interrupt', text_elements: [] }],
      model: 'agy/gemini-4-argon',
    }),
  });
  await new Promise((r) => setTimeout(r, 120));
  const overlapRes = await fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ method: 'turn/start', params: { threadId, model: 'gpt-fixture', input: [{ type: 'text', text: 'do not overlap' }] } }),
  });
  assert.equal(overlapRes.status, 409);
  assert.equal((await overlapRes.json()).error, 'EXTERNAL_AGENT_BUSY');

  const steerRes = await fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      method: 'turn/steer',
      params: {
        threadId,
        expectedTurnId: slowTurn.turn.id,
        clientUserMessageId: 'msg-steer-reject',
        input: [{ type: 'text', text: 'STEER_NOT_SUPPORTED', text_elements: [] }],
      },
    }),
  });
  assert.equal(steerRes.status, 409);
  assert.equal((await steerRes.json()).error, 'EXTERNAL_STEER_UNSUPPORTED');

  const activeList = await rpc('thread/list');
  assert.equal(activeList.data.find(row => row.id === threadId).status.type, 'active');
  const interruptRes = await rpc('turn/interrupt', { threadId, turnId: slowTurn.turn.id });
  assert.equal(interruptRes.interrupted, true);

  await waitForTurnCompleted(slowTurn.turn.id);
  for (let i = 0; i < 40; i++) {
    if (sseEvents.some((e) => e.type === 'externalQueueChanged' && e.payload?.reason === 'paused')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(sseEvents.some((e) => e.type === 'externalQueueChanged' && e.payload?.reason === 'paused' && e.payload?.queue?.[0]?.text === 'Restore me on interrupt'));
  const postInterruptQueue = await (await fetch(`${origin}/api/external-queue?threadId=${encodeURIComponent(threadId)}`)).json();
  assert.equal(postInterruptQueue.queue.length, 1, 'interrupted turn preserves queuedPrompts on disk instead of wiping them');
  assert.equal(postInterruptQueue.queue[0].text, 'Restore me on interrupt');
  const clearedQueue = await (await fetch(`${origin}/api/external-queue?threadId=${encodeURIComponent(threadId)}`, {
    method: 'DELETE',
    headers: { origin },
  })).json();
  assert.equal(clearedQueue.queue.length, 0);
  const ledgerPath = path.join(stateDir, 'external-turns', `${threadId}.json`);
  assert.equal(fs.existsSync(ledgerPath), true);
  const ledgerData = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const interruptedRecord = ledgerData.externalTurns.find((t) => t.turnId === slowTurn.turn.id);
  assert.equal(interruptedRecord.status, 'interrupted');

  // 7b. Mid-turn [立即发送] (action: 'dispatch'):
  // (i) Same-engine (agy -> agy) performs in-turn seamless continuation (single turnId, completed status, both user messages + steered answer)
  const steerTurn = await rpc('turn/start', {
    threadId,
    model: 'agy/gemini-4-argon',
    effort: 'high',
    clientUserMessageId: 'msg-steer-root',
    input: [{ type: 'text', text: 'SLOW_INTERRUPT_TEST initial leg', text_elements: [] }],
  });
  await new Promise((r) => setTimeout(r, 120));
  await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      threadId,
      clientUserMessageId: 'msg-steer-in-turn',
      text: 'STEER_REDIRECT_NOW',
      input: [{ type: 'text', text: 'STEER_REDIRECT_NOW', text_elements: [] }],
      model: 'agy/gemini-4-argon',
      effort: 'high',
    }),
  });
  const steerDispatchRes = await (await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      action: 'dispatch',
      threadId,
      id: 'msg-steer-in-turn',
    }),
  })).json();
  assert.equal(steerDispatchRes.ok, true);
  assert.equal(steerDispatchRes.dispatched, true);
  assert.equal(steerDispatchRes.steered, true);
  assert.equal(steerDispatchRes.turnId, steerTurn.turn.id);
  assert.equal(steerDispatchRes.queue.length, 0);

  await waitForTurnCompleted(steerTurn.turn.id);
  const ledgerAfterSteer = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const steeredTurnRecord = ledgerAfterSteer.externalTurns.find((t) => t.turnId === steerTurn.turn.id);
  assert.ok(steeredTurnRecord, 'steered turn stays in the same turn record');
  assert.equal(steeredTurnRecord.status, 'completed', 'in-turn steered turn completes normally without splitting');
  const steeredUserItems = steeredTurnRecord.items.filter((i) => i.type === 'userMessage');
  assert.equal(steeredUserItems.length, 2, 'both initial user message and steered user message are in the same turn');
  assert.ok(steeredUserItems[0].content[0].text.includes('SLOW_INTERRUPT_TEST initial leg'));
  assert.equal(steeredUserItems[1].content[0].text, 'STEER_REDIRECT_NOW');
  const steeredAgentItems = steeredTurnRecord.items.filter((i) => i.type === 'agentMessage');
  assert.ok(steeredAgentItems.some((i) => String(i.text || '').includes('processed prompt [STEER_REDIRECT_NOW]')));

  // (ii) Cross-engine (agy -> dsh) performs atomic preemption fallback and starts the new engine turn immediately
  const preemptSourceTurn = await rpc('turn/start', {
    threadId,
    model: 'agy/gemini-4-argon',
    effort: 'high',
    clientUserMessageId: 'msg-preempt-root',
    input: [{ type: 'text', text: 'SLOW_INTERRUPT_TEST before cross-engine switch', text_elements: [] }],
  });
  await new Promise((r) => setTimeout(r, 120));
  await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      threadId,
      clientUserMessageId: 'msg-preempt-to-dsh',
      text: 'Cross engine immediate dispatch',
      input: [{ type: 'text', text: 'Cross engine immediate dispatch', text_elements: [] }],
      model: 'dsh/deepseek-flash',
      effort: 'high',
    }),
  });
  const pausedEventsBeforePreempt = sseEvents.filter((e) => e.type === 'externalQueueChanged' && e.payload?.reason === 'paused').length;
  const preemptDispatchRes = await (await fetch(`${origin}/api/external-queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      action: 'dispatch',
      threadId,
      id: 'msg-preempt-to-dsh',
    }),
  })).json();
  assert.equal(preemptDispatchRes.ok, true);
  assert.equal(preemptDispatchRes.dispatched, true);
  assert.equal(preemptDispatchRes.steered, false);
  assert.equal(preemptDispatchRes.queue.length, 0);
  const pausedEventsAfterPreempt = sseEvents.filter((e) => e.type === 'externalQueueChanged' && e.payload?.reason === 'paused').length;
  assert.equal(pausedEventsAfterPreempt, pausedEventsBeforePreempt, 'atomic preemption must not emit a false paused event');
  for (let i = 0; i < 60; i++) {
    const latestLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    const dshTurnDone = latestLedger.externalTurns.find((t) => t.clientUserMessageId === 'msg-preempt-to-dsh' && t.status === 'completed');
    if (dshTurnDone) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const ledgerAfterPreempt = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const preemptedOld = ledgerAfterPreempt.externalTurns.find((t) => t.turnId === preemptSourceTurn.turn.id);
  const preemptedNew = ledgerAfterPreempt.externalTurns.find((t) => t.clientUserMessageId === 'msg-preempt-to-dsh');
  assert.equal(preemptedOld?.status, 'interrupted');
  assert.equal(preemptedNew?.status, 'completed');
  assert.equal(preemptedNew?.engine, 'dsh');

  // 8. Official-only boundaries: hybrid fork/revert -> 409, external review -> 400, agy plan -> 200
  for (const [method, params] of [
    ['thread/fork', { threadId }],
    ['thread/revert', { threadId, beforeTurnId: slowTurn.turn.id }],
  ]) {
    const res = await fetch(`${origin}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ method, params }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'EXTERNAL_HISTORY_OPERATION_UNSUPPORTED');
  }

  await rpc('thread/settings/update', { threadId, collaborationMode: { mode: 'plan', settings: { model: 'agy/gemini-4-argon' } } });
  assert.equal((await rpc('thread/read', { threadId, includeTurns: false })).thread.collaborationMode.mode, 'plan');

  const extReviewRes = await fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      method: 'review/start',
      params: { threadId, delivery: 'inline', target: { type: 'uncommittedChanges' } },
    }),
  });
  assert.equal(extReviewRes.status, 400);
  assert.equal((await extReviewRes.json()).error, 'EXTERNAL_REVIEW_UNSUPPORTED');

  await rpc('thread/settings/update', { threadId, collaborationMode: null });
  assert.equal((await rpc('thread/read', { threadId, includeTurns: false })).thread.collaborationMode, null);

  // Send now on a hybrid thread must reach its attached Codex turn exactly once.
  const native = await rpc('turn/start', {
    threadId, model: 'gpt-6.1-terra', clientUserMessageId: 'msg-native-steer-root',
    input: [{ type: 'text', text: 'Keep this turn open' }],
  });
  const queuePost = async payload => {
    const response = await fetch(origin + '/api/external-queue', {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ threadId, ...payload }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const direction = { clientUserMessageId: 'msg-native-steer', model: 'gpt-6.1-terra',
    text: 'Extra direction', input: [{ type: 'text', text: 'Extra direction' }] };
  const queued = await queuePost(direction);
  const dispatch = { action: 'dispatch', id: queued.entry.id };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await queuePost(dispatch);
    assert.equal(result.threadId, threadId);
    assert.equal(result.steered, true);
    assert.equal(result.turnId, native.turn.id);
    assert.deepEqual(result.queue, []);
  }
  const steers = fs.readFileSync(codexLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(c => c.method === 'turn/steer');
  assert.equal(steers.length, 1);
  assert.notEqual(steers[0].params.threadId, threadId);
  assert.equal(steers[0].params.threadId, secondGptCall.params.threadId);
  assert.equal(steers[0].params.expectedTurnId, native.turn.id);
  assert.equal(steers[0].params.clientUserMessageId, direction.clientUserMessageId);
  assert.deepEqual(steers[0].params.input, direction.input);

  await rpc('thread/delete', { threadId });
  assert.equal(fs.existsSync(ledgerPath), false);

  const scheduledModels=['gpt-6.1-terra','agy/gemini-4-argon','dsh/deepseek-chat'];
  const taskIds=[];
  for (const model of scheduledModels) {
    const response=await fetch(origin+'/api/schedules',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({name:model,prompt:'Scheduled adapter check',model,kind:'once',zone:'UTC',at:Date.now()+500})});
    assert.equal(response.status,201);
    taskIds.push((await response.json()).job.id);
  }
  let results=[];
  for (let i=0;i<100;i++) {
    const {jobs}=await (await fetch(origin+'/api/schedules')).json();
    results=taskIds.map(id=>jobs.find(j=>j.id===id)?.last);
    if (results.every(r=>r?.finished))break;
    await new Promise(r=>setTimeout(r,150));
  }
  assert.deepEqual(results.map(r=>r?.status),scheduledModels.map(()=>'completed'),JSON.stringify(results));
  assert.equal(new Set(results.map(r=>r.thread)).size,scheduledModels.length);
  assert.ok(results.every(r=>r.turn));

});

test('unit: clientUserMessageId is preserved on notLoaded turns and getPlatformUsageSummary + getPlatformCapabilities report 3-platform metrics', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-plat-metrics-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const merged = mergeChronologicalTurns(
    [],
    [{
      turnId: 'turn-ext-99',
      clientUserMessageId: 'web-client-msg-99',
      model: 'agy/gemini-4-argon',
      engine: 'agy',
      status: 'completed',
      startedAt: 1700000100,
      completedAt: 1700000105,
      items: [{ type: 'userMessage', id: 'u99', clientUserMessageId: 'web-client-msg-99', content: [{ type: 'text', text: 'hello' }] }],
    }],
    'notLoaded'
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].items.length, 0);
  assert.equal(merged[0].clientUserMessageId, 'web-client-msg-99');
  assert.equal(merged[0].model, 'agy/gemini-4-argon');

  // Verify reentrant withQueueLock never deadlocks when updateLedger is called inside withQueueLock
  const bridge = new ExternalAgentBridge({ env: { CWEB_EXTERNAL_AGENTS: '1' }, getStateDir: () => stateDir });
  await bridge.withQueueLock('reentrant-thread', stateDir, async () => {
    await bridge.updateLedger('reentrant-thread', stateDir, (ledger) => {
      ledger.lastModel = 'agy/gemini-4-argon';
    });
  });
  const afterReentrant = await bridge.readLedger('reentrant-thread', stateDir);
  assert.equal(afterReentrant.lastModel, 'agy/gemini-4-argon');
});

test('unit: dehydrateCompactedExternalTurns shrinks pre-compaction tool blobs while preserving prose and recent 15 turns', () => {
  const bigOut = 'X'.repeat(12000);
  const bigImg = 'data:image/png;base64,' + 'A'.repeat(20000);
  const turns = Array.from({ length: 17 }, (_, i) => ({
    turnId: `t-${i}`,
    status: 'completed',
    items: [
      { type: 'userMessage', id: `u-${i}`, text: `用户完整提问-${i}`, content: [{ type: 'image', data: bigImg }] },
      { type: 'commandExecution', id: `c-${i}`, command: 'ls', aggregatedOutput: bigOut },
      { type: 'agentMessage', id: `a-${i}`, text: `助手完整长篇回答-${i}-` + '正'.repeat(3000) },
    ],
  }));
  const slimmed = dehydrateCompactedExternalTurns(turns, { keepRecentTurns: 15 });
  assert.equal(slimmed.length, 17);
  // First 2 turns (outside recent 15) have tool & image blobs dehydrated, prose 100% preserved
  assert.equal(slimmed[0].items[0].text, '用户完整提问-0');
  assert.match(slimmed[0].items[0].content[0].text, /历史内联图片已归档瘦身/);
  assert.match(slimmed[0].items[1].aggregatedOutput, /已无损归档瘦身/);
  assert.equal(slimmed[0].items[2].text, turns[0].items[2].text);
  // Turn index 2..16 (latest 15 turns) remain 100% untouched
  assert.equal(slimmed[2].items[1].aggregatedOutput, bigOut);
  assert.equal(slimmed[16].items[1].aggregatedOutput, bigOut);
});

test('unit: writeLedger preserves fileChange diffs, tool arguments, and all old compacted work items', async () => {
  const bigDiff = '+added\n'.repeat(1500);
  const bigArg = 'Z'.repeat(10000);
  const stormItems = [
    { type: 'userMessage', id: 'u-0', text: '保留提问正文' },
    ...Array.from({ length: 30 }, (_, i) => ({
      type: 'commandExecution', id: `w-${i}`, command: `echo ${i}`, aggregatedOutput: 'ok',
    })),
    { type: 'mcpToolCall', id: 'm-0', server: 'hub', tool: 'exec', arguments: { command: bigArg, alias: 'testhost' }, result: { ok: true } },
    { type: 'fileChange', id: 'f-0', changes: [{ path: 'src/a.js', kind: 'update', diff: bigDiff }] },
    { type: 'agentMessage', id: 'a-0', text: '保留最终回答正文' },
  ];
  const turns = [
    { turnId: 'storm-0', status: 'completed', items: stormItems },
    ...Array.from({ length: 21 }, (_, i) => ({
      turnId: `recent-${i}`,
      status: 'completed',
      items: [{ type: 'commandExecution', id: `rc-${i}`, command: 'ls', aggregatedOutput: bigArg }],
    })),
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-auto-dehyd-'));
  try {
    const bridge = new ExternalAgentBridge({ stateDir: dir });
    await bridge.writeLedger('t-long', { ...bridge.defaultLedger(), compactedAtTurnCount: 5, externalTurns: turns }, dir);
    const saved = await bridge.readLedger('t-long', dir);
    const t0 = saved.externalTurns[0];
    // Model context compaction must not replace the authoritative transcript.
    assert.deepEqual(t0.items, stormItems);
    assert.equal(t0.items.length, 34);
    assert.equal(t0.items[0].text, '保留提问正文');
    assert.equal(t0.items.at(-1).text, '保留最终回答正文');
    const mcp = t0.items.find((x) => x.id === 'm-0');
    assert.equal(mcp.arguments.alias, 'testhost');
    assert.equal(mcp.arguments.command, bigArg);
    const fc = t0.items.find((x) => x.id === 'f-0');
    assert.equal(fc.changes[0].diff, bigDiff);
    // Older and recent turns are equally readable after a reload.
    assert.equal(saved.externalTurns[1].items[0].aggregatedOutput, bigArg);
    assert.equal(saved.externalTurns[2].items[0].aggregatedOutput, bigArg);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unit: writeLedger keeps full reasoning and tool output across native contextCompaction under 20 turns', async () => {
  const bigOut = 'Y'.repeat(10000);
  const interleaved = [{ type: 'userMessage', id: 'u-0', text: '保留第一轮提问正文' }];
  for (let i = 0; i < 26; i += 1) {
    interleaved.push({ type: 'reasoning', id: `r-${i}`, summary: [`step-${i}`] });
    interleaved.push({ type: 'commandExecution', id: `c-${i}`, command: `cmd-${i}`, aggregatedOutput: bigOut });
  }
  interleaved.push({ type: 'agentMessage', id: 'a-0', text: '保留第一轮回答正文' });
  const compactTurnItems = [
    { type: 'userMessage', id: 'u-1', text: '保留第二轮提问正文' },
    { type: 'commandExecution', id: 'c-pre', command: 'pre', aggregatedOutput: bigOut },
    { type: 'contextCompaction', id: 'cc-auto' },
    { type: 'commandExecution', id: 'c-post', command: 'post', aggregatedOutput: bigOut },
    { type: 'agentMessage', id: 'a-1', text: '保留第二轮回答正文' },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-native-compact-'));
  try {
    const bridge = new ExternalAgentBridge({ stateDir: dir });
    await bridge.writeLedger('t-short-heavy', {
      ...bridge.defaultLedger(),
      externalTurns: [
        { turnId: 't-0', status: 'completed', items: interleaved },
        { turnId: 't-1', status: 'completed', items: compactTurnItems },
      ],
    }, dir);
    const saved = await bridge.readLedger('t-short-heavy', dir);
    assert.deepEqual(saved.externalTurns[0].items, interleaved);
    assert.deepEqual(saved.externalTurns[1].items, compactTurnItems);
    assert.equal(saved.externalTurns[0].items.length, 54);
    assert.equal(saved.externalTurns[0].items[0].text, '保留第一轮提问正文');
    assert.equal(saved.externalTurns[0].items.at(-1).text, '保留第一轮回答正文');
    assert.equal(saved.externalTurns[1].items[1].aggregatedOutput, bigOut);
    assert.equal(saved.externalTurns[1].items[3].aggregatedOutput, bigOut);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unit: deleteLedger removes unshared agy/dsh sub-sessions while protecting forked shared sessions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-del-ledger-'));
  try {
    const stateDir = path.join(root, 'state');
    const geminiHome = path.join(root, '.gemini'), dshHome = path.join(root, '.dsh');
    const agyOwned = '11111111-2222-3333-4444-555555555555', agyShared = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const dshOwned = '22222222-3333-4444-5555-666666666666';
    fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'brain', agyOwned), { recursive: true });
    fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'brain', agyShared), { recursive: true });
    fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'conversations_precompact'), { recursive: true });
    fs.writeFileSync(path.join(geminiHome, 'antigravity-cli', 'conversations', `${agyOwned}.db`), 'owned');
    fs.writeFileSync(path.join(geminiHome, 'antigravity-cli', 'conversations_precompact', `${agyOwned}.db`), 'owned-backup');
    fs.writeFileSync(path.join(geminiHome, 'antigravity-cli', 'conversations', `${agyShared}.db`), 'shared');
    fs.writeFileSync(path.join(geminiHome, 'antigravity-cli', 'conversations_precompact', `${agyShared}.db`), 'shared-backup');
    fs.mkdirSync(path.join(dshHome, 'sessions', '--root--', dshOwned), { recursive: true });
    const bridge = new ExternalAgentBridge({ stateDir, env: { ...process.env, CWEB_GEMINI_HOME: geminiHome, CWEB_DSH_HOME: dshHome } });
    await bridge.writeLedger('thread-del', { ...bridge.defaultLedger(), agySessionId: agyOwned, dshSessionId: dshOwned }, stateDir);
    await bridge.writeLedger('thread-fork-1', { ...bridge.defaultLedger(), agySessionId: agyShared }, stateDir);
    await bridge.writeLedger('thread-fork-2', { ...bridge.defaultLedger(), agySessionId: agyShared }, stateDir);
    await bridge.deleteLedger('thread-del', stateDir);
    assert.equal(fs.existsSync(path.join(geminiHome, 'antigravity-cli', 'brain', agyOwned)), false);
    assert.equal(fs.existsSync(path.join(geminiHome, 'antigravity-cli', 'conversations', `${agyOwned}.db`)), false);
    assert.equal(fs.existsSync(path.join(geminiHome, 'antigravity-cli', 'conversations_precompact', `${agyOwned}.db`)), false);
    assert.equal(fs.existsSync(path.join(dshHome, 'sessions', '--root--', dshOwned)), false);
    await bridge.deleteLedger('thread-fork-1', stateDir);
    assert.equal(fs.existsSync(path.join(geminiHome, 'antigravity-cli', 'brain', agyShared)), true);
    assert.equal(fs.existsSync(path.join(geminiHome, 'antigravity-cli', 'conversations', `${agyShared}.db`)), true);
    assert.equal(fs.existsSync(path.join(geminiHome, 'antigravity-cli', 'conversations_precompact', `${agyShared}.db`)), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unit: parseAgyModelsCliOutput & supportsAgyModelEffort auto-discover Orchestrator, Hydrogen xhigh, and omit --effort when unsupported', async () => {
  const sampleCli = [
    'Fetching available models...',
    'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
  ].join('\n');
  const parsed = parseAgyModelsCliOutput(sampleCli, {
    'gemini-4-hydrogen-high': { supportsImages: true },
    'gemini-pro-orchestrator': { supportsImages: true },
  });
  assert.deepEqual(parsed.specs.map((s) => s.id), [
    'agy/gemini-4-carbon',
    'agy/gemini-4-hydrogen',
    'agy/gemini-pro-orchestrator',
    'agy/gemini-pro-orchestrator-argon',
  ]);
  assert.deepEqual(parsed.efforts['gemini-4-hydrogen'], ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(parsed.efforts['gemini-pro-orchestrator'], []);
  assert.deepEqual(parsed.efforts['gemini-pro-orchestrator-argon'], []);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-orch-eff-'));
  try {
    const binDir = path.join(root, 'bin');
    const geminiHome = path.join(root, '.gemini');
    fs.mkdirSync(path.join(geminiHome, 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'tok' } }));
    fs.mkdirSync(binDir, { recursive: true });
    const argsLog = path.join(root, 'agy-args.json');
    const mockAgy = path.join(binDir, 'agy');
    fs.writeFileSync(mockAgy, `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv[2] === 'login') process.exit(2);
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'result', conversation_id: 'conv-orch-1', response: 'orchestrator ok', finished_reason: 'stop' }));
`, { mode: 0o755 });

    const bridge = new ExternalAgentBridge({
      stateDir: root,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ models: { 'gemini-4-carbon-high': { maxTokens: 1_048_576, supportsThinking: true } } }),
      }),
      env: { ...process.env, CWEB_GEMINI_HOME: geminiHome, CWEB_AGY_BIN: mockAgy },
    });
    bridge._agyModelCatalogCache = {
      at: Date.now(),
      tokenMtimeMs: 0,
      models: { 'gemini-4-carbon-high': 1_048_576 },
      efforts: parsed.efforts,
      discoveredSpecs: parsed.specs,
      cliAuthoritative: true,
    };
    const models = bridge.listModels().filter((m) => m.id.startsWith('agy/'));
    // Retired static models not in cliAuthoritative list (e.g. gpt-oss-120b) are automatically absent!
    assert.equal(models.some((m) => m.id === 'agy/gpt-oss-120b'), false);
    const orch = models.find((m) => m.id === 'agy/gemini-pro-orchestrator');
    assert.deepEqual(orch.supportedReasoningEfforts, []);
    assert.equal(orch.defaultReasoningEffort, null);
    assert.equal(orch.contextWindow, 1_048_576);

    const codex = { request: async () => ({ thread: { id: 't-orch', cwd: root, turns: [] } }) };
    await bridge.startExternalTurn({
      threadId: 't-orch',
      params: { threadId: 't-orch', model: 'agy/gemini-pro-orchestrator', effort: 'high', input: [{ type: 'text', text: 'run task' }] },
      codex,
      stateDir: root,
    });
    for (let i = 0; i < 100 && !fs.existsSync(argsLog); i += 1) await new Promise((r) => setTimeout(r, 20));
    const passedArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    assert.equal(passedArgs.includes('--effort'), false, 'must never pass --effort to Orchestrator');
    assert.equal(passedArgs[passedArgs.indexOf('--model') + 1], 'gemini-pro-orchestrator');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unit: getPlatformCapabilities discovers AGY multi-root skills including ~/.agents/skills with .gemini precedence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-agy-skills-'));
  try {
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'ws');
    const mkSkill = (base, name, content) => {
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
    };
    mkSkill(path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), 'builtin-only', '---\nname: builtin-only\ndescription: Builtin skill desc\n---\n');
    mkSkill(path.join(home, '.agents', 'skills'), 'cross-tool-skill', '---\nname: cross-tool-skill\ndescription: >\n  Shared cross-tool\n  agent skill\n---\n');
    mkSkill(path.join(home, '.agents', 'skills'), 'collide-skill', '---\nname: collide-skill\ndescription: From agents global\n---\n');
    mkSkill(path.join(home, '.gemini', 'skills'), 'collide-skill', '---\nname: collide-skill\ndescription: From gemini global\n---\n');
    mkSkill(path.join(workspace, '.agents', 'skills'), 'ws-agent-skill', '---\nname: ws-agent-skill\ndescription: From workspace agents\n---\n');
    mkSkill(path.join(workspace, '.gemini', 'skills'), 'collide-skill', '---\nname: collide-skill\ndescription: From workspace gemini\n---\n');

    const bridge = new ExternalAgentBridge({
      stateDir: path.join(root, 'state'),
      env: { ...process.env, HOME: home, CWEB_GEMINI_HOME: path.join(home, '.gemini') },
    });

    const capsGlobal = await bridge.getPlatformCapabilities({});
    const globalByName = new Map(capsGlobal.agy.skills.map((s) => [s.name, s]));
    assert.equal(globalByName.get('builtin-only')?.description, 'Builtin skill desc');
    assert.equal(globalByName.get('cross-tool-skill')?.description, 'Shared cross-tool agent skill');
    assert.equal(globalByName.get('collide-skill')?.description, 'From gemini global', '~/.gemini/skills overrides ~/.agents/skills');
    assert.equal(globalByName.has('ws-agent-skill'), false);

    const capsWs = await bridge.getPlatformCapabilities({ workspace });
    const wsByName = new Map(capsWs.agy.skills.map((s) => [s.name, s]));
    assert.equal(wsByName.get('ws-agent-skill')?.description, 'From workspace agents');
    assert.equal(wsByName.get('collide-skill')?.description, 'From workspace gemini', 'workspace .gemini/skills overrides global');
    assert.equal(wsByName.get('cross-tool-skill')?.description, 'Shared cross-tool agent skill');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
