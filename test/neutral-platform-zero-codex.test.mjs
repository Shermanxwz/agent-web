import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { NeutralThreadStore, neutralThreadStorePath } from '../src/neutral-thread-store.mjs';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function makeFakeAgyBin(binPath, logPath) {
  writeExecutable(binPath, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('agy 1.5.20-fixture');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ authenticated: true, email: 'zero-codex@example.com' }));
  process.exit(0);
}
if (args[0] === 'acp') {
  // Minimal JSON-RPC over stdio ACP stub
  let buf = '';
  process.stdin.setEncoding('utf8');
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  let sessionCounter = 0;
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'agy-fixture', version: '1.5.20' } } });
      } else if (msg.method === 'session/new') {
        sessionCounter += 1;
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-zero-sess-' + sessionCounter } });
      } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        const sid = msg.params?.sessionId || 'agy-zero-sess-1';
        const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
        const userText = promptBlocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\\n');
        fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ sessionId: sid, text: userText }) + '\\n');
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Zero-Codex AGY Reply: ' + userText.slice(-80) } },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.id != null) {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  });
  return;
}
// Non-ACP fallback (stream-json format used by agy CLI)
const promptArg = args[args.length - 1] || '';
console.log(JSON.stringify({ type: 'step_update', text_delta: 'Zero-Codex AGY Reply: ' + promptArg.slice(-80) }));
console.log(JSON.stringify({ type: 'result', conversation_id: 'agy-zero-cli-1', output: 'Zero-Codex AGY Reply: ' + promptArg.slice(-80) }));
`);
}

async function waitForHealth(origin, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastInfo = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/readyz`);
      const text = await res.text();
      lastInfo = `HTTP ${res.status}: ${text}`;
      if (res.status === 200) return JSON.parse(text);
    } catch (err) {
      lastInfo = String(err?.message || err);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Server at ${origin} did not become ready within ${timeoutMs}ms (last: ${lastInfo})`);
}

test('Zero-Codex mode (CWEB_DISABLE_CODEX=1 + missing codex binary) runs full neutral platform end-to-end', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-zero-codex-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const stateDir = path.join(root, 'state');
  const workspaceDir = path.join(root, 'workspace');
  const homeDir = path.join(root, 'home');
  const agyBin = path.join(root, 'bin', 'agy');
  const agyLog = path.join(root, 'agy-calls.jsonl');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
  // Mark AGY authenticated via oauth_creds.json
  fs.writeFileSync(path.join(homeDir, '.gemini', 'oauth_creds.json'), JSON.stringify({
    access_token: 'fixture-token',
    refresh_token: 'fixture-refresh',
    expiry_date: Date.now() + 3600_000,
  }));
  makeFakeAgyBin(agyBin, agyLog);

  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: path.resolve(new URL('..', import.meta.url).pathname),
    env: {
      ...process.env,
      HOME: homeDir,
      CWEB_GEMINI_HOME: '',
      CWEB_DSH_HOME: '',
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '0',
      CWEB_STATE_DIR: stateDir,
      CWEB_WORKSPACE: workspaceDir,
      CWEB_DISABLE_CODEX: '1',
      CWEB_CODEX_BIN: '/nonexistent/codex-definitely-missing',
      CWEB_AGY_BIN: agyBin,
      CWEB_DSH_BIN: '/nonexistent/dsh',
      CWEB_CHATGPT_UPSTREAMS_FILE: path.join(root, 'no-upstreams.json'),
      CWEB_SCHEDULE_TICK_MS: '120',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });

  const readyz = await waitForHealth(origin);
  assert.equal(readyz.status, 'ready', logs);
  assert.equal(readyz.mode, 'neutral-only');

  const headers = { 'content-type': 'application/json', origin };
  const rpc = async (method, params = {}) => {
    const res = await fetch(`${origin}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, params }) });
    const body = await res.json();
    return { status: res.status, body };
  };

  // 1. /api/meta & /api/methods report healthy neutral-only platform
  const meta = await (await fetch(`${origin}/api/meta`)).json();
  assert.equal(meta.status, 'ready');
  assert.equal(meta.error, null);
  assert.equal(meta.platform.mode, 'neutral-only');
  assert.equal(meta.platform.codexEnabled, false);
  assert.equal(meta.platform.codexAvailable, false);
  assert.equal(meta.schema.neutralFallback, true);
  assert.equal(meta.schema.codexVersion, 'neutral-platform');

  const methods = await (await fetch(`${origin}/api/methods`)).json();
  assert.ok(methods.requests.some((r) => r.method === 'thread/start'));
  assert.ok(methods.requests.some((r) => r.method === 'fs/writeFile'));
  assert.equal(methods.requests.some((r) => r.method === 'config/read'), false, 'NeutralSchemaRegistry omits Codex-only config/read');

  // 2. /api/external-auth exposes Codex disabled + unified engine health map
  const auth = await (await fetch(`${origin}/api/external-auth`)).json();
  assert.equal(auth.codex.enabled, false);
  assert.equal(auth.codex.available, false);
  assert.equal(auth.platform.mode, 'neutral-only');
  assert.equal(auth.engines.codex.status, 'disabled');

  // 3. Graceful Codex-disabled account/capability RPCs
  const acctRead = await rpc('account/read', {});
  assert.equal(acctRead.status, 200);
  assert.equal(acctRead.body.result.engineDisabled, true);
  assert.equal(acctRead.body.result.account, null);

  // 4. model/list returns external models only
  const modelsRes = await rpc('model/list', {});
  assert.equal(modelsRes.status, 200);
  const models = modelsRes.body.result.data;
  assert.ok(models.some((m) => m.model === 'agy/gemini-4-argon'));
  assert.equal(models.some((m) => /^gpt-/.test(m.model)), false);

  // 5. thread/start: AGY succeeds natively; GPT fails cleanly with 503 CODEX_ENGINE_DISABLED; omitted model picks external fallback
  const badGptStart = await rpc('thread/start', { cwd: workspaceDir, model: 'gpt-5.4' });
  assert.equal(badGptStart.status, 503);
  assert.equal(badGptStart.body.error, 'CODEX_ENGINE_DISABLED');

  const startAgy = await rpc('thread/start', { cwd: workspaceDir, model: 'agy/gemini-4-argon', name: 'Zero Codex Session' });
  assert.equal(startAgy.status, 200);
  const tid = startAgy.body.result.thread.id;
  assert.equal(startAgy.body.result.thread.origin, 'neutral');
  assert.equal(startAgy.body.result.thread.name, 'Zero Codex Session');

  const startAuto = await rpc('thread/start', { cwd: workspaceDir });
  assert.equal(startAuto.status, 200);
  const autoTid = startAuto.body.result.thread.id;
  assert.ok(String(startAuto.body.result.thread.model || '').startsWith('agy/'));

  // 6. Full thread lifecycle: list, pagination, search, rename, archive, unarchive, resume
  const listed1 = await rpc('thread/list', { limit: 1, archived: false });
  assert.equal(listed1.status, 200);
  assert.equal(listed1.body.result.data.length, 1);
  assert.ok(listed1.body.result.nextCursor?.startsWith('cweb-neutral:'));

  const listed2 = await rpc('thread/list', { limit: 1, archived: false, cursor: listed1.body.result.nextCursor });
  assert.equal(listed2.body.result.data.length, 1);
  assert.equal(listed2.body.result.nextCursor, null);

  const renamed = await rpc('thread/name/set', { threadId: tid, name: 'Renamed Neutral' });
  assert.equal(renamed.status, 200);

  const searched = await rpc('thread/list', { searchTerm: 'Renamed Neutral' });
  assert.deepEqual(searched.body.result.data.map((r) => r.id), [tid]);

  await rpc('thread/archive', { threadId: autoTid });
  const archivedList = await rpc('thread/list', { archived: true });
  assert.deepEqual(archivedList.body.result.data.map((r) => r.id), [autoTid]);
  await rpc('thread/unarchive', { threadId: autoTid });

  const resumed = await rpc('thread/resume', { threadId: tid });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.result.thread.id, tid);

  // 7. turn/start executes AGY turn & persists in ledger; GPT turn returns 503 CODEX_ENGINE_DISABLED
  const badGptTurn = await rpc('turn/start', {
    threadId: tid,
    model: 'gpt-5.4',
    input: [{ type: 'text', text: 'Should fail cleanly' }],
  });
  assert.equal(badGptTurn.status, 503);
  assert.equal(badGptTurn.body.error, 'CODEX_ENGINE_DISABLED');

  const agyTurn = await rpc('turn/start', {
    threadId: tid,
    model: 'agy/gemini-4-argon',
    clientUserMessageId: 'zero-codex-turn-1',
    input: [{ type: 'text', text: 'Hello neutral world!' }],
  });
  assert.equal(agyTurn.status, 200, JSON.stringify(agyTurn.body));
  assert.ok(agyTurn.body.result.turn.id.startsWith('turn-ext-'));

  let readTurns = [];
  for (let i = 0; i < 60; i += 1) {
    const r = await rpc('thread/read', { threadId: tid, includeTurns: true });
    readTurns = r.body.result?.thread?.turns || [];
    if (readTurns.some((turn) => turn.status === 'completed')) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(readTurns.length, 1);
  assert.equal(readTurns[0].status, 'completed');
  assert.match(JSON.stringify(readTurns[0]), /Zero-Codex AGY Reply/);

  // 8. Attachments upload directly without Codex binary
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const uploadRes = await fetch(`${origin}/api/attachments`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'image/png',
      'content-length': String(pngBytes.length),
      'X-CWEB-Workspace': encodeURIComponent(workspaceDir),
      'X-CWEB-Batch': encodeURIComponent('upload-11223344'),
      'X-CWEB-File': encodeURIComponent('file-11223344'),
      'X-CWEB-Filename': encodeURIComponent('pixel.png'),
    },
    body: pngBytes,
  });
  assert.equal(uploadRes.status, 200);
  const uploadBody = await uploadRes.json();
  assert.equal(uploadBody.attachment.localImagePreviewReady, true);
  assert.equal(fs.existsSync(uploadBody.attachment.path), true);

  // 9. Schedules work end-to-end on neutral threads in zero-Codex mode
  const schedTargets = await (await fetch(`${origin}/api/schedules?targets=1`)).json();
  assert.ok(Array.isArray(schedTargets.targets) && schedTargets.targets.some((row) => row.id === tid), `neutral thread appears in schedule targets: ${JSON.stringify(schedTargets)}`);

  const createSched = await fetch(`${origin}/api/schedules`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'Zero Codex Ping',
      prompt: 'Scheduled check in zero-codex mode',
      model: 'agy/gemini-4-argon',
      kind: 'once',
      at: Date.now() + 200,
      zone: 'UTC',
      targetThreadId: tid,
    }),
  });
  assert.equal(createSched.status, 201, JSON.stringify(await createSched.clone().text()));
  const createdSched = await createSched.json();
  let schedDone = false;
  let lastJobState = null;
  for (let i = 0; i < 80; i += 1) {
    const histRes = await (await fetch(`${origin}/api/schedules`)).json();
    const job = (histRes.jobs || []).find((j) => j.id === createdSched.job.id);
    lastJobState = job;
    if (job?.last?.status === 'completed') { schedDone = true; break; }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.equal(schedDone, true, `scheduled job dispatched and completed on neutral thread without Codex (last: ${JSON.stringify(lastJobState)})`);

  // 10. thread/delete cleans up neutral store + ledger
  const delRes = await rpc('thread/delete', { threadId: tid });
  assert.equal(delRes.status, 200);
  const afterDel = await rpc('thread/list', { archived: false });
  assert.equal(afterDel.body.result.data.some((r) => r.id === tid), false);
});

