import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeTurnItems, positionTurnItem } from '../public/turn-items.js';

const items = (...ids) => ids.map(id => ({ id })), ids = values => values.map(value => value.id);

test('answer-only completion keeps a missing earlier prompt before its answer', () => {
  assert.deepEqual(ids(mergeTurnItems(items('answer'), items('user','answer'))), ['user','answer']);
});

test('summary anchors place live reasoning, tools and steering before the final answer', () => {
  const order = ['user','reasoning','commentary','tool','steer','final'];
  assert.deepEqual(ids(mergeTurnItems(items('user','final'), items(...order))),order);
});

test('full official order wins over out-of-order retained updates', () => {
  assert.deepEqual(ids(mergeTurnItems(items('user','tool','answer'),items('answer','user','tool'))),['user','tool','answer']);
});

test('prefixes, intermediate gaps and trailing live items keep their chronological anchors', () => {
  assert.deepEqual(ids(mergeTurnItems(items('before','a','c','after'),items('prefix','a','b','c','tail'))),['before','prefix','a','b','c','tail','after']);
});

test('no-overlap items append without inventing an order between unrelated sources', () => {
  assert.deepEqual(ids(mergeTurnItems(items('a'),items('b','c'))),['a','b','c']);
  assert.deepEqual(ids(mergeTurnItems([],items('a','b'))),['a','b']);
});

test('item IDs deduplicate updates without dropping known fields or mutating the sources', () => {
  const snapshot = [{id:'r',type:'reasoning',summary:['old']}], live = [{id:'r',summary:['live']},{id:'r',summary:['latest']}];
  assert.deepEqual(mergeTurnItems(snapshot,live),[{id:'r',type:'reasoning',summary:['latest']}]);
  assert.deepEqual(snapshot[0].summary,['old']);assert.equal(live.length,2);
});

test('unanchored retained work belongs before the authoritative final answer, not after it', () => {
  assert.deepEqual(ids(mergeTurnItems(items('user','final'),items('commentary','tool'),{unanchoredBeforeId:'final'})),['user','commentary','tool','final']);
  assert.deepEqual(ids(mergeTurnItems(items('final'),items('user','commentary'),{unanchoredBeforeId:'final'})),['user','commentary','final']);
});

test('local prompt and steer positions correct only the matched user item', () => {
  const original = items('earlier-answer','later-answer','user');
  assert.deepEqual(ids(positionTurnItem(original,'user',{first:true})),['user','earlier-answer','later-answer']);
  assert.deepEqual(ids(positionTurnItem(original,'user',{beforeId:'later-answer'})),['earlier-answer','user','later-answer']);
  assert.deepEqual(ids(positionTurnItem(original,'user',{afterId:'earlier-answer'})),['earlier-answer','user','later-answer']);
  assert.deepEqual(ids(original),['earlier-answer','later-answer','user']);
});
