import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { HistoryAssets } from '../src/history-assets.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const localHistory = filePath => ({ data: [{ type: 'userMessage', id: 'user', content: [{ type: 'localImage', path: filePath, detail: 'auto' }] }] });
function decodedPngRows(bytes) {
  const chunks = [];
  for (let offset = 8; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT') chunks.push(bytes.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  return inflateSync(Buffer.concat(chunks));
}

test('history presentation extracts raster images without changing native history or crossing scope', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-history-assets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new HistoryAssets(path.join(root, 'a'));
  const url = `data:image/png;base64,${Buffer.alloc(20000, 1).toString('base64')}`;
  const original = { data: [{ id: 'turn', items: [{ id: 'user', type: 'userMessage', content: [{ type: 'image', url }, { type: 'text', text: 'preserved' }] }] }] };
  const [one, two] = await Promise.all([cache.present(original, '?collection=a&project=p'), cache.present(original)]);
  const image = one.data[0].items[0].content[0].url;
  assert.match(image, /^\/api\/history-assets\/[a-f0-9]{64}\.png\?collection=a&project=p$/);
  assert.equal(original.data[0].items[0].content[0].url, url);
  assert.ok(JSON.stringify(one).length < 500);
  assert.equal((await fs.readdir(cache.root)).length, 1, 'concurrent reads deduplicate images');
  const name = image.split('/').at(-1).split('?')[0];
  assert.equal((await cache.read(name)).bytes.length, 20000);
  assert.equal(await cache.read('../secret'), null);
  assert.equal(await new HistoryAssets(path.join(root, 'b')).read(name), null);
  assert.equal((await new HistoryAssets(cache.root).read(name)).bytes.length, 20000, 'cache survives Web restart');
  assert.equal(two.data[0].items[0].content[1].text, 'preserved');
  assert.equal(await cache.store('data:image/svg+xml;base64,AAAA'), null);
  cache.lastPruned = 0; await cache.prune(Date.now() + 8 * 86400_000);
  assert.equal(await cache.read(name), null); assert.equal(original.data[0].items[0].content[0].url, url, 'only the disposable cache expires');
  await cache.present(original); assert.equal((await cache.read(name)).bytes.length, 20000);
});

test('uploaded local images retain authenticated previews across refresh and restart without arbitrary path reads', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-local-history-assets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new HistoryAssets(path.join(root, 'project-a'));
  const filePath = '/remote/workspace/.cweb-uploads/upload-test/file-test.png';
  const liveRef = cache.localReference(filePath).slice(0, -5);
  assert.equal(await cache.read(liveRef), null, 'a digest alone cannot grant file access');
  const original = { data: [{ type: 'userMessage', id: 'user', content: [{ type: 'localImage', path: filePath, detail: 'auto' }] }] };
  assert.deepEqual(await cache.present(original), original, 'unregistered paths are not read');
  assert.equal(await cache.registerLocalImage('/private/text', Buffer.from('not an image')), null);
  const name = await cache.registerLocalImage(filePath, png);
  assert.match(name, /^[a-f0-9]{64}\.png$/);
  const restarted = new HistoryAssets(cache.root);
  const shown = await restarted.present(original, '?collection=a&project=p');
  assert.deepEqual(await restarted.read(liveRef), { bytes: png, mime: 'image/png' });
  assert.equal(await restarted.read(liveRef + '.json'), null, 'never serve reference metadata');
  assert.equal(await restarted.read('local-../' + liveRef), null);
  assert.equal(await new HistoryAssets(path.join(root, 'project-b')).read(liveRef), null);
  assert.deepEqual(shown.data[0].content[0], { type: 'image', detail: 'auto', url: `/api/history-assets/${name}?collection=a&project=p` });
  assert.deepEqual((await restarted.read(name)).bytes, png);
  const wrapped = { data: [{ turnId: 'turn', item: original.data[0], startedAtMs: 1, completedAtMs: 2 }] };
  assert.equal((await restarted.present(wrapped)).data[0].item.content[0].type, 'image', 'official item-page envelopes are also presented');
  assert.deepEqual(wrapped.data[0].item.content[0], original.data[0].content[0]);
  assert.deepEqual(original.data[0].content[0], { type: 'localImage', path: filePath, detail: 'auto' });
  assert.deepEqual(await new HistoryAssets(path.join(root, 'project-b')).present(original), original, 'references are project scoped');
  const arbitrary = { data: [{ type: 'userMessage', id: 'secret', content: [{ type: 'localImage', path: '/etc/passwd' }] }] };
  assert.deepEqual(await restarted.present(arbitrary), arbitrary);
  restarted.lastPruned = 0; await restarted.prune(Date.now() + 8 * 86400_000);
  assert.equal(await restarted.registeredLocalImage(filePath), name, 'registered history is not a disposable cache');
  assert.deepEqual((await restarted.read(name)).bytes, png);
  assert.deepEqual(await fs.readdir(cache.root), ['registered']);
  assert.equal((await fs.readdir(cache.registeredRoot)).length, 2, 'durable image bytes and hash-path reference survive expiry');
  await restarted.removeLocalImage(filePath);
  assert.equal(await restarted.read(liveRef), null, 'unregistered images stop resolving');
});

