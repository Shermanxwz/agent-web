import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

const binary = ['/usr/bin/dsh', '/usr/local/bin/dsh'].find(existsSync);

// Exercise the actual installed SDK, model resolution and adapters. Replace the
// final transport only in a short-lived test process. All keys are synthetic.
function mockTransport(capture) {
  const { appendFileSync } = process.getBuiltinModule('node:fs');
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (req.method === 'GET') return Response.json({ data: [] });
    const body = await req.json();
    const env = Object.keys(process.env).filter(k => /^(?:CWEB_CUSTOM_API_KEY_|DEEPSEEK_API_KEY)/.test(k));
    const authorized = [req.headers.get('x-goog-api-key'), req.headers.get('x-api-key'),
      req.headers.get('authorization')?.replace(/^Bearer /, ''), url.searchParams.get('key')].includes('fixture-account');
    appendFileSync(capture, JSON.stringify({ origin: url.origin, path: url.pathname, model: body.model, env, authorized }) + '\n');
    let frames;
    if (/\/responses$/.test(url.pathname)) {
      const output = { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed', content: [
        { type: 'output_text', text: 'WIRE_OK', annotations: [] }] };
      frames = [
        { type: 'response.created', response: { id: 'resp_1', model: body.model, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'WIRE_OK' },
        { type: 'response.output_item.done', output_index: 0, item: output },
        { type: 'response.completed', response: { id: 'resp_1', model: body.model, status: 'completed', output: [output],
          usage: { input_tokens: 24, output_tokens: 3, total_tokens: 27, input_tokens_details: { cached_tokens: 5 } } } },
      ];
    } else if (/\/messages$/.test(url.pathname)) {
      frames = [
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', model: body.model, type: 'message',
          content: [], stop_reason: null, usage: { input_tokens: 24, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'WIRE_OK' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ];
    } else if (url.pathname.includes(':streamGenerateContent')) {
      frames = [{ candidates: [{ content: { role: 'model', parts: [{ text: 'WIRE_OK' }] }, index: 0, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 24, candidatesTokenCount: 3, totalTokenCount: 27 } }];
    } else {
      const base = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model };
      frames = [
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'WIRE_OK' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 24, completion_tokens: 3, total_tokens: 27 } },
      ];
    }
    const data = frames.map(f => (f.type ? 'event: ' + f.type + '\n' : '') + 'data: ' + JSON.stringify(f) + '\n\n').join('');
    return new Response(data + (url.pathname.endsWith('/chat/completions') ? 'data: [DONE]\n\n' : ''),
      { headers: { 'content-type': 'text/event-stream' } });
  };
}

