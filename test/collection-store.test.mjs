import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CollectionStore } from '../src/collection-store.mjs';

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-collections-'));
  const stateDir = path.join(dir, 'state');
  const root = path.join(dir, 'projects');
  await fs.mkdir(root);
  const store = new CollectionStore({ stateDir, defaultRoot: root });
  await store.init();
  return { dir, stateDir, root, store };
}

async function cleanup(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

async function writeCreateIntent({ stateDir, root, id, name = 'crashed collection', rootIdentity, collectionIdentity = null }) {
  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  const targetRootIdentity = rootIdentity || registry.rootIdentity;
  const target = path.join(root, id);
  await fs.writeFile(path.join(stateDir, `.collection-create-${id}.json`), `${JSON.stringify({
    version: 1,
    id,
    name,
    rootPath: root,
    rootIdentity: targetRootIdentity,
    collectionPath: target,
    collectionIdentity,
  })}\n`, { mode: 0o600 });
  return target;
}

async function directoryIdentity(target) {
  const stat = await fs.lstat(target);
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

test('creates an isolated collection and returns projects from addProject', async (t) => {
  const { dir, store } = await fixture();
  t.after(() => cleanup(dir));

  const collection = await store.create({ name: '网站一号' });
  assert.match(collection.id, /^c-/);
  assert.equal(collection.status, 'active');
  assert.deepEqual(collection.projects, []);
  for (const target of [collection.home, collection.codexHome, collection.cache, collection.tmp, collection.projectsPath]) {
    const stat = await fs.lstat(target);
    assert.equal(stat.isDirectory(), true);
    assert.equal(stat.isSymbolicLink(), false);
  }

  const project = await store.addProject(collection.id, { name: '前端' });
  assert.match(project.id, /^p-/);
  assert.equal(project.name, '前端');
  assert.equal(path.dirname(project.path), collection.projectsPath);
  assert.equal((await store.get(collection.id)).projects[0].id, project.id);
});

test('initializes one default project only when requested by the collection transaction', async (t) => {
  const { dir, stateDir, store } = await fixture();
  t.after(() => cleanup(dir));

  const collection = await store.create({ name: '默认工作区', initializeProject: true });
  assert.equal(collection.projects.length, 1);
  assert.equal(collection.projects[0].name, collection.name);
  await fs.access(collection.projects[0].path);
  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  assert.equal(registry.collections[0].projects.length, 1);
  assert.equal(registry.collections[0]._guard.projects[collection.projects[0].id].ino != null, true);
});

test('ifEmpty project creation is idempotent across concurrent callers', async (t) => {
  const { dir, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '旧空集合' });
  const [first, second] = await Promise.all([
    store.addProject(collection.id, { name: '第一个工作目录', ifEmpty: true }),
    store.addProject(collection.id, { name: '重复进入', ifEmpty: true }),
  ]);
  assert.equal(first.id, second.id);
  assert.equal((await store.get(collection.id)).projects.length, 1);
  const regular = await store.addProject(collection.id, { name: '第二个工作目录' });
  assert.notEqual(regular.id, first.id);
  assert.equal((await store.get(collection.id)).projects.length, 2);
});

test('rolls back the default project and collection when initialization fails', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const readDirectoryIdentity = store._readDirectoryIdentity.bind(store);
  let failProjectIdentity = true;
  store._readDirectoryIdentity = async (target, label, options) => {
    if (failProjectIdentity && label === '项目目录') {
      failProjectIdentity = false;
      const error = new Error('simulated project identity failure');
      error.code = 'EIO';
      throw error;
    }
    return readDirectoryIdentity(target, label, options);
  };

  await assert.rejects(store.create({ name: '失败默认工作区', initializeProject: true }), (error) => error.code === 'COLLECTION_CREATE_FAILED');
  assert.deepEqual(await fs.readdir(root), []);
  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  assert.deepEqual(registry.collections, []);
  assert.deepEqual((await fs.readdir(stateDir)).filter((name) => name.startsWith('.collection-create-')), []);
});

