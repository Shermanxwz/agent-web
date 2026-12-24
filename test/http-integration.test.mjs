import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import http from 'node:http';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import { attachmentStagingDirectory } from '../src/attachment-maintenance.mjs';
import { PushStore } from '../src/push-store.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
function getFreePort(){return new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});}
function fakeCodex(dir){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), readline=require('node:readline');
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 9.9.9-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1]; fs.mkdirSync(out,{recursive:true});
 const req={definitions:{InitializeParams:{type:'object',properties:{clientInfo:{type:'object'}}},ThreadListParams:{type:'object',properties:{limit:{type:'integer'}}}},oneOf:[{title:'InitializeRequest',properties:{id:{},method:{enum:['initialize']},params:{$ref:'#/definitions/InitializeParams'}},required:['id','method','params']},{title:'Thread/listRequest',properties:{id:{},method:{enum:['thread/list']},params:{$ref:'#/definitions/ThreadListParams'}},required:['id','method','params']}]};
 const note={definitions:{},oneOf:[{title:'Client/pingNotification',properties:{method:{enum:['client/ping']},params:{type:'object'}},required:['method','params']}]};
 const sreq={definitions:{},oneOf:[{title:'Item/commandExecution/requestApprovalRequest',properties:{id:{},method:{enum:['item/commandExecution/requestApproval']},params:{type:'object'}},required:['id','method','params']}]};
 const snote={definitions:{},oneOf:[{title:'Thread/startedNotification',properties:{method:{enum:['thread/started']},params:{type:'object'}},required:['method','params']}]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',note],['ServerRequest.json',sreq],['ServerNotification.json',snote]]) fs.writeFileSync(path.join(out,name),JSON.stringify(data)); process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1]; fs.mkdirSync(out,{recursive:true});
 const files={'ClientRequest.ts':'export type ClientRequest = { "method": "initialize" } | { "method": "thread/list" };','ClientNotification.ts':'export type ClientNotification = { "method": "client/ping" };','ServerRequest.ts':'export type ServerRequest = { "method": "item/commandExecution/requestApproval" };','ServerNotification.ts':'export type ServerNotification = { "method": "thread/started" };'};
 for(const [name,data] of Object.entries(files)) fs.writeFileSync(path.join(out,name),data); process.exit(0);
}
if(args[0]==='app-server'){
 const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line); if(m.method==='initialize') return console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}})); if(m.method==='initialized'||m.method==='client/ping') return; if(m.method==='thread/list') return console.log(JSON.stringify({id:m.id,result:{data:[{id:'thread-1',preview:'fake thread',createdAt:1}]}})); if(m.id!==undefined) return console.log(JSON.stringify({id:m.id,result:{}}));}); return;
}
process.exit(2);
`,{mode:0o755}); return file;
}

function fakeFileCodex(dir){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 9.9.9-file-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 const request=(method,ref)=>({title:method,properties:{id:{},method:{enum:[method]},params:{$ref:'#/definitions/'+ref}},required:['id','method','params']});
 const req={definitions:{InitializeParams:{type:'object'},FsCreateDirectoryParams:{type:'object',properties:{path:{type:'string'},recursive:{type:['boolean','null']}}},FsWriteFileParams:{type:'object',properties:{path:{type:'string'},dataBase64:{type:'string'}}}},oneOf:[request('initialize','InitializeParams'),request('fs/createDirectory','FsCreateDirectoryParams'),request('fs/writeFile','FsWriteFileParams')]};
 const empty={definitions:{},oneOf:[]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',empty],['ServerRequest.json',empty],['ServerNotification.json',empty]])fs.writeFileSync(path.join(out,name),JSON.stringify(data));process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 fs.writeFileSync(path.join(out,'ClientRequest.ts'),'export type ClientRequest={"method":"initialize"}|{"method":"fs/createDirectory"}|{"method":"fs/writeFile"};');
 for(const name of ['ClientNotification.ts','ServerRequest.ts','ServerNotification.ts'])fs.writeFileSync(path.join(out,name),'export type Empty=never;');process.exit(0);
}
if(args[0]==='app-server'){
 const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')return console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}}));if(m.method==='initialized')return;if(m.method==='fs/createDirectory'){fs.mkdirSync(m.params.path,{recursive:true});return console.log(JSON.stringify({id:m.id,result:{}}))}if(m.method==='fs/writeFile'){fs.mkdirSync(path.dirname(m.params.path),{recursive:true});fs.writeFileSync(m.params.path,Buffer.from(m.params.dataBase64,'base64'));return console.log(JSON.stringify({id:m.id,result:{}}))}if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}));});return;
}
process.exit(2);
`,{mode:0o755});return file;
}

function fakeForwardCompatibleNotificationCodex(dir){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 9.9.9-forward-compatible-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 const req={definitions:{InitializeParams:{type:'object'},ThreadListParams:{type:'object'}},oneOf:[
  {title:'InitializeRequest',properties:{id:{},method:{enum:['initialize']},params:{$ref:'#/definitions/InitializeParams'}},required:['id','method','params']},
  {title:'Thread/listRequest',properties:{id:{},method:{enum:['thread/list']},params:{$ref:'#/definitions/ThreadListParams'}},required:['id','method','params']},
 ]};
 const empty={definitions:{},oneOf:[]};
 const snote={definitions:{},oneOf:[{title:'Thread/startedNotification',properties:{method:{enum:['thread/started']},params:{type:'object'}},required:['method','params']}]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',empty],['ServerRequest.json',empty],['ServerNotification.json',snote]])fs.writeFileSync(path.join(out,name),JSON.stringify(data));process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 for(const [name,data] of Object.entries({'ClientRequest.ts':'export type ClientRequest={"method":"initialize"}|{"method":"thread/list"};','ClientNotification.ts':'export type Empty=never;','ServerRequest.ts':'export type Empty=never;','ServerNotification.ts':'export type ServerNotification={"method":"thread/started"};'}))fs.writeFileSync(path.join(out,name),data);process.exit(0);
}
if(args[0]==='app-server'){
 const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')return console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}}));if(m.method==='initialized')return;if(m.method==='thread/list'){console.log(JSON.stringify({id:m.id,result:{data:[{id:'thread-forward',preview:'forward compatible'}]}}));return setTimeout(()=>console.log(JSON.stringify({method:'turn/futureProtocolEvent',params:{threadId:'thread-forward',turnId:'turn-forward',detail:'future protocol'}})),80)}if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}));});return;
}
process.exit(2);
`,{mode:0o755});return file;
}

function fakeTurnStartDedupeCodex(dir,{legacy=false,responseDelay=30}={}){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), readline=require('node:readline');
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 9.9.9-dedupe-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 const variant=(method,ref)=>({title:method,properties:{id:{},method:{enum:[method]},params:{$ref:'#/definitions/'+ref}},required:['id','method','params']});
 const req={definitions:{InitializeParams:{type:'object',properties:{clientInfo:{type:'object'}}},TurnStartParams:{type:'object',properties:{threadId:{type:'string'},input:{type:'array'},${legacy?'':"clientUserMessageId:{type:['string','null']}"}},required:['threadId','input']}},oneOf:[variant('initialize','InitializeParams'),variant('turn/start','TurnStartParams')]};
 const empty={definitions:{},oneOf:[]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',empty],['ServerRequest.json',empty],['ServerNotification.json',empty]])fs.writeFileSync(path.join(out,name),JSON.stringify(data));process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 fs.writeFileSync(path.join(out,'ClientRequest.ts'),'export type ClientRequest={"method":"initialize"}|{"method":"turn/start"};');
 for(const name of ['ClientNotification.ts','ServerRequest.ts','ServerNotification.ts'])fs.writeFileSync(path.join(out,name),'export type Empty=never;');process.exit(0);
}
if(args[0]==='app-server'){
 let starts=0;const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')return console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}}));if(m.method==='initialized')return;if(m.method==='turn/start'){const count=++starts;fs.writeFileSync(${JSON.stringify(path.join(dir,'native-start-count'))},String(count));return setTimeout(()=>console.log(JSON.stringify({id:m.id,result:{turn:{id:'turn-'+count,status:'inProgress'},count,sawNativeClientId:Object.hasOwn(m.params,'clientUserMessageId')}})),${responseDelay})}if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}));});return;
}
process.exit(2);
`,{mode:0o755});return file;
}

