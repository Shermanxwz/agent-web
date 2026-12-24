import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function fakeCodexMain() {
  const fs = require('node:fs');
  const path = require('node:path');
  const readline = require('node:readline');
  const args = process.argv.slice(2);
  const methods = {
    initialize: ['clientInfo', 'capabilities'],
    'thread/start': ['cwd', 'model', 'approvalPolicy', 'sandbox'],
    'thread/read': ['threadId', 'includeTurns'],
    'thread/resume': ['threadId', 'excludeTurns', 'approvalPolicy', 'sandbox'],
    'thread/list': ['cursor', 'limit', 'archived', 'cwd', 'useStateDbOnly'],
    'turn/start': ['threadId', 'input', 'model', 'clientUserMessageId', 'approvalPolicy', 'sandboxPolicy', 'turnTrigger'],
  };
  if (args[0] === '--version') { console.log('codex-cli 9.9.9-existence-test'); return; }
  if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
    const out = args[args.indexOf('--out') + 1];
    fs.mkdirSync(out, { recursive: true });
    const req = {
      definitions: {},
      oneOf: Object.entries(methods).map(([method, fields]) => ({
        properties: { id: {}, method: { enum: [method] }, params: { type: 'object', properties: Object.fromEntries(fields.map((f) => [f, {}])) } },
        required: ['id', 'method', 'params'],
      })),
    };
    const empty = { definitions: {}, oneOf: [] };
    for (const [name, value] of Object.entries({ 'ClientRequest.json': req, 'ClientNotification.json': empty, 'ServerRequest.json': empty, 'ServerNotification.json': empty })) {
      fs.writeFileSync(path.join(out, name), JSON.stringify(value));
    }
    return;
  }
  if (args[0] === 'app-server' && args[1] === 'generate-ts') {
    const out = args[args.indexOf('--out') + 1];
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'ClientRequest.ts'), 'export type ClientRequest=' + Object.keys(methods).map((m) => '{"method":' + JSON.stringify(m) + '}').join('|') + ';');
    for (const name of ['ClientNotification.ts', 'ServerRequest.ts', 'ServerNotification.ts']) {
      fs.writeFileSync(path.join(out, name), 'export type Empty=never;');
    }
    return;
  }
  if (args[0] !== 'app-server') { console.log('[]'); return; }
  const send = (x) => console.log(JSON.stringify(x));
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line);
    const params = m.params || {};
    const state = JSON.parse(fs.readFileSync(process.env.EXIST_FIXTURE, 'utf8'));
    fs.appendFileSync(process.env.EXIST_CALLS, JSON.stringify({ method: m.method, params }) + '\n');
    if (m.method === 'initialized') return;
    if (m.method === 'initialize') return send({ id: m.id, result: { codexHome: state.cwd, platformFamily: 'unix', platformOs: 'linux' } });
    if (m.method === 'thread/read') {
      const thread = state.threads[params.threadId];
      if (thread) return send({ id: m.id, result: { thread } });
      const msg = params.threadId === 't-deleted-old'
        ? 'thread not loaded: ' + params.threadId
        : 'no rollout found for thread id ' + params.threadId;
      return send({ id: m.id, error: { code: -32600, message: msg } });
    }
    if (m.id !== undefined) send({ id: m.id, result: {} });
  });
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

