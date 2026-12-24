import test from 'node:test';
import assert from 'node:assert/strict';
import {timestampMs,threadRecencyMs,conversationActivityTime,compareThreadRecency,externalTurnUpdatedAt} from '../public/thread-recency.js';

test('recency compares seconds, milliseconds and ISO timestamps on the same clock with stable ties',()=>{
  const records=[{id:'a',updatedAt:1700000001},{id:'c',updatedAt:'2023-11-14T22:13:22Z'},{id:'b',updatedAt:1700000002000},{id:'d',updatedAt:'bad',createdAt:1700000000}];
  assert.deepEqual(records.sort(compareThreadRecency).map(x=>x.id),['b','c','a','d']);
  assert.equal(threadRecencyMs({updatedAt:1700000001},{lastActivityAt:1700000005000}),1700000005000);
  assert.equal(timestampMs('bad'),0);
  assert.equal(externalTurnUpdatedAt({startedAt:1700000000,lastActivityAt:1700000005,completedAt:1700000003}),1700000005);
});
test('only real conversation events affect recency and delayed terminal events keep their original time',()=>{
  const received=1700000030000;
  for(const method of ['thread/status/changed','thread/tokenUsage/updated','thread/settings/updated','turn/progress'])assert.equal(conversationActivityTime({method},received),0);
  for(const method of ['item/started','item/completed','item/agentMessage/delta','item/commandExecution/outputDelta'])assert.equal(conversationActivityTime({method},received),received);
  assert.equal(conversationActivityTime({method:'turn/completed',params:{turn:{completedAt:1700000001}}},received),1700000001000);
});