function fakePlanReplayCodex(dir){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), readline=require('node:readline');
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 9.9.9-plan-replay-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 const request=(method,ref)=>({title:method,properties:{id:{},method:{enum:[method]},params:{$ref:'#/definitions/'+ref}},required:['id','method','params']});
 const req={definitions:{InitializeParams:{type:'object'}},oneOf:[request('initialize','InitializeParams')]};
 const empty={definitions:{},oneOf:[]};
 const note={definitions:{TurnPlanUpdatedNotification:{type:'object',properties:{threadId:{type:'string'},turnId:{type:'string'},plan:{type:'array'}},required:['threadId','turnId','plan']}},oneOf:[{title:'TurnPlanUpdatedNotification',properties:{method:{enum:['turn/plan/updated']},params:{$ref:'#/definitions/TurnPlanUpdatedNotification'}},required:['method','params']}]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',empty],['ServerRequest.json',empty],['ServerNotification.json',note]])fs.writeFileSync(path.join(out,name),JSON.stringify(data));process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 for(const [name,data] of Object.entries({'ClientRequest.ts':'export type ClientRequest={"method":"initialize"};','ClientNotification.ts':'export type Empty=never;','ServerRequest.ts':'export type Empty=never;','ServerNotification.ts':'export type ServerNotification={"method":"turn/plan/updated"};'}))fs.writeFileSync(path.join(out,name),data);process.exit(0);
}
if(args[0]==='app-server'){
 const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize'){console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}}));return setTimeout(()=>console.log(JSON.stringify({method:'turn/plan/updated',params:{threadId:'thread-1',turnId:'turn-1',plan:[{step:'One',status:'inProgress'}]}})),1500)}if(m.method==='initialized')return;if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}));});return;
}
process.exit(2);
`,{mode:0o755});return file;
}

function fakeOversizeNotificationCodex(dir){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 9.9.9-oversize-notification-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 const req={definitions:{InitializeParams:{type:'object'}},oneOf:[{title:'InitializeRequest',properties:{id:{},method:{enum:['initialize']},params:{$ref:'#/definitions/InitializeParams'}},required:['id','method','params']}]};
 const empty={definitions:{},oneOf:[]};
 const note={definitions:{},oneOf:[{title:'ProcessOutputDeltaNotification',properties:{method:{enum:['process/outputDelta']},params:{type:'object'}},required:['method','params']}]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',empty],['ServerRequest.json',empty],['ServerNotification.json',note]])fs.writeFileSync(path.join(out,name),JSON.stringify(data));process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 fs.writeFileSync(path.join(out,'ClientRequest.ts'),'export type ClientRequest={"method":"initialize"};');
 fs.writeFileSync(path.join(out,'ServerNotification.ts'),'export type ServerNotification={"method":"process/outputDelta"};');
 for(const name of ['ClientNotification.ts','ServerRequest.ts'])fs.writeFileSync(path.join(out,name),'export type Empty=never;');process.exit(0);
}
if(args[0]==='app-server'){
 const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize'){console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}}));return setTimeout(()=>console.log(JSON.stringify({method:'process/outputDelta',params:{delta:'x'.repeat(80*1024)}})),1200)}if(m.method==='initialized')return;if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}));});return;
}
process.exit(2);
`,{mode:0o755});return file;
}

