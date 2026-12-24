import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

function fakeMain() {
  const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
  const args=process.argv.slice(2),methods={initialize:['clientInfo','capabilities'],'thread/start':['cwd','model','approvalPolicy','sandbox'],
    'thread/read':['threadId','includeTurns'],'thread/resume':['threadId','excludeTurns','approvalPolicy','sandbox'],
    'thread/list':['cursor','limit','archived','cwd','useStateDbOnly'],
    'turn/start':['threadId','input','model','clientUserMessageId','approvalPolicy','sandboxPolicy','turnTrigger']};
  if(args[0]==='--version'){console.log('codex-cli 9.9.9-schedule-test');return}
  if(args[0]==='app-server'&&args[1]==='generate-json-schema'){
    const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
    const req={definitions:{},oneOf:Object.entries(methods).map(([method,fields])=>({properties:{id:{},method:{enum:[method]},params:{type:'object',properties:Object.fromEntries(fields.map(f=>[f,{}]))}},required:['id','method','params']}))};
    const empty={definitions:{},oneOf:[]};
    const notifications={definitions:{},oneOf:[{properties:{method:{enum:['turn/completed']},params:{type:'object'}},required:['method','params']}]};
    for(const [name,value] of Object.entries({'ClientRequest.json':req,'ClientNotification.json':empty,'ServerRequest.json':empty,'ServerNotification.json':notifications}))fs.writeFileSync(path.join(out,name),JSON.stringify(value));return;
  }
  if(args[0]==='app-server'&&args[1]==='generate-ts'){
    const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});
    fs.writeFileSync(path.join(out,'ClientRequest.ts'),'export type ClientRequest='+Object.keys(methods).map(m=>'{"method":'+JSON.stringify(m)+'}').join('|')+';');
    for(const name of ['ClientNotification.ts','ServerRequest.ts'])fs.writeFileSync(path.join(out,name),'export type Empty=never;');
    fs.writeFileSync(path.join(out,'ServerNotification.ts'),'export type ServerNotification={"method":"turn/completed"};');return;
  }
  if(args[0]!=='app-server'){console.log('[]');return}
  let n=0;const reads={},send=x=>console.log(JSON.stringify(x));
  readline.createInterface({input:process.stdin}).on('line',line=>{
    const m=JSON.parse(line),params=m.params||{},state=JSON.parse(fs.readFileSync(process.env.SCHEDULE_FIXTURE,'utf8'));
    fs.appendFileSync(process.env.SCHEDULE_CALLS,JSON.stringify({method:m.method,params})+'\n');
    if(m.method==='initialized')return;
    if(m.method==='initialize')return send({id:m.id,result:{codexHome:state.cwd,platformFamily:'unix',platformOs:'linux'}});
    const thread=state.threads[params.threadId];
    if(m.method==='thread/read'){
      reads[params.threadId]=(reads[params.threadId]||0)+1;
      if(reads[params.threadId]===state.dropReadAt?.[params.threadId])return;
      if(reads[params.threadId]>=state.activeAt?.[params.threadId])thread.status={type:'active'};
    }
    if(['thread/read','thread/resume'].includes(m.method))return thread?send({id:m.id,result:{thread}}):send({id:m.id,error:{code:-32600,message:'thread not found: '+params.threadId}});
    if(m.method==='thread/list')return send({id:m.id,result:{data:params.cursor?[state.threads['t-next']]:['t-ok','t-arch'].map(k=>state.threads[k]).filter(Boolean),nextCursor:params.cursor?null:'page-two'}});
    if(m.method==='thread/start')return send({id:m.id,result:{thread:{id:'fresh-'+(++n),cwd:params.cwd,turns:[]}}});
    if(m.method==='turn/start'){
      if(state.dropTurnFor===params.threadId)return;
      const turn={id:'turn-'+(++n),status:'inProgress'};send({id:m.id,result:{turn}});
      const items=[{type:'userMessage',clientId:params.clientUserMessageId,content:params.input}];
      return setTimeout(()=>send({method:'turn/completed',params:{threadId:params.threadId,turn:{...turn,status:'completed',items}}}),150);
    }
    if(m.id!==undefined)send({id:m.id,result:{}});
  });
}

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const freePort=()=>new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>resolve(port))})});

