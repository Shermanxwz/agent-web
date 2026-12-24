import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConversationStore } from '../src/conversation-store.mjs';

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-conversations-'));
  const stateDir = path.join(dir, 'state');
  const root = path.join(dir, 'conversations');
  await fs.mkdir(stateDir, { recursive: true });
  return { dir, stateDir, root };
}

test('durably planned scratch allocation is retryable and rejects redirected ownership', async t => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new ConversationStore({ stateDir, defaultRoot: root });
  await store.init();
  const first = await store.createSandboxDirectory({ allocationId: 'durable-cycle' });
  await fs.writeFile(path.join(first.path, 'keep'), 'existing allocation');
  assert.equal((await store.createSandboxDirectory({ allocationId: 'durable-cycle' })).path, first.path);
  assert.equal(await fs.readFile(path.join(first.path, 'keep'), 'utf8'), 'existing allocation');
  await assert.rejects(store.createSandboxDirectory({ allocationId: '../outside' }));
  await fs.symlink(first.path, path.join(root, '.sandbox', 'sandbox-redirect'));
  await assert.rejects(store.createSandboxDirectory({ allocationId: 'redirect' }));
  assert.equal(await fs.readFile(path.join(first.path, 'keep'), 'utf8'), 'existing allocation');
});

test('ordinary conversation root persists and each allocation is a private directory', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const store = new ConversationStore({ stateDir, defaultRoot: root });
  await store.init();
  assert.deepEqual(await store.get(), { root });

  const nextRoot = path.join(dir, 'configured-root');
  assert.deepEqual(await store.setRoot(nextRoot), { root: nextRoot });
  const first = await store.createDirectory();
  const second = await store.createDirectory();
  assert.notEqual(first.path, second.path);
  assert.equal(path.dirname(first.path), nextRoot);
  assert.equal(path.dirname(second.path), nextRoot);
  assert.equal((await fs.stat(first.path)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(second.path)).mode & 0o777, 0o700);

  const restarted = new ConversationStore({ stateDir, defaultRoot: root });
  await restarted.init();
  assert.deepEqual(await restarted.get(), { root: nextRoot });
});

test('a failed settings write leaves the in-memory root unchanged', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const store = new ConversationStore({ stateDir, defaultRoot: root });
  await store.init();
  const brokenSettingsParent = path.join(dir, 'missing-parent');
  store.settingsFile = path.join(brokenSettingsParent, 'conversation-settings.json');
  const nextRoot = path.join(dir, 'new-root');
  await assert.rejects(store.setRoot(nextRoot), (error) => (
    error.code === 'CONVERSATION_SETTINGS_WRITE_FAILED' && error.status === 503
  ));
  assert.deepEqual(await store.get(), { root });
  assert.equal((await fs.stat(nextRoot)).isDirectory(), true);
});

test('root guards run before ordinary directories are created', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const blocked = path.join(dir, 'blocked');
  let checks = 0;
  const store = new ConversationStore({
    stateDir,
    defaultRoot: root,
    pathGuard: async (candidate) => {
      checks += 1;
      if (candidate === blocked) throw Object.assign(new Error('owned by a collection'), { code: 'ROOT_NESTED_COLLECTION', status: 409 });
    },
  });
  await store.init();
  await assert.rejects(store.setRoot(blocked), (error) => error.code === 'ROOT_NESTED_COLLECTION');
  assert.equal(checks, 2);
  await assert.rejects(fs.access(blocked), (error) => error.code === 'ENOENT');
});

test('symlink roots are rejected without touching the target directory', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const real = path.join(dir, 'real-root');
  const link = path.join(dir, 'root-link');
  await fs.mkdir(real);
  await fs.symlink(real, link, 'dir');
  const store = new ConversationStore({ stateDir, defaultRoot: root });
  await store.init();
  await assert.rejects(store.setRoot(link), (error) => error.code === 'CONVERSATION_ROOT_INVALID');
  assert.deepEqual(await fs.readdir(real), []);
  assert.deepEqual(await store.get(), { root });
});

test('cleanup only removes an empty directory', async (t) => {
  const { dir, stateDir, root } = await fixture();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new ConversationStore({ stateDir, defaultRoot: root });
  await store.init();
  const empty = path.join(dir, 'empty');
  const nonEmpty = path.join(dir, 'non-empty');
  await fs.mkdir(empty);
  await fs.mkdir(nonEmpty);
  await fs.writeFile(path.join(nonEmpty, 'keep.txt'), 'keep');
  assert.equal(await store.removeIfEmpty(empty), true);
  assert.equal(await store.removeIfEmpty(nonEmpty), false);
  assert.equal((await fs.stat(nonEmpty)).isDirectory(), true);
  assert.equal((await fs.stat(path.join(nonEmpty, 'keep.txt'))).isFile(), true);
});