function fakeActiveWriterCodex(dir,{historyFixture=false}={}){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const readline=require('node:readline');const historyFixture=${JSON.stringify(historyFixture)};
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 9.9.9-active-writer-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1];require('node:fs').mkdirSync(out,{recursive:true});
 const variant=(method,ref)=>({title:method,properties:{id:{},method:{enum:[method]},params:{$ref:'#/definitions/'+ref}},required:['id','method','params']});
 const req={definitions:{InitializeParams:{type:'object'},ThreadReadParams:{type:'object'},ThreadResumeParams:{type:'object',properties:{excludeTurns:{type:'boolean'}}},ThreadArchiveParams:{type:'object'}},oneOf:[variant('initialize','InitializeParams'),variant('thread/read','ThreadReadParams'),variant('thread/resume','ThreadResumeParams'),variant('thread/archive','ThreadArchiveParams')]};
 const empty={definitions:{},oneOf:[]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',empty],['ServerRequest.json',empty],['ServerNotification.json',empty]])require('node:fs').writeFileSync(require('node:path').join(out,name),JSON.stringify(data));process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1];require('node:fs').mkdirSync(out,{recursive:true});
 require('node:fs').writeFileSync(require('node:path').join(out,'ClientRequest.ts'),'export type ClientRequest={"method":"initialize"}|{"method":"thread/read"}|{"method":"thread/resume"}|{"method":"thread/archive"};');
 for(const name of ['ClientNotification.ts','ServerRequest.ts','ServerNotification.ts'])require('node:fs').writeFileSync(require('node:path').join(out,name),'export type Empty=never;');
 process.exit(0);
}
if(args[0]==='app-server'){
 const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')return console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}}));if(m.method==='initialized')return;if(m.method==='thread/read')return console.log(JSON.stringify({id:m.id,result:{thread:{id:'thread-1',...(historyFixture?{path:'/fake/rollout.jsonl',status:{type:'active'}}:{}),turns:historyFixture&&m.params.includeTurns?[{id:'turn-1',items:[{id:'image-1',type:'userMessage',content:[{type:'image',url:'data:image/png;base64,'+Buffer.alloc(10000,1).toString('base64')}]}]}]:[]}}}));if(historyFixture&&m.method==='thread/resume')return setTimeout(()=>console.log(JSON.stringify({id:m.id,result:{}})),1500);if(m.method==='thread/resume'||m.method==='thread/archive')return console.log(JSON.stringify({id:m.id,error:{code:-32600,message:'thread thread-1 already has an active writer'}}));if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}));});return;
}
process.exit(2);
`,{mode:0o755}); return file;
}
function fakeAutonomousCodex(dir){
  const file=path.join(dir,'codex');
  fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const args=process.argv.slice(2),logFile=${JSON.stringify(path.join(dir,'rpc-log.jsonl'))};
if(args[0]==='--version'){console.log('codex-cli 9.9.9-autonomous-test');process.exit(0)}
if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 const variant=(method,ref)=>({title:method,properties:{id:{},method:{enum:[method]},params:{$ref:'#/definitions/'+ref}},required:['id','method','params']});
 const fields=(names)=>Object.fromEntries(names.map(name=>[name,{}]));
 const req={definitions:{InitializeParams:{type:'object'},ThreadStartParams:{type:'object',properties:fields(['threadId','cwd','approvalPolicy','sandbox','permissions'])},ThreadResumeParams:{type:'object',properties:fields(['threadId','approvalPolicy','sandbox','permissions'])},ThreadSettingsUpdateParams:{type:'object',properties:fields(['threadId','approvalPolicy','sandboxPolicy','permissions','collaborationMode'])},TurnStartParams:{type:'object',properties:fields(['threadId','input','approvalPolicy','sandboxPolicy','permissions'])},CommandExecParams:{type:'object',properties:fields(['command','sandboxPolicy','permissionProfile'])}},oneOf:[variant('initialize','InitializeParams'),variant('thread/start','ThreadStartParams'),variant('thread/resume','ThreadResumeParams'),variant('thread/settings/update','ThreadSettingsUpdateParams'),variant('turn/start','TurnStartParams'),variant('command/exec','CommandExecParams')]};
 const empty={definitions:{},oneOf:[]};
 for(const [name,data] of [['ClientRequest.json',req],['ClientNotification.json',empty],['ServerRequest.json',empty],['ServerNotification.json',empty]])fs.writeFileSync(path.join(out,name),JSON.stringify(data));process.exit(0);
}
if(args[0]==='app-server'&&args[1]==='generate-ts'){
 const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
 fs.writeFileSync(path.join(out,'ClientRequest.ts'),'export type ClientRequest={"method":"initialize"}|{"method":"thread/start"}|{"method":"thread/resume"}|{"method":"thread/settings/update"}|{"method":"turn/start"}|{"method":"command/exec"};');
 for(const name of ['ClientNotification.ts','ServerRequest.ts','ServerNotification.ts'])fs.writeFileSync(path.join(out,name),'export type Empty=never;');process.exit(0);
}
if(args[0]==='app-server'){
 const rl=readline.createInterface({input:process.stdin});
 rl.on('line',line=>{const m=JSON.parse(line);if(logFile&&m.method!=='initialized')fs.appendFileSync(logFile,JSON.stringify({method:m.method,params:m.params})+'\\n');if(m.method==='initialize')return console.log(JSON.stringify({id:m.id,result:{codexHome:'/fake',platformFamily:'unix',platformOs:'linux'}}));if(m.method==='initialized')return;if(m.method==='thread/start'||m.method==='thread/resume')return console.log(JSON.stringify({id:m.id,result:{thread:{id:'thread-1',turns:[]}}}));if(m.method==='thread/settings/update')return console.log(JSON.stringify({id:m.id,result:{threadId:'thread-1'}}));if(m.method==='turn/start')return console.log(JSON.stringify({id:m.id,result:{turn:{id:'turn-1',status:'inProgress'}}}));if(m.method==='command/exec')return console.log(JSON.stringify({id:m.id,result:{processId:'process-1'}}));if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}));});return;
}
process.exit(2);
`,{mode:0o755}); return file;
}
async function waitReady(url, child){let logs='';child.stderr?.on('data',x=>logs+=x);child.stdout?.on('data',x=>logs+=x);for(let i=0;i<80;i++){if(child.exitCode!==null)throw new Error(`server exited ${child.exitCode}\n${logs}`);try{const r=await fetch(`${url}/readyz`);if(r.status===200)return;}catch{}await new Promise(r=>setTimeout(r,50));}throw new Error(`server/app-server did not become ready\n${logs}`);}
function sseReader(response){const reader=response.body.getReader();const decoder=new TextDecoder();let buffer='';return{async next(){for(;;){const boundary=buffer.indexOf('\n\n');if(boundary>=0){const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');if(data)return JSON.parse(data);continue}const chunk=await reader.read();if(chunk.done)return null;buffer+=decoder.decode(chunk.value,{stream:true})}},cancel(){return reader.cancel()}}}
function sseNextWithTimeout(reader,ms=5000){let timer;return Promise.race([reader.next(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`SSE event timeout after ${ms}ms`)),ms)})]).finally(()=>clearTimeout(timer))}

test('runtime details are authenticated, read-only and report configured native CLIs', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-runtime-http-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const binary=fakeCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='runtime-fixture-secret';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,HOME:dir,CWEB_CODEX_BIN:binary,CWEB_AGY_BIN:binary,CWEB_DSH_BIN:path.join(dir,'absent'),CWEB_EXTERNAL_AGENTS:'1',CWEB_STATE_DIR:path.join(dir,'state'),CWEB_CONFIG_DIR:path.join(dir,'config'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0',CWEB_SHARED_MCP:'0'},stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  assert.equal((await fetch(url+'/api/runtime-details')).status,401);
  const login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin:url},body:JSON.stringify({token})});
  const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const response=await fetch(url+'/api/runtime-details',{headers:{cookie}}),body=await response.json();
  assert.equal(response.status,200); assert.equal(body.workspace,dir);
  assert.deepEqual(body.engines.map(row=>[row.id,row.status]),[['codex','available'],['agy','available'],['dsh','not_installed']]);
  assert.match(body.engines[0].version,/9\.9\.9/); assert.equal(body.engines[0].source,'cli-version');
  assert.equal(JSON.stringify(body).includes(token),false);
});

