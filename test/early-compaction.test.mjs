import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexEarlyCompaction } from '../src/early-compaction.mjs';
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test('manual/native compaction does not collide with early compaction or reuse stale high usage',async()=>{
  const h=harness();h.controller.own('one');h.emit('item/started',{item:{type:'contextCompaction',id:'manual'}});h.usage(250000);await settle();assert.equal(h.calls.length,0);
  h.emit('item/completed',{item:{type:'contextCompaction',id:'manual'}});await settle();assert.equal(h.calls.length,0);
  h.emit('thread/compacted');
  h.usage(240000);await settle();assert.equal(h.calls.length,0);
});
function harness(){
  const settings={enabled:true,thresholdTokens:200000},calls=[],warnings=[];
  const state={writable:true,supported:true,status:'idle',failure:null,failureMethod:null};
  const controller=new CodexEarlyCompaction({settings:()=>({...settings}),writable:()=>state.writable,supported:()=>state.supported,
    request:async(method,params)=>{calls.push({method,params});if(state.failure&&(!state.failureMethod||state.failureMethod===method))throw state.failure;return{thread:{status:{type:state.status}}};},warn:e=>warnings.push(e)});
  const emit=(method,p={})=>controller.observe({method,params:{threadId:'one',...p}});
  const usage=(input,total=9999999)=>emit('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:input},total:{inputTokens:total}}});
  return{settings,calls,warnings,state,controller,emit,usage,compacts:()=>calls.filter(c=>c.method==='thread/compact/start')};
}
test('only Web-owned conversations compact; current context, not cumulative tokens, decides',async()=>{
  const h=harness();h.usage(220000);await settle();assert.equal(h.calls.length,0);
  h.controller.own('one');await settle();assert.equal(h.compacts().length,1);
  h.emit('turn/completed',{turn:{id:'compact'}});h.usage(300000);await settle();assert.equal(h.compacts().length,1);
  h.usage(10000);await settle();h.usage(200000);await settle();assert.equal(h.compacts().length,2);
});
test('running work is deferred and nested completion is handled without duplicate requests',async()=>{
  const h=harness();h.controller.own('one');h.emit('turn/started',{turn:{id:'work'}});h.usage(250000);await settle();assert.equal(h.calls.length,0);
  h.emit('turn/completed',{turn:{id:'work'}});await settle();assert.equal(h.compacts().length,1);
  h.usage(260000);await settle();assert.equal(h.compacts().length,1);
});
test('old completion cannot start compaction while a newer native turn is running',async()=>{
  const h=harness();h.controller.own('one');h.emit('turn/started',{turn:{id:'old'}});h.emit('turn/started',{turn:{id:'new'}});h.usage(250000);
  h.emit('turn/completed',{turn:{id:'old'}});await settle();assert.equal(h.compacts().length,0);
});
test('authoritative active status, read-only and unsupported runtimes never compact',async()=>{
  for(const option of ['status','writable','supported']){const h=harness();h.state[option]=option==='status'?'active':false;h.controller.own('one');h.usage(250000);await settle();assert.equal(h.compacts().length,0);}
});
test('unknown compaction outcomes stay reserved until authoritative idle; no automatic retry loop',async()=>{
  const h=harness();h.controller.own('one');h.state.failureMethod='thread/compact/start';h.state.failure=Object.assign(new Error('timeout'),{code:'CODEX_RPC_TIMEOUT'});h.usage(250000);await settle();
  h.usage(260000);await settle();assert.equal(h.calls.length,2);assert.equal(h.warnings.length,1);assert.equal(h.controller.isCompacting('one'),true);
  h.state.failure=null;h.controller.snapshot('one',{thread:{status:{type:'idle'}}});await settle();assert.equal(h.controller.isCompacting('one'),false);assert.equal(h.compacts().length,1);
});
test('a stale idle read cannot clear a newer compaction lifecycle',async()=>{
  const h=harness();h.controller.own('one');h.usage(250000);await settle();const revision=h.controller.revision('one');
  h.emit('turn/started',{turn:{id:'native-compact'}});h.controller.snapshot('one',{thread:{status:'idle'}},revision);
  assert.equal(h.controller.isCompacting('one'),true);
  h.controller.snapshot('one',{thread:{status:'idle'}});assert.equal(h.controller.isCompacting('one'),false);
});