test('Missing codex binary automatically degrades gracefully to neutral-only mode unless CWEB_REQUIRE_CODEX=1', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-auto-fallback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'state');
  const workspaceDir = path.join(root, 'workspace');
  const homeDir = path.join(root, 'home');
  const agyBin = path.join(root, 'bin', 'agy');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  makeFakeAgyBin(agyBin, path.join(root, 'agy.log'));

  const threadFile = neutralThreadStorePath(stateDir);
  const store = new NeutralThreadStore(threadFile);
  const mixed = store.create({ cwd: workspaceDir, model: 'agy/gemini-4-argon' });
  store.attachCodexThread(mixed.id, 'native-history-unavailable');
  const standalone = store.create({ cwd: workspaceDir, model: 'agy/gemini-4-argon' });

  // A. Default (CWEB_REQUIRE_CODEX unset): boots into neutral-only mode!
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: path.resolve(new URL('..', import.meta.url).pathname),
    env: {
      ...process.env,
      HOME: homeDir,
      CWEB_GEMINI_HOME: '',
      CWEB_DSH_HOME: '',
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '0',
      CWEB_STATE_DIR: stateDir,
      CWEB_WORKSPACE: workspaceDir,
      CWEB_DISABLE_CODEX: '0',
      CWEB_EXTERNAL_AGENTS: '1',
      CWEB_AGY_BIN: agyBin,
      CWEB_CODEX_BIN: '/nonexistent/codex-missing',
      CWEB_CHATGPT_UPSTREAMS_FILE: path.join(root, 'no-upstreams.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });

  const ready = await waitForHealth(origin, 10000).catch((err) => {
    throw new Error(`${err.message}\nLOGS:\n${logs}`);
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.mode, 'neutral-only');

  const meta = await (await fetch(`${origin}/api/meta`)).json();
  assert.equal(meta.platform.codexEnabled, true);
  assert.equal(meta.platform.codexAvailable, false);
  assert.equal(meta.platform.mode, 'neutral-only');

  // The native half of a mixed thread must remain recoverable after an outage.
  const roll = threadId => fetch(origin + '/api/thread-rollover', {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ threadId }),
  });
  const blocked = await roll(mixed.id);
  assert.equal(blocked.status, 503, await blocked.clone().text());
  assert.equal((await blocked.json()).error, 'CODEX_ENGINE_DISABLED');
  assert.equal(new NeutralThreadStore(threadFile).get(mixed.id).codexThreadId, 'native-history-unavailable');
  const rolled = await roll(standalone.id);
  assert.equal(rolled.status, 200, await rolled.clone().text());
  assert.notEqual((await rolled.json()).newThreadId, standalone.id);

  // B. Strict opt-in (CWEB_REQUIRE_CODEX=1): exits fail-closed with code 3
  const strictPort = await getFreePort();
  const strictExit = await new Promise((resolve) => {
    const strict = spawn(process.execPath, ['src/server.mjs'], {
      cwd: path.resolve(new URL('..', import.meta.url).pathname),
      env: {
        ...process.env,
        HOME: homeDir,
        CWEB_HOST: '127.0.0.1',
        CWEB_PORT: String(strictPort),
        CWEB_REQUIRE_AUTH: '0',
        CWEB_STATE_DIR: path.join(root, 'state-strict'),
        CWEB_WORKSPACE: workspaceDir,
        CWEB_REQUIRE_CODEX: '1',
        CWEB_CODEX_BIN: '/nonexistent/codex-missing',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    strict.on('exit', (code) => resolve(code));
  });
  assert.equal(strictExit, 3);
});
