import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { ConversationFiles } from '../src/conversation-files.mjs';
import { ATTACHMENT_RETENTION_MS as week, attachmentFilePath } from '../src/attachment-maintenance.mjs';
import { HistoryAssets } from '../src/history-assets.mjs';
import { linkedDeliveries } from '../public/markdown-render.js';
import { deliveryRef, fileType, splitUploadFooter, UPLOAD_LABELS, uploadRef } from '../public/conversation-file-refs.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const output = name => deliveryRef('sandbox:/mnt/data/' + name);
const agent = text => ({ type: 'agentMessage', text });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oweb-file-test-'));
  const outputDir = path.join(dir, 'outputs'), state = path.join(dir, 'state');
  fs.mkdirSync(outputDir);
  const clock = { now: Date.now() + 5000 };
  const store = new ConversationFiles(state, { outputDir, now: () => clock.now });
  const host = { id: '', allows: workspace => workspace === dir };
  const collection = { id: 'project-A', allows: host.allows };
  const product = (name, contents = '0123456789') => {
    const file = path.join(outputDir, name);
    fs.writeFileSync(file, contents);
    return file;
  };
  const upload = (name, data, id = 'abcd1234') => {
    const file = attachmentFilePath(dir,'upload-12345678','file-' + id, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const scope = url.searchParams.has('project') ? collection : host;
    store.serve(req, res, url.pathname.slice(1), scope, url.searchParams.has('download')).catch(e => res.destroy(e));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const get = (ref, options, params = '') => fetch('http://127.0.0.1:' + server.address().port + '/' + hash(ref.path) + params, options);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, outputDir, store, host, collection, product, upload, get, clock };
}

test('conversation links distinguish assistant deliveries from examples and unsafe or unrelated paths', () => {
  const tick = String.fromCharCode(96);
  const links = [
    '[手机效果](sandbox:/mnt/data/phone.png) · ![桌面效果](sandbox:/mnt/data/%E6%A1%8C%E9%9D%A2%20A.png)',
    '[same](sandbox:/mnt/data/phone.png) [pdf](file:///mnt/data/a.pdf) [csv](/mnt/data/data.csv)',
    tick + '[sample](sandbox:/mnt/data/sample.txt)' + tick, '~~~text', '[code](sandbox:/mnt/data/code.zip)', '~~~',
    '[ordinary](file:///home/tester/.ssh/key) [not a link](https://example.org/mnt/data/not.txt)',
    'sandbox:/mnt/data/plain.txt',
  ];
  assert.deepEqual(linkedDeliveries(links.join('\n')).map(f => f.name), ['phone.png','桌面 A.png','a.pdf','data.csv']);
  for (const name of ['../x','%2E%2E/x','%252e%252e/x','%2fetc/hosts','test%5Cx','a//x','.secret','x%0a','a?token=1','a#b','%ff']) {
    assert.equal(output(name), null, name);
  }
  assert.equal(fileType('payload.HTML').kind, 'text');
  assert.equal(fileType('recording.M4A').kind, 'audio');
  assert.equal(fileType('archive.zip').kind, 'file');
});

test('only the exact generated upload footer is contracted into attachment cards', () => {
  const file = '/tmp/local/.cweb-uploads/upload-abcdefgh/file-00000000-0000-4000-8000-000000000104-图 片.png';
  assert.equal(uploadRef(file).name, '图 片.png');
  for (const label of Object.values(UPLOAD_LABELS).flat()) {
    const { text, files } = splitUploadFooter('hello\n\nworld\r\n\r\n' + label + '\r\n- ' + file);
    assert.equal(text, 'hello\n\nworld');
    assert.deepEqual(files, [uploadRef(file)]);
    assert.equal(splitUploadFooter(label + '\n- ' + file).text, '');
    for (const extra of ['\nfree text', '\n- /tmp/secrets', '\n- ' + file + '/../foo']) {
      const original = label + '\n- ' + file + extra;
      assert.deepEqual(splitUploadFooter(original), { text: original, files: [] });
    }
  }
  assert.equal(splitUploadFooter('untrusted\n- ' + file).files.length, 0);
});