test('full HTTP gateway admits only methods exported by official schema', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-http-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeCodex(dir); const port=await getFreePort(); const url=`http://127.0.0.1:${port}`; const token='integration-secret-token';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  let logs=''; child.stdout.on('data',x=>logs+=x); child.stderr.on('data',x=>logs+=x); t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});
  await waitReady(url,child); const origin=url;
  const login=await fetch(`${url}/api/login`,{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})});
  assert.equal(login.status,200,logs); const cookie=login.headers.get('set-cookie').split(';',1)[0];
  assert.match(login.headers.get('set-cookie'), /Max-Age=604800/);
  for (const visit of await Promise.all([0,1].map(()=>fetch(`${url}/api/session`,{headers:{cookie}})))) {
    assert.equal((await visit.json()).authenticated,true);
    assert.equal(visit.headers.get('set-cookie').split(';',1)[0],cookie);
    assert.match(visit.headers.get('set-cookie'), /Max-Age=604800/);
  }
  const crossSiteSession=await fetch(`${url}/api/session`,{headers:{cookie,'sec-fetch-site':'cross-site'}});
  assert.equal(crossSiteSession.headers.get('set-cookie'),null);
  const anonymousSession=await fetch(`${url}/api/session`);
  assert.equal((await anonymousSession.json()).authenticated,false);
  assert.equal(anonymousSession.headers.get('set-cookie'),null);
  assert.equal((await fetch(`${url}/healthz`)).status,200); assert.equal((await fetch(`${url}/readyz`)).status,200);
  const launchManifest=await fetch(`${url}/manifest.json`);
  assert.equal(launchManifest.status,200,'launch metadata is public before sign-in');
  assert.match(launchManifest.headers.get('content-type'),/^application\/json/);
  assert.equal(launchManifest.headers.get('cache-control'),'no-store');
  assert.equal((await launchManifest.json()).background_color,'#191b18');
  assert.equal((await fetch(`${url}/api/context-settings`)).status,401);
  const contextPolicy=async(method='GET',value,extra={})=>fetch(`${url}/api/context-settings`,{method,headers:{'content-type':'application/json',origin,cookie,...extra},...(value?{body:JSON.stringify(value)}:{})});
  assert.deepEqual(await (await contextPolicy()).json(),{enabled:false,thresholdTokens:200000});
  assert.equal((await contextPolicy('PUT',{enabled:true,thresholdTokens:200000},{origin:'https://untrusted.invalid'})).status,403);
  assert.equal((await contextPolicy('PUT',{enabled:true,thresholdTokens:'200000'})).status,400);
  assert.deepEqual(await (await contextPolicy('PUT',{enabled:true,thresholdTokens:200000})).json(),{enabled:true,thresholdTokens:200000});
  assert.deepEqual(await (await fetch(`${url}/api/context-settings?collection=missing`,{headers:{cookie}})).json(),{enabled:true,thresholdTokens:200000});
  await contextPolicy('PUT',{enabled:false,thresholdTokens:200000});
  for(const asset of ['app.js','native-agents.js','plan-mode-state.js']){
    const response=await fetch(`${url}/${asset}`,{headers:{cookie}});
    assert.equal(response.status,200,asset);
    assert.match(response.headers.get('content-type'),/javascript/);
    assert.equal(await response.text(),fs.readFileSync(path.join(root,'public',asset),'utf8'));
  }
  const meta=await (await fetch(`${url}/api/meta`,{headers:{cookie}})).json(); assert.match(meta.runtime.bootId,/^[0-9a-f-]{36}$/); assert.equal(typeof meta.runtime.startedAt,'number'); assert.deepEqual(meta.capabilities.optOutNotificationMethods,[]); assert.equal(meta.protocolSupport.serverNotificationFallback,'official-event-log');
  const methods=await (await fetch(`${url}/api/methods`,{headers:{cookie}})).json(); assert.deepEqual(methods.requests.map(x=>x.method),['initialize','thread/list']);
  assert.equal(methods.requests.find(x=>x.method==='initialize').managed,true);
  const schema=await (await fetch(`${url}/api/method-schema?kind=requests&method=${encodeURIComponent('thread/list')}`,{headers:{cookie}})).json();
  assert.equal(schema.method,'thread/list'); assert.equal(schema.kind,'requests'); assert.equal(schema.schema.properties.limit.type,'integer');
  const managed=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'initialize',params:{}})}); assert.equal(managed.status,400); assert.equal((await managed.json()).error,'INITIALIZE_IS_MANAGED_BY_GATEWAY');
  const ok=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/list',params:{limit:1}})}); assert.equal(ok.status,200); const body=await ok.json(); assert.equal(body.result.data[0].id,'thread-1');
  const badParams=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/list',params:[]})}); assert.equal(badParams.status,400); assert.equal((await badParams.json()).error,'INVALID_PARAMS_OBJECT');
  const badNotificationParams=await fetch(`${url}/api/notify`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'client/ping',params:[]})}); assert.equal(badNotificationParams.status,400); assert.equal((await badNotificationParams.json()).error,'INVALID_PARAMS_OBJECT');
  const badEnvelope=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify([])}); assert.equal(badEnvelope.status,400); assert.equal((await badEnvelope.json()).error,'INVALID_JSON_OBJECT');
  const badMethod=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'',params:{}})}); assert.equal(badMethod.status,400); assert.equal((await badMethod.json()).error,'INVALID_METHOD');
  const bad=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'private/unknown',params:{}})}); assert.equal(bad.status,400); assert.equal((await bad.json()).error,'METHOD_NOT_IN_OFFICIAL_SCHEMA');
  const csrf=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'text/plain',origin,cookie},body:'{}'}); assert.equal(csrf.status,415);
  const events=await fetch(`${url}/api/events`,{headers:{cookie}}); assert.equal(events.status,200);
  const exited=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error(`server did not shut down cleanly\n${logs}`)),7_000);
    child.once('exit',(code,signal)=>{clearTimeout(timer); resolve({code,signal});});
    child.kill('SIGTERM');
  });
  await events.body?.cancel();
  assert.equal(exited.code,0,logs);
});