test('HTTP scheduling keeps exact existing threads, distinguishes preflight from send timeout, and retains fresh-thread defaults',{timeout:60000},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'schedule-http-')),port=await freePort();
  const binary=path.join(dir,'codex'),fixture=path.join(dir,'fixture.json'),calls=path.join(dir,'calls.jsonl');
  fs.writeFileSync(binary,'#!/usr/bin/env node\n('+fakeMain.toString()+')();\n',{mode:0o755});
  const state={cwd:dir,threads:{}};
  for(const id of ['t-ok','t-busy','t-arch','t-lost','t-next','t-read-fail','t-send-fail'])state.threads[id]={id,name:'Official '+id,cwd:dir,path:'/codex/sessions/2026/11/19/rollout-'+id+'.jsonl',status:{type:'idle'},turns:[]};
  const persist=()=>fs.writeFileSync(fixture,JSON.stringify(state));persist();
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:root,env:{...process.env,HOME:dir,CODEX_HOME:path.join(dir,'codex-home'),
    CWEB_CODEX_BIN:binary,CWEB_CODEX_TRANSPORT:'stdio',CWEB_STATE_DIR:path.join(dir,'state'),CWEB_CONFIG_DIR:path.join(dir,'config'),
    CWEB_COLLECTION_ROOT:path.join(dir,'collections'),CWEB_CONVERSATION_ROOT:path.join(dir,'conversations'),CWEB_WORKSPACE:dir,
    CWEB_HOST:'127.0.0.1',CWEB_PORT:String(port),CWEB_REQUIRE_AUTH:'0',CWEB_ACCESS_PROFILE:'full',CWEB_EXPERIMENTAL:'1',
    CWEB_EXTERNAL_AGENTS:'0',CWEB_MCP_APPS:'0',CWEB_SHARED_MCP:'0',CWEB_AUTONOMOUS_MODE:'1',CWEB_LIFECYCLE_MAINTENANCE_ON_START:'0',CWEB_SANDBOX_SWEEP_ON_START:'0',
    CWEB_RPC_TIMEOUT_MS:'1000',
    SCHEDULE_FIXTURE:fixture,SCHEDULE_CALLS:calls},stdio:['ignore','pipe','pipe']});
  let log='';child.stdout.on('data',x=>{log=(log+x).slice(-12000)});child.stderr.on('data',x=>{log=(log+x).slice(-12000)});
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit')}fs.rmSync(dir,{recursive:true,force:true})});
  const origin='http://127.0.0.1:'+port;
  for(let i=0;i<100;i++){if(await fetch(origin+'/readyz').then(r=>r.ok).catch(()=>false))break;if(child.exitCode!==null)assert.fail(log);await delay(50)}
  assert.equal((await fetch(origin+'/readyz')).status,200,log);
  const api=async(route,body,method='POST')=>{const r=await fetch(origin+route,{method:body===undefined?'GET':method,headers:{Origin:origin,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,...await r.json()}};
  const input=targetThreadId=>({name:'Scheduled check',prompt:'One harmless test',model:'gpt-test',zone:'UTC',kind:'once',at:Date.now()+500,targetThreadId,requestId:randomUUID(),targetThreadTitle:'untrusted client title'});
  const listed=await api('/api/schedules?targets=1');assert.equal(listed.targets[0].title,'Official t-ok');assert.equal(listed.nextCursor,'page-two');
  assert.equal((await api('/api/schedules?targets=1&cursor=page-two')).targets[0].id,'t-next');
  assert.equal((await api('/api/schedules',input('does-not-exist'))).status,404);
  const jobs=[];
  for(const id of ['t-ok','t-ok','t-busy','t-arch','t-lost']){
    const response=await api('/api/schedules',input(id));assert.equal(response.status,201,JSON.stringify(response));
    assert.equal(response.job.targetThreadTitle,'Official '+id);jobs.push(response.job);
  }
  state.threads['t-busy'].status={type:'active'};state.threads['t-arch'].path='/codex/archived_sessions/rollout-t-arch.jsonl';delete state.threads['t-lost'];persist();
  const histories=async()=>Promise.all(jobs.map(async j=>(await api('/api/schedules/'+j.id+'/history')).runs[0]));
  let runs;
  for(let i=0;i<160;i++){runs=await histories();if(runs.every(r=>r?.finished))break;await delay(50)}
  assert.deepEqual(runs.slice(0,2).map(r=>r.status).sort(),['completed','skipped']);
  assert.equal(runs[2].status,'skipped');assert.match(runs[2].detail,/正在处理/);
  assert.equal(runs[3].status,'failed');assert.match(runs[3].detail,/归档/);
  assert.equal(runs[4].status,'failed');
  let events=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse);
  // Startup may probe the native runtime with one ephemeral thread.
  assert.equal(events.filter(e=>e.method==='thread/start'&&!e.params.ephemeral).length,0);
  const sent=events.filter(e=>e.method==='turn/start');assert.equal(sent.length,1);assert.equal(sent[0].params.threadId,'t-ok');assert.equal(sent[0].params.turnTrigger,'scheduled');
  assert.equal(events.filter(e=>e.method==='thread/resume').length,1);
  assert.ok(events.find(e=>e.method==='thread/list').params.useStateDbOnly);
  const fresh=await api('/api/schedules',input(''));assert.equal(fresh.status,201);
  let freshRun;
  for(let i=0;i<160;i++){freshRun=(await api('/api/schedules/'+fresh.job.id+'/history')).runs[0];if(freshRun?.finished)break;await delay(50)}
  assert.equal(freshRun.status,'completed',log);assert.match(freshRun.thread,/^fresh-/);assert.equal(freshRun.targetThreadId,'');
  events=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse);assert.equal(events.filter(e=>e.method==='thread/start'&&!e.params.ephemeral).length,1);
  const waitRun=async id=>{let run;for(let i=0;i<360;i++){run=(await api('/api/schedules/'+id+'/history')).runs[0];if(run?.finished)return run;await delay(50)}assert.fail('execution did not finish: '+JSON.stringify(run)+' '+log)};
  state.dropReadAt={'t-read-fail':4};persist();
  const preflight=await api('/api/schedules',input('t-read-fail'));assert.equal(preflight.status,201);
  const unsent=await waitRun(preflight.job.id);assert.equal(unsent.status,'failed');
  assert.equal((await api('/api/schedules')).jobs.find(j=>j.id===preflight.job.id).rev,preflight.job.rev+1,'once consumption adds one revision; an uncertainty pause must not add another');
  events=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(e=>e.method==='turn/start'&&e.params.threadId==='t-read-fail').length,0);
  const later=await api('/api/schedules',input('t-read-fail'));assert.equal((await waitRun(later.job.id)).status,'completed','an unsent slot must not lock a second task');
  state.dropTurnFor='t-send-fail';persist();
  const uncertain=await api('/api/schedules',input('t-send-fail'));assert.equal((await waitRun(uncertain.job.id)).status,'unknown');
  assert.equal((await api('/api/schedules')).jobs.find(j=>j.id===uncertain.job.id).enabled,0,'a missing turn receipt must pause the schedule');
  const blocked=await api('/api/schedules',input('t-send-fail'));assert.equal((await waitRun(blocked.job.id)).status,'skipped');
  events=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(e=>e.method==='turn/start'&&e.params.threadId==='t-send-fail').length,1,'unknown acceptance must not replay through resume or another task');
});

