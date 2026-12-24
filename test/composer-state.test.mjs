import test from 'node:test';
import assert from 'node:assert/strict';
import { DraftStore, SubmissionGate, composerScopeKey, submissionStorageKey } from '../public/composer-state.js';

const storage = () => { const data = new Map(); return { getItem: key => data.get(key) || null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) }; };
test('drafts persist through reload and stay separated by host, collection, project and thread', () => {
  const disk = storage(), first = new DraftStore(disk);
  const base = { origin: 'https://web.test', host: 'local', thread: 'one' }, key = composerScopeKey(base);
  first.save(key, '中文草稿\nnext line');
  const reloaded = new DraftStore(disk); assert.equal(reloaded.read(key), '中文草稿\nnext line');
  for (const change of [{ host: 'remote' }, { collection: 'test' }, { project: 'nested' }, { thread: 'two' }, { origin: 'https://other.test' }]) assert.equal(reloaded.read(composerScopeKey({ ...base, ...change })), '');
  reloaded.clear(key); assert.equal(new DraftStore(disk).read(key), '');
});
test('blocked or full storage keeps the composer usable and retains the draft in memory', () => {
  const drafts = new DraftStore({ getItem() { throw Error('blocked'); }, setItem() { throw Error('full'); }, removeItem() { throw Error('blocked'); } });
  assert.equal(drafts.read('scope'), ''); assert.equal(drafts.save('scope', 'keep me'), false); assert.equal(drafts.read('scope'), 'keep me');
});
test('double click and Enter during slow setup or upload share exactly one submission', async () => {
  const gate = new SubmissionGate(); let starts = 0, release;
  const wait = new Promise(resolve => { release = resolve; });
  const action = async () => { starts++; await wait; return 'accepted'; };
  const first = gate.run('thread', action), second = gate.run('thread', action);
  assert.equal(first, second); assert.equal(gate.busy('thread'), true);
  await Promise.resolve(); assert.equal(starts, 1); release(); assert.equal(await first, 'accepted');
  await Promise.resolve(); assert.equal(gate.busy('thread'), false);
  await gate.run('thread', action); assert.equal(starts, 2, 'a later intentional send is allowed');
});
test('failed submissions release their gate without affecting another thread', async () => {
  const gate = new SubmissionGate(); const failed = gate.run('one', () => { throw Error('upload failed'); });
  assert.equal(await gate.run('two', () => 'two'), 'two'); await assert.rejects(failed, /upload failed/);
  assert.equal(await gate.run('one', () => 'retry'), 'retry');
});
test('delivery records do not collide between conversations', () => { assert.notEqual(submissionStorageKey('collection', 'a'), submissionStorageKey('collection', 'b')); });
test('removeAttachments prunes only submitted items by id, uploadId or remotePath and preserves new attachments', () => {
  const disk = storage(), drafts = new DraftStore(disk);
  const scope = composerScopeKey({ origin: 'https://web.test', host: 'local', thread: 'agent-web' });
  const sent = { id: 'attachment-item-1', uploadId: 'file-1', name: 'image.png', type: 'image/png', size: 239000, isImage: true, remotePath: '/home/tester/.cweb-uploads/u1/image.png' };
  const newer = { id: 'attachment-item-2', uploadId: 'file-2', name: 'next.png', type: 'image/png', size: 12000, isImage: true, remotePath: '/home/tester/.cweb-uploads/u2/next.png' };
  drafts.saveAttachments(scope, [sent, newer]);
  assert.equal(drafts.readAttachments(scope).length, 2);
  drafts.removeAttachments(scope, [sent]);
  assert.deepEqual(drafts.readAttachments(scope).map(item => item.id), ['attachment-item-2']);
  // Also supports persisted attachmentIds string array across reload
  const reloaded = new DraftStore(disk);
  reloaded.removeAttachments(scope, ['file-2']);
  assert.deepEqual(reloaded.readAttachments(scope), []);
  // clearAll clears unconditionally
  reloaded.saveAttachments(scope, [sent]);
  reloaded.removeAttachments(scope, [], { clearAll: true });
  assert.deepEqual(new DraftStore(disk).readAttachments(scope), []);
});

test('a successful local save does not mask newer text saved in another tab', () => {
  const disk = storage(), a = new DraftStore(disk), b = new DraftStore(disk);
  a.save('thread', 'first'); b.save('thread', 'newer');
  assert.equal(a.read('thread'), 'newer');
  b.clear('thread');
  assert.equal(a.read('thread'), '');
});