test('schedule list and history report accurate thread existence and deduplicate native thread/read probes', { timeout: 45_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-exist-'));
  const port = await freePort();
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const binary = path.join(dir, 'codex');
  const fixture = path.join(dir, 'fixture.json');
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(binary, '#!/usr/bin/env node\n(' + fakeCodexMain.toString() + ')();\n', { mode: 0o755 });
  fs.writeFileSync(calls, '');
  fs.writeFileSync(fixture, JSON.stringify({
    cwd: dir,
    threads: {
      't-native-alive': { id: 't-native-alive', name: 'Alive native', cwd: dir, path: '/codex/sessions/2026/12/14/rollout-alive.jsonl', status: { type: 'idle' }, turns: [] },
    },
  }));
  // Pre-seed a neutral thread
  fs.writeFileSync(path.join(stateDir, 'neutral-threads.json'), JSON.stringify({
    version: 1,
    threads: {
      't-neutral-alive': { id: 't-neutral-alive', cwd: dir, name: 'Neutral live', createdAt: 1797190000, updatedAt: 1797190000 },
    },
  }));
  // Pre-seed schedules.sqlite with one job bound to a deleted thread and 14 historical executions (12 deleted + 1 native alive + 1 neutral alive)
  const db = new DatabaseSync(path.join(stateDir, 'schedules.sqlite'));
  db.exec(`
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, project TEXT NOT NULL,
      name TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL, zone TEXT NOT NULL,
      kind TEXT NOT NULL, at INTEGER, cron TEXT NOT NULL, next INTEGER, enabled INTEGER NOT NULL, rev INTEGER NOT NULL,
      targetThreadId TEXT NOT NULL DEFAULT '', targetThreadTitle TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE executions (
      id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      due INTEGER NOT NULL, started INTEGER NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
      thread TEXT NOT NULL DEFAULT '', turn TEXT NOT NULL DEFAULT '', finished INTEGER,
      targetThreadId TEXT NOT NULL DEFAULT '', targetThreadTitle TEXT NOT NULL DEFAULT '', acknowledgedAt INTEGER
    );
  `);
  const jobId = randomUUID();
  db.prepare(`INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    jobId, '', '', '广告复核', '检查状态', 'gpt-test', 'Asia/Shanghai',
    'cron', null, '0 9 * * *', Date.now() + 86_400_000, 1, 1,
    't-deleted-bound', '旧广告会话',
  );
  const ins = db.prepare(`INSERT INTO executions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const baseMs = Date.now() - 3_600_000;
  ins.run(randomUUID(), jobId, baseMs + 14_000, baseMs + 14_000, 'gpt-test', 'completed', '', 't-neutral-alive', 'turn-14', baseMs + 15_000, '', '', null);
  ins.run(randomUUID(), jobId, baseMs + 13_000, baseMs + 13_000, 'gpt-test', 'completed', '', 't-native-alive', 'turn-13', baseMs + 14_000, '', '', null);
  for (let i = 1; i <= 12; i++) {
    ins.run(randomUUID(), jobId, baseMs + i * 1000, baseMs + i * 1000, 'gpt-test', 'completed', '', 't-deleted-old', `turn-${i}`, baseMs + i * 1000 + 500, '', '', null);
  }
  db.close();

  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      HOME: dir,
      CODEX_HOME: path.join(dir, 'codex-home'),
      CWEB_CODEX_BIN: binary,
      CWEB_CODEX_TRANSPORT: 'stdio',
      CWEB_STATE_DIR: stateDir,
      CWEB_CONFIG_DIR: path.join(dir, 'config'),
      CWEB_COLLECTION_ROOT: path.join(dir, 'collections'),
      CWEB_CONVERSATION_ROOT: path.join(dir, 'conversations'),
      CWEB_WORKSPACE: dir,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '0',
      CWEB_ACCESS_PROFILE: 'full',
      CWEB_EXPERIMENTAL: '1',
      CWEB_EXTERNAL_AGENTS: '0',
      CWEB_MCP_APPS: '0',
      CWEB_SHARED_MCP: '0',
      CWEB_LIFECYCLE_MAINTENANCE_ON_START: '0',
      CWEB_SANDBOX_SWEEP_ON_START: '0',
      EXIST_FIXTURE: fixture,
      EXIST_CALLS: calls,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (x) => { log = (log + x).slice(-12000); });
  child.stderr.on('data', (x) => { log = (log + x).slice(-12000); });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${origin}/readyz`).then((r) => r.ok).catch(() => false)) break;
    if (child.exitCode !== null) assert.fail(log);
    await delay(50);
  }
  assert.equal((await fetch(`${origin}/readyz`)).status, 200, log);

  // 1) List endpoint reports deleted bound target and live last execution
  const listRes = await fetch(`${origin}/api/schedules`).then((r) => r.json());
  const listedJob = listRes.jobs.find((j) => j.id === jobId);
  assert.ok(listedJob, 'seeded job must appear');
  assert.equal(listedJob.targetThreadExists, false);
  assert.equal(listedJob.last.threadExists, true);

  // 2) History endpoint reports exact existence per run and deduplicates probes
  const histRes = await fetch(`${origin}/api/schedules/${jobId}/history`).then((r) => r.json());
  assert.equal(histRes.job.targetThreadExists, false);
  assert.equal(histRes.runs.length, 14);
  assert.equal(histRes.runs[0].thread, 't-neutral-alive');
  assert.equal(histRes.runs[0].threadExists, true);
  assert.equal(histRes.runs[1].thread, 't-native-alive');
  assert.equal(histRes.runs[1].threadExists, true);
  for (let i = 2; i < 14; i++) {
    assert.equal(histRes.runs[i].thread, 't-deleted-old');
    assert.equal(histRes.runs[i].threadExists, false);
  }

  // 3) Verify deduplication + short-TTL cache: 12 runs with t-deleted-old probed ONCE, neutral thread 0 times
  await fetch(`${origin}/api/schedules/${jobId}/history`).then((r) => r.json());
  const rpcCalls = fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const readCalls = rpcCalls.filter((c) => c.method === 'thread/read');
  assert.equal(readCalls.filter((c) => c.params.threadId === 't-deleted-old').length, 1);
  assert.equal(readCalls.filter((c) => c.params.threadId === 't-deleted-bound').length, 1);
  assert.equal(readCalls.filter((c) => c.params.threadId === 't-native-alive').length, 1);
  assert.equal(readCalls.filter((c) => c.params.threadId === 't-neutral-alive').length, 0);
});
