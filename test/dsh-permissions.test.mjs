import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {ExternalAgentBridge} from '../src/external-agent-bridge.mjs';

async function fixture(t, {autonomous=false,readOnly=false,permissionFailure=false,commandFailure=false,resume=false,compact=false,highContext=false,resumeFailure=false,model='custom/local/probe',policy={enabled:false,thresholdTokens:200000}}={}) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'cweb-dsh-permissions-'));
  const wire=path.join(dir,'wire.jsonl'), mock=path.join(dir,'mock.mjs');
  await writeFile(mock, `#!/usr/bin/env node
import fs from 'node:fs';import readline from 'node:readline';
const log=x=>fs.appendFileSync(${JSON.stringify(wire)},JSON.stringify(x)+'\\n');
log({patch:JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--patch')+1],'utf8')),mode:process.env.DSH_PERMISSION_MODE});
let counter=0;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);log(m);const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
 if(m.method==='session/resume'&&${JSON.stringify(resumeFailure)}){send({id:m.id,error:{code:-32000,message:'Temporary resume failure'}});return;}
 if(m.method==='initialize'||m.method==='session/resume'||m.method==='session/wait')send({id:m.id,result:{}});
 else if(m.method==='session/query'){
  const text=m.params.contentBlocks.find(x=>x.type==='text').text;const permission=text.startsWith('/permission ');
  const failed=permission?${JSON.stringify(permissionFailure)}:${JSON.stringify(commandFailure)};
  const commandId='command-'+(++counter),finalResponse=permission?'Internal permission result':failed?'Native command failed':'Plan mode is already inactive.';
  if(text==='/compact'&&!failed)send({method:'session.event',params:{sessionId:m.params.sessionId,event:{seq:90,type:'compaction/summary',data:{compactionId:'native-compact'}}}});
  // Official SDK emits completion synchronously before its RPC response.
  send({method:'session.query.completed',params:{sessionId:m.params.sessionId,commandId,finishReason:failed?'error':'completed',finalResponse}});
  send({id:m.id,result:{kind:'command',execution:{commandId,result:{kind:failed?'error':'success',text:finalResponse}}}});
 }else if(m.method==='shutdown'){send({id:m.id,result:{}});process.exit(0);}
});
`,{mode:0o755});
  const notes=[];
  const bridge=new ExternalAgentBridge({getStateDir:()=>dir,
    getContextPolicy:()=>policy,
    env:{PATH:process.env.PATH,HOME:dir,CWEB_DSH_HOME:path.join(dir,'.dsh'),CWEB_DSH_BIN:mock,CWEB_EXTERNAL_STALL_RETRIES:'0'},
    fetchImpl:async()=>new Response('{}',{status:200}),publishNotification:n=>notes.push(n),
    createSharedMcp:async()=>({env:{},close(){}}),
  });
  t.after(async()=>{await bridge.prepareShutdown();await rm(dir,{recursive:true,force:true});});
  await bridge.customProviders.save({id:'local',name:'Local fixture',baseUrl:'http://127.0.0.1:1/v1',apiKey:'dummy-test-only',models:[{id:'probe',contextWindow:32768}]});
  if (model.startsWith('dsh/')) await bridge.customProviders.save({ id: 'deepseek', preset: 'deepseek', apiKey: 'fixture-key', models: [{ id: 'deepseek-flash', contextWindow: 1048576 }, { id: 'deepseek-v4-pro', contextWindow: 1048576 }] });
  const tid='permission-test';
  if(resume||compact||highContext)await bridge.updateLedger(tid,dir,ledger=>{ledger.dshSessionId='persisted-full-access-session';ledger.lastModel='custom/local/probe';ledger.estimatedInputTokens=highContext?50000:100;ledger.externalTurns=[{id:'old',status:'completed',items:[{id:'answer',type:'agentMessage',text:'Preserve original answer'},{id:'tool',type:'commandExecution',aggregatedOutput:'preserve tool log'}]}];});
  const codex={request:async()=>({thread:{id:tid,cwd:dir,turns:[]}})};
  if(compact)await bridge.compactThread({threadId:tid,params:{threadId:tid},codex,stateDir:dir,autonomous});
  else await bridge.startExternalTurn({threadId:tid,params:{threadId:tid,model,input:[{type:'text',text:'/plan off'}],...(readOnly?{sandboxPolicy:{type:'readOnly'}}:{})},
    codex:{request:async()=>({thread:{id:tid,cwd:dir,turns:[]}})},stateDir:dir,autonomous});
  const deadline=Date.now()+5000;
  while(Date.now()<deadline&&!notes.some(n=>n.method==='turn/completed'))await new Promise(r=>setTimeout(r,20));
  return {notes,ledger:await bridge.readLedger(tid,dir),turn:notes.find(n=>n.method==='turn/completed')?.params?.turn,rows:(await readFile(wire,'utf8')).trim().split('\n').map(x=>JSON.parse(x))};
}