test('HTTP scheduling dispatches to a mixed neutral thread backed by a native Codex thread without SCHEDULE_TARGET_CHANGED', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-mixed-')), port = await freePort();
  const binary = path.join(dir, 'codex'), fixture = path.join(dir, 'fixture.json'), calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(binary, '#!/usr/bin/env node\n(' + fakeMain.toString() + ')();\n', { mode: 0o755 });
  const mixedId = '11111111-2222-4333-8444-555555555555';
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'neutral-threads.json'), JSON.stringify({
    version: 1,
    threads: {
      [mixedId]: {
        id: mixedId,
        cwd: dir + '/',
        title: 'Mixed Neutral',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archived: false,
        codexThreadId: 't-mixed-codex',
      },
    },
  }));
  const state = {
    cwd: dir,
    threads: {
      't-mixed-codex': { id: 't-mixed-codex', name: 'Backing Codex', cwd: dir, path: '/codex/sessions/2026/11/19/rollout-t-mixed-codex.jsonl', status: { type: 'idle' }, turns: [] },
    },
  };
  fs.writeFileSync(fixture, JSON.stringify(state));
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: root,
    env: {
      ...process.env, HOME: dir, CODEX_HOME: path.join(dir, 'codex-home'),
      CWEB_CODEX_BIN: binary, CWEB_CODEX_TRANSPORT: 'stdio', CWEB_STATE_DIR: stateDir, CWEB_CONFIG_DIR: path.join(dir, 'config'),
      CWEB_COLLECTION_ROOT: path.join(dir, 'collections'), CWEB_CONVERSATION_ROOT: path.join(dir, 'conversations'), CWEB_WORKSPACE: dir,
      CWEB_HOST: '127.0.0.1', CWEB_PORT: String(port), CWEB_REQUIRE_AUTH: '0', CWEB_ACCESS_PROFILE: 'full', CWEB_EXPERIMENTAL: '1',
      CWEB_EXTERNAL_AGENTS: '0', CWEB_MCP_APPS: '0', CWEB_SHARED_MCP: '0', CWEB_AUTONOMOUS_MODE: '1', CWEB_LIFECYCLE_MAINTENANCE_ON_START: '0', CWEB_SANDBOX_SWEEP_ON_START: '0',
      CWEB_RPC_TIMEOUT_MS: '1000', SCHEDULE_FIXTURE: fixture, SCHEDULE_CALLS: calls,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = ''; child.stdout.on('data', x => { log = (log + x).slice(-12000); }); child.stderr.on('data', x => { log = (log + x).slice(-12000); });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } fs.rmSync(dir, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 100; i++) { if (await fetch(origin + '/readyz').then(r => r.ok).catch(() => false)) break; if (child.exitCode !== null) assert.fail(log); await delay(50); }
  assert.equal((await fetch(origin + '/readyz')).status, 200, log);
  const api = async (route, body, method = 'POST') => {
    const r = await fetch(origin + route, { method: body === undefined ? 'GET' : method, headers: { Origin: origin, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, ...await r.json() };
  };
  const created = await api('/api/schedules', { name: 'Mixed job', prompt: 'Check mixed neutral thread', model: 'gpt-test', zone: 'UTC', kind: 'once', at: Date.now() + 300, targetThreadId: mixedId, requestId: randomUUID() });
  assert.equal(created.status, 201, JSON.stringify(created));
  let run;
  for (let i = 0; i < 200; i++) {
    run = (await api('/api/schedules/' + created.job.id + '/history')).runs[0];
    if (run?.finished) break;
    await delay(50);
  }
  assert.equal(run?.status, 'completed', JSON.stringify(run) + ' ' + log);
  const events = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e => e.method === 'thread/resume' && e.params.threadId === 't-mixed-codex'));
  assert.ok(events.some(e => e.method === 'turn/start' && e.params.threadId === 't-mixed-codex'));
  // A headless schedule should not fill the 128-receipt limit waiting for
  // someone to open a history page after the exact echo arrived live.
  const receipts = path.join(stateDir, 'submitted-inputs');
  const pending = () => fs.readdirSync(receipts, { recursive: true }).filter(name => name.endsWith('.json'));
  for (let i = 0; i < 50 && pending().length; i++) await delay(20);
  assert.deepEqual(pending(), []);
  // The backing thread can become active after resume but before the provider
  // call. It must suppress both this task and the next already-busy attempt.
  const reads = events.filter(e => e.method === 'thread/read' && e.params.threadId === 't-mixed-codex').length;
  state.activeAt = { 't-mixed-codex': reads + 3 };
  fs.writeFileSync(fixture, JSON.stringify(state));
  for (let n = 0; n < 2; n++) {
    const next = await api('/api/schedules', { name: 'Busy job', prompt: 'Must not send', model: 'gpt-test', zone: 'UTC', kind: 'once', at: Date.now() + 3600000, targetThreadId: mixedId, requestId: randomUUID() });
    assert.equal(next.status, 201);
    await api('/api/schedules/' + next.job.id + '/run', { rev: next.job.rev });
    let busy;
    for (let i = 0; i < 100; i++) {
      busy = (await api('/api/schedules/' + next.job.id + '/history')).runs[0];
      if (busy?.finished) break;
      await delay(50);
    }
    assert.equal(busy?.status, 'skipped', JSON.stringify(busy));
  }
  const after = fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(after.filter(e => e.method === 'turn/start').length, 1);
  assert.equal(after.filter(e => e.method === 'thread/resume').length, 2);
});
