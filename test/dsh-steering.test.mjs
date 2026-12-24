import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { const end=Date.now()+6000; while(Date.now()<end){if(await fn()) return; await delay(20);} assert.fail('Harness did not progress after steering'); }
test('successive Harness steering pivots resume the same root and deliver each message once', async t => {
 const dir=await mkdtemp(path.join(os.tmpdir(),'cweb-dsh-steer-')), script=path.join(dir,'mock.mjs'),capture=path.join(dir,'queries');
 await writeFile(script,`#!/usr/bin/env node
import fs from 'node:fs';import readline from 'node:readline';
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');let sid,resumed;
// Deliberately require escalation so stale timers cannot be masked by exit-on-TERM.
process.on('SIGTERM',()=>{});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>send({id:m.id,result});
 if(m.method==='session/resume')resumed=m.params.sessionId;
 if(m.method==='session/query'){
  sid=m.params.sessionId;const text=m.params.contentBlocks.at(-1).text;
  if(text.startsWith('/'))return reply({kind:'command',execution:{commandId:'setup',result:{kind:'success'}}});
  fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({sid,resumed,text,pid:process.pid})+'\\n');reply({kind:'prompt',messageId:text});
  send({method:'session.stream',params:{sessionId:sid,frame:{type:'chunk',chunk:{type:'text-delta',text:'working '+text}}}});return;
 }
 if(m.method==='session/wait'){
  if(fs.readFileSync(${JSON.stringify(capture)},'utf8').trim().split('\\n').length<3){
   send({method:'session.event',params:{sessionId:sid,event:{type:'tool/call',data:{callId:'busy',name:'shell',arguments:{command:'long operation'}}}}});return;
  }
  send({method:'session.event',params:{sessionId:sid,event:{type:'turn/end',data:{reason:{kind:'completed'}}}}});
 }
 reply({});if(m.method==='shutdown')process.exit(0);
});
`,{mode:0o755});
 const notes=[];const bridge=new ExternalAgentBridge({getStateDir:()=>dir,env:{PATH:process.env.PATH,HOME:dir,CWEB_DSH_HOME:path.join(dir,'.dsh'),CWEB_DSH_BIN:script,CWEB_EXTERNAL_STALL_RETRIES:'0'},fetchImpl:async()=>new Response('{}'),publishNotification:n=>notes.push(n),createSharedMcp:async()=>({env:{},close(){}})});
 t.after(async()=>{await bridge.prepareShutdown();await rm(dir,{recursive:true,force:true})});
 await bridge.customProviders.save({id:'fixture',name:'Fixture',baseUrl:'http://127.0.0.1:1/v1',apiKey:'fixture',models:[{id:'model'}]});
 const model='custom/fixture/model';
 await bridge.startExternalTurn({threadId:'t',params:{model,input:[{type:'text',text:'original'}]},codex:{request:async()=>({thread:{id:'t',cwd:dir,turns:[]}})},stateDir:dir});
 const rows=async()=>{try{return (await readFile(capture,'utf8')).trim().split('\n').map(JSON.parse)}catch{return []}};
 for(let i=1;i<=2;i++){
  await until(async()=> (await rows()).length===i);
  await until(()=>notes.filter(n=>n.method==='item/started'&&n.params.item?.type==='commandExecution').length===i);
  await bridge.enqueuePrompt('t',{id:'q'+i,clientUserMessageId:'q'+i,text:'direction '+i,input:[{type:'text',text:'direction '+i}],model},dir);
  const result=await bridge.steerActiveTurnFromQueue('t','q'+i,dir);
  assert.equal(result.steered,true);
 }
 await until(()=>notes.some(n=>n.method==='turn/completed'));
 const runs=await rows();assert.deepEqual(runs.map(r=>r.text),['original','direction 1','direction 2']);
 assert.equal(new Set(runs.map(r=>r.sid)).size,1);assert.ok(runs.slice(1).every(r=>r.resumed===runs[0].sid));
 assert.equal(notes.find(n=>n.method==='turn/completed').params.turn.status,'completed');
 assert.deepEqual((await bridge.getQueuedPrompts('t',dir)),[]);
 const turn=(await bridge.readLedger('t',dir)).externalTurns.at(-1);
 assert.equal(turn.items.filter(i=>i.type==='userMessage').length,3);
 const interruptedTools=turn.items.filter(i=>i.type==='commandExecution');
 assert.equal(interruptedTools.length,2);assert.ok(interruptedTools.every(i=>i.status==='failed'&&i.exitCode===null),'steering must not invent successful tool execution');
});
