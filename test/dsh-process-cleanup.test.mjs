import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

const processAlive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
};

for (const [stage, resistTerm] of [
  ['initialize', false],
  ['session/query', false],
  ['session/wait', false],
  ['session/query', true],
]) {
  test(`DSH ${stage} rejection reaps its processes${resistTerm ? ' with SIGKILL escalation' : ''}`, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-reap-'));
    const pidFile = path.join(dir, 'pids.txt');
    const requests = path.join(dir, 'queries.jsonl');
    const mock = path.join(dir, 'mock-dsh.mjs');
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const readPids = async () => (await readFile(pidFile, 'utf8').catch(() => ''))
      .trim().split('\n').filter(Boolean).map(Number);
    let bridge;
    t.after(async () => {
      await bridge?.prepareShutdown();
      sentinel.kill('SIGKILL');
      for (const pid of await readPids()) {
        if (processAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
      await rm(dir, { recursive: true, force: true });
    });

    await writeFile(mock, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
if (${JSON.stringify(resistTerm)}) process.on('SIGTERM', () => {});
const stage = ${JSON.stringify(stage)};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...value }) + '\\n');
  const isPlan = msg.method === 'session/query' && msg.params.contentBlocks.some((b) => b.type === 'text' && (b.text.startsWith('/plan') || b.text.startsWith('/permission')));
  if (msg.method === stage && !isPlan) {
    if (stage === 'session/query') fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify(msg.params) + '\\n');
    send({ error: { code: -32603, message: 'Connection error.' } });
    return;
  }
  if (msg.method === 'initialize' || msg.method === 'session/resume') send({ result: {} });
  else if (msg.method === 'session/query') {
    send({ result: isPlan ? { kind: 'command', execution: { commandId: 'plan', result: { kind: 'success' } } } : { kind: 'turn' } });
  } else if (msg.method === 'shutdown') { send({ result: {} }); process.exit(0); }
});
`, { mode: 0o755 });

    const notes = [];
    bridge = new ExternalAgentBridge({
      getStateDir: () => dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CWEB_DSH_HOME: path.join(dir, '.dsh'),
        CWEB_DSH_BIN: mock,
        CWEB_EXTERNAL_STALL_RETRIES: '2',
        CWEB_EXTERNAL_TRANSPORT_BACKOFF_MS: '0',
        CWEB_EXTERNAL_UPSTREAM_PROBE_MAX_MS: '1',
      },
      fetchImpl: async () => new Response('{}', { status: 200 }),
      publishNotification: (msg) => notes.push(msg),
      createSharedMcp: async () => ({ env: {}, close() {} }),
    });
    await bridge.customProviders.save({
      id: 'reap', name: 'Local mock', baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'dummy-test-only', models: [{ id: 'reap-model', contextWindow: 32768 }],
    });
    const threadId = 'dsh-reap';
    await bridge.startExternalTurn({
      threadId,
      params: { threadId, model: 'custom/reap/reap-model', input: [{ type: 'text', text: 'Reply without tool use.' }] },
      codex: { request: async () => ({ thread: { id: threadId, cwd: dir, turns: [] } }) },
      stateDir: dir,
    });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !notes.some((n) => n.method === 'turn/completed')) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const completed = notes.find((n) => n.method === 'turn/completed')?.params?.turn;
    assert.equal(completed?.status, 'failed');
    assert.match(completed.error?.message, /after 2 auto-retry attempts/);
    const pids = await readPids();
    assert.equal(pids.length, 3, 'the mock must run an initial leg and two retries');
    if (stage === 'session/query') {
      const queries = (await readFile(requests, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(new Set(queries.map(q => q.sessionId)).size, 3, 'never resume an unaccepted UUID');
      assert.ok(queries.every(q => q.contentBlocks.at(-1).text === 'Reply without tool use.'));
      const ledger = await bridge.readLedger(threadId);
      assert.equal(ledger.dshSessionId, null);
      assert.equal(ledger.handoffPositions.dsh, undefined);
    }
    assert.equal(pids.filter(processAlive).length, 0, 'all owned processes must exit before turn completion');
    await bridge.prepareShutdown();
    assert.equal(bridge.activeRuns.size, 0);
    assert.equal(processAlive(sentinel.pid), true, 'cleanup must leave an unrelated process alone');
  });
}
