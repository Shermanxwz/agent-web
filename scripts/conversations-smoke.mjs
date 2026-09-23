import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// This acceptance script owns every directory it creates. It uses an empty
// temporary CODEX_HOME, so no account history, credentials, or real project
// files are touched. It starts official thread/start only; it never starts a
// model turn.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-conversations-smoke-'));
const stateDir = path.join(testRoot, 'state');
const codexHome = path.join(testRoot, 'codex-home');
const workspace = path.join(testRoot, 'workspace');
const collectionRoot = path.join(testRoot, 'collections');
const rootA = path.join(testRoot, 'ordinary-a');
const rootB = path.join(testRoot, 'ordinary-b');
const explicitRoot = path.join(testRoot, 'explicit-workspace');
const token = crypto.randomBytes(32).toString('hex');
const checks = [];
let child = null;
let cookie = '';
let base = '';
let output = '';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (name) => { checks.push(name); console.log(`CONVERSATION_CHECK_OK ${name}`); };

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function listNames(directory) {
  try { return (await fs.readdir(directory)).sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function directorySnapshot(directory) {
  const stat = await fs.stat(directory);
  assert.equal(stat.isDirectory(), true, `Expected directory: ${directory}`);
  return { mode: stat.mode & 0o777, entries: await listNames(directory) };
}

async function waitForExit(processRef, timeoutMs = 15_000) {
  if (processRef.exitCode !== null || processRef.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Gateway shutdown timed out')), timeoutMs);
    processRef.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function request(route, { method = 'GET', body, headers = {}, expected = 200 } = {}) {
  const response = await fetch(new URL(route, base), {
    method,
    headers: {
      origin: base,
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const raw = await response.text();
  let parsed = {};
  try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
  if (Array.isArray(expected)) {
    assert.ok(expected.includes(response.status), `${route}: expected one of ${expected.join(', ')}, got ${response.status} ${raw}`);
  } else {
    assert.equal(response.status, expected, `${route}: ${parsed.error || ''} ${parsed.message || ''}`);
  }
  return { body: parsed, response };
}

async function rpc(method, params = {}, expected = 200) {
  return (await request('/api/rpc', { method: 'POST', body: { method, params }, expected })).body.result;
}

async function startGateway() {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  output = '';
  child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
      CODEX_HOME: codexHome,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_TOKEN: token,
      CWEB_REQUIRE_AUTH: '1',
      CWEB_PUBLIC_ORIGIN: base,
      CWEB_STATE_DIR: stateDir,
      CWEB_CONFIG_DIR: path.join(testRoot, 'config'),
      CWEB_COLLECTION_ROOT: collectionRoot,
      CWEB_CONVERSATION_ROOT: rootA,
      CWEB_WORKSPACE: workspace,
      CWEB_CODEX_TRANSPORT: 'stdio',
      CWEB_CODEX_BIN: process.env.CWEB_CODEX_BIN || 'codex',
      CWEB_EXPERIMENTAL: '0',
      CWEB_MCP_APPS: '0',
      CWEB_DYNAMIC_TOOLS_FILE: '',
      CWEB_AUTONOMOUS_MODE: '0',
      CWEB_ACCESS_PROFILE: 'full',
    },
  });
  child.stdout.on('data', (chunk) => { output = (output + chunk).slice(-24_000); });
  child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-24_000); });
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Gateway exited (${child.exitCode}): ${output}`);
    try {
      if ((await fetch(`${base}/readyz`)).ok) break;
    } catch { /* listener is still starting */ }
    if (attempt === 299) throw new Error(`Gateway readiness timeout: ${output}`);
    await pause(200);
  }
  const login = await request('/api/login', { method: 'POST', body: { token } });
  const setCookie = login.response.headers.get('set-cookie');
  assert.ok(setCookie, 'Gateway login must return a session cookie');
  cookie = setCookie.split(';', 1)[0];
}

async function stopGateway() {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    try { await waitForExit(child); }
    catch {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await waitForExit(child, 5_000);
    }
  }
  assert.equal(child.exitCode, 0, `Gateway did not shut down cleanly: ${output}`);
  child = null;
}

async function createOrdinaryConversation() {
  const response = await request('/api/conversations', {
    method: 'POST',
    body: { method: 'thread/start', params: { approvalPolicy: 'never', sandbox: 'danger-full-access' } },
  });
  const thread = response.body.result?.thread;
  assert.ok(thread && typeof thread === 'object', 'ordinary conversation must return an official thread');
  assert.ok(typeof thread.cwd === 'string' && path.isAbsolute(thread.cwd), 'ordinary thread must return an absolute cwd');
  return thread;
}

try {
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
  await startGateway();

  const unauthenticated = await fetch(`${base}/api/conversation-settings`);
  assert.equal(unauthenticated.status, 401);
  record('temporary-auth-boundary');

  const initial = (await request('/api/conversation-settings')).body;
  assert.equal(initial.root, rootA);
  record('default-conversation-root');

  const first = await createOrdinaryConversation();
  const firstPath = path.resolve(first.cwd);
  assert.equal(path.dirname(firstPath), rootA);
  const firstState = await directorySnapshot(firstPath);
  assert.equal(firstState.mode, 0o700);

  const second = await createOrdinaryConversation();
  const secondPath = path.resolve(second.cwd);
  assert.equal(path.dirname(secondPath), rootA);
  assert.notEqual(firstPath, secondPath);
  const secondState = await directorySnapshot(secondPath);
  assert.equal(secondState.mode, 0o700);
  assert.deepEqual(await listNames(rootA), [path.basename(firstPath), path.basename(secondPath)].sort());
  record('two-posts-create-distinct-real-cwds');

  const changed = (await request('/api/conversation-settings', {
    method: 'PATCH', body: { root: rootB },
  })).body;
  assert.equal(changed.root, rootB);
  assert.deepEqual(await listNames(rootB), []);
  record('root-patch-creates-new-root');

  const beforeRestart = (await request('/api/conversation-settings')).body;
  assert.equal(beforeRestart.root, rootB);
  await stopGateway();
  await startGateway();
  const afterRestart = (await request('/api/conversation-settings')).body;
  assert.equal(afterRestart.root, rootB);
  assert.deepEqual(await directorySnapshot(firstPath), firstState);
  assert.deepEqual(await directorySnapshot(secondPath), secondState);
  record('root-patch-persists-across-gateway-restart-and-old-cwds-survive');

  const third = await createOrdinaryConversation();
  const thirdPath = path.resolve(third.cwd);
  assert.equal(path.dirname(thirdPath), rootB);
  assert.notEqual(thirdPath, firstPath);
  assert.notEqual(thirdPath, secondPath);
  assert.equal((await directorySnapshot(thirdPath)).mode, 0o700);
  assert.deepEqual(await listNames(rootA), [path.basename(firstPath), path.basename(secondPath)].sort());
  assert.deepEqual(await listNames(rootB), [path.basename(thirdPath)]);
  record('post-restart-conversation-uses-persisted-new-root');

  await fs.mkdir(explicitRoot, { recursive: true, mode: 0o700 });
  const rootBeforeExplicit = await listNames(rootB);
  const explicit = await rpc('thread/start', {
    cwd: explicitRoot,
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
  });
  assert.equal(path.resolve(explicit.thread.cwd), explicitRoot);
  assert.deepEqual(await listNames(rootB), rootBeforeExplicit);
  record('explicit-rpc-thread-start-keeps-requested-cwd');

  const namesBeforeReject = await listNames(rootB);
  const rejected = await request('/api/conversations', {
    method: 'POST',
    body: { method: 'thread/start', params: { approvalPolicy: 'invalid-policy', sandbox: 'danger-full-access' } },
    expected: [400, 502],
  });
  assert.ok(rejected.body.error, 'rejected ordinary conversation must expose an error');
  assert.deepEqual(await listNames(rootB), namesBeforeReject,
    'a definite thread/start rejection must not leave an empty allocated cwd');
  record('definite-rejection-removes-allocated-empty-cwd');

  console.log(JSON.stringify({
    checks,
    rootA,
    rootB,
    firstCwd: firstPath,
    secondCwd: secondPath,
    thirdCwd: thirdPath,
    explicitCwd: path.resolve(explicit.thread.cwd),
    officialThreadIds: [first.id, second.id, third.id, explicit.thread.id].filter(Boolean),
  }, null, 2));
} finally {
  await stopGateway();
  // The official child can finish its last state write just after the gateway
  // exits. Retry transient directory races, but keep cleanup failure fatal.
  await fs.rm(testRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log('CONVERSATIONS_SMOKE_OK');