test('registered images survive source deletion, cache pressure, old mtimes and a new instance', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-durable-history-assets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'upload.png');
  await fs.writeFile(filePath, png);
  const cache = new HistoryAssets(path.join(root, 'project-a'), { maxBytes: 5000 });
  const name = await cache.registerLocalImage(filePath, await fs.readFile(filePath));
  await fs.unlink(filePath);
  await assert.rejects(fs.access(filePath), { code: 'ENOENT' });
  const now = Date.now(), old = new Date(now - 9 * 86400_000);
  for (const entry of await fs.readdir(cache.registeredRoot)) await fs.utimes(path.join(cache.registeredRoot, entry), old, old);
  const olderCache = await cache.store(`data:image/png;base64,${Buffer.alloc(4000, 1).toString('base64')}`);
  const newerCache = await cache.store(`data:image/png;base64,${Buffer.alloc(4000, 2).toString('base64')}`);
  await fs.utimes(path.join(cache.root, olderCache), new Date(now - 1000), new Date(now - 1000));
  await cache.prune(now);
  assert.equal(await cache.read(olderCache), null, 'ordinary entries still obey the byte budget');
  assert.equal((await cache.read(newerCache)).bytes.length, 4000);
  assert.deepEqual((await cache.read(name)).bytes, png, 'cache capacity pressure does not evict registered bytes');
  await cache.prune(now + 8 * 86400_000);
  assert.equal(await cache.read(newerCache), null, 'ordinary entries still expire after seven days');

  const restarted = new HistoryAssets(cache.root, { maxBytes: 0, retentionMs: 1 });
  const original = localHistory(filePath), shown = await restarted.present(original, '?collection=a&project=p');
  assert.equal(await restarted.registeredLocalImage(filePath), name);
  assert.deepEqual((await restarted.read(name)).bytes, png, 'the exact original decoded image bytes survive restart');
  assert.deepEqual(decodedPngRows((await restarted.read(name)).bytes), Buffer.from([1, 255, 255]), 'the persisted PNG still decodes to the same opaque white pixel');
  assert.deepEqual(shown.data[0].content[0], { type: 'image', detail: 'auto', url: `/api/history-assets/${name}?collection=a&project=p` });
  assert.deepEqual(original, localHistory(filePath), 'presentation never rewrites native history');
  const otherScope = new HistoryAssets(path.join(root, 'project-b'));
  assert.equal(await otherScope.read(name), null);
  assert.deepEqual(await otherScope.present(original), original);
});

test('legacy registrations are promoted before TTL or capacity pruning', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-legacy-history-assets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new HistoryAssets(root, { maxBytes: 0 }), filePath = '/already-removed/upload.png';
  const name = await cache.store(`data:image/png;base64,${png.toString('base64')}`, { allowSmall: true });
  const reference = cache.localReference(filePath), old = new Date(Date.now() - 9 * 86400_000);
  await fs.writeFile(path.join(root, reference), JSON.stringify({ version: 1, name }));
  for (const entry of [name, reference]) await fs.utimes(path.join(root, entry), old, old);
  await cache.prune();
  await assert.rejects(fs.access(path.join(root, name)), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(root, reference)), { code: 'ENOENT' });
  const restarted = new HistoryAssets(root);
  assert.equal(await restarted.registeredLocalImage(filePath), name);
  assert.deepEqual((await restarted.read(name)).bytes, png);
  assert.equal((await restarted.present(localHistory(filePath))).data[0].content[0].url, `/api/history-assets/${name}`);
});