test('file delivery supports HEAD, byte ranges, safe content types, isolated scopes and downloads', async t => {
  const { store, host, collection, product, get } = await fixture(t);
  product('clip.mp4');
  const clip = output('clip.mp4');
  assert.equal((await get(clip)).status, 404);
  assert.equal(store.register(clip,collection), undefined);
  store.history({ data: [{ item: agent('[clip](sandbox:/mnt/data/clip.mp4)') }] }, host);
  const head = await get(clip, { method:'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'video/mp4');
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await head.text(), '');
  assert.equal((await get(clip, {}, '?project')).status, 404);
  for (const [range, expected] of [['1-3','123'],['7-','789'],['-2','89'],['0-50','0123456789']]) {
    const res = await get(clip, { headers: { range:'bytes=' + range } });
    assert.equal(res.status, 206);
    assert.equal(await res.text(), expected);
  }
  for (const range of ['10-12','-0','1-0','0-4,8-9','x']) {
    const res = await get(clip, { headers: { range:'bytes=' + range } });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), 'bytes */10');
  }
  for (const [name,mime] of [['test.pdf','application/pdf'],['file.html','text/plain; charset=utf-8'],['test.svg','text/plain; charset=utf-8'],['未知.zip','application/octet-stream']]) {
    product(name, '');
    store.register(output(name),host);
    const res = await get(output(name));
    assert.equal(res.headers.get('content-type'), mime);
    assert.equal(await res.text(),'');
    assert.equal(res.headers.get('content-disposition').startsWith('attachment'), name.endsWith('zip'));
    assert.match((await get(output(name), {}, '?download')).headers.get('content-disposition'), /^attachment/);
  }
});

test('only unchanged sandbox files created during an observed turn are removed, across restart', async t => {
  const { store, host, product, get, clock } = await fixture(t);
  const names = ['new.txt','kept.txt','changed.txt','history.txt','ordinary.txt','unrelated.txt'];
  const [fresh,kept,changed,history,ordinary,unrelated] = names.map(name => product(name));
  const params = { threadId: 'thread', turnId: 't' };
  clock.now = Date.now() - 9000;
  store.notification({ method:'turn/started', params }, host);
  clock.now = Date.now() + 1000;
  const item = agent('[new](sandbox:/mnt/data/new.txt) [changed](sandbox:/mnt/data/changed.txt) [other](file:///mnt/data/ordinary.txt)');
  store.notification({ method:'item/completed', params: { ...params, item } }, host);
  store.notification({ method:'turn/completed', params: { ...params, turn: {id:'t', items: [item]} } }, host);
  store.notification({ method:'turn/started', params }, host);
  store.notification({ method:'turn/completed', params:{ ...params, turn:{ id:'t', items:[agent('[prior](sandbox:/mnt/data/kept.txt)')] } } }, host);
  store.history({ thread:{turns:[{items:[agent('[old](sandbox:/mnt/data/history.txt)'),item]}]} }, host);
  store.close();
  assert.equal(await (await get(output('new.txt'))).text(), '0123456789');
  fs.writeFileSync(changed,'replacement');
  store.history({ data:[{items:[item]}] }, host);
  assert.equal((await get(output('changed.txt'))).status, 410);
  assert.deepEqual(await store.prune(), { removed:0, forgotten:0 });
  clock.now += week;
  assert.equal((await get(output('new.txt'))).status, 410);
  assert.deepEqual(await store.prune(), { removed:1, forgotten:5 });
  assert.equal(fs.existsSync(fresh), false);
  assert.equal((await get(output('new.txt'))).status,404);
  for (const file of [kept,changed,history,ordinary,unrelated]) assert.equal(fs.existsSync(file), true);
  assert.deepEqual(await store.prune(), { removed:0, forgotten:0 });
});