test('preserves a collection when registry rename is followed by an uncertain directory sync', async (t) => {
  const { dir, stateDir, store } = await fixture();
  t.after(() => cleanup(dir));

  const syncRegistryDirectory = store._syncRegistryDirectory.bind(store);
  let fail = true;
  store._syncRegistryDirectory = async () => {
    if (fail) {
      fail = false;
      const error = new Error('simulated directory fsync failure');
      error.code = 'EIO';
      throw error;
    }
    return syncRegistryDirectory();
  };

  await assert.rejects(store.create({ name: '提交状态待确认' }), (error) => (
    error.code === 'REGISTRY_COMMIT_UNCERTAIN'
      && error.status === 503
      && error.committed === true
  ));

  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  assert.equal(registry.collections.length, 1);
  const collection = registry.collections[0];
  assert.equal((await fs.stat(collection.path)).isDirectory(), true);
  assert.equal((await store.list()).collections[0].id, collection.id);
  assert.equal((await fs.stat(path.join(stateDir, `.collection-create-${collection.id}.json`))).isFile(), true);
});

test('preserves a project when its registry commit becomes uncertain', async (t) => {
  const { dir, stateDir, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '项目提交状态待确认' });

  const syncRegistryDirectory = store._syncRegistryDirectory.bind(store);
  store._syncRegistryDirectory = async () => {
    const error = new Error('simulated directory fsync failure');
    error.code = 'EIO';
    throw error;
  };

  await assert.rejects(store.addProject(collection.id, { name: '保留项目' }), (error) => (
    error.code === 'REGISTRY_COMMIT_UNCERTAIN'
      && error.status === 503
      && error.committed === true
  ));

  const current = await store.get(collection.id);
  assert.equal(current.projects.length, 1);
  assert.equal((await fs.stat(current.projects[0].path)).isDirectory(), true);
  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  assert.equal(registry.collections[0].projects.length, 1);
  await syncRegistryDirectory();
});

test('persists root changes while retaining old collection paths after restart', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const first = await store.create({ name: '旧根集合' });
  const nextRoot = path.join(dir, 'next-root');
  await fs.mkdir(nextRoot);

  const switched = await store.setRoot(nextRoot);
  assert.equal(switched.root, nextRoot);
  const second = await store.create({ name: '新根集合' });
  assert.equal(second.path, path.join(nextRoot, second.id));
  assert.equal(first.path, path.join(root, first.id));

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  const inventory = await restarted.list();
  assert.equal(inventory.root, nextRoot);
  assert.deepEqual(inventory.collections.map((item) => item.id), [first.id, second.id]);
  await restarted.setRoot(root);
  assert.equal((await restarted.get(first.id)).path, first.path);
  assert.equal((await restarted.get(second.id)).path, second.path);
  assert.equal((await restarted.list()).root, root, 'a recorded historical root can be selected again');
});

test('rejects dangerous roots and roots nested with existing collections', async (t) => {
  const { dir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '受保护集合' });
  await assert.rejects(store.setRoot('relative-root'), (error) => error.code === 'INVALID_PATH' && error.status === 400);
  await assert.rejects(store.setRoot(path.parse(root).root), (error) => error.code === 'INVALID_ROOT');
  await assert.rejects(store.setRoot(path.dirname(root)), (error) => error.code === 'ROOT_NESTED_COLLECTION');
  const link = path.join(dir, 'root-link');
  await fs.symlink(root, link, 'dir');
  await assert.rejects(store.setRoot(link), (error) => error.code === 'INVALID_ROOT' || error.code === 'PATH_REPLACED');
  assert.equal((await store.get(collection.id)).path, collection.path);
});

test('requires an exact delete confirmation and removes only the owned collection', async (t) => {
  const { dir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '待删除集合' });
  const project = await store.addProject(collection.id, { name: '服务' });
  const outside = path.join(dir, 'keep.txt');
  await fs.writeFile(path.join(project.path, 'main.js'), 'console.log(1);');
  await fs.writeFile(outside, 'keep');

  await assert.rejects(store.beginDelete(collection.id, '待删除集'), (error) => error.code === 'DELETE_CONFIRMATION_REQUIRED' && error.status === 400);
  await store.beginDelete(collection.id, collection.name);
  assert.equal((await store.get(collection.id, { allowInactive: true })).status, 'deleting');
  const result = await store.finishDelete(collection.id);
  assert.equal(result.deleted, true);
  assert.equal(result.id, collection.id);
  assert.equal(await fs.stat(root).then((stat) => stat.isDirectory()), true);
  assert.equal(await fs.stat(outside).then((stat) => stat.isFile()), true);
  assert.equal((await store.list()).collections.length, 0);
});

