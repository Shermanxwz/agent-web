import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeBin = process.execPath;

function freePort() {
  // A random port outside the kernel's ephemeral range, so a port another test got from listen(0) cannot be handed out
  // again between this probe and the server's own bind.
  const tryPort = (attempt) => new Promise((resolve, reject) => {
    const port = 10_000 + Math.floor(Math.random() * 20_000);
    const server = net.createServer();
    server.once('error', (error) => (attempt < 20 ? resolve(tryPort(attempt + 1)) : reject(error)));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });
  return tryPort(0);
}

function fakeConversationCodex(directory) {
  const file = path.join(directory, 'codex-conversation-test');
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 9.9.9-conversation-test'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const out = args[args.indexOf('--out') + 1]; fs.mkdirSync(out, { recursive: true });
  const request = (method, ref) => ({ title: method, properties: { id: {}, method: { enum: [method] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const req = { definitions: { InitializeParams: { type: 'object' }, ThreadStartParams: { type: 'object', properties: { cwd: { type: 'string' }, mode: { type: 'string' }, model: { type: 'string' } } } }, oneOf: [request('initialize', 'InitializeParams'), request('thread/start', 'ThreadStartParams')] };
  const empty = { definitions: {}, oneOf: [] };
  for (const [name, data] of [['ClientRequest.json', req], ['ClientNotification.json', empty], ['ServerRequest.json', empty], ['ServerNotification.json', empty]]) fs.writeFileSync(require('node:path').join(out, name), JSON.stringify(data));
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const out = args[args.indexOf('--out') + 1]; fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(require('node:path').join(out, 'ClientRequest.ts'), 'export type ClientRequest = { "method": "initialize" } | { "method": "thread/start" };');
  for (const name of ['ClientNotification.ts', 'ServerRequest.ts', 'ServerNotification.ts']) fs.writeFileSync(require('node:path').join(out, name), 'export type Empty = never;');
  process.exit(0);
}
if (args[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'initialize') return console.log(JSON.stringify({ id: message.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'linux' } }));
    if (message.method === 'initialized') return;
    if (message.method !== 'thread/start') return;
    const mode = message.params?.mode;
    if (mode === 'timeout') return;
    if (mode === 'reject') return console.log(JSON.stringify({ id: message.id, error: { code: -32602, message: 'invalid thread/start parameters' } }));
    if (mode === 'missing') return console.log(JSON.stringify({ id: message.id, result: { thread: { id: 'missing-cwd' } } }));
    if (mode === 'mismatch') return console.log(JSON.stringify({ id: message.id, result: { thread: { id: 'mismatch-cwd', cwd: '/tmp/not-the-allocated-directory' } } }));
    return console.log(JSON.stringify({ id: message.id, result: { thread: { id: 'ordinary-' + mode, cwd: message.params.cwd } } }));
  });
  return;
}
process.exit(2);
`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

async function waitReady(base, child) {
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  for (let index = 0; index < 120; index += 1) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${output}`);
    try {
      if ((await fetch(`${base}/readyz`)).status === 200) return;
    } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server readiness timeout: ${output}`);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
}

test('ordinary conversation settings and directory lifecycle stay fail-closed', { timeout: 30_000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-conversation-server-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stateDir = path.join(directory, 'state');
  const collectionRoot = path.join(directory, 'collections');
  const conversationRoot = path.join(directory, 'ordinary');
  const configuredRoot = path.join(directory, 'configured');
  const codex = fakeConversationCodex(directory);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = 'conversation-test-token';
  const child = spawn(nodeBin, ['src/server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${path.dirname(nodeBin)}${path.delimiter}${process.env.PATH || ''}`,
      CWEB_CODEX_BIN: codex,
      CWEB_STATE_DIR: stateDir,
      CWEB_COLLECTION_ROOT: collectionRoot,
      CWEB_CONVERSATION_ROOT: conversationRoot,
      CWEB_WORKSPACE: directory,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '1',
      CWEB_TOKEN: token,
      CWEB_MCP_APPS: '0',
      CWEB_EXPERIMENTAL: '0',
      CWEB_RPC_TIMEOUT_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(() => stop(child));
  await waitReady(base, child);
  const origin = base;
  const unauthSettings = await fetch(`${base}/api/conversation-settings`);
  assert.equal(unauthSettings.status, 401, output);
  const unauthCreate = await fetch(`${base}/api/conversations`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'thread/start', params: {} }),
  });
  assert.equal(unauthCreate.status, 401, output);
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200, output);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const jsonRequest = (route, method, body, extra = {}) => fetch(`${base}${route}`, {
    method, headers: { origin, cookie, 'content-type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const settings = await fetch(`${base}/api/conversation-settings`, { headers: { cookie } });
  assert.equal(settings.status, 200, output);
  assert.deepEqual((await settings.json()).root, conversationRoot);

  const switched = await jsonRequest('/api/conversation-settings', 'PATCH', { root: configuredRoot });
  assert.equal(switched.status, 200, output);
  assert.deepEqual((await switched.json()).root, configuredRoot);
  assert.equal((await fs.promises.stat(configuredRoot)).isDirectory(), true);

  const beforeCrossOrigin = (await fs.promises.readdir(configuredRoot)).length;
  const crossOrigin = await fetch(`${base}/api/conversations`, {
    method: 'POST', headers: { origin: 'http://evil.invalid', cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'thread/start', params: {} }),
  });
  assert.equal(crossOrigin.status, 403, output);
  assert.equal((await fs.promises.readdir(configuredRoot)).length, beforeCrossOrigin);

  const successful = await jsonRequest('/api/conversations', 'POST', {
    method: 'thread/start', params: { model: 'test', cwd: '/client-must-not-own-this' },
  });
  assert.equal(successful.status, 200, output);
  const successBody = await successful.json();
  assert.match(successBody.result.thread.cwd, new RegExp(`^${configuredRoot.replace(/[.*+?^${}()|[\\]\\]/g, '\\\\$&')}${path.sep}`));
  assert.notEqual(successBody.result.thread.cwd, '/client-must-not-own-this');
  assert.equal((await fs.promises.stat(successBody.result.thread.cwd)).isDirectory(), true);

  const beforeReject = (await fs.promises.readdir(configuredRoot)).length;
  const rejected = await jsonRequest('/api/conversations', 'POST', { method: 'thread/start', params: { mode: 'reject' } });
  assert.equal(rejected.status, 400, output);
  assert.equal((await fs.promises.readdir(configuredRoot)).length, beforeReject);

  const missing = await jsonRequest('/api/conversations', 'POST', { method: 'thread/start', params: { mode: 'missing' } });
  assert.equal(missing.status, 502, output);
  const afterMissing = (await fs.promises.readdir(configuredRoot)).length;
  assert.equal(afterMissing, beforeReject + 1);

  const mismatch = await jsonRequest('/api/conversations', 'POST', { method: 'thread/start', params: { mode: 'mismatch' } });
  assert.equal(mismatch.status, 502, output);
  assert.equal((await fs.promises.readdir(configuredRoot)).length, afterMissing + 1);

  const timedOut = await jsonRequest('/api/conversations', 'POST', { method: 'thread/start', params: { mode: 'timeout' } });
  assert.equal(timedOut.status, 504, output);
  assert.equal((await fs.promises.readdir(configuredRoot)).length, afterMissing + 2);

  const scoped = await jsonRequest('/api/conversations?collection=forbidden', 'POST', { method: 'thread/start', params: {} });
  assert.equal(scoped.status, 403, output);
  assert.equal((await fs.promises.readdir(configuredRoot)).length, afterMissing + 2);

  const wrongOrigin = await fetch(`${base}/api/conversation-settings`, {
    method: 'PATCH', headers: { origin: 'http://evil.invalid', cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ root: path.join(directory, 'rejected-origin') }),
  });
  assert.equal(wrongOrigin.status, 403, output);

  const writeOff = await jsonRequest('/api/control', 'POST', { webWriteEnabled: false });
  assert.equal(writeOff.status, 200, output);
  const beforeWriteOff = (await fs.promises.readdir(configuredRoot)).length;
  const blockedSettings = await jsonRequest('/api/conversation-settings', 'PATCH', { root: path.join(directory, 'write-off-root') });
  assert.equal(blockedSettings.status, 403, output);
  const blockedCreate = await jsonRequest('/api/conversations', 'POST', { method: 'thread/start', params: {} });
  assert.equal(blockedCreate.status, 403, output);
  assert.equal((await fs.promises.readdir(configuredRoot)).length, beforeWriteOff);
  await stop(child);
});
