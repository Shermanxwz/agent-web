import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { assertNoDeploymentReferences } from '../src/collection-deployment.mjs';
import { LocalCollections } from '../src/local-collections.mjs';

const blocked = { code: 'COLLECTION_DEPLOYMENT_REFERENCE' };
const unverified = { code: 'COLLECTION_DEPLOYMENT_UNVERIFIED' };
async function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oweb-guard-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const units = path.join(base, 'units'), cron = path.join(base, 'cron');
  fs.mkdirSync(units);
  const scan = { roots: [['systemd', units], ['cron', cron]], socketPaths: [] };
  const opts = { stateDir: path.join(base, 'state'), defaultRoot: path.join(base, 'projects'),
    checkDeployment: root => assertNoDeploymentReferences(root, scan) };
  const store = new LocalCollections(opts);
  await store.init();
  const col = await store.create({ name: 'test' });
  await store.attachThread(col.id, 'a');
  const file = path.join(col.path, 'main.js');
  fs.writeFileSync(file, 'v1');
  return { base, units, cron, scan, opts, col, file, store };
}

test('disabled services, cron and links stop a batch before deleting any member or asset', async t => {
  const { units, cron, base, col, file, store } = await fixture(t);
  const unit = path.join(units, 'disabled.service');
  const deployed = path.join(base, 'deployed');
  fs.writeFileSync(deployed, 'protected');
  fs.symlinkSync(deployed, path.join(col.path, 'release'));
  let writes = 0;
  const purge = () => store.delete(col.id, col.name, { beforeDelete: () => writes++, deleteThread: () => writes++ });
  fs.writeFileSync(unit, '[Service]\nWorkingDirectory=' + col.path + '\nEnvironment=PRIVATE=secret\n');
  await assert.rejects(store.usage(col.id, { confirmDeletion: true }), err =>
    err.code === blocked.code && !err.message.includes('PRIVATE') && err.message.includes('disabled.service'));
  await assert.rejects(purge(), blocked);
  fs.unlinkSync(unit);
  fs.symlinkSync(file, unit);
  await assert.rejects(purge(), blocked);
  fs.unlinkSync(unit);
  fs.writeFileSync(cron, '* * * * * node "' + file + '"\n');
  await assert.rejects(purge(), blocked);
  assert.equal(writes, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'v1');
  assert.deepEqual(store.getSync(col.id).threadIds, ['a']);
  fs.writeFileSync(cron, '@reboot node ' + col.path + '-sibling/main.js');
  await purge();
  assert.equal(writes, 2);
  assert.equal(fs.existsSync(col.path), false);
  assert.equal(fs.readFileSync(deployed, 'utf8'), 'protected');
});

test('stopped containers and compose metadata protect deployments, incomplete inventory fails closed', async t => {
  const { base, scan, opts, col } = await fixture(t);
  let payload = [{ Names: ['/stopped'], State: 'exited', Mounts: [{Source: col.path + '/data'}] }];
  const socket = path.join(base, 'test.sock');
  const server = http.createServer((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/containers/json?all=1');
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(() => server.close());
  scan.socketPaths.push(socket);
  await assert.rejects(opts.checkDeployment(col.path), blocked);
  payload = [{ Mounts: [], Labels: { 'com.docker.compose.project.config_files': col.path + '/compose.yaml' } }];
  await assert.rejects(opts.checkDeployment(col.path), blocked);
  payload = [{ State: 'exited' }];
  await assert.rejects(opts.checkDeployment(col.path), unverified);
  payload = { error: 'unavailable' };
  await assert.rejects(opts.checkDeployment(col.path), unverified);
});

test('external bind mounts and unverified topology block deletion', async t => {
  const { scan, opts, base, col } = await fixture(t);
  scan.mountinfo = path.join(base, 'mounts');
  fs.writeFileSync(scan.mountinfo, '1 0 8:1 / / rw - ext4 /dev/a rw\n2 1 8:1 ' + col.path + '/app /srv/site rw - ext4 /dev/a rw\n');
  await assert.rejects(opts.checkDeployment(col.path), blocked);
  fs.writeFileSync(scan.mountinfo, 'broken');
  await assert.rejects(opts.checkDeployment(col.path), unverified);
});

test('replacement directories, new files and cwd-only guesses cannot silently enter the confirmed scope', async t => {
  const { store, opts, col, file } = await fixture(t);
  const { revision } = await store.usage(col.id);
  let writes = 0;
  const purge = (src, extra) => src.delete(col.id, col.name, { deleteThread: () => writes++, ...extra });
  await assert.rejects(purge(store, { discoverOwnedThreadIds: () => ({ owned: ['a'], candidates: ['foreign'] }) }), {code:'COLLECTION_UNCERTAIN'});
  fs.writeFileSync(file, 'changed since confirmation');
  await assert.rejects(purge(store, {revision}), {code:'COLLECTION_CHANGED'});
  fs.renameSync(col.path, col.path + '-old');
  fs.mkdirSync(col.path);
  fs.writeFileSync(file, 'new unrelated project');
  const reopened = new LocalCollections(opts);
  await reopened.init();
  await assert.rejects(purge(reopened), {code:'COLLECTION_PATH_CHANGED'});
  assert.equal(writes, 0);
  assert.equal(fs.readFileSync(file,'utf8'), 'new unrelated project');
});

test('a deployment added while members are purged protects the workspace and keeps the registry for retry', async t => {
  const { store, cron, col, file } = await fixture(t);
  await assert.rejects(store.delete(col.id, col.name, {
    deleteThread() { fs.writeFileSync(cron, '@reboot node ' + file); },
  }), blocked);
  assert.equal(store.getSync(col.id).name, col.name);
  assert.equal(fs.existsSync(file), true);
});