test('deletion removes a collection deeper than the usage display limit', async (t) => {
  const { dir, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '深目录集合' });
  let nested = collection.projectsPath;
  for (let depth = 0; depth < 140; depth += 1) {
    nested = path.join(nested, 'd');
    await fs.mkdir(nested);
  }
  await fs.writeFile(path.join(nested, 'payload'), 'owned');

  await assert.rejects(store.usage(collection.id), (error) => error.code === 'USAGE_LIMIT');
  await store.beginDelete(collection.id, collection.name);
  assert.equal((await store.finishDelete(collection.id)).deleted, true);
  await assert.rejects(fs.access(collection.path), (error) => error.code === 'ENOENT');
});

test('marks a substituted collection path as failed and supports a safe retry', async (t) => {
  const { dir, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '替换测试' });
  await store.beginDelete(collection.id, collection.name);
  const moved = `${collection.path}.moved`;
  await fs.rename(collection.path, moved);
  await fs.symlink(moved, collection.path, 'dir');
  await assert.rejects(store.finishDelete(collection.id), (error) => error.code === 'PATH_REPLACED');
  assert.equal((await store.get(collection.id, { allowInactive: true })).status, 'delete_failed');
  await fs.unlink(collection.path);
  await fs.rename(moved, collection.path);
  await store.beginDelete(collection.id, collection.name);
  const result = await store.finishDelete(collection.id);
  assert.equal(result.deleted, true);
});

test('usage does not follow symlinks and counts hard-linked data once', async (t) => {
  const { dir, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '用量测试' });
  const project = await store.addProject(collection.id, { name: '数据' });
  const file = path.join(project.path, 'data.bin');
  const hardLink = path.join(project.path, 'data-copy.bin');
  const outside = path.join(dir, 'outside.bin');
  await fs.writeFile(file, '12345');
  await fs.link(file, hardLink);
  await fs.writeFile(outside, 'outside-data-that-must-not-be-read');
  const link = path.join(project.path, 'outside-link');
  await fs.symlink(outside, link);

  const usage = await store.usage(collection.id);
  assert.equal(usage.symlinks, 1);
  assert.equal(usage.hardLinks, 1);
  assert.equal(usage.files, 3);
  assert.equal(usage.uniqueFiles, 2);
  assert.ok(usage.bytes < 5 + (await fs.lstat(link)).size + (await fs.stat(outside)).size);
});

test('loads a missing custom root without creating a fallback directory', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '挂载集合' });
  const customRoot = path.join(dir, 'custom-mount');
  await fs.mkdir(customRoot);
  await store.setRoot(customRoot);
  await store.create({ name: '自定义根集合' });
  await fs.rename(customRoot, `${customRoot}.offline`);

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  const inventory = await restarted.list();
  assert.equal(inventory.root, customRoot);
  assert.equal(inventory.error.code, 'ROOT_UNAVAILABLE');
  assert.ok(inventory.collections.some((item) => item.path.startsWith(customRoot) && item.error));
  await assert.rejects(restarted.create({ name: '不应回退' }), (error) => error.code === 'ROOT_UNAVAILABLE');
  assert.equal(await fs.stat(root).then((stat) => stat.isDirectory()), true);
  assert.equal(collection.status, 'active');
});

test('detects root identity replacement after a restart', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  await store.create({ name: '身份集合' });
  const oldRoot = `${root}.old`;
  await fs.rename(root, oldRoot);
  await fs.mkdir(root);
  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  const inventory = await restarted.list();
  assert.equal(inventory.error.code, 'PATH_REPLACED');
});

