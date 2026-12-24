import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// This connection joined a running Codex session. There is deliberately no
// turn/started replay, and only a subscribed client receives its completion.
function fakeCodex() {
  const fs = require('node:fs'), path = require('node:path');
  const args = process.argv.slice(2);
  if (args[0] === '--version') return console.log('codex-cli 9.9.9-queue-test');
  const requests = {
    initialize: ['clientInfo', 'capabilities'],
    'thread/read': ['threadId', 'includeTurns'],
    'thread/resume': ['threadId', 'excludeTurns'],
    'thread/turns/list': ['threadId', 'limit', 'sortDirection', 'itemsView'],
    'turn/start': ['threadId', 'clientUserMessageId', 'input', 'model', 'approvalPolicy', 'sandboxPolicy'],
    'turn/steer': ['threadId', 'clientUserMessageId', 'input', 'expectedTurnId'],
  };
  if (args[1] === 'generate-json-schema' || args[1] === 'generate-ts') {
    const out = args[args.indexOf('--out') + 1];
    fs.mkdirSync(out, { recursive: true });
    const methods = { ClientRequest: requests, ClientNotification: {}, ServerRequest: {},
      ServerNotification: { 'turn/started': [], 'turn/completed': [] } };
    for (const [type, entries] of Object.entries(methods)) {
      const oneOf = Object.entries(entries).map(([method, fields]) => ({
        properties: { id: {}, method: { enum: [method] },
          params: { type: 'object', properties: Object.fromEntries(fields.map(k => [k, {}])) } },
        required: type === 'ClientRequest' ? ['id', 'method', 'params'] : ['method', 'params'],
      }));
      const types = Object.keys(entries).map(method => JSON.stringify({ method })).join(' | ') || 'never';
      if (args[1] === 'generate-ts') fs.writeFileSync(path.join(out, type + '.ts'), 'export type ' + type + ' = ' + types + ';');
      else fs.writeFileSync(path.join(out, type + '.json'), JSON.stringify({ definitions: {}, oneOf }));
    }
    return;
  }
  if (args[0] !== 'app-server') return;
  const home = process.env.HOME;
  const threadId = 'existing-thread';
  const send = m => console.log(JSON.stringify(m));
  let turn = { id: 'existing-turn', status: 'inProgress', items: [] };
  let subscribed = false;
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(home, 'complete'))) return;
    clearInterval(timer);
    turn = { ...turn, status: 'completed' };
    if (subscribed && !fs.existsSync(path.join(home, 'drop-terminal'))) {
      send({ method: 'turn/completed', params: { threadId, turn } });
    }
  }, 15);
  timer.unref();
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params = {} } = JSON.parse(line);
    if (id == null) return;
    const active = turn.status === 'inProgress';
    const cold = path.join(home, 'unload-before-steer');
    if (method === 'turn/steer' && fs.existsSync(cold)) {
      fs.unlinkSync(cold);
      fs.appendFileSync(path.join(home, 'calls.jsonl'), JSON.stringify({ method: 'rejected-steer', params }) + '\n');
      return send({ id, error: { message: 'thread not found: ' + threadId, code: -32600 } });
    }
    fs.appendFileSync(path.join(home, 'calls.jsonl'), JSON.stringify({ method, params, active }) + '\n');
    const reply = result => send({ id, result });
    if (method === 'initialize') return reply({ codexHome: home, platformFamily: 'unix', platformOs: 'linux' });
    if (method === 'thread/read' || method === 'thread/resume') {
      if (method === 'thread/resume') subscribed = true;
      return reply({ thread: { id: threadId, cwd: home, path: path.join(home, 'rollout-test.jsonl'),
        status: { type: active ? 'active' : 'idle' }, turns: params.includeTurns ? [turn] : [] } });
    }
    if (method === 'thread/turns/list') return reply({ data: [turn], nextCursor: null });
    if (method === 'turn/steer') return reply({ turnId: turn.id });
    if (method === 'turn/start') {
      turn = { id: 'next-turn', status: 'inProgress', items: [] };
      send({ method: 'turn/started', params: { threadId, turn } });
      return reply({ turn });
    }
    reply({});
  });
}