test('authenticated attachments are written through the official filesystem methods and stay in the workspace', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-http-attachments-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const workspace=path.join(dir,'workspace');fs.mkdirSync(workspace,{recursive:true});
  const codex=fakeFileCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='attachment-test-token';let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:workspace,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const origin=url,login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})});assert.equal(login.status,200,logs);const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const meta=await (await fetch(url+'/api/meta',{headers:{cookie}})).json();assert.equal(meta.capabilities.fileUploads.supported,true);assert.equal(meta.capabilities.fileUploads.retentionDays,7);assert.equal(meta.capabilities.fileUploads.sizeLimit,50*1024*1024);
  const payload=Buffer.from('official filesystem upload ✓');
  const response=await fetch(url+'/api/attachments',{method:'POST',headers:{origin,cookie,'content-type':'text/plain','X-CWEB-Workspace':encodeURIComponent(workspace),'X-CWEB-Batch':encodeURIComponent('upload-batch123'),'X-CWEB-File':encodeURIComponent('file-file1234'),'X-CWEB-Filename':encodeURIComponent('../note.txt')},body:payload});
  assert.equal(response.status,200,logs);const body=await response.json();assert.equal(body.attachment.retentionDays,7);assert.equal(body.attachment.bytes,payload.length);assert.match(body.attachment.path,new RegExp(`^${workspace.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}/\\.cweb-uploads/upload-batch123/`));assert.equal(fs.readFileSync(body.attachment.path,'utf8'),'official filesystem upload ✓');
  const large=Buffer.alloc(5*1024*1024,97);
  const uploaded=await fetch(url+'/api/attachments',{method:'POST',headers:{origin,cookie,'content-type':'application/octet-stream','X-CWEB-Workspace':encodeURIComponent(workspace),'X-CWEB-Batch':'upload-large123','X-CWEB-File':'file-large123','X-CWEB-Filename':'large.bin'},body:large});
  assert.equal(uploaded.status,200,logs);const result=await uploaded.json();assert.equal(result.attachment.bytes,large.length);assert.deepEqual(fs.readFileSync(result.attachment.path),large);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=','base64');
  const photo=await fetch(url+'/api/attachments',{method:'POST',headers:{
    origin,cookie,'content-type':'image/png','X-CWEB-Workspace':encodeURIComponent(workspace),
    'X-CWEB-Batch':'upload-photo123','X-CWEB-File':'file-photo123','X-CWEB-Filename':encodeURIComponent('测试 图片.png'),
  },body:png});
  assert.equal(photo.status,200,logs);
  const {attachment}=await photo.json();
  assert.equal(attachment.localImagePreviewReady,true);
  const endpoint = file => url + '/api/conversation-files/' + createHash('sha256').update(file).digest('hex');
  assert.equal((await fetch(endpoint(attachment.path))).status, 401);
  assert.equal((await fetch(endpoint(path.join(workspace, 'private.txt')), { headers: {cookie} })).status, 404);
  const metadata = await fetch(endpoint(attachment.path), { method: 'HEAD', headers: {cookie} });
  assert.equal(metadata.status, 200, logs);
  assert.equal(metadata.headers.get('content-type'), 'image/png');
  assert.equal(Number(metadata.headers.get('content-length')), png.length);
  assert.ok(Number(metadata.headers.get('x-cweb-expires')) > Date.now());
  const fileResponse = await fetch(endpoint(body.attachment.path), { headers: {cookie} });
  assert.equal(fileResponse.status, 200);
  assert.equal(fileResponse.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), fs.readFileSync(body.attachment.path));
  const download = await fetch(endpoint(attachment.path) + '?download=1', { headers: { cookie } });
  assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''" + encodeURIComponent('测试 图片.png'));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  const liveUrl=file=>url+'/api/history-assets/local-'+createHash('sha256').update(file).digest('hex');
  assert.equal((await fetch(liveUrl(attachment.path))).status,401);
  assert.equal((await fetch(liveUrl(body.attachment.path),{headers:{cookie}})).status,404,'an uploaded text file is not a registered preview');
  const preview=await fetch(liveUrl(attachment.path),{headers:{cookie}});
  assert.equal(preview.status,200);
  assert.equal(preview.headers.get('content-type'),'image/png');
  assert.match(preview.headers.get('cache-control'),/^private/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),png);
  child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('declared and chunked oversized attachments return 413 and leave no staging files', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-http-upload-limits-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const workspace=path.join(dir,'workspace');fs.mkdirSync(workspace,{recursive:true});
  const codex=fakeFileCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='attachment-limits-test-token';let logs='';
  const state=path.join(dir,'state');
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:state,CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:workspace,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0',CWEB_ATTACHMENT_MAX_BYTES:'1024'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin:url},body:JSON.stringify({token})});
  assert.equal(login.status,200,logs);const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const headers={origin:url,cookie,'content-type':'application/octet-stream','X-CWEB-Workspace':encodeURIComponent(workspace),'X-CWEB-Batch':'upload-limit123','X-CWEB-File':'file-limit123','X-CWEB-Filename':'limit.bin'};
  const anonymous=await fetch(url+'/api/attachments',{method:'POST',headers:{...headers,cookie:''},body:Buffer.alloc(1025)});assert.equal(anonymous.status,401);
  const foreign=await fetch(url+'/api/attachments',{method:'POST',headers:{...headers,origin:'https://foreign.invalid'},body:Buffer.alloc(1025)});assert.equal(foreign.status,403);
  const declared=await fetch(url+'/api/attachments',{method:'POST',headers,body:Buffer.alloc(1025)});assert.equal(declared.status,413);assert.equal((await declared.json()).error,'ATTACHMENT_TOO_LARGE');
  const streamed=await fetch(url+'/api/attachments',{method:'POST',headers,duplex:'half',body:Readable.from([Buffer.alloc(512),Buffer.alloc(513)])});
  assert.equal(streamed.status,413,logs);assert.equal((await streamed.json()).error,'ATTACHMENT_TOO_LARGE');
  const staging=attachmentStagingDirectory(state);assert.deepEqual(fs.readdirSync(staging),[]);
  assert.equal(fs.existsSync(path.join(workspace,'.cweb-uploads')),false);
  const pending=[];
  for(let i=0;i<2;i++){
    const request=http.request(url+'/api/attachments',{method:'POST',headers:{...headers,'content-length':'1024','X-CWEB-File':`file-held123${i}`}});
    request.on('error',()=>{});request.write(Buffer.alloc(1));pending.push(request);t.after(()=>request.destroy());
  }
  for(let i=0;i<100&&fs.readdirSync(staging).length!==2;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(fs.readdirSync(staging).length,2,logs);
  const busy=await fetch(url+'/api/attachments',{method:'POST',headers,body:Buffer.alloc(1)});assert.equal(busy.status,503);assert.equal((await busy.json()).error,'CODEX_CLIENT_BUSY');
  for(const request of pending)request.destroy();
  for(let i=0;i<100&&fs.readdirSync(staging).length!==0;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(fs.readdirSync(staging),[]);
  const accepted=await fetch(url+'/api/attachments',{method:'POST',headers,body:Buffer.alloc(1024)});assert.equal(accepted.status,200,logs);assert.equal((await accepted.json()).attachment.bytes,1024);
  child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('forward-compatible server notifications remain available to the Web event stream', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-forward-notification-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeForwardCompatibleNotificationCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='forward-notification-test-token';let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const origin=url,login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})});assert.equal(login.status,200,logs);const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const response=await fetch(url+'/api/events',{headers:{cookie}}),reader=sseReader(response);t.after(()=>reader.cancel());assert.equal((await sseNextWithTimeout(reader)).type,'connected');
  const list=await fetch(url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/list',params:{}})});assert.equal(list.status,200,logs);
  const first=await sseNextWithTimeout(reader),second=await sseNextWithTimeout(reader);const events=[first,second];assert.ok(events.some(event=>event.type==='protocolMismatch'&&event.payload.accepted===true));const notification=events.find(event=>event.type==='notification');assert.equal(notification?.payload?.method,'turn/futureProtocolEvent');assert.equal(notification?.payload?.params?.detail,'future protocol');
  await reader.cancel();child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('repeating one Web turn/start id reuses the in-flight official result', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-turn-dedupe-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeTurnStartDedupeCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='turn-dedupe-test-token';let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const origin=url,login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})});assert.equal(login.status,200,logs);const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const send=clientUserMessageId=>fetch(url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'turn/start',params:{threadId:'thread-1',input:[{type:'text',text:'dedupe',text_elements:[]}],clientUserMessageId}})});
  const [first,second]=await Promise.all([send('web-dedupe-1'),send('web-dedupe-1')]);assert.equal(first.status,200,logs);assert.equal(second.status,200,logs);const a=await first.json(),b=await second.json();assert.equal(a.result.count,1);assert.equal(b.result.count,1);assert.equal(a.result.turn.id,b.result.turn.id);
  const third=await send('web-dedupe-2');assert.equal(third.status,200,logs);assert.equal((await third.json()).result.count,2);
  child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('gateway message IDs prevent replays on a CLI without the native ID field, including a lost response', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-legacy-delivery-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeTurnStartDedupeCodex(dir,{legacy:true,responseDelay:180}),port=await getFreePort(),url=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'0',CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  let logs='';child.stdout.on('data',value=>logs+=value);child.stderr.on('data',value=>logs+=value);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const send=(id,text='fixture',signal)=>fetch(url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json',origin:url},signal,body:JSON.stringify({method:'turn/start',clientRequestId:id,params:{threadId:'one',input:[{type:'text',text}]}})});
  const controller=new AbortController(),lost=send('same-message','fixture',controller.signal).catch(()=>null);
  for(let i=0;i<50&&!fs.existsSync(path.join(dir,'native-start-count'));i++)await new Promise(resolve=>setTimeout(resolve,5));
  controller.abort();await lost;
  const retry=await send('same-message'),body=await retry.json();assert.equal(retry.status,200,logs);assert.equal(body.result.count,1);assert.equal(body.result.sawNativeClientId,false);
  const conflict=await send('same-message','different message');assert.equal(conflict.status,409);assert.equal(fs.readFileSync(path.join(dir,'native-start-count'),'utf8'),'1');
  const invalid=await send('x'.repeat(257));assert.equal(invalid.status,400);
  const intentional=await send('another-message');assert.equal((await intentional.json()).result.count,2);
  child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('an upstream timeout retains its delivery reservation instead of blindly submitting again', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-uncertain-delivery-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeTurnStartDedupeCodex(dir,{legacy:true,responseDelay:3000}),port=await getFreePort(),url=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'0',CWEB_MCP_APPS:'0',CWEB_RPC_TIMEOUT_MS:'1000'},stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const send=()=>fetch(url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json',origin:url},body:JSON.stringify({method:'turn/start',clientRequestId:'uncertain-once',params:{threadId:'one',input:[{type:'text',text:'fixture'}]}})});
  assert.equal((await send()).status,504);assert.equal((await send()).status,504);assert.equal(fs.readFileSync(path.join(dir,'native-start-count'),'utf8'),'1');
  child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('a fresh SSE connection receives the latest active official plan snapshot', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-plan-replay-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakePlanReplayCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='plan-replay-test-token';let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const origin=url,login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})});assert.equal(login.status,200,logs);const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const methods=await (await fetch(url+'/api/methods',{headers:{cookie}})).json();assert.deepEqual(methods.serverNotifications.map(item=>item.method),['turn/plan/updated'],logs);
  const firstResponse=await fetch(url+'/api/events',{headers:{cookie}}),first=sseReader(firstResponse),connected=await sseNextWithTimeout(first),notification=await sseNextWithTimeout(first);
  assert.equal(firstResponse.status,200,logs);assert.equal(connected.type,'connected',`${JSON.stringify(connected)}\n${logs}`);assert.equal(notification.type,'notification',`${JSON.stringify(notification)}\n${logs}`);assert.equal(notification.payload.method,'turn/plan/updated');assert.equal(notification.payload.params.plan[0].status,'inProgress');await first.cancel();
  const secondResponse=await fetch(url+'/api/events',{headers:{cookie}}),second=sseReader(secondResponse),replayed=await sseNextWithTimeout(second);
  assert.equal(secondResponse.status,200,logs);assert.equal(replayed.type,'connected',`${JSON.stringify(replayed)}\n${logs}`);assert.equal(replayed.payload.activePlans.length,1,`${JSON.stringify(replayed)}\n${logs}`);assert.equal(replayed.payload.activePlans[0].method,'turn/plan/updated');assert.equal(replayed.payload.activePlans[0].params.turnId,'turn-1');assert.equal(replayed.payload.activePlans[0].params.plan[0].status,'inProgress');await second.cancel();
  child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('an oversized official notification becomes bounded metadata without breaking SSE', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-event-oversize-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeOversizeNotificationCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='oversize-notification-test-token';let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0',CWEB_SSE_MAX_BUFFER:'65536',CWEB_EVENT_MAX_BYTES:'1048576'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const origin=url,login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})});assert.equal(login.status,200,logs);const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const response=await fetch(url+'/api/events',{headers:{cookie}}),reader=sseReader(response);t.after(()=>reader.cancel());
  assert.equal((await sseNextWithTimeout(reader)).type,'connected');
  const oversize=await sseNextWithTimeout(reader,5_000);
  assert.equal(oversize.type,'eventOversize',`${JSON.stringify(oversize)}\n${logs}`);
  assert.equal(oversize.payload.originalType,'notification');
  assert.equal(oversize.payload.method,'process/outputDelta');
  assert.ok(oversize.payload.bytes>65_536);
  const changed=await fetch(url+'/api/control',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({webWriteEnabled:false})});assert.equal(changed.status,200,logs);
  assert.equal((await sseNextWithTimeout(reader)).type,'controlChanged');
  await reader.cancel();child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));
});