test('reclaims only an owned crash intent and leaves an unmarked user directory', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => cleanup(dir));
  const orphanId = 'c-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const orphan = await writeCreateIntent({ stateDir, root, id: orphanId, collectionIdentity: null });
  await fs.mkdir(orphan);
  await fs.writeFile(path.join(orphan, 'partial.txt'), 'owned partial create');
  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  const orphanIdentity = await directoryIdentity(orphan);
  await fs.writeFile(path.join(stateDir, `.collection-create-${orphanId}.json`), `${JSON.stringify({
    version: 1,
    id: orphanId,
    name: 'crashed collection',
    rootPath: root,
    rootIdentity: registry.rootIdentity,
    collectionPath: orphan,
    collectionIdentity: orphanIdentity,
  })}\n`, { mode: 0o600 });
  const userId = 'c-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const userDirectory = path.join(root, userId);
  await fs.mkdir(userDirectory);
  await fs.writeFile(path.join(userDirectory, 'keep.txt'), 'user data');

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  await assert.rejects(fs.access(orphan), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(stateDir, `.collection-create-${orphanId}.json`)), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(userDirectory, 'keep.txt'), 'utf8'), 'user data');
  assert.deepEqual((await restarted.list()).collections, []);
});

test('does not reclaim an intent when the target identity is not yet durable and contains data', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => cleanup(dir));
  const id = 'c-cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const target = await writeCreateIntent({ stateDir, root, id });
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'operator-data.txt'), 'preserve');

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  assert.equal(await fs.readFile(path.join(target, 'operator-data.txt'), 'utf8'), 'preserve');
  await fs.access(path.join(stateDir, `.collection-create-${id}.json`));
});

test('keeps a pending create when the recorded root identity was replaced', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => cleanup(dir));
  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  const id = 'c-dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const target = await writeCreateIntent({ stateDir, root, id, rootIdentity: registry.rootIdentity });
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'preserve.txt'), 'old mount');
  const offlineRoot = `${root}.offline`;
  await fs.rename(root, offlineRoot);
  await fs.mkdir(root);

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  assert.equal(await fs.readFile(path.join(offlineRoot, id, 'preserve.txt'), 'utf8'), 'old mount');
  await fs.access(path.join(stateDir, `.collection-create-${id}.json`));
});

test('recovers a pending create on its recorded root after root migration', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const registry = JSON.parse(await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8'));
  const id = 'c-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const target = await writeCreateIntent({ stateDir, root, id, rootIdentity: registry.rootIdentity });
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'owned.txt'), 'remove after recovery');
  await writeCreateIntent({ stateDir, root, id, rootIdentity: registry.rootIdentity, collectionIdentity: await directoryIdentity(target) });
  const newRoot = path.join(dir, 'new-root');
  await fs.mkdir(newRoot);
  await store.setRoot(newRoot);

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
  await fs.access(newRoot);
  await assert.rejects(fs.access(path.join(stateDir, `.collection-create-${id}.json`)), { code: 'ENOENT' });
});

test('does not recover intents when the registry is invalid', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => cleanup(dir));
  const id = 'c-ffffffff-ffff-4fff-8fff-ffffffffffff';
  const target = await writeCreateIntent({ stateDir, root, id, collectionIdentity: null });
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'preserve.txt'), 'registry must be trusted first');
  await fs.writeFile(path.join(stateDir, 'collections.json'), '{not valid json}\n');

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await assert.rejects(restarted.init(), { code: 'REGISTRY_INVALID' });
  assert.equal(await fs.readFile(path.join(target, 'preserve.txt'), 'utf8'), 'registry must be trusted first');
  await fs.access(path.join(stateDir, `.collection-create-${id}.json`));
});

test('fails closed when the registry is missing from a non-fresh state', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => cleanup(dir));
  const id = 'c-11111111-1111-4111-8111-111111111111';
  const target = await writeCreateIntent({ stateDir, root, id });
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'preserve.txt'), 'registry missing');
  await fs.rm(path.join(stateDir, 'collections.json'));

  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await assert.rejects(restarted.init(), (error) => error.code === 'REGISTRY_INVALID');
  await fs.access(path.join(target, 'preserve.txt'));
  await fs.access(path.join(stateDir, `.collection-create-${id}.json`));

  await fs.rm(path.join(stateDir, `.collection-create-${id}.json`));
  const rootOnly = new CollectionStore({ stateDir, defaultRoot: root });
  await assert.rejects(rootOnly.init(), (error) => error.code === 'REGISTRY_INVALID');
  await fs.access(path.join(target, 'preserve.txt'));
});

