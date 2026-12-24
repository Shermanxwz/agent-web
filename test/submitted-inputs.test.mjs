import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SubmittedInputs } from '../src/submitted-inputs.mjs';
import { HistoryAssets } from '../src/history-assets.mjs';

const params = { threadId: 't', clientUserMessageId: 'web-1', input: [{ type: 'text', text: 'keep this input' }] };
const ack = { turn: { id: 'turn-1', status: 'inProgress', items: [] } };
const empty = { data: [{ ...ack.turn, itemsView: 'summary' }], nextCursor: 'unchanged' };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-inputs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, store: new SubmittedInputs(root) };
}
test('accepted pre-compaction input survives restart without altering native history or paging', async t => {
  const { root, store } = await fixture(t); let sends = 0;
  assert.deepEqual(await store.submit('turn/start', params, async () => { sends++; return ack; }), ack);
  const restarted = new SubmittedInputs(root);
  const page = await restarted.present('thread/turns/list', params, empty);
  assert.equal(page.data[0].cwebSubmittedInputs[0].input[0].text, 'keep this input');
  assert.equal(page.data[0].cwebSubmittedInputs[0].clientUserMessageId, 'web-1');
  assert.deepEqual(page.data[0].items, []); assert.equal(page.nextCursor, empty.nextCursor);
  assert.equal(empty.data[0].cwebSubmittedInputs, undefined, 'native response is untouched');
  await restarted.submit('turn/start', params, async () => { sends++; return ack; });
  assert.equal(sends, 1, 'reload and repeated acknowledgment never resend input');
  const other = await restarted.present('thread/turns/list', { threadId: 'other' }, empty);
  assert.deepEqual(other.data[0].cwebSubmittedInputs, []);
});
test('only the actual native user echo retires a receipt, including native clientId', async t => {
  const { store } = await fixture(t);
  await store.submit('turn/start', params, async () => ack);
  const completed = await store.present('thread/turns/list', params, { data: [{ ...ack.turn, status: 'completed' }] });
  assert.equal(completed.data[0].cwebSubmittedInputs.length, 1, 'completion alone is not input durability');
  await store.present('thread/items/list', params, { data: [{ type: 'userMessage', clientId: 'different', content: params.input }] });
  assert.equal((await store.read('t')).length, 1, 'same text under another client ID is a different send');
  await store.present('thread/items/list', params, { data: [{ item: { id: 'native-id', type: 'userMessage', clientId: 'web-1', content: params.input } }] });
  assert.deepEqual(await store.read('t'), []);
  await assert.rejects(fs.stat(store.file('t')), { code: 'ENOENT' });
});
test('two accepted directions persist independently and native echo retires only one', async t => {
  const { store } = await fixture(t);
  const second = { ...params, clientUserMessageId: 'web-2' };
  await Promise.all([params, second].map(p => store.submit('turn/steer', p, async () => ({ turnId: 'turn-1' }))));
  const page = await store.present('thread/turns/list', params, { data: [{ ...ack.turn, items: [{ type: 'userMessage', clientId: 'web-2', content: params.input }] }] });
  assert.deepEqual(page.data[0].cwebSubmittedInputs.map(row => row.clientUserMessageId), ['web-1']);
});
test('pre-accept persistence failure never submits; post-accept failure never reports rejection', async t => {
  const { store } = await fixture(t), write = store.write.bind(store); let sends = 0;
  const error = Object.assign(new Error('fixture disk failure'), { code: 'EIO' });
  store.write = async () => { throw error; };
  await assert.rejects(store.submit('turn/start', params, async () => { sends++; return ack; }), { code: 'EIO' });
  assert.equal(sends, 0);
  const logs = []; store.log = { error: text => logs.push(text) };
  store.write = async (threadId, rows) => { if (rows.some(row => row.accepted)) throw error; return write(threadId, rows); };
  assert.deepEqual(await store.submit('turn/start', params, async () => { sends++; return ack; }), ack);
  assert.equal(logs.length, 1);
  assert.equal((await store.present('thread/turns/list', params, empty)).data[0].cwebSubmittedInputs.length, 1);
  store.write = write;
  await store.present('thread/turns/list', params, empty);
  assert.equal(store.unsaved.size, 0);
});
test('definite rejection removes the receipt while uncertain delivery cannot auto-resubmit', async t => {
  const { store } = await fixture(t);
  await assert.rejects(store.submit('turn/start', params, async () => { throw Object.assign(new Error('invalid'), { code: 'INVALID_PARAMS' }); }));
  assert.deepEqual(await store.read('t'), []);
  await assert.rejects(store.submit('turn/start', params, async () => { throw Object.assign(new Error('timeout'), { code: 'CODEX_RPC_TIMEOUT' }); }));
  let retries = 0;
  await assert.rejects(store.submit('turn/start', params, async () => { retries++; return ack; }), { code: 'SUBMISSION_ACCEPTANCE_UNKNOWN' });
  assert.equal(retries, 0);
  assert.deepEqual((await store.present('thread/turns/list', params, empty)).data[0].cwebSubmittedInputs, [], 'an unknown acceptance never invents a native turn');
});
test('concurrent duplicate sends join once, but conflicting IDs are rejected', async t => {
  const { store } = await fixture(t); let sends = 0;
  const send = async () => { sends++; return ack; };
  await Promise.all([store.submit('turn/start', params, send), store.submit('turn/start', params, send)]);
  assert.equal(sends, 1);
  await assert.rejects(store.submit('turn/start', { ...params, input: [] }, send), { code: 'SUBMISSION_ID_CONFLICT' });
});