test('multiple SSE clients stay independent when one client disconnects', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-sse-multi-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='sse-multi-test-token';let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  const origin=url,login=await fetch(`${url}/api/login`,{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})});assert.equal(login.status,200,logs);const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const firstResponse=await fetch(`${url}/api/events`,{headers:{cookie}}),secondResponse=await fetch(`${url}/api/events`,{headers:{cookie}});assert.equal(firstResponse.status,200);assert.equal(secondResponse.status,200);
  const first=sseReader(firstResponse),second=sseReader(secondResponse);t.after(()=>Promise.allSettled([first.cancel(),second.cancel()]));
  assert.equal((await first.next()).type,'connected');assert.equal((await second.next()).type,'connected');await first.cancel();
  const changed=await fetch(`${url}/api/control`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({desktopWriteProtection:false})});assert.equal(changed.status,200,logs);
  const changedBody=await changed.json();assert.equal(changedBody.control.webWriteEnabled,true);assert.equal(Object.hasOwn(changedBody.control,'desktopWriteProtection'),false);
  const event=await second.next();assert.equal(event.type,'controlChanged');assert.equal(event.payload.control.webWriteEnabled,true);assert.equal(Object.hasOwn(event.payload.control,'desktopWriteProtection'),false);
});

test('history reads do not wait for event subscription; image presentation stays authenticated and native RPC stays lossless', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-history-http-'));
  const codex=fakeActiveWriterCodex(dir,{historyFixture:true}),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='history-test';let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);
  t.after(async()=>{if(child.exitCode===null){const ended=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await ended;}fs.rmSync(dir,{recursive:true,force:true});});
  await waitReady(url,child);
  const login=await fetch(url+'/api/login',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({token})});
  const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const rpc=async(includeTurns,assets=false)=>{const response=await fetch(url+'/api/rpc',{method:'POST',headers:{origin:url,cookie,'content-type':'application/json',...(assets?{'x-cweb-history-assets':'1'}:{})},body:JSON.stringify({method:'thread/read',params:{threadId:'thread-1',includeTurns}})});assert.equal(response.status,200,logs);return(await response.json()).result;};
  const began=performance.now();await rpc(false);assert.ok(performance.now()-began<1200,'must not wait for the 1500ms native event attachment');
  const native=await rpc(true),presented=await rpc(true,true);
  const image=presented.thread.turns[0].items[0].content[0].url;
  assert.match(image,/^\/api\/history-assets\//);
  assert.match(native.thread.turns[0].items[0].content[0].url,/^data:image\/png;base64,/);
  assert.equal((await fetch(url+image)).status,401);
  const response=await fetch(url+image,{headers:{cookie}});
  assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'image/png');
  assert.match(response.headers.get('cache-control'),/^private/);assert.equal((await response.arrayBuffer()).byteLength,10000);
  assert.equal((await fetch(url+'/api/history-assets/not-a-hash',{headers:{cookie}})).status,404);
});