test('allows first initialization beside unrelated gateway state files', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-collections-'));
  t.after(() => cleanup(dir));
  const stateDir = path.join(dir, 'state');
  const root = path.join(dir, 'projects');
  await fs.mkdir(stateDir);
  await fs.mkdir(root);
  await fs.writeFile(path.join(stateDir, 'control.json'), '{"webWriteEnabled":true}\n', { mode: 0o600 });

  const store = new CollectionStore({ stateDir, defaultRoot: root });
  await store.init();
  assert.equal((await store.list()).collections.length, 0);
  await fs.access(path.join(stateDir, 'collections.json'));
});

test('accepts a valid collection across a simulated kernel reboot', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: '重启集合' });
  const registryPath = path.join(stateDir, 'collections.json');
  const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
  if (!registry.rootIdentity?.bootId || !registry.rootIdentity?.mountSignature) {
    t.skip('mount identity metadata is unavailable on this platform');
    return;
  }
  const simulatedBoot = `${registry.rootIdentity.bootId}-after-reboot`;
  const rewrite = (identity) => ({ ...identity, bootId: simulatedBoot });
  registry.rootIdentity = rewrite(registry.rootIdentity);
  for (const item of registry.collections) {
    item._guard.rootIdentity = rewrite(item._guard.rootIdentity);
    item._guard.collectionIdentity = rewrite(item._guard.collectionIdentity);
    for (const projectId of Object.keys(item._guard.projects || {})) {
      item._guard.projects[projectId] = rewrite(item._guard.projects[projectId]);
    }
  }
  await fs.writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  assert.equal((await restarted.list()).error, undefined);
  assert.equal((await restarted.get(collection.id)).id, collection.id);
});

test('collection and project memory remain private, revisioned and persistent through archive', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: 'memory fixture' });
  const project = await store.addProject(collection.id, { name: 'first' });
  const other = await store.addProject(collection.id, { name: 'second' });
  assert.deepEqual(await store.getMemory(collection.id), { instructions: '', revision: '0', updatedAt: null, maxChars: 8000 });
  const shared = await store.setMemory(collection.id, null, { instructions: 'shared fixture', revision: '0' });
  const local = await store.setMemory(collection.id, project.id, { instructions: 'private fixture', revision: '0' });
  await store.setMemory(collection.id, other.id, { instructions: '', revision: '0' });
  assert.notEqual(shared.revision, '0');
  assert.equal((await store.getMemory(collection.id, other.id)).instructions, '');
  assert.equal((await store.getMemory(collection.id, project.id)).instructions, 'private fixture');
  const legacyFile = path.join(collection.path, '.gateway', 'memory', 'projects', `${project.id}.json`);
  const legacyBefore = await fs.stat(legacyFile);
  assert.deepEqual(await store.getLegacyMemories(collection.id), [{
    id: project.id, name: 'first', instructions: 'private fixture', revision: local.revision,
  }]);
  const legacyAfter = await fs.stat(legacyFile);
  assert.equal(legacyAfter.ctimeNs, legacyBefore.ctimeNs);
  await assert.rejects(store.setMemory(collection.id, project.id, { instructions: 'stale', revision: '0' }), { code: 'MEMORY_CONFLICT', status: 409 });
  assert.equal((await store.getMemory(collection.id, project.id)).instructions, 'private fixture');
  const sharedFile = path.join(collection.path, '.gateway', 'memory', 'collection.json');
  const projectFile = path.join(collection.path, '.gateway', 'memory', 'projects', `${project.id}.json`);
  assert.equal((await fs.stat(sharedFile)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(projectFile))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(projectFile)).mode & 0o777, 0o600);
  assert.equal((await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8')).includes('private fixture'), false);
  const restarted = new CollectionStore({ stateDir, defaultRoot: root });
  await restarted.init();
  assert.equal((await restarted.getMemory(collection.id)).instructions, 'shared fixture');
  await restarted.archive(collection.id);
  assert.equal((await restarted.getMemory(collection.id, project.id)).instructions, 'private fixture');
  await assert.rejects(restarted.setMemory(collection.id, project.id, { instructions: 'blocked', revision: local.revision }), { code: 'COLLECTION_INACTIVE' });
  await restarted.beginDelete(collection.id, collection.name);
  await restarted.finishDelete(collection.id);
  await assert.rejects(fs.access(sharedFile), { code: 'ENOENT' });
});