test('symlinks, hardlinks, mounts, replaced files and user-written delivery links stay out of scope', async t => {
  const { store, host, product, outputDir, get, clock } = await fixture(t);
  const original = product('private.txt');
  fs.symlinkSync(original, path.join(outputDir, 'link.txt'));
  fs.symlinkSync(outputDir, path.join(outputDir, 'other'));
  for (const name of ['link.txt','other/private.txt']) assert.equal(store.register(output(name), host), undefined);
  const realMounts = store.mounts;
  store.mounts = () => ({...realMounts(),mountPoints:[outputDir]});
  assert.equal(store.register(output('private.txt'),host), undefined);
  store.mounts = realMounts;
  fs.linkSync(original, path.join(outputDir, 'alias.txt'));
  assert.equal(store.register(output('alias.txt'), host), undefined);
  store.history({ data: [{type:'userMessage',content:[{type:'text',text:'[x](sandbox:/mnt/data/alias.txt)'}]}] },host);
  assert.equal((await get(output('alias.txt'))).status, 404);
  const planted = product('new.txt');
  store.register(output('new.txt'),host,{turnStart: clock.now - 9000});
  fs.unlinkSync(planted);
  fs.symlinkSync(original,planted);
  assert.equal((await get(output('new.txt'))).status,404);
  clock.now += week;
  store.mounts = () => ({ unavailable:true });
  await assert.rejects(store.prune(),/mounts/);
  store.mounts = realMounts;
  assert.equal((await store.prune()).removed,0);
  assert.equal(fs.readFileSync(original,'utf8'),'0123456789');
  assert.equal(fs.lstatSync(planted).isSymbolicLink(), true);
});

test('upload expiry releases only the matching image reference, retaining project files and shared bytes', async t => {
  const { dir, store, host, collection, upload, get, clock } = await fixture(t);
  const a = upload('a.png',png), b = upload('b.png',png,'project1'), c = upload('c.csv','a,b','project2');
  const cache = new HistoryAssets(path.join(dir,'history-assets'));
  await cache.registerLocalImage(a, png, 'image/png');
  await cache.registerLocalImage(b, png, 'image/png');
  store.upload(a,host);
  store.upload(b,collection);
  store.upload(c,collection);
  assert.equal((await get(uploadRef(a))).status, 200);
  assert.equal((await get(uploadRef(b))).status, 404);
  assert.equal((await get(uploadRef(c),{},'?project')).headers.get('x-cweb-expires'), null);
  clock.now += week;
  const removed = await store.prune({ removeUploadImages: files => cache.removeLocalImages(files) });
  assert.equal(removed.forgotten, 3);
  assert.ok(!await cache.registeredLocalImage(a));
  assert.ok(await cache.registeredLocalImage(b));
  assert.ok(fs.existsSync(b) && fs.existsSync(c));
  assert.equal(store.register(uploadRef(a),host), undefined, 'old upload cannot refresh expiry');
  const content = [{ type:'text', text:UPLOAD_LABELS.zh[1] + '\n- ' + c }];
  store.history({ data:[{type:'userMessage',content}] },collection);
  assert.equal(await (await get(uploadRef(c),{},'?project')).text(), 'a,b');
});