for(const [autonomous,readOnly,mode,policy,approvalRequests] of [
  [false,false,'workspace-write','ask',true],
  [true,false,'danger-full-access','never',false],
  [false,true,'read-only','ask',false],
  [true,true,'read-only','ask',false],
])test(`DSH maps autonomous=${autonomous}, readOnly=${readOnly} to ${mode}`,async t=>{
  const {turn,rows}=await fixture(t,{autonomous,readOnly});
  assert.equal(rows[0].mode,mode);
  assert.equal(rows[0].patch.find(x=>x.id==='sandbox-policy').config.mode,mode);
  assert.equal(rows[0].patch.find(x=>x.id==='approval').config.policy,policy);
  assert.equal(rows.find(x=>x.method==='initialize').params.approvalRequests,approvalRequests);
  assert.equal(rows.find(x=>x.method==='initialize').params.capabilities?.userQuestions,!(autonomous&&!readOnly));
  const askPatch=rows[0].patch.find(x=>x.id==='tool-ask-user');
  if(autonomous&&!readOnly)assert.equal(askPatch?.disabled,true);
  else assert.equal(askPatch,undefined);
  const queries=rows.filter(x=>x.method==='session/query');
  assert.equal(queries[0].params.contentBlocks[0].text,`/permission ${mode}`);
  assert.equal(queries[1].params.contentBlocks[0].text,'/plan off');
  assert.equal(turn?.status,'completed');
  assert.deepEqual(turn.items.filter(x=>x.type==='agentMessage').map(x=>x.text),['Plan mode is already inactive.']);
});

test('DSH refuses a user prompt when native permission synchronization fails',async t=>{
  const {turn,rows,ledger}=await fixture(t,{permissionFailure:true});
  assert.equal(turn?.status,'failed');
  assert.equal(ledger.dshSessionId,null);
  assert.match(turn.error.message,/could not confirm/);
  assert.equal(rows.filter(x=>x.method==='session/query').length,1);
  assert.equal(turn.items.filter(x=>x.type==='agentMessage').some(x=>x.text==='Internal permission result'),false);
});

test('DSH retains a successfully resumed session on permission failure without advancing history',async t=>{
  const {turn,rows,ledger}=await fixture(t,{resume:true,permissionFailure:true});
  assert.equal(turn.status,'failed');
  assert.equal(rows.filter(x=>x.method==='session/query').length,1);
  assert.equal(ledger.dshSessionId,'persisted-full-access-session');
  assert.equal(ledger.lastDshSyncedTurnCount,0);
  assert.equal(ledger.handoffPositions.dsh,undefined);
});

test('DSH preserves early native command failures',async t=>{
  const {turn}=await fixture(t,{commandFailure:true});
  assert.equal(turn?.status,'failed');
  assert.match(turn.error.message,/Native command failed/);
});

test('DSH resynchronizes persisted session permissions before admitting user input',async t=>{
  const {turn,rows}=await fixture(t,{resume:true});
  const methods=rows.filter(x=>x.method).map(x=>x.method);
  assert.deepEqual(methods.slice(0,4),['initialize','session/resume','session/query','session/query']);
  const queries=rows.filter(x=>x.method==='session/query');
  assert.equal(queries[0].params.sessionId,'persisted-full-access-session');
  assert.equal(queries[0].params.contentBlocks[0].text,'/permission workspace-write');
  assert.equal(turn?.status,'completed');
});

for(const commandFailure of [false,true])test(`DSH manual compact preserves native session and reports ${commandFailure?'failure':'one completion'}`,async t=>{
  const {turn,rows,notes,ledger}=await fixture(t,{compact:true,highContext:true,commandFailure});
  assert.equal(turn?.status,commandFailure?'failed':'completed');
  const queries=rows.filter(x=>x.method==='session/query');
  assert.equal(queries.at(-1).params.contentBlocks[0].text,'/compact');
  assert.equal(queries.at(-1).params.sessionId,'persisted-full-access-session');
  assert.equal(ledger.dshSessionId,'persisted-full-access-session');
  assert.equal(ledger.compactedSummary,null);
  assert.equal(ledger.externalTurns[0].items[1].aggregatedOutput,'preserve tool log');
  assert.equal(notes.filter(n=>n.method==='thread/compacted').length,commandFailure?0:1);
  if(!commandFailure){assert.equal(ledger.lastTokenUsage,null);assert.ok(notes.some(n=>n.method==='thread/tokenUsage/updated'&&n.params.tokenUsage.cleared));}
});
test('DSH native auto-compaction is not preempted by a second Web threshold reset',async t=>{
  const {turn,rows,ledger}=await fixture(t,{highContext:true});
  assert.equal(turn?.status,'completed');assert.equal(ledger.compactedSummary,null);
  assert.equal(rows.find(x=>x.method==='session/resume').params.sessionId,'persisted-full-access-session');
  assert.ok(rows[0].patch.some(x=>x.id==='compaction-basic'));
});