test('failed promotion pins legacy history and never evicts it to admit new images', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-history-promotion-failure-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new HistoryAssets(root, { maxBytes: 0, retentionMs: 1 }), filePath = '/removed/old.png';
  const name = await cache.store(`data:image/png;base64,${png.toString('base64')}`, { allowSmall: true });
  const reference = cache.localReference(filePath);
  await fs.writeFile(path.join(root, reference), JSON.stringify({ version: 1, name }));
  await fs.writeFile(cache.registeredRoot, 'blocks durable directory creation');
  await cache.prune(Date.now() + 8 * 86400_000);
  assert.equal(await cache.registeredLocalImage(filePath), name);
  assert.deepEqual((await cache.read(name)).bytes, png);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, reference), 'utf8')), { version: 1, name });
  await assert.rejects(cache.registerLocalImage('/new/upload.png', png));
  assert.deepEqual((await cache.read(name)).bytes, png, 'new registration failure never sacrifices old history');
});

test('durable ENOSPC leaves the previous mapping intact and reports failure for inline fallback', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-history-no-space-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new HistoryAssets(root), filePath = '/uploads/image.png';
  const originalName = await cache.registerLocalImage(filePath, png);
  const replacement = Buffer.concat([png, Buffer.from('new image fixture')]);
  const realRename = fs.rename;
  t.mock.method(fs, 'rename', async (source, destination) => {
    if (destination === path.join(cache.registeredRoot, cache.localReference(filePath))) {
      const error = new Error('durable reference storage is full'); error.code = 'ENOSPC'; throw error;
    }
    return realRename(source, destination);
  });
  await assert.rejects(cache.registerLocalImage(filePath, replacement), { code: 'ENOSPC' });
  assert.equal(await cache.registeredLocalImage(filePath), originalName);
  assert.deepEqual((await cache.read(originalName)).bytes, png);
  assert.equal((await fs.readdir(cache.registeredRoot)).some(name => name.endsWith('.tmp')), false, 'failed atomic writes clean up only their temporary files');
});

test('durable registration rejects unregistered paths, malformed references and symlink assets', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-history-reference-boundary-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new HistoryAssets(path.join(root, 'scope')), originalPath = path.join(root, 'private.png');
  await fs.writeFile(originalPath, png);
  assert.deepEqual(await cache.present(localHistory(originalPath)), localHistory(originalPath), 'an existing image path is never read without registration');
  const name = await cache.registerLocalImage('/registered.png', png);
  await fs.writeFile(path.join(cache.registeredRoot, cache.localReference(originalPath)), JSON.stringify({ version: 1, name: '../private.png' }));
  assert.equal(await cache.registeredLocalImage(originalPath), null);
  const alias = `${'a'.repeat(64)}.png`;
  await fs.symlink(originalPath, path.join(cache.registeredRoot, alias));
  await fs.writeFile(path.join(cache.registeredRoot, cache.localReference('/alias.png')), JSON.stringify({ version: 1, name: alias }));
  assert.equal(await cache.registeredLocalImage('/alias.png'), null);
  assert.equal(await cache.read(alias), null);
  assert.deepEqual((await cache.read(name)).bytes, png);
});

test('an old cache reference cannot replace a newer durable registration', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-history-newer-registration-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new HistoryAssets(root, { maxBytes: 0 }), filePath = '/same-upload-path.png';
  const oldName = await cache.store(`data:image/png;base64,${png.toString('base64')}`, { allowSmall: true });
  await fs.writeFile(path.join(root, cache.localReference(filePath)), JSON.stringify({ version: 1, name: oldName }));
  const newerBytes = Buffer.concat([png, Buffer.from('replacement fixture')]);
  const newName = await cache.registerLocalImage(filePath, newerBytes);
  await cache.prune(Date.now() + 8 * 86400_000);
  assert.equal(await cache.registeredLocalImage(filePath), newName);
  assert.deepEqual((await cache.read(newName)).bytes, newerBytes);
});