for (const dropTerminal of [false, true]) {
  test('native queue survives restart and steers only on demand, then drains via ' + (dropTerminal ? 'recheck' : 'terminal event'),
  { timeout: 30000 }, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-queue-reconnect-'));
    const binary = path.join(home, 'codex');
    fs.writeFileSync(binary, '#!/usr/bin/env node\n(' + fakeCodex.toString() + ')();\n', { mode: 0o755 });
    const host = '127.0.0.1';
    const probe = net.createServer().listen(0, host);
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const origin = 'http://' + host + ':' + port;
    const launch = () => spawn(process.execPath, ['src/server.mjs'], {
      cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH, HOME: home, CODEX_HOME: path.join(home, 'codex-home'),
        CWEB_CODEX_BIN: binary, CWEB_CODEX_TRANSPORT: 'stdio', CWEB_WORKSPACE: home,
        CWEB_STATE_DIR: path.join(home, 'state'), CWEB_CONFIG_DIR: path.join(home, 'config'),
        CWEB_COLLECTION_ROOT: path.join(home, 'collections'), CWEB_CONVERSATION_ROOT: path.join(home, 'conversations'),
        CWEB_HOST: host, CWEB_PORT: String(port), CWEB_REQUIRE_AUTH: '0', CWEB_ACCESS_PROFILE: 'full',
        CWEB_EXTERNAL_AGENTS: '0', CWEB_MCP_APPS: '0', CWEB_SHARED_MCP: '0', CWEB_RPC_TIMEOUT_MS: '2000',
        CWEB_LIFECYCLE_MAINTENANCE_ON_START: '0', CWEB_SANDBOX_SWEEP_ON_START: '0',
      },
    });
    let child;
    let logs = '';
    async function stop() {
      if (!child || child.exitCode !== null || child.signalCode) return;
      const stopped = once(child, 'exit');
      child.kill('SIGTERM');
      await stopped;
    }
    t.after(async () => {
      await stop();
      fs.rmSync(home, { force: true, recursive: true });
    });
    const callLog = path.join(home, 'calls.jsonl');
    const calls = () => fs.existsSync(callLog)
      ? fs.readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    const writes = () => calls().filter(c => c.method.startsWith('turn/'));
    async function start() {
      child = launch();
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-3000); });
      await until(() => fetch(origin + '/readyz').then(r => r.ok).catch(() => false));
    }
    async function until(check) {
      for (let i = 0; i < 240; ++i) {
        if (child.exitCode !== null || child.signalCode) assert.fail(logs);
        if (await check()) return;
        await delay(40);
      }
      assert.fail('Timed out: ' + logs + '\n' + JSON.stringify(calls().slice(-8)));
    }
    await start();
    const threadId = 'existing-thread';
    const queue = async payload => {
      const response = await fetch(origin + '/api/external-queue' + (payload ? '' : '?threadId=' + threadId), {
        method: payload ? 'POST' : 'GET', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: payload ? JSON.stringify({ threadId, ...payload }) : undefined,
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body) + logs);
      return body;
    };
    const enqueue = text => queue({ clientUserMessageId: text, model: 'gpt-test', text, input: [{ type: 'text', text }] });
    const first = await enqueue('ordinary');
    async function assertHeld(startIndex) {
      await until(() => calls().slice(startIndex).some(c => c.method === 'thread/resume' || c.method.startsWith('turn/')));
      assert.deepEqual(writes(), [], 'normal enqueue must not send to the still-running native turn');
      assert.deepEqual((await queue()).queue.map(q => q.id), [first.entry.id]);
    }
    await assertHeld(0);

    // Recover the same persisted queue on a fresh gateway, while Codex is
    // still working on the original turn. Recovery must also re-subscribe.
    await stop();
    const beforeRestart = calls().length;
    await start();
    await assertHeld(beforeRestart);

    const second = await enqueue('explicit');
    // Exercise the real early steer branch, including a cold native client
    // between queue observation and dispatch. The original turn remains live.
    if (dropTerminal) fs.writeFileSync(path.join(home, 'unload-before-steer'), '');
    const sent = await queue({ action: 'dispatch', id: second.entry.id });
    assert.equal(sent.steered, true, JSON.stringify(sent));
    assert.equal(sent.turnId, 'existing-turn');
    assert.deepEqual(sent.queue.map(q => q.id), [first.entry.id]);
    assert.equal(writes()[0].params.expectedTurnId, 'existing-turn');
    if (dropTerminal) {
      const log = calls();
      const rejected = log.findIndex(c => c.method === 'rejected-steer');
      assert.notEqual(rejected, -1);
      assert.deepEqual(log[rejected].params, writes()[0].params);
      const retry = log.findIndex(c => c.method === 'turn/steer');
      const resumes = log.slice(rejected + 1, retry).filter(c => c.method === 'thread/resume');
      assert.deepEqual(resumes.map(c => c.params.threadId), [threadId]);
      fs.writeFileSync(path.join(home, 'drop-terminal'), '');
    }
    fs.writeFileSync(path.join(home, 'complete'), '');
    await until(async () => (await queue()).queue.length === 0);
    assert.deepEqual(writes().map(({ method, params, active }) => [method, params.threadId, params.clientUserMessageId, active]), [
      ['turn/steer', threadId, 'explicit', true],
      ['turn/start', threadId, 'ordinary', false],
    ]);
  });
}