test('the installed Harness uses each native protocol and never receives sibling keys', { skip: !binary, timeout: 150000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-native-wire-'));
  const file = name => path.join(dir, name);
  const cli = realpathSync(binary);
  await writeFile(file('preload.mjs'), `import { createRequire } from 'node:module';
const { MockAgent, setGlobalDispatcher } = createRequire(${JSON.stringify(cli)})('undici');
const mock = new MockAgent(); mock.disableNetConnect(); setGlobalDispatcher(mock);
(${mockTransport.toString()})(${JSON.stringify(file('wire.jsonl'))});
`);
  await writeFile(file('dsh'), `#!/bin/sh\nexec "${process.execPath}" --import "${file('preload.mjs')}" "${cli}" "$@"\n`, { mode: 0o755 });
  const notes = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir, publishNotification: n => notes.push(n),
    env: { HOME: dir, PATH: process.env.PATH, CWEB_DSH_BIN: file('dsh'), CWEB_DSH_HOME: file('.dsh'),
      CWEB_CUSTOM_API_KEY_FORBIDDEN: 'fixture-leak', GOOGLE_API_KEY: 'wrong-key',
      DEEPSEEK_API_KEY: 'wrong-key', CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '200', CWEB_EXTERNAL_STALL_RETRIES: '0' },
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => { await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
  const store = bridge.customProviders;
  // The shell wrapper is only a test launcher. Read the binary's real catalog.
  store.dshBin = () => binary;
  const variants = [
    ['openai', 'gpt-4.1', 'https://api.openai.com', '/v1/responses'],
    ['anthropic', 'claude-sonnet-4-5', 'https://api.anthropic.com', '/v1/messages'],
    ['google', 'gemini-2.5-flash', 'https://generativelanguage.googleapis.com', '/v1beta/models/gemini-2.5-flash:streamGenerateContent'],
    ['openrouter', 'anthropic/claude-sonnet-4.5', 'https://openrouter.ai', '/api/v1/messages'],
    ['openrouter', 'synthetic/model', 'https://openrouter.ai', '/api/v1/chat/completions'],
  ];
  await store.save({ id: 'other', preset: 'openai', apiKey: 'sibling-key', models: [{ id: 'gpt-4.1' }] });
  for (const [preset, id, origin, pathname] of variants) {
    await t.test(preset + '/' + id, { timeout: 25000 }, async () => {
      const model = 'custom/' + preset + '/' + id;
      const threadId = 'wire-' + variants.findIndex(row => row[1] === id);
      await store.save({ preset, apiKey: 'fixture-account', models: [{ id, contextWindow: 65536, maxOutputTokens: 2048 }] });
      await bridge.startExternalTurn({ threadId, stateDir: dir, suppressRawMemorySpool: true,
        params: { threadId, model, input: [{ type: 'text', text: 'Isolated protocol smoke test' }], sandboxPolicy: { type: 'readOnly' } },
        codex: { request: async () => ({ thread: { id: threadId, cwd: dir, turns: [] } }) } });
      const completed = () => notes.find(n => n.method === 'turn/completed' && n.params.threadId === threadId)?.params.turn;
      const deadline = Date.now() + 21000;
      while (!completed() && Date.now() < deadline) await delay(40);
      assert.equal(completed()?.status, 'completed', completed()?.error?.message);
      assert.ok(completed().items.some(i => i.type === 'agentMessage' && i.text === 'WIRE_OK'));
      const req = JSON.parse((await readFile(file('wire.jsonl'), 'utf8')).trim().split('\n').at(-1));
      assert.deepEqual(req.env, ['CWEB_CUSTOM_API_KEY_' + preset.toUpperCase()]);
      assert.equal(req.authorized, true);
      assert.equal(req.origin, origin);
      assert.equal(req.path, pathname);
      if (preset !== 'google') assert.equal(req.model, id);
    });
  }
});

test('a rejected native turn keeps HTTP diagnostics without disclosing an echoed key', { skip: !binary, timeout: 45000 }, async t => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-native-auth-'));
  const notes = [];
  const secret = 'synthetic-rejected-credential';
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(401, {
      'content-type': 'application/json', 'x-request-id': 'trace-unauthorized',
      'set-cookie': 'never-export', 'x-ratelimit-remaining-requests': '0',
    });
    res.end(JSON.stringify({ error: { code: 'access_denied', type: 'authentication_error', message: 'Invalid key ' + secret } }));
  });
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir, publishNotification: message => notes.push(message),
    env: { HOME: dir, PATH: process.env.PATH, CWEB_DSH_BIN: binary, CWEB_DSH_HOME: path.join(dir, '.dsh'),
      CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '200', CWEB_EXTERNAL_STALL_RETRIES: '0' },
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => {
    await bridge.prepareShutdown();
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await bridge.customProviders.save({ id: 'fixture', apiKey: secret, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    models: [{ id: 'auth-fixture', contextWindow: 65536, maxOutputTokens: 2048 }] });
  const threadId = 'wire-error';
  await bridge.startExternalTurn({ threadId, stateDir: dir, suppressRawMemorySpool: true, sandboxReadOnly: true,
    params: { threadId, model: 'custom/fixture/auth-fixture', input: [{ type: 'text', text: 'Check denial' }] },
    codex: { request: async () => ({ thread: { id: threadId, cwd: dir, turns: [] } }) } });
  const completed = () => notes.find(n => n.method === 'turn/completed' && n.params.threadId === threadId)?.params.turn;
  const deadline = Date.now() + 30000;
  while (!completed() && Date.now() < deadline) await delay(50);
  assert.equal(completed()?.status, 'failed');
  const report = completed()?.error?.upstream;
  assert.equal(report?.status, 401);
  assert.equal(report?.headers?.['x-request-id'], 'trace-unauthorized');
  assert.equal(report?.fields?.error?.code, 'access_denied');
  assert(!JSON.stringify(notes).includes(secret), 'key echoed to browser');
  assert(!JSON.stringify(notes).includes('never-export'));
  assert(!JSON.stringify(await bridge.readLedger(threadId, dir, { readonly: true })).includes(secret), 'key echoed to ledger');
});
