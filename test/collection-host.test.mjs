import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
