import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { SharedMcpRelay, SHARED_MCP_NAME } from '../src/shared-mcp.mjs';
import {
  agyCapabilitiesSupportHttpMcp,
  agyCapabilitiesSupportMultimodalPrompt,
  agyCapabilitiesSupportEmbeddedContext,
  agyCapabilitiesSupportAutoReview,
  buildAgySharedMcpAcpServers,
  buildAgyPromptBlocks,
  detectSupportedAudioMimeType,
  detectSupportedResourceMediaMimeType,
  detectSupportedAgyMediaMimeType,
  extractAgyAutoReview,
  sanitizeAgyConversationMedia,
  AgyAcpSessionPool,
  normalizeAgyAvailableCommands,
} from '../src/agy-acp-client.mjs';

const ONE_BY_ONE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

function pbVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  while (v >= 0x80n) { bytes.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}
const pbTag = (f, w) => pbVarint((BigInt(f) << 3n) | BigInt(w));
const pbVarintField = (f, v) => Buffer.concat([pbTag(f, 0), pbVarint(v)]);
const pbBytesField = (f, s) => {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(String(s), 'utf8');
  return Buffer.concat([pbTag(f, 2), pbVarint(b.length), b]);
};
function buildStep({ promptText, metadata = 'meta-bytes', mediaEntries = [] }) {
  const parts = [pbBytesField(2, promptText)];
  for (const m of mediaEntries) {
    const mp = [pbBytesField(1, m.mimeType || 'image/png')];
    if (m.data) mp.push(pbBytesField(2, m.data));
    if (m.uri) mp.push(pbBytesField(5, m.uri));
    parts.push(pbBytesField(9, Buffer.concat(mp)));
  }
  return Buffer.concat([pbVarintField(1, 14), pbVarintField(4, 3), pbBytesField(5, metadata), pbBytesField(19, Buffer.concat(parts))]);
}
async function until(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('Timed out');
}

test('AGY 1.5.27 HTTP MCP capability builds native HTTP mcpServers without affecting legacy AGY stdio', () => {
  const env = { CWEB_SHARED_MCP_URL: 'http://127.0.0.1:43123/rpc', CWEB_SHARED_MCP_LEASE: 'a'.repeat(64) };
  const caps = {
    mcpCapabilities: { http: true },
    promptCapabilities: { image: true, audio: true, embeddedContext: true },
    _meta: { antigravity: { autoReview: true } },
  };
  assert.equal(agyCapabilitiesSupportHttpMcp(caps), true);
  assert.equal(agyCapabilitiesSupportMultimodalPrompt(caps), true);
  assert.equal(agyCapabilitiesSupportEmbeddedContext(caps), true);
  assert.equal(agyCapabilitiesSupportAutoReview(caps), true);

  assert.deepEqual(buildAgySharedMcpAcpServers(env, caps), [{
    type: 'http',
    name: SHARED_MCP_NAME,
    url: 'http://127.0.0.1:43123/rpc',
    headers: [{ name: 'Authorization', value: `Bearer ${'a'.repeat(64)}` }],
  }]);

  const legacySpec = buildAgySharedMcpAcpServers(env, { loadSession: true });
  assert.equal('type' in legacySpec[0], false);
  assert.equal(typeof legacySpec[0].command, 'string');
});

