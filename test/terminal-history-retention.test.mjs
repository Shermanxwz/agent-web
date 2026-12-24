import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { mergeTurnItems } from '../public/turn-items.js';

// Exercise the actual app boundary without a DOM or a duplicate implementation.
const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const declaration=name=>source.match(new RegExp(`^function ${name}\\([^\\n]+`,'m'))[0];
const start=source.indexOf('sealedSettleLocalTurn=(threadId,turn)=>');
const wrapper=source.slice(start,source.indexOf('\nconst sealedReplaceTurnBlockBeforeRetention',start));
const user={id:'user',type:'userMessage',content:[{type:'text',text:'Keep my input'}]};
const work={id:'work',type:'commandExecution',status:'completed'};
const live={id:'live',type:'commandExecution',status:'completed'};
const commentary={id:'commentary',type:'agentMessage',text:'Working'};
function settle(current,notification,{owned=true,threadId='thread'}={}){
  const state={currentThread:{id:'thread',turns:current?[current]:[]},liveTurnItems:new Map([['thread:turn',new Map([[live.id,live]])]])};
  let rendered,cached,hydrated=false,forgotten=false,invalidated=false;
  const context=vm.createContext({state,mergeTurnItems,sameThread:(a,b)=>String(a)===String(b),
    liveTurnKey:(t,id)=>`${t}:${id}`,statusKey:s=>String(s||'').toLowerCase(),SEALED_TERMINAL_TURN_STATUSES:new Set(['completed']),
    sealedSettleLocalTurn:undefined,
    sealedSettleLocalTurnBeforeRetention:(t,turn)=>{if(!owned)return false;rendered=context.mergePreservedTurn(current,turn);return true},
    sealedInvalidateTurnItemCache:()=>{invalidated=true},
    sealedRememberTurnItems:(_t,_id,items)=>{cached=items},sealedRememberHydratedTurn:()=>{hydrated=true},
    forgetLiveTurnItems:()=>{forgotten=true}
  });
  vm.runInContext(['isConversationMessage','mergePreservedTurn','sealedHistoryTurn','sealedHistoryTurnKey','sealedHistorySummaryTurn','mergeLiveItemsIntoTurn'].map(declaration).join('\n')+'\n'+wrapper,context);
  context.sealedSettleLocalTurn(threadId,notification);
  return {rendered,cached,hydrated,forgotten,invalidated};
}
const completion={id:'turn',status:'completed',itemsView:'notLoaded',items:[],durationMs:42000};
test('terminal notification retains loaded input and every work item before merging live tools',()=>{
  const current={id:'turn',status:'inProgress',itemsView:'full',items:[user,work,commentary,live]};
  const result=settle(current,completion);
  assert.deepEqual(Array.from(result.rendered.items,item=>item.id),['user','work','commentary','live']);
  assert.equal(result.rendered.status,'completed');assert.equal(result.rendered.durationMs,42000);
  assert.equal(result.rendered.itemsView,'full');assert.equal(result.hydrated,false);assert.equal(result.cached,undefined);assert.equal(result.invalidated,true);
  assert.equal(current.items.length,4);assert.equal(completion.items.length,0);
});
test('a partial history containing tools never becomes a full cached history',()=>{
  const result=settle({id:'turn',itemsView:'summary',items:[user,work]},completion);
  assert.deepEqual(Array.from(result.rendered.items,item=>item.id),['user','work','live']);
  assert.equal(result.rendered.itemsView,'summary');assert.equal(result.cached,undefined);assert.equal(result.hydrated,false);
});
test('live-only completion stays partial and eligible for authoritative hydration',()=>{
  const result=settle(null,completion);
  assert.deepEqual(Array.from(result.rendered.items,item=>item.id),['live']);
  assert.equal(result.rendered.itemsView,'summary');assert.equal(result.cached,undefined);
});
test('answer-only summary preserves the loaded prefix and authoritative final text',()=>{
  const final={id:'final',type:'agentMessage',phase:'final_answer',text:'Done'};
  const result=settle({id:'turn',itemsView:'full',items:[user,work,commentary]}, {...completion,itemsView:'summary',items:[final]});
  assert.deepEqual(Array.from(result.rendered.items,item=>item.id),['user','work','commentary','live','final']);
  assert.equal(result.rendered.items.at(-1).text,'Done');
});
test('an unowned completion does not cache or discard retained live events',()=>{
  const result=settle({id:'turn',itemsView:'full',items:[user,work]},completion,{owned:false});
  assert.equal(result.rendered,undefined);assert.equal(result.cached,undefined);assert.equal(result.forgotten,false);
});