test('inaccessible outputs and failed cache cleanup are retried without blocking other expired files', async t => {
  const { store, host, product, upload, get, clock } = await fixture(t);
  const earlier = { turnStart: clock.now - 20000 };
  const waiting = product('waiting.txt'), ready = product('ready.txt');
  for (const name of ['waiting.txt','ready.txt']) store.register(output(name),host,earlier);
  const photo = upload('image.png',png), other = upload('second.png',png,'other123');
  store.upload(photo,host);
  store.upload(other,host);
  const originalMounts = store.mounts;
  store.mounts = () => ({...originalMounts(), mountPoints:[waiting]});
  clock.now += week;
  await assert.rejects(store.prune({ removeUploadImages: async () => { throw new Error('cache busy'); } }), e =>
    e instanceof AggregateError && e.errors.length === 2);
  assert.ok(!fs.existsSync(ready));
  assert.ok(fs.existsSync(waiting));
  assert.equal((await get(uploadRef(photo))).status,410);
  store.mounts = originalMounts;
  const batches = [];
  assert.deepEqual(await store.prune({ removeUploadImages: paths => batches.push(paths) }), { removed:1, forgotten:3 });
  assert.deepEqual(batches,[[photo,other]]);
  assert.ok(!fs.existsSync(waiting));
});

test('failed image cleanup does not delay unrelated output cleanup', async t => {
  const {store, host, product, upload, clock} = await fixture(t);
  const old = product('old.txt');
  store.upload(upload('photo.png',png),host);
  clock.now += 3 * week;
  const code = fs.readFileSync(new URL('../src/server.mjs', import.meta.url),'utf8');
  const errors = [];
  const run = runInNewContext(code.slice(code.indexOf('let attachmentMaintenanceInFlight = null'),
    code.indexOf('let hostLifecycleInFlight = null')) + '\nrunAttachmentMaintenanceOnce', {
    shuttingDown:false, hostConfig:{}, trackedAttachmentWorkspaces:[],
    pruneTrackedAttachmentArtifacts: () => ({removed:[],stagingRemoved:[]}),
    conversationFiles:store, historyAssets:()=>({removeLocalImages(){throw Error('cache busy');}}),
    listLocalCollectionScopes:()=>({collections:[]}), console:{log(){},error:(...args)=>errors.push(args)},
  });
  assert.equal((await run()).removed,1);
  assert.equal(errors.length,1);
  assert.equal(fs.existsSync(old),false);
});

test('both retention periods respect parent keep markers', async t => {
  const {store,host,outputDir,product,clock}=await fixture(t);
  fs.mkdirSync(path.join(outputDir,'keep','nested'),{recursive:true});
  const file = product('keep/nested/report.txt');
  store.register(output('keep/nested/report.txt'),host,{turnStart:clock.now-20000});
  product('keep/.keep','');
  clock.now += 3 * week;
  assert.deepEqual(await store.prune(),{removed:0,forgotten:1});
  assert.equal(store.pruneUnregisteredOutputs().removedFiles,0);
  assert.ok(fs.existsSync(file));
});

test('bounded output cleanup resumes inside a large directory on the next pass', async t => {
  const {store,outputDir,product,clock}=await fixture(t);
  const nested = path.join(outputDir,'nested');
  fs.mkdirSync(nested);
  const old = product('nested/zz-old.zip');
  clock.now += 3 * week;
  const read = fs.readdirSync;
  const prefix = Array.from({length:20000},(_,i)=>({name:i+'.part'}));
  t.mock.method(fs,'readdirSync',(dir,options)=>dir===nested && options?.withFileTypes
    ? [...prefix,...read(dir,options)] : read(dir,options));
  assert.equal(store.pruneUnregisteredOutputs().removedFiles,0);
  assert.equal(store.pruneUnregisteredOutputs().removedFiles,1);
  assert.equal(fs.existsSync(old),false);
});

test('turn.startedAt fallback marks cross-restart and external outputs as owned for 7-day cleanup', async t => {
  const { store, host, product, clock } = await fixture(t);
  const startedAtSec = Math.floor((Date.now() - 10_000) / 1000);
  const created = product('external-report.md', '# report');
  const item = agent('[report](sandbox:/mnt/data/external-report.md)');
  // No prior turn/started seen in memory (e.g. after gateway restart or external turn)
  store.notification({ method: 'turn/completed', params: { threadId: 't-ext', turn: { id: 'turn-1', startedAt: startedAtSec, items: [item] } } }, host);
  clock.now += week;
  assert.deepEqual(await store.prune(), { removed: 1, forgotten: 1 });
  assert.equal(fs.existsSync(created), false);
});

