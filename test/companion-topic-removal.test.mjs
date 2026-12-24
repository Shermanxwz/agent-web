import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { createCompanionsHub } from '../src/companions/hub.mjs';
import { PushStore } from '../src/push-store.mjs';

async function setup(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'cweb-delete-topic-'));
  const push = new PushStore(base);
  const deleted = [];
  const hub = createCompanionsHub({
    config: { dotsStateDir: path.join(base, 'dots'), museStateDir: path.join(base, 'muse'),
      geminiStateDir: path.join(base, 'gemini'), museDoorbellId: 'local-test-only-00000000000' },
    onThreadDeleted(provider, id) {
      deleted.push([provider, id]);
      push.removeThreads('', new Set([(provider === 'muse' ? 'jarvis' : provider) + ':' + id]));
    },
  });
  t.after(async () => {
    await hub.close();
    push.close();
    await rm(base, { force: true, recursive: true });
  });
  await hub.init();
  return { hub, push, deleted };
}

for (const provider of ['dots', 'muse', 'gemini']) {
  test(provider + ' removes a topic durably, preserves shared media and ignores stale reads and queue retries', async t => {
    const { hub, push, deleted } = await setup(t);
    const store = hub[provider + 'Store'];
    const { id } = store.createThread('to remove');
    const prefix = provider === 'muse' ? 'jarvis' : provider;
    const notify = prefix + ':' + id;
    push.watch('', notify, 'old');
    push.watch('', prefix + ':main', 'keep');
    push.watch('elsewhere', notify, 'keep');
    for (const name of ['unique.txt', 'shared.txt']) await writeFile(path.join(store.mediaDir, name), 'test');
    const { item } = store.enqueueHoldMessage({ threadId: id, text: 'draft',
      attachments: [{stored_name: 'unique.txt'}, {stored_name: 'shared.txt'}] });
    store.enqueueHoldMessage({ threadId: 'main', text: 'keep', attachments: [{stored_name: 'shared.txt'}] });
    const api = hub[provider];
    const result = await api.request('/v1/' + provider + '/threads/' + id, { method: 'DELETE' });
    assert.equal(result.status, 200);
    assert.deepEqual(deleted, [[provider, id]]);
    const raw = JSON.parse(await readFile(store.statePath, 'utf8'));
    assert.ok(!raw.threads.some(row => row.id === id));
    assert.ok(!raw.holdQueue[id]);
    assert.equal(push.threadBytes('', new Set([notify])), 0);
    assert.ok(push.threadBytes('elsewhere', new Set([notify])) > 0);
    assert.ok(push.threadBytes('', new Set([prefix + ':main'])) > 0);
    await assert.rejects(readFile(path.join(store.mediaDir, 'unique.txt')), {code: 'ENOENT'});
    assert.equal(await readFile(path.join(store.mediaDir, 'shared.txt'), 'utf8'), 'test');
    assert.deepEqual(store.unshiftHoldMessage(id, item), []);
    assert.equal((await api.request('/v1/' + provider + '/state?thread_id=' + id)).status, 404);
    assert.ok(!store.state.threads.some(row => row.id === id));
    assert.equal(api.deleteThread('main'), false);
    assert.equal(deleted.length, 1);
  });
}

test('Dots erases replay payloads without rewinding cursors or notifying deleted topics', async t => {
  const {hub} = await setup(t);
  const s = hub.dotsStore;
  const {id} = s.createThread();
  const record = tid => s.recordEvent({name: 'message.created', threadId: tid, data: {text: tid}});
  record('main'); record(id); record('main');
  assert.equal(hub.dots.deleteThread(id), true);
  assert.deepEqual(s.getEventsAfterCursor('cur_0', 'message.created').events.map(e => e.cursor), ['cur_1', 'cur_3']);
  assert.equal((await hub.mcp.dispatchDotsEvent('message.created', id, {text:'late'})).status, 'cancelled');
  assert.equal(s.getLatestCursor(), 'cur_3');
  record(id);
  assert.equal((await s.runMaintenance({dryRun:true})).pruned_events, 1);
  assert.equal(s.state.eventsLog.length, 3);
  assert.equal((await s.runMaintenance()).pruned_events, 1);
  record(id);
  await s.flush({verify:true});
  await s.init();
  assert.equal(s.getLatestCursor(), 'cur_5');
  assert.deepEqual(JSON.parse(await readFile(s.statePath, 'utf8')).eventsLog.map(e => e.seq), [1,3]);
});
