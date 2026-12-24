import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, readFile, rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {ExternalAgentBridge} from '../src/external-agent-bridge.mjs';

const delay=ms=>new Promise(r=>setTimeout(r,ms));
const alive=async pid=>{try{return !/^[^)]+\) Z /.test(await readFile(`/proc/${pid}/stat`,'utf8'))}catch{return false}};
const scenarios=[
 ['terminal-shutdown-hang','completed'], ['terminal-wait-hang','failed'],
 ['terminal-error-hang','failed'], ['terminal-aborted-hang','interrupted'],
 ['shutdown-no-exit','completed'], ['exited-parent-open-pipe','failed'],
 ['stderr-only','failed'], ['heartbeat-only','failed'], ['malformed-only','failed'],
 ['initialize-hang','failed'], ['valid-progress','completed'], ['user-wait','completed'],
 ['retry-no-progress','failed'], ['stalled-recovery-budget','failed'],
];
for(const [scenario,status] of scenarios)test(`DSH bounded lifecycle: ${scenario}`,{timeout:12000},async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'dsh-deadline-'));
 const script=path.join(dir,'mock.mjs'),pidsFile=path.join(dir,'pids');
 const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 let bridge;
 const pids=async()=> (await readFile(pidsFile,'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(Number);
 t.after(async()=>{
  for(const pid of (await pids()).reverse())try{process.kill(pid,'SIGKILL')}catch{}
  sentinel.kill('SIGKILL');
  await bridge?.prepareShutdown();
  await rm(dir,{recursive:true,force:true});
 });
 await writeFile(script,`#!/usr/bin/env node
import fs from 'node:fs';import readline from 'node:readline';import {spawn} from 'node:child_process';
const scenario=${JSON.stringify(scenario)},pids=${JSON.stringify(pidsFile)};
fs.appendFileSync(pids,process.pid+'\\n');
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
let sid='fixture',waitId;
const event=(type,data)=>send({method:'session.event',params:{sessionId:sid,event:{type,data}}});
const end=(kind='completed')=>event('turn/end',{reason:{kind,...(kind==='error'?{error:{message:'fixture error'}}:{})}});
const text=()=>send({method:'session.stream',params:{sessionId:sid,frame:{type:'chunk',chunk:{type:'text-delta',text:'progress '}}}});
if(scenario==='shutdown-no-exit')process.on('SIGTERM',()=>{});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>send({id:m.id,result});
 if(m.id==='question'&&m.result){end();send({id:waitId,result:{}});return}
 if(m.method==='initialize'&&scenario==='initialize-hang'){
  setInterval(()=>send({method:'session.heartbeat',params:{sessionId:sid}}),25);return;
 }
 if(m.method==='session/query'){
  sid=m.params.sessionId;
  return reply(m.params.contentBlocks.at(-1).text.startsWith('/')?{kind:'command',execution:{commandId:'setup',result:{kind:'success'}}}:{kind:'turn'});
 }
 if(m.method==='session/wait'){
  waitId=m.id;
  if(scenario.startsWith('terminal-')||scenario==='shutdown-no-exit'){
   end(scenario==='terminal-error-hang'?'error':scenario==='terminal-aborted-hang'?'aborted':'completed');
   setInterval(()=>send({method:'session.heartbeat',params:{sessionId:sid}}),25);
   if(scenario==='terminal-shutdown-hang'||scenario==='shutdown-no-exit')reply({});
   return;
  }
  if(scenario==='exited-parent-open-pipe'){
   const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:['ignore','inherit','inherit']});
   fs.appendFileSync(pids,c.pid+'\\n');setTimeout(()=>process.exit(0),100);return;
  }
  if(scenario==='valid-progress'){
   const pulse=setInterval(text,70);
   setTimeout(()=>{clearInterval(pulse);end();reply({})},700);return;
  }
  if(scenario==='user-wait'){
   send({id:'question',method:'user-question/ask',params:{sessionId:sid,questions:[{id:'q',question:'fixture?',options:[]}]}});return;
  }
  if(scenario==='retry-no-progress'||(scenario==='stalled-recovery-budget'&&fs.readFileSync(pids,'utf8').trim().split('\\n').length>1)){
   setInterval(()=>event('llm/retry',{retry:1,maxRetries:3,delayMs:25,failure:{code:'TIMEOUT'}}),50);return;
  }
  event('tool/call',{toolCall:{id:'hung',name:'fixture_tool',arguments:{}}});
  setInterval(()=>{
   if(scenario==='stderr-only')process.stderr.write('diagnostic\\n');
   if(scenario==='heartbeat-only')send({method:'session.heartbeat',params:{sessionId:sid}});
   if(scenario==='malformed-only')process.stdout.write('not json\\n');
  },25);return;
 }
 if(m.method==='shutdown'){
  if(scenario==='terminal-shutdown-hang')return;
  reply({});if(scenario!=='shutdown-no-exit')setTimeout(()=>process.exit(0),10);return;
 }
 reply({});
});
`,{mode:0o755});
 const notes=[];
 bridge=new ExternalAgentBridge({getStateDir:()=>dir,
  env:{PATH:process.env.PATH,HOME:dir,CWEB_DSH_HOME:path.join(dir,'.dsh'),CWEB_DSH_BIN:script,
   CWEB_EXTERNAL_STREAM_STALL_MS:'250',CWEB_EXTERNAL_TOOL_STALL_MS:'300',CWEB_EXTERNAL_POST_RESULT_GRACE_MS:'100',
   // Leave enough time for one real process recovery under parallel suite load.
   // The recovered mock emits retries only, so the shared progress deadline
   // must still terminate it rather than being kept alive by retry traffic.
   CWEB_DSH_INITIALIZE_TIMEOUT_MS:'1000',CWEB_DSH_RPC_TIMEOUT_MS:'350',CWEB_EXTERNAL_PROGRESS_STALL_MS:scenario==='stalled-recovery-budget'?'2000':'500',CWEB_EXTERNAL_STALL_RETRIES:['retry-no-progress','stalled-recovery-budget'].includes(scenario)?'4':'0',
   CWEB_EXTERNAL_TRANSPORT_BACKOFF_MS:'0',CWEB_EXTERNAL_UPSTREAM_PROBE_MAX_MS:'1'},
  fetchImpl:async()=>new Response('{}',{status:200}),
  publishNotification:n=>notes.push(n),createSharedMcp:async()=>({env:{},close(){}})});
 await bridge.customProviders.save({id:'fixture',name:'Fixture',baseUrl:'http://127.0.0.1:1/v1',apiKey:'test-only',models:[{id:'model'}]});
 await bridge.startExternalTurn({threadId:'t',params:{model:'custom/fixture/model',input:[{type:'text',text:'fixture'}]},codex:{request:async()=>({thread:{id:'t',cwd:dir,turns:[]}})},stateDir:dir});
 if(scenario==='user-wait'){
  const until=Date.now()+2000;while(!bridge.pendingServerRequests({threadId:'t'}).length&&Date.now()<until)await delay(20);
  const req=bridge.pendingServerRequests({threadId:'t'})[0];assert.ok(req,'question must be pending');
  await delay(750);
  assert.equal(notes.some(n=>n.method==='turn/completed'),false,'a user wait must suspend the progress deadline');
  bridge.respondToServerRequest(req.id,{answers:{q:{answers:['yes']}}});
 }
 const until=Date.now()+6000;
 while(!notes.some(n=>n.method==='turn/completed')&&Date.now()<until)await delay(25);
 const terminal=notes.filter(n=>n.method==='turn/completed');
 assert.equal(terminal.length,1,'exactly one terminal notification before deadline');
 assert.equal(terminal[0].params.turn.status,status);
 await delay(80);
 assert.equal(bridge.activeRuns.size,0,'active run must be released');
 assert.equal((await bridge.readLedger('t')).externalTurns.at(-1).status,status);
 const ids=await pids();
 if(scenario==='stalled-recovery-budget')assert.equal(ids.length,2,'progress budget must survive a recovery leg');
 else assert.equal(ids.length,['exited-parent-open-pipe','initialize-hang'].includes(scenario)?2:1,'no extra recovery process');
 for(const pid of ids)assert.equal(await alive(pid),false,'owned process must be reaped');
 assert.equal(await alive(sentinel.pid),true,'unrelated process must survive');
 if(['retry-no-progress','stalled-recovery-budget'].includes(scenario))assert.match(terminal[0].params.turn.error.message,/recovery deadline/);
});