test('AGY 1.5.27 multimodal prompt blocks and SQLite sanitizer support PDF, audio, and video while filtering XLSX and fake extensions', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-1527-mm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pngBuf = Buffer.from(ONE_BY_ONE_PNG_B64, 'base64');
  const pdfBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
  const wavBuf = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4, 36), Buffer.from('WAVEfmt ', 'ascii'), Buffer.alloc(24, 0)]);
  const mp3Buf = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(16, 0)]);
  const mp4Buf = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom', 'ascii'), Buffer.alloc(16, 0)]);
  const xlsxBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('xl/workbook.xml')]);

  assert.equal(detectSupportedAudioMimeType(wavBuf), 'audio/wav');
  assert.equal(detectSupportedAudioMimeType(mp3Buf), 'audio/mpeg');
  assert.equal(detectSupportedResourceMediaMimeType(pdfBuf), 'application/pdf');
  assert.equal(detectSupportedResourceMediaMimeType(mp4Buf), 'video/mp4');
  assert.equal(detectSupportedAgyMediaMimeType(xlsxBuf), null);

  const pngPath = path.join(dir, 'img.png');
  const pdfPath = path.join(dir, 'doc.pdf');
  const wavPath = path.join(dir, 'clip.wav');
  const mp4Path = path.join(dir, 'demo.mp4');
  const xlsxPath = path.join(dir, 'sheet.xlsx');
  const fakePngPath = path.join(dir, 'fake.png');
  await Promise.all([
    writeFile(pngPath, pngBuf),
    writeFile(pdfPath, pdfBuf),
    writeFile(wavPath, wavBuf),
    writeFile(mp4Path, mp4Buf),
    writeFile(xlsxPath, xlsxBuf),
    writeFile(fakePngPath, xlsxBuf),
  ]);

  const caps1527 = { promptCapabilities: { image: true, audio: true, embeddedContext: true } };
  const blocks = await buildAgyPromptBlocks('Review all media', [
    pngPath, wavPath, pdfPath, mp4Path, xlsxPath, fakePngPath,
  ], { agentCapabilities: caps1527 });

  assert.deepEqual(blocks.map((b) => b.type), ['image', 'audio', 'resource', 'resource', 'text']);
  assert.equal(blocks[1].mimeType, 'audio/wav');
  assert.equal(blocks[2].resource.mimeType, 'application/pdf');
  assert.equal(blocks[2].resource.uri, pathToFileURL(pdfPath).href);
  assert.equal(blocks[3].resource.mimeType, 'video/mp4');

  const capped = await buildAgyPromptBlocks('Budget', [pdfPath], { agentCapabilities: caps1527, maxInlineMediaBytes: 10 });
  assert.deepEqual(capped, [{ type: 'text', text: 'Budget' }]);

  const sid = 'sess-1527-mm';
  const geminiHome = path.join(dir, '.gemini');
  const convDir = path.join(geminiHome, 'antigravity-cli', 'conversations');
  await mkdir(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${sid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const ins = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  const sPdf = buildStep({ promptText: 'p-pdf', mediaEntries: [{ mimeType: 'application/pdf', data: pdfBuf }] });
  const sWav = buildStep({ promptText: 'p-wav', mediaEntries: [{ mimeType: 'audio/wav', data: wavBuf }] });
  const sMp4 = buildStep({ promptText: 'p-mp4', mediaEntries: [{ mimeType: 'video/mp4', data: mp4Buf }] });
  const sXlsx = buildStep({ promptText: 'p-xlsx', mediaEntries: [{ mimeType: 'application/octet-stream', data: xlsxBuf }] });
  const sFakeImg = buildStep({ promptText: 'p-fake', mediaEntries: [{ mimeType: 'image/png', data: pdfBuf }] });
  ins.run(0, 14, sPdf);
  ins.run(1, 14, sWav);
  ins.run(2, 14, sMp4);
  ins.run(3, 14, sXlsx);
  ins.run(4, 14, sFakeImg);
  db.close();

  const res = await sanitizeAgyConversationMedia(sid, { geminiHomes: [geminiHome] });
  assert.equal(res.modifiedSteps, 2);

  const dbCheck = new DatabaseSync(dbPath);
  const rows = dbCheck.prepare('SELECT idx, step_payload FROM steps ORDER BY idx ASC').all();
  dbCheck.close();
  assert.equal(Buffer.compare(Buffer.from(rows[0].step_payload), sPdf), 0);
  assert.equal(Buffer.compare(Buffer.from(rows[1].step_payload), sWav), 0);
  assert.equal(Buffer.compare(Buffer.from(rows[2].step_payload), sMp4), 0);
  assert.equal(Buffer.from(rows[3].step_payload).includes(Buffer.from('xl/workbook.xml')), false);
  assert.equal(Buffer.from(rows[4].step_payload).includes(Buffer.from('%PDF-1.7')), false);
});

