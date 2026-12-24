import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { ColdTurnArchive } from '../src/cold-turn-archive.mjs';
import { SandboxHistory } from '../src/sandbox-history.mjs';
import { HistoryAssets } from '../src/history-assets.mjs';
import { SubmittedInputs } from '../src/submitted-inputs.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { attachmentFilePath, attachmentStagingDirectory, pruneTrackedAttachmentArtifacts, ATTACHMENT_RETENTION_MS } from '../src/attachment-maintenance.mjs';
import { LocalCollections, buildCodexThreadConfig } from '../src/local-collections.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function writeFakeCodex(dir, { mcpServers = ['alpha', 'beta'], recordFile = '' } = {}) {
  const bin = path.join(dir, 'fake-codex');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0-test'); process.exit(0); }
if (args[0] === 'mcp' && args[1] === 'list') {
  console.log(JSON.stringify(${JSON.stringify(mcpServers.map((n) => ({ name: n, transport: { type: 'stdio' } }))) }));
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : '.';
  fs.mkdirSync(outDir, { recursive: true });
  const reqVariant = (method, ref) => ({ title: method, properties: { id: {}, method: { enum: [method] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const reqSchema = {
    definitions: {
      AdditionalContextKind: { enum: ['application'] },
      SandboxPolicy: { oneOf: [{ properties: { type: { enum: ['dangerFullAccess'] } } }] },
      EmptyParams: { type: 'object', properties: {} },
      ThreadStartParams: { type: 'object', properties: { cwd: { type: 'string' }, model: { type: 'string' }, config: { type: 'object' }, approvalPolicy: { type: 'string' }, sandbox: { type: 'string' } } },
      ThreadResumeParams: { type: 'object', properties: { threadId: { type: 'string' }, config: { type: 'object' } } },
      ThreadListParams: { type: 'object', properties: { limit: { type: 'integer' }, archived: { type: 'boolean' } } },
      ThreadReadParams: { type: 'object', properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } } },
      ThreadIdParams: { type: 'object', properties: { threadId: { type: 'string' } } },
      ThreadNameParams: { type: 'object', properties: { threadId: { type: 'string' }, name: { type: 'string' } } },
      TurnStartParams: { type: 'object', properties: { threadId: { type: 'string' }, input: { type: 'array' }, additionalContext: { type: 'object' }, approvalPolicy: { type: 'string' }, sandboxPolicy: { type: 'object' } } },
    },
    oneOf: [
      reqVariant('initialize', 'EmptyParams'),
      reqVariant('thread/start', 'ThreadStartParams'),
      reqVariant('thread/resume', 'ThreadResumeParams'),
      reqVariant('thread/list', 'ThreadListParams'),
      reqVariant('thread/read', 'ThreadReadParams'),
      reqVariant('thread/delete', 'ThreadIdParams'),
      reqVariant('thread/name/set', 'ThreadNameParams'),
      reqVariant('turn/start', 'TurnStartParams'),
      reqVariant('model/list', 'EmptyParams'),
      reqVariant('account/read', 'EmptyParams'),
      reqVariant('config/read', 'EmptyParams'),
      reqVariant('app/installed', 'EmptyParams'),
      reqVariant('mcpServerStatus/list', 'EmptyParams'),
      reqVariant('fs/createDirectory', 'EmptyParams'),
      reqVariant('fs/writeFile', 'EmptyParams'),
    ],
  };
  const empty = { definitions: {}, oneOf: [] };
  fs.writeFileSync(path.join(outDir, 'ClientRequest.json'), JSON.stringify(reqSchema));
  fs.writeFileSync(path.join(outDir, 'ClientNotification.json'), JSON.stringify({ definitions: {}, oneOf: [{ properties: { method: { enum: ['initialized'] } } }] }));
  fs.writeFileSync(path.join(outDir, 'ServerRequest.json'), JSON.stringify(empty));
  fs.writeFileSync(path.join(outDir, 'ServerNotification.json'), JSON.stringify({ definitions: {}, oneOf: [{ properties: { method: { enum: ['turn/started'] } } }, { properties: { method: { enum: ['turn/completed'] } } }] }));
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : '.';
  fs.mkdirSync(outDir, { recursive: true });
  const methods = ['initialize', 'thread/start', 'thread/resume', 'thread/list', 'thread/read', 'thread/delete', 'thread/name/set', 'turn/start', 'model/list', 'account/read', 'config/read', 'app/installed', 'mcpServerStatus/list', 'fs/createDirectory', 'fs/writeFile'];
  fs.writeFileSync(path.join(outDir, 'ClientRequest.ts'), 'export type ClientRequest = ' + methods.map((m) => '{ "method": "' + m + '" }').join(' | ') + ';\\n');
  fs.writeFileSync(path.join(outDir, 'ClientNotification.ts'), 'export type ClientNotification = { "method": "initialized" };\\n');
  fs.writeFileSync(path.join(outDir, 'ServerRequest.ts'), 'export type ServerRequest = never;\\n');
  fs.writeFileSync(path.join(outDir, 'ServerNotification.ts'), 'export type ServerNotification = { "method": "turn/started" } | { "method": "turn/completed" };\\n');
  process.exit(0);
}
// Minimal stdio JSON-RPC app-server stub
const threads = new Map();
let seq = 1;
const recPath = ${JSON.stringify(recordFile)};
function record(entry) {
  if (!recPath) return;
  fs.appendFileSync(recPath, JSON.stringify(entry) + '\\n');
}
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    const { id, method, params = {} } = req;
    record({ method, params });
    if (method === 'initialize') {
      send({ id, result: { serverInfo: { name: 'fake-codex', version: '0.99.0' } } });
    } else if (method === 'model/list') {
      send({ id, result: { data: [{ id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5' }] } });
    } else if (method === 'account/read') {
      send({ id, result: { account: { email: 'test@example.com' }, requiresOpenaiAuth: false } });
    } else if (method === 'config/read') {
      send({ id, result: { config: { model: 'gpt-5', apps: {} } } });
    } else if (method === 'app/installed') {
      send({ id, result: { apps: [{ id: 'asdk_app_demo', name: 'Demo App', enabled: true, callable: true }] } });
    } else if (method === 'mcpServerStatus/list') {
      send({ id, result: { data: [{ name: 'alpha', status: 'connected' }, { name: 'beta', status: 'connected' }] } });
    } else if (method === 'thread/start') {
      const tid = 'thread-test-' + (seq++);
      const now = Math.floor(Date.now() / 1000);
      const t = { id: tid, cwd: params.cwd || process.cwd(), name: params.name || null, preview: '', createdAt: now, updatedAt: now, status: { type: 'idle' }, turns: [], archived: false };
      threads.set(tid, t);
      send({ id, result: { thread: t } });
    } else if (method === 'thread/list') {
      const list = [...threads.values()].filter((t) => Boolean(t.archived) === Boolean(params.archived));
      send({ id, result: { data: list, nextCursor: null } });
    } else if (method === 'thread/items/list') {
      send({ id, error: { code: -32601, message: 'thread/items/list is not supported yet' } });
    } else if (method === 'thread/turns/list') {
      const turns = threads.get(params.threadId)?.turns || [];
      const full = params.itemsView === 'full';
      const data = turns.map(turn => ({
        ...turn, itemsView: full ? 'full' : 'summary',
        items: full ? [
          turn.items[0], { type: 'userMessage', text: 'keep the extra direction' },
          { type: 'commandExecution', command: 'verify-work', exitCode: 0, aggregatedOutput: 'PRIVATE_RESULT' },
          ...(fs.existsSync(recPath + '.incomplete') ? [] : [turn.items[1]]),
        ] : turn.items,
      }));
      const reply = () => send({ id, result: { data, nextCursor:null } });
      if (full && fs.existsSync(recPath + '.hold')) {
        fs.writeFileSync(recPath + '.reading', '');
        const wait = setInterval(() => {
          if (fs.existsSync(recPath + '.hold')) return;
          clearInterval(wait);
          threads.get(params.threadId).updatedAt++;
          reply();
        }, 10);
      } else reply();
    } else if (method === 'thread/read') {
      const t = threads.get(params.threadId);
      if (!t) send({ id, error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId } });
      else send({ id, result: { thread: { ...t, historyMode: 'legacy' } } });
    } else if (method === 'thread/resume') {
      const t = threads.get(params.threadId);
      if (!t) send({ id, error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId } });
      else send({ id, result: { thread: t } });
    } else if (method === 'thread/name/set') {
      const t = threads.get(params.threadId);
      if (t) t.name = params.name;
      send({ id, result: {} });
    } else if (method === 'thread/delete') {
      threads.delete(params.threadId);
      send({ id, result: {} });
    } else if (method === 'turn/start') {
      const t = threads.get(params.threadId);
      const turnId = 'turn-' + (seq++);
      const turn = { id: turnId, status: 'completed', items: [{ type: 'userMessage', id: 'u-' + seq, content: params.input || [] }, { type: 'agentMessage', id: 'a-' + seq, text: 'ok', phase: 'final_answer' }] };
      if (t) { t.turns.push(turn); t.updatedAt = Math.floor(Date.now() / 1000); }
      send({ id, result: { turn } });
      send({ method: 'turn/completed', params: { threadId: params.threadId, turn } });
    } else {
      send({ id, result: {} });
    }
  }
});
`;
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return bin;
}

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

test('unit: buildCodexThreadConfig strictly filters unknown MCP names and builds app overrides', () => {
  const cfg = buildCodexThreadConfig(
    { mcpServers: ['alpha'], accountApps: ['app_1'] },
    {
      availableMcpNames: ['alpha', 'beta'],
      accountAppsInventory: {
        apps: [
          { id: 'app_1', enabled: true, callable: true },
          { id: 'app_2', enabled: true, callable: true },
          { id: 'app_off', enabled: false, callable: true },
        ],
        configuredIds: ['app_old'],
      },
    },
  );
  assert.equal(cfg['mcp_servers.alpha.enabled'], true);
  assert.equal(cfg['mcp_servers.beta.enabled'], false);
  assert.equal(Object.hasOwn(cfg, 'mcp_servers.nonexistent.enabled'), false);
  assert.equal(cfg['apps._default.enabled'], false);
  assert.equal(cfg['apps.app_1.enabled'], true);
  assert.equal(cfg['apps.app_2.enabled'], false);
  assert.equal(cfg['apps.app_off.enabled'], false);
  assert.equal(cfg['apps.app_old.enabled'], false);
});

test('unit: LocalCollections full CRUD, memory concurrency, thread binding, legacy migration & atomic delete', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-local-col-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state');
  const colRoot = path.join(dir, 'projects');
  const fakeBin = writeFakeCodex(dir, { mcpServers: ['alpha', 'beta'] });

  // Seed legacy local-collections/collections.json to verify auto-migration
  fs.mkdirSync(path.join(stateDir, 'local-collections'), { recursive: true });
  const legacyPath = path.join(colRoot, 'c-legacy01');
  fs.mkdirSync(path.join(legacyPath, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(legacyPath, 'memory', 'collection.json'), JSON.stringify({ instructions: 'legacy rule', revision: '3' }));
  fs.writeFileSync(path.join(stateDir, 'local-collections', 'collections.json'), JSON.stringify({
    version: 1,
    root: colRoot,
    collections: [{ id: 'c-legacy01', name: 'Legacy', path: legacyPath, status: 'active', mcpServers: ['alpha'] }],
  }));

  const registeredWorkspaces = [];
  const store = new LocalCollections({
    stateDir,
    defaultRoot: colRoot,
    codexBin: fakeBin,
    codexHome: path.join(dir, 'codex-home'),
    onRegisterWorkspace: (ws) => registeredWorkspaces.push(ws),
  });
  await store.init();

  // Legacy migrated into unified stateDir/collections.json with memory preserved
  assert.equal(fs.existsSync(path.join(stateDir, 'collections.json')), true);
  const migrated = store.getSync('c-legacy01');
  assert.ok(migrated);
  assert.equal(migrated.memory.instructions, 'legacy rule');
  assert.equal(migrated.memory.revision, '3');
  assert.ok(registeredWorkspaces.includes(legacyPath));

  // Create new collection
  const created = await store.create({ name: '余', mcpServers: ['alpha'] });
  assert.equal(created.name, '余');
  assert.equal(fs.existsSync(created.path), true);
  assert.deepEqual(created.mcpServers, ['alpha']);

  // Duplicate name rejected
  await assert.rejects(store.create({ name: '余' }), { code: 'COLLECTION_NAME_EXISTS' });

  // Memory update + optimistic concurrency conflict
  const mem1 = await store.setMemory(created.id, { instructions: '设备 DESKTOP-UQ2T725', revision: '0' });
  assert.equal(mem1.revision, '1');
  await assert.rejects(
    store.setMemory(created.id, { instructions: 'stale', revision: '0' }),
    { code: 'MEMORY_REVISION_CONFLICT' },
  );

  // MCP update bumps mcpRevision
  const mcpRes = await store.setMcpServers(created.id, ['beta'], ['asdk_app_demo']);
  assert.equal(mcpRes.mcpRevision, 2);
  assert.deepEqual(mcpRes.mcpServers, ['beta']);

  // Thread attach / findForThread (by id AND by cwd) / detach
  await store.attachThread(created.id, 'tid-1');
  assert.equal(store.findForThread('tid-1')?.id, created.id);
  assert.equal(store.findForThread('tid-unknown', path.join(created.path, 'sub'))?.id, created.id);

  // Explicit removal must override the same native cwd across restarts.
  await store.attachThread(created.id, 'moved');
  assert.equal(await store.detachThread('moved', { collectionId: migrated.id }), false);
  assert.equal(await store.detachThread('moved', { collectionId: created.id }), true);
  const reopened = new LocalCollections({ stateDir, defaultRoot: colRoot, codexBin: fakeBin });
  await reopened.init();
  assert.equal(reopened.findForThread('moved', created.path), null);
  assert.equal(reopened.findForThread('tid-1', created.path)?.id, created.id);
  await store.attachThread(created.id, 'moved');
  assert.equal(store.findForThread('moved', created.path)?.id, created.id);
  await store.detachThread('moved');
  assert.equal(store.findForThread('moved', created.path), null);

  // Path overlap guard: creation rejects both nested and ancestor directories;
  // existing conversation target validation can opt into allowing ancestor cwds (e.g. /root).
  await assert.rejects(store.assertPathOutsideCollections(colRoot), { code: 'CONVERSATION_COLLECTION_OVERLAP' });
  await assert.rejects(store.assertPathOutsideCollections(created.path), { code: 'CONVERSATION_COLLECTION_OVERLAP' });
  await assert.rejects(store.assertPathOutsideCollections(path.join(created.path, 'nested')), { code: 'CONVERSATION_COLLECTION_OVERLAP' });
  await assert.rejects(store.assertPathOutsideCollections(path.dirname(colRoot)), { code: 'CONVERSATION_COLLECTION_OVERLAP' });
  await store.assertPathOutsideCollections(path.dirname(colRoot), { allowAncestor: true });
  await assert.rejects(store.assertPathOutsideCollections(colRoot, { allowAncestor: true }), { code: 'CONVERSATION_COLLECTION_OVERLAP' });
  await assert.rejects(store.assertPathOutsideCollections(created.path, { allowAncestor: true }), { code: 'CONVERSATION_COLLECTION_OVERLAP' });
  await assert.rejects(store.assertPathOutsideCollections(path.join(created.path, 'nested'), { allowAncestor: true }), { code: 'CONVERSATION_COLLECTION_OVERLAP' });

  // Delete requires exact confirmName & blocks active threads
  await assert.rejects(store.delete(created.id, 'wrong'), { code: 'COLLECTION_DELETE_CONFIRM_MISMATCH' });
  await assert.rejects(
    store.delete(created.id, '余', { isThreadActive: (tid) => tid === 'tid-1' }),
    { code: 'COLLECTION_BUSY' },
  );

  // Full delete removes threads, workspace dir, and record
  const deletedThreads = [];
  const delRes = await store.delete(created.id, '余', {
    discoverOwnedThreadIds: async () => ['moved'],
    deleteThread: async (tid) => { deletedThreads.push(tid); },
  });
  assert.equal(delRes.deleted, true);
  assert.deepEqual(deletedThreads, ['tid-1']);
  assert.equal(fs.existsSync(created.path), false);
  assert.equal(store.getSync(created.id), null);
});

test('an unreadable local index cannot become a writable empty collection list', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-collections-invalid-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const registry = path.join(stateDir, 'collections.json');
  fs.writeFileSync(registry, '{');
  const store = new LocalCollections({ stateDir, defaultRoot: path.join(stateDir, 'projects') });
  await store.init();
  await assert.rejects(store.list(), { code: 'COLLECTIONS_UNAVAILABLE' });
  await assert.rejects(store.create({ name: 'new' }), { code: 'COLLECTIONS_UNAVAILABLE' });
  assert.equal(fs.readFileSync(registry, 'utf8'), '{');
});

test('integration: pure-local collections API, per-thread MCP config, memory injection & one-click delete', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-local-col-int-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const recordFile = path.join(dir, 'rpc-log.jsonl');
  const fakeBin = writeFakeCodex(dir, { mcpServers: ['alpha', 'beta'], recordFile });

  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CODEX_HOME: path.join(dir, '.codex'),
      CWEB_GEMINI_HOME: path.join(dir, '.gemini'),
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_CODEX_BIN: fakeBin,
      CWEB_WORKSPACE: dir,
      CWEB_STATE_DIR: path.join(dir, 'state'),
      CWEB_CONFIG_DIR: path.join(dir, 'config'),
      CWEB_CONVERSATION_ROOT: path.join(dir, 'conversations'),
      CWEB_COLLECTION_ROOT: path.join(dir, 'collections'),
      CWEB_REQUIRE_AUTH: '0',
      CWEB_PUBLIC_ORIGIN: origin,
      CWEB_CODEX_TRANSPORT: 'stdio',
      CWEB_ACCESS_PROFILE: 'full',
      CWEB_AUTONOMOUS_MODE: '1',
      CWEB_MCP_APPS: '0',
      CWEB_SHARED_MCP: '0',
      CWEB_LIFECYCLE_MAINTENANCE_ON_START: '0',
      CWEB_SANDBOX_SWEEP_ON_START: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });

  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${origin}/readyz`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  const ready = await fetch(`${origin}/readyz`);
  assert.equal(ready.ok, true, `server failed to start: ${stderr}`);

  const headers = { 'Content-Type': 'application/json', Origin: origin };

  // 1. Create pure-local collection with alpha MCP only
  const createRes = await fetch(`${origin}/api/collections`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: '余', mcpServers: ['alpha'] }),
  });
  assert.equal(createRes.status, 201);
  const { collection } = await createRes.json();
  assert.equal(collection.name, '余');
  assert.equal(collection.location, 'local');

  // Test the real registration from POST, not a source-code pattern for
  // the retired per-collection gateway. Only managed uploads have a TTL.
  const stateDir = path.join(dir, 'state');
  const expired = attachmentFilePath(collection.path, 'upload-colbatch1', 'file-colfile1', 'old.pdf');
  const recent = attachmentFilePath(collection.path, 'upload-colbatch1', 'file-colfile2', 'recent.png');
  const original = path.join(collection.path, 'spec.pdf');
  const staging = path.join(attachmentStagingDirectory(stateDir), 'upload-stale001.tmp');
  fs.mkdirSync(path.dirname(expired), { recursive: true });
  fs.mkdirSync(path.dirname(staging), { recursive: true });
  const expiredTime = new Date(Date.now() - ATTACHMENT_RETENTION_MS - 60_000);
  for (const file of [expired, recent, original, staging]) {
    fs.writeFileSync(file, 'test');
    if (file !== recent) fs.utimesSync(file, expiredTime, expiredTime);
  }
  const cleanup = pruneTrackedAttachmentArtifacts(stateDir);
  assert.ok(cleanup.removed.includes(expired));
  assert.ok(cleanup.stagingRemoved.includes(staging));
  assert.equal(fs.existsSync(recent), true);
  assert.equal(fs.existsSync(original), true);

  // 2. Archive endpoint is completely removed (404)
  const archRes = await fetch(`${origin}/api/collections/${collection.id}/archive`, { method: 'POST', headers, body: '{}' });
  assert.equal(archRes.status, 404);

  // 3. Save instructions & memory
  const memRes = await fetch(`${origin}/api/collections/${collection.id}/memory`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ instructions: '余生设备 DESKTOP-UQ2T725', revision: '0' }),
  });
  assert.equal(memRes.status, 200);

  // 4. Start thread inside collection -> Codex receives per-thread config & collection cwd
  const startRes = await fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method: 'thread/start', params: { collectionId: collection.id } }),
  });
  assert.equal(startRes.status, 200);
  const { result: started } = await startRes.json();
  assert.equal(started.thread.collectionId, collection.id);
  assert.equal(started.thread.collectionName, '余');
  assert.equal(started.thread.cwd, collection.path);

  // 5. Turn start injects collection memory into additionalContext
  const turnRes = await fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      method: 'turn/start',
      params: { threadId: started.thread.id, input: [{ type: 'text', text: 'ping' }] },
    }),
  });
  assert.equal(turnRes.status, 200);

  const rpcLog = fs.readFileSync(recordFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const startLog = rpcLog.filter((e) => e.method === 'thread/start').find((e) => e.params?.cwd === collection.path);
  assert.ok(startLog, `expected thread/start for collection cwd, got ${JSON.stringify(rpcLog.filter((e) => e.method === 'thread/start'))}`);
  assert.equal(startLog.params.config['mcp_servers.alpha.enabled'], true);
  assert.equal(startLog.params.config['mcp_servers.beta.enabled'], false);
  assert.equal(Object.hasOwn(startLog.params, 'collectionId'), false);

  const turnLog = rpcLog.find((e) => e.method === 'turn/start');
  assert.ok(turnLog.params.additionalContext['cweb.collection-memory'].value.includes('余生设备 DESKTOP-UQ2T725'));

  // A migrated child missing from thread/list still owns files, a receipt
  // and a cold-only engine session. A neighboring fork must stay untouched.
  const childId = randomUUID(), forkId = randomUUID();
  const sessionDir = path.join(dir, '.codex', 'sessions', '2026', '11', '12');
  const childFile = path.join(sessionDir, 'rollout-test-' + childId + '.jsonl');
  const fork = path.join(sessionDir, 'rollout-test-' + forkId + '.jsonl');
  const snapshot = path.join(dir, '.codex', 'shell_snapshots', childId + '.sh');
  const agy = path.join(dir, '.gemini', 'antigravity-cli', 'conversations', 'cold-only.db');
  const upload = attachmentFilePath(dir, 'upload-coldfile', 'file-coldfile', 'receipt.png');
  const extImage = path.join(stateDir, 'external-images', 'turn-cold-image.png');
  for (const file of [childFile, fork, snapshot, agy, upload, extImage]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'content');
  }
  fs.writeFileSync(childFile, JSON.stringify({ type: 'session_meta', payload: {
    id: childId, source: { subagent: { thread_spawn: { parent_thread_id: started.thread.id } } },
  } }) + '\n' + JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'lookup' } }));
  fs.writeFileSync(fork, JSON.stringify({ type: 'session_meta', payload: { id: forkId, forked_from_id: started.thread.id } }));
  const suffix = 'e3b0c44298fc1c149afbf4c8';
  const receipts = new SubmittedInputs(path.join(stateDir, 'submitted-inputs', suffix));
  const assets = new HistoryAssets(path.join(stateDir, 'history-assets', suffix));
  const image = { type: 'localImage', path: upload };
  await assets.registerLocalImage(upload, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  assert.ok(await assets.registeredLocalImage(upload));
  await receipts.write(childId, [{ input: [image] }]);
  const cold = new ColdTurnArchive(stateDir);
  cold.saveTurns(childId, [{ turnId: 'turn-cold', engine:'agy', sessionId:'cold-only', startedAt: 1710000000,
    status:'completed', items: [{ type:'userMessage', content: [image] }, { type: 'commandExecution', aggregatedOutput: 'abc'.repeat(5000) }] }]);
  const gz = cold.statsForThread(childId).gzBytes;
  cold.close();
  const url = origin + '/api/collections/' + collection.id;
  const usage = await (await fetch(url + '/usage')).json();
  assert.equal(usage.childCount, 1, JSON.stringify(usage));
  assert.equal(usage.threadCount, 1);
  assert.equal(usage.nativeBytes, fs.statSync(childFile).size);
  assert.equal(usage.engineBytes, fs.statSync(agy).size);
  assert.equal(usage.coldBytes, gz);
  assert.ok(usage.attachmentBytes > 14);
  assert.ok(usage.receiptBytes > 7);
  assert.equal(usage.workspaceBytes, 8);
  assert.equal(usage.bytes, Object.entries(usage).reduce((total, [key,value]) => key.endsWith('Bytes') ? total + value : total, 0));
  const invalid = await fetch(url + '/threads', {method:'POST', headers, body:JSON.stringify({threadId:'nonexistent'})});
  assert.equal(invalid.status, 404);
  const stale = await fetch(url, { method:'DELETE', headers, body:JSON.stringify({ confirmName:'余', revision:'old' }) });
  assert.equal(stale.status, 409);
  assert.equal(fs.existsSync(childFile), true);

  // A moved member keeps its outside cwd through a lossless rollover.
  const rpc = async (method, params) => {
    const resp = await fetch(origin + '/api/rpc', {method:'POST',headers,body:JSON.stringify({method,params})});
    assert.equal(resp.status,200,await resp.clone().text());
    return (await resp.json()).result;
  };
  const outside = path.join(dir, 'independent');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const moved = (await rpc('thread/start', {cwd:outside})).thread.id;
  const attach = await fetch(url + '/threads', {method:'POST',headers,body:JSON.stringify({ threadId:moved })});
  assert.equal(attach.status, 200, await attach.clone().text());
  await rpc('turn/start', {threadId:moved,input:[{type:'text',text:'keep context'}]});
  const log = fs.readFileSync(recordFile,'utf8').trim().split('\n').map(row=>JSON.parse(row));
  const request = log.find(r => r.method === 'turn/start' && r.params.threadId === moved);
  assert.match(request.params.additionalContext['cweb.collection-memory'].value, /余生设备/);
  const rollover = () => fetch(origin + '/api/thread-rollover', { method:'POST',headers,body:JSON.stringify({threadId:moved}) });
  const recentCalls = () => fs.readFileSync(recordFile, 'utf8').trim().split('\n').slice(log.length).map(JSON.parse);
  fs.writeFileSync(recordFile + '.incomplete', '');
  const incomplete = await rollover();
  assert.equal(incomplete.status, 503, await incomplete.clone().text());
  assert.equal((await incomplete.json()).error, 'EXTERNAL_CONTEXT_UNAVAILABLE');
  assert.ok(!recentCalls().some(r => ['thread/start', 'thread/delete'].includes(r.method)));
  fs.unlinkSync(recordFile + '.incomplete');
  fs.writeFileSync(recordFile + '.hold', '');
  const pendingRoll = rollover();
  try {
    for (let i = 0; i < 250 && !fs.existsSync(recordFile + '.reading'); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(fs.existsSync(recordFile + '.reading'));
    const params = { threadId: moved, input: [{ type: 'text', text: 'late message' }] };
    for (const [endpoint, body] of [['rpc', { method:'turn/start', params }], ['external-queue', params],
      ['thread-rollover', { threadId: moved }]]) {
      const response = await fetch(origin + '/api/' + endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal(response.status, 409, await response.clone().text());
      assert.equal((await response.json()).error, 'ROLLOVER_IN_PROGRESS');
    }
    assert.equal((await fetch(origin + '/api/external-queue?threadId=' + moved)).status, 200);
  } finally { fs.unlinkSync(recordFile + '.hold'); }
  const sourceChanged = await pendingRoll;
  assert.equal(sourceChanged.status, 409, await sourceChanged.clone().text());
  assert.equal((await sourceChanged.json()).error, 'THREAD_CHANGED');
  assert.ok(!recentCalls().some(r => ['turn/start', 'thread/start', 'thread/delete'].includes(r.method)));
  const rolled = await rollover();
  assert.equal(rolled.status,200,await rolled.clone().text());
  const replacement = await rolled.json();
  assert.equal(replacement.thread.collectionId, collection.id);
  assert.equal(replacement.thread.cwd, outside);
  assert.ok(!recentCalls().some(r => r.method === 'thread/items/list'));
  assert.equal(recentCalls().filter(r => r.method === 'thread/delete' && r.params.threadId === moved).length, 1);
  const archive = new SandboxHistory(path.join(stateDir, 'rollover-history.sqlite'));
  try {
    assert.equal(archive.search(moved, 'keep the extra direction').length, 1);
    assert.equal(archive.search(moved, 'PRIVATE_RESULT').length, 0);
  } finally { archive.close(); }
  const next = replacement.newThreadId;
  await rpc('turn/start', { threadId: next, input: [{ type: 'text', text: 'continue after rollover' }] });
  const forwarded = recentCalls().find(r => r.method === 'turn/start' && r.params.threadId === next);
  assert.match(forwarded.params.input[0].text, /keep context.*keep the extra direction.*verify-work.*exit=0.*ok.*continue after rollover/s);
  assert.doesNotMatch(forwarded.params.input[0].text, /PRIVATE_RESULT/);
  const current = await (await fetch(url + '/usage')).json();
  assert.equal(current.threadCount, 2);
  assert.equal(current.rolloverTurns, 1);
  assert.ok(current.rolloverBytes > 0);
  const changed = await fetch(url, { method:'DELETE', headers, body:JSON.stringify({ confirmName:'余', revision:usage.revision }) });
  assert.equal(changed.status, 409);

  const unverified = await fetch(url, { method:'DELETE', headers, body:JSON.stringify({ confirmName:'余' }) });
  assert.equal(unverified.status, 409);
  // 6. Confirmed deletion removes collection, thread, and workspace dir
  const delRes = await fetch(`${origin}/api/collections/${collection.id}`, {
    method: 'DELETE',
    headers,
    body: JSON.stringify({ confirmName: '余', revision: current.revision }),
  });
  assert.equal(delRes.status, 200, await delRes.clone().text());
  const delBody = await delRes.json();
  assert.equal(delBody.deleted, true);
  assert.ok(delBody.deletedThreadIds.includes(started.thread.id));
  assert.ok(delBody.deletedThreadIds.includes(childId));
  assert.ok(delBody.deletedThreadIds.includes(replacement.newThreadId));
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
  for (const file of [childFile, snapshot, receipts.file(childId), agy, upload, extImage]) {
    assert.equal(fs.existsSync(file), false, file);
  }
  assert.equal(await assets.registeredLocalImage(upload), null);
  assert.equal(cold.countForThread(childId), 0);
  cold.close();
  assert.equal(fs.existsSync(fork), true);
  assert.equal(fs.existsSync(collection.path), false);

  const listAfter = await (await fetch(`${origin}/api/collections`)).json();
  assert.equal(listAfter.collections.length, 0);
});