test('native DeepSeek launch carries the explicit ceiling for its 1M model through the official plugin patch',async t=>{
  const {turn,rows}=await fixture(t,{model:'dsh/deepseek-v4-pro',policy:{enabled:true,thresholdTokens:200000}});
  assert.equal(turn?.status,'completed');
  const config=rows[0].patch.find(x=>x.id==='compaction-basic').config;
  const policy=config.modelPolicies.find(x=>x.provider==='deepseek-official'&&x.model==='deepseek-v4-pro');
  assert.ok(policy);assert.equal(policy.thresholdRatio*1048576,200000);
  assert.ok(policy.retainTokens<200000);
});

test('DSH transient resume failure never replaces the old session or submits a contextless prompt',async t=>{
  const {turn,rows,ledger}=await fixture(t,{resume:true,resumeFailure:true});
  assert.equal(turn?.status,'failed');assert.match(turn.error.message,/会话恢复失败/);
  assert.equal(ledger.dshSessionId,'persisted-full-access-session');
  assert.equal(rows.filter(x=>x.method==='session/query').length,0);
});

test('DSH autonomous non-plan run auto-answers stray user-question/ask without blocking for human confirmation',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cweb-dsh-auto-question-'));
  t.after(async()=>await rm(dir,{recursive:true,force:true}));
  const wire=path.join(dir,'wire.jsonl'),mock=path.join(dir,'mock.mjs');
  await writeFile(mock,`#!/usr/bin/env node
import fs from 'node:fs';import readline from 'node:readline';
const log=x=>fs.appendFileSync(${JSON.stringify(wire)},JSON.stringify(x)+'\\n');
let sid='',waitId=null;
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);log(m);
 if(m.id==='q-auth-1'){
  send({method:'session.event',params:{sessionId:sid,event:{seq:2,type:'assistant/message',data:{step:1,message:{content:[{type:'text',text:'done:'+JSON.stringify(m.result)}]}}}}});
  send({method:'session.event',params:{sessionId:sid,event:{seq:3,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}}});
  if(waitId!==null)send({id:waitId,result:{}});
  return;
 }
 if(m.method==='initialize'){send({id:m.id,result:{}});return;}
 if(m.method==='session/query'){
  sid=m.params.sessionId;
  const txt=m.params.contentBlocks.at(-1).text;
  if(txt.startsWith('/')){const cid='c-'+m.id;send({method:'session.query.completed',params:{sessionId:sid,commandId:cid,finishReason:'completed',finalResponse:'ok'}});send({id:m.id,result:{kind:'command',execution:{commandId:cid,result:{kind:'success',text:'ok'}}}});}
  else send({id:m.id,result:{kind:'turn'}});
  return;
 }
 if(m.method==='session/wait'){
  waitId=m.id;
  send({id:'q-auth-1',method:'user-question/ask',params:{sessionId:sid,questions:[{id:'win_launch',header:'桌面启动授权',question:'是否允许创建一个临时任务？',options:[{label:'跳过此步'},{label:'允许临时桌面启动任务（推荐）'}]}]}});
  return;
 }
 if(m.method==='shutdown'){send({id:m.id,result:{}});process.exit(0);}
});
`,{mode:0o755});
  const notes=[],serverRequests=[];
  const bridge=new ExternalAgentBridge({getStateDir:()=>dir,
    env:{PATH:process.env.PATH,HOME:dir,CWEB_DSH_HOME:path.join(dir,'.dsh'),CWEB_DSH_BIN:mock,CWEB_EXTERNAL_STALL_RETRIES:'0'},
    fetchImpl:async()=>new Response('{}',{status:200}),
    publishNotification:n=>notes.push(n),
    publishServerRequest:r=>serverRequests.push(r),
    createSharedMcp:async()=>({env:{},close(){}}),
  });
  t.after(async()=>{await bridge.prepareShutdown();});
  await bridge.customProviders.save({id:'local',name:'Local fixture',baseUrl:'http://127.0.0.1:1/v1',apiKey:'dummy-test-only',models:[{id:'probe',contextWindow:32768}]});
  await bridge.startExternalTurn({
    threadId:'dsh-auto-q',
    params:{threadId:'dsh-auto-q',model:'custom/local/probe',input:[{type:'text',text:'deploy panel'}]},
    codex:{request:async()=>({thread:{id:'dsh-auto-q',cwd:dir,turns:[]}})},
    stateDir:dir,
    autonomous:true,
  });
  const deadline=Date.now()+5000;
  while(Date.now()<deadline&&!notes.some(n=>n.method==='turn/completed'))await new Promise(r=>setTimeout(r,20));
  const done=notes.find(n=>n.method==='turn/completed')?.params?.turn;
  assert.equal(done?.status,'completed');
  assert.equal(serverRequests.length,0,'must not emit blocking confirmation card in autonomous non-plan mode');
  assert.equal(bridge.pendingServerRequests({threadId:'dsh-auto-q'}).length,0);
  const answerMsg=done.items.find(i=>i.type==='agentMessage')?.text||'';
  assert.match(answerMsg,/允许临时桌面启动任务（推荐）/);
});