test('active-writer resume is a read-only conflict, never an HTTP 502', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-active-writer-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeActiveWriterCodex(dir); const port=await getFreePort(); const url=`http://127.0.0.1:${port}`; const token='active-writer-test-token'; let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x); child.stderr.on('data',x=>logs+=x); t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});
  await waitReady(url,child); const origin=url; const login=await fetch(`${url}/api/login`,{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})}); assert.equal(login.status,200,logs); const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const resume=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/resume',params:{threadId:'thread-1'}})});
  assert.equal(resume.status,409,logs); const conflict=await resume.json(); assert.equal(conflict.error,'THREAD_READ_ONLY'); assert.match(conflict.message,/只读/);
  const read=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/read',params:{threadId:'thread-1',includeTurns:false}})});
  assert.equal(read.status,200,logs); assert.equal((await read.json()).result.thread.id,'thread-1');
  const archive=await fetch(`${url}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/archive',params:{threadId:'thread-1'}})});
  assert.equal(archive.status,409,logs); assert.equal((await archive.json()).error,'THREAD_READ_ONLY');
});

test('Web write control blocks mutations while preserving official reads', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-write-control-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const codex=fakeActiveWriterCodex(dir); const port=await getFreePort(); const url='http://127.0.0.1:'+port; const token='write-control-test-token'; let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x); child.stderr.on('data',x=>logs+=x); t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});
  await waitReady(url,child); const origin=url; const login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})}); assert.equal(login.status,200,logs); const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const initial=await (await fetch(url+'/api/control',{headers:{cookie}})).json(); assert.equal(initial.control.webWriteEnabled,true); assert.equal(Object.hasOwn(initial.control,'desktopWriteProtection'),false);
  const off=await fetch(url+'/api/control',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({webWriteEnabled:false})}); assert.equal(off.status,200,logs); assert.equal((await off.json()).control.webWriteEnabled,false);
  const read=await fetch(url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/read',params:{threadId:'thread-1',includeTurns:false}})}); assert.equal(read.status,200,logs);
  const methods=await (await fetch(url+'/api/methods',{headers:{cookie}})).json(); assert.equal(methods.requests.find(item=>item.method==='thread/read').allowed,true); assert.equal(methods.requests.find(item=>item.method==='thread/resume').allowed,false);
  const blocked=await fetch(url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/resume',params:{threadId:'thread-1'}})}); assert.equal(blocked.status,403,logs); assert.equal((await blocked.json()).error,'WEB_WRITE_DISABLED');
  const on=await fetch(url+'/api/control',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({webWriteEnabled:true})}); assert.equal(on.status,200,logs);
  const conflict=await fetch(url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({method:'thread/resume',params:{threadId:'thread-1'}})}); assert.equal(conflict.status,409,logs); assert.equal((await conflict.json()).error,'THREAD_READ_ONLY');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'state','control.json'),'utf8')),{webWriteEnabled:true,autonomousMode:false,companionAutoAllow:false});
});

test('unattended control injects the official Full access policy at the gateway boundary', async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-autonomous-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const logFile=path.join(dir,'rpc-log.jsonl'),codex=fakeAutonomousCodex(dir),port=await getFreePort(),url='http://127.0.0.1:'+port,token='autonomous-test-token'; let logs='';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:codex,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>logs+=x); child.stderr.on('data',x=>logs+=x); t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});
  await waitReady(url,child); const origin=url; const login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({token})}); assert.equal(login.status,200,logs); const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const meta=await (await fetch(url+'/api/meta',{headers:{cookie}})).json(); assert.equal(meta.autonomous.supported,true,JSON.stringify(meta)); assert.equal(meta.control.autonomousMode,false);
  const enabled=await fetch(url+'/api/control',{method:'POST',headers:{'content-type':'application/json',origin,cookie},body:JSON.stringify({autonomousMode:true})}); assert.equal(enabled.status,200,logs); const enabledBody=await enabled.json(); assert.equal(enabledBody.control.effectiveAutonomousMode,true);
  assert.equal(enabledBody.control.companionAutoAllow, false);
  assert.equal(enabledBody.control.effectiveCompanionAutoAllow, false);
  const headers={'content-type':'application/json',origin,cookie};
  const send=(method,params)=>fetch(url+'/api/rpc',{method:'POST',headers,body:JSON.stringify({method,params})});
  assert.equal((await send('thread/start',{cwd:dir,approvalPolicy:'on-request',sandbox:'read-only',permissions:'safe'})).status,200,logs);
  assert.equal((await send('thread/resume',{threadId:'thread-1',approvalPolicy:'on-request',sandbox:'read-only',permissions:'safe'})).status,200,logs);
  assert.equal((await send('thread/settings/update',{threadId:'thread-1',approvalPolicy:'on-request',sandboxPolicy:{type:'readOnly'},permissions:'safe'})).status,200,logs);
  assert.equal((await send('thread/settings/update',{threadId:'thread-1',collaborationMode:{mode:'plan',settings:{model:'gpt-5',reasoning_effort:'high'}}})).status,200,logs);
  assert.equal((await send('thread/settings/update',{threadId:'thread-1',collaborationMode:null})).status,200,logs);
  assert.equal((await send('turn/start',{threadId:'thread-1',input:[],approvalPolicy:'on-request',sandboxPolicy:{type:'readOnly'},permissions:'safe'})).status,200,logs);
  assert.equal((await send('command/exec',{command:['true'],permissionProfile:'safe',sandboxPolicy:{type:'readOnly'}})).status,200,logs);
  const readEntries=()=>fs.readFileSync(logFile,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const byMethod=method=>readEntries().findLast(item=>item.method===method)?.params;
  for(const method of ['thread/start','thread/resume']){const params=byMethod(method);assert.equal(params.approvalPolicy,'never');assert.equal(params.sandbox,'danger-full-access');assert.equal(Object.hasOwn(params,'permissions'),false)}
  for(const method of ['thread/settings/update','turn/start']){const params=byMethod(method);assert.equal(params.approvalPolicy,'never');assert.deepEqual(params.sandboxPolicy,{type:'dangerFullAccess'});assert.equal(Object.hasOwn(params,'permissions'),false)}
  const planParams=readEntries().filter(item=>item.method==='thread/settings/update').at(-2)?.params,offParams=byMethod('thread/settings/update');assert.deepEqual(planParams.collaborationMode,{mode:'plan',settings:{model:'gpt-5',reasoning_effort:'high'}});assert.equal(offParams.collaborationMode,null);
  const command=byMethod('command/exec');assert.deepEqual(command.sandboxPolicy,{type:'dangerFullAccess'});assert.equal(Object.hasOwn(command,'permissionProfile'),false);
  const disabled=await fetch(url+'/api/control',{method:'POST',headers,body:JSON.stringify({autonomousMode:false})}); assert.equal(disabled.status,200,logs); assert.equal((await disabled.json()).control.effectiveAutonomousMode,false);
  const normal=await send('turn/start',{threadId:'thread-1',input:[],approvalPolicy:'on-request',sandboxPolicy:{type:'readOnly'}}); assert.equal(normal.status,200,logs); const normalParams=byMethod('turn/start'); assert.equal(normalParams.approvalPolicy,'on-request'); assert.deepEqual(normalParams.sandboxPolicy,{type:'readOnly'});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'state','control.json'),'utf8')),{webWriteEnabled:true,autonomousMode:false,companionAutoAllow:false});
  child.kill('SIGTERM'); await new Promise(resolve=>child.once('exit',resolve));
});


test('task notification API authenticates devices, enforces origin, stays primary under collection scope, and serves an uncached SW', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-push-http-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const binary=fakeCodex(dir),port=await getFreePort(),url=`http://127.0.0.1:${port}`,token='push-http-private-test-token';
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,CWEB_CODEX_BIN:binary,CWEB_STATE_DIR:path.join(dir,'state'),CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_WORKSPACE:dir,CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'1',CWEB_TOKEN:token,CWEB_MCP_APPS:'0',CWEB_LIFECYCLE_MAINTENANCE_ON_START:'0',CWEB_SANDBOX_SWEEP_ON_START:'0'},stdio:['ignore','pipe','pipe']});
  child.stdout.resume();child.stderr.resume();t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM')});await waitReady(url,child);
  assert.equal((await fetch(url+'/api/push/config')).status,401);
  assert.equal((await fetch(url+'/api/push/stream')).status,401);
  const login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin:url},body:JSON.stringify({token})});
  const cookie=login.headers.get('set-cookie').split(';',1)[0];
  const request=(path,method='GET',body,origin=url)=>fetch(url+'/api/push/'+path,{method,headers:{cookie,origin,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const config=await(await request('config?collection=missing-remote')).json();assert.match(config.publicKey,/^[\w-]{87}$/);assert.equal(config.privateKey,undefined);
  assert.equal((await request('subscription','POST',{subscription:{}},'https://evil.example')).status,403);
  assert.equal((await request('subscription','POST',{subscription:{endpoint:'https://127.0.0.1/'}})).status,400);
  // A return receipt does not depend on a live login cookie, but requires its
  // encrypted payload's unguessable, single-delivery credential and origin.
  assert.equal((await fetch(url+'/api/push/receipt',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({event:'fake',device:'fake',token:'fake',phase:'shown'})})).status,403);
  assert.equal((await fetch(url+'/api/push/receipt',{method:'POST',headers:{origin:'https://evil.example','content-type':'application/json'},body:'{}'})).status,403);
  const dh=createECDH('prime256v1');dh.generateKeys();
  const subscription={endpoint:'https://fcm.googleapis.com/fcm/send/http-fixture',keys:{p256dh:dh.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')}};
  const response=await request('subscription?collection=missing-remote','POST',{subscription});assert.equal(response.status,200);const {id}=await response.json();
  assert.equal((await(await request('config?device='+id)).json()).enabled,true);
  assert.deepEqual(await(await request('ack','POST',{device:id,event:'does-not-exist'})).json(),{ok:false});
  assert.deepEqual(await(await request('stream?after=tail')).json(),{cursor:0,events:[]});
  const store=new PushStore(path.join(dir,'state'));
  const notice=store.test(id);store.claim(notice.id,id);store.result(notice.id,id,'sent');
  const receipt={event:notice.id,device:id,token:store.receiptToken(notice.id,id),phase:'shown'};store.close();
  const accepted=await fetch(url+'/api/push/receipt',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify(receipt)});
  assert.equal(accepted.status,200,'valid receipt works without a login cookie');
  assert.equal((await(await request('config?device='+id)).json()).lastTest.receipt,'shown');
  assert.equal((await fetch(url+'/api/push/config?device='+id)).status,401,'receipt does not grant data access');
  const sw=await fetch(url+'/notifications-sw.js');assert.equal(sw.status,200);assert.equal(sw.headers.get('cache-control'),'no-store');assert.match(sw.headers.get('content-type'),/javascript/);
  assert.match((await fetch(url+'/')).headers.get('content-security-policy'),/worker-src 'self'/);
  assert.equal((await request('subscription','DELETE',{id})).status,200);assert.equal((await(await request('config?device='+id)).json()).enabled,false);
});
