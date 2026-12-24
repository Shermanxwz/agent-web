import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {isActiveOfficialStatus} from '../public/live-activity.js';
const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const start=source.indexOf('async function reconcileExternalOfficialActivity()');
const fn=source.slice(start,source.indexOf('\nconst probeRuntimeRecoveryBeforeExternalActivityReconcile',start));
function fixture({turns=[{id:'old',status:'inProgress'}],pages,request}={}){
 const state={currentThread:{id:'t',status:'active',turns},navigationGeneration:1,officialThreadActive:true,officialActiveTurnId:turns[0]?.id,activeTurnId:null,localTurnId:null,externalActivityReconcileMisses:new Map()};
 const refreshed=[],rendered=[],calls=[],forgottenPlans=[],forgottenThreads=[];
 const terminal=t=>['completed','failed','interrupted'].includes(t?.status);
 state.officialPlanReplayByThread=state.officialPlanReplayByThread||new Map();
 const ctx=vm.createContext({state,console,isActiveOfficialStatus,
  visibleRunningTurnIds:()=>state.currentThread.turns.filter(t=>isActiveOfficialStatus(t.status)).map(t=>t.id),
  hasRequest:()=>true,readLocalTurnMarker:()=>null,
  rpc:async(_method,p)=>{calls.push(p);return request?request(p,state):structuredClone(pages[p.cursor||'latest'])},
  historyPageRows:p=>p.data,historyNextCursor:p=>p.nextCursor||null,sealedIsTerminalTurn:terminal,
  sealedHistoryOwnsActiveTurn:()=>false,
  mergeCompletedTurn:(_id,t)=>{const old=state.currentThread.turns.find(x=>x.id===t.id);Object.assign(old,t)},
  mergeLiveItemsIntoTurn:(_id,t)=>t,
  sealedHistoryTurn:(_id,id)=>state.currentThread.turns.find(t=>t.id===id),
  sealedReplaceTurnBlock:t=>rendered.push({id:t.id,status:t.status}),
  queueTerminalThreadRefresh:(_id,options)=>refreshed.push(options.turnId),
  forgetOfficialPlan:id=>{forgottenPlans.push(String(id));for(const [k,v] of state.officialPlanReplayByThread)if(v===String(id))state.officialPlanReplayByThread.delete(k)},
  forgetOfficialPlansForThread:id=>{forgottenThreads.push(String(id));state.officialPlanReplayByThread.delete(String(id))},
  settleSidebarTurn:()=>{},forgetLocalTurn:()=>{},renderThreads:()=>{},updateStatus:()=>{},
 });
 vm.runInContext(fn,ctx);
 return {state,refreshed,rendered,calls,forgottenPlans,forgottenThreads,run:()=>ctx.reconcileExternalOfficialActivity()};
}
const recent=()=>Array.from({length:6},(_,i)=>({id:'recent-'+i,status:'completed'}));
test('older running turn is fetched, rendered terminal, and refreshed by exact id',async()=>{
 const f=fixture({pages:{latest:{data:recent(),nextCursor:'older'},older:{data:[{id:'old',status:'failed'}]}}});
 await f.run();
 assert.equal(f.state.currentThread.turns[0].status,'failed');
 assert.equal(f.state.currentThread.status.type,'idle');
 assert.deepEqual(f.refreshed,['old']);assert.deepEqual(f.rendered,[{id:'old',status:'failed'}]);
 assert.equal(f.calls[1].itemsView,'notLoaded');
});
test('reconcile every visible running turn even while a newer turn is active',async()=>{
 const f=fixture({turns:[{id:'old',status:'inProgress'},{id:'middle',status:'inProgress'},{id:'new',status:'inProgress'}],pages:{
  latest:{data:[{id:'new',status:'inProgress'},...recent()],nextCursor:'older'},
  older:{data:[{id:'old',status:'interrupted'},{id:'middle',status:'completed'}]},
 }});
 await f.run();
 assert.deepEqual(f.state.currentThread.turns.map(t=>t.status),['interrupted','completed','inProgress']);
 assert.equal(f.state.officialActiveTurnId,'new');assert.equal(f.state.officialThreadActive,true);
 assert.deepEqual(f.refreshed,['old','middle']);
});
test('bounded metadata pagination resumes its cursor on the next poll',async()=>{
 const pages={latest:{data:recent(),nextCursor:'p1'}};
 for(let i=1;i<=5;i++)pages['p'+i]={data:i===5?[{id:'old',status:'completed'}]:[],nextCursor:i<5?'p'+(i+1):null};
 const f=fixture({pages});await f.run();
 assert.equal(f.calls.length,4);assert.equal(f.state.officialThreadActive,true);
 await f.run();assert.equal(f.calls.length,7);
 assert.deepEqual(f.calls.map(p=>p.cursor||'latest'),['latest','p1','p2','p3','latest','p4','p5']);
 assert.equal(f.state.currentThread.turns[0].status,'completed');
});
test('missing tracked turn is not inferred completed from a partial history page',async()=>{
 const f=fixture({pages:{latest:{data:recent()}}});await f.run();await f.run();
 assert.equal(f.state.currentThread.turns[0].status,'inProgress');assert.equal(f.state.officialThreadActive,true);assert.equal(f.refreshed.length,0);
});
test('new local turn arriving during RPC is never cleared by an old response',async()=>{
 const f=fixture({request:async(_p,state)=>{state.activeTurnId='new';return {data:[{id:'old',status:'completed'}]}}});
 await f.run();assert.equal(f.state.activeTurnId,'new');assert.equal(f.state.officialThreadActive,true);assert.equal(f.refreshed.length,0);
});
test('navigation during RPC discards the old reconciliation',async()=>{
 const f=fixture({request:async(_p,state)=>{state.navigationGeneration++;return {data:[{id:'old',status:'completed'}]}}});
 await f.run();assert.equal(f.state.currentThread.turns[0].status,'inProgress');assert.equal(f.refreshed.length,0);
});
test('settling a completed turn forgets its stale official plan replay and thread plans',async()=>{
 const f=fixture({turns:[{id:'turn-5',status:'completed'}],pages:{latest:{data:[{id:'turn-5',status:'completed'}]}}});
 f.state.officialActiveTurnId='turn-5';
 f.state.officialThreadActive=true;
 f.state.officialPlanReplayByThread.set('t','turn-5');
 await f.run();
 assert.equal(f.state.officialActiveTurnId,null);
 assert.equal(f.state.officialThreadActive,false);
 assert.equal(f.state.currentThread.status.type,'idle');
 assert.equal(f.state.officialPlanReplayByThread.has('t'),false);
 assert.deepEqual(f.forgottenPlans,['turn-5']);
 assert.deepEqual(f.forgottenThreads,['t']);
});
test('forgetting an older completed turn keeps a newer active turn replay intact',async()=>{
 const f=fixture({turns:[{id:'old',status:'inProgress'},{id:'new',status:'inProgress'}],pages:{latest:{data:[{id:'new',status:'inProgress'},{id:'old',status:'completed'}]}}});
 f.state.officialPlanReplayByThread.set('t','new');
 await f.run();
 assert.equal(f.state.officialActiveTurnId,'new');
 assert.equal(f.state.officialThreadActive,true);
 assert.equal(f.state.officialPlanReplayByThread.get('t'),'new');
 assert.deepEqual(f.forgottenPlans,['old']);
 assert.deepEqual(f.forgottenThreads,[]);
});