test('memory rejects unsafe input and linked files without changing outside content', async (t) => {
  const { dir, store } = await fixture();
  t.after(() => cleanup(dir));
  const collection = await store.create({ name: 'memory guards' });
  const project = await store.addProject(collection.id, { name: 'app' });
  await assert.rejects(store.setMemory(collection.id, null, { instructions: 'x'.repeat(8001), revision: '0' }), { code: 'INVALID_MEMORY_INSTRUCTIONS', status: 400 });
  await assert.rejects(store.setMemory(collection.id, null, { instructions: 'x' }), { code: 'INVALID_MEMORY_REVISION', status: 400 });
  await assert.rejects(store.getMemory(collection.id, 'p-not-a-project'), { code: 'PROJECT_NOT_FOUND', status: 404 });
  const saved = await store.setMemory(collection.id, null, { instructions: 'safe', revision: '0' });
  const file = path.join(collection.path, '.gateway', 'memory', 'collection.json');
  const outside = path.join(dir, 'outside.txt');
  await fs.writeFile(outside, 'untouched');
  await fs.unlink(file);
  await fs.symlink(outside, file);
  await assert.rejects(store.getMemory(collection.id), { code: 'MEMORY_PATH_UNSAFE' });
  await assert.rejects(store.setMemory(collection.id, null, { instructions: 'bad', revision: saved.revision }), { code: 'MEMORY_PATH_UNSAFE' });
  assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
  await fs.unlink(file);
  await fs.link(outside, file);
  await assert.rejects(store.getMemory(collection.id), { code: 'MEMORY_PATH_UNSAFE' });
  assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
  await fs.unlink(file);
  const linkDir = path.join(collection.path, '.gateway', 'memory');
  await fs.rmdir(linkDir);
  await fs.symlink(dir, linkDir, 'dir');
  await assert.rejects(store.getMemory(collection.id), { code: 'MEMORY_PATH_UNSAFE' });
  await assert.rejects(store.getMemory(collection.id, project.id), { code: 'MEMORY_PATH_UNSAFE' });
});

test('MCP server choice is normalized, persisted, and absent from legacy records', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));

  const legacy = await store.create({ name: '旧集合' });
  assert.equal('mcpServers' in legacy, false);

  const chosen = await store.create({ name: '新集合', mcpServers: ['beta', 'alpha', 'beta'] });
  assert.deepEqual(chosen.mcpServers, ['beta', 'alpha']);
  const empty = await store.create({ name: '空选择', mcpServers: [] });
  assert.deepEqual(empty.mcpServers, []);

  const updated = await store.setMcpServers(chosen.id, ['gamma']);
  assert.deepEqual(updated.mcpServers, ['gamma']);
  await assert.rejects(store.setMcpServers(chosen.id, 'alpha'), { code: 'INVALID_MCP_SERVERS' });
  await assert.rejects(store.setMcpServers(chosen.id, ['bad\nname']), { code: 'INVALID_MCP_SERVERS' });
  await assert.rejects(store.setMcpServers(chosen.id, ['']), { code: 'INVALID_MCP_SERVERS' });
  await assert.rejects(store.create({ name: '坏选择', mcpServers: [1] }), { code: 'INVALID_MCP_SERVERS' });

  const reopened = new CollectionStore({ stateDir, defaultRoot: root });
  await reopened.init();
  assert.deepEqual((await reopened.get(chosen.id)).mcpServers, ['gamma']);
  assert.deepEqual((await reopened.get(empty.id)).mcpServers, []);
  assert.equal('mcpServers' in (await reopened.get(legacy.id)), false);
  const listed = (await reopened.list()).collections.find((item) => item.id === chosen.id);
  assert.deepEqual(listed.mcpServers, ['gamma']);
});

test('an invalid stored MCP choice fails registry load instead of widening access', async (t) => {
  const { dir, stateDir, root, store } = await fixture();
  t.after(() => cleanup(dir));
  await store.create({ name: '损坏记录', mcpServers: ['alpha'] });
  const registryPath = path.join(stateDir, 'collections.json');
  const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
  registry.collections[0].mcpServers = 'all';
  await fs.writeFile(registryPath, JSON.stringify(registry));
  const reopened = new CollectionStore({ stateDir, defaultRoot: root });
  await assert.rejects(reopened.init(), { code: 'REGISTRY_INVALID' });
});
