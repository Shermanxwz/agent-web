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

const comment = (id, text = 'A progress report') => ({id, type:'agentMessage', phase:'commentary', text});

test('native summary, history and retained stream align the same messages around compaction', () => {
  const prompt = {id:'item-1',type:'userMessage',content:[{type:'text',text:'Run this'}]};
  const summary = [prompt, comment('item-15')];
  const page = [{...prompt,id:'item-686'}, comment('item-695','Earlier'), {type:'contextCompaction',id:'item-696'}, comment('item-697')];
  const merged = mergeTurnItems(summary,page,{renumbered:true,preferUpdateIds:true});
  assert.deepEqual(merged, page);
  const stream = [comment('msg_first','Earlier'),comment('msg_second')];
  for (const appendUnseen of [false,true]) assert.deepEqual(mergeTurnItems(merged,stream,{appendUnseen}),page);
  assert.deepEqual(ids(mergeTurnItems(summary,stream)),['item-1','msg_first','item-15']);
  assert.deepEqual(ids(mergeTurnItems(summary,merged,{renumbered:true,preferUpdateIds:true})),ids(page));
  assert.deepEqual(ids(summary),['item-1','item-15']);
});

test('match repeated commentary by occurrence and respect intervening anchors and durable identities', () => {
  const first = comment('item-81'), second = comment('item-82'), a = comment('msg_a'), b = comment('msg_b');
  const tool = {id:'exec-anchor', type:'commandExecution'};
  assert.deepEqual(mergeTurnItems([first,tool,second],[a,tool,b]),[first,tool,second]);
  assert.deepEqual(mergeTurnItems([first,tool],[tool,b]),[first,tool,b]);
  assert.deepEqual(mergeTurnItems([first],[a,b]),[a,first]);
  assert.deepEqual(mergeTurnItems([a],[b]),[a,b]);
  assert.deepEqual(mergeTurnItems([first],[second]),[first,second]);
  assert.deepEqual(mergeTurnItems([first,second],[b]),[first,second]);
  assert.deepEqual(mergeTurnItems([first],[{...a,phase:'final_answer'}]).length,2);
  assert.deepEqual(mergeTurnItems([first],[comment('msg_a','A progress')]).length,2);
  const input = {id:'item-1',type:'userMessage',clientId:'web-1',content:[{type:'text',text:'continue'}]};
  assert.equal(mergeTurnItems([input],[{...input,id:'item-120',clientId:'web-2'}],{renumbered:true}).length,2);
});

test('the last summary id colliding with an earlier full message cannot overwrite that message', () => {
  const summary = [comment('item-3','Latest')];
  const page = [comment('item-3','Earlier'),comment('item-5','Latest')];
  assert.deepEqual(mergeTurnItems(summary,page,{renumbered:true,preferUpdateIds:true,preferSnapshotFields:true}),page);
});

test('a draft already present in a rendered turn does not mask its replay when it finishes', () => {
  const earlier = comment('item-41','Previous');
  const draft = comment('msg_a','A pro'), message = comment('msg_a');
  const [before,after] = items('before','after');
  const overlay = (rows,live) => mergeTurnItems(rows,live,{liveOverlay:true,appendUnseen:true});
  const initial = overlay(overlay([earlier],[before,draft]),[before,draft]);
  const race = mergeTurnItems(initial,[earlier,comment('item-42')],{renumbered:true,preferUpdateIds:true});
  const stream = [before,message,after];
  const result = overlay(race,stream);
  assert.deepEqual(ids(result),['item-41','before','item-42','after']);
  assert.deepEqual(overlay(result,stream),result);
  assert.deepEqual(ids(overlay(result,[...stream,comment('msg_b')])),['item-41','before','item-42','after','msg_b']);
  assert.deepEqual(ids(overlay(result,[comment('msg_b')])),['item-41','before','item-42','after','msg_b']);
  assert.deepEqual(ids(overlay(race,[before,comment('msg_a','A progress report with more detail')])),
    ['item-41','item-42','before','msg_a']);
  assert.equal(initial.at(-1).text,'A pro');
});

test('reapplying live work without a replay anchor preserves the known group after commentary', () => {
  const [tool] = items('command'), last = comment('item-60');
  const rendered = mergeTurnItems([last],[tool],{liveOverlay:true,appendUnseen:true});
  assert.deepEqual(ids(mergeTurnItems(rendered,[tool],{liveOverlay:true,unanchoredBeforeId:last.id})),[last.id,tool.id]);
});