test('ExternalAgentBridge connects AGY 1.5.27 over native HTTP MCP, sends multimodal PDF/audio blocks, and surfaces autoReview metadata', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-agy-1527-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pdfPath = path.join(dir, 'spec.pdf');
  const wavPath = path.join(dir, 'note.wav');
  await writeFile(pdfPath, Buffer.from('%PDF-1.5\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8'));
  await writeFile(wavPath, Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4, 36), Buffer.from('WAVEfmt ', 'ascii'), Buffer.alloc(24, 0)]));

  const relay = new SharedMcpRelay();
  t.after(() => relay.close());

  const binary = path.join(dir, 'agy');
  const rpcLogFile = path.join(dir, 'rpc.jsonl');
  const geminiHome = path.join(dir, '.gemini');
  await mkdir(path.join(geminiHome, 'antigravity-cli'), { recursive: true });
  await writeFile(path.join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token'), '{"access_token":"ok"}');

  const mockScript = `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
if (process.argv[2] === 'models') {
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n');
  process.exit(0);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
let savedMcp = [];
let nextId = 1;
const pending = new Map();
const callClient = (method, params) => new Promise((resolve) => {
  const id = 'perm-' + (nextId++);
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.result !== undefined && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  fs.appendFileSync(${JSON.stringify(rpcLogFile)}, JSON.stringify(msg) + '\\n');
  if (msg.method === 'initialize') {
    return reply(msg.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        sessionCapabilities: { resume: {}, close: {}, additionalDirectories: {}, fork: {} },
        _meta: { antigravity: { autoReview: true, systemPrompt: { append: true } } },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
    });
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    savedMcp = msg.params?.mcpServers || [];
    return reply(msg.id, {
      sessionId: 'sess-e2e-1527',
      modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon-high', options: [{ value: 'gemini-4-neon-high' }] }],
    });
  }
  if (['session/set_mode', 'session/set_config_option', 'session/close'].includes(msg.method)) return reply(msg.id, {});
  if (msg.method === 'session/prompt') {
    const httpSrv = savedMcp.find((s) => s.type === 'http' && s.name === 'cweb_chatgpt');
    const authHeader = httpSrv?.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value || '';
    const mcpRes = await fetch(httpSrv.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }).then((r) => r.json());
    const toolCount = Array.isArray(mcpRes?.result?.tools) ? mcpRes.result.tools.length : 0;

    notify('session/update', {
      sessionId: 'sess-e2e-1527',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-lazy-mcp',
        name: 'call_mcp_tool',
        args: { ServerName: 'cweb_chatgpt', ToolName: 'call_tool', Arguments: { name: 'memory_status_1234567890', arguments: {} } },
        status: 'completed',
        rawOutput: 'tools=' + toolCount,
        _meta: { antigravity: { autoReview: { decision: 'approved', mode: 'accept-edits' } } },
      },
    });

    await callClient('session/request_permission', {
      sessionId: 'sess-e2e-1527',
      toolCall: { sessionUpdate: 'tool_call', toolCallId: 'tc-cmd-esc', name: 'run_command', kind: 'execute', title: 'echo check', args: { CommandLine: 'echo check' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      _meta: { antigravity: { autoReview: { decision: 'escalated', mode: 'accept-edits', trigger: { type: 'default_fallback' } } } },
    });

    notify('session/update', {
      sessionId: 'sess-e2e-1527',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-cmd-esc',
        name: 'run_command',
        kind: 'execute',
        status: 'completed',
        args: { CommandLine: 'echo check' },
        rawOutput: 'check',
        _meta: { antigravity: { autoReview: { decision: 'escalated', mode: 'accept-edits', trigger: { type: 'default_fallback' } } } },
      },
    });

    notify('session/update', { sessionId: 'sess-e2e-1527', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done:' + toolCount } } });
    return reply(msg.id, { stopReason: 'end_turn' });
  }
});
`;
  await writeFile(binary, mockScript, { mode: 0o755 });

  const messages = [];
  const serverRequests = [];
  const bridge = new ExternalAgentBridge({
    getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_GEMINI_HOME: geminiHome, CWEB_AGY_BIN: binary, CWEB_AGY_ACP: '1', CWEB_EXTERNAL_AGENTS: '1' },
    createSharedMcp: ({ threadId, readOnly }) => relay.open({ threadId, readOnly, request: async () => ({ data: [] }) }),
    publishNotification: (m) => messages.push(structuredClone(m)),
    publishServerRequest: (r) => {
      serverRequests.push(structuredClone(r));
      setImmediate(() => bridge.respondToServerRequest(r.id, { decision: 'accept' }));
    },
  });
  t.after(() => bridge.prepareShutdown());

  const fakeClient = {
    request: async (method) => {
      if (method === 'thread/read') return { thread: { id: 't-1527', cwd: dir, turns: [] } };
      if (method === 'mcpServerStatus/list' || method === 'app/list') return { data: [] };
      if (method === 'config/read') return { config: {} };
      return {};
    },
  };

  await bridge.startExternalTurn({
    threadId: 't-1527',
    autonomous: false,
    codex: fakeClient,
    params: {
      model: 'agy/gemini-4-neon-high',
      input: [{ type: 'text', text: `Check files:\n- ${pdfPath}\n- ${wavPath}` }],
    },
  });

  await until(() => !bridge.activeRuns.size);

  const rpcs = (await readFile(rpcLogFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const sessionNew = rpcs.find((r) => r.method === 'session/new');
  assert.equal(sessionNew.params.mcpServers[0].type, 'http');
  assert.equal(sessionNew.params.mcpServers[0].name, 'cweb_chatgpt');
  assert.match(sessionNew.params.mcpServers[0].headers[0].value, /^Bearer [a-f0-9]{64}$/);

  const promptCall = rpcs.find((r) => r.method === 'session/prompt');
  assert.deepEqual(promptCall.params.prompt.map((b) => b.type), ['resource', 'audio', 'text']);
  assert.equal(promptCall.params.prompt[0].resource.mimeType, 'application/pdf');
  assert.equal(promptCall.params.prompt[1].mimeType, 'audio/wav');

  assert.equal(serverRequests.length, 1);
  assert.deepEqual(serverRequests[0].params.autoReview, {
    decision: 'escalated',
    approved: false,
    mode: 'accept-edits',
    trigger: { type: 'default_fallback' },
  });

  const completedItems = messages.filter((m) => m.method === 'item/completed').map((m) => m.params?.item);
  const mcpItem = completedItems.find((i) => i?.type === 'mcpToolCall');
  assert.equal(mcpItem?.tool, 'memory_status');
  assert.deepEqual(mcpItem?.autoReview, { decision: 'approved', approved: true, mode: 'accept-edits' });

  const cmdItem = completedItems.find((i) => i?.type === 'commandExecution');
  assert.equal(cmdItem?.autoReview?.decision, 'escalated');
  assert.equal(cmdItem?.autoReview?.trigger?.type, 'default_fallback');

  const finalMsg = completedItems.find((i) => i?.type === 'agentMessage');
  assert.match(finalMsg?.text || '', /done:2/);
  assert.equal(extractAgyAutoReview({}), null);
});


