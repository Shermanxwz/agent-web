import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';import http from 'node:http';
import {ExternalAgentBridge} from '../src/external-agent-bridge.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import {existsSync} from 'node:fs';
const nativeBinary=['/usr/local/bin/dsh','/usr/bin/dsh'].find(p=>existsSync(p));
test('installed Harness keeps native goal rounds and owned jobs alive through completion', {skip:!nativeBinary&&'Harness is not installed',timeout:60000}, async()=>{
const dir=await mkdtemp(path.join(os.tmpdir(),'cweb-native-bg-'));
const extra=path.join(dir,'extra.mjs'),patch=path.join(dir,'extra.json'),binary=path.join(dir,'dsh');
await writeFile(extra,`export const name='fixture-native-goal';export const inject=['agents','goals','jobs'];export function apply(ctx){
 let rounds=0, settleJob=null;
 ctx.on('session/event',(session,event)=>{
  if(session.header.origin==='subagent')return;
  const agent=ctx.agents.get(session.id);
  if(event.type==='turn/end'&&rounds===2)settleJob?.();
  if(event.type==='turn/start'&&++rounds===1)queueMicrotask(()=>ctx.goals.create(agent,{objective:'Isolated fixture: finish after one continuation',maxGoalRounds:2}));
  if(event.type==='request/header'&&rounds===2)queueMicrotask(()=>{const g=ctx.goals.get(agent);ctx.goals.complete(agent,{id:g.id,revision:g.revision});ctx.jobs.start({kind:'bash',label:'Isolated native job',owner:session.id,run(job){let timer,finish;const done=new Promise(r=>{finish=r;settleJob=()=>{timer=setTimeout(()=>{job.append('fixture done');r({status:'completed'})},1600)}});return {done,cancel(){clearTimeout(timer);finish({status:'killed'})}}}})});
 });
}`);
await writeFile(patch,JSON.stringify([{insert:[{id:'fixture-native-goal',name:extra}]}]));
await writeFile(binary,`#!/bin/sh\nexec ${nativeBinary} "$@" --patch '${patch}'\n`,{mode:0o755});
let requests=0;
const server=http.createServer(async(req,res)=>{
 const chunks=[];for await(const chunk of req)chunks.push(chunk);
 if(!req.url.includes('chat/completions')){res.setHeader('content-type','application/json');res.end('{"data":[]}');return}
 const body=JSON.parse(Buffer.concat(chunks).toString());requests++;
 const content=requests===1?'First round complete; native goal continues.':requests===2?'Native continuation complete.':'Owned background job completed.';
 await new Promise(r=>setTimeout(r,requests===1?50:700));
 res.setHeader('content-type','text/event-stream');
 const base={id:'fixture-'+requests,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:body.model};
 res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',content},finish_reason:null}]})+'\n\n');
 res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:20,prompt_tokens_details:{cached_tokens:18},completion_tokens:10,total_tokens:30}})+'\n\n');
 res.end('data: [DONE]\n\n');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const notes=[];const bridge=new ExternalAgentBridge({getStateDir:()=>dir,
 env:{PATH:process.env.PATH,HOME:dir,CWEB_DSH_HOME:path.join(dir,'.dsh'),CWEB_DSH_BIN:binary,CWEB_EXTERNAL_POST_RESULT_GRACE_MS:'100',CWEB_EXTERNAL_STALL_RETRIES:'0'},
 fetchImpl:async()=>new Response('{}'),publishNotification:n=>notes.push(n),createSharedMcp:async()=>({env:{},close(){}})});
try{
 await bridge.customProviders.save({id:'fixture',name:'Fixture',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'synthetic-fixture',models:[{id:'fixture-model',contextWindow:32768}]});
 await bridge.startExternalTurn({threadId:'fixture',params:{model:'custom/fixture/fixture-model',input:[{type:'text',text:'Isolated runtime verification.'}]},codex:{request:async()=>({thread:{id:'fixture',cwd:dir,turns:[]}})},stateDir:dir});
 
 const firstUsageDeadline=Date.now()+30000;
 while(!notes.some(n=>n.method==='thread/tokenUsage/updated')&&Date.now()<firstUsageDeadline)await new Promise(r=>setTimeout(r,20));
 const hydrated=await bridge.readLedger('fixture',dir,{readonly:true});
 assert.equal(hydrated.lastTokenUsage?.last.inputTokens,20,'refresh during a running turn keeps the latest native sample');
 const until=Date.now()+45000;while(!notes.some(n=>n.method==='turn/completed')&&Date.now()<until)await new Promise(r=>setTimeout(r,50));
 const final=notes.find(n=>n.method==='turn/completed')?.params.turn;
 const jobs=final?.items?.filter(i=>i.tool==='background_job').map(i=>JSON.parse(i.result.content[0].text));
 const goals=notes.filter(n=>n.params.item?.tool==='goal_status').map(n=>JSON.parse(n.params.item.result.content[0].text));
 assert.equal(final?.status,'completed',final?.error?.message);
 const usage=notes.filter(n=>n.method==='thread/tokenUsage/updated').at(-1)?.params.tokenUsage;
 assert.equal(usage.last.inputTokens,20,'native uncached + cached input');
 assert.equal(usage.last.cachedInputTokens,18);
 assert.equal(usage.total.totalTokens,90,'three native calls, each counted once across stream and persisted events');
 assert.equal(usage.cumulativeVerified,true);
 assert.equal(requests,3,'one user round, one native goal continuation and one native job notification');
 assert.ok(goals.some(g=>g.phase==='active'&&g.activation==='armed'));
 assert.ok(goals.some(g=>g.phase==='complete'&&g.roundsStarted===1));
 assert.ok(jobs.some(j=>j.status==='completed'&&j.outputBytes>0));
 assert.deepEqual(final.items.filter(i=>i.type==='agentMessage').map(i=>i.text),['First round complete; native goal continues.','Native continuation complete.','Owned background job completed.']);
}finally{await bridge.prepareShutdown();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true})}

});