test('a scheduled preflight read timeout removes its unsent receipt, while a turn timeout remains unknown', async t => {
  const { store } = await fixture(t);
  const timeout = delivered => Object.assign(new Error('timeout'), {code:'CODEX_RPC_TIMEOUT',...(delivered?{}:{scheduleNotDelivered:true})});
  await assert.rejects(store.submit('turn/start',params,async()=>{throw timeout(false)}),{scheduleNotDelivered:true});
  assert.deepEqual(await store.read('t'),[]);
  await assert.rejects(store.submit('turn/start',params,async()=>{throw timeout(true)}),{code:'CODEX_RPC_TIMEOUT'});
  await assert.rejects(store.submit('turn/start',params,async()=>assert.fail('must not replay ambiguous input')),{code:'SUBMISSION_ACCEPTANCE_UNKNOWN'});
});

test('pending attachments use the authenticated image archive, preserving the original submission', async t => {
  const { root, store } = await fixture(t), assets = new HistoryAssets(path.join(root, 'assets'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK8sAAAAASUVORK5CYII=', 'base64');
  await assets.registerLocalImage('/fixture/image.png', png);
  const input = [{ type: 'localImage', path: '/fixture/image.png' }];
  await store.submit('turn/start', { ...params, input }, async () => ack);
  const result = await assets.present(await store.present('thread/turns/list', params, empty), '?collection=fixture');
  assert.match(result.data[0].cwebSubmittedInputs[0].input[0].url, /^\/api\/history-assets\/.*\?collection=fixture$/);
  assert.deepEqual((await store.read('t'))[0].input, input);
});

test('deleting a thread removes its receipt; capacity never silently evicts accepted input', async t => {
  const { store } = await fixture(t); store.maxPending = 1;
  await store.submit('turn/start', params, async () => ack);
  let sent = false;
  await assert.rejects(store.submit('turn/start', { ...params, clientUserMessageId: 'second' }, async () => { sent = true; return ack; }), { code: 'SUBMISSION_STORAGE_FULL' });
  assert.equal(sent, false); assert.equal((await store.read('t'))[0].id, 'web-1');
  await store.submit('thread/delete', { threadId: 't' }, async () => ({}));
  assert.deepEqual(await store.read('t'), []);
});
