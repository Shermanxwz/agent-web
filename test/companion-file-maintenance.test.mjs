import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DotsStore } from '../src/companions/dots-store.mjs';
import { GeminiStore } from '../src/companions/gemini-store.mjs';
import { MuseStore } from '../src/companions/muse-store.mjs';
import { createMuseJarvisHandler } from '../src/muse-jarvis.mjs';

async function fixture(t, Store) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-companion-maint-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new Store({ stateDir: path.join(root, 'state') });
  await store.init();
  const old = async (name, text = 'abc', dir = store.mediaDir) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, text);
    await fs.utimes(file, 1, 1);
    return file;
  };
  return { store, old, root };
}

for (const Store of [DotsStore, GeminiStore, MuseStore]) {
  test(Store.name + ' counts only unlinked files and retries errors without exposing paths', async t => {
    const { store, old } = await fixture(t, Store);
    const failed = await old('retry.jpg');
    const gone = await old('vanished.jpg');
    await old('ok.jpg', '12345');
    await old('state.json.tmp.old', 'xy', store.stateDir);
    const unlink = fs.unlink;
    const hook = t.mock.method(fs, 'unlink', async file => {
      if (file === failed) throw Object.assign(new Error('private path ' + file), { code: 'EACCES' });
      if (file === gone) await unlink(file);
      return unlink(file);
    });
    const preview = await store.runMaintenance({ dryRun: true });
    assert.equal(preview.bytes_saved, 13);
    assert.equal(hook.mock.callCount(), 0);
    const actual = await store.runMaintenance();
    assert.equal(actual.bytes_saved, 7);
    assert.equal(actual.pruned_media ?? actual.mediaRemoved, 1);
    assert.equal(actual.stale_tmp_removed, 1);
    assert.equal(actual.ok, false);
    assert.equal(actual.file_errors, 1);
    assert.ok(!JSON.stringify(actual).includes('private'));
    assert.ok(!JSON.stringify(actual).includes('retry.jpg'));
    hook.mock.restore();
    const retry = await store.runMaintenance();
    assert.equal(retry.ok, true);
    assert.equal(retry.bytes_saved, 3);
    assert.equal((await store.runMaintenance()).bytes_saved, 0);
  });

  test(Store.name + ' refuses a linked media directory and still handles owned state temporaries', async t => {
    const { root, store, old } = await fixture(t, Store);
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    const keep = await old('keep.jpg', 'keep', other);
    await fs.rmdir(store.mediaDir);
    await fs.symlink(other, store.mediaDir, 'dir');
    await old('state.json.tmp.previous', 'ok', store.stateDir);
    const result = await store.runMaintenance();
    assert.equal(result.ok, false);
    assert.equal(result.file_errors, 1);
    assert.equal(result.bytes_saved, 2);
    assert.equal(await fs.readFile(keep, 'utf8'), 'keep');
  });

  test(Store.name + ' retains current and queued attachments, links and recent media', async t => {
    const { store, old } = await fixture(t, Store);
    const file = await old('one.jpg');
    await fs.link(file, path.join(store.mediaDir, 'two.jpg'));
    await fs.symlink(file, path.join(store.mediaDir, 'link.jpg'));
    await old('queued.jpg');
    await old('live.jpg');
    await fs.writeFile(path.join(store.mediaDir, 'recent.jpg'), 'recent');
    store.state.messages.push({ attachments: [{ stored_name: 'live.jpg' }] });
    store.state.holdQueue = { main: [{ attachments: [{ stored_name: 'queued.jpg' }] }] };
    const r = await store.runMaintenance();
    assert.equal(r.ok, true);
    assert.equal(r.bytes_saved, 0);
    assert.equal((await fs.readdir(store.mediaDir)).length, 6);
  });
}

test('new references and files replaced during a pass survive that pass', async t => {
  const { store, old } = await fixture(t, DotsStore);
  const late = await old('late.jpg');
  const changed = await old('changed.jpg');
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', async (dir, ...args) => {
    if (dir === store.stateDir) {
      store.state.holdQueue = { main: [{ attachments: [{ stored_name: 'late.jpg' }] }] };
      await fs.writeFile(changed, 'new data');
    }
    return readdir(dir, ...args);
  });
  const result = await store.runMaintenance();
  assert.equal(result.ok, true);
  assert.equal(result.bytes_saved, 0);
  assert.equal(await fs.readFile(late, 'utf8'), 'abc');
  assert.equal(await fs.readFile(changed, 'utf8'), 'new data');
});

test('a directory read error is reported even in preview mode', async t => {
  const { store } = await fixture(t, GeminiStore);
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', async (dir, ...args) => {
    if (dir === store.mediaDir) throw Object.assign(new Error('private details'), { code: 'EIO' });
    return readdir(dir, ...args);
  });
  const result = await store.runMaintenance({ dryRun: true });
  assert.equal(result.file_errors, 1);
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes('private details'));
});

test('Muse carries partial cleanup status and stale state counts through the embedded bridge', async () => {
  const muse = {
    enabled: true,
    request: async () => ({ ok: true, status: 200, data: {
      ok: false, file_errors: 1, mediaRemoved: 2, staleTmpRemoved: 3, bytesSaved: 55,
    } }),
  };
  const api = createMuseJarvisHandler({ config: {}, companionsHub: { muse } });
  const result = await api.runMaintenance();
  assert.equal(result.ok, false);
  assert.equal(result.file_errors, 1);
  assert.equal(result.media_removed, 2);
  assert.equal(result.stale_tmp_removed, 3);
  assert.equal(result.bytes_saved, 55);
});