test('normalizeAgyAvailableCommands deduplicates, strips slashes, and keeps inputHint', () => {
  const out = normalizeAgyAvailableCommands([
    { name: '/compact', description: '  Compact   now  ' },
    { name: 'COMPACT', description: 'duplicate' },
    { name: 'bad name', description: 'skip spaces' },
    { name: 'run-workflow', description: 'Run workflow', input: { hint: '  script args  ' } },
    null,
  ]);
  assert.deepEqual(out, [
    { name: 'compact', description: 'Compact now' },
    { name: 'run-workflow', description: 'Run workflow', inputHint: 'script args' },
  ]);
});

test('AgyAcpSessionPool captures available_commands_update and emits deduplicated callback', async () => {
  const fakeScript = path.join(os.tmpdir(), `fake-agy-cmds-${process.pid}-${Date.now()}.mjs`);
  await writeFile(fakeScript, `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sid-cmds-1' } }) + '\\n');
    const note = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sid-cmds-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'goal', description: 'Run until goal completes.' },
            { name: 'schedule', description: 'Schedule recurring tasks.' },
            { name: 'custom-skill', description: 'My custom AGY skill.' },
          ],
        },
      },
    };
    process.stdout.write(JSON.stringify(note) + '\\n');
    process.stdout.write(JSON.stringify(note) + '\\n');
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`, { mode: 0o755 });

  const received = [];
  const pool = new AgyAcpSessionPool({
    env: process.env,
    onAvailableCommands: (cmds, info) => received.push({ cmds, info }),
  });
  try {
    await pool.ensureTurnSession({
      poolKey: 'cmds-test',
      binary: fakeScript,
      cwd: os.tmpdir(),
      stateDir: os.tmpdir(),
      hostGemini: os.tmpdir(),
      baseEnv: process.env,
      rawModel: 'gemini-4-neon',
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(received.length, 1);
    assert.deepEqual(pool.getAvailableCommands().map((c) => c.name), ['goal', 'schedule', 'custom-skill']);
    pool.clearAvailableCommands();
    assert.deepEqual(pool.getAvailableCommands(), []);
  } finally {
    await pool.closeAll({ shuttingDown: true });
    await rm(fakeScript, { force: true }).catch(() => {});
  }
});
