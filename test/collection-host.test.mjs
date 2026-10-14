import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CollectionHost, collectionContext, scopedConfig } from '../src/collection-host.mjs';

async function setup(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-host-'));
  const clients = [];
  const host = new CollectionHost({ config: { stateDir: path.join(dir, 'state'), collectionRoot: path.join(dir, 'projects'), collectionMaxActive: 3 },
    codexOptions: {}, wire() {}, capabilityProbe: () => ({ supported: true }),
    runtimeFactory: async () => { const client = { isReady: () => !client.closed, closed: false, async closeAsync() { client.closed = true; } }; clients.push(client); return client; },
    ...options,
  });
  await host.init();
  t.after(async () => { await host.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const collection = await host.store.create({ name: 'test collection' });
  const project = await host.store.addProject(collection.id, { name: 'test project' });
  return { host, collection, project, clients };
}

test('concurrent project tabs share exactly one runtime and retain separate request context', async (t) => {
  const { host, collection, project, clients } = await setup(t);
  const project2 = await host.store.addProject(collection.id, { name: 'second project' });
  const [a, b] = await Promise.all([host.context(collection.id, project.id), host.context(collection.id, project2.id)]);
  assert.equal(clients.length, 1);
  assert.equal(a.client, b.client);
  const config = scopedConfig({ workspace: '/legacy', stateDir: '/legacy-state', codexTransport: 'websocket' });
  await Promise.all([a, b].map((scope) => collectionContext.run(scope, async () => {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(config.workspace, scope.project.path);
    assert.equal(config.stateDir, path.join(collection.path, '.gateway'));
    assert.equal(config.codexTransport, 'stdio');
  })));
  assert.equal(config.workspace, '/legacy');
});

test('collection-only context selects the first project for new conversations', async (t) => {
  const { host, collection, project } = await setup(t);
  const second = await host.store.addProject(collection.id, { name: 'second project' });
  const scope = await host.context(collection.id);
  assert.equal(scope.collectionOnly, true);
  assert.equal(scope.project.id, project.id);
  assert.notEqual(scope.project.id, second.id);
  const legacy = await host.context(collection.id, second.id);
  assert.equal(legacy.collectionOnly, false);
  assert.equal(legacy.project.id, second.id);
});

test('archive stops owned runtime; restore lazily creates a fresh runtime without deleting files', async (t) => {
  const { host, collection, project, clients } = await setup(t);
  await host.context(collection.id, project.id);
  const sentinel = path.join(project.path, 'keep.txt');
  await fs.writeFile(sentinel, 'keep');
  await host.archive(collection.id);
  assert.equal(clients[0].closed, true);
  await assert.rejects(host.context(collection.id, project.id));
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'keep');
  await host.store.unarchive(collection.id);
  await host.context(collection.id, project.id);
  assert.equal(clients.length, 2);
});

test('deletion blocks new requests, waits for process exit, and drains in-flight writes before unlink', async (t) => {
  let exited;
  const { host, collection, project } = await setup(t, { runtimeFactory: async () => ({ isReady: () => true,
    closeAsync: () => new Promise((resolve) => { exited = resolve; }),
  }) });
  const scope = await host.context(collection.id, project.id);
  let finishWrite;
  const write = host.run(scope, { destroy() {} }, { destroy() {} }, () => new Promise((resolve) => { finishWrite = resolve; }));
  const deletion = host.delete(collection.id, collection.name);
  while (!exited) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(host.context(collection.id, project.id), { code: 'COLLECTION_BUSY' });
  await fs.access(collection.path);
  exited();
  await new Promise((resolve) => setImmediate(resolve));
  await fs.access(collection.path);
  finishWrite(); await write;
  const result = await deletion;
  assert.equal(result.deleted, true);
  await assert.rejects(fs.access(collection.path), { code: 'ENOENT' });
  assert.equal((await host.list()).collections.length, 0);
  assert.equal((await host.delete(collection.id, collection.name)).alreadyAbsent, true);
});

test('failed process stop preserves collection and can be retried without affecting another runtime', async (t) => {
  let fail = true;
  const { host, collection, project } = await setup(t, { runtimeFactory: async () => ({ isReady: () => true,
    async closeAsync() { if (fail) throw new Error('test stop failed'); },
  }) });
  await host.context(collection.id, project.id);
  await assert.rejects(host.delete(collection.id, collection.name), /stop failed/);
  await fs.access(collection.path);
  assert.equal((await host.list()).collections.length, 1);
  fail = false;
  assert.equal((await host.delete(collection.id, collection.name)).deleted, true);
});

test('deletion refuses an external open file until its handle is closed', { skip: process.platform !== 'linux' }, async (t) => {
  const { host, collection, project } = await setup(t);
  const ownedFile = path.join(project.path, 'held.bin');
  await fs.writeFile(ownedFile, Buffer.alloc(1024 * 1024));
  const handle = await fs.open(ownedFile, 'r');
  t.after(() => handle.close().catch(() => {}));
  await assert.rejects(host.delete(collection.id, collection.name), { code: 'COLLECTION_OPEN_REFERENCES' });
  assert.equal((await host.list()).collections[0].status, 'delete_failed');
  await fs.access(ownedFile);
  await handle.close();
  assert.equal((await host.delete(collection.id, collection.name)).deleted, true);
  await assert.rejects(fs.access(collection.path), { code: 'ENOENT' });
});

test('deletion refuses an external process whose working directory is inside the collection', { skip: process.platform !== 'linux' }, async (t) => {
  const { host, collection, project } = await setup(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: project.path, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  await assert.rejects(host.delete(collection.id, collection.name), { code: 'COLLECTION_OPEN_REFERENCES' });
  await fs.access(project.path);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
  assert.equal((await host.delete(collection.id, collection.name)).deleted, true);
});

test('a request that ignores socket closure times out deletion without removing data, then permits retry', async (t) => {
  const { host, collection, project } = await setup(t, { stopTimeoutMs: 30 });
  const scope = await host.context(collection.id, project.id);
  const ownedFile = path.join(project.path, 'must-survive.txt');
  await fs.writeFile(ownedFile, 'owned');
  let finishRequest;
  const pending = host.run(scope, { destroy() {} }, { destroy() {} }, () => new Promise((resolve) => { finishRequest = resolve; }));
  await assert.rejects(host.delete(collection.id, collection.name), { code: 'COLLECTION_STOP_TIMEOUT' });
  assert.equal(await fs.readFile(ownedFile, 'utf8'), 'owned');
  assert.equal((await host.list()).collections[0].status, 'delete_failed');
  finishRequest(); await pending;
  assert.equal((await host.delete(collection.id, collection.name)).deleted, true);
  await assert.rejects(fs.access(collection.path), { code: 'ENOENT' });
});

test('a runtime that does not confirm process exit times out deletion without removing data', async (t) => {
  let confirmExit;
  const exit = new Promise((resolve) => { confirmExit = resolve; });
  const { host, collection, project } = await setup(t, { stopTimeoutMs: 30,
    runtimeFactory: async () => ({ isReady: () => true, closeAsync: () => exit }),
  });
  await host.context(collection.id, project.id);
  const ownedFile = path.join(project.path, 'must-survive.txt');
  await fs.writeFile(ownedFile, 'owned');
  await assert.rejects(host.delete(collection.id, collection.name), { code: 'COLLECTION_STOP_TIMEOUT' });
  assert.equal(await fs.readFile(ownedFile, 'utf8'), 'owned');
  assert.equal((await host.list()).collections[0].status, 'delete_failed');
  confirmExit();
  assert.equal((await host.delete(collection.id, collection.name)).deleted, true);
  await assert.rejects(fs.access(collection.path), { code: 'ENOENT' });
});

test('deletion during a stalled runtime start keeps files until the start resolves and retry stops it', async (t) => {
  let releaseStart;
  const { host, collection, project } = await setup(t, { stopTimeoutMs: 30,
    runtimeFactory: () => new Promise((resolve) => {
      releaseStart = () => resolve({ isReady: () => true, async closeAsync() {} });
    }),
  });
  const ownedFile = path.join(project.path, 'must-survive.txt');
  await fs.writeFile(ownedFile, 'owned');
  const context = host.context(collection.id, project.id);
  const rejectedContext = assert.rejects(context, { code: 'COLLECTION_BUSY' });
  while (!releaseStart) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(host.delete(collection.id, collection.name), { code: 'COLLECTION_STOP_TIMEOUT' });
  assert.equal(await fs.readFile(ownedFile, 'utf8'), 'owned');
  assert.equal((await host.list()).collections[0].status, 'delete_failed');
  releaseStart(); await rejectedContext;
  assert.equal((await host.delete(collection.id, collection.name)).deleted, true);
  await assert.rejects(fs.access(collection.path), { code: 'ENOENT' });
});

test('creation is fail closed without OS isolation capability', async (t) => {
  const { host, collection, project, clients } = await setup(t, { capabilityProbe: () => ({ supported: false, message: 'sandbox missing' }) });
  await assert.rejects(host.context(collection.id, project.id), { code: 'COLLECTION_ISOLATION_UNAVAILABLE' });
  assert.equal(clients.length, 0);
});

test('an archive completed during capability probing cannot restart a stale active collection', async (t) => {
  let releaseProbe;
  const { host, collection, project, clients } = await setup(t, {
    capabilityProbe: () => new Promise((resolve) => { releaseProbe = () => resolve({ supported: true }); }),
  });
  const pending = host.context(collection.id, project.id);
  const rejected = assert.rejects(pending);
  while (!releaseProbe) await new Promise((resolve) => setImmediate(resolve));
  await host.archive(collection.id);
  releaseProbe();
  await rejected;
  assert.equal(clients.length, 0);
  assert.equal(host.runtimes.size, 0);
});

async function fakeMcpCli(t, names) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-host-mcp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fake-codex');
  const listing = JSON.stringify(names.map((name) => ({ name, transport: { type: 'stdio' } })));
  await fs.writeFile(file, `#!/bin/sh\nprintf '%s' '${listing}'\n`, { mode: 0o755 });
  return file;
}

test('MCP choice must be bound on this host, while stored names can always be removed', async (t) => {
  const codexBin = await fakeMcpCli(t, ['alpha', 'beta']);
  const { host, collection } = await setup(t, { codexOptions: { codexBin } });
  assert.deepEqual(await host.mcpChoice(['alpha']), ['alpha']);
  await assert.rejects(host.mcpChoice(['gamma']), { code: 'MCP_SERVER_UNAVAILABLE', status: 400 });

  await host.store.setMcpServers(collection.id, ['alpha', 'gone']);
  host.options.codexBin = path.join(os.tmpdir(), `missing-codex-${process.pid}`);
  assert.deepEqual((await host.setMcpServers(collection.id, ['alpha'])).collection.mcpServers, ['alpha']);
  await assert.rejects(host.setMcpServers(collection.id, ['alpha', 'new']), { code: 'MCP_SERVERS_UNAVAILABLE' });
});

test('changing the MCP choice stops an idle runtime, but defers while a turn or request is running', async (t) => {
  const codexBin = await fakeMcpCli(t, ['alpha', 'beta']);
  const seen = [];
  const { host, collection, clients } = await setup(t, {
    codexOptions: { codexBin },
    runtimeFactory: async ({ collection: record }) => {
      seen.push(record.mcpServers);
      const client = { isReady: () => !client.closed, closed: false, async closeAsync() { client.closed = true; } };
      clients.push(client);
      return client;
    },
  });
  assert.equal((await host.setMcpServers(collection.id, ['alpha'])).runtime, 'none');

  await host.context(collection.id);
  assert.deepEqual(seen, [['alpha']]);
  const state = host.runtimes.get(collection.id).state;
  state.turns.add('thread-1:turn-1');
  const pending = await host.setMcpServers(collection.id, ['beta']);
  assert.equal(pending.runtime, 'pending');
  assert.equal(clients[0].closed, false);

  state.turns.clear();
  assert.equal(await host.applyPendingMcpChoice(collection.id), true);
  assert.equal(clients[0].closed, true);
  assert.equal(host.runtimes.has(collection.id), false);
  await host.context(collection.id);
  assert.deepEqual(seen, [['alpha'], ['beta']]);
  const idle = await host.setMcpServers(collection.id, ['alpha']);
  assert.equal(idle.runtime, 'stopped');
  assert.equal(await host.applyPendingMcpChoice(collection.id), false);
});
