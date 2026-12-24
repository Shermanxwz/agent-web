import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { stripHandoffBlocks } from '../src/external-agent-bridge.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { Schedules, scheduleTargetThreadId } from '../src/schedules.mjs';
import { ScheduleWorker, checkScheduleTarget, prepareBoundScheduleThread } from '../src/schedule-worker.mjs';

const base={name:'Review',prompt:'Review this project',model:'gpt-test',kind:'cron',cron:'* * * * *',zone:'UTC'};
const thread=(extra={})=>({id:'thread-a',cwd:'/work/a',name:'Daily operations',path:'/codex/sessions/2026/11/19/rollout-a.jsonl',status:{type:'idle'},...extra});

test('migrates existing jobs and executions without rebinding or losing history',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'schedule-upgrade-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'jobs.db'),old=new DatabaseSync(file);
  old.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,scope TEXT NOT NULL,project TEXT NOT NULL,name TEXT NOT NULL,prompt TEXT NOT NULL,model TEXT NOT NULL,zone TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER,cron TEXT NOT NULL,next INTEGER,enabled INTEGER NOT NULL,rev INTEGER NOT NULL);
    CREATE TABLE executions(id TEXT PRIMARY KEY,job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,due INTEGER NOT NULL,started INTEGER NOT NULL,model TEXT NOT NULL,status TEXT NOT NULL,detail TEXT NOT NULL DEFAULT '',thread TEXT NOT NULL DEFAULT '',turn TEXT NOT NULL DEFAULT '',finished INTEGER);
    INSERT INTO jobs VALUES('old','','','Old task','Prompt','model','UTC','cron',NULL,'* * * * *',123,1,7);
    INSERT INTO executions VALUES('run','old',1,2,'model','completed','','old-thread','old-turn',3);`);
  old.close();const s=new Schedules(file);t.after(()=>s.close());
  assert.equal(s.job('','old').targetThreadId,'');assert.equal(s.job('','old').rev,7);
  assert.equal(s.history('','old')[0].targetThreadId,'');assert.equal(s.history('','old')[0].turn,'old-turn');
});

test('binding edits preserve omitted IDs, support explicit removal, and snapshot each execution',()=>{
  let now=Date.now();const s=new Schedules(':memory:',{now:()=>now});
  try{
    const input={...base,targetThreadId:'thread-a',targetThreadTitle:'Official title',requestId:randomUUID()};
    const a=s.save('','',input);assert.equal(s.save('','',input).id,a.id);
    s.renameTarget('other','thread-a','Wrong scope');assert.equal(s.job('',a.id).targetThreadTitle,'Official title');
    s.renameTarget('','thread-a','New official title');assert.equal(s.job('',a.id).rev,a.rev);assert.equal(s.job('',a.id).targetThreadTitle,'New official title');
    assert.throws(()=>s.save('','',{...input,targetThreadId:'thread-b'}),{status:409});
    now+=60000;const run=s.claim();s.accepted(run.id,'turn-a');s.finish(run.id,'completed');
    const edited=s.save('','',{...base,name:'Renamed',rev:a.rev},a.id);assert.equal(edited.targetThreadId,'thread-a');
    const clear=s.save('','',{...base,rev:edited.rev,targetThreadId:null},a.id);assert.equal(clear.targetThreadId,'');
    assert.equal(s.history('',a.id)[0].targetThreadId,'thread-a');assert.equal(s.history('',a.id)[0].targetThreadTitle,'New official title');
    for(const bad of [1,{},'x\ny','../thread',' a '])assert.throws(()=>scheduleTargetThreadId(bad),{status:400});
  }finally{s.close();}
});

test('two jobs bound to one thread skip an overlapping slot, but equal IDs in other scopes are independent',()=>{
  let now=Date.now();const s=new Schedules(':memory:',{now:()=>now});
  try{
    const a=s.save('','',{...base,targetThreadId:'thread-a'});
    const b=s.save('','',{...base,targetThreadId:'thread-a'});
    const c=s.save('col','p',{...base,targetThreadId:'thread-a'});
    now+=60000;const runs=[s.claim(),s.claim(),s.claim()];
    const local=runs.filter(r=>!r.job.scope);assert.equal(local.filter(r=>r.overlap).length,1);
    assert.match(s.history('',local.find(r=>r.overlap).job.id)[0].detail,/目标会话/);
    assert.equal(runs.find(r=>r.job.id===c.id).overlap,false);
    const first=local.find(r=>!r.overlap);s.uncertain({id:first.id,job:first.job.id},'response lost');
    const other=[a,b].find(j=>j.id!==first.job.id);now+=60000;const next=[s.claim(),s.claim()].find(r=>r?.job.id===other.id);assert.equal(next.overlap,true);
    assert.equal(s.history('',first.job.id)[0].status,'unknown');
  }finally{s.close();}
});

test('unknown delivery remains a reservation after history retention and never sends a second job',async()=>{
  let now=Date.now();const s=new Schedules(':memory:',{now:()=>now});
  try{
    const a=s.save('','',{...base,targetThreadId:'thread-a'});now+=60000;
    const first=s.claim();s.uncertain({id:first.id,job:a.id},'unknown');
    s.save('','',{...base,targetThreadId:'thread-a'});
    for(let i=0;i<60;i++){now+=60000;assert.equal(s.claim().overlap,true);}
    assert.equal(s.activeThread('','thread-a').status,'unknown');
    let sends=0;const worker=new ScheduleWorker({store:s,dispatch:async()=>{sends++},recover:async()=>null});
    now+=60000;await worker.tick();assert.equal(sends,0);
    s.change('',a.id,'resume',s.job('',a.id).rev);
    assert.equal(s.activeThread('','thread-a'),undefined);
    const old=s.history('',a.id)[0];assert.equal(old.status,'unknown');assert.equal(old.acknowledgedAt,now);
    assert.equal(s.claim(),null,'resume must not replay the past slot');
    now+=60000;assert.equal(s.claim().overlap,false,'a future slot can run after explicit acknowledgment');
  }finally{s.close();}
});

test('failed preflight slots leave recurring jobs enabled and do not reserve a shared target',async()=>{
  let now=Date.now();const s=new Schedules(':memory:',{now:()=>now});
  try{
    const jobs=[s.save('','',{...base,targetThreadId:'thread-a'}),s.save('','',{...base,targetThreadId:'thread-a'})];let checks=0;
    const worker=new ScheduleWorker({store:s,dispatch:async()=>{checks++;throw Object.assign(Error('read timed out before submission'),{code:'CODEX_RPC_TIMEOUT',scheduleNotDelivered:true})},recover:async()=>null});
    now+=60000;await worker.tick();assert.equal(checks,2);
    for(const job of jobs){assert.equal(s.history('',job.id)[0].status,'failed');assert.equal(s.job('',job.id).enabled,1);assert.equal(s.job('',job.id).rev,job.rev);assert.ok(s.job('',job.id).next>now)}
    assert.equal(s.activeThread('','thread-a'),undefined);
  }finally{s.close();}
});

test('bound target read/resume/read never substitutes another identity and rechecks busy state',async()=>{
  const calls=[];
  const hooks={read:async id=>{calls.push('read:'+id);return {thread:thread()}},resume:async id=>{calls.push('resume:'+id);return {thread:thread()}},validate:async()=>{},busy:async()=>false};
  assert.equal((await prepareBoundScheduleThread('thread-a',hooks)).id,'thread-a');
  assert.deepEqual(calls,['read:thread-a','resume:thread-a','read:thread-a']);
  let reads=0,resumes=0;
  await assert.rejects(prepareBoundScheduleThread('thread-a',{...hooks,read:async()=>({thread:thread({status:{type:++reads===1?'idle':'active'}})}),resume:async()=>{resumes++;return {thread:thread()}}}),{code:'SCHEDULE_TARGET_BUSY',scheduleSkipped:true});
  assert.equal(resumes,1);
  await assert.rejects(prepareBoundScheduleThread('thread-a',{...hooks,resume:async()=>({thread:thread({id:'replacement'})})}),{code:'SCHEDULE_TARGET_CHANGED'});
  await assert.rejects(prepareBoundScheduleThread('thread-a',{...hooks,read:async()=>({thread:null}),resume:async()=>{assert.fail('must not resume missing target')}}),{code:'SCHEDULE_TARGET_UNAVAILABLE'});
});

test('archive, unknown archive, non-input threads, and runtime busy fail before submission',()=>{
  assert.throws(()=>checkScheduleTarget(thread({path:'/codex/archived_sessions/rollout-a.jsonl'}),'thread-a'),{code:'SCHEDULE_TARGET_ARCHIVED'});
  assert.throws(()=>checkScheduleTarget(thread({path:null}),'thread-a'),{code:'SCHEDULE_TARGET_UNVERIFIED'});
  assert.throws(()=>checkScheduleTarget(thread({canAcceptDirectInput:false}),'thread-a'),{code:'SCHEDULE_TARGET_READ_ONLY'});
  assert.throws(()=>checkScheduleTarget(thread(),'thread-a',{idle:true,busy:true}),{scheduleSkipped:true});
  assert.throws(()=>checkScheduleTarget(thread({status:{type:'systemError'}}),'thread-a',{idle:true}),{code:'SCHEDULE_TARGET_UNVERIFIED'});
});

test('scope validation rejects collection crossover and altered sandbox cwd using the live source function',async()=>{
  const source=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const body=source.slice(source.indexOf('async function validateScheduleThreadScope('),source.indexOf('function assertBoundScheduleSupport('));
  const ctx={path,resolvedPath:v=>v?path.resolve(v):'',scopeError:(code,message,status)=>Object.assign(Error(message),{code,status}),
    config:{},neutralThreadsFor:()=>({findByCodexThreadId:id=>id==='backing'?'owner':''}),
    resolveCollectionForThreadSync:(_tid,cwd)=>(cwd==='/work/a'?{id:'a'}:null),
    collections:{assertPathOutsideCollections:async(cwd,opts={})=>{
      if(cwd.startsWith('/collections/')||cwd==='/collections'||(!opts.allowAncestor&&cwd==='/'))throw Object.assign(Error('wrong scope'),{code:'CONVERSATION_COLLECTION_OVERLAP'});
    }},
    assertSandboxWritable(){},sandboxSessions:{get:()=>null}};
  vm.runInNewContext(body+';globalThis.validate=validateScheduleThreadScope;',ctx);
  await ctx.validate({collection:{id:'a'},project:{path:'/work/a'}},thread());
  for (const overrides of [{id:'backing'}, {source:{subagent:{}}}, {attachedThreadParentId:'parent'}]) {
    await assert.rejects(ctx.validate(null,thread(overrides)),{code:'SCHEDULE_TARGET_UNAVAILABLE'});
  }
  await assert.rejects(ctx.validate(null,thread()),{code:'THREAD_COLLECTION_MISMATCH'});
  await assert.rejects(ctx.validate({collection:{id:'b'},project:{path:'/work/b'}},thread()),{code:'THREAD_PROJECT_MISMATCH'});
  await assert.rejects(ctx.validate(null,thread({cwd:'/collections/a/project'})),{code:'CONVERSATION_COLLECTION_OVERLAP'});
  await ctx.validate(null,thread({cwd:'/'}));
  ctx.resolveCollectionForThreadSync=()=>null;
  ctx.sandboxSessions.get=()=>({cwd:'/sandbox/other'});
  await assert.rejects(ctx.validate(null,thread()),{code:'SCHEDULE_SANDBOX_MISMATCH'});
});

for(const external of [false,true])test(`${external?'external':'native'} final dispatch boundary distinguishes unsent checks from provider delivery`,async()=>{
  const source=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const start=source.indexOf("    if (method === 'turn/start') {",source.indexOf('function sendOfficialWithContextPolicy('));
  const branch=source.slice(start,source.indexOf("    if (method === 'turn/interrupt') {",start));
  const verify=source.slice(source.indexOf('async function verifyReservedScheduleThread('),source.indexOf('// `turn/plan/updated`'));
  const reserve={runId:'run',cwd:'/work/a/',submitted:false};let sends=0,readState='timeout';
  const timeout=()=>Object.assign(Error('fixture timeout'),{code:'CODEX_RPC_TIMEOUT'});
  const provider=async()=>{sends++;throw timeout()};
  const client={request:async method=>{if(method!=='thread/read')return provider();if(readState==='timeout')throw timeout();return {thread:thread({status:{type:readState}})}}};
  const context={scheduleThreadReservations:new Map([['thread-a',reserve]]),scheduleThreadKey:id=>id,resolvedPath:v=>v?path.resolve(v):'',
    collectionContext:{getStore:()=>null},defaultCodex:client,codex:client,config:{stateDir:'/tmp/fixture',rpcTimeoutMs:1000},checkScheduleTarget,
    isThreadBusyInCurrentScope:()=>false,scopeError:(code,message,status)=>Object.assign(Error(message),{code,status}),assertSandboxWritable(){},
    rememberScopeThreadName(){},promptInputSummary:()=>'',modelSettings:{update(){}},isExternalModel:()=>external,isCompanionModel:()=>false,
    scopeState:()=>({turns:[]}),nativeCollaborationModeMap:()=>new Map(),sandboxSessions:{touch(){},has:()=>false},autonomousExecutionEnabled:()=>true,
    resolveCollectionForThread:async()=>null,
    collections:{operations:new Set()},
    attachCollectionTurnMemory(){},
    ensureCollectionCodexMcpSynced:async()=>{},
    externalBridge:{startExternalTurn:provider,sendCodexTurn:async({send,params})=>send(params)},requestLoaded:()=>assert.fail('bound dispatch must not use automatic resume fallback')};
  vm.runInNewContext(verify+'\nasync function send(method,params,signal){'+branch+'}\nglobalThis.send=send;',context);
  const params={threadId:'thread-a',model:external?'external/test':'native/test',input:[]};
  await assert.rejects(context.send('turn/start',params),{code:'CODEX_RPC_TIMEOUT',scheduleNotDelivered:true});
  assert.equal(sends,0);assert.equal(reserve.submitted,false);
  readState='active';await assert.rejects(context.send('turn/start',params),{code:'SCHEDULE_TARGET_BUSY',scheduleNotDelivered:true,scheduleSkipped:true});
  assert.equal(sends,0);
  readState='idle';await assert.rejects(context.send('turn/start',params),e=>e.code==='CODEX_RPC_TIMEOUT'&&e.scheduleNotDelivered!==true);
  assert.equal(sends,1);assert.equal(reserve.submitted,true);
});

test('gateway reservation rejects concurrent manual input and preserves uncertain sends, but releases unsent read errors',async()=>{
  const source=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const body=source.slice(source.indexOf('function turnStartDedupeKey('),source.indexOf('function officialPlanIdentity('));
  const reservations=new Map([['thread-a',{runId:'scheduled'}]]),cache=new Map();let calls=0,unsent=true;
  const context={scheduleThreadReservations:reservations,officialInputInFlight:new Map(),scheduleThreadKey:id=>id,
    taskNotifications:null,turnStartDedupe:cache,createHash,TURN_START_DEDUPE_TTL_MS:600000,TURN_START_DEDUPE_MAX:1024,
    scopeError:(code,message,status)=>Object.assign(Error(message),{code,status}),
    sendOfficialWithContextPolicy:async()=>{calls++;throw Object.assign(Error('timeout'),{code:'CODEX_RPC_TIMEOUT',...(unsent?{scheduleNotDelivered:true}:{})})}};
  vm.runInNewContext(body+'\nglobalThis.request=requestOfficial;',context);
  const params={threadId:'thread-a',input:[]};
  await assert.rejects(context.request('turn/start',params,null,'manual'),{code:'SCHEDULE_TARGET_BUSY'});assert.equal(calls,0);
  await assert.rejects(context.request('turn/start',params,null,'scheduled'),{scheduleNotDelivered:true});assert.equal(cache.size,0);
  unsent=false;await assert.rejects(context.request('turn/start',params,null,'scheduled'),{code:'CODEX_RPC_TIMEOUT'});assert.equal(cache.size,1);
  await assert.rejects(context.request('turn/start',params,null,'scheduled'));assert.equal(calls,2,'uncertain upstream result must never repeat');
});

test('notificationThreadNameUpdate ignores MCP and item params.name while preserving thread title notifications', () => {
  const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function notificationThreadNameUpdate(');
  const end = source.indexOf("on('notification'", start);
  assert.ok(start !== -1 && end > start, 'notificationThreadNameUpdate helper must exist before notification handler');
  const body = source.slice(start, end);
  const context = {};
  vm.runInNewContext(body + '\nglobalThis.extract = notificationThreadNameUpdate;', context);
  const extract = (msg) => ({ ...context.extract(msg) });
  assert.deepEqual(
    extract({ method: 'mcpServer/status/updated', params: { threadId: 't1', name: 'cloudflare-api', status: 'ready' } }),
    { name: '', preview: '' }
  );
  assert.deepEqual(
    extract({ method: 'mcpServer/oauthLogin/completed', params: { threadId: 't1', name: 'cloudflare-api', success: true } }),
    { name: '', preview: '' }
  );
  assert.deepEqual(
    extract({ method: 'item/completed', params: { threadId: 't1', name: 'cloudflare-api', item: { id: 'i1' } } }),
    { name: '', preview: '' }
  );
  assert.deepEqual(
    extract({ method: 'thread/name/updated', params: { threadId: 't1', threadName: 'Studiobeta · 广告运营' } }),
    { name: 'Studiobeta · 广告运营', preview: '' }
  );
  assert.deepEqual(
    extract({ method: 'thread/name/updated', params: { threadId: 't1', name: 'Studiobeta · Legacy' } }),
    { name: 'Studiobeta · Legacy', preview: '' }
  );
  assert.deepEqual(
    extract({ method: 'thread/started', params: { thread: { id: 't1', name: 'Studiobeta · 广告运营', preview: 'initial prompt' } } }),
    { name: 'Studiobeta · 广告运营', preview: 'initial prompt' }
  );
});

test('listScheduleTargets skips ROOT_NESTED_COLLECTION legacy threads without failing valid targets', async () => {
  const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function scheduleThreadTitle(');
  const end = source.indexOf('async function scheduleTargetBusy(', start);
  assert.ok(start !== -1 && end > start);
  const body = source.slice(start, end);
  const rows = [
    thread({ id: 'thread-legacy-root', cwd: '/root', name: 'Legacy Root' }),
    thread({ id: 'thread-valid-conv', cwd: '/home/tester/CodexConversations/conversation-ok', name: 'Valid Conv' }),
    thread({ id: 'thread-title', cwd: '/safe', name:'<!-- CWEB_HANDOFF_START -->摘要', title:'',preview:'<!-- CWEB_HANDOFF_START -->[前序轮次（由 AGY 确认）]<!-- CWEB_HANDOFF_END -->真实标题' }),
  ];
  const ctx = {
    registry: { getRequest: () => ({ paramsSchema: { properties: { limit: {}, archived: {}, useStateDbOnly: {} } } }) },
    methodAllowed: () => true,
    withScheduleScope: async (_job, fn) => fn(null, undefined),
    guardCollectionRequest: async () => {},
    neutralThreadsFor: () => ({ mergeIntoListResult: (res) => res }),
    stripHandoffBlocks,
    config: { stateDir: '/tmp/fixture' },
    codexAvailable: true,
    defaultCodex: { request: async () => ({ data: rows, nextCursor: null }) },
    externalBridge: { activeTurn: () => null },
    nativeThreadArchived: () => false,
    scheduleTargetThreadId: (id) => id,
    checkScheduleTarget,
    validateScheduleThreadScope: async (_scope, item) => {
      if (item.cwd === '/root') {
        throw Object.assign(new Error('根目录不能包含或位于已有项目集合目录中。'), { code: 'ROOT_NESTED_COLLECTION', status: 409 });
      }
    },
    scopeError: (code, message, status) => Object.assign(new Error(message), { code, status }),
  };
  vm.runInNewContext(body + '\nglobalThis.listTargets = listScheduleTargets;', ctx);
  const out = await ctx.listTargets({ scope: '', project: '' }, null);
  assert.deepEqual(JSON.parse(JSON.stringify(out.targets)), [
    { id: 'thread-valid-conv', title: 'Valid Conv', cwd: '/home/tester/CodexConversations/conversation-ok' },
    { id: 'thread-title', title: '真实标题', cwd: '/safe' },
  ]);

  const merged = Array.from({length: 51}, (_,i) => thread({id:'mixed-' + i}));
  ctx.registry.getRequest = () => ({paramsSchema:{properties:{limit:{},cursor:{},archived:{}}}});
  ctx.defaultCodex.request = async (_, params) => params.cursor
    ? {data:[thread({id:'native-next'})]} : {data:[thread({id:'native-first'})],nextCursor:'next'};
  ctx.neutralThreadsFor = () => ({mergeIntoListResult: (res,params) => params.cursor
    ? res : {...res, data:[...merged,...res.data]}});
  const first = await ctx.listTargets({}, null);
  const second = await ctx.listTargets({}, first.nextCursor);
  const third = await ctx.listTargets({}, second.nextCursor);
  assert.equal(first.targets.length, 50);
  assert.equal(second.nextCursor, 'next');
  assert.equal(third.nextCursor, null);
  assert.deepEqual([...first.targets,...second.targets,...third.targets].map(t=>t.id),
    [...merged.map(t=>t.id),'native-first','native-next']);
});

