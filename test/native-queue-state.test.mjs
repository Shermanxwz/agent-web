import assert from 'node:assert/strict';
import test from 'node:test';
import { readNativeQueueState } from '../src/native-queue-state.mjs';

function probe(status, turn, waitingFor = null) {
  const calls = [];
  const client = {
    async request(method, args) {
      calls.push(method);
      assert.equal(args.threadId, 'web');
      if (method === 'thread/read') {
        assert.equal(args.includeTurns, false);
        if (status instanceof Error) throw status;
        return { thread: { id: 'native', path: '/fixture', status: { type: status } } };
      }
      assert.equal(method, 'thread/turns/list');
      assert.equal(args.limit, 1);
      assert.equal(args.itemsView, 'notLoaded');
      return { data: turn ? [turn] : [] };
    },
  };
  const transport = {
    async request(method, args) {
      calls.push(method);
      assert.equal(method, 'thread/resume');
      assert.deepEqual(args, { threadId: 'native', excludeTurns: true });
    },
  };
  const registry = { getRequest: () => ({ paramsSchema: { properties: { excludeTurns: {} } } }) };
  const result = readNativeQueueState({ client, transport, registry, threadId: 'web', waitingFor });
  return { calls, result };
}

test('queue checks mapped Web IDs but subscribes to the attached native ID', async () => {
  const { result, calls } = probe('active', { id: 'a', status: 'inProgress' });
  assert.deepEqual(await result, { state: 'active', turnId: 'a' });
  assert.deepEqual(calls, ['thread/read', 'thread/resume', 'thread/turns/list']);
  assert.equal((await probe('active').result).state, 'active');
});

test('unknown native state never authorizes a send, idle reads need no turn history', async () => {
  for (const status of ['idle', 'notLoaded']) {
    const { result, calls } = probe(status);
    assert.equal((await result).state, 'idle');
    assert.deepEqual(calls, ['thread/read']);
  }
  for (const status of ['systemError', undefined, 'unexpected']) {
    assert.equal((await probe(status).result).state, 'unknown');
  }
  await assert.rejects(probe(new Error('timeout')).result, /timeout/);
});

test('if the terminal event was lost, only successful completion of the watched turn releases the queue', async () => {
  const check = async (status, id = 'a') =>
    (await probe('idle', { status, id }, { turnId: 'a' }).result).state;
  assert.equal(await check('completed'), 'idle');
  assert.equal(await check('interrupted'), 'paused');
  assert.equal(await check('failed'), 'paused');
  assert.equal(await check('inProgress'), 'unknown');
  assert.equal(await check('completed', 'other'), 'unknown');
});
