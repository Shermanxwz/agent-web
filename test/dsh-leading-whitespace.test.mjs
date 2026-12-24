import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

test('DSH buffers leading whitespace-only deltas and assistant text blocks before tool calls', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-ws-'));
  const script = path.join(dir, 'mock-dsh.mjs');
  await writeFile(script, `#!/usr/bin/env node
import readline from 'node:readline';
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let sid;
const ev = (type, data) => send({ method: 'session.event', params: { sessionId: sid, event: { type, data } } });
const stream = chunk => send({ method: 'session.stream', params: { sessionId: sid, frame: { type: 'chunk', chunk } } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  const reply = result => send({ id: m.id, result });
  if (m.method === 'session/query') {
    sid = m.params.sessionId;
    return reply(m.params.contentBlocks.at(-1).text.startsWith('/') ? { kind: 'command', execution: { commandId: 'setup', result: { kind: 'success' } } } : { kind: 'turn' });
  }
  if (m.method === 'session/wait') {
    stream({ type: 'reasoning-delta', text: 'Checking' });
    stream({ type: 'text-delta', text: '\\n\\n' });
    ev('tool/call', { callId: 'c1', name: 'bash', arguments: { command: 'echo 1' } });
    ev('tool/result', { callId: 'c1', result: '1' });
    ev('assistant/message', { message: { content: [{ type: 'text', text: '\\n\\n' }] } });
    ev('tool/call', { callId: 'c2', name: 'bash', arguments: { command: 'echo 2' } });
    ev('tool/result', { callId: 'c2', result: '2' });
    stream({ type: 'text-delta', text: '\\n\\n' });
    stream({ type: 'text-delta', text: 'All' });
    stream({ type: 'text-delta', text: ' done' });
    ev('turn/end', { reason: { kind: 'completed' } });
    return reply({});
  }
  reply({});
  if (m.method === 'shutdown') setTimeout(() => process.exit(0), 10);
});
`, { mode: 0o755 });

  const notes = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: script },
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'deepseek/deepseek-v4.1-flash', context_window: 1048576 }] })),
    publishNotification: n => notes.push(n),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => { await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
  await bridge.customProviders.save({
    id: 'vercel',
    name: 'Vercel',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
    apiFormat: 'openai-completions',
    apiKey: 'vck_fixture',
    enabled: true,
    modelIds: ['deepseek/deepseek-v4.1-flash'],
  });
  await bridge.startExternalTurn({
    threadId: 'ws-test',
    params: { model: 'custom/vercel/deepseek/deepseek-v4.1-flash', input: [{ type: 'text', text: 'test' }] },
    codex: { request: async () => ({ thread: { id: 'ws-test', cwd: dir, turns: [] } }) },
    stateDir: dir,
  });

  const deadline = Date.now() + 8000;
  while (!notes.some(n => n.method === 'turn/completed') && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  const final = notes.find(n => n.method === 'turn/completed')?.params.turn;
  assert.equal(final?.status, 'completed');
  const agentMsgs = (final?.items || []).filter(i => i.type === 'agentMessage');
  assert.equal(agentMsgs.length, 1, 'whitespace-only deltas/blocks before tools must not create empty bubbles');
  assert.equal(agentMsgs[0].text.trim(), 'All done');
  const deltas = notes.filter(n => n.method === 'item/agentMessage/delta');
  assert.ok(deltas.every(d => d.params.itemId === agentMsgs[0].id), 'only the real visible message should emit deltas');
  const cmdIndices = final.items.map((it, idx) => it.type === 'commandExecution' ? idx : -1).filter(i => i >= 0);
  assert.equal(cmdIndices.length, 2);
  assert.ok(!final.items.slice(cmdIndices[0], cmdIndices[1]).some(i => i.type === 'agentMessage'), 'tool calls must not be split by blank agentMessage');
});
