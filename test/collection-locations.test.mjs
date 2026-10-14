import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CollectionStore } from '../src/collection-store.mjs';
import { CollectionLocations } from '../src/collection-locations.mjs';

async function setup(t) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-locations-')); t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const store = new CollectionStore({ stateDir: path.join(stateDir, 'local-state'), defaultRoot: path.join(stateDir, 'projects') }); await store.init();
  const local = { store, list: async () => ({ ...await store.list(), capabilities: { supported: true } }) };
  let offline = false, remoteRoot = '/srv/development';
  const calls = [], remote = { localMount: '/mnt/dev', remoteRoot,
    async requestBackend(route, options = {}) { calls.push({ route, options }); if (offline) throw Object.assign(new Error('offline'), { code: 'OFFLINE' }); if (options.body) remoteRoot = options.body.root; return { root: remoteRoot, collections: [{ id: 'c-remote', path: '/srv/development/c-remote', name: 'remote' }], capabilities: { supported: true } }; },
    async syncControl() {}, async assertPathOutsideCollections(value) { if (value.startsWith('/mnt/dev')) throw new Error('remote protected'); },
  };
  const locations = new CollectionLocations({ local, remote, stateDir }); await locations.init();
  return { stateDir, store, local, remote, locations, calls, setOffline(value) { offline = value; } };
}

test('both inventories are visible; registry ownership never depends on the selected default', async t => {
  const s = await setup(t), c = await s.store.create({ name: 'local', initializeProject: true });
  const inventory = await s.locations.list();
  assert.equal(inventory.location, 'remote'); assert.equal(inventory.locations.length, 2);
  assert.deepEqual(inventory.collections.map(item => item.location), ['local', 'remote']);
  assert.equal(await s.locations.ownsLocal(c.id), true); assert.equal(await s.locations.ownsLocal('c-remote'), false);
  const root = path.join(s.stateDir, 'other-root'); await fs.mkdir(root);
  await s.locations.setRoot(root, 'local');
  assert.equal((await s.store.get(c.id)).path, c.path, 'existing collections never move');
  assert.equal((await s.locations.list()).location, 'local');
  const restarted = new CollectionLocations({ local: s.local, remote: s.remote, stateDir: s.stateDir }); await restarted.init();
  assert.equal(restarted.location, 'local'); assert.equal((await fs.stat(restarted.file)).mode & 0o777, 0o600);
});

test('offline remote retains known inventory; local creation, settings and ownership still work', async t => {
  const s = await setup(t); await s.locations.list(); s.setOffline(true);
  const inventory = await s.locations.list(); assert.equal(inventory.partial, true);
  assert.equal(inventory.collections[0].available, false); assert.equal(inventory.capabilities.supported, true);
  const root = path.join(s.stateDir, 'native'); await fs.mkdir(root);
  await s.locations.setRoot(root, 'local');
  const c = await s.store.create({ name: 'offline-local' }); assert.equal(await s.locations.ownsLocal(c.id), true);
  await s.locations.assertPathOutsideCollections(path.join(s.stateDir, 'ordinary'));
  await assert.rejects(s.locations.assertPathOutsideCollections(c.path));
  await assert.rejects(s.locations.assertPathOutsideCollections('/mnt/dev/c-remote'), /remote protected/);
});

test('invalid, unavailable or mounted local targets fail without changing the default', async t => {
  const s = await setup(t);
  assert.throws(() => s.locations.target('other'), { code: 'COLLECTION_LOCATION_INVALID' });
  assert.throws(() => s.locations.assertLocalNativePath('/mnt/dev/folder'), { code: 'COLLECTION_LOCAL_MOUNT_UNSUPPORTED' });
  assert.doesNotThrow(() => s.locations.assertLocalNativePath('/mnt/dev-other/folder'));
  await assert.rejects(s.locations.setRoot('/mnt/dev/native', 'local'), { code: 'COLLECTION_LOCAL_MOUNT_UNSUPPORTED' });
  assert.equal(s.locations.location, 'remote');
  await s.locations.setRoot('/srv/new-projects', 'remote');
  assert.equal((await s.locations.list()).root, '/srv/new-projects');
  assert(s.calls.some(item => item.route === '/api/collections/settings' && item.options.method === 'PATCH'));
  const localOnly = new CollectionLocations({ local: s.local, stateDir: s.stateDir }); await localOnly.init();
  assert.throws(() => localOnly.target(), { code: 'COLLECTION_REMOTE_NOT_CONFIGURED' });
});

test('colliding IDs fail closed rather than routing a different machine by accident', async t => {
  const s = await setup(t), c = await s.store.create({ name: 'local' });
  s.remote.requestBackend = async () => ({ root: '/srv', collections: [{ id: c.id }] });
  await assert.rejects(s.locations.list(), { code: 'COLLECTION_LOCATION_CONFLICT' });
});

test('two tabs share a remote inventory read and use the normal host read budget', async t => {
  const s = await setup(t); let release, reads = 0, budget;
  const pending = new Promise(resolve => { release = resolve; });
  s.remote.requestBackend = async (_route, options) => { reads++; budget = options.timeoutMs; return pending; };
  const a = s.locations.list(), b = s.locations.list();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reads, 1); assert.equal(budget, 15_000);
  release({ root: '/srv/development', collections: [], capabilities: { supported: true } });
  assert.equal((await a).partial, false); assert.equal((await b).partial, false);
});