test('pruneUnregisteredOutputs automatically sweeps >14d unregistered files, owned=0 rows, and expired subdirs while respecting guards', async t => {
  const { store, host, outputDir, product, clock } = await fixture(t);
  const oldEpochSec = (clock.now - 15 * 86_400 * 1000) / 1000;
  const freshEpochSec = (clock.now - 2 * 86_400 * 1000) / 1000;

  // 1. Unregistered >14d file & legacy owned=0 registered file
  const unregOld = product('unlinked-old.patch', 'diff');
  const ownedZero = product('legacy-owned0.html', '<html></html>');
  store.history({ data: [{ items: [agent('[legacy](sandbox:/mnt/data/legacy-owned0.html)')] }] }, host);
  fs.utimesSync(unregOld, oldEpochSec, oldEpochSec);
  fs.utimesSync(ownedZero, oldEpochSec, oldEpochSec);

  // 2. Expired subdirectory (like rdpsync-1.5.1/)
  const oldDir = path.join(outputDir, 'rdpsync-1.5.1');
  fs.mkdirSync(oldDir);
  const oldApk = path.join(oldDir, 'app.apk');
  fs.writeFileSync(oldApk, 'apk');
  fs.utimesSync(oldApk, oldEpochSec, oldEpochSec);
  fs.utimesSync(oldDir, oldEpochSec, oldEpochSec);

  // 3. Protected items: <14d file, brand-new empty dir, .keep dir, in-flight .tmp, symlink, hardlink
  const freshFile = product('recent.png', 'png');
  fs.utimesSync(freshFile, freshEpochSec, freshEpochSec);
  const freshEmptyDir = path.join(outputDir, 'fresh-empty');
  fs.mkdirSync(freshEmptyDir);
  fs.utimesSync(freshEmptyDir, freshEpochSec, freshEpochSec);

  const keptDir = path.join(outputDir, 'pinned');
  fs.mkdirSync(keptDir);
  const keptInside = path.join(keptDir, 'old.zip');
  fs.writeFileSync(keptInside, 'zip');
  fs.writeFileSync(path.join(keptDir, '.keep'), '');
  fs.utimesSync(keptInside, oldEpochSec, oldEpochSec);

  const tmpFile = product('writing.tmp', 'partial');
  fs.utimesSync(tmpFile, oldEpochSec, oldEpochSec);
  const linkTarget = product('hard-base.txt', 'shared');
  fs.utimesSync(linkTarget, oldEpochSec, oldEpochSec);
  fs.linkSync(linkTarget, path.join(outputDir, 'hard-alias.txt'));
  const sym = path.join(outputDir, 'sym-old.txt');
  fs.symlinkSync(freshFile, sym);

  const res = store.pruneUnregisteredOutputs();
  assert.equal(res.removedFiles, 3);
  assert.equal(res.removedDirs, 1);
  assert.equal(res.forgotten, 1);
  assert.equal(fs.existsSync(unregOld), false);
  assert.equal(fs.existsSync(ownedZero), false);
  assert.equal(fs.existsSync(oldDir), false);
  // Every guarded artifact stays untouched
  for (const keep of [freshFile, freshEmptyDir, keptInside, tmpFile, linkTarget, path.join(outputDir, 'hard-alias.txt')]) {
    assert.equal(fs.existsSync(keep), true, keep);
  }
  assert.equal(fs.lstatSync(sym).isSymbolicLink(), true);

  // Mount safety check: refuse when outputDir is or contains a mount
  const realMounts = store.mounts;
  store.mounts = () => ({ ...realMounts(), mountPoints: [outputDir] });
  assert.throws(() => store.pruneUnregisteredOutputs(), /mount/i);
  store.mounts = realMounts;
});
