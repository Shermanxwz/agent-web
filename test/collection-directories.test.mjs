import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { browseCollectionDirectories, createCollectionDirectory } from '../src/collection-directories.mjs';

async function temporary(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-directories-')); t.after(() => fs.rm(root, { recursive: true, force: true })); return root; }

test('directory browser lists real folders only, has parent navigation and selection metadata', async t => {
  const root = await temporary(t);
  await fs.mkdir(path.join(root, '中文 folder')); await fs.mkdir(path.join(root, 'a'));
  await fs.writeFile(path.join(root, 'private-file'), 'not-listed');
  await fs.symlink(path.join(root, 'a'), path.join(root, 'link'));
  const result = await browseCollectionDirectories(root);
  assert.equal(result.path, root); assert.equal(result.parent, path.dirname(root));
  assert.equal(result.selectable, true); assert.equal(result.writable, true);
  assert.deepEqual(new Set(result.directories.map(item => item.name)), new Set(['中文 folder', 'a']));
  assert.equal((await browseCollectionDirectories('/')).selectable, false);
  assert.equal((await browseCollectionDirectories(os.homedir())).selectable, false);
  assert.equal((await browseCollectionDirectories(root, { stateDir: root })).selectable, false);
});

test('directory browser rejects missing, relative, virtual, file and symlink-component paths', async t => {
  const root = await temporary(t); await fs.mkdir(path.join(root, 'real')); await fs.mkdir(path.join(root, 'real', 'child'));
  await fs.symlink(path.join(root, 'real'), path.join(root, 'alias'));
  await fs.writeFile(path.join(root, 'file'), 'private');
  for (const value of ['relative', '/proc/self', '/sys', '/dev', '/run', root + '\0']) await assert.rejects(browseCollectionDirectories(value));
  await assert.rejects(browseCollectionDirectories(path.join(root, 'missing')), { code: 'DIRECTORY_NOT_FOUND' });
  await assert.rejects(browseCollectionDirectories(path.join(root, 'alias', 'child')), { code: 'DIRECTORY_PATH_UNSAFE' });
  await assert.rejects(browseCollectionDirectories(path.join(root, 'file')), { code: 'DIRECTORY_PATH_UNSAFE' });
});

test('mkdir creates only one explicitly named private folder and never overwrites or traverses', async t => {
  const root = await temporary(t), result = await createCollectionDirectory(root, '新 folder');
  assert.equal(result.created, true); assert.equal(result.path, path.join(root, '新 folder'));
  assert.equal((await fs.stat(result.path)).mode & 0o777, 0o700);
  await assert.rejects(createCollectionDirectory(root, '新 folder'), { code: 'DIRECTORY_EXISTS' });
  for (const name of ['', '..', '.', '../escape', 'a/b', 'a\\b', ' a ', 'a\n', 'x'.repeat(256)]) await assert.rejects(createCollectionDirectory(root, name), { code: 'DIRECTORY_NAME_INVALID' });
  const deny = async () => { throw Object.assign(new Error('collection protected'), { code: 'PROTECTED' }); };
  await assert.rejects(createCollectionDirectory(root, 'protected', { pathGuard: deny }), { code: 'PROTECTED' });
  await assert.rejects(fs.stat(path.join(root, 'protected')), { code: 'ENOENT' });
});

test('mkdir detects parent substitution during authorization instead of writing to a replacement', async t => {
  const root = await temporary(t), parent = path.join(root, 'parent'); await fs.mkdir(parent);
  await assert.rejects(createCollectionDirectory(parent, 'child', { pathGuard: async () => {
    await fs.rename(parent, path.join(root, 'old-parent')); await fs.mkdir(parent);
  } }), { code: 'DIRECTORY_PATH_REPLACED' });
  await assert.rejects(fs.stat(path.join(parent, 'child')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(root, 'old-parent', 'child')), { code: 'ENOENT' });
});
